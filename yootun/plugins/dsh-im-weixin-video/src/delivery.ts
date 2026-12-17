/**
 * 微信视频工作流的出站分件账本：宿主是固定回复的唯一发送者。每个分件按
 * 「草稿或操作 id + 分件种类 + 尝试号」派生稳定的 IM 回执键；预占在首个异步
 * 落盘之前同步登记，同拍并发的同件调用按载荷合并或明确冲突；发送前把
 * `sending` 落盘（操作相关分件经注入的持久化面），回执落地后按状态推进并再落
 * 盘，确认回执以落盘为准：落盘成功才把确认事实写进内存，挂起或失败期间同件
 * 重入按待核对处理，不得报 confirmed。确认过的分件不再发送；回执不明、部分
 * 送达、发送中断或抛错的同一尝试收场为待核对，不自动重发；正文明确未发时把
 * 完整正文与确认行合并重发一次，载荷冲突不算明确未发，不改发合并版、不改号
 * 补发。整份编排（汇总正文、确认行、合并版与仅确认行补发）在入口锁定当时的
 * 完整出站身份——会话记录 id、代次、可写主聊天与归属材料摘要（值拷贝，敏感
 * 成分只存摘要）——每件入口、发送前落盘之后、补发与合并版重入、最终回执后
 * 逐项复核；收图窗口在每件发送前的最后异步间隙（预占落盘返回后、真实发送
 * 前）复核，漂移时该件停在 `sending` 待核对，不发送也不回退补发旧版核对单；
 * 任一成分变化后不再投递任何目标，落盘等待期间变化同样拦截，旧结
 * 果不当新身份的展示授权；同一归属的
 * 分件事实绑定首次预占时的身份，身份漂移后的重入不按已发处理也不再发送。官
 * 方会话读取沿父链回溯，账本逐次核对返回记录恰为目标会话，不借父身份投递；
 * 可写主绑定必须唯一，多条并存时按无绑定明确未发。直发文本始终使用会话可写
 * 主绑定，不接受指定聊天。卸载等待挂起的落盘、直发与
 * 文件结算收场，关闭后拒绝新工作，无预占记录不补造已发结算；
 * 发送前复核等待期间释放的编排，放行后不再发起该件的真实发送。
 * @module
 */
import { h } from '@deepseek-ai/cordis-plugin-im-core'
import type { Element } from '@deepseek-ai/cordis-plugin-im-core'
import type { ImApi, ImChatKey, ImSendResult, ImSessionRecord } from '@deepseek-ai/dsh-im'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { payloadDigestOf, sendOperationIdOf, sessionOwnershipOf, type DeliveryPart, type DeliveryPartKind, type OperationOwnership } from './operation-store.ts'
import { LatencyObserver } from './timing.ts'

/** 载荷冲突的稳定原因值：同件不同内容不发送、不合并、不覆盖原结果。 */
export const PAYLOAD_CONFLICT_REASON = 'payload_conflict'

/** 中途复核不通过的稳定原因：草稿或收图窗口漂移后不再继续汇总编排——件间复核不通过时后续件不再派发，分件发送前最后间隙复核不通过时该件停在 `sending` 待核对。 */
export const SUMMARY_RECHECK_REASON = 'summary_recheck_failed'

/**
 * 一次编排入口锁定的出站身份：会话记录 id、代次、可写主聊天与归属材料摘要。
 * 全部为入口时刻从宿主记录取出的值拷贝（归属敏感成分只存摘要，不存明文），
 * 记录此后被替换或原地修改都不影响已锁定身份。整份编排的每一件都以它为投递
 * 资格；每件入口、发送前落盘之后、补发与合并版重入、最终回执后与当前会话记
 * 录逐项复核，任一成分不一致即停。
 */
export interface DeliveryIdentity {
  /** 锁定时会话记录的 id；会话记录缺席时为 undefined。 */
  readonly sessionId: string | undefined
  /** 锁定时的会话代次；会话记录缺席时为 undefined。 */
  readonly generation: number | undefined
  /** 锁定时的可写主绑定聊天；无可写主绑定或多条并存不选定目标时为 undefined。 */
  readonly chat: ImChatKey | undefined
  /** 锁定时固化的会话归属材料；会话记录缺席时为 undefined。 */
  readonly ownership: OperationOwnership | undefined
}

/** 分件账本的宿主发送面。 */
export interface DeliveryHost {
  /**
   * IM 发送与会话读取。`sessions.of` 传官方沿父链回溯的会话读取：对 subagent
   * 会话它返回最近的宿主祖先记录，因此账本对返回记录逐次核对 `sessionId` 恰为
   * 请求会话，不匹配的记录按缺席处理，不借父身份投递。
   */
  readonly im: Pick<ImApi, 'send'> & { readonly sessions: { of(sessionId: string): ImSessionRecord | undefined } }
}

/** 操作相关分件的持久化面；由根服务注入，草稿分件不落操作账本。 */
export interface DeliveryPartSink {
  /**
   * 把一个分件的当前状态落盘。
   * @param ownerKey - 分件归属键；操作分件即意图 id。
   * @param part - 分件的完整当前状态。
   * @returns 落盘成功为 true；false 时发送被阻止（发送前）或只保留内存事实（结算后）。
   */
  persist(ownerKey: string, part: DeliveryPart): Promise<boolean>
}

/** 一次分件发送的结算。 */
export type PartOutcome =
  | { readonly status: 'confirmed' | 'already_sent' }
  | { readonly status: 'failed'; readonly reason?: string }
  | { readonly status: 'partial' | 'uncertain'; readonly reason?: string }

