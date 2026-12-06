/**
 * 媒体准备（设计规格 5.9 / 4.5）：出站 `upload` 走三步上传——`getuploadurl` 取
 * 受信 CDN 地址 → 以 64 KiB 分片 AES-128-ECB 流式上传密文（空闲超时、仅对 5xx
 * 与网络错误有限重试）→ 发送步骤的媒体对象（`encrypt_query_param` +
 * `aes_key`）；密钥与填充大小随 `ResolvedResource.extra` 交给 serialize。入站
 * 媒体在解码时登记 `msgid → [{ downloadUrl, aesKey, … }]`（TTL
 * `media.inboundTtlMs`），由 `satori:` 内部路由 `/messages/:msgid/resources/:index`
 * 下载密文（host 固定、禁止重定向、`media.maxInboundBytes` 上限）并解密后以
 * `Response` 交付；登记缺失或过期一律 404，解密失败 500。
 * @module @yootun/cordis-plugin-im-adapter-weixin/prepare
 */
import { createDecipheriv, createHash, randomBytes } from 'node:crypto'
import {
  PlatformError, type PrepareContext, type ResolvedResource, type ResourceKind, type ResourceRef,
} from '@deepseek-ai/cordis-plugin-im-core'
import { aesEcbPaddedSize, WEIXIN_CDN_BASE_URL as WEIXIN_CDN_BASE, WEIXIN_CDN_HOST } from './config.ts'
import type { WeixinBot } from './bot.ts'

/** One AES block in bytes; the media cipher is AES-128-ECB with PKCS#7 padding. */
const AES_KEY_BYTES = 16

/** One registered inbound media asset: its CDN download address, the 16-byte key and its TTL. */
export interface WeixinMediaAsset {
  /** The trusted CDN download address (`https://novac2c.cdn.weixin.qq.com/c2c/…`). */
  downloadUrl: string
  /** The 16-byte AES key the message carried. */
  aesKey: Buffer
  /** The element kind the asset came from. */
  kind: ResourceKind
  /** The platform file name of a `file` asset. */
  name?: string
  /** Registration expiry (ms epoch); the route answers 404 past it. */
  expiresAt: number
}

/** A media item the decoder could not use: the key did not parse or the address was untrusted. */
export type InboundMediaFailure = 'key' | 'url'

/**
 * The upload `media_type` of one resource kind (design spec §5.9): images are
 * 1, everything else (video and audio included) goes out as a file with 3 —
 * the platform has no outbound native video or voice message type.
 * @param kind - the element kind.
 * @returns the iLink media type.
 */
export function mediaTypeOf(kind: ResourceKind): 1 | 3 {
  return kind === 'image' ? 1 : 3
}

/**
 * Default file names per kind, used when neither the element nor the fetch
 * named one (design spec §5.9); the text mode's serialize reuses the same
 * table for a dry-run payload.
 */
export const WEIXIN_DEFAULT_FILE_NAMES: Readonly<Record<ResourceKind, string>> = Object.assign(
  Object.create(null) as Record<ResourceKind, string>,
  { image: 'image.png', video: 'video.mp4', audio: 'file', file: 'file' },
)

/**
 * The name one upload goes out with.
 * @param ref - the resource reference.
 * @param fetchedName - the name the fetch answered with, when it knows one.
 * @returns the trimmed name, or the kind's default.
 */
function fileNameOf(ref: ResourceRef, fetchedName: string | undefined): string {
  const hint = ref.meta.name?.trim() || fetchedName?.trim() || WEIXIN_DEFAULT_FILE_NAMES[ref.kind]!
  return hint
}

/**
 * The 16-byte AES key an inbound media item carries, from any of the three
 * encodings the platform uses (design spec §5.6): the item-level `aeskey` as
 * 32 hex chars, or `media.aes_key` as base64 decoding to 16 bytes, or to 32
 * bytes whose ASCII is 32 hex chars.
 * @param item - the `item_list` entry (`image_item` / `file_item` / `video_item`).
 * @returns the key bytes, or `undefined` when no encoding parses.
 */
export function parseInboundAesKey(item: Record<string, unknown>): Buffer | undefined {
  const dict = item as { aeskey?: unknown; media?: { aes_key?: unknown } }
  const directHex = typeof dict.aeskey === 'string' ? dict.aeskey.trim() : ''
  if (directHex !== '') {
    return /^[0-9a-fA-F]{32}$/u.test(directHex) ? Buffer.from(directHex, 'hex') : undefined
  }
  const encoded = typeof dict.media?.aes_key === 'string' && dict.media.aes_key.length % 4 === 0
    && /^[A-Za-z0-9+/]+={0,2}$/u.test(dict.media.aes_key)
    ? Buffer.from(dict.media.aes_key, 'base64')
    : undefined
  if (encoded === undefined) return undefined
  if (encoded.length === 16) return encoded
  if (encoded.length === 32 && /^[0-9a-fA-F]{32}$/u.test(encoded.toString('ascii'))) {
    return Buffer.from(encoded.toString('ascii'), 'hex')
  }
  return undefined
}

