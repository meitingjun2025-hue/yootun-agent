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
 * 媒体最终发送（`sendMessageWithMedia`）不重试——结果不确定的失败由 `classify()`
 * 归为 `published: 'unknown'`（core 既有口径：`PlatformError.published`，对应
 * dsh-im 参考实现的 `artifact-delivery-uncertain`）。CDN 上传（`uploadCdn`）与
 * CDN 下载（`downloadMedia`）不走 `request()`：它们的响应不是 JSON——上传的关
 * 键产物在响应头 `x-encrypted-param`、下载响应体是二进制密文——且上传要求流
 * 式分片加密的请求体、预置 `content-length`、`redirect: 'error'`、空闲超时与
 * 仅对 5xx / 网络错误的有限重试，JSON 管线不适用；两者保留地址校验、超时与
 * 传输错误归类。
 * @module @yootun/cordis-plugin-im-adapter-weixin/api
 */
import { createCipheriv, randomBytes } from 'node:crypto'
import { Readable } from 'node:stream'
import { PlatformError } from '@deepseek-ai/cordis-plugin-im-core'
import {
  aesEcbPaddedSize, normalizeWeixinBaseUrl,
  WEIXIN_CDN_BASE_URL, WEIXIN_CDN_HOST, WEIXIN_CLIENT_VERSION, WEIXIN_LONG_POLL_TIMEOUT_MS,
  WEIXIN_ORDINARY_TIMEOUT_MS, WEIXIN_PROTOCOL_VERSION, WEIXIN_SHORT_TIMEOUT_MS, WEIXIN_UPLOAD_CHUNK_BYTES,
} from './config.ts'
import { WeixinApiError } from './errors.ts'

/**
 * The transport the API talks through: `ctx.http`'s callable form. It answers
 * the raw `Response` without status validation; this module owns the request
 * timeout (its own abort timer), so the transport only needs method, headers,
 * body and cancellation. The CDN upload streams an encrypted body
 * (`ReadableStream`) and pins `redirect: 'error'`; both pass straight through
 * to `ctx.http`.
 */
