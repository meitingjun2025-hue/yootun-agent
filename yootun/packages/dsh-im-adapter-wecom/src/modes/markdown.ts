/**
 * 企微 **markdown** 模式（`msgtype: 'markdown'`，设计规格 5.8）：一个平台消息
 * 就是一段 markdown 文本，方言按企业微信 markdown——标题、粗斜体、列表、引用、
 * 链接、分割线、代码（行内与围栏）、GFM 表格；用户文本按需转义（行首元字符
 * 与行内强调记号），使模型或用户写入的记号不改写消息结构。
 *
 * `img` 与 `file` 不在 markdown 文本内：平台要求图片 / 文件独立成消息，模式把
 * 它们拆分为自己的部件（`message.split`），`<img>` 的行内位置由 `assemble`
 * 提升为独立部件并报告 `moved`。`audio` / `video` 不注册——平台语音要求 amr、
 * 视频要求 mp4，非该格式的媒体经 core fallback 以 `<file>` 部件送达。
 *
 * 纯度：`transform` 同步、不上传；媒体元素是 `ResourceRef` 占位，`prepare`
 * 解析出 `media_id` 后 `serialize` 才读取。流式刷新在热缓存上重跑整条管线。
 * @module @yootun/cordis-plugin-im-adapter-wecom/modes/markdown
 */
import type { Align, Element } from '@deepseek-ai/satori-element'
import {
  defineMode, ElementRegistry, type Envelope, type LimitViolation, type Mode, type ModeTypes,
  type Prepared, type RenderContext, type ResourceRef, type SerializeContext,
} from '@deepseek-ai/cordis-plugin-im-core'
import type { WecomPayload } from '../send.ts'

// ---------------------------------------------------------------------------------------------------------------
// Types

/** An inline run: user text (escaped), generated markdown, or an image reference. */
export type WecomMdInline =
  | { kind: 'text'; text: string }
  | { kind: 'raw'; text: string }
  | { kind: 'inline-image'; ref: ResourceRef; alt?: string; path?: string }

/** One line of a block: a prefix (list marker, quote marker, indent) plus its inline runs. */
export interface WecomMdLine {
  prefix: string
  inlines: WecomMdInline[]
}

/** A text block that becomes part of the one markdown content. */
export interface WecomMdTextNode { kind: 'md'; lines: WecomMdLine[] }
/** The divider; kept as its own node so the content assembly can isolate it with blank lines. */
export interface WecomMdHrNode { kind: 'hr' }
/** An image: its own platform message (the markdown text cannot carry one). */
export interface WecomMdImageNode { kind: 'image'; ref: ResourceRef; alt?: string; path?: string }
/** A file: its own platform message. */
export interface WecomMdFileNode { kind: 'media'; ref: ResourceRef; name?: string; path?: string }
/** One list item, consumed by the `ul` / `ol` handler. */
export interface WecomMdLiNode { kind: 'li'; lines: WecomMdLine[]; checked?: boolean }
/** One table cell, consumed by the `table` handler. */
export interface WecomMdCellNode { kind: 'cell'; header: boolean; align?: Align; inlines: WecomMdInline[] }
/** One table row, consumed by the `table` handler. */
export interface WecomMdRowNode { kind: 'row'; cells: WecomMdCellNode[] }

/** Anything a handler may return; `assemble` narrows to the flow members. */
export type WecomMdNode =
  | WecomMdTextNode | WecomMdHrNode | WecomMdImageNode | WecomMdFileNode
  | WecomMdLiNode | WecomMdCellNode | WecomMdRowNode | WecomMdInline

/** One markdown text message before resource resolution. */
export interface WecomMdTextDraft { kind: 'markdown'; content: string }
/** One media message before resource resolution. */
export interface WecomMdMediaDraft { kind: 'media'; ref: ResourceRef; name?: string }

export type WecomMdDraft = WecomMdTextDraft | WecomMdMediaDraft

/** The mode types: `node` is what handlers return, `draft` one platform message, `payload` its request body. */
export interface WecomMdTypes extends ModeTypes {
  node: WecomMdNode
  draft: WecomMdDraft
  payload: WecomPayload
}

/** Configuration of the markdown mode; the bot passes it from the adapter config. */
export interface WecomMdModeConfig {
  /** `limit.stream.interval` declared to the core (`stream.intervalMs`). */
  streamIntervalMs: number
  /** `limit.payload.bytes` of the markdown content; the platform cap is 20480. */
  payloadBytes?: number
}

