/**
 * 错误形态与分类（设计规格 4.1 / 5.11）。传输层错误以 {@link WeixinApiError}
 * 抛出（错误码、HTTP 状态与平台业务码保留在错误对象上），{@link classify} 把
 * 任意抛出映射到 core 的 `PlatformError` 分类；业务拒绝与畸形响应保留平台原句
 * `weixin <endpoint> answered <ret 或 HTTP 状态>: <消息>`——它是对端给出的唯一
 * 事实描述。日志只记端点名、错误码与 HTTP 状态，不记请求体、响应体与凭据。
 * @module @yootun/cordis-plugin-im-adapter-weixin/errors
 */
import { PlatformError, type PlatformErrorKind } from '@deepseek-ai/cordis-plugin-im-core'

/** 传输层错误码（设计规格 4.1；`stale-token` / `rejected` 是业务拒绝）。 */
export type WeixinApiErrorCode =
  | 'http-error'
  | 'network-error'
  | 'timeout'
  | 'invalid-response'
  | 'stale-token'
  | 'rejected'

/** `-14` 的固定原因文案（设置页原样显示；设计规格 5.11）。 */
export const WEIXIN_STALE_TOKEN_MESSAGE = '微信登录凭据已失效，请解绑后重新扫码接入。'

/**
 * One transport- or business-level failure of an iLink request. The endpoint
 * name, code and platform sentence travel on the error (classification and
 * error-face material); request bodies and credentials never enter it.
 */
export class WeixinApiError extends Error {
  /** Machine-readable failure code. */
  readonly code: WeixinApiErrorCode
  /** HTTP status of an `http-error`. */
  readonly status?: number | undefined
  /** The platform's own business code (`ret` / `errcode`) of a rejection. */
  readonly providerCode?: string | undefined

  constructor(code: WeixinApiErrorCode, message: string, options: { status?: number; providerCode?: string; cause?: unknown } = {}) {
    super(message, options.cause === undefined ? {} : { cause: options.cause })
    this.name = 'WeixinApiError'
    this.code = code
    this.status = options.status
    this.providerCode = options.providerCode
  }
}

/** Whether a thrown value is the `-14` stale-credential rejection. */
export function isStaleTokenError(error: unknown): boolean {
  return error instanceof WeixinApiError && error.code === 'stale-token'
}

/** The publication fact of a classified failure: `no` = refused before sending, `unknown` = the request may have landed. */
type Publication = 'no' | 'unknown'

/** The platform-message semantics the protocol leaves uncoded (design spec §5.11). */
const MESSAGE_SEMANTICS: readonly { pattern: RegExp; kind: PlatformErrorKind }[] = [
  { pattern: /too large|size limit|超出/iu, kind: 'limit' },
  { pattern: /rate limit|too many|频繁/iu, kind: 'rate-limit' },
  { pattern: /permission|forbidden|未互动|prepare failed/iu, kind: 'permission' },
  { pattern: /expired|失效|过期|not exist/iu, kind: 'not-found' },
]

/**
 * The taxonomy kind of one platform sentence. Order follows the §5.11 table, so a sentence matching several rows lands
 * on the first one; `-14` never reaches here (it is the coded fatal above).
 * @param message - the platform's own sentence.
 * @returns the error kind.
 */
function kindOfMessage(message: string): PlatformErrorKind {
  for (const rule of MESSAGE_SEMANTICS) {
    if (rule.pattern.test(message)) return rule.kind
  }
  return 'invalid'
}

/**
 * The taxonomy kind and publication fact of one {@link WeixinApiError}
 * (design spec §5.11): coded `-14` is the fixed fatal; transport failures are
 * retryable with unknown publication; HTTP statuses follow the table; business
 * rejections carry `-2` as permission and otherwise fall to the message
 * semantics.
 * @param error - the transport or business failure.
 * @returns the kind and publication fact.
 */
function kindOfApiError(error: WeixinApiError): { kind: PlatformErrorKind; published: Publication } {
  switch (error.code) {
    case 'stale-token':
      return { kind: 'fatal', published: 'no' }
    case 'network-error':
    case 'timeout':
      return { kind: 'retryable', published: 'unknown' }
    case 'http-error': {
      const status = error.status ?? 0
      if (status === 413) return { kind: 'limit', published: 'no' }
      if (status === 429) return { kind: 'rate-limit', published: 'no' }
      if (status === 401 || status === 403) return { kind: 'permission', published: 'no' }
      if (status === 408 || status === 425 || (status >= 500 && status < 600)) {
        return { kind: 'retryable', published: 'unknown' }
      }
      return { kind: 'invalid', published: 'no' }
    }
    case 'rejected': {
      if (error.providerCode === '-2') return { kind: 'permission', published: 'no' }
      return { kind: kindOfMessage(error.message), published: 'no' }
    }
    case 'invalid-response':
      return { kind: 'invalid', published: 'no' }
  }
}

/**
 * Map anything a platform call raised onto the core taxonomy: a classified
 * `PlatformError` passes through; `-14` becomes the fixed fatal sentence; a
 * cancellation is fatal with unknown publication (the request may already be
 * on the wire); every other transport-level failure is retryable.
 * @param error - the thrown value.
 * @returns the classified error.
 */
export function classify(error: unknown): PlatformError {
  if (PlatformError.is(error)) return error
  // 错误码优先：`WeixinApiError` 的分类不因 cause 里带 AbortError 而漂移——
  // 例如 `timeout`（定时器 abort 的 reason 是 TimeoutError，但传输层可能包一层
  // 带 AbortError cause 的错误）。中止启发式只用于非 `WeixinApiError` 的抛出。
  if (error instanceof WeixinApiError) {
    const { kind, published } = kindOfApiError(error)
    if (error.code === 'stale-token') {
      return new PlatformError('fatal', WEIXIN_STALE_TOKEN_MESSAGE, { code: -14, published, cause: error })
    }
    return new PlatformError(kind, error.message, { published, cause: error })
  }
  if (isAbort(error) || isAbort(causeOf(error))) {
    return new PlatformError('fatal', error instanceof Error ? error.message : 'weixin: the request was cancelled', {
      published: 'unknown',
      cause: error,
    })
  }
  const message = error instanceof Error && error.message !== '' ? error.message : 'weixin: the request failed'
  return new PlatformError('retryable', message, { cause: error, published: 'unknown' })
}

/**
 * Whether a thrown value is a cancellation (`AbortError`, like `fetch`); a request timeout is a `TimeoutError`, not one.
 * @param error - the thrown value.
 * @returns true for an abort.
 */
function isAbort(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

/** The `cause` of a thrown value, when it carries one. */
function causeOf(error: unknown): unknown {
  if (error instanceof Error) return error.cause
  if (typeof error === 'object' && error !== null) return (error as { cause?: unknown }).cause
  return undefined
}

/** Local size refusals that never reached the wire (design spec §5.11, `published: 'no'`). */
export function localLimitError(message: string): PlatformError {
  return new PlatformError('limit', message, { published: 'no' })
}
