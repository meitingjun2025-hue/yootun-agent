/**
 * `@yootun/dsh-im-kit` — yootun IM 业务插件的共用门面库：`ctx.im` 能力探测
 * （`probeIm`）、能力缺失错误（`ImCompatError`）、六方法薄转发（`imKit`）、
 * 企微聊天键方案（`wecomKeyScheme`）与 `im_sessions` 键迁移（`remapChatKeys`）。
 * 业务插件只经本库消费 `@deepseek-ai/dsh-im`；适配器与平台细节不入本库。
 * @module @yootun/dsh-im-kit
 */
export { ImCompatError } from './error.ts'
export type { ImCaps } from './probe.ts'
export { probeIm } from './probe.ts'
export type { ImKit } from './facade.ts'
export { imKit } from './facade.ts'
export type { KeyScheme } from './keys.ts'
export { wecomKeyScheme } from './keys.ts'
export type { RemapOptions, RemapReport } from './remap.ts'
export { remapChatKeys } from './remap.ts'
