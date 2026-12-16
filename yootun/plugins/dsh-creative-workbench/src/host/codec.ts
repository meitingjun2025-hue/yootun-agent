/**
 * 真实图片编解码组件（实施单 §3.5/§3.6 解码与缩略图注入缝隙的 sharp 实现）：
 * {@linkcode createCreativeImageCodecs} 基于仓库锁定并已在
 * `attachment-local` 与 Web/Desktop 实测的 sharp 0.35.5 产出三个注入组件——
 * `referenceDecoder`（references.ts 的 bytes 解码面）、`decoder`（files.ts 的
 * 文件解码核验面）与 `thumbEncoder`（files.ts 的缩略图编码面）。核验链全部
 * 真实：PNG/JPEG 签名、多帧伪装的字节级防线（acTL 块与 JPEG SOF 计数——
 * libvips 对单 IDAT 的伪 APNG 与拼接 MPO 流读出单帧，`metadata.pages` 不可
 * 依赖）、完整 `.raw()` 像素解码（截断与坏数据在此失败，绝不以仅读 metadata
 * 冒充可解码）、EXIF 方向的感知轴与解码像素上限的双重检查（metadata 先拒绝、
 * 解码事实复核）。文件面只以 `O_NOFOLLOW|O_NONBLOCK` 读取常规文件，缩略图以
 * 独占标志新建且失败清理半截件；缩略图格式始终与原图 MIME 一致（图库两个读
 * 变体共用原图 MIME 响应）。控制数值（解码像素、缩略图最长边、JPEG 质量）
 * 一律由 {@linkcode CreativeImageCodecOptions} 注入，无内置默认。所有错误为
 * 固定文本且不含路径、URL 与图片内容；文件系统失败保留 errno `code` 供上层
 * 按 IO 投影，解码拒绝无 `code` 按解码失败投影。sharp 经调用方相对的惰性
 * `require` 加载（与 attachment-local 同语义），加载失败不缓存。
 * @module
 */
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import type {
  CreativeImageDecodeInput,
  CreativeImageDecodeResult,
  CreativeImageDecoder as CreativeFileImageDecoder,
  CreativeThumbEncodeRequest,
  CreativeThumbEncoder,
} from './files.ts'
import type { CreativeImageDecoder as CreativeReferenceImageDecoder } from './references.ts'
import type sharp from 'sharp'

// ---------------------------------------------------------------------------
// 惰性加载（运行组件显式声明为本插件 dependencies；加载失败不缓存）。
// ---------------------------------------------------------------------------

/** 构造调用方相对的 sharp 惰性加载器（首次栅格操作时加载并缓存成功结果）。 */
function createSharpLoader(): () => typeof sharp {
  const require = createRequire(import.meta.url)
  let loaded = false
  let value: typeof sharp
  return () => {
    if (!loaded) {
      value = require('sharp') as typeof sharp
      loaded = true
    }
    return value
  }
}

const requireSharp = createSharpLoader()

// ---------------------------------------------------------------------------
// 工厂选项与产物面。
// ---------------------------------------------------------------------------

/** 编解码工厂的控制数值（全部必填注入，来自插件 Config；misconfiguration fails loud）。 */
export interface CreativeImageCodecOptions {
  /** 解码像素上限（宽×高）：`referenceDecoder` 的像素放大防线；`decoder` 面按调用入参的同名上限执行。 */
  readonly maxDecodedPixels: number
  /** 缩略图最长边像素上限（正整数；小于约束的原图不放大）。 */
  readonly thumbMaxEdge: number
  /** 缩略图 JPEG 质量（整数 1–100；PNG 原图的缩略图保持无损 PNG）。 */
  readonly thumbJpegQuality: number
}

