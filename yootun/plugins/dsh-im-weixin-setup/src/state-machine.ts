/**
 * 扫码接入状态机（设计规格 7.5.1，{@link WeixinSetupMachine}）：一次持有一个
 * attempt，`start` 先中止上一次再开新的、不阻塞；申请二维码成功进入
 * `qr_ready` 后按 35 秒长轮询推进——`scaned` / `scaned_but_redirect` 记已扫
 * 码（后者换接入点）、`need_verifycode` 进入 `awaiting_input` 等配对码、
 * `confirmed` 先清二维码再进 `saving` 等落盘回调、`expired` / 服务端终态 /
 * 本地到期 / 取消 / 协议违约进入各自终态。settled 守卫（与飞书状态机同名约
 * 定）：终态之后到达的在途响应不推进状态、不再武装定时器。快照永不携带凭据
 * 与响应原文，公共错误只带固定 code 与固定文案（包内 locales）。时钟、
 * `setTimeout`、`clearTimeout` 可注入；真实定时器 `unref()` 并在终态清除；
 * `dispose` 中止在途请求并清定时器。
 * @module
 */
import {
  normalizeEndpointFromServer, pollQrStatus, requestQrCode, SetupProtocolError, WEIXIN_QR_BASE_URL,
  type QrStatusAnswer, type SetupHttp,
} from './protocol.ts'
import { setupCopy, type WeixinSetupErrorCode } from './locales.ts'

/** 状态机的全部状态（工单 M3 词表）。 */
export type WeixinSetupState =
  | 'idle'
  | 'starting'
  | 'qr_ready'
  | 'polling'
  | 'awaiting_input'
  | 'saving'
  | 'succeeded'
  | 'expired'
  | 'cancelled'
  | 'error'

/** 快照携带的错误。 */
export interface WeixinSetupErrorShape {
  /** The fixed public code. */
  code: WeixinSetupErrorCode
  /** The fixed copy of that code (never an underlying error's text). */
  message: string
}

/** One status snapshot. Credentials and response bodies never appear here. */
export interface WeixinSetupSnapshot {
  /** The platform of the current or last attempt. */
  platform: 'weixin'
  /** The mode of the current or last attempt. */
  mode: 'create'
  /** The customer label the attempt was started with. */
  label: string
  /** The current state. */
  state: WeixinSetupState
  /** The QR scan address, while the attempt shows one (`qr_ready` / `polling` / `awaiting_input`). */
  qrUrl?: string
  /** Epoch milliseconds when the attempt expires, while it is active and pre-credentials. */
  expiresAt?: number
  /** Seconds until expiry, while the attempt is active and pre-credentials. */
  remainingSeconds?: number
  /** The scanned marker of a `polling` attempt that saw the scan. */
  detail?: 'scanned'
  /** The terminal error, for the states that carry one. */
  error?: WeixinSetupErrorShape
}

/** The states that carry a QR link (cleared before `saving` and every terminal state). */
const QR_STATES: readonly WeixinSetupState[] = ['qr_ready', 'polling', 'awaiting_input']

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

/**
 * The local credentials of already-bound weixin accounts (design spec 7.5.1):
 * the registry's weixin records, resolved through the credential service,
 * resolution failures skipped, deduplicated, at most the last 10. Empty until
 * the first binding exists.
 */
export type LocalTokensFace = () => Promise<string[]>

/**
 * Persist one successful attempt's credentials (design spec 7.5.2). Throwing
 * {@link CredentialsIncompleteError} (the shape guard of the callback's own
 * inputs) or any other error (any storage failure) settles the attempt's
 * `error` state with the matching fixed code.
 */
export interface CredentialsCallback {
  (credentials: {
    /** The binding token (`bot_token`). */
    botToken: string
    /** The platform bot id (`ilink_bot_id`). */
    botId: string
    /** The binding user (`ilink_user_id`). */
    ownerUserId: string
    /** The endpoint of this attempt (validated, trailing slash). */
    baseUrl: string
    /** The customer label of the attempt. */
    label: string
  }): Promise<void>
}

