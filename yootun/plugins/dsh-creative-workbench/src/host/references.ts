/**
 * 参考图解析（实施单 §1.4/§3.5）：按用户顺序处理上传 data URI 与本机图库引用，
 * 图库只认内部 AssetId 并经注入的只读原图访问器读取，绝不读任意路径或远端。
 * 校验链逐层真实：封闭形态、严格 Base64（规范编码往返）、格式签名、多帧伪装
 * （APNG/MPO）、MIME 一致、注入解码器完整解码、边长与解码像素预算、透明背景
 * 的 alpha 要求、解码内容 sha256 逐项去重。解码能力是必需注入接口——本模块
 * 不含解码实现也不引入依赖，缺失时在装配处显式提供，不以任何轻量检测冒充
 * 「可解码」。产出有序 data URI 与摘要，全部通过才返回，任何失败整组拒绝并
 * 逐项给原因；诊断与摘要绝不含 Base64、URL 或路径。
 * @module
 */
import { createHash } from 'node:crypto'
import { CreativeInputError, type CreativeInputErrorCode, type CreativeInputErrorDetails, type CreativeInputFailure } from './catalog.ts'
import { isAssetId, type AssetId } from './ids.ts'
import { REFERENCES_MAX } from './model.ts'

/** 参考图支持的位图 MIME（V1 仅 PNG/JPEG；SVG 与其他格式一律拒绝）。 */
export type CreativeReferenceMime = 'image/png' | 'image/jpeg'

/** 解码器必须报告的真实测量：失败即抛错，绝不返回猜测值。 */
export interface CreativeDecodedImage {
  readonly width: number
  readonly height: number
  /** 是否带透明通道（PNG alpha 或等价能力）；JPEG 恒为 `false`。 */
  readonly hasAlpha: boolean
}

/**
 * 必需注入的解码接口（装配处提供；本模块不实现解码、不引入依赖）。实现必须
 * 完整解码入参字节并对截断、伪格式、多帧伪装抛错；成功返回真实宽高与 alpha。
 */
export interface CreativeImageDecoder {
  /** @param bytes - the raw image bytes（已过签名与多帧检测）。 @returns the measured image. @throws 当字节不可完整解码。 */
  decode(bytes: Uint8Array): Promise<CreativeDecodedImage>
}

/** 一份已校验归属的本机原图（由访问器实现者保证只读与员工归属）。 */
export interface CreativeOriginalImage {
  readonly bytes: Uint8Array
  readonly mime: CreativeReferenceMime
}

/**
 * 必需注入的只读原图访问器：图库引用按内部 AssetId 读取已登记原件。实现者
 * 负责员工归属校验；`CREATIVE_ASSET_NOT_FOUND`（不泄露存在性）之外的路由层
 * 失败按 `CREATIVE_INPUT_SOURCE_FAILED` 投影。
 */
export interface CreativeReferenceSource {
  /** @param assetId - the validated internal asset id. @returns the original bytes with their true MIME. @throws 当记录未知或读取失败。 */
  readOriginal(assetId: AssetId): Promise<CreativeOriginalImage>
}

/** 注入的参考图预算（来自插件 Config；不硬编码业务上限）。 */
export interface CreativeReferenceLimits {
  /** 单张原始字节上限（Base64 展开后按本值推入请求预算）。 */
  readonly maxBytesPerImage: number
  /** 单张解码像素上限（宽×高）。 */
  readonly maxDecodedPixels: number
}

/** 一条参考图输入：上传 data URI 或图库引用；不收 url/path/tool/employeeId。 */
export type CreativeReferenceInput =
  | { readonly kind: 'inline'; readonly dataUri: string }
  | { readonly kind: 'gallery'; readonly assetId: AssetId }

/** 解析依赖：解码器、只读访问器、预算与透明背景的 alpha 要求全部显式注入。 */
export interface ResolveReferencesDeps {
  readonly decoder: CreativeImageDecoder
  readonly source: CreativeReferenceSource
  readonly limits: CreativeReferenceLimits
  /** 透明背景要求全部参考图带透明通道时为 `true`（由 spec 驱动）。 */
  readonly requireAlphaOnAll: boolean
}

