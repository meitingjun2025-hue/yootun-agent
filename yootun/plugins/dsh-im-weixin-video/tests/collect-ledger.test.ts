/**
 * 收集账本单元测试：静默窗口、轮次队列、看门狗、幂等去重、信号文案与释放
 * 语义全部用注入时钟验证，不等待真实时间。
 * 运行：`pnpm --filter @yootun/dsh-im-weixin-video test`。
 * @module
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate as turn } from 'node:timers/promises'
import { brandString } from '@deepseek-ai/dsh-brand'
import { h } from '@deepseek-ai/cordis-plugin-im-core'
import type { ImChat, ImChatKey, ImMessage, ImMessageKey, ImSourceId } from '@deepseek-ai/dsh-im'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { CollectLedger, imageIdsOf, type CollectClock, type CollectRound, type TimerHandle } from '../src/collect.ts'

const SESSION_A = brandString<SessionId>('session-a')
const SESSION_B = brandString<SessionId>('session-b')
const CHAT_A = brandString<ImChatKey>('bot|chat-a')

/** 一次判定投递回调收到的完整组装信息。 */
interface RecordedDelivery {
  sessionId: SessionId
  round: CollectRound
  signalText: string
  trigger: ImMessage | undefined
  retry: boolean
}

/** 可按到期顺序推进的手动定时器时钟。 */
class ManualClock implements CollectClock {
  private nextHandle = 1
  private now = 0
  private readonly timers = new Map<number, { callback: () => void | Promise<void>; dueAt: number; interval: number }>()

  /**
   * 启动手动定时器。
   * @param callback - 到期回调。
   * @param ms - 相对当前时刻的延迟。
   * @returns 数字句柄。
   */
  setTimer(callback: () => void, ms: number): TimerHandle {
    const handle = this.nextHandle
    this.nextHandle += 1
    this.timers.set(handle, { callback, dueAt: this.now + ms, interval: ms })
    return handle
  }

  /**
   * 删除手动定时器；重复释放无副作用。
   * @param handle - 数字句柄。
   * @returns nothing。
   */
  clearTimer(handle: TimerHandle): void {
    if (typeof handle === 'number') this.timers.delete(handle)
  }

  /**
   * 触发所有到期回调，并返回回调启动的 Promise 供测试同步等待。
   * @param ms - 推进时长。
   * @returns 到期回调返回值列表。
   */
  async advance(ms: number): Promise<Array<void | Promise<void>>> {
    this.now += ms
    const due = [...this.timers.entries()]
      .filter(([, timer]) => timer.dueAt <= this.now)
      .sort((left, right) => left[1].dueAt - right[1].dueAt || left[0] - right[0])
    const started: Array<void | Promise<void>> = []
    for (const [handle, timer] of due) {
      this.timers.delete(handle)
      const result = timer.callback()
      started.push(result)
      await result
    }
    return started
  }

  /**
   * 读取句柄当前剩余延迟，用于验证每次登记都重置静默窗口。
   * @param handle - 数字句柄。
   * @returns 剩余延迟；句柄已释放时为 undefined。
   */
  remainingOf(handle: TimerHandle): number | undefined {
    const timer = typeof handle === 'number' ? this.timers.get(handle) : undefined
    return timer === undefined ? undefined : timer.dueAt - this.now
  }

  /**
   * 读取尚未释放的定时器数量。
   * @returns 手动时钟中的句柄数。
   */
  get size(): number {
    return this.timers.size
  }
}

/** 记录型账本装配；可按轮次 id 配置首次判定投递失败。 */
class LedgerHarness {
  readonly clock = new ManualClock()
  readonly deliveries: RecordedDelivery[] = []
  readonly notices: Array<{ chat: string; text: string; session: SessionId }> = []
  readonly ledger: CollectLedger
  failNextDelivery = false
  /** 挂起全部判定投递的门闩。 */
  gate?: Promise<void>
  /** 仅挂起看门狗重投的门闩。 */
  retryGate?: Promise<void>
  /** 挂起超时通知的门闩。 */
  noticeGate?: Promise<void>

