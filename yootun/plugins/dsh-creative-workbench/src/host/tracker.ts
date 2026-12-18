/**
 * 单飞跟踪（实施单 §3.5「轮询与恢复」）：按 `(授权代次, runId)` 保证每批至多
 * 一个 get 在途——上一轮 settle 后才排下一轮定时（注入调度器，绝不叠加
 * `setInterval`）；查询失败计入有界退避预算（指数封顶 + 注入抖动），预算耗尽
 * 进 `paused` 停止并等手动恢复（`trackRun` 重置预算立即重查）。查询本身不产生
 * 费用；界面离开与本模块无关（Client 只短轮询本机投影）。新快照先过
 * {@linkcode checkSnapshotMonotonicity}（终态不回退、同槽不换图、身份与张数
 * 不变）再按 store 队列原子合并——违例不覆盖本地状态、继续有界轮询；受理
 * 扩张（视图张数超过本地登记）停轮询进 `paused`；数量不符 run（多余槽已标
 * `failed`）只推进与视图对应的槽位。合并后立即逐槽触发保存：新成功槽
 * `none → fetching`（reserve 登记 assetId）、崩溃遗留 `fetching` 续跑、首轮
 * 恢复允许 `failed` 重试一次，已 `saved/deleting/deleted/expired` 一律不动；
 * 有效期已过的产物直接标 `expired` 不下载。作品键恒为 `(runId,index)`——
 * `outputIndex` 只是本次取用下标，绝不作为认领键，槽位不因输出重排而重保存。
 * 保存管线是最小注入接口（取回并校验落盘、discard 清理），下载不持根写锁；
 * 迟到保存（dispose、授权失效、票据过期）不落盘并 discard 清理，删除登记下
 * 的提交按 `CREATIVE_DELETE_PENDING` 复核退出；管线抛错与报告失败同口径按稳
 * 定码落槽，失败投影与 discard 自身失败被遏制为在途原状（不泄漏 unhandled
 * rejection、不覆盖已被推进的槽位），由轮询重试与恢复清单续办。排队写（授权
 * 绑定的 paused 恢复与预算耗尽落盘）在同根队列内按与等待后相同的复核条件自我
 * 抑制为真 no-op（回调原样返回原 run，store 不写盘），跨代次的 phase 写绝不
 * 落盘。授权绑定（实施单 §3.4.7）：每
 * 个敏感动作实例——启动、恢复、补写、轮询轮、单槽保存——绑定其首次 await 之
 * 前获取/确认的原票（员工与授权代次）；每次异步等待之后重验服务存活、原票
 * `isCurrent`、新鲜票据员工与代次一致及跟踪对象仍在册，失效即丢弃本段续程，
 * 原意图绝不跟随换人换凭证；跟踪对象按引用比对身份，旧回调不能删除、写入或
 * 为同 runId 的新跟踪排程。失效通知 abort 全部在途 get 与保存并清空定时器。
 * 重启只恢复读取：有远端 ID 的 `tracking/paused` 进入轮询，`settled` 仅在存
 * 在未保存成功槽时重查同 ID 一轮续存，无 ID 的未决意图不假造查询。保存失败
 * 的显式重试（{@linkcode CreativeTracker.retrySave}）不持久化 URL：标记重试
 * 请求后恢复一轮读取取回同一产物的临时链接，复用已登记 assetId，绝不重新创
 * 建；同 runId 的跟踪启动在途时拒绝重试以保 get 单飞。全部状态在工厂闭包内
 * （模块顶层无可变状态）；本模块只经 store 公共 API 写索引，不在根队列内嵌
 * 套排队。
 * @module
 */
import { CreativeStoreError } from './errors.ts'
import { type AssetMeta, type CreativeGalleryStore, type SlotPatch } from './store.ts'
import type { AssetId, RunId } from './ids.ts'
import type { RemoteSlotStatus, RunSlot } from './model.ts'
import type { CreativeMediaConnector, ImageTaskGetOutcome, NormalizedImageView, NormalizedOutputView, NormalizedSlotView } from './media.ts'
import { getImageTask } from './media.ts'
import { checkSnapshotMonotonicity } from './projection.ts'
import type { CreativeAccessService, CreativeAccessTicket } from '../identity.ts'

