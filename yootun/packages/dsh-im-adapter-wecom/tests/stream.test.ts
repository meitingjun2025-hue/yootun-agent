/**
 * stream 用例（设计规格 5.7/5.11）：驱动安装口径（markdown + enabled + 被动
 * referrer 才有驱动，memoized；card / 关流 / 无 referrer / 过窗 referrer 均为
 * undefined）；假时钟——`rotateAfterMs` 之后 tick 不再刷新；终态后不可变；
 * `846608` → `limit` → core recall-and-resend 全路径（`deletePart` 以续接提示
 * 收尾旧流，终态作为新消息送达）。调度器走真实 core 代码，短间隔真实定时器。
 * 运行：`pnpm --filter @yootun/cordis-plugin-im-adapter-wecom test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import Http from '@deepseek-ai/cordis-plugin-http'
import { h, Satori, Status, type Target } from '@deepseek-ai/cordis-plugin-im-core'
import WecomBot from '../src/index.ts'
import { Config, type WecomConfig } from '../src/config.ts'
import { createWecomStreamDriver, type WecomStreamDriverOptions } from '../src/stream.ts'
import { streamStateOf } from '../src/send.ts'
import { FakeWecomPlatform } from './support/fake-wecom-platform.ts'

/** Stream-focused configuration: tiny intervals so the real scheduler settles fast. */
function testConfig(overrides: Partial<WecomConfig> = {}): WecomConfig {
  return {
    botId: 'aibot_demo', secret: 'secret-1', wsUrl: 'wss://openws.work.weixin.qq.com', allowInsecureWs: false,
    reply: { windowMs: 23 * 60 * 60 * 1000, timeoutMs: 1000 },
    stream: { enabled: true, rotateAfterMs: 510_000, intervalMs: 5 },
    rate: { perMinute: 30, perHour: 1000, maxQueued: 64, queueTimeoutMs: 60_000 },
    admit: { compatSources: false, feedback: false },
    cards: { buttons: true },
    ws: {
      retryTimes: 0, retryInterval: 10, retryLazy: 20, connectTimeoutMs: 1000, heartbeatMs: 10_000,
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

/** The empty prepared draft the driver-change shape requires (the driver reads the payload only). */
const emptyDraft = { draft: undefined, resolved: new Map() }

/** The markdown payload of one driver state. */
function mdPayload(content: string): { msgtype: 'markdown'; markdown: { content: string } } {
  return { msgtype: 'markdown', markdown: { content } }
}

/** A target with the fresh message referrer a passive stream needs. */
function passiveTarget(reqId = 'req-stream', at = Date.now()): Target {
  return { chat: { id: 'group:wrChat1', type: 'group' }, referrer: { v: 1, kind: 'message', reqId, chatType: 'group', chatId: 'wrChat1', userid: 'u1', msgid: 'm-1', at } }
}

/** The `stream` bodies of every passive reply the platform recorded. */
function streamFrames(platform: FakeWecomPlatform): { id: string; finish: boolean; content: string }[] {
  return platform.sent('aibot_respond_msg')
    .map(entry => (entry.body as { stream?: { id: string; finish: boolean; content: string } }).stream)
    .filter((stream): stream is { id: string; finish: boolean; content: string } => stream !== undefined)
}

test('the driver installs for markdown only on a fresh passive referrer', async () => {
  const booted = await boot()
  try {
    const target = passiveTarget()
    const driver = booted.bot.streamDriver('markdown', target)
    assert.equal(driver?.strategy, 'edit')
    assert.equal(booted.bot.streamDriver('markdown', target), driver, 'one stateless instance per bot')
    assert.equal(booted.bot.streamDriver('card', target), undefined)
    assert.equal(booted.bot.streamDriver('markdown', { chat: target.chat }), undefined, 'no referrer, no driver')
    const stale = passiveTarget('req-stale', Date.now() - 24 * 60 * 60 * 1000)
    assert.equal(booted.bot.streamDriver('markdown', stale), undefined, 'past the reply window, no driver')
    const foreign = { chat: target.chat, referrer: { v: 2, kind: 'message', reqId: 'x' } }
    assert.equal(booted.bot.streamDriver('markdown', foreign), undefined, 'a foreign referrer is no referrer')
  } finally {
    await booted.ctx.fiber.dispose()
  }
})

test('stream.enabled=false keeps the buffered final strategy', async () => {
  const booted = await boot({ stream: { enabled: false, rotateAfterMs: 510_000, intervalMs: 5 } })
  try {
    assert.equal(booted.bot.streamDriver('markdown', passiveTarget()), undefined)
  } finally {
    await booted.ctx.fiber.dispose()
  }
})

test('after rotateAfterMs ticks stop refreshing, and the terminal state is immutable', async () => {
  const booted = await boot({ stream: { enabled: true, rotateAfterMs: 1_000, intervalMs: 5 } })
  try {
    let now = 1_000_000
    const options: WecomStreamDriverOptions = { now: () => now }
    const driver = createWecomStreamDriver(booted.bot, options)
    const target = passiveTarget()
    const tickContext = {
      target, mode: 'markdown', options: {}, signal: new AbortController().signal,
      report: { degraded: [], moved: [], split: 0, folded: 0, dropped: [], fallbacks: [], summary: () => '' },
      content: h('message', h('p', '一')), attempt: 1,
    }
    const markdownPayload = { msgtype: 'markdown', markdown: { content: '一' } }
    const handle = await driver.open(emptyDraft, markdownPayload, tickContext)
    const state = streamStateOf(handle)
    assert.ok(state)
    const openedAt = state!.openedAt
    assert.equal(streamFrames(booted.platform).at(-1)?.finish, false)
    assert.equal(streamFrames(booted.platform).at(-1)?.content, '一')

    // 窗内：tick 全量刷新。
    now = openedAt + 500
    await driver.tick(handle, { draft: emptyDraft, payload: mdPayload('一二') }, tickContext)
    assert.deepEqual(streamFrames(booted.platform).map(frame => [frame.finish, frame.content]), [[false, '一'], [false, '一二']])

    // 过窗：tick 直接返回，不写帧。
    now = openedAt + 1_100
    await driver.tick(handle, { draft: emptyDraft, payload: mdPayload('一二三') }, tickContext)
    assert.equal(streamFrames(booted.platform).length, 2)

    // 终态仍可写（close 不看时间窗），之后任何 tick 一律返回。
    now = openedAt + 2_000
    await driver.close(handle, { draft: emptyDraft, payload: mdPayload('终态') }, tickContext)
    assert.deepEqual(streamFrames(booted.platform).at(-1), { id: state!.streamId, finish: true, content: '终态' })
    await driver.tick(handle, { draft: emptyDraft, payload: mdPayload('不应发送') }, tickContext)
    assert.equal(streamFrames(booted.platform).length, 3)
    assert.equal(state!.finished, true)
  } finally {
    await booted.ctx.fiber.dispose()
  }
})

test('budget reports the refill capacity to the rotation deadline', async () => {
  const booted = await boot({ stream: { enabled: true, rotateAfterMs: 1_000, intervalMs: 5 }, rate: { perMinute: 30, perHour: 1000, maxQueued: 64, queueTimeoutMs: 60_000 } })
  try {
    let now = 1_000_000
    const driver = createWecomStreamDriver(booted.bot, { now: () => now })
    const target = passiveTarget()
    const tickContext = {
      target, mode: 'markdown', options: {}, signal: new AbortController().signal,
      report: { degraded: [], moved: [], split: 0, folded: 0, dropped: [], fallbacks: [], summary: () => '' },
      content: h('message'), attempt: 1,
    }
    const handle = await driver.open(emptyDraft, mdPayload('x'), tickContext)
    const state = streamStateOf(handle)!
    const budget = driver.budget(handle)
    // 推算到窗口末：open 消耗 1 个令牌后，余量 ≈ 29 + 1 秒的回填。
    assert.equal(budget.until, state.openedAt + 1_000)
    assert.ok(budget.updatesLeft! >= 29 && budget.updatesLeft! <= 31, `updatesLeft ${budget.updatesLeft} reflects the minute refill`)
    // 令牌被消耗后推算随之下移。
    now += 10
    await driver.tick(handle, { draft: emptyDraft, payload: mdPayload('y') }, tickContext)
    const after = driver.budget(handle)
    assert.ok(after.updatesLeft! < budget.updatesLeft!, `tick consumes budget (${after.updatesLeft} < ${budget.updatesLeft})`)
  } finally {
    await booted.ctx.fiber.dispose()
  }
})

test('an 846608 refusal on close recalls the stream and resends the final state as a fresh message', { timeout: 15_000 }, async () => {
  const booted = await boot()
  try {
    const target = passiveTarget('req-846608')
    const stream = booted.bot.stream(target, { firstDelayMs: 0, intervalMs: 5 })
    assert.equal(stream.strategy, 'edit')
    stream.update(h('p', '第一批内容'))
    await new Promise(resolve => setTimeout(resolve, 60))
    assert.ok(streamFrames(booted.platform).length >= 1, 'the first frame went out')

    // 平台对流式窗过期的回答：846608。下一次（终态帧）回执以此拒绝。
    booted.platform.setRespondError('aibot_respond_msg', 846608, 'stream message update expired (>10 minutes), cannot update')
    const done = stream.close(h('p', '最终回答'))
    const result = await done
    assert.equal(stream.state, 'closed')
    const frames = streamFrames(booted.platform)
    const finishWithHint = frames.findLast(frame => frame.finish === true)
    assert.ok(finishWithHint, 'the old stream was finished with the continuation hint')
    assert.match(finishWithHint!.content, /\[回答继续，见下一条消息\]$/u)
    // 终态作为新的 markdown 被动消息送达（recall-and-resend 的 resend 半程）。
    const markdownFrames = booted.platform.sent('aibot_respond_msg')
      .filter(entry => (entry.body as { msgtype?: string }).msgtype === 'markdown')
    assert.equal(markdownFrames.length, 1)
    assert.equal((markdownFrames[0]!.body as { markdown: { content: string } }).markdown.content, '最终回答')
    assert.equal(markdownFrames[0]!.reqId, 'req-846608')
    assert.equal(result.handle.mode, 'markdown')
  } finally {
    await booted.ctx.fiber.dispose()
  }
})
