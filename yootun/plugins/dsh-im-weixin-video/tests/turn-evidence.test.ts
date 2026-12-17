/**
 * 本轮证据读取与资格裁决：公开 Session 事件按真实载荷形状读取，切分以最近
 * `turn/start` 为界，入站段以最后一个含用户消息的 step 为界——用户在轮中插入
 * 的独立新入站开启新段，先前段的旧消息与回答正文不构成当前授权段的证据或障
 * 碍；同一段的全部消息保留，混合入站交认领方拒绝。窗口内没有本轮边界、读取
 * 面缺席或读取失败都是证据不足。独占只认本轮唯一声明且就是本次调用的工具批
 * 次，段内正文与其他调用都取消资格；收场另要求整轮无未发正文。
 * 运行：`pnpm --filter @yootun/dsh-im-weixin-video test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import { exclusiveBatchOf, readTurnEvidence, settleBatchOf, type TurnEventReader } from '../src/turn-evidence.ts'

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

test('混批、其他调用与段内正文都取消独占资格', async () => {
  const mixed = await readTurnEvidence(sessionOf(turnEvents({ calls: ['call-1', 'another'] })))
  assert.equal(exclusiveBatchOf(mixed, 'call-1'), false, '同批还有其他调用时不得直接收尾')
  const other = await readTurnEvidence(sessionOf(turnEvents({ calls: ['another'] })))
  assert.equal(exclusiveBatchOf(other, 'call-1'), false, '本轮没有声明本次调用时证据不符')
  const withText = await readTurnEvidence(sessionOf(turnEvents({ calls: ['call-1'], text: '我先帮您查看进度。' })))
  assert.equal(exclusiveBatchOf(withText, 'call-1'), false, '本段已有将发送的正文时不得直接收尾')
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

test('用户消息载荷缺 id 或来源时跳过，不构成证据，但仍开启新段', async () => {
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
  assert.equal(evidence.consumedMessages.length, 1, '本段消息仍进入消费证据')
  assert.equal(exclusiveBatchOf(evidence, 'call-1'), true, '前一步的静默读工具不得阻断当前批次独占')
})

test('同段的先前步骤正文仍是将发送内容：段内正文在轮末与固定回复一起投递', async () => {
  // 官方 IM 的回复正文按轮次累积、轮末经 yootun-text 发出：同一段先前步骤的
  // 正文与当前批次的固定回复一起投递，不能把步骤结束当作正文已发。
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
  assert.equal(evidence.hasText, true, '同段先前步骤的正文仍将在轮末发送，算将发送的正文')
  assert.equal(exclusiveBatchOf(evidence, 'call-1'), false, '段内先前步骤有正文时不得固定发送、不得收尾')
})

test('跨 step 独立新入站开启新段：旧段消息与回答不阻断新入站后的确认', async () => {
  // 真机序列：step1 处理旧提问并产生回答正文；用户在同一轮的新 step 插入独立
  // 确认；确认批次只声明一次调用。旧段的消息与正文不得阻断这次确认。
  const events = [
    event('turn/start', { turn: 2 }, 1),
    event('step/start', { turn: 2, step: 1 }, 2),
    relayUserEvent('im-old', 3),
    assistantEvent(['reply-1'], undefined, 4),
    event('tool/call', { turn: 2, step: 1, callId: 'reply-1', name: 'im_video_reply', arguments: '{}' }, 5),
    event('step/start', { turn: 2, step: 2 }, 6),
    assistantEvent([], '旧任务失败了，图片都在，请确认后重新生成。', 7),
    event('step/start', { turn: 2, step: 3 }, 8),
    relayUserEvent('im-confirm', 9),
    event('step/start', { turn: 2, step: 4 }, 10),
    assistantEvent(['call-1'], undefined, 11),
  ]
  const evidence = await readTurnEvidence(sessionOf(events))
  assert.ok(evidence !== undefined)
  assert.equal(evidence.hasText, false, '旧段的回答正文不构成新入站段的障碍')
  assert.equal(evidence.hasUnsentText, true, '旧段回答仍是整轮未发正文，收场前须核对')
  assert.equal(evidence.consumedMessages.length, 1, '新段只含插入的确认消息，旧消息不再进入证据')
  assert.equal(evidence.consumedMessages[0]?.id, 'im-confirm')
  assert.equal(exclusiveBatchOf(evidence, 'call-1'), true, '跨 step 独立新入站后的唯一确认不被旧段阻断')
  assert.equal(settleBatchOf(evidence, 'call-1'), false, '整轮还有旧段回答未发出时不得结束回合')
})

test('同一段的多条消息全部保留，混合入站交认领方拒绝', async () => {
  const events = [
    event('turn/start', { turn: 2 }, 1),
    event('step/start', { turn: 2, step: 1 }, 2),
    relayUserEvent('im-a', 3),
    relayUserEvent('im-b', 4),
    assistantEvent(['call-1'], undefined, 5),
  ]
  const evidence = await readTurnEvidence(sessionOf(events))
  assert.ok(evidence !== undefined)
  assert.deepEqual(evidence.consumedMessages.map(message => message.id), ['im-a', 'im-b'], '同一段消息不因最后一条被吞掉')
  assert.equal(exclusiveBatchOf(evidence, 'call-1'), true, '消息数量不取消批次独占；混合授权由认领方拒绝')
})

test('新入站段内的正文仍取消资格：模型先说话再确认不因段切换放行', async () => {
  const events = [
    event('turn/start', { turn: 2 }, 1),
    event('step/start', { turn: 2, step: 1 }, 2),
    relayUserEvent('im-old', 3),
    assistantEvent([], '旧回答。', 4),
    event('step/start', { turn: 2, step: 2 }, 5),
    relayUserEvent('im-confirm', 6),
    event('step/start', { turn: 2, step: 3 }, 7),
    assistantEvent(['call-1'], '好的，马上为您确认。', 8),
  ]
  const evidence = await readTurnEvidence(sessionOf(events))
  assert.ok(evidence !== undefined)
  assert.equal(evidence.hasText, true, '新入站段内的正文属于本段，仍取消资格')
  assert.equal(exclusiveBatchOf(evidence, 'call-1'), false)
})

test('整轮无正文时独占批次可以收场', async () => {
  const evidence = await readTurnEvidence(sessionOf(turnEvents({ calls: ['call-1'], relayId: 'im-abc' })))
  assert.ok(evidence !== undefined)
  assert.equal(evidence.hasUnsentText, false)
  assert.equal(settleBatchOf(evidence, 'call-1'), true, '无任何未发正文时允许交付后收场')
  assert.equal(settleBatchOf(undefined, 'call-1'), false, '证据缺席时一律不收场')
})

test('先于任何 step 到达的消息按自身位置锚定入站段', async () => {
  const events = [
    event('turn/start', { turn: 2 }, 1),
    relayUserEvent('im-first', 2),
    assistantEvent([], '正在处理。', 3),
    event('step/start', { turn: 2, step: 1 }, 4),
    relayUserEvent('im-second', 5),
    assistantEvent(['call-1'], undefined, 6),
  ]
  const evidence = await readTurnEvidence(sessionOf(events))
  assert.ok(evidence !== undefined)
  assert.equal(evidence.consumedMessages.length, 1, '新 step 的消息开启新段，早于首 step 的旧消息被隔离')
  assert.equal(evidence.consumedMessages[0]?.id, 'im-second')
  assert.equal(evidence.hasText, false, '旧消息段的正文不阻断新段')
})
