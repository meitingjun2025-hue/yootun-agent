/**
 * text 模式用例（设计规格 5.10 / 4.7）：元素规则表逐行（text / br / p / b / i /
 * s / u / code / pre / a / h1–h6 / ul / ol / li / blockquote / hr / table / 交
 * 互元素 / at / 未注册元素 / img / file / video / audio）、`assemble` 分段（换
 * 行处切、切点早于上限 60% 硬切、代理对不拆开、`limit.message.parts` 截断并
 * 产生降级报告、空块丢弃、整条无可发送内容时一个 `[空消息]` draft）、媒体部件
 * 独立成 draft 且与文本分段共同占用条数预算、`serialize` 的媒体 payload、
 * `limits` 与 `check`。语料 goldens 住 `tests/goldens/text/*.json`
 * （`IM_GOLDENS=update` 重录）。运行：
 * `pnpm --filter @yootun/cordis-plugin-im-adapter-weixin test`。
 */
import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { h, type Target } from '@deepseek-ai/cordis-plugin-im-core'
import { expectGolden, mountFakeAdapter } from '@deepseek-ai/cordis-plugin-im-core/testing'
import { WEIXIN_MAX_TEXT_CHARS } from '../src/config.ts'
import { createWeixinTextMode, splitWeixinText } from '../src/modes/text.ts'

const goldenDir = 'tests/goldens/text'
const target: Target = { chat: { id: 'fake:test', type: 'direct' } }

const mounted: { dispose(): Promise<void> }[] = []

after(async () => {
  for (const item of mounted.splice(0)) await item.dispose()
})

/** Mount the text mode on a FakeAdapter (the real core pipeline, no network). */
async function mount() {
  const result = await mountFakeAdapter({ modes: { text: createWeixinTextMode() } })
  mounted.push({ dispose: () => result.ctx.fiber.dispose() })
  return result.bot
}

/** The text bodies of the rendered payloads. */
function texts(payloads: unknown[]): string[] {
  return payloads.map(payload => (payload as { kind: string; text: string }).text)
}

test('every inline and block element renders per the vocabulary table', async () => {
  const bot = await mount()
  const { payloads } = await bot.render(target, h('message',
    h('p', 'plain ', h('b', 'bold'), ' ', h('i', 'italic'), ' ', h('s', 'strike'), ' ', h('u', 'underline'), ' ',
      h('code', 'x = 1'), h('br'), 'second line ', h('at', { type: 'user', id: 'u1', name: 'Alice' }))))
  assert.deepEqual(texts(payloads), ['plain bold italic strike underline x = 1\nsecond line @Alice'])
})

test('links, headings, lists, quotes, rules, tables and code blocks degrade to plain text', async () => {
  const bot = await mount()
  const { payloads } = await bot.render(target, [
    h('p', h('a', { href: 'https://example.com/docs' }, 'the docs'), ' ', h('a', { href: 'https://example.com' }, 'https://example.com')),
    h('h2', '小标题'),
    h('ul', h('li', '第一项'), h('li', { checked: true }, '完成'), h('li', '父项', h('ul', h('li', '子项')))),
    h('ol', { start: 3 }, h('li', '第三')),
    h('blockquote', h('p', '引用内容')),
    h('hr'),
    h('table', h('tr', h('th', '姓名'), h('th', '数量')), h('tr', h('td', '苹果'), h('td', '3'))),
    h('pre', { lang: 'ts' }, 'const x = 1'),
  ])
  assert.deepEqual(texts(payloads), [
    'the docs（https://example.com/docs） https://example.com\n\n'
    + '小标题\n\n'
    + '- 第一项\n- 完成\n- 父项\n  - 子项\n\n'
    + '3. 第三\n\n'
    + '引用内容\n\n'
    + '——————\n\n'
    + '姓名 ｜ 数量\n\n苹果 ｜ 3\n\n'
    + 'const x = 1',
  ])
})