// ---------------------------------------------------------------------------------------------------------------
// Constants

/** `limit.payload.bytes` of a markdown message (the platform cap, UTF-8). */
export const WECOM_MARKDOWN_BYTES = 20_480

// ---------------------------------------------------------------------------------------------------------------
// Escaping

/** Characters that change the meaning of the dialect's inline syntax when they come from user text. */
const MD_ESCAPABLE = '*_~`[]<>#|'

/** A line start that would open a list, a thematic break or an ordered item if it stayed literal. */
const BLOCK_START = /^(\s*)([-+=]|\d{1,9}[.)])/

/**
 * Escape user text for the dialect: every metacharacter (and the backslash
 * itself) is escaped so a model-written `*`, `_`, fence or link cannot
 * restructure the message; a marker that would *start a block* (`- item`,
 * `1. item`, `---`, `===`) is neutralised the same way. Newlines are kept —
 * the dialect treats them as breaks, which is how `<br>` renders too.
 * @param text - the user text.
 * @returns the escaped text.
 */
export function escapeWecomMd(text: string): string {
  let escaped = ''
  for (const char of text) {
    escaped += char === '\\' || MD_ESCAPABLE.includes(char) ? `\\${char}` : char
  }
  return escaped.split('\n').map(escapeBlockStart).join('\n')
}

/**
 * Escape the block marker of one already character-escaped line: `- a` → `\- a`,
 * `---` → `\---`; an inline look-alike (`a - b`, `1.5`) stays alone.
 * @param line - one line of escaped text.
 * @returns the line with its leading marker escaped when it would open a block.
 */
export function escapeBlockStart(line: string): string {
  const match = BLOCK_START.exec(line)
  if (!match) return line
  const indent = match[1] ?? ''
  const marker = match[2] ?? ''
  const rest = line.slice(indent.length + marker.length)
  const opensBlock = rest === '' || /^\s/.test(rest) || (marker[0] === rest[0] && rest.length >= 2)
  if (!opensBlock) return line
  const at = indent.length + marker.length - 1
  return `${line.slice(0, at)}\\${line.slice(at)}`
}

/** Longest run of `char` in `text` (fence and code-span delimiters must out-run any run inside). */
function longestRun(text: string, char: string): number {
  let longest = 0
  let current = 0
  for (const item of text) {
    if (item !== char) {
      current = 0
      continue
    }
    current++
    if (current > longest) longest = current
  }
  return longest
}

/** An inline code span whose delimiter the content cannot close. */
function codeSpan(text: string): string {
  if (!text) return ''
  const fence = '`'.repeat(longestRun(text, '`') + 1)
  const pad = text.startsWith('`') || text.endsWith('`') ? ' ' : ''
  return `${fence}${pad}${text}${pad}${fence}`
}

/** A fenced code block keeping `lang` as the info string. */
function fenceBlock(text: string, lang?: string): string {
  const body = text.endsWith('\n') ? text.slice(0, -1) : text
  const fence = '`'.repeat(Math.max(3, longestRun(body, '`') + 1))
  return `${fence}${lang ?? ''}\n${body}\n${fence}`
}

/** Percent-escapes of the characters that would end a `[](…)` destination early. */
const HREF_ESCAPES: Readonly<Record<string, string>> = {
  ' ': '%20', '(': '%28', ')': '%29', '<': '%3C', '>': '%3E',
}

/** Percent-encode space, parentheses and angle brackets in a link destination. */
function escapeLinkHref(href: string): string {
  return href.replace(/[\s()<>]/g, char => HREF_ESCAPES[char]
    ?? `%${char.codePointAt(0)!.toString(16).toUpperCase()}`)
}

/**
 * Wrap inline runs in a marker pair, moving the boundary whitespace outside the
 * markers (CommonMark refuses to open emphasis before a space).
 */
