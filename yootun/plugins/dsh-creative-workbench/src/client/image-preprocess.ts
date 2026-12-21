/**
 * 创作台参考图安全预处理（1221 实施单）：本机选择、拖入、粘贴的 JPEG/PNG
 * 原文件在传 Host 前按需等比缩小、压缩。设计要点（2026-12-21 阻断修复）：
 *
 * - **原件安全限额与输出目标分离**：超大面积原件（像素炸弹）按字节级图像头
 *   在任何位图分配前拒绝（{@linkcode SOURCE_PIXEL_CEILING}，覆盖常见 24/48MP
 *   相机输出，64MP RGBA 位图约 256 MiB 为渲染进程可承受上限）；常见大图
 *   （如 6000×4000 的 24MP、12000×1800 的 21.6MP）不是拒绝理由，而是等比缩
 *   到输出目标内：宽×高 ≤ 16_777_216 且最长边 ≤ 8192（目标尺寸向下取整并在
 *   乘积上复核，四舍五入不越限）。
 * - **元数据前置，不做原图全量位图**：尺寸、PNG alpha 通道（IHDR 色类型 +
 *   tRNS 块）、JPEG EXIF 方向（APP1/IFD0 tag 0x0112）全部从字节解析——快路径
 *   与缩放目标计算不解码原图；需要重编码时经
 *   `createImageBitmap(blob, { imageOrientation, resizeWidth, resizeHeight })`
 *   解码即缩放到目标尺寸，不产生全尺寸中间位图，画布只在目标尺寸上分配。
 * - **两级字节门**：先压向提交目标（默认 3 MiB），阶梯走到长边 256 底线仍不
 *   达标时再以提交硬门（默认 4 MiB，Host 独立校验同值）重试一轮——难压缩的
 *   RGBA 大图、高噪照片在硬门内放行，绝不因固定底线拒绝允许范围内的常规有
 *   效照片；两轮都失败才按 `still_too_large` 拒绝。JPEG 走质量阶梯再缩尺寸、
 *   PNG 只缩尺寸；不裁剪、不拉伸、不隐式转格式、不隐式丢图；EXIF 方向按感
 *   知轴转正后编码，PNG alpha 原样保留（透明参考不因压缩丢透明）。
 * - 已合规的图原样通过（零重编码、零降质）。原图内容摘要（sha256 hex）随结
 *   果返回：仅当实际发生缩放/重编码时由提交方作为 `sourceDigest` 声明——浏
 *   览器与 Host 重编码字节不同，同一大图从图库与本机各选一次的去重靠它辅助
 *   归并；它内容不可信，不进幂等摘要。调用方控制并发并在移除/清空/换代后停
 *   止启动剩余原件的处理；本模块自身在 finally 中关闭全部 ImageBitmap。
 * @module
 */
import { digestHexOf } from './references.ts'

/** 预处理预算（来自 bootstrap 投影与提交目标常量；全部正整数）。 */
export interface PreprocessLimits {
  /** 原文件字节上限（超限不再处理，直接拒绝）。 */
  readonly maxSourceBytes: number
  /** 提交目标字节（第一轮压缩目标；Host 独立校验上限由 admission 承载）。 */
  readonly targetBytesPerImage: number
  /** 提交硬门字节（第二轮放宽目标；等于 Host 独立校验的单张上限）。 */
  readonly maxAdmissionBytes: number
  /** 输出像素上限（宽×高）：输出目标而非原件拒绝线。 */
  readonly maxDecodedPixels: number
  /** 输出最长边像素上限。 */
  readonly maxEdge: number
}

/** 一次预处理的结果：提交 Blob、是否重编码与提交内容的真实测量。 */
export interface PreparedImage {
  /** 提交内容（原样 `File` 或处理后的 Blob）；`dataUriOf` 只对它编码。 */
  readonly blob: Blob
  /** 是否实际执行了缩放/重编码；`true` 时 `sourceDigest` 由提交方声明。 */
  readonly processed: boolean
  readonly width: number
  readonly height: number
  readonly hasAlpha: boolean
  /** 原图内容摘要（sha256 小写 hex；从原文件字节实测）。 */
  readonly sourceDigest: string
}

/** 预处理失败的稳定拒绝码（词典 `ref.notice*` 按码映射；语义见各分支）。 */
export type PreprocessRejectCode =
  | 'unsupported_format'
  | 'empty_file'
  | 'too_large'
  | 'too_many_pixels'
  | 'multi_frame'
  | 'undecodable'
  | 'still_too_large'