/** 远端终态集合（受理前 pending 与活动中 queued/running 之外）。 */
const TERMINAL_REMOTE: ReadonlySet<RemoteSlotStatus> = new Set(['succeeded', 'failed', 'cancelled', 'expired', 'unknown'])

/** 保存管线的最小输入：槽位身份、本次取用的输出 URL 与有效期、取消信号。 */
export interface SavePipelineInput {
  readonly runId: RunId
  readonly index: number
  /** 已持久登记的作品 ID（保存键是 `(runId,index)`，assetId 是其登记句柄）。 */
  readonly assetId: AssetId
  /** 本次查询返回的临时输出 URL；只存在于内存视图。 */
  readonly url: string
  /** 该输出的远端有效期（ISO）；未知为 null，不以 null 推定永久有效。 */
  readonly expiresAt: string | null
  /** 取消信号：dispose、授权失效与迟到放弃都会触发。 */
  readonly signal: AbortSignal
}

/** 保存管线的最小结果；元数据由管线在解码核验后如实报告。 */
export type SavePipelineOutcome =
  | { readonly kind: 'saved'; readonly meta: AssetMeta }
  | { readonly kind: 'expired' }
  | { readonly kind: 'failed'; readonly code: string }

/**
 * 保存管线（实施单 §3.6 的下载、校验与文件事务在独立单元实现）：`fetchAndStore`
 * 取回一个槽的产物并完成校验与落盘；`discard` 在票据失效、服务关闭或删除登记
 * 复核后清理临时件。实现不得持根写锁做网络 IO。
 */
export interface CreativeSavePipeline {
  fetchAndStore(input: SavePipelineInput): Promise<SavePipelineOutcome>
  discard(assetId: AssetId): Promise<void>
}

/** 跟踪单元依赖：store、连接器、授权服务与保存管线。 */
export interface CreativeTrackerDeps {
  readonly store: CreativeGalleryStore
  readonly connector: CreativeMediaConnector
  readonly access: CreativeAccessService
  readonly pipeline: CreativeSavePipeline
}

/** 跟踪节奏与预算（生产值来自插件 Config 的轮询配置；缺省仅供测试组装）。 */
export interface CreativeTrackerOptions {
  /** 退避基数（毫秒）。 */
  readonly baseDelayMs?: number
  /** 单次退避上限（毫秒）。 */
  readonly maxDelayMs?: number
  /** 连续失败/违例预算：达到即 paused（成功轮重置）。 */
  readonly maxBackoffAttempts?: number
  /** 抖动比例（0–1）；0 关闭（确定性测试）。 */
  readonly jitterRatio?: number
  /** 毫秒时钟（有效期判定）。 */
  readonly now?: () => number
  /** 调度器：返回取消函数；缺省 setTimeout。 */
  readonly schedule?: (ms: number, fn: () => void) => () => void
  /** 抖动随机源 [0,1)；缺省 Math.random。 */
  readonly random?: () => number
}

/** trackRun 的启动结果：拒绝时给出稳定原因。 */
export type TrackStart =
  | { readonly started: true }
  | {
    readonly started: false
    readonly reason:
      | 'unknown-run'
      | 'no-remote-id'
      /** 已在跟踪或正在启动（单飞）。 */
      | 'already-tracked'
      /** 授权不可用（verify 未返回票据）。 */
      | 'access-unavailable'
      /** 授权代次在启动期间变更：原票失效或复核票据换了员工/代次。 */
      | 'access-changed'
      /** 服务已关闭。 */
      | 'disposed'
      /** settled 且没有可恢复的未保存成功槽：无需恢复读取。 */
      | 'nothing-to-recover'
  }

