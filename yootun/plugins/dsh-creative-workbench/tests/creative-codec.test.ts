/**
 * 真实图片编解码组件测试（node --test）：工厂配置校验、referenceDecoder 的
 * 签名/MIME/损坏/多帧伪装（acTL 与 MPO 字节防线）/完整解码与 alpha 实测、
 * 文件解码器的常规文件安全读取（符号链接与目录拒绝）、实际字节数与对原字节
 * 的 sha256、解码像素上限在 metadata 前拒绝、错误消息不含路径，以及缩略图
 * 编码器的格式契合（PNG 原图 → PNG 缩略图、JPEG 原图 → JPEG 缩略图）、最长边
 * 约束、不放大、alpha 保留、取消与失败清理、独占写入不覆盖既有文件。素材为
 * sharp 真实合成的 PNG/JPEG 与手工构造的伪装字节，全程独占临时根，无网络。
 * 端到端本机图片回归追加真实 codec/files/gallery/store/tracker 全链（仅下载
 * 字节与查询载荷受控、无网络）：EXIF 方向6 JPEG 锁定感知 64×96 与 16×24
 * 缩略图、原字节与哈希保持、重开后经真实读取租约核对、丢缩略图重建；透明
 * PNG 的 alpha 保留与参考图/文件双解码口径。
 * 运行：`node --test tests/creative-codec.test.ts`
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { constants as fsConstants } from 'node:fs'
import { mkdtemp, mkdir, open, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { crc32 } from 'node:zlib'
import { createRequire } from 'node:module'
import sharp from 'sharp'
import type { ToolCallOutcome } from '@yootun/dsh-workbench-mcp'
import { createCreativeImageCodecs, type CreativeImageCodecs } from '../src/host/codec.ts'
import type { GalleryAsset, RunSettings } from '../src/host/model.ts'
import { openCreativeGallery, type CreativeGallery, type GalleryReadLease } from '../src/host/gallery.ts'
import { createCreativeFilePipeline, type CreativeFileDownloader, type CreativeFilePipeline } from '../src/host/files.ts'
import { createCreativeTracker } from '../src/host/tracker.ts'
import { MEDIA_GET_TOOL_NAME, type CreativeMediaConnector } from '../src/host/media.ts'
import { newIntentId, parseRemoteTaskId, runIdFromIntentId, type RunId } from '../src/host/ids.ts'
import type { CreativeAccessService } from '../src/identity.ts'

/** 一个测试用独占临时根（每个用例独立创建，用例结束删除）。 */
interface TempRoot {
  readonly root: string
  cleanup(): Promise<void>
}

async function makeTempRoot(): Promise<TempRoot> {
  const root = await mkdtemp(join(tmpdir(), 'creative-codec-'))
  return { root, cleanup: () => rm(root, { recursive: true, force: true }) }
}

/** 合成不透明 PNG（真实 sharp 编码）。 */
async function synthPng(width: number, height: number): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background: { r: 30, g: 120, b: 200 } } }).png().toBuffer()
}

/** 合成透明 PNG（alpha 半透明背景）。 */
async function synthPngAlpha(width: number, height: number): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 4, background: { r: 10, g: 200, b: 30, alpha: 0.5 } } }).png().toBuffer()
}

/** 合成 JPEG。 */
async function synthJpeg(width: number, height: number): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background: { r: 200, g: 30, b: 90 } } }).jpeg().toBuffer()
}

/** 构造一个带正确 CRC 的 PNG chunk（length + type + data + crc）；PNG CRC-32 覆盖 type+data。 */
function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length, 0)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body) >>> 0, 0)
  return Buffer.concat([length, body, crc])
}

/** 伪装 APNG：真实 PNG 签名 + 声明 2 帧的 acTL 块（libvips 读 pages 为 undefined 的伪装样本）。 */
async function synthFakeApng(): Promise<Buffer> {
  const png = await synthPng(16, 16)
  const control = Buffer.alloc(8)
  control.writeUInt32BE(2, 0)
  control.writeUInt32BE(0, 4)
  return Buffer.concat([png.subarray(0, 8), pngChunk('acTL', control), png.subarray(8)])
}

/** 伪装 MPO：两个真实 JPEG 流直接拼接（第二 SOF 在第一 SOS 之后）。 */
async function synthMpo(): Promise<Buffer> {
  const first = await synthJpeg(32, 32)
  const second = await synthJpeg(48, 48)
  return Buffer.concat([first, second])
}

/** 保留 PNG 签名但主体为垃圾的损坏样本。 */
async function synthBrokenPng(): Promise<Buffer> {
  const png = await synthPng(16, 16)
  return Buffer.concat([png.subarray(0, 8), Buffer.from('garbage-not-a-chunk-structure')])
}

/** 用当前进程里锁定的 sharp 版本守卫素材真实性。 */
test('仓库锁定的 sharp 0.35.5 可从本插件解析加载', async () => {
  const require = createRequire(import.meta.url)
  // sharp 的 exports 不导出 ./package.json：经解析出的主入口定位包根清单文件。
  const manifestPath = join(dirname(require.resolve('sharp')), '..', 'package.json')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as { version: string }
  assert.equal(manifest.version, '0.35.5')
})

// ---------------------------------------------------------------------------
// 工厂配置校验（misconfiguration fails loud）。
// ---------------------------------------------------------------------------

test('thumbMaxEdge 非正整数时工厂立即拒绝', () => {
  assert.throws(() => createCreativeImageCodecs({ maxDecodedPixels: 1_000_000, thumbMaxEdge: 0, thumbJpegQuality: 80, referenceTargetBytes: 3_145_728, referenceMaxAdmissionBytes: 4_194_304, referenceMaxEdge: 8_192, referenceSourcePixelCeiling: 64_000_000 }), /thumbMaxEdge/)
  assert.throws(() => createCreativeImageCodecs({ maxDecodedPixels: 1_000_000, thumbMaxEdge: 1.5, thumbJpegQuality: 80, referenceTargetBytes: 3_145_728, referenceMaxAdmissionBytes: 4_194_304, referenceMaxEdge: 8_192, referenceSourcePixelCeiling: 64_000_000 }), /thumbMaxEdge/)
})

