/**
 * 媒体准备（设计规格 5.9）：出站 `upload` 走 `aibot_upload_media_*` 三步（init /
 * chunk / finish，分片 512KB，素材 3 天有效）；入站媒体在解码时登记
 * `msgid → [{ url, aeskey, name }]`（TTL 5 分钟，与下载 URL 有效期一致），由
 * `satori:` 内部路由 `/messages/:msgid/resources/:idx` 下载密文、AES-256-CBC
 * 解密（key = aeskey 前 32 字节、IV = 前 16 字节，明文按 PKCS#7 填充至 32 字节
 * 的倍数，手动去填充）后以 `Response` 交付。TTL 过期或登记缺失一律 404。
 * 大小校验用平台常量：图片 10MB、语音 2MB、视频 10MB、文件 5B–20MB。
 * @module @yootun/cordis-plugin-im-adapter-wecom/prepare
 */
import { createDecipheriv, createHash } from 'node:crypto'
import { PlatformError, type PrepareContext, type ResolvedResource, type ResourceKind, type ResourceRef } from '@deepseek-ai/cordis-plugin-im-core'
import type { WecomBot } from './bot.ts'

/** 图片上限（png/jpg/jpeg/gif）。 */
export const WECOM_IMAGE_LIMIT = 10 * 1024 * 1024
/** 语音上限（amr）。 */
export const WECOM_VOICE_LIMIT = 2 * 1024 * 1024
/** 视频上限（mp4）。 */
export const WECOM_VIDEO_LIMIT = 10 * 1024 * 1024
/** 普通文件的下限与上限。 */
export const WECOM_FILE_MIN = 5
export const WECOM_FILE_LIMIT = 20 * 1024 * 1024
/** 分片大小（Base64 编码前），平台 ≤ 100 片。 */
export const WECOM_CHUNK_BYTES = 512 * 1024
/** 下载 URL 的有效期，也是解码登记的 TTL。 */
export const WECOM_MEDIA_TTL_MS = 5 * 60 * 1000
/** 上传素材的平台有效期。 */
export const WECOM_MEDIA_LIFETIME_MS = 3 * 24 * 60 * 60 * 1000
/** 明文按 PKCS#7 填充到的块大小（解密后手动去填充，Node 自动去填充只认 16 字节块）。 */
export const WECOM_MEDIA_BLOCK_SIZE = 32

/** The upload type the platform names in `aibot_upload_media_init`. */
export type WecomUploadType = 'image' | 'file' | 'voice' | 'video'

/**
 * Map a resource kind onto the upload type.
 * @param kind - the element kind (`image`, `audio`, `video`, `file`).
 * @returns the platform upload type.
 */
export function uploadTypeOf(kind: ResourceKind): WecomUploadType {
  if (kind === 'audio') return 'voice'
  if (kind === 'video') return 'video'
  if (kind === 'image') return 'image'
  return 'file'
}

/**
 * The byte bounds of one upload type (the platform's own limits, design spec §4.4).
 * @param type - the upload type.
 * @returns the inclusive size bounds.
 */
export function sizeLimitOf(type: WecomUploadType): { min: number; max: number } {
  switch (type) {
    case 'image': return { min: WECOM_FILE_MIN, max: WECOM_IMAGE_LIMIT }
    case 'voice': return { min: WECOM_FILE_MIN, max: WECOM_VOICE_LIMIT }
    case 'video': return { min: WECOM_FILE_MIN, max: WECOM_VIDEO_LIMIT }
    case 'file': return { min: WECOM_FILE_MIN, max: WECOM_FILE_LIMIT }
  }
}

/** Default file names per upload type, used when neither the element nor the fetch named one. */
const DEFAULT_NAMES: Readonly<Record<WecomUploadType, string>> = Object.assign(
  Object.create(null) as Record<WecomUploadType, string>,
  { image: 'image.png', voice: 'voice.amr', video: 'video.mp4', file: 'file.bin' },
)

/** The name one upload goes up with, within the platform's 256-byte field bound. */
function fileNameOf(ref: ResourceRef, type: WecomUploadType, fetchedName: string | undefined): string {
  const hint = ref.meta.name?.trim() || fetchedName?.trim() || DEFAULT_NAMES[type]
  return hint.length > 256 ? hint.slice(0, 256) : hint
}