/**
 * The CDN download address of one inbound media item (design spec §4.5 /
 * §5.6). A `full_url` on the CDN host with its path under `/c2c/` is used as
 * the platform wrote it: real inbound messages carry a `taskid` beside
 * `encrypted_query_param`, and the self-assembled address has no `taskid`
 * (the CDN answers it HTTP 400). Any other `full_url` is ignored, and a
 * non-empty `encrypt_query_param` is then self-assembled onto the fixed CDN
 * download endpoint. When neither yields an address the item is refused — the
 * decoder renders the placeholder instead of downloading from an untrusted
 * address.
 * @param media - the `media` section of the item.
 * @returns the trusted download address, or `undefined`.
 */
export function resolveInboundDownloadUrl(media: Record<string, unknown>): string | undefined {
  const fullUrl = typeof media.full_url === 'string' ? media.full_url.trim() : ''
  if (fullUrl !== '') {
    const trusted = trustedInboundDownloadUrl(fullUrl)
    if (trusted !== undefined) return trusted
  }
  const query = typeof media.encrypt_query_param === 'string' ? media.encrypt_query_param.trim() : ''
  if (query !== '') {
    return `${WEIXIN_CDN_BASE}/download?encrypted_query_param=${encodeURIComponent(query)}`
  }
  return undefined
}

/**
 * The trust check of an inbound `full_url`: https, the CDN host, port 443 or
 * none, no user credentials, and a path under `/c2c/`.
 * @param fullUrl - the `full_url` of the `media` section, trimmed.
 * @returns the address as the platform wrote it, or `undefined` when it is
 *   not the CDN's.
 */
function trustedInboundDownloadUrl(fullUrl: string): string | undefined {
  let url: URL
  try {
    url = new URL(fullUrl)
  } catch {
    return undefined
  }
  if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== WEIXIN_CDN_HOST
    || (url.port !== '' && url.port !== '443') || url.username !== '' || url.password !== ''
    || !url.pathname.startsWith('/c2c/')) {
    return undefined
  }
  return url.toString()
}

/**
 * Decrypt one inbound media payload: AES-128-ECB with PKCS#7 padding, whose
 * removal node performs (the platform pads to 16-byte blocks, unlike the
 * wecom media's 32). The ciphertext must be a non-empty multiple of the block
 * size — anything else (and any wrong key) throws, and the route answers 500.
 * @param ciphertext - the downloaded bytes.
 * @param key - the 16-byte key.
 * @returns the plaintext.
 * @throws Error when the key size, the ciphertext size or the padding fails.
 */
export function decryptWeixinMedia(ciphertext: Uint8Array, key: Buffer): Buffer {
  if (key.length !== 16) {
    throw new Error(`weixin: the media key is ${key.length} bytes, need 16`)
  }
  if (ciphertext.byteLength === 0 || ciphertext.byteLength % 16 !== 0) {
    throw new Error(`weixin: the media ciphertext has ${ciphertext.byteLength} bytes, need a non-empty multiple of 16`)
  }
  const decipher = createDecipheriv('aes-128-ecb', key, null)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()])
}

/** Content type of a served resource, read from the registered file name or the element kind. */
function contentTypeOf(asset: WeixinMediaAsset): string {
  const extension = /\.([a-z0-9]+)$/iu.exec(asset.name ?? '')?.[1]?.toLowerCase()
  const table: Record<string, string> = {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
    bmp: 'image/bmp', mp4: 'video/mp4', mov: 'video/quicktime', mp3: 'audio/mpeg', m4a: 'audio/mp4',
    amr: 'audio/amr', wav: 'audio/wav', pdf: 'application/pdf',
    doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    txt: 'text/plain', zip: 'application/zip',
  }
  if (extension !== undefined && table[extension] !== undefined) return table[extension]!
  return asset.kind === 'image' ? 'image/png' : 'application/octet-stream'
}

/**
 * Upload one resource through the three steps and hand the send stage the
 * media object (design spec §5.9). The core calls this on a cache miss,
 * bounds the concurrency and cancels siblings through `ctx.signal`. The
 * resolved `key` is the JSON the send step embeds as the `media` field;
 * `extra` carries the padded and raw sizes plus the name the send step needs.
 * No `expiresAt` is set — the platform's download-parameter lifetime is
 * unproven (design spec §12 T9), and one turn is the only usage window the
 * adapter promises.
 * @param bot - the adapter (its API, media configuration).
 * @param ref - resource to upload (kind, source, name/MIME hints).
 * @param _scope - resource scope; the upload address is bot-scoped, which
   `WeixinBot.resourceScope` already encodes, so the request itself needs no scope.
 * @param ctx - prepare context: `fetch` for the bytes, cancellation.
 * @returns the resolved resource with the media object JSON.
 * @throws PlatformError `limit` past `media.maxUploadBytes`, `invalid` for a
 *   non-direct target or an unusable media object.
 */
