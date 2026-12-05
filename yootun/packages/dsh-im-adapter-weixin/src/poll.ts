/**
 * 长轮询客户端（设计规格 5.4）：`start()` 完成 `notifystart` 握手（可重试错误
 * 按 `poll.startRetryDelaysMs` 重试；`-14` → fatal，其余耗尽 → retryable）与
 * 首次同步后把 bot 置 ONLINE，进入后台循环；`stop()` 递增 epoch、中止在途请
 * 求、等待在途批处理（含首批 intake——首批同步与 intake 也在循环可等待的
 * promise 上）、发出 `notifystop`（失败只告警）。循环内失败置 RECONNECT 并指
 * 数退避（上限 `poll.failureBackoffMaxMs`），恢复后 ONLINE；`-14` → `bot.offline(fatal)`
 * 并退出。整批 intake 成功才推进游标；「未完成」不推进、不置 RECONNECT，按同
 * 一退避后以旧游标重拉，服务端重放由 `state.seen` 与宿主 `<bot>|<msgid>` 幂等
 * 共同去重。`bot.status` 赋值与 `bot.online()` / `bot.offline()` 会同步派发
 * `login-*` 事件：状态变更处局部捕获监听器异常并记 warn，循环照常继续；循环
 * promise 另挂兜底 `.catch` 记 error，绝不让未处理拒绝逃到事件循环。
 * @module @yootun/cordis-plugin-im-adapter-weixin/poll
 */
import type { Context } from '@deepseek-ai/cordis'
import { PlatformError, Status } from '@deepseek-ai/cordis-plugin-im-core'
import type { WeixinBot } from './bot.ts'
import { isStaleTokenError, WEIXIN_STALE_TOKEN_MESSAGE, WeixinApiError } from './errors.ts'

/** Delay one promise by `ms`, rejecting with the abort reason once the signal fires. */
function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      reject(signal.reason)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    if (signal.aborted) return onAbort()
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/** Warn throttle window: one loop-failure warning per bot per 60 s (design spec §5.4). */
const WARN_THROTTLE_MS = 60_000

/** HTTP statuses of an `http-error` the startup notice retries on (design spec §5.4). */
function retryableStatus(status: number | undefined): boolean {
  return status === 408 || status === 425 || status === 429 || (status !== undefined && status >= 500 && status < 600)
}

/**
 * The long-poll loop of one weixin bot. A single instance lives as long as the
 * bot (`bot.pollClient`); `start()` / `stop()` are idempotent.
 */
export class WeixinPollClient {
  private epoch = 0
  private controller: AbortController | undefined = undefined
  private active = false
  /** The background loop promise; `stop()` awaits it. */
  private loop: Promise<void> | undefined = undefined
  /** The handshake-plus-first-sync promise (including the first intake); `stop()` awaits it too, so the stop covers the first batch. */
  private startup: Promise<void> | undefined = undefined
  /** The in-flight stop settling; concurrent stops share it, and `start()` waits for it before mounting a new generation. */
  private stopPromise: Promise<void> | undefined = undefined
  private failures = 0
  /** Last loop-failure warning time (throttle). */
  private lastWarnAt = 0
  /** Consecutive intake failures per message id (poison budget). */
  private readonly poison = new Map<string, number>()

  private readonly bot: WeixinBot

  constructor(ctx: Context, bot: WeixinBot) {
    // Cordis 的插件类构造按 (ctx, …rest) 传入；`ctx.plugin(WeixinPollClient, bot)` 的第二参即 bot。
    void ctx
    this.bot = bot
    bot.pollClient = this
  }

  /** Whether the loop is running (between a `start()` and the matching `stop()`; includes the startup window). */
  get running(): boolean {
    return this.active
  }

  /** Consecutive failed syncs of the loop (test observability). */
  get consecutiveFailures(): number {
    return this.failures
  }