/**
 * Upload one resource through the three-step chunked command and hand the
 * `media_id` to the core cache. The core calls this on a cache miss, bounds the
 * concurrency and cancels siblings through `ctx.signal`.
 * @param bot - the adapter (its command channel and configuration).
 * @param ref - resource to upload (kind, source, name/MIME hints).
 * @param _scope - resource scope; `media_id` is bot-scoped, which
 *   `WecomBot.resourceScope` already encodes, so the request itself needs no scope.
 * @param ctx - prepare context: `fetch` for the bytes, cancellation.
 * @returns the resolved key with the 3-day expiry.
 * @throws PlatformError `limit` past the size bounds, `invalid` for empty bytes or a missing `media_id`.
 */
export async function uploadResource(bot: WecomBot, ref: ResourceRef, _scope: string, ctx: PrepareContext): Promise<ResolvedResource> {
  const type = uploadTypeOf(ref.kind)
  const fetched = await ctx.fetch(ref.src, ctx.signal)
  ctx.signal.throwIfAborted()
  const data = fetched.data
  const { min, max } = sizeLimitOf(type)
  if (data.byteLength < min) {
    throw new PlatformError('invalid', `${bot.id}: the ${ref.kind} "${ref.src}" has ${data.byteLength} bytes and the platform accepts at least ${min}`, {
      published: 'no',
    })
  }
  if (data.byteLength > max) {
    throw new PlatformError('limit', `${bot.id}: the ${ref.kind} "${ref.src}" is ${data.byteLength} bytes and the ${type} upload accepts ${max}`, {
      published: 'no',
    })
  }
  const filename = fileNameOf(ref, type, fetched.name)
  const timeoutMs = bot.config.reply.timeoutMs
  const init = await bot.api.request('aibot_upload_media_init', {
    type,
    filename,
    total_size: data.byteLength,
    total_chunks: Math.max(1, Math.ceil(data.byteLength / WECOM_CHUNK_BYTES)),
    md5: createHash('md5').update(data).digest('hex'),
  }, timeoutMs)
  const uploadId = readString(init.body, 'upload_id')
  if (!uploadId) {
    throw new PlatformError('invalid', `${bot.id}: the upload init answered without an upload_id`, { published: 'no' })
  }
  for (let index = 0, offset = 0; offset < data.byteLength; index++, offset += WECOM_CHUNK_BYTES) {
    await bot.api.request('aibot_upload_media_chunk', {
      upload_id: uploadId,
      chunk_index: index,
      base64_data: Buffer.from(data.subarray(offset, Math.min(offset + WECOM_CHUNK_BYTES, data.byteLength))).toString('base64'),
    }, timeoutMs)
  }
  const finish = await bot.api.request('aibot_upload_media_finish', { upload_id: uploadId }, timeoutMs)
  const mediaId = readString(finish.body, 'media_id')
  if (!mediaId) {
    throw new PlatformError('invalid', `${bot.id}: the upload finish answered without a media_id`, { published: 'no' })
  }
  return { key: mediaId, expiresAt: Date.now() + WECOM_MEDIA_LIFETIME_MS }
}

/** One registered inbound media asset: its download URL, per-URL aeskey (base64) and TTL. */
export interface WecomMediaAsset {
  url: string
  aeskey: string
  name?: string
  expiresAt: number
}

/**
 * Register the media assets of one message (design spec §5.9): the decoder
 * calls this once per message carrying `<img>` / `<file>` / `<video>`; the
 * internal route serves them until the 5-minute TTL passes.
 * @param bot - the adapter that owns the registrations.
 * @param msgid - the platform message id the assets belong to.
 * @param assets - one entry per resource index, in order.
 */
export function registerMedia(bot: WecomBot, msgid: string, assets: WecomMediaAsset[]): void {
  bot.media.register(msgid, assets)
}

