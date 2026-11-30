/**
 * 模式表（设计规格 5.8）：`markdown`（企业微信 markdown 方言 + 20480 字节校验
 * + 流式刷新间隔声明）与 `card`（`button_interaction` 模板卡）。`card` 懒构建
 * ——从不渲染卡片的机器人不建它的元素表。`modeOrder` 在 `bot.ts` 声明为
 * `['markdown', 'card']`：卡片只在内容带按钮（markdown 会降级按钮）时由 core
 * 的降级计分选中。
 * @module @yootun/cordis-plugin-im-adapter-wecom/modes
 */
import type { Mode } from '@deepseek-ai/cordis-plugin-im-core'
import type { WecomConfig } from '../config.ts'
import { createWecomCardMode } from './card.ts'
import { createWecomMarkdownMode } from './markdown.ts'

/** Mode ids of the wecom adapter. */
export type WecomModeId = 'markdown' | 'card'

/** The adapter's modes keyed by mode id. */
export type WecomModes = Record<WecomModeId, Mode<any>>

/** The parts of {@link WecomConfig} the modes read. */
export type WecomModesConfig = Pick<WecomConfig, 'stream' | 'cards'>

/**
 * Build the two modes from the adapter configuration: markdown eagerly, card lazily.
 * @param config - the adapter configuration (`stream.intervalMs` declares the stream floor, `cards.buttons`
 *   declares the action button variant).
 * @returns the mode table.
 */
export function createWecomModes(config: WecomModesConfig): WecomModes {
  const modes: Partial<WecomModes> = {
    markdown: createWecomMarkdownMode({ streamIntervalMs: config.stream.intervalMs }),
  }
  Object.defineProperty(modes, 'card', {
    enumerable: true,
    configurable: true,
    get: () => createWecomCardMode({ buttons: config.cards.buttons }),
  })
  return modes as WecomModes
}

export { createWecomMarkdownMode, escapeWecomMd, escapeBlockStart, WECOM_MARKDOWN_BYTES } from './markdown.ts'
export { createWecomCardMode, cardButtonStyle, serializeCard, WECOM_CARD_TITLE_CHARS, WECOM_CARD_DESC_CHARS, WECOM_CARD_BUTTONS_ROW, WECOM_CARD_TASK_ID_PATTERN } from './card.ts'
export type {
  WecomMdModeConfig, WecomMdTypes, WecomMdNode, WecomMdDraft, WecomMdInline, WecomMdLine,
} from './markdown.ts'
export type { WecomCardModeConfig, WecomCardTypes, WecomCardNode, WecomCardDraft } from './card.ts'
