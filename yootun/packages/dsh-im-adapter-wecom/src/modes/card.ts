/**
 * 企微 **card** 模式（`msgtype: 'template_card'`，`card_type: 'button_interaction'`，
 * 设计规格 5.8）：正文进入 `main_title.title` 与 `main_title.desc`（官方建议
 * 上限分别为 26 / 30 字，超出在字边界内截断并体现在降级报告），动作按钮进入
 * `button_list`（`key` = 按钮 id、`text`、`style` 1–4 按主题映射）。本模式只
 * 声明 `button[type=action]`——平台按钮只支持回调，链接与输入按钮经 core
 * fallback 降级为文本。`task_id` 在 `serialize` 生成（平台字符集
 * `[0-9A-Za-z_-@]`、≤128 字节、同一机器人不重复），卡片点击更新由
 * `send.ts` 用事件里的 `task_id` 改写。模式没有 `diff`：每次发布都是整张卡。
 * @module @yootun/cordis-plugin-im-adapter-wecom/modes/card
 */
import { defineMode, ElementRegistry, type LimitViolation, type Mode, type ModeTypes, type Prepared, type RenderContext, type SerializeContext } from '@deepseek-ai/cordis-plugin-im-core'
import type { ButtonVariant, Element, Theme } from '@deepseek-ai/satori-element'
import { reqid } from '../reqid.ts'

// ---------------------------------------------------------------------------------------------------------------
// Types

/** A run of card body text (plain text: `main_title` 不解析 markdown）。 */
export type WecomCardNode =
  | { kind: 'text'; text: string }
  | { kind: 'break' }
  | { kind: 'button'; key: string; text: string; style: number }

/** One template card before serialization. */
export interface WecomCardDraft {
  kind: 'card'
  title: string
  desc: string
  /** `main_title` 之外被截断丢弃的正文长度（报告与测试读取）。 */
  truncated: number
  buttons: { key: string; text: string; style: number }[]
}

/** The mode types. */
export interface WecomCardTypes extends ModeTypes {
  node: WecomCardNode
  draft: WecomCardDraft
  payload: { msgtype: 'template_card'; template_card: Record<string, unknown> }
}

/** Configuration of the card mode; the bot passes it from the adapter config. */
export interface WecomCardModeConfig {
  /** 卡片按钮开关；false 时不声明 action 变体，按钮降级为文本。 */
  buttons?: boolean
}

// ---------------------------------------------------------------------------------------------------------------
// Constants

/** `main_title.title` 的建议上限（官方《模板卡片》：建议不超过 26 个字）。 */
export const WECOM_CARD_TITLE_CHARS = 26
/** `main_title.desc` 的建议上限（官方《模板卡片》：建议不超过 30 个字）。 */
export const WECOM_CARD_DESC_CHARS = 30
/** `button_list` 的长度上限（官方：列表长度不超过 6）。 */
export const WECOM_CARD_BUTTONS_ROW = 6
/** `task_id` 的字符集与长度（官方：数字、字母和 "_-@"，最长 128 字节）。 */
export const WECOM_CARD_TASK_ID_PATTERN = /^[0-9A-Za-z_@-]{1,128}$/

/** Satori 主题 → 平台按钮样式 1–4（1 强调、2 普通、3 警示）。 */
const THEME_STYLES: Readonly<Record<Theme, number>> = {
  default: 2,
  info: 1,
  success: 1,
  warning: 3,
  danger: 3,
}

/** Satori 按钮 variant → 平台按钮样式；未识别的值落在普通样式。 */
const VARIANT_STYLES: Readonly<Record<ButtonVariant, number>> = {
  primary: 1, primary_filled: 1, primary_text: 1,
  default: 2, text: 2, laser: 2,
  danger: 3, danger_filled: 3, danger_text: 3,
}

/**
 * The platform style of one button: the `variant` attribute wins over the `theme`.
 * @param variant - the button's variant, when declared.
 * @param theme - the button's theme, when declared.
 * @returns the style value 1–4.
 */
export function cardButtonStyle(variant?: ButtonVariant, theme?: Theme): number {
  if (variant !== undefined) return VARIANT_STYLES[variant] ?? 2
  if (theme !== undefined) return THEME_STYLES[theme]
  return 2
}

// ---------------------------------------------------------------------------------------------------------------
// Helpers

/** Code points of a string (标题 / 描述上限以“字”计). */
function charsOf(text: string): string[] {
  return [...text]
}

/** The plain text of rendered nodes: text runs concatenated, a `br` a space, a button its label. */
function textOf(nodes: readonly WecomCardNode[]): string {
  return nodes.map(node => node.kind === 'text' ? node.text : node.kind === 'break' ? ' ' : node.text).join('')
}

