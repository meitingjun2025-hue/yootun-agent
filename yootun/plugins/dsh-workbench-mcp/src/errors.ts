/**
 * 稳定错误投影（分册 08 §5.2/§5.4）：网络、协议、超时、取消与业务错误分开
 * 投影为稳定错误码；服务端稳定错误 envelope 原样挂到 payload（服务端契约
 * 保证其不含敏感值），上游原文（HTTP 体、stack、Authorization 等）不进入
 * message 或 payload。写操作网络失败不自动重试；幂等冲突与结果未知原样投影。
 * @module
 */

/** Stable machine codes the Host clients switch on. */
export type WorkbenchErrorCode =
  | 'workbench_not_activated'
  | 'workbench_credential_unavailable'
  | 'workbench_tool_denied'
  /** 工具通过域门，但服务端 `tools/list` 未广播（服务端未部署该版本或已移除）。 */
  | 'workbench_tool_unavailable'
  | 'workbench_call_timeout'
  | 'workbench_call_cancelled'
  /** 连接被拒、DNS、TLS、socket 挂起、SDK 内部超时等传输异常。 */
  | 'workbench_network_error'
  /** 其它 4xx（含 404 / 410：端点不存在或已下线）与 `serverName` 不匹配。 */
  | 'workbench_protocol_error'
  | 'workbench_call_failed'
  | 'workbench_unavailable'
  /** 传输层报告 HTTP 401 / 403（含 SDK 的 `UnauthorizedError`）：密钥被拒。 */
  | 'workbench_unauthorized'
  /** HTTP ≥ 500、408、429：服务端过载或故障。 */
  | 'workbench_server_error'

/** One projected Workbench failure: a stable code plus the server's stable envelope when present. */
export class WorkbenchMcpError extends Error {
  /** Stable machine code; callers localize from this, never from the message. */
  readonly code: WorkbenchErrorCode
  /** The server's stable error envelope (structuredContent) when the server produced one. */
  readonly payload?: unknown
  /** The HTTP status behind a transport-layer projection; absent for non-HTTP causes. */
  readonly status?: number

  /**
   * @param code - stable projection code.
   * @param message - diagnostic text safe for logs (no upstream raw bodies).
   * @param payload - the server's stable envelope, when available.
   * @param status - the HTTP status when the projection comes from one, else omit.
   */
  constructor(code: WorkbenchErrorCode, message: string, payload?: unknown, status?: number) {
    super(message)
    this.name = 'WorkbenchMcpError'
    this.code = code
    if (payload !== undefined) this.payload = payload
    if (status !== undefined) this.status = status
  }
}

/**
 * `SdkError` codes that describe a transport/connection failure rather than a
 * protocol or result-shape problem; they keep the network projection.
 */
const SDK_TRANSPORT_CODES: ReadonlySet<string> = new Set([
  'NOT_CONNECTED',
  'CONNECTION_CLOSED',
  'SEND_FAILED',
  'CLIENT_HTTP_FAILED_TO_OPEN_STREAM',
])

/**
 * Project one HTTP status carried by an SDK HTTP failure: 401/403 are
 * credential rejections, 5xx/408/429 are server-side, anything else is a
 * protocol-level refusal (404/410 included — endpoint gone).
 */
function classifyHttpStatus(status: number): WorkbenchErrorCode {
  if (status === 401 || status === 403) return 'workbench_unauthorized'
  if (status >= 500 || status === 408 || status === 429) return 'workbench_server_error'
  return 'workbench_protocol_error'
}

