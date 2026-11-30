/**
 * ws 连接生命周期用例（node --test，真实 Context + cordis-plugin-http + 假平台）：
 * 订阅超时按 retryable 处理并重发订阅（不置 fatal、不永久离线）；平台回执非 0
 * errcode 才置 fatal 并停止重连（设计规格 5.10）；明文 wsUrl 在加载期拒绝，
 * `allowInsecureWs` 显式放开时校验通过（设计规格 10）。
 * 运行：`pnpm --filter @yootun/cordis-plugin-im-adapter-wecom test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import Http from '@deepseek-ai/cordis-plugin-http'
import { PlatformError, Satori, Status } from '@deepseek-ai/cordis-plugin-im-core'
import WecomBot from '../src/index.ts'
import { assertSecureWs, Config, type WecomConfig } from '../src/config.ts'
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
function testConfig(): WecomConfig {
  return {
    botId: 'aibot_demo', secret: 'secret-1', wsUrl: 'wss://openws.work.weixin.qq.com', allowInsecureWs: false,
    reply: { windowMs: 23 * 60 * 60 * 1000, timeoutMs: 100 },
    stream: { enabled: false, rotateAfterMs: 510_000, intervalMs: 1500 },
    rate: { perMinute: 30, perHour: 1000, maxQueued: 64, queueTimeoutMs: 60_000 },
    admit: { compatSources: false, feedback: false },
    cards: { buttons: true },
    ws: {
      retryTimes: 1, retryInterval: 10, retryLazy: 20, connectTimeoutMs: 1000, heartbeatMs: 50,
      displacedBackoffMs: 60_000, maxFrameBytes: 1024 * 1024, maxPendingEvents: 64,
      maxQueueBytes: 8 * 1024 * 1024, maxIntakeRetries: 5,
    },
  }
}

interface Booted {
  ctx: Context
  bot: WecomBot
  /** One fake platform per transport request, in connection order (a retry gets a fresh one). */
  platforms: FakeWecomPlatform[]
}

/**
 * Boot a real composition whose transports are fake platforms handed out by the `http/websocket` hook; `setup`
 * installs platform faults on each fresh platform before the adapter opens it.
 * @param setup - fault installation over every platform socket.
 * @returns the context, the mounted bot and the platform sockets.
 */
async function boot(setup?: (platform: FakeWecomPlatform) => void): Promise<Booted> {
  const platforms: FakeWecomPlatform[] = []
  const ctx = new Context()
  await ctx.plugin(Http)
  await ctx.plugin(Satori)
  ctx.on('http/websocket', (_url, _init, _config, _next) => {
    const platform = new FakeWecomPlatform()
    setup?.(platform)
    platforms.push(platform)
    setTimeout(() => platform.open(), 5)
    return platform
  })
  await ctx.plugin(WecomBot, Config(testConfig()))
  const bot = ctx.bots.find((candidate): candidate is WecomBot => candidate instanceof WecomBot)
  if (bot === undefined) throw new Error('the wecom bot did not mount')
  return { ctx, bot, platforms }
}

/** Tear one boot down: the fiber disposal stops the bot and closes the socket. */
async function shutdown(booted: Booted): Promise<void> {
  await booted.ctx.fiber.dispose()
}

/** Every `aibot_subscribe` frame the adapter sent across all its connections. */
function subscribesOf(booted: Booted): readonly { cmd: string; reqId: string; body?: unknown }[] {
  return booted.platforms.flatMap(platform => platform.sent('aibot_subscribe'))
}

test('a withheld subscription receipt retries the subscribe instead of going permanently offline', async () => {
  const booted = await boot(platform => platform.withholdSubscribe())
  try {
    // 第一次订阅等不到回执（reply.timeoutMs 100ms 超时，无平台 errcode）必须按 retryable
    // 处理：core 在 retryInterval（10ms）后用新连接重发订阅，而不是置 fatal 永久离线。
    await waitFor(() => subscribesOf(booted).length >= 2, 'second aibot_subscribe', 1_000)
    assert.ok(
      new Set<Status>([Status.RECONNECT, Status.CONNECT, Status.ONLINE]).has(booted.bot.status),
      `bot status ${booted.bot.status} must stay a reconnecting state, not OFFLINE`,
    )
    assert.ok(
      !(booted.bot.error instanceof PlatformError && booted.bot.error.kind === 'fatal'),
      `bot error must not be fatal, got ${String(booted.bot.error)}`,
    )
  } finally {
    await shutdown(booted)
  }
})

test('a non-zero subscription receipt is fatal and stops reconnects', async () => {
  const booted = await boot(platform => platform.setSubscribeError(40001, 'invalid credential'))
  try {
    await waitFor(() => booted.bot.status === Status.OFFLINE, 'bot offline after the refused subscription')
    assert.ok(booted.bot.error instanceof PlatformError, 'the offline cause is a PlatformError')
    assert.equal(booted.bot.error.kind, 'fatal')
    assert.equal(booted.bot.error.code, 40001)
    // fatal 粘滞：core 不再重连，300ms 内没有第二次订阅帧。
    await new Promise(resolve => setTimeout(resolve, 300))
    assert.equal(subscribesOf(booted).length, 1, 'no re-subscription after the fatal refusal')
    assert.equal(booted.bot.status, Status.OFFLINE)
  } finally {
    await shutdown(booted)
  }
})

test('a plaintext wsUrl is rejected at mount and allowed only by the explicit override', async () => {
  const ctx = new Context()
  await ctx.plugin(Http)
  await ctx.plugin(Satori)
  ctx.on('http/websocket', (_url, _init, _config, _next) => new FakeWecomPlatform())
  await assert.rejects(async () => {
    await ctx.plugin(WecomBot, Config({ ...testConfig(), wsUrl: 'ws://example.invalid', allowInsecureWs: false }))
  }, /wss:\/\//u)
  await ctx.fiber.dispose()
  assert.doesNotThrow(() => assertSecureWs({ wsUrl: 'ws://example.invalid', allowInsecureWs: true }))
})
