/**
 * 错误形态与分类（设计规格 4.1 / 5.11）。传输层错误以 {@link WeixinApiError}
 * 抛出（错误码与 HTTP 状态保留给分类与日志），`classify` 把它映射到 core 的
 * `PlatformError` 分类。本文件是工单 M0 的最小集（`stale-token` 识别 + 兜底
 * 可重试）；5.11 的全表映射随工单 M1 落地。
 * @module @yootun/cordis-plugin-im-adapter-weixin/errors
 */
import { PlatformError } from '@deepseek-ai/cordis-plugin-im-core'

/** 传输层错误码（设计规格 4.1；`stale-token` / `rejected` 是业务拒绝）。 */
export type WeixinApiErrorCode =
  | 'http-error'
  | 'network-error'
  | 'timeout'
  | 'invalid-response'
  | 'stale-token'
  | 'rejected'

/**
 * One transport- or business-level failure of an iLink request. The endpoint
 * name and code travel on the error (log material); request bodies, response
 * bodies and credentials never enter the message.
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

/**
 * Map one platform failure onto the core taxonomy（工单 M0 最小分类）：已分类
 * 错误原样透传；凭据失效（`stale-token`）固定 fatal——重试不可能恢复，解绑重
 * 扫才能恢复；中止的请求可能已在路上（与企微口径一致，`published: 'unknown'`）；
 * 其余传输层失败可重试。全表随工单 M1 落地。
 * @param error - whatever a platform call raised.
 * @returns the classified error.
 */
export function classify(error: unknown): PlatformError {
  if (error instanceof PlatformError) return error
  if (error instanceof WeixinApiError && error.code === 'stale-token') {
    return new PlatformError('fatal', 'weixin: the bot token is no longer valid; unbind and scan again', {
      code: -14,
      cause: error,
      published: 'no',
    })
  }
  const reason = error instanceof Error ? error.message : String(error)
  return new PlatformError('retryable', `weixin: ${reason}`, { cause: error, published: 'unknown' })
}
