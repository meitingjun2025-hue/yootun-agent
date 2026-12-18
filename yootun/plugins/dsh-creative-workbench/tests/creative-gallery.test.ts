/**
 * 本机图库管理门面测试（node --test）：列表分页（keyset 游标、过滤指纹、可校验
 * 页大小配置与提示词过滤）、详情最小投影、幂等收藏与同项串行、读取租约（安全
 * 派生路径、缺件投影、变体实际字节数、只服务普通文件、close 幂等与释放失败投
 * 影）与删除协调（租约未关删除挂起、关闭请求未 settle 删除挂起、关闭失败删除
 * 改走可重试、关闭后完成、删除中拒绝新读）、删除意图先持久化再删文件、失败保
 * 留可重试状态（含部分删除中间态的 ENOENT 容忍）、重启续删、缺件扫描只认普通
 * 文件、dispose 以真实句柄释放排空且预算定时器收尾必清理（受控时钟加台账核
 * 实）、注入复核缝、员工分区绑定与双实例互斥。全部使用合成临时根与合成字节，
 * 无网络、无真实个人图库。运行：`node --test tests/creative-gallery.test.ts`。
 */
import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { test } from 'node:test'
import { CreativeGalleryError, openCreativeGallery, type CreativeGallery, type GalleryPageSizeConfig } from '../src/host/gallery.ts'
import { newIntentId, newRunId, parseRemoteTaskId, type AssetId } from '../src/host/ids.ts'
import type { RunSettings } from '../src/host/model.ts'
import type { OriginalExtension } from '../src/host/partition.ts'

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
const REMOTE_ID = parseRemoteTaskId('ark_image_batch_00000000000000000000000000000001')
/** commitAsset 的元数据样例（宽高与真实解码无关，读取租约不校验像素内容）。 */
const ASSET_META = { width: 8, height: 8, sha256: 'f'.repeat(64) } as const

/** 注入缝集合（全部可选；缺省走生产默认）。 */
interface GalleryEnvOptions {
  readonly pageSize?: GalleryPageSizeConfig
  readonly closeTimeoutMs?: number
  readonly rebuildThumb?: (assetId: AssetId, ext: OriginalExtension) => Promise<void>
  readonly review?: (operation: 'read' | 'favorite' | 'delete', assetId: AssetId) => Promise<void>
}

/** 建立一次性员工图库环境；dispose 释放实例并清理临时根。时钟逐次递增保证 createdAt 全序。 */
async function makeEnv(employeeId = 'employee-001', options: GalleryEnvOptions = {}): Promise<{
  gallery: CreativeGallery
  dir: string
  dispose(): Promise<void>
}> {
  const dir = await mkdtemp(join(tmpdir(), 'creative-gallery-'))
  let tick = 0
  const now = (): string => new Date(Date.UTC(2026, 11, 16, 10, 0, tick++)).toISOString()
  const gallery = await openCreativeGallery(dir, employeeId, {
    now,
    ...(options.pageSize !== undefined ? { pageSize: options.pageSize } : {}),
    ...(options.closeTimeoutMs !== undefined ? { closeTimeoutMs: options.closeTimeoutMs } : {}),
    ...(options.rebuildThumb !== undefined ? { rebuildThumb: options.rebuildThumb } : {}),
    ...(options.review !== undefined ? { review: options.review } : {}),
  })
  return {
    gallery,
    dir,
    dispose: async () => {
      await gallery.dispose()
      await rm(dir, { recursive: true, force: true })
    },
  }
}

/** 用 store 原语落一份已保存作品（合成原字节与缩略图，走真实写入顺序）；`runId` 复用既有 run 落多槽。 */
async function seedAsset(gallery: CreativeGallery, init: {
  readonly prompt?: string
  readonly index?: number
  readonly requestedCount?: number
  readonly mime?: 'image/png' | 'image/jpeg'
  readonly runId?: ReturnType<typeof newRunId>
} = {}): Promise<{ assetId: AssetId; runId: ReturnType<typeof newRunId>; index: number }> {
  const requestedCount = init.requestedCount ?? 1
  const index = init.index ?? 1
  const mime = init.mime ?? 'image/png'
  let runId = init.runId
  if (runId === undefined) {
    const run = await gallery.store.registerRun({
      intentId: newIntentId(),
      intentDigest: 'a'.repeat(64),
      prompt: init.prompt ?? '合成提示词',
      settings: SETTINGS,
      requestedCount,
      referenceCount: 0,
    })
    await gallery.store.updateRun(run.run.runId, (draft) => ({ ...draft, phase: 'tracking', remoteId: REMOTE_ID }))
    runId = run.run.runId
  }
  const assetId = await gallery.store.reserveAsset(runId, index)
  const ext = mime === 'image/png' ? 'png' : 'jpeg'
  const originalBytes = Buffer.from(`original-${assetId}`, 'utf8')
  await writeFile(gallery.layout.originalPath(assetId, ext), originalBytes, { mode: 0o600 })
  await writeFile(gallery.layout.thumbPath(assetId, ext), Buffer.from(`thumb-${assetId}`, 'utf8'), { mode: 0o600 })
  await gallery.store.commitAsset(assetId, { mime, ...ASSET_META, bytes: originalBytes.byteLength })
  return { assetId, runId, index }
}

/** 断言 promise 以指定稳定码拒绝（store 与 gallery 两个错误类共用 code 字段）。 */
async function assertCode(promise: Promise<unknown>, code: string): Promise<Error> {
  try {
    await promise
  } catch (error: unknown) {
    assert.ok(error instanceof Error, `expected Error[${code}], got ${String(error)}`)
    assert.equal((error as { code?: unknown }).code, code, `expected code ${code}, got ${String((error as { code?: unknown }).code)}`)
    return error
  }
  throw new Error(`expected rejection with code ${code}`)
}

