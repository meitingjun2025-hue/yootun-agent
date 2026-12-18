/**
 * `@yootun/dsh-im-kit` — yootun IM 业务插件的共用门面库：`ctx.im` 能力探测
 * （`probeIm`）、编码错误（`ImCompatError` / `RemapError`）、六方法薄转发
 * （`imKit`）、企微与微信聊天键方案（`wecomKeyScheme` / `weixinKeyScheme`）、
 * `im_sessions` 键迁移（`remapChatKeys`）、被接管的结构化错误标记
 * （`IM_DISPLACED_ERROR_CODE` / `isDisplacedError`）、工作表情回应目录
 * （`WORKING_REACTIONS` / `reactionsOf` / `messageIdOf`）、错误净化缺省预设
 * 清单（`defaultSanitizeErrorPresets`）与 `/new` 重置欢迎平台目录
 * （`RESET_WELCOME_PLATFORMS`）。业务插件只经本库
 * 消费 `@deepseek-ai/dsh-im`；适配器与平台细节不入本库（平台身份约定除外）。
 * @module @yootun/dsh-im-kit
 */
export { ImCompatError, RemapError } from './error.ts'
export type { ImCaps } from './probe.ts'
export { probeIm } from './probe.ts'
export type { ImKit } from './facade.ts'
export { imKit } from './facade.ts'
export type { KeyScheme } from './keys.ts'
export { wecomKeyScheme, weixinKeyScheme } from './keys.ts'
export { IM_DISPLACED_ERROR_CODE, isDisplacedError } from './displaced.ts'
export type { RemapManualSource, RemapOptions, RemapReport } from './remap.ts'
export { remapChatKeys } from './remap.ts'
export type {
  ImBotCompositionOverrides, ImBotState, ImBotStatus, ImPlatform, ImPlatformCatalogEntry, ImPlatformField,
  ImPlatformSetup, ImStatusResponse,
} from './status.ts'
export type { WorkingReactionSet } from './reactions.ts'
export { WORKING_REACTIONS, messageIdOf, reactionsOf } from './reactions.ts'
export { defaultSanitizeErrorPresets } from './sanitize.ts'
export { RESET_WELCOME_PLATFORMS } from './welcome.ts'
