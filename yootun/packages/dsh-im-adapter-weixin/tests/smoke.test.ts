/**
 * 微信适配器冒烟测试（node --test，真实 Context + cordis-plugin-http + 假平台，
 * 设计规格 5.12）：断言完整闭环——notifystart 握手（鉴权头齐全、首个同步空游
 * 标）→ 首批空同步后 bot ONLINE → push 一条文本消息被 decode 并 receive（聊天
 * 键、referrer、正文与时间正确）→ 游标以「携带该消息的批次所返回的确定值」推
 * 进 → `bot.sendPayload` 把文本回复发回假平台（`msg.to_user_id` / `client_id` /
 * `item_list` / `context_token` 齐全）→ `bot.stop()` 中止在途长轮询并发出
 * notifystop。另覆盖：机器人自发消息（`message_type === 2`）跳过；准入外的发
 * 送者不进宿主；循环内 status 派发的监听器异常被收容——无未处理拒绝、循环继续
 * 同步、恢复后仍在线。运行：`pnpm --filter @yootun/cordis-plugin-im-adapter-weixin test`。
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import Http from '@deepseek-ai/cordis-plugin-http'
import { Satori, Status, type Session, type Target } from '@deepseek-ai/cordis-plugin-im-core'
import WeixinBot from '../src/index.ts'
import { Config, WEIXIN_CLIENT_VERSION, WEIXIN_DEFAULT_BASE_URL, type WeixinConfig } from '../src/config.ts'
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

/** Full adapter configuration with fast timings; the caller overrides the fields a scenario needs. */
function testConfig(overrides: Partial<WeixinConfig> = {}): WeixinConfig {
  const base: WeixinConfig = {
    botId: 'ilink_bot_demo',
    token: 'token-1',
    baseUrl: WEIXIN_DEFAULT_BASE_URL,
    ownerId: 'user_u1',
    botAgent: 'DeepSeekHarness/1.1.0',
    admit: { ownerOnly: true, allowFrom: [] },
    poll: {
      requestTimeoutMs: 35_000, startRetryDelaysMs: [10, 20], failureBackoffBaseMs: 20, failureBackoffMaxMs: 200,
      maxIntakeRetries: 5,
    },
    send: {
      requestTimeoutMs: 5_000, rate: { perMinute: 8, perHour: 100, maxQueued: 16, queueTimeoutMs: 60_000 },
      networkRetryDelaysMs: [10, 20],
    },
    media: { maxUploadBytes: 20 * 1024 * 1024, maxInboundBytes: 50 * 1024 * 1024, uploadIdleTimeoutMs: 60_000, uploadRetries: 3, inboundTtlMs: 1_800_000 },
    typing: { enabled: true, keepaliveMs: 5000, retryDelayMs: 60_000 },
    state: { seenLimit: 1000, contextLimit: 100 },
  }
  return Config({ ...base, ...overrides })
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
  root: string
}

/**
 * Boot a real composition: HTTP transport with the fake platform behind the
 * `http/fetch` hook, the Satori core, and the WeixinBot. The runtime state file
 * lands in a temporary directory, so no test touches the real `$DSH_HOME`.
 * @returns the context, the mounted bot, its platform and the temp root.
 */
async function boot(overrides: Partial<WeixinConfig> = {}): Promise<Booted> {
  const platform = new FakeWeixinPlatform()
  const root = await mkdtemp(join(tmpdir(), 'yootun-weixin-smoke-'))
  const ctx = new Context()
  await ctx.plugin(Http)
  await ctx.plugin(Satori)
  platform.install(ctx)
  await ctx.plugin(WeixinBot, testConfig({ state: { dir: root, seenLimit: 1000, contextLimit: 100 }, ...overrides }))
  const bot = ctx.bots.find((candidate): candidate is WeixinBot => candidate instanceof WeixinBot)
  if (bot === undefined) throw new Error('the weixin bot did not mount')
  return { ctx, bot, platform, root }
}

/** Tear one boot down: the fiber disposal stops the bot, the temp state goes away. */
async function shutdown(booted: Booted): Promise<void> {
  await booted.ctx.fiber.dispose()
  await rm(booted.root, { recursive: true, force: true })
}

