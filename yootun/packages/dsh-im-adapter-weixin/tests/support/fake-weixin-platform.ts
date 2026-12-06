/**
 * 进程内假微信平台（设计规格 5.12）：经 `http/fetch` 瀑布钩子接管适配器发出的
 * 请求，按端点分发；解析并记录每条请求的方法、路径、查询与体。覆盖连接启动三
 * 端点（notifystart / notifystop / getupdates）、文本与媒体发送（sendmessage，
 * 记录 `msg.to_user_id` / `client_id` / `item_list` / `context_token`）、取上
 * 传地址（getuploadurl）、CDN 上传与下载（二进制密文——上传按 `getuploadurl`
 * 请求体记录的 aeskey 做真实 AES-128-ECB 解密，校验密文确实能还原，MD5 与
 * 原始 md5 一致才回 200 并签发下载参数；下载按参数返回登记的密文）、取票据
 * （getconfig）与发输入状态（sendtyping）。`failNext` 让下一次请求按指定形
 * 态失败（`network-error` / `timeout`（挂起到适配器自己的超时中止）/ HTTP 状
 * 态 / 业务码，可指定端点）；`expireToken` 让后续鉴权请求统一返回 `-14`；
 * `close` 模拟断网。多 bot 用例共用一个实例：`getupdates` 与消息队列按鉴权
 * token 分桶（`push` 可带 token 指定 bot；不带 token 进共享默认桶，bot 取完
 * 自己桶后接续取它——单 bot 用例不受影响），`stageBatch` 为重启恢复用例预置
 * 某游标的重放批。游标语义确定：每个非空批得到一个新游标，以旧游标（非最
 * 新）重拉时重放同一批——「未完成不推进游标 → 重拉重放」的确定重放，供游标
 * 推进与毒消息用例使用。
 * @module
 */
import { createDecipheriv, createHash } from 'node:crypto'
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

/** One completed CDN upload the fake received and verified by real decryption. */
export interface FakeWeixinUpload {
  /** The `filekey` the upload address carried (or the upload URL query). */
  fileKey: string
  /** The AES key the `getuploadurl` body carried (32 hex chars). */
  aesKeyHex: string
  /** The plaintext MD5 the `getuploadurl` body declared. */
  rawMd5: string
  /** The raw byte count the `getuploadurl` body declared. */
  rawSize: number
  /** The `content-length` header the upload pinned. */
  contentLength: number
  /** The ciphertext byte count actually read off the wire. */
  ciphertextBytes: number
  /** The MD5 of the decrypted plaintext — equal to `rawMd5` when the ciphertext really decrypts. */
  decryptedMd5: string
  /** The download parameter the fake signed for this upload. */
  downloadParam: string
}

/** One input-status frame the adapter sent through `ilink/bot/sendtyping`. */
export interface FakeWeixinTypingFrame {
  userId: unknown
  ticket: unknown
  status: unknown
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
  /** Cap on unconsumed scripted failures (see {@linkcode failNext}). */
  static readonly MAX_PENDING_FAILURES = 8

  /** Every request the adapter sent, in order. */
  readonly requests: FakeWeixinRequest[] = []

  /** Every `getupdates` answer the fake produced, with its cursor and message ids (test observability). */
  readonly batches: { cursor: string; messageIds: string[] }[] = []

  /** Every message the adapter sent (text or media), in order. */
  readonly sends: FakeWeixinSend[] = []

  /** Every CDN upload the fake received, verified by real decryption, in order. */
  readonly uploads: FakeWeixinUpload[] = []

  /** Every input-status frame the adapter sent, in order. */
  readonly typingFrames: FakeWeixinTypingFrame[] = []

  /** Messages waiting for the next `getupdates` batch, per bot (bucketed by the bearer token; `push` without a token queues to the shared default bucket every bot drains after its own). */
  private readonly queues = new Map<string, Record<string, unknown>[]>()

