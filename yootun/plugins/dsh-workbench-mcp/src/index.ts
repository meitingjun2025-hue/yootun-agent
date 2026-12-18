/**
 * yootun Workbench 面私有 MCP 连接器（`ctx.yootunWorkbench`，Service 插件）。
 * 三个工作台 Host 与媒体上传插件共享；不注册 `ctx.tools`，普通会话不可见。
 * 每次调用内部执行：caller×domain 域门 → 激活门禁 → credential 解析 → 连接
 * （serverName 校验）→ 服务端广播可用性检查 → tools/call（显式超时/取消）→
 * 稳定错误投影。凭据更新即换代失效：旧连接、旧建连、该代刷新与调用只由本代
 * 收尾中止并关闭恰好一次，新一代可独立完成握手并被后续调用复用；卸载等待
 * 本代全部工作结束，返回时无悬挂 Promise、监听或可复活的连接。
 * @module @yootun/dsh-workbench-mcp
 */
import { Service, type Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { ACCESS_CREDENTIAL_REF } from './constants.ts'
import { activationServices, isActivated } from './gate.ts'
import { WorkbenchMcpError, describeTransportError } from './errors.ts'
import { callTool, closeWorkbench, connectWorkbench, refreshToolNames, type ToolCallOutcome, type WorkbenchConnection } from './client.ts'
import { isAllowedFor, type WorkbenchCaller, type WorkbenchDomain } from './whitelist.ts'

export { WorkbenchMcpError, classifyTransportError, serverErrorCodeOf, type WorkbenchErrorCode } from './errors.ts'

/**
 * 连接器失效原因（1215 创作台实施单 §3.4.7）：订阅方按原因分流处置——凭证换代
 * 立即复核、传输失效有界退避、卸载不重连。
 */
export type ConnectorInvalidationReason = 'credential' | 'transport' | 'dispose'
export { workbenchUrl, WORKBENCH_SERVER_NAME, ACCESS_CREDENTIAL_REF, ACCESS_NAMESPACE } from './constants.ts'
export {
  CALLER_DOMAINS, CATALOG_TOOL_NAMES, domainOf, isAllowedFor, WORKBENCH_TOOL_PREFIX,
  type WorkbenchCaller, type WorkbenchDomain,
} from './whitelist.ts'
export { readAccessSnapshot, isActivated, activationServices, type AccessSnapshot } from './gate.ts'
export type { ToolCallOutcome, WorkbenchConnection } from './client.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** The yootun Workbench MCP connector. */
    yootunWorkbench: YootunWorkbenchMcp
  }
}

/** Service configuration; the only deployment-varying knob is the call budget. */
export interface WorkbenchConfig {
  /** Explicit per-call timeout budget in milliseconds (§5.4, default 60s). */
  callTimeoutMs: number
}

/**
 * 工具广播刷新窗口（分册 08 §5.2）：距上次成功 `tools/list` 满窗后才在
 * 「未广播」路径上再刷一次，避免对真正不存在的工具反复打扰服务端。
 */
const TOOL_LIST_REFRESH_INTERVAL_MS = 60_000

/**
 * open 失败后的冷却（2026-12-06 事故）：connect 失败（含 tools/list 结果校验失败）此前
 * 没有任何冷却，每次调用都重新握手并拉取整张 tools/list（线上 175KB），形成每秒数次的
 * 重连风暴。首次失败冷却 base，连续失败逐次翻倍、封顶 max；冷却期内的调用直接复用上
 * 一次的稳定投影，不再建连。成功握手或连接失效（凭据更新、已缓存连接上的 401/404
 * 失效、卸载）后清零。open 阶段的 401/404 属于握手失败，照常进入冷却——坏 key 不应
 * 每次调用都重新握手；凭据更新时由 invalidate 清零。
 */
const OPEN_FAILURE_BACKOFF_BASE_MS = 1_000
const OPEN_FAILURE_BACKOFF_MAX_MS = 30_000

