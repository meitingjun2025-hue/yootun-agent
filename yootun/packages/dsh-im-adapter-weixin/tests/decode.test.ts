/**
 * decode 用例（设计规格 5.6，媒体项除外）：5.6 表每行至少一例——文本、语音转
 * 写、引用（预览取 `text_item.text`，没有则 `ref.title`）、图片 / 文件 / 视频
 * 项的占位（媒体登记随工单 M2）、未知类型占位、空消息占位、缺 id 与缺发送者
 * 丢弃、`client_id` 回退、时间戳回退（id 高位解码，越界弃用）、`referrer` 构
 * 造。消息样本住 `tests/fixtures/messages/*.json`，解码投影的 goldens 住
 * `tests/goldens/decode/*.json`（`IM_GOLDENS=update` 重录）。运行：
 * `pnpm --filter @yootun/cordis-plugin-im-adapter-weixin test`。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import Http from '@deepseek-ai/cordis-plugin-http'
import { Satori } from '@deepseek-ai/cordis-plugin-im-core'
import { h } from '@deepseek-ai/satori-element'
import WeixinBot from '../src/index.ts'
import { Config, WEIXIN_DEFAULT_BASE_URL, type WeixinConfig } from '../src/config.ts'
import { FakeWeixinPlatform } from './support/fake-weixin-platform.ts'
import { expectGolden } from '@deepseek-ai/cordis-plugin-im-core/testing'

/** The fixtures directory of this package. */
const fixturesDir = fileURLToPath(new URL('./fixtures/messages', import.meta.url))

/** One wire message loaded from `tests/fixtures/messages/<name>.json`. */
function messageOf(name: string): Record<string, unknown> {
  return JSON.parse(readFileSync(`${fixturesDir}/${name}.json`, 'utf8')) as Record<string, unknown>
}

/** The adapter configuration the decode cases mount with (decode never connects; the state stays in memory). */
function testConfig(): WeixinConfig {
  return Config({
    botId: 'ilink_bot_decode',
    token: 'token-1',
    baseUrl: WEIXIN_DEFAULT_BASE_URL,
    ownerId: 'user_u1',
  })
}

interface Mounted {
  bot: WeixinBot
  dispose(): Promise<void>
}

/**
 * Mount one bot on a real composition with the fake platform behind the
 * transport, so the auto-started long poll never reaches the network.
 * @returns the bot and its disposer.
 */
async function mount(): Promise<Mounted> {
  const ctx = new Context()
  await ctx.plugin(Http)
  await ctx.plugin(Satori)
  new FakeWeixinPlatform().install(ctx)
  await ctx.plugin(WeixinBot, testConfig())
  const bot = ctx.bots.find((candidate): candidate is WeixinBot => candidate instanceof WeixinBot)
  if (bot === undefined) throw new Error('the weixin bot did not mount')
  return { bot, dispose: () => ctx.fiber.dispose() }
}

/** The projection of one decoded session the goldens store. */
function projectionOf(sessions: Awaited<ReturnType<WeixinBot['decodeEvent']>>): unknown {
  if (sessions.length === 0) return { sessions: 0 }
  const message = sessions[0]?.event.message
  return {
    sessions: sessions.length,
    id: message?.id,
    chat: message?.chat,
    sender: message?.sender,
    content: JSON.stringify(message?.content),
    quote: message?.quote === undefined ? undefined : { id: message.quote.id, content: JSON.stringify(message.quote.content) },
    time: message?.time,
    referrer: message?.referrer,
  }
}

/** The decode-and-project helper one golden case runs. */
async function decode(bot: WeixinBot, name: string, now: number): Promise<unknown> {
  return projectionOf(await bot.decodeEvent(messageOf(name), now))
}

const NOW = 1_765_000_050_000

