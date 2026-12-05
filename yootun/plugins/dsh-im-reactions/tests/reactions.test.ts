/**
 * 行为用例（node --test）：真实 Satori + 假适配器 + 插件，经真实事件总线发
 * `im/activity`。覆盖：开始加 running、结束撤 running 加 done / error、
 * cancelled 只撤不加、能力缺席（无方法 / 只有一个方法 / 平台不在表内）零动
 * 作、无 start 的 end 不动作、失败降级（链继续、恰一条 warn、不抛）。
 * 运行：`pnpm --filter @yootun/dsh-im-reactions test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ReactingFakeAdapter, TypingFakeAdapter, activity, boot, emit, sequence, waitFor } from './support/adapter.ts'

test('turn start adds the running emoji on the trigger message', async () => {
  const harness = await boot()
  try {
    emit(harness, activity({ status: 'running', messageId: 'm-1' }), 'start')
    const reactions = await waitFor(() => harness.reactions.length > 0 ? harness.reactions : undefined)
    assert.deepEqual(sequence(reactions), ['react THINKING'])
    assert.equal(reactions[0]?.message, 'm-1')
    assert.equal(reactions[0]?.chat, 'chat-1')
  } finally {
    await harness.close()
  }
})

test('a done turn removes the running emoji and adds DONE, in platform order', async () => {
  const harness = await boot()
  try {
    // start 与 end 背靠背发出：轮次毫秒内结束，end 的撤除仍必须在 start 的添加之后。
    emit(harness, activity({ status: 'running', messageId: 'm-1', turn: 1 }), 'start')
    emit(harness, activity({ status: 'done', messageId: 'm-1', turn: 1 }), 'end')
    const reactions = await waitFor(() => harness.reactions.length >= 3 ? harness.reactions : undefined)
    assert.deepEqual(sequence(reactions), ['react THINKING', 'unreact THINKING', 'react DONE'])
    assert.ok(reactions.every(reaction => reaction.message === 'm-1'))
  } finally {
    await harness.close()
  }
})

test('an errored turn ends with ERROR instead of DONE', async () => {
  const harness = await boot()
  try {
    emit(harness, activity({ status: 'running', messageId: 'm-2', turn: 1 }), 'start')
    emit(harness, activity({ status: 'error', messageId: 'm-2', turn: 1, error: 'boom' }), 'end')
    const reactions = await waitFor(() => harness.reactions.length >= 3 ? harness.reactions : undefined)
    assert.deepEqual(sequence(reactions), ['react THINKING', 'unreact THINKING', 'react ERROR'])
  } finally {
    await harness.close()
  }
})

test('a cancelled turn only removes the running emoji', async () => {
  const harness = await boot()
  try {
    emit(harness, activity({ status: 'running', messageId: 'm-3', turn: 2 }), 'start')
    emit(harness, activity({ status: 'cancelled', messageId: 'm-3', turn: 2 }), 'end')
    const reactions = await waitFor(() => harness.reactions.length >= 2 ? harness.reactions : undefined)
    assert.deepEqual(sequence(reactions), ['react THINKING', 'unreact THINKING'])
    // cancelled 不加任何终局表情：等一拍确认没有第三步。
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.equal(harness.reactions.length, 2)
  } finally {
    await harness.close()
  }
})

test('an end without a recorded start does nothing', async () => {
  const harness = await boot()
  try {
    emit(harness, activity({ status: 'done', messageId: 'm-4', turn: 3 }), 'end')
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.deepEqual(harness.reactions, [])
    assert.deepEqual(harness.warns, [])
  } finally {
    await harness.close()
  }
})

test('a bot without the reaction methods produces no reaction calls', async () => {
  const harness = await boot({ reacting: false })
  try {
    emit(harness, activity({ status: 'running', messageId: 'm-5' }), 'start')
    emit(harness, activity({ status: 'done', messageId: 'm-5' }), 'end')
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.deepEqual(harness.reactions, [])
  } finally {
    await harness.close()
  }
})

test('a bot with only createReaction is treated as incapable too', async () => {
  const harness = await boot()
  // 只实现 createReaction 的适配器会在轮次结束时留下撤不掉的 running 残留，
  // 因此两个方法都要求：缺席 deleteReaction 的 bot 走能力缺席路径。
  Object.defineProperty(harness.fake, 'deleteReaction', { value: undefined })
  try {
    emit(harness, activity({ status: 'running', messageId: 'm-6' }), 'start')
    emit(harness, activity({ status: 'done', messageId: 'm-6' }), 'end')
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.deepEqual(harness.reactions, [])
  } finally {
    await harness.close()
  }
})

test('a platform outside the emoji table produces no reaction calls', async () => {
  const harness = await boot({ platform: 'other' })
  try {
    emit(harness, activity({ status: 'running', messageId: 'm-7' }), 'start')
    emit(harness, activity({ status: 'done', messageId: 'm-7' }), 'end')
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.deepEqual(harness.reactions, [])
  } finally {
    await harness.close()
  }
})

test('a failing reaction call degrades: the chain continues with exactly one warn', async () => {
  const harness = await boot()
  const fake = harness.fake
  if (!(fake instanceof ReactingFakeAdapter)) throw new Error('reactions test: the reacting adapter is not mounted')
  fake.failAll = true
  try {
    emit(harness, activity({ status: 'running', messageId: 'm-8', turn: 4 }), 'start')
    emit(harness, activity({ status: 'done', messageId: 'm-8', turn: 4 }), 'end')
    // 每一步都被脚本拒绝，链继续走到头；事件发射方没有可感知的异常。
    await new Promise(resolve => setTimeout(resolve, 100))
    assert.deepEqual(harness.reactions, [])
    assert.equal(harness.warns.length, 1, `exactly one warn per turn, got: ${JSON.stringify(harness.warns)}`)
    assert.match(harness.warns[0] ?? '', /yootun-im-reactions/u)
    assert.match(harness.warns[0] ?? '', /fake:bot\|m-8/u)
  } finally {
    await harness.close()
  }
})

// ---------------------------------------------------------------------------------------------------------------
// 输入状态（微信接入工单 M3，设计规格 7.6）：bot 同时实现 startTyping /
// stopTyping 才发布——start 开启、end 停止，与表情同一 promise 链与 fire-and-forget
// 口径；typing: false 关闭输入状态（表情不受影响）。

test('a typing-capable bot starts the input status on turn start and stops it on end', async () => {
  const harness = await boot({ typing: true })
  try {
    emit(harness, activity({ status: 'running', messageId: 'm-t1', turn: 1 }), 'start')
    emit(harness, activity({ status: 'done', messageId: 'm-t1', turn: 1 }), 'end')
    const typings = await waitFor(() => harness.typings.length >= 2 ? harness.typings : undefined)
    assert.deepEqual(typings, [
      { op: 'start', chat: 'chat-1' },
      { op: 'stop', chat: 'chat-1' },
    ])
    // 输入状态与表情是独立能力：本适配器只有 typing 对，零表情调用。
    assert.deepEqual(harness.reactions, [])
  } finally {
    await harness.close()
  }
})

test('a cancelled turn stops the input status without a terminal mark', async () => {
  const harness = await boot({ typing: true })
  try {
    emit(harness, activity({ status: 'running', messageId: 'm-t2', turn: 1 }), 'start')
    emit(harness, activity({ status: 'cancelled', messageId: 'm-t2', turn: 1 }), 'end')
    const typings = await waitFor(() => harness.typings.length >= 2 ? harness.typings : undefined)
    assert.deepEqual(typings, [
      { op: 'start', chat: 'chat-1' },
      { op: 'stop', chat: 'chat-1' },
    ])
  } finally {
    await harness.close()
  }
})

test('typing: false disables the input-status face while the reactions stay on', async () => {
  const harness = await boot({ typing: true, typingDisabled: true })
  try {
    emit(harness, activity({ status: 'running', messageId: 'm-t3', turn: 1 }), 'start')
    emit(harness, activity({ status: 'done', messageId: 'm-t3', turn: 1 }), 'end')
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.deepEqual(harness.typings, [])
  } finally {
    await harness.close()
  }
})

test('a bot with only startTyping is treated as incapable (the stop would never come)', async () => {
  const harness = await boot({ typing: true })
  const fake = harness.fake
  if (!(fake instanceof TypingFakeAdapter)) throw new Error('reactions test: the typing adapter is not mounted')
  Object.defineProperty(fake, 'stopTyping', { value: undefined })
  try {
    emit(harness, activity({ status: 'running', messageId: 'm-t4', turn: 1 }), 'start')
    emit(harness, activity({ status: 'done', messageId: 'm-t4', turn: 1 }), 'end')
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.deepEqual(harness.typings, [])
  } finally {
    await harness.close()
  }
})

test('a failing typing call degrades like a reaction call: one warn, the chain continues', async () => {
  const harness = await boot({ typing: true })
  const fake = harness.fake
  if (!(fake instanceof TypingFakeAdapter)) throw new Error('reactions test: the typing adapter is not mounted')
  fake.failTyping = true
  try {
    emit(harness, activity({ status: 'running', messageId: 'm-t5', turn: 1 }), 'start')
    emit(harness, activity({ status: 'done', messageId: 'm-t5', turn: 1 }), 'end')
    await new Promise(resolve => setTimeout(resolve, 100))
    assert.deepEqual(harness.typings, [])
    assert.equal(harness.warns.length, 1, `exactly one warn per turn, got: ${JSON.stringify(harness.warns)}`)
    assert.match(harness.warns[0] ?? '', /fake:bot\|m-t5/u)
  } finally {
    await harness.close()
  }
})

test('a bot without any capability face produces no typing calls either', async () => {
  const harness = await boot({ reacting: false })
  try {
    emit(harness, activity({ status: 'running', messageId: 'm-t6', turn: 1 }), 'start')
    emit(harness, activity({ status: 'done', messageId: 'm-t6', turn: 1 }), 'end')
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.deepEqual(harness.typings, [])
    assert.deepEqual(harness.reactions, [])
  } finally {
    await harness.close()
  }
})
