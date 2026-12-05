/**
 * 纯文本模式（设计规格 5.10）：平台只收纯文本，所有元素按「可读性优先」降级，
 * 不用 markdown 标记。块级元素（p / 标题 / 列表 / 引用 / 表格 / 分割线 / 交互
 * 元素）各自成一个块，块间空行；行内元素拼接。`assemble` 把全文按 1800 字分
 * 段（换行处优先切分，切点早于上限 60% 时在上限处硬切，不切开代理对），每段
 * 一个 draft（一条平台消息）；段数超过 `limit.message.parts`（默认 8）时本地
 * 截断并产生降级报告，不发给服务端。`img` / `file` / `video` / `audio` 部件随
 * 工单 M2 注册（未注册元素走 core fallback 输出子元素文本）。
 * @module @yootun/cordis-plugin-im-adapter-weixin/modes/text
 */
import type { Element } from '@deepseek-ai/satori-element'
import {
  defineMode, ElementRegistry, type LimitViolation, type Mode, type ModeTypes, type Prepared,
  type RenderContext, type SerializeContext,
} from '@deepseek-ai/cordis-plugin-im-core'
import { WEIXIN_MAX_TEXT_CHARS } from '../config.ts'

/** A rendered node: an inline run of the current block, or one whole block. */
export type WeixinTextNode =
  | { kind: 'inline'; text: string }
  | { kind: 'block'; text: string }

/** One message is one text body; the send stage wraps the payload with the recipient fields. */
export interface WeixinTextTypes extends ModeTypes {
  /** A rendered run or block of plain text. */
  node: WeixinTextNode
  /** One platform message before resource resolution. */
  draft: string
  /** The exact request payload of one platform message. */
  payload: { kind: 'text'; text: string }
}

/** The inline run of an element's children. */
function inlineOf(text: string): WeixinTextNode {
  return { kind: 'inline', text }
}

/** The block of an element's children joined without separator. */
function blockOf(text: string): WeixinTextNode {
  return { kind: 'block', text }
}

/** The concatenated inline text of an element's children. */
function inlineText(ctx: RenderContext<WeixinTextTypes>, el: Element): string {
  return ctx.render(el.children).map(node => node.text).join('')
}

/** Prefix every non-empty line of a text block with `marker`; continuation lines get the marker's width in spaces. */
function prefixLines(text: string, marker: string): string {
  const lines = text.split('\n')
  const continuation = ' '.repeat(marker.length)
  return lines.map((line, index) => index === 0 ? `${marker}${line}` : line === '' ? line : `${continuation}${line}`).join('\n')
}

/** Whether the first row element of a table carries `<th>` cells (the header row). */
function firstRowIsHeader(el: Element<'table'>): boolean {
  const row = el.children.find(child => child.type === 'tr')
  return row !== undefined && row.children.some(child => child.type === 'th')
}

/** One list block: items prefixed `- ` / `N. `; the nesting indent comes from the `li` handler. */
function listBlock(el: Element<'ul' | 'ol'>, ctx: RenderContext<WeixinTextTypes>, ordered: boolean): WeixinTextNode {
  const start = ordered ? (el as Element<'ol'>).attrs.start : undefined
  let number = typeof start === 'number' ? start : 1
  const lines: string[] = []
  for (const node of ctx.render(el.children)) {
    if (node.text === '') continue
    lines.push(prefixLines(node.text, ordered ? `${number++}. ` : '- '))
  }
  return blockOf(lines.join('\n'))
}

/** A table block: one record per row, cells joined with ` ｜ `, a blank line after the header row. */
function tableBlock(el: Element<'table'>, ctx: RenderContext<WeixinTextTypes>): WeixinTextNode {
  const rows = ctx.render(el.children)
    .map(node => node.text)
    .filter(text => text !== '')
  const header = firstRowIsHeader(el)
  const body = rows.length > 0
    ? (header ? [rows[0] ?? '', '', ...rows.slice(1)] : rows).join('\n')
    : ''
  return blockOf(body)
}

/**
 * Split one text into platform messages of at most `maxChars` characters
 * (design spec §5.10): a line break inside the window is the preferred cut, a
 * cut point earlier than 60% of the window hard-cuts at the limit, and a
 * surrogate pair is never split. Empty text produces no chunk.
 * @param text - the full text to split.
 * @param maxChars - the platform cap in JS string length.
 * @returns the chunks, each within the cap.
 */
export function splitWeixinText(text: string, maxChars = WEIXIN_MAX_TEXT_CHARS): string[] {
  // 下限保护：maxChars 低于 1 时 slice(0, 0) 永不推进（无换行的文本死循环）。
  const limit = Math.max(1, maxChars)
  if (text.length <= limit) return text === '' ? [] : [text]
  const chunks: string[] = []
  let remaining = text
  while (remaining.length > limit) {
    let splitAt = remaining.lastIndexOf('\n', limit)
    if (splitAt < Math.floor(limit * 0.6)) splitAt = limit
    // 不切开代理对：切点落在高代理与低代理之间时回退一位。
    if (splitAt > 0 && splitAt < remaining.length
      && remaining.charCodeAt(splitAt - 1) >= 0xD800 && remaining.charCodeAt(splitAt - 1) <= 0xDBFF
      && remaining.charCodeAt(splitAt) >= 0xDC00 && remaining.charCodeAt(splitAt) <= 0xDFFF) {
      splitAt -= 1
    }
    const chunk = remaining.slice(0, splitAt)
    if (chunk !== '') chunks.push(chunk)
    remaining = remaining.slice(splitAt).replace(/^\n+/, '')
  }
  if (remaining !== '') chunks.push(remaining)
  return chunks
}