test('every fixture records a decode golden', async () => {
  const mounted = await mount()
  try {
    const cases: [string, string][] = [
      ['text', 'text'],
      ['voice', 'voice'],
      ['quote', 'quote'],
      ['quote-title-only', 'quote-title-only'],
      ['image', 'image'],
      ['file', 'file'],
      ['video', 'video'],
      ['unknown-type', 'unknown-type'],
      ['empty-items', 'empty-items'],
      ['blank-text', 'blank-text'],
      ['id-timestamp', 'id-timestamp'],
      ['client-id-fallback', 'client-id-fallback'],
    ]
    for (const [name, golden] of cases) {
      expectGolden(golden, await decode(mounted.bot, name, NOW), { dir: 'tests/goldens/decode' })
    }
    // 丢弃类样本不产 golden：解码结果为空数组（投影 sessions: 0）。
    assert.deepEqual(await decode(mounted.bot, 'missing-id', NOW), { sessions: 0 })
    assert.deepEqual(await decode(mounted.bot, 'missing-sender', NOW), { sessions: 0 })
  } finally {
    await mounted.dispose()
  }
})

test('a text message decodes its items in order with the context token on the referrer', async () => {
  const mounted = await mount()
  try {
    const [session] = await mounted.bot.decodeEvent(messageOf('text'), NOW)
    const message = session?.event.message
    assert.ok(message !== undefined)
    assert.equal(message.id, 'msg_text_1')
    assert.deepEqual(message.chat, { id: 'user:user_u1', type: 'direct' })
    assert.equal(message.time, 1_765_000_000_000)
    assert.match(JSON.stringify(message.content), /你好，助手/u)
    assert.match(JSON.stringify(message.content), /第二段文本/u)
    assert.deepEqual(message.referrer, {
      v: 1, kind: 'message', messageId: 'msg_text_1', userId: 'user_u1', contextToken: 'ctx-text',
    })
  } finally {
    await mounted.dispose()
  }
})

test('a voice transcript carries the 语音 prefix and a quote carries the platform preview', async () => {
  const mounted = await mount()
  try {
    const [voice] = await mounted.bot.decodeEvent(messageOf('voice'), NOW)
    const voiceMessage = voice?.event.message
    assert.ok(voiceMessage !== undefined)
    assert.match(JSON.stringify(voiceMessage.content), /\[语音\] 帮我看一下明天的日程/u)
    const [quoted] = await mounted.bot.decodeEvent(messageOf('quote'), NOW)
    const quotedMessage = quoted?.event.message
    assert.ok(quotedMessage !== undefined)
    const quote = quotedMessage.quote
    assert.ok(quote !== undefined)
    assert.equal(quote.id, 'msg_orig_1')
    assert.match(JSON.stringify(quote.content), /方案 A：先发预览/u)
    // 预览缺失时取 ref.title。
    const [titleOnly] = await mounted.bot.decodeEvent(messageOf('quote-title-only'), NOW)
    const titleOnlyMessage = titleOnly?.event.message
    assert.ok(titleOnlyMessage !== undefined)
    const titleQuote = titleOnlyMessage.quote
    assert.ok(titleQuote !== undefined)
    assert.equal(titleQuote.id, '')
    assert.match(JSON.stringify(titleQuote.content), /只有标题的引用/u)
  } finally {
    await mounted.dispose()
  }
})

test('media items render the placeholder text in this build stage and an empty message is never blank', async () => {
  const mounted = await mount()
  try {
    for (const [name, type] of [['image', 2], ['file', 4], ['video', 5]] as const) {
      const [session] = await mounted.bot.decodeEvent(messageOf(name), NOW)
      const message = session?.event.message
      assert.ok(message !== undefined, name)
      assert.match(JSON.stringify(message.content), new RegExp(`\\[不支持的消息类型 ${type}\\]`, 'u'), name)
    }
    const [unknown] = await mounted.bot.decodeEvent(messageOf('unknown-type'), NOW)
    const unknownMessage = unknown?.event.message
    assert.ok(unknownMessage !== undefined)
    assert.match(JSON.stringify(unknownMessage.content), /\[不支持的消息类型 99\]/u)
    for (const name of ['empty-items', 'blank-text']) {
      const [session] = await mounted.bot.decodeEvent(messageOf(name), NOW)
      const message = session?.event.message
      assert.ok(message !== undefined, name)
      assert.match(JSON.stringify(message.content), /\[空消息\]/u, name)
    }
  } finally {
    await mounted.dispose()
  }
})

