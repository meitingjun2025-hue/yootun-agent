/**
 * prepare 用例（设计规格 5.9/5.11）：大小校验（平台常量）、三步上传帧序列
 * （init / chunk 512KB / finish，`media_id` 与 3 天有效期）、媒体解密（含 32
 * 字节块 PKCS#7 填充）、内部路由解密交付与 TTL 过期 404。
 * 运行：`pnpm --filter @yootun/cordis-plugin-im-adapter-wecom test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import Http from '@deepseek-ai/cordis-plugin-http'
import { PlatformError, ResourceRef, Satori, Status, type PrepareContext } from '@deepseek-ai/cordis-plugin-im-core'
import WecomBot from '../src/index.ts'
import { Config, type WecomConfig } from '../src/config.ts'
import {
  decryptWecomMedia, serveMediaResource, sizeLimitOf, uploadTypeOf,
  WECOM_CHUNK_BYTES, WECOM_IMAGE_LIMIT, WECOM_MEDIA_LIFETIME_MS, WECOM_VIDEO_LIMIT, WECOM_VOICE_LIMIT,
} from '../src/prepare.ts'
import { encryptWecomMedia } from './support/wecom-crypto.ts'
import { FakeWecomPlatform } from './support/fake-wecom-platform.ts'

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
      displacedBackoffMs: 60_000, maxFrameBytes: 1024 * 1024, maxPendingEvents: 64, maxQueueBytes: 8 * 1024 * 1024,
      maxIntakeRetries: 5,
    },
  }
}

async function boot(): Promise<{ ctx: Context; bot: WecomBot; platform: FakeWecomPlatform }> {
  const platform = new FakeWecomPlatform()
  const ctx = new Context()
  await ctx.plugin(Http)
  await ctx.plugin(Satori)
  ctx.on('http/websocket', () => platform)
  ctx.on('http/fetch', async (url: URL) => platform.respondFetch(url.href))
  await ctx.plugin(WecomBot, Config(testConfig()))
  const bot = ctx.bots.find((candidate): candidate is WecomBot => candidate instanceof WecomBot)
  if (bot === undefined) throw new Error('the wecom bot did not mount')
  setTimeout(() => platform.open(), 5)
  const deadline = Date.now() + 5000
  while (bot.status !== Status.ONLINE && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(bot.status, Status.ONLINE)
  return { ctx, bot, platform }
}

/** A PrepareContext whose fetch answers `bytes` (the prepare stage under test never reads a real source). */
function prepareContext(bytes: Uint8Array, target: PrepareContext['target']): PrepareContext {
  return {
    target,
    signal: new AbortController().signal,
    fetch: async () => ({ data: bytes, mime: 'application/octet-stream' }),
    cache: {
      get: () => undefined,
      set: () => {},
    },
  }
}

const ref = (kind: ResourceRef['kind'], src = 'https://example.com/a', name?: string): ResourceRef =>
  new ResourceRef(kind, src, name ? { name } : {})
const target = { chat: { id: 'group:wrChat1', type: 'group' } } as const

test('upload types and size bounds follow the platform constants', () => {
  assert.equal(uploadTypeOf('image'), 'image')
  assert.equal(uploadTypeOf('audio'), 'voice')
  assert.equal(uploadTypeOf('video'), 'video')
  assert.equal(uploadTypeOf('file'), 'file')
  assert.deepEqual(sizeLimitOf('image'), { min: 5, max: WECOM_IMAGE_LIMIT })
  assert.deepEqual(sizeLimitOf('voice'), { min: 5, max: WECOM_VOICE_LIMIT })
  assert.deepEqual(sizeLimitOf('video'), { min: 5, max: WECOM_VIDEO_LIMIT })
  assert.deepEqual(sizeLimitOf('file'), { min: 5, max: 20 * 1024 * 1024 })
})

test('uploads past the type limit are refused as limit before any frame', async () => {
  const { ctx, bot, platform } = await boot()
  try {
    await assert.rejects(
      () => bot.upload(ref('image', 'https://example.com/big.png'), 'aibot_demo', prepareContext(new Uint8Array(WECOM_IMAGE_LIMIT + 1), target)),
      (error: unknown) => PlatformError.is(error) && error.kind === 'limit',
    )
    await assert.rejects(
      () => bot.upload(ref('video', 'https://example.com/big.mp4'), 'aibot_demo', prepareContext(new Uint8Array(WECOM_VIDEO_LIMIT + 1), target)),
      (error: unknown) => PlatformError.is(error) && error.kind === 'limit',
    )
    await assert.rejects(
      () => bot.upload(ref('file', 'https://example.com/tiny.bin'), 'aibot_demo', prepareContext(new Uint8Array(3), target)),
      (error: unknown) => PlatformError.is(error) && error.kind === 'invalid',
    )
    assert.equal(platform.commands.filter(command => command.cmd.startsWith('aibot_upload')).length, 0,
      'no upload frame left the bot')
  } finally {
    await ctx.fiber.dispose()
  }
})