/** 断言同步函数抛出指定稳定码。 */
function throwsCode(fn: () => unknown, code: string): void {
  try {
    fn()
  } catch (error: unknown) {
    assert.ok(error instanceof Error, `expected Error[${code}], got ${String(error)}`)
    assert.equal((error as { code?: unknown }).code, code, `expected code ${code}, got ${String((error as { code?: unknown }).code)}`)
    return
  }
  throw new Error(`expected synchronous throw with code ${code}`)
}

/** 宏任务延迟；只作「尚未完成」的观察窗口，不做时序断言依据。 */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * 排程台账：包装全局 setTimeout/clearTimeout 记账在册排程。配合 mock timers 冻
 * 结时钟使用，断言 dispose 收尾后无残留预算定时器（窗口内还原）。
 */
function installTimerLedger(): {
  /** 已排程且未 clear 的定时器数：全部清零即无残留任务。 */
  liveCount(): number
  restore(): void
} {
  const mockedSchedule = globalThis.setTimeout
  const mockedClear = globalThis.clearTimeout
  const live = new Set<NodeJS.Timeout>()
  const schedule = ((callback: () => void, delayMs?: number) => {
    const handle = mockedSchedule(callback, delayMs)
    live.add(handle)
    return handle
  }) as typeof mockedSchedule
  const clear = ((handle?: NodeJS.Timeout) => {
    if (handle !== undefined && handle !== null) live.delete(handle)
    mockedClear(handle)
  }) as typeof mockedClear
  globalThis.setTimeout = schedule
  globalThis.clearTimeout = clear
  return {
    liveCount: () => live.size,
    restore: () => {
      globalThis.setTimeout = mockedSchedule
      globalThis.clearTimeout = mockedClear
    },
  }
}

/**
 * 用屏障包装租约句柄的 close：包装返回屏障与放行函数——放行前释放尝试挂起
 * （模拟未 settle 的真实关闭），放行后才调用真实 close。
 */
function gateLeaseClose(lease: { readonly handle: { close(): Promise<void> } }): { release(): void } {
  let releaseHandle!: () => void
  const gate = new Promise<void>((resolve) => { releaseHandle = resolve })
  const realClose = lease.handle.close.bind(lease.handle)
  lease.handle.close = (): Promise<void> => gate.then(() => realClose())
  return { release: () => { releaseHandle() } }
}

test('空图库：列表为空、nextCursor 为 null', async () => {
  const { gallery, dispose } = await makeEnv()
  try {
    const page = gallery.list({})
    assert.deepEqual([page.items, page.nextCursor], [[], null])
  } finally {
    await dispose()
  }
})

test('列表分页：默认页大小、keyset 游标翻页、末页无游标、limit 越界拒绝', async () => {
  const { gallery, dispose } = await makeEnv('employee-001', { pageSize: { defaultPageSize: 2, maxPageSize: 3 } })
  try {
    const seeded: AssetId[] = []
    for (let i = 0; i < 5; i += 1) seeded.push((await seedAsset(gallery)).assetId)

    const first = gallery.list({})
    assert.equal(first.items.length, 2)
    assert.notEqual(first.nextCursor, null)
    // 排序：最新（最后落盘）在前。
    assert.equal(first.items[0]?.assetId, seeded[4])
    assert.equal(first.items[1]?.assetId, seeded[3])

    const second = gallery.list({ cursor: first.nextCursor })
    assert.deepEqual(second.items.map((item) => item.assetId), [seeded[2], seeded[1]])
    const third = gallery.list({ cursor: second.nextCursor })
    assert.deepEqual(third.items.map((item) => item.assetId), [seeded[0]])
    assert.equal(third.nextCursor, null, 'the last page carries no cursor')

    // 显式 limit 在上限内生效；越界与非整数在边界拒绝。
    assert.equal(gallery.list({ limit: 3 }).items.length, 3)
    assert.equal(gallery.list({ limit: null }).items.length, 2, 'a null limit falls back to the configured default')
    throwsCode(() => gallery.list({ limit: 4 }), 'CREATIVE_GALLERY_INVALID')
    throwsCode(() => gallery.list({ limit: 0 }), 'CREATIVE_GALLERY_INVALID')
    throwsCode(() => gallery.list({ limit: 1.5 }), 'CREATIVE_GALLERY_INVALID')
  } finally {
    await dispose()
  }
})

test('列表过滤：favoriteOnly 只收藏项；query 按提示词子串大小写不敏感匹配；筛选参数非法拒绝', async () => {
  const { gallery, dispose } = await makeEnv()
  try {
    const plain = (await seedAsset(gallery, { prompt: 'Alpha 主题' })).assetId
    const favored = (await seedAsset(gallery, { prompt: 'Bravo 主题' })).assetId
    await gallery.setFavorite(favored, true)
    const upper = (await seedAsset(gallery, { prompt: 'Bravo ITEM' })).assetId

    const favorites = gallery.list({ favoriteOnly: true })
    assert.deepEqual(favorites.items.map((item) => item.assetId), [favored])
    const byQuery = gallery.list({ query: 'bravo' })
    assert.deepEqual(byQuery.items.map((item) => item.assetId), [upper, favored], 'query matches case-insensitively')
    const combined = gallery.list({ query: 'bravo', favoriteOnly: true })
    assert.deepEqual(combined.items.map((item) => item.assetId), [favored])
    assert.deepEqual(gallery.list({ query: 'Alpha 主题' }).items.map((item) => item.assetId), [plain])
    assert.equal(gallery.list({ query: '' }).items.length, 3, 'an empty query filters nothing')

    throwsCode(() => gallery.list({ query: 'x'.repeat(201) }), 'CREATIVE_GALLERY_INVALID')
  } finally {
    await dispose()
  }
})

