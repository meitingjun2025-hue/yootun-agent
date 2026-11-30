/**
 * markdown 模式用例（设计规格 5.8/5.11）：全语料 goldens（`IM_GOLDENS=update`
 * 重录）与 golden 不能自解释的性质断言——转义、表格、代码块、图片部件拆分、
 * 标题进首行、20480 字节 check、limits 声明、元素表（button / audio / video
 * 不注册，audio/video 经 core fallback 以 file 部件送达）。
 * 运行：`pnpm --filter @yootun/cordis-plugin-im-adapter-wecom test`。
 */
import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import * as Markdown from '@deepseek-ai/cordis-plugin-im-markdown'
import { h } from '@deepseek-ai/satori-element'

import type { Target } from '@deepseek-ai/cordis-plugin-im-core'
import { expectGolden, mountFakeAdapter, renderCorpus } from '@deepseek-ai/cordis-plugin-im-core/testing'
import { createWecomMarkdownMode, escapeBlockStart, escapeWecomMd, WECOM_MARKDOWN_BYTES, type WecomMdDraft } from '../src/modes/markdown.ts'

const goldenDir = 'tests/goldens/markdown'
const target: Target = { chat: { id: 'fake:test', type: 'group' } }

const mounted: { dispose(): Promise<void> }[] = []

after(async () => {
  for (const item of mounted.splice(0)) await item.dispose()
})

/** Mount the markdown mode on a FakeAdapter (the real core pipeline, no network). */
async function mount() {
  const result = await mountFakeAdapter({ modes: { markdown: createWecomMarkdownMode({ streamIntervalMs: 1500 }) } })
  await result.ctx.plugin(Markdown)
  mounted.push({ dispose: () => result.ctx.fiber.dispose() })
  return result.bot
}

test('every corpus case records a payload golden', async () => {
  const bot = await mount()
  const renderings = await renderCorpus(bot, 'markdown')
  assert.ok(renderings.length > 30, `the corpus has ${renderings.length} cases`)
  for (const rendering of renderings) {
    expectGolden(rendering.name, rendering.payloads, { dir: goldenDir })
  }
})

test('escapes the markdown metacharacters of the dialect', () => {
  assert.equal(escapeWecomMd('*a* `b` [c] <d> #e |f|'), '\\*a\\* \\`b\\` \\[c\\] \\<d\\> \\#e \\|f\\|')
  assert.equal(escapeWecomMd('C:\\temp'), 'C:\\\\temp')
  assert.equal(escapeWecomMd('你好，世界 🚀 — plain.'), '你好，世界 🚀 — plain.')
  // 行首元字符：列表、分割线、有序项。
  assert.equal(escapeWecomMd('- item'), '\\- item')
  assert.equal(escapeWecomMd('---'), '\\---')
  assert.equal(escapeWecomMd('1. item'), '1\\. item')
  // 行内近似但不构成块标记的写法不动。
  assert.equal(escapeWecomMd('a - b'), 'a - b')
  assert.equal(escapeWecomMd('1.5 apples'), '1.5 apples')
  assert.equal(escapeWecomMd('text\n- item'), 'text\n\\- item')
  assert.equal(escapeBlockStart('  - nested'), '  \\- nested')
})

test('inline marks, links and mentions render in the dialect', async () => {
  const bot = await mount()
  const { payloads } = await bot.render(target, h('message',
    h('p', 'plain ', h('b', 'bold'), ' ', h('i', 'italic'), ' ', h('code', 'x = 1'), ' ',
      h('a', { href: 'https://example.com/docs' }, 'the docs'), ' ',
      h('at', { type: 'user', id: 'u1', name: 'Alice' }))))
  assert.deepEqual(texts(payloads), ['plain **bold** *italic* `x = 1` [the docs](https://example.com/docs) @Alice'])
})

