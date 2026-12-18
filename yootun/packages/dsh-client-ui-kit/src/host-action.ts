/**
 * 本地同源 Host action 客户端（纯 client 库，无 Host 侧依赖）：各工作台
 * client 共用的一份 `fetch` 封装。只发 POST JSON 到给定同源路径；响应必须是
 * JSON 对象且 `status` 为字符串，`status === 'error'` 时以稳定 `reason` 抛
 * {@linkcode HostActionError}（响应 `detail` 为 trim 后非空的字符串时错误对象
 * 带该受控
 * 说明字段）；超时、网络失败与非 JSON 响应一律收敛为 `host_unreachable`，
 * 原始报文不透传。授权类调用方可 opt-in {@linkcode HostActionOptions.requireHttp200}，
 * 只信任精确 HTTP 200；未 opt-in 的调用方行为不变。
 * @module
 */

/** One Host action failure carrying a stable reason code as both `code` and `message`. */
export class HostActionError extends Error {
  /** Stable reason code the page localizes from; identical to {@link Error.message}. */
  readonly code: string
  /**
   * 受控说明通道：Host 路由注入 `safeMessage` 时错误响应可携带的面向用户说明
   * 文字；响应 `detail` 为 trim 后非空的字符串时才存在该属性（缺失、空串与
   * 纯空白均键不存在），无值时页面只按 `code` 走词典文案。`declare` 声明：
   * es2024 的类字段 define 语义会让普通声明把属性定义为 `undefined`，键集合
   * 因此与现状不一致。
   */
  declare readonly detail?: string

  /**
   * @param code - stable reason code（Host error envelope 的 reason，或传输收敛码）。
   * @param detail - server-provided user-facing text（仅 trim 后非空时传入）。
   */
  constructor(code: string, detail?: string) {
    super(code)
    this.name = 'HostActionError'
    this.code = code
    if (detail !== undefined) this.detail = detail
  }
}

/** One validated Host response: `status` is the business status, other fields pass through. */
export interface HostResponse extends Record<string, unknown> {
  status: string
  reason?: string | undefined
}

/** Budgets for one bound Host action client. */
export interface HostActionOptions {
  /** Default per-action timeout in ms; the SDK-style default applies when omitted. */
  timeoutMs?: number | undefined
  /** Per-action overrides for actions that synchronously wait on a browser probe. */
  actionTimeouts?: Readonly<Record<string, number>> | undefined
  /**
   * opt-in：仅信任精确 HTTP 200；201/204 等其余 2xx 与 4xx/5xx 一样收敛为
   * `host_unreachable`，不透传任何载荷。该检查在响应体解析完成后、信封结构校验
   * 之前执行——状态非 200 时丢弃已解析的载荷。默认关闭，其余调用方行为不变；
   * 供授权类调用方（如工作台可见性解析）满足「响应状态与授权载荷不得矛盾」的
   * 严格口径。
   */
  requireHttp200?: boolean | undefined
}

/** Options for one Host action invocation. */
export interface HostActionCallOptions {
  /**
   * Optional local abort signal: 与预算信号合成后送达 fetch，中止本次调用的本地
   * 等待（如插件卸载收口）；不取消远端已受理的动作。不传时行为与从前一致。
   */
  signal?: AbortSignal | undefined
}

/** Default per-action budget (ms) when neither {@link HostActionOptions} entry covers the action. */
const DEFAULT_TIMEOUT_MS = 30_000

/** The transport-failure code every non-envelope failure converges to. */
const HOST_UNREACHABLE = 'host_unreachable'

/**
 * Read the stable reason off an error envelope: string, non-empty reasons pass;
 * everything else (missing, empty, non-string) falls back to `host_unreachable`.
 * @param payload - the parsed JSON body once it passed the object + string-status checks.
 * @returns the stable reason code.
 */
function reasonOf(payload: HostResponse): string {
  return typeof payload.reason === 'string' && payload.reason !== '' ? payload.reason : HOST_UNREACHABLE
}

/**
 * Create one Host action client bound to a local same-origin path. The returned
 * function resolves with the validated payload or rejects with
 * {@linkcode HostActionError}; it never rejects with a raw transport error.
 * @param path - local same-origin route（如 `/api/desktop/yootun/douyin-workbench`）.
 * @param options - per-action budgets; actions that synchronously wait on a
 *   browser probe must list a larger budget or slow probe failures surface as
 *   `host_unreachable` instead of the probe's own reason.
 * @returns the bound action caller.
 */
export function createHostAction(
  path: string,
  options: HostActionOptions = {},
): (action: string, args?: Record<string, unknown>, callOptions?: HostActionCallOptions) => Promise<HostResponse> {
  return async (action: string, args: Record<string, unknown> = {}, callOptions?: HostActionCallOptions): Promise<HostResponse> => {
    const budget = options.actionTimeouts?.[action] ?? options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    let payload: unknown
    let httpStatus = 0
    try {
      // 预算信号照旧；调用方传了外部中止信号时二者合成（先中止者生效）。
      const timeout = AbortSignal.timeout(budget)
      const signal = callOptions?.signal !== undefined ? AbortSignal.any([timeout, callOptions.signal]) : timeout
      const response = await fetch(path, {
        method: 'POST',
        credentials: 'same-origin',
        redirect: 'error',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action, ...args }),
        signal,
      })
      httpStatus = response.status
      payload = await response.json()
    } catch {
      // 超时 / 网络失败 / 非 JSON：稳定收敛为 host_unreachable，不透传原始报文。
      throw new HostActionError(HOST_UNREACHABLE)
    }
    if (options.requireHttp200 === true && httpStatus !== 200) {
      // opt-in 严格口径：响应状态与载荷矛盾时丢弃已解析的载荷，与传输失败同一收敛码。
      throw new HostActionError(HOST_UNREACHABLE)
    }
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new HostActionError(HOST_UNREACHABLE)
    }
    const record = payload as Record<string, unknown>
    if (typeof record.status !== 'string') throw new HostActionError(HOST_UNREACHABLE)
    const reason = typeof record.reason === 'string' ? record.reason : undefined
    const validated: HostResponse = { ...record, status: record.status, ...(reason !== undefined ? { reason } : {}) }
    if (validated.status === 'error') {
      // 受控说明通道：响应 detail 为 trim 后非空的字符串才带上（纯空白视为
      // 没有），其余情况属性不存在；响应里的其它未知字段不进错误对象。
      const detail = typeof record.detail === 'string' && record.detail.trim() !== '' ? record.detail : undefined
      throw new HostActionError(reasonOf(validated), detail)
    }
    return validated
  }
}