test('thumbJpegQuality 越界时工厂立即拒绝', () => {
  assert.throws(() => createCreativeImageCodecs({ maxDecodedPixels: 1_000_000, thumbMaxEdge: 512, thumbJpegQuality: 0, referenceTargetBytes: 3_145_728, referenceMaxAdmissionBytes: 4_194_304, referenceMaxEdge: 8_192, referenceSourcePixelCeiling: 64_000_000 }), /thumbJpegQuality/)
  assert.throws(() => createCreativeImageCodecs({ maxDecodedPixels: 1_000_000, thumbMaxEdge: 512, thumbJpegQuality: 101, referenceTargetBytes: 3_145_728, referenceMaxAdmissionBytes: 4_194_304, referenceMaxEdge: 8_192, referenceSourcePixelCeiling: 64_000_000 }), /thumbJpegQuality/)
  assert.throws(() => createCreativeImageCodecs({ maxDecodedPixels: 1_000_000, thumbMaxEdge: 512, thumbJpegQuality: 80.5, referenceTargetBytes: 3_145_728, referenceMaxAdmissionBytes: 4_194_304, referenceMaxEdge: 8_192, referenceSourcePixelCeiling: 64_000_000 }), /thumbJpegQuality/)
})

test('referenceTargetBytes、referenceMaxAdmissionBytes 与 referenceMaxEdge 非正整数时工厂立即拒绝', () => {
  assert.throws(() => createCreativeImageCodecs({ maxDecodedPixels: 1_000_000, thumbMaxEdge: 512, thumbJpegQuality: 80, referenceTargetBytes: 0, referenceMaxAdmissionBytes: 4_194_304, referenceMaxEdge: 8_192, referenceSourcePixelCeiling: 64_000_000 }), /referenceTargetBytes/)
  assert.throws(() => createCreativeImageCodecs({ maxDecodedPixels: 1_000_000, thumbMaxEdge: 512, thumbJpegQuality: 80, referenceTargetBytes: 3_145_728, referenceMaxAdmissionBytes: 0, referenceMaxEdge: 8_192, referenceSourcePixelCeiling: 64_000_000 }), /referenceMaxAdmissionBytes/)
  assert.throws(() => createCreativeImageCodecs({ maxDecodedPixels: 1_000_000, thumbMaxEdge: 512, thumbJpegQuality: 80, referenceTargetBytes: 3_145_728, referenceMaxAdmissionBytes: 4_194_304, referenceMaxEdge: 0, referenceSourcePixelCeiling: 64_000_000 }), /referenceMaxEdge/)
  assert.throws(() => createCreativeImageCodecs({ maxDecodedPixels: 1_000_000, thumbMaxEdge: 512, thumbJpegQuality: 80, referenceTargetBytes: 3_145_728, referenceMaxAdmissionBytes: 4_194_304, referenceMaxEdge: 8_192, referenceSourcePixelCeiling: 0 }), /referenceSourcePixelCeiling/)
})

// ---------------------------------------------------------------------------
// referenceDecoder：bytes → 完整解码实测（签名、MIME、损坏、多帧、alpha）。
// ---------------------------------------------------------------------------

test('referenceDecoder 对真实 PNG 报告实测宽高与 alpha', async () => {
  const { referenceDecoder } = createCreativeImageCodecs({ maxDecodedPixels: 1_000_000, thumbMaxEdge: 64, thumbJpegQuality: 80, referenceTargetBytes: 3_145_728, referenceMaxAdmissionBytes: 4_194_304, referenceMaxEdge: 8_192, referenceSourcePixelCeiling: 64_000_000 })
  const decoded = await referenceDecoder.decode(await synthPng(320, 200))
  assert.deepEqual(decoded, { width: 320, height: 200, hasAlpha: false })
})

test('referenceDecoder 对透明 PNG 报告 hasAlpha true', async () => {
  const { referenceDecoder } = createCreativeImageCodecs({ maxDecodedPixels: 1_000_000, thumbMaxEdge: 64, thumbJpegQuality: 80, referenceTargetBytes: 3_145_728, referenceMaxAdmissionBytes: 4_194_304, referenceMaxEdge: 8_192, referenceSourcePixelCeiling: 64_000_000 })
  const decoded = await referenceDecoder.decode(await synthPngAlpha(64, 48))
  assert.equal(decoded.hasAlpha, true)
  assert.deepEqual([decoded.width, decoded.height], [64, 48])
})

test('referenceDecoder 对真实 JPEG 报告实测宽高且无 alpha', async () => {
  const { referenceDecoder } = createCreativeImageCodecs({ maxDecodedPixels: 1_000_000, thumbMaxEdge: 64, thumbJpegQuality: 80, referenceTargetBytes: 3_145_728, referenceMaxAdmissionBytes: 4_194_304, referenceMaxEdge: 8_192, referenceSourcePixelCeiling: 64_000_000 })
  const decoded = await referenceDecoder.decode(await synthJpeg(200, 320))
  assert.deepEqual(decoded, { width: 200, height: 320, hasAlpha: false })
})

test('referenceDecoder 拒绝带 acTL 块的伪装 APNG（解码前字节防线）', async () => {
  const { referenceDecoder } = createCreativeImageCodecs({ maxDecodedPixels: 1_000_000, thumbMaxEdge: 64, thumbJpegQuality: 80, referenceTargetBytes: 3_145_728, referenceMaxAdmissionBytes: 4_194_304, referenceMaxEdge: 8_192, referenceSourcePixelCeiling: 64_000_000 })
  await assert.rejects(referenceDecoder.decode(await synthFakeApng()), /frame/)
})

test('referenceDecoder 拒绝拼接 MPO 流（SOF 字节防线）', async () => {
  const { referenceDecoder } = createCreativeImageCodecs({ maxDecodedPixels: 1_000_000, thumbMaxEdge: 64, thumbJpegQuality: 80, referenceTargetBytes: 3_145_728, referenceMaxAdmissionBytes: 4_194_304, referenceMaxEdge: 8_192, referenceSourcePixelCeiling: 64_000_000 })
  await assert.rejects(referenceDecoder.decode(await synthMpo()), /frame/)
})

test('referenceDecoder 拒绝保留签名但主体损坏的 PNG', async () => {
  const { referenceDecoder } = createCreativeImageCodecs({ maxDecodedPixels: 1_000_000, thumbMaxEdge: 64, thumbJpegQuality: 80, referenceTargetBytes: 3_145_728, referenceMaxAdmissionBytes: 4_194_304, referenceMaxEdge: 8_192, referenceSourcePixelCeiling: 64_000_000 })
  await assert.rejects(referenceDecoder.decode(await synthBrokenPng()))
})