test('游标防篡改：错筛选游标明确拒绝；损坏载荷、坏 ID、非字符串一律拒绝且不重置', async () => {
  const { gallery, dispose } = await makeEnv('employee-001', { pageSize: { defaultPageSize: 1, maxPageSize: 3 } })
  try {
    await seedAsset(gallery)
    const second = (await seedAsset(gallery)).assetId
    const third = (await seedAsset(gallery)).assetId
    await gallery.setFavorite(second, true)
    await gallery.setFavorite(third, true)

    // 收藏项 2 条、默认页 1 条：首页携带非 null 游标。
    const favoritePage = gallery.list({ favoriteOnly: true })
    assert.equal(favoritePage.items.length, 1)
    assert.notEqual(favoritePage.nextCursor, null)
    throwsCode(() => gallery.list({ cursor: favoritePage.nextCursor }), 'CREATIVE_GALLERY_INVALID')
    assert.equal(
      gallery.list({}).items.length, 1,
      'a rejected cursor must not silently reset into a fresh first page',
    )
    assert.deepEqual(
      gallery.list({ favoriteOnly: true, cursor: favoritePage.nextCursor }).items.map((item) => item.assetId),
      [second],
    )
    for (const bad of ['not-a-cursor', Buffer.from('{"v":2}').toString('base64url'), Buffer.from('not json').toString('base64url')]) {
      throwsCode(() => gallery.list({ cursor: bad }), 'CREATIVE_GALLERY_INVALID')
    }
  } finally {
    await dispose()
  }
})

test('详情：恰含作品摘要、提示词与可复用参数；不含路径、URL、参考与哈希；未知与删除中拒绝', async () => {
  const { gallery, dispose } = await makeEnv()
  try {
    const { assetId, runId } = await seedAsset(gallery, { prompt: '详情提示词' })
    const detail = gallery.assetDetail(assetId)
    assert.deepEqual(Object.keys(detail).sort(), [
      'assetId', 'bytes', 'createdAt', 'favorite', 'height', 'index', 'kind', 'mime',
      'prompt', 'runId', 'settings', 'width',
    ])
    assert.equal(detail.assetId, assetId)
    assert.equal(detail.runId, runId)
    assert.equal(detail.index, 1)
    assert.equal(detail.kind, 'image')
    assert.equal(detail.prompt, '详情提示词')
    assert.deepEqual(detail.settings, SETTINGS)
    assert.equal(detail.favorite, false)
    const text = JSON.stringify(detail)
    assert.equal(text.includes('originals'), false, 'no disk path in the payload')
    assert.equal(text.includes('http'), false, 'no url in the payload')

    throwsCode(() => gallery.assetDetail('cwa-not-a-uuid' as AssetId), 'CREATIVE_STORE_INVALID')
    await assertCode(Promise.resolve().then(() => gallery.assetDetail(ghostAssetId())), 'CREATIVE_ASSET_NOT_FOUND')
  } finally {
    await dispose()
  }
})

/** 生成一个格式合法但未登记的 assetId（未知作品的探测输入）。 */
function ghostAssetId(): AssetId {
  unknownSeed += 1
  return `cwa-00000000-0000-4000-8000-${String(unknownSeed).padStart(12, '0')}` as AssetId
}

let unknownSeed = 0

test('收藏：目标值语义幂等、revision 递增、返回形状固定；未保存与未知拒绝', async () => {
  const { gallery, dispose } = await makeEnv()
  try {
    const { assetId } = await seedAsset(gallery)
    const on = await gallery.setFavorite(assetId, true)
    assert.deepEqual([on.assetId, on.favorite], [assetId, true])
    assert.equal(typeof on.revision, 'number')
    const again = await gallery.setFavorite(assetId, true)
    assert.equal(again.favorite, true)
    assert.equal(again.revision, on.revision, 'setting the same value must not bump revision')
    const off = await gallery.setFavorite(assetId, false)
    assert.equal(off.favorite, false)
    assert.ok(off.revision > on.revision)

    // 尚未保存的 fetching 槽没有作品记录：不可收藏。
    const pendingRun = await gallery.store.registerRun({
      intentId: newIntentId(), intentDigest: 'b'.repeat(64), prompt: '未保存', settings: SETTINGS,
      requestedCount: 1, referenceCount: 0,
    })
    await gallery.store.updateRun(pendingRun.run.runId, (draft) => ({ ...draft, phase: 'tracking', remoteId: REMOTE_ID }))
    const pendingId = await gallery.store.reserveAsset(pendingRun.run.runId, 1)
    await assertCode(gallery.setFavorite(pendingId, true), 'CREATIVE_ASSET_NOT_FOUND')
    await assertCode(gallery.setFavorite(ghostAssetId(), true), 'CREATIVE_ASSET_NOT_FOUND')
  } finally {
    await dispose()
  }
})

test('同项串行：并发收藏按进入顺序落定，最终值是最后一次请求的目标值', async () => {
  const { gallery, dispose } = await makeEnv()
  try {
    const { assetId } = await seedAsset(gallery)
    const results = await Promise.all([
      gallery.setFavorite(assetId, true),
      gallery.setFavorite(assetId, false),
      gallery.setFavorite(assetId, true),
      gallery.setFavorite(assetId, false),
    ])
    assert.deepEqual(results.map((entry) => entry.favorite), [true, false, true, false])
    const final = gallery.store.readIndex().assets.find((asset) => asset.assetId === assetId)
    assert.equal(final?.favorite, false, 'the last requested value wins')
    // 串行递进：每个响应的 revision 严格随顺序递增，旧响应不可能覆盖新值。
    for (let i = 1; i < results.length; i += 1) {
      assert.ok((results[i]?.revision ?? 0) > (results[i - 1]?.revision ?? 0))
    }
  } finally {
    await dispose()
  }
})

