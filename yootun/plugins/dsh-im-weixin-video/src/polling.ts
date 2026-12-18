/**
 * 微信视频任务的受监管后台轮询：每个意图至多一个计时器与一个在途查询，手动
 * 查询与自动查询合并；手动查询不消耗自动预算、不改变暂停状态、不新开自动
 * 轮询（并入到期 tick 时在结算后恢复续排）。预算与下次到期时间持久化在等待
 * 状态里，重启后按剩余时间恢复续排；查询错误与到限一样把暂停状态落盘，成功
 * 的查询清除上一次错误。调度间隔、切段与到限一律按受理时冻结在等待状态里的
 * 预算执行，配置热更与重启重建不改变进行中意图的节奏；冻结预算缺席的旧记录
 * 无冻结证据，按运行中已解析配置执行，运行配置也缺席时不排程不查询。取消递
 * 增观察代次并只撤计时器：迟到的查询结果不再结算、不再写错误、不再交付；取
 * 消后重新登记恢复观察时旧查询排空，剩余预算由续排继续；此时发起的手动查询
 * 排空失活旧在途后补读一次，不占自动预算，再次取消与卸载都不触发补读。下次
 * 到期时间晚于定时器可表达延迟时分段等待，不溢出成 1ms 提前查询。实际读前按
 * 注入的身份核实拦截退役或漂移的原身份，不发读请求也不占预算。可判定终态时
 * 先取单调就绪读数再落盘，读数随终态回调交付接收端计时延分段起点。终态与通知回
 * 调抛错只有脱敏告警，不产生游离 rejection；运行时保留到在途查询与通知收场，
 * 卸载等待全部在途工作排空。轮询不请求聊天模型，也不持有任何工具执行的取消
 * 信号。
 * @module
 */
import type { ResolvedWait } from './config.ts'
import { MediaWorkflowError } from './errors.ts'
import type { OperationRecord, OperationStore, PollBudget } from './operation-store.ts'

/** 可注入的轮询时钟；测试单步推进查询与到期时间。 */
export interface PollClock {
  /**
   * 启动一个到时执行回调的定时器。
   * @param callback - 到时回调。
   * @param ms - 相对当前时刻的延迟。
   * @returns 可清除的句柄。
   */
  setTimer(callback: () => void, ms: number): unknown
  /**
   * 释放尚未执行的定时器；已执行后释放必须无副作用。
   * @param handle - {@link PollClock.setTimer} 返回的句柄。
   * @returns nothing。
   */
  clearTimer(handle: unknown): void
}

/** 一次只读任务查询的规范视图；解析自内部 MCP 出参。 */
export interface MediaTaskView {
  /** 服务端任务 id。 */
  readonly id: string
  /** 任务种类；只接受 video。 */
  readonly kind: string
  /** 归属机器人 id；与原记录一致才采信。 */
  readonly robotId: string
  /** 七种业务状态之一；服务端没有 paused 状态。 */
  readonly status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'expired' | 'unknown'
  /** 产物列表；succeeded 时使用。 */
  readonly outputs?: readonly { readonly type: string; readonly url: string; readonly expiresAt?: string | null }[]
  /** 失败原因码。 */
  readonly errorCode?: string
}