/**
 * The plain text of one element's rendered children. The children go through
 * the engine (`ctx.render`), so an element the card cannot carry is lowered by
 * its fallback and reported; `main_title` is plain text and shows that
 * fallback's text, never the original markup.
 */
function plainText(ctx: RenderContext<WecomCardTypes>, el: Element): string {
  return textOf(ctx.render(el.children)).replace(/\s+/g, ' ').trim()
}

// ---------------------------------------------------------------------------------------------------------------
// Assemble

/**
 * Fold the nodes into one card: runs of body text concatenate in order (a `br`
 * is a space in the plain `main_title` medium), each action button joins
 * `button_list`. The body is cut at the `main_title` recommendations —
 * `title` first, then `desc` — and the overflow is reported once per card
 * (`RenderReport.dropped`, reason `truncated`).
 */
function assemble(nodes: readonly WecomCardNode[], _envelope: unknown, ctx: RenderContext<WecomCardTypes>): WecomCardDraft[] {
  let body = ''
  const buttons: WecomCardDraft['buttons'] = []
  const pushBody = (text: string): void => {
    if (!text) return
    body += body ? ` ${text}` : text
  }
  for (const node of nodes) {
    if (node.kind === 'button') {
      buttons.push({ key: node.key, text: node.text, style: node.style })
      continue
    }
    if (node.kind === 'break') {
      continue
    }
    pushBody(node.text)
  }
  body = body.replace(/\s+/g, ' ').trim()
  const chars = charsOf(body)
  const title = chars.slice(0, WECOM_CARD_TITLE_CHARS).join('')
  const desc = chars.slice(WECOM_CARD_TITLE_CHARS, WECOM_CARD_TITLE_CHARS + WECOM_CARD_DESC_CHARS).join('')
  const truncated = chars.length - title.length - desc.length
  if (truncated > 0) {
    ctx.report.dropped.push({ what: `card body (${truncated} 字)`, reason: 'truncated' })
  }
  return [{ kind: 'card', title, desc, truncated, buttons }]
}

// ---------------------------------------------------------------------------------------------------------------
// Serialize

/**
 * The exact `template_card` body of a card draft.
 * @param draft - the draft.
 * @returns the payload.
 */
export function serializeCard(draft: WecomCardDraft): { msgtype: 'template_card'; template_card: Record<string, unknown> } {
  const mainTitle: Record<string, unknown> = { title: draft.title }
  if (draft.desc) mainTitle.desc = draft.desc
  return {
    msgtype: 'template_card',
    template_card: {
      card_type: 'button_interaction',
      main_title: mainTitle,
      button_list: draft.buttons.map(button => ({ key: button.key, text: button.text, style: button.style })),
      task_id: reqid('task'),
    },
  }
}

/** The mode. */
export function createWecomCardMode(config: WecomCardModeConfig = {}): Mode<WecomCardTypes> {
  const callbacks = config.buttons !== false

  const elements = new ElementRegistry<WecomCardTypes>()
    // `main_title` 是纯文本介质：用户文本原样进入正文，不解析任何记号。
    .register('text', el => ({ kind: 'text', text: el.attrs.content }))
    .register('br', () => ({ kind: 'break' }))
    .register('p', (el, ctx) => ({ kind: 'text', text: plainText(ctx, el) }))
    // 平台按钮只有回调形态：`key` = 按钮 id，点击后作为 `event_key` 回调；
    // theme 是样式属性，声明后由处理器映射成平台 style 1–4。
    .register('button', (el, ctx) => {
      // 本模式只声明 action 变体：引擎只把 `type: 'action'` 的按钮路由到这里。
      if (el.attrs.type !== 'action') return { kind: 'text', text: plainText(ctx, el) }
      const label = plainText(ctx, el)
      return {
        kind: 'button',
        key: el.attrs.id,
        text: label || el.attrs.id,
        style: cardButtonStyle(el.attrs.variant, el.attrs.theme),
      }
    }, { variants: callbacks ? ['action', 'theme'] : [] })

  return defineMode<WecomCardTypes>()({
    id: 'card',
    elements,
    limits: { 'limit.buttons.row': WECOM_CARD_BUTTONS_ROW },
    assemble: (nodes, envelope, ctx) => assemble(nodes, envelope, ctx),
    serialize: (msg: Prepared<WecomCardDraft>, _ctx: SerializeContext) => serializeCard(msg.draft),
    check: draft => {
      if (draft.buttons.length <= WECOM_CARD_BUTTONS_ROW) return []
      const violation: LimitViolation = {
        kind: 'size',
        key: 'limit.buttons.row',
        limit: WECOM_CARD_BUTTONS_ROW,
        actual: draft.buttons.length,
        message: `the card has ${draft.buttons.length} buttons and the platform accepts ${WECOM_CARD_BUTTONS_ROW}`,
      }
      return [violation]
    },
  })
}
