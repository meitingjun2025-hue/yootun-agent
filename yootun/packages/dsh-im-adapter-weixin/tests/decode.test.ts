/**
 * decode 用例（设计规格 5.6）：5.6 表每行至少一例——文本、语音转写、引用（预
 * 览取 `text_item.text`，没有则 `ref.title`）、图片 / 文件 / 视频项（三种密钥
 * 编码各一例，登记到 bot 的媒体表并以 `satori:` 内部 URL 进正文）、密钥或地
 * 址解析失败的占位（`[媒体解密失败]`，不中断整条消息）、未知类型占位、空消息
 * 占位、缺 id 与缺发送者丢弃、`client_id` 回退、时间戳回退（id 高位解码，越
 * 界弃用）、`referrer` 构造。消息样本住 `tests/fixtures/messages/*.json`，解
 * 码投影的 goldens 住 `tests/goldens/decode/*.json`（`IM_GOLDENS=update` 重
 * 录）。运行：`pnpm --filter @yootun/cordis-plugin-im-adapter-weixin test`。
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
import { Config, WEIXIN_CDN_BASE_URL, WEIXIN_DEFAULT_BASE_URL, type WeixinConfig } from '../src/config.ts'
import { FakeWeixinPlatform } from './support/fake-weixin-platform.ts'
import { encryptAesEcb } from './support/weixin-crypto.ts'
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
  ctx: Context
  platform: FakeWeixinPlatform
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
  const platform = new FakeWeixinPlatform()
  platform.install(ctx)
  await ctx.plugin(WeixinBot, testConfig())
  const bot = ctx.bots.find((candidate): candidate is WeixinBot => candidate instanceof WeixinBot)
  if (bot === undefined) throw new Error('the weixin bot did not mount')
  // 订阅成功后 poll.ts 才设置 selfId；解码用例直接调用 decodeEvent，按同一事实补齐，
  // 媒体内部 URL 的 satori: 前缀因此确定。
  bot.selfId = 'ilink_bot_decode'
  return { bot, ctx, platform, dispose: () => ctx.fiber.dispose() }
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
      ['media-bad-key', 'media-bad-key'],
      ['media-bad-url', 'media-bad-url'],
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

test('media items render internal URLs, register their assets, and an empty message is never blank', async () => {
  const mounted = await mount()
  try {
    // 图片（aeskey 32 位 hex）：img 元素 + 登记。
    const [image] = await mounted.bot.decodeEvent(messageOf('image'), NOW)
    const imageMessage = image?.event.message
    assert.ok(imageMessage !== undefined)
    const img = imageMessage.content.children.find(child => child.type === 'img')
    assert.ok(img !== undefined, 'the image item renders an img element')
    assert.equal(img.attrs.src, 'satori:weixin/ilink_bot_decode/messages/msg_image_1/resources/0')
    const imageAsset = mounted.bot.media.assetsOf('msg_image_1')[0]
    assert.ok(imageAsset !== undefined)
    assert.equal(imageAsset.kind, 'image')
    assert.deepEqual(imageAsset.aesKey, Buffer.from('a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6', 'hex'))
    assert.equal(imageAsset.downloadUrl, 'https://novac2c.cdn.weixin.qq.com/c2c/download?encrypted_query_param=q-image')
    assert.equal(imageAsset.expiresAt, NOW + mounted.bot.config.media.inboundTtlMs)
    // 文件（media.aes_key base64 解出 16 字节）：file 元素带平台名 + 登记。
    const [file] = await mounted.bot.decodeEvent(messageOf('file'), NOW)
    const fileMessage = file?.event.message
    assert.ok(fileMessage !== undefined)
    const fileEl = fileMessage.content.children.find(child => child.type === 'file')
    assert.ok(fileEl !== undefined, 'the file item renders a file element')
    assert.equal(fileEl.attrs.name, 'report.pdf')
    const fileAsset = mounted.bot.media.assetsOf('msg_file_1')[0]
    assert.ok(fileAsset !== undefined)
    assert.deepEqual(fileAsset.aesKey, Buffer.from('0123456789abcdef', 'utf8'))
    assert.equal(fileAsset.name, 'report.pdf')
    // 视频（media.aes_key base64 解出 32 字节 hex 的 ascii）：video 元素 + 登记。
    const [video] = await mounted.bot.decodeEvent(messageOf('video'), NOW)
    const videoMessage = video?.event.message
    assert.ok(videoMessage !== undefined)
    const videoEl = videoMessage.content.children.find(child => child.type === 'video')
    assert.ok(videoEl !== undefined, 'the video item renders a video element')
    const videoAsset = mounted.bot.media.assetsOf('msg_video_1')[0]
    assert.ok(videoAsset !== undefined)
    assert.deepEqual(videoAsset.aesKey, Buffer.from('0123456789abcdef0123456789abcdef', 'hex'))
    // 密钥或地址解析失败：该媒体项替换为占位文本，不登记、不中断整条消息。
    for (const name of ['media-bad-key', 'media-bad-url']) {
      const [session] = await mounted.bot.decodeEvent(messageOf(name), NOW)
      const message = session?.event.message
      assert.ok(message !== undefined, name)
      assert.match(JSON.stringify(message.content), /\[媒体解密失败\]/u, name)
    }
    assert.equal(mounted.bot.media.assetsOf('msg_bad_key').length, 0, 'a failed key registers nothing')
    assert.equal(mounted.bot.media.assetsOf('msg_bad_url').length, 0, 'an untrusted address registers nothing')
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

test('media indexes count media items in order and a re-decode replaces the registration', async () => {
  const mounted = await mount()
  try {
    // 同一条消息里图片与文件按出现顺序占 0、1 号登记；文本项不占号。
    const [mixed] = await mounted.bot.decodeEvent({
      message_id: 'msg_mixed_media',
      from_user_id: 'user_u1',
      message_type: 1,
      item_list: [
        { type: 1, text_item: { text: '看这两份' } },
        { type: 2, image_item: { media: { 'encrypt_query_param': 'q1' }, 'aeskey': 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6', mid_size: 16 } },
        { type: 4, file_item: { file_name: 'a.pdf', len: '8', media: { 'encrypt_query_param': 'q2', 'aes_key': 'MDEyMzQ1Njc4OWFiY2RlZg==' } } },
      ],
      seq: '200',
    }, NOW)
    const mixedMessage = mixed?.event.message
    assert.ok(mixedMessage !== undefined)
    assert.deepEqual(mixedMessage.content.children.map(child => child.type), ['text', 'img', 'file'])
    const img = mixedMessage.content.children[1] as { type: string; attrs: { src: string } }
    const fileEl = mixedMessage.content.children[2] as { type: string; attrs: { src: string } }
    assert.equal(img.attrs.src, 'satori:weixin/ilink_bot_decode/messages/msg_mixed_media/resources/0')
    assert.equal(fileEl.attrs.src, 'satori:weixin/ilink_bot_decode/messages/msg_mixed_media/resources/1')
    const assets = mounted.bot.media.assetsOf('msg_mixed_media')
    assert.equal(assets[0]?.kind, 'image')
    assert.equal(assets[1]?.kind, 'file')
    // 重放同一条消息：登记整体替换（不叠加）。
    await mounted.bot.decodeEvent({
      message_id: 'msg_mixed_media',
      from_user_id: 'user_u1',
      message_type: 1,
      item_list: [
        { type: 2, image_item: { media: { 'encrypt_query_param': 'q-only' }, 'aeskey': 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6', mid_size: 16 } },
      ],
      seq: '201',
    }, NOW)
    const replaced = mounted.bot.media.assetsOf('msg_mixed_media')
    assert.equal(replaced.length, 1)
    assert.equal(replaced[0]?.downloadUrl.endsWith('q-only'), true)
    // 未知类型占位不受媒体编号影响。
    const [unknown] = await mounted.bot.decodeEvent(messageOf('unknown-type'), NOW)
    const unknownMessage = unknown?.event.message
    assert.ok(unknownMessage !== undefined)
    assert.match(JSON.stringify(unknownMessage.content), /\[不支持的消息类型 99\]/u)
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

test('an inbound image whose message id contains @ is served through the internal route', async () => {
  const mounted = await mount()
  try {
    // 登记的有效期以解码时刻起算，而内部路由取用真实时钟：解码时刻取当前时间。
    const now = Date.now()
    // 真机形态：message_id 含 @；media 同时带 encrypt_query_param、aes_key 与 full_url（full_url
    // 除 encrypted_query_param 外还带 taskid）；image_item 带 aeskey 与缩略图尺寸。
    const msgid = '1234567890123456789@weclaw_19_1796530567'
    const aeskey = '5f1c9e7a3b2d4e6f8a0b1c2d3e4f5061'
    const key = Buffer.from(aeskey, 'hex')
    const plaintext = Buffer.from('REALFORM-image-bytes')
    const fullUrl = 'https://novac2c.cdn.weixin.qq.com/c2c/download?encrypted_query_param=q-real-full&taskid=t-19'
    mounted.platform.serveDownload(encryptAesEcb(plaintext, key), 'q-real-full')
    const [session] = await mounted.bot.decodeEvent({
      message_id: msgid,
      from_user_id: 'user_u1',
      message_type: 1,
      item_list: [{
        type: 2,
        image_item: {
          media: {
            encrypt_query_param: 'q-self-assembled',
            aes_key: Buffer.from(aeskey, 'utf8').toString('base64'),
            full_url: fullUrl,
          },
          aeskey,
          mid_size: 32,
          thumb_size: 1152,
          thumb_height: 210,
          thumb_width: 118,
          hd_size: 0,
        },
      }],
      context_token: 'ctx-real-form',
      create_time_ms: 1_765_000_000_010,
      seq: '210',
    }, now)
    const img = session?.event.message?.content.children.find(child => child.type === 'img')
    assert.ok(img !== undefined, 'the image item renders an img element')
    // 内部 URL 对消息 id 做百分号编码。
    assert.equal(img.attrs.src, `satori:weixin/ilink_bot_decode/messages/${encodeURIComponent(msgid)}/resources/0`)
    // 登记以解码后的消息 id 为键，下载地址用平台给的 full_url（带 taskid），密钥取 image_item.aeskey。
    const asset = mounted.bot.media.assetsOf(msgid)[0]
    assert.ok(asset !== undefined)
    assert.equal(asset.downloadUrl, fullUrl)
    assert.deepEqual(asset.aesKey, key)
    // 经内核内部路由取回：路径段带 %40，适配器解码后查到登记并下载解密。
    const response = await mounted.ctx.satori.handleInternalRoute(new Request(img.attrs.src as string))
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-type'), 'image/png')
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), plaintext)
    // 登记表里没有以未解码的 id 为键的条目：解码是查到的唯一原因。
    assert.equal(mounted.bot.media.assetsOf(encodeURIComponent(msgid)).length, 0)
  } finally {
    await mounted.dispose()
  }
})

test('the inbound download address prefers a trusted full_url and falls back to the self-assembled one', async () => {
  const mounted = await mount()
  try {
    const item = (media: Record<string, unknown>): Record<string, unknown> =>
      ({ type: 4, file_item: { file_name: 'a.pdf', len: '8', media: { aes_key: 'MDEyMzQ1Njc4OWFiY2RlZg==', ...media } } })
    const downloadUrlOf = async (media: Record<string, unknown>, msgid: string): Promise<string | undefined> => {
      await mounted.bot.decodeEvent({
        message_id: msgid, from_user_id: 'user_u1', message_type: 1, item_list: [item(media)], seq: '211',
      }, NOW)
      return mounted.bot.media.assetsOf(msgid)[0]?.downloadUrl
    }
    const assembled = `${WEIXIN_CDN_BASE_URL}/download?encrypted_query_param=q-fallback`
    // full_url 与 encrypt_query_param 同时存在：用 full_url（含 taskid）。
    const full = 'https://novac2c.cdn.weixin.qq.com/c2c/download?encrypted_query_param=q-full&taskid=t-1'
    assert.equal(await downloadUrlOf({ encrypt_query_param: 'q-fallback', full_url: full }, 'msg_pref_full'), full)
    // full_url 不在 CDN 主机：忽略它，用 encrypt_query_param 自拼固定 CDN 地址。
    assert.equal(await downloadUrlOf(
      { encrypt_query_param: 'q-fallback', full_url: 'https://evil.example.com/c2c/download?x=1' }, 'msg_pref_evil'), assembled)
    // 没有 full_url：自拼。
    assert.equal(await downloadUrlOf({ encrypt_query_param: 'q-fallback' }, 'msg_pref_none'), assembled)
    // 两者都没有：占位、不登记。
    const [session] = await mounted.bot.decodeEvent({
      message_id: 'msg_pref_missing', from_user_id: 'user_u1', message_type: 1, item_list: [item({})], seq: '212',
    }, NOW)
    assert.match(JSON.stringify(session?.event.message?.content), /\[媒体解密失败\]/u)
    assert.equal(mounted.bot.media.assetsOf('msg_pref_missing').length, 0)
  } finally {
    await mounted.dispose()
  }
})