export interface WeixinHttp {
  (url: string, config: {
    method?: string
    headers?: Record<string, string>
    data?: string | Uint8Array | ReadableStream<Uint8Array>
    redirect?: RequestRedirect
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

/** The iLink endpoints this adapter talks to. */
const ENDPOINTS = {
  notifyStart: 'ilink/bot/msg/notifystart',
  notifyStop: 'ilink/bot/msg/notifystop',
  getUpdates: 'ilink/bot/getupdates',
  sendMessage: 'ilink/bot/sendmessage',
  getUploadUrl: 'ilink/bot/getuploadurl',
  getConfig: 'ilink/bot/getconfig',
  sendTyping: 'ilink/bot/sendtyping',
} as const

/** Default timeout of an outbound `sendmessage` request (design spec §4.1: ordinary requests). */
const SEND_TIMEOUT_MS = 15_000

/**
 * The `upload_full_url` / `upload_param` address the platform hands out must
 * point at the fixed CDN upload endpoint (design spec §4.5): https, the CDN
 * host, no port other than 443, no user credentials, and exactly the
 * `/c2c/upload` path. A refusal never falls back to another address; a
 * fragment is cleared (dsh-im practice) so the POST target stays clean.
 * @param value - the address to inspect.
 * @returns the URL object of the trusted address, fragment removed.
 * @throws WeixinApiError `invalid-response` when the address violates a rule.
 */
function trustedCdnUploadUrl(value: string): URL {
  let url: URL
  try {
    url = new URL(value)
  } catch (cause: unknown) {
    throw new WeixinApiError('invalid-response', 'weixin getuploadurl answered an unparsable upload address', { cause })
  }
  if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== WEIXIN_CDN_HOST
    || (url.port !== '' && url.port !== '443') || url.pathname !== '/c2c/upload'
    || url.username !== '' || url.password !== '') {
    throw new WeixinApiError('invalid-response', `weixin getuploadurl answered an untrusted upload address: ${value}`)
  }
  url.hash = ''
  return url
}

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
      pollTimeoutMs: options.pollTimeoutMs ?? WEIXIN_LONG_POLL_TIMEOUT_MS,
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

  /**
   * `POST ilink/bot/getuploadurl`: step one of the three-step media upload
   * (design spec §4.5). The answer's `upload_full_url` must be the fixed CDN
   * upload endpoint; the `upload_param` form is self-assembled onto that same
   * endpoint with `encrypted_query_param` and the `filekey`, and both pass the
   * same trust rules — a refused address never falls back.
   * @param options - the recipient, the fresh random `filekey` (16-byte hex),
   *   the fresh random AES key (16-byte hex), the media type (image 1, file 3),
   *   and the raw byte count plus its MD5.
   * @param signal - cancellation.
   * @returns the trusted CDN upload URL to POST the ciphertext to.
   * @throws {WeixinApiError} transport or business failures through `request()`;
   *   `invalid-response` for a missing or untrusted address.
   */
  async getUploadUrl(options: {
    toUserId: string
    fileKey: string
    aesKeyHex: string
    mediaType: 1 | 3
    rawSize: number
    rawMd5: string
  }, signal?: AbortSignal): Promise<URL> {
    const body = await this.request(
      ENDPOINTS.getUploadUrl,
      {
        filekey: options.fileKey,
        media_type: options.mediaType,
        to_user_id: options.toUserId,
        rawsize: options.rawSize,
        rawfilemd5: options.rawMd5,
        filesize: aesEcbPaddedSize(options.rawSize),
        no_need_thumb: true,
        aeskey: options.aesKeyHex,
        base_info: baseInfo(this.options.botAgent),
      },
      // 普通请求档（15 秒）：设计规格 4.1 的 10 秒短档清单不含 getuploadurl。
      WEIXIN_ORDINARY_TIMEOUT_MS,
      signal,
    )
    const fullUrl = typeof body.upload_full_url === 'string' && body.upload_full_url !== '' ? body.upload_full_url : undefined
    if (fullUrl !== undefined) return trustedCdnUploadUrl(fullUrl)
    const uploadParam = typeof body.upload_param === 'string' && body.upload_param !== '' ? body.upload_param : undefined
    if (uploadParam === undefined) {
      throw new WeixinApiError('invalid-response', 'weixin getuploadurl answered neither upload_full_url nor upload_param')
    }
    const assembled = new URL(`${WEIXIN_CDN_BASE_URL}/upload`)
    assembled.searchParams.set('encrypted_query_param', uploadParam)
    assembled.searchParams.set('filekey', options.fileKey)
    return trustedCdnUploadUrl(assembled.toString())
  }

  /**
   * `POST ilink/bot/sendmessage`: the final step of a media send (design spec
   * §5.7). It is never retried — `timeout`, `network-error` and a 5xx may all
   * have delivered the message, and iLink does not deduplicate; a failure is
   * reported with its publication fact (`published: 'unknown'` through
   * `classify()`, the `artifact-delivery-uncertain` stance of the reference
   * implementation) instead of a blind resend. The transport and business
   * checks run through `request()` like every JSON endpoint.
   * @param options - the recipient, the client id, the exact `item_list` and
   *   the reply-context token.
   * @param signal - cancellation.
   * @returns the decoded answer body.
   * @throws {WeixinApiError} transport or business failures; never retried here.
   */
  async sendMessageWithMedia(options: {
    toUserId: string
    clientId: string
    itemList: WeixinBody[]
    contextToken?: string
  }, signal?: AbortSignal): Promise<WeixinBody> {
    return await this.request(
      ENDPOINTS.sendMessage,
      {
        msg: {
          from_user_id: '',
          to_user_id: options.toUserId,
          client_id: options.clientId,
          message_type: 2,
          message_state: 2,
          item_list: options.itemList,
          ...(options.contextToken === undefined ? {} : { context_token: options.contextToken }),
        },
        base_info: baseInfo(this.options.botAgent),
      },
      this.options.sendTimeoutMs,
      signal,
    )
  }

  /**
   * `POST ilink/bot/getconfig`: one typing ticket (design spec §4.6). The
   * short timeout tier applies (design spec §4.1); the business check runs
   * through `request()`.
   * @param options - the recipient and that user's most recent context token.
   * @param signal - cancellation.
   * @returns the non-empty `typing_ticket`.
   * @throws {WeixinApiError} transport or business failures; `invalid-response`
   *   when the answer carries no ticket.
   */
  async getTypingTicket(options: { toUserId: string; contextToken?: string }, signal?: AbortSignal): Promise<string> {
    const body = await this.request(
      ENDPOINTS.getConfig,
      {
        ilink_user_id: options.toUserId,
        ...(options.contextToken === undefined ? {} : { context_token: options.contextToken }),
        base_info: baseInfo(this.options.botAgent),
      },
      WEIXIN_SHORT_TIMEOUT_MS,
      signal,
    )
    const ticket = body.typing_ticket
    if (typeof ticket !== 'string' || ticket === '') {
      throw new WeixinApiError('invalid-response', 'weixin getconfig answered without a typing_ticket')
    }
    return ticket
  }

  /**
   * `POST ilink/bot/sendtyping`: one input-status frame (design spec §4.6,
   * `status` 1 = start, 2 = stop). The short timeout tier applies; the business
   * check runs through `request()`, so a refused ticket (or a refused status)
   * surfaces as a `rejected` error and the caller drops the ticket.
   * @param options - the recipient, the ticket and the status.
   * @param signal - cancellation.
   * @throws {WeixinApiError} transport or business failures.
   */
  async sendTyping(options: { toUserId: string; typingTicket: string; status: 1 | 2 }, signal?: AbortSignal): Promise<void> {
    await this.request(
      ENDPOINTS.sendTyping,
      {
        ilink_user_id: options.toUserId,
        typing_ticket: options.typingTicket,
        status: options.status,
        base_info: baseInfo(this.options.botAgent),
      },
      WEIXIN_SHORT_TIMEOUT_MS,
      signal,
    )
  }

  /**
   * `POST <CDN>/c2c/upload`: step two of the media upload. This is *not* a
   * JSON endpoint, so it does not go through `request()`: the request body is
   * the AES-128-ECB ciphertext streamed in 64 KiB chunks, `content-length` is
   * pinned to the padded size, redirects are refused, and the answer's only
   * payload is the `x-encrypted-param` response header (the download
   * parameter). An idle timeout aborts an upload that stops making progress;
   * only a 5xx and a transport failure retry, up to `retries` attempts — a 4xx
   * is a definite refusal.
   * @param options - the trusted upload URL, the plaintext bytes, the 16-byte
   *   AES key, the idle timeout, the retry budget and cancellation.
   * @returns the download parameter of the stored ciphertext.
   * @throws {WeixinApiError} `http-error` (status carried), `timeout` (idle),
   *   `invalid-response` (missing header) or `network-error` after the retries
   *   are exhausted; the caller's abort reason passes through.
   */
  async uploadCdn(options: {
    url: string | URL
    bytes: Uint8Array
    aesKey: Buffer
    idleTimeoutMs: number
    retries: number
    signal?: AbortSignal
  }): Promise<string> {
    const signal = options.signal
    const paddedSize = aesEcbPaddedSize(options.bytes.byteLength)
    const url = options.url instanceof URL ? options.url : new URL(options.url)
    let lastError: unknown = undefined
    for (let attempt = 1; attempt <= options.retries; attempt += 1) {
      signal?.throwIfAborted()
      const idle = new AbortController()
      const uploadSignal = signal === undefined ? idle.signal : AbortSignal.any([signal, idle.signal])
      let timer: NodeJS.Timeout | undefined = undefined
      // 每加密一片重置空闲定时器：超时中止的是「停止进展」的上传，不是慢而稳定的传输。
      const progress = (): void => {
        clearTimeout(timer)
        timer = setTimeout(() => {
          idle.abort(new WeixinApiError('timeout',
            `weixin: the CDN upload stalled for more than ${options.idleTimeoutMs} ms`))
        }, options.idleTimeoutMs)
      }
      const chunks = encryptWeixinUploadChunks(options.bytes, options.aesKey, uploadSignal, progress)
      const body = Readable.toWeb(Readable.from(chunks)) as ReadableStream<Uint8Array>
      let response: Response | undefined = undefined
      progress()
      try {
        response = await this.http(url.toString(), {
          method: 'POST',
          headers: { 'content-type': 'application/octet-stream', 'content-length': String(paddedSize) },
          data: body,
          redirect: 'error',
          signal: uploadSignal,
        })
        uploadSignal.throwIfAborted()
        if (response.status !== 200) {
          throw new WeixinApiError('http-error', `weixin c2c/upload answered HTTP ${response.status}`, { status: response.status })
        }
        const downloadParam = response.headers.get('x-encrypted-param')
        if (downloadParam === null || downloadParam === '') {
          throw new WeixinApiError('invalid-response', 'weixin c2c/upload answered without the x-encrypted-param header')
        }
        return downloadParam
      } catch (error: unknown) {
        if (signal?.aborted) throw signal.reason
        if (idle.signal.aborted) error = idle.signal.reason
        // 4xx 是确定性拒绝、缺头部是确定性失败：不重试。空闲超时（无状态码的
        // `timeout`）、5xx 与传输失败进入下一轮——重传 CDN 是幂等的覆盖写，不是
        // 消息投递（设计规格 4.5 的网络错误含空闲超时；dsh-im 参考实现同口径）。
        const retryable = !(error instanceof WeixinApiError)
          || error.code === 'timeout'
          || (error.code === 'http-error' && (error.status ?? 0) >= 500)
        if (!retryable) throw error
        lastError = error
      } finally {
        clearTimeout(timer)
        // 中断后关闭请求体流与响应体：生成器与底层 socket 不悬挂。
        try {
          await body.cancel()
        } catch (_cancelFailed) {
          // 请求体已在失败中被丢弃：无状态可清理。
        }
        response?.body?.cancel().catch((_cancelFailed: unknown) => {})
      }
    }
    if (lastError instanceof WeixinApiError) throw lastError
    throw new WeixinApiError('network-error', 'weixin c2c/upload failed',
      { cause: lastError instanceof Error ? lastError : undefined })
  }

  /**
   * `GET <CDN>/c2c/download?...`: one inbound media ciphertext. This is *not*
   * a JSON endpoint, so it does not go through `request()`: the response body
   * is binary and must be read under a byte cap, redirects are refused, and
   * the address is re-checked against the fixed CDN host before the request.
   * @param options - the download address (checked), the byte cap and
   *   cancellation.
   * @returns the ciphertext bytes.
   * @throws {WeixinApiError} `invalid-response` for an untrusted address,
   *   `http-error` for a non-200 answer, `network-error` for a transport
   *   failure; a body past the cap raises `PlatformError('limit')`.
   */
  async downloadMedia(options: { url: string; maxBytes: number; signal?: AbortSignal }): Promise<Uint8Array> {
    const signal = options.signal
    let url: URL
    try {
      url = new URL(options.url)
    } catch (cause: unknown) {
      throw new WeixinApiError('invalid-response', `weixin: the media download address is unparsable: ${options.url}`, { cause })
    }
    if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== WEIXIN_CDN_HOST
      || (url.port !== '' && url.port !== '443') || url.username !== '' || url.password !== ''
      || !url.pathname.startsWith('/c2c/')) {
      throw new WeixinApiError('invalid-response', `weixin: the media download address is outside the CDN host: ${options.url}`)
    }
    const response = await this.http(url.toString(), {
      method: 'GET',
      redirect: 'error',
      ...(signal === undefined ? {} : { signal }),
    }).catch((error: unknown) => {
      throw error instanceof WeixinApiError ? error : new WeixinApiError('network-error',
        'weixin c2c/download failed', { cause: error instanceof Error ? error : undefined })
    })
    if (!response.ok) {
      void response.body?.cancel().catch((_cancelFailed: unknown) => {})
      throw new WeixinApiError('http-error', `weixin c2c/download answered HTTP ${response.status}`, { status: response.status })
    }
    const reader = response.body?.getReader()
    if (reader === undefined) {
      throw new WeixinApiError('invalid-response', 'weixin c2c/download answered without a body')
    }
    const chunks: Uint8Array[] = []
    let total = 0
    try {
      for (;;) {
        const chunk = await reader.read()
        if (chunk.done) break
        total += chunk.value.byteLength
        if (total > options.maxBytes) {
          throw new PlatformError('limit', `weixin: the media download passed the ${options.maxBytes}-byte inbound cap`, {
            published: 'no',
          })
        }
        chunks.push(chunk.value)
      }
    } catch (error: unknown) {
      void reader.cancel(error).catch((_cancelFailed: unknown) => {})
      throw error
    }
    const data = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      data.set(chunk, offset)
      offset += chunk.byteLength
    }
    return data
  }
}