function wrapRuns(open: string, close: string, inlines: readonly WecomMdInline[]): WecomMdInline[] {
  const runs = [...inlines]
  let leading = ''
  const first = runs[0]
  if (first?.kind === 'text' || first?.kind === 'raw') {
    const match = /^\s+/.exec(first.text)
    if (match) {
      leading = match[0]
      runs[0] = { ...first, text: first.text.slice(leading.length) }
    }
  }
  let trailing = ''
  const last = runs[runs.length - 1]
  if (last && (last.kind === 'text' || last.kind === 'raw')) {
    const match = /\s+$/.exec(last.text)
    if (match) {
      trailing = match[0]
      runs[runs.length - 1] = { ...last, text: last.text.slice(0, last.text.length - trailing.length) }
    }
  }
  const empty = runs.every(run => (run.kind === 'text' || run.kind === 'raw') && !run.text)
  if (empty) return [...inlines]
  // 只有图片的加粗 / 斜体没有可见的标记对象：图片在 assemble 提升为独立部件，
  // 记号留在原地只会留下成对的空 `**`。
  if (runs.every(run => run.kind === 'inline-image')) return [...inlines]
  return [
    ...leading ? [asRaw(leading)] : [],
    asRaw(open),
    ...runs,
    asRaw(close),
    ...trailing ? [asRaw(trailing)] : [],
  ]
}

const asText = (value: string): WecomMdInline => ({ kind: 'text', text: escapeWecomMd(value) })
const asRaw = (value: string): WecomMdInline => ({ kind: 'raw', text: value })

function isInline(node: WecomMdNode): node is WecomMdInline {
  return node.kind === 'text' || node.kind === 'raw' || node.kind === 'inline-image'
}

/** Inline runs of `lines`, blocks separated by a space (cell and label flattening). */
function lineInlines(lines: readonly WecomMdLine[]): WecomMdInline[] {
  const out: WecomMdInline[] = []
  lines.forEach((line, index) => {
    if (index) out.push(asRaw(' '))
    out.push(...line.inlines)
  })
  return out
}

/**
 * Flatten any node into inline runs: nested blocks join with a space, an image
 * keeps its reference (a block image inside a list item, cell or quote is
 * hoisted later by `assemble` only at flow level; inside those containers it
 * degrades to its label), a file keeps its name.
 */
function inlinesOf(nodes: readonly WecomMdNode[]): WecomMdInline[] {
  const out: WecomMdInline[] = []
  for (const node of nodes) {
    if (isInline(node)) {
      out.push(node)
      continue
    }
    switch (node.kind) {
      case 'md': out.push(...lineInlines(node.lines)); break
      case 'image': out.push({
        kind: 'inline-image',
        ref: node.ref,
        ...node.alt ? { alt: node.alt } : {},
        ...node.path ? { path: node.path } : {},
      }); break
      case 'media': out.push(asText(node.name ?? '[文件]')); break
      case 'li': out.push(...lineInlines(node.lines)); break
      case 'cell': out.push(...node.inlines); break
      case 'row': out.push(...node.cells.flatMap(cell => cell.inlines)); break
      case 'hr': break
    }
  }
  return out
}

/** Display text of inline runs, used where markdown syntax is not allowed (cells, labels). */
function inlineLabel(inlines: readonly WecomMdInline[]): string {
  return inlines.map(node => node.kind === 'inline-image' ? imageLabel(node.alt) : node.text).join('')
}

/** The label of an image that cannot stand as its own part. */
function imageLabel(alt: string | undefined): string {
  return (alt ?? '').trim() || '[图片]'
}

/** Wrap the rendered children of an inline element. */
function wrapChildren(open: string, close: string, ctx: RenderContext<WecomMdTypes>, el: Element): WecomMdInline[] {
  const inlines = inlinesOf(ctx.render(el.children))
  return inlines.length ? wrapRuns(open, close, inlines) : []
}

// ---------------------------------------------------------------------------------------------------------------
// Block handlers

const HEADING_LEVELS = { h1: 1, h2: 2, h3: 3, h4: 4, h5: 5, h6: 6 } as const

function headingNode(level: number, ctx: RenderContext<WecomMdTypes>, el: Element): WecomMdTextNode {
  return { kind: 'md', lines: [{ prefix: `${'#'.repeat(level)} `, inlines: inlinesOf(ctx.render(el.children)) }] }
}

/** Add the marker to the first content line of a list item and indent its continuation lines. */
function markItem(item: WecomMdLiNode, indent: string, marker: string): WecomMdLine[] {
  const lines = item.lines.map(line => ({ prefix: line.prefix, inlines: [...line.inlines] }))
  if (!lines.length) return [{ prefix: `${indent}${marker.trimEnd()}`, inlines: [] }]
  const target = lines.findIndex(line => !line.prefix)
  if (target < 0) lines.unshift({ prefix: `${indent}${marker.trimEnd()}`, inlines: [] })
  else lines[target] = { prefix: `${indent}${marker}`, inlines: lines[target]!.inlines }
  const continuation = ' '.repeat(indent.length + marker.length)
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!
    if (!line.prefix) lines[index] = { prefix: continuation, inlines: line.inlines }
  }
  return lines
}