/** 发送前登记的结论；不得发送时给出原因，调用方不再发起真实发送。 */
export type BeginPartOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'already_sent' | 'unsettled' | 'payload_conflict' | 'persist_failed' | 'disposed' }

/** 一次会话的分件键前缀：草稿分件用 draft 前缀，操作分件用意图 id。 */
export type PartOwner = {
  /** 分件归属键。 */
  readonly ownerKey: string
  /** 托管会话 id。 */
  readonly sessionId: SessionId | string
  /**
   * 编排入口锁定的出站身份；整份编排的每一件都携带同一份。缺席时本件入口现场
   * 锁定，仅供单件调用使用。
   */
  readonly identity?: DeliveryIdentity
}

/**
 * 汇总分件的尝试号计划：编排每派一件时取一次。缺省为判图汇总的固定计划；显
 * 式重显等入口传入按归属递增的实现，用户主动重显不命中原回执去重。
 */
export interface SummaryAttemptPlan {
  /** 汇总正文的尝试号。 */
  body(): number
  /** 确认行的尝试号。 */
  confirm(): number
  /** 确认行补发的尝试号；仅在确认行明确未发时取。 */
  retry(): number
  /** 合并版的尝试号；仅在正文明确未发时取。 */
  merged(): number
}

/** 判图汇总的固定尝试号计划：同一归属只发一轮，重入按去重处理。 */
const FIXED_SUMMARY_ATTEMPTS: SummaryAttemptPlan = { body: () => 1, confirm: () => 1, retry: () => 2, merged: () => 1 }

/** sendText 的选项；注入字段供测试复用。直发目标始终是会话可写主绑定，不接受指定聊天。 */
export interface SendTextOptions {
  /** IM 发送去重 id。 */
  readonly operationId?: string
  /** 发起真实发送时的回调；用于时延分段。 */
  readonly onSend?: () => void
  /** 测试注入的发送面；缺省走宿主 IM。 */
  readonly send?: (chat: ImChatKey) => Promise<ImSendResult>
}

/** 不得再发送的分件状态集合；去重命中读取原结果，不把去重当发送失败。 */
const SETTLED_UNSUCCESSFUL_STATES: readonly DeliveryPart['state'][] = Object.freeze(['sending', 'uncertain', 'partial', 'failed'])

/**
 * 分件账本。内存持有分件状态与去重事实；操作相关分件经注入的持久化面随操作
 * 记录受控持久化，草稿分件（汇总两条）与展示资格一起由会话草稿状态持有。
 * 重启后由协调器用持久化分件重建去重事实（`seedPart`）。预占（`sending` 记入
 * 内存）在首个异步落盘之前同步完成，同拍并发的同件调用据此合并或冲突；在途
 * 编排（含挂起的落盘与真实发送）登记在排空集合中，卸载等待其收场。
 */
export class DeliveryLedger {
  readonly #parts = new Map<string, DeliveryPart>()
  /** 每个在途分件的合并句柄；同件并发调用共享同一次回执。 */
  readonly #inflight = new Map<string, Promise<PartOutcome>>()
  /** 需要卸载等待收场的在途编排；含挂起的发送前落盘与真实发送。 */
  readonly #pending = new Set<Promise<unknown>>()
  /** 每个归属下各分件种类的最大已用尝试号；补发从这里取下一个尝试号。 */
  readonly #attempts = new Map<string, number>()
  /** 每个归属键首次预占时的出站身份；身份漂移后的重入不按已发处理。进程内存活。 */
  readonly #identities = new Map<string, DeliveryIdentity>()
  readonly #host: DeliveryHost
  readonly #now: () => number
  readonly #observer: LatencyObserver | undefined
  readonly #sink: DeliveryPartSink | undefined
  #disposed = false

  /**
   * 创建分件账本。
   * @param host - 宿主发送面。
   * @param now - 测试注入时钟。
   * @param observer - 可选的时延观测面；分件发送路径用它记录 ready→im_send→回执分段。
   * @param sink - 可选的操作分件持久化面；缺席时只存活于进程。
   */
  constructor(host: DeliveryHost, now: () => number = Date.now, observer?: LatencyObserver, sink?: DeliveryPartSink) {
    this.#host = host
    this.#now = now
    this.#observer = observer
    this.#sink = sink
  }

  /**
   * 读取一个分件的最近状态。
   * @param ownerKey - 分件归属键。
   * @param kind - 分件种类。
   * @param attempt - 尝试号。
   * @returns 分件记录；缺席时为 undefined。
   */
  partOf(ownerKey: string, kind: DeliveryPartKind, attempt = 1): DeliveryPart | undefined {
    return this.#parts.get(sendOperationIdOf(ownerKey, kind, attempt))
  }

