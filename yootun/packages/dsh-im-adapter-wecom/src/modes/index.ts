/**
 * 模式表（设计规格 5.8）：`markdown` 与 `card` 两个模式。M0 只提供占位模式——
 * 元素注册表、方言序列化、字节数校验随 M2 实现；占位模式在任何渲染路径上
 * 显式失败（`invalid`），不留静默空输出。
 * @module @yootun/cordis-plugin-im-adapter-wecom/modes
 */
import { ElementRegistry, PlatformError, type Mode, type ModeTypes } from '@deepseek-ai/cordis-plugin-im-core'

/** Mode ids of the wecom adapter. */
export type WecomModeId = 'markdown' | 'card'

/** Node / draft / payload vocabulary of the two wecom modes (filled in by M2). */
export interface WecomModeTypes extends ModeTypes {
  node: string
  draft: string
  payload: unknown
}

/** The adapter's modes keyed by mode id. */
export type WecomModes = Record<WecomModeId, Mode<WecomModeTypes>>

/**
 * One placeholder mode: no elements, no limits, and explicit `invalid` failures on every render path.
 * @param id - mode id.
 * @returns the mode.
 */
function stubMode(id: WecomModeId): Mode<WecomModeTypes> {
  const elements = new ElementRegistry<WecomModeTypes>() as ElementRegistry<WecomModeTypes, never>
  return {
    id,
    elements,
    limits: {},
    assemble: () => { throw new PlatformError('invalid', `wecom: mode "${id}" is not implemented until M2`) },
    serialize: () => { throw new PlatformError('invalid', `wecom: mode "${id}" is not implemented until M2`) },
  }
}

/**
 * Build the two placeholder modes; M2 replaces the bodies per design spec §5.8
 * (markdown dialect + 20480-byte check, template card with `button[type=action]`).
 * @returns the mode table.
 */
export function createWecomModes(): WecomModes {
  return { markdown: stubMode('markdown'), card: stubMode('card') }
}
