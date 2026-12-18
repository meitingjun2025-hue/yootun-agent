/**
 * 员工代次生命周期测试（node --test）：同代打开合并与启动恢复单飞（恢复序列
 * 恰一次、文件恢复先于恢复读取）、启动恢复全链（删除续清、fetching 在场原件
 * 核验提交、缺件且过期槽标 expired、无编号 submitting 标结果不明、tracking/
 * paused 恢复读、确定未受理终态不查询、绝不重发创建）、settled 未保存槽重查
 * 续存与 fetching 缺件有效期内重取、失效同步停动作（在途创建取消、图库收尾
 * 释放锁、重开同根成功、迟到受理不落盘）、受理回调显式转发原票（自动跟踪启
 * 动、失效中止跟踪、迟到视图不合并）、换人（旧实例收尾、新员工独立根、原数
 * 据不闪现不误删）、旧打开不得覆盖新实例（恢复屏障中失效，旧返回 null 并收
 * 尾）、卸载有界关停（等待在途打开出口与收尾、此后拒绝新打开、无残留 timer、
 * 无逃逸拒绝）、打开失败上抛且打开位让出、抓取并发门（maxParallelFetches
 * 限制同生命周期跨批次并发下载、缺省为槽位上限、排队期间失效/卸载不可再开
 * 始、失败释放名额、跨代次共享名额且旧写被隔离）、恢复中途卸载不向注定丢弃
 * 的实例写恢复标记。
 * 全程真实临时员工根、内存连接器/下载/解码/缩略图替身、受控跟踪调度器与时
 * 钟，无网络无睡眠等待；仅用带截止时间的条件等待真实落盘与宏任务。
 * 运行：`node --test tests/creative-lifecycle.test.ts`
 */