test('referenceDecoder 拒绝非 PNG/JPEG 签名（SVG、文本、空字节）', async () => {
  const { referenceDecoder } = createCreativeImageCodecs({ maxDecodedPixels: 1_000_000, thumbMaxEdge: 64, thumbJpegQuality: 80, referenceTargetBytes: 3_145_728, referenceMaxAdmissionBytes: 4_194_304, referenceMaxEdge: 8_192, referenceSourcePixelCeiling: 64_000_000 })
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>')
  await assert.rejects(referenceDecoder.decode(svg))
  await assert.rejects(referenceDecoder.decode(Buffer.from('plain text, not an image')))
  await assert.rejects(referenceDecoder.decode(new Uint8Array(0)))
})

test('referenceDecoder 拒绝截断的 JPEG（签名在但解码不完整）', async () => {
  const { referenceDecoder } = createCreativeImageCodecs({ maxDecodedPixels: 1_000_000, thumbMaxEdge: 64, thumbJpegQuality: 80, referenceTargetBytes: 3_145_728, referenceMaxAdmissionBytes: 4_194_304, referenceMaxEdge: 8_192, referenceSourcePixelCeiling: 64_000_000 })
  const jpeg = await synthJpeg(400, 400)
  await assert.rejects(referenceDecoder.decode(jpeg.subarray(0, Math.floor(jpeg.length / 2))))
})

// ---------------------------------------------------------------------------
// decoder（files.ts 版）：安全读取普通文件 + 实际字节/sha256 原字节 + 像素上限。
// ---------------------------------------------------------------------------

interface CodecFixture {
  readonly root: string
  readonly codecs: ReturnType<typeof createCreativeImageCodecs>
  cleanup(): Promise<void>
}

async function makeFixture(thumbMaxEdge = 64): Promise<CodecFixture> {
  const temp = await makeTempRoot()
  await mkdir(join(temp.root, 'staging'))
  return { root: temp.root, codecs: createCreativeImageCodecs({ maxDecodedPixels: 1_000_000, thumbMaxEdge, thumbJpegQuality: 80, referenceTargetBytes: 3_145_728, referenceMaxAdmissionBytes: 4_194_304, referenceMaxEdge: 8_192, referenceSourcePixelCeiling: 64_000_000 }), cleanup: temp.cleanup }
}

test('decoder 对真实 PNG 文件返回实测 MIME、宽高、实际字节数与原字节 sha256', async () => {
  const fixture = await makeFixture()
  try {
    const png = await synthPng(100, 60)
    const path = join(fixture.root, 'staging', 'sample.png')
    await writeFile(path, png)
    const decoded = await fixture.codecs.decoder.decode({ path, maxPixels: 1_000_000 })
    assert.equal(decoded.mime, 'image/png')
    assert.deepEqual([decoded.width, decoded.height], [100, 60])
    assert.equal(decoded.bytes, png.length)
    assert.equal(decoded.sha256, createHash('sha256').update(png).digest('hex'))
    assert.match(decoded.sha256, /^[0-9a-f]{64}$/)
  } finally {
    await fixture.cleanup()
  }
})

test('decoder 对真实 JPEG 文件返回 image/png 之外的实测 image/jpeg', async () => {
  const fixture = await makeFixture()
  try {
    const jpeg = await synthJpeg(60, 100)
    const path = join(fixture.root, 'staging', 'sample.jpeg')
    await writeFile(path, jpeg)
    const decoded = await fixture.codecs.decoder.decode({ path, maxPixels: 1_000_000 })
    assert.equal(decoded.mime, 'image/jpeg')
    assert.equal(decoded.bytes, jpeg.length)
    assert.equal(decoded.sha256, createHash('sha256').update(jpeg).digest('hex'))
  } finally {
    await fixture.cleanup()
  }
})

test('decoder 在解码前按 metadata 拒绝超过 maxPixels 的图片', async () => {
  const fixture = await makeFixture()
  try {
    // 3000x3000 真实 PNG（9M 像素）：超过 1M 上限必须在完整解码前拒绝。
    const png = await synthPng(3000, 3000)
    const path = join(fixture.root, 'staging', 'huge.png')
    await writeFile(path, png)
    await assert.rejects(fixture.codecs.decoder.decode({ path, maxPixels: 1_000_000 }), /pixel/)
  } finally {
    await fixture.cleanup()
  }
})

test('decoder 拒绝损坏、多帧伪装与非图像签名的文件字节', async () => {
  const fixture = await makeFixture()
  try {
    const staging = join(fixture.root, 'staging')
    const broken = join(staging, 'broken.png')
    await writeFile(broken, await synthBrokenPng())
    await assert.rejects(fixture.codecs.decoder.decode({ path: broken, maxPixels: 1_000_000 }))

    const apng = join(staging, 'fake-apng.png')
    await writeFile(apng, await synthFakeApng())
    await assert.rejects(fixture.codecs.decoder.decode({ path: apng, maxPixels: 1_000_000 }), /frame/)

    const mpo = join(staging, 'fake-mpo.jpeg')
    await writeFile(mpo, await synthMpo())
    await assert.rejects(fixture.codecs.decoder.decode({ path: mpo, maxPixels: 1_000_000 }), /frame/)

    const svg = join(staging, 'vector.svg')
    await writeFile(svg, '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>')
    await assert.rejects(fixture.codecs.decoder.decode({ path: svg, maxPixels: 1_000_000 }))
  } finally {
    await fixture.cleanup()
  }
})

test('decoder 拒绝符号链接与非常规文件目标（安全读取普通文件）', async () => {
  const fixture = await makeFixture()
  try {
    const staging = join(fixture.root, 'staging')
    const real = join(staging, 'real.png')
    await writeFile(real, await synthPng(16, 16))
    const link = join(staging, 'link.png')
    await symlink(real, link)
    const linkFailure = await fixture.codecs.decoder.decode({ path: link, maxPixels: 1_000_000 }).then(
      () => null,
      (error: NodeJS.ErrnoException) => error,
    )
    assert.ok(linkFailure !== null, 'symbolic link target must be rejected')
    assert.equal(typeof linkFailure.code, 'string', 'symlink rejection carries an errno code for IO projection')

    const directory = join(fixture.root, 'a-directory')
    await mkdir(directory)
    const dirFailure = await fixture.codecs.decoder.decode({ path: directory, maxPixels: 1_000_000 }).then(
      () => null,
      (error: NodeJS.ErrnoException) => error,
    )
    assert.ok(dirFailure !== null, 'directory target must be rejected')
  } finally {
    await fixture.cleanup()
  }
})

