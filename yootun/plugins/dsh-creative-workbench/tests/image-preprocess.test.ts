/**
 * 参考图客户端安全预处理测试（node --test；1221 实施单）：字节级图像头解析
 * （PNG IHDR 色类型与 tRNS 的 alpha 通道语义、JPEG SOF 尺寸与 APP1 EXIF 方向
 * 的感知轴）、像素炸弹在位图分配前的拦截、多帧伪装（acTL/SOF 计数）、原文件
 * 上限与空文件/伪格式/MIME 冒充的拒绝路径、已合规快路径的原样返回与原图摘
 * 要、错误诊断不携带图片字节内容。canvas 重编码路径由 Host 侧 sharp 预处理
 * 测试（creative-reference-normalize.test.ts，含真实大图探针素材）按同一策
 * 略口径覆盖；本测试环境没有 createImageBitmap/canvas，不在本套件冒充其行
 * 为——需要重编码的输入在此只断言它进入了处理分支（抛出环境能力错误而非稳
 * 定拒绝码）。
 * 运行：`node --test tests/image-preprocess.test.ts`。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { deflateSync, crc32 } from 'node:zlib'
import { test } from 'node:test'
import {
  PreprocessError,
  jpegIsMultiFrame,
  pngIsMultiFrame,
  prepareReferenceImage,
  type PreprocessLimits,
} from '../src/client/image-preprocess.ts'

const LIMITS: PreprocessLimits = {
  maxSourceBytes: 30 * 1024 * 1024,
  targetBytesPerImage: 900 * 1024,
  maxAdmissionBytes: 1024 * 1024,
  maxDecodedPixels: 16_777_216,
  maxEdge: 8192,
}

// ---------------------------------------------------------------------------
// 位图合成：结构真实的 PNG/JPEG 字节（头解析判据全部真实）。
// ---------------------------------------------------------------------------

/** 构造一个 CRC 完整的 PNG chunk。 */
function pngChunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(4)
  head.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body) >>> 0)
  return Buffer.concat([head, body, crc])
}

/** 合成最小结构 PNG：签名 + IHDR（声明宽高与色类型）+ 可选 tRNS + IDAT + IEND。 */
function makePng(options: { width?: number; height?: number; colorType?: number; trns?: boolean; apng?: boolean } = {}): Uint8Array<ArrayBuffer> {
  const width = options.width ?? 4
  const height = options.height ?? 4
  const colorType = options.colorType ?? 2
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr.writeUInt8(8, 8)
  ihdr.writeUInt8(colorType, 9)
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const acTL = options.apng === true ? [pngChunk('acTL', Buffer.alloc(8))] : []
  const tRNS = options.trns === true ? [pngChunk('tRNS', Buffer.alloc(2))] : []
  const channels = colorType === 6 || colorType === 4 ? 4 : colorType === 2 || colorType === 3 ? 3 : 1
  return Uint8Array.from(Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    ...acTL,
    ...tRNS,
    pngChunk('IDAT', deflateSync(Buffer.alloc(height * (1 + width * channels), 0))),
    pngChunk('IEND', Buffer.alloc(0)),
  ]))
}

/** 大端 u16/u32 写入。 */
function be16(value: number): Buffer {
  const buffer = Buffer.alloc(2)
  buffer.writeUInt16BE(value)
  return buffer
}

function be32(value: number): Buffer {
  const buffer = Buffer.alloc(4)
  buffer.writeUInt32BE(value)
  return buffer
}

/**
 * 合成结构 JPEG：SOI + 可选 EXIF APP1（IFD0 只含 orientation；默认 II 小端
 * 字节序，可选 MM）+ DQT + SOF（声明宽高，可多段模拟 MPO）+ DHT + SOS + EOI。
 */