/**
 * Classify one transport-layer failure into a stable code by the error type
 * (`name`), its numeric `status`, and — for SDK-level failures — its string
 * `code`; never by parsing message text. Callers must resolve their own
 * cancellation and timeout first: `AbortError` / `TimeoutError` reach this
 * function only defensively and land on `workbench_network_error`.
 *
 * SDK 层失败（`SdkError` / `ProtocolError`，非 HTTP）按码拆分：SDK 自身请求超时 →
 * `workbench_call_timeout`；连接/发送类 → `workbench_network_error`；其余（结果校验
 * 失败 `INVALID_RESULT`、协议版本、能力、分页上限等）→ `workbench_protocol_error`。
 * 2026-12-06 事故：`tools/list` 结果校验失败以 `SdkError(INVALID_RESULT)` 抛出，
 * 此前一律落到 network_error——三个工作台显示"网络异常"，排查方向被带偏。
 * @param error - anything a transport call threw.
 * @returns the stable projection code per the 分册 08 §5.2 table.
 */
export function classifyTransportError(error: unknown): WorkbenchErrorCode {
  const name = error instanceof Error ? error.name : undefined
  if (name === 'UnauthorizedError') return 'workbench_unauthorized'
  if (name === 'SdkHttpError') {
    const status = transportStatusOf(error)
    if (status !== undefined) return classifyHttpStatus(status)
    return 'workbench_network_error'
  }
  if (name === 'SdkError') {
    // 防御：若 SDK 某版本让 HTTP 失败也以 name=SdkError 出现，先按 HTTP status 投影。
    const status = transportStatusOf(error)
    if (status !== undefined) return classifyHttpStatus(status)
    const code = transportCodeOf(error)
    if (code === 'REQUEST_TIMEOUT') return 'workbench_call_timeout'
    if (code !== undefined && SDK_TRANSPORT_CODES.has(code)) return 'workbench_network_error'
    return 'workbench_protocol_error'
  }
  if (name === 'ProtocolError') return 'workbench_protocol_error'
  return 'workbench_network_error'
}

/**
 * Read the HTTP status off an SDK HTTP transport failure without importing or
 * constructing SDK error classes: the transport stamps `name` and a numeric
 * `status` getter, and name-plus-shape survives duplicated SDK copies in one
 * process.
 * @param error - anything a transport call threw.
 * @returns the numeric HTTP status, or `undefined` when the cause is not one.
 */
export function transportStatusOf(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const status = (error as { status?: unknown }).status
  return typeof status === 'number' ? status : undefined
}

/**
 * Read the string error code off an SDK failure without importing SDK error
 * classes: `SdkError` stamps `name` and a string `code` (`INVALID_RESULT`,
 * `REQUEST_TIMEOUT`, ...); `ProtocolError` carries the numeric JSON-RPC code.
 * Both are machine codes, never payloads, and name-plus-shape survives
 * duplicated SDK copies.
 * @param error - anything a transport call threw.
 * @returns the string code, or `undefined` when the cause carries none.
 */
export function transportCodeOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const code = (error as { code?: unknown }).code
  if (typeof code === 'string' && code !== '') return code
  if (typeof code === 'number' && Number.isFinite(code)) return String(code)
  return undefined
}

/** Up to this many distinct issue paths are kept in the diagnostic text. */
const MAX_ISSUE_PATHS = 8
/** One path segment must match this to be kept: identifiers, indices, dots, dashes. */
const SAFE_PATH_SEGMENT = /^[A-Za-z0-9_.-]{1,64}$/
/** Upper bound on the joined diagnostic path list. */
const MAX_ISSUE_PATH_TEXT = 256

/**
 * Diagnostic text for one transport failure: the error name, its string code,
 * and — only for the SDK's own result-validation failure (`INVALID_RESULT`) —
 * the sanitized issue **paths** (e.g. `tools.133.outputSchema.type`). Never
 * response bodies, headers, issue values, or issue messages: other failures'
 * messages (an `SdkHttpError` carries the upstream response body) are never
 * parsed, and every path segment must be an identifier-like token, so
 * upstream-controlled text cannot forge log lines. Paths alone name the
 * offending field, which is what an operator needs to tell "server advertised
 * a non-compliant tool" apart from "network is down".
 * @param error - anything a transport call threw.
 * @returns a short safe description for logs.
 */