  /**
   * Handshake, first sync and first intake, then run the loop in the background.
   * Already running answers immediately. A `-14` handshake rejection is the
   * fixed fatal credential error; a retryable transport failure retries per
   * `poll.startRetryDelaysMs` and exhausts into a `retryable` error; any other
   * handshake failure is `retryable` at once. Both failures put the client back
   * to stopped before rethrowing (core's `start()` catches and calls
   * `bot.offline(error)`, so the status projection gets `fatal` or `offline`).
   * @throws PlatformError `fatal` on `-14`, `retryable` otherwise.
   */
  async start(): Promise<void> {
    // stop() 在途时先等它收尾（含复位），再启动新一代——旧 stop 的复位与本
    // start 的装配不会交错改写同一批标志。
    if (this.stopPromise !== undefined) await this.stopPromise
    if (this.active) return
    const epoch = ++this.epoch
    const controller = new AbortController()
    this.controller = controller
    this.active = true
    this.poison.clear()
    this.startup = this.bootstrap(epoch, controller)
    try {
      await this.startup
    } catch (error: unknown) {
      this.active = false
      this.controller = undefined
      this.startup = undefined
      throw error
    }
    this.startup = undefined
    // 循环的拒绝兜底（设计规格 5.4）：状态变更已局部收容，这里收容其余意外，
    // 绝不让未处理拒绝逃到事件循环（重连由本循环承担，core 的 start 只调用一次 connect）。
    this.loop = this.run(epoch, controller).catch((error: unknown) => {
      this.bot.ctx.logger.error('weixin: the long-poll loop ended on an error: %s',
        error instanceof Error ? error.message : String(error))
    })
  }

  /**
   * Abort the in-flight request, wait for the in-flight batch intake (each
   * message checks the signal first, so the wait is at most one message's
   * intake; the startup promise covers the first batch), and send the stop
   * notice (a refused notice is a warning — the platform resumes delivering
   * without it). Idempotent; a client that never started is a no-op.
   */
  async stop(): Promise<void> {
    if (!this.active && this.stopPromise === undefined) return
    if (this.stopPromise !== undefined) return await this.stopPromise
    const epoch = ++this.epoch
    this.controller?.abort()
    const settling = (async (): Promise<void> => {
      for (const pending of [this.startup, this.loop]) {
        if (pending === undefined) continue
        try {
          await pending
        } catch (error: unknown) {
          // 本 stop 的中止让在途的 startup 以 abort reason 拒绝（start() 会把它上抛
          // 给调用者），loop 的拒绝已被兜底收容——都是预期路径，静默；其余拒绝记
          // warn，防御未来的改动让在途 promise 意外拒绝外泄。
          if (error instanceof Error && error.name === 'AbortError') continue
          this.bot.ctx.logger.warn('weixin: a pending poll promise rejected during the stop: %s',
            error instanceof Error ? error.message : String(error))
        }
      }
      this.startup = undefined
      this.loop = undefined
      this.poison.clear()
      try {
        await this.bot.api.notifyStop()
      } catch (error: unknown) {
        this.bot.ctx.logger.warn('weixin: the stop notice was not confirmed: %s', error instanceof Error ? error.message : String(error))
      }
      // epoch 守卫：本 stop 在途期间若新一代已启动（start() 会递增 epoch），不复
      // 位新代的标志——否则新循环仍在跑而 running 为 false，且之后的 stop 会提前
      // 返回，循环无法停止。
      if (epoch !== this.epoch) return
      this.active = false
      this.controller = undefined
      this.failures = 0
    })()
    // 合并并发 stop：后来的调用者 await 同一个收尾 promise；全部收容后清引用。
    this.stopPromise = settling
    try {
      await settling
    } finally {
      if (this.stopPromise === settling) this.stopPromise = undefined
    }
  }

