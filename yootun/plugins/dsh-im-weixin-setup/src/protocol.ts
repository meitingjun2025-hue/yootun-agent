/**
 * 微信 iLink 扫码线协议（设计规格 4.2 / 7.5；协议常量对照 dsh-im 参考实现
 * `weixin-api.mjs` 的 `beginLogin` / `pollLogin`）。申请二维码固定发往源码常量
 * 默认接入点（请求体携带本机凭据，只能发往默认接入点，不随 `scaned_but_redirect`
 * 改写）；状态轮询按本次尝试的当前接入点。两个端点都不鉴权（扫码前没有
 * token）。所有请求走 `ctx.http` 可调用形态（返回原始 `Response`、不做状态
 * 校验）：超时由本模块自管——私有 `AbortController` 加定时器、与调用方的中止
 * 信号合并，超时的 abort reason 是本模块自己的 `TimeoutError`，`timeout` 配置
 * 不交给宿主（宿主的超时错误形态是宿主内部约定，不作为本模块的分类依据）。保
 * 护覆盖「请求 + 读体」全过程（与适配器 M1 的请求管线同构）：响应头到达后读
 * 体仍在同一个超时窗口与中止保护之内，挂起的体到点按 `timeout` 收敛、被中止
 * 按调用方原因透传，不泄漏挂起的读体。传输错误在本模块归类，响应体做 JSON 与
 * 字段校验——未知字段忽略，缺字段或非法地址抛 {@link SetupProtocolError}，
 * 响应原文与凭据不进任何错误消息。
 * @module
 */
import { isWeixinHost, normalizeWeixinBaseUrl, WEIXIN_BOT_TYPE, WEIXIN_CLIENT_VERSION } from './protocol-constants.ts'

/** 默认 iLink 接入点：申请二维码固定发往这里（设计规格 4.2）。 */
export const WEIXIN_QR_BASE_URL = 'https://ilinkai.weixin.qq.com/'

/** 申请二维码端点（带 `bot_type` 查询参数）。 */
const QR_REQUEST_ENDPOINT = `ilink/bot/get_bot_qrcode?bot_type=${WEIXIN_BOT_TYPE}`

/** 状态轮询端点路径（查询参数按次拼接）。 */
const QR_STATUS_ENDPOINT = 'ilink/bot/get_qrcode_status'

/** 扫码轮询答复的封闭状态词表（dsh-im 参考实现同集；未识别值按协议违约处理）。 */
export const LOGIN_STATUSES: readonly string[] = [
  'wait', 'scaned', 'confirmed', 'expired', 'scaned_but_redirect', 'need_verifycode',
  'verify_code_blocked', 'binded_redirect',
]

/** The transport the protocol talks through: `ctx.http`'s callable form returning the raw `Response`. */
export interface SetupHttp {
  /**
   * One request; the caller reads `status` and decodes the body itself. The
   * request timeout does not ride `ctx.http` — this module owns it with its
   * own abort controller and hands the merged signal in via `signal`.
   */
  (url: string, config: { method: string; headers?: Record<string, string>; data?: string; signal?: AbortSignal }): Promise<Response>
}

/** A transport-level classification of one failed protocol request. */
export type SetupTransportFailure =
  /** No HTTP response arrived (DNS, connection refused, aborted transport). */
  | { kind: 'network' }
  /** The host answered a non-2xx status. */
  | { kind: 'http'; status: number }
  /** The request timed out under this module's own deadline. */
  | { kind: 'timeout' }

/**
 * One protocol-layer failure: a transport classification (the state machine
 * maps it onto its retry / convergence rules) or a body / address violation
 * (`kind: 'invalid'` — the attempt converges to the fixed `invalid_response`
 * code). Messages name the violation without response bodies or credentials.
 */
export class SetupProtocolError extends Error {
  /** The failure classification. */
  readonly kind: 'network' | 'http' | 'timeout' | 'invalid'
  /** The HTTP status, for `kind: 'http'`. */
  readonly status: number | undefined
  /** A business rejection (`errcode` / `ret` non-0) within an `invalid` answer — its own public code. */
  readonly rejected: boolean

  constructor(kind: SetupProtocolError['kind'], message: string, options: { status?: number; rejected?: boolean } = {}) {
    super(`yootun-im-weixin-setup: ${message}`)
    this.name = 'SetupProtocolError'
    this.kind = kind
    this.status = options.status
    this.rejected = options.rejected ?? false
  }