export function describeTransportError(error: unknown): string {
  if (!(error instanceof Error)) return `non-error ${typeof error}`
  // 纵深防御：name / code 是 SDK 与运行时设置的机器码，服务端无法设置；仍只放行
  // 标识符样 token，杜绝任何带空白/换行/控制字符的文本进入诊断。
  const name = SAFE_PATH_SEGMENT.test(error.name) ? error.name : 'Error'
  const code = transportCodeOf(error)
  const base = code === undefined || !SAFE_PATH_SEGMENT.test(code) ? name : `${name}[${code}]`
  const paths = validationIssuePaths(error)
  return paths === undefined ? base : `${base} at ${paths}`
}

/**
 * Distinct schema-validation issue paths off an SDK failure: a direct
 * `issues` array when present, else the `"path": [...]` arrays the SDK
 * inlined into the message of an `INVALID_RESULT` failure. Issue values and
 * messages are never extracted (only path segments), and segments are
 * whitelisted and bounded. Residual: any identifier-like text in a path
 * segment still passes — schema paths are the diagnostic we deliberately keep.
 */
function validationIssuePaths(error: Error): string | undefined {
  // 只有 SDK 的结果校验失败（INVALID_RESULT）才在 message 里内嵌 zod issues；其它
  // 错误（如 SdkHttpError 的 message 含上游响应体）绝不解析 message。
  if (transportCodeOf(error) !== 'INVALID_RESULT') return undefined
  const paths: string[] = []
  const collect = (path: unknown): void => {
    if (!Array.isArray(path)) return
    // 路径段是服务端可控文本：白名单清洗（标识符/索引/点/横线，限长），任何含
    // 换行、控制字符、空白或其它字符的段都整条丢弃，防止日志伪造与原文泄漏。
    if (!path.every(segment => typeof segment === 'string' || typeof segment === 'number')) return
    const joined = path.map(String).join('.')
    if (joined === '' || !path.every(segment => SAFE_PATH_SEGMENT.test(String(segment)))) return
    paths.push(joined)
  }
  const direct = (error as { issues?: unknown }).issues
  if (Array.isArray(direct)) {
    for (const issue of direct) {
      if (paths.length >= MAX_ISSUE_PATHS) break
      collect((issue as { path?: unknown } | null)?.path)
    }
  }
  if (paths.length === 0) {
    const pattern = /"path"\s*:\s*\[([^\]]*)\]/g
    let match: RegExpExecArray | null
    while ((match = pattern.exec(error.message)) !== null && paths.length < MAX_ISSUE_PATHS) {
      collect(match[1] === undefined ? [] : match[1].split(',').map(part => part.trim().replace(/^"|"$/g, '')))
    }
  }
  if (paths.length === 0) return undefined
  const distinct = [...new Set(paths)]
  const kept: string[] = []
  let length = 0
  for (const path of distinct) {
    if (length + path.length + 2 > MAX_ISSUE_PATH_TEXT) break
    kept.push(path)
    length += path.length + 2
  }
  // 全部路径都被长度上限丢弃时返回 undefined，避免产生悬挂的 "at "。
  return kept.length === 0 ? undefined : kept.join(', ')
}

/**
 * Extract the server's stable error code from a tool result's structured
 * envelope. The Tools contract nests it at `error.code`
 * (`{ error: { code, message, retryable, requestId } }`); a bare top-level
 * `code` is accepted for tolerance. Only string codes count; free text is
 * never scanned.
 * @param structuredContent - the CallToolResult's structuredContent.
 * @returns the stable code, or `undefined` when the envelope has none.
 */
export function serverErrorCodeOf(structuredContent: unknown): string | undefined {
  if (typeof structuredContent !== 'object' || structuredContent === null) return undefined
  const record = structuredContent as { code?: unknown; error?: { code?: unknown } }
  const nested = typeof record.error === 'object' && record.error !== null ? record.error.code : undefined
  const code = typeof nested === 'string' && nested !== '' ? nested : record.code
  return typeof code === 'string' && code !== '' ? code : undefined
}
