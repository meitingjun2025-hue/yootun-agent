/**
 * 参考图安全预处理测试（node --test；1221 实施单）：真实 sharp 合成的
 * PNG/JPEG 与手工构造的伪装字节，覆盖——已合规原样返回（零重编码）、超大
 * PNG 等比缩入提交目标（尺寸正确、格式不变、alpha 保留）、超大 JPEG 质量
 * 阶梯压入提交目标、EXIF 方向的感知轴（转正后不倒置）、多帧与伪格式在解码
 * 前拒绝、缩尺寸底线仍超提交目标即失败（不静默放行超限字节）、工厂控制数值
 * 校验。运行：`node --test tests/creative-reference-normalize.test.ts`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { crc32, deflateSync } from 'node:zlib'
import sharp from 'sharp'
import { createCreativeImageCodecs, type CreativeImageCodecOptions } from '../src/host/codec.ts'

const OPTIONS: CreativeImageCodecOptions = {
  maxDecodedPixels: 16 * 1024 * 1024,
  thumbMaxEdge: 512,
  thumbJpegQuality: 80,
  referenceTargetBytes: 96 * 1024,
  referenceMaxAdmissionBytes: 128 * 1024,
  referenceMaxEdge: 8192,
  referenceSourcePixelCeiling: 64_000_000,
}

/** 合成一张高熵大 PNG（噪声字节压缩不掉，逼出缩尺寸路径）。 */
async function noisyPng(width: number, height: number): Promise<Buffer> {
  const raw = Buffer.alloc(width * height * 3)
  for (let index = 0; index < raw.length; index += 1) raw[index] = (index * 7919) % 256
  return sharp(raw, { raw: { width, height, channels: 3 } }).png().toBuffer()
}

/** 合成一张高熵大 JPEG（噪声字节压缩不掉，逼出质量阶梯路径）。 */
async function noisyJpeg(width: number, height: number): Promise<Buffer> {
  const raw = Buffer.alloc(width * height * 3)
  for (let index = 0; index < raw.length; index += 1) raw[index] = (index * 7919) % 256
  return sharp(raw, { raw: { width, height, channels: 3 } }).jpeg({ quality: 100 }).toBuffer()
}

/** 读出编码事实（格式、尺寸、alpha）。 */
async function factsOf(bytes: Uint8Array): Promise<{ format: string; width: number; height: number; hasAlpha: boolean }> {
  const image = sharp(bytes, { failOn: 'error' })
  const metadata = await image.metadata()
  return {
    format: metadata.format ?? '',
    width: metadata.width ?? 0,
    height: metadata.height ?? 0,
    hasAlpha: metadata.hasAlpha === true,
  }
}

/** 构造一个 CRC 完整的 PNG chunk。 */
function pngChunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(4)
  head.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body) >>> 0)
  return Buffer.concat([head, body, crc])
}

/** 声明大尺寸但数据极小的 PNG（像素炸弹探针：头声明即拦截，不分配像素）。 */
function declaredPng(width: number, height: number): Buffer {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr.writeUInt8(8, 8)
  ihdr.writeUInt8(2, 9)
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(Buffer.alloc(20, 0))),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

// ---------------------------------------------------------------------------
// 工厂控制数值。
// ---------------------------------------------------------------------------

test('referenceTargetBytes、referenceMaxEdge 与安全像素线非法时工厂立即拒绝', () => {
  assert.throws(
    () => createCreativeImageCodecs({ ...OPTIONS, referenceTargetBytes: 0 }),
    /referenceTargetBytes/,
  )
  assert.throws(
    () => createCreativeImageCodecs({ ...OPTIONS, referenceMaxAdmissionBytes: 0 }),
    /referenceMaxAdmissionBytes/,
  )
  assert.throws(
    () => createCreativeImageCodecs({ ...OPTIONS, referenceMaxEdge: 0 }),
    /referenceMaxEdge/,
  )
  assert.throws(
    () => createCreativeImageCodecs({ ...OPTIONS, referenceSourcePixelCeiling: 0 }),
    /referenceSourcePixelCeiling/,
  )
})

