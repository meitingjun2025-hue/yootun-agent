/**
 * 媒体准备用例（设计规格 5.9 / 4.5）：大小校验（`media.maxUploadBytes` 上限，
 * `published: 'no'`）；三步上传请求序列（`getuploadurl` 请求体逐字段、分片密
 * 文长度与 `content-length` 等于 AES 填充后大小、`x-encrypted-param` 的传递、
 * 消息体里的 `media` 字段与上传响应一致、CDN 密文经真实解密还原）；加密生成
 * 器的分片形状（64 KiB 分片、`cipher.final()` 收尾）；`upload_param` 形态自拼
 * 地址；上传地址校验拒绝（非 CDN host、带端口、带凭据）；入站解密（三种密钥
 * 编码）与内部路由交付（content-type、TTL 过期 404、越界 index 404）；下载
 * host 校验；超过 `maxInboundBytes` 中止（404 而非挂起）；上传空闲超时与有限
 * 重试。运行：`pnpm --filter @yootun/cordis-plugin-im-adapter-weixin test`。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import Http from '@deepseek-ai/cordis-plugin-http'
import {
  PlatformError, ResourceRef, Satori, Status, type PrepareContext, type Target,
} from '@deepseek-ai/cordis-plugin-im-core'
import WeixinBot from '../src/index.ts'
import { aesEcbPaddedSize, Config, WEIXIN_CDN_BASE_URL, WEIXIN_DEFAULT_BASE_URL, WEIXIN_UPLOAD_CHUNK_BYTES, type WeixinConfig } from '../src/config.ts'
import { WeixinApiError } from '../src/errors.ts'
import { decryptWeixinMedia, mediaObjectOf, serveMediaResource, type WeixinMediaAsset } from '../src/prepare.ts'
import { encryptWeixinUploadChunks } from '../src/api.ts'
import { encryptAesEcb, randomAesKey } from './support/weixin-crypto.ts'
import { FakeWeixinPlatform } from './support/fake-weixin-platform.ts'

/** Full adapter configuration with fast timings; the caller overrides the fields a scenario needs. */
function testConfig(overrides: Partial<WeixinConfig> = {}): WeixinConfig {
  const base: WeixinConfig = {
    botId: 'ilink_bot_media',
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
    media: {
      maxUploadBytes: 20 * 1024 * 1024, maxInboundBytes: 50 * 1024 * 1024,
      uploadIdleTimeoutMs: 60_000, uploadRetries: 3, inboundTtlMs: 1_800_000,
    },
    typing: { enabled: true, keepaliveMs: 5000, retryDelayMs: 60_000 },
    state: { seenLimit: 1000, contextLimit: 100 },
  }
  return Config({ ...base, ...overrides })
}

interface Booted {
  ctx: Context
  bot: WeixinBot
  platform: FakeWeixinPlatform
  root: string
}

/**
 * Boot a mounted (not connected) bot on the fake platform: the upload and the
 * internal route need no connection, and the auto-started poll rides the fake
 * transport.
 * @param overrides - the configuration fields a scenario overrides.
 * @returns the context, the bot, its platform and the temp state root.
 */
async function boot(overrides: Partial<WeixinConfig> = {}): Promise<Booted> {
  const platform = new FakeWeixinPlatform()
  const root = await mkdtemp(join(tmpdir(), 'yootun-weixin-prepare-'))
  const ctx = new Context()
  await ctx.plugin(Http)
  await ctx.plugin(Satori)
  platform.install(ctx)
  await ctx.plugin(WeixinBot, testConfig({ state: { dir: root, seenLimit: 1000, contextLimit: 100 }, ...overrides }))
  const bot = ctx.bots.find((candidate): candidate is WeixinBot => candidate instanceof WeixinBot)
  if (bot === undefined) throw new Error('the weixin bot did not mount')
  return { ctx, bot, platform, root }
}

