/**
 * Workbench MCP 连接生命周期（直接使用 MCP SDK Streamable HTTP client，
 * 不经官方 dsh-mcp-client——后者会把工具注册进 ctx.tools，破坏普通会话不可
 * 见的边界）。连接时只校验 serverName（服务端身份），并把 tools/list 广播
 * 的工具名集合交给调用层做调用时可用性判断——取名先走 SDK 严格 `listTools()`，
 * 仅在服务端广播了不合规工具（`INVALID_RESULT`）时回退宽松取名（见
 * {@linkcode listToolNames}），一个坏工具不拖垮整张列表；每个调用显式超时与取消；
 * 错误按稳定码投影（传输层错误按类型、HTTP 状态与 SDK 错误码分类），上游原文
 * 不进入诊断文本。
 * @module
 */
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import type { Request, RequestOptions, StandardSchemaV1 } from '@modelcontextprotocol/client'
import { z } from 'zod'
import { CLIENT_INFO_NAME, WORKBENCH_SERVER_NAME, workbenchUrl, TENANT_CODE } from './constants.ts'
import { WorkbenchMcpError, classifyTransportError, describeTransportError, transportCodeOf, transportStatusOf } from './errors.ts'

/**
 * tools/list 取名的两级策略（2026-12-06 事故）。
 *
 * 正常路径走 SDK 自带的 `client.listTools()`：保留 SDK 侧的 outputSchema 校验、
 * x-mcp-header 工具剔除与参数镜像、工具定义缓存——服务端合规时行为与修复前完全一致。
 * 但 SDK 用严格的 `ToolSchema` 逐工具校验，MCP 规范要求 `outputSchema.type` 为
 * `"object"`：服务端只要广播**一个**不合规工具，`listTools()` 就以
 * `SdkError(INVALID_RESULT)` 拒绝**整张列表**，连接器随之在 connect 阶段断开，
 * 所有工作台一起不可用（事故：8 个媒体工具 outputSchema 顶层缺 `type`）。
 *
 * 仅当失败码是 `INVALID_RESULT`（服务端广播不合规）时回退到宽松取名
 * {@linkcode listToolNamesLoosely}：只读 `tools[].name`，逐条跳过畸形条目，手动翻页。
 * 其它失败（网络、HTTP、超时）原样抛出，由调用方按既定规则投影。
 *
 * 回退路径的行为差异（仅事故模式）：该连接上 SDK 不缓存工具定义，`callTool`
 * 不再做 outputSchema 校验与 x-mcp-header 参数镜像，x-mcp-header 声明非法的工具
 * 也不再被剔除（`isError` 处理不变）；非合规连接上的每次广播刷新都会"严格一次 +
 * 回退一次"两次 tools/list（合规服务端不受影响）。
 *
 * 回退路径对畸形形状是"容忍"而不是"修正"：`tools: null` 会得到空集合、非字符串
 * `nextCursor` 只取第一页——这是事故模式下"能用多少算多少"的取舍，不等于服务端正确。
 */
/**
 * 取名所依赖的 SDK client 最小结构面：生产传入真实 `Client`（结构上满足），测试替身
 * 直接按本接口实现，不需要类型断言。`listTools` 只用到返回的工具名；`request` 只服务
 * 回退路径的 tools/list，其 schema 既要是 Standard Schema（真实 `Client.request` 的参数
 * 约束），又要能同步 `parse` 出结果。
 */
export interface ToolListingClient {
  listTools(params?: undefined, options?: RequestOptions): Promise<{ tools: ReadonlyArray<{ name: string }> }>
  request(
    request: Request,
    resultSchema: StandardSchemaV1 & { parse(value: unknown): unknown },
    options?: RequestOptions,
  ): Promise<unknown>
}

