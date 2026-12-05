/**
 * iLink 端点封装（设计规格 4.1 / 5.7）。所有请求统一经私有 `request()`：请求头
 * （公共头 + 鉴权头）→ 超时 → 响应 JSON 解析 → 传输错误归类（`http-error` /
 * `network-error` / `timeout` / `invalid-response`）→ 业务错误识别（`ret` /
 * `errcode` 非 `0` / `'0'` 即拒绝，平台原句保留在错误消息里）——业务码检查在
 * `request()` 内收口，任何端点都不可能漏检；唯一例外是 `notifystop`，它的全部
 * 业务拒绝（含 `-14`）都归 `rejected`（设计规格 5.7：停止通知的失败只告警）。
 * 接入点在构造时校验并归一（`normalizeWeixinBaseUrl`，Config 加载期已校验过一
 * 次）。HTTP 面由构造注入（生产是 `ctx.http` 的可调用形态，返回原始
 * `Response`、不做状态校验；测试注入假平台）。`getUpdates` 的超时归一为空批
 * （长轮询到点无消息）；`sendText` 仅对 `network-error` 按间隔重试且
 * `clientId` 不变（`timeout` / `http-error` / 业务拒绝可能已送达，不重试）。
 * @module @yootun/cordis-plugin-im-adapter-weixin/api
 */
import { randomBytes } from 'node:crypto'
import {
  normalizeWeixinBaseUrl,
  WEIXIN_CLIENT_VERSION, WEIXIN_PROTOCOL_VERSION, WEIXIN_SHORT_TIMEOUT_MS,
} from './config.ts'
import { WeixinApiError } from './errors.ts'

/**
 * The transport the API talks through: `ctx.http`'s callable form. It answers
 * the raw `Response` without status validation; this module owns the request
 * timeout (its own abort timer), so the transport only needs method, headers,
 * body and cancellation.
 */
export interface WeixinHttp {
  (url: string, config: {
    method?: string
    headers?: Record<string, string>
    data?: string
    signal?: AbortSignal
  }): Promise<Response>
}

/** A decoded JSON object of one iLink answer. */
export type WeixinBody = Record<string, unknown>

/** One message-sync answer: the batch (possibly empty) and the new cursor. */
export interface WeixinUpdates {
  /** The messages of this batch, in server order. */
  msgs: WeixinBody[]
  /** The cursor to carry on the next `getupdates` (`get_updates_buf`). */
  cursor: string
}

/** The options one {@link WeixinApi} is built with. */
export interface WeixinApiOptions {
  /** iLink base URL (normalized to a trailing slash by the constructor). */
  baseUrl: string
  /** bot_token of the binding. */
  token: string
  /** `base_info.bot_agent` value. */
  botAgent: string
  /** Timeout of one `getupdates` long poll (design spec §5.2 `poll.requestTimeoutMs`). */
  pollTimeoutMs?: number
  /** Timeout of an outbound `sendmessage` request (design spec §5.2 `send.requestTimeoutMs`). */
  sendTimeoutMs?: number
  /** Retry delays of `sendText` on a `network-error` only (design spec §5.2 `send.networkRetryDelaysMs`). */
  networkRetryDelaysMs?: readonly number[]
}

/** Headers every iLink request carries. */
function commonHeaders(): Record<string, string> {
  return {
    'iLink-App-Id': 'bot',
    'iLink-App-ClientVersion': String(WEIXIN_CLIENT_VERSION),
  }
}

/** Headers of an authenticated request; `X-WECHAT-UIN` is a fresh random value per request (dsh-im practice). */
function authenticatedHeaders(token: string): Record<string, string> {
  return {
    ...commonHeaders(),
    'content-type': 'application/json',
    AuthorizationType: 'ilink_bot_token',
    Authorization: `Bearer ${token}`,
    'X-WECHAT-UIN': Buffer.from(String(randomBytes(4).readUInt32BE(0)), 'utf8').toString('base64'),
  }
}

/** The `base_info` body section every request carries. */
function baseInfo(botAgent: string): WeixinBody {
  return { channel_version: WEIXIN_PROTOCOL_VERSION, bot_agent: botAgent }
}

/**
 * The platform's business code of an answer, or `undefined` when it accepted (`0` / `'0'` count as accepted).
 * @param body - the decoded answer.
 * @param fields - the fields to inspect (`ret`, `errcode`).
 * @returns the code as a string, or `undefined`.
 */
function rejectedCode(body: WeixinBody, fields: readonly string[]): string | undefined {
  for (const field of fields) {
    const code = body[field]
    if (code !== undefined && code !== 0 && code !== '0') return String(code)
  }
  return undefined
}

/**
 * The platform's own sentence of a rejection (`errmsg` / `message` / `msg`),
 * kept verbatim in the error face (design spec §5.11).
 * @param body - the decoded answer.
 * @returns the sentence, or an empty string.
 */
function providerMessageOf(body: WeixinBody): string {
  for (const field of ['errmsg', 'message', 'msg']) {
    const value = body[field]
    if (typeof value === 'string' && value !== '') return value
  }
  return ''
}