/** 解析结果：有序摘要、通道 image 字段值与预算计量中间值。 */
export interface ResolvedReferences {
  /** 用户顺序的参考张数（0–5）。 */
  readonly count: number
  /** 有序解码内容 sha256 hex；上层意图摘要的唯一参考素材。 */
  readonly digests: readonly string[]
  /** 通道 image 字段值：0 张 `null`（省略键）、1 张单字符串、2–5 张有序数组。 */
  readonly image: string | readonly string[] | null
  /** 每张 data URI 的 UTF-8 字节数（请求预算计量的中间值）。 */
  readonly dataUriByteLengths: readonly number[]
  /** 每张是否带透明通道（解码器实测）。 */
  readonly alphaFlags: readonly boolean[]
}

/** 上传 data URI 的封闭形态：仅 PNG/JPEG、Base64 字符集、padding 至多两枚且居尾。 */
const DATA_URI_SHAPE = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/]+={0,2})$/u

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const entry of Object.values(value)) deepFreeze(entry)
    Object.freeze(value)
  }
  return value
}

// ---------------------------------------------------------------------------
// 第一步：同步形态收窄。
// ---------------------------------------------------------------------------

/** 收窄单条输入；不满足封闭形态返回 `undefined`（不回显原值）。 */
function narrowOne(item: unknown): CreativeReferenceInput | undefined {
  if (typeof item !== 'object' || item === null || Array.isArray(item)) return undefined
  const record = item as Record<string, unknown>
  const keys = Object.keys(record).sort()
  if (record['kind'] === 'inline') {
    if (keys.length !== 2 || keys[0] !== 'dataUri' || keys[1] !== 'kind') return undefined
    const dataUri = record['dataUri']
    return typeof dataUri === 'string' && DATA_URI_SHAPE.test(dataUri)
      ? { kind: 'inline', dataUri }
      : undefined
  }
  if (record['kind'] === 'gallery') {
    if (keys.length !== 2 || keys[0] !== 'assetId' || keys[1] !== 'kind') return undefined
    const assetId = record['assetId']
    return typeof assetId === 'string' && isAssetId(assetId)
      ? { kind: 'gallery', assetId }
      : undefined
  }
  return undefined
}

/**
 * 同步收窄参考图数组：整体须为有序数组，前 {@linkcode REFERENCES_MAX} 条逐项
 * 过封闭形态（多余键、未知 kind、坏 assetId、坏 data URI 一律拒绝），超出部分
 * 整体标记 `too_many` 不解析内容。返回冻结输入，供 {@linkcode resolveReferences}。
 * @param raw - the create action's raw references value.
 * @returns the frozen narrowed inputs.
 * @throws `CreativeInputError`（`CREATIVE_INPUT_INVALID`）当非数组或存在逐项失败（details.failures 全量指认）。
 */
export function parseReferenceInputs(raw: unknown): readonly CreativeReferenceInput[] {
  if (!Array.isArray(raw)) throw new CreativeInputError('CREATIVE_INPUT_INVALID', 'references must be an ordered array')
  const inputs: CreativeReferenceInput[] = []
  const failures: CreativeInputFailure[] = []
  raw.forEach((item, index) => {
    if (index >= REFERENCES_MAX) {
      failures.push({ index, reason: 'too_many' })
      return
    }
    const narrowed = narrowOne(item)
    if (narrowed === undefined) failures.push({ index, reason: 'malformed' })
    else inputs.push(narrowed)
  })
  if (failures.length > 0) {
    throw new CreativeInputError('CREATIVE_INPUT_INVALID', 'one or more references are malformed', { failures })
  }
  return deepFreeze(inputs)
}

// ---------------------------------------------------------------------------
// 字节层轻量检测（真实判据；完整解码仍必须经注入的解码器）。
// ---------------------------------------------------------------------------