/** The first recorded request of one endpoint. */
function requestOf(platform: FakeWeixinPlatform, path: string): FakeWeixinPlatform['requests'][number] | undefined {
  return platform.requests.find(request => request.path === path)
}

test('the adapter handshakes, receives a text message, replies through the platform and stops cleanly', async () => {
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
    // 鉴权请求另带随机 UIN 与 JSON content-type（设计规格 4.1）。
    assert.notEqual(start.headers['x-wechat-uin'], '')
    assert.equal(start.headers['content-type'], 'application/json')
    assert.deepEqual(start.body, {
      base_info: { channel_version: '2.4.6', bot_agent: 'DeepSeekHarness/1.1.0' },
    })
    // 首个同步以空游标发起，鉴权头同款。
    const firstSync = requestOf(booted.platform, '/ilink/bot/getupdates')
    assert.ok(firstSync !== undefined)
    assert.equal(firstSync.body?.get_updates_buf, '')
    assert.notEqual(firstSync.headers['x-wechat-uin'], '')
    assert.equal(firstSync.headers['content-type'], 'application/json')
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
    // 正文是消息的文本项；时间取消息的 create_time_ms。
    assert.match(JSON.stringify(message.content), /你好/u)
    assert.equal(message.time, 1_765_000_000_000)
    assert.equal(received[0]?.event.timestamp, 1_765_000_000_000)
    const referrer = message.referrer as WeixinReferrer
    assert.deepEqual(referrer, {
      v: 1,
      kind: 'message',
      messageId: 'msg_1',
      userId: 'user_u1',
      contextToken: 'ctx-token-1',
    })
    // 游标推进的精确断言：携带该消息的批次返回确定游标，其后必有一个 getupdates
    // 请求以该游标发起（整批 intake 完成才确认）。receive 事件之后适配器还要
    // markSeen / 记上下文凭证 / 两次原子落盘才推进游标并发起下一轮同步——等
    // 待确认信号出现，不与落盘竞争。
    const batch = booted.platform.batches.find(entry => entry.messageIds.includes('msg_1'))
    assert.ok(batch !== undefined, 'the message was delivered in a batch')
    await waitFor(() => booted.platform.requests.some(request => request.path === '/ilink/bot/getupdates'
      && request.body?.get_updates_buf === batch.cursor), 'a later sync carries the cursor of the batch that delivered the message')

    // 回复经适配器发送：referrer 带回 context_token，payload 落到 sendmessage。
    const target: Target = { chat: { id: 'user:user_u1', type: 'direct' }, referrer }
    const part = await booted.bot.sendPayload({ kind: 'text', text: '你好，我是助手' }, target, {
      index: 0, options: {}, previous: [],
    })
    assert.match(part.id, /^yootun-weixin-/u)
    assert.equal(part.kind, 'text')
    await waitFor(() => booted.platform.sends.length === 1, 'the reply reached the platform')
    const send = booted.platform.sends[0]
    assert.ok(send !== undefined)
    assert.equal(send.toUserId, 'user_u1')
    assert.equal(send.clientId, part.id)
    assert.deepEqual(send.itemList, [{ type: 1, text_item: { text: '你好，我是助手' } }])
    assert.equal(send.contextToken, 'ctx-token-1')
    assert.equal(part.referrer !== undefined && (part.referrer as WeixinReferrer).contextToken, 'ctx-token-1')

    // stop()：中止在途长轮询、发出 notifystop、bot 落回 OFFLINE。
    await booted.bot.stop()
    await waitFor(() => booted.platform.notices.notifyStop === 1, 'notifyStop sent')
    assert.equal(booted.bot.status, Status.OFFLINE)
    const stop = requestOf(booted.platform, '/ilink/bot/msg/notifystop')
    assert.ok(stop !== undefined)
    assert.equal(stop.headers.authorization, 'Bearer token-1')
    assert.deepEqual(stop.body?.base_info, { channel_version: '2.4.6', bot_agent: 'DeepSeekHarness/1.1.0' })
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
    // 等到携带该消息的批次被返回、且其后的下一次同步已发出（批处理走完、游标
    // 推进），再断言该消息从未进入宿主。
    await waitFor(() => booted.platform.batches.some(entry => entry.messageIds.includes('msg_self')),
      'the batch carrying the bot-owned message')
    const batch = booted.platform.batches.find(entry => entry.messageIds.includes('msg_self'))
    assert.ok(batch !== undefined)
    await waitFor(() => booted.platform.requests.some(request => request.path === '/ilink/bot/getupdates'
      && request.body?.get_updates_buf === batch.cursor), 'the sync after the bot-owned batch')
    assert.equal(received.length, 0, 'the bot-owned message never reaches the host')
    assert.equal(booted.bot.status, Status.ONLINE)
  } finally {
    await shutdown(booted)
  }
})

