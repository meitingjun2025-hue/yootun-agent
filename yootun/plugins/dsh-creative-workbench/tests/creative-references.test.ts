/**
 * 参考图解析测试（node --test）：按用户顺序处理上传与图库混合引用（乱序解码
 * 完成不打乱顺序）、通道 image 字段的 0/1/多张形态、格式签名与多帧伪装检测、
 * 严格 Base64、注入解码器与只读原图访问器、字节/解码像素预算、重复内容按解
 * 码摘要逐项拒绝、透明背景参考图 alpha 要求，以及错误诊断不携带 Base64、URL
 * 或路径的卫生不变量。解码能力为必需注入接口：本套测试用假解码器驱动解析管
 * 线，真实解码器由装配单元注入。
 * 运行：`node --test tests/creative-references.test.ts`。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { deflateSync, crc32 } from 'node:zlib'
import { test } from 'node:test'
import { CreativeInputError, type CreativeInputFailure } from '../src/host/catalog.ts'
import {
  parseReferenceInputs,
  resolveReferences,
  type CreativeDecodedImage,
  type CreativeImageDecoder,
  type CreativeReferenceInput,
  type CreativeReferenceNormalizer,
  type CreativeReferenceSource,
  type ResolveReferencesDeps,
} from '../src/host/references.ts'
import { parseAssetId, type AssetId } from '../src/host/ids.ts'

// ---------------------------------------------------------------------------
// 位图合成：测试只需结构真实的 PNG/JPEG 字节，解码行为由假解码器驱动。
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

/** 合成最小结构 PNG：签名 + IHDR + IDAT + IEND；可附加 acTL 伪装 APNG。 */
function makePng(options: { width?: number; height?: number; alpha?: boolean; apng?: boolean } = {}): Buffer {
  const width = options.width ?? 1
  const height = options.height ?? 1
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr.writeUInt8(8, 8)
  ihdr.writeUInt8(options.alpha === true ? 6 : 2, 9)
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const acTL = options.apng === true ? [pngChunk('acTL', Buffer.alloc(8))] : []
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    ...acTL,
    pngChunk('IDAT', deflateSync(Buffer.alloc(height * (1 + width * (options.alpha === true ? 4 : 3)), 0))),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

/** 合成结构 JPEG：SOI + APP0 + DQT + SOF（可多段）+ DHT + SOS + EOI；段长度按含长度域自身的语义精确声明。 */
function makeJpeg(options: { width?: number; height?: number; sofCount?: number } = {}): Buffer {
  const width = options.width ?? 1
  const height = options.height ?? 1
  const sofFrame = (marker: number): Buffer => {
    const payload = Buffer.alloc(15)
    payload.writeUInt8(8, 0)
    payload.writeUInt16BE(height, 1)
    payload.writeUInt16BE(width, 3)
    payload.writeUInt8(1, 5)
    payload.writeUInt8(2, 6)
    payload.writeUInt8(0x01, 7)
    payload.writeUInt8(0x22, 8)
    const head = Buffer.from([0xff, marker, 0x00, 0x11])
    return Buffer.concat([head, payload])
  }
  const sofCount = options.sofCount ?? 1
  const sofMarkers = [0xc0, 0xc1, 0xc5] // c0、c1、c5：均属 SOF 家族
  const segments: Buffer[] = [Buffer.from([0xff, 0xd8])]
  segments.push(Buffer.from([0xff, 0xe0, 0x00, 0x10, ...Buffer.from('JFIF\0', 'latin1'), 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]))
  segments.push(Buffer.from([0xff, 0xdb, 0x00, 0x43, ...Buffer.alloc(65, 0x10)]))
  for (let i = 0; i < sofCount; i++) segments.push(sofFrame(sofMarkers[i % sofMarkers.length] ?? 0xc0))
  segments.push(Buffer.from([0xff, 0xc4, 0x00, 0x14, ...Buffer.alloc(18, 0x00)]))
  segments.push(Buffer.from([0xff, 0xda, 0x00, 0x0a, 0x01, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00]))
  segments.push(Buffer.from([0x00, 0xff, 0xd9]))
  return Buffer.concat(segments)
}

const PNG_BYTES = makePng()
const PNG_ALPHA_BYTES = makePng({ alpha: true })
const JPEG_BYTES = makeJpeg()

function pngDataUri(bytes: Buffer = PNG_BYTES): string {
  return `data:image/png;base64,${bytes.toString('base64')}`
}

function jpegDataUri(bytes: Buffer = JPEG_BYTES): string {
  return `data:image/jpeg;base64,${bytes.toString('base64')}`
}

function sha256hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

// ---------------------------------------------------------------------------
// 假解码器与只读访问器（解析管线的必需注入接口由测试替身实现）。
// ---------------------------------------------------------------------------

/** 从 PNG IHDR 或 JPEG SOF 读取声明尺寸；无法解析即抛错（等价真实解码失败）。 */
function measureBytes(bytes: Uint8Array): CreativeDecodedImage {
  if (bytes.length >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50) {
    const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    return {
      width: view.readUInt32BE(16),
      height: view.readUInt32BE(20),
      hasAlpha: view.readUInt8(25) === 6 || view.readUInt8(25) === 4,
    }
  }
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    let pos = 2
    while (pos + 1 < bytes.length) {
      const byte = bytes[pos]
      if (byte === undefined) break
      if (byte !== 0xff) {
        pos += 1
        continue
      }
      const marker = bytes[pos + 1]
      if (marker === undefined) break
      if (marker === 0xff || marker === 0x00) {
        pos += 1
        continue
      }
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
        pos += 2
        continue
      }
      if (pos + 4 > bytes.length) break
      const lengthHigh = bytes[pos + 2]
      const lengthLow = bytes[pos + 3]
      if (lengthHigh === undefined || lengthLow === undefined) break
      const segmentLength = (lengthHigh << 8) | lengthLow
      if ((marker & 0xf0) === 0xc0 && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        const base = pos + 4
        const h0 = bytes[base + 1]
        const h1 = bytes[base + 2]
        const w0 = bytes[base + 3]
        const w1 = bytes[base + 4]
        if (h0 === undefined || h1 === undefined || w0 === undefined || w1 === undefined) break
        return {
          height: (h0 << 8) | h1,
          width: (w0 << 8) | w1,
          hasAlpha: false,
        }
      }
      pos += 2 + segmentLength
    }
  }
  throw new Error('decoder failure fixture: undecodable bytes')
}