/** Tear one boot down (the temp state root goes either way). */
async function shutdown(booted: Booted): Promise<void> {
  await booted.ctx.fiber.dispose()
  await rm(booted.root, { recursive: true, force: true })
}

/** A PrepareContext whose fetch answers `bytes` (the prepare stage under test never reads a real source). */
function prepareContext(bytes: Uint8Array, target: Target): PrepareContext {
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

const directTarget: Target = { chat: { id: 'user:user_u1', type: 'direct' } }

/** The registered assets of one message (the registry lives on the bot). */
function mediaAssetsOf(_bot: WeixinBot, msgid: string): unknown[] {
  return _bot.media.assetsOf(msgid)
}
const ref = (kind: ResourceRef['kind'], src = 'https://example.com/a.bin', name?: string): ResourceRef =>
  new ResourceRef(kind, src, name === undefined ? {} : { name })

test('uploads past the configured cap refuse as limit before any request', async () => {
  const booted = await boot({ media: { maxUploadBytes: 1024, maxInboundBytes: 1024, uploadIdleTimeoutMs: 60_000, uploadRetries: 3, inboundTtlMs: 60_000 } })
  try {
    await assert.rejects(
      () => booted.bot.upload(ref('image', 'https://example.com/big.png', 'big.png'), 'ilink_bot_media', prepareContext(new Uint8Array(1025), directTarget)),
      (error: unknown): boolean => PlatformError.is(error) && error.kind === 'limit' && error.published === 'no',
    )
    assert.equal(booted.platform.requests.filter(request => request.path === '/ilink/bot/getuploadurl').length, 0,
      'no upload address was requested')
    assert.equal(booted.platform.uploads.length, 0, 'no CDN request left the bot')
  } finally {
    await shutdown(booted)
  }
})

test('a three-step upload sends the full address body, the padded ciphertext and the media object', async () => {
  const booted = await boot()
  try {
    const bytes = new Uint8Array(WEIXIN_UPLOAD_CHUNK_BYTES + 700)
    for (let index = 0; index < bytes.byteLength; index += 1) bytes[index] = index % 251
    const before = Date.now()
    const resolved = await booted.bot.upload(ref('file', 'https://example.com/a.bin', 'a.bin'), 'ilink_bot_media', prepareContext(bytes, directTarget))
    // ① getuploadurl 请求体逐字段。
    const addressRequests = booted.platform.requests.filter(request => request.path === '/ilink/bot/getuploadurl')
    assert.equal(addressRequests.length, 1)
    const addressBody = addressRequests[0]?.body
    assert.ok(addressBody !== undefined)
    assert.match(String(addressBody.filekey), /^[0-9a-f]{32}$/u, 'filekey is 16 random bytes as hex')
    assert.equal(addressBody.media_type, 3, 'a file uploads with media_type 3')
    assert.equal(addressBody.to_user_id, 'user_u1')
    assert.equal(addressBody.rawsize, bytes.byteLength)
    assert.equal(addressBody.rawfilemd5, createHash('md5').update(bytes).digest('hex'))
    assert.equal(addressBody.filesize, aesEcbPaddedSize(bytes.byteLength), 'filesize is the AES-padded size')
    assert.equal(addressBody.no_need_thumb, true)
    const aesKeyHex = String(addressBody.aeskey)
    assert.match(aesKeyHex, /^[0-9a-f]{32}$/u, 'aeskey is 16 random bytes as hex')
    assert.ok(typeof addressBody.base_info === 'object' && addressBody.base_info !== null)
    // ② CDN 上传：content-length 与密文长度都等于填充后大小；假平台已做真实
    // AES 解密校验，这里再断言还原一致性。
    assert.equal(booted.platform.uploads.length, 1)
    const upload = booted.platform.uploads[0]
    assert.ok(upload !== undefined)
    assert.equal(upload.contentLength, aesEcbPaddedSize(bytes.byteLength))
    assert.equal(upload.ciphertextBytes, aesEcbPaddedSize(bytes.byteLength))
    assert.equal(upload.decryptedMd5, upload.rawMd5, 'the ciphertext decrypts back to the declared digest')
    // full_url 形态的上传地址不带 query,filekey 只在 upload_param 形态的自拼地址上。
    assert.equal(upload.fileKey, '')
    assert.equal(upload.aesKeyHex, aesKeyHex)
    // ③ ResolvedResource：key 是媒体对象 JSON，extra 携带填充后与原始大小和名字。
    assert.equal(resolved.expiresAt, undefined, 'no expiresAt: the download-parameter lifetime is unproven (T9)')
    assert.ok(typeof resolved.key === 'string')
    const media = JSON.parse(resolved.key) as { encryptQueryParam: string; aesKey: string }
    assert.equal(media.encryptQueryParam, upload.downloadParam, 'the media object carries the download parameter')
    assert.equal(media.aesKey, aesKeyHex, 'the media object carries the upload AES key as hex')
    // 出站 media.aes_key 是 32 位 hex 密钥文本的 base64（44 字符，与平台入站消息同一形态），
    // 不是 16 字节原始密钥的 base64。
    const outbound = mediaObjectOf(resolved.key)
    assert.equal(outbound.aes_key, Buffer.from(aesKeyHex, 'utf8').toString('base64'))
    assert.equal(outbound.aes_key.length, 44)
    assert.equal(Buffer.from(outbound.aes_key, 'base64').toString('utf8'), aesKeyHex)
    const extra = resolved.extra as { midSize: number; rawSize: number; name: string }
    assert.equal(extra.midSize, aesEcbPaddedSize(bytes.byteLength))
    assert.equal(extra.rawSize, bytes.byteLength)
    assert.equal(extra.name, 'a.bin')
    assert.ok(Date.now() >= before)
  } finally {
    await shutdown(booted)
  }
})

test('an image uploads with media_type 1 and a video falls back to the file type', async () => {
  const booted = await boot()
  try {
    await booted.bot.upload(ref('image', 'https://example.com/a.png', 'a.png'), 'ilink_bot_media', prepareContext(new Uint8Array(16), directTarget))
    assert.equal(booted.platform.requests.filter(request => request.path === '/ilink/bot/getuploadurl')[0]?.body?.media_type, 1)
    await booted.bot.upload(ref('video', 'https://example.com/a.mp4'), 'ilink_bot_media', prepareContext(new Uint8Array(16), directTarget))
    assert.equal(booted.platform.requests.filter(request => request.path === '/ilink/bot/getuploadurl')[1]?.body?.media_type, 3)
    // 无名字的音频用缺省文件名 file。
    const audio = await booted.bot.upload(ref('audio', 'https://example.com/a.opus'), 'ilink_bot_media', prepareContext(new Uint8Array(16), directTarget))
    assert.equal((audio.extra as { name: string }).name, 'file')
    // 无名字的图片与视频用各自缺省名。
    const image = await booted.bot.upload(ref('image', 'https://example.com/b.png'), 'ilink_bot_media', prepareContext(new Uint8Array(16), directTarget))
    const video = await booted.bot.upload(ref('video', 'https://example.com/b.mp4'), 'ilink_bot_media', prepareContext(new Uint8Array(16), directTarget))
    assert.equal((image.extra as { name: string }).name, 'image.png')
    assert.equal((video.extra as { name: string }).name, 'video.mp4')
  } finally {
    await shutdown(booted)
  }
})

test('the upload chunk generator emits 64 KiB slices and the final block completes the padding', async () => {
  const key = randomAesKey()
  // 分片边界、单块、跨块与空文件各一例。
  for (const size of [0, 1, WEIXIN_UPLOAD_CHUNK_BYTES - 1, WEIXIN_UPLOAD_CHUNK_BYTES, WEIXIN_UPLOAD_CHUNK_BYTES + 1, WEIXIN_UPLOAD_CHUNK_BYTES * 3 + 5]) {
    const bytes = new Uint8Array(size)
    for (let index = 0; index < size; index += 1) bytes[index] = (index * 7) % 256
    const signal = new AbortController().signal
    const chunks: Uint8Array[] = []
    let progress = 0
    for await (const chunk of encryptWeixinUploadChunks(bytes, key, signal, () => { progress += 1 })) {
      assert.ok(chunk.byteLength <= WEIXIN_UPLOAD_CHUNK_BYTES + 16, 'no chunk exceeds the slice plus one block')
      chunks.push(chunk)
    }
    const ciphertext = Buffer.concat(chunks.map(chunk => Buffer.from(chunk)))
    assert.equal(ciphertext.byteLength, aesEcbPaddedSize(size), `size ${size} pads to ${aesEcbPaddedSize(size)}`)
    assert.deepEqual(decryptWeixinMedia(ciphertext, key), Buffer.from(bytes), `size ${size} round-trips`)
    assert.ok(progress >= 1, 'progress fired')
  }
})

test('an upload_param answer assembles the CDN address with the file key and rides the same trust rules', async () => {
  const booted = await boot()
  try {
    booted.platform.uploadAnswer = { ret: 0, upload_param: 'self-assembled' }
    const address = booted.platform.requests.length
    const resolved = await booted.bot.upload(ref('file', 'https://example.com/a.bin', 'a.bin'), 'ilink_bot_media', prepareContext(new Uint8Array(16), directTarget))
    // 自拼地址带 encrypted_query_param 与 filekey,CDN 请求落在同一 filekey 上。
    const uploadRequest = booted.platform.requests[address + 1]
    assert.ok(uploadRequest !== undefined)
    assert.equal(uploadRequest.path, '/c2c/upload')
    const fileKey = String((booted.platform.requests[address]?.body as { filekey?: string })?.filekey)
    assert.equal(uploadRequest.query.get('encrypted_query_param'), 'self-assembled')
    assert.equal(uploadRequest.query.get('filekey'), fileKey)
    assert.equal(booted.platform.uploads[0]?.fileKey, fileKey)
    const media = JSON.parse(resolved.key) as { encryptQueryParam: string }
    assert.equal(media.encryptQueryParam, booted.platform.uploads[0]?.downloadParam)
  } finally {
    await shutdown(booted)
  }
})

test('an answer that names no address refuses as invalid', async () => {
  const booted = await boot()
  try {
    booted.platform.uploadAnswer = { ret: 0 }
    await assert.rejects(
      () => booted.bot.upload(ref('file', 'https://example.com/a.bin', 'a.bin'), 'ilink_bot_media', prepareContext(new Uint8Array(16), directTarget)),
      (error: unknown): boolean => error instanceof WeixinApiError && error.code === 'invalid-response',
    )
    assert.equal(booted.platform.uploads.length, 0)
  } finally {
    await shutdown(booted)
  }
})

test('untrusted upload addresses refuse without a CDN request', async () => {
  for (const [label, answer] of [
    ['a foreign host', { ret: 0, upload_full_url: 'https://evil.example.com/c2c/upload' }],
    ['a port other than 443', { ret: 0, upload_full_url: 'https://novac2c.cdn.weixin.qq.com:8443/c2c/upload' }],
    ['user credentials', { ret: 0, upload_full_url: 'https://user:pass@novac2c.cdn.weixin.qq.com/c2c/upload' }],
    ['a foreign path', { ret: 0, upload_full_url: 'https://novac2c.cdn.weixin.qq.com/c2c/other' }],
    ['plain http', { ret: 0, upload_full_url: 'http://novac2c.cdn.weixin.qq.com/c2c/upload' }],
  ] as const) {
    const booted = await boot()
    try {
      booted.platform.uploadAnswer = { ...answer }
      await assert.rejects(
        () => booted.bot.upload(ref('file', 'https://example.com/a.bin', 'a.bin'), 'ilink_bot_media', prepareContext(new Uint8Array(16), directTarget)),
        (error: unknown): boolean => error instanceof WeixinApiError && error.code === 'invalid-response',
        label,
      )
      assert.equal(booted.platform.uploads.length, 0, `${label}: nothing was uploaded`)
    } finally {
      await shutdown(booted)
    }
  }
})

test('a non-direct target refuses the upload before fetching', async () => {
  const booted = await boot()
  try {
    await assert.rejects(
      () => booted.bot.upload(ref('image', 'https://example.com/a.png', 'a.png'), 'ilink_bot_media', prepareContext(new Uint8Array(16), { chat: { id: 'group:g1', type: 'group' } })),
      (error: unknown): boolean => PlatformError.is(error) && error.kind === 'invalid',
    )
    assert.equal(booted.platform.requests.filter(request => request.path === '/ilink/bot/getuploadurl').length, 0)
  } finally {
    await shutdown(booted)
  }
})

test('the internal route serves decrypted bytes with the content type of the name', async () => {
  const booted = await boot()
  try {
    const plaintext = Buffer.from('PNGDATA-image-bytes')
    const key = randomAesKey()
    const param = booted.platform.serveDownload(encryptAesEcb(plaintext, key), 'q-route')
    const asset: WeixinMediaAsset = {
      downloadUrl: `${WEIXIN_CDN_BASE_URL}/download?encrypted_query_param=${param}`,
      aesKey: key,
      kind: 'image',
      name: 'shot.png',
      expiresAt: Date.now() + 60_000,
    }
    booted.bot.media.register('msg_route', 0, asset)
    const ok = await serveMediaResource(booted.bot, 'msg_route', 0)
    assert.equal(ok.status, 200)
    assert.equal(ok.headers.get('content-type'), 'image/png')
    assert.deepEqual(Buffer.from(await ok.arrayBuffer()), plaintext)
    // 无扩展名的图片按 kind 推导 content-type；无名字的文件按 octet-stream。
    const unnamedOf = (kind: WeixinMediaAsset['kind']): WeixinMediaAsset =>
      ({ downloadUrl: asset.downloadUrl, aesKey: asset.aesKey, kind, expiresAt: asset.expiresAt })
    booted.bot.media.register('msg_route', 1, unnamedOf('file'))
    const raw = await serveMediaResource(booted.bot, 'msg_route', 1)
    assert.equal(raw.headers.get('content-type'), 'application/octet-stream')
    booted.bot.media.register('msg_route', 2, unnamedOf('image'))
    const inferred = await serveMediaResource(booted.bot, 'msg_route', 2)
    assert.equal(inferred.headers.get('content-type'), 'image/png')
  } finally {
    await shutdown(booted)
  }
})

test('the media registry sweeps fully expired registrations and keeps live ones readable', async () => {
  const booted = await boot({ media: { maxUploadBytes: 1024, maxInboundBytes: 1024, uploadIdleTimeoutMs: 60_000, uploadRetries: 3, inboundTtlMs: 1 } })
  try {
    const key = randomAesKey()
    const downloadUrl = `${WEIXIN_CDN_BASE_URL}/download?encrypted_query_param=q-sweep`
    // ttl 1 ms:几乎每次登记都触发清扫。先登记两条,一条已过期、一条寿命 2 ms。
    booted.bot.media.register('msg_dead', 0, { downloadUrl, aesKey: key, kind: 'file', name: 'dead.bin', expiresAt: Date.now() - 1 })
    booted.bot.media.register('msg_dying', 0, { downloadUrl, aesKey: key, kind: 'file', name: 'dying.bin', expiresAt: Date.now() + 2 })
    assert.equal(mediaAssetsOf(booted.bot, 'msg_dead').length, 0,
      'a registration already past its expiry is swept by its own register call')
    assert.ok(mediaAssetsOf(booted.bot, 'msg_dying').length === 1)
    // 等 msg_dying 过期后,下一次登记触发清扫并回收它;msg_life 未过期不受影响。
    await new Promise(resolve => setTimeout(resolve, 5))
    booted.bot.media.register('msg_life', 0, { downloadUrl, aesKey: key, kind: 'file', name: 'life.bin', expiresAt: Date.now() + 60_000 })
    assert.equal(mediaAssetsOf(booted.bot, 'msg_dying').length, 0, 'the expired registration is reclaimed')
    assert.ok(mediaAssetsOf(booted.bot, 'msg_life').length === 1, 'a live registration survives the sweep')
    // 读取行为不变:登记被回收后读取仍 404(与未登记不可区分,正是回收的目标)。
  } finally {
    await shutdown(booted)
  }
})

test('the internal route answers 404 for a malformed index, an out-of-range index, an unknown message and an expired registration', async () => {
  const booted = await boot()
  try {
    const plaintext = Buffer.from('bytes')
    const key = randomAesKey()
    const param = booted.platform.serveDownload(encryptAesEcb(plaintext, key), 'q-404')
    booted.bot.media.register('msg_404', 0, {
      downloadUrl: `${WEIXIN_CDN_BASE_URL}/download?encrypted_query_param=${param}`,
      aesKey: key,
      kind: 'file',
      name: 'a.bin',
      expiresAt: Date.now() + 60_000,
    })
    // 路由入口的 index 形状校验（Number() 解析失败的字符串同样 404）。
    const serveIndex = async (raw: string): Promise<Response> => {
      const { serveMediaRoute } = await import('../src/prepare.ts')
      return await serveMediaRoute(booted.bot, 'msg_404', raw)
    }
    assert.equal((await serveIndex('-1')).status, 404)
    assert.equal((await serveIndex('x')).status, 404)
    assert.equal((await serveIndex('1.5')).status, 404)
    // Number() 会接受的形态(1e3 / 0x10 / 带空白)同样 404:只收纯十进制数字。
    assert.equal((await serveIndex('1e3')).status, 404)
    assert.equal((await serveIndex('0x10')).status, 404)
    assert.equal((await serveIndex(' 5 ')).status, 404)
    assert.equal((await serveIndex('1')).status, 404, 'an out-of-range index misses the registry')
    assert.equal((await serveMediaResource(booted.bot, 'msg_unknown', 0)).status, 404)
    // TTL 过期：登记过期时间在过去。
    booted.bot.media.register('msg_expired', 0, {
      downloadUrl: `${WEIXIN_CDN_BASE_URL}/download?encrypted_query_param=${param}`,
      aesKey: key,
      kind: 'file',
      name: 'a.bin',
      expiresAt: Date.now() - 1,
    })
    assert.equal((await serveMediaResource(booted.bot, 'msg_expired', 0)).status, 404)
    assert.equal(booted.platform.requests.filter(request => request.path === '/c2c/download').length, 0,
      'no download left the bot for a refusal')
  } finally {
    await shutdown(booted)
  }
})

test('a download from a host outside the CDN refuses before the wire', async () => {
  const booted = await boot()
  try {
    for (const url of [
      'https://evil.example.com/c2c/download?encrypted_query_param=q',
      'http://novac2c.cdn.weixin.qq.com/c2c/download?encrypted_query_param=q',
      'https://novac2c.cdn.weixin.qq.com:8443/c2c/download?encrypted_query_param=q',
      'https://novac2c.cdn.weixin.qq.com/other/download?encrypted_query_param=q',
      'https://user:pass@novac2c.cdn.weixin.qq.com/c2c/download?encrypted_query_param=q',
    ]) {
      await assert.rejects(
        () => booted.bot.api.downloadMedia({ url, maxBytes: 1024 }),
        (error: unknown): boolean => error instanceof WeixinApiError && error.code === 'invalid-response',
        url,
      )
    }
    assert.equal(booted.platform.requests.filter(request => request.path === '/c2c/download').length, 0)
  } finally {
    await shutdown(booted)
  }
})

test('an inbound body past maxInboundBytes aborts into a 404 response', async () => {
  const booted = await boot({ media: { maxUploadBytes: 1024, maxInboundBytes: 16, uploadIdleTimeoutMs: 60_000, uploadRetries: 3, inboundTtlMs: 60_000 } })
  try {
    const key = randomAesKey()
    const big = Buffer.alloc(64, 0xab)
    const param = booted.platform.serveDownload(encryptAesEcb(big, key), 'q-cap')
    booted.bot.media.register('msg_cap', 0, {
      downloadUrl: `${WEIXIN_CDN_BASE_URL}/download?encrypted_query_param=${param}`,
      aesKey: key,
      kind: 'file',
      name: 'big.bin',
      expiresAt: Date.now() + 60_000,
    })
    // 超限按 limit 报告（serveMediaResource 收容为 404 并告警，不挂起、不解密）。
    await assert.rejects(
      () => booted.bot.api.downloadMedia({ url: `${WEIXIN_CDN_BASE_URL}/download?encrypted_query_param=${param}`, maxBytes: 16 }),
      (error: unknown): boolean => PlatformError.is(error) && error.kind === 'limit',
    )
    assert.equal((await serveMediaResource(booted.bot, 'msg_cap', 0)).status, 404)
  } finally {
    await shutdown(booted)
  }
})

test('a stalled CDN upload aborts on the idle budget', async () => {
  const booted = await boot({ media: { maxUploadBytes: 1024, maxInboundBytes: 1024, uploadIdleTimeoutMs: 60, uploadRetries: 1, inboundTtlMs: 60_000 } })
  try {
    booted.platform.failNext({ endpoint: '/c2c/upload', kind: 'timeout' })
    await assert.rejects(
      () => booted.bot.upload(ref('file', 'https://example.com/a.bin', 'a.bin'), 'ilink_bot_media', prepareContext(new Uint8Array(64), directTarget)),
      (error: unknown): boolean => error instanceof WeixinApiError && error.code === 'timeout',
    )
    assert.equal(booted.platform.requests.filter(request => request.path === '/c2c/upload').length, 1,
      'an idle timeout exhausts the one-attempt budget without a retry')
  } finally {
    await shutdown(booted)
  }
})

test('an idle timeout retries within the upload budget like a network error', async () => {
  const booted = await boot({ media: { maxUploadBytes: 1024, maxInboundBytes: 1024, uploadIdleTimeoutMs: 60, uploadRetries: 3, inboundTtlMs: 60_000 } })
  try {
    // 一次空闲超时后成功:两次 CDN 请求(空闲超时是网络错误,计入重试预算)。
    booted.platform.failNext({ endpoint: '/c2c/upload', kind: 'timeout' })
    const resolved = await booted.bot.upload(ref('file', 'https://example.com/a.bin', 'a.bin'), 'ilink_bot_media', prepareContext(new Uint8Array(64), directTarget))
    assert.equal(booted.platform.requests.filter(request => request.path === '/c2c/upload').length, 2,
      'the idle timeout spent one retry and the retry succeeded')
    assert.ok(typeof resolved.key === 'string')
    // 连续空闲超时:3 次尝试后抛 timeout(预算耗尽,错误原样上抛)。
    booted.platform.failNext({ endpoint: '/c2c/upload', kind: 'timeout' })
    booted.platform.failNext({ endpoint: '/c2c/upload', kind: 'timeout' })
    booted.platform.failNext({ endpoint: '/c2c/upload', kind: 'timeout' })
    await assert.rejects(
      () => booted.bot.upload(ref('file', 'https://example.com/b.bin', 'b.bin'), 'ilink_bot_media', prepareContext(new Uint8Array(64), directTarget)),
      (error: unknown): boolean => error instanceof WeixinApiError && error.code === 'timeout',
    )
    assert.equal(booted.platform.requests.filter(request => request.path === '/c2c/upload').length, 5,
      'three more attempts for the second upload, then the budget ran out')
  } finally {
    await shutdown(booted)
  }
})

test('CDN 5xx uploads retry within the budget and a 4xx refuses at once', async () => {
  const booted = await boot({ media: { maxUploadBytes: 1024, maxInboundBytes: 1024, uploadIdleTimeoutMs: 60_000, uploadRetries: 3, inboundTtlMs: 60_000 } })
  try {
    booted.platform.failNext({ endpoint: '/c2c/upload', kind: 'http', status: 503 })
    booted.platform.failNext({ endpoint: '/c2c/upload', kind: 'network-error' })
    const resolved = await booted.bot.upload(ref('file', 'https://example.com/a.bin', 'a.bin'), 'ilink_bot_media', prepareContext(new Uint8Array(64), directTarget))
    assert.equal(booted.platform.requests.filter(request => request.path === '/c2c/upload').length, 3,
      'two failures then the success: three attempts total')
    assert.ok(typeof resolved.key === 'string')
    // 4xx 是确定性拒绝：不重试。
    booted.platform.failNext({ endpoint: '/c2c/upload', kind: 'http', status: 413 })
    await assert.rejects(
      () => booted.bot.upload(ref('file', 'https://example.com/b.bin', 'b.bin'), 'ilink_bot_media', prepareContext(new Uint8Array(64), directTarget)),
      (error: unknown): boolean => error instanceof WeixinApiError && error.code === 'http-error' && error.status === 413,
    )
    assert.equal(booted.platform.requests.filter(request => request.path === '/c2c/upload').length, 4)
    // 重试耗尽：最后一次的错误上抛。
    booted.platform.failNext({ endpoint: '/c2c/upload', kind: 'http', status: 500 })
    booted.platform.failNext({ endpoint: '/c2c/upload', kind: 'http', status: 500 })
    booted.platform.failNext({ endpoint: '/c2c/upload', kind: 'http', status: 500 })
    await assert.rejects(
      () => booted.bot.upload(ref('file', 'https://example.com/c.bin', 'c.bin'), 'ilink_bot_media', prepareContext(new Uint8Array(64), directTarget)),
      (error: unknown): boolean => error instanceof WeixinApiError && error.code === 'http-error' && error.status === 500,
    )
    assert.equal(booted.platform.requests.filter(request => request.path === '/c2c/upload').length, 7)
  } finally {
    await shutdown(booted)
  }
})

test('a failed upload address request refuses with its business classification', async () => {
  const booted = await boot()
  try {
    booted.platform.failNext({ endpoint: 'getuploadurl', kind: 'business', code: -2, message: 'prepare failed' })
    let refused: unknown
    try {
      await booted.bot.upload(ref('file', 'https://example.com/a.bin', 'a.bin'), 'ilink_bot_media', prepareContext(new Uint8Array(64), directTarget))
    } catch (error: unknown) {
      refused = error
    }
    assert.ok(refused !== undefined, 'the upload was refused')
    // HTTP 200 + ret 非 0 在真实请求路径被识别为业务拒绝:core 的 classify 得到 permission。
    const classified = booted.bot.classify(refused)
    assert.equal(classified.kind, 'permission')
    assert.equal(classified.published, 'no')
    assert.match(classified.message, /weixin ilink\/bot\/getuploadurl answered -2: prepare failed/u,
      'the platform sentence is preserved')
    // CDN 未被触及。
    assert.equal(booted.platform.uploads.length, 0)
  } finally {
    await shutdown(booted)
  }
})

test('a connect cycle with media keeps the bot online over the fake platform', async () => {
  const booted = await boot({ poll: { requestTimeoutMs: 500, startRetryDelaysMs: [10, 20], failureBackoffBaseMs: 20, failureBackoffMaxMs: 200, maxIntakeRetries: 5 } })
  try {
    await booted.bot.connect()
    assert.equal(booted.bot.status, Status.ONLINE)
    await booted.bot.disconnect()
  } finally {
    await shutdown(booted)
  }
})