/** Deps of one machine: transport, timings, the local-token face and the persistence callback. */
export interface WeixinSetupMachineDeps {
  /** The `ctx.http` callable form. */
  http: SetupHttp
  /** QR validity floor in milliseconds (the client-side fallback; the platform's `expired` answer rules). */
  qrTtlMs: number
  /** Per-request timeout of the QR request, in milliseconds. */
  requestTimeoutMs: number
  /** Long-poll timeout of the status polling, in milliseconds. */
  pollTimeoutMs: number
  /** Consecutive transport failures of the polling phase before the attempt fails. */
  maxPollFailures: number
  /** Waits after a poll failure; beyond the last entry the last value applies. */
  pollRetryDelaysMs: readonly number[]
  /** The local tokens of already-bound accounts (design spec 7.5.1). */
  localTokens: LocalTokensFace
  /** Persist one successful attempt; throwing settles the callback-failure states. */
  onCredentials: CredentialsCallback
  /** Copy language of the snapshot's fixed error messages (design spec §10; default `zh`). */
  locale: 'zh' | 'en'
  /**
   * Observe one failure the machine converged to a fixed code (QR request,
   * poll transport, protocol violation, callback failure). Expected terminal
   * states (`expired` / `cancelled` / `already_bound` / `verify_code_blocked`)
   * never reach it. The error's message names the violation without response
   * bodies or credentials. Must not throw — the machine shields itself (see
   * `#observe`); throwing inside would be swallowed and the attempt still
   * settles.
   */
  onError?(error: unknown, phase: 'qr' | 'poll' | 'callback'): void
  /** Clock injection (tests); defaults to the real clock. */
  clock?: MachineClock
}

/** One attempt's bookkeeping. */
interface Attempt {
  /** Monotonic attempt id; a superseded attempt's callbacks check against it. */
  id: number
  /** Aborts in-flight protocol requests of this attempt. */
  controller: AbortController
  /** The customer label this attempt serves. */
  label: string
  /** The endpoint the attempt currently polls (normalized, trailing slash). */
  baseUrl: string
  /** The QR request answer's polling token. */
  qrcode?: string | undefined
  /** The scan address, from `qr_ready` until the credentials arrive. */
  qrUrl?: string | undefined
  /** Epoch milliseconds the QR expires at; cleared once the credentials arrive. */
  expiresAt?: number | undefined
  /** Whether the attempt already saw the scan (`detail: 'scanned'`). */
  scanned: boolean
  /** The pairing code riding the next poll (`awaiting_input` → `polling`; `wait` keeps it, per dsh-im). */
  pendingCode?: string | undefined
  /** Consecutive transport failures of the polling phase. */
  pollFailures: number
  /** The armed poll timer. */
  pollTimer?: { unref?(): void } | undefined
  /** The armed retry timer (a poll failure's backoff wait). */
  retryTimer?: { unref?(): void } | undefined
  /** The armed expiry timer. */
  expireTimer?: { unref?(): void } | undefined
}

/** A verify-code submit on a state other than `awaiting_input` (the input route's 409). */
export class WeixinSetupStateError extends Error {
  constructor() {
    super('yootun-im-weixin-setup: the pairing code requires an awaiting_input attempt')
    this.name = 'WeixinSetupStateError'
  }
}

/** The persistence callback's input-shape failure (design spec 7.5.2 step 1). */
export class CredentialsIncompleteError extends Error {
  constructor() {
    super('yootun-im-weixin-setup: the confirmed credentials are incomplete')
    this.name = 'CredentialsIncompleteError'
  }
}

/**
 * One-at-a-time binding state machine. The public face is `start` /
 * `submitVerifyCode` / `status` / `cancel` / `dispose`; every transition clears
 * or rearms the timers exactly once, and the settled guards make a superseded,
 * cancelled or expired attempt ignore its in-flight protocol answers.
 */
export class WeixinSetupMachine {
  #deps: WeixinSetupMachineDeps
  #clock: MachineClock
  #attemptSeq = 0
  #active: Attempt | undefined
  #snapshot: WeixinSetupSnapshot | undefined
  #disposed = false