/** 受控解码器：允许单测覆盖解码失败与延迟完成（乱序）。 */
function fakeDecoder(overrides: {
  decode?: (bytes: Uint8Array) => Promise<CreativeDecodedImage>
  onDecode?: () => void
} = {}): CreativeImageDecoder {
  return {
    decode: async (bytes) => {
      overrides.onDecode?.()
      if (overrides.decode) return overrides.decode(bytes)
      return measureBytes(bytes)
    },
  }
}

/** 只读访问器替身：仅接受预登记的 assetId → 原图字节。 */
function fakeSource(assets: ReadonlyMap<AssetId, { bytes: Buffer; mime: 'image/png' | 'image/jpeg' }>, onRead?: (assetId: AssetId) => void): CreativeReferenceSource {
  return {
    readOriginal: async (assetId) => {
      onRead?.(assetId)
      const asset = assets.get(assetId)
      if (asset === undefined) {
        throw Object.assign(new Error('asset record unknown'), { code: 'CREATIVE_ASSET_NOT_FOUND' })
      }
      return { bytes: new Uint8Array(asset.bytes), mime: asset.mime }
    },
  }
}

const LIMITS = {
  maxBytesPerImage: 4 * 1024 * 1024,
  maxSourceBytesPerImage: 30 * 1024 * 1024,
  maxDecodedPixels: 16 * 1024 * 1024,
  compressTargetBytes: 3 * 1024 * 1024,
  maxEdgePixels: 8192,
}

/** 缺省预处理替身：原样返回（零重编码），与 1221 之前的行为一致。 */
const identityNormalizer: CreativeReferenceNormalizer = {
  normalize: async input => ({ bytes: input.bytes, mime: input.mime }),
}

function deps(overrides: Partial<ResolveReferencesDeps> = {}): ResolveReferencesDeps {
  return { decoder: fakeDecoder(), normalizer: identityNormalizer, source: fakeSource(new Map()), limits: LIMITS, requireAlphaOnAll: false, ...overrides }
}

function inline(dataUri: string): CreativeReferenceInput {
  return { kind: 'inline', dataUri }
}

function gallery(id: string): CreativeReferenceInput {
  return { kind: 'gallery', assetId: parseAssetId(id) }
}

const ASSET_A = parseAssetId(`cwa-11111111-2222-4333-8444-555555555555`)
const ASSET_B = parseAssetId(`cwa-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee`)