/**
 * The AES-128-ECB ciphertext of `bytes` as a chunk generator (design spec
 * §4.5): 64 KiB plaintext slices are encrypted one at a time so a large file
 * never materializes a second full-size ciphertext copy in memory, and the
 * final block is flushed by `cipher.final()`. Exported for the upload tests
 * that assert the chunk shape.
 * @param bytes - the plaintext.
 * @param aesKey - the 16-byte key.
 * @param signal - cancellation checked between chunks.
 * @param onProgress - called once per chunk, before it is yielded.
 * @returns the ciphertext chunks in upload order.
 */
export async function* encryptWeixinUploadChunks(
  bytes: Uint8Array,
  aesKey: Buffer,
  signal: AbortSignal,
  onProgress: () => void,
): AsyncGenerator<Uint8Array> {
  const cipher = createCipheriv('aes-128-ecb', aesKey, null)
  for (let offset = 0; offset < bytes.byteLength; offset += WEIXIN_UPLOAD_CHUNK_BYTES) {
    signal.throwIfAborted()
    const chunk = cipher.update(bytes.subarray(offset, Math.min(offset + WEIXIN_UPLOAD_CHUNK_BYTES, bytes.byteLength)))
    onProgress()
    if (chunk.byteLength > 0) yield new Uint8Array(chunk)
  }
  signal.throwIfAborted()
  onProgress()
  yield new Uint8Array(cipher.final())
}
