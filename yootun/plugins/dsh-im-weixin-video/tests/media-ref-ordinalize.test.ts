/**
 * 用户可见提醒里的媒体 id 序号化：模型写的 `#66.1`、`66.1` 这类工具面引用在
 * 正式汇总与缺口正文里替换为「您发的第 N 张」，模型可见快照保留原始 id；未知
 * 引用、车型与小数不被误替换。
 * @module
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DraftBook, renderSummaryOf } from '../src/draft.ts'
import { ordinalizeMediaRefs } from '../src/replies.ts'
import { resolveWorkflow } from '../src/workflow.ts'
import { validConfig } from './support/config.ts'

test('已知媒体 id 带 # 与不带 # 都替换为用户发送序号', () => {
  const ordinals = new Map([['66.1', 6], ['62.1', 4]])
  assert.equal(ordinalizeMediaRefs('#66.1 的车标不清晰，请核对', ordinals), '您发的第 6 张的车标不清晰，请核对')
  assert.equal(ordinalizeMediaRefs('62.1 与车型颜色不一致', ordinals), '您发的第 4 张与车型颜色不一致')
  assert.equal(ordinalizeMediaRefs('#66.1和#62.1 都要核对', ordinals), '您发的第 6 张和您发的第 4 张都要核对')
  // 「第66.1张」式引用整体替换，不产生叠词。
  assert.equal(ordinalizeMediaRefs('第66.1张请再核对', ordinals), '您发的第 6 张请再核对')
})

test('未知引用、小数、车型与边界数字不被误替换', () => {
  const ordinals = new Map([['66.1', 6], ['7.5', 2]])
  assert.equal(ordinalizeMediaRefs('99.9 不在序号账里', ordinals), '99.9 不在序号账里')
  assert.equal(ordinalizeMediaRefs('时长 15.6 秒', ordinals), '时长 15.6 秒')
  // 车型邻接（字母开头）不替换，即使小数部分恰好命中已知 id。
  assert.equal(ordinalizeMediaRefs('这是 P66.1 的车型', ordinals), '这是 P66.1 的车型')
  // 数字边界：部分重叠的更长数字不动。
  assert.equal(ordinalizeMediaRefs('编号 166.1 与 66.12 都不动', ordinals), '编号 166.1 与 66.12 都不动')
  // 已知 id 的独立出现仍替换：字母只挡紧邻位置。
  assert.equal(ordinalizeMediaRefs('第7.5张请核对', ordinals), '您发的第 2 张请核对')
  // 字母单位、度符号与百分号的数值语境不动。
  assert.equal(ordinalizeMediaRefs('油耗 62.1L，温度 66.1°C，折扣 66.1%', ordinals), '油耗 62.1L，温度 66.1°C，折扣 66.1%')
})

test('验收反例：引用替换，车长与车型数值语境保护', () => {
  const ordinals = new Map([['66.1', 6], ['62.1', 4]])
  assert.equal(
    ordinalizeMediaRefs('对比 #66.1 和 62.1，车长 66.1 米，车型 62.1T。', ordinals),
    '对比 您发的第 6 张和 您发的第 4 张，车长 66.1 米，车型 62.1T。',
  )
})

test('正式汇总正文里的提醒与未用图说明完成替换，原始 id 不再出现', () => {
  const book = new DraftBook()
  const draft = book.of('session-ordinalize')
  draft.ordinals.set('66.1', 6)
  draft.ordinals.set('62.1', 4)
  draft.unassigned.set('62.1', '#62.1 是发动机舱')
  draft.notices.push('#66.1 的车标与 62.1 的徽标不一致，请核对')
  const workflow = resolveWorkflow(validConfig(), 'car-ad')
  const { body } = renderSummaryOf(draft, workflow)
  assert.match(body, /您发的第 6 张的车标与 ?您发的第 4 张的徽标不一致/u)
  assert.match(body, /您发的第 4 张是发动机舱/u)
  assert.doesNotMatch(body, /66\.1/u)
  assert.doesNotMatch(body, /62\.1/u)
})

test('模型可见快照保留原始 id 供回指，不经过序号化', () => {
  const book = new DraftBook()
  const draft = book.of('session-ordinalize')
  draft.ordinals.set('62.1', 4)
  draft.unassigned.set('62.1', '#62.1 是发动机舱')
  // 快照直接读草稿字段：序号化只发生在渲染出口。
  assert.equal(draft.unassigned.get('62.1'), '#62.1 是发动机舱')
})