test('删除：意图先持久化再删文件与索引、confirm 硬校验、重复请求不泄露存在性、空历史收敛', async () => {
  const { gallery, dispose } = await makeEnv()
  try {
    const a = await seedAsset(gallery, { requestedCount: 2, index: 1 })
    const b = await seedAsset(gallery, { requestedCount: 2, index: 2, mime: 'image/jpeg', runId: a.runId })

    await assertCode(gallery.deleteAsset(a.assetId, { confirm: false }), 'CREATIVE_GALLERY_INVALID')

    const result = await gallery.deleteAsset(a.assetId, { confirm: true })
    assert.deepEqual([result.assetId, result.deleted], [a.assetId, true])
    assert.equal(typeof result.revision, 'number')
    const snapshot = gallery.store.readIndex()
    const slot = snapshot.runs[0]?.slots[0]
    assert.equal(slot?.save, 'deleted')
    assert.equal(slot?.index, 1, 'a deleted slot keeps its irreversible ordinal')
    assert.equal(slot?.assetId, null)
    assert.equal(snapshot.assets.length, 1, 'the sibling asset stays untouched')
    assert.equal(snapshot.pendingDeletes.length, 0)
    await assertCode(readFile(gallery.layout.originalPath(a.assetId, 'png')), 'ENOENT')
    await assertCode(readFile(gallery.layout.thumbPath(a.assetId, 'png')), 'ENOENT')
    // tracking 中的批次不 prune；删除完成后重复请求按未知作品收敛，不泄露存在性。
    assert.equal(snapshot.runs.length, 1)
    await assertCode(gallery.deleteAsset(a.assetId, { confirm: true }), 'CREATIVE_ASSET_NOT_FOUND')

    // 已 settled 且全删的批次：最后一个作品的删除连带移除空历史。
    await gallery.store.updateRun(a.runId, (draft) => ({ ...draft, phase: 'settled' }))
    await gallery.deleteAsset(b.assetId, { confirm: true })
    assert.equal(gallery.store.readIndex().runs.length, 0, 'a cleared settled run is pruned')
  } finally {
    await dispose()
  }
})

test('删除失败保留可重试状态：文件删除抛错时索引停在 deleting，恢复后重试收敛', async () => {
  const { gallery, dispose } = await makeEnv()
  try {
    const { assetId } = await seedAsset(gallery)

    // thumbs 目录只读：原图已删、缩略图删除失败的中间态。
    await chmod(gallery.layout.thumbsDir, 0o500)
    let failure: Error
    try {
      failure = await assertCode(gallery.deleteAsset(assetId, { confirm: true }), 'CREATIVE_DELETE_FAILED')
    } finally {
      await chmod(gallery.layout.thumbsDir, 0o700)
    }
    assert.equal((failure as { details?: { ioCode?: string } }).details?.ioCode, 'EACCES')
    await assertCode(readFile(gallery.layout.originalPath(assetId, 'png')), 'ENOENT')

    // 状态未收敛：deleting 槽与删除意图都在，可重试。
    const snapshot = gallery.store.readIndex()
    assert.equal(snapshot.runs[0]?.slots[0]?.save, 'deleting')
    assert.equal(snapshot.pendingDeletes.length, 1)
    await assertCode(gallery.setFavorite(assetId, true), 'CREATIVE_DELETE_PENDING')
    await assertCode(Promise.resolve(gallery.openRead(assetId, 'thumb')), 'CREATIVE_DELETE_PENDING')

    // 重试：原图路径 ENOENT 按已删处理，缩略图删除成功后收敛。
    await gallery.deleteAsset(assetId, { confirm: true })
    const done = gallery.store.readIndex()
    assert.equal(done.runs[0]?.slots[0]?.save, 'deleted')
    assert.equal(done.assets.length, 0)
    assert.equal(done.pendingDeletes.length, 0)
    await assertCode(readFile(gallery.layout.thumbPath(assetId, 'png')), 'ENOENT')
  } finally {
    await dispose()
  }
})

test('读取租约：三种变体读真实字节、投影元数据、下载名安全派生；close 幂等', async () => {
  const { gallery, dispose } = await makeEnv()
  try {
    const { assetId } = await seedAsset(gallery)
    const original = 'original-cwa-x'
    const thumb = `thumb-${assetId}`
    await writeFile(gallery.layout.originalPath(assetId, 'png'), Buffer.from(original, 'utf8'), { mode: 0o600 })

    const lease = await gallery.openRead(assetId, 'original')
    try {
      assert.equal(lease.assetId, assetId)
      assert.equal(lease.variant, 'original')
      assert.equal(lease.mime, 'image/png')
      assert.equal(lease.favorite, false)
      assert.equal(new TextDecoder().decode(await lease.handle.readFile()), original)
      assert.match(lease.downloadName, /^yootun-creative-cwa-[0-9a-f-]{36}\.png$/)
    } finally {
      await lease.close()
    }
    // close 幂等：再次 close 正常返回。
    await lease.close()

    const thumbLease = await gallery.openRead(assetId, 'thumb')
    try {
      assert.equal(new TextDecoder().decode(await thumbLease.handle.readFile()), thumb)
      assert.match(thumbLease.downloadName, /^yootun-creative-cwa-[0-9a-f-]{36}\.png$/)
    } finally {
      await thumbLease.close()
    }
    const download = await gallery.openRead(assetId, 'download')
    try {
      assert.equal(new TextDecoder().decode(await download.handle.readFile()), original)
    } finally {
      await download.close()
    }
    await assertCode(gallery.openRead('cwa-not-a-uuid' as AssetId, 'thumb'), 'CREATIVE_STORE_INVALID')
  } finally {
    await dispose()
  }
})

