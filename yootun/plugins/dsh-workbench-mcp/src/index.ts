/**
 * yootun Workbench 面私有 MCP 连接器（`ctx.yootunWorkbench`，Service 插件）。
 * 三个工作台 Host 与媒体上传插件共享；不注册 `ctx.tools`，普通会话不可见。
 * 每次调用内部执行：caller×domain 域门 → 激活门禁 → credential 解析 → 连接
 * （serverName 校验）→ 服务端广播可用性检查 → tools/call（显式超时/取消）→
 * 稳定错误投影。凭证更新即失效连接缓存；卸载关闭全部连接与 in-flight 请求。
 * @module @yootun/dsh-workbench-mcp
 */
import { Service, type Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { ACCESS_CREDENTIAL_REF } from './constants.ts'
import { activationServices, isActivated } from './gate.ts'
import { WorkbenchMcpError } from './errors.ts'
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
  /** 最近一次 open 失败的冷却记录；冷却期内 ensureConnection 直接复用其稳定投影。 */
  private openFailure: OpenFailure | undefined
  /** 世代号：每次 invalidate/teardown 递增，open 产物据此自检。 */
  private generation = 0
  private readonly inFlight = new Set<InFlight>()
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
   * connection (next call re-resolves and reconnects). Teardown closes the
   * connection and aborts every in-flight call.
   */
  * [Service.init](): Generator<() => Promise<void> | void, void, void> {
    const owner = this.ctx
    // Teardown 顺序：停新调用 → abort 已接调用 → 等 in-flight 稳定 settle →
    // 关闭底层连接（dispose 的 Promise 在这一切完成后才 resolve）。
    yield async () => {
      this.stopped = true
      await this.invalidate('dispose')
    }
    owner.on('credentials/reference-updated', (ref) => {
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
    // 1. caller×domain 域门：名称形如 workbench_<domain>_<rest> 且 domain 属于
    //    caller 的域，否则拒绝、不发起调用。caller 运行时可能越出类型面（JS
    //    调用方），未知 caller 一并拒绝。
    if (!isAllowedFor(caller, name)) {
      throw new WorkbenchMcpError('workbench_tool_denied', `workbench tool "${name}" is outside ${caller}'s domains`)
    }
    // 2. 激活门禁。调用先绑定世代：激活解析与连接建立之间发生的凭证换代/卸载
    //    使本次调用作废（不依赖调用方 signal），旧调用不得进入换代后的新连接。
    const generation = this.generation
    const activated = await isActivated(activationServices(this.ctx))
    if (!activated) throw new WorkbenchMcpError('workbench_not_activated', 'yootun access is not activated')
    if (this.stopped || generation !== this.generation) {
      throw new WorkbenchMcpError('workbench_unavailable', 'the workbench connector was invalidated during activation')
    }
    // 3. 连接与缓存（credential 解析仅发生在连接建立时）。
    const connection = await this.ensureConnection()
    // 连接在途期间发生失效/卸载：本次调用作废，调用方带新状态重试。
    if (this.stopped || generation !== this.generation) throw new WorkbenchMcpError('workbench_unavailable', 'the workbench connector was disposed during connect')
    // 本次调用的预算起点：刷新与调用共享同一份预算（剩余量递减）。
    const startedAt = this.now()
    const remainingBudget = (): number => Math.max(1, this.config.callTimeoutMs - (this.now() - startedAt))
    // 4. 服务端广播可用性：通过域门但服务端未广播（未部署该版本或已移除）→
    //    距上次成功 tools/list 满窗先刷一次再判定；窗口内已刷过的直接稳定投影，
    //    不发 tools/call。刷新与调用走同一条失效规则（catch）。刷新在途时连接
    //    被失效或插件卸载：本次调用以 workbench_unavailable 结束、不盖
    //    refreshedAt、不发 tools/call（与 open() 的在途失效口径一致）。
    const connectionStillCurrent = (): boolean => !this.stopped && this.connection === connection
    try {
      if (!connection.toolNames.has(name) && this.now() - connection.refreshedAt >= TOOL_LIST_REFRESH_INTERVAL_MS) {
        await refreshToolNames(connection, remainingBudget(), signal)
        if (!connectionStillCurrent()) throw new WorkbenchMcpError('workbench_unavailable', 'connection invalidated during tools/list refresh')
        connection.refreshedAt = this.now()
      }
      if (!connection.toolNames.has(name)) {
        throw new WorkbenchMcpError('workbench_tool_unavailable', `workbench tool "${name}" is not advertised by the workbench server`)
      }
    } catch (error: unknown) {
      // 刷新在途的失效/卸载会把传输层失败换成不可信投影（多为 network_error）：
      // 先作废本次调用，再走既有失效重连判定。
      if (!connectionStillCurrent()) throw new WorkbenchMcpError('workbench_unavailable', 'connection invalidated during tools/list refresh')
      this.invalidateAfterTransportRejection(error)
      throw error
    }
    // 5. 调用：显式超时 + 调用方取消；鉴权失效与端点下线后失效连接缓存，下次
    //    调用重连（写操作不自动重试，世代号自检保证在途 open 产物不进缓存）。
    const settle = Promise.withResolvers<void>()
    const inFlight: InFlight = { controller: new AbortController(), done: settle.promise }
    this.inFlight.add(inFlight)
    const callerSignal = signal === undefined
      ? inFlight.controller.signal
      : AbortSignal.any([signal, inFlight.controller.signal])
    try {
      return await callTool(connection, name, args, remainingBudget(), callerSignal)
    } catch (error: unknown) {
      // 只有当连接仍是本次调用绑定的当前缓存时才由本调用驱动失效；旧世代调用
      // 迟到的传输失败不得失效换代后的新连接（那次失效已由当次失效流程完成）。
      if (connectionStillCurrent()) this.invalidateAfterTransportRejection(error)
      throw error
    } finally {
      this.inFlight.delete(inFlight)
      settle.resolve()
    }
  }

  /**
   * 鉴权失效与端点下线（404 / 410）后失效连接缓存，下一次调用重新连接
   * （服务端为无状态 Streamable HTTP，重连无副作用；写操作不自动重试）。
   * 连接阶段的刷新与调用共用本判定；世代号自检保证在途 open 产物不进缓存。
   */
  private invalidateAfterTransportRejection(error: unknown): void {
    if (error instanceof WorkbenchMcpError
      && (error.code === 'workbench_unauthorized'
        || (error.code === 'workbench_protocol_error' && (error.status === 404 || error.status === 410)))) {
      void this.invalidate('transport')
    }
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
   * Close the cached connection and abort in-flight calls; the next call
   * reconnects. Bumping the generation also voids any in-flight `open()`:
   * its product self-checks and closes itself instead of being cached.
   * @param reason - the invalidation cause delivered to subscribers.
   */
  private async invalidate(reason: ConnectorInvalidationReason): Promise<void> {
    this.generation += 1
    // 同步段先通知订阅者（带失效原因）：撤销发生在此刻，早于 abort、早于任何新连接。
    this.notifyInvalidate(reason)
    const current = this.connection
    const opening = this.connecting
    this.connection = undefined
    this.connecting = undefined
    // 失效（凭据更新 / 401、404 失效 / 卸载）意味着"下一次调用应立即重连"：冷却一并清零。
    this.openFailure = undefined
    // 先中止已接调用并等它们稳定 settle，再关闭底层连接。
    for (const entry of [...this.inFlight]) entry.controller.abort()
    await Promise.allSettled([...this.inFlight].map(entry => entry.done))
    if (current !== undefined) await closeWorkbench(current).catch(() => undefined)
    // 在途 open 等其结束即可，不再兜底关连接：其世代自检负责关闭过期产物；本失效
    // 之后新世代建立的连接（等待期间新调用可重建）不属于本次失效，不得关闭。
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
      const opening = this.open()
      this.connecting = opening
      // 收尾只清自己发起的 pending：失效清空后新世代已登记的 connecting 不被旧
      // open 的结束误清（否则后续调用会重复建连）。拒绝由 `await this.connecting`
      // 的调用方消费，这里只承接 finally-promise 自身的未处理拒绝。
      void opening.finally(() => {
        if (this.connecting === opening) this.connecting = undefined
      }).catch(() => undefined)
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
    // 解析返回即自检：解析在途发生换代/卸载时，旧身份不得再发起握手。
    if (this.stopped || generation !== this.generation) {
      throw new WorkbenchMcpError('workbench_unavailable', 'connection invalidated during open')
    }
    if (resolved === undefined || resolved.value === '') throw new WorkbenchMcpError('workbench_not_activated', 'MODELS_API_KEY is not configured')
    let connection: WorkbenchConnection
    try {
      connection = await connectWorkbench(resolved.value, { timeoutMs: this.config.callTimeoutMs })
    } catch (error) {
      // 只有真正发起过握手的失败才计入冷却（见 recordOpenFailure），且只认当前世代：
      // 失效/卸载后在途的旧 open 不得污染新一代的冷却状态。
      if (generation === this.generation && !this.stopped) this.recordOpenFailure(error)
      throw error
    }
    // 握手成功：退避清零（哪怕本次产物随后因失效被关闭）；旧世代的产物不改当前状态。
    if (generation === this.generation) this.openFailure = undefined
    if (this.stopped || generation !== this.generation) {
      await closeWorkbench(connection).catch(() => undefined)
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