// ---------------------------------------------------------------------------
// 已合规原样返回。
// ---------------------------------------------------------------------------

test('已合规小图原样返回（零重编码、字节与 MIME 不变）', async () => {
  const { referenceNormalizer } = createCreativeImageCodecs(OPTIONS)
  const png = await noisyPng(64, 48)
  const out = await referenceNormalizer.normalize({ bytes: new Uint8Array(png), mime: 'image/png' })
  assert.deepEqual(out.bytes, new Uint8Array(png))
  assert.equal(out.mime, 'image/png')
})

// ---------------------------------------------------------------------------
// 缩尺寸与压缩。
// ---------------------------------------------------------------------------

test('超大 PNG 等比缩入提交目标：格式不变、尺寸等比、alpha 保留', async () => {
  const { referenceNormalizer } = createCreativeImageCodecs(OPTIONS)
  const bigAlpha = await sharp({
    create: { width: 4000, height: 2000, channels: 4, background: { r: 10, g: 200, b: 30, alpha: 0.5 } },
  }).png().toBuffer()
  assert.ok(bigAlpha.byteLength > OPTIONS.referenceTargetBytes, 'fixture must exceed the target to exercise the compression path')
  const out = await referenceNormalizer.normalize({ bytes: new Uint8Array(bigAlpha), mime: 'image/png' })
  const facts = await factsOf(out.bytes)
  assert.equal(out.mime, 'image/png')
  assert.equal(facts.format, 'png')
  assert.equal(facts.hasAlpha, true, 'PNG alpha must survive normalization')
  assert.ok(out.bytes.byteLength <= OPTIONS.referenceTargetBytes, 'normalized bytes must fit the target')
  // 等比：宽高比保持 2:1。
  assert.equal(Math.abs(facts.width / facts.height - 2) < 0.05, true)
  assert.ok(facts.width < 4000, 'oversized originals must be scaled down')
})

test('超大 JPEG 经质量阶梯与缩尺寸压入提交目标', async () => {
  const { referenceNormalizer } = createCreativeImageCodecs(OPTIONS)
  const big = await noisyJpeg(3200, 1600)
  assert.ok(big.byteLength > OPTIONS.referenceTargetBytes)
  const out = await referenceNormalizer.normalize({ bytes: new Uint8Array(big), mime: 'image/jpeg' })
  const facts = await factsOf(out.bytes)
  assert.equal(out.mime, 'image/jpeg')
  assert.equal(facts.format, 'jpeg')
  assert.ok(out.bytes.byteLength <= OPTIONS.referenceTargetBytes)
  assert.equal(Math.abs(facts.width / facts.height - 2) < 0.05, true)
})

test('超过最长边上限的图等比缩到上限内', async () => {
  const { referenceNormalizer } = createCreativeImageCodecs(OPTIONS)
  const tall = await sharp({ create: { width: 100, height: 12_000, channels: 3, background: { r: 1, g: 2, b: 3 } } }).png().toBuffer()
  const out = await referenceNormalizer.normalize({ bytes: new Uint8Array(tall), mime: 'image/png' })
  const facts = await factsOf(out.bytes)
  assert.ok(Math.max(facts.width, facts.height) <= OPTIONS.referenceMaxEdge, 'the longest edge must be capped at the configured limit')
  assert.equal(Math.abs(facts.width / facts.height - 100 / 12_000) < 0.01, true, 'the aspect ratio must be preserved')
})

test('已合规的 EXIF 旋转图原样返回（感知轴由下游解码面解释）', async () => {
  const { referenceNormalizer } = createCreativeImageCodecs(OPTIONS)
  const exif = await sharp({
    create: { width: 300, height: 200, channels: 3, background: { r: 9, g: 9, b: 9 } },
  }).jpeg().withMetadata({ orientation: 6 }).toBuffer()
  const out = await referenceNormalizer.normalize({ bytes: new Uint8Array(exif), mime: 'image/jpeg' })
  assert.deepEqual(out.bytes, new Uint8Array(exif))
  assert.equal(out.mime, 'image/jpeg')
})