  constructor(deps: WeixinSetupMachineDeps) {
    this.#deps = deps
    this.#clock = deps.clock ?? defaultClock
  }

  /**
   * Start one attempt, superseding any previous one: the previous attempt's
   * timers are cleared and its in-flight requests aborted, and its late
   * responses can no longer advance any state. The QR request runs
   * off-thread — the call returns the fresh `starting` snapshot immediately.
   * @param request - the customer label of the attempt (validated by the route).
   * @returns the fresh snapshot.
   * @throws when the machine is disposed.
   */
  start(request: { label: string }): WeixinSetupSnapshot {
    if (this.#disposed) throw new Error('yootun-im-weixin-setup: the machine is disposed')
    this.#supersedeActive()
    const attempt: Attempt = {
      id: ++this.#attemptSeq,
      controller: new AbortController(),
      label: request.label,
      baseUrl: WEIXIN_QR_BASE_URL,
      scanned: false,
      pollFailures: 0,
    }
    this.#active = attempt
    this.#snapshot = this.#makeSnapshot(attempt, 'starting')
    void this.#run(attempt)
    return this.#statusOf(attempt)
  }

  /**
   * Submit the pairing code of an `awaiting_input` attempt: the code rides the
   * next poll (`verify_code` parameter) and the attempt returns to `polling`.
   * @param code - the pairing code; surrounding whitespace is trimmed here so
   *   the machine carries exactly what the poll query needs.
   * @returns the snapshot after the submission.
   * @throws {WeixinSetupStateError} when no active attempt is in `awaiting_input`.
   */
  submitVerifyCode(code: string): WeixinSetupSnapshot {
    const attempt = this.#active
    if (this.#disposed || attempt === undefined || this.#snapshot?.state !== 'awaiting_input') {
      throw new WeixinSetupStateError()
    }
    attempt.pendingCode = code.trim()
    this.#snapshot = this.#makeSnapshot(attempt, 'polling')
    this.#armPoll(attempt, 0)
    return this.#statusOf(attempt)
  }

  /**
   * The current snapshot, or `undefined` before the first start. Derived
   * fields (remaining seconds) are computed per read.
   * @returns the snapshot, or `undefined` when no attempt was ever started.
   */
  status(): WeixinSetupSnapshot | undefined {
    return this.#snapshot === undefined ? undefined : this.#statusOf(this.#active)
  }

  /**
   * Cancel the active attempt: terminal `cancelled` (no error — the word is
   * the state), timers cleared, in-flight requests aborted. Without an active
   * attempt this is a no-op.
   * @returns the snapshot after the cancellation.
   */
  cancel(): WeixinSetupSnapshot | undefined {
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

  /** Clear all timers of one attempt. */
  #clearTimers(attempt: Attempt): void {
    for (const key of ['pollTimer', 'retryTimer', 'expireTimer'] as const) {
      const timer = attempt[key]
      if (timer !== undefined) {
        this.#clock.clearTimeout(timer)
        attempt[key] = undefined
      }
    }
  }

  /** Build one snapshot from an attempt and a state, carrying derived fields per the state. */
  #makeSnapshot(attempt: Attempt, state: WeixinSetupState, error?: WeixinSetupErrorShape): WeixinSetupSnapshot {
    const qrShown = QR_STATES.includes(state)
    return {
      platform: 'weixin',
      mode: 'create',
      label: attempt.label,
      state,
      ...(qrShown && attempt.qrUrl !== undefined ? { qrUrl: attempt.qrUrl } : {}),
      ...(qrShown && attempt.expiresAt !== undefined ? { expiresAt: attempt.expiresAt } : {}),
      ...(qrShown && attempt.expiresAt !== undefined
        ? { remainingSeconds: Math.max(0, Math.ceil((attempt.expiresAt - this.#clock.now()) / 1000)) }
        : {}),
      ...(state === 'polling' && attempt.scanned ? { detail: 'scanned' as const } : {}),
      ...(error !== undefined ? { error } : {}),
    }
  }

  /** Snapshot face used by the public methods (keeps `attempt` plumbing internal). */
  #statusOf(attempt: Attempt | undefined): WeixinSetupSnapshot {
    if (attempt === undefined || this.#active !== attempt) return this.#snapshot!
    return this.#makeSnapshot(attempt, this.#snapshot!.state, this.#snapshot!.error)
  }

  /** Commit one terminal state for an attempt that is still current. */
  #settle(attempt: Attempt, state: WeixinSetupState, error?: WeixinSetupErrorShape): void {
    if (!this.#isCurrent(attempt)) return
    this.#clearTimers(attempt)
    this.#snapshot = this.#makeSnapshot(attempt, state, error)
    this.#active = undefined
  }

  /** Whether the attempt is still the active one (the settled guard). */
  #isCurrent(attempt: Attempt): boolean {
    return this.#active === attempt && !this.#disposed
  }

  /** The fixed copy of one public error code in the configured language. */
  #copy(code: WeixinSetupErrorCode): string {
    return setupCopy(this.#deps.locale, code)
  }

  /**
   * Observe one failure. The observer is shielded: a throwing implementation
   * (or a throwing logger behind it) must not strand the attempt mid-state or
   * escape as an unhandled rejection — the caller settles right after, and
   * this call's own failure is dropped.
   * @param error - the observed failure.
   * @param phase - the protocol phase the failure belongs to.
   */
  #observe(error: unknown, phase: 'qr' | 'poll' | 'callback'): void {
    try {
      this.#deps.onError?.(error, phase)
    } catch (_observerThrew) {
      // 观察者不得影响状态机收敛：吞掉自身异常，随后的 #settle 照常落终态。
    }
  }

  /** Arm one poll timer for the attempt after `delayMs` (0 = immediately). */
  #armPoll(attempt: Attempt, delayMs: number): void {
    if (!this.#isCurrent(attempt)) return
    attempt.pollTimer = this.#clock.setTimeout(() => {
      attempt.pollTimer = undefined
      void this.#poll(attempt)
    }, delayMs)
    attempt.pollTimer.unref?.()
  }

