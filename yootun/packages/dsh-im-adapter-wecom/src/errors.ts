/**
 * 企微平台错误与核心错误分类（设计规格 5.10）：平台回执的 `errcode` / `errmsg`
 * 映射到 core `PlatformError` 分类；平台原句 `wecom <cmd> answered <errcode>:
 * <errmsg>` 一律保留——它是对端给出的唯一事实描述。分类只读回执字段本身，
 * 不预测聊天能力：同一命令在不同会话可能被不同原因拒绝。
 * @module @yootun/cordis-plugin-im-adapter-wecom/errors
 */
import { PlatformError, type PlatformErrorKind } from '@deepseek-ai/cordis-plugin-im-core'

/** 流式消息超过 10 分钟窗后被拒绝的 errcode（刷新与终态都被平台拒收）。 */
export const WECOM_STREAM_EXPIRED = 846608

/** 每会话频率限制的 errcode（30 条/分钟、1000 条/小时）。 */
export const WECOM_RATE_LIMIT = 45009

/**
 * Classify one non-0 platform receipt onto the core taxonomy, keeping the
 * platform's own sentence as the message.
 * @param cmd - the command the receipt answers.
 * @param errcode - the platform errcode.
 * @param errmsg - the platform message.
 * @returns the classified error; `published: 'no'` (the platform answered, nothing went out).
 */
export function classifyReceipt(cmd: string, errcode: number, errmsg: string): PlatformError {
  return new PlatformError(kindOfReceipt(errcode, errmsg), `wecom ${cmd} answered ${errcode}: ${errmsg}`, {
    code: errcode,
    published: 'no',
  })
}

/**
 * The {@link PlatformErrorKind} of one receipt: the documented errcodes first,
 * then the message semantics of the refusals the protocol leaves uncoded
 * (permission, expired `req_id`, size) and `invalid` for the rest.
 * @param errcode - the platform errcode.
 * @param errmsg - the platform message.
 * @returns the error kind.
 */
export function kindOfReceipt(errcode: number, errmsg: string): PlatformErrorKind {
  if (errcode === WECOM_STREAM_EXPIRED) return 'limit'
  if (errcode === WECOM_RATE_LIMIT) return 'rate-limit'
  if (/频率|频繁|\brate\b|frequency|too many|限流/iu.test(errmsg)) return 'rate-limit'
  if (/权限|许可|permission|forbid|denied|not allowed|未互动|先发消息|互动|interactive/iu.test(errmsg)) return 'permission'
  if (/req_id|过期|失效|expired|不存在|not exist|unknown req/iu.test(errmsg)) return 'not-found'
  if (/超[出过限]|exceed|too large|too long|超出限制|内容过长/iu.test(errmsg)) return 'limit'
  return 'invalid'
}

/**
 * Map anything a platform call raised onto the core taxonomy: a classified
 * `PlatformError` (receipts, queue refusals, local limit checks) passes
 * through; a cancellation is fatal with unknown publication (the request may
 * already be on the wire); every transport-level failure is retryable.
 * @param error - the thrown value.
 * @returns the classified error.
 */
export function classify(error: unknown): PlatformError {
  if (PlatformError.is(error)) return error
  if (isAbort(error) || isAbort((error as { cause?: unknown } | undefined)?.cause)) {
    const published = (error as { published?: 'no' | 'unknown' } | undefined)?.published
    return new PlatformError('fatal', error instanceof Error ? error.message : 'the request was cancelled', {
      published: published ?? 'unknown',
      cause: error,
    })
  }
  const message = error instanceof Error && error.message ? error.message : 'wecom request failed'
  return new PlatformError('retryable', message, { cause: error })
}

/**
 * Whether a thrown value is a cancellation (`AbortError`, like `fetch`); a receipt timeout is not one.
 * @param error - the thrown value.
 * @returns true for an abort.
 */
function isAbort(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}
