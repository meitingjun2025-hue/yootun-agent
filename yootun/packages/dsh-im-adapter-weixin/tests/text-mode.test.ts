/**
 * text 模式用例（设计规格 5.10）：元素规则表逐行（text / br / p / b / i / s /
 * u / code / pre / a / h1–h6 / ul / ol / li / blockquote / hr / table / 交互元
 * 素 / at / 未注册元素）、`assemble` 分段（换行处切、切点早于上限 60% 硬切、
 * 代理对不拆开、`limit.message.parts` 截断并产生降级报告、空块丢弃、整条无可
 * 发送内容时一个 `[空消息]` draft）、`limits` 与 `check`。语料 goldens 住
 * `tests/goldens/text/*.json`（`IM_GOLDENS=update` 重录）。`img` / `file` /
 * `video` / `audio` 部件随工单 M2 注册。运行：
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