/** retrySave 的结果：拒绝时给出稳定原因。 */
export type SaveRetryResult =
  | { readonly ok: true }
  | {
    readonly ok: false
    readonly reason:
      | 'unknown-run'
      /** 目标槽不是「成功且保存失败」：不可重试。 */
      | 'slot-not-retryable'
      /** 同槽保存已在途（单飞）。 */
      | 'already-saving'
      /** 同 runId 的跟踪启动在途：拒绝以保 get 单飞。 */
      | 'start-in-flight'
      | 'access-unavailable'
      /** 授权代次在启动期间变更：原票失效或复核票据换了员工/代次。 */
      | 'access-changed'
      | 'disposed'
  }

/** 一个 run 的跟踪状态（工厂闭包内持有；模块顶层无状态）。 */
interface RunTracking {
  readonly runId: RunId
  /** 绑定票据：每轮 get 前按它复核新票据的代次与员工。 */
  ticket: CreativeAccessTicket
  /** 待触发的下一轮定时取消句柄；null 表示无在途定时。 */
  timer: (() => void) | null
  /** 一轮 get 是否在途（新排程与立即轮据此保持单飞）。 */
  polling: boolean
  /** 连续失败/违例计数；成功轮重置。 */
  attempts: number
  /** 上一次接受的快照（旧快照拒绝的前照）。 */
  previous: NormalizedImageView | null
  /** 显式重试保存的槽号：下一轮视图到达时允许对应 failed 槽重试一次。 */
  readonly retrySlots: Set<number>
}

/**
 * 组装单飞跟踪服务。
 * @param deps - store、连接器、授权服务与保存管线。
 * @param options - 节奏、预算与时钟注入。
 * @returns the tracker; all mutable state lives in this closure.
 */