test('interactive elements degrade to their button text, line by line', async () => {
  const bot = await mount()
  const { payloads } = await bot.render(target, h('message',
    h('button', { type: 'action', id: 'b1' }, '批准'),
    h('button', { type: 'action', id: 'b2' }, '拒绝'),
    h('select', { id: 's1' }, h('option', { value: 'a' }, '选项 A'), h('option', { value: 'b' }, '选项 B')),
    h('input', { type: 'checkbox', name: 'c1', label: '勾选框' })))
  // 顶层交互元素各自成块（块间空行）；select 的选项逐行；checkbox 文字取 attrs.text。
  assert.deepEqual(texts(payloads), ['批准\n\n拒绝\n\n选项 A\n选项 B\n\n勾选框'])
})

test('an unregistered element renders its children text', async () => {
  const bot = await mount()
  const { payloads } = await bot.render(target, h('message', h('span', { color: 'danger' }, '彩色文字')))
  assert.deepEqual(texts(payloads), ['彩色文字'])
})

test('long text splits at line breaks inside the window', async () => {
  const bot = await mount()
  const line = 'a'.repeat(600)
  const { payloads } = await bot.render(target, h('message', h('p', `${line}\n${line}\n${line}`)))
  // 两个换行都在 1800 窗口内且晚于 60%：按最后的换行切，产出两段。
  const parts = texts(payloads)
  assert.equal(parts.length, 2)
  assert.ok(parts[0]?.includes('\n'), 'the first part ends at the split line break')
  assert.equal(parts[0]?.length, 1201)
  assert.equal(parts[1]?.length, 600)
})

test('long text hard-cuts at the limit when the last break is too early', async () => {
  const bot = await mount()
  const first = `${'a'.repeat(1000)}\n`
  const rest = 'b'.repeat(1500)
  const { payloads } = await bot.render(target, h('message', h('p', first + rest)))
  const parts = texts(payloads)
  // 唯一换行在 1000（早于 1800 的 60% = 1080）：硬切到 1800。
  assert.equal(parts.length, 2)
  assert.equal(parts[0]?.length, 1800)
  assert.equal(parts[1]?.length, 701)
})

test('splitWeixinText protects against degenerate maxChars values', () => {
  // 下限保护：maxChars 0（或负值）不产生死循环——按 1 处理，有限返回。
  assert.deepEqual(splitWeixinText('abc', 0), ['a', 'b', 'c'])
  assert.deepEqual(splitWeixinText('abc', -5), ['a', 'b', 'c'])
  // 以换行开头、窗口为 1：换行被剥、内容有限推进。
  assert.deepEqual(splitWeixinText('\nab', 1), ['a', 'b'])
})

test('splitWeixinText never splits a surrogate pair', () => {
  // 1799 个 ASCII + 一个代理对（emoji）：硬切点 1800 落在代理对中间，回退一位。
  const text = `${'a'.repeat(1799)}😀${'b'.repeat(50)}`
  const chunks = splitWeixinText(text)
  assert.equal(chunks.length, 2)
  assert.equal(chunks[0]?.length, 1799)
  assert.ok(chunks[0] && !/\uD83D$/u.test(chunks[0]), 'the first chunk does not end with a lone high surrogate')
  assert.ok(chunks[1]?.startsWith('😀'), 'the second chunk keeps the whole emoji')
  // 硬切点不落在代理对附近时精确切分：emoji 起于 1898，切点 1800 落在 b 区。
  const withBreak = `${'a'.repeat(100)}\n${'b'.repeat(1797)}😀rest`
  const broken = splitWeixinText(withBreak)
  assert.equal(broken.length, 2)
  assert.equal(broken[0]?.length, 1800)
  assert.equal(broken[1], `${'b'.repeat(98)}😀rest`)
  // 任何切分结果的块内都不出现被拆开的代理对（孤高代理结尾 + 孤低代理开头）。
  for (const group of [chunks, broken]) {
    for (let index = 0; index < group.length; index += 1) {
      const chunk = group[index] ?? ''
      assert.ok(!/[\uD800-\uDBFF]$/.test(chunk), `chunk ${index} does not end with a lone high surrogate`)
      assert.ok(!/^[\uDC00-\uDFFF]/.test(chunk), `chunk ${index} does not start with a lone low surrogate`)
    }
  }
})