/** 断言解析以 `CreativeInputError` 拒绝并核对稳定码与逐项失败。 */
async function assertRejected(
  run: () => unknown,
  expected: { code: string; failures?: ReadonlyArray<{ index: number; reason: string }> },
): Promise<CreativeInputError> {
  try {
    await run()
  } catch (error) {
    assert.ok(error instanceof CreativeInputError, `应抛 CreativeInputError，实为 ${String(error)}`)
    assert.equal(error.code, expected.code)
    if (expected.failures !== undefined) {
      const failures: CreativeInputFailure[] = [...(error.details.failures ?? [])]
      assert.deepEqual(failures, [...expected.failures])
    }
    return error
  }
  throw new Error('expected the call to reject with CreativeInputError')
}

// ---------------------------------------------------------------------------
// parseReferenceInputs：同步收窄。
// ---------------------------------------------------------------------------

test('收窄：合法 inline/gallery 混合输入按用户顺序通过', () => {
  const parsed = parseReferenceInputs([inline(pngDataUri()), gallery(ASSET_A), inline(jpegDataUri()), gallery(ASSET_B)])
  assert.deepEqual(parsed, [
    { kind: 'inline', dataUri: pngDataUri() },
    { kind: 'gallery', assetId: ASSET_A },
    { kind: 'inline', dataUri: jpegDataUri() },
    { kind: 'gallery', assetId: ASSET_B },
  ])
})

test('收窄：空数组合法（0 张省略 image）', () => {
  assert.deepEqual(parseReferenceInputs([]), [])
})

test('收窄：第十一张起整组超额逐项拒绝，且不解析超额项内容；十张全量通过收窄', async () => {
  const eleven = Array.from({ length: 11 }, () => inline(pngDataUri()))
  await assertRejected(() => parseReferenceInputs(eleven), {
    code: 'CREATIVE_INPUT_INVALID',
    failures: [{ index: 10, reason: 'too_many' }],
  })
  // 十张（新上限）恰好通过收窄，第六张不再按旧上限 5 拒绝。
  const ten = Array.from({ length: 10 }, () => inline(pngDataUri()))
  assert.equal(parseReferenceInputs(ten).length, 10)
  const thirteen = Array.from({ length: 13 }, () => 'not-even-an-object')
  await assertRejected(() => parseReferenceInputs(thirteen), {
    code: 'CREATIVE_INPUT_INVALID',
    failures: [
      { index: 0, reason: 'malformed' },
      { index: 1, reason: 'malformed' },
      { index: 2, reason: 'malformed' },
      { index: 3, reason: 'malformed' },
      { index: 4, reason: 'malformed' },
      { index: 5, reason: 'malformed' },
      { index: 6, reason: 'malformed' },
      { index: 7, reason: 'malformed' },
      { index: 8, reason: 'malformed' },
      { index: 9, reason: 'malformed' },
      { index: 10, reason: 'too_many' },
      { index: 11, reason: 'too_many' },
      { index: 12, reason: 'too_many' },
    ],
  })
})

test('收窄：伪字段、未知 kind、坏 assetId、坏 dataUri 逐项拒绝', async () => {
  await assertRejected(
    () =>
      parseReferenceInputs([
        { kind: 'inline', dataUri: pngDataUri() },
        { kind: 'inline', dataUri: pngDataUri(), url: 'https://example.invalid/a.png' },
        { kind: 'path', path: '/etc/passwd' },
        { kind: 'gallery', assetId: '../etc/passwd' },
        { kind: 'inline', dataUri: 'data:image/svg+xml;base64,QQ==' },
      ]),
    {
      code: 'CREATIVE_INPUT_INVALID',
      failures: [
        { index: 1, reason: 'malformed' },
        { index: 2, reason: 'malformed' },
        { index: 3, reason: 'malformed' },
        { index: 4, reason: 'malformed' },
      ],
    },
  )
})

test('收窄：坏 Base64 与非字符串载荷逐项拒绝', async () => {
  await assertRejected(
    () =>
      parseReferenceInputs([
        { kind: 'inline', dataUri: 'data:image/png;base64,@@' },
        { kind: 'inline', dataUri: 'data:image/png,' },
        'string-not-object',
        { kind: 'inline', dataUri: 42 },
      ]),
    {
      code: 'CREATIVE_INPUT_INVALID',
      failures: [
        { index: 0, reason: 'malformed' },
        { index: 1, reason: 'malformed' },
        { index: 2, reason: 'malformed' },
        { index: 3, reason: 'malformed' },
      ],
    },
  )
})