  /** Scripted failures, consumed in order (a failure whose endpoint does not match stays queued). */
  private readonly failures: FakeWeixinFailure[] = []

  /** Set by `expireToken`: every authenticated request answers `-14`. */
  private tokenExpired = false

  /** Resolvers of in-flight long polls per bot bucket; `push` releases its bucket (the default bucket wakes everyone). */
  private readonly waiters = new Map<string, Set<() => void>>()

  /** How long an empty long poll hangs before answering an empty batch (a stand-in for the platform's 35 s). */
  pollHangMs = 250

  /** The cursor of the newest batch the fake handed out, per bot bucket. */
  private readonly latestCursors = new Map<string, string>()

  /** The batch each cursor maps to, per bot bucket; a re-pull with a stale cursor replays it. */
  private readonly lastBatches = new Map<string, { fromCursor: string; msgs: Record<string, unknown>[]; toCursor: string }>()

  /** Long polls currently in flight (entered `getupdates`, answer not yet returned; test observability). */
  private longPollsNow = 0

  /** The long polls currently in flight (test observability). */
  get longPollsInFlight(): number {
    return this.longPollsNow
  }

  /** The highest in-flight long-poll count this fake has seen (test observability). */
  maxLongPollsInFlight = 0

  /** Monotonic cursor counter. */
  private cursorSeq = 0

  /** The `getuploadurl` body of the most recent address request (the CDN upload verifies against it). */
  private lastUploadAddress: Record<string, unknown> | undefined = undefined

  /** The address answer the next `getuploadurl` gets; tests override it to exercise the trust rules. */
  uploadAnswer: Record<string, unknown> = { ret: 0, upload_full_url: 'https://novac2c.cdn.weixin.qq.com/c2c/upload' }

  /** The download parameters the fake signed, with the ciphertext each maps to. */
  private readonly downloads = new Map<string, Uint8Array>()

  /** Monotonic download-parameter counter. */
  private downloadSeq = 0

  /**
   * Register one ciphertext the CDN download answers for. A decoded message's
   * download address (self-assembled from `encrypt_query_param`) can point at
   * it directly; the internal route then downloads real bytes.
   * @param ciphertext - the ciphertext bytes to serve.
   * @param param - the download parameter; a fresh one when omitted.
   * @returns the download parameter the bytes answer for.
   */
  serveDownload(ciphertext: Uint8Array, param?: string): string {
    const name = param ?? `dl-param-${this.downloadSeq += 1}`
    this.downloads.set(name, ciphertext)
    return name
  }

  /**
   * Install the transport hook on one context. Requests to any other origin
   * fall through to `next()`.
   * @param ctx - the test context the adapter mounts on.
   */
  install(ctx: Context): void {
    const ilinkOrigin = new URL(WEIXIN_DEFAULT_BASE_URL).origin
    const cdnOrigin = 'https://novac2c.cdn.weixin.qq.com'
    ctx.on('http/fetch', async (url, init, _config, next) => {
      if (url.origin === ilinkOrigin) {
        return await this.dispatch(url, init.method, init.headers, init.body, init.signal ?? undefined)
      }
      if (url.origin === cdnOrigin) {
        return await this.dispatchCdn(url, init.method, init.headers, init.body, init.signal ?? undefined)
      }
      return await next()
    })
  }

  /**
   * Queue one inbound message for the next `getupdates` batch; an in-flight
   * long poll answers immediately (the platform pushes as soon as a message
   * arrives). Multi-bot tests pass the bot's token to keep the queue private
   * to that bot; single-bot tests omit it and the shared default bucket
   * serves any bot.
   * @param message - one iLink message object, shaped as the wire carries it.
   * @param token - the bot token the queue buckets by; omit for the default bucket.
   */
  push(message: Record<string, unknown>, token?: string): void {
    this.queueOf(token ?? '').push(message)
    if (token === undefined) {
      // 默认桶的消息任何 bot 都可能取走：唤醒全部在途长轮询。
      for (const set of this.waiters.values()) for (const release of [...set]) release()
      this.waiters.clear()
    } else {
      for (const release of [...this.waitersOf(token)]) release()
      this.waiters.delete(token)
    }
  }