/** 预处理失败（稳定 `code`；消息为静态诊断文本，不含图片内容）。 */
export class PreprocessError extends Error {
  /** Fixed stable code; callers localize and branch from this, never from the message. */
  readonly code: PreprocessRejectCode

  /** @param code - the stable rejection code. @param message - static diagnostic text. */
  constructor(code: PreprocessRejectCode, message: string) {
    super(message)
    this.name = 'PreprocessError'
    this.code = code
  }
}

/**
 * 原件像素安全上限（宽×高）：像素炸弹的字节级拦截线，在任何位图分配之前生
 * 效。覆盖常见 24MP/48MP 相机输出并留余量（64MP RGBA 位图约 256 MiB，渲染进
 * 程可承受）；超过即按 `too_many_pixels` 拒绝，不是输出目标。
 */
const SOURCE_PIXEL_CEILING = 64_000_000

/** 缩尺寸阶梯的绝对下限（最长边像素）：到达后两轮目标都不达标才拒绝。 */
const MIN_EDGE = 256

/** JPEG 压缩的质量降档阶梯；阶梯尽头仍超目标才缩尺寸。 */
const JPEG_QUALITY_LADDER = [0.85, 0.7, 0.55, 0.4] as const

// ---------------------------------------------------------------------------
// 字节级防线与图像头解析（分配前的全部判据）。
// ---------------------------------------------------------------------------