test('解析：形态合规但非规范 Base64（错位 padding）在解码阶段拒绝', async () => {
  await assertRejected(
    () => resolveReferences([inline('data:image/png;base64,QQ=')], deps()),
    { code: 'CREATIVE_INPUT_INVALID', failures: [{ index: 0, reason: 'malformed' }] },
  )
})

test('收窄：非数组整体拒绝', async () => {
  await assertRejected(() => parseReferenceInputs(pngDataUri()), { code: 'CREATIVE_INPUT_INVALID' })
  await assertRejected(() => parseReferenceInputs({}), { code: 'CREATIVE_INPUT_INVALID' })
  await assertRejected(() => parseReferenceInputs(null), { code: 'CREATIVE_INPUT_INVALID' })
})

test('收窄：非法 assetId 不触达访问器', async () => {
  let reads = 0
  const source = fakeSource(new Map(), () => {
    reads++
  })
  await assertRejected(
    () => parseReferenceInputs([{ kind: 'gallery', assetId: 'not-an-asset' }]),
    { code: 'CREATIVE_INPUT_INVALID', failures: [{ index: 0, reason: 'malformed' }] },
  )
  assert.equal(reads, 0)
  void source
})

// ---------------------------------------------------------------------------
// resolveReferences：合法路径。
// ---------------------------------------------------------------------------

test('0 张：image 省略、digests 为空', async () => {
  const resolved = await resolveReferences([], deps())
  assert.deepEqual(
    { count: resolved.count, image: resolved.image, digests: resolved.digests, dataUriByteLengths: resolved.dataUriByteLengths },
    { count: 0, image: null, digests: [], dataUriByteLengths: [] },
  )
})

test('1 张 inline：image 为单个 data URI 字符串，摘要为解码字节 sha256', async () => {
  const resolved = await resolveReferences([inline(pngDataUri())], deps())
  assert.equal(resolved.count, 1)
  assert.equal(resolved.image, pngDataUri())
  assert.deepEqual(resolved.digests, [sha256hex(PNG_BYTES)])
  assert.deepEqual(resolved.alphaFlags, [false])
  assert.deepEqual(resolved.dataUriByteLengths, [Buffer.byteLength(pngDataUri(), 'utf8')])
})

test('2 张 inline：有序数组，png 与 jpeg 各归其位', async () => {
  const resolved = await resolveReferences([inline(pngDataUri()), inline(jpegDataUri())], deps())
  assert.deepEqual(resolved.image, [pngDataUri(), jpegDataUri()])
  assert.deepEqual(resolved.digests, [sha256hex(PNG_BYTES), sha256hex(JPEG_BYTES)])
})

test('10 张 inline：有序数组形态与逐项摘要全量保序', async () => {
  const bytesList = Array.from({ length: 10 }, (_, index) => makePng({ width: index + 1, height: 1 }))
  const resolved = await resolveReferences(bytesList.map(bytes => inline(pngDataUri(bytes))), deps())
  assert.equal(resolved.count, 10)
  assert.deepEqual(resolved.image, bytesList.map(bytes => pngDataUri(bytes)))
  assert.deepEqual(resolved.digests, bytesList.map(bytes => sha256hex(bytes)))
})

test('11 张在 resolveReferences 顶层同样拒绝（收窄后防线）', async () => {
  // 互异图片：排除重复拒绝冒充长度防线——顶层防线的静态消息是唯一判据。
  const inputs = Array.from({ length: 11 }, (_, index) => inline(pngDataUri(makePng({ width: index + 1, height: 1 }))))
  const error = await assertRejected(() => resolveReferences(inputs, deps()), {
    code: 'CREATIVE_INPUT_INVALID',
  })
  assert.equal(error.message, 'references accept at most 10 entries')
})

