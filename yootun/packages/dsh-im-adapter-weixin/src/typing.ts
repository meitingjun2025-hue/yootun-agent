/**
 * 输入状态（设计规格 5.8 / 4.6）：票据按用户缓存，缺失或被拒时经 `getconfig`
 * 重新获取（带该用户最近一次 `context_token`）；失败后 `typing.retryDelayMs`
 * 内不再发请求。启动成功后以 `typing.keepaliveMs` 周期重复 `status: 1`（定时
 * 器 `unref()`），`stopTyping` 清定时器并发 `status: 2`（幂等，失败只告警）。
 * 每个用户一条 promise 链串行化全部操作——毫秒内结束的轮次里停止不会跑到启
 * 动之前。所有调用 fire-and-forget：失败只记一条 warn，不抛给调用方、不阻塞
 * 轮次。`getconfig` 与 `sendtyping` 的 10 秒超时由 `WeixinApi` 的短超时档承担。
 * 时钟与定时器可注入（测试假时钟）；真实定时器不阻止进程退出。
 * @module @yootun/cordis-plugin-im-adapter-weixin/typing
 */
/** The adapter logger face {@linkcode WeixinTyping} reports through. */
interface TypingLogger {
  warn: (format: string, ...values: unknown[]) => void
}

/** The API face typing needs (`getconfig` + `sendtyping`). */
export interface WeixinTypingApi {
  getTypingTicket(options: { toUserId: string; contextToken?: string }, signal?: AbortSignal): Promise<string>
  sendTyping(options: { toUserId: string; typingTicket: string; status: 1 | 2 }, signal?: AbortSignal): Promise<void>
}

/** The injected clock and timers of {@linkcode WeixinTyping} (tests replace them with a fake clock). */
export interface WeixinTypingClock {
  /** Millisecond epoch now. */
  now(): number
  /** Arm one timer; returns a handle for {@linkcode WeixinTypingClock.cancel}. */
  schedule(fn: () => void, ms: number): unknown
  /** Disarm one timer armed by {@linkcode WeixinTypingClock.schedule}. */
  cancel(handle: unknown): void
}

/** The options {@linkcode WeixinTyping} is built with. */
export interface WeixinTypingOptions {
  /** The iLink API face (its short-timeout tier covers both typing endpoints). */
  api: WeixinTypingApi
  /** `typing.*` configuration. */
  config: { enabled: boolean; keepaliveMs: number; retryDelayMs: number }
  /** The adapter logger. */
  logger: TypingLogger
  /** The most recent inbound context token of one user (`getconfig` carries it). */
  contextTokenFor(userId: string): string | undefined
  /** Clock and timers; defaults to `Date.now` and unref'd `setTimeout`. */
  clock?: WeixinTypingClock
}

/** The default clock: `Date.now` plus `setTimeout` with `unref()` (timers never hold the process open). */
const defaultClock: WeixinTypingClock = {
  now: () => Date.now(),
  schedule(fn, ms) {
    const timer = setTimeout(() => fn(), ms)
    timer.unref()
    return timer
  },
  cancel: handle => clearTimeout(handle as NodeJS.Timeout),
}

/** One user's typing state: the cached ticket, the active flag, the keepalive handle and the back-off. */
interface UserTyping {
  /** The cached `typing_ticket`; dropped on any refusal. */
  ticket: string | undefined
  /** The user is typing (`startTyping` succeeded, `stopTyping` not yet issued). */
  typing: boolean
  /** A send is in flight: the indicator was suspended and must resume after. */
  suspended: boolean
  /** The keepalive timer handle, when armed. */
  keepalive: unknown
  /** Earliest epoch ms the next request may go out (back-off after a failure). */
  retryAt: number
  /** The serial chain every operation of this user joins. */
  chain: Promise<unknown>
}

/**
 * The input-status service of one bot. All operations serialize on one
 * promise chain per user; failures are contained to a warning and the state
 * resets through the back-off (`retryAt`), never a thrown error.
 */
export class WeixinTyping {
  private readonly users = new Map<string, UserTyping>()
  private readonly api: WeixinTypingApi
  private readonly config: { enabled: boolean; keepaliveMs: number; retryDelayMs: number }
  private readonly logger: TypingLogger
  private readonly contextTokenFor: (userId: string) => string | undefined
  private readonly clock: WeixinTypingClock

  constructor(options: WeixinTypingOptions) {
    this.api = options.api
    this.config = options.config
    this.logger = options.logger
    this.contextTokenFor = options.contextTokenFor
    this.clock = options.clock ?? defaultClock
  }

  /**
   * Start the indicator of one user (design spec §5.8): reuse the running
   * keepalive of an already-started user; stay silent inside the failure
   * back-off; otherwise fetch a ticket when needed, send `status: 1` and arm
   * the keepalive. A failure drops the ticket, arms the back-off and answers
   * `false` — it never throws.
   * @param userId - the platform `ilink_user_id`.
   * @returns whether the indicator is now (or already) running.
   */
  async startTyping(userId: string): Promise<boolean> {
    if (!this.config.enabled) return false
    const entry = this.entry(userId)
    if (entry.typing) return true
    if (this.clock.now() < entry.retryAt) return false
    const outcome = this.enqueue(entry, async () => {
      if (entry.typing) return true
      if (this.clock.now() < entry.retryAt) return false
      try {
        const contextToken = this.contextTokenFor(userId)
        const ticket = entry.ticket ?? await this.api.getTypingTicket({
          toUserId: userId,
          ...(contextToken === undefined ? {} : { contextToken }),
        })
        await this.api.sendTyping({ toUserId: userId, typingTicket: ticket, status: 1 })
        entry.ticket = ticket
        entry.typing = true
        entry.suspended = false
        this.armKeepalive(userId, entry)
        return true
      } catch (error: unknown) {
        this.fail(userId, entry, error)
        return false
      }
    })
    return await outcome
  }

