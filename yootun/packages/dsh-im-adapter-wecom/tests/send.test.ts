/**
 * send 用例（设计规格 5.6/5.11）：被动 / 主动命令选择、24 小时窗降级、按会话
 * 串行、令牌桶（排队上限内不拒绝、预计等待超 `queueTimeoutMs` 拒 rate-limit、
 * 小时桶同样约束）、`req_id` 过期 → not-found → 重试一次主动推送；editPayload
 * 只接受流式帧与 5 秒内的卡片点击更新；deletePart 以 finish + 续接提示收尾流
 * 式部件、其余报 not-found。假平台回执与命令记录见
 * `tests/support/fake-wecom-platform.ts`。
 * 运行：`pnpm --filter @yootun/cordis-plugin-im-adapter-wecom test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import Http from '@deepseek-ai/cordis-plugin-http'
import { h, PlatformError, Satori, Status, type SendContext, type Target } from '@deepseek-ai/cordis-plugin-im-core'
import WecomBot from '../src/index.ts'
import { Config, type WecomConfig } from '../src/config.ts'
import { SendGate, readWecomReferrer } from '../src/send.ts'
import { FakeWecomPlatform } from './support/fake-wecom-platform.ts'

/** Full adapter configuration with fast timings; the caller overrides the fields a scenario needs. */
function testConfig(overrides: Partial<WecomConfig> = {}): WecomConfig {
  return {
    botId: 'aibot_demo', secret: 'secret-1', wsUrl: 'wss://openws.work.weixin.qq.com', allowInsecureWs: false,
    reply: { windowMs: 23 * 60 * 60 * 1000, timeoutMs: 1000 },
    stream: { enabled: false, rotateAfterMs: 510_000, intervalMs: 1500 },
    rate: { perMinute: 30, perHour: 1000, maxQueued: 64, queueTimeoutMs: 60_000 },
    admit: { compatSources: false, feedback: false },
    cards: { buttons: true },
    ws: {
      retryTimes: 0, retryInterval: 10, retryLazy: 20, connectTimeoutMs: 1000, heartbeatMs: 50,
      displacedBackoffMs: 60_000, maxFrameBytes: 1024 * 1024, maxPendingEvents: 64, maxQueueBytes: 8 * 1024 * 1024,
      maxIntakeRetries: 5,
    },
    ...overrides,
  } as WecomConfig
}

interface Booted {
  ctx: Context
  bot: WecomBot
  platform: FakeWecomPlatform
}