test('混合 inline/gallery：gallery 展开为 Host 编码 data URI，顺序保持', async () => {
  const galleryJpeg = makeJpeg({ width: 2, height: 3 })
  const source = fakeSource(new Map([
    [ASSET_A, { bytes: PNG_ALPHA_BYTES, mime: 'image/png' }],
    [ASSET_B, { bytes: galleryJpeg, mime: 'image/jpeg' }],
  ]))
  const resolved = await resolveReferences(
    [inline(jpegDataUri()), gallery(ASSET_A), gallery(ASSET_B)],
    deps({ source }),
  )
  assert.equal(resolved.count, 3)
  const expectedGalleryA = `data:image/png;base64,${PNG_ALPHA_BYTES.toString('base64')}`
  const expectedGalleryB = `data:image/jpeg;base64,${galleryJpeg.toString('base64')}`
  assert.deepEqual(resolved.image, [jpegDataUri(), expectedGalleryA, expectedGalleryB])
  assert.deepEqual(resolved.digests, [sha256hex(JPEG_BYTES), sha256hex(PNG_ALPHA_BYTES), sha256hex(galleryJpeg)])
})

test('乱序完成解码不打乱用户顺序', async () => {
  const uriA = pngDataUri()
  const uriB = pngDataUri(makePng({ width: 2, height: 2 }))
  const slowFirst = fakeDecoder({
    decode: async (bytes) => {
      const measured = measureBytes(bytes)
      await new Promise((resolveDelay) => setTimeout(resolveDelay, bytes[16] === 0 && bytes[17] === 0 && bytes[18] === 0 && bytes[19] === 1 ? 30 : 0))
      return measured
    },
  })
  const resolved = await resolveReferences([inline(uriA), inline(uriB)], deps({ decoder: slowFirst }))
  assert.deepEqual(resolved.digests, [sha256hex(makePng()), sha256hex(makePng({ width: 2, height: 2 }))])
  assert.deepEqual(resolved.image, [uriA, uriB])
})

// ---------------------------------------------------------------------------
// resolveReferences：拒绝矩阵（逐项原因、整组拒绝）。
// ---------------------------------------------------------------------------

test('重复内容按解码摘要拒绝：第二处起逐项标记', async () => {
  const same = pngDataUri()
  await assertRejected(
    () => resolveReferences([inline(same), inline(same)], deps()),
    { code: 'CREATIVE_INPUT_INVALID', failures: [{ index: 1, reason: 'duplicate' }] },
  )
})

test('inline 与 gallery 相同内容同样按摘要判重复', async () => {
  const source = fakeSource(new Map([[ASSET_A, { bytes: PNG_BYTES, mime: 'image/png' }]]))
  await assertRejected(
    () => resolveReferences([inline(pngDataUri()), gallery(ASSET_A)], deps({ source })),
    { code: 'CREATIVE_INPUT_INVALID', failures: [{ index: 1, reason: 'duplicate' }] },
  )
})

test('坏图：解码器抛错按 undecodable 拒绝', async () => {
  // 截断到签名 + IHDR 长度域：签名检测通过但解码器无法读出完整 IHDR。
  const truncated = PNG_BYTES.subarray(0, 12)
  await assertRejected(
    () => resolveReferences([inline(pngDataUri(truncated))], deps()),
    { code: 'CREATIVE_INPUT_UNDECODABLE', failures: [{ index: 0, reason: 'undecodable' }] },
  )
})

test('伪 MIME：JPEG 字节声明 png 按 mime 不符拒绝', async () => {
  await assertRejected(
    () => resolveReferences([inline(`data:image/png;base64,${JPEG_BYTES.toString('base64')}`)], deps()),
    { code: 'CREATIVE_INPUT_UNDECODABLE', failures: [{ index: 0, reason: 'mime_mismatch' }] },
  )
})

test('非位图签名（SVG/GIF/WebP/文本）按 unsupported_format 拒绝', async () => {
  const gif = Buffer.from('GIF89a' + PNG_BYTES.toString('latin1').slice(6), 'latin1')
  await assertRejected(() => resolveReferences([inline(`data:image/png;base64,${gif.toString('base64')}`)], deps()), {
    code: 'CREATIVE_INPUT_UNDECODABLE',
    failures: [{ index: 0, reason: 'unsupported_format' }],
  })
  const text = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')
  await assertRejected(() => resolveReferences([inline(`data:image/png;base64,${text.toString('base64')}`)], deps()), {
    code: 'CREATIVE_INPUT_UNDECODABLE',
    failures: [{ index: 0, reason: 'unsupported_format' }],
  })
})