test('租约字节数投影当前变体实际文件：thumb 与 original 各报各的大小；宽高恒为原图快照', async () => {
  const { gallery, dispose } = await makeEnv()
  try {
    const { assetId } = await seedAsset(gallery)
    // 同格式两份变体文件长度不同：bytes 必须跟实际打开的文件走（Content-Length 依据）。
    const originalBytes = Buffer.alloc(251, 0x61)
    const thumbBytes = Buffer.alloc(37, 0x62)
    await writeFile(gallery.layout.originalPath(assetId, 'png'), originalBytes, { mode: 0o600 })
    await writeFile(gallery.layout.thumbPath(assetId, 'png'), thumbBytes, { mode: 0o600 })

    const originalLease = await gallery.openRead(assetId, 'original')
    try {
      assert.equal(originalLease.bytes, 251)
      assert.equal(originalLease.bytes, (await originalLease.handle.stat()).size, 'bytes matches the actual opened file size')
      assert.equal(originalLease.width, ASSET_META.width)
      assert.equal(originalLease.height, ASSET_META.height)
    } finally {
      await originalLease.close()
    }
    const thumbLease = await gallery.openRead(assetId, 'thumb')
    try {
      assert.equal(thumbLease.bytes, 37, 'the thumb variant reports the thumb file size, not the original size')
      assert.equal(thumbLease.bytes, (await thumbLease.handle.stat()).size)
      assert.equal(thumbLease.width, ASSET_META.width, 'width/height stay the original decode snapshot for every variant')
      assert.equal(thumbLease.height, ASSET_META.height)
    } finally {
      await thumbLease.close()
    }
  } finally {
    await dispose()
  }
})

test('只服务普通文件：目录与符号链接的变体文件按缺件拒绝；缺件扫描同样只认普通文件', async () => {
  const { gallery, dispose } = await makeEnv()
  try {
    const linked = await seedAsset(gallery)
    const directory = await seedAsset(gallery)
    // 缩略图替换为符号链接（指向原图）与目录：都不是可安全提供的普通文件。
    await rm(gallery.layout.thumbPath(linked.assetId, 'png'))
    await symlink(gallery.layout.originalPath(linked.assetId, 'png'), gallery.layout.thumbPath(linked.assetId, 'png'))
    await rm(gallery.layout.thumbPath(directory.assetId, 'png'))
    await mkdir(gallery.layout.thumbPath(directory.assetId, 'png'))

    const report = await gallery.recover()
    assert.deepEqual(
      [...report.missingThumbs].sort(),
      [linked.assetId, directory.assetId].sort(),
      'a symlink or directory in the thumb slot is not a present file',
    )
    assert.deepEqual(report.missingOriginals, [])

    await assertCode(gallery.openRead(directory.assetId, 'thumb'), 'CREATIVE_ASSET_FILE_MISSING')
    // 原图变体不受缩略图缺件影响。
    const originalLease = await gallery.openRead(linked.assetId, 'original')
    await originalLease.close()
  } finally {
    await dispose()
  }
})

test('缺件：缩略图缺失不冒充原图；原图缺失读取明确报缺件，缩略图变体不受影响', async () => {
  const { gallery, dispose } = await makeEnv()
  try {
    const { assetId } = await seedAsset(gallery)
    // 缩略图缺失：thumb 变体报缺件，original 变体不受影响。
    await rm(gallery.layout.thumbPath(assetId, 'png'))
    const thumbMissing = await assertCode(gallery.openRead(assetId, 'thumb'), 'CREATIVE_ASSET_FILE_MISSING')
    assert.equal((thumbMissing as { details?: { variant?: string } }).details?.variant, 'thumb')
    const originalLease = await gallery.openRead(assetId, 'original')
    await originalLease.close()
    await writeFile(gallery.layout.thumbPath(assetId, 'png'), Buffer.from(`thumb-${assetId}`, 'utf8'), { mode: 0o600 })

    // 原图缺失：original/download 报缺件（不可拿缩略图冒充），thumb 变体仍可读。
    await rm(gallery.layout.originalPath(assetId, 'png'))
    const originalMissing = await assertCode(gallery.openRead(assetId, 'original'), 'CREATIVE_ASSET_FILE_MISSING')
    assert.equal((originalMissing as { details?: { variant?: string } }).details?.variant, 'original')
    const downloadMissing = await assertCode(gallery.openRead(assetId, 'download'), 'CREATIVE_ASSET_FILE_MISSING')
    assert.equal((downloadMissing as { details?: { variant?: string } }).details?.variant, 'download')
    const thumbLease = await gallery.openRead(assetId, 'thumb')
    await thumbLease.close()
  } finally {
    await dispose()
  }
})

test('删除与租约协调：句柄未关删除挂起且文件不动；关闭后删除完成；删除中拒绝新读', async () => {
  const { gallery, dispose } = await makeEnv()
  try {
    const { assetId } = await seedAsset(gallery)
    const lease = await gallery.openRead(assetId, 'original')
    const deleting = gallery.deleteAsset(assetId, { confirm: true })
    assert.equal(
      await Promise.race([deleting.then(() => 'done' as const), delay(60).then(() => 'pending' as const)]),
      'pending',
      'the delete waits for open read leases outside the root queue',
    )
    assert.equal(await readFile(gallery.layout.originalPath(assetId, 'png'), 'utf8'), `original-${assetId}`)
    await assertCode(gallery.openRead(assetId, 'thumb'), 'CREATIVE_DELETE_PENDING')

    await lease.close()
    await deleting
    await assertCode(readFile(gallery.layout.originalPath(assetId, 'png')), 'ENOENT')
    await assertCode(gallery.openRead(assetId, 'thumb'), 'CREATIVE_ASSET_NOT_FOUND')
  } finally {
    await dispose()
  }
})

test('删除以真实句柄释放为排空依据：close 已请求但未 settle 时删除挂起且文件不动', async () => {
  const { gallery, dispose } = await makeEnv()
  try {
    const { assetId } = await seedAsset(gallery)
    const lease = await gallery.openRead(assetId, 'original')
    const gate = gateLeaseClose(lease)
    const closing = lease.close()
    // 投影守卫：close 与删除在放行后同批落定，而断言的消费顺序有先后——
    // 处理必须在创建时就挂上，拒绝不悬空；失败投影仍由其自身断言核实。
    closing.catch(() => undefined)
    const deleting = gallery.deleteAsset(assetId, { confirm: true })
    assert.equal(
      await Promise.race([deleting.then(() => 'done' as const), delay(120).then(() => 'pending' as const)]),
      'pending',
      'the delete waits until the lease handle is actually released, not merely asked to close',
    )
    assert.equal(await readFile(gallery.layout.originalPath(assetId, 'png'), 'utf8'), `original-${assetId}`)

    gate.release()
    await Promise.all([closing, deleting])
    await assertCode(readFile(gallery.layout.originalPath(assetId, 'png')), 'ENOENT')
  } finally {
    await dispose()
  }
})