/** 轮询器依赖。 */
export interface SupervisedPollerOptions {
  /** 操作账本；预算推进经它的单写队列持久化。 */
  readonly store: OperationStore
  /** 已解析等待配置的提供者；根服务装配时缺席，tools 角色接入后返回运行值。 */
  readonly wait: () => ResolvedWait | undefined
  /**
   * 执行一次只读查询；实现自行校验归属并解析出参。
   * @param taskId - 服务端任务 id。
   * @param signal - 卸载时中止的网络信号。
   * @param record - 发起查询时持有的操作记录快照；实现按它的会话与机器人身份
   * 核对归属，不按任务 id 反查（不同会话不得借用同一任务 id）。
   */
  readonly query: (taskId: string, signal: AbortSignal, record: OperationRecord) => Promise<MediaTaskView>
  /**
   * 终态回调；交付与收尾在这里发生，结算完成前卸载等待它。
   * @param record - 终态落盘成功后的记录快照。
   * @param terminal - 已落盘的终态。
   * @param videoUrl - succeeded 时的有效视频产物地址；其余终态为 undefined。
   * @param readyAtMs - 取得可判定终态时的单调毫秒读数，先于终态落盘与回调内
   *   的任何等待；供回复时延分段把落盘等待计入起点（验收单 §4.1 终态口径）。
   */
  readonly onTerminal: (record: OperationRecord, terminal: NonNullable<OperationRecord['wait']['terminal']>, videoUrl: string | undefined, readyAtMs: number) => Promise<void>
  /** 需要用户知道的后台事件回调（仍在生成、到限暂停、查询异常）；实现负责发送通知。 */
  readonly onAttention: (record: OperationRecord, kind: 'still_running' | 'poll_limit' | 'query_error') => Promise<void>
  /** 可注入时钟；生产用宿主定时器。 */
  readonly clock?: PollClock
  /** 测试注入时钟。 */
  readonly now?: () => number
  /**
   * 读取可判定终态时刻的单调毫秒读数；`onTerminal` 的 `readyAtMs` 取自这里。
   * 返回 undefined 视为缺席，回退进程单调钟（`performance.now`）。与 `now` 的
   * 调度时钟不同时基：读数只供时延分段观测，不参与调度与持久化。
   */
  readonly observerNowMs?: () => number | undefined
  /**
   * 发起一次只读查询前对记录快照的原身份核实；返回 false 时不发读请求、不占
   * 预算，并停止该意图的自动观察。缺席时视为通过。
   */
  readonly verifyRead?: (record: OperationRecord) => boolean
  /** 可注入告警日志。 */
  readonly logger?: { warn(message: string): void }
}

/** Node 定时器可表达的最大延迟毫秒数；更远的到期分段等待，不溢出成 1ms。 */
const MAX_TIMER_DELAY_MS = 2_147_483_647

/** 每个意图的运行时调度状态。 */
interface PollRuntime {
  /** 当前计时器句柄。 */
  timer?: unknown
  /** 在途查询（含终态回调）；手动查询与它合并。 */
  inflight?: Promise<void> | undefined
  /** 在途查询发起时的观察代次；与当前代次不同即为注定失活的旧查询。 */
  inflightEpoch?: number | undefined
  /**
   * 失活的旧在途排空后需要补发一次手动读；只由 {@link SupervisedPoller.pollOnce}
   * 排队，补读不占自动预算、不重开自动续排。
   */
  pendingManual?: boolean
  /**
   * 观察已取消：迟到的查询结果不结算不回调。运行时保留到在途查询与通知收场，
   * 卸载因此能排空已取消意图的在途工作；重新登记或手动查询即撤销取消。
   */
  canceled?: boolean
  /** 到期的自动 tick 并入了在途查询；该次查询结算后恢复续排，不新增计时器。 */
  absorbedTick?: boolean
  /**
   * 观察代次：每次取消递增。在途查询按发起时的代次判活，取消即失效——之后
   * 重新登记恢复的观察得不到旧查询的结算与回调；旧查询排空时按剩余预算触发
   * 恢复观察的续排。
   */
  epoch: number
}

/**
 * 受监管轮询器。预算推进经操作账本的单写队列；手动查询不消耗自动预算；查询
 * 失败也占预算并把到限暂停落盘；每次续排把下次到期时间写入等待状态，重启后
 * 按剩余时间恢复；真实时间超限不突发补跑错过的轮次（到期时按当前时刻重新
 * 排程）。
 */
export class SupervisedPoller {
  readonly #options: SupervisedPollerOptions
  readonly #runtimes = new Map<string, PollRuntime>()
  readonly #clock: PollClock
  readonly #controller = new AbortController()
  #disposed = false

