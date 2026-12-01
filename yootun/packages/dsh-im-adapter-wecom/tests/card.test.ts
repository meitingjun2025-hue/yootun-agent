/**
 * card 模式用例（设计规格 5.8/5.11）：全语料 goldens（task_id 掩蔽后比较，
 * `IM_GOLDENS=update` 重录）与性质断言——按钮卡片（key/text/style）、正文截
 * 断进 title/desc 并体现在降级报告、样式映射、`limit.buttons.row` 校验、
 * `buttons: false` 的文本降级、task_id 平台字符集。
 * 运行：`pnpm --filter @yootun/cordis-plugin-im-adapter-wecom test`。
 */
import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import * as Markdown from '@deepseek-ai/cordis-plugin-im-markdown'
import { h } from '@deepseek-ai/satori-element'
import type { Target } from '@deepseek-ai/cordis-plugin-im-core'
import { expectGolden, mountFakeAdapter, renderCorpus } from '@deepseek-ai/cordis-plugin-im-core/testing'
import {
  cardButtonStyle, createWecomCardMode, serializeCard,
  type WecomCardDraft,
  WECOM_CARD_BUTTONS_ROW, WECOM_CARD_DESC_CHARS, WECOM_CARD_TASK_ID_PATTERN, WECOM_CARD_TITLE_CHARS,
} from '../src/modes/card.ts'

const goldenDir = 'tests/goldens/card'
const target: Target = { chat: { id: 'fake:test', type: 'group' } }

const mounted: { dispose(): Promise<void> }[] = []

after(async () => {
  for (const item of mounted.splice(0)) await item.dispose()
})

/** Mount the card mode on a FakeAdapter; `buttons: false` exercises the degraded table. */
async function mount(buttons = true) {
  const result = await mountFakeAdapter({ modes: { card: createWecomCardMode({ buttons }) } })
  await result.ctx.plugin(Markdown)
  mounted.push({ dispose: () => result.ctx.fiber.dispose() })
  return result.bot
}

/** Mask the generated `task_id` so the golden comparison sees stable payloads. */
function mask(payloads: unknown[]): unknown {
  return JSON.parse(JSON.stringify(payloads), (key, value) =>
    key === 'task_id' ? '<task_id>' : value)
}

test('every corpus case records a payload golden (task_id masked)', async () => {
  const bot = await mount()
  const renderings = await renderCorpus(bot, 'card')
  assert.ok(renderings.length > 30)
  for (const rendering of renderings) {
    expectGolden(rendering.name, mask(rendering.payloads), { dir: goldenDir })
  }
})

test('an action button renders as a button_interaction card with key, text and style', async () => {
  const bot = await mount()
  const { payloads } = await bot.render(target, [
    h('p', '发布系统告警'),
    h('button-group',
      h('button', { type: 'action', id: 'btn_confirm', onClick: () => {} }, '确认'),
      h('button', { type: 'action', id: 'btn_false', theme: 'danger', onClick: () => {} }, '误报')),
  ])
  assert.equal(payloads.length, 1)
  const card = (payloads[0] as { template_card: Record<string, unknown> }).template_card
  assert.equal(card.card_type, 'button_interaction')
  assert.deepEqual(card.main_title, { title: '发布系统告警' })
  assert.deepEqual(card.button_list, [
    { key: 'btn_confirm', text: '确认', style: 2 },
    { key: 'btn_false', text: '误报', style: 3 },
  ])
  assert.match(String(card.task_id), WECOM_CARD_TASK_ID_PATTERN)
})

test('the body is cut into main_title.title then main_title.desc and the overflow is reported', async () => {
  const bot = await mount()
  const body = '一'.repeat(WECOM_CARD_TITLE_CHARS + WECOM_CARD_DESC_CHARS + 10)
  const { payloads, report } = await bot.render(target, h('p', body))
  const card = (payloads[0] as { template_card: { main_title: { title: string; desc: string } } }).template_card
  assert.equal([...card.main_title.title].length, WECOM_CARD_TITLE_CHARS)
  assert.equal([...card.main_title.desc].length, WECOM_CARD_DESC_CHARS)
  assert.deepEqual(report.dropped, [{ what: `card body (${10} 字)`, reason: 'truncated' }])
})

test('a body within the recommendations lands in title alone and reports nothing', async () => {
  const bot = await mount()
  const { payloads, report } = await bot.render(target, h('p', '短正文'))
  const card = (payloads[0] as { template_card: { main_title: { title: string; desc?: string } } }).template_card
  assert.equal(card.main_title.title, '短正文')
  assert.equal(card.main_title.desc, undefined)
  assert.deepEqual(report.dropped, [])
})

test('button styles map from the variant and the theme', () => {
  assert.equal(cardButtonStyle('primary'), 1)
  assert.equal(cardButtonStyle('danger'), 3)
  assert.equal(cardButtonStyle(undefined, 'info'), 1)
  assert.equal(cardButtonStyle(undefined, 'warning'), 3)
  assert.equal(cardButtonStyle(undefined, 'default'), 2)
  assert.equal(cardButtonStyle(), 2)
})

test('seven buttons violate limit.buttons.row', () => {
  const mode = createWecomCardMode()
  assert.deepEqual(mode.limits, { 'limit.buttons.row': WECOM_CARD_BUTTONS_ROW })
  const draft: WecomCardDraft = {
    kind: 'card', title: 't', desc: '', truncated: 0,
    buttons: Array.from({ length: WECOM_CARD_BUTTONS_ROW + 1 }, (_, index) => ({ key: `k${index}`, text: 'b', style: 2 })),
  }
  const violations = mode.check!(draft)
  assert.equal(violations.length, 1)
  assert.match(violations[0]!.message, /7 buttons/u)
})

test('buttons: false degrades the action button to its label', async () => {
  const bot = await mount(false)
  const { payloads, report } = await bot.render(target, [
    h('p', '带按钮的正文'),
    h('button', { type: 'action', id: 'btn_1', onClick: () => {} }, '确认'),
  ])
  const card = (payloads[0] as { template_card: { main_title: { title: string }; button_list: unknown[] } }).template_card
  assert.match(card.main_title.title, /确认/u)
  assert.deepEqual(card.button_list, [])
  assert.ok(report.degraded.some(entry => entry.tag === 'button' && entry.variant === 'action'))
  assert.ok(report.dropped.some(entry => entry.reason === 'interaction-dropped'))
})

test('a link button degrades to text with the href', async () => {
  const bot = await mount()
  const { payloads, report } = await bot.render(target, [
    h('p', '参考'),
    h('button', { type: 'link', href: 'https://e.com/x' }, '文档'),
  ])
  const card = (payloads[0] as { template_card: { main_title: { title: string } } }).template_card
  assert.match(card.main_title.title, /文档 \(https:\/\/e\.com\/x\)/u)
  assert.ok(report.degraded.some(entry => entry.tag === 'button' && entry.variant === 'link'))
})

test('serializeCard produces the wire body with a fresh task id per serialization', () => {
  const first = serializeCard({ kind: 'card', title: 't', desc: 'd', truncated: 0, buttons: [{ key: 'k', text: 'b', style: 1 }] })
  const second = serializeCard({ kind: 'card', title: 't', desc: 'd', truncated: 0, buttons: [{ key: 'k', text: 'b', style: 1 }] })
  assert.equal(first.msgtype, 'template_card')
  assert.notEqual((first.template_card.task_id as string), (second.template_card.task_id as string))
  assert.match(String(first.template_card.task_id), WECOM_CARD_TASK_ID_PATTERN)
})
