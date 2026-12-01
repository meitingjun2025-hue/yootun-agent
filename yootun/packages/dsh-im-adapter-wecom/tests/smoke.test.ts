/**
 * 企微适配器冒烟测试（node --test，真实 Context + cordis-plugin-http + 假平台）：
 * 订阅回执后 bot ONLINE、心跳周期内收到回执、push 一条文本回调被适配器记录、
 * kick 后 OFFLINE 且 bot.error 带结构化 displaced 标记，displacedBackoffMs 内
 * 没有新的订阅帧。
 * 运行：`pnpm --filter @yootun/cordis-plugin-im-adapter-wecom test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import Http from '@deepseek-ai/cordis-plugin-http'
import { Satori, Status } from '@deepseek-ai/cordis-plugin-im-core'
import { isDisplacedError } from '@yootun/dsh-im-kit'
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

/** Full adapter configuration with fast timings for the smoke paths. */
function testConfig(): WecomConfig {
  return {
    botId: 'aibot_demo', secret: 'secret-1', wsUrl: 'wss://openws.work.weixin.qq.com', allowInsecureWs: false,
    reply: { windowMs: 23 * 60 * 60 * 1000, timeoutMs: 1000 },
    stream: { enabled: false, rotateAfterMs: 510_000, intervalMs: 1500 },
    rate: { perMinute: 30, perHour: 1000, maxQueued: 64, queueTimeoutMs: 60_000 },
    admit: { compatSources: false, feedback: false },
    cards: { buttons: true },
    ws: {
      retryTimes: 0, retryInterval: 10, retryLazy: 20, connectTimeoutMs: 1000, heartbeatMs: 50,
      displacedBackoffMs: 60_000, maxFrameBytes: 1024 * 1024, maxPendingEvents: 64,
      maxQueueBytes: 8 * 1024 * 1024, maxIntakeRetries: 5,
    },
  }
}

interface Booted {
  ctx: Context
  bot: WecomBot
  platform: FakeWecomPlatform
}

/**
 * Boot a real composition: HTTP transport with the fake platform delivered
 * through the `http/websocket` hook, the Satori core, and the WecomBot.
 * @returns the context, the mounted bot and its platform socket.
 */
async function boot(): Promise<Booted> {
  const platform = new FakeWecomPlatform()
  const ctx = new Context()
  await ctx.plugin(Http)
  await ctx.plugin(Satori)
  ctx.on('http/websocket', (_url, _init, _config, _next) => platform)
  await ctx.plugin(WecomBot, Config(testConfig()))
  const bot = ctx.bots.find((candidate): candidate is WecomBot => candidate instanceof WecomBot)
  if (bot === undefined) throw new Error('the wecom bot did not mount')
  // The transport is open once the adapter holds the socket; a tick suffices here.
  setTimeout(() => platform.open(), 5)
  return { ctx, bot, platform }
}

/** Tear one boot down: the fiber disposal stops the bot and closes the socket. */
async function shutdown(booted: Booted): Promise<void> {
  await booted.ctx.fiber.dispose()
}

test('the subscription receipt turns the bot online and heartbeats cycle', async () => {
  const booted = await boot()
  try {
    await waitFor(() => booted.bot.status === Status.ONLINE, 'bot online after subscription receipt')
    const subscribe = booted.platform.sent('aibot_subscribe')
    assert.equal(subscribe.length, 1)
    assert.deepEqual(subscribe[0]?.body, { bot_id: 'aibot_demo', secret: 'secret-1' })
    assert.equal(booted.bot.selfId, 'aibot_demo')
    assert.equal(booted.bot.id, 'wecom:aibot_demo')
    // 心跳周期内发出 ping 并被平台回执；连接保持打开，不触发重连。
    await waitFor(() => booted.platform.sent('ping').length >= 1, 'heartbeat ping sent')
    await new Promise(resolve => setTimeout(resolve, 80))
    assert.equal(booted.platform.sent('aibot_subscribe').length, 1)
    assert.equal(booted.platform.closed, false)
    assert.equal(booted.bot.status, Status.ONLINE)
  } finally {
    await shutdown(booted)
  }
})

test('a pushed text callback frame is recorded by the adapter decoder', async () => {
  const booted = await boot()
  try {
    await waitFor(() => booted.bot.status === Status.ONLINE, 'bot online')
    booted.platform.push({
      cmd: 'aibot_msg_callback', headers: { req_id: 'evt-1' },
      body: { msgid: 'msg_1', aibotid: 'aibot_demo', chattype: 'single', from: { userid: 'u1' }, msgtype: 'text', text: { content: '你好' } },
    })
    await waitFor(() => booted.bot.decodedFrames.length === 1, 'callback frame decoded')
    assert.equal(booted.bot.decodedFrames[0]?.cmd, 'aibot_msg_callback')
    assert.equal(booted.platform.sent('aibot_subscribe').length, 1)
  } finally {
    await shutdown(booted)
  }
})

test('kick takes the bot offline and holds reconnects through the displaced backoff', async () => {
  const booted = await boot()
  try {
    await waitFor(() => booted.bot.status === Status.ONLINE, 'bot online')
    booted.platform.kick()
    await waitFor(() => booted.bot.status === Status.OFFLINE, 'bot offline after kick')
    assert.equal(booted.platform.closed, true)
    assert.ok(booted.bot.error instanceof Error)
    // 被接管走结构化标记：宿主投影按 code 识别 displaced，不依赖消息措辞。
    assert.ok(isDisplacedError(booted.bot.error), 'the kick leaves the structured displaced marker on bot.error')
    // displacedBackoffMs（60 s）窗口内不重连：无新连接、无新订阅帧。
    await new Promise(resolve => setTimeout(resolve, 300))
    assert.equal(booted.platform.sent('aibot_subscribe').length, 1, 'no re-subscription inside the displaced backoff')
    assert.equal(booted.platform.closed, true)
    assert.equal(booted.bot.status, Status.OFFLINE)
  } finally {
    await shutdown(booted)
  }
})
