/**
 * yootun IM 门面自抛的编码错误：能力缺失（`ImCompatError`）与迁移入口参数
 * 无效（`RemapError`）。两类都带稳定 `code`，调用方按 `code` 分流降级或改
 * 参（设计规格第 6、11 节）。
 * @module @yootun/dsh-im-kit/src/error
 */
import { HarnessError } from '@deepseek-ai/dsh-error'

/**
 * The one failure the facade raises itself: a capability the caller asked for is absent from the mounted IM host.
 * Route on `code`; the message names the missing capability for the operator.
 */
export class ImCompatError extends HarnessError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, 'YOOTUN_IM_CAP_MISSING', options)
  }
}

/**
 * The failure {@link remapChatKeys} raises for a mis-specified migration: a `from` scheme without parsers, or a
 * context without a mounted storage domain. Route on `code`; the message names the fix for the operator.
 */
export class RemapError extends HarnessError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, 'YOOTUN_IM_REMAP_INVALID', options)
  }
}