test('租约释放失败不静默：close 投影失败；删除等待期间失败的释放阻断删除且保留可重试状态', async () => {
  const { gallery, dispose } = await makeEnv()
  // 替身吞掉的释放由真实 close 在收尾归还；缺省值兜底覆盖替身就位前的早期失败。
  let failedRealClose: () => Promise<void> = () => Promise.resolve()
  let leaseRealClose: () => Promise<void> = () => Promise.resolve()
  try {
    const { assetId } = await seedAsset(gallery)
    // 直接失败的释放：close 与幂等 close 都投影失败，不冒充成功。
    // 替身让租约释放失败，真实 fd 仍在——留真实 close 在收尾时显式归还，避免 GC 终结报泄漏。
    const failed = await gallery.openRead(assetId, 'original')
    failedRealClose = failed.handle.close.bind(failed.handle)
    failed.handle.close = (): Promise<void> => {
      return Promise.reject(Object.assign(new Error('synthetic handle close failure'), { code: 'EBADF' }))
    }
    const closeFailure = await assertCode(failed.close(), 'CREATIVE_STORE_IO')
    assert.equal((closeFailure as { details?: { ioCode?: string } }).details?.ioCode, 'EBADF')
    // 幂等 close 复现同一失败，不冒充成功。
    await assertCode(failed.close(), 'CREATIVE_STORE_IO')

    // 在途释放失败：删除挂到释放尝试终结，失败后改走可重试删除失败，文件不动。
    const lease = await gallery.openRead(assetId, 'original')
    leaseRealClose = lease.handle.close.bind(lease.handle)
    let releaseHandle!: () => void
    const gate = new Promise<void>((resolve) => { releaseHandle = resolve })
    lease.handle.close = (): Promise<void> => gate.then(() => {
      return Promise.reject(Object.assign(new Error('delayed handle close failure'), { code: 'EBADF' }))
    })
    const closing = lease.close()
    // 投影守卫：close 与删除在放行后同批落定，而断言的消费顺序有先后——
    // 处理必须在创建时就挂上，拒绝不悬空；失败投影仍由其自身断言核实。
    closing.catch(() => undefined)
    const deleting = gallery.deleteAsset(assetId, { confirm: true })
    // 观察窗守卫：deleting 最终以删除失败拒绝，race 结算后的遗弃臂不得成为无人消费的 rejection。
    const deletingObserved = deleting.catch(() => undefined)
    assert.equal(
      await Promise.race([deletingObserved.then(() => 'done' as const), delay(120).then(() => 'pending' as const)]),
      'pending',
      'the delete waits for the in-flight release attempt to finish',
    )
    releaseHandle()
    const deleteFailure = await assertCode(deleting, 'CREATIVE_DELETE_FAILED')
    assert.equal((deleteFailure as { details?: { ioCode?: string } }).details?.ioCode, 'EBADF')
    assert.equal(await readFile(gallery.layout.originalPath(assetId, 'png'), 'utf8'), `original-${assetId}`)
    const snapshot = gallery.store.readIndex()
    assert.equal(snapshot.runs[0]?.slots[0]?.save, 'deleting')
    assert.equal(snapshot.pendingDeletes.length, 1, 'the failed release keeps a retryable delete intent')
    await assertCode(closing, 'CREATIVE_STORE_IO')

    // 释放尝试已终结（句柄失效）：重试删除按正常排空收敛，意图清除。
    const retry = await gallery.deleteAsset(assetId, { confirm: true })
    assert.equal(retry.deleted, true)
    assert.equal(gallery.store.readIndex().pendingDeletes.length, 0)
  } finally {
    // 替身吞掉的两次释放由真实 close 收尾归还；fd 已在删除收敛中失效时报 EBADF 按已终结处理。
    await failedRealClose().catch((_alreadyReleased: unknown) => undefined)
    await leaseRealClose().catch((_alreadyReleased: unknown) => undefined)
    await dispose()
  }
})

test('dispose：有界等待活跃租约，超时强制关闭并释放锁；关闭后一切操作拒绝', async () => {
  const { gallery, dir, dispose } = await makeEnv('employee-001', { closeTimeoutMs: 20 })
  let reopened: CreativeGallery | undefined
  try {
    const { assetId } = await seedAsset(gallery)
    const lease = await gallery.openRead(assetId, 'thumb')
    const started = Date.now()
    await gallery.dispose()
    assert.ok(Date.now() - started >= 15, 'dispose waited the injected close budget')
    await lease.close()
    await assertCode(lease.handle.readFile(), 'EBADF')

    throwsCode(() => gallery.list({}), 'CREATIVE_GALLERY_CLOSED')
    throwsCode(() => gallery.assetDetail(assetId), 'CREATIVE_GALLERY_CLOSED')
    await assertCode(gallery.setFavorite(assetId, true), 'CREATIVE_GALLERY_CLOSED')
    await assertCode(gallery.deleteAsset(assetId, { confirm: true }), 'CREATIVE_GALLERY_CLOSED')
    await assertCode(gallery.openRead(assetId, 'thumb'), 'CREATIVE_GALLERY_CLOSED')
    await assertCode(gallery.resumePendingDeletes(), 'CREATIVE_GALLERY_CLOSED')
    await assertCode(gallery.recover(), 'CREATIVE_GALLERY_CLOSED')
    await assertCode(gallery.repairThumbs(), 'CREATIVE_GALLERY_CLOSED')

    // 锁已释放：同根可重开且索引完好。
    reopened = await openCreativeGallery(dir, 'employee-001')
    assert.equal(reopened.store.readIndex().assets.length, 1)
  } finally {
    await reopened?.dispose()
    await dispose()
  }
})

