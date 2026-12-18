/**
 * 创作台 Host 侧严格授权与代次管理：把 Workbench 连接器上的一次严格员工解析
 * 组织成单调递增的授权代次，供本插件 Host 侧在创建、读文件、删除、写入、轮询
 * 返回等敏感动作上校验本人与代次。解析依赖按
 * 结构契约注入（生产接线为 `@yootun/dsh-workbench-access` 根导出的
 * `resolveCreativeEmployee` 与连接器 `onInvalidate`），本模块不导入它们：
 * 明确无权（`null`）落 unauthorized 且不重试；不可判定（reject 或解析超时）落
 * unavailable 并按固定退避序列有界复核。连接器失效按原因分流：凭证换代同步作废
 * 在途解析与当前代次并立即快速复核；传输失效沿同一退避序列有界复核，预算跨连续
 * 失效保留、不因失效重置；连接器卸载不重连，落显式暂停。
 * {@linkcode CreativeAccessService.verify} 为敏感动作提供可等待的按当前代次合并
 * 的即时严格复核：不读缓存、不跟随自动重试、绝不返回跨代票据，失败与作废以
 * null 结束（暂停访问）。迟到结果按代次自检丢弃，缓存绝不跨身份复用。状态与
 * 日志不携带提示词、路径或凭证。
 * @module
 */

/** 创作台授权的四个阶段：解析中 / 已授权 / 明确无权 / 暂不可判定。 */
export type CreativeAccessPhase = 'pending' | 'authorized' | 'unauthorized' | 'unavailable'

/**
 * 连接器失效原因（与 Workbench 连接器 `onInvalidate` 的原因语义对齐）：凭证换代
 * `credential`、传输失效 `transport`、卸载 `dispose`。
 */
export type ConnectorInvalidation = 'credential' | 'transport' | 'dispose'

/** 授权代次的当前快照（冻结对象；两次变化之间引用稳定）。 */
export interface CreativeAccessState {
  readonly phase: CreativeAccessPhase
  /** 仅 authorized 时为当前员工 id；其余阶段 null。 */
  readonly employeeId: string | null
  /**
   * unavailable 时的稳定原因码：连接器稳定码、`transport_error`、解析超时的
   * `resolve_timeout`，或连接器已卸载的 `connector_disposed`；其余 null。
   */
  readonly reason: string | null
  /** 单调递增代次：phase 或 employeeId 变化即 +1，任何既有票据随之作废。 */
  readonly generation: number
}

/**
 * 一次授权使用票据：敏感动作开工前经 {@linkcode CreativeAccessService.current}
 * 或 {@linkcode CreativeAccessService.verify} 领取，动作的任何异步续段（回调、
 * 轮询返回、下载）以此复核授权是否仍然有效。
 */
export interface CreativeAccessTicket {
  /** 签发时解析到的本人员工 id。 */
  readonly employeeId: string
  /** 签发时的授权代次。 */
  readonly generation: number
  /** 该票据的代次是否仍是当前授权代次；插件卸载后恒 false。 */
  isCurrent(): boolean
}

/** 授权快照的可订阅读面（与官方 slots 的 HostObservable 结构兼容，不导入官方包）。 */
export interface CreativeAccessObservable {
  getSnapshot(): CreativeAccessState
  subscribe(listener: () => void): () => void
}

/**
 * 创作台授权代次服务（本插件 Host 半 provide `ctx.yootunCreativeAccess`）：
 * Host 侧的路由与后台任务按 {@linkcode current} / {@linkcode verify}
 * 领票开工、按 {@linkcode CreativeAccessTicket.isCurrent} 复核、按
 * {@linkcode onInvalidate} 取消在途动作。
 */
export interface CreativeAccessService {
  /** 当前授权快照。 */
  readonly state: CreativeAccessObservable
  /** 当前授权票据；非 authorized（含卸载后）返回 null。 */
  current(): CreativeAccessTicket | null
  /**
   * 发起一次解析；已有未作废的在途解析时合并（并发合并，不发新请求）。解析
   * 进行中或已授权时调用安全：结果落状态前先过代次自检。
   */
  refresh(): void
  /**
   * 即时严格复核（敏感动作开工前调用）：发起新解析并等待其按当前代次落定，
   * 落 authorized 返回新票据，其余结果（明确无权、不可判定、失效、解析超时、
   * 卸载）返回 null 供调用方暂停访问。同代次在途解析合并等待；不读缓存、
   * 不跟随自动重试、绝不返回跨代票据。以 {@linkcode RESOLVE_TIMEOUT_MS} 为
   * 等待上界，不会因悬挂的连接器调用永久挂起。
   */
  verify(): Promise<CreativeAccessTicket | null>
  /** 订阅代次失效（generation 递增与卸载即同步通知，早于状态订阅者）。返回退订函数。 */
  onInvalidate(listener: () => void): () => void
  /** 卸载：作废已签发票据与在途解析、abort 请求、清重试定时器、恰一次通知失效订阅者后全部退订。 */
  dispose(): void
}