test('decoder 拒绝 FIFO 目标（O_NONBLOCK 防挂死）', async (t) => {
  const fixture = await makeFixture()
  t.after(() => fixture.cleanup())
  const fifo = join(fixture.root, 'staging', 'pipe.png')
  // node:fs 的 ESM 导出无 mkfifoSync；测试环境为 Linux，用系统 mkfifo 创建 FIFO。
  execFileSync('mkfifo', [fifo])
  const failure = await fixture.codecs.decoder.decode({ path: fifo, maxPixels: 1_000_000 }).then(
    () => null,
    (error: NodeJS.ErrnoException) => error,
  )
  assert.ok(failure !== null, 'fifo target must be rejected')
})

test('decoder 对缺失文件抛带 errno code 的错误（供 CREATIVE_SAVE_IO 投影）', async () => {
  const fixture = await makeFixture()
  try {
    const missing = join(fixture.root, 'staging', 'absent.png')
    const failure = await fixture.codecs.decoder.decode({ path: missing, maxPixels: 1_000_000 }).then(
      () => null,
      (error: NodeJS.ErrnoException) => error,
    )
    assert.ok(failure !== null)
    assert.equal(failure.code, 'ENOENT')
  } finally {
    await fixture.cleanup()
  }
})

test('decoder 与缩略图编码器的错误消息不泄露路径', async () => {
  const fixture = await makeFixture()
  try {
    const staging = join(fixture.root, 'staging')
    const failures: unknown[] = []
    const collect = async (run: () => Promise<unknown>): Promise<void> => {
      await run().catch((error: unknown) => failures.push(error))
    }
    await collect(() => fixture.codecs.decoder.decode({ path: join(staging, 'absent.png'), maxPixels: 1_000_000 }))
    const broken = join(staging, 'broken.png')
    await writeFile(broken, await synthBrokenPng())
    await collect(() => fixture.codecs.decoder.decode({ path: broken, maxPixels: 1_000_000 }))
    await collect(() => fixture.codecs.decoder.decode({ path: join(staging, 'vector.svg'), maxPixels: 1_000_000 }).catch(async () => {
      await writeFile(join(staging, 'vector.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>')
      return fixture.codecs.decoder.decode({ path: join(staging, 'vector.svg'), maxPixels: 1_000_000 })
    }))
    await collect(() => fixture.codecs.thumbEncoder.encode({
      sourcePath: join(staging, 'absent.png'),
      mime: 'image/png',
      targetPath: join(staging, 'thumb-absent.png'),
      signal: new AbortController().signal,
    }))
    for (const failure of failures) {
      assert.ok(failure instanceof Error)
      assert.ok(!failure.message.includes(fixture.root), `error message must not contain the temp root: ${failure.message}`)
      assert.ok(!failure.message.includes('staging'), `error message must not contain the path: ${failure.message}`)
    }
    assert.ok(failures.length >= 3)
  } finally {
    await fixture.cleanup()
  }
})

// ---------------------------------------------------------------------------
// thumbEncoder：格式契合、尺寸约束、alpha、取消与清理、独占写入。
// ---------------------------------------------------------------------------

/** 按 PNG/JPEG 签名识别缩略图产物格式。 */
function sniffFormat(bytes: Uint8Array): 'png' | 'jpeg' | 'other' {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50) return 'png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg'
  return 'other'
}

test('thumbEncoder 从 PNG 原图生成可解码的 PNG 缩略图（格式与图库响应契合）', async () => {
  const fixture = await makeFixture(64)
  try {
    const original = join(fixture.root, 'staging', 'original.png')
    await writeFile(original, await synthPng(400, 200))
    const target = join(fixture.root, 'staging', 'thumb.png')
    await fixture.codecs.thumbEncoder.encode({
      sourcePath: original,
      mime: 'image/png',
      targetPath: target,
      signal: new AbortController().signal,
    })
    const thumb = await readFile(target)
    assert.equal(sniffFormat(thumb), 'png')
    // 缩略图可由同一 decoder 完整解码并核验：mime 与 request.mime 同源。
    const decoded = await fixture.codecs.decoder.decode({ path: target, maxPixels: 1_000_000 })
    assert.equal(decoded.mime, 'image/png')
    assert.ok(decoded.width <= 64 && decoded.height <= 64)
    assert.deepEqual([decoded.width, decoded.height], [64, 32])
  } finally {
    await fixture.cleanup()
  }
})

test('thumbEncoder 从 JPEG 原图生成 JPEG 缩略图（共享 lease.mime 的响应格式）', async () => {
  const fixture = await makeFixture(64)
  try {
    const original = join(fixture.root, 'staging', 'original.jpeg')
    await writeFile(original, await synthJpeg(200, 400))
    const target = join(fixture.root, 'staging', 'thumb.jpeg')
    await fixture.codecs.thumbEncoder.encode({
      sourcePath: original,
      mime: 'image/jpeg',
      targetPath: target,
      signal: new AbortController().signal,
    })
    const thumb = await readFile(target)
    assert.equal(sniffFormat(thumb), 'jpeg')
    const decoded = await fixture.codecs.decoder.decode({ path: target, maxPixels: 1_000_000 })
    assert.equal(decoded.mime, 'image/jpeg')
    assert.deepEqual([decoded.width, decoded.height], [32, 64])
  } finally {
    await fixture.cleanup()
  }
})

test('thumbEncoder 不放大小于最长边约束的原图', async () => {
  const fixture = await makeFixture(512)
  try {
    const original = join(fixture.root, 'staging', 'small.png')
    await writeFile(original, await synthPng(200, 100))
    const target = join(fixture.root, 'staging', 'thumb-small.png')
    await fixture.codecs.thumbEncoder.encode({
      sourcePath: original,
      mime: 'image/png',
      targetPath: target,
      signal: new AbortController().signal,
    })
    const decoded = await fixture.codecs.decoder.decode({ path: target, maxPixels: 1_000_000 })
    assert.deepEqual([decoded.width, decoded.height], [200, 100])
  } finally {
    await fixture.cleanup()
  }
})