import assert from 'node:assert/strict'
import { lstat, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { ToolCallOutcome } from '@yootun/dsh-workbench-mcp'
import type { AssetId, RemoteTaskId } from '../src/host/ids.ts'
import { newIntentId, parseRemoteTaskId } from '../src/host/ids.ts'
import { DEFAULT_MODEL_ID, resolveImageSpec, type CreativeRequestBudget } from '../src/host/catalog.ts'
import { CreativeStoreError } from '../src/host/errors.ts'
import { openCreativeGallery } from '../src/host/gallery.ts'
import { employeeRootLayout } from '../src/host/partition.ts'
import type { GalleryRun, RunSettings } from '../src/host/model.ts'
import type { CreativeMediaConnector } from '../src/host/media.ts'
import { IMAGE_CREATE_TOOL_NAME, MEDIA_GET_TOOL_NAME } from '../src/host/media.ts'
import type { CreativeFileDownloader, CreativeImageDecoder, CreativeThumbEncoder } from '../src/host/files.ts'
import type { ResolvedReferences } from '../src/host/references.ts'
import type { CreativeGalleryStore } from '../src/host/store.ts'
import type { SubmitIntentCommand } from '../src/host/runs.ts'
import { createCreativeLifecycle, CREATIVE_SUBMISSION_INTERRUPTED, type CreativeLifecycleDeps } from '../src/host/lifecycle.ts'
import type { CreativeAccessService, CreativeAccessTicket } from '../src/identity.ts'

/** 合法远端 ID（每 run 一个，避免视图 id 核对串扰）。 */
const REMOTE_C = parseRemoteTaskId('ark_image_single_00000000000000000000000000000001')
const REMOTE_D = parseRemoteTaskId('ark_image_single_00000000000000000000000000000002')
const REMOTE_E = parseRemoteTaskId('ark_image_single_00000000000000000000000000000003')
const REMOTE_A = parseRemoteTaskId('ark_image_single_00000000000000000000000000000004')
const REMOTE_B = parseRemoteTaskId('ark_image_single_00000000000000000000000000000005')

/** 受控时钟起点（毫秒）。 */
const NOW_MS = 1_000_000
/** 未来有效期（相对受控时钟未过期）。 */
const FRESH_EXPIRY = new Date(NOW_MS + 24 * 3600 * 1000).toISOString()
/** 已过期有效期。 */
const STALE_EXPIRY = new Date(NOW_MS - 1000).toISOString()
/** 预写原件字节（fakeDecoder 按真实文件大小报告，机械校验因此一致）。 */
const ORIGINAL_BYTES = Buffer.alloc(16, 0x42)
const THUMB_BYTES = Buffer.alloc(4, 0x11)
const DOWNLOAD_BYTES = Buffer.alloc(16, 0x77)
const FIXED_SHA = 'c'.repeat(64)
const DIGEST = 'a'.repeat(64)
/** commitAsset 元数据样例（与预写原件一致）。 */
const META = { mime: 'image/png' as const, width: 2, height: 2, bytes: ORIGINAL_BYTES.length, sha256: FIXED_SHA }
/** 合法请求设置。 */
const SETTINGS: RunSettings = {
  channel: 'ark',
  model: DEFAULT_MODEL_ID,
  ratio: null,
  resolution: '1K',
  outputFormat: 'png',
  background: 'auto',
  optimizeMode: 'standard',
}
const BUDGET: CreativeRequestBudget = { maxChannelJsonBytes: 1_000_000, maxMcpRequestBytes: 25_000_000, mcpOverheadBytes: 1024 }

/** 内存授权替身：默认已授权；换人换代、同步通知失效。 */
function fakeAccess(initialEmployee = 'employee-001'): {
  service: CreativeAccessService
  ticket(): CreativeAccessTicket
  bumpGeneration(): void
  switchEmployee(employeeId: string): void
  dispose(): void
  notifyInvalidate(): void
} {
  let authorized = true
  let employeeId = initialEmployee
  let generation = 1
  let disposed = false
  const listeners = new Set<() => void>()
  const ticketOf = (): CreativeAccessTicket | null => {
    if (disposed || !authorized) return null
    const employee = employeeId
    const gen = generation
    return {
      employeeId: employee,
      generation: gen,
      isCurrent: () => !disposed && authorized && employeeId === employee && generation === gen,
    }
  }
  return {
    service: {
      state: { getSnapshot: () => ({ phase: authorized ? 'authorized' : 'unauthorized', employeeId: authorized ? employeeId : null, reason: null, generation }), subscribe: () => () => {} },
      current: () => ticketOf(),
      refresh(): void {},
      async verify() { return ticketOf() },
      onInvalidate(listener) {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
      dispose() { disposed = true },
    },
    ticket() {
      const ticket = ticketOf()
      assert.ok(ticket !== null, 'the fake access is authorized')
      return ticket
    },
    bumpGeneration() { generation += 1 },
    switchEmployee(next: string) {
      employeeId = next
      generation += 1
    },
    dispose() { disposed = true },
    notifyInvalidate() { for (const listener of [...listeners]) listener() },
  }
}

/**
 * 内存连接器替身：记录调用与取消信号；响应先入队、无队时挂起。enqueue 在有
 * 挂起调用时按 FIFO 直接供答（放行已挂起的 get/create），否则入队供后续调用。
 * 事件写入共享 events 数组（`call:<工具名>`），与媒体替身的 decode/thumb/
 * download 同序，供「文件恢复先于恢复读取」的顺序断言。
 */
function fakeConnector(events: string[] = []): {
  face: CreativeMediaConnector
  calls: { readonly name: string; readonly args: unknown; readonly signal: AbortSignal | undefined }[]
  enqueue(step: () => ToolCallOutcome | Promise<ToolCallOutcome>): void
  createCalls(): number
  getCalls(): number
} {
  const calls: { name: string; args: unknown; signal: AbortSignal | undefined }[] = []
  const queue: Array<() => ToolCallOutcome | Promise<ToolCallOutcome>> = []
  const pendingResolvers: Array<(outcome: ToolCallOutcome) => void> = []
  return {
    face: {
      async callTool(_caller, _domain, name, args, signal) {
        calls.push({ name, args, signal })
        events.push(`call:${name}`)
        const step = queue.shift()
        if (step === undefined) {
          return new Promise<ToolCallOutcome>((resolve) => { pendingResolvers.push(resolve) })
        }
        return step()
      },
    },
    enqueue(step) {
      const pending = pendingResolvers.shift()
      if (pending !== undefined) {
        void Promise.resolve(step()).then((outcome) => { pending(outcome) })
        return
      }
      queue.push(step)
    },
    calls,
    createCalls: () => calls.filter((call) => call.name === IMAGE_CREATE_TOOL_NAME).length,
    getCalls: () => calls.filter((call) => call.name === MEDIA_GET_TOOL_NAME).length,
  }
}

/**
 * 内存媒体组件替身：下载写固定字节并记录、支持屏障挂起与失败注入（确定性竞
 * 态）、解码按真实文件大小报告并支持屏障挂起、缩略图写固定字节；events 按
 * 发生顺序记录，供顺序断言。下载计数与峰值供并发门断言。
 */
function fakeMedia(): {
  downloader: CreativeFileDownloader
  decoder: CreativeImageDecoder
  thumbEncoder: CreativeThumbEncoder
  downloads: { readonly url: string; readonly targetPath: string }[]
  events: string[]
  holdDecoder(): void
  releaseDecoder(): void
  holdDownload(): void
  releaseDownload(): void
  downloadCount(): number
  downloadPeak(): number
  failNextDownload(): void
} {
  const downloads: { url: string; targetPath: string }[] = []
  const events: string[] = []
  let hold = false
  const held: Array<() => void> = []
  let downloadHold = false
  const heldDownloads: Array<() => void> = []
  let downloadCalls = 0
  let downloadActive = 0
  let downloadPeakCount = 0
  let failNext = false
  return {
    downloader: {
      async download(request) {
        downloadCalls += 1
        events.push('download')
        downloadActive += 1
        downloadPeakCount = Math.max(downloadPeakCount, downloadActive)
        try {
          if (failNext) {
            failNext = false
            throw new Error('injected download failure')
          }
          if (downloadHold) await new Promise<void>((resolve) => { heldDownloads.push(resolve) })
          downloads.push({ url: request.url, targetPath: request.targetPath })
          await writeFile(request.targetPath, DOWNLOAD_BYTES)
          return { bytes: DOWNLOAD_BYTES.length }
        } finally {
          downloadActive -= 1
        }
      },
    },
    decoder: {
      async decode(input) {
        events.push('decode')
        if (hold) await new Promise<void>((resolve) => { held.push(resolve) })
        const info = await lstat(input.path)
        return { mime: 'image/png', width: 2, height: 2, bytes: info.size, sha256: FIXED_SHA }
      },
    },
    thumbEncoder: {
      async encode(request) {
        events.push('thumb')
        await writeFile(request.targetPath, THUMB_BYTES)
      },
    },
    downloads,
    events,
    holdDecoder() { hold = true },
    releaseDecoder() {
      hold = false
      for (const release of held.splice(0)) release()
    },
    holdDownload() { downloadHold = true },
    releaseDownload() {
      for (const release of heldDownloads.splice(0)) release()
    },
    downloadCount: () => downloadCalls,
    downloadPeak: () => downloadPeakCount,
    failNextDownload() { failNext = true },
  }
}

/** 受控调度器：记录排程与取消；pendingCount 供「无残留 timer」断言。 */
function fakeScheduler() {
  const entries: Array<{ ms: number; fn: () => void; cancelled: boolean }> = []
  return {
    schedule(ms: number, fn: () => void): () => void {
      const entry = { ms, fn, cancelled: false }
      entries.push(entry)
      return () => { entry.cancelled = true }
    },
    pendingCount(): number {
      return entries.filter((entry) => !entry.cancelled).length
    },
  }
}

/** 一轮事件循环。 */
function pump(): Promise<void> {
  return new Promise((resolve) => { setImmediate(resolve) })
}

/**
 * 轮询等待条件成立：快路径旋微任务，周期性让出一轮真实宏任务给 store 的真实
 * 落盘线程池；带截止时间，不按固定轮数断言。
 */
async function until(predicate: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 2_000
  for (let i = 0; ; i += 1) {
    if (predicate()) return
    if (Date.now() > deadline) throw new Error(`condition not met: ${what}`)
    if (i % 64 === 63) await new Promise<void>((resolve) => { setTimeout(resolve, 1) })
    else await pump()
  }
}

/**
 * 进程级 unhandledRejection 收集器：后台失败的回归证据——任何逃逸的拒绝都会
 * 让 assertNone 失败，默认的 throw 行为被收编为可断言信号。
 */
function rejectionWatcher(): { install(): void; assertNone(): void; stop(): void } {
  const rejections: unknown[] = []
  const onRejection = (reason: unknown): void => { rejections.push(reason) }
  return {
    install() { process.on('unhandledRejection', onRejection) },
    assertNone() { assert.deepEqual(rejections, [], 'no background failure may escape as an unhandled rejection') },
    stop() { process.off('unhandledRejection', onRejection) },
  }
}

/** 独占临时数据根。 */
async function makeStateDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'creative-lifecycle-'))
}

/** 生命周期组装依赖：真实临时根 + 注入替身 + 受控节奏（零抖动）。 */
function lifecycleDeps(
  stateDir: string,
  access: CreativeAccessService,
  connectorFace: CreativeMediaConnector,
  media: ReturnType<typeof fakeMedia>,
  scheduler: ReturnType<typeof fakeScheduler>,
): CreativeLifecycleDeps {
  return {
    access,
    stateDir,
    connector: connectorFace,
    requestBudget: BUDGET,
    fileBudget: { maxDownloadBytes: 1_000_000, maxDecodedPixels: 10_000_000, now: () => NOW_MS },
    downloader: media.downloader,
    decoder: media.decoder,
    thumbEncoder: media.thumbEncoder,
    tracker: {
      baseDelayMs: 10,
      maxDelayMs: 20,
      maxBackoffAttempts: 3,
      jitterRatio: 0,
      now: () => NOW_MS,
      schedule: scheduler.schedule,
      random: () => 0,
    },
  }
}