test('dispose 以真实句柄释放排空：释放请求未 settle 前不完成也不提前强制关闭；关闭开始后的新读取一律拒绝', async () => {
  const { gallery, dispose } = await makeEnv()
  try {
    const { assetId } = await seedAsset(gallery)
    const lease = await gallery.openRead(assetId, 'original')
    const gate = gateLeaseClose(lease)
    const closingLease = lease.close()
    const closing = gallery.dispose()
    assert.equal(
      await Promise.race([closing.then(() => 'done' as const), delay(120).then(() => 'pending' as const)]),
      'pending',
      'dispose waits for the actual handle release before draining',
    )
    // 关闭已开始：迟到的读取不得交出新租约。
    await assertCode(gallery.openRead(assetId, 'thumb'), 'CREATIVE_GALLERY_CLOSED')

    gate.release()
    await Promise.all([closingLease, closing])
    // dispose 在预算内以真实释放排空（未走强制关闭）：句柄已不可读。
    await assertCode(lease.handle.readFile(), 'EBADF')
  } finally {
    await dispose()
  }
})

test('dispose 预算定时器收尾必清理：受控时钟加台账核实无残留排程', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const ledger = installTimerLedger()
  try {
    const { gallery, dispose } = await makeEnv()
    try {
      const { assetId } = await seedAsset(gallery)
      void assetId
      // 无活跃租约：排空即返，预算定时器必须在触发前被取消。
      await gallery.dispose()
      assert.equal(ledger.liveCount(), 0, 'dispose leaves no pending close-budget timer behind')
    } finally {
      await dispose()
    }
  } finally {
    ledger.restore()
  }
})

