/**
 * 微信适配器冒烟测试（node --test，真实 Context + cordis-plugin-http + 假平台，
 * 设计规格 5.12）：notifystart 握手（含鉴权头）→ 首批空同步后 bot ONLINE →
 * push 一条文本消息被 decode 并 receive（message 事件可见、聊天键与 referrer
 * 正确）→ `bot.stop()` 中止循环并发出 notifystop。
 * 运行：`pnpm --filter @yootun/cordis-plugin-im-adapter-weixin test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import Http from '@deepseek-ai/cordis-plugin-http'
import { Satori, Status, type Session } from '@deepseek-ai/cordis-plugin-im-core'
import WeixinBot from '../src/index.ts'
import { WEIXIN_CLIENT_VERSION, type WeixinConfig } from '../src/config.ts'
import type { WeixinReferrer } from '../src/decode.ts'
import { FakeWeixinPlatform } from './support/fake-weixin-platform.ts'

/** Poll a predicate until it holds or the budget runs out. */
async function waitFor(check: () => boolean, what: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`condition not reached: ${what}`)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

/** The M0 adapter configuration (the minimal schema the build stage ships). */
function testConfig(): WeixinConfig {
  return {
    botId: 'ilink_bot_demo',
    token: 'token-1',
    baseUrl: 'https://ilinkai.weixin.qq.com/',
    botAgent: 'DeepSeekHarness/1.1.0',
  }
}

/** One inbound text message shaped as the iLink wire carries it. */
function textMessage(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    message_id: 'msg_1',
    from_user_id: 'user_u1',
    message_type: 1,
    item_list: [{ type: 1, text_item: { text: '你好' } }],
    context_token: 'ctx-token-1',
    create_time_ms: 1_765_000_000_000,
    seq: '100',
    ...overrides,
  }
}

interface Booted {
  ctx: Context
  bot: WeixinBot
  platform: FakeWeixinPlatform
}

/**
 * Boot a real composition: HTTP transport with the fake platform behind the
 * `http/fetch` hook, the Satori core, and the WeixinBot.
 * @returns the context, the mounted bot and its platform.
 */
async function boot(): Promise<Booted> {
  const platform = new FakeWeixinPlatform()
  const ctx = new Context()
  await ctx.plugin(Http)
  await ctx.plugin(Satori)
  platform.install(ctx)
  await ctx.plugin(WeixinBot, testConfig())
  const bot = ctx.bots.find((candidate): candidate is WeixinBot => candidate instanceof WeixinBot)
  if (bot === undefined) throw new Error('the weixin bot did not mount')
  return { ctx, bot, platform }
}

/** Tear one boot down: the fiber disposal stops the bot. */
async function shutdown(booted: Booted): Promise<void> {
  await booted.ctx.fiber.dispose()
}

/** The first recorded request of one endpoint. */
function requestOf(platform: FakeWeixinPlatform, path: string): FakeWeixinPlatform['requests'][number] | undefined {
  return platform.requests.find(request => request.path === path)
}

test('the adapter handshakes, syncs, receives a text message and stops cleanly', async () => {
  const booted = await boot()
  const received: Session[] = []
  booted.ctx.on('message', (session: Session) => { received.push(session) })
  try {
    // 握手：notifystart 先于首个 getupdates，鉴权头齐全。
    await waitFor(() => booted.platform.notices.notifyStart === 1, 'notifyStart sent')
    await waitFor(() => requestOf(booted.platform, '/ilink/bot/getupdates') !== undefined, 'first sync sent')
    const start = requestOf(booted.platform, '/ilink/bot/msg/notifystart')
    assert.ok(start !== undefined)
    assert.equal(start.headers['ilink-app-id'], 'bot')
    assert.equal(start.headers['ilink-app-clientversion'], String(WEIXIN_CLIENT_VERSION))
    assert.equal(start.headers.authorizationtype, 'ilink_bot_token')
    assert.equal(start.headers.authorization, 'Bearer token-1')
    assert.deepEqual(start.body, {
      base_info: { channel_version: '2.4.6', bot_agent: 'DeepSeekHarness/1.1.0' },
    })
    // 首批空同步成功 → ONLINE，身份按配置给定。
    await waitFor(() => booted.bot.status === Status.ONLINE, 'bot online after the first sync')
    assert.equal(booted.bot.id, 'weixin:ilink_bot_demo')
    assert.equal(booted.bot.selfId, 'ilink_bot_demo')

    // push 一条文本消息：下轮同步取到 → decode → receive → message 事件。
    booted.platform.push(textMessage())
    await waitFor(() => received.length === 1, 'the text message was received')
    const message = received[0]?.event.message
    assert.ok(message !== undefined)
    assert.equal(message.id, 'msg_1')
    assert.deepEqual(message.chat, { id: 'user:user_u1', type: 'direct' })
    assert.deepEqual(message.sender, { id: 'user_u1' })
    assert.equal(message.mentions.self, false)
    const referrer = message.referrer as WeixinReferrer
    assert.deepEqual(referrer, {
      v: 1,
      kind: 'message',
      messageId: 'msg_1',
      userId: 'user_u1',
      contextToken: 'ctx-token-1',
    })
    // 收到消息后游标推进：下一次同步以新游标发起。
    const syncs = booted.platform.requests.filter(request => request.path === '/ilink/bot/getupdates')
    assert.ok(syncs.length >= 2, 'the loop keeps syncing after the batch')
    assert.notEqual(syncs.at(-1)?.body?.get_updates_buf, '')

    // stop()：中止循环、发出 notifystop、bot 落回 OFFLINE。
    await booted.bot.stop()
    await waitFor(() => booted.platform.notices.notifyStop === 1, 'notifyStop sent')
    assert.equal(booted.bot.status, Status.OFFLINE)
    const stop = requestOf(booted.platform, '/ilink/bot/msg/notifystop')
    assert.ok(stop !== undefined)
    assert.equal(stop.headers.authorization, 'Bearer token-1')
    // 停止后循环不再发起新同步（在途请求落地后请求计数稳定）。
    const syncCount = booted.platform.requests.filter(request => request.path === '/ilink/bot/getupdates').length
    await new Promise(resolve => setTimeout(resolve, 300))
    assert.equal(booted.platform.requests.filter(request => request.path === '/ilink/bot/getupdates').length, syncCount)
  } finally {
    await shutdown(booted)
  }
})

test('a bot-owned message (message_type 2) is skipped and never received', async () => {
  const booted = await boot()
  const received: Session[] = []
  booted.ctx.on('message', (session: Session) => { received.push(session) })
  try {
    await waitFor(() => booted.bot.status === Status.ONLINE, 'bot online')
    booted.platform.push(textMessage({ message_id: 'msg_self', message_type: 2, context_token: undefined }))
    await waitFor(() => booted.platform.requests.filter(request => request.path === '/ilink/bot/getupdates').length >= 3,
      'the loop pulled past the bot-owned frame')
    assert.equal(received.length, 0, 'the bot-owned message never reaches the host')
    assert.equal(booted.bot.status, Status.ONLINE)
  } finally {
    await shutdown(booted)
  }
})