  /**
   * The startup path: the retrying handshake, the first sync (which turns the
   * bot online), and the first intake — one awaitable so `stop()` covers the
   * first batch's stop window (design spec §5.4).
   * @param epoch - the generation this startup runs under.
   * @param controller - the abort controller of this generation.
   */
  private async bootstrap(epoch: number, controller: AbortController): Promise<void> {
    const signal = controller.signal
    await this.handshake(signal)
    if (epoch !== this.epoch) return
    // 运行态文件先于首次同步加载：首个 getupdates 携带持久化游标——进程重启后
    // 以落盘游标续拉，服务端不因空游标把重启期间的消息跳过（设计规格 5.4）。
    const state = await this.bot.ensureState()
    if (epoch !== this.epoch) return
    const first = await this.bot.api.getUpdates(state.cursor, signal)
    if (epoch !== this.epoch) return
    this.bot.selfId = this.bot.config.botId
    this.safeOnline()
    const complete = await this.intake(first, signal)
    await state.flush()
    if (epoch !== this.epoch) return
    if (complete) {
      if (first.cursor !== '') state.markCursor(first.cursor)
      // 与循环分支对称：游标变更随批收尾落盘，首批游标不等下一批。
      await state.flush()
      this.failures = 0
      return
    }
    // 首批未完成（或中止）：游标不推进，后台循环以同一退避用旧游标重拉。
    this.failures = 1
  }

  /**
   * The startup notice with its retry schedule. A `-14` becomes the fixed
   * fatal credential error; retryable transport failures and the listed HTTP
   * statuses retry per `poll.startRetryDelaysMs`; exhausting the schedule (or
   * any other failure) is a `retryable` error.
   * @param signal - cancellation of this generation.
   * @throws PlatformError `fatal` on `-14`, `retryable` otherwise.
   */
  private async handshake(signal: AbortSignal): Promise<void> {
    const delays = this.bot.config.poll.startRetryDelaysMs
    for (let attempt = 0; ; attempt += 1) {
      try {
        await this.bot.api.notifyStart(signal)
        return
      } catch (error: unknown) {
        signal.throwIfAborted()
        if (isStaleTokenError(error)) {
          throw new PlatformError('fatal', WEIXIN_STALE_TOKEN_MESSAGE, { code: -14, cause: error, published: 'no' })
        }
        const delayMs = delays[attempt]
        const retryWanted = error instanceof WeixinApiError
          && (error.code === 'network-error' || error.code === 'timeout'
            || (error.code === 'http-error' && retryableStatus(error.status)))
        if (delayMs === undefined || !retryWanted) {
          throw new PlatformError('retryable', classifyMessage(error), { cause: error, published: 'unknown' })
        }
        await delay(delayMs, signal)
      }
    }
  }

  /**
   * The background loop: sync, intake, advance the cursor on a complete batch,
   * and back off after a failure (or an incomplete batch). Never lets a
   * rejection escape to the event loop; exits on abort or a newer generation.
   * @param epoch - the generation this loop was started under.
   * @param controller - the abort controller of this generation.
   */
  private async run(epoch: number, controller: AbortController): Promise<void> {
    const signal = controller.signal
    const state = await this.bot.ensureState()
    try {
      while (!signal.aborted && epoch === this.epoch) {
        let updates
        try {
          updates = await this.bot.api.getUpdates(state.cursor, signal)
        } catch (error: unknown) {
          if (signal.aborted || epoch !== this.epoch) return
          if (isStaleTokenError(error)) {
            this.safeOffline(new PlatformError('fatal', WEIXIN_STALE_TOKEN_MESSAGE, { code: -14, cause: error, published: 'no' }))
            return
          }
          this.failures += 1
          this.safeStatus(Status.RECONNECT)
          this.warnThrottled(error)
          if (!await this.backOff(epoch, signal)) return
          continue
        }
        const complete = await this.intake(updates, signal)
        await state.flush()
        if (signal.aborted || epoch !== this.epoch) return
        if (!complete) {
          // 未完成的批次不推进游标（连接正常，不置 RECONNECT）：按失败退避后以旧
          // 游标重拉，服务端重放这批消息，已接收的由 seen 与宿主幂等去重。
          this.failures += 1
          if (!await this.backOff(epoch, signal)) return
          continue
        }
        if (updates.cursor !== '') state.markCursor(updates.cursor)
        await state.flush()
        this.failures = 0
        if (this.bot.status !== Status.ONLINE) this.safeOnline()
      }
    } finally {
      // 循环退出（-14 fatal、中止或耗尽）后收回运行标志；被新一代 start 取代时
      // 不动新一代的标志（stop 已 bump epoch）。
      if (epoch === this.epoch) this.active = false
    }
  }