/** 刷新路径只需要持有 client、广播集合与单飞在途刷新的对象；`WorkbenchConnection` 结构上满足。 */
export interface ToolListHolder {
  client: ToolListingClient
  toolNames: ReadonlySet<string>
  /**
   * 本连接的在途共享刷新（原始 Promise，非 `finally` 包装）；空闲为 `undefined`。
   * 归连接实例所有：不同连接、不同服务实例互不共享，卸载一个服务不留模块级残留。
   * 仅由 {@linkcode refreshToolNames} / {@linkcode startRefresh} 维护。
   */
  refreshInFlight: Promise<void> | undefined
}

type ListOptions = RequestOptions

/** 翻页上限：防御服务端游标不前进或循环（每页必须推进到一个新游标）。 */
const MAX_TOOL_LIST_PAGES = 100

/**
 * Fetch the advertised tool names: the SDK's strict `listTools()` first, and
 * only on `INVALID_RESULT` (the server advertised a non-compliant tool) the
 * tolerant {@linkcode listToolNamesLoosely}. Any other failure propagates as-is.
 * @param client - the connected SDK client.
 * @param options - request options shared with the call budget (signal / timeout).
 * @returns the advertised tool names.
 */
export async function listToolNames(client: ToolListingClient, options: ListOptions): Promise<Set<string>> {
  try {
    const listing = await client.listTools(undefined, options)
    return new Set(listing.tools.map(tool => tool.name))
  } catch (error) {
    if (transportCodeOf(error) !== 'INVALID_RESULT') throw error
  }
  return await listToolNamesLoosely(client, options)
}

/**
 * 宽松的 `tools/list` 结果形状：顶层字段一律可选、类型一律 unknown，由运行时逐项判断；
 * 任何畸形形状（`tools: null`、条目为 null、`nextCursor` 非字符串）都不会致命。
 */
const LooseListToolsResultSchema = z.looseObject({
  tools: z.unknown().optional(),
  nextCursor: z.unknown().optional(),
})

/**
 * Tolerant `tools/list` walk (fallback path): keep only entries whose `name` is
 * a non-empty string, follow cursors while they advance, and refuse a server
 * that keeps paginating past {@linkcode MAX_TOOL_LIST_PAGES} instead of
 * silently hiding tools behind `workbench_tool_unavailable`.
 * @param client - the connected SDK client.
 * @param options - request options shared with the call budget (signal / timeout).
 * @returns the advertised tool names; malformed entries are skipped.
 */
async function listToolNamesLoosely(client: ToolListingClient, options: ListOptions): Promise<Set<string>> {
  const names = new Set<string>()
  const seenCursors = new Set<string>()
  let cursor: string | undefined
  for (let page = 0; page < MAX_TOOL_LIST_PAGES; page += 1) {
    const request = cursor === undefined
      ? { method: 'tools/list' as const }
      : { method: 'tools/list' as const, params: { cursor } }
    const result: unknown = await client.request(request, LooseListToolsResultSchema, options)
    const tools = (result as { tools?: unknown }).tools
    if (Array.isArray(tools)) {
      for (const tool of tools) {
        if (tool === null || typeof tool !== 'object') continue
        const name = (tool as { name?: unknown }).name
        if (typeof name === 'string' && name !== '') names.add(name)
      }
    }
    const next = (result as { nextCursor?: unknown }).nextCursor
    if (typeof next !== 'string' || next === '' || seenCursors.has(next)) break
    if (page + 1 >= MAX_TOOL_LIST_PAGES) {
      throw new WorkbenchMcpError('workbench_protocol_error', `tools/list exceeded ${String(MAX_TOOL_LIST_PAGES)} pages`)
    }
    seenCursors.add(next)
    cursor = next
  }
  return names
}