export async function uploadResource(bot: WeixinBot, ref: ResourceRef, _scope: string, ctx: PrepareContext): Promise<ResolvedResource> {
  const target = ctx.target
  if (target.chat.type !== 'direct' || !target.chat.id.startsWith('user:')) {
    throw new PlatformError('invalid', `weixin: media uploads need a direct chat (got "${target.chat.id}")`, { published: 'no' })
  }
  const toUserId = target.chat.id.slice('user:'.length)
  const fetched = await ctx.fetch(ref.src, ctx.signal)
  ctx.signal.throwIfAborted()
  const bytes = fetched.data
  const maxUploadBytes = bot.config.media.maxUploadBytes
  if (bytes.byteLength > maxUploadBytes) {
    throw new PlatformError('limit', `weixin: the ${ref.kind} "${ref.src}" is ${bytes.byteLength} bytes, over the ${maxUploadBytes}-byte upload cap`, {
      published: 'no',
    })
  }
  const name = fileNameOf(ref, fetched.name)
  const fileKey = randomBytes(AES_KEY_BYTES).toString('hex')
  const aesKey = randomBytes(AES_KEY_BYTES)
  const rawMd5 = createHash('md5').update(bytes).digest('hex')
  const uploadUrl = await bot.api.getUploadUrl({
    toUserId,
    fileKey,
    aesKeyHex: aesKey.toString('hex'),
    mediaType: mediaTypeOf(ref.kind),
    rawSize: bytes.byteLength,
    rawMd5,
  }, ctx.signal)
  const encryptQueryParam = await bot.api.uploadCdn({
    url: uploadUrl,
    bytes,
    aesKey,
    idleTimeoutMs: bot.config.media.uploadIdleTimeoutMs,
    retries: bot.config.media.uploadRetries,
    signal: ctx.signal,
  })
  return {
    key: JSON.stringify({ encryptQueryParam, aesKey: aesKey.toString('hex') }),
    extra: {
      midSize: aesEcbPaddedSize(bytes.byteLength),
      rawSize: bytes.byteLength,
      name,
    },
  }
}

/** The media object one send step embeds in `item_list`, from a resolved `key` (design spec §4.5). */
export interface WeixinSendMedia {
  /** The CDN download parameter the upload answered. */
  encrypt_query_param: string
  /** The AES key: the 32-char hex key text, base64-encoded — the form the platform's own inbound messages carry. */
  aes_key: string
  /** The platform's cipher selector. */
  encrypt_type: 1
}

/**
 * Parse the resolved `key` back into the media object the send message
 * carries: the AES key is stored as hex and travels as base64 of that hex
 * (design spec §4.5, step three).
 * @param key - the `key` string `uploadResource` resolved.
 * @returns the media object.
 * @throws PlatformError `invalid` when the JSON or the hex key is unusable.
 */
export function mediaObjectOf(key: string): WeixinSendMedia {
  let parsed: unknown
  try {
    parsed = JSON.parse(key)
  } catch (cause: unknown) {
    throw new PlatformError('invalid', 'weixin: the media object of a resolved resource is not parsable JSON', { published: 'no', cause })
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new PlatformError('invalid', 'weixin: the media object of a resolved resource is not an object', { published: 'no' })
  }
  const candidate = parsed as { encryptQueryParam?: unknown; aesKey?: unknown }
  if (typeof candidate.encryptQueryParam !== 'string' || candidate.encryptQueryParam === ''
    || typeof candidate.aesKey !== 'string' || !/^[0-9a-fA-F]{32}$/u.test(candidate.aesKey)) {
    throw new PlatformError('invalid', 'weixin: the media object of a resolved resource carries no usable key pair', {
      published: 'no',
    })
  }
  return {
    encrypt_query_param: candidate.encryptQueryParam,
    aes_key: Buffer.from(candidate.aesKey, 'utf8').toString('base64'),
    encrypt_type: 1,
  }
}

/**
 * Resolve the media of one inbound item for the decoder: the key and the
 * download address must both parse; a failure names which side failed so the
 * decoder can render its placeholder and warn.
 * @param item - the `item_list` entry.
 * @param kind - the element kind the item maps to.
 * @param name - the platform file name of a `file` item.
 * @param expiresAt - registration expiry (ms epoch).
 * @returns the asset to register, or the failure side.
 */