  constructor(options: Partial<{ windowMs: number; maxItems: number; judgeTimeoutMs: number }> = {}) {
    this.ledger = new CollectLedger({
      windowMs: options.windowMs ?? 10,
      maxItems: options.maxItems ?? 5,
      judgeTimeoutMs: options.judgeTimeoutMs ?? 100,
      clock: this.clock,
      deliver: async (sessionId, round, signalText, trigger, retry) => {
        if (this.failNextDelivery) {
          this.failNextDelivery = false
          throw new Error('delivery rejected')
        }
        this.deliveries.push({ sessionId, round, signalText, trigger, retry })
        if (retry) await this.retryGate
        await this.gate
      },
      send: async (chat, text, session) => {
        this.notices.push({ chat: String(chat), text, session })
        await this.noticeGate
      },
    })
  }
}

/**
 * 创建一条 IM 消息；图片判定测试可替换内容树与展示文本。
 * @param seq - 会话内消息序号。
 * @param content - 消息内容树。
 * @param text - 平台摘要文本。
 * @param chatKey - 聊天键。
 * @returns 满足 IM 消息类型的最小夹具。
 */
function messageOf(
  seq: number,
  content: ImMessage['content'] = h('message', h('img', { src: `https://example.invalid/${seq}.jpg` })),
  text = `[图片 #${seq}.1]`,
  chatKey = CHAT_A,
): ImMessage {
  const chat: ImChat = {
    key: chatKey,
    bot: 'bot',
    ref: { id: 'chat-a', type: 'direct' },
    source: brandString<ImSourceId>('weixin'),
  }
  return {
    key: brandString<ImMessageKey>(`bot|message-${seq}`),
    seq,
    chat,
    sender: { id: 'user', self: false },
    content,
    text,
    mentions: { self: false, all: false, users: [] },
    addressed: true,
    time: seq,
    via: 'platform',
  }
}

/**
 * 创建一张真实图片元素消息。
 * @param seq - 会话内消息序号。
 * @param chatKey - 聊天键。
 * @returns 满足 IM 消息类型的最小夹具。
 */
function imageMessage(seq: number, chatKey = CHAT_A): ImMessage {
  return messageOf(seq, undefined, undefined, chatKey)
}

/**
 * 创建引用回复图片并附带文字的消息；引用预览只存在于 quote 元数据。
 * @param seq - 本条消息序号。
 * @param quotedSeq - 被引用消息序号。
 * @returns 满足 IM 消息类型的最小夹具。
 */
function quotedImageTextMessage(seq: number, quotedSeq: number): ImMessage {
  const message = messageOf(
    seq,
    h('message', h('quote', { id: `quoted-${quotedSeq}` }), h.text('请回复')),
    '[图片 #10.1] 请回复',
  )
  message.quote = {
    key: brandString<ImMessageKey>(`bot|message-${quotedSeq}`),
    text: `[图片 #${quotedSeq}.1]`,
  }
  return message
}

test('a registered image opens the silent window and delivers one judge followup when it expires', async () => {
  const harness = new LedgerHarness()
  const message = imageMessage(12)
  harness.ledger.record(SESSION_A, message.chat.key, ['12.1'], message)
  assert.equal(harness.ledger.pendingCount(SESSION_A), 1)
  assert.equal(harness.clock.size, 1)
  await harness.clock.advance(10)
  assert.equal(harness.deliveries.length, 1)
  const delivery = harness.deliveries[0]
  assert.ok(delivery !== undefined)
  assert.equal(delivery.sessionId, SESSION_A)
  assert.match(delivery.round.roundId, /^[0-9a-f-]{36}$/u)
  assert.deepEqual(delivery.round.ids, ['12.1'])
  assert.equal(delivery.trigger, message)
  assert.equal(delivery.retry, false)
  assert.equal(delivery.signalText, [
    '[系统] 已静默收到本轮 1 张图片：12.1。',
    '请逐张查看图片并对照角度定义归类，调用 im_media_stage_batch({ items, unassigned, override })；本轮每个图片 id 都必须出现在 items 或 unassigned 中。',
    '若返回的 unprocessed 非空，把这些 id 归类后再次调用。然后按返回的 missing、conflicts、failed、unassigned 回复用户：齐备发汇总确认，否则用一条消息说明缺口、候选与读取失败。',
  ].join('\n'))
})

