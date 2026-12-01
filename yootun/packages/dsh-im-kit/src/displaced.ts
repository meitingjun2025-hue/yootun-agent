/**
 * 被接管（displaced）的结构化标记：适配器把「另一部署接管连接」的失败以携带
 * `IM_DISPLACED_ERROR_CODE` 的 `PlatformError` 留在 `bot.error`，宿主的状态投影
 * 据此识别 displaced，不依赖错误消息措辞。取值是宿主与适配器之间的私有约定，
 * 不是任何平台的错误码。
 * @module @yootun/dsh-im-kit/src/displaced
 */
import { PlatformError } from '@deepseek-ai/cordis-plugin-im-core'

/** 结构化 displaced 标记（`PlatformError.code` 的取值；宿主与适配器之间的私有约定）。 */
export const IM_DISPLACED_ERROR_CODE = 'displaced'

/**
 * Whether one error marks a bot as displaced (its connection taken over by
 * another deployment): a `PlatformError` carrying {@link IM_DISPLACED_ERROR_CODE}.
 * @param error - the value a bot left on `bot.error`.
 * @returns whether the error is the structured displaced marker.
 */
export function isDisplacedError(error: unknown): boolean {
  return PlatformError.is(error) && error.code === IM_DISPLACED_ERROR_CODE
}