test('a three-step upload sends init, 512KB chunks and finish, and reports media_id with the 3-day expiry', async () => {
  const { ctx, bot, platform } = await boot()
  try {
    const bytes = new Uint8Array(WECOM_CHUNK_BYTES + 1024)
    const before = Date.now()
    const resolved = await bot.upload(ref('image', 'https://example.com/a.png', 'a.png'), 'aibot_demo', prepareContext(bytes, target))
    const init = platform.sent('aibot_upload_media_init')
    assert.equal(init.length, 1)
    assert.deepEqual(init[0]!.body, {
      type: 'image',
      filename: 'a.png',
      total_size: bytes.byteLength,
      total_chunks: 2,
      md5: (await import('node:crypto')).createHash('md5').update(bytes).digest('hex'),
    })
    const chunks = platform.sent('aibot_upload_media_chunk')
    assert.equal(chunks.length, 2)
    assert.deepEqual(chunks.map(entry => (entry.body as { chunk_index: number }).chunk_index), [0, 1])
    const firstChunk = Buffer.from((chunks[0]!.body as { base64_data: string }).base64_data, 'base64')
    assert.equal(firstChunk.byteLength, WECOM_CHUNK_BYTES)
    const finish = platform.sent('aibot_upload_media_finish')
    assert.equal(finish.length, 1)
    assert.ok(typeof resolved.key === 'string' && resolved.key.length > 0, 'the media_id is the resolved key')
    assert.ok((resolved.expiresAt ?? 0) >= before + WECOM_MEDIA_LIFETIME_MS - 5)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('a failed finish answer carries the platform errcode', async () => {
  const { ctx, bot, platform } = await boot()
  try {
    platform.setRespondError('aibot_upload_media_finish', 84611, 'upload session expired')
    await assert.rejects(
      () => bot.upload(ref('file', 'https://example.com/a.pdf', 'a.pdf'), 'aibot_demo', prepareContext(new Uint8Array(64), target)),
      (error: unknown) => PlatformError.is(error) && error.code === 84611,
    )
  } finally {
    await ctx.fiber.dispose()
  }
})

test('media decryption handles the 32-byte PKCS#7 padding the platform pads to', () => {
  const aeskey = Buffer.alloc(44, 7)
  for (const size of [0, 1, 31, 32, 33, 64, 1000]) {
    const plaintext = Buffer.alloc(size, 0xab)
    const ciphertext = encryptWecomMedia(plaintext, aeskey)
    assert.equal(ciphertext.byteLength % 32, 0, `size ${size} pads to a multiple of 32`)
    assert.deepEqual(decryptWecomMedia(ciphertext, aeskey.toString('base64')), plaintext)
  }
  // 短 aeskey 与坏填充都拒绝。
  assert.throws(() => decryptWecomMedia(encryptWecomMedia(Buffer.alloc(32, 1), aeskey), Buffer.alloc(8).toString('base64')))
  const corrupted = encryptWecomMedia(Buffer.alloc(32, 1), aeskey)
  corrupted[corrupted.length - 1] = 200
  assert.throws(() => decryptWecomMedia(corrupted, aeskey.toString('base64')))
})

test('the internal route serves decrypted bytes and answers 404 past the TTL', async () => {
  const { ctx, bot, platform } = await boot()
  try {
    const plaintext = Buffer.from('PNGDATA-image-bytes')
    const media = platform.media(plaintext)
    bot.media.register('msg_media', [{ url: media.url, aeskey: media.aeskey, name: 'shot.png', expiresAt: Date.now() + 60_000 }])
    const ok = await serveMediaResource(bot, 'msg_media', 0)
    assert.equal(ok.status, 200)
    assert.equal(ok.headers.get('content-type'), 'image/png')
    assert.deepEqual(Buffer.from(await ok.arrayBuffer()), plaintext)

    // 索引越界 / 未知消息 / 过期一律 404。
    assert.equal((await serveMediaResource(bot, 'msg_media', 1)).status, 404)
    assert.equal((await serveMediaResource(bot, 'msg_other', 0)).status, 404)
    bot.media.register('msg_expired', [{ url: media.url, aeskey: media.aeskey, name: 'old.png', expiresAt: Date.now() - 1 }])
    assert.equal((await serveMediaResource(bot, 'msg_expired', 0)).status, 404)
  } finally {
    await ctx.fiber.dispose()
  }
})
