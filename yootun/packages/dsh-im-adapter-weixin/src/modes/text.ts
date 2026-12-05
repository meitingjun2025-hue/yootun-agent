/**
 * 纯文本模式（设计规格 5.10 / 4.7）：平台只收纯文本，所有元素按「可读性优先」
 * 降级，不用 markdown 标记。块级元素（p / 标题 / 列表 / 引用 / 表格 / 分割线
 * / 交互元素）各自成一个块，块间空行；行内元素拼接。`assemble` 把连续文本按
 * 1800 字分段（换行处优先切分，切点早于上限 60% 时在上限处硬切，不切开代理
 * 对）；`img` / `file` / `video` / `audio` 是独立部件 draft（图片走 `image`
 * 消息，视频 / 音频按文件发送），部件前后的文本各自成块；文本分段与部件
 * draft 共同占用 `limit.message.parts`（默认 8）的条数预算——超出时本地截断
 * 并产生降级报告，不发给服务端（微信主动消息有平台额度，4.7）。
 * @module @yootun/cordis-plugin-im-adapter-weixin/modes/text
 */
import type { Element } from '@deepseek-ai/satori-element'
import {
  defineMode, ElementRegistry, type LimitViolation, type Mode, type ModeTypes, type Prepared, PlatformError,
  type RenderContext, type ResourceRef, type SerializeContext,
} from '@deepseek-ai/cordis-plugin-im-core'
import { WEIXIN_MAX_TEXT_CHARS } from '../config.ts'
import { WEIXIN_DEFAULT_FILE_NAMES } from '../prepare.ts'

/** A rendered node: an inline run of the current block, or one whole block. */
export type WeixinTextNode =
  | { kind: 'inline'; text: string }
  | { kind: 'block'; text: string }
  | { kind: 'resource'; ref: ResourceRef }

/** One platform message before resource resolution: a text body or one media part. */
export type WeixinTextDraft =
  | string
  | { kind: 'image'; ref: ResourceRef }
  | { kind: 'file'; ref: ResourceRef }

/** The exact request payload of one platform message. */
export type WeixinTextPayload =
  | { kind: 'text'; text: string }
  | { kind: 'image'; media: string; midSize: number }
  | { kind: 'file'; media: string; name: string; size: number }

/** The mode types: `node` is what handlers return, `draft` one platform message, `payload` its request body. */
export interface WeixinTextTypes extends ModeTypes {
  /** A rendered run or block of plain text, or one media placeholder. */
  node: WeixinTextNode
  /** One platform message before resource resolution. */
  draft: WeixinTextDraft
  /** The exact request payload of one platform message. */
  payload: WeixinTextPayload
}

/** The inline run of an element's children. */
function inlineOf(text: string): WeixinTextNode {
  return { kind: 'inline', text }
}

/** The block of an element's children joined without separator. */
function blockOf(text: string): WeixinTextNode {
  return { kind: 'block', text }
}

/** The text of one rendered node; a media placeholder contributes none (its own draft carries it). */
function textOf(node: WeixinTextNode): string {
  return node.kind === 'resource' ? '' : node.text
}

/**
 * The children of one block container as flow nodes (design spec §5.10: a
 * media part is its own draft wherever it appears): without a media
 * placeholder the children fold into one block; with one, the text splits at
 * each placeholder and the placeholder stays in flow for `assemble` to hoist.
 * @param ctx - the render context.
 * @param el - the block container element.
 * @returns the flow nodes in child order.
 */
function flowOf(ctx: RenderContext<WeixinTextTypes>, el: Element): WeixinTextNode[] {
  const nodes = ctx.render(el.children)
  if (!nodes.some(node => node.kind === 'resource')) return [blockOf(nodes.map(textOf).join(''))]
  const out: WeixinTextNode[] = []
  let current = ''
  for (const node of nodes) {
    if (node.kind === 'resource') {
      if (current.trim() !== '') out.push(blockOf(current))
      current = ''
      out.push(node)
      continue
    }
    current += node.text
  }
  if (current.trim() !== '') out.push(blockOf(current))
  return out
}

/**
 * The concatenated inline text of an element's children. A media placeholder
 * cannot ride an inline run (the run is the element's own label or marked
 * text), so one is reported as dropped instead of vanishing silently.
 * @param ctx - the render context (its report collects the drop).
 * @param el - the inline element.
 * @param container - the element tag, for the drop entry.
 * @returns the concatenated text.
 */