test('consecutive registrations share one window that starts again after the final image', async () => {
  const harness = new LedgerHarness()
  harness.ledger.record(SESSION_A, imageMessage(1).chat.key, ['1.1'], imageMessage(1))
  harness.ledger.record(SESSION_A, imageMessage(2).chat.key, ['2.1'], imageMessage(2))
  assert.deepEqual(harness.ledger.pendingIds(SESSION_A), ['1.1', '2.1'])
  await harness.clock.advance(8)
  assert.equal(harness.deliveries.length, 0)
  await harness.clock.advance(2)
  assert.equal(harness.deliveries.length, 1)
  assert.deepEqual(harness.deliveries[0]?.round.ids, ['1.1', '2.1'])
})

test('images separated by the window form two judge rounds in arrival order', async () => {
  const harness = new LedgerHarness()
  harness.ledger.record(SESSION_A, imageMessage(1).chat.key, ['1.1'], imageMessage(1))
  await harness.clock.advance(10)
  harness.ledger.record(SESSION_A, imageMessage(2).chat.key, ['2.1'], imageMessage(2))
  await harness.clock.advance(10)
  assert.deepEqual(harness.deliveries.map(delivery => delivery.round.ids), [['1.1'], ['2.1']])
  assert.equal(harness.ledger.peekRound(SESSION_A)?.roundId, harness.deliveries[0]?.round.roundId)
  assert.equal(harness.ledger.peekRound(SESSION_A)?.ids[0], '1.1')
})

test('reaching maxItems flushes immediately and later images open the next round', async () => {
  const harness = new LedgerHarness({ maxItems: 2 })
  harness.ledger.record(SESSION_A, imageMessage(1).chat.key, ['1.1'], imageMessage(1))
  harness.ledger.record(SESSION_A, imageMessage(2).chat.key, ['2.1'], imageMessage(2))
  await Promise.resolve()
  assert.equal(harness.deliveries.length, 1)
  assert.deepEqual(harness.deliveries[0]?.round.ids, ['1.1', '2.1'])
  harness.ledger.record(SESSION_A, imageMessage(3).chat.key, ['3.1'], imageMessage(3))
  assert.deepEqual(harness.ledger.pendingIds(SESSION_A), ['3.1'])
  await harness.clock.advance(10)
  assert.equal(harness.deliveries.length, 2)
  assert.deepEqual(harness.deliveries[1]?.round.ids, ['3.1'])
})

test('an explicit flush resolves only after its judge delivery settles', async () => {
  const harness = new LedgerHarness()
  const message = imageMessage(4)
  harness.ledger.record(SESSION_A, message.chat.key, ['4.1'], message)
  let release: (() => void) | undefined
  const gate = new Promise<void>(resolve => { release = resolve })
  harness.gate = gate
  const flushPromise = harness.ledger.flush(SESSION_A).finally(() => gate)
  let settled = false
  void flushPromise.then(() => { settled = true })
  await Promise.resolve()
  assert.equal(settled, false)
  release?.()
  assert.equal(await flushPromise, true)
  assert.equal(harness.deliveries.length, 1)
})

test('flushing without pending images delivers nothing', async () => {
  const harness = new LedgerHarness()
  assert.equal(await harness.ledger.flush(SESSION_A), false)
  assert.equal(harness.deliveries.length, 0)
  assert.equal(harness.clock.size, 0)
})

test('a repeated media id is recorded only once even after entering a round', async () => {
  const harness = new LedgerHarness()
  const message = imageMessage(7)
  harness.ledger.record(SESSION_A, message.chat.key, ['7.1'], message)
  harness.ledger.record(SESSION_A, message.chat.key, ['7.1'], message)
  assert.deepEqual(harness.ledger.pendingIds(SESSION_A), ['7.1'])
  await harness.clock.advance(10)
  harness.ledger.record(SESSION_A, message.chat.key, ['7.1'], message)
  assert.deepEqual(harness.ledger.pendingIds(SESSION_A), [])
  assert.equal(harness.deliveries.length, 1)
  assert.deepEqual(harness.deliveries[0]?.round.ids, ['7.1'])
})

