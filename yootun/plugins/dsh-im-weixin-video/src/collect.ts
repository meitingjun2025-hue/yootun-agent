/**
 * 微信视频多图收集账本：按会话聚合最近到达的图片 id，静默窗口关闭后生成判定
 * 轮次；看门狗只重触发一次，放弃时清理轮次并通知用户。
 * @module
 */
import { randomUUID } from 'node:crypto'
import type { Element } from '@deepseek-ai/cordis-plugin-im-core'
import type { ImChatKey, ImMessage } from '@deepseek-ai/dsh-im'
import type { SessionId } from '@deepseek-ai/dsh-session'

/** 收集账本持有的可释放定时器句柄；测试用标识值，生产用 Node 定时器。 */
export type TimerHandle = string | number | NodeJS.Timeout

/** 账本可注入的定时器面；调用方负责避免句柄阻止进程退出。 */
export interface CollectClock {
  /**
   * 启动一个到时执行回调的定时器。
   * @param callback - 到时回调。
   * @param ms - 相对当前时刻的延迟。
   * @returns 可传给 {@link CollectClock.clearTimer} 的句柄。
   */
  setTimer(callback: () => void, ms: number): TimerHandle
  /**
   * 释放尚未执行的定时器；已执行后释放必须无副作用。
   * @param handle - {@link CollectClock.setTimer} 返回的句柄。
   * @returns nothing。
   */
  clearTimer(handle: TimerHandle): void
}

/** 已触发判定、等待模型批量提交的图片轮次。 */
export interface CollectRound {
  /** 只含图片的整轮消息键；夹带文字或其他媒体时不提供。 */
  readonly imageMessageKeys?: readonly string[]
  /** 同一收图周期内纯图片消息与判图信号的投递键，供交错回合核对。 */
  readonly imageDeliveryKeys?: readonly string[]
  /** 轮次标识，同时是判定投递幂等键的成分。 */
  readonly roundId: string
  /** 本轮图片媒体 id，按到达顺序，已去重。 */
  readonly ids: readonly string[]
}

/** 判定投递回调所需的最小组装信息；重试信息由账本明确给出。 */
export type CollectDeliver = (
  sessionId: SessionId,
  round: CollectRound,
  signalText: string,
  trigger: ImMessage | undefined,
  retry: boolean,
) => Promise<void>

/** 看门狗放弃说明的发送回调。 */
export type CollectSend = (chat: ImChatKey, text: string, session: SessionId) => Promise<void>

/** 账本的窗口、上限、看门狗与宿主依赖。 */
export interface CollectLedgerOptions {
  /** 最后一张图之后的静默窗口。 */
  readonly windowMs: number
  /** 单轮图片数量上限；达到后立即冲刷。 */
  readonly maxItems: number
  /** 首个判定轮次的看门狗时长。 */
  readonly judgeTimeoutMs: number
  /** 注入时钟与定时器；测试不得使用真实时间。 */
  readonly clock: CollectClock
  /** 把判定轮次与信号交给装配层投递。 */
  readonly deliver: CollectDeliver
  /** 向原聊天发送看门狗放弃说明。 */
  readonly send: CollectSend
  /** 可注入告警日志；缺省时不记录。 */
  readonly logger?: { warn(message: string): void }
}

/** 一个会话在内存中的收集状态。 */
interface SessionCollect {
  /** 看门狗放弃时说明的发送目标。 */
  chat: ImChatKey
  /** 窗口内已登记、尚未触发判定的图片 id。 */
  pending: string[]
  pendingImageKeys?: Set<string> | null
  imageDeliveryKeys: Set<string>
  /** 静默窗口定时器。 */
  window?: TimerHandle | undefined
  /** 已触发判定、尚未被成功提交消费的轮次，先进先出。 */
  rounds: CollectRound[]
  /** 最早未消费轮次的看门狗。 */
  watchdog?: TimerHandle | undefined
  /** 最早未消费轮次已重触发的次数。 */
  retries: number
  /** 自上一次完全空闲以来进入过轮次的 id。 */
  recent: Set<string>
  /** 最近一条已登记的图片消息；判定投递的 trigger。 */
  trigger?: ImMessage
}

/** 参与官方媒体编号的内容元素；图片只是其中一类。 */
const MEDIA_ELEMENT_TYPES = new Set(['img', 'file', 'audio', 'video'])

function imageOnly(node: Element): boolean {
  if (node.type === 'img') return true
  if (node.type !== 'message') return false
  return node.children.length > 0 && node.children.every(imageOnly)
}

/**
 * 从消息内容树读取图片媒体 id；文件、语音、视频按出现顺序占用编号。
 * @param message - 存储中的 IM 消息。
 * @returns 形如 `12.1` 的图片 id，按首次出现顺序去重。
 */