  /**
   * 创建轮询器。
   * @param options - 依赖与配置。
   */
  constructor(options: SupervisedPollerOptions) {
    this.#options = options
    this.#clock = options.clock ?? {
      setTimer: (callback, ms) => {
        const handle = setTimeout(callback, ms)
        handle.unref()
        return handle
      },
      clearTimer: handle => { clearTimeout(handle as NodeJS.Timeout) },
    }
  }

  /**
   * 为一个已受理意图登记或恢复轮询；已有计时或在途查询的意图跳过（重复登记
   * 是幂等的，在途查询并入同一观察，不产生并发查询），到限暂停、预算用尽与
   * 已归档的记录不续排。
   * @param record - 已受理且带任务 id 的记录。
   * @returns nothing。
   */
  schedule(record: OperationRecord): void {
    if (this.#disposed || record.taskId === undefined || record.wait.terminal !== undefined || record.archivedAt !== undefined) return
    const runtime = this.#runtimes.get(record.operationId) ?? { epoch: 0 }
    this.#runtimes.set(record.operationId, runtime)
    // 重新登记即恢复观察：取消后的在途查询照常排空，不产生第二次并发查询；
    // 旧查询按发起时的观察代次已失效，排空后由它触发恢复观察的续排。
    runtime.canceled = false
    if (runtime.timer !== undefined || runtime.inflight !== undefined) return
    this.#arm(record.operationId)
  }

  /**
   * 手动查询一次：与在途查询合并，不消耗自动预算、不改变暂停状态、不新开自动
   * 轮询；到限暂停的意图也允许单次。需要查询后的最新事实时用 {@link pollNow}。
   * @param operationId - 意图 id。
   * @returns 是否发起或合并了一次查询。
   */
  pollOnce(operationId: string): boolean {
    if (this.#disposed) return false
    const record = this.#options.store.of(operationId)
    if (record === undefined || record.taskId === undefined || record.wait.terminal !== undefined || record.archivedAt !== undefined) return false
    const runtime = this.#runtimes.get(operationId) ?? { epoch: 0 }
    this.#runtimes.set(operationId, runtime)
    runtime.canceled = false
    if (runtime.inflight !== undefined) {
      // 在途查询是取消前发起的旧查询时，它注定按旧代次丢弃：排空后补发一次
      // 手动读，不把注定失效的旧查询当作本次查询成功。
      if (runtime.inflightEpoch !== runtime.epoch) runtime.pendingManual = true
      return true
    }
    void this.#runQuery(operationId, runtime, 'manual')
    return true
  }

  /**
   * 手动查询一次并等待其结算，返回查询后的最新记录快照：后台轮询只更新账本，
   * 需要向用户核对最新事实的路径从这里读取。无查询资格（记录缺席、已归档、
   * 已终态或已卸载）时不查询，直接返回当前快照。
   * @param operationId - 意图 id。
   * @returns 查询后的记录快照；记录缺席或已卸载时为 undefined。
   */
  async pollNow(operationId: string): Promise<OperationRecord | undefined> {
    if (this.#disposed) return undefined
    if (!this.pollOnce(operationId)) return this.#options.store.of(operationId)
    const pending = this.#runtimes.get(operationId)?.inflight
    if (pending !== undefined) await pending
    // 失活旧查询排空后排队的补读也要等它结算：返回的快照反映补读后的最新
    // 事实，而不是注定丢弃的旧在途留下的旧快照。
    const queued = this.#runtimes.get(operationId)?.inflight
    if (queued !== undefined && queued !== pending) await queued
    return this.#options.store.of(operationId)
  }

  /**
   * 停止一个意图的轮询：撤计时器、递增观察代次并停止结算，取消后迟到的查询
   * 结果不结算、不写错误、不交付，不改账本等待状态。在途查询与已启动的通知
   * 保留到收场，供卸载排空；重新登记恢复观察后由排空的旧查询触发剩余预算的
   * 续排。
   * @param operationId - 意图 id。
   * @returns nothing。
   */
  cancel(operationId: string): void {
    const runtime = this.#runtimes.get(operationId)
    if (runtime === undefined) return
    if (runtime.timer !== undefined) this.#clock.clearTimer(runtime.timer)
    runtime.timer = undefined
    runtime.canceled = true
    runtime.epoch += 1
    if (runtime.inflight === undefined) this.#runtimes.delete(operationId)
  }

  /**
   * 先停止新调度与计时器，再等待全部在途查询、终态回调与后台通知收场（含已
   * 取消意图的在途工作）；之后迟到的查询结果不再结算、不再回调。
   */
  async dispose(): Promise<void> {
    this.#disposed = true
    for (const runtime of this.#runtimes.values()) {
      if (runtime.timer !== undefined) this.#clock.clearTimer(runtime.timer)
    }
    this.#controller.abort()
    const inflight = [...this.#runtimes.values()].map(runtime => runtime.inflight).filter((pending): pending is Promise<void> => pending !== undefined)
    this.#runtimes.clear()
    await Promise.allSettled(inflight)
  }

  /**
   * 按等待状态排下一次到期：有未来到期时间按剩余时间排（重启恢复），否则按
   * 生效预算的当前段间隔排；paused、预算两段用尽与已归档不续排。生效预算取
   * 冻结值优先，运行配置缺席而冻结预算在场的记录照常续排。到期时间写入等待
   * 状态，已有计时器先撤再排，同一意图始终至多一个计时器。
   */
  #arm(operationId: string): void {
    if (this.#disposed) return
    const record = this.#options.store.of(operationId)
    if (record === undefined || record.wait.terminal !== undefined || record.archivedAt !== undefined || record.wait.status === 'paused') return
    const budget = budgetOf(record, this.#options.wait())
    if (budget === undefined) return
    if (record.wait.fastUsed >= budget.maxPolls && record.wait.slowUsed >= budget.continuationMaxPolls) return
    const runtime = this.#runtimes.get(operationId)
    if (runtime === undefined || runtime.canceled) return
    const now = this.#now()
    const interval = record.wait.slowUsed > 0 || record.wait.fastUsed >= budget.maxPolls
      ? budget.continuationIntervalSeconds
      : budget.pollIntervalSeconds
    const dueAt = record.wait.nextDueAt !== undefined && record.wait.nextDueAt > now ? record.wait.nextDueAt : now + interval * 1000
    if (runtime.timer !== undefined) this.#clock.clearTimer(runtime.timer)
    this.#scheduleTick(operationId, runtime, dueAt)
    if (record.wait.nextDueAt !== dueAt) void this.#recordNextDue(operationId, dueAt)
  }

  /**
   * 排一次到期回调：延迟截断到定时器可表达的最大值；到点时真实时刻仍未到期
   * 就续排剩余等待，不提前查询，也不改写记录里的下次到期时间。
   */
  #scheduleTick(operationId: string, runtime: PollRuntime, dueAt: number): void {
    runtime.timer = this.#clock.setTimer(() => {
      const current = this.#runtimes.get(operationId)
      if (current === undefined || current !== runtime) return
      current.timer = undefined
      // 分段等待：本次延迟被截断到定时器上限，到点续排剩余时间，到齐才查询。
      if (dueAt > this.#now()) {
        this.#scheduleTick(operationId, current, dueAt)
        return
      }
      // 在途查询并入这次到期：结算后恢复续排，不叠加第二个计时器。
      if (current.inflight !== undefined) {
        current.absorbedTick = true
        return
      }
      void this.#runQuery(operationId, current, 'scheduled')
    }, Math.min(Math.max(0, dueAt - this.#now()), MAX_TIMER_DELAY_MS))
  }

  /** 把下次到期时间写入等待状态；终态后不再记录，写失败记告警不停排程。 */
  async #recordNextDue(operationId: string, dueAt: number): Promise<void> {
    const outcome = await this.#options.store.mutate(operationId, ['accepted'], current =>
      current.wait.terminal !== undefined || current.wait.nextDueAt === dueAt
        ? current
        : { ...current, wait: { ...current.wait, nextDueAt: dueAt } })
    if (!outcome.ok && !this.#disposed) this.#options.logger?.warn(`yootun-im-weixin-video: next poll due time not persisted: ${operationId}`)
  }

  /** 本次执行是否仍属于发起时的活跃观察：卸载、取消或代次推进后一律视为失活。 */
  #active(operationId: string, runtime: PollRuntime, epoch: number): boolean {
    return !this.#disposed && !runtime.canceled && runtime.epoch === epoch && this.#runtimes.get(operationId) === runtime
  }

  /**
   * 发起一次查询；与在途查询合并（同一意图至多一个在途查询），旧调度不叠加。
   * 被取消又重新登记恢复的观察，在排空的旧查询之后按剩余预算恢复续排。
   */
  async #runQuery(operationId: string, runtime: PollRuntime, reason: 'manual' | 'scheduled'): Promise<void> {
    if (this.#disposed || runtime.canceled || runtime.inflight !== undefined) return
    const epoch = runtime.epoch
    const execution = this.#execute(operationId, runtime, epoch, reason)
    runtime.inflight = execution
    runtime.inflightEpoch = epoch
    try {
      await execution
    } finally {
      if (runtime.inflight === execution) {
        runtime.inflight = undefined
        runtime.inflightEpoch = undefined
      }
      if (runtime.canceled && this.#runtimes.get(operationId) === runtime) this.#runtimes.delete(operationId)
      else if (runtime.epoch !== epoch && runtime.timer === undefined && this.#runtimes.get(operationId) === runtime) {
        // 本查询被取消，观察随后重新登记恢复：旧结果已按代次丢弃，这里按
        // 剩余预算恢复续排，不产生与旧查询并发的第二次查询。
        this.#arm(operationId)
      }
      // 排队的手动补读：失活旧查询已排空、观察已恢复且未再取消或卸载时，按
      // 当前代次补发恰好一次手动读；它不占自动预算，也不重开自动续排。
      if (runtime.pendingManual === true) {
        runtime.pendingManual = false
        if (!this.#disposed && !runtime.canceled && this.#runtimes.get(operationId) === runtime
          && runtime.inflight === undefined && runtime.epoch !== epoch) {
          void this.#runQuery(operationId, runtime, 'manual')
        }
      }
    }
  }

  /** 单次查询的完整生命周期：预算、读取、终态结算、续排；失活即丢弃。 */
  async #execute(operationId: string, runtime: PollRuntime, epoch: number, reason: 'manual' | 'scheduled'): Promise<void> {
    const resolved = this.#options.wait()
    const snapshot = this.#options.store.of(operationId)
    // 冻结预算缺席的旧记录没有预算证据，运行配置也缺席时不发起查询（不提前执行）。
    if (snapshot === undefined || budgetOf(snapshot, resolved) === undefined || !this.#active(operationId, runtime, epoch)) return
    // 实际读前再次核实原身份：会话退役或本地身份漂移后不发读请求，也不消耗
    // 预算，停止本意图的自动观察；恢复后重新登记才续查。
    if (this.#options.verifyRead !== undefined && !this.#options.verifyRead(snapshot)) {
      this.cancel(operationId)
      return
    }
    const checkedAt = this.#now()
    const outcome = await this.#options.store.mutate(operationId, ['accepted'], current => {
      const effective = budgetOf(current, resolved)
      if (effective === undefined) return current
      return {
        ...current,
        wait: reason === 'manual'
          // 手动查询只刷新最近查询时刻，不消耗自动预算。
          ? { ...current.wait, lastCheckedAt: checkedAt }
          : budgetStepOf(current.wait, effective, checkedAt),
      }
    })
    if (!outcome.ok || !this.#active(operationId, runtime, epoch)) return
    const record = outcome.record
    let view: MediaTaskView
    try {
      view = await this.#options.query(record.taskId ?? '', this.#controller.signal, record)
    } catch (error: unknown) {
      if (!this.#active(operationId, runtime, epoch)) return
      await this.#onQueryError(operationId, runtime, epoch, error, reason)
      return
    }
    // 卸载、取消或代次推进后迟到的结果不结算不回调；网络取消不能撤回已发请求，按未知结果处理。
    if (!this.#active(operationId, runtime, epoch)) return
    // 查询与结算之间可能已有终态写入：终态不因迟到响应回退。
    const latest = this.#options.store.of(operationId)
    if (latest === undefined || latest.wait.terminal !== undefined) return
    if (view.id !== latest.taskId || view.kind !== 'video') {
      await this.#options.store.mutate(operationId, ['accepted'], current => ({
        ...current,
        wait: { ...current.wait, lastQueryError: 'task_identity_mismatch' },
      }))
      if (!this.#active(operationId, runtime, epoch)) return
      await this.#attendQuietly(operationId, latest, 'query_error')
      this.cancel(operationId)
      return
    }
    if (view.status === 'queued' || view.status === 'running') {
      await this.#settleBudget(operationId, runtime, epoch, reason, 'success')
      return
    }
    // 可判定终态已取得：就绪读数先于终态落盘与回调内的任何等待，写回落盘等待
    // 由此计入接收端的时延分段起点。
    const readyAtMs = this.#observerNowMs()
    const terminal = { status: view.status, ...(view.errorCode === undefined ? {} : { reason: view.errorCode }) } as const
    const videoUrl = view.status === 'succeeded' ? videoOutputOf(view.outputs, this.#now()) : undefined
    // 首次可靠终态的落盘时刻与终态同拍写入：用时代码据此冻结，查询、重启与补
    // 发不再增加已终态任务的用时。
    const terminalAt = this.#now()
    const settled = await this.#options.store.mutate(operationId, ['accepted'], current => ({
      ...current,
      wait: { ...omitQueryErrorOf(omitNextDueOf(current.wait)), status: 'terminal' as const, terminal, terminalAt },
    }))
    // 终态事实已落盘；取消或卸载后不再回调交付，收尾由下一次挂载的续跑路径处理。
    if (!this.#active(operationId, runtime, epoch)) return
    // 终态回调在调度状态释放之前等待收场：卸载等待在途回调；回调抛错只有
    // 脱敏告警，不产生游离拒绝，之后照常释放调度状态。
    if (settled.ok) await this.#finishTerminalQuietly(operationId, settled.record, terminal, videoUrl, readyAtMs)
    this.cancel(operationId)
  }

  /**
   * 共享的预算结算。手动查询只清除上次错误并在并入到期 tick 时恢复续排，不动
   * 预算与暂停状态。自动查询：预算已在前置变更中消耗；两段用尽把 `paused`
   * 落盘并停止续排（查询失败与正常到限同一口径），否则续排并刷新到期时间，
   * 首段用尽只说明一次仍在生成。
   */
  async #settleBudget(operationId: string, runtime: PollRuntime, epoch: number, reason: 'manual' | 'scheduled', kind: 'success' | 'error'): Promise<void> {
    if (!this.#active(operationId, runtime, epoch)) return
    if (reason === 'manual') {
      if (kind === 'success') await this.#clearQueryError(operationId)
      if (runtime.absorbedTick) {
        runtime.absorbedTick = false
        this.#arm(operationId)
      }
      return
    }
    const resolved = this.#options.wait()
    const outcome = await this.#options.store.mutate(operationId, ['accepted'], current => {
      if (current.wait.terminal !== undefined) return current
      const effective = budgetOf(current, resolved)
      if (effective === undefined) return current
      const base = kind === 'success' ? omitQueryErrorOf(current.wait) : current.wait
      const exhausted = current.wait.fastUsed >= effective.maxPolls && current.wait.slowUsed >= effective.continuationMaxPolls
      return {
        ...current,
        wait: {
          ...omitNextDueOf(base),
          ...(exhausted && current.wait.status !== 'paused' ? { status: 'paused' as const } : {}),
        },
      }
    })
    if (!outcome.ok || !this.#active(operationId, runtime, epoch)) return
    const budget = budgetOf(outcome.record, resolved)
    if (budget === undefined) return
    if (outcome.record.wait.status === 'paused') {
      // 到限先撤计时器；通知与运行时保留到收场，卸载等待它。
      this.cancel(operationId)
      await this.#attendQuietly(operationId, outcome.record, 'poll_limit')
      return
    }
    if (kind === 'success' && outcome.record.wait.fastUsed >= budget.maxPolls && !outcome.record.wait.announcedRunning) {
      // 首段用尽只说明一次仍在生成，随后进入低频续查。
      const announced = await this.#options.store.mutate(operationId, ['accepted'], current => ({
        ...current,
        wait: { ...current.wait, announcedRunning: true },
      }))
      if (!this.#active(operationId, runtime, epoch)) return
      if (announced.ok) await this.#attendQuietly(operationId, announced.record, 'still_running')
    }
    this.#arm(operationId)
  }

  /** 清除最近一次查询失败说明；成功的查询结果取代旧错误。 */
  async #clearQueryError(operationId: string): Promise<void> {
    const current = this.#options.store.of(operationId)
    if (current === undefined || current.wait.terminal !== undefined || current.wait.lastQueryError === undefined) return
    await this.#options.store.mutate(operationId, ['accepted'], record => {
      const { lastQueryError: _cleared, ...rest } = record.wait
      return { ...record, wait: rest }
    })
  }

  /** 查询失败：错误记入等待状态；失败也占预算（已在前置变更消耗），预算内续排。 */
  async #onQueryError(operationId: string, runtime: PollRuntime, epoch: number, error: unknown, reason: 'manual' | 'scheduled'): Promise<void> {
    const detail = error instanceof MediaWorkflowError ? error.code : 'query_failed'
    const outcome = await this.#options.store.mutate(operationId, ['accepted'], current => ({
      ...current,
      wait: { ...current.wait, lastQueryError: detail },
    }))
    if (!outcome.ok || !this.#active(operationId, runtime, epoch)) return
    this.#options.logger?.warn(`yootun-im-weixin-video: task query failed: ${detail}`)
    await this.#settleBudget(operationId, runtime, epoch, reason, 'error')
  }

  /**
   * 等待终态交付回调收场；回调抛错只有脱敏告警，不产生游离 rejection，调用方
   * 照常继续收场路径。
   */
  async #finishTerminalQuietly(operationId: string, record: OperationRecord, terminal: NonNullable<OperationRecord['wait']['terminal']>, videoUrl: string | undefined, readyAtMs: number): Promise<void> {
    try {
      await this.#options.onTerminal(record, terminal, videoUrl, readyAtMs)
    } catch (error: unknown) {
      this.#warnCallbackFailure(operationId, 'terminal delivery', error)
    }
  }

  /** 等待一次后台注意通知收场；回调抛错只有脱敏告警，不产生游离 rejection。 */
  async #attendQuietly(operationId: string, record: OperationRecord, kind: 'still_running' | 'poll_limit' | 'query_error'): Promise<void> {
    try {
      await this.#options.onAttention(record, kind)
    } catch (error: unknown) {
      this.#warnCallbackFailure(operationId, `${kind} notice`, error)
    }
  }

  /** 回调失败的可见脱敏告警：只记错误类别，不透出错误原文或载荷。 */
  #warnCallbackFailure(operationId: string, what: string, error: unknown): void {
    const detail = error instanceof MediaWorkflowError ? error.code : error instanceof Error ? error.name : 'unknown'
    this.#options.logger?.warn(`yootun-im-weixin-video: ${what} callback failed for ${operationId}: ${detail}`)
  }

  #now(): number {
    return this.#options.now?.() ?? Date.now()
  }

  /** 可判定终态时刻的单调毫秒读数；注入缺席或返回 undefined 时用进程单调钟。 */
  #observerNowMs(): number {
    return this.#options.observerNowMs?.() ?? performance.now()
  }
}