/** 按签名识别 PNG/JPEG；其他一切（SVG、GIF、WebP、文本）返回 `undefined`。 */
function detectImageFormat(bytes: Uint8Array): 'png' | 'jpeg' | undefined {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) return 'png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg'
  return undefined
}

/** 以纯 Uint8Array 读大端 uint32；越界返回 0（调用方已保证读取窗口）。 */
function readU32(bytes: Uint8Array, offset: number): number {
  const b0 = bytes[offset]
  const b1 = bytes[offset + 1]
  const b2 = bytes[offset + 2]
  const b3 = bytes[offset + 3]
  if (b0 === undefined || b1 === undefined || b2 === undefined || b3 === undefined) return 0
  return ((b0 << 24) | (b1 << 16) | (b2 << 8) | b3) >>> 0
}

/** PNG 是否携带 APNG 动图块（`acTL`）；块遍历遇到 IDAT 即止（规范要求 acTL 在首个 IDAT 前）。 */
function pngIsMultiFrame(bytes: Uint8Array): boolean {
  let pos = 8
  while (pos + 12 <= bytes.length) {
    const length = readU32(bytes, pos)
    if (length > bytes.length - pos - 12) return false
    const t0 = bytes[pos + 4]
    const t1 = bytes[pos + 5]
    const t2 = bytes[pos + 6]
    const t3 = bytes[pos + 7]
    if (t0 === undefined || t1 === undefined || t2 === undefined || t3 === undefined) return false
    const type = String.fromCharCode(t0, t1, t2, t3)
    if (type === 'acTL') return true
    if (type === 'IDAT') return false
    pos += 12 + length
  }
  return false
}

function isSofMarker(marker: number): boolean {
  return (marker & 0xf0) === 0xc0 && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
}

/** JPEG 是否多帧（MPO）：按 marker 段遍历统计 SOF；EXIF 缩略图在 APP1 段内不计数。 */
function jpegIsMultiFrame(bytes: Uint8Array): boolean {
  let pos = 2
  let sofCount = 0
  while (pos + 1 < bytes.length) {
    const byte = bytes[pos]
    if (byte === undefined) return false
    if (byte !== 0xff) {
      pos += 1
      continue
    }
    const marker = bytes[pos + 1]
    if (marker === undefined) return false
    if (marker === 0xff || marker === 0x00) {
      pos += 1
      continue
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
      pos += 2
      continue
    }
    if (pos + 4 > bytes.length) return false
    const lengthHigh = bytes[pos + 2]
    const lengthLow = bytes[pos + 3]
    if (lengthHigh === undefined || lengthLow === undefined) return false
    const segmentLength = (lengthHigh << 8) | lengthLow
    if (isSofMarker(marker)) {
      sofCount += 1
      if (sofCount > 1) return true
    }
    if (marker === 0xda) {
      // SOS 头之后是熵编码数据：FF 均被填充，裸 `FF D9` 只能是 EOI；没有 EOI 交给解码器拒绝。
      let cursor = pos + 2 + segmentLength
      let eoiFound = false
      while (cursor + 1 < bytes.length) {
        const current = bytes[cursor]
        const next = bytes[cursor + 1]
        if (current === 0xff && next === 0xd9) {
          eoiFound = true
          break
        }
        cursor += 1
      }
      if (!eoiFound) return false
      pos = cursor + 2
      continue
    }
    pos += 2 + segmentLength
  }
  return false
}

// ---------------------------------------------------------------------------
// data URI 与摘要。
// ---------------------------------------------------------------------------

interface DecodedInline {
  readonly mime: CreativeReferenceMime
  readonly bytes: Uint8Array
}

/** 严格解码 data URI：形态正则 + 规范 Base64 往返一致；任何偏差返回 `undefined`。 */
function decodeInline(dataUri: string): DecodedInline | undefined {
  const match = DATA_URI_SHAPE.exec(dataUri)
  if (match === null) return undefined
  const subtype = match[1]
  const payload = match[2]
  if (subtype === undefined || payload === undefined) return undefined
  const bytes = Buffer.from(payload, 'base64')
  if (bytes.length === 0 || bytes.toString('base64') !== payload) return undefined
  return { mime: subtype === 'png' ? 'image/png' : 'image/jpeg', bytes }
}

