/**
 * 扫码接入状态机（{@link RegistrationMachine}）：一次持有一个 attempt，`start`
 * 先中止上一次再开新的、不阻塞；`begin` 成功进入 `qr_ready` 后按平台给的间隔
 * 轮询，`slow_down` 间隔 +5 秒、品牌切换改打 Lark accounts 域并保持轮询；
 * 成功先清二维码再进 `saving` 并等待凭据落盘回调，`access_denied` /
 * `expired_token` / 本地到期 / 取消 / 协议违约进入各自终态。settled 守卫（SDK
 * 1.77.0 修复的 issue #211 同类问题）：终态之后到达的在途响应不推进状态、不再
 * 武装定时器。快照永不携带凭据，公共错误只带固定 code 与固定文案。
 * `now` / `setTimeout` / `clearTimeout` 可注入；真实定时器 `unref()` 并在终态
 * 清除；`dispose` 中止在途请求并清定时器。
 * @module
 */
import {
  SLOW_DOWN_INCREMENT_MS,
  assertLauncherUrl,
  beginRegistration,
  buildVerificationUrl,
  pollRegistration,
  type BeginAnswer,
  type PollAnswer,
  type RegistrationAddons,
  type SetupDomain,
  type SetupHttp,
} from './protocol.ts'

/** 状态机的全部状态（工单 M4 词表）。 */
export type RegistrationState =
  | 'idle'
  | 'starting'
  | 'qr_ready'
  | 'polling'
  | 'saving'
  | 'succeeded'
  | 'expired'
  | 'cancelled'
  | 'error'

/** 状态响应里的公共错误：固定 code + 固定文案，原文（SDK / 网络 / 响应体）不进快照。 */
export type SetupErrorCode =
  | 'access_denied'
  | 'expired_token'
  | 'registration_failed'
  | 'credentials_callback_failed'
  | 'app_mismatch'
  | 'invalid_credentials'

/** 快照携带的错误。 */
export interface SetupErrorShape {
  /** The fixed public code. */
  code: SetupErrorCode
  /** The fixed copy of that code (never an underlying error's text). */
  message: string
}

/** One status snapshot. Credentials never appear here. */
export interface RegistrationSnapshot {
  /** The platform of the current or last attempt. */
  platform: string
  /** The mode of the current or last attempt. */
  mode: 'create' | 'repair'
  /** The target application of a repair attempt. */
  appId?: string
  /** The current state. */
  state: RegistrationState
  /** The QR verification URL, while the attempt shows one (`qr_ready` / `polling`). */
  qrUrl?: string
  /** Epoch milliseconds when the attempt expires, while it is active and pre-credentials. */
  expiresAt?: number
  /** Seconds until expiry, while the attempt is active and pre-credentials. */
  remainingSeconds?: number
  /** The current poll interval in seconds, while polling. */
  pollIntervalSeconds?: number
  /** The terminal error, for the states that carry one. */
  error?: SetupErrorShape
}

/** The states that carry a QR link (cleared before `saving` and every terminal state). */
const QR_STATES: readonly RegistrationState[] = ['qr_ready', 'polling']

/** The fixed copy of every public error code (the status responses' only error text). */
const ERROR_MESSAGES: Record<SetupErrorCode, string> = {
  access_denied: 'The authorization was denied by the scanning user.',
  expired_token: 'The registration QR code expired.',
  registration_failed: 'The registration request failed.',
  credentials_callback_failed: 'Storing the credentials failed.',
  app_mismatch: 'The scanned application does not match the bound one.',
  invalid_credentials: 'The registration returned invalid credentials.',
}

/** One start request the machine validates. */
export interface StartRequest {
  /** The platform id the attempt is for (the routes restrict the supported set). */
  platform: string
  /** The setup mode. */
  mode: 'create' | 'repair'
  /** The target application of a repair attempt (`cli_…`), required by repair. */
  appId?: string
}