/**
 * 取一条记录生效的轮询预算：受理时冻结在等待状态的四字段优先；冻结预算缺席
 * 的旧记录没有冻结证据，按运行中已解析配置执行；两者都缺席时调度与查询不
 * 提前执行。
 * @param record - 当前操作记录。
 * @param resolved - 运行中已解析的等待配置；缺席时只用冻结预算。
 * @returns 本次调度与预算推进使用的预算；无预算证据时为 undefined。
 */
function budgetOf(record: OperationRecord, resolved: ResolvedWait | undefined): PollBudget | undefined {
  return record.wait.pollBudget ?? resolved
}

/**
 * 自动查询的预算推进：按生效预算切段——首段计 `fast`，其后计 `slow`；同时记
 * 录最近查询时刻。
 * @param wait - 当前等待状态。
 * @param limits - 生效的轮询预算（冻结值优先）。
 * @param checkedAt - 本次查询时刻。
 * @returns 推进后的等待状态。
 */
function budgetStepOf(wait: OperationRecord['wait'], limits: PollBudget, checkedAt: number): OperationRecord['wait'] {
  const firstSegment = wait.slowUsed === 0 && wait.fastUsed < limits.maxPolls
  return {
    ...wait,
    fastUsed: firstSegment ? wait.fastUsed + 1 : wait.fastUsed,
    slowUsed: firstSegment ? wait.slowUsed : wait.slowUsed + 1,
    lastCheckedAt: checkedAt,
  }
}