export function imageIdsOf(message: ImMessage): string[] {
  const ids = new Set<string>()
  let mediaIndex = 0
  const visit = (node: Element): void => {
    if (MEDIA_ELEMENT_TYPES.has(node.type)) mediaIndex += 1
    if (node.type === 'img') ids.add(`${message.seq}.${mediaIndex}`)
    for (const child of node.children) visit(child)
  }
  visit(message.content)
  return [...ids]
}

/**
 * 生成判定 turn 的服务端信号文案；只包含本轮数量与媒体 id。
 * @param round - 待判定的图片轮次。
 * @returns 三行判定信号文本。
 */
export function judgeSignalOf(round: CollectRound): string {
  return [
    `[系统] 已静默收到本轮 ${round.ids.length} 张图片：${round.ids.join('、')}。`,
    '请逐张查看图片并对照角度定义归类，调用 im_media_stage_batch({ items, unassigned, override })；本轮每个图片 id 都必须出现在 items 或 unassigned 中。',
    '若返回的 unprocessed 非空，把这些 id 归类后再次调用。然后按返回的 missing、conflicts、failed、unassigned 回复用户：齐备发汇总确认，否则用一条消息说明缺口、候选与读取失败。',
  ].join('\n')
}

/** 进程内的会话收集账本；状态不持久化，重启后由用户重新发图。 */
export class CollectLedger {
  private readonly options: CollectLedgerOptions
  private readonly sessions = new Map<SessionId, SessionCollect>()
  /** 已接收、尚未结算的投递与通知；dispose 等待它们全部结束后返回。 */
  private readonly flights = new Set<Promise<unknown>>()
  /** 插件卸载标记；置位后拒绝新登记，异步回调不再删除轮次、发送通知或续排定时器。 */
  private disposed = false

  /**
   * 创建收集账本；所有定时器与宿主投递依赖都由配置显式注入。
   * @param options - 窗口、上限与宿主依赖。
   */
  constructor(options: CollectLedgerOptions) {
    this.options = options
  }

  /**
   * 登记图片消息中的媒体 id，并启动或重置静默窗口；达到上限时立即冲刷。
   * 账本卸载后拒绝新登记，不排任何定时器。
   * @param sessionId - 托管会话 id。
   * @param chat - 图片所属聊天。
   * @param ids - 本条消息渲染出的媒体 id。
   * @param message - 最近到达的原始图片消息。
   * @returns nothing。
   */
  record(sessionId: SessionId, chat: ImChatKey, ids: readonly string[], message: ImMessage): void {
    if (this.disposed) return
    const entry = this.entryOf(sessionId, chat)
    if (entry.pending.length === 0 && entry.rounds.length === 0) {
      entry.recent.clear()
      entry.imageDeliveryKeys.clear()
    }
    for (const id of ids) {
      if (!entry.pending.includes(id) && !entry.recent.has(id)) {
        entry.pending.push(id)
        entry.recent.add(id)
      }
    }
    entry.trigger = message
    if (!imageOnly(message.content)) entry.pendingImageKeys = null
    else if (entry.pendingImageKeys !== null) {
      (entry.pendingImageKeys ??= new Set()).add(message.key)
      entry.imageDeliveryKeys.add(message.key)
    }
    if (entry.pending.length >= this.options.maxItems) {
      void this.flush(sessionId)
      return
    }
    this.releaseWindow(entry)
    if (entry.pending.length > 0) {
      entry.window = this.options.clock.setTimer(() => this.flush(sessionId), this.options.windowMs)
    }
    this.deleteIfEmpty(sessionId, entry)
  }