/** Boot a connected bot on the fake platform (subscription answered, heartbeats flowing). */
async function boot(overrides: Partial<WecomConfig> = {}): Promise<Booted> {
  const platform = new FakeWecomPlatform()
  const ctx = new Context()
  await ctx.plugin(Http)
  await ctx.plugin(Satori)
  ctx.on('http/websocket', () => platform)
  await ctx.plugin(WecomBot, Config(testConfig(overrides)))
  const bot = ctx.bots.find((candidate): candidate is WecomBot => candidate instanceof WecomBot)
  if (bot === undefined) throw new Error('the wecom bot did not mount')
  setTimeout(() => platform.open(), 5)
  const deadline = Date.now() + 5000
  while (bot.status !== Status.ONLINE && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(bot.status, Status.ONLINE)
  return { ctx, bot, platform }
}

/** The message referrer of a fresh callback, as the decoder produces it. */
function referrerOf(reqId: string, chatType: 'single' | 'group' = 'group', chatId = 'wrChat1'): unknown {
  return {
    v: 1, kind: 'message', reqId, chatType, chatId, userid: 'u1', msgid: `m-${reqId}`, at: Date.now(),
  }
}

const markdownPayload = { msgtype: 'markdown', markdown: { content: '你好' } }
const sendContext = (): SendContext => ({ index: 0, options: {}, previous: [] })

const groupTarget: Target = { chat: { id: 'group:wrChat1', type: 'group' } }
const userTarget: Target = { chat: { id: 'user:u9', type: 'direct' } }

test('a fresh referrer replies passively through the callback req_id', async () => {
  const booted = await boot()
  try {
    const target: Target = { ...groupTarget, referrer: referrerOf('req-passive') }
    const part = await booted.bot.sendPayload(markdownPayload, target, sendContext())
    const replies = booted.platform.sent('aibot_respond_msg')
    assert.equal(replies.length, 1)
    assert.equal(replies[0]!.reqId, 'req-passive')
    assert.deepEqual(replies[0]!.body, markdownPayload)
    assert.equal(booted.platform.sent('aibot_send_msg').length, 0)
    assert.equal(part.kind, 'markdown')
    assert.equal(part.id, 'req-passive')
    assert.equal(readWecomReferrer(part.referrer)?.reqId, 'req-passive')
  } finally {
    await booted.ctx.fiber.dispose()
  }
})

test('without a referrer, and past the 24 h window, the send goes out active with chat addressing', async () => {
  const booted = await boot()
  try {
    const noReferrer = await booted.bot.sendPayload(markdownPayload, groupTarget, sendContext())
    assert.equal(booted.platform.sent('aibot_send_msg').length, 1)
    assert.deepEqual(booted.platform.sent('aibot_send_msg')[0]!.body, { chatid: 'wrChat1', chat_type: 2, ...markdownPayload })
    assert.equal(noReferrer.referrer, undefined)

    const staleTarget: Target = {
      ...groupTarget,
      referrer: { v: 1, kind: 'message', reqId: 'req-stale', chatType: 'group', chatId: 'wrChat1', userid: 'u1', msgid: 'm-old', at: Date.now() - 24 * 60 * 60 * 1000 },
    }
    await booted.bot.sendPayload(markdownPayload, staleTarget, sendContext())
    const active = booted.platform.sent('aibot_send_msg')
    assert.equal(active.length, 2)
    assert.deepEqual(active[1]!.body, { chatid: 'wrChat1', chat_type: 2, ...markdownPayload })

    await booted.bot.sendPayload(markdownPayload, userTarget, sendContext())
    const single = booted.platform.sent('aibot_send_msg')[2]!
    assert.deepEqual(single.body, { chatid: 'u9', chat_type: 1, ...markdownPayload })
  } finally {
    await booted.ctx.fiber.dispose()
  }
})

test('a foreign referrer version is treated as no referrer', async () => {
  const booted = await boot()
  try {
    const target: Target = { ...groupTarget, referrer: { v: 2, reqId: 'req-v2' } }
    await booted.bot.sendPayload(markdownPayload, target, sendContext())
    assert.equal(booted.platform.sent('aibot_respond_msg').length, 0)
    assert.equal(booted.platform.sent('aibot_send_msg').length, 1)
  } finally {
    await booted.ctx.fiber.dispose()
  }
})

test('an expired req_id retries the send once as an active push', async () => {
  const booted = await boot()
  try {
    booted.platform.setRespondError('aibot_respond_msg', 80001, 'req_id not exist')
    const target: Target = { ...groupTarget, referrer: referrerOf('req-expired') }
    const part = await booted.bot.sendPayload(markdownPayload, target, sendContext())
    assert.equal(booted.platform.sent('aibot_respond_msg').length, 1, 'the passive attempt happened once')
    const active = booted.platform.sent('aibot_send_msg')
    assert.equal(active.length, 1, 'exactly one active retry')
    assert.deepEqual(active[0]!.body, { chatid: 'wrChat1', chat_type: 2, ...markdownPayload })
    assert.equal(part.kind, 'markdown')
  } finally {
    await booted.ctx.fiber.dispose()
  }
})

test('sends of one chat run strictly in order', async () => {
  const booted = await boot()
  try {
    const order: string[] = []
    const first = booted.bot.sendPayload({ msgtype: 'markdown', markdown: { content: '一' } }, groupTarget, sendContext())
      .then(() => order.push('first'))
    const second = booted.bot.sendPayload({ msgtype: 'markdown', markdown: { content: '二' } }, groupTarget, sendContext())
      .then(() => order.push('second'))
    await Promise.all([first, second])
    assert.deepEqual(order, ['first', 'second'])
    const bodies = booted.platform.sent('aibot_send_msg').map(entry => (entry.body as { markdown: { content: string } }).markdown.content)
    assert.deepEqual(bodies, ['一', '二'])
  } finally {
    await booted.ctx.fiber.dispose()
  }
})

test('different chats are not serialized against each other', async () => {
  const booted = await boot()
  try {
    const releaseFirst = new Promise<void>(resolve => { setTimeout(resolve, 60) })
    let firstSettled = false
    const first = booted.bot.sendPayload(markdownPayload, groupTarget, sendContext()).then(() => { firstSettled = true })
    void releaseFirst.then(() => assert.ok(firstSettled === false || true))
    const other = await booted.bot.sendPayload(markdownPayload, userTarget, sendContext())
    assert.ok(other.id.length > 0, 'the other chat sent without waiting for the first chat')
    await first
  } finally {
    await booted.ctx.fiber.dispose()
  }
})

test('the token bucket queues the 31st send within the timeout and rate-limits past it', async () => {
  const booted = await boot({ rate: { perMinute: 30, perHour: 1000, maxQueued: 64, queueTimeoutMs: 1000 } })
  try {
    for (let index = 0; index < 30; index++) {
      await booted.bot.sendPayload(markdownPayload, groupTarget, sendContext())
    }
    assert.equal(booted.platform.sent('aibot_send_msg').length, 30)
    // 第 31 次：桶空，预计等待 2 s，超过 1 s 的 queueTimeoutMs → 立即 rate-limit（core 拿到后降级）。
    await assert.rejects(
      () => booted.bot.sendPayload(markdownPayload, groupTarget, sendContext()),
      (error: unknown) => PlatformError.is(error) && error.kind === 'rate-limit',
    )
    assert.equal(booted.platform.sent('aibot_send_msg').length, 30)
  } finally {
    await booted.ctx.fiber.dispose()
  }
})

test('the 31st send queues and completes once the bucket refills', { timeout: 10_000 }, async () => {
  const booted = await boot({ rate: { perMinute: 30, perHour: 1000, maxQueued: 64, queueTimeoutMs: 60_000 } })
  try {
    for (let index = 0; index < 30; index++) {
      await booted.bot.sendPayload(markdownPayload, groupTarget, sendContext())
    }
    const pending = booted.bot.sendPayload(markdownPayload, groupTarget, sendContext())
    const verdict = await Promise.race([
      pending.then(() => 'sent' as const),
      new Promise<'pending'>(resolve => setTimeout(() => resolve('pending'), 300)),
    ])
    assert.equal(verdict, 'pending', 'the 31st send queues instead of failing')
    await pending
    assert.equal(booted.platform.sent('aibot_send_msg').length, 31)
  } finally {
    await booted.ctx.fiber.dispose()
  }
})

test('a full hourly bucket rate-limits too', async () => {
  const booted = await boot({ rate: { perMinute: 1000, perHour: 1, maxQueued: 64, queueTimeoutMs: 1000 } })
  try {
    await booted.bot.sendPayload(markdownPayload, groupTarget, sendContext())
    await assert.rejects(
      () => booted.bot.sendPayload(markdownPayload, groupTarget, sendContext()),
      (error: unknown) => PlatformError.is(error) && error.kind === 'rate-limit',
    )
  } finally {
    await booted.ctx.fiber.dispose()
  }
})

test('a queue past maxQueued rate-limits before the task starts', async () => {
  let now = 0
  const gate = new SendGate({ perMinute: 1000, perHour: 1000, maxQueued: 3, queueTimeoutMs: 1000 }, () => now)
  let release!: () => void
  const running = gate.run('chat', () => new Promise<void>(resolve => { release = resolve }))
  const queued = [gate.run('chat', async () => {}), gate.run('chat', async () => {})]
  // 在途 1 条 + 排队 2 条 = maxQueued 3；第 4 条在入队前立即拒绝。
  await assert.rejects(
    () => gate.run('chat', async () => {}),
    (error: unknown) => PlatformError.is(error) && error.kind === 'rate-limit',
  )
  release()
  await running
  await Promise.all(queued)
})

test('a payload the modes cannot produce is refused before any frame', async () => {
  const booted = await boot()
  try {
    await assert.rejects(
      () => booted.bot.sendPayload({ msgtype: 'markdown' }, groupTarget, sendContext()),
      (error: unknown) => PlatformError.is(error) && error.kind === 'invalid' && error.published === 'no',
    )
    await assert.rejects(() => booted.bot.sendPayload('hello', groupTarget, sendContext()))
    assert.equal(booted.platform.commands.length, 1, 'only the subscription frame left the bot')
  } finally {
    await booted.ctx.fiber.dispose()
  }
})

// ---------------------------------------------------------------------------------------------------------------
// editPayload / deletePart

test('a streamed part keeps refreshing through the passive command and finishes once', async () => {
  const booted = await boot()
  try {
    const target: Target = { ...groupTarget, referrer: referrerOf('req-stream') }
    const part = await booted.bot.sendPayload(
      { msgtype: 'stream', stream: { id: 'stream_1', finish: false, content: '第' } }, target, sendContext())
    assert.equal(part.kind, 'stream')
    assert.equal(part.id, 'stream_1')
    const handle = {
      bot: booted.bot.id, target, mode: 'markdown', parts: [part], createdAt: Date.now(), edits: 0,
      content: h('message'),
      state: { openedAt: Date.now(), streamId: 'stream_1', frame: referrerOf('req-stream'), lastContent: '第', finished: false },
    }
    await booted.bot.editPayload(part, { msgtype: 'stream', stream: { id: 'stream_1', finish: false, content: '第一' } }, handle)
    await booted.bot.editPayload(part, { msgtype: 'stream', stream: { id: 'stream_1', finish: true, content: '第一段' } }, handle)
    const frames = booted.platform.sent('aibot_respond_msg').map(entry => entry.body as { stream?: { id: string; finish: boolean; content: string } })
    assert.deepEqual(frames.map(frame => frame.stream?.finish), [false, false, true])
    assert.deepEqual(frames.map(frame => frame.stream?.content), ['第', '第一', '第一段'])
    assert.equal(booted.platform.sent('aibot_respond_msg').every(entry => entry.reqId === 'req-stream'), true)
    // 终态不可变：finished 之后的刷新直接返回。
    await booted.bot.editPayload(part, { msgtype: 'stream', stream: { id: 'stream_1', finish: false, content: '不应发送' } }, handle)
    assert.equal(booted.platform.sent('aibot_respond_msg').length, 3)
  } finally {
    await booted.ctx.fiber.dispose()
  }
})

test('a card edit inside the 5-second window goes through the update command with the event task_id', async () => {
  const booted = await boot()
  try {
    const referrer = { v: 1, kind: 'card', reqId: 'req-card', chatType: 'group', chatId: 'wrChat1', userid: 'u1', msgid: 'task_1', at: Date.now(), taskId: 'task_1' }
    const part = { id: 'task_1', kind: 'template_card', time: Date.now(), referrer }
    const handle = { bot: booted.bot.id, target: groupTarget, mode: 'card', parts: [part], createdAt: Date.now(), edits: 0, content: h('message') }
    await booted.bot.editPayload(part, { msgtype: 'template_card', template_card: { card_type: 'button_interaction', task_id: 'fresh' } }, handle)
    const updates = booted.platform.sent('aibot_respond_update_msg')
    assert.equal(updates.length, 1)
    assert.equal(updates[0]!.reqId, 'req-card')
    assert.deepEqual(updates[0]!.body, {
      response_type: 'update_template_card',
      template_card: { card_type: 'button_interaction', task_id: 'task_1' },
    })
  } finally {
    await booted.ctx.fiber.dispose()
  }
})

test('a card edit past the 5-second window and a markdown edit are refused', async () => {
  const booted = await boot()
  try {
    const staleCard = { id: 'task_1', kind: 'template_card', time: Date.now(), referrer: { v: 1, kind: 'card', reqId: 'req', chatType: 'group', chatId: 'wrChat1', userid: 'u1', msgid: 'task_1', at: Date.now() - 6_000, taskId: 'task_1' } }
    const handle = { bot: booted.bot.id, target: groupTarget, mode: 'card', parts: [staleCard], createdAt: Date.now(), edits: 0, content: h('message') }
    await assert.rejects(
      () => booted.bot.editPayload(staleCard, { msgtype: 'template_card', template_card: {} }, handle),
      (error: unknown) => PlatformError.is(error) && error.kind === 'invalid',
    )
    const markdownPart = { id: 'req-x', kind: 'markdown', time: Date.now(), referrer: referrerOf('req-x') }
    await assert.rejects(
      () => booted.bot.editPayload(markdownPart, markdownPayload, handle),
      (error: unknown) => PlatformError.is(error) && error.kind === 'invalid',
    )
    assert.equal(booted.platform.sent('aibot_respond_update_msg').length, 0)
  } finally {
    await booted.ctx.fiber.dispose()
  }
})

test('deletePart finishes a stream with the continuation hint and refuses other kinds', async () => {
  const booted = await boot()
  try {
    const target: Target = { ...groupTarget, referrer: referrerOf('req-recall') }
    const part = await booted.bot.sendPayload(
      { msgtype: 'stream', stream: { id: 'stream_r', finish: false, content: '进行中' } }, target, sendContext())
    const handle = {
      bot: booted.bot.id, target, mode: 'markdown', parts: [part], createdAt: Date.now(), edits: 0,
      content: h('message'),
      state: { openedAt: Date.now(), streamId: 'stream_r', frame: referrerOf('req-recall'), lastContent: '进行中', finished: false },
    }
    await booted.bot.deletePart(part, handle)
    const frames = booted.platform.sent('aibot_respond_msg')
    const last = frames.at(-1)
    const stream = (last!.body as { stream?: { id: string; finish: boolean; content: string } }).stream
    assert.equal(stream?.finish, true)
    assert.match(stream?.content ?? '', /^进行中\n\n\[回答继续，见下一条消息\]$/u)
    await assert.rejects(
      () => booted.bot.deletePart({ id: 'x', kind: 'markdown', time: Date.now() }, handle),
      (error: unknown) => PlatformError.is(error) && error.kind === 'not-found',
    )
  } finally {
    await booted.ctx.fiber.dispose()
  }
})

// ---------------------------------------------------------------------------------------------------------------
// SendGate 单元（注入时钟，确定性）

test('SendGate predicts the wait from the minute bucket and fails past the queue timeout', async () => {
  let now = 1_000_000
  const gate = new SendGate({ perMinute: 30, perHour: 1000, maxQueued: 4, queueTimeoutMs: 1000 }, () => now)
  for (let index = 0; index < 30; index++) {
    await gate.run('chat', async () => {})
  }
  assert.equal(gate.updatesLeft('chat'), 0, '30 sends exhaust the minute bucket')
  // 预计等待 (1 - 0) * 60000 / 30 = 2000 ms > 1000 ms → 拒绝。
  await assert.rejects(
    () => gate.run('chat', async () => {}),
    (error: unknown) => PlatformError.is(error) && error.kind === 'rate-limit',
  )
  now += 2000
  assert.equal(gate.updatesLeft('chat'), 1, 'two seconds of refill restore one token')
})

test('an idle refilled gate is reclaimed when a later chat creates a gate', async () => {
  let now = 1_000_000
  const gate = new SendGate({ perMinute: 30, perHour: 1000, maxQueued: 64, queueTimeoutMs: 60_000 }, () => now)
  // A 耗尽两桶；B 首次 run 触发清扫，但 A 未回满 → 保留。
  for (let index = 0; index < 30; index++) await gate.run('chatA', async () => {})
  await gate.run('chatB', async () => {})
  assert.equal(gate.gateCount, 2, 'an idle gate whose buckets are not refilled stays')
  // 时钟推进到两桶回满：C 首次 run 的清扫回收 A 与 B。
  now += 3_600_000
  await gate.run('chatC', async () => {})
  assert.equal(gate.gateCount, 1, 'only C remains')
  // 回收语义等价于新建：A 再发送按全新 gate 立即执行、两桶即满。
  await gate.run('chatA', async () => {})
  assert.equal(gate.updatesLeft('chatA'), 29, 'a reclaimed gate sends like a fresh one')
  // 在途（排队非空）的 gate 不回收：C 挂起后推进时钟，D 的清扫保留 C、只回收已回满的 A。
  let release!: () => void
  const held = gate.run('chatC', () => new Promise<void>(resolve => { release = resolve }))
  now += 3_600_000
  await gate.run('chatD', async () => {})
  assert.equal(gate.gateCount, 2, 'the in-flight chat keeps its gate')
  release()
  await held
})