  /** Whether this failure is a transport failure the poll phase may retry on. */
  get transport(): SetupTransportFailure | undefined {
    if (this.kind === 'network') return { kind: 'network' }
    if (this.kind === 'http') return { kind: 'http', status: this.status ?? 0 }
    if (this.kind === 'timeout') return { kind: 'timeout' }
    return undefined
  }
}

/** Common headers of every iLink request (unauthenticated: the QR flow has no token yet). */
function commonHeaders(): Record<string, string> {
  return {
    'iLink-App-Id': 'bot',
    'iLink-App-ClientVersion': String(WEIXIN_CLIENT_VERSION),
  }
}

/**
 * One JSON body decoded off a protocol answer; unknown fields are ignored.
 */
type ProtocolBody = Record<string, unknown>

/**
 * Decode one protocol answer's body text as JSON (the text was read inside the
 * request's timeout window). A non-JSON or non-object body is a protocol
 * violation.
 * @param text - the body text the request read.
 * @param endpoint - the endpoint name for the error message.
 * @returns the parsed body.
 * @throws {SetupProtocolError} on an unusable body.
 */
function decodeJson(text: string, endpoint: string): ProtocolBody {
  let parsed: unknown
  try {
    parsed = JSON.parse(text || '{}')
  } catch {
    throw new SetupProtocolError('invalid', `${endpoint} answered a non-JSON body`)
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new SetupProtocolError('invalid', `${endpoint} answered a non-object body`)
  }
  return parsed as ProtocolBody
}

/**
 * Run one request through the shared transport pipeline: this module's own
 * abort controller plus deadline timer, merged with the caller's signal (the
 * adapter's M1 request pipeline shape). The window covers the request *and*
 * the response-body read — a head that arrives while the body never ends is
 * cut off by the same deadline, and a caller abort during the read passes the
 * caller's reason through, so no pending read outlives the attempt. The
 * self-managed timeout aborts with this module's own `TimeoutError` reason —
 * the host never learns a `timeout` config, so the host's timeout-error shape
 * is irrelevant to the classification. A settled deadline reads as `timeout`;
 * every other transport throw is `network`.
 * @param http - the `ctx.http` callable form.
 * @param options - the absolute URL, method, optional JSON body string, the
 *   deadline and the caller's abort signal.
 * @returns the answered body text; a non-2xx status rejects before the read.
 * @throws the caller's abort reason when the handed-in signal aborted;
 *   `SetupProtocolError` `http` / `timeout` / `network` otherwise.
 */