test('peeking does not consume rounds and settlement only accepts the queue head', async () => {
  const harness = new LedgerHarness()
  harness.ledger.record(SESSION_A, imageMessage(1).chat.key, ['1.1'], imageMessage(1))
  await harness.clock.advance(10)
  harness.ledger.record(SESSION_A, imageMessage(2).chat.key, ['2.1'], imageMessage(2))
  await harness.clock.advance(10)
  const first = harness.ledger.peekRound(SESSION_A)
  const second = harness.ledger.peekRound(SESSION_A)
  assert.ok(first !== undefined)
  assert.ok(second !== undefined)
  assert.equal(first.roundId, second.roundId)
  assert.deepEqual(harness.ledger.peekRound(SESSION_A)?.ids, ['1.1'])
  harness.ledger.settleRound(SESSION_A, harness.deliveries[1]?.round.roundId ?? '')
  assert.equal(harness.ledger.peekRound(SESSION_A)?.roundId, first.roundId)
  harness.ledger.settleRound(SESSION_A, first.roundId)
  const remaining = harness.ledger.peekRound(SESSION_A)
  assert.ok(remaining !== undefined)
  harness.ledger.settleRound(SESSION_A, remaining.roundId)
  assert.equal(harness.ledger.peekRound(SESSION_A), undefined)
})

test('an unconsumed judge round is retried once with the same signal and a retry id', async () => {
  const harness = new LedgerHarness()
  harness.ledger.record(SESSION_A, imageMessage(8).chat.key, ['8.1'], imageMessage(8))
  await harness.clock.advance(10)
  assert.equal(harness.deliveries.length, 1)
  await harness.clock.advance(100)
  assert.equal(harness.deliveries.length, 2)
  const retry = harness.deliveries[1]
  assert.ok(retry !== undefined)
  assert.equal(retry.retry, true)
  assert.equal(retry.round.roundId, harness.deliveries[0]?.round.roundId)
  assert.deepEqual(retry.round.ids, harness.deliveries[0]?.round.ids)
  assert.equal(retry.signalText, harness.deliveries[0]?.signalText)
  const idOf = (delivery: RecordedDelivery): string => delivery.retry
    ? `collect:${delivery.round.roundId}:retry`
    : `collect:${delivery.round.roundId}`
  const initial = harness.deliveries[0]
  assert.ok(initial !== undefined)
  assert.notEqual(idOf(initial), idOf(retry))
})

test('an unconsumed retry is abandoned with one user notice and no live timer', async () => {
  const harness = new LedgerHarness()
  harness.ledger.record(SESSION_A, imageMessage(9).chat.key, ['9.1'], imageMessage(9))
  await harness.clock.advance(10)
  await harness.clock.advance(100)
  await harness.clock.advance(100)
  assert.equal(harness.ledger.peekRound(SESSION_A), undefined)
  assert.equal(harness.deliveries.length, 2)
  assert.equal(harness.notices.length, 1)
  assert.equal(harness.notices[0]?.text, '图片已收到，但自动整理没有完成，请重新发送图片')
  assert.equal(String(harness.notices[0]?.chat), String(imageMessage(9).chat.key))
  assert.equal(harness.ledger.peekRound(SESSION_A), undefined)
  assert.equal(harness.ledger.pendingCount(SESSION_A), 0)
  assert.equal(harness.clock.size, 0)
})

test('settling the queue head cancels its watchdog before timeout', async () => {
  const harness = new LedgerHarness()
  harness.ledger.record(SESSION_A, imageMessage(10).chat.key, ['10.1'], imageMessage(10))
  await harness.clock.advance(10)
  const round = harness.ledger.peekRound(SESSION_A)
  assert.ok(round !== undefined)
  harness.ledger.settleRound(SESSION_A, round.roundId)
  assert.equal(harness.clock.size, 0)
  await harness.clock.advance(1000)
  assert.equal(harness.deliveries.length, 1)
  assert.equal(harness.notices.length, 0)
})

test('a failed judge delivery removes the round and deletes the idle entry without retrying', async () => {
  const harness = new LedgerHarness()
  harness.ledger.record(SESSION_A, imageMessage(11).chat.key, ['11.1'], imageMessage(11))
  assert.equal(harness.ledger.pendingCount(SESSION_A), 1)
  harness.failNextDelivery = true
  await harness.clock.advance(10)
  assert.equal(harness.deliveries.length, 0)
  assert.equal(harness.ledger.peekRound(SESSION_A), undefined)
  assert.equal(harness.ledger.pendingCount(SESSION_A), 0)
  assert.equal(harness.clock.size, 0)
})