/** The iLink endpoints this adapter talks to (media and typing endpoints land with work order M2). */
const ENDPOINTS = {
  notifyStart: 'ilink/bot/msg/notifystart',
  notifyStop: 'ilink/bot/msg/notifystop',
  getUpdates: 'ilink/bot/getupdates',
  sendMessage: 'ilink/bot/sendmessage',
} as const

/** Default timeout of one `getupdates` long poll (design spec §4.1). */
const POLL_TIMEOUT_MS = 35_000

/** Default timeout of an outbound `sendmessage` request (design spec §4.1: ordinary requests). */
const SEND_TIMEOUT_MS = 15_000

/**
 * The iLink request face of one bot: endpoint methods over one injected
 * transport and one base URL. One instance per bot; the token and base URL
 * come from the adapter configuration.
 */
export class WeixinApi {
  private readonly http: WeixinHttp
  private readonly options: Required<Pick<WeixinApiOptions, 'baseUrl' | 'token' | 'botAgent' | 'pollTimeoutMs' | 'sendTimeoutMs'>> & {
    networkRetryDelaysMs: readonly number[]
  }

  constructor(http: WeixinHttp, options: WeixinApiOptions) {
    this.http = http
    this.options = {
      baseUrl: normalizeWeixinBaseUrl(options.baseUrl),
      token: options.token,
      botAgent: options.botAgent,
      pollTimeoutMs: options.pollTimeoutMs ?? POLL_TIMEOUT_MS,
      sendTimeoutMs: options.sendTimeoutMs ?? SEND_TIMEOUT_MS,
      networkRetryDelaysMs: options.networkRetryDelaysMs ?? [],
    }
  }

