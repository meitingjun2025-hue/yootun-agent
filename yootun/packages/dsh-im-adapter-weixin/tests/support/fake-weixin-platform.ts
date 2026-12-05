/**
 * 进程内假微信平台（设计规格 5.12）：经 `http/fetch` 瀑布钩子接管适配器发出的
 * 请求，按端点分发；解析并记录每条请求的方法、路径、查询与体。覆盖连接启动三
 * 端点（notifystart / notifystop / getupdates）与文本发送（sendmessage，记录
 * `msg.to_user_id` / `client_id` / `item_list` / `context_token`）。`failNext`
 * 让下一次请求按指定形态失败（`network-error` / `timeout`（挂起到适配器自己的
 * 超时中止）/ HTTP 状态 / 业务码，可指定端点）；`expireToken` 让后续鉴权请求
 * 统一返回 `-14`；`close` 模拟断网。游标语义确定：每个非空批得到一个新游标，
 * 以旧游标（非最新）重拉时重放同一批——「未完成不推进游标 → 重拉重放」的确定
 * 重放，供游标推进与毒消息用例使用。上传、CDN 与 typing 的分发随工单 M2 补齐。
 * @module
 */
import type { Context } from '@deepseek-ai/cordis'
import { WEIXIN_DEFAULT_BASE_URL } from '../../src/config.ts'

/** One recorded request the adapter sent to the fake platform. */
export interface FakeWeixinRequest {
  /** HTTP method. */
  method: string
  /** URL pathname (the endpoint path). */
  path: string
  /** Query parameters. */
  query: URLSearchParams
  /** Request headers (lowercased names, as `Headers` reports them). */
  headers: Record<string, string>
  /** The parsed JSON body; `undefined` when the request carried no body. */
  body: Record<string, unknown> | undefined
}

/** One text message the adapter sent through `ilink/bot/sendmessage` (the `msg` section of the body). */
export interface FakeWeixinSend {
  toUserId: unknown
  clientId: unknown
  itemList: unknown
  contextToken: unknown
  /** The whole `msg` section, for assertions beyond the four named fields. */
  raw: Record<string, unknown>
}

/** Counters of the notices the adapter sent (derived observability). */
export interface FakeWeixinNoticeCounts {
  notifyStart: number
  notifyStop: number
}

/** One scripted failure of the next matching request. */
export type FakeWeixinFailure =
  | { endpoint?: string; kind: 'network-error' }
  | { endpoint?: string; kind: 'timeout' }
  | { endpoint?: string; kind: 'http'; status: number }
  | { endpoint?: string; kind: 'business'; code: number | string; field?: 'ret' | 'errcode'; message?: string }

/**
 * The in-process fake platform. One instance per test; `install` rides the
 * context's `http/fetch` waterfall, so every `ctx.http` call the adapter makes
 * lands here instead of the network.
 */
export class FakeWeixinPlatform {
  /** Every request the adapter sent, in order. */
  readonly requests: FakeWeixinRequest[] = []

  /** Every `getupdates` answer the fake produced, with its cursor and message ids (test observability). */
  readonly batches: { cursor: string; messageIds: string[] }[] = []

  /** Every text message the adapter sent, in order. */
  readonly sends: FakeWeixinSend[] = []

  /** Messages waiting for the next `getupdates` batch. */
  private readonly queue: Record<string, unknown>[] = []

  /** Scripted failures, consumed in order (a failure whose endpoint does not match stays queued). */
  private readonly failures: FakeWeixinFailure[] = []

  /** Set by `expireToken`: every authenticated request answers `-14`. */
  private tokenExpired = false

  /** Resolvers of in-flight long polls; `push` releases them. */
  private readonly waiters = new Set<() => void>()

  /** How long an empty long poll hangs before answering an empty batch (a stand-in for the platform's 35 s). */
  pollHangMs = 250

  /** The cursor of the newest batch the fake handed out. */
  private latestCursor = ''

  /** The batch each cursor maps to; a re-pull with a stale cursor replays it. */
  private lastBatch: { fromCursor: string; msgs: Record<string, unknown>[]; toCursor: string } | undefined = undefined

  /** Monotonic cursor counter. */
  private cursorSeq = 0