test('parts beyond the message limit are truncated with a degradation report', async () => {
  const bot = await mount()
  const paragraphs = Array.from({ length: 12 }, (_, index) => h('p', `段落${index} ${'内容'.repeat(600)}`))
  const { payloads, report } = await bot.render(target, h('message', ...paragraphs))
  assert.equal(payloads.length, 8, 'truncated to the declared message-parts limit')
  // 降级报告：超出部分在本地截断（what 计入丢弃条数）。
  assert.ok(report.dropped.some(entry => entry.reason.includes('实际条数超出平台上限')), JSON.stringify(report.dropped))
  assert.ok(texts(payloads).every(text => text.length <= WEIXIN_MAX_TEXT_CHARS))
})

test('empty blocks are dropped and a message with nothing sendable renders one [空消息] draft', async () => {
  const bot = await mount()
  const empty = await bot.render(target, h('message', h('p', '   '), h('span', '')))
  assert.deepEqual(texts(empty.payloads), ['[空消息]'])
  const mixed = await bot.render(target, h('message', h('p', '  '), h('p', '正文')))
  assert.deepEqual(texts(mixed.payloads), ['正文'])
})

test('an empty li takes its number slot', async () => {
  const bot = await mount()
  // 空 li 占用一个序号(有意变化:按 HTML 语义第二项本来就是第 2 项)。
  const emptyItem = await bot.render(target, h('message', h('ol', h('li'), h('li', 'b'))))
  assert.deepEqual(emptyItem.payloads.map(payload => (payload as { kind: string }).kind), ['text'])
  assert.deepEqual(emptyItem.payloads.map(payload => (payload as { kind: string; text?: string }).text), ['2. b'])
})

test('leading media occupies the slot without showing a marker', async () => {
  const bot = await mount()
  // 媒体在项首:序号被占用但不显示为文本,第二项仍是 2.。
  const leading = await bot.render(target, h('message', h('ol',
    h('li', h('p', h('img', { src: 'https://example.com/first.png' })), h('p', '后')), h('li', 'b'))))
  assert.deepEqual(leading.payloads.map(payload => (payload as { kind: string }).kind), ['image', 'text'])
  assert.deepEqual(leading.payloads.map(payload => (payload as { kind: string; text?: string }).text),
    [undefined, '   后\n2. b'])
})

test('whitespace text nodes between list children take no number slot', async () => {
  const bot = await mount()
  // 列表子元素之间的空白文本节点不消耗序号(marker 在子元素级分配)。
  const blanksOrdered = await bot.render(target, h('message', h('ol', h('li', 'a'), '\n  ', h('li', 'b'))))
  assert.deepEqual(blanksOrdered.payloads.map(payload => (payload as { text?: string }).text), ['1. a\n2. b'])
  const blanksUnordered = await bot.render(target, h('message', h('ul', h('li', 'a'), '\n  ', h('li', 'b'))))
  assert.deepEqual(blanksUnordered.payloads.map(payload => (payload as { text?: string }).text), ['- a\n- b'])
})

test('text after each media part of one item keeps the continuation indent', async () => {
  const bot = await mount()
  // 同一项内两个媒体夹文字:媒体之后的文字都用续行缩进(缩进只切换一次,不恢复 marker)。
  const doubleMedia = await bot.render(target, h('message', h('ol',
    h('li', h('p', '前'), h('p', h('img', { src: 'https://example.com/1.png' })), h('p', '中'),
      h('p', h('img', { src: 'https://example.com/2.png' })), h('p', '后')), h('li', 'b'))))
  assert.deepEqual(doubleMedia.payloads.map(payload => (payload as { kind: string }).kind),
    ['text', 'image', 'text', 'image', 'text'])
  assert.deepEqual(doubleMedia.payloads.map(payload => (payload as { kind: string; text?: string }).text),
    ['1. 前', undefined, '   中', undefined, '   后\n2. b'])
})