function makeJpeg(options: { width?: number; height?: number; orientation?: number; byteOrder?: 'II' | 'MM'; sofCount?: number } = {}): Uint8Array<ArrayBuffer> {
  const width = options.width ?? 4
  const height = options.height ?? 4
  const segments: Buffer[] = [Buffer.from([0xff, 0xd8])]
  const orientation = options.orientation
  if (orientation !== undefined) {
    const little = (options.byteOrder ?? 'II') === 'II'
    const u16 = (value: number): Buffer => little ? Buffer.from([value & 0xff, (value >> 8) & 0xff]) : be16(value)
    const u32 = (value: number): Buffer => little
      ? Buffer.from([value & 0xff, (value >> 8) & 0xff, (value >> 16) & 0xff, (value >> 24) & 0xff])
      : be32(value)
    // TIFF：字节序标记 + 0x2A + IFD0 偏移 8 + 单条目（tag 0x0112, type SHORT=3, count 1, 值内联）。
    const entry = Buffer.concat([u16(0x0112), u16(3), u32(1), u16(orientation), u16(0)])
    const ifd = Buffer.concat([u16(1), entry, u32(0)])
    const tiff = Buffer.concat([Buffer.from(little ? 'II' : 'MM', 'latin1'), u16(0x2a), u32(8), ifd])
    const payload = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff])
    segments.push(Buffer.concat([Buffer.from([0xff, 0xe1]), be16(payload.length + 2), payload]))
  }
  segments.push(Buffer.from([0xff, 0xdb, 0x00, 0x43, 0x00, ...Array.from({ length: 67 }, (_, index) => index % 256)]))
  const sofCount = options.sofCount ?? 1
  const sofBody = Buffer.concat([Buffer.from([8]), be16(height), be16(width), Buffer.from([3, 1, 0x11, 0, 2, 0x11, 1, 3, 0x11, 1])])
  for (let index = 0; index < sofCount; index += 1) {
    segments.push(Buffer.concat([Buffer.from([0xff, 0xc0]), be16(sofBody.length + 2), sofBody]))
  }
  segments.push(Buffer.from([0xff, 0xc4, 0x01, 0xa2, 0x00, ...Array.from({ length: 208 }, (_, index) => index % 256)]))
  segments.push(Buffer.from([0xff, 0xda, 0x00, 0x0c, 0x03, 0x01, 0x00, 0x02, 0x11, 0x03, 0x11, 0x00, 0x3f, 0x00]))
  segments.push(Buffer.from([0x2c, 0x00, 0xff, 0xd9]))
  return Uint8Array.from(Buffer.concat(segments))
}

function pngFile(bytes: Uint8Array<ArrayBuffer> = makePng()): File {
  return new File([bytes], 'a.png', { type: 'image/png' })
}

function jpegFile(bytes: Uint8Array<ArrayBuffer> = makeJpeg()): File {
  return new File([bytes], 'a.jpg', { type: 'image/jpeg' })
}