  /**
   * Install the transport hook on one context. Requests to any other origin
   * fall through to `next()`.
   * @param ctx - the test context the adapter mounts on.
   */
  install(ctx: Context): void {
    ctx.on('http/fetch', async (url, init, _config, next) => {
      if (url.origin !== new URL(WEIXIN_DEFAULT_BASE_URL).origin) return await next()
      return await this.dispatch(url, init.method, init.headers, init.body, init.signal ?? undefined)
    })
  }

  /**
   * Queue one inbound message for the next `getupdates` batch; an in-flight
   * long poll answers immediately (the platform pushes as soon as a message
   * arrives).
   * @param message - one iLink message object, shaped as the wire carries it.
   */
  push(message: Record<string, unknown>): void {
    this.queue.push(message)
    for (const release of [...this.waiters]) release()
    this.waiters.clear()
  }

  /**
   * Script one failure for the next matching request (endpoint prefix match;
   * absent matches any). A `timeout` hangs until the adapter's own timeout
   * aborts the request signal, which is how the adapter's timeout tier is
   * exercised without waiting the real 10 s / 35 s.
   * @param failure - the failure to answer the next matching request with.
   */
  failNext(failure: FakeWeixinFailure): void {
    this.failures.push(failure)
  }

  /** Make every subsequent authenticated request answer the `-14` business code. */
  expireToken(): void {
    this.tokenExpired = true
  }

  /** Drop the queued messages and release the in-flight long polls (a network-loss stand-in). */
  close(): void {
    this.queue.length = 0
    for (const release of [...this.waiters]) release()
    this.waiters.clear()
  }

  /** The recorded count of each notice (test assertions read `requests` directly for bodies). */
  get notices(): FakeWeixinNoticeCounts {
    return {
      notifyStart: this.requests.filter(request => request.path === '/ilink/bot/msg/notifystart').length,
      notifyStop: this.requests.filter(request => request.path === '/ilink/bot/msg/notifystop').length,
    }
  }

  /**
   * Dispatch one request by endpoint path. An empty `getupdates` hangs for the
   * poll budget first (the platform's long poll), so the adapter's loop paces
   * itself the way it does against the real service; aborting the request's
   * signal ends the hang immediately. A `getupdates` re-pull with a stale
   * cursor replays the batch that cursor produced.
   * @param url - the request URL.
   * @param method - the request method.
   * @param headersInit - the request headers (whatever the transport init carried).
   * @param bodyInit - the request body (a JSON string, or another body form the fake does not read).
   * @param signal - the request's cancellation signal.
   * @returns the answer.
   * @throws a plain network error for a scripted `network-error`, or the signal's abort reason.
   */
  private async dispatch(url: URL, method: string | undefined, headersInit: unknown, bodyInit: unknown, signal: AbortSignal | undefined): Promise<Response> {
    const headers: Record<string, string> = {}
    for (const [name, value] of new Headers(headersInit as HeadersInit).entries()) headers[name] = value
    const body = jsonBodyOf(bodyInit)
    this.requests.push({ method: method ?? 'GET', path: url.pathname, query: url.searchParams, headers, body })
    const failure = this.takeFailure(url.pathname)
    if (failure !== undefined) return await this.failure(failure, signal)
    switch (url.pathname) {
      case '/ilink/bot/msg/notifystart':
        return this.json(this.tokenExpired ? { errcode: -14 } : { errcode: 0 })
      case '/ilink/bot/msg/notifystop':
        return this.json({ errcode: 0 })
      case '/ilink/bot/getupdates': {
        if (this.tokenExpired) return this.json({ ret: -14, msgs: [], get_updates_buf: '' })
        // 游标重放：适配器以非最新游标重拉（「未完成不推进游标」的重拉路径），
        // 确定地重放该游标产生的同一批消息。
        if (cursorOf(body) !== this.latestCursor && this.lastBatch !== undefined && this.lastBatch.fromCursor === cursorOf(body)) {
          const replayed = this.lastBatch.msgs
          const cursor = this.nextCursor()
          this.batches.push({ cursor, messageIds: replayed.map(message => messageIdOf(message)) })
          return this.json({ ret: 0, msgs: replayed, get_updates_buf: cursor })
        }
        if (this.queue.length === 0) await this.hang(signal)
        const msgs = this.queue.splice(0)
        const fromCursor = cursorOf(body)
        const cursor = this.nextCursor()
        this.lastBatch = { fromCursor, msgs, toCursor: cursor }
        this.latestCursor = cursor
        this.batches.push({ cursor, messageIds: msgs.map(message => messageIdOf(message)) })
        return this.json({ ret: 0, msgs, get_updates_buf: cursor })
      }
      case '/ilink/bot/sendmessage': {
        const msg = typeof body?.msg === 'object' && body.msg !== null ? body.msg as Record<string, unknown> : {}
        this.sends.push({
          toUserId: msg.to_user_id,
          clientId: msg.client_id,
          itemList: msg.item_list,
          contextToken: msg.context_token,
          raw: msg,
        })
        return this.json({ ret: 0 })
      }
      default:
        return this.json({ errcode: -1, errmsg: `fake platform has no handler for ${url.pathname}` }, 404)
    }
  }