test('a media split keeps one marker per list item and the numbering stays trustworthy', async () => {
  const bot = await mount()
  // 有序:同一项内「前文 + 图片 + 后文」只占一个序号,第二项是 2. 而不是 3.。
  const ordered = await bot.render(target, h('message',
    h('ol', h('li', h('p', '前文'), h('p', h('img', { src: 'https://example.com/o.png' })), h('p', '后文')), h('li', '第二项'))))
  assert.deepEqual(ordered.payloads.map(payload => (payload as { kind: string }).kind), ['text', 'image', 'text'])
  assert.deepEqual(ordered.payloads.map(payload => (payload as { kind: string; text?: string }).text),
    ['1. 前文', undefined, '   后文\n2. 第二项'])
  // 无序:同一项不得出现两个 `- `。
  const unordered = await bot.render(target, h('message',
    h('ul', h('li', h('p', '前文'), h('p', h('img', { src: 'https://example.com/u.png' })), h('p', '后文')), h('li', '第二项'))))
  assert.deepEqual(unordered.payloads.map(payload => (payload as { kind: string }).kind), ['text', 'image', 'text'])
  assert.deepEqual(unordered.payloads.map(payload => (payload as { kind: string; text?: string }).text),
    ['- 前文', undefined, '  后文\n- 第二项'])
  // 对照:同样内容不含图片时是一个文本 draft,序号连续(既有 golden 形态不变)。
  const plain = await bot.render(target, h('message',
    h('ol', h('li', '前文 后文'), h('li', '第二项'))))
  assert.deepEqual(plain.payloads.map(payload => (payload as { text?: string }).text), ['1. 前文 后文\n2. 第二项'])
})

test('media inside block containers keeps its part semantics instead of vanishing', async () => {
  const bot = await mount()
  // 列表项内图片:图片部件产出,列表文字保留(`- ![x](url)` 经 normalize 是
  // <li><p><img></p></li>,设计规格 5.10 的「img → 独立 image 部件」不限容器)。
  const inList = await bot.render(target, h('message',
    h('ul', h('li', h('p', '说明文字'), h('p', h('img', { src: 'https://example.com/in-list.png' })), h('p', '列表后续')))))
  assert.deepEqual(inList.payloads.map(payload => (payload as { kind: string }).kind), ['text', 'image', 'text'])
  // 同一项只出现一个 marker:首段带 `- `,媒体之后的段用等宽缩进(无第二个 `- `)。
  assert.equal((inList.payloads[0] as { text?: string }).text, '- 说明文字')
  assert.equal((inList.payloads[2] as { text?: string }).text, '  列表后续')
  // 引用块内文件:file 部件产出,引用文字保留。
  const inQuote = await bot.render(target, h('message',
    h('blockquote', h('p', '引用开头'), h('file', { src: 'https://example.com/in-quote.pdf', name: 'in-quote.pdf' }), h('p', '引用结尾'))))
  assert.deepEqual(inQuote.payloads.map(payload => (payload as { kind: string }).kind), ['text', 'file', 'text'])
  assert.equal((inQuote.payloads[0] as { text?: string }).text, '引用开头')
  assert.equal((inQuote.payloads[2] as { text?: string }).text, '引用结尾')
  // 标题与表格单元格内媒体同样提升为部件。
  const inHeading = await bot.render(target, h('message', h('h2', '标题', h('img', { src: 'https://example.com/h.png' }))))
  assert.deepEqual(inHeading.payloads.map(payload => (payload as { kind: string }).kind), ['text', 'image'])
  assert.equal((inHeading.payloads[0] as { text?: string }).text, '标题')
  const inCell = await bot.render(target, h('message', h('table', h('tr', h('th', '列头'), h('td', '数据', h('img', { src: 'https://example.com/cell.png' })), h('td', '末列')))))
  assert.deepEqual(inCell.payloads.map(payload => (payload as { kind: string }).kind), ['text', 'image', 'text'])
  // 表头行后的空行(既有语义)在第一个块尾部;断流后的续块不再重复表头空行。
  assert.equal((inCell.payloads[0] as { text?: string }).text, '列头 ｜ 数据\n')
  assert.equal((inCell.payloads[2] as { text?: string }).text, '末列')
})