function sha256Of(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

// ---------------------------------------------------------------------------
// createImageBitmap 受控替身（node 环境无该全局）：stub 解码事实与失败，
// 记录 close 释放；快路径的交叉核对与拒绝路径全部真实运行。
// ---------------------------------------------------------------------------

interface BitmapStubControl {
  /** stub 的解码事实（快路径交叉核对据此判定）。 */
  readonly measure: { width: number; height: number }
  /** `true` 时解码直接失败（截断像素数据）。 */
  readonly broken: boolean
}

function stubCreateImageBitmap(control: BitmapStubControl): void {
  let closedCount = 0
  ;(globalThis as { createImageBitmap?: unknown }).createImageBitmap = async (
    _blob: Blob,
    _options?: { imageOrientation?: string },
  ): Promise<{ width: number; height: number; close(): void }> => {
    if (control.broken) throw new Error('broken pixel data')
    return { width: control.measure.width, height: control.measure.height, close: () => { closedCount += 1 } }
  }
  ;(globalThis as { __bitmapClosed?: { count: () => number } }).__bitmapClosed = { count: () => closedCount }
}

function restoreCreateImageBitmap(): void {
  delete (globalThis as { createImageBitmap?: unknown }).createImageBitmap
  delete (globalThis as { __bitmapClosed?: unknown }).__bitmapClosed
}

// ---------------------------------------------------------------------------
// 多帧伪装的字节级防线。
// ---------------------------------------------------------------------------

test('pngIsMultiFrame 只认首个 IDAT 前的 acTL 块', () => {
  assert.equal(pngIsMultiFrame(new Uint8Array(makePng({ apng: true }))), true)
  assert.equal(pngIsMultiFrame(new Uint8Array(makePng())), false)
})

test('jpegIsMultiFrame 按 SOF 计数识别 MPO，单帧 JPEG 通过', () => {
  assert.equal(jpegIsMultiFrame(new Uint8Array(makeJpeg())), false)
  assert.equal(jpegIsMultiFrame(new Uint8Array(makeJpeg({ sofCount: 2 }))), true)
})

// ---------------------------------------------------------------------------
// prepareReferenceImage 的拒绝路径（位图分配之前）。
// ---------------------------------------------------------------------------

test('超原文件上限直接拒绝且不读图像头', async () => {
  const oversized = new File([new Uint8Array(LIMITS.maxSourceBytes + 1)], 'big.png', { type: 'image/png' })
  await assertRejects(() => prepareReferenceImage(oversized, LIMITS), 'too_large')
})

test('空文件、伪格式与 MIME 冒充逐项拒绝', async () => {
  await assertRejects(() => prepareReferenceImage(new File([], 'empty.png', { type: 'image/png' }), LIMITS), 'empty_file')
  await assertRejects(() => prepareReferenceImage(new File([Buffer.from('<svg/>')], 'a.png', { type: 'image/png' }), LIMITS), 'unsupported_format')
  await assertRejects(() => prepareReferenceImage(new File([makeJpeg()], 'lying.png', { type: 'image/png' }), LIMITS), 'unsupported_format')
})

test('多帧伪装在解码前拒绝', async () => {
  await assertRejects(() => prepareReferenceImage(pngFile(makePng({ apng: true })), LIMITS), 'multi_frame')
  await assertRejects(() => prepareReferenceImage(jpegFile(makeJpeg({ sofCount: 2 })), LIMITS), 'multi_frame')
})

test('像素炸弹按图像头在位图分配前拦截（64000×64000 不进入任何解码）', async () => {
  await assertRejects(() => prepareReferenceImage(pngFile(makePng({ width: 64_000, height: 64_000 })), LIMITS), 'too_many_pixels')
  await assertRejects(
    () => prepareReferenceImage(jpegFile(makeJpeg({ width: 60_000, height: 60_000 })), LIMITS),
    'too_many_pixels',
  )
})

test('头不完整的 PNG 按损坏拒绝', async () => {
  const truncated = makePng().slice(0, 20)
  await assertRejects(() => prepareReferenceImage(pngFile(truncated), LIMITS), 'undecodable')
})

// ---------------------------------------------------------------------------
// 已合规快路径与元数据测量。
// ---------------------------------------------------------------------------

test('已合规图原样返回：解码验证通过、感知测量、alpha 按通道语义、原图摘要为原文件 sha256', async () => {
  stubCreateImageBitmap({ measure: { width: 8, height: 8 }, broken: false })
  try {
    const bytes = makePng({ width: 8, height: 8, colorType: 6 })
    const prepared = await prepareReferenceImage(pngFile(bytes), LIMITS)
    assert.equal(prepared.processed, false)
    assert.equal(prepared.width, 8)
    assert.equal(prepared.height, 8)
    assert.equal(prepared.hasAlpha, true, 'colorType 6 (RGBA) carries an alpha channel')
    assert.equal(prepared.sourceDigest, sha256Of(bytes))
    assert.equal((globalThis as { __bitmapClosed?: { count(): number } }).__bitmapClosed?.count(), 1, 'the verification bitmap is closed immediately')
  } finally {
    restoreCreateImageBitmap()
  }
})

test('损坏小图（有效头、坏像素数据）按 undecodable 拒绝，不标 ready', async () => {
  stubCreateImageBitmap({ measure: { width: 8, height: 8 }, broken: true })
  try {
    await assertRejects(() => prepareReferenceImage(pngFile(makePng({ width: 8, height: 8 })), LIMITS), 'undecodable')
    await assertRejects(() => prepareReferenceImage(jpegFile(makeJpeg()), LIMITS), 'undecodable')
  } finally {
    restoreCreateImageBitmap()
  }
})

test('解码事实与图像头不符按损坏拒绝（伪格式深检）', async () => {
  stubCreateImageBitmap({ measure: { width: 999, height: 999 }, broken: false })
  try {
    await assertRejects(() => prepareReferenceImage(pngFile(makePng({ width: 8, height: 8 })), LIMITS), 'undecodable')
  } finally {
    restoreCreateImageBitmap()
  }
})

test('PNG alpha 通道语义：色类型 2 无 tRNS 为 false，携带 tRNS 为 true', async () => {
  stubCreateImageBitmap({ measure: { width: 4, height: 4 }, broken: false })
  try {
    const opaque = await prepareReferenceImage(pngFile(makePng({ colorType: 2 })), LIMITS)
    assert.equal(opaque.hasAlpha, false)
    const transparent = await prepareReferenceImage(pngFile(makePng({ colorType: 2, trns: true })), LIMITS)
    assert.equal(transparent.hasAlpha, true)
    const grey = await prepareReferenceImage(pngFile(makePng({ colorType: 0 })), LIMITS)
    assert.equal(grey.hasAlpha, false)
  } finally {
    restoreCreateImageBitmap()
  }
})

test('JPEG EXIF 方向按感知轴测量（orientation 6 交换宽高；II 与 MM 字节序都可解析）', async () => {
  stubCreateImageBitmap({ measure: { width: 200, height: 300 }, broken: false })
  try {
    for (const byteOrder of ['II', 'MM'] as const) {
      const bytes = makeJpeg({ width: 300, height: 200, orientation: 6, byteOrder })
      const prepared = await prepareReferenceImage(jpegFile(bytes), LIMITS)
      assert.equal(prepared.processed, false)
      assert.equal(prepared.width, 200, `orientation 6 swaps the perceived axes (${String(byteOrder)})`)
      assert.equal(prepared.height, 300)
      assert.equal(prepared.hasAlpha, false, 'JPEG carries no alpha')
    }
  } finally {
    restoreCreateImageBitmap()
  }
})

test('大图（6000×4000，24MP）不是拒绝理由：进入处理分支而非稳定拒绝', async () => {
  const bytes = makeJpeg({ width: 6000, height: 4000 })
  // 本环境没有位图能力：进入缩放分支时抛环境错误而非 PreprocessError。
  await assertEntersProcessing(() => prepareReferenceImage(jpegFile(bytes), LIMITS))
  // EXIF 旋转的同尺寸大图同样进入处理分支。
  await assertEntersProcessing(() => prepareReferenceImage(jpegFile(makeJpeg({ width: 6000, height: 4000, orientation: 6 })), LIMITS))
})

test('错误诊断不携带图片字节内容', async () => {
  const secret = makePng({ apng: true })
  try {
    await prepareReferenceImage(pngFile(secret), LIMITS)
    assert.fail('expected multi-frame rejection')
  } catch (error) {
    assert.ok(error instanceof PreprocessError)
    assert.ok(!error.message.includes(Buffer.from(secret).toString('base64').slice(0, 24)))
  }
})

// ---------------------------------------------------------------------------
// 辅助。
// ---------------------------------------------------------------------------

/** 断言按稳定拒绝码失败。 */
async function assertRejects(run: () => Promise<unknown>, code: string): Promise<void> {
  try {
    await run()
  } catch (error) {
    assert.ok(error instanceof PreprocessError, `expected PreprocessError, got ${String(error)}`)
    assert.equal(error.code, code)
    return
  }
  throw new Error(`expected the call to reject with code ${code}`)
}

/** 断言调用没有按稳定拒绝码失败（即进入了处理分支；环境错误如实抛出）。 */
async function assertEntersProcessing(run: () => Promise<unknown>): Promise<void> {
  try {
    await run()
  } catch (error) {
    assert.ok(!(error instanceof PreprocessError), `expected a non-PreprocessError environment failure, got code ${String((error as PreprocessError).code)}`)
    return
  }
  throw new Error('expected the call to enter the processing branch')
}