/** The credentials one successful attempt hands to the persistence callback. */
export interface RegistrationCredentials {
  /** The application id (`client_id`). */
  clientId: string
  /** The application secret (`client_secret`). */
  clientSecret: string
  /** The authorizing user's open id when the platform returned one. */
  openId?: string
}

/** Injectable clock: monotonic wall time plus timer handles with an optional `unref`. */
export interface MachineClock {
  /** Epoch milliseconds. */
  now(): number
  /** Arm one timer; real implementations return `NodeJS.Timeout`. */
  setTimeout(handler: () => void, ms: number): { unref?(): void }
  /** Clear one armed timer. */
  clearTimeout(timer: { unref?(): void }): void
}

/** The real clock; timers unref so a pending poll never holds the process open. */
const defaultClock: MachineClock = {
  now: () => Date.now(),
  setTimeout: (handler, ms) => globalThis.setTimeout(handler, ms),
  clearTimeout: (timer) => globalThis.clearTimeout(timer as NodeJS.Timeout),
}

/** Deps of one machine: transport, hosts, presentation presets, addons and the persistence callback. */
export interface RegistrationMachineDeps {
  /** The `ctx.http` callable form. */
  http: SetupHttp
  /** The Feishu accounts host. */
  accountsDomain: string
  /** The Lark accounts host a brand switch moves to. */
  larkAccountsDomain: string
  /** Per-request timeout in milliseconds. */
  requestTimeoutMs: number
  /** The verification link's `source` suffix. */
  source: string
  /** Application name preset of a create link (`{user}` placeholder allowed). */
  appName?: string
  /** Application description preset of a create link. */
  appDesc?: string
  /** The addons manifest both modes carry. */
  addons: RegistrationAddons
  /** The brand the hosts and the launcher check start on (a poll may switch it). */
  domain: SetupDomain
  /** Persist one successful attempt's credentials; throwing settles `credentials_callback_failed`. */
  onCredentials(credentials: RegistrationCredentials): Promise<void>
  /**
   * Observe one failure the machine converges to the fixed `registration_failed`
   * code (begin transport or protocol violation, link violation, poll transport
   * or protocol violation). Expected terminal states (`denied` / `expired`)
   * never reach it. The error carries the underlying `SetupError` — its message
   * names the violation without response bodies or credentials.
   */
  onError?(error: unknown, phase: 'begin' | 'poll'): void
  /** Clock injection (tests); defaults to the real clock. */
  clock?: MachineClock
}

/** One attempt's bookkeeping. */
interface Attempt {
  /** Monotonic attempt id; a superseded attempt's callbacks check against it. */
  id: number
  /** Aborts in-flight protocol requests of this attempt. */
  controller: AbortController
  /** The start request this attempt serves. */
  request: StartRequest
  /** The brand the attempt currently talks to. */
  domain: SetupDomain
  /** The accounts host the attempt currently polls. */
  accountsDomain: string
  /** Whether the brand switch already happened (it happens once). */
  domainSwitched: boolean
  /** The begin answer's device code. */
  deviceCode?: string | undefined
  /** The current poll interval in milliseconds. */
  intervalMs: number
  /** The QR verification URL, from `qr_ready` until the credentials arrive. */
  qrUrl?: string | undefined
  /** Epoch milliseconds the QR expires at; cleared once the credentials arrive. */
  expiresAt?: number | undefined
  /** The armed poll timer. */
  pollTimer?: { unref?(): void } | undefined
  /** The armed expiry timer. */
  expireTimer?: { unref?(): void } | undefined
}

/**
 * One-at-a-time registration state machine. The public face is `start` /
 * `status` / `cancel` / `dispose`; every state transition clears or rearms the
 * timers exactly once, and the settled guards make a superseded, cancelled or
 * expired attempt ignore its in-flight protocol answers.
 */
export class RegistrationMachine {
  #deps: RegistrationMachineDeps
  #clock: MachineClock
  #attemptSeq = 0
  #active: Attempt | undefined
  #snapshot: RegistrationSnapshot | undefined
  #disposed = false

