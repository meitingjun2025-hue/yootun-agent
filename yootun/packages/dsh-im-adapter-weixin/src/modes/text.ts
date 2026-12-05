/**
 * 纯文本模式（设计规格 5.10 的工单 M0 骨架）：平台只收纯文本，一个 draft 就是
 * 一个平台消息、一个 payload。5.10 的完整元素表、分段 `assemble`（1800 字切
 * 分）与 `img` / `file` / `video` / `audio` 部件随工单 M1 / M2 落地；本骨架提
 * 供 `text` / `p` / `br` 的最小可用降级，使模式表非空、core 可走缓冲终态。
 * @module @yootun/cordis-plugin-im-adapter-weixin/modes/text
 */
import { defineMode, ElementRegistry, type LimitViolation, type Mode, type ModeTypes, type Prepared, type RenderContext, type SerializeContext } from '@deepseek-ai/cordis-plugin-im-core'
import { WEIXIN_MAX_TEXT_CHARS } from '../config.ts'

/** One message is one text body; the send stage wraps the payload with the recipient fields. */
export interface WeixinTextTypes extends ModeTypes {
  /** A rendered run of plain text. */
  node: string
  /** One platform message before resource resolution. */
  draft: string
  /** The exact request payload of one platform message. */
  payload: { kind: 'text'; text: string }
}

/**
 * The `text` mode of the weixin adapter. Pure: no resource resolution, no
 * streaming — core publishes the final state in one message.
 * @returns the mode instance.
 */
export function createWeixinTextMode(): Mode<WeixinTextTypes> {
  const elements = new ElementRegistry<WeixinTextTypes>()
    .register('text', el => typeof el.attrs.content === 'string' ? el.attrs.content : '')
    .register('br', () => '\n')
    .register('p', (el, ctx) => ctx.render(el.children).join(''))
  return defineMode<WeixinTextTypes>()({
    id: 'text',
    elements,
    limits: { 'limit.text.chars': WEIXIN_MAX_TEXT_CHARS, 'limit.message.parts': 8 },
    assemble(nodes: string[], _envelope, _ctx: RenderContext<WeixinTextTypes>): string[] {
      return [nodes.join('')]
    },
    serialize(msg: Prepared<string>, _ctx: SerializeContext): { kind: 'text'; text: string } {
      return { kind: 'text', text: msg.draft }
    },
    check(msg: string): LimitViolation[] {
      return msg.length > WEIXIN_MAX_TEXT_CHARS
        ? [{ kind: 'size', key: 'limit.text.chars', limit: WEIXIN_MAX_TEXT_CHARS, actual: msg.length, message: 'the text exceeds the platform limit of 1800 characters' }]
        : []
    },
  })
}