  /**
   * 把待判定图片登记为一个轮次，并等待判定投递完成。
   * @param sessionId - 托管会话 id。
   * @returns 有待判定图片且判定投递成功时为 true。
   */
  async flush(sessionId: SessionId): Promise<boolean> {
    const entry = this.sessions.get(sessionId)
    if (entry === undefined) return false
    this.releaseWindow(entry)
    if (entry.pending.length === 0) {
      this.deleteIfEmpty(sessionId, entry)
      return false
    }
    const round: CollectRound = Object.freeze({
      roundId: randomUUID(),
      ids: Object.freeze([...entry.pending]),
      ...(entry.pendingImageKeys ? { imageMessageKeys: Object.freeze([...entry.pendingImageKeys]) } : {}),
    })
    entry.rounds.push(round)
    if (round.imageMessageKeys !== undefined) {
      entry.imageDeliveryKeys.add('collect:' + round.roundId)
      entry.imageDeliveryKeys.add('collect:' + round.roundId + ':retry')
    }
    entry.pending = []
    delete entry.pendingImageKeys
    for (const id of round.ids) entry.recent.add(id)
    const hadRounds = entry.rounds.length > 1
    try {
      await this.track(this.options.deliver(sessionId, round, judgeSignalOf(round), entry.trigger, false))
    } catch (error: unknown) {
      // 投递失败发生在异步返回之后：只有账本未卸载、条目仍是当前条目且该轮仍在
      // 队列时才能撤销；此间新图或新轮次的登记不受旧失败影响。
      if (!this.stillOwns(sessionId, entry, round)) return false
      this.removeRound(entry, round)
      this.warn('collect delivery failed', error)
      this.deleteIfEmpty(sessionId, entry)
      return false
    }
    if (!this.stillOwns(sessionId, entry, round)) return true
    if (!hadRounds) {
      entry.retries = 0
      this.armWatchdog(sessionId, entry)
    }
    return true
  }

  /**
   * 判断一次异步返回之后，账本仍拥有该会话条目且该轮次仍在队列里；卸载、条目
   * 被清空重建或该轮已被消费都视为不再拥有。
   * @param sessionId - 托管会话 id。
   * @param entry - 发起异步操作时的条目对象。
   * @param round - 发起异步操作时的轮次。
   * @returns 仍拥有时为 true。
   */
  private stillOwns(sessionId: SessionId, entry: SessionCollect, round: CollectRound): boolean {
    return !this.disposed
      && this.sessions.get(sessionId) === entry
      && entry.rounds.includes(round)
  }

  /**
   * 读取队首轮次的快照，不消费也不暴露可变内部状态。
   * @param sessionId - 托管会话 id。
   * @returns 队首轮次；没有未消费轮次时为 undefined。
   */
  peekRound(sessionId: SessionId): CollectRound | undefined {
    const entry = this.sessions.get(sessionId)
    const round = entry?.rounds[0]
    if (entry === undefined || round === undefined) return undefined
    return { ...round, ids: [...round.ids], imageDeliveryKeys: [...entry.imageDeliveryKeys] }
  }

  /**
   * 消费队首轮次；传入其他轮次 id 时不做任何变更。
   * @param sessionId - 托管会话 id。
   * @param roundId - 待消费轮次标识。
   * @returns nothing。
   */
  settleRound(sessionId: SessionId, roundId: string): void {
    const entry = this.sessions.get(sessionId)
    if (entry?.rounds[0]?.roundId !== roundId) return
    this.releaseWatchdog(entry)
    entry.rounds.shift()
    entry.retries = 0
    if (entry.rounds.length > 0) this.armWatchdog(sessionId, entry)
    else this.deleteIfEmpty(sessionId, entry)
  }

  /**
   * 判断媒体 id 是否属于上一次完全空闲以来的某个轮次。
   * @param sessionId - 托管会话 id。
   * @param mediaId - 图片媒体 id。
   * @returns 属于本轮或已触发轮次时为 true。
   */
  isRecent(sessionId: SessionId, mediaId: string): boolean {
    return this.sessions.get(sessionId)?.recent.has(mediaId) === true
  }

  /**
   * 读取窗口内待判定图片数量。
   * @param sessionId - 托管会话 id。
   * @returns 当前待判定数量；会话不存在时为 0。
   */
  pendingCount(sessionId: SessionId): number {
    return this.sessions.get(sessionId)?.pending.length ?? 0
  }

  /**
   * 读取窗口内待判定图片 id 快照。
   * @param sessionId - 托管会话 id。
   * @returns 按到达顺序排列的媒体 id。
   */
  pendingIds(sessionId: SessionId): string[] {
    return [...(this.sessions.get(sessionId)?.pending ?? [])]
  }

  /**
   * 释放会话全部定时器，丢弃窗口、轮次与 recent 记录。
   * @param sessionId - 托管会话 id。
   * @returns nothing。
   */
  clear(sessionId: SessionId): void {
    const entry = this.sessions.get(sessionId)
    if (entry === undefined) return
    this.releaseWindow(entry)
    this.releaseWatchdog(entry)
    this.sessions.delete(sessionId)
  }

  /**
   * 释放所有会话的定时器并清空账本；插件卸载时调用。置位后拒绝新登记，所有
   * 在途异步回调不再续排定时器、删除轮次或发送通知；返回前等待已接收的投递
   * 与通知全部结算。装配层负责在卸载中 await 本返回值。
   * @returns 全部在途投递与通知结算后 resolve。
   */
  async dispose(): Promise<void> {
    this.disposed = true
    for (const sessionId of [...this.sessions.keys()]) this.clear(sessionId)
    await Promise.allSettled([...this.flights])
  }

