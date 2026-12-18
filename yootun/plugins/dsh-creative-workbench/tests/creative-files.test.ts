/**
 * 本机文件保存管线测试（node --test）：H07 乱序保存的作品键与原字节一致性、
 * 链接过期不下载、下载断流/IO 失败/超限/谎报的折叠与 staging 清理、解码核验
 * 失败（坏字节、返回形状非法、字节不一致、超解码像素）、缩略图编码失败保留原
 * 件且可修复（recover 扫描与 rebuildThumb 重建闭环）、取消与 dispose
 * 隔离迟到写、恢复 fetching 孤儿（在场原件核验提交且过期仍可用、缺失按有效期
 * 分流、坏原件报告）、恢复提交段竞态与删除登记不变量、discard 幂等清理、同槽
 * 并发发布收敛、rebuildThumb 投影、构造配置校验。正常路径只做同槽去重、核验
 * 与原子发布、返回 saved + meta，索引提交按 {@linkcode CreativeSavePipeline}
 * 契约恰好一次、由 tracker 复核票据后执行（恢复路径在队列内复核后补写）——
 * 单单元测试用提交替身模拟 tracker 的提交动作；跨真实 tracker/files/store 组
 * 合回归（一轮 get 三成功一失败）验证每作品恰好一次提交、一次创建查询路径、
 * 无未处理拒绝、可重开且无重复记录。全程真实临时根与真实
 * store/gallery、合成字节与故障替身，无网络无睡眠等待。
 * 运行：`node --test tests/creative-files.test.ts`
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, open, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { ToolCallOutcome } from '@yootun/dsh-workbench-mcp'
import type { AssetId, RemoteTaskId, RunId } from '../src/host/ids.ts'
import { newIntentId, parseRemoteTaskId, runIdFromIntentId } from '../src/host/ids.ts'
import { CreativeStoreError } from '../src/host/errors.ts'
import type { GalleryAsset, GalleryRun, RunSettings } from '../src/host/model.ts'
import { openCreativeGallery, type CreativeGallery } from '../src/host/gallery.ts'
import type { CreativeAccessService } from '../src/identity.ts'
import { MEDIA_GET_TOOL_NAME, type CreativeMediaConnector } from '../src/host/media.ts'
import type { CreativeGalleryStore } from '../src/host/store.ts'
import type {
  CreativeFileDownloader,
  CreativeFilePipeline,
  CreativeImageDecodeResult,
  CreativeImageDecoder,
  CreativeThumbEncoder,
} from '../src/host/files.ts'
import { createCreativeFilePipeline, CreativeFileError } from '../src/host/files.ts'
import { createCreativeTracker, type SavePipelineOutcome } from '../src/host/tracker.ts'

/** 受控时钟起点（毫秒）。 */
const NOW_MS = 1_700_000_000_000
/** 未过期有效期（相对受控时钟一小时后）。 */
const FRESH_EXPIRY = new Date(NOW_MS + 3_600_000).toISOString()
/** 已过期有效期。 */
const STALE_EXPIRY = new Date(NOW_MS - 1_000).toISOString()
/** 合法远端任务 ID。 */
const REMOTE_ID = parseRemoteTaskId('ark_image_batch_00000000000000000000000000000001')
/** 合法请求设置（实施单 §1.4 默认值）。 */
const SETTINGS: RunSettings = {
  channel: 'ark',
  model: 'doubao-seedream-5-5-261028',
  ratio: null,
  resolution: '1K',
  outputFormat: 'png',
  background: 'auto',
  optimizeMode: 'standard',
}
/** 合成缩略图字节（替身编码器的固定产物）。 */
const THUMB_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xdb, 0x00, 0x01, 0x02, 0x03])

/** sha256 小写 hex（测试期望值的唯一来源）。 */
function sha256Of(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/** 合成 PNG 原件字节：真实魔数前缀 + 个性段（替身解码器按完整字节查表）。 */
function pngBytes(tag: string, extra = 0): Buffer {
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from(tag, 'utf8'),
    Buffer.alloc(16, extra),
  ])
}

/** 合成 JPEG 原件字节。 */
function jpegBytes(tag: string): Buffer {
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(tag, 'utf8'), Buffer.alloc(8, 0x7f)])
}

/**
 * 挂起闸门：同一键可多臂挂起，`release` 一次放行全部（同字节并发解码、
 * 同 URL 并发下载都要同时放行，避免单播覆盖造成死锁）。
 */
function hangGate(): { arm(key: string): { release(): void }; awaitGate(key: string): Promise<void> } {
  const armed = new Set<string>()
  const resolvers = new Map<string, Array<() => void>>()
  return {
    arm(key) {
      armed.add(key)
      let released = false
      return {
        release() {
          if (released) return
          released = true
          for (const resolve of resolvers.get(key) ?? []) resolve()
          resolvers.delete(key)
          armed.delete(key)
        },
      }
    },
    awaitGate(key) {
      if (!armed.has(key)) return Promise.resolve()
      return new Promise<void>((resolve) => {
        const list = resolvers.get(key) ?? []
        list.push(resolve)
        resolvers.set(key, list)
      })
    },
  }
}

/** 可编程下载替身：按 URL 查字节表并以独占 0600 写目标；可注入错误与挂起。 */
function fakeDownloader(contents: Map<string, Buffer>): {
  face: CreativeFileDownloader
  requested: { url: string; targetPath: string; maxBytes: number; maxRedirectHops?: number | undefined }[]
  contentsSet(url: string, bytes: Buffer): void
  programError(url: string, error: Error): void
  programBytesOverride(url: string, bytes: number): void
  hang(url: string): { release(): void }
} {
  const requested: { url: string; targetPath: string; maxBytes: number; maxRedirectHops?: number | undefined }[] = []
  const errors = new Map<string, Error>()
  const overrides = new Map<string, number>()
  const gate = hangGate()
  return {
    face: {
      async download(request) {
        requested.push({ url: request.url, targetPath: request.targetPath, maxBytes: request.maxBytes, maxRedirectHops: request.maxRedirectHops })
        await gate.awaitGate(request.url)
        const programmed = errors.get(request.url)
        if (programmed !== undefined) throw programmed
        const bytes = contents.get(request.url)
        if (bytes === undefined) throw new Error(`no synthetic bytes registered for ${request.url}`)
        const handle = await open(request.targetPath, 'wx', 0o600)
        try {
          await handle.writeFile(bytes)
        } finally {
          await handle.close()
        }
        return { bytes: overrides.get(request.url) ?? bytes.byteLength }
      },
    },
    requested,
    contentsSet(url, bytes) { contents.set(url, bytes) },
    programError(url, error) { errors.set(url, error) },
    programBytesOverride(url, bytes) { overrides.set(url, bytes) },
    hang(url) { return gate.arm(url) },
  }
}