/**
 * 从产物列表选出相符的视频产物；不取封面帧或参考图，已过有效期或有效期格式
 * 非法的产物不返回。没有有效期证据（缺失或 null）的产物不推断剩余时长，由
 * 调用方核对后交付。
 * @param outputs - 任务产物列表。
 * @param now - 当前时刻毫秒；缺席时不做过期判断。
 * @returns 第一个仍有效的 `type=video` 公网地址；没有时为 undefined。
 */
export function videoOutputOf(
  outputs: readonly { readonly type: string; readonly url: string; readonly expiresAt?: string | null }[] | undefined,
  now?: number,
): string | undefined {
  return outputs?.find(output => output.type === 'video' && !outputExpiredOf(output.expiresAt, now))?.url
}

/** 判断一个产物的有效期是否已过；缺失或显式 null 不判过期，其余值不合法即从严判过期。 */
function outputExpiredOf(expiresAt: string | null | undefined, now: number | undefined): boolean {
  if (expiresAt === undefined || expiresAt === null) return false
  const at = expiryEpochMsOf(expiresAt)
  if (at === undefined) return true
  return now !== undefined && at <= now
}

/** 带时区 ISO 8601 日期时间：日期、时分秒、可选小数秒，结尾必须是 Z 或 ±HH:MM 偏移。 */
const EXPIRY_FORMAT = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:[Zz]|([+-])(\d{2}):(\d{2}))$/