  /** Take the first scripted failure whose endpoint matches (or that names none). */
  private takeFailure(path: string): FakeWeixinFailure | undefined {
    for (let index = 0; index < this.failures.length; index += 1) {
      const failure = this.failures[index]
      if (failure === undefined) continue
      if (failure.endpoint !== undefined && !path.endsWith(failure.endpoint)) continue
      this.failures.splice(index, 1)
      return failure
    }
    return undefined
  }

  /** Answer one scripted failure; a `timeout` hangs until the adapter aborts. */
  private async failure(failure: FakeWeixinFailure, signal: AbortSignal | undefined): Promise<Response> {
    switch (failure.kind) {
      case 'network-error':
        throw new Error('fake platform: the connection dropped before a response')
      case 'timeout': {
        await new Promise<void>((_resolve, reject) => {
          const onAbort = (): void => {
            signal?.removeEventListener('abort', onAbort)
            reject(signal?.reason ?? new DOMException('the request was aborted', 'AbortError'))
          }
          if (signal?.aborted) return onAbort()
          signal?.addEventListener('abort', onAbort, { once: true })
        })
        return this.json({})
      }
      case 'http':
        return this.json({}, failure.status)
      case 'business':
        return this.json({
          [failure.field ?? 'ret']: failure.code,
          ...(failure.message === undefined ? {} : { errmsg: failure.message }),
        })
    }
  }

  /** A fresh deterministic cursor value. */
  private nextCursor(): string {
    this.cursorSeq += 1
    return `cursor-${this.cursorSeq}`
  }

  /**
   * Wait until a message is pushed or the hang budget runs out, then answer
   * with whatever the queue holds (possibly empty). An aborted signal ends the
   * wait immediately with the abort reason.
   * @param signal - the request's cancellation signal.
   */
  private hang(signal: AbortSignal | undefined): Promise<void> {
    if (this.queue.length > 0) return Promise.resolve()
    return new Promise<void>((resolve, reject) => {
      const release = (): void => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        this.waiters.delete(release)
        resolve()
      }
      const onAbort = (): void => {
        clearTimeout(timer)
        this.waiters.delete(release)
        reject(signal?.reason ?? new DOMException('the long poll was aborted', 'AbortError'))
      }
      const timer = setTimeout(release, this.pollHangMs)
      if (signal?.aborted) return onAbort()
      signal?.addEventListener('abort', onAbort, { once: true })
      this.waiters.add(release)
    })
  }

  /** One JSON answer of the fake platform. */
  private json(payload: Record<string, unknown>, status = 200): Response {
    return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } })
  }
}

/** The `get_updates_buf` cursor of a recorded `getupdates` body. */
function cursorOf(body: Record<string, unknown> | undefined): string {
  return typeof body?.get_updates_buf === 'string' ? body.get_updates_buf : ''
}

/** The message id a batch entry answers with (`message_id`, else `client_id`, else empty). */
function messageIdOf(message: Record<string, unknown>): string {
  const id = typeof message.message_id === 'string' && message.message_id !== '' ? message.message_id
    : typeof message.client_id === 'string' ? message.client_id : ''
  return id
}

/** Parse one request body as a JSON object; absent or malformed bodies answer `undefined`. */
function jsonBodyOf(body: unknown): Record<string, unknown> | undefined {
  if (typeof body !== 'string' || body === '') return undefined
  try {
    const parsed: unknown = JSON.parse(body)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
    return parsed as Record<string, unknown>
  } catch {
    return undefined
  }
}