/** 可编程解码替身：按完整字节查表；未注册即失败（模拟坏图），可注入形状非法与挂起。 */
function fakeDecoder(registry: Map<string, { mime: 'image/png' | 'image/jpeg'; width: number; height: number; bytes: Buffer }>): {
  face: CreativeImageDecoder
  register(bytes: Buffer, mime: 'image/png' | 'image/jpeg', width: number, height: number): void
  programShape(tag: string, shape: Partial<CreativeImageDecodeResult>): void
  hang(tag: string): { release(): void }
} {
  const shapeOverrides = new Map<string, Partial<CreativeImageDecodeResult>>()
  const gate = hangGate()
  const keyOfTag = (tag: string): string => {
    const entry = [...registry.entries()].find(([, value]) => value.bytes.toString('utf8').includes(tag))
    assert.ok(entry !== undefined, `decoder registry misses tag ${tag}`)
    return entry[0]
  }
  return {
    face: {
      async decode(input) {
        const raw = await readFile(input.path)
        await gate.awaitGate(raw.toString('base64'))
        const entry = registry.get(raw.toString('base64'))
        if (entry === undefined) throw new Error('synthetic decoder rejects unrecognized bytes')
        const declared: CreativeImageDecodeResult = {
          mime: entry.mime,
          width: entry.width,
          height: entry.height,
          bytes: entry.bytes.byteLength,
          sha256: sha256Of(entry.bytes),
          ...shapeOverrides.get(raw.toString('base64')),
        }
        return declared
      },
    },
    register(bytes, mime, width, height) { registry.set(bytes.toString('base64'), { mime, width, height, bytes }) },
    programShape(tag, shape) { shapeOverrides.set(keyOfTag(tag), shape) },
    hang(tag) { return gate.arm(keyOfTag(tag)) },
  }
}

/** 可编程缩略图编码替身：固定写入合成缩略图字节；可注入单次失败。 */
function fakeEncoder(): { face: CreativeThumbEncoder; failNext(reason: string): void; writes: string[] } {
  const writes: string[] = []
  let failure: string | null = null
  return {
    writes,
    failNext(reason) { failure = reason },
    face: {
      async encode(request) {
        if (failure !== null) {
          const reason = failure
          failure = null
          throw new Error(reason)
        }
        writes.push(request.targetPath)
        const handle = await open(request.targetPath, 'wx', 0o600)
        try {
          await handle.writeFile(THUMB_BYTES)
        } finally {
          await handle.close()
        }
      },
    },
  }
}

/** 一次测试装配：真实临时根、真实 gallery/store、可编程组件替身与受控时钟。 */
interface Harness {
  readonly gallery: CreativeGallery
  readonly pipeline: CreativeFilePipeline
  readonly downloader: ReturnType<typeof fakeDownloader>
  readonly decoder: ReturnType<typeof fakeDecoder>
  readonly encoder: ReturnType<typeof fakeEncoder>
  readonly layout: CreativeGallery['layout']
  /** 注册一张合成图片：下载表与解码表同源登记。 */
  registerImage(url: string, bytes: Buffer, mime?: 'image/png' | 'image/jpeg', width?: number, height?: number): void
  /** 登记一个 N 槽 run 并把全部槽推进到远端成功（保存待触发）。 */
  seedRun(requestedCount: number): Promise<GalleryRun>
  /** 把一个槽推进到 fetching 并返回登记的 assetId。 */
  primeSlot(runId: RunId, index: number, expiresAt?: string | null): Promise<AssetId>
  cleanup(): Promise<void>
}

async function makeHarness(options: { readonly maxDownloadBytes?: number; readonly maxDecodedPixels?: number; readonly openaiDownloadHost?: string | null } = {}): Promise<Harness> {
  const dir = await mkdtemp(join(tmpdir(), 'creative-files-'))
  const contents = new Map<string, Buffer>()
  const registry = new Map<string, { mime: 'image/png' | 'image/jpeg'; width: number; height: number; bytes: Buffer }>()
  const downloader = fakeDownloader(contents)
  const decoder = fakeDecoder(registry)
  const encoder = fakeEncoder()
  const gallery = await openCreativeGallery(dir, 'employee-001', { now: () => new Date(NOW_MS).toISOString() })
  const pipeline = createCreativeFilePipeline(
    { store: gallery.store, downloader: downloader.face, decoder: decoder.face, thumbEncoder: encoder.face },
    { now: () => NOW_MS, maxDownloadBytes: options.maxDownloadBytes ?? 4096, maxDecodedPixels: options.maxDecodedPixels ?? 16_000_000, openaiDownloadHost: options.openaiDownloadHost ?? null },
  )
  return {
    gallery,
    pipeline,
    downloader,
    decoder,
    encoder,
    layout: gallery.layout,
    registerImage(url, bytes, mime = 'image/png', width = 1024, height = 768) {
      downloader.contentsSet(url, bytes)
      decoder.register(bytes, mime, width, height)
    },
    async seedRun(requestedCount: number) {
      const intentId = newIntentId()
      const registered = await gallery.store.registerRun({
        intentId,
        intentDigest: 'b'.repeat(64),
        prompt: '合成提示词',
        settings: { ...SETTINGS },
        requestedCount,
        referenceCount: 0,
      })
      assert.equal(registered.outcome, 'created')
      const runId = runIdFromIntentId(intentId)
      await gallery.store.updateRun(runId, (current) => ({
        ...current,
        phase: 'tracking',
        remoteId: REMOTE_ID,
        slots: current.slots.map((slot) => ({ ...slot, remote: 'succeeded' as const })),
      }))
      const run = gallery.store.findRun(runId)
      assert.ok(run !== null)
      return run
    },
    async primeSlot(runId, index, expiresAt = FRESH_EXPIRY) {
      return gallery.store.reserveAsset(runId, index, { expiresAt })
    },
    cleanup: async () => {
      await gallery.dispose()
      await rm(dir, { recursive: true, force: true })
    },
  }
}

/** 断言管线以指定稳定码折叠为 failed 结果。 */
async function assertFailedCode(promise: Promise<{ kind: string; code?: string }>, code: string): Promise<void> {
  const outcome = await promise
  assert.equal(outcome.kind, 'failed', `expected failed outcome, got ${outcome.kind}`)
  assert.equal(outcome.code, code, `expected code ${code}, got ${outcome.code ?? 'none'}`)
}

/**
 * 模拟 tracker 的唯一提交点（{@linkcode CreativeSavePipeline} 契约）：管线返
 * 回 `saved` 后，由提交方（tracker，恢复场景为恢复管线）对同一 assetId 提交
 * 恰好一次；单元测试用它把「发布」与「提交」两个职责分开验证。
 */