  /**
   * Run one request through the shared pipeline: timeout, headers, JSON
   * decoding, transport classification and business-code rejection. The
   * business check runs here on every endpoint, so no caller can skip it; the
   * platform sentence of a rejection stays in the error message. The one
   * exception is the stop notice, whose every rejection (including `-14`) is
   * an ordinary `rejected` (design spec §5.7) — pass
   * `staleTokenAsRejected: true` there.
   * @param endpoint - the endpoint path relative to the base URL.
   * @param body - the JSON body; absent sends no body.
   * @param timeoutMs - the request timeout (this module's own timer).
   * @param signal - cancellation handed in by the caller.
   * @param checks - endpoint-specific rejection policy.
   * @returns the decoded, business-accepted answer body.
   * @throws {WeixinApiError} `timeout`, `network-error`, `http-error`, `invalid-response` or `rejected` / `stale-token`.
   * @throws the caller's abort reason when the handed-in signal aborted.
   */
  private async request(endpoint: string, body: WeixinBody | undefined, timeoutMs: number, signal: AbortSignal | undefined, checks: { staleTokenAsRejected?: boolean } = {}): Promise<WeixinBody> {
    signal?.throwIfAborted()
    const url = this.options.baseUrl + endpoint
    const controller = new AbortController()
    const onAbort = (): void => controller.abort(signal?.reason)
    signal?.addEventListener('abort', onAbort, { once: true })
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort(new DOMException(`weixin: ${endpoint} timed out after ${timeoutMs} ms`, 'TimeoutError'))
    }, timeoutMs)
    try {
      const response = await this.http(url, {
        method: 'POST',
        headers: authenticatedHeaders(this.options.token),
        ...(body === undefined ? {} : { data: JSON.stringify(body) }),
        signal: controller.signal,
      })
      if (!response.ok) {
        throw new WeixinApiError('http-error', `weixin ${endpoint} answered HTTP ${response.status}`, { status: response.status })
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(await response.text())
      } catch (cause: unknown) {
        throw new WeixinApiError('invalid-response', `weixin ${endpoint} answered a non-JSON body`, { cause })
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new WeixinApiError('invalid-response', `weixin ${endpoint} answered a non-object body`)
      }
      const answer = parsed as WeixinBody
      const rejection = this.rejectionOf(endpoint, answer)
      if (rejection !== undefined) {
        if (checks.staleTokenAsRejected === true && rejection.code === 'stale-token') {
          throw new WeixinApiError('rejected', rejection.message,
            ...(rejection.providerCode === undefined ? [] : [{ providerCode: rejection.providerCode }]))
        }
        throw rejection
      }
      return answer
    } catch (error: unknown) {
      if (signal?.aborted) throw signal.reason
      if (timedOut) {
        throw new WeixinApiError('timeout', `weixin: ${endpoint} timed out after ${timeoutMs} ms`, { cause: error })
      }
      if (error instanceof WeixinApiError) throw error
      const name = error instanceof Error ? error.name : typeof error
      throw new WeixinApiError('network-error', `weixin: ${endpoint} request failed (${name})`, { cause: error })
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
  }

  /**
   * The business rejection of one answer, or `undefined` when it accepted.
   * `-14` is the coded stale credential; every other code keeps the platform
   * sentence (`weixin <endpoint> answered <code>: <message>`).
   * @param endpoint - the endpoint the answer came from.
   * @param body - the decoded answer.
   * @returns the error to throw, or `undefined`.
   */
  private rejectionOf(endpoint: string, body: WeixinBody): WeixinApiError | undefined {
    const code = rejectedCode(body, ['ret', 'errcode'])
    if (code === undefined) return undefined
    const sentence = providerMessageOf(body)
    const message = sentence === ''
      ? `weixin ${endpoint} answered ${code}`
      : `weixin ${endpoint} answered ${code}: ${sentence}`
    return code === '-14'
      ? new WeixinApiError('stale-token', message, { providerCode: code })
      : new WeixinApiError('rejected', message, { providerCode: code })
  }

  /**
   * `POST ilink/bot/msg/notifystart`: the startup notice. `-14` classifies as `stale-token`.
   * @param signal - cancellation.
   * @throws {WeixinApiError} `stale-token` on `-14`, `rejected` on any other business code.
   */
  async notifyStart(signal?: AbortSignal): Promise<void> {
    await this.request(ENDPOINTS.notifyStart, { base_info: baseInfo(this.options.botAgent) }, WEIXIN_SHORT_TIMEOUT_MS, signal)
  }

  /**
   * `POST ilink/bot/msg/notifystop`: the shutdown notice. A failure is the
   * caller's warning only — the platform resumes delivering without it — and
   * every business rejection (including `-14`) is an ordinary `rejected`, never
   * the fatal credential error (design spec §5.7).
   * @param signal - cancellation.
   * @throws {WeixinApiError} on any transport or business failure.
   */
  async notifyStop(signal?: AbortSignal): Promise<void> {
    await this.request(ENDPOINTS.notifyStop, { base_info: baseInfo(this.options.botAgent) }, WEIXIN_SHORT_TIMEOUT_MS, signal, { staleTokenAsRejected: true })
  }

  /**
   * `POST ilink/bot/getupdates`: one long-poll message sync. A timeout is a
   * normal empty answer (the long poll ran out with no message), so it is
   * normalized to an empty batch carrying the same cursor.
   * @param cursor - the cursor from the previous sync (empty on the first).
   * @param signal - cancellation.
   * @returns the batch and the new cursor.
   * @throws {WeixinApiError} `stale-token` on `-14`, `rejected` on any other business code, transport errors otherwise.
   */
  async getUpdates(cursor: string, signal?: AbortSignal): Promise<WeixinUpdates> {
    let body: WeixinBody
    try {
      body = await this.request(
        ENDPOINTS.getUpdates,
        { get_updates_buf: cursor, base_info: baseInfo(this.options.botAgent) },
        this.options.pollTimeoutMs,
        signal,
      )
    } catch (error: unknown) {
      if (error instanceof WeixinApiError && error.code === 'timeout') {
        return { msgs: [], cursor }
      }
      throw error
    }
    const msgs = Array.isArray(body.msgs)
      ? body.msgs.filter((entry): entry is WeixinBody => typeof entry === 'object' && entry !== null && !Array.isArray(entry))
      : []
    return { msgs, cursor: typeof body.get_updates_buf === 'string' ? body.get_updates_buf : cursor }
  }

  /**
   * `POST ilink/bot/sendmessage`: one text message. Only a `network-error` is
   * retried (no HTTP response arrived at all); `timeout`, `http-error` and
   * business rejections may already have delivered the message. Every attempt
   * carries the same `clientId` — iLink does not deduplicate by it, so the
   * caller accepts that a request which reached the service just before the
   * connection died can arrive twice (README documents the residual risk). A
   * business rejection (`ret` / `errcode` non-0, checked inside `request()`)
   * throws — the platform refused the message and it must not count as
   * delivered.
   * @param options - the recipient, the text, the reply-context token and the client id.
   * @param signal - cancellation.
   * @returns the decoded answer body.
   * @throws {WeixinApiError} after the retries of a `network-error` are exhausted, or immediately otherwise.
   */
  async sendText(options: { toUserId: string; text: string; contextToken?: string; clientId: string }, signal?: AbortSignal): Promise<WeixinBody> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.request(
          ENDPOINTS.sendMessage,
          {
            msg: {
              from_user_id: '',
              to_user_id: options.toUserId,
              client_id: options.clientId,
              message_type: 2,
              message_state: 2,
              item_list: [{ type: 1, text_item: { text: options.text } }],
              ...(options.contextToken === undefined ? {} : { context_token: options.contextToken }),
            },
            base_info: baseInfo(this.options.botAgent),
          },
          this.options.sendTimeoutMs,
          signal,
        )
      } catch (error: unknown) {
        const delayMs = this.options.networkRetryDelaysMs[attempt]
        if (delayMs === undefined || signal?.aborted
          || !(error instanceof WeixinApiError && error.code === 'network-error')) throw error
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort)
            resolve()
          }, delayMs)
          const onAbort = (): void => {
            clearTimeout(timer)
            reject(signal?.reason ?? new DOMException('weixin: the send retry was aborted', 'AbortError'))
          }
          if (signal?.aborted) return onAbort()
          signal?.addEventListener('abort', onAbort, { once: true })
        })
      }
    }
  }
}