/** PNG 是否携带 APNG 动图块（`acTL`）；块遍历遇到 IDAT 即止（规范要求 acTL 在首个 IDAT 前）。 */
export function pngIsMultiFrame(bytes: Uint8Array): boolean {
  let pos = 8
  while (pos + 12 <= bytes.length) {
    const length = (bytes[pos] ?? 0) * 0x01000000 + (bytes[pos + 1] ?? 0) * 0x00010000 + (bytes[pos + 2] ?? 0) * 0x00000100 + (bytes[pos + 3] ?? 0)
    if (length > bytes.length - pos - 12) return false
    const type = String.fromCharCode(bytes[pos + 4] ?? 0, bytes[pos + 5] ?? 0, bytes[pos + 6] ?? 0, bytes[pos + 7] ?? 0)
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
export function jpegIsMultiFrame(bytes: Uint8Array): boolean {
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
    const segmentLength = (bytes[pos + 2] ?? 0) * 256 + (bytes[pos + 3] ?? 0)
    if (isSofMarker(marker)) {
      sofCount += 1
      if (sofCount > 1) return true
    }
    if (marker === 0xda) {
      // SOS 头之后是熵编码数据：FF 均被填充，裸 `FF D9` 只能是 EOI；没有 EOI 交给解码器拒绝。
      let cursor = pos + 2 + segmentLength
      let eoiFound = false
      while (cursor + 1 < bytes.length) {
        if (bytes[cursor] === 0xff && bytes[cursor + 1] === 0xd9) {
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

/** 一个图像头的解析事实（全部来自字节，位图分配前可得）。 */
interface ImageHeader {
  readonly format: 'png' | 'jpeg'
  /** 存储栅格尺寸（未按 EXIF 方向转置）。 */
  readonly storageWidth: number
  readonly storageHeight: number
  /** 是否携带 alpha 通道（PNG IHDR 色类型/tRNS；JPEG 恒 false）。 */
  readonly hasAlpha: boolean
  /** JPEG EXIF 方向值（1–8；缺失 1）。 */
  readonly orientation: number
}

/** PNG 是否在任何 chunk 携带 `tRNS`（palette/灰度/真彩色的透明信息块）。 */
function pngHasTransparencyChunk(bytes: Uint8Array): boolean {
  let pos = 8
  while (pos + 12 <= bytes.length) {
    const length = (bytes[pos] ?? 0) * 0x01000000 + (bytes[pos + 1] ?? 0) * 0x00010000 + (bytes[pos + 2] ?? 0) * 0x00000100 + (bytes[pos + 3] ?? 0)
    if (length > bytes.length - pos - 12) return false
    const type = String.fromCharCode(bytes[pos + 4] ?? 0, bytes[pos + 5] ?? 0, bytes[pos + 6] ?? 0, bytes[pos + 7] ?? 0)
    if (type === 'tRNS') return true
    if (type === 'IDAT') {
      // tRNS 规范上须在首个 IDAT 前；越过 IDAT 后继续扫是廉价兜底，此处直接停。
      return false
    }
    pos += 12 + length
  }
  return false
}

/** 按 IHDR 色类型与 tRNS 判定 PNG 是否携带 alpha 通道。 */
function pngHasAlphaChannel(bytes: Uint8Array): boolean {
  const colorType = bytes[25]
  if (colorType === undefined) return false
  if (colorType === 4 || colorType === 6) return true
  if (colorType === 0 || colorType === 2 || colorType === 3) return pngHasTransparencyChunk(bytes)
  return false
}

/** 从 APP1 EXIF 的 IFD0 解析 `orientation`（tag 0x0112）；缺失或不可解析返回 1。 */
function jpegExifOrientation(bytes: Uint8Array): number {
  let pos = 2
  while (pos + 4 <= bytes.length) {
    const byte = bytes[pos]
    if (byte === undefined) return 1
    if (byte !== 0xff) {
      pos += 1
      continue
    }
    const marker = bytes[pos + 1]
    if (marker === undefined || marker === 0xff || marker === 0x00) {
      pos += 1
      continue
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
      pos += 2
      continue
    }
    if (marker === 0xda) return 1
    if (pos + 4 > bytes.length) return 1
    const segmentLength = (bytes[pos + 2] ?? 0) * 256 + (bytes[pos + 3] ?? 0)
    if (marker === 0xe1 && segmentLength >= 8) {
      const start = pos + 4
      // 'Exif\0\0' 签名后是 TIFF 头：字节序 + 0x2A + IFD0 偏移。
      const sig = String.fromCharCode(bytes[start] ?? 0, bytes[start + 1] ?? 0, bytes[start + 2] ?? 0, bytes[start + 3] ?? 0)
      if (sig === 'Exif' && bytes[start + 4] === 0x00 && bytes[start + 5] === 0x00) {
        const tiff = start + 6
        const order = String.fromCharCode(bytes[tiff] ?? 0, bytes[tiff + 1] ?? 0)
        if (order === 'II' || order === 'MM') {
          const little = order === 'II'
          const readU16 = (offset: number): number => {
            const b0 = bytes[offset]
            const b1 = bytes[offset + 1]
            if (b0 === undefined || b1 === undefined) return 0
            return little ? b0 | (b1 << 8) : (b0 << 8) | b1
          }
          const readU32 = (offset: number): number => {
            return little
              ? (readU16(offset) | (readU16(offset + 2) << 16)) >>> 0
              : ((readU16(offset) << 16) | readU16(offset + 2)) >>> 0
          }
          if (readU16(tiff + 2) !== 0x2a) return 1
          const ifdOffset = readU32(tiff + 4)
          const entryCount = readU16(tiff + ifdOffset)
          for (let entry = 0; entry < entryCount; entry += 1) {
            const at = tiff + ifdOffset + 2 + entry * 12
            if (readU16(at) === 0x0112) {
              const orientation = readU16(at + 8)
              return orientation >= 1 && orientation <= 8 ? orientation : 1
            }
          }
          return 1
        }
      }
    }
    pos += 2 + segmentLength
  }
  return 1
}

/** 解析图像头：签名之后、位图分配之前的全部事实；头不完整按损坏拒绝。 */
function parseImageHeader(bytes: Uint8Array, format: 'png' | 'jpeg'): ImageHeader {
  if (format === 'png') {
    if (bytes.length < 26) throw new PreprocessError('undecodable', 'the PNG header is truncated')
    const width = (bytes[16] ?? 0) * 0x01000000 + (bytes[17] ?? 0) * 0x00010000 + (bytes[18] ?? 0) * 0x00000100 + (bytes[19] ?? 0)
    const height = (bytes[20] ?? 0) * 0x01000000 + (bytes[21] ?? 0) * 0x00010000 + (bytes[22] ?? 0) * 0x00000100 + (bytes[23] ?? 0)
    if (width < 1 || height < 1) throw new PreprocessError('undecodable', 'the PNG header does not declare positive pixel dimensions')
    return { format, storageWidth: width, storageHeight: height, hasAlpha: pngHasAlphaChannel(bytes), orientation: 1 }
  }
  // JPEG：扫 SOF 段取存储尺寸；EXIF 方向按 APP1/IFD0 解析。
  let pos = 2
  let width = 0
  let height = 0
  while (pos + 4 <= bytes.length) {
    const byte = bytes[pos]
    if (byte === undefined) break
    if (byte !== 0xff) {
      pos += 1
      continue
    }
    const marker = bytes[pos + 1]
    if (marker === undefined || marker === 0xff || marker === 0x00) {
      pos += 1
      continue
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
      pos += 2
      continue
    }
    if (marker === 0xda) break
    if (pos + 4 > bytes.length) break
    const segmentLength = (bytes[pos + 2] ?? 0) * 256 + (bytes[pos + 3] ?? 0)
    if (isSofMarker(marker) && segmentLength >= 7) {
      height = (bytes[pos + 5] ?? 0) * 256 + (bytes[pos + 6] ?? 0)
      width = (bytes[pos + 7] ?? 0) * 256 + (bytes[pos + 8] ?? 0)
      break
    }
    pos += 2 + segmentLength
  }
  if (width < 1 || height < 1) throw new PreprocessError('undecodable', 'the JPEG header does not declare positive pixel dimensions')
  return { format, storageWidth: width, storageHeight: height, hasAlpha: false, orientation: jpegExifOrientation(bytes) }
}

/** EXIF 方向 5–8 把存储栅格转置；感知轴与输出目标、Host 判定同口径。 */
function perceivedDimensions(storedWidth: number, storedHeight: number, orientation: number): { width: number; height: number } {
  return orientation >= 5
    ? { width: storedHeight, height: storedWidth }
    : { width: storedWidth, height: storedHeight }
}

/** `canvas.toBlob` 的 Promise 包装。 */
function toBlobOf(canvas: HTMLCanvasElement, mime: 'image/png' | 'image/jpeg', quality?: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(exported => {
      if (exported === null) {
        reject(new PreprocessError('undecodable', 'canvas export produced no blob'))
        return
      }
      resolve(exported)
    }, mime, quality)
  })
}

/**
 * 解码并缩放到目标尺寸（`resizeWidth/Height` 让解码即缩放，不产生全尺寸中间
 * 位图）、EXIF 感知轴转正后绘制到目标画布并编码。PNG 保留 alpha、JPEG 输出
 * 无 alpha；位图在 finally 中关闭。目标尺寸由调用方按感知轴计算（等比、不
 * 放大、向下取整）。
 */
async function renderScaled(
  file: Blob,
  mime: 'image/png' | 'image/jpeg',
  targetWidth: number,
  targetHeight: number,
  quality: number | undefined,
): Promise<Blob> {
  const bitmap = await createImageBitmap(file, {
    imageOrientation: 'from-image',
    resizeWidth: targetWidth,
    resizeHeight: targetHeight,
    resizeQuality: 'high',
  })
  try {
    const canvas = document.createElement('canvas')
    canvas.width = targetWidth
    canvas.height = targetHeight
    const context = canvas.getContext('2d')
    if (context === null) throw new PreprocessError('undecodable', 'canvas 2d context is unavailable')
    context.drawImage(bitmap, 0, 0, targetWidth, targetHeight)
    const exported = await toBlobOf(canvas, mime, quality)
    // 显式回收画布像素（压缩循环的中间缓冲不依赖 GC 时机）。
    canvas.width = 0
    canvas.height = 0
    return exported
  } finally {
    bitmap.close()
  }
}

/**
 * 对一个本机参考文件做安全预处理（见模块文档）。
 * @param file - the picked PNG/JPEG file（MIME 白名单与空文件由调用方预检）。
 * @param limits - the preprocess budgets.
 * @returns the prepared image（原样或处理后）与原图摘要。
 * @throws {PreprocessError} 按稳定拒绝码：超原文件上限、像素炸弹、多帧、
 *   伪格式、坏图、两轮压缩仍超提交硬门。
 */
export async function prepareReferenceImage(file: File, limits: PreprocessLimits): Promise<PreparedImage> {
  if (file.size > limits.maxSourceBytes) {
    throw new PreprocessError('too_large', 'the source file exceeds the per-image source byte limit')
  }
  const bytes = new Uint8Array(await file.arrayBuffer())
  if (bytes.length === 0) throw new PreprocessError('empty_file', 'the file has no content')
  const format = detectImageFormat(bytes)
  const declaredSubtype = file.type.toLowerCase() === 'image/png' ? 'png' : 'jpeg'
  if (format === undefined || format !== declaredSubtype) {
    throw new PreprocessError('unsupported_format', 'the file bytes do not match a supported PNG/JPEG raster')
  }
  if (format === 'png' ? pngIsMultiFrame(bytes) : jpegIsMultiFrame(bytes)) {
    throw new PreprocessError('multi_frame', 'the image declares multiple frames')
  }
  const sourceDigest = await digestHexOf(bytes)
  // 位图分配前的元数据拦截：头损坏与像素炸弹在此失败，不解码、不画布。
  const header = parseImageHeader(bytes, format)
  const perceived = perceivedDimensions(header.storageWidth, header.storageHeight, header.orientation)
  const perceivedPixels = perceived.width * perceived.height
  if (perceivedPixels > SOURCE_PIXEL_CEILING) {
    throw new PreprocessError('too_many_pixels', 'the source image declares an unusable pixel count')
  }

  // 输出目标：等比缩放到像素与最长边上限内（向下取整并在乘积上复核，四舍五
  // 入不越限）；已合规的图原样返回（零重编码、零降质）。
  const scale = Math.min(
    1,
    Math.sqrt(limits.maxDecodedPixels / perceivedPixels),
    limits.maxEdge / Math.max(perceived.width, perceived.height),
  )
  if (scale >= 1 && file.size <= limits.targetBytesPerImage) {
    // 元数据预检通过仍需实际解码验证：有效头可能伴随截断或损坏的像素数据
    // （截断 IDAT / 不完整 SOS）。`createImageBitmap` 完整解码核验可解码性
    // （即取即关，不做任何像素扫描），并把解码事实与图像头的感知轴交叉核对
    // ——不符或解码失败按损坏拒绝，绝不把损坏小图标成 ready。
    let bitmap: ImageBitmap
    try {
      bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' })
    } catch {
      throw new PreprocessError('undecodable', 'the image could not be decoded')
    }
    try {
      if (bitmap.width !== perceived.width || bitmap.height !== perceived.height) {
        throw new PreprocessError('undecodable', 'decoded dimensions disagree with the image header')
      }
    } finally {
      bitmap.close()
    }
    return { blob: file, processed: false, width: perceived.width, height: perceived.height, hasAlpha: header.hasAlpha, sourceDigest }
  }
  const mime = format === 'png' ? ('image/png' as const) : ('image/jpeg' as const)
  // 两级字节门：先提交目标（3 MiB 量级），阶梯到底仍不达标再用提交硬门
  // （4 MiB 量级，Host 独立校验同值）重试——难压缩 RGBA 与高噪照片在硬门内
  // 放行，不因固定底线拒绝常规有效照片。
  const relaxed = await compressWithin(file, mime, perceived, scale, header.hasAlpha, sourceDigest, limits.targetBytesPerImage)
  if (relaxed !== null) return relaxed
  const admitted = await compressWithin(file, mime, perceived, scale, header.hasAlpha, sourceDigest, limits.maxAdmissionBytes)
  if (admitted !== null) return admitted
  throw new PreprocessError('still_too_large', 'the image could not be compressed within the per-image byte budget')
}

/** 一轮压缩阶梯：质量降档（JPEG）与 0.8 等比缩尺寸交替，直到达标或到底线。 */
async function compressWithin(
  file: Blob,
  mime: 'image/png' | 'image/jpeg',
  perceived: { width: number; height: number },
  initialScale: number,
  sourceHasAlpha: boolean,
  sourceDigest: string,
  targetBytes: number,
): Promise<PreparedImage | null> {
  let targetScale = initialScale
  let qualityIndex = 0
  for (;;) {
    // 向下取整的等比目标：floor(pw*s)*floor(ph*s) ≤ pw*ph*s² ≤ 像素上限，四
    // 舍五入不会越限；最长边同样 ≤ 上限（floor ≤ 实值）。
    const targetWidth = Math.max(1, Math.floor(perceived.width * targetScale))
    const targetHeight = Math.max(1, Math.floor(perceived.height * targetScale))
    const exported = await renderScaled(file, mime, targetWidth, targetHeight, mime === 'image/jpeg' ? JPEG_QUALITY_LADDER[qualityIndex] : undefined)
    if (exported.size <= targetBytes) {
      return {
        blob: exported,
        processed: true,
        width: targetWidth,
        height: targetHeight,
        // PNG 原样保留源 alpha 通道；JPEG 输出无 alpha。
        hasAlpha: mime === 'image/png' ? sourceHasAlpha : false,
        sourceDigest,
      }
    }
    if (mime === 'image/jpeg' && qualityIndex < JPEG_QUALITY_LADDER.length - 1) {
      qualityIndex += 1
      continue
    }
    if (Math.max(targetWidth, targetHeight) <= MIN_EDGE) return null
    targetScale *= 0.8
    qualityIndex = 0
  }
}