function listNode(el: Element<'ul' | 'ol'>, ctx: RenderContext<WecomMdTypes>, ordered: boolean): WecomMdTextNode {
  const depth = ctx.ancestors.filter(item => item.type === 'ul' || item.type === 'ol').length
  const indent = '  '.repeat(depth)
  const items = ctx.render(el.children).filter((node): node is WecomMdLiNode => node.kind === 'li')
  const start = ordered ? (el as Element<'ol'>).attrs.start : undefined
  let number = typeof start === 'number' ? start : 1
  const lines: WecomMdLine[] = []
  for (const item of items) {
    const bullet = ordered ? `${number++}. ` : '- '
    const marker = typeof item.checked === 'boolean' ? `${bullet}${item.checked ? '[x]' : '[ ]'} ` : bullet
    lines.push(...markItem(item, indent, marker))
  }
  return { kind: 'md', lines }
}

/** One line of quoted content, `> ` prefixed; a hard break splits it so every physical line stays quoted. */
function quoteLine(line: WecomMdLine): WecomMdLine[] {
  const head = line.prefix || line.inlines.length ? `> ${line.prefix}` : '>'
  if (!line.inlines.length) return [{ prefix: head, inlines: [] }]
  const segments: WecomMdInline[][] = [[]]
  for (const inline of line.inlines) {
    if (inline.kind === 'raw' && inline.text === '\n') {
      segments.push([])
      continue
    }
    segments[segments.length - 1]!.push(inline)
  }
  return segments.filter(segment => segment.length).map(inlines => ({ prefix: head, inlines }))
}

/** A quote block: every line of every child block gets the `> ` prefix; blocks are separated by a bare `>`. */
function quoteNode(children: readonly WecomMdNode[]): WecomMdTextNode {
  const lines: WecomMdLine[] = []
  for (const child of children) {
    const childLines = child.kind === 'md' ? child.lines : [{ prefix: '', inlines: inlinesOf([child]) }]
    if (lines.length) lines.push({ prefix: '>', inlines: [] })
    for (const line of childLines) lines.push(...quoteLine(line))
  }
  return { kind: 'md', lines }
}

/** The table cell text: flattened to one line, pipes escaped. */
function cellText(cell: WecomMdCellNode | undefined): string {
  if (!cell) return ''
  return inlineLabel(cell.inlines)
    .replace(/\s*\n\s*/g, ' ')
    .replace(/\\\n/g, ' ')
    .replace(/(?<!\\)\|/g, '\\|')
    .trim()
}

function tableNode(children: readonly WecomMdNode[]): WecomMdTextNode {
  const rows = children.filter((node): node is WecomMdRowNode => node.kind === 'row')
  const columns = Math.max(1, ...rows.map(row => row.cells.length))
  const rowLine = (row: WecomMdRowNode | undefined): string => {
    const cells: string[] = []
    for (let column = 0; column < columns; column++) cells.push(cellText(row?.cells[column]))
    return `| ${cells.join(' | ')} |`
  }
  const aligns: (Align | undefined)[] = []
  for (let column = 0; column < columns; column++) {
    aligns.push(rows.map(row => row.cells[column]?.align).find(align => align !== undefined && align !== 'left'))
  }
  const separator = `| ${aligns.map(align => align === 'right' ? '---:' : align === 'center' ? ':---:' : '---').join(' | ')} |`
  return {
    kind: 'md',
    lines: [
      { prefix: '', inlines: [asRaw(rowLine(rows[0]))] },
      { prefix: '', inlines: [asRaw(separator)] },
      ...rows.slice(1).map(row => ({ prefix: '', inlines: [asRaw(rowLine(row))] })),
    ],
  }
}