/** One recorded open failure: when it happened, the streak, the cooldown, and its stable projection. */
interface OpenFailure {
  at: number
  count: number
  cooldownMs: number
  error: WorkbenchMcpError
}

/** One caller-supplied signal wrapped with the call budget, plus its settle handle. */
interface InFlight {
  controller: AbortController
  /** Resolves when the call leaves the pipeline (success, projection, or abort). */
  done: Promise<void>
}

/**
 * The shared private Workbench MCP connector.
 */
export default class YootunWorkbenchMcp extends Service {
  /** Schema for {@link Config}; Settings exposes it if the entry declares volatile fields. */
  static Config = z.object({
    callTimeoutMs: z.number().step(1).min(1).max(MAX_TIMER_DELAY_MS).default(60_000),
  }) as z<Partial<WorkbenchConfig>, WorkbenchConfig>

  /** The resolved configuration. */
  readonly config: WorkbenchConfig

  private connection: WorkbenchConnection | undefined
  private connecting: Promise<WorkbenchConnection> | undefined
  /**
   * 全部在建握手的可控中止：凭据更新等换代不中止旧握手——产物由 open 的
   * 世代自检作废；只有卸载据此中止，dispose 不悬挂于挂起的握手。握手 settle
   * 后由 open 自行移除登记。
   */
  private readonly abortableHandshakes = new Set<AbortController>()
  /** 最近一次 open 失败的冷却记录；冷却期内 ensureConnection 直接复用其稳定投影。 */
  private openFailure: OpenFailure | undefined
  /** 世代号：每次 invalidate/teardown 递增，open 产物据此自检。 */
  private generation = 0
  private readonly inFlight = new Set<InFlight>()
  /**
   * 仍在收尾的失效流程（事件与调用失败触发）。收尾 Promise 与业务在途集合分开
   * 跟踪：卸载等待至全部结束，`void` 不再隐藏未结束工作或未处理拒绝。
   */
  private readonly pendingInvalidations = new Set<Promise<void>>()
  private stopped = false
  /** 连接失效订阅者：凭证换代、传输失效与卸载时同步通知（见 {@linkcode onInvalidate}）。 */
  private readonly invalidateListeners = new Set<(reason: ConnectorInvalidationReason) => void>()
  /** 刷新窗口与剩余预算共用的墙钟；测试注入可控时钟，生产为 Date.now。 */
  private readonly now: () => number

  /**
   * @param ctx - the service context.
   * @param config - resolved configuration.
   * @param now - wall clock for the tools/list refresh window and remaining call budget; test seam (production `Date.now`).
   */
  constructor(ctx: Context, config: WorkbenchConfig, now: () => number = Date.now) {
    super(ctx, 'yootunWorkbench')
    this.config = config
    this.now = now
  }

  /**
   * Track the credential namespace: any update invalidates the cached
   * connection (next call re-resolves and reconnects). Teardown stops new
   * work, aborts in-flight calls and in-progress handshakes, waits for the
   * last user of each generation, and returns only with no pending
   * invalidation tail, hanging promise, or revivable connection.
   */
  * [Service.init](): Generator<() => Promise<void> | void, void, void> {
    const owner = this.ctx
    // Teardown 顺序：停新调用 → 换代失效（摘下本代资源、发出中止、等最后使用者
    // settle、关闭本代连接）→ 等早先仍在收尾的失效流程全部结束。
    yield async () => {
      this.stopped = true
      // 卸载停一切在建握手（含已移交失效收尾等待的）：dispose 不悬挂于挂起的握手。
      for (const controller of this.abortableHandshakes) controller.abort()
      const own = this.invalidate('dispose')
      // 卸载期间仍可能有事件触发的失效进入收尾：逐轮等待至集合清空。
      while (this.pendingInvalidations.size > 0) {
        await Promise.allSettled([...this.pendingInvalidations])
      }
      await own
    }
    owner.on('credentials/reference-updated', (ref) => {
      // 只响应原受管引用；收尾由 pendingInvalidations 跟踪，卸载等待其结束。
      if (ref === ACCESS_CREDENTIAL_REF) void this.invalidate('credential')
    })
  }

