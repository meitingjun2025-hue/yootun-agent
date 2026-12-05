/**
 * iLink 端点封装（设计规格 4.1 / 5.7）。所有请求统一经私有 `request()`：拼接
 * 端点 → 请求头（公共头 + 鉴权头）→ 超时 → 响应 JSON 解析 → 传输错误归类 →
 * 业务错误识别（`ret` / `errcode` 非 `0` / `'0'` 即拒绝）。HTTP 面由构造注入
 * （生产是 `ctx.http` 的可调用形态，返回原始 `Response`、不做状态校验；测试注
 * 入假平台）。本文件是工单 M0 的最小集（连接启动三个端点）；发送、上传、
 * typing 与地址校验随工单 M1 / M2 落地。
 * @module @yootun/cordis-plugin-im-adapter-weixin/api
 */
import { randomBytes } from 'node:crypto'
import { WEIXIN_CLIENT_VERSION, WEIXIN_LONG_POLL_TIMEOUT_MS, WEIXIN_PROTOCOL_VERSION, WEIXIN_SHORT_TIMEOUT_MS } from './config.ts'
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

/** Headers every iLink request carries. */
function commonHeaders(): Record<string, string> {
  return {
    'iLink-App-Id': 'bot',
    'iLink-App-ClientVersion': String(WEIXIN_CLIENT_VERSION),
  }
}

/** Headers of an authenticated request; `X-WECHAT-UIN` is a fresh random value per request (dsh-im 口径）. */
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

/** The platform's business code of an answer, or `undefined` when it accepted (`0` / `'0'` count as accepted). */
function rejectedCode(body: WeixinBody, fields: readonly string[]): string | undefined {
  for (const field of fields) {
    const code = body[field]
    if (code !== undefined && code !== 0 && code !== '0') return String(code)
  }
  return undefined
}

/** The iLink endpoints this stage of the adapter talks to. */
const ENDPOINTS = {
  notifyStart: 'ilink/bot/msg/notifystart',
  notifyStop: 'ilink/bot/msg/notifystop',
  getUpdates: 'ilink/bot/getupdates',
} as const

/**
 * The iLink request face of one bot: endpoint methods over one injected
 * transport and one base URL. One instance per bot; the token and base URL
 * come from the adapter configuration.
 */
export class WeixinApi {
  private readonly http: WeixinHttp
  private readonly options: {
    /** iLink base URL (trailing slash). */
    baseUrl: string
    /** bot_token of the binding. */
    token: string
    /** `base_info.bot_agent` value. */
    botAgent: string
  }

  constructor(http: WeixinHttp, options: {
    /** iLink base URL (trailing slash). */
    baseUrl: string
    /** bot_token of the binding. */
    token: string
    /** `base_info.bot_agent` value. */
    botAgent: string
  }) {
    this.http = http
    this.options = options
  }

  /**
   * Run one request through the shared pipeline: timeout, headers, JSON
   * decoding, transport classification and business-code rejection.
   * @param endpoint - the endpoint path relative to the base URL.
   * @param body - the JSON body; absent sends no body.
   * @param timeoutMs - the request timeout (this module's own timer).
   * @param signal - cancellation handed in by the caller.
   * @returns the decoded answer body.
   * @throws {WeixinApiError} `timeout`, `network-error`, `http-error`, `invalid-response` or `rejected`.
   * @throws the caller's abort reason when the handed-in signal aborted.
   */
  private async request(endpoint: string, body: WeixinBody | undefined, timeoutMs: number, signal?: AbortSignal): Promise<WeixinBody> {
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
        throw new WeixinApiError('http-error', `weixin: ${endpoint} answered HTTP ${response.status}`, { status: response.status })
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(await response.text())
      } catch (cause: unknown) {
        throw new WeixinApiError('invalid-response', `weixin: ${endpoint} answered a non-JSON body`, { cause })
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new WeixinApiError('invalid-response', `weixin: ${endpoint} answered a non-object body`)
      }
      return parsed as WeixinBody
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
   * `POST ilink/bot/msg/notifystart`: the startup notice. `-14` classifies as `stale-token`.
   * @param signal - cancellation.
   * @throws {WeixinApiError} `stale-token` on `-14`, `rejected` on any other business code.
   */
  async notifyStart(signal?: AbortSignal): Promise<void> {
    const body = await this.request(ENDPOINTS.notifyStart, { base_info: baseInfo(this.options.botAgent) }, WEIXIN_SHORT_TIMEOUT_MS, signal)
    const code = rejectedCode(body, ['errcode', 'ret'])
    if (code === undefined) return
    throw code === '-14'
      ? new WeixinApiError('stale-token', `weixin: ${ENDPOINTS.notifyStart} answered -14`, { providerCode: code })
      : new WeixinApiError('rejected', `weixin: ${ENDPOINTS.notifyStart} answered ${code}`, { providerCode: code })
  }

  /**
   * `POST ilink/bot/msg/notifystop`: the shutdown notice. A failure is the
   * caller's warning only — the platform resumes delivering without it.
   * @param signal - cancellation.
   * @throws {WeixinApiError} on any transport or business failure.
   */
  async notifyStop(signal?: AbortSignal): Promise<void> {
    const body = await this.request(ENDPOINTS.notifyStop, { base_info: baseInfo(this.options.botAgent) }, WEIXIN_SHORT_TIMEOUT_MS, signal)
    const code = rejectedCode(body, ['errcode', 'ret'])
    if (code === undefined) return
    throw new WeixinApiError('rejected', `weixin: ${ENDPOINTS.notifyStop} answered ${code}`, { providerCode: code })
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
        WEIXIN_LONG_POLL_TIMEOUT_MS,
        signal,
      )
    } catch (error: unknown) {
      if (error instanceof WeixinApiError && error.code === 'timeout') {
        return { msgs: [], cursor }
      }
      throw error
    }
    const code = rejectedCode(body, ['ret'])
    if (code !== undefined) {
      throw code === '-14'
        ? new WeixinApiError('stale-token', `weixin: ${ENDPOINTS.getUpdates} answered -14`, { providerCode: code })
        : new WeixinApiError('rejected', `weixin: ${ENDPOINTS.getUpdates} answered ${code}`, { providerCode: code })
    }
    const msgs = Array.isArray(body.msgs)
      ? body.msgs.filter((entry): entry is WeixinBody => typeof entry === 'object' && entry !== null && !Array.isArray(entry))
      : []
    return { msgs, cursor: typeof body.get_updates_buf === 'string' ? body.get_updates_buf : cursor }
  }
}
