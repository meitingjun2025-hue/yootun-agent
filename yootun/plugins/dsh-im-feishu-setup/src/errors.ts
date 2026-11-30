/**
 * Setup 层的错误类型：协议与校验失败统一走 {@link SetupError}，消息只描述
 * 违规本身，不携带任何响应原文、凭据或链接参数。对设置页的公共错误收敛由
 * 状态机与路由完成（固定 code + 固定文案），本类型只在进程内流转。
 * @module
 */

/** SetupError 的来源层。 */
export type SetupErrorKind = 'protocol' | 'verify'

/**
 * One protocol or verify failure inside the setup flow. The message names the
 * violation only — response bodies, credentials and URL parameters never
 * enter it; the route layer maps kinds to the fixed public reason codes.
 */
export class SetupError extends Error {
  /** The layer that raised the error (`'protocol'` wire violations, `'verify'` manual-binding checks). */
  kind: SetupErrorKind
  /** The fixed public reason a verify failure maps to; absent for protocol errors. */
  reason?: VerifyFailureReason | undefined
  /** The platform's numeric code of a verify failure, when the platform answered one. */
  platformCode?: number | undefined

  constructor(kind: SetupErrorKind, message: string, options?: { reason?: VerifyFailureReason; platformCode?: number }) {
    super(`yootun-im-feishu-setup: ${message}`)
    this.name = 'SetupError'
    this.kind = kind
    this.reason = options?.reason
    this.platformCode = options?.platformCode
  }
}

/** The fixed public reasons a manual-binding verify can fail with. */
export type VerifyFailureReason = 'invalid_credentials' | 'bot_unavailable' | 'verify_failed'