  constructor(deps: RegistrationMachineDeps) {
    this.#deps = deps
    this.#clock = deps.clock ?? defaultClock
  }

  /**
   * Start one attempt, superseding any previous one: the previous attempt's
   * timers are cleared and its in-flight requests aborted, and its late
   * responses can no longer advance any state. `begin` runs off-thread — the
   * call returns the fresh `starting` snapshot immediately.
   * @param request - the platform, mode and (repair) target application.
   * @returns the fresh snapshot.
   * @throws when the machine is disposed, the mode or the repair target is invalid.
   */
  start(request: StartRequest): RegistrationSnapshot {
    if (this.#disposed) throw new Error('yootun-im-feishu-setup: the machine is disposed')
    if (request.mode !== 'create' && request.mode !== 'repair') {
      throw new Error('yootun-im-feishu-setup: the mode must be create or repair')
    }
    if (request.mode === 'repair' && (request.appId === undefined || request.appId.length === 0)) {
      throw new Error('yootun-im-feishu-setup: a repair attempt requires the target application')
    }
    this.#supersedeActive()
    const attempt: Attempt = {
      id: ++this.#attemptSeq,
      controller: new AbortController(),
      request,
      domain: this.#deps.domain,
      accountsDomain: this.#deps.accountsDomain,
      domainSwitched: false,
      intervalMs: 0,
    }
    this.#active = attempt
    this.#snapshot = this.#makeSnapshot(attempt, 'starting')
    void this.#run(attempt)
    return this.#statusOf(attempt)
  }

  /**
   * The current snapshot, or `undefined` before the first start. Derived
   * fields (remaining seconds) are computed per read.
   * @returns the snapshot, or `undefined` when no attempt was ever started.
   */
  status(): RegistrationSnapshot | undefined {
    return this.#snapshot === undefined ? undefined : this.#statusOf(this.#active)
  }

  /**
   * Cancel the active attempt: terminal `cancelled` (no error — the word is
   * the state), timers cleared, in-flight requests aborted. Without an active
   * attempt this is a no-op.
   * @returns the snapshot after the cancellation.
   */
  cancel(): RegistrationSnapshot | undefined {
    const attempt = this.#active
    if (attempt === undefined) return this.status()
    this.#settle(attempt, 'cancelled')
    attempt.controller.abort()
    return this.status()
  }

  /**
   * Abort and clear everything; the machine rejects further starts.
   */
  dispose(): void {
    this.#disposed = true
    this.#supersedeActive()
  }

  /** Clear one attempt's timers and drop it as active (its late responses are ignored). */
  #supersedeActive(): void {
    const attempt = this.#active
    if (attempt === undefined) return
    this.#clearTimers(attempt)
    this.#active = undefined
    attempt.controller.abort()
  }