  /**
   * 用持久化分件重建去重事实；重启后已确认与已尝试的分件不再重复发送。
   * @param ownerKey - 分件归属键。
   * @param part - 持久化记录中的分件。
   * @returns nothing。
   */
  seedPart(ownerKey: string, part: DeliveryPart): void {
    if (!this.#parts.has(part.sendOperationId)) this.#parts.set(part.sendOperationId, part)
    const key = `${ownerKey}\u0000${part.kind}`
    this.#attempts.set(key, Math.max(this.#attempts.get(key) ?? 0, part.attempt))
  }

  /**
   * 读取一个归属下某分件种类的最大已用尝试号；补发分件用「最大号 + 1」。
   * @param ownerKey - 分件归属键。
   * @param kind - 分件种类。
   * @returns 最大已用尝试号；没有记录时为 0。
   */
  lastAttemptOf(ownerKey: string, kind: DeliveryPartKind): number {
    return this.#attempts.get(`${ownerKey}\u0000${kind}`) ?? 0
  }

  /**
   * 读取分段观测器的当前单调毫秒读数；业务分支在事实确定时刻预取它作为
   * `publishTextPart` / `publishSummary` 的分段起点。观测面缺席时为 undefined，
   * 调用方按缺省起点（分段入口）计时。
   * @returns 单调毫秒读数；观测面缺席时为 undefined。
   */
  observerNowMs(): number | undefined {
    return this.#observer?.now()
  }

  /**
   * 向会话可写主绑定发送一条纯文本固定回复；与既有底层发送策略、限频一致。
   * 直发不接受指定聊天：携带 `chat` 的调用按发送失败返回，不触碰平台；没有
   * 可写主绑定时同样按发送失败返回。在途发送登记进排空集合，卸载等待其收场；
   * 传输异常没有回执，收场为不明结果，不向调用方抛出。
   * @param sessionId - 托管会话 id。
   * @param text - 完整文本。
   * @param options - 发送选项；测试注入回执。
   * @returns 平台回执。
   */
  async sendText(sessionId: string, text: string, options?: SendTextOptions): Promise<ImSendResult> {
    if (this.#disposed) return { status: 'failed', error: 'ledger_disposed' }
    // 直发不接受指定聊天：类型面已无 chat 字段，这里拦截 JS 调用面的携带值。
    if (options !== undefined && 'chat' in options) return { status: 'failed', error: 'direct send must use the writable home binding' }
    const chat = this.#identityOf(sessionId).chat
    if (chat === undefined) return { status: 'failed', error: 'no writable home binding' }
    const sending = this.#sendTo(chat, sessionId, text, options).catch(() => ({ status: 'uncertain' as const, error: 'send interrupted' }))
    this.#pending.add(sending)
    void sending.then(() => this.#pending.delete(sending))
    return sending
  }

  /** 向已解析的目标聊天发送一条纯文本；不再解析绑定，供编排路径复用。 */
  #sendTo(chat: ImChatKey, sessionId: string, text: string, options?: SendTextOptions): Promise<ImSendResult> {
    const content = h('message', h.text(text))
    const send = options?.send ?? ((target: ImChatKey) => {
      options?.onSend?.()
      return this.#host.im.send(target, content, {
        ...(options?.operationId === undefined ? {} : { operationId: options.operationId }),
        session: sessionId as SessionId,
      })
    })
    return send(chat)
  }