export function createCreativeTracker(deps: CreativeTrackerDeps, options: CreativeTrackerOptions = {}): {
  /**
   * 启动/恢复一个 run 的单飞跟踪。`bind` 显式注入本次跟踪所属的原票（受理
   * 回调链转发受理时的票据，保证自动跟踪与受理同员工同代次）；省略时绑定
   * 调用时刻的当前票据（用户恢复读取与重启恢复的口径）。启动期间授权变更、
   * 服务关闭或同 runId 被并发启动抢占都以稳定原因拒绝，绝不发查询。
   */
  trackRun(runId: RunId, bind?: CreativeAccessTicket): Promise<TrackStart>
  retrySave(runId: RunId, index: number): Promise<SaveRetryResult>
  dispose(): void
} {
  const baseDelayMs = options.baseDelayMs ?? 2_000
  const maxDelayMs = options.maxDelayMs ?? 30_000
  const maxBackoffAttempts = options.maxBackoffAttempts ?? 5
  const jitterRatio = options.jitterRatio ?? 0.2
  const now = options.now ?? (() => Date.now())
  const schedule = options.schedule ?? ((ms: number, fn: () => void) => {
    const timer = setTimeout(fn, ms)
    return () => clearTimeout(timer)
  })
  const random = options.random ?? Math.random

  let disposed = false
  /** 按 runId 的跟踪状态；失效/关闭即清空（迟到结果按缺席丢弃）。 */
  const runs = new Map<RunId, RunTracking>()
  /**
   * 启动互斥：verify 等待期间的新启动按 already-tracked/start-in-flight 拒绝。
   * 值是每次启动调用的令牌——失效清空后他人抢注同 runId 时，旧调用按令牌失配
   * 让位，绝不与新的启动叠加。
   */
  const starting = new Map<RunId, object>()
  /** 在途 get 与保存的取消句柄（dispose/失效同步 abort）。 */
  const activeGets = new Map<RunId, AbortController>()
  const activeSaves = new Map<string, AbortController>()

  const unsubscribeInvalidate: () => void = deps.access.onInvalidate(() => {
    // 失效即同步停止一切：abort 在途、清空定时器与跟踪状态；不写盘。
    stopAll()
  })

  /** 停止全部跟踪：清定时器与状态、abort 在途 get 与保存。 */
  function stopAll(): void {
    for (const tracking of runs.values()) clearTimer(tracking)
    runs.clear()
    starting.clear()
    for (const controller of activeGets.values()) controller.abort()
    activeGets.clear()
    for (const controller of activeSaves.values()) controller.abort()
    activeSaves.clear()
  }

  function clearTimer(tracking: RunTracking): void {
    if (tracking.timer === null) return
    tracking.timer()
    tracking.timer = null
  }

  /**
   * 跟踪对象是否仍归本服务所有：服务存活且 runId 在册的正是这个对象。每次异
   * 步等待之后据此丢弃旧续程——失效/关闭清空在册后迟到的旧回调，以及失效后
   * 重建的同 runId 新跟踪，都不能被旧回调删除、写入或叠加排程。
   */
  function owned(tracking: RunTracking): boolean {
    return !disposed && runs.get(tracking.runId) === tracking
  }

  /**
   * 敏感调用前的授权复核：verify 新票据并复核原票 `isCurrent` 与代次、员工一
   * 致；等待期间服务关闭同样视为不可判定（等待后的 `owned` 复核兜底）。
   */
  async function verifyAgainst(bound: CreativeAccessTicket): Promise<CreativeAccessTicket | null> {
    if (disposed) return null
    const fresh = await deps.access.verify()
    if (disposed || fresh === null || !bound.isCurrent()) return null
    if (fresh.employeeId !== bound.employeeId || fresh.generation !== bound.generation) return null
    return fresh
  }

  /**
   * 计算下一轮延迟：成功轮（0 次失败）走常规基数；失败 n 次按 `基数 × 2^(n-1)`
   * 指数退避、封顶 `maxDelayMs`，再乘注入抖动。
   */
  function backoffDelay(attempts: number): number {
    const capped = Math.min(baseDelayMs * 2 ** Math.max(0, attempts - 1), maxDelayMs)
    return Math.floor(capped * (1 + random() * jitterRatio))
  }

  /**
   * 一轮失败后的处置：预算耗尽进 paused 停止，否则排下一轮。轮询停止发生在
   * 任何落盘之前（stopTracking 不写盘），因此处置自身写盘失败（paused 无法
   * 落盘）只影响 phase 显示，调用点以 `catch(() => undefined)` 收尾不泄漏拒绝。
   */
  async function failRound(tracking: RunTracking): Promise<void> {
    tracking.attempts += 1
    if (!owned(tracking)) return
    if (tracking.attempts >= maxBackoffAttempts) {
      await pauseRun(tracking)
      return
    }
    scheduleNext(tracking)
  }

  /** 进 paused 停止轮询（手动恢复经 trackRun）。写盘前与队列内都复核所有权与原票：旧回调不为新跟踪或新代次写 phase。 */
  async function pauseRun(tracking: RunTracking): Promise<void> {
    stopTracking(tracking)
    const current = deps.store.findRun(tracking.runId)
    if (current === null || current.phase !== 'tracking') return
    await deps.store.updateRun(tracking.runId, (cur) => {
      // 排队窗口内服务关闭、原票失效（授权代次变更）或同 runId 已被新跟踪接管：
      // 保持原 run 不变（真 no-op），跨代次的 phase 写绝不落盘。
      if (disposed || !tracking.ticket.isCurrent() || runs.has(tracking.runId)) return cur
      return { ...cur, phase: 'paused' }
    })
  }

  /** 只移除仍在册的本人跟踪：旧回调不得删除失效后重建的同 runId 新跟踪。 */
  function stopTracking(tracking: RunTracking): void {
    clearTimer(tracking)
    if (runs.get(tracking.runId) === tracking) runs.delete(tracking.runId)
  }

  /** 上轮 settle 后排下一轮：timer 单一（armed 前必为 null），绝不叠加。 */
  function scheduleNext(tracking: RunTracking): void {
    // 本函数只在 pollOnce 尾段或 failRound 内调用；retrySave 的立即轮才需要
    // polling 守卫（在途轮期间不并发排程）。
    if (!owned(tracking) || tracking.timer !== null) return
    armTimer(tracking, backoffDelay(tracking.attempts))
  }

  function armTimer(tracking: RunTracking, ms: number): void {
    tracking.timer = schedule(ms, () => {
      tracking.timer = null
      void pollOnce(tracking).catch(() => failRound(tracking).catch(() => undefined))
    })
  }

  /** 一轮 get：verify 复核 → 单飞查询 → 单调校验 → 原子合并 → 逐槽保存。每次等待后复核所有权。 */
  async function pollOnce(tracking: RunTracking): Promise<void> {
    tracking.polling = true
    try {
      const current = deps.store.findRun(tracking.runId)
      if (current === null || current.remoteId === null) {
        stopTracking(tracking)
        return
      }
      const fresh = await verifyAgainst(tracking.ticket)
      if (fresh === null || !owned(tracking)) {
        // 失效或不可判定：停止跟踪（不写盘）；恢复授权后由 trackRun 重新绑定。
        stopTracking(tracking)
        return
      }
      tracking.ticket = fresh
      const remoteId = current.remoteId
      const controller = new AbortController()
      activeGets.set(tracking.runId, controller)
      let outcome: ImageTaskGetOutcome
      try {
        // 期望通道取被查 run 的登记通道：响应通道不符即协议破坏（本模块停止
        // 覆盖本地状态，按有界退避继续——产物信任域按通道分流，不得错收）。
        outcome = await getImageTask(deps.connector, remoteId, controller.signal, current.settings.channel)
      } finally {
        activeGets.delete(tracking.runId)
      }
      // 迟到结果（dispose、失效后停止，或同 runId 已重建新跟踪）一律丢弃，不覆盖本地状态。
      if (!owned(tracking)) return
      if (outcome.kind !== 'view') {
        // 查询失败只重试读：计入退避预算，不影响已受理任务。
        await failRound(tracking)
        return
      }
      const violations = checkSnapshotMonotonicity(tracking.previous, outcome.view)
      if (violations.length > 0) {
        // 旧快照：停止覆盖本地状态、保留已验证结果，继续有界轮询。
        await failRound(tracking)
        return
      }
      const firstSight = tracking.previous === null
      tracking.previous = outcome.view
      tracking.attempts = 0
      const merged = await mergeView(tracking, outcome.view)
      if (merged.stop) {
        stopTracking(tracking)
        return
      }
      const updated = deps.store.findRun(tracking.runId)
      if (updated !== null) {
        for (const target of updated.slots) {
          // 逐槽触发之间复核所有权：保存链上的等待不得借旧身份写新跟踪的槽位。
          if (!owned(tracking)) return
          await triggerSlotSave(tracking, target, outcome.view, fresh, firstSight)
        }
      }
      if (merged.settled) {
        stopTracking(tracking)
        return
      }
      scheduleNext(tracking)
    } finally {
      tracking.polling = false
    }
  }

  /**
   * 把一个视图按 store 队列原子合并：视图槽按序映射本地槽，多余槽（数量不符
   * 的 failed 标记）保持不动；槽的 save/assetId 永不被视图覆盖。受理扩张
   * （视图张数超过本地登记）不覆盖任何槽并进 paused。排队窗口内服务关闭或
   * 跟踪被接管时更新自我抑制（保持原 run 不变），调用方据所有权复核丢弃本段续程。
   */
  async function mergeView(tracking: RunTracking, view: NormalizedImageView): Promise<{ settled: boolean; stop: boolean }> {
    const runId = tracking.runId
    let expansion = false
    await deps.store.updateRun(runId, (current) => {
      if (!owned(tracking)) return current
      if (view.requestedCount > current.requestedCount) {
        expansion = true
        return current
      }
      const slots = current.slots.map((slot, position): RunSlot => {
        const viewSlot: NormalizedSlotView | undefined = view.slots[position]
        if (viewSlot === undefined) return slot
        const output = viewSlot.status === 'succeeded' ? view.outputs[viewSlot.outputIndex ?? -1] : undefined
        return {
          ...slot,
          remote: viewSlot.status,
          errorCode: viewSlot.errorCode,
          expiresAt: viewSlot.status === 'succeeded' && output !== undefined ? output.expiresAt : slot.expiresAt,
        }
      })
      const settled = slots.every((entry) => TERMINAL_REMOTE.has(entry.remote))
      return { ...current, phase: settled ? 'settled' : current.phase, slots }
    })
    if (expansion) {
      const current = deps.store.findRun(runId)
      if (current !== null && current.phase === 'tracking') {
        await deps.store.updateRun(runId, (cur) => (!owned(tracking) ? cur : { ...cur, phase: 'paused' }))
      }
      return { settled: false, stop: true }
    }
    const updated = deps.store.findRun(runId)
    return { settled: updated !== null && updated.phase === 'settled', stop: false }
  }

  /**
   * 逐槽触发保存：只认领 `(runId,index)` 槽位，`outputIndex` 只是本次取用下标。
   * 新成功槽 reserve 后立即保存；崩溃遗留 fetching 续跑；首轮恢复或显式重试
   * 请求允许 failed 重试一次；saved/deleting/deleted/expired 一律不动；有效期
   * 已过直接标 expired 不下载。
   */
  async function triggerSlotSave(tracking: RunTracking, target: RunSlot, view: NormalizedImageView, ticket: CreativeAccessTicket, firstSight: boolean): Promise<void> {
    const viewSlot: NormalizedSlotView | undefined = view.slots[target.index - 1]
    if (viewSlot === undefined || viewSlot.status !== 'succeeded') return
    const output: NormalizedOutputView | undefined = view.outputs[viewSlot.outputIndex ?? -1]
    if (output === undefined) return
    if (output.expiresAt !== null && Date.parse(output.expiresAt) < now()) {
      // 链接已过期：登记未能保存，不下载、不冒充生成失败。
      if (target.save === 'none' || target.save === 'fetching') {
        await deps.store.updateSlot(tracking.runId, target.index, { save: 'expired' })
      }
      return
    }
    if (target.save === 'none') {
      const assetId = await deps.store.reserveAsset(tracking.runId, target.index, { expiresAt: output.expiresAt })
      // reserve 等待期间失效/被接管：不启动保存（槽位停在 fetching，走恢复读取）。
      if (!owned(tracking)) return
      void runSave(tracking.runId, target.index, assetId, output.url, output.expiresAt, ticket)
      return
    }
    if (target.save === 'fetching' && target.assetId !== null) {
      void runSave(tracking.runId, target.index, target.assetId, output.url, output.expiresAt, ticket)
      return
    }
    if (target.save === 'failed' && target.assetId !== null && (firstSight || tracking.retrySlots.delete(target.index))) {
      // 恢复轮或显式重试：failed → fetching 复用已登记 assetId，取回同一产物。
      await deps.store.updateSlot(tracking.runId, target.index, { save: 'fetching' })
      void runSave(tracking.runId, target.index, target.assetId, output.url, output.expiresAt, ticket)
    }
  }

  /** 遏制式临时件清理：discard 失败不改变故障处置，staging 残留由启动恢复清理与隔离。 */
  async function discardQuietly(assetId: AssetId): Promise<void> {
    try {
      await deps.pipeline.discard(assetId)
    } catch (_discardFailed: unknown) {
      // 临时件清理失败：残留交启动恢复处置，不向 void 调用的后台续段泄漏拒绝。
    }
  }

  /**
   * 遏制式槽位投影：写失败或槽位已被推进（expired/deleting/已标 failed，迁移表
   * 拒绝）时保持原槽不动——在途槽由下一轮读取重试、重启由恢复清单续办，绝不
   * 覆盖新槽，也绝不向 void 调用的后台续段泄漏拒绝。
   */
  async function projectSlotQuietly(runId: RunId, index: number, patch: SlotPatch): Promise<void> {
    try {
      await deps.store.updateSlot(runId, index, patch)
    } catch (_projectionFailed: unknown) {
      // 槽位失败投影无法落盘（IO 或槽位已被推进）：原槽保持，由恢复路径续办。
    }
  }

  /** 单槽保存：管线单飞；落盘前复核票据，删除登记与失效分别处置；管线抛错按稳定失败落槽；关闭/失效后的投影不写槽位。 */
  async function runSave(runId: RunId, index: number, assetId: AssetId, url: string, expiresAt: string | null, ticket: CreativeAccessTicket): Promise<void> {
    const key = `${runId}:${String(index)}`
    if (activeSaves.has(key)) return
    const controller = new AbortController()
    activeSaves.set(key, controller)
    let outcome: SavePipelineOutcome
    try {
      outcome = await deps.pipeline.fetchAndStore({ runId, index, assetId, url, expiresAt, signal: controller.signal })
    } catch (_pipelineThrew: unknown) {
      // 管线抛错（含 abort）与报告失败同口径：按稳定失败码落槽，不静默、不泄漏拒绝。
      outcome = { kind: 'failed', code: 'CREATIVE_SAVE_FAILED' }
    } finally {
      activeSaves.delete(key)
    }
    // 迟到保存（关闭或票据失效）：不落盘，清理临时件。
    if (disposed || !ticket.isCurrent()) {
      await discardQuietly(assetId)
      return
    }
    if (outcome.kind === 'saved') {
      try {
        await deps.store.commitAsset(assetId, outcome.meta)
      } catch (error: unknown) {
        if (error instanceof CreativeStoreError && error.code === 'CREATIVE_DELETE_PENDING') {
          // 槽已登记删除：复核后退出并清理临时件，槽保持 deleting。
          await discardQuietly(assetId)
          return
        }
        // 关闭或票据失效后再写槽位是迟到写入：放弃投影，保持恢复读取可续。
        if (disposed || !ticket.isCurrent()) return
        // 提交失败（IO 等）：槽回 failed 并带稳定码，等待显式重试；投影自身失败被遏制。
        const code = error instanceof CreativeStoreError ? error.code : 'CREATIVE_SAVE_FAILED'
        await projectSlotQuietly(runId, index, { save: 'failed', errorCode: code })
      }
      return
    }
    if (outcome.kind === 'expired') {
      if (disposed || !ticket.isCurrent()) return
      await projectSlotQuietly(runId, index, { save: 'expired' })
      return
    }
    if (disposed || !ticket.isCurrent()) return
    await projectSlotQuietly(runId, index, { save: 'failed', errorCode: outcome.code })
  }

  /** 以已验证票据启动一个 run 的跟踪（trackRun 与 retrySave 共用的尾段）。 */
  function startWithTicket(runId: RunId, ticket: CreativeAccessTicket, retrySlots: readonly number[]): void {
    const tracking: RunTracking = { runId, ticket, timer: null, polling: false, attempts: 0, previous: null, retrySlots: new Set(retrySlots) }
    runs.set(runId, tracking)
    void pollOnce(tracking).catch(() => failRound(tracking).catch(() => undefined))
  }

  /** verify 结果与原票的员工、代次是否一致（换人或换凭证即不一致）。 */
  function matches(bound: CreativeAccessTicket, fresh: CreativeAccessTicket): boolean {
    return fresh.employeeId === bound.employeeId && fresh.generation === bound.generation
  }

  return {
    async trackRun(runId, bind): Promise<TrackStart> {
      if (disposed) return { started: false, reason: 'disposed' }
      // 原票：首次 await 之前同步获取/确认（受理回调显式注入，恢复读取取当前票据）。
      const bound = bind ?? deps.access.current()
      if (bound === null) return { started: false, reason: 'access-unavailable' }
      const run = deps.store.findRun(runId)
      if (run === null) return { started: false, reason: 'unknown-run' }
      // 无 ID 的未决意图不假造可查询任务；重启只恢复读取。
      if (run.remoteId === null) return { started: false, reason: 'no-remote-id' }
      if (runs.has(runId) || starting.has(runId)) return { started: false, reason: 'already-tracked' }
      if (run.phase === 'settled') {
        const recoverable = run.slots.some((slot) => slot.remote === 'succeeded' && (slot.save === 'none' || slot.save === 'fetching' || slot.save === 'failed'))
        if (!recoverable) return { started: false, reason: 'nothing-to-recover' }
      }
      if (!bound.isCurrent()) return { started: false, reason: 'access-changed' }
      const token: object = {}
      starting.set(runId, token)
      try {
        const fresh = await deps.access.verify()
        // 等待后重验：服务存活、原票 isCurrent、新鲜票据员工与代次一致、启动位
        // 仍归本调用（失效清空后他人抢注即让位）。
        if (disposed) return { started: false, reason: 'disposed' }
        if (!bound.isCurrent()) return { started: false, reason: 'access-changed' }
        if (fresh === null) return { started: false, reason: 'access-unavailable' }
        if (!matches(bound, fresh)) return { started: false, reason: 'access-changed' }
        if (runs.has(runId) || starting.get(runId) !== token) return { started: false, reason: 'already-tracked' }
        // paused → tracking：手动恢复；其余 phase 保持。排队窗口内的复核与
        // 等待后的复核同条件：关闭、原票失效、启动位被抢占——任一失守即保持
        // 原 run（真 no-op），跨代次的 phase 写绝不落盘。
        if (run.phase === 'paused') {
          await deps.store.updateRun(runId, (cur) => (
            disposed || !bound.isCurrent() || !matches(bound, fresh) || runs.has(runId) || starting.get(runId) !== token
              ? cur
              : { ...cur, phase: 'tracking' }
          ))
          if (disposed) return { started: false, reason: 'disposed' }
          if (!bound.isCurrent() || !matches(bound, fresh)) return { started: false, reason: 'access-changed' }
          if (runs.has(runId) || starting.get(runId) !== token) return { started: false, reason: 'already-tracked' }
        }
        startWithTicket(runId, fresh, [])
        return { started: true }
      } finally {
        if (starting.get(runId) === token) starting.delete(runId)
      }
    },

    async retrySave(runId, index): Promise<SaveRetryResult> {
      if (disposed) return { ok: false, reason: 'disposed' }
      const run = deps.store.findRun(runId)
      if (run === null) return { ok: false, reason: 'unknown-run' }
      const target = run.slots[index - 1]
      if (target === undefined || target.remote !== 'succeeded' || target.save !== 'failed' || target.assetId === null) {
        return { ok: false, reason: 'slot-not-retryable' }
      }
      const key = `${runId}:${String(index)}`
      if (activeSaves.has(key)) return { ok: false, reason: 'already-saving' }
      // 同 runId 的跟踪启动在途：等待期间发起会叠加 get，先拒绝。
      if (!runs.has(runId) && starting.has(runId)) return { ok: false, reason: 'start-in-flight' }
      // 原票：首次 await 之前同步确认。
      const bound = deps.access.current()
      if (bound === null) return { ok: false, reason: 'access-unavailable' }
      if (!bound.isCurrent()) return { ok: false, reason: 'access-changed' }
      const token: object = {}
      starting.set(runId, token)
      try {
        const fresh = await deps.access.verify()
        // 等待后重验：服务存活、原票 isCurrent、新鲜票据员工与代次一致、启动位仍归本调用。
        if (disposed) return { ok: false, reason: 'disposed' }
        if (!bound.isCurrent()) return { ok: false, reason: 'access-changed' }
        if (fresh === null) return { ok: false, reason: 'access-unavailable' }
        if (!matches(bound, fresh)) return { ok: false, reason: 'access-changed' }
        if (activeSaves.has(key)) return { ok: false, reason: 'already-saving' }
        const tracking = runs.get(runId)
        if (tracking !== undefined) {
          // 在跟踪：标记重试请求并立即排一轮（pollOnce 串行保证 get 单飞）。
          tracking.retrySlots.add(index)
          if (tracking.timer === null && !tracking.polling) armTimer(tracking, 0)
          return { ok: true }
        }
        if (starting.get(runId) !== token) return { ok: false, reason: 'start-in-flight' }
        // 未跟踪（含 settled）：恢复一轮读取，首轮视图即允许该 failed 槽重试。
        startWithTicket(runId, fresh, [index])
        return { ok: true }
      } finally {
        if (starting.get(runId) === token) starting.delete(runId)
      }
    },

    dispose(): void {
      if (disposed) return
      disposed = true
      stopAll()
      unsubscribeInvalidate()
    },
  }
}