/** One live connection: the SDK client plus its advertised tools/list cache. */
export interface WorkbenchConnection {
  client: Client
  /**
   * The tool names the server advertised. Consulted at call time for
   * availability (unadvertised names project `workbench_tool_unavailable`
   * after one refresh attempt); server-side additions ride along harmlessly.
   * Refresh replaces the set in place via {@linkcode refreshToolNames}.
   */
  toolNames: ReadonlySet<string>
  /**
   * 本连接的在途共享刷新；空闲为 `undefined`。归属连接实例，不进模块级集合。
   * 仅由 {@linkcode refreshToolNames} / {@linkcode startRefresh} 维护。
   */
  refreshInFlight: Promise<void> | undefined
  /**
   * Wall-clock ms the caching service last stamped after a successful
   * `tools/list` (connect leaves it 0; the service stamps at open and after
   * each refresh) and the sole owner of the refresh-window decision.
   */
  refreshedAt: number
}

/** Explicit budgets for the connect phase (§5.4: 每个关键操作显式超时). */
export interface ConnectOptions {
  /** Overall connect+identity+listing budget in ms; the SDK default applies when omitted. */
  timeoutMs?: number | undefined
  /** Cancellation propagated into connect and tools/list. */
  signal?: AbortSignal | undefined
}

/**
 * Open one Workbench connection: attach the resolved Authorization value
 * (never logged), connect, and validate the server identity; advertised
 * names are returned for the call-time availability check. No comparison
 * against any client-side tool list happens at connect time.
 * @param authorization - the resolved `MODELS_API_KEY` value; secret, used only in request headers.
 * @param options - explicit budgets and cancellation for the connect phase.
 * @returns the live connection.
 * @throws {WorkbenchMcpError} stable transport projections（分册 08 §5.2 表）,
 * `workbench_protocol_error` when the identity does not match.
 */
export async function connectWorkbench(authorization: string, options: ConnectOptions = {}): Promise<WorkbenchConnection> {
  const client = new Client({ name: CLIENT_INFO_NAME, version: '1.0.0' })
  const transport = new StreamableHTTPClientTransport(new URL(workbenchUrl()), {
    requestInit: {
      headers: { Authorization: `Bearer ${authorization}`, 'X-Company-Code': TENANT_CODE },
    },
  })
  const requestPhase = requestOptions(options)
  try {
    await client.connect(transport, requestPhase)
  } catch (error: unknown) {
    await closeClient(client)
    throw projectTransportFailure(error, 'workbench connect failed')
  }
  const server = client.getServerVersion()
  if (server === undefined || server.name !== WORKBENCH_SERVER_NAME) {
    await closeClient(client)
    throw new WorkbenchMcpError('workbench_protocol_error', `workbench serverName mismatch: expected ${WORKBENCH_SERVER_NAME}`)
  }
  let advertised: Set<string>
  try {
    // 严格 listTools 优先；仅在服务端广播不合规工具（INVALID_RESULT）时回退宽松取名。
    advertised = await listToolNames(client, requestPhase)
  } catch (error: unknown) {
    await closeClient(client)
    throw projectTransportFailure(error, 'workbench tools/list failed')
  }
  // refreshedAt 由缓存服务层盖章（open 成功后）；连接层不持有时钟语义。
  return { client, toolNames: advertised, refreshInFlight: undefined, refreshedAt: 0 }
}

/**
 * Take the pending in-flight refresh or start one and register it on the
 * connection（同连接单飞，归属连接实例而非模块级集合）. The connection stores
 * the raw refresh; the cleanup rides the promise returned here, so that chain
 * always has a consumer.
 * @param connection - the live connection to refresh.
 * @param timeoutMs - explicit refresh budget for a new refresh.
 * @param signal - cancellation of the caller this refresh is started for.
 * @returns the in-flight refresh when one is pending, else a newly started one.
 */
function startRefresh(connection: ToolListHolder, timeoutMs: number, signal: AbortSignal | undefined): Promise<void> {
  const pending = connection.refreshInFlight
  if (pending !== undefined) return pending
  const refresh = refreshToolNamesNow(connection, timeoutMs, signal)
  connection.refreshInFlight = refresh
  return refresh.finally(() => {
    if (connection.refreshInFlight === refresh) connection.refreshInFlight = undefined
  })
}