  /**
   * Stop the indicator of one user (design spec §5.8): disarm the keepalive
   * and send `status: 2` when the indicator was running. Idempotent — a
   * second stop sends nothing — and a refused frame is a warning only.
   * @param userId - the platform `ilink_user_id`.
   */
  async stopTyping(userId: string): Promise<void> {
    const entry = this.users.get(userId)
    if (entry === undefined) return
    await this.enqueue(entry, async () => {
      this.disarmKeepalive(entry)
      if (!entry.typing) return
      entry.typing = false
      entry.suspended = false
      const ticket = entry.ticket
      if (ticket === undefined) return
      try {
        await this.api.sendTyping({ toUserId: userId, typingTicket: ticket, status: 2 })
      } catch (error: unknown) {
        this.warn(userId, 'the stop frame was refused', error)
      }
    })
  }

  /**
   * Suspend the indicator around one send (`send.ts`): disarm the keepalive
   * and send `status: 2` so the reply does not race the indicator. The
   * `typing` flag stays set — {@linkcode WeixinTyping.resume} decides whether
   * the user is still typing. Fire-and-forget; failures warn only.
   * @param userId - the platform `ilink_user_id`.
   */
  suspend(userId: string): void {
    const entry = this.users.get(userId)
    if (entry === undefined || !entry.typing || entry.suspended) return
    void this.enqueue(entry, async () => {
      if (!entry.typing || entry.suspended) return
      this.disarmKeepalive(entry)
      entry.suspended = true
      const ticket = entry.ticket
      if (ticket === undefined) return
      try {
        await this.api.sendTyping({ toUserId: userId, typingTicket: ticket, status: 2 })
      } catch (error: unknown) {
        this.warn(userId, 'the suspend frame was refused', error)
      }
    })
  }

  /**
   * Resume the indicator after a send (`send.ts`): restart the keepalive and
   * send `status: 1` only when the user is still typing and the indicator is
   * actually suspended. Fire-and-forget; a refused frame backs off like a
   * failed start.
   * @param userId - the platform `ilink_user_id`.
   */
  resume(userId: string): void {
    const entry = this.users.get(userId)
    if (entry === undefined || !entry.typing || !entry.suspended) return
    void this.enqueue(entry, async () => {
      if (!entry.typing || !entry.suspended) return
      entry.suspended = false
      const ticket = entry.ticket
      if (ticket === undefined) return
      try {
        await this.api.sendTyping({ toUserId: userId, typingTicket: ticket, status: 1 })
        if (entry.typing) this.armKeepalive(userId, entry)
      } catch (error: unknown) {
        this.fail(userId, entry, error)
      }
    })
  }

  /**
   * Stop every running indicator (the bot's `disconnect`): one stop frame per
   * typing user, all keepalive timers disarmed, the per-user state discarded.
   */
  async stopAll(): Promise<void> {
    const userIds = [...this.users.keys()]
    await Promise.all(userIds.map(userId => this.stopTyping(userId)))
    this.users.clear()
  }

  /**
   * Whether one user's indicator is currently running (test observability).
   * @param userId - the platform `ilink_user_id`.
   * @returns whether the indicator is running.
   */
  typingActive(userId: string): boolean {
    return this.users.get(userId)?.typing ?? false
  }

  /** The per-user chain that every operation joins (serializes start, stop, suspend, resume, keepalive). */
  private enqueue<T>(entry: UserTyping, task: () => Promise<T>): Promise<T> {
    const run = entry.chain.then(task, task)
    entry.chain = run.catch(() => {})
    return run
  }

  /** Arm one keepalive tick: `status: 1` after `keepaliveMs`, re-armed on the chain after it succeeds. */
  private armKeepalive(userId: string, entry: UserTyping): void {
    this.disarmKeepalive(entry)
    entry.keepalive = this.clock.schedule(() => {
      entry.keepalive = undefined
      void this.enqueue(entry, async () => {
        if (!entry.typing) return
        const ticket = entry.ticket
        if (ticket === undefined) return
        try {
          await this.api.sendTyping({ toUserId: userId, typingTicket: ticket, status: 1 })
          if (entry.typing) this.armKeepalive(userId, entry)
        } catch (error: unknown) {
          this.fail(userId, entry, error)
        }
      })
    }, this.config.keepaliveMs)
  }

  /** Disarm the keepalive timer, when armed. */
  private disarmKeepalive(entry: UserTyping): void {
    if (entry.keepalive === undefined) return
    this.clock.cancel(entry.keepalive)
    entry.keepalive = undefined
  }

  /** One failed request: drop the ticket, stop the indicator, arm the back-off (design spec §5.8). */
  private fail(userId: string, entry: UserTyping, error: unknown): void {
    this.disarmKeepalive(entry)
    entry.typing = false
    entry.suspended = false
    entry.ticket = undefined
    entry.retryAt = this.clock.now() + this.config.retryDelayMs
    this.warn(userId, 'the request failed; backing off', error)
  }

  /** One contained warning: the user id and the failure; no tickets, no bodies. */
  private warn(userId: string, what: string, error: unknown): void {
    this.logger.warn('weixin: typing for %s %s: %s', userId, what,
      error instanceof Error ? error.message : String(error))
  }

  private entry(userId: string): UserTyping {
    let entry = this.users.get(userId)
    if (!entry) {
      entry = { ticket: undefined, typing: false, suspended: false, keepalive: undefined, retryAt: 0, chain: Promise.resolve() }
      this.users.set(userId, entry)
    }
    return entry
  }
}