  /** One back-off wait under the exponential schedule; `false` when the generation ended or the signal fired. */
  private async backOff(epoch: number, signal: AbortSignal): Promise<boolean> {
    // 定时器武装前校验 epoch：过期循环不再武装重试。
    if (epoch !== this.epoch || signal.aborted) return false
    const config = this.bot.config.poll
    const ms = Math.min(config.failureBackoffBaseMs * 2 ** (this.failures - 1), config.failureBackoffMaxMs)
    try {
      await delay(ms, signal)
    } catch {
      return false
    }
    return epoch === this.epoch && !signal.aborted
  }

  /**
   * Intake one batch in batch order. Each message is decoded and received
   * before the loop advances the cursor, so a failure leaves the batch
   * unacknowledged: the next round re-pulls it and the host deduplicates the
   * already-received sessions. `message_type === 2` frames are the bot's own
   * messages and skipped to avoid a self-loop; a message that keeps failing is
   * dropped after `poll.maxIntakeRetries` attempts (poison message).
   * @param updates - the sync answer.
   * @param signal - the abort signal of the current generation.
   * @returns whether the batch completed (the cursor may advance).
   */
  private async intake(updates: { msgs: Record<string, unknown>[] }, signal: AbortSignal): Promise<boolean> {
    const state = await this.bot.ensureState()
    const maxRetries = this.bot.config.poll.maxIntakeRetries
    for (const message of sortBatch(updates.msgs)) {
      // 每条消息前检查中止信号：stop() 最多等待一条消息的 intake。
      if (signal.aborted) return false
      if (message.message_type === 2) continue
      const id = typeof message.message_id === 'string' && message.message_id !== '' ? message.message_id
        : typeof message.client_id === 'string' && message.client_id !== '' ? message.client_id : undefined
      if (id === undefined) {
        this.bot.ctx.logger.warn('weixin dropped a message without message_id and client_id')
        continue
      }
      if (state.hasSeen(id)) continue
      const sender = message.from_user_id
      if (typeof sender !== 'string' || sender === '') {
        this.bot.ctx.logger.warn('weixin dropped the message %s without from_user_id', id)
        continue
      }
      if (!this.admits(sender)) {
        this.bot.ignoredSenders += 1
        continue
      }
      try {
        const sessions = await this.bot.decodeEvent(message)
        for (const session of sessions) await this.bot.receive(session)
        state.markSeen([id])
        const time = message.create_time_ms
        state.rememberContextToken(sender, typeof message.context_token === 'string' ? message.context_token : '', message.seq, time)
        this.poison.delete(id)
      } catch (error: unknown) {
        const attempts = (this.poison.get(id) ?? 0) + 1
        this.poison.set(id, attempts)
        if (attempts >= maxRetries) {
          state.markSeen([id])
          this.poison.delete(id)
          this.bot.ctx.logger.error('weixin dropped the message %s after %d failed intakes: %s',
            id, attempts, error instanceof Error ? error.message : String(error))
          continue
        }
        this.bot.ctx.logger.warn('weixin: the intake of the message %s failed (attempt %d of %d); the batch stays unacknowledged: %s',
          id, attempts, maxRetries, error instanceof Error ? error.message : String(error))
        return false
      }
    }
    return true
  }