test('a sender outside the admission gate is dropped before the host and counted', async () => {
  const booted = await boot()
  const received: Session[] = []
  booted.ctx.on('message', (session: Session) => { received.push(session) })
  try {
    await waitFor(() => booted.bot.status === Status.ONLINE, 'bot online')
    // 非绑定人（ownerId 是 user_u1）也不在 allowFrom：解码前丢弃、计数可观测。
    booted.platform.push(textMessage({ message_id: 'msg_stranger', from_user_id: 'user_stranger' }))
    await waitFor(() => booted.platform.batches.some(entry => entry.messageIds.includes('msg_stranger')),
      'the batch carrying the stranger message')
    const batch = booted.platform.batches.find(entry => entry.messageIds.includes('msg_stranger'))
    assert.ok(batch !== undefined)
    await waitFor(() => booted.bot.ignoredSenders === 1, 'the ignored-sender counter')
    await waitFor(() => booted.platform.requests.some(request => request.path === '/ilink/bot/getupdates'
      && request.body?.get_updates_buf === batch.cursor), 'the sync after the stranger batch')
    assert.equal(received.length, 0, 'the stranger message never reaches the host')
  } finally {
    await shutdown(booted)
  }
})

test('a throwing login listener is contained by the loop, which keeps syncing and recovers online', async () => {
  const booted = await boot()
  const rejections: unknown[] = []
  const onRejection = (reason: unknown): void => { rejections.push(reason) }
  process.on('unhandledRejection', onRejection)
  try {
    await waitFor(() => booted.bot.status === Status.ONLINE, 'bot online')
    // 循环内的 status 变更（失败置 RECONNECT、恢复置 ONLINE）同步派发
    // login-* 事件；抛错的监听器不得终止循环——设计规格 5.4：状态变更处局部
    // 捕获并记 warn，循环照常继续。
    const removeListener = booted.ctx.on('login-updated', () => {
      throw new Error('listener boom')
    })
    // 一次传输失败让循环走到 RECONNECT 赋值（被收容），退避后重拉成功回到 ONLINE。
    booted.platform.failNext({ endpoint: 'getupdates', kind: 'network-error' })
    await waitFor(() => booted.bot.status === Status.RECONNECT, 'the loop set RECONNECT (listener exception contained)')
    await waitFor(() => booted.bot.status === Status.ONLINE, 'the loop recovered online')
    // 循环继续同步：之后 push 的消息照常进入宿主。
    booted.platform.push(textMessage({ message_id: 'msg_after_boom', item_list: [{ type: 1, text_item: { text: '还在吗' } }] }))
    const received: Session[] = []
    booted.ctx.on('message', (session: Session) => { received.push(session) })
    await waitFor(() => received.length === 1, 'the loop kept syncing after the contained crash')
    // 窗口内没有任何未处理拒绝。
    await new Promise(resolve => setTimeout(resolve, 200))
    assert.deepEqual(rejections, [])
    // 先撤监听器再走停止路径（stop / dispose 的 status 变更不再触发抛错）；
    // stop() 对仍在运行的循环发 notifystop，bot 落回 OFFLINE。
    removeListener()
    await booted.bot.stop()
    await waitFor(() => booted.platform.notices.notifyStop === 1, 'notifyStop sent')
    assert.equal(booted.bot.status, Status.OFFLINE)
  } finally {
    process.off('unhandledRejection', onRejection)
    await shutdown(booted)
  }
})