/** 解析依赖的结构契约；生产接线见插件 Host 半 `apply`。 */
export interface CreativeAccessDeps {
  /**
   * 解析当前凭证的创作台员工：明确无权 resolve `null`；不可判定 reject（稳定码
   * 错误）。实现必须接受 `signal` 并在其 abort 后放弃请求；永不落定由
   * {@linkcode RESOLVE_TIMEOUT_MS} 兜底结算。
   */
  resolve(signal: AbortSignal): Promise<{ readonly employeeId: string } | null>
  /**
   * 订阅连接器失效：listener 收到失效原因（{@linkcode ConnectorInvalidation}），
   * 同步分发、早于任何重连；未携带原因的旧视图通知按凭证换代处置。
   */
  onConnectorInvalidate(listener: (reason?: ConnectorInvalidation) => void): () => void
}

/** 组装选项（测试注入缝；生产全部缺省）。 */
export interface CreativeAccessOptions {
  /** 不可判定后的重试退避序列（毫秒）；序列耗尽即停，缺省 {@linkcode RETRY_DELAYS_MS}。 */
  retryDelays?: readonly number[]
  /** 单次解析的等待上界（毫秒），缺省 {@linkcode RESOLVE_TIMEOUT_MS}。 */
  resolveTimeoutMs?: number
}

/** 不可判定后的自动重试退避（毫秒）：最多重试 3 次；确定性答案（null）与显式复核由外部事件驱动。 */
export const RETRY_DELAYS_MS: readonly number[] = Object.freeze([1_000, 3_000, 10_000])

/** 单次解析的等待上界（毫秒）：悬挂的连接器调用按不可判定（`resolve_timeout`）落定；缺省与连接器调用预算同口径。 */
export const RESOLVE_TIMEOUT_MS = 60_000

/** Extract a stable reason from a rejection without carrying sensitive values. */
function stableReasonOf(error: unknown): string {
  const code = (error as { code?: unknown } | undefined)?.code
  return typeof code === 'string' && code !== '' ? code : 'transport_error'
}

/** 一次 verify 的等待者：解析按当前代次落定（票据或 null）、被作废或被卸载时结算。 */
type VerifyWaiter = (ticket: CreativeAccessTicket | null) => void

/** 当前在途解析：作废标记、verify 等待者与强制结算入口。 */
interface Attempt {
  controller: AbortController
  /** 被失效或卸载作废后，其迟到结果一律丢弃。 */
  voided: boolean
  /** 超时触发的落定：不可判定原因固定为 `resolve_timeout`。 */
  timedOut: boolean
  readonly verifyWaiters: VerifyWaiter[]
  /** 作废路径的同步结算：abort 在途请求、释放挂起协程并停掉超时 timer（幂等）。 */
  release(): void
}

/**
 * 组装授权代次服务。
 * @param deps - 解析与连接器失效订阅的结构契约实现。
 * @param options - 退避序列、解析超时等可调项（测试注入缝）。
 * @returns the creative access service.
 */