  /**
   * Call one Workbench tool as this Host's own identity.
   *
   * Rejection projects stable codes only; the server's stable business-error
   * envelope rides `WorkbenchMcpError.payload`. Network failures never retry
   * (writes must not double-fire; reads re-invoke explicitly), and idempotency
   * conflicts or unknown outcomes project as-is.
   * @param caller - the calling Host's identity; gates its reachable domains.
   * @param _domain - the tool's group; kept for Host call-signature compatibility and not consulted.
   * @param name - exact tool name; must parse as `workbench_<domain>_<rest>` with `<domain>` inside the caller's domains, and the server must advertise it.
   * @param args - tool arguments (passed through; the server owns validation).
   * @param signal - caller cancellation for this call.
   * @returns the tool's output projection (structuredContent preferred).
   * @throws {WorkbenchMcpError} stable projections; see {@link WorkbenchErrorCode}.
   */
  async callTool(caller: WorkbenchCaller, _domain: WorkbenchDomain, name: string, args: unknown, signal?: AbortSignal): Promise<ToolCallOutcome> {
    if (this.stopped) throw new WorkbenchMcpError('workbench_unavailable', 'the workbench connector is disposed')
    // 启动代次快照：在失效前启动的调用不得以新一代凭据换身份继续。
    const generation = this.generation
    // 1. caller×domain 域门：名称形如 workbench_<domain>_<rest> 且 domain 属于
    //    caller 的域，否则拒绝、不发起调用。caller 运行时可能越出类型面（JS
    //    调用方），未知 caller 一并拒绝。
    if (!isAllowedFor(caller, name)) {
      throw new WorkbenchMcpError('workbench_tool_denied', `workbench tool "${name}" is outside ${caller}'s domains`)
    }
    // 2. 在首个可异步等待的阶段（激活门禁）之前登记在途工作：换代失效与卸载
    //    据此中止本调用并等待其收尾，卸载返回时本调用已结束。调用方个人取消
    //    只进入 callerSignal，不回流该登记——不误伤共享握手与共享刷新。
    const settle = Promise.withResolvers<void>()
    const inFlight: InFlight = { controller: new AbortController(), done: settle.promise }
    this.inFlight.add(inFlight)
    const callerSignal = signal === undefined
      ? inFlight.controller.signal
      : AbortSignal.any([signal, inFlight.controller.signal])
    let connection: WorkbenchConnection | undefined
    try {
      // 3. 激活门禁；放行后先复核等待期间发生的换代/卸载——作废优先于激活
      //    投影，旧代调用不得以新一代凭据继续，也不为其建连。
      const activated = await isActivated(activationServices(this.ctx))
      this.assertCallCurrent(generation, inFlight)
      if (!activated) throw new WorkbenchMcpError('workbench_not_activated', 'yootun access is not activated')
      // 4. 连接与缓存（credential 解析仅发生在连接建立时）。
      connection = await this.ensureConnection()
      // 建连等待后复核停止标记、原代与原连接：失效/卸载发生在途期间时本次调用
      // 作废——已启动的旧请求不得静默换身份发送，调用方按最新凭据与状态重试。
      this.assertCallCurrent(generation, inFlight)
      if (this.connection !== connection) {
        throw new WorkbenchMcpError('workbench_unavailable', 'the workbench connector was disposed during connect')
      }
      // 本次调用的预算起点：刷新与调用共享同一份预算（剩余量递减）；预算耗尽
      // 投影超时，不再派发刷新或业务调用（已发出的写不重放）。
      const startedAt = this.now()
      const remainingBudget = (): number => {
        const remaining = this.config.callTimeoutMs - (this.now() - startedAt)
        if (remaining <= 0) throw new WorkbenchMcpError('workbench_call_timeout', `workbench call budget exhausted after ${String(this.config.callTimeoutMs)}ms`)
        return remaining
      }
      const connectionStillCurrent = (): boolean => !this.stopped && this.connection === connection
      // 5. 服务端广播可用性：通过域门但服务端未广播（未部署该版本或已移除）→
      //    距上次成功 tools/list 满窗先刷一次再判定；窗口内已刷过的直接稳定投影，
      //    不发 tools/call。
      if (!connection.toolNames.has(name) && this.now() - connection.refreshedAt >= TOOL_LIST_REFRESH_INTERVAL_MS) {
        try {
          await refreshToolNames(connection, remainingBudget(), callerSignal)
        } catch (error: unknown) {
          // 刷新在途的失效/卸载会把传输层失败换成不可信投影（多为取消）：
          // 作废本次调用，不盖 refreshedAt、不发 tools/call。
          if (!connectionStillCurrent()) throw new WorkbenchMcpError('workbench_unavailable', 'connection invalidated during tools/list refresh')
          throw error
        }
        // 刷新完成后复核原代/原连接：已失效则刷新结果不进当前代、本次调用作废。
        if (!connectionStillCurrent()) throw new WorkbenchMcpError('workbench_unavailable', 'connection invalidated during tools/list refresh')
        connection.refreshedAt = this.now()
      }
      if (!connection.toolNames.has(name)) {
        throw new WorkbenchMcpError('workbench_tool_unavailable', `workbench tool "${name}" is not advertised by the workbench server`)
      }
      // 6. 调用：显式超时 + 调用方取消；鉴权失效与端点下线后失效连接缓存，下次
      //    调用重连（写操作不自动重试，世代号自检保证在途 open 产物不进缓存）。
      return await callTool(connection, name, args, remainingBudget(), callerSignal)
    } catch (error: unknown) {
      // 失效码错误显式携带失败来源：仅当来源仍是当前缓存连接时才换代失效——
      // 迟到的 401 / 404 / 410 按原调用失败处理，不使新一代连接失效。
      this.invalidateAfterTransportRejection(error, connection)
      throw error
    } finally {
      this.inFlight.delete(inFlight)
      settle.resolve()
    }
  }