/**
 * Refresh one connection's advertised tool names in place with a fresh
 * `tools/list`. Concurrent callers on the same connection share the in-flight
 * refresh（单飞：页面挂载并行发多个请求时只打一次刷新）. The caller that started
 * the shared refresh owns its outcome: any failure throws as-is. A late joiner
 * rethrows the shared failure as-is when its own `signal` has aborted by settle
 * time, and also without retry when the shared failure is a transport
 * projection（`workbench_unauthorized` / `workbench_server_error` /
 * `workbench_protocol_error` / `workbench_network_error`：所有等待者得到同一投
 * 影）; when the shared refresh settled with `workbench_call_cancelled` or
 * `workbench_call_timeout`（首发调用方取消或预算耗尽）while the joiner itself is
 * not cancelled, the joiner retries exactly once with its own remaining budget
 * (its `timeoutMs` minus the wall-clock time since it joined; remaining ≤ 0 →
 * `workbench_call_timeout`), joining a newer in-flight refresh when one exists
 * or starting one; the retry's result is final. Elapsed time is measured with
 * `Date.now()` in this module（本文件无时钟注入缝）. On success the set is
 * replaced wholesale and the caller is expected to re-stamp `refreshedAt`; on
 * failure the projection follows the same transport table as calls, so the
 * caller decides whether to retry.
 * @param connection - the live connection to refresh.
 * @param timeoutMs - explicit refresh budget (the current call's remaining budget).
 * @param signal - caller cancellation.
 * @returns resolves once this caller holds a settled refresh of its own (initiated, joined, or retried).
 * @throws {WorkbenchMcpError} timeout / cancellation / transport projections.
 *
 * 写回语义：刷新结果只由未取消且预算未耗尽的持有方写回所属连接；发起方已取消
 * 或预算信号已触发时，不理会中止信号的端口晚到的成功响应不覆盖广播集合（分别
 * 投影取消与超时），失效连接的写回防护在缓存服务层（复核原连接后盖 `refreshedAt`）。
 */
export function refreshToolNames(connection: ToolListHolder, timeoutMs: number, signal: AbortSignal | undefined): Promise<void> {
  const joinedAt = Date.now()
  const pending = connection.refreshInFlight
  if (pending === undefined) return startRefresh(connection, timeoutMs, signal)
  return pending.catch((error: unknown) => {
    // 后到者自己已取消：共享刷新的错误原样抛出，不重试。
    if (signal?.aborted === true) throw error
    // 首发调用方取消或预算耗尽：后到者以自己的剩余预算重试且仅重试一次。
    if (error instanceof WorkbenchMcpError
      && (error.code === 'workbench_call_cancelled' || error.code === 'workbench_call_timeout')) {
      const remainingMs = timeoutMs - (Date.now() - joinedAt)
      if (remainingMs <= 0) {
        throw new WorkbenchMcpError('workbench_call_timeout', `workbench tools/list refresh timed out after ${String(timeoutMs)}ms`)
      }
      return startRefresh(connection, remainingMs, signal)
    }
    // 传输层投影：所有等待者得到同一投影，不重试。
    throw error
  })
}

/** One actual `tools/list` round-trip behind the {@linkcode refreshToolNames} single-flight. */
async function refreshToolNamesNow(connection: ToolListHolder, timeoutMs: number, signal: AbortSignal | undefined): Promise<void> {
  const timeout = AbortSignal.timeout(timeoutMs)
  const effective = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
  let names: Set<string>
  try {
    // 严格 listTools 优先；仅在服务端广播不合规工具（INVALID_RESULT）时回退宽松取名。
    names = await listToolNames(connection.client, { signal: effective })
  } catch (error: unknown) {
    if (signal?.aborted === true) throw new WorkbenchMcpError('workbench_call_cancelled', 'workbench tools/list refresh cancelled by caller')
    if (timeout.aborted) throw new WorkbenchMcpError('workbench_call_timeout', `workbench tools/list refresh timed out after ${String(timeoutMs)}ms`)
    throw projectTransportFailure(error, 'workbench tools/list refresh failed')
  }
  // 写回前复核调用方取消与预算超时：不理会中止信号的端口晚到的成功响应不覆盖
  // 广播集合，仍有效的等待方由 {@linkcode refreshToolNames} 决定是否按剩余预算补刷。
  if (signal?.aborted === true) throw new WorkbenchMcpError('workbench_call_cancelled', 'workbench tools/list refresh cancelled by caller')
  if (timeout.aborted) throw new WorkbenchMcpError('workbench_call_timeout', `workbench tools/list refresh timed out after ${String(timeoutMs)}ms`)
  connection.toolNames = names
}

