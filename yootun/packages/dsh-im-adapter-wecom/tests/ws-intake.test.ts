/**
 * ws intake 用例（node --test，真实 Context + cordis-plugin-http + 假平台）：
 * 回调帧在全部会话接收成功后才出队——receive 失败的帧留在队首按
 * `ws.retryInterval` 重试（重试会再次解码，多会话帧会重复接收已成功的会话，
 * 宿主按 `(bot, event id)` 幂等去重）；连续失败达 `ws.maxIntakeRetries` 的
 * 毒帧被丢弃并记 error，随后入队的帧照常处理，连接保持 ONLINE、socket 不关
 * 闭、不重连（设计规格 5.4）。重试节奏走真实单例定时器（retryInterval 20ms），
 * 断言用 waitFor 轮询，不依赖时序抖动。
 * 运行：`pnpm --filter @yootun/cordis-plugin-im-adapter-wecom test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import Http from '@deepseek-ai/cordis-plugin-http'
import { Satori, Status, type Session } from '@deepseek-ai/cordis-plugin-im-core'
import WecomBot from '../src/index.ts'
import { Config, type WecomConfig } from '../src/config.ts'
import { FakeWecomPlatform } from './support/fake-wecom-platform.ts'

/** Poll a predicate until it holds or the budget runs out. */
async function waitFor(check: () => boolean, what: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`condition not reached: ${what}`)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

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
      retryTimes: 0, retryInterval: 20, retryLazy: 20, connectTimeoutMs: 1000, heartbeatMs: 10_000,
      displacedBackoffMs: 60_000, maxFrameBytes: 1024 * 1024, maxPendingEvents: 64,
      maxQueueBytes: 8 * 1024 * 1024, maxIntakeRetries: 5,
    },
    ...overrides,
  }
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
  await waitFor(() => bot.status === Status.ONLINE, 'bot online after the subscription receipt')
  return { ctx, bot, platform }
}

/** One single-chat text callback frame; the decoder yields exactly one session. */
function pushTextFrame(platform: FakeWecomPlatform, msgid: string, reqId: string): void {
  platform.push({
    cmd: 'aibot_msg_callback', headers: { req_id: reqId },
    body: { msgid, aibotid: 'aibot_demo', chattype: 'single', from: { userid: 'u1' }, msgtype: 'text', text: { content: '你好' } },
  })
}

test('a frame whose receive fails stays queued and is admitted on the retry', async () => {
  const booted = await boot()
  try {
    let receives = 0
    booted.bot.receive = (_session: Session): Promise<void> => {
      receives += 1
      if (receives === 1) return Promise.reject(new Error('the first receive fails'))
      return Promise.resolve()
    }
    pushTextFrame(booted.platform, 'msg_intake_retry', 'evt-intake-retry')
    await waitFor(() => receives === 1, 'the first receive attempt')
    assert.equal(booted.bot.adapter?.pendingIntake, 1, 'the failed frame stays at the queue head')
    // retryInterval 后单例定时器重试：再次解码、第二次接收成功出队。
    await waitFor(() => booted.bot.adapter?.pendingIntake === 0, 'the frame leaves the queue')
    assert.equal(receives, 2, 'exactly one retry')
    assert.equal(booted.bot.decodedFrames.length, 2, 'one decode per attempt')
    assert.equal(booted.bot.status, Status.ONLINE)
  } finally {
    await booted.ctx.fiber.dispose()
  }
})

test('a poison frame is dropped past maxIntakeRetries and later frames keep flowing', async () => {
  const booted = await boot({
    ws: {
      retryTimes: 0, retryInterval: 20, retryLazy: 20, connectTimeoutMs: 1000, heartbeatMs: 10_000,
      displacedBackoffMs: 60_000, maxFrameBytes: 1024 * 1024, maxPendingEvents: 64,
      maxQueueBytes: 8 * 1024 * 1024, maxIntakeRetries: 3,
    },
  })
  try {
    const errors: unknown[][] = []
    const originalError = booted.bot.ctx.logger.error.bind(booted.bot.ctx.logger)
    booted.bot.ctx.logger.error = (format: unknown, ...args: unknown[]): void => {
      errors.push([format, ...args])
      originalError(format, ...args)
    }
    booted.bot.receive = (_session: Session): Promise<void> => Promise.reject(new Error('this session never admits'))
    pushTextFrame(booted.platform, 'msg_poison', 'evt-poison')
    await waitFor(() => booted.bot.adapter?.pendingIntake === 0, 'the poison frame is dropped')
    assert.equal(booted.bot.decodedFrames.length, 3, 'exactly maxIntakeRetries decode attempts')
    const drop = errors.find(args => String(args[0]).includes('dropped a callback frame'))
    assert.ok(drop !== undefined, 'the drop is logged as an error')
    assert.equal(drop[1], 3, 'the drop log carries the attempt count')
    assert.equal(drop[2], 'aibot_msg_callback', 'the drop log carries the cmd')
    assert.equal(drop[3], 'msg_poison', 'the drop log carries the msgid')
    assert.match(String(drop[4]), /never admits/u, 'the drop log carries the last error')
    assert.ok(errors.some(args => String(args[0]).includes('attempt %d of %d')), 'each retry attempt is logged as an error')
    // 随后入队的帧照常处理；连接保持 ONLINE、socket 未关闭、无重连。
    let goodReceives = 0
    booted.bot.receive = (_session: Session): Promise<void> => {
      goodReceives += 1
      return Promise.resolve()
    }
    pushTextFrame(booted.platform, 'msg_after_poison', 'evt-after-poison')
    await waitFor(() => goodReceives === 1, 'the frame after the poison one is admitted')
    assert.equal(booted.bot.adapter?.pendingIntake, 0)
    assert.equal(booted.platform.closed, false)
    assert.equal(booted.bot.status, Status.ONLINE)
    assert.equal(booted.platform.sent('aibot_subscribe').length, 1, 'no reconnect happened')
  } finally {
    await booted.ctx.fiber.dispose()
  }
})