  /**
   * 断言调用仍属于启动时的世代：激活门禁与建连等待之后的复核点。停机、世代
   * 推进或换代中止任一成立即作废本次调用；调用方个人取消不进入该登记，不在
   * 此判定。
   */
  private assertCallCurrent(generation: number, inFlight: InFlight): void {
    if (this.stopped || generation !== this.generation || inFlight.controller.signal.aborted) {
      throw new WorkbenchMcpError('workbench_unavailable', 'the workbench connector was invalidated during the call')
    }
  }

  /**
   * 鉴权失效与端点下线（404 / 410）后失效连接缓存，下一次调用重新连接
   * （服务端为无状态 Streamable HTTP，重连无副作用；写操作不自动重试）。
   * 显式接收失败来源：仅当来源仍是当前缓存连接时才换代——过时调用迟到的
   * 401 / 404 / 410 按原调用失败处理，不使新一代连接失效；来源缺失（建连
   * 之前失败）没有可失效的连接，不动作。
   */
  private invalidateAfterTransportRejection(error: unknown, source: WorkbenchConnection | undefined): void {
    if (!(error instanceof WorkbenchMcpError)) return
    if (error.code !== 'workbench_unauthorized'
      && !(error.code === 'workbench_protocol_error' && (error.status === 404 || error.status === 410))) return
    if (source === undefined || this.stopped || this.connection !== source) return
    void this.invalidate('transport')
  }

  /**
   * Subscribe to connection invalidation: credential rotation, a
   * transport-driven invalidation (401, or 404/410 on a cached connection),
   * and dispose each notify synchronously with the invalidation reason —
   * during `invalidate()`'s synchronous prefix, before any reconnect can start
   * and while the in-flight calls it aborts are still pending. Consumers use
   * this to void the current authorization generation at the same moment the
   * connector does (创作台 实施单 §3.4.7)，并按原因分流后续处置（凭证换代快速
   * 复核、传输失效有界退避、卸载不重连），确保在途调用不会跨连接误发送。
   * @param listener - the callback to invoke on every invalidation with its reason.
   * @returns the unsubscribe function; idempotent, safe after dispose.
   */
  onInvalidate(listener: (reason: ConnectorInvalidationReason) => void): () => void {
    this.invalidateListeners.add(listener)
    return () => { this.invalidateListeners.delete(listener) }
  }