/** 三个注入组件的产物集合，供文件管线、参考图解析与后续装配分别消费。 */
export interface CreativeImageCodecs {
  /** references.ts 的 bytes 解码面：完整解码并实测宽高与 alpha。 */
  readonly referenceDecoder: CreativeReferenceImageDecoder
  /** files.ts 的文件解码核验面：安全读取、实测 MIME/尺寸/字节数与原字节 sha256。 */
  readonly decoder: CreativeFileImageDecoder
  /** files.ts 的缩略图编码面：按原图 MIME 格式输出、独占新建、失败清理。 */
  readonly thumbEncoder: CreativeThumbEncoder
}

// ---------------------------------------------------------------------------
// 共享的字节层判据（签名与多帧伪装；完整解码仍必须经 sharp）。
// ---------------------------------------------------------------------------

/** 解码核验产出的真实栅格事实。 */
interface RasterFacts {
  readonly mime: 'image/png' | 'image/jpeg'
  readonly width: number
  readonly height: number
  readonly hasAlpha: boolean
}

/** 解码拒绝（无 errno `code`，消息为固定文本，上层按解码失败投影）。 */
function decodeError(message: string): Error {
  return new Error(message)
}

/** 文件系统失败（保留 errno `code` 供 IO 投影；消息不含路径）。 */
function ioError(message: string, cause: unknown): NodeJS.ErrnoException {
  const code = (cause as NodeJS.ErrnoException).code
  const error: NodeJS.ErrnoException = new Error(message)
  if (typeof code === 'string') error.code = code
  return error
}

/** 静默收尾一个已无恢复动作的资源释放（如读取成功后的 close）。 */
function releaseQuietly(closing: Promise<void>): void {
  closing.catch((_released: unknown) => {
    // 读取/写入已完成后 close 失败没有恢复动作；句柄由进程退出回收。
  })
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

/** 以纯 Uint8Array 读大端 uint32；越界返回 0（调用方已保证读取窗口）。 */
function readU32(bytes: Uint8Array, offset: number): number {
  const b0 = bytes[offset]
  const b1 = bytes[offset + 1]
  const b2 = bytes[offset + 2]
  const b3 = bytes[offset + 3]
  if (b0 === undefined || b1 === undefined || b2 === undefined || b3 === undefined) return 0
  return ((b0 << 24) | (b1 << 16) | (b2 << 8) | b3) >>> 0
}

/** PNG 是否携带 APNG 动图控制块（`acTL`）；块遍历遇到 IDAT 即止（规范要求 acTL 在首个 IDAT 前）。 */
function pngHasAnimationControl(bytes: Uint8Array): boolean {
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

/** JPEG 是否多帧（MPO）：全文件按 marker 段遍历统计 SOF，SOS 熵编码段按 EOI 跳过。 */
function jpegHasExtraFrame(bytes: Uint8Array): boolean {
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
      while (cursor + 1 < bytes.length) {
        const current = bytes[cursor]
        const next = bytes[cursor + 1]
        if (current === 0xff && next === 0xd9) break
        cursor += 1
      }
      pos = cursor + 2
      continue
    }
    pos += 2 + segmentLength
  }
  return false
}

/** 多帧伪装的字节级防线（libvips 对伪 APNG 与拼接 MPO 读出单帧，不能依赖 `metadata.pages`）。 */
function hasExtraFrame(format: 'png' | 'jpeg', bytes: Uint8Array): boolean {
  return format === 'png' ? pngHasAnimationControl(bytes) : jpegHasExtraFrame(bytes)
}

// ---------------------------------------------------------------------------
// 完整解码核验（签名、多帧、像素双重检查、感知轴）。
// ---------------------------------------------------------------------------

/** EXIF 方向 5–8 把存储栅格转置；上报感知轴，与像素预算的调用方口径一致。 */
function perceivedDimensions(storedWidth: number, storedHeight: number, orientation: number | undefined): { width: number; height: number } {
  return orientation !== undefined && orientation >= 5
    ? { width: storedHeight, height: storedWidth }
    : { width: storedWidth, height: storedHeight }
}