test('recent ids persist through one batch, clear after full idle, and identify new rounds', async () => {
  const harness = new LedgerHarness()
  harness.ledger.record(SESSION_A, imageMessage(1).chat.key, ['1.1'], imageMessage(1))
  await harness.clock.advance(10)
  assert.equal(harness.ledger.isRecent(SESSION_A, '1.1'), true)
  harness.ledger.record(SESSION_A, imageMessage(2).chat.key, ['2.1'], imageMessage(2))
  assert.equal(harness.ledger.isRecent(SESSION_A, '1.1'), true)
  await harness.clock.advance(10)
  assert.deepEqual(harness.deliveries[1]?.round.ids, ['2.1'])
  assert.equal(harness.ledger.isRecent(SESSION_A, '1.1'), true)
  assert.equal(harness.ledger.isRecent(SESSION_A, '2.1'), true)
  for (const delivery of harness.deliveries) harness.ledger.settleRound(SESSION_A, delivery.round.roundId)
  harness.ledger.record(SESSION_A, imageMessage(3).chat.key, ['3.1'], imageMessage(3))
  assert.equal(harness.ledger.isRecent(SESSION_A, '1.1'), false)
  assert.equal(harness.ledger.isRecent(SESSION_A, '3.1'), true)
})

test('image ids come from real media elements and shared numbering', () => {
  const cases: Array<{ message: ImMessage; ids: string[] }> = [
    { message: imageMessage(3), ids: ['3.1'] },
    {
      message: messageOf(4, h('message', h('img', { src: 'a' }), h('img', { src: 'b' }))),
      ids: ['4.1', '4.2'],
    },
    { message: messageOf(5, h('message', h.text('hello')), 'hello'), ids: [] },
    {
      message: messageOf(6, h('message', h.text('[图片 #6.1] 这张图好看吗')), '[图片 #6.1] 这张图好看吗'),
      ids: [],
    },
    {
      message: quotedImageTextMessage(7, 10),
      ids: [],
    },
    {
      message: messageOf(8, h('message', h('file', { src: 'report.pdf', name: 'report.pdf' }), h('img', { src: 'a' }))),
      ids: ['8.2'],
    },
    {
      message: messageOf(9, h('message', h('audio', { src: 'voice' }), h('img', { src: 'a' }))),
      ids: ['9.2'],
    },
    {
      message: messageOf(10, h('message', h('quote', { id: 'q1' }, h('img', { src: 'nested' }))), '[图片 #10.1]'),
      ids: ['10.1'],
    },
    {
      message: messageOf(11, h('message', h('forward', { id: 'f1' }, h('img', { src: 'nested' }))), '[图片 #11.1]'),
      ids: ['11.1'],
    },
    {
      message: messageOf(12, h('message', h.text('先看这张'), h('img', { src: 'a' })), '先看这张 [图片 #12.1]'),
      ids: ['12.1'],
    },
  ]
  for (const item of cases) assert.deepEqual(imageIdsOf(item.message), item.ids)
})

test('each queued round regains one retry after an earlier round is abandoned', async () => {
  const harness = new LedgerHarness()
  harness.ledger.record(SESSION_A, imageMessage(1).chat.key, ['1.1'], imageMessage(1))
  await harness.clock.advance(10)
  harness.ledger.record(SESSION_A, imageMessage(2).chat.key, ['2.1'], imageMessage(2))
  await harness.clock.advance(10)
  assert.equal(harness.ledger.peekRound(SESSION_A)?.ids.join(','), '1.1')
  await harness.clock.advance(100)
  assert.equal(harness.ledger.peekRound(SESSION_A)?.ids.join(','), '1.1')
  await harness.clock.advance(100)
  assert.equal(harness.ledger.peekRound(SESSION_A)?.ids.join(','), '2.1')
  await harness.clock.advance(100)
  assert.equal(harness.ledger.peekRound(SESSION_A)?.ids.join(','), '2.1')
  await harness.clock.advance(100)
  assert.equal(harness.ledger.peekRound(SESSION_A), undefined)
  assert.deepEqual(harness.deliveries.map(delivery => [delivery.round.ids, delivery.retry]), [
    [['1.1'], false],
    [['2.1'], false],
    [['1.1'], true],
    [['2.1'], true],
  ])
  assert.equal(harness.notices.length, 2)
  assert.deepEqual(harness.notices.map(notice => notice.text), [
    '图片已收到，但自动整理没有完成，请重新发送图片',
    '图片已收到，但自动整理没有完成，请重新发送图片',
  ])
  assert.equal(harness.clock.size, 0)
})