test('media that cannot ride an inline run is reported as dropped instead of vanishing', async () => {
  const bot = await mount()
  // a 的链接文字、按钮标签里的媒体:不产部件(位置放不进部件流),但必须
  // 有降级报告——不得静默丢弃。
  const inLink = await bot.render(target, h('message', h('p', h('a', { href: 'https://example.com' }, h('img', { src: 'https://example.com/link.png' }), '链接'))))
  assert.deepEqual(inLink.payloads.map(payload => (payload as { kind: string }).kind), ['text'])
  assert.ok(inLink.report.dropped.some(entry => entry.what.includes('<a>')), JSON.stringify(inLink.report.dropped))
  const inButton = await bot.render(target, h('message', h('button', { type: 'action', id: 'b' }, h('img', { src: 'https://example.com/btn.png' }), '按钮')))
  assert.deepEqual(inButton.payloads.map(payload => (payload as { kind: string }).kind), ['text'])
  assert.ok(inButton.report.dropped.some(entry => entry.what.includes('<button>')), JSON.stringify(inButton.report.dropped))
  const inMark = await bot.render(target, h('message', h('p', '前', h('b', h('img', { src: 'https://example.com/bold.png' })), '后')))
  assert.deepEqual(inMark.payloads.map(payload => (payload as { kind: string }).kind), ['text'])
  assert.ok(inMark.report.dropped.some(entry => entry.what.includes('<b>')), JSON.stringify(inMark.report.dropped))
  assert.equal((inMark.payloads[0] as { text?: string }).text, '前后')
})

test('media parts become their own drafts and the text around them splits into its own blocks', async () => {
  const bot = await mount()
  // 图片是独立 draft,前后文本各自成块。
  const withImage = await bot.render(target, h('message', h('p', '看这张图'), h('img', { src: 'https://example.com/pic.png' }), h('p', '第二段')))
  assert.deepEqual(withImage.payloads.map(payload => (payload as { kind: string }).kind), ['text', 'image', 'text'])
  assert.deepEqual(withImage.payloads.map(payload => (payload as { kind: string; text?: string }).text), ['看这张图', undefined, '第二段'])
  // file / video / audio 都是 file draft;video 以文件发送(设计规格 1.3)。
  const media = await bot.render(target, h('message',
    h('file', { src: 'https://example.com/a.pdf', name: 'a.pdf' }),
    h('video', { src: 'https://example.com/clip.mp4', name: 'clip.mp4' }),
    h('audio', { src: 'https://example.com/voice.opus', name: 'voice.opus' })))
  assert.deepEqual(media.payloads.map(payload => (payload as { kind: string }).kind), ['file', 'file', 'file'])
  const kinds = media.payloads.map(payload => (payload as { media?: string }).media)
  assert.ok(kinds.every(key => key !== undefined && key !== ''), 'every media draft resolved a key')
  // 行内图片把段落断开:文本落为独立块,图片部件在中间。
  const inline = await bot.render(target, h('message', h('p', '前', h('img', { src: 'https://example.com/i.png' }), '后')))
  assert.deepEqual(inline.payloads.map(payload => (payload as { kind: string }).kind), ['text', 'image', 'text'])
  assert.deepEqual(inline.payloads.map(payload => (payload as { kind: string; text?: string }).text), ['前', undefined, '后'])
  // 连续文本仍合并为一个 draft(块间空行),只有超长或媒体才分。
  const merged = await bot.render(target, h('message', h('p', '甲'), h('p', '乙')))
  assert.deepEqual(texts(merged.payloads), ['甲\n\n乙'])
})

