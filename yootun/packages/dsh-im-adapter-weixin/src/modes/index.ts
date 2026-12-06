/**
 * 微信适配器的模式表（设计规格 5.10）：本期只有纯文本模式。
 * @module @yootun/cordis-plugin-im-adapter-weixin/modes
 */
import type { Mode } from '@deepseek-ai/cordis-plugin-im-core'
import { createWeixinTextMode, type WeixinTextTypes } from './text.ts'

export { createWeixinTextMode } from './text.ts'
export type { WeixinTextTypes } from './text.ts'

/** The mode ids the adapter declares. */
export type WeixinModeId = 'text'

/** The modes the adapter declares, keyed by mode id. */
export type WeixinModes = Record<WeixinModeId, Mode<WeixinTextTypes>>

/** The mode table of one adapter instance (a fresh registry per bot). */
export function createWeixinModes(): WeixinModes {
  return { text: createWeixinTextMode() }
}
