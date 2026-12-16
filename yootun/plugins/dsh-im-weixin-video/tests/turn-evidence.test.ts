/**
 * 本轮证据读取与独占批次裁决：公开 Session 事件按真实载荷形状读取，切分以最
 * 近 `turn/start` 为界；窗口内没有本轮边界、读取面缺席或读取失败都是证据不足。
 * 独占只认本轮唯一声明且就是本次调用的工具批次，正文与其他调用都取消资格。
 * 运行：`pnpm --filter @yootun/dsh-im-weixin-video test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import { exclusiveBatchOf, readTurnEvidence, type TurnEventReader } from '../src/turn-evidence.ts'

/** 一条带载荷与序号的事件；形状与公开 Session 事件一致。 */
function event(type: string, data: unknown, seq: number): Record<string, unknown> {
  return { type, data, seq, surfaceOp: 'append' }
}

/** 一条 im relay 用户消息事件；`id` 与登记账本的 `deliveryMessageId` 同源。 */
function relayUserEvent(id: string, seq: number): Record<string, unknown> {
  return event('user/message', { source: { kind: 'im', form: 'relay' }, id, role: 'user', content: [{ type: 'text', text: '确认' }] }, seq)
}

/** 一条 assistant 消息事件；`calls` 与 `text` 组成该批的声明。 */
function assistantEvent(calls: readonly string[], text: string | undefined, seq: number): Record<string, unknown> {
  const blocks: Record<string, unknown>[] = calls.map(id => ({ type: 'tool-call', id, name: 'im_video_reply', arguments: '{}' }))
  if (text !== undefined) blocks.unshift({ type: 'text', text })
  return event('assistant/message', { turn: 2, step: 1, message: { role: 'assistant', content: blocks }, stream: [] }, seq)
}

/** 组装一轮完整事件：边界、step、用户消息与 assistant 批次。 */
function turnEvents(options: { readonly calls?: readonly string[]; readonly text?: string; readonly relayId?: string } = {}): readonly unknown[] {
  const events: unknown[] = [
    event('turn/start', { turn: 2 }, 1),
    event('step/start', { turn: 2, step: 1 }, 2),
  ]
  let seq = events.length
  if (options.relayId !== undefined) {
    events.push(relayUserEvent(options.relayId, seq + 1))
    seq += 1
  }
  if (options.calls !== undefined) {
    events.push(assistantEvent(options.calls, options.text, seq + 1))
  }
  return events
}

/** 一个带尾部事件读取面的最小会话。 */
function sessionOf(events: readonly unknown[]): TurnEventReader {
  return {
    id: 'session-1',
    seq: events.length,
    readEvents: async () => events,
  }
}

test('读取面缺席与读取失败都是证据不足', async () => {
  assert.equal(await readTurnEvidence({ id: 'session-1' }), undefined, '没有读取面时不得视为独占')
  assert.equal(
    await readTurnEvidence({ id: 'session-1', readEvents: async () => { throw new Error('log unavailable') } }),
    undefined,
    '读取失败按证据不足处理',
  )
})

test('独占批次：本轮唯一声明且就是本次调用、无正文', async () => {
  const evidence = await readTurnEvidence(sessionOf(turnEvents({ calls: ['call-1'], relayId: 'im-abc' })))
  assert.ok(evidence !== undefined)
  assert.equal(evidence.bounded, true, '窗口内见到本轮边界')
  assert.equal(evidence.declaredToolCalls, 1)
  assert.deepEqual(evidence.declaredCallIds, ['call-1'])
  assert.equal(evidence.hasText, false)
  assert.equal(evidence.consumedMessages.length, 1, '本轮 relay 用户消息进入消费证据')
  assert.equal(evidence.consumedMessages[0]?.source.kind, 'im')
  assert.equal(exclusiveBatchOf(evidence, 'call-1'), true, '唯一声明且无正文时允许直接收尾')
  assert.equal(exclusiveBatchOf(evidence, brandString<ToolCallId>('call-1')), true, '品牌化调用 id 按字符串核对')
})

test('混批、其他调用与正文都取消独占资格', async () => {
  const mixed = await readTurnEvidence(sessionOf(turnEvents({ calls: ['call-1', 'another'] })))
  assert.equal(exclusiveBatchOf(mixed, 'call-1'), false, '同批还有其他调用时不得直接收尾')
  const other = await readTurnEvidence(sessionOf(turnEvents({ calls: ['another'] })))
  assert.equal(exclusiveBatchOf(other, 'call-1'), false, '本轮没有声明本次调用时证据不符')
  const withText = await readTurnEvidence(sessionOf(turnEvents({ calls: ['call-1'], text: '我先帮您查看进度。' })))
  assert.equal(exclusiveBatchOf(withText, 'call-1'), false, '本轮已有将发送的正文时不得直接收尾')
  const whitespace = await readTurnEvidence(sessionOf(turnEvents({ calls: ['call-1'], text: '   ' })))
  assert.equal(exclusiveBatchOf(whitespace, 'call-1'), true, '纯空白正文不构成将发送的内容')
  assert.equal(exclusiveBatchOf(undefined, 'call-1'), false, '证据缺席时一律不独占')
})