test('thumbEncoder 保留透明 PNG 的 alpha 通道', async () => {
  const fixture = await makeFixture(64)
  try {
    const original = join(fixture.root, 'staging', 'alpha.png')
    await writeFile(original, await synthPngAlpha(300, 300))
    const target = join(fixture.root, 'staging', 'thumb-alpha.png')
    await fixture.codecs.thumbEncoder.encode({
      sourcePath: original,
      mime: 'image/png',
      targetPath: target,
      signal: new AbortController().signal,
    })
    const decoded = await fixture.codecs.decoder.decode({ path: target, maxPixels: 1_000_000 })
    assert.equal(decoded.mime, 'image/png')
    // 透明缩略图仍可完整解码：经 referenceDecoder 验证 alpha 实测保留。
    const alpha = await fixture.codecs.referenceDecoder.decode(await readFile(target))
    assert.equal(alpha.hasAlpha, true)
  } finally {
    await fixture.cleanup()
  }
})

test('thumbEncoder 拒绝声明的 mime 与原图实际格式不一致', async () => {
  const fixture = await makeFixture(64)
  try {
    const original = join(fixture.root, 'staging', 'actually-png.jpeg')
    await writeFile(original, await synthPng(64, 64))
    const target = join(fixture.root, 'staging', 'thumb-mismatch.jpeg')
    await assert.rejects(fixture.codecs.thumbEncoder.encode({
      sourcePath: original,
      mime: 'image/jpeg',
      targetPath: target,
      signal: new AbortController().signal,
    }))
    await assert.rejects(() => readFile(target), (error: NodeJS.ErrnoException) => error.code === 'ENOENT')
  } finally {
    await fixture.cleanup()
  }
})

test('thumbEncoder 对损坏原图失败且不留下目标残件', async () => {
  const fixture = await makeFixture(64)
  try {
    const staging = join(fixture.root, 'staging')
    const broken = join(staging, 'broken-original.png')
    await writeFile(broken, await synthBrokenPng())
    const target = join(staging, 'thumb-broken.png')
    await assert.rejects(fixture.codecs.thumbEncoder.encode({
      sourcePath: broken,
      mime: 'image/png',
      targetPath: target,
      signal: new AbortController().signal,
    }))
    await assert.rejects(() => readFile(target), (error: NodeJS.ErrnoException) => error.code === 'ENOENT')
  } finally {
    await fixture.cleanup()
  }
})

test('thumbEncoder 对缺失原图抛带 errno code 的错误', async () => {
  const fixture = await makeFixture(64)
  try {
    const failure = await fixture.codecs.thumbEncoder.encode({
      sourcePath: join(fixture.root, 'staging', 'absent.png'),
      mime: 'image/png',
      targetPath: join(fixture.root, 'staging', 'thumb-absent.png'),
      signal: new AbortController().signal,
    }).then(() => null, (error: NodeJS.ErrnoException) => error)
    assert.ok(failure !== null)
    assert.equal(failure.code, 'ENOENT')
  } finally {
    await fixture.cleanup()
  }
})

test('thumbEncoder 已中止的信号在开工前拒绝且不产生任何文件', async () => {
  const fixture = await makeFixture(64)
  try {
    const original = join(fixture.root, 'staging', 'original.png')
    await writeFile(original, await synthPng(64, 64))
    const target = join(fixture.root, 'staging', 'thumb-aborted.png')
    const controller = new AbortController()
    controller.abort()
    await assert.rejects(fixture.codecs.thumbEncoder.encode({
      sourcePath: original,
      mime: 'image/png',
      targetPath: target,
      signal: controller.signal,
    }))
    await assert.rejects(() => readFile(target), (error: NodeJS.ErrnoException) => error.code === 'ENOENT')
  } finally {
    await fixture.cleanup()
  }
})

test('thumbEncoder 编码过程中到达的取消信号拒绝并保持目标不存在', async () => {
  const fixture = await makeFixture(64)
  try {
    // 用大原图放大编码时长，使「编码期间中止」可达；产物只在检查点后写盘。
    const original = join(fixture.root, 'staging', 'large.png')
    await writeFile(original, await synthPng(1500, 1500))
    const target = join(fixture.root, 'staging', 'thumb-race.png')
    const controller = new AbortController()
    const attempt = fixture.codecs.thumbEncoder.encode({
      sourcePath: original,
      mime: 'image/png',
      targetPath: target,
      signal: controller.signal,
    })
    controller.abort()
    await assert.rejects(attempt)
    await assert.rejects(() => readFile(target), (error: NodeJS.ErrnoException) => error.code === 'ENOENT')
  } finally {
    await fixture.cleanup()
  }
})

test('thumbEncoder 以独占方式新建目标且不覆盖既有文件', async () => {
  const fixture = await makeFixture(64)
  try {
    const original = join(fixture.root, 'staging', 'original.png')
    await writeFile(original, await synthPng(64, 64))
    const target = join(fixture.root, 'staging', 'thumb-existing.png')
    const existing = Buffer.from('pre-existing sentinel bytes')
    await writeFile(target, existing)
    await assert.rejects(fixture.codecs.thumbEncoder.encode({
      sourcePath: original,
      mime: 'image/png',
      targetPath: target,
      signal: new AbortController().signal,
    }))
    assert.deepEqual(await readFile(target), existing)
  } finally {
    await fixture.cleanup()
  }
})

test('thumbEncoder 编码失败或被取消后不留 staging 残件', async () => {
  const fixture = await makeFixture(64)
  try {
    const staging = join(fixture.root, 'staging')
    const broken = join(staging, 'broken.png')
    await writeFile(broken, await synthBrokenPng())
    await fixture.codecs.thumbEncoder.encode({
      sourcePath: broken,
      mime: 'image/png',
      targetPath: join(staging, 'thumb-cleanup.png'),
      signal: new AbortController().signal,
    }).catch(() => undefined)
    const controller = new AbortController()
    controller.abort()
    await fixture.codecs.thumbEncoder.encode({
      sourcePath: broken,
      mime: 'image/png',
      targetPath: join(staging, 'thumb-cleanup-aborted.png'),
      signal: controller.signal,
    }).catch(() => undefined)
    // staging 中除测试素材外不应有任何编码器残件。
    const { readdir } = await import('node:fs/promises')
    const names = await readdir(staging)
    assert.deepEqual(names.sort(), ['broken.png'])
  } finally {
    await fixture.cleanup()
  }
})

test('decoder 以 nofollow 语义读取受控原件（常规文件成功路径不受影响）', async () => {
  const fixture = await makeFixture(64)
  try {
    // O_NOFOLLOW 只拒符号链接；真实常规文件路径必须照常可读。
    const png = await synthPng(32, 32)
    const path = join(fixture.root, 'staging', 'normal.png')
    await writeFile(path, png)
    const decoded = await fixture.codecs.decoder.decode({ path, maxPixels: 1_000_000 })
    assert.equal(decoded.bytes, png.length)
    // 写入端以独占标志校验（wx = O_CREAT|O_EXCL|O_WRONLY）。
    const handle = await open(join(fixture.root, 'staging', 'exclusive.png'), fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o600)
    await handle.close()
  } finally {
    await fixture.cleanup()
  }
})