async function commitSavedAsTracker(store: CreativeGalleryStore, assetId: AssetId, outcome: SavePipelineOutcome): Promise<GalleryAsset> {
  if (outcome.kind !== 'saved') throw new Error(`expected a saved outcome to commit, got ${outcome.kind}`)
  return store.commitAsset(assetId, outcome.meta)
}

/** staging 目录当前条目名（目录尚未建立时视为空）。 */
async function stagingNames(layout: CreativeGallery['layout']): Promise<string[]> {
  try {
    return await readdir(layout.stagingDir)
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

/** 一个槽位的保存输入（缺省信号不取消）。 */
function saveInput(runId: RunId, index: number, assetId: AssetId, url: string, expiresAt: string | null, signal: AbortSignal = new AbortController().signal) {
  return { runId, index, assetId, url, expiresAt, signal }
}

test('H07 乱序保存：每个槽位独立落盘，原字节与哈希一一对应，重复刷新不覆盖', async () => {
  const h = await makeHarness()
  try {
    const run = await h.seedRun(4)
    const bytes1 = pngBytes('one', 1)
    const bytes2 = jpegBytes('two')
    const bytes3 = pngBytes('three', 3)
    h.registerImage('u1', bytes1)
    h.registerImage('u2', bytes2, 'image/jpeg')
    h.registerImage('u3', bytes3)
    const asset1 = await h.primeSlot(run.runId, 1)
    const asset2 = await h.primeSlot(run.runId, 2)
    const asset3 = await h.primeSlot(run.runId, 3)

    // 先保存 3，再保存 1 和 2：作品键是 (runId,index)，与取用顺序无关。
    const outcome3 = await h.pipeline.fetchAndStore(saveInput(run.runId, 3, asset3, 'u3', FRESH_EXPIRY))
    const outcome1 = await h.pipeline.fetchAndStore(saveInput(run.runId, 1, asset1, 'u1', FRESH_EXPIRY))
    const outcome2 = await h.pipeline.fetchAndStore(saveInput(run.runId, 2, asset2, 'u2', FRESH_EXPIRY))
    assert.equal(outcome1.kind, 'saved')
    assert.equal(outcome2.kind, 'saved')
    assert.equal(outcome3.kind, 'saved')
    // 索引提交按契约归 tracker（乱序与保存一致）：管线只发布，不直接提交。
    await commitSavedAsTracker(h.gallery.store, asset3, outcome3)
    await commitSavedAsTracker(h.gallery.store, asset1, outcome1)
    await commitSavedAsTracker(h.gallery.store, asset2, outcome2)

    const index = h.gallery.store.readIndex()
    const assetOf = (assetId: AssetId) => index.assets.find((candidate) => candidate.assetId === assetId)
    assert.deepEqual(
      index.assets.map((asset) => [asset.runId, asset.index]).sort((a, b) => (a[1] as number) - (b[1] as number)),
      [[run.runId, 1], [run.runId, 2], [run.runId, 3]],
    )
    assert.equal(assetOf(asset1)?.sha256, sha256Of(bytes1))
    assert.equal(assetOf(asset2)?.sha256, sha256Of(bytes2))
    assert.equal(assetOf(asset3)?.sha256, sha256Of(bytes3))
    assert.equal(assetOf(asset2)?.mime, 'image/jpeg')
    assert.equal(assetOf(asset1)?.mime, 'image/png')
    // 提交后槽位随之落定 saved；未 prime 的第 4 槽保持未开始。
    assert.deepEqual(index.runs[0]?.slots.map((slot) => slot.save), ['saved', 'saved', 'saved', 'none'])

    // 原字节按下载内容原样落盘，缩略图独立在场，staging 无残留，权限 0600。
    assert.deepEqual(await readFile(h.layout.originalPath(asset1, 'png')), bytes1)
    assert.deepEqual(await readFile(h.layout.originalPath(asset2, 'jpeg')), bytes2)
    assert.deepEqual(await readFile(h.layout.originalPath(asset3, 'png')), bytes3)
    await readFile(h.layout.thumbPath(asset1, 'png'))
    await readFile(h.layout.thumbPath(asset2, 'jpeg'))
    const mode = (await stat(h.layout.originalPath(asset1, 'png'))).mode & 0o777
    assert.equal(mode, 0o600, `original must be 0600, got ${mode.toString(8)}`)
    assert.deepEqual(await stagingNames(h.layout), [])

    // 已保存槽的重复刷新被防御折叠，文件不覆盖、不重复下载。
    const replay = await h.pipeline.fetchAndStore(saveInput(run.runId, 3, asset3, 'u3', FRESH_EXPIRY))
    assert.equal(replay.kind, 'expired')
    assert.deepEqual(await readFile(h.layout.originalPath(asset3, 'png')), bytes3)
    assert.equal(h.downloader.requested.filter((request) => request.url === 'u3').length, 1)
  } finally {
    await h.cleanup()
  }
})

test('链接已过：不下载、槽位在管线内标记 expired', async () => {
  const h = await makeHarness()
  try {
    const run = await h.seedRun(1)
    const assetId = await h.primeSlot(run.runId, 1, STALE_EXPIRY)
    const outcome = await h.pipeline.fetchAndStore(saveInput(run.runId, 1, assetId, 'u-stale', STALE_EXPIRY))
    assert.deepEqual(outcome, { kind: 'expired' })
    assert.deepEqual(h.downloader.requested, [])
    assert.equal(h.gallery.store.findRun(run.runId)?.slots[0]?.save, 'expired')
    assert.deepEqual(await stagingNames(h.layout), [])
  } finally {
    await h.cleanup()
  }
})

test('下载失败：errno 折叠为 SAVE_IO，其余折叠为 DOWNLOAD_FAILED；均清理 staging', async () => {
  const h = await makeHarness()
  try {
    const run = await h.seedRun(2)
    h.downloader.programError('u-enospc', Object.assign(new Error('no space'), { code: 'ENOSPC' }))
    h.downloader.programError('u-reset', new Error('connection reset'))
    const assetIo = await h.primeSlot(run.runId, 1)
    const assetNet = await h.primeSlot(run.runId, 2)
    await assertFailedCode(h.pipeline.fetchAndStore(saveInput(run.runId, 1, assetIo, 'u-enospc', FRESH_EXPIRY)), 'CREATIVE_SAVE_IO')
    await assertFailedCode(h.pipeline.fetchAndStore(saveInput(run.runId, 2, assetNet, 'u-reset', FRESH_EXPIRY)), 'CREATIVE_SAVE_DOWNLOAD_FAILED')
    assert.deepEqual(await stagingNames(h.layout), [])
    // 槽位回 `failed` 与稳定码写槽由 tracker 消费 outcome 完成（tracker 测试覆盖）；本单元保证零残留与零发布，
    // 失败的槽保持认领态等待 tracker 折叠。
    assert.deepEqual(h.gallery.store.findRun(run.runId)?.slots.map((slot) => slot.save), ['fetching', 'fetching'])
    assert.deepEqual(h.gallery.store.readIndex().assets, [])
  } finally {
    await h.cleanup()
  }
})

test('下载超限与谎报：报告字节数或实际文件超出上限即失败且不进入解码', async () => {
  const h = await makeHarness({ maxDownloadBytes: 64 })
  try {
    const run = await h.seedRun(2)
    h.registerImage('u-over', Buffer.alloc(128, 0x11))
    h.registerImage('u-lie', pngBytes('lie'))
    h.downloader.programBytesOverride('u-lie', 8)
    const assetOver = await h.primeSlot(run.runId, 1)
    const assetLie = await h.primeSlot(run.runId, 2)
    await assertFailedCode(h.pipeline.fetchAndStore(saveInput(run.runId, 1, assetOver, 'u-over', FRESH_EXPIRY)), 'CREATIVE_SAVE_DOWNLOAD_FAILED')
    await assertFailedCode(h.pipeline.fetchAndStore(saveInput(run.runId, 2, assetLie, 'u-lie', FRESH_EXPIRY)), 'CREATIVE_SAVE_DOWNLOAD_FAILED')
    assert.deepEqual(await stagingNames(h.layout), [])
    assert.deepEqual(h.gallery.store.readIndex().assets, [])
  } finally {
    await h.cleanup()
  }
})

test('解码核验失败：坏字节、形状非法、字节不一致、超像素上限均折叠 DECODE_FAILED', async () => {
  const h = await makeHarness({ maxDecodedPixels: 100_000 })
  try {
    const run = await h.seedRun(4)
    h.registerImage('u-shaped', pngBytes('shaped'))
    h.decoder.programShape('shaped', { width: 0 })
    h.registerImage('u-lying', pngBytes('lying'))
    h.decoder.programShape('lying', { bytes: pngBytes('lying').byteLength + 5 })
    h.registerImage('u-huge', pngBytes('huge'))
    h.decoder.programShape('huge', { width: 600, height: 600 })

    const assetJunk = await h.primeSlot(run.runId, 1)
    const assetShaped = await h.primeSlot(run.runId, 2)
    const assetLying = await h.primeSlot(run.runId, 3)
    const assetHuge = await h.primeSlot(run.runId, 4)
    // u-junk 只注册下载表：字节成功落盘后在解码阶段被拒（未识别内容）。
    h.downloader.contentsSet('u-junk', Buffer.from('definitely-not-an-image'))
    await assertFailedCode(h.pipeline.fetchAndStore(saveInput(run.runId, 1, assetJunk, 'u-junk', FRESH_EXPIRY)), 'CREATIVE_SAVE_DECODE_FAILED')
    await assertFailedCode(h.pipeline.fetchAndStore(saveInput(run.runId, 2, assetShaped, 'u-shaped', FRESH_EXPIRY)), 'CREATIVE_SAVE_DECODE_FAILED')
    await assertFailedCode(h.pipeline.fetchAndStore(saveInput(run.runId, 3, assetLying, 'u-lying', FRESH_EXPIRY)), 'CREATIVE_SAVE_DECODE_FAILED')
    await assertFailedCode(h.pipeline.fetchAndStore(saveInput(run.runId, 4, assetHuge, 'u-huge', FRESH_EXPIRY)), 'CREATIVE_SAVE_DECODE_FAILED')
    assert.deepEqual(await stagingNames(h.layout), [])
    assert.deepEqual(h.gallery.store.readIndex().assets, [])
  } finally {
    await h.cleanup()
  }
})

test('缩略图编码失败：原件保留、经 tracker 提交为 saved，缺件可诊断且可经 rebuildThumb 修复', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'creative-files-'))
  try {
    const contents = new Map<string, Buffer>()
    const registry = new Map<string, { mime: 'image/png' | 'image/jpeg'; width: number; height: number; bytes: Buffer }>()
    const downloader = fakeDownloader(contents)
    const decoder = fakeDecoder(registry)
    const encoder = fakeEncoder()
    /** 先开 gallery；rebuildThumb 缝延迟绑定到稍后创建的管线（真实装配形态）。 */
    let pipelineRef: CreativeFilePipeline | null = null
    const gallery = await openCreativeGallery(dir, 'employee-001', {
      now: () => new Date(NOW_MS).toISOString(),
      rebuildThumb: (assetId, ext) => {
        if (pipelineRef === null) throw new Error('pipeline not ready')
        return pipelineRef.rebuildThumb(assetId, ext)
      },
    })
    const pipeline = createCreativeFilePipeline(
      { store: gallery.store, downloader: downloader.face, decoder: decoder.face, thumbEncoder: encoder.face },
      { now: () => NOW_MS, maxDownloadBytes: 4096, maxDecodedPixels: 16_000_000, openaiDownloadHost: null },
    )
    pipelineRef = pipeline

    const intentId = newIntentId()
    await gallery.store.registerRun({ intentId, intentDigest: 'c'.repeat(64), prompt: '合成提示词', settings: { ...SETTINGS }, requestedCount: 1, referenceCount: 0 })
    const runId = runIdFromIntentId(intentId)
    await gallery.store.updateRun(runId, (current) => ({
      ...current,
      phase: 'tracking',
      remoteId: REMOTE_ID,
      slots: current.slots.map((slot) => ({ ...slot, remote: 'succeeded' as const })),
    }))
    const assetId = await gallery.store.reserveAsset(runId, 1, { expiresAt: FRESH_EXPIRY })
    const bytes = pngBytes('thumbless')
    contents.set('u-thumbless', bytes)
    decoder.register(bytes, 'image/png', 1024, 768)
    encoder.failNext('encoder exploded')

    const outcome = await pipeline.fetchAndStore(saveInput(runId, 1, assetId, 'u-thumbless', FRESH_EXPIRY))
    assert.equal(outcome.kind, 'saved')
    assert.deepEqual(await readFile(gallery.layout.originalPath(assetId, 'png')), bytes)
    await assert.rejects(readFile(gallery.layout.thumbPath(assetId, 'png')), /ENOENT/)
    // 职责终点：管线只发布不提交，槽保持认领态、作品记录为零；提交由 tracker 消费 saved 完成。
    assert.equal(gallery.store.findRun(runId)?.slots[0]?.save, 'fetching')
    assert.deepEqual(gallery.store.readIndex().assets, [])
    await commitSavedAsTracker(gallery.store, assetId, outcome)
    assert.equal(gallery.store.findRun(runId)?.slots[0]?.save, 'saved')

    // 缺件可诊断：recover 扫描报 missingThumbs；重建缝把缩略图补齐并核实在场。
    const recovered = await gallery.recover()
    assert.deepEqual(recovered.missingOriginals, [])
    assert.deepEqual(recovered.missingThumbs, [assetId])
    const repaired = await gallery.repairThumbs()
    assert.deepEqual(repaired.failed, [])
    assert.deepEqual(repaired.repaired, [assetId])
    await readFile(gallery.layout.thumbPath(assetId, 'png'))
    const afterRepair = await gallery.recover()
    assert.deepEqual(afterRepair.missingThumbs, [])

    await gallery.dispose()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('取消与关闭：abort 折叠 ABORTED 且清理；dispose 后新保存与恢复均拒绝', async () => {
  const h = await makeHarness()
  try {
    const run = await h.seedRun(2)
    h.registerImage('u-hang', pngBytes('hang'))
    const assetId = await h.primeSlot(run.runId, 1)
    const controller = new AbortController()
    const hangHandle = h.downloader.hang('u-hang')
    const pending = h.pipeline.fetchAndStore(saveInput(run.runId, 1, assetId, 'u-hang', FRESH_EXPIRY, controller.signal))
    controller.abort()
    hangHandle.release()
    await assertFailedCode(pending, 'CREATIVE_SAVE_ABORTED')
    assert.deepEqual(await stagingNames(h.layout), [])

    h.registerImage('u-after', pngBytes('after'))
    const assetAfter = await h.primeSlot(run.runId, 2)
    h.pipeline.dispose()
    await assertFailedCode(h.pipeline.fetchAndStore(saveInput(run.runId, 2, assetAfter, 'u-after', FRESH_EXPIRY)), 'CREATIVE_FILE_DISPOSED')
    await assert.rejects(h.pipeline.recoverFetchingSlots(), (error: unknown) => error instanceof CreativeFileError && error.code === 'CREATIVE_FILE_DISPOSED')
    await assert.rejects(
      h.pipeline.rebuildThumb(assetAfter, 'png'),
      (error: unknown) => error instanceof CreativeFileError && error.code === 'CREATIVE_FILE_DISPOSED',
    )
    assert.deepEqual(h.gallery.store.readIndex().assets, [])
    assert.deepEqual(await stagingNames(h.layout), [])
  } finally {
    await h.cleanup()
  }
})

test('恢复 fetching 孤儿：在场原件核验提交（过期仍可用）、缺失按有效期分流、坏原件报告', async () => {
  const h = await makeHarness()
  try {
    const run = await h.seedRun(4)
    const okBytes = pngBytes('recover-ok')
    h.registerImage('u-recover', okBytes)
    const assetOk = await h.primeSlot(run.runId, 1)
    await writeFile(h.layout.originalPath(assetOk, 'png'), okBytes, { mode: 0o600 })

    const assetMissing = await h.primeSlot(run.runId, 2)
    const assetExpired = await h.primeSlot(run.runId, 3, STALE_EXPIRY)
    const assetBad = await h.primeSlot(run.runId, 4)
    await writeFile(h.layout.originalPath(assetBad, 'png'), Buffer.from('corrupted-orphan'), { mode: 0o600 })

    const report = await h.pipeline.recoverFetchingSlots()
    assert.deepEqual(report.committed.map((entry) => entry.assetId), [assetOk])
    assert.deepEqual(report.retriable.map((entry) => entry.assetId).sort(), [assetBad, assetMissing].sort())
    assert.deepEqual(report.expired.map((entry) => entry.assetId), [assetExpired])
    assert.deepEqual(report.invalidOriginals.map((entry) => entry.assetId), [assetBad])

    const index = h.gallery.store.readIndex()
    assert.equal(index.runs[0]?.slots[0]?.save, 'saved')
    assert.equal(index.runs[0]?.slots[1]?.save, 'fetching')
    assert.equal(index.runs[0]?.slots[2]?.save, 'expired')
    assert.equal(index.runs[0]?.slots[3]?.save, 'fetching')
    const committed = index.assets.find((asset) => asset.assetId === assetOk)
    assert.equal(committed?.sha256, sha256Of(okBytes))
    // 原件已过远端有效期但已落盘核验：仍提交且缩略图补齐（H09 已落盘作品过期仍可用）。
    await readFile(h.layout.thumbPath(assetOk, 'png'))
    // retriable 槽保持 fetching 供恢复轮重取；坏原件不被当作有效作品。
    assert.deepEqual(index.assets.filter((asset) => asset.assetId === assetBad), [])
  } finally {
    await h.cleanup()
  }
})

test('恢复提交竞态：提交前槽被改则不提交并清理；删除登记拒绝 fetching 槽', async () => {
  const h = await makeHarness()
  try {
    const run = await h.seedRun(2)
    const bytes = pngBytes('race')
    h.registerImage('u-race', bytes)
    const assetId = await h.primeSlot(run.runId, 1)
    await writeFile(h.layout.originalPath(assetId, 'png'), bytes, { mode: 0o600 })

    const hang = h.decoder.hang('race')
    const pending = h.pipeline.recoverFetchingSlots()
    // 提交段之前的窗口内，槽被（tracker 的过期标记）改为 expired。
    await h.gallery.store.updateSlot(run.runId, 1, { save: 'expired' })
    hang.release()
    const report = await pending
    assert.deepEqual(report.committed, [])
    assert.deepEqual(report.expired.map((entry) => entry.assetId), [assetId])
    assert.deepEqual(h.gallery.store.readIndex().assets, [])
    assert.equal(h.gallery.store.findRun(run.runId)?.slots[0]?.save, 'expired')
    assert.deepEqual(await stagingNames(h.layout), [])

    // H11 不变量：删除登记只作用于已保存作品；fetching 槽的作品记录尚未提交，
    // 删除请求按未知作品拒绝（不泄露存在性），在途保存不受删除影响。
    const assetFresh = await h.primeSlot(run.runId, 2)
    await assert.rejects(
      h.gallery.store.beginDelete(assetFresh),
      (error: unknown) => error instanceof CreativeStoreError && error.code === 'CREATIVE_ASSET_NOT_FOUND',
    )
  } finally {
    await h.cleanup()
  }
})

test('discard 幂等清理：按 assetId 前缀清 staging，缺件不抛', async () => {
  const h = await makeHarness()
  try {
    const run = await h.seedRun(1)
    const assetId = await h.primeSlot(run.runId, 1)
    const target = join(h.layout.stagingDir, `${assetId}.orig-abcd1234.part`)
    await writeFile(target, Buffer.from('partial'), { mode: 0o600 })
    const foreign = 'cwa-00000000-0000-4000-8000-000000000000' as AssetId
    await writeFile(join(h.layout.stagingDir, `${foreign}.orig-deadbeef.part`), Buffer.from('foreign'), { mode: 0o600 })
    await h.pipeline.discard(assetId)
    assert.deepEqual(await stagingNames(h.layout), [`${foreign}.orig-deadbeef.part`])
    await h.pipeline.discard(assetId)
    await h.pipeline.discard(foreign)
    assert.deepEqual(await stagingNames(h.layout), [])
  } finally {
    await h.cleanup()
  }
})

test('同槽并发取回：发布原子收敛、不产生半截文件；提交恰好一次且归 tracker', async () => {
  const h = await makeHarness()
  try {
    const run = await h.seedRun(1)
    const bytes = pngBytes('first')
    h.registerImage('u-race2', bytes)
    const assetId = await h.primeSlot(run.runId, 1)
    const hang = h.decoder.hang('first')
    const first = h.pipeline.fetchAndStore(saveInput(run.runId, 1, assetId, 'u-race2', FRESH_EXPIRY))
    const second = h.pipeline.fetchAndStore(saveInput(run.runId, 1, assetId, 'u-race2', FRESH_EXPIRY))
    hang.release()
    // 同一认领槽的并发取回都收敛为 saved：发布按同字节原子替换，staging 零残留。
    const outcomes = [await first, await second]
    assert.deepEqual(outcomes.map((outcome) => outcome.kind).sort(), ['saved', 'saved'])
    assert.deepEqual(await readFile(h.layout.originalPath(assetId, 'png')), bytes)
    await readFile(h.layout.thumbPath(assetId, 'png'))
    assert.deepEqual(await stagingNames(h.layout), [])
    // 提交归 tracker：管线零提交；tracker 对该槽恰好提交一次，重复提交被 store
    // 状态机拒绝（唯一提交点，不以吞错掩盖）。
    assert.deepEqual(h.gallery.store.readIndex().assets, [])
    const firstOutcome = outcomes[0]
    if (firstOutcome === undefined || firstOutcome.kind !== 'saved') throw new Error('expected both concurrent outcomes to be saved')
    await commitSavedAsTracker(h.gallery.store, assetId, firstOutcome)
    assert.deepEqual(h.gallery.store.readIndex().assets.map((asset) => asset.sha256), [sha256Of(bytes)])
    await assert.rejects(
      h.gallery.store.commitAsset(assetId, firstOutcome.meta),
      (error: unknown) => error instanceof CreativeStoreError && error.code === 'CREATIVE_STORE_STATE_INVALID',
    )
  } finally {
    await h.cleanup()
  }
})

test('rebuildThumb：重建在场；原件缺失拒绝；编码失败投影 THUMB_FAILED', async () => {
  const h = await makeHarness()
  try {
    const run = await h.seedRun(2)
    const bytes = pngBytes('repair')
    h.registerImage('u-repair', bytes)
    const assetOk = await h.primeSlot(run.runId, 1)
    await h.pipeline.fetchAndStore(saveInput(run.runId, 1, assetOk, 'u-repair', FRESH_EXPIRY))
    await rm(h.layout.thumbPath(assetOk, 'png'), { force: true })
    await h.pipeline.rebuildThumb(assetOk, 'png')
    await readFile(h.layout.thumbPath(assetOk, 'png'))

    const assetMissing = await h.primeSlot(run.runId, 2)
    await assert.rejects(
      h.pipeline.rebuildThumb(assetMissing, 'jpeg'),
      (error: unknown) => error instanceof CreativeFileError && error.code === 'CREATIVE_SAVE_SOURCE_INVALID',
    )
    h.encoder.failNext('rebuild exploded')
    await assert.rejects(
      h.pipeline.rebuildThumb(assetOk, 'png'),
      (error: unknown) => error instanceof CreativeFileError && error.code === 'CREATIVE_SAVE_THUMB_FAILED',
    )
  } finally {
    await h.cleanup()
  }
})

test('构造配置校验：非正整数预算构造即拒绝', async () => {
  const h = await makeHarness()
  try {
    assert.throws(
      () => createCreativeFilePipeline(
        { store: h.gallery.store, downloader: h.downloader.face, decoder: h.decoder.face, thumbEncoder: h.encoder.face },
        { now: () => NOW_MS, maxDownloadBytes: 0, maxDecodedPixels: 16_000_000, openaiDownloadHost: null },
      ),
      (error: unknown) => error instanceof CreativeFileError && error.code === 'CREATIVE_FILE_INVALID',
    )
    assert.throws(
      () => createCreativeFilePipeline(
        { store: h.gallery.store, downloader: h.downloader.face, decoder: h.decoder.face, thumbEncoder: h.encoder.face },
        { now: () => NOW_MS, maxDownloadBytes: 4096, maxDecodedPixels: -1, openaiDownloadHost: null },
      ),
      (error: unknown) => error instanceof CreativeFileError && error.code === 'CREATIVE_FILE_INVALID',
    )
  } finally {
    await h.cleanup()
  }
})

// ---------------------------------------------------------------------------
// 跨真实 tracker/files/store 组合回归：保存恰好一次提交的职责契约。
// ---------------------------------------------------------------------------

/** 组合回归的稳定授权替身：恒定同代次票据（tracker 每轮复核通过）。 */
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

/**
 * 组合回归的连接器替身：只应答 media get（返回预置批次投影），拒绝任何创建
 * 调用并记录查询次数——「一次创建查询路径」的断言来源。
 */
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

/** 合法批次查询投影（三成功一失败）：聚合 partial、输出按槽序依次引用。 */
function comboBatchView(remoteId: RemoteTaskId, urls: readonly string[]): Record<string, unknown> {
  return {
    id: remoteId,
    kind: 'image',
    channel: 'ark',
    status: 'partial',
    created_at: new Date(NOW_MS - 60_000).toISOString(),
    updated_at: new Date(NOW_MS).toISOString(),
    requestedCount: 4,
    succeededCount: urls.length,
    failedCount: 4 - urls.length,
    unknownCount: 0,
    channel_status: null,
    result: null,
    robotId: null,
    outputs: urls.map((url) => ({ type: 'image', url, expires_at: FRESH_EXPIRY, size: null, width: null, height: null, format: null })),
    items: [
      { index: 1, status: 'succeeded', outputIndex: 0 },
      { index: 2, status: 'succeeded', outputIndex: 1 },
      { index: 3, status: 'succeeded', outputIndex: 2 },
      { index: 4, status: 'failed', outputIndex: null, error: { code: 'ARK_CONTENT_MODERATION_BLOCKED' } },
    ],
  }
}

/** 条件等待：真实宏任务轮询直到条件成立或截止（组合回归的异步收敛等待）。 */
async function waitFor(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 2_000
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`condition not met: ${what}`)
    await new Promise<void>((resolve) => { setTimeout(resolve, 1) })
  }
  await flushRelaxed()
}