test('多帧伪装：APNG 与多 SOF JPEG 拒绝且不触达解码器', async () => {
  let decodes = 0
  const counting = fakeDecoder({ onDecode: () => decodes++ })
  await assertRejected(
    () => resolveReferences([inline(pngDataUri(makePng({ apng: true })))], deps({ decoder: counting })),
    { code: 'CREATIVE_INPUT_UNDECODABLE', failures: [{ index: 0, reason: 'multi_frame' }] },
  )
  await assertRejected(
    () => resolveReferences([inline(jpegDataUri(makeJpeg({ sofCount: 2 })))], deps({ decoder: counting })),
    { code: 'CREATIVE_INPUT_UNDECODABLE', failures: [{ index: 0, reason: 'multi_frame' }] },
  )
  assert.equal(decodes, 0, '多帧检测必须先于解码器')
})

test('超解码像素与超单张字节分别按注入上限拒绝', async () => {
  await assertRejected(
    () => resolveReferences([inline(pngDataUri(makePng({ width: 8000, height: 8000 })))], deps()),
    { code: 'CREATIVE_INPUT_TOO_LARGE', failures: [{ index: 0, reason: 'too_many_pixels' }] },
  )
  const big = Buffer.concat([PNG_BYTES, Buffer.alloc(5 * 1024 * 1024)])
  await assertRejected(
    () => resolveReferences([inline(pngDataUri(big))], deps()),
    { code: 'CREATIVE_INPUT_TOO_LARGE', failures: [{ index: 0, reason: 'too_large' }] },
  )
})

test('透明背景要求全部参考带 alpha（5.0 Pro 场景）', async () => {
  await assertRejected(
    () => resolveReferences([inline(pngDataUri(PNG_BYTES))], deps({ requireAlphaOnAll: true })),
    { code: 'CREATIVE_INPUT_INVALID', failures: [{ index: 0, reason: 'alpha_required' }] },
  )
  const resolved = await resolveReferences([inline(pngDataUri(PNG_ALPHA_BYTES))], deps({ requireAlphaOnAll: true }))
  assert.deepEqual(resolved.alphaFlags, [true])
})

test('图库引用不可用：不存在与来源失败分别逐项标记', async () => {
  const notFoundSource = fakeSource(new Map())
  await assertRejected(
    () => resolveReferences([gallery(ASSET_A)], deps({ source: notFoundSource })),
    { code: 'CREATIVE_INPUT_ASSET_UNAVAILABLE', failures: [{ index: 0, reason: 'unavailable' }] },
  )
  const ioSource: CreativeReferenceSource = {
    readOriginal: async () => {
      throw Object.assign(new Error('EACCES'), { code: 'CREATIVE_STORE_IO' })
    },
  }
  await assertRejected(
    () => resolveReferences([gallery(ASSET_A)], deps({ source: ioSource })),
    { code: 'CREATIVE_INPUT_SOURCE_FAILED', failures: [{ index: 0, reason: 'source_error' }] },
  )
})

test('gallery 的 mime 与实际签名不符按 mime 不符拒绝', async () => {
  const lyingSource = fakeSource(new Map([[ASSET_A, { bytes: JPEG_BYTES, mime: 'image/png' }]]))
  await assertRejected(
    () => resolveReferences([gallery(ASSET_A)], deps({ source: lyingSource })),
    { code: 'CREATIVE_INPUT_UNDECODABLE', failures: [{ index: 0, reason: 'mime_mismatch' }] },
  )
})

// ---------------------------------------------------------------------------
// 安全预处理与双轨去重（1221 实施单）。
// ---------------------------------------------------------------------------

/** 计数预处理替身：登记调用次数并可替换产物。 */
function countingNormalizer(overrides: {
  onCall?: (input: { bytes: Uint8Array; mime: 'image/png' | 'image/jpeg' }) => void
  replace?: () => { bytes: Uint8Array; mime: 'image/png' | 'image/jpeg' } | undefined
} = {}): { normalizer: CreativeReferenceNormalizer; calls: () => number } {
  let calls = 0
  return {
    calls: () => calls,
    normalizer: {
      normalize: async input => {
        calls += 1
        overrides.onCall?.(input)
        return overrides.replace?.() ?? { bytes: input.bytes, mime: input.mime }
      },
    },
  }
}