test('超限的 EXIF 旋转图重编码后栅格按感知轴转正', async () => {
  const { referenceNormalizer } = createCreativeImageCodecs(OPTIONS)
  // 存储 3000×2000 的栅格并声明 orientation=6（感知轴为 2000×3000 的竖图）；
  // 压缩循环按达标尺度输出，只断言转正后的竖轴与等比（2000:3000 = 2:3）。
  const raw = Buffer.alloc(3000 * 2000 * 3)
  for (let index = 0; index < raw.length; index += 1) raw[index] = (index * 7919) % 256
  const exif = await sharp(raw, { raw: { width: 3000, height: 2000, channels: 3 } })
    .jpeg({ quality: 100 }).withMetadata({ orientation: 6 }).toBuffer()
  assert.ok(exif.byteLength > OPTIONS.referenceTargetBytes)
  const out = await referenceNormalizer.normalize({ bytes: new Uint8Array(exif), mime: 'image/jpeg' })
  const facts = await factsOf(out.bytes)
  assert.ok(out.bytes.byteLength <= OPTIONS.referenceTargetBytes)
  assert.ok(facts.width < facts.height, 'orientation 6 swaps the perceived axes; the re-encoded raster must be upright')
  assert.equal(Math.abs(facts.width / facts.height - 2 / 3) < 0.02, true, 'the aspect ratio must follow the perceived axes')
})

// ---------------------------------------------------------------------------
// 安全防线与失败投影。
// ---------------------------------------------------------------------------

test('多帧伪装与伪格式在解码前拒绝', async () => {
  const { referenceNormalizer } = createCreativeImageCodecs(OPTIONS)
  const png = await noisyPng(32, 32)
  // acTL 必须在首个 IDAT 之前（规范要求），插入点在签名 + IHDR 之后。
  const headerEnd = 8 + 25
  const apng = Buffer.concat([png.subarray(0, headerEnd), buildActlChunk(), png.subarray(headerEnd)])
  await assertRejects(() => referenceNormalizer.normalize({ bytes: new Uint8Array(apng), mime: 'image/png' }), /multiple frames/)
  await assertRejects(() => referenceNormalizer.normalize({ bytes: new Uint8Array(Buffer.from('<svg/>')), mime: 'image/png' }), /not a supported/)
})

test('两轮字节目标（提交目标与提交硬门）都走到长边底线仍不达标才失败', async () => {
  // 目标 1 字节不可达：硬门 1 字节同样不可达，两轮阶梯走到底线后按 too_large 抛出。
  const options: CreativeImageCodecOptions = { ...OPTIONS, referenceTargetBytes: 1, referenceMaxAdmissionBytes: 1 }
  const { referenceNormalizer } = createCreativeImageCodecs(options)
  const big = await noisyJpeg(2000, 1000)
  await assertRejects(
    () => referenceNormalizer.normalize({ bytes: new Uint8Array(big), mime: 'image/jpeg' }),
    /could not be compressed within the per-image byte budget/,
  )
  // 失败带 code 'too_large'：上层按 CREATIVE_INPUT_TOO_LARGE 分流（不全归 too_large 的对照在 unsafe 码）。
  try {
    await referenceNormalizer.normalize({ bytes: new Uint8Array(big), mime: 'image/jpeg' })
    assert.fail('expected compression budget rejection')
  } catch (error) {
    assert.equal((error as { code?: string }).code, 'too_large')
  }
})