/**
 * 完整解码一段图片字节并返回真实栅格事实：签名与多帧伪装先于 sharp 拒绝，
 * metadata 像素上限在完整解码前生效（像素放大炸弹不解码），`.raw()` 像素级
 * 解码失败即失败，解码事实与图像头交叉不符拒绝。
 * @param bytes - complete encoded image bytes.
 * @param maxPixels - decoded-pixel (width times height) admission limit.
 * @returns the measured raster facts with EXIF orientation applied.
 * @throws 当字节为空、非 PNG/JPEG 签名、多帧伪装、损坏截断、超限或头实不符。
 */
async function decodeRaster(bytes: Uint8Array, maxPixels: number): Promise<RasterFacts> {
  if (!Number.isInteger(maxPixels) || maxPixels <= 0) {
    throw decodeError('maxPixels must be a positive integer')
  }
  if (bytes.length === 0) throw decodeError('the image bytes are empty')
  const format = detectImageFormat(bytes)
  if (format === undefined) throw decodeError('the image is not a supported PNG/JPEG raster')
  if (hasExtraFrame(format, bytes)) throw decodeError('the image declares multiple frames')

  const image = requireSharp()(bytes, { failOn: 'error' })
  const metadata = await image.metadata()
  const metadataFormat = metadata.format
  if (metadataFormat !== format) {
    throw decodeError('the image is not a supported PNG/JPEG raster')
  }
  const storedWidth = metadata.width
  const storedHeight = metadata.height
  if (storedWidth === undefined || storedHeight === undefined) {
    throw decodeError('the image header does not declare pixel dimensions')
  }
  if (storedWidth < 1 || storedHeight < 1) {
    throw decodeError('the image header does not declare positive pixel dimensions')
  }
  if (storedWidth * storedHeight > maxPixels) {
    throw decodeError('decoded pixel count exceeds the configured limit')
  }

  // 完整像素解码：截断、坏数据与伪装栅格在此失败；info 是解码事实而非头部声明。
  const decoded = await image.raw().toBuffer({ resolveWithObject: true })
  if (decoded.info.width !== storedWidth || decoded.info.height !== storedHeight) {
    throw decodeError('decoded dimensions disagree with the image header')
  }
  return {
    mime: format === 'png' ? 'image/png' : 'image/jpeg',
    ...perceivedDimensions(storedWidth, storedHeight, metadata.orientation),
    hasAlpha: metadata.hasAlpha,
  }
}

// ---------------------------------------------------------------------------
// 受控文件读取（常规文件 + nofollow + 非阻塞）。
// ---------------------------------------------------------------------------

/**
 * 以只读方式安全读取一个普通文件：`O_NOFOLLOW` 拒绝符号链接、`O_NONBLOCK`
 * 防受控目录内 FIFO 在 open 处挂死，fd 上的 stat 确认常规文件后整读字节。
 * @param path - the controlled file path to read.
 * @returns the complete file bytes.
 * @throws 文件系统失败保留 errno `code`；非常规文件按解码拒绝。
 */
async function readRegularFile(path: string): Promise<Buffer> {
  let handle: Awaited<ReturnType<typeof open>>
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error: unknown) {
    throw ioError('the image file could not be opened for reading', error)
  }
  let stats: Awaited<ReturnType<typeof handle.stat>>
  try {
    stats = await handle.stat()
  } catch (error: unknown) {
    releaseQuietly(handle.close())
    throw ioError('the image file could not be inspected', error)
  }
  if (!stats.isFile()) {
    releaseQuietly(handle.close())
    throw decodeError('the image file is not a regular file')
  }
  try {
    return await handle.readFile()
  } catch (error: unknown) {
    throw ioError('the image file could not be read', error)
  } finally {
    releaseQuietly(handle.close())
  }
}

// ---------------------------------------------------------------------------
// 工厂。
// ---------------------------------------------------------------------------

function requirePositiveInteger(value: number, what: string): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`creative codecs: ${what} must be a positive integer`)
  }
  return value
}