function cellNode(el: Element<'th' | 'td'>, ctx: RenderContext<WecomMdTypes>, header: boolean): WecomMdCellNode {
  return {
    kind: 'cell',
    header,
    ...el.attrs.align ? { align: el.attrs.align } : {},
    inlines: inlinesOf(ctx.render(el.children)),
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Assemble

/**
 * Group the transformed nodes into platform messages: the text of all `md`
 * blocks is the one markdown content (blocks separated by a blank line), an
 * `hr` is isolated with blank lines so it cannot bind to the preceding line,
 * and every image / file becomes its own message in tree order — a block image
 * directly, an inline image hoisted out of its line and reported `moved`.
 */
function assemble(nodes: readonly WecomMdNode[], envelope: Envelope, ctx: RenderContext<WecomMdTypes>): WecomMdDraft[] {
  const drafts: WecomMdDraft[] = []
  let content = ''
  if (envelope.title) {
    // 标题进 markdown 文本首行（方言有 ATX 标题）；副标题是独立的正文段落。
    const value = ctx.text(envelope.title.children).trim()
    const subtitle = envelope.title.attrs.subtitle?.trim()
    const head = value ? `# ${value}` : ''
    content = [head, ...subtitle ? [`*${escapeWecomMd(subtitle)}*`] : []].filter(Boolean).join('\n\n')
  }
  const pushContent = (text: string): void => {
    if (!text) return
    content += content ? `\n\n${text}` : text
  }
  const flush = (): void => {
    if (!content) return
    drafts.push({ kind: 'markdown', content })
    content = ''
  }
  for (const node of nodes) {
    if (node.kind === 'image') {
      flush()
      drafts.push({ kind: 'media', ref: node.ref })
      continue
    }
    if (node.kind === 'media') {
      flush()
      drafts.push({ kind: 'media', ref: node.ref, ...node.name ? { name: node.name } : {} })
      continue
    }
    if (node.kind === 'hr') {
      pushContent('---')
      continue
    }
    const lines = node.kind === 'md' ? node.lines : [{ prefix: '', inlines: inlinesOf([node]) }]
    // 一个 md 块的行以 `\n` 相接，块与块之间才用空行；行内图片把正文断开。
    const lineTexts: string[] = []
    for (const line of lines) {
      let text = line.prefix
      for (const inline of line.inlines) {
        if (inline.kind !== 'inline-image') {
          text += inline.text
          continue
        }
        // 行内图片提升为独立部件：到此为止的正文先落盘，图片自己成为一条消息。
        lineTexts.push(text)
        pushContent(lineTexts.join('\n'))
        lineTexts.length = 0
        flush()
        drafts.push({ kind: 'media', ref: inline.ref })
        if (inline.path !== undefined) ctx.report.moved.push({ tag: 'img', reason: 'own-paragraph', path: inline.path })
        text = ''
      }
      lineTexts.push(text)
    }
    if (lineTexts.length) {
      pushContent(lineTexts.join('\n'))
      lineTexts.length = 0
    }
  }
  flush()
  if (!drafts.length) drafts.push({ kind: 'markdown', content: '' })
  if (drafts.length > 1) ctx.report.split += drafts.length - 1
  return drafts
}

// ---------------------------------------------------------------------------------------------------------------
// Serialize

/** The exact request body of one draft (also the shape `check` measures with placeholder keys). */
function payloadOf(draft: WecomMdDraft, key: (ref: ResourceRef) => string): WecomPayload {
  if (draft.kind === 'markdown') return { msgtype: 'markdown', markdown: { content: draft.content } }
  if (draft.ref.kind === 'image') return { msgtype: 'image', image: { media_id: key(draft.ref) } }
  return { msgtype: 'file', file: { media_id: key(draft.ref) } }
}

/** The mode. Pure: the config only shapes the limits. */
export function createWecomMarkdownMode(config: WecomMdModeConfig): Mode<WecomMdTypes> {
  const payloadLimit = config.payloadBytes ?? WECOM_MARKDOWN_BYTES

  const elements = new ElementRegistry<WecomMdTypes>()
    .register('text', el => asText(el.attrs.content))
    // The dialect treats a newline as a break, so `<br>` is one.
    .register('br', () => asRaw('\n'))
    .register('p', (el, ctx) => ({
      kind: 'md',
      lines: [{ prefix: '', inlines: inlinesOf(ctx.render(el.children)) }],
    }))
    // A root `<title>` becomes the first markdown heading through `assemble`.
    .envelope('title')
    .register('b', (el, ctx) => wrapChildren('**', '**', ctx, el))
    .register('i', (el, ctx) => wrapChildren('*', '*', ctx, el))
    .register('code', (el, ctx) => asRaw(codeSpan(ctx.text(el.children))))
    .register('a', (el, ctx) => {
      const href = el.attrs.href?.trim()
      const inlines = inlinesOf(ctx.render(el.children))
      if (!href) return inlines
      const label = inlineLabel(inlines)
      if (!label || label === href) return [asRaw(escapeLinkHref(href))]
      return [asRaw(`[${label}](${escapeLinkHref(href)})`)]
    })
    .register('h1', (el, ctx) => headingNode(HEADING_LEVELS.h1, ctx, el))
    .register('h2', (el, ctx) => headingNode(HEADING_LEVELS.h2, ctx, el))
    .register('h3', (el, ctx) => headingNode(HEADING_LEVELS.h3, ctx, el))
    .register('h4', (el, ctx) => headingNode(HEADING_LEVELS.h4, ctx, el))
    .register('h5', (el, ctx) => headingNode(HEADING_LEVELS.h5, ctx, el))
    .register('h6', (el, ctx) => headingNode(HEADING_LEVELS.h6, ctx, el))
    .register('ul', (el, ctx) => listNode(el, ctx, false))
    .register('ol', (el, ctx) => listNode(el, ctx, true))
    .register('li', (el, ctx) => {
      const lines: WecomMdLine[] = []
      for (const node of ctx.render(el.children)) {
        // A list item's blocks share the item's paragraph; a nested list already carries its indented lines.
        if (node.kind === 'md') lines.push(...node.lines.map(line => ({ prefix: line.prefix, inlines: [...line.inlines] })))
        else lines.push({ prefix: '', inlines: inlinesOf([node]) })
      }
      return { kind: 'li', lines, ...typeof el.attrs.checked === 'boolean' ? { checked: el.attrs.checked } : {} }
    }, { variants: ['checked', 'nested'] })
    .register('blockquote', (el, ctx) => quoteNode(ctx.render(el.children)))
    .register('pre', (el, ctx) => {
      const lang = el.attrs.lang?.trim()
      return {
        kind: 'md',
        lines: [{ prefix: '', inlines: [asRaw(fenceBlock(ctx.text(el.children), lang || undefined))] }],
      }
    }, { variants: ['lang'] })
    .register('hr', () => ({ kind: 'hr' }))
    .register('table', (el, ctx) => tableNode(ctx.render(el.children)), { variants: ['align'] })
    .register('tr', (el, ctx) => ({
      kind: 'row',
      cells: ctx.render(el.children).filter((node): node is WecomMdCellNode => node.kind === 'cell'),
    }))
    .register('th', (el, ctx) => cellNode(el, ctx, true))
    .register('td', (el, ctx) => cellNode(el, ctx, false), { variants: ['block'] })
    .register('img', (el, ctx) => ({
      kind: 'image',
      ref: ctx.resource('image', el.attrs.src, {
        ...el.attrs.width !== undefined ? { width: el.attrs.width } : {},
        ...el.attrs.height !== undefined ? { height: el.attrs.height } : {},
      }),
      ...el.attrs.alt ? { alt: el.attrs.alt } : {},
      path: ctx.stableId(el),
    }), { variants: ['inline'] })
    .register('file', (el, ctx) => {
      const { src, name } = el.attrs
      return {
        kind: 'media',
        ref: ctx.resource('file', src, name ? { name } : {}),
        ...name ? { name } : {},
        path: ctx.stableId(el),
      }
    })

  return defineMode<WecomMdTypes>()({
    id: 'markdown',
    elements,
    limits: { 'limit.payload.bytes': payloadLimit, 'limit.stream.interval': config.streamIntervalMs },
    // 分割线是方言原生语法（`---`），丢失它不可接受：带 `<hr>` 的内容由本模式原生渲染。
    degradation: { forbidden: ['hr'] },
    assemble,
    serialize: (msg: Prepared<WecomMdDraft>, _ctx: SerializeContext) => payloadOf(msg.draft, ref => msg.resolved.get(ref)?.key ?? ''),
    check: draft => {
      if (draft.kind !== 'markdown') return []
      const actual = new TextEncoder().encode(draft.content).length
      if (actual <= payloadLimit) return []
      const violation: LimitViolation = {
        kind: 'size',
        key: 'limit.payload.bytes',
        limit: payloadLimit,
        actual,
        message: `the markdown content is ${actual} bytes and the platform accepts ${payloadLimit}`,
      }
      return [violation]
    },
  })
}