function inlineText(ctx: RenderContext<WeixinTextTypes>, el: Element, container: string): string {
  const nodes = ctx.render(el.children)
  for (const node of nodes) {
    if (node.kind === 'resource') {
      ctx.report.dropped.push({ what: `media in <${container}>`, reason: '行内元素不承载媒体部件，该媒体未发送' })
    }
  }
  return nodes.map(textOf).join('')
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

/**
 * One list block: items prefixed `- ` / `N. `; the nesting indent comes from
 * the `li` handler. A media placeholder in an item splits the list — the text
 * up to it becomes its own block and the placeholder stays in flow.
 */
/**
 * One list block: items prefixed `- ` / `N. `; the nesting indent comes from
 * the `li` handler. The marker is allocated **per `li`** — a number advances
 * exactly once per item — and an item whose content a media placeholder
 * splits keeps one marker for its first line and marker-width continuation
 * indent for the lines after the part (design spec §5.10: media inside an
 * item is its own draft; the item's numbering stays trustworthy). Without a
 * media placeholder the whole list is one block, exactly as before.
 */
function listBlock(el: Element<'ul' | 'ol'>, ctx: RenderContext<WeixinTextTypes>, ordered: boolean): WeixinTextNode[] {
  const start = ordered ? (el as Element<'ol'>).attrs.start : undefined
  let number = typeof start === 'number' ? start : 1
  const out: WeixinTextNode[] = []
  let lines: string[] = []
  const flush = (): void => {
    if (lines.length === 0) return
    out.push(blockOf(lines.join('\n')))
    lines = []
  }
  for (const item of el.children) {
    const marker = ordered ? `${number++}. ` : '- '
    const continuation = ' '.repeat(marker.length)
    let beforeMedia = true
    for (const node of ctx.render([item])) {
      if (node.kind === 'resource') {
        // 媒体把列表断开:已积累的行落为一个块,媒体自成部件,之后的行
        // 属于同一项——不再带 marker,改用与 marker 等宽的缩进。
        flush()
        out.push(node)
        beforeMedia = false
        continue
      }
      const text = node.text
      if (text === '') continue
      lines.push(beforeMedia ? prefixLines(text, marker) : prefixLines(text, continuation))
    }
  }
  flush()
  return out
}

/**
 * A table block: one record per row, cells joined with ` ｜ `, a blank line
 * after the header row. A media placeholder in a cell splits the table; the
 * header spacing applies to the first block only.
 */
function tableBlock(el: Element<'table'>, ctx: RenderContext<WeixinTextTypes>): WeixinTextNode[] {
  const header = firstRowIsHeader(el)
  const out: WeixinTextNode[] = []
  let rows: string[] = []
  // 表头行后的空行只对第一个块生效;媒体断流后的续块不再重复。
  let headerPending = header
  const flush = (): void => {
    if (rows.length === 0) return
    const body = headerPending ? [rows[0] ?? '', '', ...rows.slice(1)] : rows
    headerPending = false
    out.push(blockOf(body.join('\n')))
    rows = []
  }
  for (const node of ctx.render(el.children)) {
    if (node.kind === 'resource') {
      flush()
      out.push(node)
      continue
    }
    const text = textOf(node)
    if (text !== '') rows.push(text)
  }
  flush()
  return out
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
    .register('p', (el, ctx) => flowOf(ctx, el))
    // b / i / s / u / code：只保留子元素文本，无标记（微信不渲染 markdown）；
    // 行内标记不承载媒体部件——夹带的媒体报告 dropped（5.10）。
    .register('b', (el, ctx) => inlineOf(inlineText(ctx, el, 'b')))
    .register('i', (el, ctx) => inlineOf(inlineText(ctx, el, 'i')))
    .register('s', (el, ctx) => inlineOf(inlineText(ctx, el, 's')))
    .register('u', (el, ctx) => inlineOf(inlineText(ctx, el, 'u')))
    .register('code', (el, ctx) => inlineOf(inlineText(ctx, el, 'code')))
    // pre：代码原文，不带围栏与语言标注（lang 变体只是提示，纯文本忽略）。
    .register('pre', (el, ctx) => blockOf(ctx.text(el.children)), { variants: ['lang'] })
    .register('a', (el, ctx) => {
      const href = el.attrs.href?.trim()
      const label = inlineText(ctx, el, 'a')
      if (href === undefined || href === '' || label === '' || label === href) return inlineOf(href ?? '')
      return inlineOf(`${label}（${href}）`)
    })
    // h1–h6：标题文字单独一行（块间空行由 assemble 保证），不加 #；夹带的媒体
    // 保持部件语义（flowOf 断流）。
    .register('h1', (el, ctx) => flowOf(ctx, el))
    .register('h2', (el, ctx) => flowOf(ctx, el))
    .register('h3', (el, ctx) => flowOf(ctx, el))
    .register('h4', (el, ctx) => flowOf(ctx, el))
    .register('h5', (el, ctx) => flowOf(ctx, el))
    .register('h6', (el, ctx) => flowOf(ctx, el))
    .register('ul', (el, ctx) => listBlock(el, ctx, false))
    .register('ol', (el, ctx) => listBlock(el, ctx, true))
    // li：自身内容为行首项（裸字符串经 normalize 是 <p>，一律不缩进）；嵌套列表
    // 块原样拼接——外层 marker 的 continuation 缩进（`prefixLines`）已提供两格。
    // 项内媒体把列表断开：文字行先行落块，媒体部件保持独立（设计规格 5.10）。
    .register('li', (el, ctx) => {
      const out: WeixinTextNode[] = []
      let parts: string[] = []
      const flush = (): void => {
        const text = parts.filter(line => line.trim() !== '').join('\n')
        if (text !== '') out.push(blockOf(text))
        parts = []
      }
      for (const child of el.children) {
        for (const node of ctx.render([child])) {
          if (node.kind === 'resource') {
            flush()
            out.push(node)
            continue
          }
          if (node.text !== '') parts.push(node.text)
        }
      }
      flush()
      return out
    }, { variants: ['checked', 'nested'] })
    // blockquote：引用内容成一个块（前后空行由 assemble 保证），不加前缀标记；
    // 引用内媒体提升为部件（flowOf 断流）。
    .register('blockquote', (el, ctx) => flowOf(ctx, el))
    // hr：一行全角破折号。
    .register('hr', () => blockOf('——————'))
    .register('table', (el, ctx) => tableBlock(el, ctx), { variants: ['align'] })
    // tr：单元格以 ` ｜ ` 连接；夹带媒体的单元格把表格行断开，媒体保持部件。
    .register('tr', (el, ctx) => {
      const cells = ctx.render(el.children)
      if (!cells.some(node => node.kind === 'resource')) {
        return blockOf(cells.map(node => textOf(node).trim()).join(' ｜ '))
      }
      const out: WeixinTextNode[] = []
      let collected: string[] = []
      const flush = (): void => {
        const text = collected.map(cell => cell.trim()).filter(cell => cell !== '').join(' ｜ ')
        if (text !== '') out.push(blockOf(text))
        collected = []
      }
      for (const node of cells) {
        if (node.kind === 'resource') {
          flush()
          out.push(node)
          continue
        }
        collected.push(textOf(node))
      }
      flush()
      return out
    })
    // th / td：子内容按流输出（inline 文本或媒体占位），由 tr 的连接与断流消费。
    .register('th', (el, ctx) => flowOf(ctx, el))
    .register('td', (el, ctx) => flowOf(ctx, el), { variants: ['block'] })
    // 交互元素：文本降级，逐行输出；按钮不可点（微信无交互回调）；按钮文字里
    // 夹带的媒体无法成为部件，报告 dropped（5.10）。
    .register('button', (el, ctx) => blockOf(inlineText(ctx, el, 'button')), { variants: ['action', 'link', 'input', 'submit', 'theme', 'inline'] })
    .register('select', (el, ctx) => {
      const nodes = ctx.render(el.children)
      for (const node of nodes) {
        if (node.kind === 'resource') {
          ctx.report.dropped.push({ what: 'media in <select>', reason: '下拉选项不承载媒体部件，该媒体未发送' })
        }
      }
      return blockOf(nodes.map(node => textOf(node).trim()).filter(text => text !== '').join('\n'))
    }, { variants: ['multiple'] })
    .register('option', (el, ctx) => inlineOf(inlineText(ctx, el, 'option')))
    // input[type=checkbox]：可见文字在 attrs.label（元素不收 children）。
    .register('input', el => inlineOf(typeof el.attrs.label === 'string' ? el.attrs.label : ''), { variants: ['checkbox'] })
    // at：平台无 @ 语法；全体 / 在线成员按固定文案，其余输出 @名字。
    .register('at', el => {
      const { type, name, id } = el.attrs
      if (type === 'all') return inlineOf('@所有人')
      if (type === 'here') return inlineOf('@在线成员')
      return inlineOf(`@${typeof name === 'string' && name !== '' ? name : String(id ?? '')}`)
    }, { variants: ['user', 'all', 'here', 'role'] })
    // 媒体部件（设计规格 5.10）：各自独立成 draft；视频 / 音频以文件上传发送。
    .register('img', (el, ctx) => resourceNode(ctx, 'image', el.attrs), { variants: ['inline'] })
    .register('file', (el, ctx) => resourceNode(ctx, 'file', el.attrs))
    .register('video', (el, ctx) => resourceNode(ctx, 'video', el.attrs))
    .register('audio', (el, ctx) => resourceNode(ctx, 'audio', el.attrs))

  return defineMode<WeixinTextTypes>()({
    id: 'text',
    elements,
    limits: { 'limit.text.chars': WEIXIN_MAX_TEXT_CHARS, 'limit.message.parts': 8 },
    assemble(nodes: WeixinTextNode[], _envelope, ctx: RenderContext<WeixinTextTypes>): WeixinTextDraft[] {
      // 顶层 inline 累积进当前块；块级节点自成一块；块间空行在 join 时统一
      // 插入。媒体部件把文本流断开——部件独立成 draft，前后文本各自成块；
      // join 后按 1800 分段（分段后的每段一条平台消息）。
      const drafts: WeixinTextDraft[] = []
      const blocks: string[] = []
      let current = ''
      const flushCurrent = (): void => {
        if (current.trim() !== '') blocks.push(current)
        current = ''
      }
      const flushBlocks = (): void => {
        flushCurrent()
        if (blocks.length > 0) {
          for (const chunk of splitWeixinText(blocks.join('\n\n'))) drafts.push(chunk)
          blocks.length = 0
        }
      }
      for (const node of nodes) {
        if (node.kind === 'resource') {
          flushBlocks()
          drafts.push(node.ref.kind === 'image' ? { kind: 'image', ref: node.ref } : { kind: 'file', ref: node.ref })
          continue
        }
        if (node.kind === 'inline') {
          current += node.text
          continue
        }
        flushCurrent()
        if (node.text.trim() !== '') blocks.push(node.text)
      }
      flushBlocks()
      // 文本分段与部件 draft 共同占用条数预算（设计规格 4.7：每个文件消息同样
      // 占用主动消息额度）；超出时本地截断并报告，不发给服务端。
      const max = ctx.limit('limit.message.parts') ?? 8
      if (drafts.length > max) {
        ctx.report.dropped.push({ what: `${drafts.length - max} more message part(s)`, reason: '实际条数超出平台上限' })
        return drafts.slice(0, max)
      }
      if (drafts.length === 0) return ['[空消息]']
      return drafts
    },
    serialize(msg: Prepared<WeixinTextDraft>, _ctx: SerializeContext): WeixinTextPayload {
      if (typeof msg.draft === 'string') return { kind: 'text', text: msg.draft }
      const resolved = msg.resolved.get(msg.draft.ref)
      if (resolved === undefined) {
        throw new PlatformError('invalid', 'weixin: the media part of this message was not resolved by the prepare stage', {
          published: 'no',
        })
      }
      // extra 由本适配器的 upload 填（dry run / conformance 的替代实现没有）：
      // 缺席时用确定值，payload 仍完整成形。
      const extra = typeof resolved.extra === 'object' && resolved.extra !== null
        ? resolved.extra as { midSize?: number; rawSize?: number; name?: string }
        : {}
      if (msg.draft.kind === 'image') {
        return { kind: 'image', media: resolved.key, midSize: typeof extra.midSize === 'number' ? extra.midSize : 0 }
      }
      return {
        kind: 'file',
        media: resolved.key,
        name: extra.name ?? WEIXIN_DEFAULT_FILE_NAMES[msg.draft.ref.kind]!,
        size: typeof extra.rawSize === 'number' ? extra.rawSize : 0,
      }
    },
    check(msg: WeixinTextDraft): LimitViolation[] {
      if (typeof msg !== 'string') return []
      return msg.length > WEIXIN_MAX_TEXT_CHARS
        ? [{ kind: 'size', key: 'limit.text.chars', limit: WEIXIN_MAX_TEXT_CHARS, actual: msg.length, message: 'the text exceeds the platform limit of 1800 characters' }]
        : []
    },
  })
}

/**
 * One media placeholder node (design spec §5.10): the element's `src` names
 * the resource, an element `name` travels into the upload metadata so a file
 * keeps its name through the three-step upload.
 * @param ctx - the render context (`ctx.resource` allocates the placeholder).
 * @param kind - the resource kind the element maps to.
 * @param attrs - the element attributes (`src`, `name`).
 * @returns the placeholder node `assemble` turns into its own draft.
 */
function resourceNode(
  ctx: RenderContext<WeixinTextTypes>,
  kind: ResourceRef['kind'],
  attrs: { src?: unknown; name?: unknown },
): WeixinTextNode {
  const src = typeof attrs.src === 'string' ? attrs.src : ''
  const name = typeof attrs.name === 'string' && attrs.name.trim() !== '' ? attrs.name : undefined
  return { kind: 'resource', ref: ctx.resource(kind, src, ...(name === undefined ? [] : [{ name }])) }
}