/**
 * Serve one registered resource: download the ciphertext the platform handed
 * out, decrypt it and answer a `Response`. The registration and the URL share
 * the same 5-minute TTL; past it (or for an unknown message or index) the
 * route answers 404, which the im host reports as a skipped attachment.
 * @param bot - the adapter (its registrations and HTTP transport).
 * @param msgid - the message id of the URL path.
 * @param index - the resource index of the URL path.
 * @param signal - cancellation of the fetch.
 * @returns the decrypted bytes with their content type, or a 404 response.
 */
export async function serveMediaResource(bot: WecomBot, msgid: string, index: number, signal?: AbortSignal): Promise<Response> {
  const asset = bot.media.assetsOf(msgid)[index]
  if (!asset || asset.expiresAt <= Date.now()) return new Response('wecom media expired or unknown', { status: 404 })
  const response = await bot.ctx.http.get(asset.url, {
    responseType: (raw: Response) => raw,
    ...(signal ? { signal } : {}),
  })
  if (response.status !== 200) return new Response('wecom media download refused', { status: 404 })
  const ciphertext = Buffer.from(await response.arrayBuffer())
  const plaintext = decryptWecomMedia(ciphertext, asset.aeskey)
  return new Response(new Uint8Array(plaintext), { headers: { 'content-type': contentTypeOf(asset.name) } })
}

/**
 * Decrypt one media payload the way the platform serves it: AES-256-CBC with
 * the first 32 bytes of the aeskey as key and the first 16 as IV, the plaintext
 * PKCS#7-padded to a multiple of 32 bytes. The padding is stripped manually —
 * Node's automatic padding only accepts 16-byte blocks.
 * @param ciphertext - the downloaded bytes.
 * @param aeskey - the per-URL aeskey as the message body carried it (base64).
 * @returns the plaintext.
 * @throws PlatformError `invalid` for a key that decodes short or a body that does not decrypt to the padding scheme.
 */
export function decryptWecomMedia(ciphertext: Buffer, aeskey: string): Buffer {
  const keyMaterial = Buffer.from(aeskey, 'base64')
  if (keyMaterial.length < WECOM_MEDIA_BLOCK_SIZE) {
    throw new PlatformError('invalid', `wecom: the media aeskey decodes to ${keyMaterial.length} bytes, need at least 32`, {
      published: 'no',
    })
  }
  const decipher = createDecipheriv('aes-256-cbc', keyMaterial.subarray(0, 32), keyMaterial.subarray(0, 16))
  decipher.setAutoPadding(false)
  const padded = Buffer.concat([decipher.update(ciphertext), decipher.final()])
  const pad = padded[padded.length - 1]
  if (pad === undefined || pad < 1 || pad > WECOM_MEDIA_BLOCK_SIZE || pad > padded.length) {
    throw new PlatformError('invalid', 'wecom: the media ciphertext does not decrypt to the PKCS#7 padding scheme', {
      published: 'no',
    })
  }
  return padded.subarray(0, padded.length - pad)
}

/** Content type of a served resource, read from the registered file name. */
function contentTypeOf(name: string | undefined): string {
  const extension = /\.([a-z0-9]+)$/i.exec(name ?? '')?.[1]?.toLowerCase()
  const table: Record<string, string> = {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
    amr: 'audio/amr', mp4: 'video/mp4', mp3: 'audio/mpeg', pdf: 'application/pdf',
    doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  }
  return (extension !== undefined && table[extension]) || 'application/octet-stream'
}

/** One string field of a receipt body. */
function readString(body: unknown, field: string): string | undefined {
  if (typeof body !== 'object' || body === null) return undefined
  const value = (body as Record<string, unknown>)[field]
  return typeof value === 'string' && value ? value : undefined
}

/**
 * The internal URL of one registered resource (`satori:wecom/<selfId>/messages/<msgid>/resources/<idx>`).
 * @param bot - the adapter (its `satori:` URL base).
 * @param msgid - the platform message id.
 * @param index - the resource index within the message.
 * @returns the internal URL the internal route serves.
 */
export function mediaUrlOf(bot: WecomBot, msgid: string, index: number): string {
  return bot.getInternalUrl(`/messages/${encodeURIComponent(msgid)}/resources/${index}`)
}