test('clear and dispose release every timer and empty flushes remove idle entries', async () => {
  const harness = new LedgerHarness()
  harness.ledger.record(SESSION_A, imageMessage(1).chat.key, ['1.1'], imageMessage(1))
  harness.ledger.record(SESSION_B, imageMessage(2).chat.key, ['2.1'], imageMessage(2))
  await harness.clock.advance(10)
  assert.equal(harness.clock.size, 2)
  harness.ledger.clear(SESSION_A)
  assert.equal(harness.ledger.pendingCount(SESSION_A), 0)
  assert.equal(harness.clock.size, 1)
  await harness.ledger.dispose()
  assert.equal(harness.clock.size, 0)
  assert.equal(harness.ledger.peekRound(SESSION_B), undefined)
  harness.ledger.record(SESSION_B, imageMessage(3).chat.key, [], imageMessage(3))
  assert.equal(await harness.ledger.flush(SESSION_B), false)
  assert.equal(harness.ledger.pendingCount(SESSION_B), 0)
})

test('dispose waits for a pending initial judge delivery before returning', async () => {
  const harness = new LedgerHarness()
  let release: (() => void) | undefined
  const gate = new Promise<void>(resolve => { release = resolve })
  harness.gate = gate
  harness.ledger.record(SESSION_A, imageMessage(1).chat.key, ['1.1'], imageMessage(1))
  const advanced = harness.clock.advance(10)
  let done = false
  const stopping = harness.ledger.dispose().then(() => { done = true })
  await turn()
  assert.equal(done, false)
  release?.()
  await stopping
  await advanced
  assert.equal(harness.clock.size, 0)
  assert.equal(harness.ledger.peekRound(SESSION_A), undefined)
})

test('dispose waits for a pending watchdog retry before returning', async () => {
  const harness = new LedgerHarness()
  let release: (() => void) | undefined
  const gate = new Promise<void>(resolve => { release = resolve })
  harness.retryGate = gate
  harness.ledger.record(SESSION_A, imageMessage(1).chat.key, ['1.1'], imageMessage(1))
  await harness.clock.advance(10)
  const advanced = harness.clock.advance(100)
  let done = false
  const stopping = harness.ledger.dispose().then(() => { done = true })
  await turn()
  assert.equal(done, false)
  release?.()
  await stopping
  await advanced
  assert.equal(harness.clock.size, 0)
})

test('dispose waits for a pending timeout notice before returning', async () => {
  const harness = new LedgerHarness()
  let release: (() => void) | undefined
  const gate = new Promise<void>(resolve => { release = resolve })
  harness.noticeGate = gate
  harness.ledger.record(SESSION_A, imageMessage(1).chat.key, ['1.1'], imageMessage(1))
  await harness.clock.advance(10)
  await harness.clock.advance(100)
  const advanced = harness.clock.advance(100)
  assert.equal(harness.notices.length, 1)
  let done = false
  const stopping = harness.ledger.dispose().then(() => { done = true })
  await turn()
  assert.equal(done, false)
  release?.()
  await stopping
  await advanced
  assert.equal(harness.clock.size, 0)
  assert.equal(harness.ledger.peekRound(SESSION_A), undefined)
})

test('releasing a stale retry after its round was cleared does not revive the watchdog', async () => {
  const harness = new LedgerHarness()
  let release: (() => void) | undefined
  const gate = new Promise<void>(resolve => { release = resolve })
  harness.retryGate = gate
  harness.ledger.record(SESSION_A, imageMessage(1).chat.key, ['1.1'], imageMessage(1))
  await harness.clock.advance(10)
  const advanced = harness.clock.advance(100)
  harness.ledger.clear(SESSION_A)
  harness.ledger.record(SESSION_A, imageMessage(2).chat.key, ['2.1'], imageMessage(2))
  release?.()
  await turn()
  await advanced
  assert.equal(harness.clock.size, 1)
  assert.deepEqual(harness.ledger.pendingIds(SESSION_A), ['2.1'])
  assert.equal(await harness.ledger.dispose().then(() => harness.clock.size), 0)
})

test('record after dispose is rejected and schedules no timer', async () => {
  const harness = new LedgerHarness()
  await harness.ledger.dispose()
  harness.ledger.record(SESSION_A, imageMessage(1).chat.key, ['1.1'], imageMessage(1))
  assert.equal(harness.ledger.pendingCount(SESSION_A), 0)
  assert.equal(harness.clock.size, 0)
  assert.equal(await harness.ledger.flush(SESSION_A), false)
})