async function request(http: SetupHttp, options: {
  url: string
  method: 'GET' | 'POST'
  data?: string
  timeoutMs: number
  signal?: AbortSignal
}): Promise<string> {
  options.signal?.throwIfAborted()
  const controller = new AbortController()
  const onOuterAbort = (): void => { controller.abort(options.signal?.reason) }
  options.signal?.addEventListener('abort', onOuterAbort, { once: true })
  let timedOut = false
  // 读体的保护栅栏：`Response.text()` 不感知中止信号（尤其非 fetch 产物的
  // Response），定时器与外部中止通过这个 gate 打断读体——race 输掉的一侧
  // cancel 掉体流，挂起的读体不泄漏出本函数。
  let rejectGate: ((reason: unknown) => void) | undefined = undefined
  const gate = new Promise<never>((_, reject) => { rejectGate = reject })
  // gate 的拒绝只承担打断读体一个职责：race 已由读体裁决后到达的拒绝（如
  // 尝试被取消/到期时的 attempt.abort）没有等待方，就地吞掉，不成未处理拒绝。
  gate.catch((_gateLost: unknown) => { })
  let response: Response | undefined = undefined
  let bodyRead: Promise<string> | undefined = undefined
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort(new DOMException(`yootun-im-weixin-setup: the request timed out after ${options.timeoutMs} ms`, 'TimeoutError'))
    rejectGate?.(new SetupProtocolError('timeout', `the request timed out after ${options.timeoutMs} ms`))
  }, options.timeoutMs)
  const onOuterAbortGate = (): void => { rejectGate?.(options.signal?.reason) }
  options.signal?.addEventListener('abort', onOuterAbortGate, { once: true })
  try {
    response = await http(options.url, {
      method: options.method,
      headers: { ...commonHeaders(), ...(options.data !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(options.data !== undefined ? { data: options.data } : {}),
      signal: controller.signal,
    })
    if (!response.ok) {
      void response.body?.cancel().catch((_cancelFailed: unknown) => {})
      throw new SetupProtocolError('http', `${options.method} ${new URL(options.url).pathname} answered HTTP ${response.status}`, { status: response.status })
    }
    bodyRead = response.text()
    return await Promise.race([bodyRead, gate])
  } catch (error: unknown) {
    if (options.signal?.aborted) throw options.signal.reason
    if (timedOut) {
      throw new SetupProtocolError('timeout', `the request timed out after ${options.timeoutMs} ms`)
    }
    if (error instanceof SetupProtocolError) throw error
    throw new SetupProtocolError('network', `the request failed (${error instanceof Error ? error.name : typeof error})`)
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', onOuterAbort)
    options.signal?.removeEventListener('abort', onOuterAbortGate)
    // race 输掉（gate 的超时/中止打断读体）时取消体流：挂起的 text() 随之
    // rejected（上方吞掉），不泄漏；已读完的体 cancel 是无害 no-op。
    if (bodyRead !== undefined) {
      void bodyRead.catch((_readLost: unknown) => { })
      void response?.body?.cancel().catch((_cancelFailed: unknown) => { })
    }
  }
}

/** The platform's business code of an answer, or `undefined` when it accepted (`0` / `'0'` count as accepted). */
function rejectedCode(body: ProtocolBody): string | undefined {
  for (const field of ['errcode', 'ret'] as const) {
    const code = body[field]
    if (code !== undefined && code !== 0 && code !== '0') return String(code)
  }
  return undefined
}

/**
 * Validate one QR-code address the platform hands out (`qrcode_img_content`):
 * https on a weixin host (design spec 7.5.1 — the endpoint checks narrowed to
 * the QR link; the link may carry query parameters, it is opened by the WeChat
 * app, not used as a request base).
 * @param value - the address to inspect.
 * @returns the address as-is (validated).
 * @throws {SetupProtocolError} on any violation.
 */
export function assertWeixinQrUrl(value: string): string {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new SetupProtocolError('invalid', 'the QR-code address is not a valid URL')
  }
  if (url.protocol !== 'https:' || !isWeixinHost(url.hostname)) {
    throw new SetupProtocolError('invalid', 'the QR-code address is outside the weixin hosts')
  }
  return value
}

/**
 * Normalize one iLink endpoint the platform names (`redirect_host`,
 * `baseurl`): a bare host gets `https://`, then the full endpoint trust rules
 * of design spec §4.1 apply (https, a weixin host, no port other than 443, no
 * user credentials, no query or hash, a trailing slash).
 * @param value - the raw value the platform answered.
 * @returns the normalized base URL (trailing slash).
 * @throws {SetupProtocolError} when the value violates a rule.
 */
export function normalizeEndpointFromServer(value: string): string {
  const raw = value.trim()
  if (raw === '') throw new SetupProtocolError('invalid', 'the endpoint value is empty')
  return normalizeWeixinBaseUrl(raw.includes('://') ? raw : `https://${raw}`)
}

/** One validated QR request answer: the polling token plus the scan address. */
export interface QrRequestAnswer {
  /** The polling token (`qrcode`) every status poll carries. */
  qrcode: string
  /** The validated scan address (`qrcode_img_content`, https on a weixin host). */
  qrUrl: string
}

/**
 * `POST ilink/bot/get_bot_qrcode?bot_type=3`: open one binding attempt. The
 * request always targets the source-constant default endpoint (design spec
 * 4.2: the body carries this machine's credentials, so they must not be sent
 * to a switchable address). A business code (`errcode` / `ret` non-0) or any
 * transport failure reads as a rejected request.
 * @param http - the `ctx.http` callable form.
 * @param options - the local tokens of already-bound accounts (at most 10,
 *   deduplicated), the request timeout and the attempt's abort signal.
 * @returns the validated answer.
 * @throws {SetupProtocolError} `http` / `network` / `timeout` for transport
 *   failures, `invalid` for a business rejection or a body / address violation.
 */