test('窗口内没有本轮边界时一切证据为空', async () => {
  const evidence = await readTurnEvidence(sessionOf([
    relayUserEvent('im-abc', 1),
    assistantEvent(['call-1'], undefined, 2),
  ]))
  assert.ok(evidence !== undefined)
  assert.equal(evidence.bounded, false, '没有 turn/start 时本轮边界不可证明')
  assert.deepEqual(evidence.consumedMessages, [], '无边界时不提供消费证据，不得认领授权')
  assert.equal(exclusiveBatchOf(evidence, 'call-1'), false, '无边界时不得视为独占批次')
})

test('用户消息载荷缺 id 或来源时跳过，不构成证据', async () => {
  const evidence = await readTurnEvidence(sessionOf([
    event('turn/start', { turn: 1 }, 1),
    event('user/message', { role: 'user', content: [] }, 2),
    event('user/message', { id: 'im-x', source: 'im' }, 3),
    relayUserEvent('im-ok', 4),
  ]))
  assert.ok(evidence !== undefined)
  assert.equal(evidence.consumedMessages.length, 1)
  assert.equal(evidence.consumedMessages[0]?.id, 'im-ok')
})

test('独占裁决只看当前批次声明：前一步静默读工具不阻断本次独占', async () => {
  // step1 完成了一次无正文的只读调用；step2 重新声明唯一的写调用。
  const events = [
    event('turn/start', { turn: 2 }, 1),
    event('step/start', { turn: 2, step: 1 }, 2),
    relayUserEvent('im-abc', 3),
    assistantEvent(['read-1'], undefined, 4),
    event('tool/call', { turn: 2, step: 1, callId: 'read-1', name: 'im_workflow_spec', arguments: '{}' }, 5),
    event('step/start', { turn: 2, step: 2 }, 6),
    assistantEvent(['call-1'], undefined, 7),
  ]
  const evidence = await readTurnEvidence(sessionOf(events))
  assert.ok(evidence !== undefined)
  assert.deepEqual(evidence.declaredCallIds, ['call-1'], '已完成的先前步骤不进入当前批次声明')
  assert.equal(evidence.hasText, false, '先前静默读工具没有留下正文')
  assert.equal(evidence.consumedMessages.length, 1, '消费证据仍聚合整轮')
  assert.equal(exclusiveBatchOf(evidence, 'call-1'), true, '前一步的静默读工具不得阻断当前批次独占')
})

test('整轮正文都算将发送内容：先前步骤的正文在轮末才发出', async () => {
  // 官方 IM 的回复正文按轮次累积、轮末经 yootun-text 发出：step1 的正文与
  // step2 的调用同轮投递，不能把步骤结束当作正文已发。
  const events = [
    event('turn/start', { turn: 2 }, 1),
    event('step/start', { turn: 2, step: 1 }, 2),
    relayUserEvent('im-abc', 3),
    assistantEvent(['read-1'], '我先查看当前整理状态。', 4),
    event('tool/call', { turn: 2, step: 1, callId: 'read-1', name: 'im_workflow_spec', arguments: '{}' }, 5),
    event('step/start', { turn: 2, step: 2 }, 6),
    assistantEvent(['call-1'], undefined, 7),
  ]
  const evidence = await readTurnEvidence(sessionOf(events))
  assert.ok(evidence !== undefined)
  assert.equal(evidence.hasText, true, '先前步骤的正文仍将在轮末发送，算将发送的正文')
  assert.equal(exclusiveBatchOf(evidence, 'call-1'), false, '前一步有正文时不得固定发送、不得收尾')
})

test('当前步骤的正文与其他调用仍取消独占资格', async () => {
  const withCurrentText = await readTurnEvidence(sessionOf([
    event('turn/start', { turn: 2 }, 1),
    event('step/start', { turn: 2, step: 1 }, 2),
    relayUserEvent('im-abc', 3),
    assistantEvent(['read-1'], '先前说明。', 4),
    event('tool/call', { turn: 2, step: 1, callId: 'read-1', name: 'im_workflow_spec', arguments: '{}' }, 5),
    event('step/start', { turn: 2, step: 2 }, 6),
    assistantEvent(['call-1'], '我再帮您核对一次。', 7),
  ]))
  assert.equal(exclusiveBatchOf(withCurrentText, 'call-1'), false, '当前步骤将发送的正文取消独占')
  const mixed = await readTurnEvidence(sessionOf([
    event('turn/start', { turn: 2 }, 1),
    event('step/start', { turn: 2, step: 1 }, 2),
    relayUserEvent('im-abc', 3),
    assistantEvent(['read-1'], undefined, 4),
    event('tool/call', { turn: 2, step: 1, callId: 'read-1', name: 'im_workflow_spec', arguments: '{}' }, 5),
    event('step/start', { turn: 2, step: 2 }, 6),
    assistantEvent(['call-1', 'another'], undefined, 7),
  ]))
  assert.equal(exclusiveBatchOf(mixed, 'call-1'), false, '当前批次混入其他调用时不得直接收尾')
})