  /** Whether a sender is admitted (design spec §5.4 intake: `admit.ownerOnly` gates on the owner and the allowlist). */
  private admits(sender: string): boolean {
    const { admit, ownerId } = this.bot.config
    if (!admit.ownerOnly) return true
    if (ownerId !== undefined && sender === ownerId) return true
    return admit.allowFrom.includes(sender)
  }

  /** Set the bot status, containing a throwing `login-*` listener (the loop must survive it). */
  private safeStatus(status: Status): void {
    try {
      this.bot.status = status
    } catch (error: unknown) {
      this.bot.ctx.logger.warn('weixin: a login listener threw on a status change: %s',
        error instanceof Error ? error.message : String(error))
    }
  }

  /** Turn the bot online, containing a throwing `login-*` listener. */
  private safeOnline(): void {
    try {
      this.bot.online()
    } catch (error: unknown) {
      this.bot.ctx.logger.warn('weixin: a login listener threw on going online: %s',
        error instanceof Error ? error.message : String(error))
    }
  }

  /** Take the bot offline with one error, containing a throwing `login-*` listener. */
  private safeOffline(error: PlatformError): void {
    try {
      this.bot.offline(error)
    } catch (inner: unknown) {
      this.bot.ctx.logger.warn('weixin: a login listener threw on going offline: %s',
        inner instanceof Error ? inner.message : String(inner))
    }
  }

  /** One throttled loop-failure warning: endpoint, code and HTTP status; no bodies, no credentials. */
  private warnThrottled(error: unknown): void {
    const now = Date.now()
    if (now - this.lastWarnAt < WARN_THROTTLE_MS) return
    this.lastWarnAt = now
    const detail = error instanceof WeixinApiError
      ? `${error.code}${error.status === undefined ? '' : ` (HTTP ${error.status})`}${error.providerCode === undefined ? '' : ` code ${error.providerCode}`}`
      : error instanceof Error ? error.message : String(error)
    this.bot.ctx.logger.warn('weixin: the message sync failed (%s); retrying with backoff', detail)
  }
}

/**
 * The platform message of one failure, for the error face; endpoint names and
 * codes only — no bodies, no credentials.
 * @param error - whatever the handshake raised.
 * @returns the message.
 */
function classifyMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'weixin: the startup notice failed'
}

/**
 * Batch order (design spec §5.4): `seq` ascending when every message carries a
 * numeric (or numeric-string) `seq`, else `create_time_ms` ascending when every
 * message carries one, else the server order. `seq` may exceed the safe-integer
 * range, so the comparison is exact through `BigInt`.
 * @param msgs - the batch in server order.
 * @returns the sorted batch (a new array; the input is not mutated).
 */
function sortBatch(msgs: Record<string, unknown>[]): Record<string, unknown>[] {
  const seqKeys = msgs.map(message => decimalOf(message.seq))
  if (seqKeys.every(key => key !== undefined)) {
    return msgs.map((message, index) => ({ message, key: seqKeys[index] ?? null }))
      .sort((left, right) => compareDecimal(left.key, right.key))
      .map(entry => entry.message)
  }
  const timeKeys = msgs.map(message => numericOf(message.create_time_ms))
  if (timeKeys.every(key => key !== undefined)) {
    return msgs.map((message, index) => ({ message, key: timeKeys[index] ?? 0 }))
      .sort((left, right) => left.key - right.key)
      .map(entry => entry.message)
  }
  return [...msgs]
}

/** The exact decimal string of a numeric or numeric-string value. */
function decimalOf(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value)
  if (typeof value === 'string' && /^\d+$/.test(value)) return value
  return undefined
}

/** A finite number value, or `undefined`. */
function numericOf(value: unknown): number | undefined {
  const number = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN
  return Number.isFinite(number) ? number : undefined
}

/** Exact comparison of two decimal strings through `BigInt`. */
function compareDecimal(left: string | null, right: string | null): number {
  return BigInt(left ?? 0) < BigInt(right ?? 0) ? -1 : BigInt(left ?? 0) > BigInt(right ?? 0) ? 1 : 0
}