export async function requestQrCode(
  http: SetupHttp,
  options: { localTokens: readonly string[]; timeoutMs: number; signal?: AbortSignal },
): Promise<QrRequestAnswer> {
  const body = decodeJson(await request(http, {
    url: `${WEIXIN_QR_BASE_URL}${QR_REQUEST_ENDPOINT}`,
    method: 'POST',
    data: JSON.stringify({ local_token_list: [...options.localTokens] }),
    timeoutMs: options.timeoutMs,
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  }), 'get_bot_qrcode')
  const rejection = rejectedCode(body)
  if (rejection !== undefined) {
    throw new SetupProtocolError('invalid', `get_bot_qrcode answered the business code ${rejection}`, { rejected: true })
  }
  const qrcode = body.qrcode
  if (typeof qrcode !== 'string' || qrcode.length === 0) {
    throw new SetupProtocolError('invalid', 'get_bot_qrcode answered no qrcode token')
  }
  const img = body.qrcode_img_content
  if (typeof img !== 'string' || img.length === 0) {
    throw new SetupProtocolError('invalid', 'get_bot_qrcode answered no qrcode_img_content')
  }
  return { qrcode, qrUrl: assertWeixinQrUrl(img) }
}

/** One validated status-poll answer: `status` plus the fields its value reads. */
export interface QrStatusAnswer {
  /** The closed-vocabulary status value. */
  status: string
  /** The redirect host of `scaned_but_redirect` (bare host or full URL). */
  redirectHost?: string
  /** The credentials of `confirmed`: the binding token. */
  botToken?: string
  /** The credentials of `confirmed`: the platform bot id (`ilink_bot_id`). */
  botId?: string
  /** The credentials of `confirmed`: the binding user (`ilink_user_id`). */
  ownerUserId?: string
  /** The optional endpoint switch of `confirmed`. */
  baseUrl?: string
}

/**
 * Read one optional string field; an absent or non-string value reads as
 * absent (the state machine enforces which statuses require which fields).
 */
function optionalString(body: ProtocolBody, key: string): string | undefined {
  const value = body[key]
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/**
 * `GET ilink/bot/get_qrcode_status?qrcode=…[&verify_code=…]`: one long poll of
 * the binding attempt, on the attempt's current endpoint. The 35-second long
 * poll runs out under this module's own deadline as a `timeout` transport
 * failure — the state machine reads that as one empty answer and keeps
 * polling.
 * @param http - the `ctx.http` callable form.
 * @param options - the attempt's current endpoint (normalized, trailing
 *   slash), the QR token, the pairing code once the platform asked for one,
 *   the long-poll timeout and the abort signal.
 * @returns the validated answer.
 * @throws {SetupProtocolError} transport classifications for transport
 *   failures; `invalid` for a body or unknown-status violation.
 */
export async function pollQrStatus(
  http: SetupHttp,
  options: { baseUrl: string; qrcode: string; verifyCode?: string; timeoutMs: number; signal?: AbortSignal },
): Promise<QrStatusAnswer> {
  let endpoint = `${QR_STATUS_ENDPOINT}?qrcode=${encodeURIComponent(options.qrcode)}`
  if (options.verifyCode !== undefined) endpoint += `&verify_code=${encodeURIComponent(options.verifyCode)}`
  const body = decodeJson(await request(http, {
    url: `${options.baseUrl}${endpoint}`,
    method: 'GET',
    timeoutMs: options.timeoutMs,
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  }), 'get_qrcode_status')
  const status = body.status
  if (typeof status !== 'string' || !LOGIN_STATUSES.includes(status)) {
    throw new SetupProtocolError('invalid', 'get_qrcode_status answered an unknown status')
  }
  const redirectHost = status === 'scaned_but_redirect' ? optionalString(body, 'redirect_host') : undefined
  const confirmed = status === 'confirmed'
    ? {
        botToken: optionalString(body, 'bot_token'),
        botId: optionalString(body, 'ilink_bot_id'),
        ownerUserId: optionalString(body, 'ilink_user_id'),
        baseUrl: optionalString(body, 'baseurl'),
      }
    : {}
  return {
    status,
    ...(redirectHost !== undefined ? { redirectHost } : {}),
    ...(confirmed.botToken !== undefined ? { botToken: confirmed.botToken } : {}),
    ...(confirmed.botId !== undefined ? { botId: confirmed.botId } : {}),
    ...(confirmed.ownerUserId !== undefined ? { ownerUserId: confirmed.ownerUserId } : {}),
    ...(confirmed.baseUrl !== undefined ? { baseUrl: confirmed.baseUrl } : {}),
  }
}