  /**
   * 按分件协议发送一条文本分件：同件在途合并、确认命中返回已发、回执不明不
   * 自动重发；发送前同步预占并落盘 `sending`，落盘失败不发送，回执落地后推进
   * 状态并再落盘（确认回执未落盘收场为不明，重入不报已发）。投递身份取编排
   * 入口锁定的 `owner.identity`，缺席时在本同步入口现场锁定；真实发送前重新
   * 核对，挂起落盘期间换绑、撤权、换代或收图窗口漂移后不再发送，发送前复核
   * 等待期间账本释放的同样停在 sending 待核对、放行后不发起该件的真实发送。
   * 发送抛错收场为不明，不向调用方抛出。
   * @param owner - 分件归属；整份编排的每一件携带同一份锁定身份。
   * @param kind - 分件种类。
   * @param text - 分件完整文本。
   * @param attempt - 尝试号；补发使用新尝试号。
   * @param scene - 时延观测的场景名；缺省按分件种类记录。
   * @param preSendRecheck - 发送前的收图窗口复核；在预占落盘返回后的最后异步
   *   间隙调用，返回 false 时该件停在 `sending` 待核对，不发送。去重命中与在
   *   途合并不产生真实发送，不复核。
   * @param readyAtMs - 调用方在业务事实确定时刻预取的单调毫秒读数（观测器的
   *   `now`）；传入时分段以它为起点，其前的业务落盘等待计入分段。缺省以分段
   *   入口为起点。
   * @param onConfirmedReceipt - 本件平台确认回执取得时刻（结算落盘之前）的一次
   *   回调；携带观测器当前读数，观测面缺席为 undefined。调用方用它锁定下一件
   *   的分段起点，不改变本件的发送与结算。
   * @returns 分件结算。
   */
  publishTextPart(owner: PartOwner, kind: DeliveryPartKind, text: string, attempt = 1, scene?: string, preSendRecheck?: () => Promise<boolean> | boolean, readyAtMs?: number, onConfirmedReceipt?: (readyAtMs: number | undefined) => void): Promise<PartOutcome> {
    // 调用方在业务事实确定后立即进入本函数：分段起点为调用方锁定的就绪时刻
    // （`readyAtMs`），缺省即本调用入口；发送前的落盘、排队与发送都计入分段
    // （实施单 §3.11）；去重命中不结算分段，不产生样本。
    const locked = owner.identity ?? this.#identityOf(String(owner.sessionId))
    const sendOperationId = sendOperationIdOf(owner.ownerKey, kind, attempt)
    const segment = this.#observer?.begin(sendOperationId, scene ?? kind, readyAtMs)
    const chat = locked.chat
    return this.#dispatchPart({ ...owner, identity: locked }, kind, attempt, payloadDigestOf(text), locked, id => {
      const receipt = chat === undefined
        ? Promise.resolve({ status: 'failed' as const, error: 'no writable home binding' })
        : this.#sendTo(chat, String(owner.sessionId), text, { operationId: id, onSend: () => segment?.markSend() })
      return receipt.then(
        result => {
          segment?.settleReceipt(result.status, clientRefOf(result))
          return result
        },
        error => {
          segment?.settleReceipt('uncertain')
          throw error
        },
      )
    }, preSendRecheck, onConfirmedReceipt)
  }

  /**
   * 汇总两条分件的完整编排：正文先发，确认行随后；正文明确未发时把完整正文
   * 与确认行合并成一条重发一次；正文已发而确认行明确未发时仅对确认行补发一次；
   * 回执不明或载荷冲突时保留待核对，不自动补发——载荷冲突不是「明确未发」，
   * 不改发合并版，也不改号补发确认行。编排入口锁定会话代次与可写主聊天，任
   * 一件发送前与最终回执后复核；换绑或换代后不再投递任何目标，同一归属已有
   * 另一身份的分件事实时重入也按身份漂移拒绝。每个汇总分件在 `sending` 预占
   * 落盘返回后的最后异步间隙复核 `recheck`，复核通过才发起该件的真实发送，正
   * 文初发、确认行初发、合并件与补发件的预占落盘等待期间到图同样被拦截，被
   * 拦分件停在 `sending` 待核对（不报明确未发，不引发旧版核对单的回退补发）；
   * 正文回执落地之后、确认行发送之前调用 `recheck`，草稿或收图窗口在此期间
   * 变化时确认行不再继续，半份汇总不构成展示；合并版与确认行补发派发前各复
   * 核一次，正文或初发确认行发送期间的漂移同样阻止补发旧版核对单；去重命中
   * 与在途合并不产生真实发送，不再复核。初发资格仍由调用方在编排入口按统一
   * 资格检查（含收图窗口）核定，发送前复核只覆盖入口检查之后的等待间隙。
   * `identityStable` 为 false 时调用方
   * 不得把本次结果当作展示授权或收尾依据。
   * @param owner - 草稿分件归属。
   * @param body - 汇总正文（不含确认行）。
   * @param confirmLine - 确认行。
   * @param scenes - 正文与确认行的观测场景名；缺省按分件种类记录。
   * @param attempts - 尝试号计划；缺省为判图汇总的固定计划。
   * @param recheck - 件间与每件发送前的中途复核；返回 false 时不派发后续件、
   *   不补发、不发合并版，已预占分件停在 `sending` 待核对。
   * @param readyAtMs - 调用方在 `ReviewSpec` 确定时刻预取的单调毫秒读数；正文
   *   首件的分段以它为起点，其后的渲染外计与编排等待计入分段。补发不沿用。
   * @returns 正文与确认行的最终状态与收场身份复核结论。
   */
  async publishSummary(
    owner: PartOwner,
    body: string,
    confirmLine: string,
    scenes?: { body?: string; confirm?: string },
    attempts: SummaryAttemptPlan = FIXED_SUMMARY_ATTEMPTS,
    recheck?: () => Promise<boolean> | boolean,
    readyAtMs?: number,
  ): Promise<{ body: PartOutcome; confirm: PartOutcome; identityStable: boolean }> {
    const sessionId = String(owner.sessionId)
    const locked = owner.identity ?? this.#identityOf(sessionId)
    const ownerLocked: PartOwner = { ...owner, identity: locked }
    const drift = this.#entryDriftOf(owner.ownerKey, sessionId, locked)
    const parts = drift === undefined
      ? await this.#publishSummaryParts(ownerLocked, body, confirmLine, scenes, attempts, recheck, readyAtMs)
      : { body: { status: 'failed' as const, reason: drift }, confirm: { status: 'failed' as const, reason: drift } }
    // 收场复核:入口身份与当前一致且没有归属身份冲突,本次编排才可授展示。
    return { ...parts, identityStable: drift === undefined && sameIdentityOf(locked, this.#identityOf(sessionId)) }
  }

  /** 汇总分件的派发顺序：正文 → 中途复核 → 确认行/合并版/仅确认行补发；每件真实发送前（预占落盘返回后的最后间隙）各复核一次，载荷冲突不补发。初发前的资格复核由调用方的统一资格检查承担。 */
  async #publishSummaryParts(
    owner: PartOwner,
    body: string,
    confirmLine: string,
    scenes: { body?: string; confirm?: string } | undefined,
    attempts: SummaryAttemptPlan,
    recheck: (() => Promise<boolean> | boolean) | undefined,
    readyAtMs?: number,
  ): Promise<{ body: PartOutcome; confirm: PartOutcome }> {
    // 确认行的业务就绪锁定在上一正文确认回执取得时（结算落盘之前）：正文确认
    // 的结算落盘等待由此计入确认行分段（验收单 §4.1）。正文未按确认回执收场
    // （去重已发、明确未发走合并版）时保持回执返回后的首次读数。
    let confirmedReceiptReadyAtMs: number | undefined
    const bodyOutcome = await this.publishTextPart(owner, 'summary_body', body, attempts.body(), scenes?.body, recheck, readyAtMs, readyAtMsOf => { confirmedReceiptReadyAtMs = readyAtMsOf })
    if (bodyOutcome.status === 'confirmed' || bodyOutcome.status === 'already_sent') {
      const confirmReadyAtMs = confirmedReceiptReadyAtMs ?? this.#observer?.now()
      // 正文回执与确认行之间草稿或收图窗口可能已变化：复核不通过时确认行不再
      // 继续，半份汇总不得冒充完整核对单，也不构成展示授权。
      if (await recheck?.() === false) {
        return { body: bodyOutcome, confirm: { status: 'failed', reason: SUMMARY_RECHECK_REASON } }
      }
      const confirm = await this.publishTextPart(owner, 'summary_confirm', confirmLine, attempts.confirm(), scenes?.confirm, recheck, confirmReadyAtMs)
      if (confirm.status === 'failed' && confirm.reason !== PAYLOAD_CONFLICT_REASON) {
        // 只补发一次确认行；载荷冲突不改号再发，正文保持已发布事实，不再重发正文。
        // 补发前再复核一次：初发确认行回执期间窗口或草稿可能已变化，漂移后不补发。
        if (await recheck?.() === false) {
          return { body: bodyOutcome, confirm }
        }
        const retry = await this.publishTextPart(owner, 'summary_confirm', confirmLine, attempts.retry(), undefined, recheck)
        return { body: bodyOutcome, confirm: retry.status === 'failed' ? confirm : retry }
      }
      return { body: bodyOutcome, confirm }
    }
    if (bodyOutcome.status === 'failed' && bodyOutcome.reason === PAYLOAD_CONFLICT_REASON) {
      // 载荷冲突连确认行也不发，避免把换版内容冒充原版展示。
      return { body: bodyOutcome, confirm: { status: 'failed', reason: PAYLOAD_CONFLICT_REASON } }
    }
    if (bodyOutcome.status === 'failed') {
      // 正文可证未发：完整正文与确认行合并成一条，使用独立分件种类一次。合并版
      // 发送前复核：正文发送期间草稿或收图窗口已变化时，未发也不补发旧版核对单。
      if (await recheck?.() === false) {
        return { body: bodyOutcome, confirm: { status: 'failed', reason: SUMMARY_RECHECK_REASON } }
      }
      const merged = await this.publishTextPart(owner, 'merged_summary', `${body}\n${confirmLine}`, attempts.merged(), undefined, recheck)
      if (merged.status === 'confirmed' || merged.status === 'already_sent') {
        // 合并分件已送达：正文与确认行都随这一条到达，重入按两件已发处理。
        return { body: { status: merged.status }, confirm: { status: merged.status } }
      }
      return { body: bodyOutcome, confirm: merged }
    }
    // partial / uncertain：保留待核对，不自动重发或合并。
    return { body: bodyOutcome, confirm: { status: 'uncertain', reason: 'summary body unsettled' } }
  }

  /**
   * 文件分件的发送前登记：同步预占 `sending` 并落盘后调用方才发起真实下载与
   * 发送；去重命中、在途未决或落盘失败时不得发送。同拍并发对同一发送键只有
   * 一个登记成功。持久化抛错按落盘失败收场，不向调用方抛出。
   * @param owner - 操作分件归属。
   * @param kind - 分件种类（文件或链接）。
   * @param attempt - 尝试号。
   * @param digest - 载荷摘要；重发同一尝试必须逐字同载荷。
   * @returns 登记结论。
   */
  async beginPart(owner: PartOwner, kind: DeliveryPartKind, attempt: number, digest: string): Promise<BeginPartOutcome> {
    const sendOperationId = sendOperationIdOf(owner.ownerKey, kind, attempt)
    if (this.#disposed) return { ok: false, reason: 'disposed' }
    const existing = this.#parts.get(sendOperationId)
    if (existing !== undefined) {
      // 已有登记的同一分件不再二次登记：确认过按去重与载荷核对；其余状态在途
      // 或已结算未决，都不允许再次发起发送。
      if (existing.state === 'confirmed') return existing.payloadDigest === digest ? { ok: false, reason: 'already_sent' } : { ok: false, reason: PAYLOAD_CONFLICT_REASON }
      return { ok: false, reason: 'unsettled' }
    }
    const planned: DeliveryPart = { kind, attempt, sendOperationId, payloadDigest: digest, state: 'sending', updatedAt: this.#now() }
    this.#parts.set(sendOperationId, planned)
    this.#noteAttempt(owner.ownerKey, kind, attempt)
    const registering = (async (): Promise<BeginPartOutcome> => {
      try {
        if (!await this.#persist(owner.ownerKey, planned)) {
          this.#parts.delete(sendOperationId)
          return { ok: false, reason: 'persist_failed' }
        }
      } catch {
        // 持久化抛错按落盘失败收场：回滚预占、不发送，也不向调用方抛出。
        this.#parts.delete(sendOperationId)
        return { ok: false, reason: 'persist_failed' }
      }
      if (this.#disposed) return { ok: false, reason: 'disposed' }
      return { ok: true }
    })()
    this.#pending.add(registering)
    void registering.then(() => this.#pending.delete(registering))
    return registering
  }

  /**
   * 结算一次文件或链接分件的回执并落盘；发送发生在账本外，这里只推进状态。
   * 只结算已预占的分件：账本已释放或没有 `sending` 预占记录时不落盘、不补造
   * 已发结算，按待核对收场。结算落盘登记进排空集合，卸载等待其收场。
   * @param owner - 操作分件归属。
   * @param kind - 分件种类。
   * @param attempt - 尝试号。
   * @param receipt - IM 回执。
   * @returns 分件结算。
   */
  async settlePart(owner: PartOwner, kind: DeliveryPartKind, attempt: number, receipt: ImSendResult): Promise<PartOutcome> {
    const sendOperationId = sendOperationIdOf(owner.ownerKey, kind, attempt)
    const begun = this.#parts.get(sendOperationId)
    if (this.#disposed || begun === undefined) {
      return { status: 'uncertain', reason: this.#disposed ? 'ledger_disposed' : 'unrecorded_part' }
    }
    this.#noteAttempt(owner.ownerKey, kind, attempt)
    const settling = this.#settle(owner, begun, receipt)
    this.#pending.add(settling)
    void settling.then(() => this.#pending.delete(settling))
    return settling
  }

  /**
   * 释放账本：先拒绝一切新发送，再等待挂起的发送前落盘与在途真实发送收场，
   * 最后清内存索引。操作相关分件状态已随操作记录持久化；释放返回后不再有新
   * 的发送、落盘或对宿主发送面的触碰。
   */
  async dispose(): Promise<void> {
    this.#disposed = true
    await Promise.allSettled([...this.#pending])
    this.#parts.clear()
    this.#inflight.clear()
    this.#attempts.clear()
    this.#identities.clear()
    this.#pending.clear()
  }

  /** 分件发送的公共路径：身份复核 → 同步预占 → 去重与在途合并 → 发送前落盘 → 窗口复核 → 复核目标与卸载状态 → 发送 → 结算落盘。 */
  async #dispatchPart(owner: PartOwner, kind: DeliveryPartKind, attempt: number, digest: string, locked: DeliveryIdentity, send: (sendOperationId: string) => Promise<ImSendResult>, preSendRecheck?: () => Promise<boolean> | boolean, onConfirmedReceipt?: (readyAtMs: number | undefined) => void): Promise<PartOutcome> {
    const sendOperationId = sendOperationIdOf(owner.ownerKey, kind, attempt)
    if (this.#disposed) return { status: 'failed', reason: 'ledger_disposed' }
    // 编排入口锁定的身份已漂移：不再投递任何目标，也不把旧结果给新身份；
    // 同一归属已有另一身份的分件事实时，重入不得按已发处理。
    const drift = this.#entryDriftOf(owner.ownerKey, String(owner.sessionId), locked)
    if (drift !== undefined) return { status: 'failed', reason: drift }
    const existing = this.#parts.get(sendOperationId)
    if (existing !== undefined) {
      if (existing.state === 'confirmed') {
        return existing.payloadDigest === digest ? { status: 'already_sent' } : { status: 'failed', reason: PAYLOAD_CONFLICT_REASON }
      }
      if (existing.state === 'sending') {
        // 预占已落记录：同载荷与在途合并为同一次回执，异载荷明确冲突不发送；
        // 无在途编排的 sending 来自重启恢复，按待核对处理，不自动重发。
        if (existing.payloadDigest !== digest) return { status: 'failed', reason: PAYLOAD_CONFLICT_REASON }
        return this.#inflight.get(sendOperationId) ?? { status: 'uncertain', reason: 'unsettled_receipt' }
      }
      if (existing.payloadDigest !== digest) return { status: 'failed', reason: PAYLOAD_CONFLICT_REASON }
      if (SETTLED_UNSUCCESSFUL_STATES.includes(existing.state)) return outcomeOfPart(existing)
    }
    // 预占必须在首个异步落盘之前同步完成：同拍并发的第二调用据此合并或冲突，
    // 不会形成第二次真实发送。
    const planned: DeliveryPart = { kind, attempt, sendOperationId, payloadDigest: digest, state: 'sending', updatedAt: this.#now() }
    this.#parts.set(sendOperationId, planned)
    this.#identities.set(owner.ownerKey, locked)
    this.#noteAttempt(owner.ownerKey, kind, attempt)
    const merged = Promise.withResolvers<PartOutcome>()
    this.#inflight.set(sendOperationId, merged.promise)
    const execution = this.#runPart(owner, planned, locked, send, preSendRecheck, onConfirmedReceipt)
    this.#pending.add(execution)
    // 在途编排按「全量收场为不明」实现，不会拒绝；拒绝分支仅在收场保证被破坏
    // 时把合并调用者也收场为不明，避免悬挂。
    void execution.then(
      outcome => {
        this.#dropInflight(sendOperationId, merged.promise)
        this.#pending.delete(execution)
        merged.resolve(outcome)
      },
      () => {
        this.#dropInflight(sendOperationId, merged.promise)
        this.#pending.delete(execution)
        merged.resolve({ status: 'uncertain', reason: 'delivery interrupted' })
      },
    )
    return execution
  }

  /** 在途编排收场后移除合并句柄；已被新预占替换的句柄不覆盖。 */
  #dropInflight(sendOperationId: string, merged: Promise<PartOutcome>): void {
    if (this.#inflight.get(sendOperationId) === merged) this.#inflight.delete(sendOperationId)
  }

  /** 一次分件的完整编排：发送前落盘 → 窗口复核 → 复核锁定身份与卸载状态 → 未被拦截才发送 → 回执取得（先于结算落盘通知调用方）→ 回执结算；窗口复核是发送前最后一个 await，身份与卸载状态在其后同步复核，不因彼此的 await 漂移。 */
  async #runPart(owner: PartOwner, planned: DeliveryPart, locked: DeliveryIdentity, send: (sendOperationId: string) => Promise<ImSendResult>, preSendRecheck?: () => Promise<boolean> | boolean, onConfirmedReceipt?: (readyAtMs: number | undefined) => void): Promise<PartOutcome> {
    try {
      if (!await this.#persist(owner.ownerKey, planned)) {
        // 发送前落盘失败：回滚预占并阻止发送，宁可待核对不可中断后重复投递。
        this.#parts.delete(planned.sendOperationId)
        return { status: 'uncertain', reason: 'storage_unavailable' }
      }
      if (this.#disposed) {
        // 卸载等待期间完成的落盘：真实发送未启动，分件停在 sending 待核对。
        return { status: 'uncertain', reason: 'ledger_disposed' }
      }
      if (await preSendRecheck?.() === false) {
        // 预占落盘等待期间收图窗口漂移：预占已落盘，分件停在 sending 待核对，
        // 不回滚、不报明确未发，编排不得把待核对当明确未发触发回退补发。
        return { status: 'uncertain', reason: SUMMARY_RECHECK_REASON }
      }
      const current = this.#identityOf(String(owner.sessionId))
      if (!sameIdentityOf(locked, current)) {
        // 挂起落盘期间换代、撤权或换绑：既不发原聊天也不发新聊天，分件停在 sending 待核对。
        // 入口就没有可写主绑定时锁定与复核都为 undefined，走发送面的明确未发分支。
        return { status: 'uncertain', reason: identityDriftReasonOf(locked, current) }
      }
      if (this.#disposed) {
        // 发送前复核等待期间账本已释放：真实发送未启动，分件停在 sending 待核对。
        return { status: 'uncertain', reason: 'ledger_disposed' }
      }
      const receipt = await send(planned.sendOperationId)
      // 确认回执已取得：先于结算落盘把观测器读数交给调用方，结算落盘等待由此
      // 计入接收端的下一段分段起点（验收单 §4.1）；去重与在途合并不经过这里。
      if (receipt.status === 'confirmed') onConfirmedReceipt?.(this.#observer?.now())
      return await this.#settle(owner, planned, receipt)
    } catch {
      // 无回执或结算中断：结果未知，按待核对收场；不把异常当发送失败上抛，原文不进结果。
      return { status: 'uncertain', reason: 'delivery interrupted' }
    }
  }

  /**
   * 编排入口的身份漂移结论：锁定的身份与当前会话记录不一致，或该归属已有另一
   * 身份的分件事实时返回稳定原因，调用方不得再投递任何目标；身份一致时为
   * undefined。
   */
  #entryDriftOf(ownerKey: string, sessionId: string, locked: DeliveryIdentity): string | undefined {
    const current = this.#identityOf(sessionId)
    if (!sameIdentityOf(locked, current)) return identityDriftReasonOf(locked, current)
    const recorded = this.#identities.get(ownerKey)
    if (recorded !== undefined && !sameIdentityOf(recorded, locked)) return identityDriftReasonOf(recorded, locked)
    return undefined
  }

  /** 读取会话当前的出站身份：记录 id、代次、可写主绑定聊天与归属材料摘要，每次都从宿主记录重读并固化值拷贝。 */
  #identityOf(sessionId: string): DeliveryIdentity {
    const record = targetedRecordOf(this.#host.im.sessions.of(sessionId), sessionId)
    return {
      sessionId: record?.sessionId,
      generation: record?.generation,
      chat: record === undefined ? undefined : uniqueWritableHomeChatOf(record),
      ownership: record === undefined ? undefined : ownershipOfRecord(record),
    }
  }

  /** 记录一个分件种类的已用尝试号。 */
  #noteAttempt(ownerKey: string, kind: DeliveryPartKind, attempt: number): void {
    const key = `${ownerKey}\u0000${kind}`
    this.#attempts.set(key, Math.max(this.#attempts.get(key) ?? 0, attempt))
  }

  /**
   * 结算一次发送回执：明确未发与不明是本地发送事实，先推进内存再落盘，落盘
   * 失败不撤销事实；确认回执以落盘为准——落盘成功才把确认事实写进内存，挂起
   * 或失败期间同件重入按待核对处理，不得报 confirmed。原因只记稳定类别，回执
   * 与异常原文不进账本。
   */
  async #settle(owner: PartOwner, part: DeliveryPart, receipt: ImSendResult): Promise<PartOutcome> {
    const reason = receiptReasonOf(receipt.error)
    const settled: DeliveryPart = {
      ...part,
      state: receipt.status,
      updatedAt: this.#now(),
      ...(reason === undefined ? {} : { reason }),
    }
    if (receipt.status !== 'confirmed') {
      this.#parts.set(part.sendOperationId, settled)
      try {
        await this.#persist(owner.ownerKey, settled)
      } catch {
        // 持久化抛错按落盘失败处理：failed/uncertain 事实已进内存，保持待核对。
      }
      return { status: receipt.status, ...(reason === undefined ? {} : { reason }) }
    }
    try {
      if (!await this.#persist(owner.ownerKey, settled)) return { status: 'uncertain', reason: 'storage_unavailable' }
    } catch {
      // 持久化抛错视为未落盘：确认事实不进内存，重入按待核对处理，不得报已发。
      return { status: 'uncertain', reason: 'storage_unavailable' }
    }
    this.#parts.set(part.sendOperationId, settled)
    return { status: 'confirmed' }
  }

  /** 操作相关分件落盘；缺席面或非操作归属（草稿分件）视为成功。 */
  async #persist(ownerKey: string, part: DeliveryPart): Promise<boolean> {
    if (this.#sink === undefined) return true
    return this.#sink.persist(ownerKey, part)
  }
}

/**
 * 校验宿主记录恰为目标会话。官方 `sessions.of` 沿父链回溯到最近的宿主记录，
 * 返回值可能是 subagent 的父会话或其他代的记录；只有 `sessionId` 恰为请求会
 * 话的记录才有投递资格，其余按记录缺席处理，不取第一条也不借父身份投递。
 * @param record - 宿主对请求会话返回的记录。
 * @param sessionId - 请求的托管会话 id。
 * @returns 恰为目标会话的记录；记录缺席或指向其他会话时为 undefined。
 */
function targetedRecordOf(record: ImSessionRecord | undefined, sessionId: string): ImSessionRecord | undefined {
  return record !== undefined && record.sessionId === sessionId ? record : undefined
}

/**
 * 解析会话唯一的可写主绑定聊天：`home` 且 `writable` 的绑定必须恰好一条才选
 * 定它；多条并存时目标不明确，返回 undefined 按无绑定明确未发，不取第一条。
 * @param record - 恰为目标会话的宿主记录。
 * @returns 唯一的可写主绑定聊天；绑定不唯一时为 undefined。
 */
function uniqueWritableHomeChatOf(record: ImSessionRecord): ImChatKey | undefined {
  const homes = record.bindings.filter(binding => binding.home === true && binding.writable)
  return homes.length === 1 ? homes[0]?.chat : undefined
}

/**
 * 从宿主记录固化归属材料摘要。宿主面声明完整会话记录，但既有验收夹具允许
 * 提供只含代次与绑定的窄记录；任一归属成分缺席时不固化，与记录缺席同待遇，
 * 两份身份都缺席按一致处理，成分从缺席到在场（或反之）仍按归属漂移拦截。
 * @param record - 当前宿主会话记录。
 * @returns 归属材料摘要；成分不齐时为 undefined。
 */
function ownershipOfRecord(record: ImSessionRecord): OperationOwnership | undefined {
  const composition = record.composition
  if (record.owner === undefined || record.key === undefined || composition === undefined) return undefined
  if (composition.cwd === undefined || composition.agentPreset === undefined) return undefined
  return sessionOwnershipOf(record)
}

/** 判定两个出站身份是否同一：会话记录 id、代次、归属材料与可写主聊天都一致才算同一身份。 */
function sameIdentityOf(left: DeliveryIdentity, right: DeliveryIdentity): boolean {
  return left.sessionId === right.sessionId
    && left.generation === right.generation
    && sameOwnershipOf(left.ownership, right.ownership)
    && left.chat === right.chat
}

/** 判定两份归属材料是否同一：任一侧缺席时按引用等值判定，都在场时逐项比对摘要与预设。 */
function sameOwnershipOf(left: OperationOwnership | undefined, right: OperationOwnership | undefined): boolean {
  if (left === undefined || right === undefined) return left === right
  return left.ownerDigest === right.ownerDigest
    && left.cwdDigest === right.cwdDigest
    && left.keyDigest === right.keyDigest
    && left.agentPreset === right.agentPreset
}

/**
 * 两个出站身份漂移的稳定原因：会话记录 id 变化记记录更换，代次前进记换代，
 * 归属材料任一成分变化记归属更换，可写主绑定消失记无主绑定，其余按换绑记录。
 * 原因只记稳定类别，不携带聊天或会话明文。
 */
function identityDriftReasonOf(locked: DeliveryIdentity, current: DeliveryIdentity): string {
  if (locked.sessionId !== current.sessionId) return 'session_record_changed'
  if (locked.generation !== current.generation) return 'session_generation_changed'
  if (!sameOwnershipOf(locked.ownership, current.ownership)) return 'session_ownership_changed'
  if (locked.chat !== current.chat) return current.chat === undefined ? 'no_writable_home' : 'home_binding_changed'
  return 'home_binding_changed'
}

/** 把一个已结算分件还原为稳定的结算结果；不重发，只读取原结果。 */
function outcomeOfPart(part: DeliveryPart): PartOutcome {
  if (part.state === 'failed') return { status: 'failed', ...(part.reason === undefined ? {} : { reason: part.reason }) }
  if (part.state === 'partial' || part.state === 'uncertain') {
    return { status: part.state, ...(part.reason === undefined ? {} : { reason: part.reason }) }
  }
  return { status: 'confirmed' }
}

/**
 * 判定一次分件结算是否构成已确认交付；去重命中的原回执同样是已有确证。
 * @param outcome - 分件结算。
 * @returns 已确认送达或已有确证时为 true。
 */
export function deliveredOf(outcome: PartOutcome): boolean {
  return outcome.status === 'confirmed' || outcome.status === 'already_sent'
}

/** 回执错误文本的稳定类别；类别串与链接兜底文案的原因映射词表、核心拒绝前缀对齐。 */
const RECEIPT_REASON_CLASSES: readonly (readonly [RegExp, string])[] = Object.freeze([
  [/upload cap|upload failed|media upload/iu, 'upload failed'],
  [/download/iu, 'download failed'],
  [/too large|size/iu, 'too large'],
  [/\brefused\b/iu, 'refused'],
])

/**
 * 把一条回执错误文本归纳为稳定类别：命中已知分类词时记类别串，其余不保留，
 * 回执原文不进账本。
 * @param error - 回执携带的错误文本；缺席时为 undefined。
 * @returns 稳定类别；无已知分类时为 undefined。
 */
function receiptReasonOf(error: string | undefined): string | undefined {
  if (error === undefined) return undefined
  for (const [pattern, category] of RECEIPT_REASON_CLASSES) {
    if (pattern.test(error)) return category
  }
  return undefined
}

/**
 * 从一条 IM 回执读取适配器 client 引用；适配器发送的 client id 与适配器内
 * 门控/发起时点共用。回执无句柄（明确未发、不明）或首件缺席时为 undefined。
 * @param result - IM 回执。
 * @returns 首个平台分件的 id；无法关联时为 undefined。
 */
function clientRefOf(result: ImSendResult): string | undefined {
  return result.handle?.parts[0]?.id
}

/** 汇总分件种类集合：编排器按它判断一个 owner 是否已有完整汇总。 */
export const SUMMARY_PART_KINDS: readonly DeliveryPartKind[] = Object.freeze(['summary_body', 'summary_confirm', 'merged_summary'])

/** 类型面保留：Element 只用于未来卡片分件扩展。 */
export type DeliveryElement = Element