/** Close one SDK client, tolerating an already-closed transport. */
async function closeClient(client: Client): Promise<void> {
  try {
    await client.close()
  } catch (_closeFailed: unknown) {
    // transport 已关闭或对端先断开时 close 抛错；连接对象随后丢弃。
  }
}

/**
 * Project one transport-layer failure: cancellation and timeout are the
 * caller's to decide first; everything else goes through
 * {@linkcode classifyTransportError} with the HTTP status attached when present.
 * @param error - the thrown cause.
 * @param what - stable diagnostic prefix for the message (error name, code, and issue paths only).
 * @returns the projected Workbench MCP error.
 */
function projectTransportFailure(error: unknown, what: string): WorkbenchMcpError {
  // 已是稳定投影的错误（如宽松取名翻页到顶的 workbench_protocol_error）原样返回，
  // 不得被再次投影成 network_error。
  if (error instanceof WorkbenchMcpError) return error
  const status = transportStatusOf(error)
  return new WorkbenchMcpError(
    classifyTransportError(error),
    `${what}: ${describeTransportError(error)}`,
    undefined,
    status,
  )
}

/** Map the connect-phase options onto SDK request options. */
function requestOptions(options: ConnectOptions): { signal?: AbortSignal; timeout?: number } {
  return {
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(options.timeoutMs !== undefined ? { timeout: options.timeoutMs } : {}),
  }
}

/** The shape of one successful tools/call result the service projects. */
export interface ToolCallOutcome {
  /** The tool's structured output when the server produced one. */
  structuredContent: unknown
  /** The raw result payload (content blocks); available when no structured output exists. */
  content: unknown
}

/**
 * Call one tool over the live connection.
 * @param connection - the live connection.
 * @param name - tool name (domain-gate and availability checked by the service layer).
 * @param args - tool arguments.
 * @param timeoutMs - explicit per-call timeout.
 * @param signal - caller cancellation.
 * @returns the tool's stable output projection.
 * @throws {WorkbenchMcpError} timeout / cancellation / network / business projections.
 */
export async function callTool(
  connection: WorkbenchConnection,
  name: string,
  args: unknown,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<ToolCallOutcome> {
  const timeout = AbortSignal.timeout(timeoutMs)
  const effective = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
  let result: { isError?: unknown; structuredContent?: unknown; content?: unknown }
  try {
    result = await connection.client.callTool(
      { name, arguments: args as Record<string, unknown> },
      { signal: effective },
    )
  } catch (error: unknown) {
    if (signal?.aborted === true) throw new WorkbenchMcpError('workbench_call_cancelled', 'workbench call cancelled by caller')
    if (timeout.aborted) throw new WorkbenchMcpError('workbench_call_timeout', `workbench call timed out after ${String(timeoutMs)}ms`)
    throw projectTransportFailure(error, 'workbench call failed')
  }
  if (result.isError === true) {
    const payload = result.structuredContent
    throw new WorkbenchMcpError('workbench_call_failed', `workbench tool "${name}" reported a business failure`, payload ?? undefined)
  }
  return {
    structuredContent: result.structuredContent,
    content: result.content,
  }
}

/**
 * Close a live connection. A failed close rejects with the transport cause so
 * the owning service can log a stable diagnostic; the service catches and
 * never lets it mask the error that triggered the invalidation.
 */
export async function closeWorkbench(connection: WorkbenchConnection): Promise<void> {
  await connection.client.close()
}