test('字节不安全失败带 code unsafe（多帧、伪格式、像素炸弹），与 too_large 分流', async () => {
  const { referenceNormalizer } = createCreativeImageCodecs(OPTIONS)
  const png = await noisyPng(32, 32)
  const headerEnd = 8 + 25
  const apng = Buffer.concat([png.subarray(0, headerEnd), buildActlChunk(), png.subarray(headerEnd)])
  try {
    await referenceNormalizer.normalize({ bytes: new Uint8Array(apng), mime: 'image/png' })
    assert.fail('expected multi-frame rejection')
  } catch (error) {
    assert.equal((error as { code?: string }).code, 'unsafe')
  }
  try {
    await referenceNormalizer.normalize({ bytes: new Uint8Array(Buffer.from('<svg/>')), mime: 'image/png' })
    assert.fail('expected unsupported raster rejection')
  } catch (error) {
    assert.equal((error as { code?: string }).code, 'unsafe')
  }
  try {
    await referenceNormalizer.normalize({ bytes: new Uint8Array(declaredPng(64_000, 64_000)), mime: 'image/png' })
    assert.fail('expected pixel bomb rejection')
  } catch (error) {
    assert.equal((error as { code?: string }).code, 'unsafe')
  }
})

test('错误消息不携带图片字节内容', async () => {
  const { referenceNormalizer } = createCreativeImageCodecs(OPTIONS)
  const png = await noisyPng(32, 32)
  const headerEnd = 8 + 25
  const apng = Buffer.concat([png.subarray(0, headerEnd), buildActlChunk(), png.subarray(headerEnd)])
  try {
    await referenceNormalizer.normalize({ bytes: new Uint8Array(apng), mime: 'image/png' })
    assert.fail('expected normalization to reject a multi-frame image')
  } catch (error) {
    const message = (error as Error).message
    assert.ok(!message.includes(apng.toString('base64').slice(0, 24)))
  }
})

// ---------------------------------------------------------------------------
// 常见大图合成的策略回归（运行时可复现，无外部素材、无 skip）：24MP 相机照
// 片、EXIF6 转正、超长边宽图、难压缩 RGBA 与像素炸弹——覆盖与主线审计探针
// 同一主题，CI 可独立跑。
// ---------------------------------------------------------------------------

/** 合成一张 24MP 级高噪 JPEG（块状随机 raw 放大，逼出质量阶梯与缩尺寸路径）。 */
async function bigPhotoJpeg(width: number, height: number, orientation?: number): Promise<Buffer> {
  const block = 16
  const small = Buffer.alloc((width / block) * (height / block) * 3)
  for (let index = 0; index < small.length; index += 1) small[index] = (index * 7919) % 256
  let pipeline = sharp(small, { raw: { width: width / block, height: height / block, channels: 3 } })
    .resize(width, height, { kernel: 'nearest' })
  if (orientation !== undefined) pipeline = pipeline.withMetadata({ orientation })
  return pipeline.jpeg({ quality: 100 }).toBuffer()
}

/** 合成一张高熵 RGBA PNG（alpha 通道压缩不掉，逼出两级字节门）。 */
async function noisyRgbaPng(width: number, height: number): Promise<Buffer> {
  const raw = Buffer.alloc(width * height * 4)
  for (let index = 0; index < raw.length; index += 1) raw[index] = (index * 7919) % 256
  return sharp(raw, { raw: { width, height, channels: 4 } }).png().toBuffer()
}

/** 24MP 照片不是拒绝理由：等比缩入输出目标（软目标或硬门），3:2 保形。 */
test('合成 6000×4000（24MP）照片缩入输出目标且等比 3:2（质量阶梯与缩尺寸）', async () => {
  const { referenceNormalizer } = createCreativeImageCodecs({
    ...OPTIONS,
    referenceTargetBytes: 3_145_728,
    referenceMaxAdmissionBytes: 4_194_304,
  })
  const photo = await bigPhotoJpeg(6000, 4000)
  const out = await referenceNormalizer.normalize({ bytes: new Uint8Array(photo), mime: 'image/jpeg' })
  const facts = await factsOf(out.bytes)
  assert.ok(out.bytes.byteLength <= 4_194_304, 'the 24MP photo must reach the admission gate')
  assert.ok(facts.width * facts.height <= 16_777_216, 'the output must stay within the pixel budget')
  assert.ok(Math.max(facts.width, facts.height) <= 8192, 'the longest edge must be capped')
  assert.equal(Math.abs(facts.width / facts.height - 1.5) < 0.02, true, 'the 3:2 aspect ratio must be preserved')
})