/** 排空微任务与数轮宏任务（void 调用的未处理拒绝在事件循环轮转中触发）。 */
async function flushRelaxed(rounds = 5): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise<void>((resolve) => { setTimeout(resolve, 0) })
    await new Promise<void>((resolve) => { setImmediate(resolve) })
  }
}

/** 组合回归装配：真实临时根 + 真实 gallery/store + commitAsset 计数包裹 + 真实 tracker 与 files 管线。 */
async function makeComboHarness(payload: Record<string, unknown>): Promise<{
  readonly dir: string
  readonly gallery: CreativeGallery
  /** 传给两个管线的计数包裹 store：所有索引写仍走真实 store，仅 commitAsset 记账。 */
  readonly counted: CreativeGalleryStore
  readonly commitCalls: AssetId[]
  readonly pipeline: CreativeFilePipeline
  readonly tracker: ReturnType<typeof createCreativeTracker>
  readonly connector: ReturnType<typeof oneShotGetConnector>
  /** tracker 排程的下一次轮询延迟（毫秒）；一轮即收敛的批次恒为空。 */
  readonly scheduled: number[]
  readonly layout: CreativeGallery['layout']
  registerImage(url: string, bytes: Buffer): void
  cleanup(): Promise<void>
}> {
  const dir = await mkdtemp(join(tmpdir(), 'creative-files-'))
  const contents = new Map<string, Buffer>()
  const registry = new Map<string, { mime: 'image/png' | 'image/jpeg'; width: number; height: number; bytes: Buffer }>()
  const downloader = fakeDownloader(contents)
  const decoder = fakeDecoder(registry)
  const encoder = fakeEncoder()
  const gallery = await openCreativeGallery(dir, 'employee-001', { now: () => new Date(NOW_MS).toISOString() })
  const commitCalls: AssetId[] = []
  const counted: CreativeGalleryStore = {
    ...gallery.store,
    async commitAsset(assetId, meta) {
      commitCalls.push(assetId)
      return gallery.store.commitAsset(assetId, meta)
    },
  }
  const pipeline = createCreativeFilePipeline(
    { store: counted, downloader: downloader.face, decoder: decoder.face, thumbEncoder: encoder.face },
    { now: () => NOW_MS, maxDownloadBytes: 4096, maxDecodedPixels: 16_000_000, openaiDownloadHost: null },
  )
  const connector = oneShotGetConnector(payload)
  const scheduled: number[] = []
  const tracker = createCreativeTracker(
    { store: counted, connector: connector.face, access: steadyAccess('employee-001'), pipeline },
    {
      now: () => NOW_MS,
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
    counted,
    commitCalls,
    pipeline,
    tracker,
    connector,
    scheduled,
    layout: gallery.layout,
    registerImage(url, bytes) {
      downloader.contentsSet(url, bytes)
      decoder.register(bytes, 'image/png', 1024, 768)
    },
    cleanup: async () => {
      tracker.dispose()
      await gallery.dispose()
      await rm(dir, { recursive: true, force: true })
    },
  }
}

test('组合回归：一轮 get 三成功一失败，每作品恰好一次提交、无未处理拒绝、可重开无重复', async () => {
  // tracker 的 runSave 是 void 调用：重复提交的二次折叠在事件循环轮转中成为
  // 未处理拒绝。计数先行注册，保存收敛后精确断言（修复前复现为 3 个拒绝）。
  const rejections: unknown[] = []
  const onRejection = (reason: unknown): void => { rejections.push(reason) }
  process.on('unhandledRejection', onRejection)
  const bytesList = [pngBytes('combo-1', 1), pngBytes('combo-2', 2), pngBytes('combo-3', 3)]
  const payload = comboBatchView(REMOTE_ID, bytesList.map((_bytes, i) => `u-combo-${String(i + 1)}`))
  const h = await makeComboHarness(payload)
  try {
    bytesList.forEach((bytes, i) => { h.registerImage(`u-combo-${String(i + 1)}`, bytes) })

    const intentId = newIntentId()
    const registered = await h.gallery.store.registerRun({
      intentId,
      intentDigest: 'd'.repeat(64),
      prompt: '合成提示词',
      settings: { ...SETTINGS },
      requestedCount: 4,
      referenceCount: 0,
    })
    assert.equal(registered.outcome, 'created')
    const runId = runIdFromIntentId(intentId)
    await h.gallery.store.updateRun(runId, (current) => ({ ...current, phase: 'tracking', remoteId: REMOTE_ID }))

    const start = await h.tracker.trackRun(runId)
    assert.deepEqual(start, { started: true })
    await waitFor(() => {
      const run = h.gallery.store.findRun(runId)
      return run !== null && run.slots.filter((slot) => slot.save === 'saved').length === 3
    }, 'three slots committed as saved')
    // 提交链静默：tracker 的保存复核与其后的二次折叠（若存在）在这些轮转中
    // 收尾，commit 计数与未处理拒绝随后才稳定可断言。
    await flushRelaxed(20)
    await h.tracker.dispose()
    await flushRelaxed(20)

    // 一次创建查询路径：恰好一轮 get，settled 后不再排程，且无创建调用。
    assert.equal(h.connector.getCalls(), 1)
    assert.deepEqual(h.scheduled, [])

    // 每作品恰好一次提交：管线与 tracker 合计对每个 assetId 只 commitAsset 一次。
    assert.equal(h.commitCalls.length, 3)
    const perAsset = new Map<string, number>()
    for (const assetId of h.commitCalls) perAsset.set(assetId, (perAsset.get(assetId) ?? 0) + 1)
    assert.deepEqual([...perAsset.values()].sort(), [1, 1, 1])

    // 无未处理拒绝（修复前：tracker 对已提交槽的重复提交在此折叠出 3 个 STATE_INVALID）。
    assert.deepEqual(rejections, [])

    // 三成功一失败：三个作品记录 + 一个未开始保存的确定失败槽。
    const index = h.gallery.store.readIndex()
    assert.equal(index.assets.length, 3)
    const run = h.gallery.store.findRun(runId)
    assert.ok(run !== null)
    const assetIds: AssetId[] = []
    for (const [position, slot] of run.slots.entries()) {
      if (position < 3) {
        const bytes = bytesList[position]
        assert.ok(bytes !== undefined)
        assert.equal(slot.remote, 'succeeded')
        assert.equal(slot.save, 'saved')
        assert.ok(slot.assetId !== null)
        assetIds.push(slot.assetId)
        const asset = index.assets.find((candidate) => candidate.assetId === slot.assetId)
        assert.ok(asset !== undefined)
        assert.equal(asset.runId, runId)
        assert.equal(asset.index, position + 1)
        assert.equal(asset.sha256, sha256Of(bytes))
        assert.deepEqual(await readFile(h.layout.originalPath(slot.assetId, 'png')), bytes)
        await readFile(h.layout.thumbPath(slot.assetId, 'png'))
      } else {
        assert.equal(slot.remote, 'failed')
        assert.equal(slot.save, 'none')
        assert.ok(slot.errorCode !== null)
        assert.equal(slot.assetId, null)
      }
    }
    // 无重复记录：(runId,index) 与 assetId 都唯一，staging 零残留。
    assert.equal(new Set(assetIds).size, 3)
    assert.equal(new Set(index.assets.map((asset) => asset.assetId)).size, 3)
    assert.deepEqual(await stagingNames(h.layout), [])

    // 可重开：释放单写者锁后重新打开，记录不重复、槽位保持已保存。
    await h.gallery.dispose()
    const reopened = await openCreativeGallery(h.dir, 'employee-001', { now: () => new Date(NOW_MS).toISOString() })
    const reopenedIndex = reopened.store.readIndex()
    assert.equal(reopenedIndex.assets.length, 3)
    const reopenedRun = reopened.store.findRun(runId)
    assert.ok(reopenedRun !== null)
    assert.deepEqual(reopenedRun.slots.map((slot) => slot.save), ['saved', 'saved', 'saved', 'none'])
    await reopened.dispose()
  } finally {
    process.off('unhandledRejection', onRejection)
    await h.cleanup()
  }
})

// ---------------------------------------------------------------------------
// openai 通道产物的通道分流（1218 实施单增量）：签名 URL 与受理任务绑定。
// ---------------------------------------------------------------------------

/** 合成 openai 产物域与完整任务 ID（绝不指生产真实域）。 */
const OPENAI_HOST = 'tos-openai.example.test'
const OPENAI_TASK_ID = 'openai_image_00112233445566778899aabbccddeeff'

/** 构造形状完整的 TOS 签名产物 URL（路径绑定 OPENAI_TASK_ID）。 */
function signedOpenaiUrl(taskId: string = OPENAI_TASK_ID, overrides: Record<string, string | null> = {}): string {
  const params = new URLSearchParams({
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': 'tos/20261218/cn-beijing/tos/request',
    'X-Amz-Date': '20261218T083000Z',
    'X-Amz-Expires': '3600',
    'X-Amz-SignedHeaders': 'host',
    'X-Amz-Signature': 'b'.repeat(64),
    ...overrides,
  })
  for (const [name, value] of Object.entries(overrides)) {
    if (value === null) params.delete(name)
    else params.set(name, value)
  }
  return `https://${OPENAI_HOST}/bucket-a/media-generation/openai/${taskId}/original?${params.toString()}`
}

/** 登记一个 openai 通道 run：受理编号为完整 openai 任务 ID，槽位已成功。 */
async function seedOpenaiRun(h: Awaited<ReturnType<typeof makeHarness>>, remoteId: string | null): Promise<RunId> {
  const intentId = newIntentId()
  const registered = await h.gallery.store.registerRun({
    intentId,
    intentDigest: 'c'.repeat(64),
    prompt: '合成 openai 提示词',
    settings: { ...SETTINGS, channel: 'openai', model: 'gpt-image-2.5-sunburst' },
    requestedCount: 1,
    referenceCount: 0,
  })
  assert.equal(registered.outcome, 'created')
  const runId = runIdFromIntentId(intentId)
  await h.gallery.store.updateRun(runId, (current) => ({
    ...current,
    phase: 'tracking',
    remoteId: remoteId === null ? null : parseRemoteTaskId(remoteId),
    slots: current.slots.map((slot) => ({ ...slot, remote: 'succeeded' as const })),
  }))
  return runId
}

test('openai 通道产物：未配置 openaiHost 时 fail-closed 且零下载', async () => {
  const h = await makeHarness()
  try {
    const runId = await seedOpenaiRun(h, OPENAI_TASK_ID)
    const assetId = await h.primeSlot(runId, 1)
    const outcome = await h.pipeline.fetchAndStore(saveInput(runId, 1, assetId, signedOpenaiUrl(), FRESH_EXPIRY))
    assert.equal(outcome.kind, 'failed')
    assert.equal(outcome.code, 'CREATIVE_SAVE_DOWNLOAD_FAILED')
    assert.equal(h.downloader.requested.length, 0, 'closed channel must not touch the downloader')
    assert.deepEqual(await stagingNames(h.layout), [], 'failed save must not leave staging residue')
  } finally {
    await h.cleanup()
  }
})

test('openai 通道产物：合法签名 URL 保存成功且重定向预算收紧为 0', async () => {
  const h = await makeHarness({ openaiDownloadHost: OPENAI_HOST })
  try {
    const runId = await seedOpenaiRun(h, OPENAI_TASK_ID)
    const assetId = await h.primeSlot(runId, 1)
    const bytes = pngBytes('openai-one', 7)
    h.registerImage(signedOpenaiUrl(), bytes)
    const outcome = await h.pipeline.fetchAndStore(saveInput(runId, 1, assetId, signedOpenaiUrl(), FRESH_EXPIRY))
    assert.equal(outcome.kind, 'saved')
    assert.equal(h.downloader.requested.length, 1)
    const request = h.downloader.requested[0]
    assert.ok(request !== undefined)
    assert.equal(request.maxRedirectHops, 0, 'openai products must never follow redirects')
    await readFile(h.layout.originalPath(assetId, 'png'))
  } finally {
    await h.cleanup()
  }
})

test('openai 通道产物：URL 与受理任务、签名或主机不符按稳定下载失败且零下载', async () => {
  const h = await makeHarness({ openaiDownloadHost: OPENAI_HOST })
  try {
    const runId = await seedOpenaiRun(h, OPENAI_TASK_ID)
    const assetId = await h.primeSlot(runId, 1)
    const rejects: readonly string[] = [
      signedOpenaiUrl('openai_image_ffffffffffffffffffffffffffffffff'),
      signedOpenaiUrl('openai_image_0011'),
      signedOpenaiUrl(OPENAI_TASK_ID, { 'X-Amz-Signature': null }),
      signedOpenaiUrl().replace(`https://${OPENAI_HOST}`, 'https://other.example.test'),
      'not-a-url',
    ]
    for (const [position, url] of rejects.entries()) {
      const outcome = await h.pipeline.fetchAndStore(saveInput(runId, 1, assetId, url, FRESH_EXPIRY))
      assert.equal(outcome.kind, 'failed', `case ${String(position)}`)
      assert.equal(outcome.code, 'CREATIVE_SAVE_DOWNLOAD_FAILED', `case ${String(position)}`)
    }
    assert.equal(h.downloader.requested.length, 0, 'rejected urls must never reach the downloader')
    assert.deepEqual(await stagingNames(h.layout), [])
  } finally {
    await h.cleanup()
  }
})
