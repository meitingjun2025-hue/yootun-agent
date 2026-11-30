/**
 * yootun IM 门面的能力缺失错误：宿主未挂载 `@deepseek-ai/dsh-im` 或其版本缺少
 * 某项能力时由 `imKit` 方法抛出，调用方按 `code` 降级（设计规格第 11 节）。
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