  /** Arm the QR expiry timer of the attempt. */
  #armExpiry(attempt: Attempt): void {
    if (!this.#isCurrent(attempt) || attempt.expiresAt === undefined) return
    const remaining = attempt.expiresAt - this.#clock.now()
    if (remaining <= 0) return
    attempt.expireTimer = this.#clock.setTimeout(() => {
      attempt.expireTimer = undefined
      this.#expire(attempt)
    }, remaining)
    attempt.expireTimer.unref?.()
  }

  /** Local expiry: terminal `expired` and the in-flight poll aborted. */
  #expire(attempt: Attempt): void {
    if (!this.#isCurrent(attempt)) return
    this.#settle(attempt, 'expired')
    attempt.controller.abort()
  }

  /** The begin → QR → poll loop of one attempt. */
  async #run(attempt: Attempt): Promise<void> {
    let localTokens: string[]
    try {
      localTokens = await this.#deps.localTokens()
    } catch (error: unknown) {
      // registry.list() 是同步内存读，抛错属异常组合：按空清单继续申请（清单
      // 只是识别已绑定账号的辅助面，不是申请的前提），失败经 onError 记日志。
      if (!this.#isCurrent(attempt)) return
      this.#observe(error, 'qr')
      localTokens = []
    }
    if (!this.#isCurrent(attempt)) return
    let qrcode: string
    let qrUrl: string
    try {
      const answer = await requestQrCode(this.#deps.http, {
        localTokens,
        timeoutMs: this.#deps.requestTimeoutMs,
        signal: attempt.controller.signal,
      })
      qrcode = answer.qrcode
      qrUrl = answer.qrUrl
    } catch (error: unknown) {
      // 运维日志（onError）与公共收敛分离：原文只进日志，快照仍只带固定文案；
      // 被取代 attempt 的迟到故障不收场、不上报。业务拒绝（errcode 非 0）与传
      // 输失败收敛 qr_request_rejected（设计规格 7.5.1「申请被拒 / 传输失败」）；
      // 响应形态违约（缺字段、扫码地址不过校验、非 JSON）收敛 invalid_response。
      if (!this.#isCurrent(attempt)) return
      this.#observe(error, 'qr')
      const malformed = error instanceof SetupProtocolError && error.kind === 'invalid' && !error.rejected
      const code: WeixinSetupErrorCode = malformed ? 'invalid_response' : 'qr_request_rejected'
      this.#settle(attempt, 'error', { code, message: this.#copy(code) })
      return
    }
    if (!this.#isCurrent(attempt)) return
    attempt.qrcode = qrcode
    attempt.qrUrl = qrUrl
    attempt.expiresAt = this.#clock.now() + this.#deps.qrTtlMs
    this.#snapshot = this.#makeSnapshot(attempt, 'qr_ready')
    this.#armExpiry(attempt)
    this.#armPoll(attempt, 0)
  }

  /** The backoff wait of one poll failure (`pollRetryDelaysMs`, last entry repeats). */
  #retryDelayMs(attempt: Attempt): number {
    const delays = this.#deps.pollRetryDelaysMs
    if (delays.length === 0) return 0
    const index = Math.min(attempt.pollFailures - 1, delays.length - 1)
    return delays[Math.max(0, index)] ?? 0
  }

  /** One poll round; every branch re-checks the settled guard before advancing. */
  async #poll(attempt: Attempt): Promise<void> {
    if (!this.#isCurrent(attempt) || attempt.qrcode === undefined) return
    this.#snapshot = this.#makeSnapshot(attempt, 'polling')
    let answer: QrStatusAnswer
    try {
      answer = await pollQrStatus(this.#deps.http, {
        baseUrl: attempt.baseUrl,
        qrcode: attempt.qrcode,
        ...(attempt.pendingCode !== undefined ? { verifyCode: attempt.pendingCode } : {}),
        timeoutMs: this.#deps.pollTimeoutMs,
        signal: attempt.controller.signal,
      })
    } catch (error: unknown) {
      if (!this.#isCurrent(attempt)) return
      if (!(error instanceof SetupProtocolError)) {
        this.#observe(error, 'poll')
        this.#settle(attempt, 'error', { code: 'poll_failed', message: this.#copy('poll_failed') })
        return
      }
      // 协议违约（未知 status、非 JSON 体、换用的端点不可信）：立即 invalid_response。
      if (error.kind === 'invalid') {
        this.#observe(error, 'poll')
        this.#settle(attempt, 'error', { code: 'invalid_response', message: this.#copy('invalid_response') })
        return
      }
      // 长轮询到点（timeout）是一次空答复：按 `wait` 继续轮询，不计失败；
      // 待提交的配对码保留（dsh-im 同口径：超时不是对码的否定）。
      if (error.kind === 'timeout') {
        this.#snapshot = this.#makeSnapshot(attempt, 'polling')
        this.#armPoll(attempt, 0)
        return
      }
      const transport = error.transport
      const status = transport?.kind === 'http' ? transport.status : 0
      const retryable = transport !== undefined && transport.kind !== 'http'
        || (status === 408 || status === 429 || status >= 500)
      if (!retryable) {
        // HTTP 4xx：确定性拒绝，立即失败（设计规格 7.5.1）。
        this.#observe(error, 'poll')
        this.#settle(attempt, 'error', { code: 'poll_failed', message: this.#copy('poll_failed') })
        return
      }
      attempt.pollFailures += 1
      if (attempt.pollFailures >= this.#deps.maxPollFailures) {
        this.#observe(error, 'poll')
        this.#settle(attempt, 'error', { code: 'poll_failed', message: this.#copy('poll_failed') })
        return
      }
      const delayMs = this.#retryDelayMs(attempt)
      attempt.retryTimer = this.#clock.setTimeout(() => {
        attempt.retryTimer = undefined
        void this.#poll(attempt)
      }, delayMs)
      attempt.retryTimer.unref?.()
      return
    }
    // settled 守卫：在途响应到达于取代 / 取消 / 到期之后，不推进状态、不武装定时器。
    if (!this.#isCurrent(attempt)) return
    attempt.pollFailures = 0
    await this.#applyStatus(attempt, answer)
  }

  /** Apply one validated status answer to the attempt (the poll state table of design spec 7.5.1). */
  async #applyStatus(attempt: Attempt, answer: QrStatusAnswer): Promise<void> {
    switch (answer.status) {
      case 'wait':
        // 尚无人扫码：已提交的配对码保留（dsh-im 同口径），继续轮询。
        this.#snapshot = this.#makeSnapshot(attempt, 'polling')
        this.#armPoll(attempt, 0)
        return
      case 'scaned':
        attempt.pendingCode = undefined
        attempt.scanned = true
        this.#snapshot = this.#makeSnapshot(attempt, 'polling')
        this.#armPoll(attempt, 0)
        return
      case 'need_verifycode':
        attempt.pendingCode = undefined
        this.#snapshot = this.#makeSnapshot(attempt, 'awaiting_input')
        return
      case 'verify_code_blocked':
        this.#settle(attempt, 'error', { code: 'verify_code_blocked', message: this.#copy('verify_code_blocked') })
        attempt.controller.abort()
        return
      case 'expired':
        this.#settle(attempt, 'expired')
        attempt.controller.abort()
        return
      case 'scaned_but_redirect': {
        // 换接入点：`redirect_host` 补 scheme 后过完整接入点校验；不过 → invalid_response。
        const host = answer.redirectHost ?? ''
        try {
          attempt.baseUrl = normalizeEndpointFromServer(host)
        } catch (error: unknown) {
          this.#observe(error, 'poll')
          this.#settle(attempt, 'error', { code: 'invalid_response', message: this.#copy('invalid_response') })
          return
        }
        attempt.pendingCode = undefined
        attempt.scanned = true
        this.#snapshot = this.#makeSnapshot(attempt, 'polling')
        this.#armPoll(attempt, 0)
        return
      }
      case 'binded_redirect':
        // 该状态不返回主键、本机无从判定对应哪条记录：文案不区分本机是否已有记录。
        this.#settle(attempt, 'error', { code: 'already_bound', message: this.#copy('already_bound') })
        attempt.controller.abort()
        return
      case 'confirmed': {
        // 凭据三件套缺任一 → credentials_incomplete，不落盘；`baseurl` 可选——
        // 缺失沿用本次尝试的当前接入点，存在时按接入点校验（不带 scheme 先补）。
        const { botToken, botId, ownerUserId, baseUrl } = answer
        if (botToken === undefined || botId === undefined || ownerUserId === undefined) {
          this.#settle(attempt, 'error', { code: 'credentials_incomplete', message: this.#copy('credentials_incomplete') })
          return
        }
        let endpoint = attempt.baseUrl
        if (baseUrl !== undefined) {
          try {
            endpoint = normalizeEndpointFromServer(baseUrl)
          } catch (error: unknown) {
            this.#observe(error, 'poll')
            this.#settle(attempt, 'error', { code: 'invalid_response', message: this.#copy('invalid_response') })
            return
          }
        }
        // 成功：先清二维码与到期簿记，再进 saving 等待落盘回调。
        this.#clearTimers(attempt)
        attempt.qrUrl = undefined
        attempt.expiresAt = undefined
        this.#snapshot = this.#makeSnapshot(attempt, 'saving')
        try {
          await this.#deps.onCredentials({ botToken, botId, ownerUserId, baseUrl: endpoint, label: attempt.label })
        } catch (error: unknown) {
          if (!this.#isCurrent(attempt)) return
          this.#observe(error, 'callback')
          const code = error instanceof CredentialsIncompleteError ? 'credentials_incomplete' : 'credentials_callback_failed'
          this.#settle(attempt, 'error', { code, message: this.#copy(code) })
          return
        }
        if (!this.#isCurrent(attempt)) return
        this.#settle(attempt, 'succeeded')
        return
      }
    }
  }
}