export function createCreativeAccessService(deps: CreativeAccessDeps, options: CreativeAccessOptions = {}): CreativeAccessService {
  const retryDelays = options.retryDelays ?? RETRY_DELAYS_MS
  const resolveTimeoutMs = options.resolveTimeoutMs ?? RESOLVE_TIMEOUT_MS
  let state: CreativeAccessState = Object.freeze({ phase: 'pending', employeeId: null, reason: null, generation: 0 })
  const stateListeners = new Set<() => void>()
  const invalidateListeners = new Set<() => void>()
  let disposed = false
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  /** 已消耗的自动重试预算；确定性答案或凭证换代后的新解析归零，连续传输失效保留。 */
  let retriesUsed = 0
  let active: Attempt | undefined
  /** 失效通知重入守卫：通知回调内触发的失效或卸载不再递归分发。 */
  let notifying = false

  const emit = (): void => {
    for (const listener of [...stateListeners]) {
      try {
        listener()
      } catch (_listenerFailed: unknown) {
        // 订阅者回调异常不阻断其余订阅者；回调自行保证可重入（与连接器失效通知同口径）。
      }
    }
  }
  const notifyInvalidate = (): void => {
    if (notifying) return
    notifying = true
    try {
      for (const listener of [...invalidateListeners]) {
        try {
          listener()
        } catch (_listenerFailed: unknown) {
          // 同上：单个失效监听器的异常不得阻断其余监听器或状态通知。
        }
      }
    } finally {
      notifying = false
    }
  }

  /** 落一次确定性结果；phase 或员工变化时递增代次并先通知失效订阅者再广播状态。 */
  function settle(phase: CreativeAccessPhase, employeeId: string | null, reason: string | null): void {
    // 同结果保持既有快照引用且不重复通知：两次变化之间 getSnapshot 引用稳定。
    if (state.phase === phase && state.employeeId === employeeId && state.reason === reason) return
    const identityChanged = state.phase !== phase || state.employeeId !== employeeId
    state = Object.freeze({
      phase,
      employeeId,
      reason,
      generation: identityChanged ? state.generation + 1 : state.generation,
    })
    if (identityChanged) notifyInvalidate()
    emit()
  }

  const clearRetryTimer = (): void => {
    if (retryTimer === undefined) return
    clearTimeout(retryTimer)
    retryTimer = undefined
  }

  /** 构造当前授权票据；非 authorized 或已卸载（含结算回调内卸载）返回 null。 */
  const currentTicket = (): CreativeAccessTicket | null => {
    if (disposed || state.phase !== 'authorized' || state.employeeId === null) return null
    const employeeId = state.employeeId
    const generation = state.generation
    return {
      employeeId,
      generation,
      isCurrent: () => !disposed && state.phase === 'authorized' && state.employeeId === employeeId && state.generation === generation,
    }
  }

  /** 结算一次解析的全部 verify 等待者；作废路径统一为 null。 */
  function finishAttempt(attempt: Attempt, ticket: CreativeAccessTicket | null): void {
    for (const waiter of attempt.verifyWaiters.splice(0)) waiter(ticket)
  }

  /** 作废在途解析并清掉挂起的重试：失效事件（凭证换代/传输/卸载）与卸载的同步前缀。 */
  function voidOutstanding(): void {
    if (active !== undefined) {
      const voided = active
      active = undefined
      voided.voided = true
      voided.release()
      finishAttempt(voided, null)
    }
    clearRetryTimer()
  }

  /** 不可判定后的下一次自动复核；预算耗尽即停（状态保持 unavailable），不再排 timer。 */
  function armRetry(): void {
    // 卸载或已有更新的在途解析接管结果时不再排程：回调内卸载绝不排新任务，
    // 失效回调内发起的显式 verify 单飞不被旧续段的退避作废。
    if (disposed || active !== undefined) return
    const delay = retryDelays[retriesUsed]
    if (delay === undefined) return
    retriesUsed += 1
    retryTimer = setTimeout(() => {
      retryTimer = undefined
      void run([])
    }, delay)
  }

  async function run(waiters: readonly VerifyWaiter[]): Promise<void> {
    if (disposed) return
    // 调用方已保证无在途；此行收敛通知回调内 reentrant 发起的第二个解析。
    voidOutstanding()
    const controller = new AbortController()
    const deadline = Promise.withResolvers<void>()
    const attempt: Attempt = {
      controller,
      voided: false,
      timedOut: false,
      verifyWaiters: [...waiters],
      release: () => {
        controller.abort()
        deadline.resolve()
      },
    }
    active = attempt
    const timeoutTimer = setTimeout(() => {
      attempt.timedOut = true
      attempt.release()
    }, resolveTimeoutMs)
    let failure: string | undefined
    let employee: { readonly employeeId: string } | null
    try {
      employee = await Promise.race([
        deps.resolve(controller.signal),
        deadline.promise.then(() => { throw new Error('resolve deadline exceeded') }),
      ])
    } catch (error: unknown) {
      employee = null
      failure = attempt.timedOut ? 'resolve_timeout' : stableReasonOf(error)
    } finally {
      clearTimeout(timeoutTimer)
    }
    // 超时优先：release 的 abort 可能引发迟到落定（授权值或放弃式 null），一律按
    // 不可判定结算，不授予、不恢复旧代次。
    if (failure === undefined && attempt.timedOut) failure = 'resolve_timeout'
    // 迟到结果（被失效作废、被卸载、或已让位给更新代次）一律丢弃，不覆盖状态。
    if (disposed || attempt.voided || active !== attempt) return
    active = undefined
    if (failure === undefined) {
      retriesUsed = 0
      if (employee === null) {
        // null 是确定的无权答案：不重试；恢复授权由下一次失效事件或显式 verify 复核。
        settle('unauthorized', null, null)
        finishAttempt(attempt, null)
      } else {
        settle('authorized', employee.employeeId, null)
        finishAttempt(attempt, currentTicket())
      }
      return
    }
    // 不可判定：暂停访问（票据为 null），按退避序列有界复核，预算耗尽即停。
    settle('unavailable', null, failure)
    finishAttempt(attempt, null)
    armRetry()
  }

  const unsubscribeConnector = deps.onConnectorInvalidate((reason) => {
    if (disposed) return
    // 「立即取消」在连接器失效的同步段内完成：作废在途解析、挂起 verify 与当前
    // 代次，访问暂停；后续处置按原因分流。凭证换代的新解析排到宏任务之后——
    // 此刻连接尚未重建，同步发起会在旧凭证的连接上发出。
    voidOutstanding()
    if (reason === 'transport') {
      // 传输失效（401/404 口径）：立即复核大概率再次失败，沿退避序列有界复核；
      // 预算跨连续失效保留，不因失效重置。预算耗尽落显式暂停，等显式 verify 或
      // 凭证换代驱动。
      const delay = retryDelays[retriesUsed]
      if (delay === undefined) {
        settle('unavailable', null, 'transport_error')
        return
      }
      settle('pending', null, null)
      // 失效通知回调可能已卸载服务或发起新显式复核：不再排自动重试。
      if (disposed || active !== undefined) return
      retriesUsed += 1
      retryTimer = setTimeout(() => {
        retryTimer = undefined
        void run([])
      }, delay)
      return
    }
    if (reason === 'dispose') {
      // 连接器已卸载：不重连、不排任何解析；恢复由连接器重新装载与显式 verify 驱动。
      settle('unavailable', null, 'connector_disposed')
      return
    }
    // 凭证换代：新凭证可能有效，立即快速复核，重试预算归零。
    retriesUsed = 0
    settle('pending', null, null)
    // 失效通知回调可能已卸载服务或发起新显式复核：不再排快速复核。
    if (!disposed && active === undefined && retryTimer === undefined) {
      retryTimer = setTimeout(() => {
        retryTimer = undefined
        void run([])
      }, 0)
    }
  })

  // 组装即首跑：插件装载立刻解析授权（unavailable 的退避与失效事件接管后续）。
  void run([])

  return {
    state: {
      getSnapshot: () => state,
      subscribe: (listener) => {
        stateListeners.add(listener)
        return () => { stateListeners.delete(listener) }
      },
    },
    current(): CreativeAccessTicket | null {
      return currentTicket()
    },
    refresh(): void {
      if (disposed) return
      // 并发合并：未作废的在途解析覆盖所有并发 refresh；作废过的在途不合并。
      if (active !== undefined) return
      clearRetryTimer()
      void run([])
    },
    verify(): Promise<CreativeAccessTicket | null> {
      if (disposed) return Promise.resolve(null)
      // 按当前代次合并：同代次在途解析共享一次请求与结果。
      const inFlight = active
      if (inFlight !== undefined) {
        return new Promise((resolve) => { inFlight.verifyWaiters.push(resolve) })
      }
      const waiters: VerifyWaiter[] = []
      const outcome = new Promise<CreativeAccessTicket | null>((resolve) => { waiters.push(resolve) })
      // 即时复核优先于挂起的退避等待：显式动作取消 pending 的自动重试 timer。
      clearRetryTimer()
      void run(waiters)
      return outcome
    },
    onInvalidate(listener: () => void): () => void {
      invalidateListeners.add(listener)
      return () => { invalidateListeners.delete(listener) }
    },
    dispose(): void {
      if (disposed) return
      disposed = true
      voidOutstanding()
      // 卸载是一次失效：已签发票据经 isCurrent 同步作废、挂起 verify 以 null 结束、
      // 订阅者恰一次收到通知（回调内重入 dispose 由 disposed 与通知守卫收敛）；
      // 随后清理全部订阅。
      notifyInvalidate()
      unsubscribeConnector()
      stateListeners.clear()
      invalidateListeners.clear()
    },
  }
}