test('media drafts and text segments share the message-parts budget', async () => {
  const bot = await mount()
  // 连续超限段落(6604 字分 4 条)+ 5 个媒体 = 9 条 > 8:截断为 8 并报告,
  // 顺序保持(文本段在前,媒体殿后,超出的媒体被截)。
  const paragraphs = [h('p', '0'.repeat(2200)), h('p', '1'.repeat(2200)), h('p', '2'.repeat(2200))]
  const media = [
    h('img', { src: 'https://example.com/1.png' }),
    h('file', { src: 'https://example.com/2.pdf', name: '2.pdf' }),
    h('video', { src: 'https://example.com/3.mp4', name: '3.mp4' }),
    h('audio', { src: 'https://example.com/4.opus', name: '4.opus' }),
    h('img', { src: 'https://example.com/5.png' }),
  ]
  const { payloads, report } = await bot.render(target, h('message', ...paragraphs, ...media))
  assert.equal(payloads.length, 8, 'truncated to the shared budget of 8')
  assert.ok(report.dropped.some(entry => entry.reason.includes('实际条数超出平台上限')), JSON.stringify(report.dropped))
  const kinds = payloads.map(payload => (payload as { kind: string }).kind)
  assert.deepEqual(kinds.slice(0, 4), ['text', 'text', 'text', 'text'], 'the text segments keep their order')
  assert.deepEqual(kinds.slice(4), ['image', 'file', 'file', 'file'], 'the media drafts fill the budget the text left')
})

test('the corpus records payload goldens', async () => {
  const bot = await mount()
  const cases: [string, ReturnType<typeof h>][] = [
    ['inline', h('message', h('p', 'plain ', h('b', 'bold'), ' ', h('code', 'c')))],
    ['blocks', h('message', h('h1', '标题'), h('p', '第一段'), h('blockquote', '引用'), h('hr'))],
    ['list', h('message', h('ul', h('li', '甲'), h('li', '乙', h('ul', h('li', '丙')))), h('ol', h('li', '一')))],
    ['table', h('message', h('table', h('tr', h('th', '列A'), h('th', '列B')), h('tr', h('td', '1'), h('td', '2'))))],
    ['interactive', h('message', h('button', { type: 'action', id: 'b' }, '按钮'), h('select', { id: 's' }, h('option', { value: 'x' }, '选项')))],
    ['link', h('message', h('a', { href: 'https://example.com/x' }, '文档'))],
    ['split', h('message', h('p', `${'a'.repeat(600)}\n${'a'.repeat(600)}\n${'a'.repeat(600)}`))],
    ['empty', h('message', h('p', '  '))],
    // 媒体案:dry-run 键是确定的(dryrun:<kind>:<src>),payload 形态完整。
    ['media', h('message', h('p', '附件如下'), h('img', { src: 'https://example.com/pic.png' }), h('file', { src: 'https://example.com/a.pdf', name: 'a.pdf' }))],
  ]
  for (const [name, content] of cases) {
    const { payloads } = await bot.render(target, content)
    expectGolden(name, payloads, { dir: goldenDir })
  }
})

test('limits declare the text cap and the message-parts cap, and check measures the JS string length', async () => {
  const mode = createWeixinTextMode()
  assert.deepEqual(mode.limits, { 'limit.text.chars': 1800, 'limit.message.parts': 8 })
  const check = mode.check
  assert.ok(check !== undefined, 'the mode declares the size check')
  assert.deepEqual(check('a'.repeat(1800)), [])
  const violations = check('a'.repeat(1801))
  assert.equal(violations.length, 1)
  assert.equal(violations[0]?.kind, 'size')
  assert.equal(violations[0]?.limit, 1800)
  assert.equal(violations[0]?.actual, 1801)
})