/** 与取消信号竞速等待一个编码任务：先到者胜，败方任务由 GC 收尾。 */
function withAbort<T>(signal: AbortSignal, task: Promise<T>): Promise<T> {
  if (signal.aborted) throw decodeError('thumbnail encoding was aborted before it started')
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(decodeError('thumbnail encoding was aborted'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    task.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

/**
 * 组装真实图片编解码组件。
 * @param options - injected control values（无内置默认）。
 * @returns the three codecs; sharp is loaded lazily on the first raster operation.
 * @throws 当控制数值非法（misconfiguration fails loud）。
 */
export function createCreativeImageCodecs(options: CreativeImageCodecOptions): CreativeImageCodecs {
  const maxDecodedPixels = requirePositiveInteger(options.maxDecodedPixels, 'maxDecodedPixels')
  const thumbMaxEdge = requirePositiveInteger(options.thumbMaxEdge, 'thumbMaxEdge')
  const thumbJpegQuality = requirePositiveInteger(options.thumbJpegQuality, 'thumbJpegQuality')
  if (thumbJpegQuality > 100) {
    throw new Error('creative codecs: thumbJpegQuality must be an integer within 1–100')
  }

  const referenceDecoder: CreativeReferenceImageDecoder = {
    async decode(bytes) {
      const facts = await decodeRaster(bytes, maxDecodedPixels)
      return { width: facts.width, height: facts.height, hasAlpha: facts.hasAlpha }
    },
  }

  const decoder: CreativeFileImageDecoder = {
    async decode(input: CreativeImageDecodeInput): Promise<CreativeImageDecodeResult> {
      const bytes = await readRegularFile(input.path)
      const facts = await decodeRaster(bytes, input.maxPixels)
      return {
        mime: facts.mime,
        width: facts.width,
        height: facts.height,
        bytes: bytes.byteLength,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      }
    },
  }

  const thumbEncoder: CreativeThumbEncoder = {
    async encode(request: CreativeThumbEncodeRequest): Promise<void> {
      if (request.signal.aborted) throw decodeError('thumbnail encoding was aborted before it started')
      const bytes = await readRegularFile(request.sourcePath)
      const format = detectImageFormat(bytes)
      if (format === undefined) throw decodeError('the thumbnail source is not a supported PNG/JPEG raster')
      const declaredFormat = request.mime === 'image/png' ? 'png' : 'jpeg'
      if (format !== declaredFormat) throw decodeError('the thumbnail source is not the declared image format')
      if (hasExtraFrame(format, bytes)) throw decodeError('the image declares multiple frames')

      const pipeline = requireSharp()(bytes, { failOn: 'error' })
        .rotate()
        .toColourspace('srgb')
        .resize({ width: thumbMaxEdge, height: thumbMaxEdge, fit: 'inside', withoutEnlargement: true })
      const encoded = format === 'png' ? pipeline.png() : pipeline.jpeg({ quality: thumbJpegQuality })
      const buffer = await withAbort(request.signal, encoded.toBuffer())
      if (request.signal.aborted) throw decodeError('thumbnail encoding was aborted')

      const handle = await open(request.targetPath, 'wx', 0o600).catch((error: unknown) => {
        throw ioError('the thumbnail target could not be created exclusively', error)
      })
      let written = false
      try {
        try {
          await handle.writeFile(buffer)
          written = true
        } finally {
          // 先等句柄关闭再清理：Windows 上不能删除仍被打开的文件。
          await handle.close().catch((_closed: unknown) => {
            // 写入已完成后 close 失败没有恢复动作；半截件由下方清理兜底。
          })
        }
      } catch (error: unknown) {
        if (!written) {
          // 自己创建的目标写入失败：清理半截件，绝不暴露未完成文件；EEXIST 路径不会到达此处。
          await rm(request.targetPath, { force: true }).catch((_removed: unknown) => {
            // 清理目标已被并发收尾时 ENOENT 即已达成。
          })
        }
        throw error
      }
    },
  }

  return { referenceDecoder, decoder, thumbEncoder }
}