// ---------------------------------------------------------------------------
// 端到端本机图片回归：真实 codec（sharp）+ 真实 files 管线 + 真实
// gallery/store + 真实 tracker 全链；仅下载替换为受控本地合成字节、查询载荷
// 受控，不发起任何网络。覆盖 EXIF 方向感知轴与 alpha 的端到端事实（H07/H09
// 的真实解码口径）。
// ---------------------------------------------------------------------------

/** EXIF 方向 6（存储栅格顺时针旋转 90° 后展示）的最小 APP1 段：II 小端 TIFF 头 + 单个 Orientation=6 短整型条目。 */
const EXIF_ORIENTATION_6_SEGMENT = Buffer.from(
  'ffe1002245786966000049492a0008000000010012010300010000000600000000000000',
  'hex',
)

/**
 * 合成携带 EXIF 方向 6 的真实 JPEG：SOI 之后插入最小 APP1 段；存储
 * `width×height`，感知 `height×width`（方向 5–8 的转置语义）。
 */
async function synthJpegOrientation6(width: number, height: number): Promise<Buffer> {
  const base = await sharp({ create: { width, height, channels: 3, background: { r: 200, g: 30, b: 90 } } }).jpeg().toBuffer()
  return Buffer.concat([base.subarray(0, 2), EXIF_ORIENTATION_6_SEGMENT, base.subarray(2)])
}

/** sha256 小写 hex（端到端期望值的唯一来源）。 */
function sha256Of(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/** 端到端受控时钟起点（毫秒）。 */
const E2E_NOW_MS = 1_760_000_000_000
/** 未过期有效期（相对端到端时钟一小时后）。 */
const E2E_FRESH_EXPIRY = new Date(E2E_NOW_MS + 3_600_000).toISOString()
/** 端到端合法远端单图 ID（旧单图形态：一轮 get 即终态）。 */
const E2E_REMOTE_ID = parseRemoteTaskId('ark_image_single_0000000000000000000000000000000001')
/** 端到端请求设置（实施单 §1.4 默认值）。 */
const E2E_SETTINGS: RunSettings = {
  channel: 'ark',
  model: 'doubao-seedream-5-5-261028',
  ratio: null,
  resolution: '1K',
  outputFormat: 'png',
  background: 'auto',
  optimizeMode: 'standard',
}
/** 端到端缩略图最长边（24：64×96 原图的缩略图锁定 16×24）。 */
const E2E_THUMB_MAX_EDGE = 24

/** 受控本地下载替身：按 URL 查合成字节表并以独占 0600 写目标；不发起任何网络。 */
function localBytesDownloader(contents: Map<string, Buffer>): CreativeFileDownloader {
  return {
    async download(request) {
      const bytes = contents.get(request.url)
      if (bytes === undefined) throw new Error(`no synthetic bytes registered for ${request.url}`)
      const handle = await open(request.targetPath, 'wx', 0o600)
      try {
        await handle.writeFile(bytes)
      } finally {
        await handle.close()
      }
      return { bytes: bytes.byteLength }
    },
  }
}

/** 打开真实 gallery 与真实文件管线（rebuildThumb 缝绑定本实例管线，真实装配形态）。 */
async function openE2eGallery(
  stateDir: string,
  codecs: CreativeImageCodecs,
  downloader: CreativeFileDownloader,
): Promise<{ gallery: CreativeGallery; pipeline: CreativeFilePipeline }> {
  let pipelineRef: CreativeFilePipeline | null = null
  const gallery = await openCreativeGallery(stateDir, 'employee-001', {
    now: () => new Date(E2E_NOW_MS).toISOString(),
    rebuildThumb: (assetId, ext) => {
      if (pipelineRef === null) throw new Error('pipeline not ready')
      return pipelineRef.rebuildThumb(assetId, ext)
    },
  })
  const pipeline = createCreativeFilePipeline(
    { store: gallery.store, downloader, decoder: codecs.decoder, thumbEncoder: codecs.thumbEncoder },
    { now: () => E2E_NOW_MS, maxDownloadBytes: 65_536, maxDecodedPixels: 1_000_000, openaiDownloadHost: null },
  )
  pipelineRef = pipeline
  return { gallery, pipeline }
}

/** 单图查询替身连接器：只应答 media get（返回预置 succeeded 投影）并记录查询次数。 */
function oneShotGetConnector(payload: Record<string, unknown>): { face: CreativeMediaConnector; getCalls(): number } {
  let calls = 0
  return {
    face: {
      async callTool(_caller, _domain, name, _args, _signal): Promise<ToolCallOutcome> {
        if (name !== MEDIA_GET_TOOL_NAME) throw new Error(`unexpected tool call: ${name}`)
        calls += 1
        return { structuredContent: payload, content: null }
      },
    },
    getCalls: () => calls,
  }
}

/** 恒定同代次票据的授权替身（tracker 每轮复核通过）。 */
function steadyAccess(employeeId: string): CreativeAccessService {
  const ticket = { employeeId, generation: 1, isCurrent: (): boolean => true }
  const state = { phase: 'authorized' as const, employeeId, reason: null, generation: 1 }
  return {
    state: { getSnapshot: () => state, subscribe: () => () => {} },
    current: () => ticket,
    refresh(): void {},
    async verify() { return ticket },
    onInvalidate: () => () => {},
    dispose() {},
  }
}

/** 端到端装配：独占临时根 + 真实 codec/gallery/files/tracker；下载表由用例预置。 */
async function makeE2eHarness(options: {
  readonly codecs: CreativeImageCodecs
  readonly contents: Map<string, Buffer>
  /** 本次查询投影引用的输出 URL（下载替身的查表键）。 */
  readonly url: string
}): Promise<{
  readonly dir: string
  readonly gallery: CreativeGallery
  readonly tracker: ReturnType<typeof createCreativeTracker>
  readonly connector: ReturnType<typeof oneShotGetConnector>
  /** tracker 排程的下一次轮询延迟；一轮收敛的批次恒为空。 */
  readonly scheduled: number[]
  seedRun(): Promise<RunId>
  cleanup(): Promise<void>
}> {
  const dir = await mkdtemp(join(tmpdir(), 'creative-codec-e2e-'))
  const downloader = localBytesDownloader(options.contents)
  const { gallery, pipeline } = await openE2eGallery(dir, options.codecs, downloader)
  const payload = {
    id: E2E_REMOTE_ID,
    channel: 'ark',
    kind: 'image',
    status: 'succeeded',
    created_at: new Date(E2E_NOW_MS - 60_000).toISOString(),
    updated_at: new Date(E2E_NOW_MS).toISOString(),
    outputs: [{ type: 'image', url: options.url, expires_at: E2E_FRESH_EXPIRY, size: null, width: null, height: null, format: null }],
  }
  const connector = oneShotGetConnector(payload)
  const scheduled: number[] = []
  const tracker = createCreativeTracker(
    { store: gallery.store, connector: connector.face, access: steadyAccess('employee-001'), pipeline },
    {
      now: () => E2E_NOW_MS,
      schedule: (ms, fn) => {
        scheduled.push(ms)
        const timer = setTimeout(fn, ms)
        return () => clearTimeout(timer)
      },
    },
  )
  return {
    dir,
    gallery,
    tracker,
    connector,
    scheduled,
    async seedRun(): Promise<RunId> {
      const intentId = newIntentId()
      const registered = await gallery.store.registerRun({
        intentId,
        intentDigest: 'a'.repeat(64),
        prompt: '端到端合成提示词',
        settings: { ...E2E_SETTINGS },
        requestedCount: 1,
        referenceCount: 0,
      })
      assert.equal(registered.outcome, 'created')
      const runId = runIdFromIntentId(intentId)
      await gallery.store.updateRun(runId, (current) => ({ ...current, phase: 'tracking', remoteId: E2E_REMOTE_ID }))
      return runId
    },
    cleanup: async () => {
      tracker.dispose()
      await gallery.dispose()
      await rm(dir, { recursive: true, force: true })
    },
  }
}

/** 读完一个读取租约句柄的全部字节并关闭租约（真实读取路径）。 */
async function readLeaseBytes(lease: GalleryReadLease): Promise<Buffer> {
  try {
    return await lease.handle.readFile()
  } finally {
    await lease.close()
  }
}

/** 读取一个已收敛槽位的唯一作品记录（保存收敛断言的集中点）。 */
function savedAssetOf(gallery: CreativeGallery, runId: RunId): GalleryAsset {
  const run = gallery.store.findRun(runId)
  assert.ok(run !== null, 'the tracked run must stay registered')
  const slot = run.slots[0]
  assert.ok(slot !== undefined, 'the single-slot run must carry slot 1')
  assert.equal(slot.save, 'saved')
  assert.ok(slot.assetId !== null, 'the saved slot must keep its registered asset id')
  const asset = gallery.store.readIndex().assets.find((candidate) => candidate.assetId === slot.assetId)
  assert.ok(asset !== undefined, 'exactly one asset record backs the saved slot')
  return asset
}

/** 排空微任务与数轮宏任务（void 调用的后台保存链在这些轮转中收敛）。 */
async function flushRelaxed(rounds = 5): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise<void>((resolve) => { setTimeout(resolve, 0) })
    await new Promise<void>((resolve) => { setImmediate(resolve) })
  }
}