  /** Clear both timers of one attempt. */
  #clearTimers(attempt: Attempt): void {
    if (attempt.pollTimer !== undefined) {
      this.#clock.clearTimeout(attempt.pollTimer)
      attempt.pollTimer = undefined
    }
    if (attempt.expireTimer !== undefined) {
      this.#clock.clearTimeout(attempt.expireTimer)
      attempt.expireTimer = undefined
    }
  }

  /** Build one snapshot from an attempt and a state, carrying derived fields per the state. */
  #makeSnapshot(attempt: Attempt, state: RegistrationState, error?: SetupErrorShape): RegistrationSnapshot {
    const qrShown = QR_STATES.includes(state)
    return {
      platform: attempt.request.platform,
      mode: attempt.request.mode,
      ...(attempt.request.mode === 'repair' ? { appId: attempt.request.appId } : {}),
      state,
      ...(qrShown && attempt.qrUrl !== undefined ? { qrUrl: attempt.qrUrl } : {}),
      ...(qrShown && attempt.expiresAt !== undefined ? { expiresAt: attempt.expiresAt } : {}),
      ...(qrShown && attempt.expiresAt !== undefined
        ? { remainingSeconds: Math.max(0, Math.ceil((attempt.expiresAt - this.#clock.now()) / 1000)) }
        : {}),
      ...(state === 'polling' ? { pollIntervalSeconds: Math.round(attempt.intervalMs / 1000) } : {}),
      ...(error !== undefined ? { error } : {}),
    }
  }

  /** Snapshot face used by the public methods (keeps `attempt` plumbing internal). */
  #statusOf(attempt: Attempt | undefined): RegistrationSnapshot {
    if (attempt === undefined || this.#active !== attempt) return this.#snapshot!
    return this.#makeSnapshot(attempt, this.#snapshot!.state, this.#snapshot!.error)
  }

  /** Commit one terminal state for an attempt that is still current. */
  #settle(attempt: Attempt, state: RegistrationState, error?: SetupErrorShape): void {
    if (!this.#isCurrent(attempt)) return
    this.#clearTimers(attempt)
    this.#snapshot = this.#makeSnapshot(attempt, state, error)
    this.#active = undefined
  }

  /** Whether the attempt is still the active one (the settled guard). */
  #isCurrent(attempt: Attempt): boolean {
    return this.#active === attempt && !this.#disposed
  }

  /** Arm one poll timer for the attempt. */
  #armPoll(attempt: Attempt): void {
    if (!this.#isCurrent(attempt)) return
    attempt.pollTimer = this.#clock.setTimeout(() => { void this.#poll(attempt) }, attempt.intervalMs)
    attempt.pollTimer.unref?.()
  }

  /** Arm the QR expiry timer of the attempt. */
  #armExpiry(attempt: Attempt): void {
    if (!this.#isCurrent(attempt) || attempt.expiresAt === undefined) return
    const remaining = attempt.expiresAt - this.#clock.now()
    if (remaining <= 0) return
    attempt.expireTimer = this.#clock.setTimeout(() => { this.#expire(attempt) }, remaining)
    attempt.expireTimer.unref?.()
  }

  /** Local expiry: terminal `expired` and the in-flight poll aborted. */
  #expire(attempt: Attempt): void {
    if (!this.#isCurrent(attempt)) return
    this.#settle(attempt, 'expired', { code: 'expired_token', message: ERROR_MESSAGES.expired_token })
    attempt.controller.abort()
  }

  /** The begin → QR → poll loop of one attempt. */
  async #run(attempt: Attempt): Promise<void> {
    let begin: BeginAnswer
    try {
      begin = await beginRegistration(this.#deps.http, {
        accountsDomain: attempt.accountsDomain,
        timeoutMs: this.#deps.requestTimeoutMs,
        signal: attempt.controller.signal,
      })
    } catch (error: unknown) {
      // 运维日志（onError）与公共收敛分离：原文只进日志，快照仍只带固定文案；
      // 被取代 attempt 的迟到故障不收场、不上报。
      if (!this.#isCurrent(attempt)) return
      this.#deps.onError?.(error, 'begin')
      this.#settle(attempt, 'error', { code: 'registration_failed', message: ERROR_MESSAGES.registration_failed })
      return
    }
    if (!this.#isCurrent(attempt)) return
    attempt.deviceCode = begin.deviceCode
    attempt.intervalMs = begin.intervalSeconds * 1000
    attempt.expiresAt = this.#clock.now() + begin.expiresInSeconds * 1000
    let qrUrl: string
    try {
      qrUrl = buildVerificationUrl(begin, {
        mode: attempt.request.mode,
        ...(attempt.request.mode === 'repair' && attempt.request.appId !== undefined ? { appId: attempt.request.appId } : {}),
        source: this.#deps.source,
        ...(this.#deps.appName !== undefined ? { appName: this.#deps.appName } : {}),
        ...(this.#deps.appDesc !== undefined ? { appDesc: this.#deps.appDesc } : {}),
        addons: this.#deps.addons,
      })
      assertLauncherUrl(qrUrl, {
        domain: attempt.domain,
        ...(attempt.request.mode === 'repair' && attempt.request.appId !== undefined ? { appId: attempt.request.appId } : {}),
      })
    } catch (error: unknown) {
      this.#deps.onError?.(error, 'begin')
      this.#settle(attempt, 'error', { code: 'registration_failed', message: ERROR_MESSAGES.registration_failed })
      return
    }
    if (!this.#isCurrent(attempt)) return
    attempt.qrUrl = qrUrl
    this.#snapshot = this.#makeSnapshot(attempt, 'qr_ready')
    this.#armExpiry(attempt)
    this.#armPoll(attempt)
  }

  /** One poll round; every branch re-checks the settled guard before advancing. */
  async #poll(attempt: Attempt): Promise<void> {
    attempt.pollTimer = undefined
    if (!this.#isCurrent(attempt) || attempt.deviceCode === undefined) return
    this.#snapshot = this.#makeSnapshot(attempt, 'polling')
    let answer: PollAnswer
    try {
      answer = await pollRegistration(this.#deps.http, {
        accountsDomain: attempt.accountsDomain,
        deviceCode: attempt.deviceCode,
        timeoutMs: this.#deps.requestTimeoutMs,
        signal: attempt.controller.signal,
      })
    } catch (error: unknown) {
      if (!this.#isCurrent(attempt)) return
      this.#deps.onError?.(error, 'poll')
      this.#settle(attempt, 'error', { code: 'registration_failed', message: ERROR_MESSAGES.registration_failed })
      return
    }
    // settled 守卫：在途响应到达于取代 / 取消 / 到期之后，不推进状态、不武装定时器。
    if (!this.#isCurrent(attempt)) return
    // 品牌切换先于成功判定（SDK 同序）：答复携带 lark 品牌时改打 Lark accounts
    // 域并立即重投一轮——真正的凭据由切换后的域下发。
    if (answer.kind === 'success' && answer.tenantBrand === 'lark' && !attempt.domainSwitched) {
      attempt.domainSwitched = true
      attempt.domain = 'lark'
      attempt.accountsDomain = this.#deps.larkAccountsDomain
      void this.#poll(attempt)
      return
    }
    switch (answer.kind) {
      case 'pending':
        this.#snapshot = this.#makeSnapshot(attempt, 'polling')
        this.#armPoll(attempt)
        return
      case 'slow_down':
        attempt.intervalMs += SLOW_DOWN_INCREMENT_MS
        this.#snapshot = this.#makeSnapshot(attempt, 'polling')
        this.#armPoll(attempt)
        return
      case 'denied':
        if (answer.code === 'expired_token') {
          this.#settle(attempt, 'expired', { code: 'expired_token', message: ERROR_MESSAGES.expired_token })
        } else {
          this.#settle(attempt, 'error', { code: 'access_denied', message: ERROR_MESSAGES.access_denied })
        }
        attempt.controller.abort()
        return
      case 'success': {
        if (attempt.request.mode === 'repair' && answer.clientId !== attempt.request.appId) {
          this.#settle(attempt, 'error', { code: 'app_mismatch', message: ERROR_MESSAGES.app_mismatch })
          attempt.controller.abort()
          return
        }
        // 成功：先清二维码与到期簿记，再进 saving 等待落盘回调。
        this.#clearTimers(attempt)
        attempt.qrUrl = undefined
        attempt.expiresAt = undefined
        this.#snapshot = this.#makeSnapshot(attempt, 'saving')
        try {
          await this.#deps.onCredentials({
            clientId: answer.clientId,
            clientSecret: answer.clientSecret,
            ...(answer.openId !== undefined ? { openId: answer.openId } : {}),
          })
        } catch {
          if (!this.#isCurrent(attempt)) return
          this.#settle(attempt, 'error', { code: 'credentials_callback_failed', message: ERROR_MESSAGES.credentials_callback_failed })
          return
        }
        if (!this.#isCurrent(attempt)) return
        this.#settle(attempt, 'succeeded')
        return
      }
    }
  }
}