test('the timestamp falls back to the id high bits and refuses values outside the window', async () => {
  const mounted = await mount()
  try {
    // 16 位数字 id 高位解码：70368744177664 >> 22 = 16777216（1970 年）→ 越界弃用 → now。
    const [outOfWindow] = await mounted.bot.decodeEvent(messageOf('id-timestamp'), NOW)
    const outOfWindowMessage = outOfWindow?.event.message
    assert.ok(outOfWindowMessage !== undefined)
    assert.equal(outOfWindowMessage.time, NOW)
    // 一个落在窗口外的 id：70368744177663000 >> 22 在窗口之外 → now。
    const inWindow = await mounted.bot.decodeEvent({
      from_user_id: 'user_u1',
      message_type: 1,
      item_list: [{ type: 1, text_item: { text: '窗口内' } }],
      message_id: '72736198694559232',
      seq: '120',
    }, NOW)
    const inWindowMessage = inWindow[0]?.event.message
    assert.ok(inWindowMessage !== undefined)
    // 72736198694559232 >> 22 = 17340000000 ms = 1970-07-20 → 不在 [2020-01-01, now + 24h] → 弃用 → now。
    assert.equal(inWindowMessage.time, NOW)
    // 真正落在窗口内的 id（2026-12-01 附近）：id = (ms << 22)，ms 取 1_764_500_000_000。
    const ms = 1_764_500_000_000
    const id = (BigInt(ms) << 22n).toString()
    const [inWindowReal] = await mounted.bot.decodeEvent({
      from_user_id: 'user_u1',
      message_type: 1,
      item_list: [{ type: 1, text_item: { text: '真实窗口内' } }],
      message_id: id,
      seq: '121',
    }, NOW)
    const inWindowRealMessage = inWindowReal?.event.message
    assert.ok(inWindowRealMessage !== undefined)
    assert.equal(inWindowRealMessage.time, ms)
    // 非 16–20 位数字 id 不解码。
    const [shortId] = await mounted.bot.decodeEvent({
      from_user_id: 'user_u1',
      message_type: 1,
      item_list: [{ type: 1, text_item: { text: '短 id' } }],
      message_id: 'msg_short',
      seq: '122',
    }, NOW)
    const shortIdMessage = shortId?.event.message
    assert.ok(shortIdMessage !== undefined)
    assert.equal(shortIdMessage.time, NOW)
  } finally {
    await mounted.dispose()
  }
})

test('a message without message_id falls back to client_id', async () => {
  const mounted = await mount()
  try {
    const [session] = await mounted.bot.decodeEvent(messageOf('client-id-fallback'), NOW)
    const message = session?.event.message
    assert.ok(message !== undefined)
    assert.equal(message.id, 'client_fallback_1')
    assert.deepEqual((message.referrer as { messageId: string }).messageId, 'client_fallback_1')
  } finally {
    await mounted.dispose()
  }
})

test('decode never emits an empty content element', async () => {
  const mounted = await mount()
  try {
    const [session] = await mounted.bot.decodeEvent(messageOf('empty-items'), NOW)
    const message = session?.event.message
    assert.ok(message !== undefined)
    const content = message.content
    assert.ok(Array.isArray(content.children) && content.children.length > 0)
    // 占位文本是一个 text 元素。
    assert.deepEqual(content.children[0], h.text('[空消息]'))
  } finally {
    await mounted.dispose()
  }
})