/** EXIF6 的 24MP 照片重编码后按感知轴转正。 */
test('合成 6000×4000（24MP）EXIF6 照片重编码后按感知轴转正', async () => {
  const { referenceNormalizer } = createCreativeImageCodecs({
    ...OPTIONS,
    referenceTargetBytes: 3_145_728,
    referenceMaxAdmissionBytes: 4_194_304,
  })
  const rotated = await bigPhotoJpeg(6000, 4000, 6)
  const out = await referenceNormalizer.normalize({ bytes: new Uint8Array(rotated), mime: 'image/jpeg' })
  const facts = await factsOf(out.bytes)
  assert.ok(facts.width < facts.height, 'the EXIF 6 photo must be upright after re-encode')
  assert.equal(Math.abs(facts.width / facts.height - 2 / 3) < 0.02, true, 'the perceived 2:3 ratio must hold')
  assert.ok(out.bytes.byteLength <= 4_194_304)
  assert.ok(facts.width * facts.height <= 16_777_216)
})

/** 超长边宽图：最长边缩到 8192 内、极端比例保形。 */
test('合成 12000×1800 宽图等比缩入且最长边 ≤8192', async () => {
  const { referenceNormalizer } = createCreativeImageCodecs({
    ...OPTIONS,
    referenceTargetBytes: 3_145_728,
    referenceMaxAdmissionBytes: 4_194_304,
  })
  const wide = await sharp({ create: { width: 12_000, height: 1800, channels: 3, background: { r: 30, g: 120, b: 200 } } }).png().toBuffer()
  const out = await referenceNormalizer.normalize({ bytes: new Uint8Array(wide), mime: 'image/png' })
  const facts = await factsOf(out.bytes)
  assert.ok(Math.max(facts.width, facts.height) <= 8192, 'the longest edge must be capped at 8192')
  assert.equal(Math.abs(facts.width / facts.height - 12_000 / 1800) < 0.02, true, 'the extreme aspect ratio must be preserved')
  assert.ok(out.bytes.byteLength <= 3_145_728)
  assert.ok(facts.width * facts.height <= 16_777_216)
})

/** 难压缩 RGBA：两级字节门收敛、alpha 通道原样保留。 */
test('合成高熵 RGBA 大图经两级字节门收敛且 alpha 保留', async () => {
  const { referenceNormalizer } = createCreativeImageCodecs({
    ...OPTIONS,
    referenceTargetBytes: 3_145_728,
    referenceMaxAdmissionBytes: 4_194_304,
  })
  const rgba = await noisyRgbaPng(1600, 1200)
  const out = await referenceNormalizer.normalize({ bytes: new Uint8Array(rgba), mime: 'image/png' })
  const facts = await factsOf(out.bytes)
  assert.ok(out.bytes.byteLength <= 4_194_304, 'the hard-to-compress RGBA image must reach the admission gate')
  assert.equal(facts.hasAlpha, true, 'RGBA alpha must survive normalization')
  assert.ok(facts.width * facts.height <= 16_777_216)
  assert.ok(Math.max(facts.width, facts.height) <= 8192)
})

// ---------------------------------------------------------------------------
// 辅助。
// ---------------------------------------------------------------------------

/** acTL 块（APNG 动图控制块；libvips 读单帧，字节防线负责拒绝）。 */
function buildActlChunk(): Buffer {
  return pngChunk('acTL', Buffer.alloc(8))
}

/** 断言以固定文本拒绝。 */
async function assertRejects(run: () => Promise<unknown>, pattern: RegExp): Promise<void> {
  await assert.rejects(run, (error: unknown) => error instanceof Error && pattern.test(error.message))
}