  /** Notify invalidation subscribers synchronously; a throwing listener cannot skip the others. */
  private notifyInvalidate(reason: ConnectorInvalidationReason): void {
    for (const listener of [...this.invalidateListeners]) {
      try {
        listener(reason)
      } catch (_listenerFailed: unknown) {
        // 订阅者回调异常不阻断失效流程与其余订阅者；由订阅者自行保证可重入。
      }
    }
  }

  /**
   * 换代失效：同步推进代次、截取本代资源快照（缓存连接、在建握手、在途调用）
   * 并全部摘下、清冷却、发出中止，之后才进入异步收尾。摘下的资源由本代收尾
   * 关闭恰好一次；等待期间新建的连接、握手与调用属于新一代，不再被本代触碰。
   * 在建握手保留在 {@linkcode abortableHandshakes} 中，由卸载统一中止；换代
   * 不中止旧握手，其产物由 open 的世代自检作废。同步段先于任何 `await` 完成，
   * 事件触发方拿到的世代推进即刻生效。返回的 Promise 登记进
   * {@linkcode pendingInvalidations}，卸载等待全部收尾结束。
   */
  private invalidate(reason: ConnectorInvalidationReason): Promise<void> {
    this.generation += 1
    // 同步段先通知订阅者（带失效原因）：撤销发生在此刻，早于 abort、早于任何新连接。
    this.notifyInvalidate(reason)
    const current = this.connection
    const opening = this.connecting
    const closing = [...this.inFlight]
    this.connection = undefined
    this.connecting = undefined
    // 失效（凭据更新 / 401、404 失效 / 卸载）意味着"下一次调用应立即重连"：冷却一并清零。
    this.openFailure = undefined
    // 发出中止：已接调用（含其刷新段）。在建握手不在此中止——换代让旧握手
    // 走完并由 open 的世代自检作废；只有卸载（stopped）中止全部在建握手。
    // 收尾只等待快照，不再遍历共享集合，也不会等待之后新建的工作。
    for (const entry of closing) entry.controller.abort()
    const settled = this.finishInvalidation(current, opening, closing)
    const tracked = settled.finally(() => {
      this.pendingInvalidations.delete(tracked)
    })
    this.pendingInvalidations.add(tracked)
    return tracked
  }

  /**
   * 本代失效的异步收尾：等快照内的在途工作稳定 settle，再关闭本代缓存连接
   * （在途 open 的产物由 open 的世代自检自行关闭，这里只兜底等待其结束）。
   * 关闭失败记录稳定诊断（错误名与码），不遮盖触发失效的业务错误，也不外抛。
   */
  private async finishInvalidation(
    current: WorkbenchConnection | undefined,
    opening: Promise<WorkbenchConnection> | undefined,
    closing: readonly InFlight[],
  ): Promise<void> {
    await Promise.allSettled(closing.map(entry => entry.done))
    if (current !== undefined) {
      try {
        await closeWorkbench(current)
      } catch (error: unknown) {
        this.ctx.logger.warn(`yootun-workbench-mcp: workbench connection close failed: ${describeTransportError(error)}`)
      }
    }
    if (opening !== undefined) await opening.catch(() => undefined)
  }

  /**
   * Reuse the cached connection or build one; a failed attempt leaves nothing
   * cached but records a cooldown, inside which callers get the same stable
   * projection without a new handshake.
   */
  private async ensureConnection(): Promise<WorkbenchConnection> {
    const existing = this.connection
    if (existing !== undefined) return existing
    // 冷却期内直接复用上一次 open 失败的稳定投影：不再建连、不再拉取 tools/list。
    const failure = this.openFailure
    if (failure !== undefined && this.now() - failure.at < failure.cooldownMs) throw failure.error
    if (this.connecting === undefined) {
      // attempt 记录实际赋给 this.connecting 的对象；收尾时只有仍是它才清空——
      // 过时建连的收尾不清掉新一代仍在途的共享握手。
      const attempt = this.open().finally(() => {
        if (this.connecting === attempt) this.connecting = undefined
      })
      this.connecting = attempt
    }
    return await this.connecting
  }