/**
 * The `text` mode of the weixin adapter. Pure: no resource resolution, no
 * streaming — core publishes the final state in one message.
 * @returns the mode instance.
 */
export function createWeixinTextMode(): Mode<WeixinTextTypes> {
  const elements = new ElementRegistry<WeixinTextTypes>()
    .register('text', el => inlineOf(typeof el.attrs.content === 'string' ? el.attrs.content : ''))
    .register('br', () => inlineOf('\n'))
    .register('p', (el, ctx) => blockOf(inlineText(ctx, el)))
    // b / i / s / u / code：只保留子元素文本，无标记（微信不渲染 markdown）。
    .register('b', (el, ctx) => inlineOf(inlineText(ctx, el)))
    .register('i', (el, ctx) => inlineOf(inlineText(ctx, el)))
    .register('s', (el, ctx) => inlineOf(inlineText(ctx, el)))
    .register('u', (el, ctx) => inlineOf(inlineText(ctx, el)))
    .register('code', (el, ctx) => inlineOf(inlineText(ctx, el)))
    // pre：代码原文，不带围栏与语言标注。
    .register('pre', (el, ctx) => blockOf(ctx.text(el.children)))
    .register('a', (el, ctx) => {
      const href = el.attrs.href?.trim()
      const label = inlineText(ctx, el)
      if (href === undefined || href === '' || label === '' || label === href) return inlineOf(href ?? '')
      return inlineOf(`${label}（${href}）`)
    })
    // h1–h6：标题文字单独一行（块间空行由 assemble 保证），不加 #。
    .register('h1', (el, ctx) => blockOf(inlineText(ctx, el)))
    .register('h2', (el, ctx) => blockOf(inlineText(ctx, el)))
    .register('h3', (el, ctx) => blockOf(inlineText(ctx, el)))
    .register('h4', (el, ctx) => blockOf(inlineText(ctx, el)))
    .register('h5', (el, ctx) => blockOf(inlineText(ctx, el)))
    .register('h6', (el, ctx) => blockOf(inlineText(ctx, el)))
    .register('ul', (el, ctx) => listBlock(el, ctx, false))
    .register('ol', (el, ctx) => listBlock(el, ctx, true))
    // li：自身内容为行首项（裸字符串经 normalize 是 <p>，一律不缩进）；嵌套列表
    // 块原样拼接——外层 marker 的 continuation 缩进（`prefixLines`）已提供两格。
    .register('li', (el, ctx) => {
      const parts: string[] = []
      for (const child of el.children) {
        for (const node of ctx.render([child])) {
          if (node.text !== '') parts.push(node.text)
        }
      }
      return blockOf(parts.join('\n'))
    }, { variants: ['checked', 'nested'] })
    // blockquote：引用内容成一个块（前后空行由 assemble 保证），不加前缀标记。
    .register('blockquote', (el, ctx) => blockOf(inlineText(ctx, el)))
    // hr：一行全角破折号。
    .register('hr', () => blockOf('——————'))
    .register('table', (el, ctx) => tableBlock(el, ctx), { variants: ['align'] })
    .register('tr', (el, ctx) => {
      const cells = ctx.render(el.children).map(node => node.text.trim())
      return blockOf(cells.join(' ｜ '))
    })
    .register('th', (el, ctx) => inlineOf(inlineText(ctx, el)))
    .register('td', (el, ctx) => inlineOf(inlineText(ctx, el)), { variants: ['block'] })
    // 交互元素：文本降级，逐行输出；按钮不可点（微信无交互回调）。
    .register('button', (el, ctx) => blockOf(inlineText(ctx, el)), { variants: ['action', 'link', 'input', 'submit', 'theme', 'inline'] })
    .register('select', (el, ctx) => blockOf(ctx.render(el.children).map(node => node.text.trim()).filter(text => text !== '').join('\n')), { variants: ['multiple'] })
    .register('option', (el, ctx) => inlineOf(inlineText(ctx, el)))
    // input[type=checkbox]：可见文字在 attrs.label（元素不收 children）。
    .register('input', el => inlineOf(typeof el.attrs.label === 'string' ? el.attrs.label : ''), { variants: ['checkbox'] })
    // at：平台无 @ 语法；全体 / 在线成员按固定文案，其余输出 @名字。
    .register('at', el => {
      const { type, name, id } = el.attrs
      if (type === 'all') return inlineOf('@所有人')
      if (type === 'here') return inlineOf('@在线成员')
      return inlineOf(`@${typeof name === 'string' && name !== '' ? name : String(id ?? '')}`)
    }, { variants: ['user', 'all', 'here', 'role'] })

  return defineMode<WeixinTextTypes>()({
    id: 'text',
    elements,
    limits: { 'limit.text.chars': WEIXIN_MAX_TEXT_CHARS, 'limit.message.parts': 8 },
    assemble(nodes: WeixinTextNode[], _envelope, ctx: RenderContext<WeixinTextTypes>): string[] {
      // 行内片段累积进当前块；块级节点自成一块，块间空行。
      const blocks: string[] = []
      let current = ''
      const flush = (): void => {
        if (current.trim() === '') return
        blocks.push(current)
        current = ''
      }
      for (const node of nodes) {
        if (node.kind === 'inline') {
          current += node.text
          continue
        }
        flush()
        if (node.text.trim() !== '') blocks.push(node.text)
      }
      flush()
      const parts = splitWeixinText(blocks.join('\n\n'))
      const max = ctx.limit('limit.message.parts') ?? 8
      if (parts.length > max) {
        ctx.report.dropped.push({ what: `${parts.length - max} more message part(s)`, reason: '实际条数超出平台上限' })
        return parts.slice(0, max)
      }
      if (parts.length === 0) return ['[空消息]']
      return parts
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