function sha256Of(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

test('图库原件超过原文件上限在预处理前拒绝（先拒后不读像素）', async () => {
  const { normalizer, calls } = countingNormalizer()
  const oversized = Buffer.concat([PNG_BYTES, Buffer.alloc(LIMITS.maxSourceBytesPerImage + 1)])
  const source = fakeSource(new Map([[ASSET_A, { bytes: oversized, mime: 'image/png' }]]))
  await assertRejected(
    () => resolveReferences([gallery(ASSET_A)], deps({ source, normalizer })),
    { code: 'CREATIVE_INPUT_TOO_LARGE', failures: [{ index: 0, reason: 'too_large' }] },
  )
  assert.equal(calls(), 0, 'the oversized original must be rejected before normalization')
})

test('图库大图经预处理缩入提交目标后放行，digest 与 dataUri 用处理后字节且原件不改', async () => {
  const original = Buffer.concat([PNG_BYTES, Buffer.alloc(5 * 1024 * 1024)])
  const originalDigest = sha256Of(original)
  const counted = countingNormalizer({
    onCall: input => {
      assert.deepEqual(new Uint8Array(original), input.bytes, 'the normalizer receives the untouched original bytes')
    },
    replace: () => ({ bytes: PNG_BYTES, mime: 'image/png' }),
  })
  const source = fakeSource(new Map([[ASSET_A, { bytes: original, mime: 'image/png' }]]))
  const resolved = await resolveReferences([gallery(ASSET_A)], deps({ source, normalizer: counted.normalizer }))
  assert.equal(counted.calls(), 1)
  assert.deepEqual(resolved.image, pngDataUri(PNG_BYTES))
  assert.deepEqual(resolved.digests, [sha256Of(PNG_BYTES)])
  assert.equal(sha256Of(original), originalDigest, 'the gallery original must stay untouched')
})

test('同一大图从图库与本机各选一次按原图摘要归并为重复（双轨去重）', async () => {
  // 图库项由 Host 实测原件摘要；inline 项是客户端压缩后的不同字节（主判据必
  // 不同），但声明的原图摘要与图库实测原件一致——辅助判据归并为 duplicate。
  const clientCompressed = makePng({ width: 2, height: 2 })
  const source = fakeSource(new Map([[ASSET_A, { bytes: PNG_BYTES, mime: 'image/png' }]]))
  await assertRejected(
    () =>
      resolveReferences(
        [gallery(ASSET_A), { kind: 'inline', dataUri: pngDataUri(clientCompressed), sourceDigest: sha256Of(PNG_BYTES) }],
        deps({ source }),
      ),
    { code: 'CREATIVE_INPUT_INVALID', failures: [{ index: 1, reason: 'duplicate' }] },
  )
  // 反例：不同原图声明的 inline 与图库不误判重复。
  const resolved = await resolveReferences(
    [gallery(ASSET_A), { kind: 'inline', dataUri: pngDataUri(clientCompressed), sourceDigest: sha256Of(JPEG_BYTES) }],
    deps({ source }),
  )
  assert.equal(resolved.count, 2)
})

test('sourceDigest 形状非法在收窄处拒绝；合法声明不进意图摘要素材', async () => {
  await assertRejected(
    () => parseReferenceInputs([{ kind: 'inline', dataUri: pngDataUri(), sourceDigest: 'XYZ' }]),
    { code: 'CREATIVE_INPUT_INVALID', failures: [{ index: 0, reason: 'malformed' }] },
  )
  const parsed = parseReferenceInputs([{ kind: 'inline', dataUri: pngDataUri(), sourceDigest: 'a'.repeat(64) }])
  assert.deepEqual(parsed, [{ kind: 'inline', dataUri: pngDataUri(), sourceDigest: 'a'.repeat(64) }])
  // digests 恒为 Host 实测的提交字节摘要，声明值不参与。
  const resolved = await resolveReferences([{ kind: 'inline', dataUri: pngDataUri(), sourceDigest: 'b'.repeat(64) }], deps())
  assert.deepEqual(resolved.digests, [sha256Of(PNG_BYTES)])
})

test('inline 处理后字节超过提交上限仍按 too_large 拒绝（Host 独立校验保留）', async () => {
  const big = Buffer.concat([PNG_BYTES, Buffer.alloc(LIMITS.maxBytesPerImage + 1)])
  await assertRejected(
    () => resolveReferences([{ kind: 'inline', dataUri: pngDataUri(big) }], deps()),
    { code: 'CREATIVE_INPUT_TOO_LARGE', failures: [{ index: 0, reason: 'too_large' }] },
  )
})

test('预处理失败按错误分类分流：压不进提交硬门是 too_large，字节不安全是 undecodable', async () => {
  const source = fakeSource(new Map([[ASSET_A, { bytes: PNG_BYTES, mime: 'image/png' }]]))
  // 带 code 'too_large'（压缩仍超提交硬门）→ CREATIVE_INPUT_TOO_LARGE。
  const tooLarge: CreativeReferenceNormalizer = {
    normalize: async () => {
      throw withCode('too_large', 'the image could not be compressed within the per-image byte budget')
    },
  }
  await assertRejected(
    () => resolveReferences([gallery(ASSET_A)], deps({ normalizer: tooLarge, source })),
    { code: 'CREATIVE_INPUT_TOO_LARGE', failures: [{ index: 0, reason: 'too_large' }] },
  )
  // 无 code（字节不安全：多帧、伪格式、解码失败）→ CREATIVE_INPUT_UNDECODABLE，
  // 不全归 too_large。
  const unsafeNormalizer: CreativeReferenceNormalizer = {
    normalize: async () => {
      throw withCode('unsafe', 'the image declares multiple frames')
    },
  }
  await assertRejected(
    () => resolveReferences([gallery(ASSET_A)], deps({ normalizer: unsafeNormalizer, source })),
    { code: 'CREATIVE_INPUT_UNDECODABLE', failures: [{ index: 0, reason: 'undecodable' }] },
  )
  const unclassified: CreativeReferenceNormalizer = {
    normalize: async () => {
      throw new Error('libvips exploded')
    },
  }
  await assertRejected(
    () => resolveReferences([gallery(ASSET_A)], deps({ normalizer: unclassified, source })),
    { code: 'CREATIVE_INPUT_UNDECODABLE', failures: [{ index: 0, reason: 'undecodable' }] },
  )
})

/** 与 codec.ts 同形的错误构造（测试侧最小替身；断言 references 的分流判据）。 */
function withCode(code: 'too_large' | 'unsafe', message: string): Error & { code: 'too_large' | 'unsafe' } {
  const error = new Error(message) as Error & { code: 'too_large' | 'unsafe' }
  error.code = code
  return error
}

test('混合失败逐项聚合，顶层码取请求无效（含重复即整组 400 语义）', async () => {
  const source = fakeSource(new Map([
    [ASSET_A, { bytes: PNG_BYTES, mime: 'image/png' }],
  ]))
  await assertRejected(
    () =>
      resolveReferences(
        [inline(pngDataUri(makePng({ width: 8000, height: 8000 }))), inline(pngDataUri()), inline(pngDataUri()), gallery(ASSET_A), gallery(ASSET_B)],
        deps({ source }),
      ),
    {
      code: 'CREATIVE_INPUT_INVALID',
      failures: [
        { index: 0, reason: 'too_many_pixels' },
        { index: 2, reason: 'duplicate' },
        { index: 3, reason: 'duplicate' },
        { index: 4, reason: 'unavailable' },
      ],
    },
  )
})

// ---------------------------------------------------------------------------
// 诊断卫生。
// ---------------------------------------------------------------------------

test('错误诊断不携带 Base64、data URI 或路径片段', async () => {
  const secretPayload = PNG_BYTES.toString('base64').slice(0, 24)
  const attempts: Array<() => unknown> = [
    () => resolveReferences([inline(pngDataUri()), inline(pngDataUri())], deps()),
    () => resolveReferences([inline(pngDataUri(makePng({ width: 8000, height: 8000 })))], deps()),
    () => resolveReferences([gallery(ASSET_A)], deps({ source: fakeSource(new Map()) })),
    () => parseReferenceInputs([{ kind: 'gallery', assetId: '../etc/passwd' }]),
    () => parseReferenceInputs([inline(`data:image/png;base64,${secretPayload}@@`)]),
  ]
  for (const attempt of attempts) {
    try {
      await attempt()
      assert.fail('应拒绝')
    } catch (error) {
      assert.ok(error instanceof CreativeInputError)
      const rendered = `${error.message} ${JSON.stringify(error.details)}`
      assert.ok(!rendered.includes(secretPayload), '诊断不得含 Base64 片段')
      assert.ok(!rendered.includes('data:image'), '诊断不得含 data URI')
      assert.ok(!rendered.includes('/etc/passwd'), '诊断不得含路径')
      assert.ok(!rendered.includes('..'), '诊断不得含路径片段')
      assert.ok(!rendered.includes('https://'), '诊断不得含 URL')
    }
  }
})

test('解析结果冻结：ResolvedReferences 为不可变对象', async () => {
  const resolved = await resolveReferences([inline(pngDataUri())], deps())
  assert.equal(Object.isFrozen(resolved), true)
  assert.equal(Object.isFrozen(resolved.digests), true)
})