function encodeDataUri(mime: CreativeReferenceMime, bytes: Uint8Array): string {
  return `data:${mime};base64,${Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')}`
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

// ---------------------------------------------------------------------------
// 第二步：逐项校验与有序装配。
// ---------------------------------------------------------------------------

/** 单项结果：失败带稳定码类别与原因 slug；成功带全部计量产物。 */
type ItemOutcome =
  | {
    readonly ok: true
    readonly digest: string
    readonly dataUri: string
    readonly byteLength: number
    readonly hasAlpha: boolean
  }
  | {
    readonly ok: false
    readonly reason: string
    readonly category: CreativeInputErrorCode
    readonly limit?: number
  }

function failure(reason: string, category: CreativeInputErrorCode, limit?: number): ItemOutcome {
  return limit === undefined ? { ok: false, reason, category } : { ok: false, reason, category, limit }
}

/** 不泄露存在性之外：访问器的 NOT_FOUND 归 unavailable，其余归 source_error。 */
const ASSET_NOT_FOUND_CODE = 'CREATIVE_ASSET_NOT_FOUND'

async function resolveOne(input: CreativeReferenceInput, deps: ResolveReferencesDeps): Promise<ItemOutcome> {
  let bytes: Uint8Array
  let declaredMime: CreativeReferenceMime
  let dataUri: string
  if (input.kind === 'inline') {
    const decoded = decodeInline(input.dataUri)
    if (decoded === undefined) return failure('malformed', 'CREATIVE_INPUT_INVALID')
    bytes = decoded.bytes
    declaredMime = decoded.mime
    dataUri = input.dataUri
  } else {
    try {
      const original = await deps.source.readOriginal(input.assetId)
      bytes = original.bytes
      declaredMime = original.mime
    } catch (error) {
      const storeCode = (error as { code?: unknown }).code
      return storeCode === ASSET_NOT_FOUND_CODE
        ? failure('unavailable', 'CREATIVE_INPUT_ASSET_UNAVAILABLE')
        : failure('source_error', 'CREATIVE_INPUT_SOURCE_FAILED')
    }
    dataUri = encodeDataUri(declaredMime, bytes)
  }

  if (bytes.length === 0) return failure('malformed', 'CREATIVE_INPUT_INVALID')
  if (bytes.length > deps.limits.maxBytesPerImage) {
    return failure('too_large', 'CREATIVE_INPUT_TOO_LARGE', deps.limits.maxBytesPerImage)
  }
  const format = detectImageFormat(bytes)
  if (format === undefined) return failure('unsupported_format', 'CREATIVE_INPUT_UNDECODABLE')
  const declaredSubtype = declaredMime === 'image/png' ? 'png' : 'jpeg'
  if (format !== declaredSubtype) return failure('mime_mismatch', 'CREATIVE_INPUT_UNDECODABLE')
  if (format === 'png' ? pngIsMultiFrame(bytes) : jpegIsMultiFrame(bytes)) {
    return failure('multi_frame', 'CREATIVE_INPUT_UNDECODABLE')
  }

  let decodedImage: CreativeDecodedImage
  try {
    decodedImage = await deps.decoder.decode(bytes)
  } catch {
    return failure('undecodable', 'CREATIVE_INPUT_UNDECODABLE')
  }
  const width = decodedImage.width
  const height = decodedImage.height
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return failure('undecodable', 'CREATIVE_INPUT_UNDECODABLE')
  }
  if (width * height > deps.limits.maxDecodedPixels) {
    return failure('too_many_pixels', 'CREATIVE_INPUT_TOO_LARGE', deps.limits.maxDecodedPixels)
  }
  if (deps.requireAlphaOnAll && !decodedImage.hasAlpha) return failure('alpha_required', 'CREATIVE_INPUT_INVALID')

  return {
    ok: true,
    digest: sha256Hex(bytes),
    dataUri,
    byteLength: Buffer.byteLength(dataUri, 'utf8'),
    hasAlpha: decodedImage.hasAlpha,
  }
}