/** 用独立实例向一个员工根预写状态（结束后释放单写者锁）；透出预写产物。 */
async function seedRoot<T>(
  stateDir: string,
  employeeId: string,
  seed: (store: CreativeGalleryStore) => Promise<T>,
): Promise<T> {
  const gallery = await openCreativeGallery(stateDir, employeeId)
  try {
    return await seed(gallery.store)
  } finally {
    await gallery.dispose()
  }
}

/** 预写一个 submitting 意图（无编号）。 */
async function seedSubmitted(store: CreativeGalleryStore, prompt = 'harbor at dusk'): Promise<GalleryRun> {
  const registration = await store.registerRun({
    intentId: newIntentId(),
    intentDigest: DIGEST,
    prompt,
    settings: SETTINGS,
    requestedCount: 1,
    referenceCount: 0,
  })
  return registration.run
}

/** 预写一个已受理（tracking、有远端 ID、槽 pending）的 run。 */
async function seedTracked(store: CreativeGalleryStore, remoteId: RemoteTaskId): Promise<GalleryRun> {
  const run = await seedSubmitted(store)
  return store.updateRun(run.runId, (current) => ({ ...current, phase: 'tracking', remoteId }))
}

/** 预写一个远端已成功、本地未保存（settled、槽 succeeded + save none）的 run。 */
async function seedSettledUnsaved(store: CreativeGalleryStore, remoteId: RemoteTaskId): Promise<GalleryRun> {
  const run = await seedTracked(store, remoteId)
  return store.updateRun(run.runId, (current) => ({
    ...current,
    phase: 'settled',
    slots: current.slots.map((slot) => ({ ...slot, remote: 'succeeded' as const })),
  }))
}

/** 预写一个已保存作品并标 deleting（带删除意图），随后把 run 收成 settled。 */
async function seedDeletingAsset(store: CreativeGalleryStore, remoteId: RemoteTaskId): Promise<AssetId> {
  const run = await seedTracked(store, remoteId)
  const assetId = await store.reserveAsset(run.runId, 1)
  await writeFile(store.layout.originalPath(assetId, 'png'), ORIGINAL_BYTES)
  await writeFile(store.layout.thumbPath(assetId, 'png'), THUMB_BYTES)
  await store.commitAsset(assetId, META)
  await store.beginDelete(assetId)
  await store.updateRun(run.runId, (current) => ({ ...current, phase: 'settled' }))
  return assetId
}

/** 预写一个 fetching 槽（已登记 assetId）；`settled` 收尾以便锁定恢复读取名额。 */
async function seedFetchingSlot(
  store: CreativeGalleryStore,
  remoteId: RemoteTaskId,
  options: { readonly present?: boolean; readonly expiresAt?: string | null; readonly settled?: boolean } = {},
): Promise<AssetId> {
  const run = await seedTracked(store, remoteId)
  const assetId = await store.reserveAsset(run.runId, 1, { expiresAt: options.expiresAt ?? null })
  if (options.present === true) {
    await writeFile(store.layout.originalPath(assetId, 'png'), ORIGINAL_BYTES)
  }
  if (options.settled === true) {
    await store.updateRun(run.runId, (current) => ({
      ...current,
      phase: 'settled',
      slots: current.slots.map((slot) => ({ ...slot, remote: 'succeeded' as const })),
    }))
  }
  return assetId
}

/** 单图成功视图载荷（无 requestedCount 键；恰一个输出）。 */
function singleSucceededPayload(remoteId: RemoteTaskId, url: string): Record<string, unknown> {
  return {
    id: remoteId,
    channel: 'ark',
    kind: 'image',
    status: 'succeeded',
    channel_status: null,
    result: null,
    robotId: null,
    created_at: '2026-12-16T08:32:00.000Z',
    updated_at: '2026-12-16T08:33:00.000Z',
    outputs: [{ type: 'image', url, expires_at: FRESH_EXPIRY, size: null, width: 2, height: 2, format: 'png' }],
  }
}

/** 受理快照载荷（旧单图形态：无 requestedCount）。 */
function acceptancePayload(remoteId: RemoteTaskId): Record<string, unknown> {
  return { id: remoteId, channel: 'ark', kind: 'image', status: 'queued', idempotentReplay: false, created_at: '2026-12-16T08:32:00.000Z' }
}

/** 一次零参考的单张提交命令。 */
function submitCommand(prompt = 'misty harbor'): SubmitIntentCommand {
  const spec = resolveImageSpec({ model: DEFAULT_MODEL_ID, ratio: null, resolution: '1K' }, 0)
  const references: ResolvedReferences = { count: 0, digests: [], image: null, dataUriByteLengths: [], alphaFlags: [] }
  return { intentId: newIntentId(), prompt, spec, references, count: 1 }
}

test('同代打开合并：并发与顺序调用复用同一实例，启动恢复只执行一次', async () => {
  const stateDir = await makeStateDir()
  try {
    await seedRoot(stateDir, 'employee-001', async (store) => {
      await seedFetchingSlot(store, REMOTE_C, { present: true })
    })
    const access = fakeAccess()
    const media = fakeMedia()
    const connector = fakeConnector(media.events)
    const scheduler = fakeScheduler()
    const lifecycle = createCreativeLifecycle(lifecycleDeps(stateDir, access.service, connector.face, media, scheduler))

    // 同一代次的两个票据对象（同员工同代次）：并发打开合并为同一实例。
    const [first, second] = await Promise.all([lifecycle.openFor(access.ticket()), lifecycle.openFor(access.ticket())])
    assert.ok(first !== null && second !== null)
    assert.equal(first, second, 'concurrent opens of one generation merge into the same session')
    assert.equal(first.ticket.employeeId, 'employee-001')

    // 顺序调用（新票据对象、同代次）同样复用既有实例。
    const third = await lifecycle.openFor(access.ticket())
    assert.equal(third, first)

    // 启动恢复恰一次：在场原件只核验提交一次；文件恢复先于恢复读取。
    await until(() => connector.getCalls() === 1, 'recovery read issued exactly once')
    assert.equal(media.events.filter((event) => event === 'decode').length, 1, 'recovery decode runs once')
    assert.equal(media.downloads.length, 0, 'committed recovery never re-downloads')
    assert.deepEqual(media.events, ['decode', 'thumb', `call:${MEDIA_GET_TOOL_NAME}`], 'file recovery completes before the recovery read')

    // 槽位已被恢复提交为 saved；作品记录恰一条。
    const run = first.gallery.store.readIndex().runs.find((candidate) => candidate.remoteId === REMOTE_C)
    assert.ok(run !== undefined)
    assert.equal(run.slots[0]?.save, 'saved')
    assert.equal(first.gallery.store.readIndex().assets.length, 1)

    await lifecycle.dispose()
  } finally {
    await rm(stateDir, { recursive: true, force: true })
  }
})