export function resolveInboundMedia(
  item: Record<string, unknown>,
  kind: ResourceKind,
  name: string | undefined,
  expiresAt: number,
): { asset: WeixinMediaAsset } | { failure: InboundMediaFailure } {
  const aesKey = parseInboundAesKey(item)
  if (aesKey === undefined) return { failure: 'key' }
  const media = typeof item.media === 'object' && item.media !== null && !Array.isArray(item.media)
    ? item.media as Record<string, unknown>
    : {}
  const downloadUrl = resolveInboundDownloadUrl(media)
  if (downloadUrl === undefined) return { failure: 'url' }
  return { asset: { downloadUrl, aesKey, kind, ...(name === undefined ? {} : { name }), expiresAt } }
}

/**
 * Serve one registered resource (design spec §5.9): download the ciphertext
 * from the fixed CDN host under the inbound byte cap, decrypt it and answer a
 * `Response`. A missing or expired registration, a refused download or a body
 * past the cap answers 404 (the im host reports the resource as unavailable
 * without disturbing the message text); a ciphertext that does not decrypt
 * answers 500 — that is a mismatch the platform should not produce.
 * @param bot - the adapter (its registrations, HTTP transport, inbound cap).
 * @param msgid - the message id of the URL path.
 * @param index - the resource index of the URL path.
 * @param signal - cancellation of the download.
 * @returns the decrypted bytes with their content type, or a 404 / 500 response.
 */
export async function serveMediaResource(bot: WeixinBot, msgid: string, index: number, signal?: AbortSignal): Promise<Response> {
  const asset = bot.media.assetsOf(msgid)[index]
  if (asset === undefined || asset.expiresAt <= Date.now()) {
    return new Response('weixin media expired or unknown', { status: 404 })
  }
  let ciphertext: Uint8Array
  try {
    ciphertext = await bot.api.downloadMedia({
      url: asset.downloadUrl,
      maxBytes: bot.config.media.maxInboundBytes,
      ...(signal === undefined ? {} : { signal }),
    })
  } catch (error: unknown) {
    bot.ctx.logger.warn('weixin: the media download of message %s resource %d failed: %s',
      msgid, index, error instanceof Error ? error.message : String(error))
    return new Response('weixin media download failed', { status: 404 })
  }
  let plaintext: Buffer
  try {
    plaintext = decryptWeixinMedia(ciphertext, asset.aesKey)
  } catch (error: unknown) {
    bot.ctx.logger.warn('weixin: the media decryption of message %s resource %d failed: %s',
      msgid, index, error instanceof Error ? error.message : String(error))
    return new Response('weixin media decryption failed', { status: 500 })
  }
  return new Response(new Uint8Array(plaintext), { headers: { 'content-type': contentTypeOf(asset) } })
}

/**
 * The internal-route entry. The message id path parameter is decoded first:
 * `mediaUrlOf` writes it percent-encoded, and the core's internal router
 * hands path segments over as the URL carries them. The index path parameter
 * must be plain decimal digits (design spec §5.9: a non-negative integer, or
 * 404) — `Number()` alone would accept `1e3`, `0x10` or ` 5 `.
 * @param bot - the adapter.
 * @param msgid - the message id path parameter.
 * @param indexRaw - the index path parameter as the URL carried it.
 * @param signal - cancellation of the download.
 * @returns the resource response, or a 404 for a malformed index.
 */
export async function serveMediaRoute(bot: WeixinBot, msgid: string, indexRaw: string, signal?: AbortSignal): Promise<Response> {
  if (!/^\d+$/u.test(indexRaw)) return new Response('weixin media index invalid', { status: 404 })
  return await serveMediaResource(bot, decodeRouteSegment(msgid), Number(indexRaw), signal)
}

/**
 * Decode one path parameter of the internal route. A platform message id
 * contains `@` (`<digits>@weclaw_<n>_<ms>`), which `mediaUrlOf` writes as
 * `%40`; the media registration is keyed by the decoded id.
 * @param segment - the path parameter as the internal route received it.
 * @returns the decoded segment, or the segment as received when it is not
 *   valid percent-encoding.
 */
function decodeRouteSegment(segment: string): string {
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}

/**
 * The internal `satori:` URL of one registered media resource
 * (`satori:weixin/<selfId>/messages/<msgid>/resources/<index>`).
 * @param bot - the adapter (its `satori:` URL base).
 * @param msgid - the platform message id.
 * @param index - the resource index within the message.
 * @returns the internal URL the internal route serves.
 */
export function mediaUrlOf(bot: WeixinBot, msgid: string, index: number): string {
  return bot.getInternalUrl(`/messages/${encodeURIComponent(msgid)}/resources/${index}`)
}