/** 顶层稳定码按可修复性取优先：内容非法优先于尺寸、不可用与来源失败。 */
const CODE_PRIORITY: readonly CreativeInputErrorCode[] = [
  'CREATIVE_INPUT_INVALID',
  'CREATIVE_INPUT_UNDECODABLE',
  'CREATIVE_INPUT_TOO_LARGE',
  'CREATIVE_INPUT_ASSET_UNAVAILABLE',
  'CREATIVE_INPUT_SOURCE_FAILED',
]

/**
 * 按用户顺序解析全部参考图：图库引用与解码可乱序完成，产物一律按输入顺序装
 * 配；解码内容 sha256 判重复（第二处起拒绝）；全部通过才返回冻结结果，任何
 * 逐项失败整组拒绝（details.failures 全量逐项说明）。没有部分接受形态，也绝
 * 不为规避体积预算拆分请求。
 * @param inputs - the narrowed inputs（`parseReferenceInputs` 的产物）。
 * @param deps - injected decoder, read-only source, limits and alpha requirement.
 * @returns the frozen ordered resolution.
 * @throws `CreativeInputError` 当张数越界或存在逐项失败。
 */
export async function resolveReferences(
  inputs: readonly CreativeReferenceInput[],
  deps: ResolveReferencesDeps,
): Promise<ResolvedReferences> {
  if (inputs.length > REFERENCES_MAX) {
    throw new CreativeInputError('CREATIVE_INPUT_INVALID', `references accept at most ${REFERENCES_MAX} entries`)
  }
  // 图库读取与解码并发进行，结果按下标装配，完成顺序不影响用户顺序。
  const outcomes = await Promise.all(inputs.map((input) => resolveOne(input, deps)))

  const failures: Array<{ failure: CreativeInputFailure; category: CreativeInputErrorCode; limit?: number }> = []
  const pushFailure = (failure: CreativeInputFailure, category: CreativeInputErrorCode, limit?: number): void => {
    failures.push(limit === undefined ? { failure, category } : { failure, category, limit })
  }
  const digests: string[] = []
  const images: string[] = []
  const byteLengths: number[] = []
  const alphaFlags: boolean[] = []
  const seenDigests = new Set<string>()
  outcomes.forEach((outcome, index) => {
    if (!outcome.ok) {
      pushFailure({ index, reason: outcome.reason }, outcome.category, outcome.limit)
      return
    }
    if (seenDigests.has(outcome.digest)) {
      pushFailure({ index, reason: 'duplicate' }, 'CREATIVE_INPUT_INVALID')
      return
    }
    seenDigests.add(outcome.digest)
    digests.push(outcome.digest)
    images.push(outcome.dataUri)
    byteLengths.push(outcome.byteLength)
    alphaFlags.push(outcome.hasAlpha)
  })

  if (failures.length > 0) {
    const code = CODE_PRIORITY.find((candidate) => failures.some((item) => item.category === candidate)) ?? 'CREATIVE_INPUT_INVALID'
    const firstLimited = failures.find((item) => item.limit !== undefined)
    const details: CreativeInputErrorDetails = {
      failures: failures.map((item) => item.failure),
      ...(firstLimited?.limit !== undefined ? { limit: firstLimited.limit } : {}),
    }
    throw new CreativeInputError(code, 'one or more references were rejected', details)
  }

  const count = inputs.length
  return deepFreeze({
    count,
    digests: deepFreeze(digests),
    image: count === 0 ? null : count === 1 ? (images[0] ?? null) : deepFreeze(images),
    dataUriByteLengths: deepFreeze(byteLengths),
    alphaFlags: deepFreeze(alphaFlags),
  })
}