test('headings, lists, quotes, fences and tables render as the dialect', async () => {
  const bot = await mount()
  const { payloads } = await bot.render(target, [
    h('h1', '标题'),
    h('ul', h('li', '第一项'), h('li', { checked: true }, '完成'), h('li', '父项', h('ul', h('li', '子项')))),
    h('ol', { start: 3 }, h('li', '第三')),
    h('blockquote', h('p', '引用', h('br'), '第二行')),
    h('pre', { lang: 'ts' }, 'const x = 1\n```\nnested'),
    h('table', h('tr', h('th', '姓名'), h('th', { align: 'right' }, '数量')), h('tr', h('td', '苹果'), h('td', '3'))),
  ])
  assert.equal(payloads.length, 1)
  const content = contentOf(payloads[0])
  assert.match(content, /^# 标题\n\n- 第一项\n- \[x\] 完成\n- 父项\n  - 子项\n\n3\. 第三\n\n> 引用\n> 第二行\n\n````ts\nconst x = 1\n```\nnested\n````\n\n\| 姓名 \| 数量 \|\n\| --- \| ---: \|\n\| 苹果 \| 3 \|$/u)
})

test('an image and a file split into their own parts and an inline image is hoisted', async () => {
  const bot = await mount()
  const { payloads, report } = await bot.render(target, [
    h('p', '看这张 ', h('img', { src: 'https://example.com/a.png', alt: '截图' })),
    h('file', { src: 'https://example.com/report.pdf', name: 'report.pdf' }),
    h('p', '完'),
  ])
  assert.deepEqual(payloads.map(payload => (payload as { msgtype: string }).msgtype), ['markdown', 'image', 'file', 'markdown'])
  assert.equal(contentOf(payloads[0]).trim(), '看这张')
  assert.deepEqual((payloads[1] as { image: { media_id: string } }).image, { media_id: 'dryrun:image:https://example.com/a.png' })
  assert.deepEqual((payloads[2] as { file: { media_id: string } }).file, { media_id: 'dryrun:file:https://example.com/report.pdf' })
  assert.equal(contentOf(payloads[3]), '完')
  assert.deepEqual(report.moved.map(entry => entry.reason), ['own-paragraph'])
})

test('audio and video are not registered: the core fallback delivers them as files', async () => {
  const bot = await mount()
  const { payloads, report } = await bot.render(target, [
    h('audio', { src: 'https://example.com/voice.amr', name: 'voice.amr' }),
    h('video', { src: 'https://example.com/clip.mp4', name: 'clip.mp4' }),
  ])
  assert.deepEqual(payloads.map(payload => (payload as { msgtype: string }).msgtype), ['file', 'file'])
  assert.deepEqual(report.degraded.map(entry => entry.tag), ['audio', 'video'])
})

test('a title becomes the first markdown heading and the subtitle follows', async () => {
  const bot = await mount()
  const { payloads, report } = await bot.render(target, [
    h('title', { subtitle: '副标题' }, '周报'),
    h('p', '正文'),
  ])
  // `<title>` 是信封标签：经 assemble 原生进首行，不是降级。
  assert.equal(contentOf(payloads[0]), '# 周报\n\n*副标题*\n\n正文')
  assert.deepEqual(report.degraded, [])
})

test('the divider is isolated by blank lines and never binds to the previous line', async () => {
  const bot = await mount()
  const { payloads } = await bot.render(target, [h('p', '上文'), h('hr'), h('p', '下文')])
  assert.equal(contentOf(payloads[0]), '上文\n\n---\n\n下文')
})

test('check reports a markdown body past 20480 bytes and limits carry the platform caps', () => {
  const mode = createWecomMarkdownMode({ streamIntervalMs: 1500 })
  assert.deepEqual(mode.limits, { 'limit.payload.bytes': WECOM_MARKDOWN_BYTES, 'limit.stream.interval': 1500 })
  const long: WecomMdDraft = { kind: 'markdown', content: 'x'.repeat(WECOM_MARKDOWN_BYTES + 1) }
  const violations = mode.check!(long)
  assert.equal(violations.length, 1)
  assert.match(violations[0]!.message, /20480/u)
  assert.deepEqual(mode.check!({ kind: 'markdown', content: '短' }), [])
})

/** The single markdown text of a one-part render. */
function contentOf(payload: unknown): string {
  return (payload as { markdown: { content: string } }).markdown.content
}

/** The markdown text of a payload collection (single part). */
function texts(payloads: unknown[]): string[] {
  return payloads.map(payload => contentOf(payload))
}