test('启动恢复：续删、submitting 标结果不明、tracking/paused 恢复读、终态不查询、绝不重发创建', async () => {
  const stateDir = await makeStateDir()
  try {
    const deletedAssetId = await seedRoot(stateDir, 'employee-001', async (store) => {
      // a. 待续删：已保存作品登记删除后 Host 中断。
      const deleted = await seedDeletingAsset(store, REMOTE_C)
      // b. 进程中断的无编号提交意图。
      await seedSubmitted(store, 'interrupted intent')
      // c. tracking（槽 pending）。
      await seedTracked(store, REMOTE_D)
      // d. paused（查询异常暂缓）。
      const paused = await seedTracked(store, REMOTE_E)
      await store.updateRun(paused.runId, (current) => ({ ...current, phase: 'paused' }))
      // e. settled 且本地未保存（槽 succeeded + save none）。
      await seedSettledUnsaved(store, REMOTE_A)
      // f. 确定未受理的终态：不查询。
      const rejected = await seedSubmitted(store, 'rejected intent')
      await store.updateRun(rejected.runId, (current) => ({
        ...current,
        phase: 'rejected',
        slots: current.slots.map((slot) => ({ ...slot, errorCode: 'MEDIA_BUDGET_EXHAUSTED' })),
      }))
      // g. 结果不明的终态：不查询。
      const unknown = await seedSubmitted(store, 'unknown intent')
      await store.updateRun(unknown.runId, (current) => ({ ...current, phase: 'submissionUnknown' }))
      return deleted
    })
    const layout = employeeRootLayout(stateDir, 'employee-001')
    const access = fakeAccess()
    const media = fakeMedia()
    const connector = fakeConnector(media.events)
    const scheduler = fakeScheduler()
    const lifecycle = createCreativeLifecycle(lifecycleDeps(stateDir, access.service, connector.face, media, scheduler))
    const session = await lifecycle.openFor(access.ticket())
    assert.ok(session !== null)
    const store = session.gallery.store

    // a. 续删完成：作品、删除意图与磁盘文件都已清除；空历史 run 收敛移除。
    await until(() => store.readIndex().pendingDeletes.length === 0, 'pending delete resumed')
    assert.equal(store.readIndex().assets.length, 0)
    assert.equal(store.readIndex().runs.some((candidate) => candidate.remoteId === REMOTE_C), false, 'cleared run is pruned')
    await assert.rejects(
      lstat(layout.originalPath(deletedAssetId, 'png')),
      (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT',
      'resumed delete removed the original file',
    )
    await assert.rejects(
      lstat(layout.thumbPath(deletedAssetId, 'png')),
      (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT',
      'resumed delete removed the thumbnail file',
    )

    // b. submitting 标结果不明：保留核实码，绝不重发创建。
    const interrupted = store.readIndex().runs.find((candidate) => candidate.prompt === 'interrupted intent')
    assert.ok(interrupted !== undefined, 'interrupted submission is marked')
    assert.equal(interrupted.phase, 'submissionUnknown')
    assert.equal(interrupted.slots[0]?.errorCode, CREATIVE_SUBMISSION_INTERRUPTED)

    // f/g. 终态原样：rejected/submissionUnknown 不被恢复读取触碰。
    assert.ok(store.readIndex().runs.some((candidate) => candidate.phase === 'rejected' && candidate.prompt === 'rejected intent'))
    assert.ok(store.readIndex().runs.some((candidate) => candidate.phase === 'submissionUnknown' && candidate.prompt === 'unknown intent'))

    // c/d. 恢复读取恰好三批（tracking、paused、settled 未保存），paused 已回 tracking。
    await until(() => connector.getCalls() === 3, 'exactly three recovery reads')
    assert.equal(connector.createCalls(), 0, 'recovery never resubmits a create')
    assert.equal(store.readIndex().runs.find((candidate) => candidate.remoteId === REMOTE_E)?.phase, 'tracking', 'paused run resumed into tracking')
    // e. get 挂起未返回：槽保持未保存。
    assert.equal(store.readIndex().runs.find((candidate) => candidate.remoteId === REMOTE_A)?.slots[0]?.save, 'none')
    assert.equal(media.downloads.length, 0)

    await lifecycle.dispose()
  } finally {
    await rm(stateDir, { recursive: true, force: true })
  }
})

test('启动恢复：settled 未保存槽续存、fetching 缺件有效期内重取、缺件且过期槽不下载', async () => {
  const stateDir = await makeStateDir()
  try {
    await seedRoot(stateDir, 'employee-001', async (store) => {
      // A. 远端成功、本地未保存：恢复读取后保存。
      await seedSettledUnsaved(store, REMOTE_A)
      // B. 崩溃遗留 fetching、原件缺失、链接仍有效：重取同一产物。
      await seedFetchingSlot(store, REMOTE_B, { present: false, settled: true })
      // C. fetching、原件缺失且槽上有效期已过：文件恢复阶段标 expired，不下载。
      await seedFetchingSlot(store, REMOTE_C, { present: false, expiresAt: STALE_EXPIRY, settled: true })
    })
    const access = fakeAccess()
    const media = fakeMedia()
    const connector = fakeConnector(media.events)
    const scheduler = fakeScheduler()
    const lifecycle = createCreativeLifecycle(lifecycleDeps(stateDir, access.service, connector.face, media, scheduler))
    const session = await lifecycle.openFor(access.ticket())
    assert.ok(session !== null)
    const store = session.gallery.store

    // C 在文件恢复阶段收口：不占恢复读取名额，也不下载。
    await until(() => store.readIndex().runs.find((candidate) => candidate.remoteId === REMOTE_C)?.slots[0]?.save === 'expired', 'expired slot marked during file recovery')
    assert.equal(media.downloads.length, 0)

    // 恢复读取恰好两批（A、B）；放行视图驱动保存链。
    await until(() => connector.getCalls() === 2, 'two recovery reads')
    connector.enqueue(() => ({ structuredContent: singleSucceededPayload(REMOTE_A, 'https://example.invalid/a.png'), content: [] }))
    connector.enqueue(() => ({ structuredContent: singleSucceededPayload(REMOTE_B, 'https://example.invalid/b.png'), content: [] }))
    await until(() => store.readIndex().assets.length === 2, 'both slots saved')
    const runA = store.readIndex().runs.find((candidate) => candidate.remoteId === REMOTE_A)
    const runB = store.readIndex().runs.find((candidate) => candidate.remoteId === REMOTE_B)
    assert.equal(runA?.slots[0]?.save, 'saved')
    assert.equal(runB?.slots[0]?.save, 'saved')
    const assetA = runA?.slots[0]?.assetId
    const assetB = runB?.slots[0]?.assetId
    if (assetA === undefined || assetA === null || assetB === undefined || assetB === null) {
      assert.fail('both runs must hold a registered asset after the save chain')
    }
    assert.notEqual(assetA, assetB, 'each (runId,index) keeps its own asset')

    // 两次下载各自命中本批视图 URL（两槽保存并发完成，先后不定）；原件落盘可读。
    assert.deepEqual([...media.downloads.map((download) => download.url)].sort(), ['https://example.invalid/a.png', 'https://example.invalid/b.png'])
    const storedOriginal = await readFile(store.layout.originalPath(assetA, 'png'))
    assert.equal(storedOriginal.length, DOWNLOAD_BYTES.length)
    await readFile(store.layout.originalPath(assetB, 'png'))

    await lifecycle.dispose()
  } finally {
    await rm(stateDir, { recursive: true, force: true })
  }
})

test('失效同步停动作：在途创建取消、图库收尾释放锁、重开同根成功、迟到受理不落盘', async () => {
  const watcher = rejectionWatcher()
  watcher.install()
  const stateDir = await makeStateDir()
  try {
    const access = fakeAccess()
    const media = fakeMedia()
    const connector = fakeConnector(media.events)
    const scheduler = fakeScheduler()
    const lifecycle = createCreativeLifecycle(lifecycleDeps(stateDir, access.service, connector.face, media, scheduler))
    const session = await lifecycle.openFor(access.ticket())
    assert.ok(session !== null)

    // 在途创建：connector 空队列挂起，signal 由 lifecycle 组装链登记。
    const submitting = session.runService.submitIntent(submitCommand())
    await until(() => connector.createCalls() === 1, 'create in flight')
    const createSignal = connector.calls.find((call) => call.name === IMAGE_CREATE_TOOL_NAME)?.signal

    // 授权失效（换代）：同步取消在途创建并开始有界收尾。
    access.bumpGeneration()
    access.notifyInvalidate()
    assert.equal(createSignal?.aborted, true, 'in-flight create is aborted synchronously')
    assert.equal(scheduler.pendingCount(), 0, 'no tracker timers survive invalidation')

    // 重开同根：等待旧实例释放单写者锁后成功，绝不以 CREATIVE_STORE_BUSY 失败。
    const reopened = await lifecycle.openFor(access.ticket())
    assert.ok(reopened !== null, 'same root reopens after the previous generation released its lock')
    assert.notEqual(reopened, session)

    // 迟到受理放行：票据已失效，编号绝不落盘；磁盘遗留的无编号意图由重开实例
    // 的启动恢复标为结果不明。
    connector.enqueue(() => ({ structuredContent: acceptancePayload(REMOTE_B), content: [] }))
    const outcome = await submitting
    assert.equal(outcome.kind, 'access-lost')
    const stuck = reopened.gallery.store.readIndex().runs[0]
    assert.equal(stuck?.phase, 'submissionUnknown', 'recovery marked the interrupted intent')
    assert.equal(stuck?.remoteId, null, 'the late acceptance id never landed on disk')
    assert.equal(stuck?.slots[0]?.remote, 'pending', 'no slot advanced from the late acceptance')
    assert.equal(connector.getCalls(), 0, 'recovery of a numberless intent never issues a get')

    watcher.assertNone()
    watcher.stop()
    await lifecycle.dispose()
  } finally {
    await rm(stateDir, { recursive: true, force: true })
  }
})

test('受理回调显式转发原票：自动跟踪启动、失效中止跟踪、迟到视图不合并', async () => {
  const watcher = rejectionWatcher()
  watcher.install()
  const stateDir = await makeStateDir()
  try {
    const access = fakeAccess()
    const media = fakeMedia()
    const connector = fakeConnector(media.events)
    const scheduler = fakeScheduler()
    const lifecycle = createCreativeLifecycle(lifecycleDeps(stateDir, access.service, connector.face, media, scheduler))
    const session = await lifecycle.openFor(access.ticket())
    assert.ok(session !== null)

    // 受理后跟踪由 onAccepted 以受理票据启动（测试未手动 trackRun）。
    connector.enqueue(() => ({ structuredContent: acceptancePayload(REMOTE_B), content: [] }))
    const outcome = await session.runService.submitIntent(submitCommand())
    assert.equal(outcome.kind, 'accepted')
    await until(() => connector.getCalls() === 1, 'auto tracking get issued from the acceptance callback')
    const getSignal = connector.calls.find((call) => call.name === MEDIA_GET_TOOL_NAME)?.signal
    const runId = outcome.run.runId

    // 失效：在途 get 同步取消；tracker 清空定时器。
    access.bumpGeneration()
    access.notifyInvalidate()
    assert.equal(getSignal?.aborted, true, 'tracking get is aborted on invalidation')
    assert.equal(scheduler.pendingCount(), 0)

    // 迟到视图放行：跟踪已停止，本地槽不被合并。
    connector.enqueue(() => ({ structuredContent: singleSucceededPayload(REMOTE_B, 'https://example.invalid/late.png'), content: [] }))
    await pump()
    await pump()
    const run = session.gallery.store.readIndex().runs.find((candidate) => candidate.runId === runId)
    assert.equal(run?.slots[0]?.remote, 'pending', 'late view never merges after invalidation')
    assert.equal(media.downloads.length, 0)

    watcher.assertNone()
    watcher.stop()
    await lifecycle.dispose()
  } finally {
    await rm(stateDir, { recursive: true, force: true })
  }
})

test('换人：旧实例收尾、新员工打开独立根、原数据不闪现不误删', async () => {
  const stateDir = await makeStateDir()
  try {
    const keptAssetId = await seedRoot(stateDir, 'employee-001', async (store) => {
      const run = await seedTracked(store, REMOTE_C)
      const assetId = await store.reserveAsset(run.runId, 1)
      await writeFile(store.layout.originalPath(assetId, 'png'), ORIGINAL_BYTES)
      await writeFile(store.layout.thumbPath(assetId, 'png'), THUMB_BYTES)
      await store.commitAsset(assetId, META)
      await store.updateRun(run.runId, (current) => ({ ...current, phase: 'settled' }))
      return assetId
    })
    const layoutA = employeeRootLayout(stateDir, 'employee-001')
    const access = fakeAccess()
    const media = fakeMedia()
    const connector = fakeConnector(media.events)
    const scheduler = fakeScheduler()
    const lifecycle = createCreativeLifecycle(lifecycleDeps(stateDir, access.service, connector.face, media, scheduler))
    const sessionA = await lifecycle.openFor(access.ticket())
    assert.ok(sessionA !== null)
    assert.equal(sessionA.gallery.list().items.length, 1, 'employee A sees their own work')

    // 凭证切换到乙：旧实例同步停动作并收尾；乙打开独立子根。
    access.switchEmployee('employee-002')
    access.notifyInvalidate()
    const sessionB = await lifecycle.openFor(access.ticket())
    assert.ok(sessionB !== null)
    assert.equal(sessionB.ticket.employeeId, 'employee-002')
    assert.equal(sessionB.gallery.list().items.length, 0, "employee B never sees A's data")
    assert.notEqual(sessionB.gallery.layout.root, sessionA.gallery.layout.root)

    // 甲的磁盘作品原样保留；乙的索引从空开始（空索引不落盘，读内存快照）。
    assert.equal((await lstat(layoutA.originalPath(keptAssetId, 'png'))).isFile(), true, "employee A's original stays on disk")
    assert.deepEqual(sessionB.gallery.store.readIndex().runs, [], "employee B's index starts empty")
    assert.deepEqual(sessionB.gallery.store.readIndex().assets, [], "employee B's gallery starts empty")

    await lifecycle.dispose()
  } finally {
    await rm(stateDir, { recursive: true, force: true })
  }
})

test('旧打开不得覆盖新实例：恢复屏障中失效，旧打开返回 null 并收尾', async () => {
  const watcher = rejectionWatcher()
  watcher.install()
  const stateDir = await makeStateDir()
  try {
    await seedRoot(stateDir, 'employee-001', async (store) => {
      await seedFetchingSlot(store, REMOTE_C, { present: true })
      await seedSubmitted(store, 'stale intent')
    })
    const access = fakeAccess()
    const media = fakeMedia()
    const connector = fakeConnector(media.events)
    const scheduler = fakeScheduler()
    const lifecycle = createCreativeLifecycle(lifecycleDeps(stateDir, access.service, connector.face, media, scheduler))
    media.holdDecoder()

    // 旧代次打开挂在文件恢复的解码屏障上。
    const staleOpen = lifecycle.openFor(access.ticket())
    await until(() => media.events.includes('decode'), 'old open parked inside recovery')

    // 换人换代并放行屏障：旧打开在 await 后复核失效，收尾让位。
    access.switchEmployee('employee-002')
    access.notifyInvalidate()
    media.releaseDecoder()
    assert.equal(await staleOpen, null, 'the stale open resolves to null and never registers')

    // 新代次实例可用；旧员工根的单写者锁已随收尾释放。
    const session = await lifecycle.openFor(access.ticket())
    assert.ok(session !== null)
    assert.equal(session.ticket.employeeId, 'employee-002')
    const holder = await openCreativeGallery(stateDir, 'employee-001')
    // 失效让位后，旧根的无编号意图不被迟到的恢复链标记（恢复在复核点中止）。
    const staleIntent = holder.store.readIndex().runs.find((candidate) => candidate.prompt === 'stale intent')
    assert.equal(staleIntent?.phase, 'submitting', 'the stale open never marks interrupted submissions after losing the race')
    await holder.dispose()

    watcher.assertNone()
    watcher.stop()
    await lifecycle.dispose()
  } finally {
    await rm(stateDir, { recursive: true, force: true })
  }
})

test('卸载有界关停：等待在途打开出口与收尾，此后拒绝新打开，无残留 timer', async () => {
  const watcher = rejectionWatcher()
  watcher.install()
  const stateDir = await makeStateDir()
  try {
    await seedRoot(stateDir, 'employee-001', async (store) => {
      await seedFetchingSlot(store, REMOTE_C, { present: true })
    })
    const access = fakeAccess()
    const media = fakeMedia()
    const connector = fakeConnector(media.events)
    const scheduler = fakeScheduler()
    const lifecycle = createCreativeLifecycle(lifecycleDeps(stateDir, access.service, connector.face, media, scheduler))
    media.holdDecoder()

    // 在途打开挂在解码屏障上；卸载与之并发。
    const pendingOpen = lifecycle.openFor(access.ticket())
    await until(() => media.events.includes('decode'), 'open parked inside recovery')
    const closing = lifecycle.dispose()
    media.releaseDecoder()

    // 卸载等待在途打开出口（disposed → 收尾让位）与释放链落定。
    assert.equal(await pendingOpen, null)
    await closing

    // 锁已释放：同根可再次打开；此后 openFor 恒 null；重复 dispose 幂等。
    const holder = await openCreativeGallery(stateDir, 'employee-001')
    await holder.dispose()
    assert.equal(await lifecycle.openFor(access.ticket()), null)
    await lifecycle.dispose()
    assert.equal(scheduler.pendingCount(), 0)

    watcher.assertNone()
    watcher.stop()
  } finally {
    await rm(stateDir, { recursive: true, force: true })
  }
})

test('打开失败上抛且打开位让出：锁忙即 CREATIVE_STORE_BUSY，随后可换员工打开', async () => {
  const stateDir = await makeStateDir()
  try {
    // 外部持有者占用甲根：lifecycle 打开同一根必须显式失败。
    const holder = await openCreativeGallery(stateDir, 'employee-001')
    const access = fakeAccess()
    const media = fakeMedia()
    const connector = fakeConnector(media.events)
    const scheduler = fakeScheduler()
    const lifecycle = createCreativeLifecycle(lifecycleDeps(stateDir, access.service, connector.face, media, scheduler))

    await assert.rejects(
      lifecycle.openFor(access.ticket()),
      (error: unknown) => error instanceof CreativeStoreError && error.code === 'CREATIVE_STORE_BUSY',
    )

    // 打开位已让出：不残留打开状态，换员工的打开正常完成。
    access.switchEmployee('employee-002')
    const sessionB = await lifecycle.openFor(access.ticket())
    assert.ok(sessionB !== null)
    assert.equal(sessionB.gallery.list().items.length, 0)

    await holder.dispose()
    await lifecycle.dispose()
  } finally {
    await rm(stateDir, { recursive: true, force: true })
  }
})

test('抓取并发门：maxParallelFetches=1 时同生命周期跨批次下载严格串行', async () => {
  const stateDir = await makeStateDir()
  try {
    await seedRoot(stateDir, 'employee-001', async (store) => {
      await seedSettledUnsaved(store, REMOTE_A)
      await seedSettledUnsaved(store, REMOTE_B)
      await seedSettledUnsaved(store, REMOTE_C)
    })
    const access = fakeAccess()
    const media = fakeMedia()
    const connector = fakeConnector(media.events)
    const scheduler = fakeScheduler()
    media.holdDownload()
    const lifecycle = createCreativeLifecycle({ ...lifecycleDeps(stateDir, access.service, connector.face, media, scheduler), maxParallelFetches: 1 })
    const session = await lifecycle.openFor(access.ticket())
    assert.ok(session !== null)
    const store = session.gallery.store

    await until(() => connector.getCalls() === 3, 'three recovery reads')
    connector.enqueue(() => ({ structuredContent: singleSucceededPayload(REMOTE_A, 'https://example.invalid/a.png'), content: [] }))
    connector.enqueue(() => ({ structuredContent: singleSucceededPayload(REMOTE_B, 'https://example.invalid/b.png'), content: [] }))
    connector.enqueue(() => ({ structuredContent: singleSucceededPayload(REMOTE_C, 'https://example.invalid/c.png'), content: [] }))

    // 名额只有一个：第一个下载挂住后，其余批次全部排队，底层计数恒 1。
    await until(() => media.downloadCount() === 1, 'the first fetch started')
    for (let i = 0; i < 32; i += 1) await pump()
    assert.equal(media.downloadCount(), 1, 'queued fetches never start while the only slot is held')

    // 逐个放行：一次 release 只唤醒当前挂起者，下一个排队者拿到同一名额才开始。
    media.releaseDownload()
    await until(() => media.downloadCount() === 2, 'the second fetch starts after the slot frees')
    media.releaseDownload()
    await until(() => media.downloadCount() === 3, 'the third fetch starts after the slot frees')
    media.releaseDownload()

    await until(() => store.readIndex().assets.length === 3, 'all three slots saved')
    assert.equal(media.downloadPeak(), 1, 'the underlying download never exceeds the configured parallelism')

    await lifecycle.dispose()
  } finally {
    await rm(stateDir, { recursive: true, force: true })
  }
})

test('缺省抓取并发为槽位上限：未传 maxParallelFetches 时四个抓取并行', async () => {
  const stateDir = await makeStateDir()
  try {
    await seedRoot(stateDir, 'employee-001', async (store) => {
      await seedSettledUnsaved(store, REMOTE_A)
      await seedSettledUnsaved(store, REMOTE_B)
      await seedSettledUnsaved(store, REMOTE_C)
      await seedSettledUnsaved(store, REMOTE_D)
      await seedSettledUnsaved(store, REMOTE_E)
    })
    const access = fakeAccess()
    const media = fakeMedia()
    const connector = fakeConnector(media.events)
    const scheduler = fakeScheduler()
    media.holdDownload()
    const lifecycle = createCreativeLifecycle(lifecycleDeps(stateDir, access.service, connector.face, media, scheduler))
    const session = await lifecycle.openFor(access.ticket())
    assert.ok(session !== null)
    const store = session.gallery.store

    await until(() => connector.getCalls() === 5, 'five recovery reads')
    for (const [remote, name] of [[REMOTE_A, 'a'], [REMOTE_B, 'b'], [REMOTE_C, 'c'], [REMOTE_D, 'd'], [REMOTE_E, 'e']] as const) {
      connector.enqueue(() => ({ structuredContent: singleSucceededPayload(remote, `https://example.invalid/${name}.png`), content: [] }))
    }

    // 缺省名额等于单批槽位上限：四个下载并行，第五个排队。
    await until(() => media.downloadCount() === 4, 'four fetches started under the default budget')
    for (let i = 0; i < 32; i += 1) await pump()
    assert.equal(media.downloadCount(), 4, 'the fifth fetch stays queued at the default slot budget')

    media.releaseDownload()
    await until(() => media.downloadCount() === 5, 'the fifth fetch starts once a slot frees')
    media.releaseDownload()
    await until(() => store.readIndex().assets.length === 5, 'all five slots saved')
    assert.equal(media.downloadPeak(), 4, 'the default parallelism equals the slot maximum')

    await lifecycle.dispose()
  } finally {
    await rm(stateDir, { recursive: true, force: true })
  }
})

test('排队抓取在授权失效后不开始：迟到保存被隔离', async () => {
  const watcher = rejectionWatcher()
  watcher.install()
  const stateDir = await makeStateDir()
  try {
    await seedRoot(stateDir, 'employee-001', async (store) => {
      await seedSettledUnsaved(store, REMOTE_A)
      await seedSettledUnsaved(store, REMOTE_B)
    })
    const access = fakeAccess()
    const media = fakeMedia()
    const connector = fakeConnector(media.events)
    const scheduler = fakeScheduler()
    media.holdDownload()
    const lifecycle = createCreativeLifecycle({ ...lifecycleDeps(stateDir, access.service, connector.face, media, scheduler), maxParallelFetches: 1 })
    const session = await lifecycle.openFor(access.ticket())
    assert.ok(session !== null)
    const store = session.gallery.store

    await until(() => connector.getCalls() === 2, 'two recovery reads')
    connector.enqueue(() => ({ structuredContent: singleSucceededPayload(REMOTE_A, 'https://example.invalid/a.png'), content: [] }))
    connector.enqueue(() => ({ structuredContent: singleSucceededPayload(REMOTE_B, 'https://example.invalid/b.png'), content: [] }))
    await until(() => store.readIndex().runs.find((candidate) => candidate.remoteId === REMOTE_B)?.slots[0]?.save === 'fetching', 'the second slot is reserved')
    for (let i = 0; i < 32; i += 1) await pump()
    assert.equal(media.downloadCount(), 1, 'the second fetch is queued behind the held slot')

    // 授权失效：在途与排队的保存信号同步取消；放行后名额让出，排队者出队复核拒绝。
    access.bumpGeneration()
    access.notifyInvalidate()
    media.releaseDownload()
    for (let i = 0; i < 64; i += 1) await pump()
    assert.equal(media.downloadCount(), 1, 'the queued fetch never starts after invalidation')
    assert.equal(media.downloadPeak(), 1)
    assert.equal(store.readIndex().assets.length, 0, 'neither slot lands on the invalidated root')
    for (const run of store.readIndex().runs) {
      assert.equal(run.slots[0]?.save, 'fetching', 'superseded saves keep their slots for the next recovery')
    }

    watcher.assertNone()
    watcher.stop()
    await lifecycle.dispose()
  } finally {
    await rm(stateDir, { recursive: true, force: true })
  }
})

test('排队抓取在卸载后不开始：dispose 拒绝全部排队等待者', async () => {
  const watcher = rejectionWatcher()
  watcher.install()
  const stateDir = await makeStateDir()
  try {
    await seedRoot(stateDir, 'employee-001', async (store) => {
      await seedSettledUnsaved(store, REMOTE_A)
      await seedSettledUnsaved(store, REMOTE_B)
    })
    const access = fakeAccess()
    const media = fakeMedia()
    const connector = fakeConnector(media.events)
    const scheduler = fakeScheduler()
    media.holdDownload()
    const lifecycle = createCreativeLifecycle({ ...lifecycleDeps(stateDir, access.service, connector.face, media, scheduler), maxParallelFetches: 1 })
    const session = await lifecycle.openFor(access.ticket())
    assert.ok(session !== null)
    const store = session.gallery.store

    await until(() => connector.getCalls() === 2, 'two recovery reads')
    connector.enqueue(() => ({ structuredContent: singleSucceededPayload(REMOTE_A, 'https://example.invalid/a.png'), content: [] }))
    connector.enqueue(() => ({ structuredContent: singleSucceededPayload(REMOTE_B, 'https://example.invalid/b.png'), content: [] }))
    await until(() => store.readIndex().runs.find((candidate) => candidate.remoteId === REMOTE_B)?.slots[0]?.save === 'fetching', 'the second slot is reserved')
    for (let i = 0; i < 32; i += 1) await pump()
    assert.equal(media.downloadCount(), 1, 'the second fetch is queued behind the held slot')

    // 卸载同步拒绝排队者；放行在途下载后收尾落定，底层计数不再增长。
    const closing = lifecycle.dispose()
    media.releaseDownload()
    await closing
    for (let i = 0; i < 32; i += 1) await pump()
    assert.equal(media.downloadCount(), 1, 'the queued fetch never starts after dispose')
    assert.equal(media.downloadPeak(), 1)
    assert.equal(store.readIndex().assets.length, 0, 'no slot lands on the disposed root')

    watcher.assertNone()
    watcher.stop()
    const holder = await openCreativeGallery(stateDir, 'employee-001')
    await holder.dispose()
  } finally {
    await rm(stateDir, { recursive: true, force: true })
  }
})

test('跨代次共享名额：旧实例在途抓取占位时新实例排队，旧写被隔离新保存继续', async () => {
  const watcher = rejectionWatcher()
  watcher.install()
  const stateDir = await makeStateDir()
  try {
    await seedRoot(stateDir, 'employee-001', async (store) => {
      await seedSettledUnsaved(store, REMOTE_A)
    })
    await seedRoot(stateDir, 'employee-002', async (store) => {
      await seedSettledUnsaved(store, REMOTE_B)
    })
    const access = fakeAccess()
    const media = fakeMedia()
    const connector = fakeConnector(media.events)
    const scheduler = fakeScheduler()
    media.holdDownload()
    const lifecycle = createCreativeLifecycle({ ...lifecycleDeps(stateDir, access.service, connector.face, media, scheduler), maxParallelFetches: 1 })
    const sessionA = await lifecycle.openFor(access.ticket())
    assert.ok(sessionA !== null)

    await until(() => connector.getCalls() === 1, 'the old generation recovery read')
    connector.enqueue(() => ({ structuredContent: singleSucceededPayload(REMOTE_A, 'https://example.invalid/a.png'), content: [] }))
    await until(() => sessionA.gallery.store.readIndex().runs.find((candidate) => candidate.remoteId === REMOTE_A)?.slots[0]?.save === 'fetching', 'the old save is reserved')
    for (let i = 0; i < 32; i += 1) await pump()
    assert.equal(media.downloadCount(), 1, 'the old fetch holds the only slot')

    // 换人：旧实例收尾（其信号已取消但替身下载继续占名额），新实例打开同一名额池。
    access.switchEmployee('employee-002')
    access.notifyInvalidate()
    const sessionB = await lifecycle.openFor(access.ticket())
    assert.ok(sessionB !== null)
    assert.equal(sessionB.ticket.employeeId, 'employee-002')

    await until(() => connector.getCalls() === 2, 'the new generation recovery read')
    connector.enqueue(() => ({ structuredContent: singleSucceededPayload(REMOTE_B, 'https://example.invalid/b.png'), content: [] }))
    await until(() => sessionB.gallery.store.readIndex().runs.find((candidate) => candidate.remoteId === REMOTE_B)?.slots[0]?.save === 'fetching', 'the new save is reserved')
    for (let i = 0; i < 32; i += 1) await pump()
    assert.equal(media.downloadCount(), 1, 'the new fetch queues behind the superseded in-flight fetch')

    // 放行旧下载：名额让出，新保存随即开始并完成；旧保存按失效隔离，绝不落盘。
    media.releaseDownload()
    await until(() => media.downloadCount() === 2, 'the new fetch starts once the old slot frees')
    media.releaseDownload()
    await until(() => sessionB.gallery.store.readIndex().assets.length === 1, 'the new save completes')
    assert.equal(sessionB.gallery.store.readIndex().runs.find((candidate) => candidate.remoteId === REMOTE_B)?.slots[0]?.save, 'saved')
    assert.equal(media.downloadPeak(), 1, 'both generations share the same slot budget')

    const oldRoot = await openCreativeGallery(stateDir, 'employee-001')
    const oldSlot = oldRoot.store.readIndex().runs.find((candidate) => candidate.remoteId === REMOTE_A)?.slots[0]
    assert.equal(oldSlot?.save, 'fetching', 'the superseded save never lands on the old root')
    await oldRoot.dispose()

    watcher.assertNone()
    watcher.stop()
    await lifecycle.dispose()
  } finally {
    await rm(stateDir, { recursive: true, force: true })
  }
})

test('下载失败释放名额：排队者随后开始，失败按稳定码落槽', async () => {
  const stateDir = await makeStateDir()
  try {
    await seedRoot(stateDir, 'employee-001', async (store) => {
      await seedSettledUnsaved(store, REMOTE_A)
      await seedSettledUnsaved(store, REMOTE_B)
    })
    const access = fakeAccess()
    const media = fakeMedia()
    const connector = fakeConnector(media.events)
    const scheduler = fakeScheduler()
    media.failNextDownload()
    media.holdDownload()
    const lifecycle = createCreativeLifecycle({ ...lifecycleDeps(stateDir, access.service, connector.face, media, scheduler), maxParallelFetches: 1 })
    const session = await lifecycle.openFor(access.ticket())
    assert.ok(session !== null)
    const store = session.gallery.store

    await until(() => connector.getCalls() === 2, 'two recovery reads')
    connector.enqueue(() => ({ structuredContent: singleSucceededPayload(REMOTE_A, 'https://example.invalid/a.png'), content: [] }))
    connector.enqueue(() => ({ structuredContent: singleSucceededPayload(REMOTE_B, 'https://example.invalid/b.png'), content: [] }))

    // 第一个下载注入失败：名额在 finally 释放，排队者拿到同一名额开始并挂住。
    await until(() => media.downloadCount() === 2, 'the second fetch starts after the failed one released the slot')
    media.releaseDownload()
    await until(() => store.readIndex().assets.length === 1 && store.readIndex().runs.some((candidate) => candidate.slots[0]?.save === 'failed'), 'one slot saved, one failed')
    assert.equal(media.downloadPeak(), 1, 'the failed fetch released its slot before the next one started')

    const failed = store.readIndex().runs.flatMap((candidate) => candidate.slots).find((slot) => slot.save === 'failed')
    assert.equal(failed?.errorCode, 'CREATIVE_SAVE_DOWNLOAD_FAILED', 'the injected failure projects as a download failure')

    await lifecycle.dispose()
  } finally {
    await rm(stateDir, { recursive: true, force: true })
  }
})

test('恢复中途卸载不向注定丢弃的实例写恢复标记', async () => {
  const watcher = rejectionWatcher()
  watcher.install()
  const stateDir = await makeStateDir()
  try {
    await seedRoot(stateDir, 'employee-001', async (store) => {
      // 无编号 submitting 意图：恢复链后半段才会标记，卸载让位后必须保持原样。
      await seedSubmitted(store, 'interrupted during dispose')
      // 缺缩略图的已保存作品：恢复链前半段的缩略图重建挂着解码屏障。
      const run = await seedTracked(store, REMOTE_C)
      const assetId = await store.reserveAsset(run.runId, 1)
      await writeFile(store.layout.originalPath(assetId, 'png'), ORIGINAL_BYTES)
      await store.commitAsset(assetId, META)
    })
    const access = fakeAccess()
    const media = fakeMedia()
    const connector = fakeConnector(media.events)
    const scheduler = fakeScheduler()
    const lifecycle = createCreativeLifecycle(lifecycleDeps(stateDir, access.service, connector.face, media, scheduler))
    media.holdDecoder()

    // 打开挂在缩略图重建的解码屏障上（位于 submitting 标记之前）；卸载与之并发。
    const pendingOpen = lifecycle.openFor(access.ticket())
    await until(() => media.events.includes('decode'), 'recovery parked inside thumbnail repair')
    const closing = lifecycle.dispose()
    media.releaseDecoder()
    assert.equal(await pendingOpen, null, 'the superseded open resolves to null')
    await closing

    // 磁盘核对：submitting 保持未标记（恢复链在复核点中止），锁已随收尾释放。
    const reader = await openCreativeGallery(stateDir, 'employee-001')
    const stuck = reader.store.readIndex().runs.find((candidate) => candidate.prompt === 'interrupted during dispose')
    assert.equal(stuck?.phase, 'submitting', 'the dispose race never marks interrupted submissions')
    await reader.dispose()

    watcher.assertNone()
    watcher.stop()
  } finally {
    await rm(stateDir, { recursive: true, force: true })
  }
})