/** 每月天数；闰年按 400 年规则计算。 */
function daysInMonthOf(year: number, month: number): number {
  if (month === 2) return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28
  return [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] ?? 31
}

/**
 * 把带时区的 ISO 8601 时刻解析为毫秒；不经 `Date.parse` 的宽松校正。空串、
 * 缺时区、不存在的日期（如 2 月 31 日）、越界分量与未知格式都不解析。
 * @param expiresAt - 产物有效期原始字段值。
 * @returns 绝对时刻毫秒；无法严格解析时为 undefined。
 */
function expiryEpochMsOf(expiresAt: string): number | undefined {
  const match = EXPIRY_FORMAT.exec(expiresAt)
  if (match === null) return undefined
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = Number(match[6])
  if (![year, month, day, hour, minute, second].every(Number.isFinite)) return undefined
  if (month < 1 || month > 12 || day < 1 || day > daysInMonthOf(year, month)) return undefined
  if (hour > 23 || minute > 59 || second > 59) return undefined
  let epoch = Date.UTC(year, month - 1, day, hour, minute, second)
  const fraction = match[7]
  if (fraction !== undefined) epoch += Number((fraction + '000').slice(0, 3))
  const sign = match[8]
  if (sign !== undefined) {
    const offsetHour = Number(match[9])
    const offsetMinute = Number(match[10])
    if (offsetHour > 23 || offsetMinute > 59) return undefined
    const offset = (offsetHour * 60 + offsetMinute) * 60_000
    epoch += sign === '+' ? -offset : offset
  }
  return epoch
}

/** 去掉等待状态里的下次到期时间；终态与暂停不再排程。 */
function omitNextDueOf(wait: OperationRecord['wait']): OperationRecord['wait'] {
  const { nextDueAt: _dropped, ...rest } = wait
  return rest
}

/** 去掉等待状态里的最近查询错误；成功结果与终态取代旧错误。 */
function omitQueryErrorOf(wait: OperationRecord['wait']): OperationRecord['wait'] {
  const { lastQueryError: _cleared, ...rest } = wait
  return rest
}