  /**
   * Script one failure for the next matching request (endpoint prefix match;
   * absent matches any). A `timeout` hangs until the adapter's own timeout
   * aborts the request signal, which is how the adapter's timeout tier is
   * exercised without waiting the real 10 s / 35 s. Unconsumed entries are
   * capped: a caller that spins without a real task yield starves the event
   * loop, so the adapter can never consume them and the queue grows without
   * bound — failing loudly here turns that spin into an immediate, readable
   * test failure instead of an out-of-memory crash minutes later.
   * @param failure - the failure to answer the next matching request with.
   * @throws when the unconsumed queue is already at the cap.
   */
  failNext(failure: FakeWeixinFailure): void {
    if (this.failures.length >= FakeWeixinPlatform.MAX_PENDING_FAILURES) {
      throw new Error(`fake platform: ${this.failures.length} injected failures are still unconsumed; `
        + 'the caller is looping without a task yield for the adapter to consume them — '
        + 'yield to a real timer between injections (see soak.test.ts)')
    }
    this.failures.push(failure)
  }

  /** Make every subsequent authenticated request answer the `-14` business code. */
  expireToken(): void {
    this.tokenExpired = true
  }

  /** Drop the queued messages and release the in-flight long polls (a network-loss stand-in). */
  close(): void {
    this.queues.clear()
    for (const bucket of this.waiters.values()) for (const release of bucket) release()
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
        this.longPollsNow += 1
        this.maxLongPollsInFlight = Math.max(this.maxLongPollsInFlight, this.longPollsNow)
        try {
          return await this.answerGetUpdates(headers, body, signal)
        } finally {
          this.longPollsNow -= 1
        }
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
      case '/ilink/bot/getuploadurl': {
        this.lastUploadAddress = body ?? undefined
        return this.json(this.uploadAnswer)
      }
      case '/ilink/bot/getconfig':
        return this.json({ ret: 0, typing_ticket: `ticket-${this.requests.filter(request => request.path === '/ilink/bot/getconfig').length}` })
      case '/ilink/bot/sendtyping': {
        this.typingFrames.push({
          userId: body?.ilink_user_id,
          ticket: body?.typing_ticket,
          status: body?.status,
        })
        return this.json({ ret: 0 })
      }
      default:
        return this.json({ errcode: -1, errmsg: `fake platform has no handler for ${url.pathname}` }, 404)
    }
  }

  /**
   * Answer one `getupdates`: a `-14` token expiry, a replay of the batch a
   * stale cursor produced (or one staged for it), or a long poll over the
   * queued messages. The bot bucket is the bearer token; after its own bucket
   * drains, a bot also drains the shared default bucket (which only single-bot
   * tests fill).
   * @param headers - the request headers (lowercased names).
   * @param body - the parsed request body.
   * @param signal - the request's cancellation signal.
   * @returns the answer.
   */
  private async answerGetUpdates(headers: Record<string, string>, body: Record<string, unknown> | undefined, signal: AbortSignal | undefined): Promise<Response> {
    if (this.tokenExpired) return this.json({ ret: -14, msgs: [], get_updates_buf: '' })
    const bucket = bearerTokenOf(headers)
    const cursor = cursorOf(body)
    // 游标重放：适配器以非最新游标重拉（「未完成不推进游标」的重拉路径，或重
    // 启实例以持久化游标续拉），确定地重放该游标产生的同一批消息。
    const lastBatch = this.lastBatches.get(bucket)
    if (cursor !== (this.latestCursors.get(bucket) ?? '') && lastBatch !== undefined && lastBatch.fromCursor === cursor) {
      const replayed = lastBatch.msgs
      const next = this.nextCursor()
      this.batches.push({ cursor: next, messageIds: replayed.map(message => messageIdOf(message)) })
      return this.json({ ret: 0, msgs: replayed, get_updates_buf: next })
    }
    const own = this.queueOf(bucket)
    if (own.length === 0 && this.queueOf('').length === 0) await this.hang(bucket, signal)
    const msgs = [...own.splice(0), ...this.queueOf('').splice(0)]
    const next = this.nextCursor()
    this.lastBatches.set(bucket, { fromCursor: cursor, msgs, toCursor: next })
    this.latestCursors.set(bucket, next)
    this.batches.push({ cursor: next, messageIds: msgs.map(message => messageIdOf(message)) })
    return this.json({ ret: 0, msgs, get_updates_buf: next })
  }

  /**
   * Stage the batch a given cursor produced on this fake, so a restart instance
   * that resumes from a persisted cursor gets the platform's replay of that
   * batch (the restart-recovery scenario: the previous instance advanced the
   * cursor on this batch, the platform replays it to the new one anyway).
   * The next `getupdates` carrying exactly that cursor answers the staged
   * messages and hands out a fresh cursor.
   * @param fromCursor - the persisted cursor the restarted instance resumes from.
   * @param msgs - the messages the platform replays for that cursor.
   * @param token - the bot token the batch buckets by; omit for the default bucket.
   */
  stageBatch(fromCursor: string, msgs: Record<string, unknown>[], token?: string): void {
    this.lastBatches.set(token ?? '', { fromCursor, msgs, toCursor: '' })
  }

  /**
   * Dispatch one CDN request. An upload reads the streamed ciphertext and
   * verifies it with a real AES-128-ECB decryption against the AES key and
   * MD5 the preceding `getuploadurl` body declared — a ciphertext that does
   * not decrypt back to the declared digest answers HTTP 400, so a passing
   * test proves the encrypted body is recoverable. A download answers the
   * registered ciphertext for its `encrypted_query_param`.
   * @param url - the request URL.
   * @param method - the request method.
   * @param headersInit - the request headers.
   * @param bodyInit - the request body (a stream for uploads).
   * @param signal - the request's cancellation signal.
   * @returns the answer.
   */
  private async dispatchCdn(url: URL, method: string | undefined, headersInit: unknown, bodyInit: unknown, signal: AbortSignal | undefined): Promise<Response> {
    const headers: Record<string, string> = {}
    for (const [name, value] of new Headers(headersInit as HeadersInit).entries()) headers[name] = value
    this.requests.push({ method: method ?? 'GET', path: url.pathname, query: url.searchParams, headers, body: undefined })
    const failure = this.takeFailure(url.pathname)
    if (failure !== undefined) return await this.failure(failure, signal)
    if (url.pathname === '/c2c/upload' && method?.toUpperCase() === 'POST') {
      return await this.receiveCdnUpload(url, headers, bodyInit)
    }
    void signal
    if (url.pathname === '/c2c/download' && (method?.toUpperCase() === 'GET' || method === undefined)) {
      const param = url.searchParams.get('encrypted_query_param') ?? ''
      const ciphertext = this.downloads.get(param)
      if (ciphertext === undefined) return new Response('fake platform: unknown download parameter', { status: 404 })
      return new Response(new Uint8Array(ciphertext), { status: 200, headers: { 'content-type': 'application/octet-stream' } })
    }
    return new Response(`fake platform has no handler for ${url.pathname}`, { status: 404 })
  }

  /** Receive one CDN upload: read the streamed ciphertext and verify it by real decryption. */
  private async receiveCdnUpload(url: URL, headers: Record<string, string>, bodyInit: unknown): Promise<Response> {
    const address = this.lastUploadAddress
    const aesKeyHex = typeof address?.aeskey === 'string' ? address.aeskey : ''
    const rawMd5 = typeof address?.rawfilemd5 === 'string' ? address.rawfilemd5 : ''
    const rawSize = typeof address?.rawsize === 'number' ? address.rawsize : -1
    if (aesKeyHex === '' || !/^[0-9a-fA-F]{32}$/u.test(aesKeyHex)) {
      return new Response('fake platform: no upload address went out before this upload', { status: 400 })
    }
    const ciphertext = await this.readBody(bodyInit)
    const declared = Number(headers['content-length'])
    if (!Number.isFinite(declared) || declared !== ciphertext.byteLength) {
      return new Response('fake platform: the ciphertext length does not match content-length', { status: 400 })
    }
    let decrypted: Buffer
    try {
      const decipher = createDecipheriv('aes-128-ecb', Buffer.from(aesKeyHex, 'hex'), null)
      decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()])
    } catch {
      return new Response('fake platform: the ciphertext does not decrypt', { status: 400 })
    }
    const decryptedMd5 = createHash('md5').update(decrypted).digest('hex')
    if (decryptedMd5 !== rawMd5 || decrypted.byteLength !== rawSize) {
      return new Response('fake platform: the decrypted plaintext does not match the declared digest', { status: 400 })
    }
    const downloadParam = `dl-param-${this.downloadSeq += 1}`
    this.downloads.set(downloadParam, ciphertext)
    this.uploads.push({
      fileKey: url.searchParams.get('filekey') ?? '',
      aesKeyHex,
      rawMd5,
      rawSize,
      contentLength: declared,
      ciphertextBytes: ciphertext.byteLength,
      decryptedMd5,
      downloadParam,
    })
    return new Response(null, { status: 200, headers: { 'x-encrypted-param': downloadParam } })
  }

  /** Read one streamed or buffered request body to its end. */
  private async readBody(bodyInit: unknown): Promise<Buffer> {
    if (bodyInit instanceof ReadableStream) {
      const reader = bodyInit.getReader()
      const chunks: Buffer[] = []
      for (;;) {
        const chunk = await reader.read()
        if (chunk.done) break
        chunks.push(Buffer.from(chunk.value))
      }
      return Buffer.concat(chunks)
    }
    if (bodyInit instanceof Uint8Array) return Buffer.from(bodyInit)
    if (typeof bodyInit === 'string') return Buffer.from(bodyInit, 'utf8')
    return Buffer.alloc(0)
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
   * Wait until a message is pushed to the bot's bucket (or the shared default
   * one) or the hang budget runs out, then answer with whatever the queue
   * holds (possibly empty). An aborted signal ends the wait immediately with
   * the abort reason.
   * @param bucket - the bot bucket the poll belongs to.
   * @param signal - the request's cancellation signal.
   */
  private hang(bucket: string, signal: AbortSignal | undefined): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const release = (): void => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        this.waitersOf(bucket).delete(release)
        resolve()
      }
      const onAbort = (): void => {
        clearTimeout(timer)
        this.waitersOf(bucket).delete(release)
        reject(signal?.reason ?? new DOMException('the long poll was aborted', 'AbortError'))
      }
      const timer = setTimeout(release, this.pollHangMs)
      if (signal?.aborted) return onAbort()
      signal?.addEventListener('abort', onAbort, { once: true })
      this.waitersOf(bucket).add(release)
    })
  }

  /** The message queue of one bot bucket (created on first use). */
  private queueOf(bucket: string): Record<string, unknown>[] {
    let queue = this.queues.get(bucket)
    if (queue === undefined) {
      queue = []
      this.queues.set(bucket, queue)
    }
    return queue
  }

  /** The in-flight poll waiters of one bot bucket (created on first use). */
  private waitersOf(bucket: string): Set<() => void> {
    let set = this.waiters.get(bucket)
    if (set === undefined) {
      set = new Set()
      this.waiters.set(bucket, set)
    }
    return set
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

/** The bot bucket key of one request: its bearer token, or the default bucket for an unauthenticated call. */
function bearerTokenOf(headers: Record<string, string>): string {
  const authorization = headers.authorization ?? ''
  return authorization.startsWith('Bearer ') ? authorization.slice('Bearer '.length) : ''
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