/** 条件等待：真实宏任务轮询直到条件成立或截止（保存链有真实落盘 IO）。 */
async function waitFor(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 2_000
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`condition not met: ${what}`)
    await new Promise<void>((resolve) => { setTimeout(resolve, 1) })
  }
  await flushRelaxed()
}

/** 员工根 staging 目录的当前条目名（目录尚未建立时视为空）。 */
async function e2eStagingNames(gallery: CreativeGallery): Promise<string[]> {
  try {
    return await readdir(gallery.layout.stagingDir)
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

/** 进程级 unhandledRejection 收集器：后台保存链的任何逃逸拒绝都是断言失败。 */
function watchRejections(): { install(): void; assertNone(): void; stop(): void } {
  const rejections: unknown[] = []
  const onRejection = (reason: unknown): void => { rejections.push(reason) }
  return {
    install() { process.on('unhandledRejection', onRejection) },
    assertNone() { assert.deepEqual(rejections, [], 'no background save failure may escape as an unhandled rejection') },
    stop() { process.off('unhandledRejection', onRejection) },
  }
}

test('端到端回归：EXIF 方向6 JPEG 经真实跟踪器落盘为 64×96，重开租约核对原件与 16×24 缩略图，丢缩略图可重建', async () => {
  const codecs = createCreativeImageCodecs({ maxDecodedPixels: 1_000_000, thumbMaxEdge: E2E_THUMB_MAX_EDGE, thumbJpegQuality: 80, referenceTargetBytes: 3_145_728, referenceMaxAdmissionBytes: 4_194_304, referenceMaxEdge: 8_192, referenceSourcePixelCeiling: 64_000_000 })
  const jpeg = await synthJpegOrientation6(96, 64)
  // 参考图口径先行：同一字节作为参考图必须报感知轴 64×96（EXIF 方向生效）。
  assert.deepEqual(await codecs.referenceDecoder.decode(jpeg), { width: 64, height: 96, hasAlpha: false })

  const url = 'synthetic://exif-orientation-6.jpeg'
  const contents = new Map<string, Buffer>()
  const h = await makeE2eHarness({ codecs, contents, url })
  const rejections = watchRejections()
  rejections.install()
  try {
    contents.set(url, jpeg)
    const runId = await h.seedRun()
    assert.deepEqual(await h.tracker.trackRun(runId), { started: true })
    await waitFor(() => h.gallery.store.findRun(runId)?.slots[0]?.save === 'saved', 'the slot converges to saved')
    await flushRelaxed(20)
    await h.tracker.dispose()

    // 一轮 get 即收敛：settled 后不再查询、不再排程。
    assert.equal(h.connector.getCalls(), 1)
    assert.deepEqual(h.scheduled, [])

    const asset = savedAssetOf(h.gallery, runId)
    assert.equal(asset.mime, 'image/jpeg')
    assert.deepEqual([asset.width, asset.height], [64, 96])
    assert.equal(asset.bytes, jpeg.byteLength)
    assert.equal(asset.sha256, sha256Of(jpeg))
    // 原件字节保持：落盘内容与合成字节逐位一致（EXIF 段在内）；staging 零残留。
    assert.deepEqual(await readFile(h.gallery.layout.originalPath(asset.assetId, 'jpeg')), jpeg)
    assert.deepEqual(await e2eStagingNames(h.gallery), [])

    // 关闭重开：经真实读取租约核对原件与缩略图的内容、MIME 与长度。
    await h.gallery.dispose()
    const reopened = await openE2eGallery(h.dir, codecs, localBytesDownloader(contents))
    try {
      const originalLease = await reopened.gallery.openRead(asset.assetId, 'original')
      const originalBytes = await readLeaseBytes(originalLease)
      assert.equal(originalLease.mime, 'image/jpeg')
      assert.equal(originalLease.bytes, originalBytes.byteLength)
      assert.deepEqual([originalLease.width, originalLease.height], [64, 96])
      assert.deepEqual(originalBytes, jpeg)

      const thumbLease = await reopened.gallery.openRead(asset.assetId, 'thumb')
      const thumbBytes = await readLeaseBytes(thumbLease)
      assert.equal(thumbLease.mime, 'image/jpeg')
      assert.equal(thumbLease.bytes, thumbBytes.byteLength)
      assert.deepEqual([thumbLease.width, thumbLease.height], [64, 96])
      // 缩略图实测 16×24 且无 EXIF 方向（感知轴即存储轴）；租约长度与解码事实一致。
      const thumbFacts = await codecs.decoder.decode({ path: reopened.gallery.layout.thumbPath(asset.assetId, 'jpeg'), maxPixels: 1_000_000 })
      assert.equal(thumbFacts.mime, 'image/jpeg')
      assert.deepEqual([thumbFacts.width, thumbFacts.height], [16, 24])
      assert.equal(thumbFacts.bytes, thumbBytes.byteLength)
      assert.equal(thumbFacts.sha256, sha256Of(thumbBytes))

      // 丢缩略图后经真实重启形态的新管线重建，再次经租约核对可读。
      await rm(reopened.gallery.layout.thumbPath(asset.assetId, 'jpeg'), { force: true })
      const repaired = await reopened.gallery.repairThumbs()
      assert.deepEqual(repaired.failed, [])
      assert.deepEqual(repaired.repaired, [asset.assetId])
      const rebuiltLease = await reopened.gallery.openRead(asset.assetId, 'thumb')
      const rebuiltBytes = await readLeaseBytes(rebuiltLease)
      assert.equal(rebuiltLease.bytes, rebuiltBytes.byteLength)
      assert.deepEqual([rebuiltLease.width, rebuiltLease.height], [64, 96])
      const rebuiltFacts = await codecs.decoder.decode({ path: reopened.gallery.layout.thumbPath(asset.assetId, 'jpeg'), maxPixels: 1_000_000 })
      assert.deepEqual([rebuiltFacts.width, rebuiltFacts.height], [16, 24])
      assert.equal(rebuiltFacts.bytes, rebuiltBytes.byteLength)
    } finally {
      await reopened.gallery.dispose()
    }
    rejections.assertNone()
  } finally {
    rejections.stop()
    await h.cleanup()
  }
})

test('端到端回归：透明 PNG 全链保存，重开租约核对原件与缩略图的 alpha、字节与双解码口径', async () => {
  const codecs = createCreativeImageCodecs({ maxDecodedPixels: 1_000_000, thumbMaxEdge: E2E_THUMB_MAX_EDGE, thumbJpegQuality: 80, referenceTargetBytes: 3_145_728, referenceMaxAdmissionBytes: 4_194_304, referenceMaxEdge: 8_192, referenceSourcePixelCeiling: 64_000_000 })
  const png = await synthPngAlpha(40, 60)
  // 参考图口径：alpha 实测保留。
  assert.deepEqual(await codecs.referenceDecoder.decode(png), { width: 40, height: 60, hasAlpha: true })

  const url = 'synthetic://transparent-png.png'
  const contents = new Map<string, Buffer>()
  const h = await makeE2eHarness({ codecs, contents, url })
  const rejections = watchRejections()
  rejections.install()
  try {
    contents.set(url, png)
    const runId = await h.seedRun()
    assert.deepEqual(await h.tracker.trackRun(runId), { started: true })
    await waitFor(() => h.gallery.store.findRun(runId)?.slots[0]?.save === 'saved', 'the slot converges to saved')
    await flushRelaxed(20)
    await h.tracker.dispose()

    const asset = savedAssetOf(h.gallery, runId)
    assert.equal(asset.mime, 'image/png')
    assert.deepEqual([asset.width, asset.height], [40, 60])
    assert.equal(asset.bytes, png.byteLength)
    assert.equal(asset.sha256, sha256Of(png))
    // 文件口径与参考图口径对同一落盘字节报告同一宽高与哈希（同口径）。
    const fileFacts = await codecs.decoder.decode({ path: h.gallery.layout.originalPath(asset.assetId, 'png'), maxPixels: 1_000_000 })
    assert.deepEqual([fileFacts.width, fileFacts.height], [40, 60])
    assert.equal(fileFacts.mime, 'image/png')
    assert.equal(fileFacts.sha256, sha256Of(png))

    await h.gallery.dispose()
    const reopened = await openE2eGallery(h.dir, codecs, localBytesDownloader(contents))
    try {
      const originalLease = await reopened.gallery.openRead(asset.assetId, 'original')
      const originalBytes = await readLeaseBytes(originalLease)
      assert.equal(originalLease.mime, 'image/png')
      assert.equal(originalLease.bytes, originalBytes.byteLength)
      assert.deepEqual([originalLease.width, originalLease.height], [40, 60])
      assert.deepEqual(originalBytes, png)

      const thumbLease = await reopened.gallery.openRead(asset.assetId, 'thumb')
      const thumbBytes = await readLeaseBytes(thumbLease)
      assert.equal(thumbLease.mime, 'image/png')
      assert.equal(thumbLease.bytes, thumbBytes.byteLength)
      // 缩略图实测 16×24 且 alpha 实测保留（无损 PNG 编码不丢通道）。
      const thumbFacts = await codecs.decoder.decode({ path: reopened.gallery.layout.thumbPath(asset.assetId, 'png'), maxPixels: 1_000_000 })
      assert.equal(thumbFacts.mime, 'image/png')
      assert.deepEqual([thumbFacts.width, thumbFacts.height], [16, 24])
      assert.equal(thumbFacts.bytes, thumbBytes.byteLength)
      assert.equal((await codecs.referenceDecoder.decode(thumbBytes)).hasAlpha, true)
    } finally {
      await reopened.gallery.dispose()
    }
    rejections.assertNone()
  } finally {
    rejections.stop()
    await h.cleanup()
  }
})