test('重启续删：begin 后中断（未删文件），重开先续删，另一作品不受影响', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'creative-gallery-'))
  let gallery: CreativeGallery | undefined
  try {
    gallery = await openCreativeGallery(dir, 'employee-001', { now: () => '2026-12-16T10:00:00.000Z' })
    const a = await seedAsset(gallery)
    const b = await seedAsset(gallery)
    await gallery.store.beginDelete(a.assetId)
    // 模拟崩溃重启：意图已持久化，文件仍在。
    await gallery.dispose()
    assert.equal(await readFile(gallery.layout.originalPath(a.assetId, 'png'), 'utf8'), `original-${a.assetId}`)

    gallery = await openCreativeGallery(dir, 'employee-001', { now: () => '2026-12-16T10:00:00.000Z' })
    assert.equal(gallery.store.readIndex().pendingDeletes.length, 1)
    const report = await gallery.resumePendingDeletes()
    assert.deepEqual(report.completed, [a.assetId])
    assert.equal(report.failed.length, 0)
    await assertCode(readFile(gallery.layout.originalPath(a.assetId, 'png')), 'ENOENT')
    await assertCode(readFile(gallery.layout.thumbPath(a.assetId, 'png')), 'ENOENT')
    assert.equal(await readFile(gallery.layout.originalPath(b.assetId, 'png'), 'utf8'), `original-${b.assetId}`)
    const snapshot = gallery.store.readIndex()
    assert.equal(snapshot.pendingDeletes.length, 0)
    assert.equal(snapshot.assets.length, 1)
    assert.equal(snapshot.assets[0]?.assetId, b.assetId)

    const second = await gallery.resumePendingDeletes()
    assert.deepEqual([second.completed, second.failed], [[], []])
  } finally {
    await gallery?.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('续删容忍部分失败：先完成的删除报告 completed，无法删除的保留在 failed 且状态可重试', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'creative-gallery-'))
  let gallery: CreativeGallery | undefined
  try {
    gallery = await openCreativeGallery(dir, 'employee-001', { now: () => '2026-12-16T10:00:00.000Z' })
    const a = await seedAsset(gallery)
    const b = await seedAsset(gallery)
    await gallery.store.beginDelete(a.assetId)
    await gallery.store.beginDelete(b.assetId)
    await gallery.dispose()

    gallery = await openCreativeGallery(dir, 'employee-001', { now: () => '2026-12-16T10:00:00.000Z' })
    await chmod(gallery.layout.thumbsDir, 0o500)
    let report
    try {
      report = await gallery.resumePendingDeletes()
    } finally {
      await chmod(gallery.layout.thumbsDir, 0o700)
    }
    assert.deepEqual(report.completed, [], 'both deletes fail while thumbs dir is read-only')
    assert.deepEqual(report.failed.map((entry) => entry.assetId).sort(), [a.assetId, b.assetId].sort())
    assert.equal(gallery.store.readIndex().pendingDeletes.length, 2)

    const retry = await gallery.resumePendingDeletes()
    assert.deepEqual(retry.failed, [])
    assert.equal(retry.completed.length, 2)
    assert.equal(gallery.store.readIndex().pendingDeletes.length, 0)
  } finally {
    await gallery?.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('缺件恢复：recover 报告原图与缩略图缺失；注入重建缝补缩略图且不碰原图', async () => {
  const { gallery, dispose } = await makeEnv('employee-001', {
    rebuildThumb: async (assetId, ext) => {
      // 合成重建：以原图字节复制出缩略图（真实文件操作，不做解码）。
      const bytes = await readFile(gallery.layout.originalPath(assetId, ext))
      await writeFile(gallery.layout.thumbPath(assetId, ext), bytes, { mode: 0o600 })
    },
  })
  try {
    const { assetId } = await seedAsset(gallery)
    const intact = await gallery.recover()
    assert.deepEqual([intact.missingOriginals, intact.missingThumbs, intact.storeReport.pendingDeletes], [[], [], []])

    // 缩略图缺失、原图在场：报告缺件，注入缝以原图补齐缩略图。
    await rm(gallery.layout.thumbPath(assetId, 'png'))
    const report = await gallery.recover()
    assert.deepEqual(report.missingThumbs, [assetId])
    assert.deepEqual(report.missingOriginals, [])
    const repaired = await gallery.repairThumbs()
    assert.deepEqual(repaired.repaired, [assetId])
    assert.equal(repaired.failed.length, 0)
    const healed = await gallery.recover()
    assert.deepEqual([healed.missingOriginals, healed.missingThumbs], [[], []])
    const lease = await gallery.openRead(assetId, 'thumb')
    await lease.close()

    // 原图缺失：恢复报告缺件且不在修复范围（重建缝不因它被调用）。
    await rm(gallery.layout.originalPath(assetId, 'png'))
    const broken = await gallery.recover()
    assert.deepEqual(broken.missingOriginals, [assetId])
    assert.deepEqual(broken.missingThumbs, [])
    const untouched = await gallery.repairThumbs()
    assert.deepEqual([untouched.repaired, untouched.failed], [[], []])
    assert.equal(await readFile(gallery.layout.thumbPath(assetId, 'png'), 'utf8'), `original-${assetId}`, 'the rebuild seam never touches originals')
  } finally {
    await dispose()
  }
})

test('重建缝失败保留可重试缺失状态；未注入重建缝时 repairThumbs 明确拒绝', async () => {
  const { gallery, dispose } = await makeEnv('employee-001', {
    rebuildThumb: async () => {
      throw new Error('decoder unavailable')
    },
  })
  try {
    const { assetId } = await seedAsset(gallery)
    await rm(gallery.layout.thumbPath(assetId, 'png'))
    const report = await gallery.repairThumbs()
    assert.deepEqual(report.repaired, [])
    assert.deepEqual(report.failed.map((entry) => entry.assetId), [assetId])
    assert.deepEqual((await gallery.recover()).missingThumbs, [assetId], 'a failed rebuild stays retryable')
  } finally {
    await dispose()
  }

  const bare = await makeEnv()
  try {
    const { assetId } = await seedAsset(bare.gallery)
    await assertCode(bare.gallery.repairThumbs(), 'CREATIVE_GALLERY_INVALID')
    void assetId
  } finally {
    await bare.dispose()
  }
})

test('复核缝：读、收藏、删除在操作前经过注入复核；复核拒绝则零副作用', async () => {
  const seen: Array<{ operation: 'read' | 'favorite' | 'delete'; assetId: AssetId }> = []
  const { gallery, dispose } = await makeEnv('employee-001', {
    review: async (operation, assetId) => {
      seen.push({ operation, assetId })
      throw new CreativeGalleryError('CREATIVE_GALLERY_INVALID', 'review rejected the operation')
    },
  })
  try {
    const { assetId } = await seedAsset(gallery)
    await assertCode(gallery.deleteAsset(assetId, { confirm: true }), 'CREATIVE_GALLERY_INVALID')
    await assertCode(gallery.setFavorite(assetId, true), 'CREATIVE_GALLERY_INVALID')
    await assertCode(gallery.openRead(assetId, 'thumb'), 'CREATIVE_GALLERY_INVALID')
    assert.deepEqual(seen, [
      { operation: 'delete', assetId },
      { operation: 'favorite', assetId },
      { operation: 'read', assetId },
    ])
    // 零副作用：文件在、收藏未写、无删除意图。
    assert.equal(await readFile(gallery.layout.originalPath(assetId, 'png'), 'utf8'), `original-${assetId}`)
    assert.equal(gallery.assetDetail(assetId).favorite, false)
    assert.equal(gallery.store.readIndex().pendingDeletes.length, 0)
  } finally {
    await dispose()
  }
})

test('构造配置校验：页大小与关闭预算非法时打开即拒绝', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'creative-gallery-'))
  try {
    await assertCode(openCreativeGallery(dir, 'employee-001', { pageSize: { defaultPageSize: 0, maxPageSize: 60 } }), 'CREATIVE_GALLERY_INVALID')
    await assertCode(openCreativeGallery(dir, 'employee-001', { pageSize: { defaultPageSize: 24, maxPageSize: 12 } }), 'CREATIVE_GALLERY_INVALID')
    await assertCode(openCreativeGallery(dir, 'employee-001', { closeTimeoutMs: 0 }), 'CREATIVE_GALLERY_INVALID')
    await assertCode(openCreativeGallery(dir, ''), 'CREATIVE_STORE_INVALID')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('员工分区绑定：根由 employeeId 稳定派生、不同员工不同根；同一员工根双实例互斥', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'creative-gallery-'))
  let first: CreativeGallery | undefined
  try {
    first = await openCreativeGallery(dir, 'employee-001')
    assert.equal(first.layout.root.startsWith(join(dir, 'employees', 'emp-')), true)
    assert.notEqual(basename(first.layout.root), 'employee-001', 'the segment must be the derived hash, not the raw id')
    const second = await openCreativeGallery(dir, 'employee-002')
    try {
      assert.notEqual(second.layout.root, first.layout.root)
      await assertCode(openCreativeGallery(dir, 'employee-001'), 'CREATIVE_STORE_BUSY')
    } finally {
      await second.dispose()
    }
    await first.dispose()
    first = undefined
    const reopened = await openCreativeGallery(dir, 'employee-001')
    await reopened.dispose()
  } finally {
    await first?.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('未知作品在图库面不泄露存在性：详情、收藏、删除、读取一律 ASSET_NOT_FOUND', async () => {
  const { gallery, dispose } = await makeEnv()
  try {
    const ghost = ghostAssetId()
    throwsCode(() => gallery.assetDetail(ghost), 'CREATIVE_ASSET_NOT_FOUND')
    await assertCode(gallery.setFavorite(ghost, true), 'CREATIVE_ASSET_NOT_FOUND')
    await assertCode(gallery.deleteAsset(ghost, { confirm: true }), 'CREATIVE_ASSET_NOT_FOUND')
    await assertCode(gallery.openRead(ghost, 'thumb'), 'CREATIVE_ASSET_NOT_FOUND')
  } finally {
    await dispose()
  }
})