  /** Resolve the credential, connect, and cache the validated connection. */
  private async open(): Promise<WorkbenchConnection> {
    // 世代快照：open 在途发生失效/卸载时，解析返回后与产物落缓存前各自自检。
    const generation = this.generation
    const { credentials } = activationServices(this.ctx)
    if (credentials === undefined) throw new WorkbenchMcpError('workbench_not_activated', 'no credentials provider in this composition')
    let resolved
    try {
      resolved = await credentials.resolve(credentialRef(ACCESS_CREDENTIAL_REF))
    } catch {
      // provider 存储层异常：稳定投影，原始错误不进入 message。
      throw new WorkbenchMcpError('workbench_credential_unavailable', 'the credential provider failed to resolve MODELS_API_KEY')
    }
    // 凭据解析等待后复核原代与停机：换代或卸载发生在解析在途期间时本 open
    // 作废、不发起握手——新一代的连接由新一代的显式调用建立。
    if (this.stopped || generation !== this.generation) {
      throw new WorkbenchMcpError('workbench_unavailable', 'connection invalidated during open')
    }
    if (resolved === undefined || resolved.value === '') throw new WorkbenchMcpError('workbench_not_activated', 'MODELS_API_KEY is not configured')
    // 登记本代在建握手的可控中止：换代失效不中止（旧握手走完由世代自检作废）；
    // 卸载据此统一中止，挂起的握手不阻塞 dispose。settle 后由本 open 自己移除。
    const handshake = new AbortController()
    this.abortableHandshakes.add(handshake)
    let connection: WorkbenchConnection
    try {
      connection = await connectWorkbench(resolved.value, { timeoutMs: this.config.callTimeoutMs, signal: handshake.signal })
    } catch (error) {
      // 只有真正发起过握手的失败才计入冷却（见 recordOpenFailure），且只认当前世代：
      // 失效/卸载后在途的旧 open 不得污染新一代的冷却状态。
      if (generation === this.generation && !this.stopped) this.recordOpenFailure(error)
      throw error
    } finally {
      this.abortableHandshakes.delete(handshake)
    }
    // 握手成功：退避清零（哪怕本次产物随后因失效被关闭）；旧世代的产物不改当前状态。
    if (generation === this.generation) this.openFailure = undefined
    if (this.stopped || generation !== this.generation) {
      // 过时产物在此自关恰好一次；关闭失败记录稳定诊断，不遮盖 unavailable 投影。
      try {
        await closeWorkbench(connection)
      } catch (error: unknown) {
        this.ctx.logger.warn(`yootun-workbench-mcp: stale connection close failed: ${describeTransportError(error)}`)
      }
      throw new WorkbenchMcpError('workbench_unavailable', 'connection invalidated during open')
    }
    // 连接时的 tools/list 计入刷新窗口起点（用本服务的时钟，测试可注入）。
    connection.refreshedAt = this.now()
    this.connection = connection
    return connection
  }

  /**
   * Record one open failure for the cooldown in {@linkcode ensureConnection}.
   * Only failures raised by the handshake itself count: the gate failures that
   * never reach the network (not activated, credential provider, disposed
   * mid-open) are instant, carry no storm risk, and a dispose must not leave a
   * stale cooldown behind.
   * @param error - the failure `connectWorkbench` threw (always a stable projection).
   */
  private recordOpenFailure(error: unknown): void {
    if (!(error instanceof WorkbenchMcpError)) return
    const count = (this.openFailure?.count ?? 0) + 1
    this.openFailure = {
      at: this.now(),
      count,
      cooldownMs: Math.min(OPEN_FAILURE_BACKOFF_BASE_MS * 2 ** (count - 1), OPEN_FAILURE_BACKOFF_MAX_MS),
      error,
    }
  }
}