  /**
   * 登记一次在途投递或通知供 dispose 排空；结算后自动移出，拒绝结果不外泄。
   * @param operation - 在途异步工作。
   * @returns 原 Promise，供调用方按结果分支。
   */
  private track<T>(operation: Promise<T>): Promise<T> {
    this.flights.add(operation)
    void operation.then(
      () => { this.flights.delete(operation) },
      () => { this.flights.delete(operation) },
    )
    return operation
  }

  /** 取会话条目；不存在时创建空条目并沿用本次聊天键。 */
  private entryOf(sessionId: SessionId, chat: ImChatKey): SessionCollect {
    const existing = this.sessions.get(sessionId)
    if (existing !== undefined) {
      existing.chat = chat
      return existing
    }
    const created: SessionCollect = {
      chat,
      pending: [],
      imageDeliveryKeys: new Set(),
      rounds: [],
      retries: 0,
      recent: new Set<string>(),
    }
    this.sessions.set(sessionId, created)
    return created
  }

  /** 启动队首轮次看门狗；保留当前重试状态，避免同一次放弃被重复延期。 */
  private armWatchdog(sessionId: SessionId, entry: SessionCollect): void {
    this.releaseWatchdog(entry)
    entry.watchdog = this.options.clock.setTimer(() => this.onWatchdog(sessionId, entry), this.options.judgeTimeoutMs)
  }

  /** 到期后重投队首轮次一次；仍失败或未消费时放弃并通知聊天。 */
  private async onWatchdog(sessionId: SessionId, entry: SessionCollect): Promise<void> {
    if (this.disposed || this.sessions.get(sessionId) !== entry) return
    const handle = entry.watchdog
    entry.watchdog = undefined
    if (handle !== undefined) this.options.clock.clearTimer(handle)
    const round = entry.rounds[0]
    if (round === undefined) return
    if (entry.retries === 0) {
      entry.retries = 1
      try {
        await this.track(this.options.deliver(sessionId, round, judgeSignalOf(round), entry.trigger, true))
      } catch (error: unknown) {
        // 重投失败发生在异步返回之后：先核对所有权，不删新登记的轮次。
        if (this.stillOwns(sessionId, entry, round)) {
          this.removeRound(entry, round)
          entry.retries = 0
        }
        this.warn('collect retry delivery failed', error)
      }
      this.settleWatchdogState(sessionId, entry)
      return
    }
    this.removeRound(entry, round)
    entry.retries = 0
    try {
      await this.track(this.options.send(entry.chat, '图片已收到，但自动整理没有完成，请重新发送图片', sessionId))
    } catch (error: unknown) {
      this.warn('collect timeout notice failed', error)
    }
    this.settleWatchdogState(sessionId, entry)
  }

  /**
   * 根据剩余轮次与窗口恢复或释放看门狗，并清理完全空闲的条目；卸载后或条目已
   * 被清空重建时不再为旧条目续排，避免旧投递结束复活已释放轮次的看门狗。
   */
  private settleWatchdogState(sessionId: SessionId, entry: SessionCollect): void {
    if (this.disposed || this.sessions.get(sessionId) !== entry) return
    if (entry.rounds.length > 0) {
      this.armWatchdog(sessionId, entry)
      return
    }
    this.releaseWatchdog(entry)
    this.deleteIfEmpty(sessionId, entry)
  }

  /** 从轮次队列移除指定轮次。 */
  private removeRound(entry: SessionCollect, round: CollectRound): void {
    entry.rounds = entry.rounds.filter(item => item !== round)
  }

  /** 清理空条目，保证空闲会话不留在内存账本中。 */
  private deleteIfEmpty(sessionId: SessionId, entry: SessionCollect): void {
    if (entry.pending.length === 0 && entry.rounds.length === 0) this.sessions.delete(sessionId)
  }

  /** 释放静默窗口句柄。 */
  private releaseWindow(entry: SessionCollect): void {
    const handle = entry.window
    entry.window = undefined
    if (handle !== undefined) this.options.clock.clearTimer(handle)
  }

  /** 释放看门狗句柄。 */
  private releaseWatchdog(entry: SessionCollect): void {
    const handle = entry.watchdog
    entry.watchdog = undefined
    if (handle !== undefined) this.options.clock.clearTimer(handle)
  }

  /** 用错误名记录告警，不回显消息原文或媒体内容。 */
  private warn(reason: string, error: unknown): void {
    this.options.logger?.warn(`yootun-im-weixin-video: ${reason}: ${error instanceof Error ? error.name : 'UnknownError'}`)
  }
}
