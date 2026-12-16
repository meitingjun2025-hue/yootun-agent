/**
 * 单飞跟踪测试（node --test）：按 (代次, runId) 的 get 单飞与上轮 settle 后再
 * 排、成功槽立即逐槽保存且已保存/删除标记不被覆盖、作品键恒为 (runId,index)
 * 不随输出下标漂移（H07 主样例）、跨快照单调校验拒绝旧快照、有界退避抖动与
 * 退避预算耗尽进 paused、手动恢复重置预算、受理扩张与数量不符 run 的合并、
 * 重启恢复只读（settled 未保存槽重查续存、无 ID 不假造查询）、过期产物不下载、
 * dispose 与授权失效隔离迟到响应与迟到保存（discard 清理、不写盘）、无残留
 * timer、runs→tracker 全链集成；启动期授权绑定（首次 verify 屏障期间凭证切换
 * 换人/服务关闭一律拒绝且零查询零写入）、旧回调身份隔离（迟到响应不合并、
 * 不保存、不删除重建跟踪、不叠加排程）、retrySave 与启动重叠不叠加 get、
 * 真实 identity.ts 授权服务下凭证切换作废挂起复核与同一员工重新授权续查；
 * 跨代次排队写（滞留同根队列的 paused→tracking 与 paused 落盘在凭证切换/
 * 关闭后按排队内复核自我抑制为真 no-op，零查询零写入、revision 与磁盘原样）、
 * 保存管线抛错按稳定失败落槽、提交失败后的失败投影再失败与迟到槽位变化被
 * 遏制为在途原状且无 unhandledRejection。
 * 全程受控调度器与时钟、内存连接器/管线替身、真实临时 store，无网络无睡眠
 * 等待；真实授权服务的自动复核走真实宏任务定时器，仅用带截止时间的条件等待。
 * 运行：`node --test tests/creative-tracker.test.ts`
 */
import assert from 'node:assert/strict'
import { chmod, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { runInRootQueue } from '@yootun/dsh-workbench-host-kit'
import { WorkbenchMcpError, type ToolCallOutcome } from '@yootun/dsh-workbench-mcp'
import { CreativeStoreError } from '../src/host/errors.ts'
import type { AssetId, RemoteTaskId, RunId } from '../src/host/ids.ts'
import { newIntentId, parseRemoteTaskId, runIdFromIntentId } from '../src/host/ids.ts'
import type { RemoteTaskStatus } from '../src/host/projection.ts'
import type { RunPhase, RunSettings, RunSlot } from '../src/host/model.ts'
import { employeeRootLayout } from '../src/host/partition.ts'
import { openCreativeGalleryStore, type CreativeGalleryStore, type GalleryStoreOptions } from '../src/host/store.ts'
import type { CreativeMediaConnector } from '../src/host/media.ts'
import type { AssetMeta } from '../src/host/store.ts'
import type { CreativeSavePipeline, SavePipelineInput, SavePipelineOutcome } from '../src/host/tracker.ts'
import { createCreativeTracker } from '../src/host/tracker.ts'
import type { ConnectorInvalidation, CreativeAccessDeps, CreativeAccessService, CreativeAccessTicket } from '../src/identity.ts'
import { createCreativeAccessService } from '../src/identity.ts'
import { createCreativeRunService } from '../src/host/runs.ts'
import { resolveImageSpec } from '../src/host/catalog.ts'

/** 合法远端 ID。 */
const REMOTE_A = parseRemoteTaskId('ark_image_batch_00000000000000000000000000000001')
const REMOTE_SINGLE = parseRemoteTaskId('ark_image_single_0000000000000000000000000000000001')
/** 合法请求设置。 */
const SETTINGS: RunSettings = {
  channel: 'ark',
  model: 'doubao-seedream-5-5-261028',
  ratio: null,
  resolution: '1K',
  outputFormat: 'png',
  background: 'auto',
  optimizeMode: 'standard',
}
/** commitAsset 元数据样例（管线替身透传）。 */
const META: AssetMeta = { mime: 'image/png', width: 1024, height: 1024, bytes: 2048, sha256: 'f'.repeat(64) }
/** 受控时钟起点（毫秒）。 */
const NOW_MS = 1_000_000
/** 未来有效期（相对受控时钟未过期）。 */
const FRESH_EXPIRY = new Date(NOW_MS + 24 * 3600 * 1000).toISOString()
/** 已过期有效期。 */
const STALE_EXPIRY = new Date(NOW_MS - 1000).toISOString()

/** 内存连接器替身（与创建链同构：记录调用、按队列弹步响应、空队列挂起）。 */
interface RecordedCall {
  readonly name: string
  readonly args: unknown
  readonly signal: AbortSignal | undefined
}

function fakeConnector(): { face: CreativeMediaConnector; calls: RecordedCall[]; enqueue(step: () => Promise<ToolCallOutcome> | ToolCallOutcome): void } {
  const calls: RecordedCall[] = []
  const queue: Array<() => Promise<ToolCallOutcome> | ToolCallOutcome> = []
  return {
    face: {
      async callTool(_caller, _domain, name, args, signal) {
        calls.push({ name, args, signal })
        const step = queue.shift()
        if (step === undefined) return new Promise<ToolCallOutcome>(() => {})
        return step()
      },
    },
    calls,
    enqueue(step) { queue.push(step) },
  }
}

/** 内存授权替身：默认已授权；可注入 verify 屏障序列、递增代次、换人换代、通知失效。 */
function fakeAccess(initialEmployee = 'employee-001'): {
  service: CreativeAccessService
  deny(): void
  bumpGeneration(): void
  /** 凭证切换到另一员工：员工与代次同时变化（换人必换代）。 */
  switchEmployee(employeeId: string): void
  dispose(): void
  notifyInvalidate(): void
  /** 注入 verify 结果序列：返回 Promise 即屏障挂起；耗尽后回退即时票据。 */
  enqueueVerify(result: () => CreativeAccessTicket | null | Promise<CreativeAccessTicket | null>): void
  /** 累计 verify 调用次数（轮询轮次不得借启动屏障多打复核）。 */
  verifyCount(): number
} {
  let authorized = true
  let employeeId = initialEmployee
  let generation = 1
  let disposed = false
  let verified = 0
  const verifyQueue: Array<() => CreativeAccessTicket | null | Promise<CreativeAccessTicket | null>> = []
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
      async verify() {
        verified += 1
        if (disposed) return null
        const next = verifyQueue.shift()
        if (next === undefined) return ticketOf()
        return await next()
      },
      onInvalidate(listener) {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
      dispose() { disposed = true },
    },
    deny() { authorized = false },
    bumpGeneration() { generation += 1 },
    switchEmployee(next: string) {
      employeeId = next
      generation += 1
    },
    dispose() { disposed = true },
    notifyInvalidate() { for (const listener of [...listeners]) listener() },
    enqueueVerify(result) { verifyQueue.push(result) },
    verifyCount: () => verified,
  }
}

/** 真实授权服务的结构契约替身（identity.test.ts 同口径）：解析挂起入队、失效订阅登记。 */
function fakeAccessDeps(): {
  deps: CreativeAccessDeps
  pending: { readonly signal: AbortSignal; settle(employee: { readonly employeeId: string } | null): void; fail(error: unknown): void }[]
  fireInvalidate(reason?: ConnectorInvalidation): void
} {
  const pending: { signal: AbortSignal; settle(employee: { readonly employeeId: string } | null): void; fail(error: unknown): void }[] = []
  const invalidateListeners = new Set<(reason?: ConnectorInvalidation) => void>()
  return {
    deps: {
      resolve: (signal) => new Promise((resolve, reject) => {
        pending.push({ signal, settle: resolve, fail: reject })
      }),
      onConnectorInvalidate: (listener) => {
        invalidateListeners.add(listener)
        return () => { invalidateListeners.delete(listener) }
      },
    },
    pending,
    fireInvalidate: (reason) => { for (const listener of [...invalidateListeners]) listener(reason) },
  }
}

/** 放行微任务与一轮真实定时器，让真实授权服务的在途结算与 setTimeout(0) 复核走到稳定点。 */
function tick(): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, 0) }).then(() => new Promise<void>((resolve) => { setImmediate(resolve) }))
}

/** 轮询等待条件成立（真实宏任务定时器有抖动，不按固定轮数断言）。 */
async function waitFor(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 2_000
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`condition not met: ${what}`)
    await new Promise<void>((resolve) => { setTimeout(resolve, 1) })
  }
  await tick()
}

/** 保存管线替身：记录输入与 discard，按队列弹步响应，空队列挂起（可观察在途）。 */
function fakePipeline(): {
  pipeline: CreativeSavePipeline
  inputs: SavePipelineInput[]
  discarded: AssetId[]
  enqueue(step: (input: SavePipelineInput) => Promise<SavePipelineOutcome> | SavePipelineOutcome): void
  inFlight(): number
} {
  const inputs: SavePipelineInput[] = []
  const discarded: AssetId[] = []
  const queue: Array<(input: SavePipelineInput) => Promise<SavePipelineOutcome> | SavePipelineOutcome> = []
  let running = 0
  return {
    pipeline: {
      async fetchAndStore(input) {
        inputs.push(input)
        running += 1
        try {
          const step = queue.shift()
          if (step === undefined) return new Promise<SavePipelineOutcome>(() => {})
          return await step(input)
        } finally {
          running -= 1
        }
      },
      async discard(assetId) { discarded.push(assetId) },
    },
    inputs,
    discarded,
    enqueue(step) { queue.push(step) },
    inFlight: () => running,
  }
}

/** 受控调度器：记录排程与取消；advance 执行全部到期项（不重入新排程的到期项）。 */
function fakeScheduler() {
  const entries: Array<{ ms: number; fn: () => void; cancelled: boolean }> = []
  return {
    schedule(ms: number, fn: () => void): () => void {
      const entry = { ms, fn, cancelled: false }
      entries.push(entry)
      return () => { entry.cancelled = true }
    },
    entries,
    pendingCount(): number {
      return entries.filter((entry) => !entry.cancelled).length
    },
    delays(): number[] {
      return entries.filter((entry) => !entry.cancelled).map((entry) => entry.ms)
    },
    async advance(ms: number): Promise<void> {
      const due = entries.filter((entry) => !entry.cancelled && entry.ms <= ms)
      for (const entry of due) {
        entry.cancelled = true
        entry.fn()
      }
      await pump()
    },
  }
}

/** 一轮事件循环。 */
function pump(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

/**
 * 轮询等待条件成立：快路径旋微任务，周期性让出一轮真实宏任务给 store 的
 * 真实落盘线程池（共享高负载机器上紧旋微任务会饿到 IO）；带截止时间，
 * 不按固定轮数断言。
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

/** 七键输出视图载荷。 */
function outputView(url: string, expiresAt: string | null = FRESH_EXPIRY): Record<string, unknown> {
  return { type: 'image', url, expires_at: expiresAt, size: null, width: 1024, height: 1024, format: 'png' }
}

/**
 * 进程级 unhandledRejection 收集器：后台保存失败的回归证据——任何逃逸的拒绝
 * 都会让 assertNone 失败，默认的 throw 行为被收编为可断言信号。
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

const FAILURE_STATUSES: readonly RemoteTaskStatus[] = ['failed', 'cancelled', 'expired', 'unknown']

/** 合法批次投影载荷：items/计数/聚合状态自洽，outputs 按成功槽升序。 */
function batchPayload(remoteId: RemoteTaskId, statuses: readonly RemoteTaskStatus[], outputs: ReadonlyArray<Record<string, unknown>>): unknown {
  const items: Record<string, unknown>[] = []
  let outputIndex = 0
  let succeeded = 0
  let failed = 0
  let unknown = 0
  let hasActive = false
  let allQueued = true
  statuses.forEach((status, position) => {
    if (status === 'succeeded') {
      items.push({ index: position + 1, status, outputIndex })
      outputIndex += 1
      succeeded += 1
      allQueued = false
      return
    }
    if (FAILURE_STATUSES.includes(status)) {
      items.push({ index: position + 1, status, outputIndex: null, error: { code: `SLOT_${position + 1}_CODE`, message: 'slot failed', retryable: false } })
      if (status === 'unknown') unknown += 1
      else failed += 1
      allQueued = false
      return
    }
    items.push({ index: position + 1, status, outputIndex: null })
    hasActive = true
    allQueued = allQueued && status === 'queued'
  })
  const aggregate = allQueued ? 'queued' : hasActive ? 'running' : unknown > 0 ? 'unknown' : succeeded === statuses.length ? 'succeeded' : succeeded > 0 ? 'partial' : 'failed'
  return {
    id: remoteId,
    channel: 'ark',
    kind: 'image',
    status: aggregate,
    channel_status: null,
    result: null,
    robotId: null,
    created_at: '2026-12-16T08:32:00.000Z',
    updated_at: '2026-12-16T08:33:00.000Z',
    requestedCount: statuses.length,
    succeededCount: succeeded,
    failedCount: failed,
    unknownCount: unknown,
    items,
    outputs,
  }
}

/** 旧单图投影载荷（无 requestedCount 键）。 */
function singlePayload(remoteId: RemoteTaskId, status: RemoteTaskStatus, output?: Record<string, unknown>): unknown {
  return {
    id: remoteId,
    channel: 'ark',
    kind: 'image',
    status,
    created_at: '2026-12-16T08:32:00.000Z',
    updated_at: '2026-12-16T08:33:00.000Z',
    outputs: status === 'succeeded' ? [output] : [],
    ...(FAILURE_STATUSES.includes(status) ? { error: { code: 'SLOT_1_CODE', message: 'slot failed', retryable: false } } : {}),
  }
}

/** 构造一个槽位（索引不变量由 store 写入路径守卫）。 */
function slot(index: number, remote: RemoteTaskStatus | 'pending', overrides: Partial<RunSlot> = {}): RunSlot {
  return { index, remote, save: 'none', assetId: null, expiresAt: null, errorCode: null, ...overrides }
}

/** tracker 脚手架：真实临时 store + 替身连接器/授权/管线 + 受控调度与时钟。 */
interface TrackerHarness {
  readonly dir: string
  readonly store: CreativeGalleryStore
  readonly connector: ReturnType<typeof fakeConnector>
  readonly access: ReturnType<typeof fakeAccess>
  /** 实际接入 tracker 的授权服务：缺省是内置替身，可注入真实 identity.ts 产物。 */
  readonly accessService: CreativeAccessService
  readonly saver: ReturnType<typeof fakePipeline>
  readonly scheduler: ReturnType<typeof fakeScheduler>
  readonly tracker: ReturnType<typeof createCreativeTracker>
  /** 登记一个 run 并按需写入远端 ID、phase 与槽位（pending 起步合迁移表）。 */
  seedRun(options: { count: number; remoteId?: RemoteTaskId; phase?: RunPhase; slots?: readonly RunSlot[] }): Promise<RunId>
  cleanup(): Promise<void>
}

async function makeTrackerHarness(options: { accessService?: CreativeAccessService; wrapStore?: (store: CreativeGalleryStore) => CreativeGalleryStore } = {}): Promise<TrackerHarness> {
  const dir = await mkdtemp(join(tmpdir(), 'creative-tracker-'))
  const storeOptions: GalleryStoreOptions = { now: () => new Date(NOW_MS).toISOString() }
  const store = await openCreativeGalleryStore(employeeRootLayout(dir, 'employee-001'), storeOptions)
  const connector = fakeConnector()
  const access = fakeAccess('employee-001')
  const accessService = options.accessService ?? access.service
  const saver = fakePipeline()
  const scheduler = fakeScheduler()
  const tracker = createCreativeTracker(
    { store: options.wrapStore === undefined ? store : options.wrapStore(store), connector: connector.face, access: accessService, pipeline: saver.pipeline },
    {
      baseDelayMs: 100,
      maxDelayMs: 400,
      maxBackoffAttempts: 3,
      jitterRatio: 0,
      now: () => NOW_MS,
      schedule: scheduler.schedule,
    },
  )
  return {
    dir,
    store,
    connector,
    access,
    accessService,
    saver,
    scheduler,
    tracker,
    async seedRun(options) {
      const intentId = newIntentId()
      await store.registerRun({
        intentId,
        intentDigest: 'a'.repeat(64),
        prompt: '合成提示词',
        settings: { ...SETTINGS },
        requestedCount: options.count,
        referenceCount: 0,
      })
      const runId = runIdFromIntentId(intentId)
      const remoteId = options.remoteId
      if (remoteId !== undefined) {
        await store.updateRun(runId, (current) => ({
          ...current,
          phase: options.phase ?? 'tracking',
          remoteId,
          slots: options.slots ?? current.slots,
        }))
        return runId
      }
      if (options.phase !== undefined || options.slots !== undefined) {
        await store.updateRun(runId, (current) => ({
          ...current,
          ...(options.phase !== undefined ? { phase: options.phase } : {}),
          ...(options.slots !== undefined ? { slots: options.slots } : {}),
        }))
      }
      return runId
    },
    cleanup: async () => {
      tracker.dispose()
      access.dispose()
      accessService.dispose()
      await store.dispose()
      await rm(dir, { recursive: true, force: true })
    },
  }
}

test('基本轮询与单飞：get 按 (代次, runId) 单飞、上轮 settle 后再排、全槽终态后 settled 停轮询', async () => {
  const h = await makeTrackerHarness()
  try {
    const runId = await h.seedRun({ count: 1, remoteId: REMOTE_SINGLE })
    h.connector.enqueue(() => ({ structuredContent: singlePayload(REMOTE_SINGLE, 'queued'), content: null }))
    const start = await h.tracker.trackRun(runId)
    assert.equal(start.started, true)
    await until(() => h.connector.calls.length === 1, 'first get issued')
    assert.equal(h.scheduler.pendingCount(), 0, 'no timer while a get is in flight')
    await until(() => h.scheduler.pendingCount() === 1, 'next round scheduled after settle')
    // 单飞：跟踪中重复 trackRun/resume 不新增 get。
    assert.deepEqual(await h.tracker.trackRun(runId), { started: false, reason: 'already-tracked' })
    assert.equal(h.connector.calls.length, 1)

    h.connector.enqueue(() => ({ structuredContent: singlePayload(REMOTE_SINGLE, 'succeeded', outputView('https://example.invalid/a.png')), content: null }))
    h.saver.enqueue(() => ({ kind: 'saved', meta: { ...META } }))
    await h.scheduler.advance(1000)
    await until(() => h.connector.calls.length === 2, 'second get issued')
    await until(() => h.store.findRun(runId)?.phase === 'settled', 'run settled')
    await until(() => h.store.findRun(runId)?.slots[0]?.save === 'saved', 'the succeeded slot is saved')
    await until(() => h.scheduler.pendingCount() === 0, 'polling stopped after settle')
    const run = h.store.findRun(runId)
    const saved = run?.slots[0]
    assert.equal(saved?.save, 'saved')
    assert.notEqual(saved?.assetId, null)
    assert.equal(h.store.readIndex().assets.length, 1)
    assert.equal(h.saver.inputs[0]?.url, 'https://example.invalid/a.png')
  } finally {
    await h.cleanup()
  }
})

test('主样例逐槽保存（H07）：作品键恒为 (runId,index)，槽 3 不随输出下标漂移、不重复保存', async () => {
  const h = await makeTrackerHarness()
  try {
    const runId = await h.seedRun({ count: 4, remoteId: REMOTE_A })

    // 第一轮：槽 3 成功（输出下标 0），槽 4 明确拒绝，槽 1、2 活动中。
    h.connector.enqueue(() => ({ structuredContent: batchPayload(REMOTE_A, ['running', 'running', 'succeeded', 'failed'], [outputView('https://example.invalid/c.png')]), content: null }))
    h.saver.enqueue(() => ({ kind: 'saved', meta: { ...META, sha256: 'c'.repeat(64) } }))
    const start = await h.tracker.trackRun(runId)
    assert.equal(start.started, true)
    await until(() => h.connector.calls.length === 1, 'first get issued')
    await until(() => h.saver.inputs.length === 1 && h.saver.inFlight() === 0, 'slot 3 pipeline started and finished')
    const slot3AssetFirst = h.store.findRun(runId)?.slots[2]?.assetId
    assert.notEqual(slot3AssetFirst, null)
    await until(() => h.store.findRun(runId)?.slots[2]?.save === 'saved', 'slot 3 committed')
    await until(() => h.scheduler.pendingCount() === 1, 'still polling')

    // 第二轮：槽 1 成功；契约要求槽 3 的 outputIndex 从 0 变为 1（按槽位升序重排）。
    h.connector.enqueue(() => ({ structuredContent: batchPayload(REMOTE_A, ['succeeded', 'running', 'succeeded', 'failed'], [outputView('https://example.invalid/a.png'), outputView('https://example.invalid/c.png')]), content: null }))
    h.saver.enqueue(() => ({ kind: 'saved', meta: { ...META, sha256: 'a'.repeat(64) } }))
    await h.scheduler.advance(1000)
    await until(() => h.connector.calls.length === 2, 'second get issued')
    await until(() => h.saver.inputs.length === 2 && h.saver.inFlight() === 0, 'slot 1 pipeline started and finished')
    await until(() => h.store.findRun(runId)?.slots[0]?.save === 'saved', 'slot 1 committed')
    assert.equal(h.store.findRun(runId)?.slots[2]?.assetId, slot3AssetFirst, 'slot 3 keeps its own asset across outputIndex changes')

    // 第三轮：槽 2 成功；outputs 为 [A, B, C]，槽 3 的下标变为 2——仍不重保存。
    h.connector.enqueue(() => ({ structuredContent: batchPayload(REMOTE_A, ['succeeded', 'succeeded', 'succeeded', 'failed'], [outputView('https://example.invalid/a.png'), outputView('https://example.invalid/b.png'), outputView('https://example.invalid/c.png')]), content: null }))
    h.saver.enqueue(() => ({ kind: 'saved', meta: { ...META, sha256: 'b'.repeat(64) } }))
    await h.scheduler.advance(1000)
    await until(() => h.connector.calls.length === 3, 'third get issued')
    await until(() => h.saver.inputs.length === 3 && h.saver.inFlight() === 0, 'slot 2 pipeline started and finished')
    await until(() => h.store.findRun(runId)?.phase === 'settled', 'batch settled')
    await until(() => h.store.readIndex().assets.length === 3, 'all three slots committed')
    await until(() => h.scheduler.pendingCount() === 0, 'polling stopped')

    // 保存触发顺序与目标槽位：先 3、再 1、后 2，各槽恰一次；URL 与槽位对应。
    assert.deepEqual(h.saver.inputs.map((input) => [input.index, input.url]), [
      [3, 'https://example.invalid/c.png'],
      [1, 'https://example.invalid/a.png'],
      [2, 'https://example.invalid/b.png'],
    ])
    const index = h.store.readIndex()
    assert.equal(index.assets.length, 3)
    const bySlot = new Map(index.assets.map((asset) => [asset.index, asset]))
    assert.equal(bySlot.get(1)?.sha256, 'a'.repeat(64))
    assert.equal(bySlot.get(2)?.sha256, 'b'.repeat(64))
    assert.equal(bySlot.get(3)?.sha256, 'c'.repeat(64))
    const run = h.store.findRun(runId)
    assert.equal(run?.slots[3]?.save, 'none', 'the failed slot never starts a save')
    assert.equal(run?.slots[3]?.errorCode, 'SLOT_4_CODE')
    assert.equal(run?.slots[2]?.assetId, slot3AssetFirst)
  } finally {
    await h.cleanup()
  }
})

test('旧快照拒绝：已成功槽换成另一成图时不覆盖本地状态，修正快照到达后继续推进', async () => {
  const h = await makeTrackerHarness()
  try {
    const runId = await h.seedRun({ count: 2, remoteId: REMOTE_A })
    // 第一轮：槽 1 成功（A）、槽 2 运行中 → 合并、保存槽 1、继续轮询。
    h.connector.enqueue(() => ({ structuredContent: batchPayload(REMOTE_A, ['succeeded', 'running'], [outputView('https://example.invalid/a.png')]), content: null }))
    h.saver.enqueue(() => ({ kind: 'saved', meta: { ...META } }))
    await h.tracker.trackRun(runId)
    await until(() => h.store.findRun(runId)?.slots[0]?.save === 'saved', 'first view accepted')
    const slot1Asset = h.store.findRun(runId)?.slots[0]?.assetId
    await until(() => h.scheduler.pendingCount() === 1, 'still polling with one timer')

    // 第二轮：槽 1 换成另一成图（B）——同槽不同 URL，单调违例。
    const revisionBefore = h.store.readIndex().revision
    h.connector.enqueue(() => ({ structuredContent: batchPayload(REMOTE_A, ['succeeded', 'running'], [outputView('https://example.invalid/b.png'), outputView('https://example.invalid/a.png')]), content: null }))
    await h.scheduler.advance(1000)
    await until(() => h.connector.calls.length === 2, 'the violating view was fetched')
    await until(() => h.scheduler.pendingCount() === 1, 'polling continues after a violation')
    assert.equal(h.store.readIndex().revision, revisionBefore, 'a violating snapshot must not be merged')
    const slot = h.store.findRun(runId)?.slots[0]
    assert.equal(slot?.assetId, slot1Asset, 'the verified asset pointer is preserved')
    assert.equal(slot?.save, 'saved')
    assert.equal(h.saver.inputs.length, 1, 'no new save for a rejected snapshot')

    // 第三轮：修正快照（槽 1 回到 A、槽 2 成功 B2）→ 恢复合并并推进到 settled。
    h.connector.enqueue(() => ({ structuredContent: batchPayload(REMOTE_A, ['succeeded', 'succeeded'], [outputView('https://example.invalid/a.png'), outputView('https://example.invalid/b2.png')]), content: null }))
    h.saver.enqueue(() => ({ kind: 'saved', meta: { ...META } }))
    await h.scheduler.advance(1000)
    await until(() => h.connector.calls.length === 3, 'the corrected view was fetched')
    await until(() => h.store.findRun(runId)?.phase === 'settled', 'the corrected batch settles')
    await until(() => h.saver.inputs.length === 2 && h.saver.inFlight() === 0, 'slot 2 save started after the correction')
    await until(() => h.store.readIndex().assets.length === 2, 'both assets committed')
    await until(() => h.scheduler.pendingCount() === 0, 'polling stopped after settle')
    assert.equal(h.store.findRun(runId)?.slots[0]?.assetId, slot1Asset, 'slot 1 keeps its asset across the violation')
    assert.deepEqual(h.saver.inputs.map((input) => input.index), [1, 2])
  } finally {
    await h.cleanup()
  }
})

test('退避预算：查询失败按有界序列退避，预算耗尽进 paused；手动恢复重置预算并立即重查', async () => {
  const h = await makeTrackerHarness()
  try {
    const runId = await h.seedRun({ count: 1, remoteId: REMOTE_SINGLE })
    h.connector.enqueue(async () => { throw new WorkbenchMcpError('workbench_network_error', 'transport failed') })
    h.connector.enqueue(async () => { throw new WorkbenchMcpError('workbench_server_error', 'server error') })
    h.connector.enqueue(async () => { throw new WorkbenchMcpError('workbench_network_error', 'transport failed') })
    await h.tracker.trackRun(runId)
    // 第 1 轮失败 → 退避 100；第 2 轮失败 → 退避 200（指数、封顶 400、抖动关闭）。
    await until(() => h.connector.calls.length === 1, 'first failing round issued')
    await until(() => h.scheduler.pendingCount() === 1, 'first backoff timer armed')
    await h.scheduler.advance(400)
    await until(() => h.connector.calls.length === 2, 'second failing round issued')
    await until(() => h.scheduler.pendingCount() === 1, 'second backoff timer armed')
    // 有界退避序列：base 100 → 100、200（封顶 400；抖动关闭）。
    assert.deepEqual(h.scheduler.entries.map((entry) => entry.ms), [100, 200])

    // 第 3 轮失败：预算（3）耗尽 → paused、停轮询。
    await h.scheduler.advance(400)
    await until(() => h.connector.calls.length === 3, 'third failing round issued')
    await until(() => h.store.findRun(runId)?.phase === 'paused', 'budget exhausted pauses the run')
    await until(() => h.scheduler.pendingCount() === 0, 'no timer after pause')
    assert.deepEqual(h.connector.calls.map((call) => call.name), Array.from({ length: 3 }, () => 'workbench_media_task_get'))

    // 手动恢复：paused → tracking，预算重置，立即重查；成功轮回到常规基数。
    h.connector.enqueue(() => ({ structuredContent: singlePayload(REMOTE_SINGLE, 'queued'), content: null }))
    const resumed = await h.tracker.trackRun(runId)
    assert.equal(resumed.started, true)
    await until(() => h.connector.calls.length === 4, 'resume issues a fresh get immediately')
    await until(() => h.store.findRun(runId)?.phase === 'tracking', 'run back to tracking')
    await until(() => h.scheduler.pendingCount() === 1, 'normal cadence after a good round')
    assert.equal(h.scheduler.entries.at(-1)?.ms, 100, 'the backoff budget resets after a good round')
  } finally {
    await h.cleanup()
  }
})

test('dispose 隔离迟到响应：abort 在途 get、不落盘、无残留 timer，此后拒绝新跟踪', async () => {
  const h = await makeTrackerHarness()
  try {
    const runId = await h.seedRun({ count: 1, remoteId: REMOTE_SINGLE })
    const start = await h.tracker.trackRun(runId)
    assert.equal(start.started, true)
    await until(() => h.connector.calls.length === 1, 'get in flight')
    const revisionBefore = h.store.readIndex().revision
    h.tracker.dispose()
    assert.equal(h.connector.calls[0]?.signal?.aborted, true, 'dispose aborts the in-flight get')
    // 迟到响应在 dispose 后落定：不合并、不排程。
    h.connector.enqueue(() => ({ structuredContent: singlePayload(REMOTE_SINGLE, 'succeeded', outputView('https://example.invalid/late.png')), content: null }))
    // dispose 已清队列语义之外：直接断言当前状态稳定。
    assert.equal(h.store.readIndex().revision, revisionBefore)
    assert.equal(h.scheduler.pendingCount(), 0)
    assert.equal(h.saver.inputs.length, 0)
    const again = await h.tracker.trackRun(runId)
    assert.deepEqual(again, { started: false, reason: 'disposed' })
  } finally {
    await h.cleanup()
  }
})

test('授权失效：abort 在途 get 与保存、停轮询不写盘；恢复票据后可重新跟踪', async () => {
  const h = await makeTrackerHarness()
  try {
    const runId = await h.seedRun({ count: 1, remoteId: REMOTE_SINGLE })
    h.connector.enqueue(() => ({ structuredContent: singlePayload(REMOTE_SINGLE, 'succeeded', outputView('https://example.invalid/a.png')), content: null }))
    h.saver.enqueue(() => new Promise<SavePipelineOutcome>(() => {}))
    await h.tracker.trackRun(runId)
    await until(() => h.saver.inputs.length === 1, 'save pipeline started')
    const revisionBefore = h.store.readIndex().revision
    h.access.bumpGeneration()
    h.access.notifyInvalidate()
    assert.equal(h.saver.inputs[0]?.signal.aborted, true, 'invalidation aborts the in-flight save')
    await until(() => h.scheduler.pendingCount() === 0, 'no timers after invalidation')
    // 迟到管线结果落定：票据已失效 → discard 清理、不落盘。
    const lateOutcome: SavePipelineOutcome = { kind: 'saved', meta: { ...META } }
    h.saver.enqueue(() => lateOutcome)
    assert.equal(h.store.readIndex().revision, revisionBefore, 'no index write after invalidation')
    assert.equal(h.store.readIndex().assets.length, 0)

    // 恢复授权（新代次票据）后重新跟踪：受理仍有效，恢复读取。
    h.connector.enqueue(() => ({ structuredContent: singlePayload(REMOTE_SINGLE, 'queued'), content: null }))
    const resumed = await h.tracker.trackRun(runId)
    assert.equal(resumed.started, true)
    await until(() => h.connector.calls.length === 2, 'tracking resumes after recovery')
  } finally {
    await h.cleanup()
  }
})

test('受理扩张：视图张数超过本地登记时不覆盖任何槽并进 paused 停轮询', async () => {
  const h = await makeTrackerHarness()
  try {
    const runId = await h.seedRun({ count: 2, remoteId: REMOTE_A, slots: [slot(1, 'queued'), slot(2, 'queued')] })
    h.connector.enqueue(() => ({
      structuredContent: batchPayload(REMOTE_A, ['succeeded', 'succeeded', 'succeeded', 'succeeded'], [outputView('https://example.invalid/a.png'), outputView('https://example.invalid/b.png'), outputView('https://example.invalid/c.png'), outputView('https://example.invalid/d.png')]),
      content: null,
    }))
    await h.tracker.trackRun(runId)
    await until(() => h.connector.calls.length === 1, 'the expanding view was fetched')
    await until(() => h.store.findRun(runId)?.phase === 'paused', 'expansion pauses the run')
    await until(() => h.scheduler.pendingCount() === 0, 'polling stopped')
    const run = h.store.findRun(runId)
    assert.deepEqual(run?.slots.map((entry) => entry.remote), ['queued', 'queued'], 'verified local state is preserved')
    assert.equal(h.saver.inputs.length, 0)
  } finally {
    await h.cleanup()
  }
})

test('数量不符 run 的单图视图：视图槽推进、多余 failed 槽保留，全部终态即 settled', async () => {
  const h = await makeTrackerHarness()
  try {
    const slots = [
      slot(1, 'queued'),
      slot(2, 'failed', { errorCode: 'CREATIVE_ACCEPTANCE_COUNT_MISMATCH' }),
      slot(3, 'failed', { errorCode: 'CREATIVE_ACCEPTANCE_COUNT_MISMATCH' }),
      slot(4, 'failed', { errorCode: 'CREATIVE_ACCEPTANCE_COUNT_MISMATCH' }),
    ]
    const runId = await h.seedRun({ count: 4, remoteId: REMOTE_SINGLE, slots })
    h.connector.enqueue(() => ({ structuredContent: singlePayload(REMOTE_SINGLE, 'succeeded', outputView('https://example.invalid/a.png')), content: null }))
    h.saver.enqueue(() => ({ kind: 'saved', meta: { ...META } }))
    await h.tracker.trackRun(runId)
    await until(() => h.connector.calls.length === 1, 'single get issued')
    await until(() => h.store.findRun(runId)?.slots[0]?.save === 'saved', 'the matched slot is saved')
    await until(() => h.store.findRun(runId)?.phase === 'settled', 'the matched slot settles the run')
    await until(() => h.scheduler.pendingCount() === 0, 'polling stopped')
    const run = h.store.findRun(runId)
    assert.equal(run?.slots[0]?.save, 'saved')
    assert.equal(run?.slots[1]?.errorCode, 'CREATIVE_ACCEPTANCE_COUNT_MISMATCH', 'unaccepted slots keep their mismatch marker')
    assert.equal(h.store.readIndex().assets.length, 1)
  } finally {
    await h.cleanup()
  }
})

test('重启恢复：settled 但有未保存成功槽时重查同 ID 续存，无未保存槽则不查询', async () => {
  const h = await makeTrackerHarness()
  try {
    // 槽 1：保存失败（failed + 已登记 assetId）；槽 2：从未开始（none）。
    const runId = await h.seedRun({ count: 2, remoteId: REMOTE_A })
    await h.store.updateRun(runId, (current) => ({
      ...current,
      phase: 'settled',
      slots: [
        slot(1, 'succeeded'),
        slot(2, 'succeeded'),
      ],
    }))
    const failedAsset = await h.store.reserveAsset(runId, 1, { expiresAt: FRESH_EXPIRY })
    await h.store.updateSlot(runId, 1, { save: 'failed', errorCode: 'CREATIVE_SAVE_FAILED' })

    h.connector.enqueue(() => ({
      structuredContent: batchPayload(REMOTE_A, ['succeeded', 'succeeded'], [outputView('https://example.invalid/a2.png'), outputView('https://example.invalid/b2.png')]),
      content: null,
    }))
    h.saver.enqueue(() => ({ kind: 'saved', meta: { ...META, sha256: 'a'.repeat(64) } }))
    h.saver.enqueue(() => ({ kind: 'saved', meta: { ...META, sha256: 'b'.repeat(64) } }))
    const start = await h.tracker.trackRun(runId)
    assert.equal(start.started, true)
    await until(() => h.connector.calls.length === 1, 'one recovery get issued')
    await until(() => h.store.readIndex().assets.length === 2, 'both slots recovered')
    await until(() => h.scheduler.pendingCount() === 0, 'recovery does not enter the polling loop')
    const assets = h.store.readIndex().assets
    assert.deepEqual(assets.map((asset) => asset.index).sort(), [1, 2])
    const run = h.store.findRun(runId)
    assert.equal(run?.slots[0]?.assetId, failedAsset, 'the failed slot reuses its registered asset id')
    assert.equal(run?.phase, 'settled', 'settled stays settled')

    // 全部已保存的 settled run：无需恢复读取，不发查询。
    const doneId = await h.seedRun({ count: 1, remoteId: REMOTE_SINGLE })
    await h.store.updateRun(doneId, (current) => ({ ...current, phase: 'settled', slots: [slot(1, 'succeeded')] }))
    const asset = await h.store.reserveAsset(doneId, 1)
    await h.store.commitAsset(asset, { ...META })
    const callsBefore = h.connector.calls.length
    const skipped = await h.tracker.trackRun(doneId)
    assert.deepEqual(skipped, { started: false, reason: 'nothing-to-recover' })
    assert.equal(h.connector.calls.length, callsBefore)
  } finally {
    await h.cleanup()
  }
})

test('submitting 无 ID 的 run 不假造查询', async () => {
  const h = await makeTrackerHarness()
  try {
    const runId = await h.seedRun({ count: 1 })
    const start = await h.tracker.trackRun(runId)
    assert.deepEqual(start, { started: false, reason: 'no-remote-id' })
    assert.equal(h.connector.calls.length, 0)
    assert.equal(h.scheduler.pendingCount(), 0)
    const ghost = runIdFromIntentId(newIntentId())
    const unknown = await h.tracker.trackRun(ghost)
    assert.deepEqual(unknown, { started: false, reason: 'unknown-run' })
  } finally {
    await h.cleanup()
  }
})

test('过期产物：有效期已过的成功槽直接标 expired，不触发下载', async () => {
  const h = await makeTrackerHarness()
  try {
    const runId = await h.seedRun({ count: 1, remoteId: REMOTE_SINGLE })
    h.connector.enqueue(() => ({ structuredContent: singlePayload(REMOTE_SINGLE, 'succeeded', outputView('https://example.invalid/old.png', STALE_EXPIRY)), content: null }))
    await h.tracker.trackRun(runId)
    await until(() => h.connector.calls.length === 1, 'the get was issued')
    await until(() => h.store.findRun(runId)?.slots[0]?.save === 'expired', 'stale output marks the slot expired')
    assert.equal(h.saver.inputs.length, 0, 'an expired output is never fetched')
    await until(() => h.store.findRun(runId)?.phase === 'settled', 'the terminal slot settles the run')
  } finally {
    await h.cleanup()
  }
})

test('retrySave 与管线投影：failed 槽可重试取回同一产物；管线失败/过期分别落槽；非 failed 槽拒绝重试', async () => {
  const h = await makeTrackerHarness()
  try {
    const runId = await h.seedRun({ count: 1, remoteId: REMOTE_SINGLE })
    await h.store.updateRun(runId, (current) => ({ ...current, phase: 'settled', slots: [slot(1, 'succeeded')] }))
    await h.store.reserveAsset(runId, 1, { expiresAt: FRESH_EXPIRY })
    await h.store.updateSlot(runId, 1, { save: 'failed', errorCode: 'CREATIVE_SAVE_FAILED' })

    // 非 failed 槽拒绝重试；未知 run 拒绝。
    const notRetryable = await h.tracker.retrySave(runId, 2)
    assert.deepEqual(notRetryable, { ok: false, reason: 'slot-not-retryable' })
    const ghost = runIdFromIntentId(newIntentId())
    assert.deepEqual(await h.tracker.retrySave(ghost, 1), { ok: false, reason: 'unknown-run' })

    // 管线失败：槽回 failed 并带稳定码。恢复读取先重查同 ID 取回临时链接。
    h.connector.enqueue(() => ({ structuredContent: singlePayload(REMOTE_SINGLE, 'succeeded', outputView('https://example.invalid/retry1.png')), content: null }))
    h.saver.enqueue(() => ({ kind: 'failed', code: 'CREATIVE_SOURCE_EXPIRED' }))
    const failedRetry = await h.tracker.retrySave(runId, 1)
    assert.deepEqual(failedRetry, { ok: true })
    await until(() => h.connector.calls.length === 1, 'the recovery round refetched the same id')
    await until(() => h.saver.inputs.length === 1 && h.saver.inFlight() === 0, 'the retry ran the pipeline once')
    await until(() => h.store.findRun(runId)?.slots[0]?.save === 'failed', 'pipeline failure lands on the slot')
    assert.equal(h.store.findRun(runId)?.slots[0]?.errorCode, 'CREATIVE_SOURCE_EXPIRED')
    assert.deepEqual(h.saver.inputs.map((input) => [input.index, input.url]), [[1, 'https://example.invalid/retry1.png']])
    assert.deepEqual(h.saver.discarded, [], 'a pipeline failure keeps registered state for inspection')

    // 管线报告过期：槽 expired（重试同一产物，不重新创建）。
    h.connector.enqueue(() => ({ structuredContent: singlePayload(REMOTE_SINGLE, 'succeeded', outputView('https://example.invalid/retry2.png')), content: null }))
    h.saver.enqueue(() => ({ kind: 'expired' }))
    const expiredRetry = await h.tracker.retrySave(runId, 1)
    assert.deepEqual(expiredRetry, { ok: true })
    await until(() => h.store.findRun(runId)?.slots[0]?.save === 'expired', 'an expired product marks the slot expired')

    // 成功保存：取回同一产物（同一 assetId、同槽）。
    const second = await h.seedRun({ count: 1, remoteId: REMOTE_SINGLE })
    await h.store.updateRun(second, (current) => ({ ...current, phase: 'settled', slots: [slot(1, 'succeeded')] }))
    const secondAsset = await h.store.reserveAsset(second, 1)
    await h.store.updateSlot(second, 1, { save: 'failed', errorCode: 'CREATIVE_SAVE_FAILED' })
    h.saver.enqueue((input) => {
      assert.equal(input.assetId, secondAsset)
      assert.equal(input.url, 'https://example.invalid/again.png')
      return { kind: 'saved', meta: { ...META } }
    })
    h.connector.enqueue(() => ({ structuredContent: singlePayload(REMOTE_SINGLE, 'succeeded', outputView('https://example.invalid/again.png')), content: null }))
    await h.tracker.trackRun(second)
    await until(() => h.store.readIndex().assets.some((asset) => asset.assetId === secondAsset), 'the retry recovered the same product')
  } finally {
    await h.cleanup()
  }
})

test('保存期间票据失效：迟到保存不落盘并清理临时件', async () => {
  const h = await makeTrackerHarness()
  try {
    const runId = await h.seedRun({ count: 1, remoteId: REMOTE_SINGLE })
    h.connector.enqueue(() => ({ structuredContent: singlePayload(REMOTE_SINGLE, 'succeeded', outputView('https://example.invalid/a.png')), content: null }))
    h.saver.enqueue(async (input) => {
      // 在管线在途期间模拟凭证换代失效。
      h.access.bumpGeneration()
      h.access.notifyInvalidate()
      assert.equal(input.signal.aborted, true)
      return { kind: 'saved', meta: { ...META } }
    })
    await h.tracker.trackRun(runId)
    await until(() => h.saver.discarded.length === 1, 'the late save is discarded')
    await until(() => h.scheduler.pendingCount() === 0, 'tracking stopped')
    assert.equal(h.store.readIndex().assets.length, 0, 'a stale-ticket save never writes the index')
    const run = h.store.findRun(runId)
    assert.equal(run?.slots[0]?.save, 'fetching', 'the reserved slot stays untouched for recovery')
  } finally {
    await h.cleanup()
  }
})

test('runs→tracker 集成：受理进跟踪、两轮查询推进到 partial、逐槽保存、无残留活动', async () => {
  const h = await makeTrackerHarness()
  try {
    const runService = createCreativeRunService({
      store: h.store,
      connector: h.connector.face,
      access: h.access.service,
      budget: { maxChannelJsonBytes: 1 << 20, maxMcpRequestBytes: 1 << 21, mcpOverheadBytes: 1024 },
      onAccepted: (runId, ticket) => { void h.tracker.trackRun(runId, ticket) },
    })
    // 一次创建（N=2）：受理后跟踪启动，首轮查询（全排队）。
    h.connector.enqueue(() => ({
      structuredContent: { id: REMOTE_A, channel: 'ark', kind: 'image', status: 'queued', idempotentReplay: false, created_at: '2026-12-16T08:32:00.000Z', requestedCount: 2 },
      content: null,
    }))
    h.connector.enqueue(() => ({ structuredContent: batchPayload(REMOTE_A, ['queued', 'queued'], []), content: null }))
    const outcome = await runService.submitIntent({
      intentId: newIntentId(),
      prompt: '合成提示词',
      spec: resolveImageSpec({ model: 'doubao-seedream-5-5-261028', ratio: null, resolution: '1K' }, 0),
      references: { count: 0, digests: [], image: null, dataUriByteLengths: [], alphaFlags: [] },
      count: 2,
    })
    assert.equal(outcome.kind, 'accepted')
    const runId = outcome.run.runId
    await until(() => h.connector.calls.length === 2, 'the tracker issued the first get after acceptance')
    await until(() => h.scheduler.pendingCount() === 1, 'one polling timer after the first round')

    // 第二轮：1 成功 1 失败 → partial → settled → 保存槽 1。
    h.connector.enqueue(() => ({ structuredContent: batchPayload(REMOTE_A, ['succeeded', 'failed'], [outputView('https://example.invalid/partial.png')]), content: null }))
    h.saver.enqueue(() => ({ kind: 'saved', meta: { ...META } }))
    await h.scheduler.advance(1000)
    await until(() => h.connector.calls.length === 3, 'second get issued')
    await until(() => h.store.findRun(runId)?.phase === 'settled', 'partial settles the run')
    await until(() => h.store.readIndex().assets.length === 1, 'the succeeded slot is saved')
    await until(() => h.scheduler.pendingCount() === 0 && h.saver.inFlight() === 0, 'no pending timers or saves')
    runService.dispose()
  } finally {
    await h.cleanup()
  }
})

test('启动期凭证切换换人（主样例）：首次 verify 屏障期间换成他人新代次，trackRun 拒绝且零查询零写入', async () => {
  const h = await makeTrackerHarness()
  try {
    const runId = await h.seedRun({ count: 1, remoteId: REMOTE_SINGLE })
    const gate = Promise.withResolvers<void>()
    let entered = false
    h.access.enqueueVerify(async () => {
      entered = true
      await gate.promise
      return h.access.service.current()
    })
    const revisionBefore = h.store.readIndex().revision
    const pending = h.tracker.trackRun(runId)
    await until(() => entered, 'the first strict verify is suspended on the barrier')
    // 屏障挂起期间凭证切到另一员工（换人必换代）并发失效通知。
    h.access.switchEmployee('employee-beta')
    h.access.notifyInvalidate()
    gate.resolve()
    const start = await pending
    assert.deepEqual(start, { started: false, reason: 'access-changed' }, 'the original intent must not follow the switched credential')
    assert.equal(h.access.verifyCount(), 1, 'no polling round may start behind the refused startup')
    assert.equal(h.connector.calls.length, 0, 'the beta ticket must never issue a get for the alpha-era remote id')
    assert.equal(h.scheduler.pendingCount(), 0)
    assert.equal(h.store.readIndex().revision, revisionBefore, 'a refused startup must not write the index')
  } finally {
    await h.cleanup()
  }
})

test('启动期关闭：首次 verify 屏障期间 dispose，trackRun 拒绝且不发起查询、不做暂停恢复写入', async () => {
  const h = await makeTrackerHarness()
  try {
    const runId = await h.seedRun({ count: 1, remoteId: REMOTE_SINGLE })
    // 按迁移表进 paused（submitting 直达 paused 不合法）。
    await h.store.updateRun(runId, (current) => ({ ...current, phase: 'paused' }))
    const gate = Promise.withResolvers<void>()
    let entered = false
    h.access.enqueueVerify(async () => {
      entered = true
      await gate.promise
      return h.access.service.current()
    })
    const revisionBefore = h.store.readIndex().revision
    const pending = h.tracker.trackRun(runId)
    await until(() => entered, 'the first strict verify is suspended on the barrier')
    h.tracker.dispose()
    gate.resolve()
    const start = await pending
    assert.deepEqual(start, { started: false, reason: 'disposed' }, 'a dispose during startup must not report a start')
    assert.equal(h.connector.calls.length, 0, 'no get may be issued after dispose')
    assert.equal(h.scheduler.pendingCount(), 0)
    assert.equal(h.store.readIndex().revision, revisionBefore, 'the paused→tracking write must not happen after dispose')
    assert.equal(h.store.findRun(runId)?.phase, 'paused')
  } finally {
    await h.cleanup()
  }
})

test('旧回调身份隔离：失效后重建的同 runId 跟踪不被迟到响应合并、保存、删除或叠加排程', async () => {
  const h = await makeTrackerHarness()
  try {
    const runId = await h.seedRun({ count: 1, remoteId: REMOTE_SINGLE })
    const lateGate = Promise.withResolvers<void>()
    const liveGate = Promise.withResolvers<void>()
    h.connector.enqueue(async () => {
      await lateGate.promise
      return { structuredContent: singlePayload(REMOTE_SINGLE, 'succeeded', outputView('https://example.invalid/late.png')), content: null }
    })
    h.connector.enqueue(async () => {
      await liveGate.promise
      return { structuredContent: singlePayload(REMOTE_SINGLE, 'queued'), content: null }
    })
    const first = await h.tracker.trackRun(runId)
    assert.equal(first.started, true)
    await until(() => h.connector.calls.length === 1, 'the first-round get is parked on its barrier')
    // 凭证换代换人：失效通知停掉旧跟踪并 abort 在途 get（假连接器不理会 abort）。
    h.access.switchEmployee('employee-beta')
    h.access.notifyInvalidate()
    const resumed = await h.tracker.trackRun(runId)
    assert.equal(resumed.started, true)
    await until(() => h.connector.calls.length === 2, 'the rebuilt tracking issued its own get')
    const revisionBefore = h.store.readIndex().revision
    // 放行旧轮的迟到成功响应：旧跟踪对象已不在册，不得合并、保存或排程。
    lateGate.resolve()
    await pump()
    await pump()
    assert.equal(h.store.readIndex().revision, revisionBefore, 'a stale round must not merge its late view')
    assert.equal(h.saver.inputs.length, 0, 'a stale round must not trigger saves')
    assert.equal(h.scheduler.pendingCount(), 0, 'a stale round must not arm timers')
    // 放行新跟踪的一轮：正常合并并继续轮询。
    liveGate.resolve()
    await until(() => h.scheduler.pendingCount() === 1, 'only the live tracking schedules the next round')
    await until(() => h.store.findRun(runId)?.slots[0]?.remote === 'queued', 'the live view landed')
    assert.equal(h.connector.calls.length, 2, 'exactly two gets were issued in total')
    const run = h.store.findRun(runId)
    assert.equal(run?.phase, 'tracking', 'the stale succeeded view must not settle the run')
    assert.equal(run?.slots[0]?.save, 'none')
  } finally {
    await h.cleanup()
  }
})

test('retrySave 与启动重叠：同 runId 启动在途时拒绝重试，放行后恰一轮查询不叠加', async () => {
  const h = await makeTrackerHarness()
  try {
    const runId = await h.seedRun({ count: 1, remoteId: REMOTE_SINGLE })
    const registeredAsset = await h.store.reserveAsset(runId, 1, { expiresAt: FRESH_EXPIRY })
    await h.store.updateRun(runId, (current) => ({
      ...current,
      slots: [slot(1, 'succeeded', { save: 'failed', errorCode: 'CREATIVE_SAVE_FAILED', assetId: registeredAsset })],
    }))
    const gate = Promise.withResolvers<void>()
    let entered = false
    h.access.enqueueVerify(async () => {
      entered = true
      await gate.promise
      return h.access.service.current()
    })
    const starting = h.tracker.trackRun(runId)
    await until(() => entered, 'trackRun startup suspended on the barrier')
    const retry = await h.tracker.retrySave(runId, 1)
    assert.deepEqual(retry, { ok: false, reason: 'start-in-flight' }, 'a retry must not start a second tracking behind a starting one')
    assert.equal(h.connector.calls.length, 0)
    h.connector.enqueue(() => ({ structuredContent: singlePayload(REMOTE_SINGLE, 'queued'), content: null }))
    gate.resolve()
    const start = await starting
    assert.equal(start.started, true)
    await until(() => h.connector.calls.length === 1, 'exactly one get after the startup wins')
    await pump()
    await pump()
    assert.equal(h.connector.calls.length, 1, 'the refused retry must not add an overlapping get')
    assert.equal(h.scheduler.pendingCount() <= 1, true, 'single cadence continues')
  } finally {
    await h.cleanup()
  }
})

test('retrySave 启动屏障期间关闭：拒绝且不启动、不查询', async () => {
  const h = await makeTrackerHarness()
  try {
    const runId = await h.seedRun({ count: 1, remoteId: REMOTE_SINGLE })
    const registeredAsset = await h.store.reserveAsset(runId, 1, { expiresAt: FRESH_EXPIRY })
    await h.store.updateRun(runId, (current) => ({
      ...current,
      slots: [slot(1, 'succeeded', { save: 'failed', errorCode: 'CREATIVE_SAVE_FAILED', assetId: registeredAsset })],
    }))
    const gate = Promise.withResolvers<void>()
    let entered = false
    h.access.enqueueVerify(async () => {
      entered = true
      await gate.promise
      return h.access.service.current()
    })
    const pending = h.tracker.retrySave(runId, 1)
    await until(() => entered, 'retrySave startup suspended on the barrier')
    h.tracker.dispose()
    gate.resolve()
    const retry = await pending
    assert.deepEqual(retry, { ok: false, reason: 'disposed' }, 'a dispose during retrySave startup must not report ok')
    assert.equal(h.connector.calls.length, 0, 'no get may be issued after dispose')
    assert.equal(h.scheduler.pendingCount(), 0)
  } finally {
    await h.cleanup()
  }
})

test('真实授权服务（identity.ts）：凭证切换令挂起 verify 以 null 结束、trackRun 零查询；同一员工重新授权后续查', async () => {
  const upstream = fakeAccessDeps()
  const service = createCreativeAccessService(upstream.deps, { retryDelays: [] })
  const h = await makeTrackerHarness({ accessService: service })
  try {
    upstream.pending[0]?.settle({ employeeId: 'employee-001' })
    await tick()
    assert.equal(service.state.getSnapshot().phase, 'authorized')
    const runId = await h.seedRun({ count: 1, remoteId: REMOTE_SINGLE })
    // trackRun 的严格复核挂起新解析；凭证切换同步作废它（等待者以 null 结束）。
    const starting = h.tracker.trackRun(runId)
    await waitFor(() => upstream.pending.length >= 2, 'trackRun issued a strict re-verify')
    upstream.fireInvalidate('credential')
    const refused = await starting
    assert.deepEqual(refused, { started: false, reason: 'access-changed' })
    assert.equal(h.connector.calls.length, 0, 'no get may ride a voided resolution')
    // 快速复核（凭证换代后的 setTimeout(0)）发起新解析：同一员工重新授权进新代次。
    await waitFor(() => upstream.pending.length >= 3, 'the credential recheck started a fresh resolve')
    upstream.pending[upstream.pending.length - 1]?.settle({ employeeId: 'employee-001' })
    await waitFor(() => service.state.getSnapshot().phase === 'authorized' && service.state.getSnapshot().generation >= 3, 'the same employee re-authorized under a new generation')
    h.connector.enqueue(() => ({ structuredContent: singlePayload(REMOTE_SINGLE, 'queued'), content: null }))
    const resumed = h.tracker.trackRun(runId)
    await waitFor(() => upstream.pending.length >= 4, 'the resumed trackRun issued its own strict re-verify')
    upstream.pending[upstream.pending.length - 1]?.settle({ employeeId: 'employee-001' })
    const start = await resumed
    assert.equal(start.started, true)
    // 首轮轮询的开工复核是再一次严格解析（每个敏感动作各自绑定）。
    await waitFor(() => upstream.pending.length >= 5, 'the polling round issued its own strict re-verify')
    upstream.pending[upstream.pending.length - 1]?.settle({ employeeId: 'employee-001' })
    await until(() => h.connector.calls.length === 1, 'tracking resumes under the new generation')
  } finally {
    await h.cleanup()
  }
})

test('跨代次排队写（主样例）：paused→tracking 的 phase 写滞留队列时凭证切换换人，拒绝且零查询零写入', async () => {
  let armed = false
  let writeQueued = false
  const h = await makeTrackerHarness({
    wrapStore: (store) => ({
      ...store,
      updateRun: (id, apply) => {
        if (armed) writeQueued = true
        return store.updateRun(id, apply)
      },
    }),
  })
  try {
    const runId = await h.seedRun({ count: 1, remoteId: REMOTE_SINGLE })
    await h.store.updateRun(runId, (current) => ({ ...current, phase: 'paused' }))
    // 外部屏障占住同根队列：tracker 的排队写将滞留在屏障之后。
    let releaseBarrier!: () => void
    const barrier = new Promise<void>((resolve) => { releaseBarrier = resolve })
    void runInRootQueue(h.store.layout.root, () => barrier)
    // 首次严格复核挂起在屏障上；放行后 paused→tracking 写真正入队。
    const gate = Promise.withResolvers<void>()
    let entered = false
    h.access.enqueueVerify(async () => {
      entered = true
      await gate.promise
      return h.access.service.current()
    })
    const snapshotBefore = h.store.readIndex()
    const runBefore = h.store.findRun(runId)
    const diskBefore = await readFile(h.store.layout.indexFile, 'utf8')
    armed = true
    const pending = h.tracker.trackRun(runId)
    await until(() => entered, 'the strict verify is suspended on its barrier')
    gate.resolve()
    await until(() => writeQueued, 'the paused→tracking write is queued behind the barrier')
    // 写滞留队列期间凭证切换（换人必换代）并同步通知失效。
    h.access.switchEmployee('employee-beta')
    h.access.notifyInvalidate()
    releaseBarrier()
    const start = await pending
    assert.deepEqual(start, { started: false, reason: 'access-changed' }, 'the original intent must not follow the switched credential')
    assert.equal(h.connector.calls.length, 0, 'a refused start never issues a get')
    assert.equal(h.scheduler.pendingCount(), 0)
    assert.equal(h.store.readIndex(), snapshotBefore, 'a refused start must not move the in-memory index')
    assert.equal(h.store.findRun(runId), runBefore, 'the run must stay the untouched object')
    assert.equal(h.store.findRun(runId)?.phase, 'paused')
    assert.equal(h.store.findRun(runId)?.revision, runBefore?.revision, 'revision must stay untouched by the refused start')
    assert.equal(await readFile(h.store.layout.indexFile, 'utf8'), diskBefore, 'a refused start must not write the disk')
  } finally {
    await h.cleanup()
  }
})

test('跨代次排队写：dispose 落在队列窗口内时 phase 写保持原 run，revision 与磁盘原样', async () => {
  let armed = false
  let writeQueued = false
  const h = await makeTrackerHarness({
    wrapStore: (store) => ({
      ...store,
      updateRun: (id, apply) => {
        if (armed) writeQueued = true
        return store.updateRun(id, apply)
      },
    }),
  })
  try {
    const runId = await h.seedRun({ count: 1, remoteId: REMOTE_SINGLE })
    await h.store.updateRun(runId, (current) => ({ ...current, phase: 'paused' }))
    let releaseBarrier!: () => void
    const barrier = new Promise<void>((resolve) => { releaseBarrier = resolve })
    void runInRootQueue(h.store.layout.root, () => barrier)
    const gate = Promise.withResolvers<void>()
    let entered = false
    h.access.enqueueVerify(async () => {
      entered = true
      await gate.promise
      return h.access.service.current()
    })
    const snapshotBefore = h.store.readIndex()
    const runBefore = h.store.findRun(runId)
    const diskBefore = await readFile(h.store.layout.indexFile, 'utf8')
    armed = true
    const pending = h.tracker.trackRun(runId)
    await until(() => entered, 'the strict verify is suspended on its barrier')
    gate.resolve()
    await until(() => writeQueued, 'the paused→tracking write is queued behind the barrier')
    // 服务关闭落在写滞留队列的窗口内：dispose 分支返回原 run 必须是零写入。
    h.tracker.dispose()
    releaseBarrier()
    const start = await pending
    assert.deepEqual(start, { started: false, reason: 'disposed' })
    assert.equal(h.connector.calls.length, 0, 'no get may ride a disposed start')
    assert.equal(h.store.readIndex(), snapshotBefore)
    assert.equal(h.store.findRun(runId), runBefore, 'the disposed branch must not rewrite the run')
    assert.equal(h.store.findRun(runId)?.phase, 'paused')
    assert.equal(h.store.findRun(runId)?.revision, runBefore?.revision, 'the disposed branch must not bump revision')
    assert.equal(await readFile(h.store.layout.indexFile, 'utf8'), diskBefore)
  } finally {
    await h.cleanup()
  }
})

test('跨代次排队写：预算耗尽的 paused 落盘滞留队列时凭证切换，paused 写不落盘', async () => {
  let armed = false
  let pauseWrite: Promise<unknown> | undefined
  const h = await makeTrackerHarness({
    wrapStore: (store) => ({
      ...store,
      updateRun: (id, apply) => {
        const updated = store.updateRun(id, apply)
        if (armed) pauseWrite = updated
        return updated
      },
    }),
  })
  try {
    const runId = await h.seedRun({ count: 1, remoteId: REMOTE_SINGLE })
    for (let round = 0; round < 3; round += 1) {
      h.connector.enqueue(async () => { throw new WorkbenchMcpError('workbench_network_error', 'transport failed') })
    }
    await h.tracker.trackRun(runId)
    await until(() => h.connector.calls.length === 1 && h.scheduler.pendingCount() === 1, 'round 1 failed into its backoff timer')
    const snapshotBefore = h.store.readIndex()
    const runBefore = h.store.findRun(runId)
    const diskBefore = await readFile(h.store.layout.indexFile, 'utf8')
    // 屏障占住同根队列：第 3 轮失败后的 paused 落盘将滞留队列。
    let releaseBarrier!: () => void
    const barrier = new Promise<void>((resolve) => { releaseBarrier = resolve })
    void runInRootQueue(h.store.layout.root, () => barrier)
    await h.scheduler.advance(1000)
    await until(() => h.connector.calls.length === 2 && h.scheduler.pendingCount() === 1, 'round 2 failed into its backoff timer')
    armed = true
    await h.scheduler.advance(1000)
    await until(() => pauseWrite !== undefined, 'the exhausted budget queued its paused write behind the barrier')
    // paused 写滞留期间凭证切换并通知失效：跨代次的 paused 写绝不落盘。
    h.access.switchEmployee('employee-beta')
    h.access.notifyInvalidate()
    releaseBarrier()
    // 显式等待滞留写落定（写失败与否都由它收口），再断言零写入。
    const settledWrite = pauseWrite
    assert.ok(settledWrite !== undefined)
    await settledWrite
    await pump()
    assert.equal(h.store.findRun(runId)?.phase, 'tracking', 'the invalidated pause must not land')
    assert.equal(h.store.findRun(runId), runBefore, 'the invalidated pause must not rewrite the run')
    assert.equal(h.store.readIndex(), snapshotBefore)
    assert.equal(h.store.findRun(runId)?.revision, runBefore?.revision)
    assert.equal(await readFile(h.store.layout.indexFile, 'utf8'), diskBefore)
    assert.equal(h.scheduler.pendingCount(), 0, 'invalidation stopped all timers')
    assert.equal(h.connector.calls.length, 3, 'no further gets after invalidation')
  } finally {
    await h.cleanup()
  }
})

test('保存管线抛错：按稳定失败落槽等待显式重试，不泄漏 unhandledRejection', async () => {
  const h = await makeTrackerHarness()
  const watch = rejectionWatcher()
  watch.install()
  try {
    const runId = await h.seedRun({ count: 1, remoteId: REMOTE_SINGLE })
    h.connector.enqueue(() => ({ structuredContent: singlePayload(REMOTE_SINGLE, 'succeeded', outputView('https://example.invalid/boom.png')), content: null }))
    h.saver.enqueue(() => { throw new Error('pipeline exploded') })
    await h.tracker.trackRun(runId)
    await until(() => h.saver.inFlight() === 0 && h.store.findRun(runId)?.slots[0]?.save === 'failed', 'the thrown pipeline outcome lands as a stable failure')
    await pump()
    watch.assertNone()
    assert.equal(h.store.findRun(runId)?.slots[0]?.errorCode, 'CREATIVE_SAVE_FAILED')
    assert.equal(h.store.findRun(runId)?.phase, 'settled', 'the succeeded slot still settles the run')
    assert.deepEqual(h.saver.discarded, [], 'a thrown pipeline keeps registered state for recovery, like a reported failure')
  } finally {
    watch.stop()
    await h.cleanup()
  }
})

test('提交失败后的失败投影也失败：遏制为在途原状并由下一轮续办，不泄漏 unhandledRejection', async () => {
  const updateSlotAttempts: Promise<unknown>[] = []
  const h = await makeTrackerHarness({
    wrapStore: (store) => ({
      ...store,
      updateSlot: (id, index, patch) => {
        const attempt = store.updateSlot(id, index, patch)
        updateSlotAttempts.push(attempt)
        return attempt
      },
    }),
  })
  const watch = rejectionWatcher()
  watch.install()
  try {
    const runId = await h.seedRun({ count: 2, remoteId: REMOTE_A })
    h.connector.enqueue(() => ({ structuredContent: batchPayload(REMOTE_A, ['succeeded', 'queued'], [outputView('https://example.invalid/a.png')]), content: null }))
    // 管线放行前把员工根转为只读：提交与紧随的失败投影都将 IO 失败。
    h.saver.enqueue(async () => {
      await chmod(h.store.layout.root, 0o500)
      return { kind: 'saved', meta: { ...META } }
    })
    await h.tracker.trackRun(runId)
    await until(() => updateSlotAttempts.length === 1, 'the failure projection ran once')
    const attempt = updateSlotAttempts[0]
    assert.ok(attempt !== undefined)
    await assert.rejects(attempt, (error: unknown) => error instanceof CreativeStoreError && error.code === 'CREATIVE_STORE_IO')
    await pump()
    watch.assertNone()
    assert.equal(h.store.findRun(runId)?.slots[0]?.save, 'fetching', 'the slot keeps its in-flight state instead of a clobbering rewrite')
    assert.equal(h.store.findRun(runId)?.slots[0]?.errorCode, null)

    // 根恢复可写后放行下一轮：fetching 槽自动重试并成功提交——故障未被静默吞掉。
    await chmod(h.store.layout.root, 0o700)
    h.connector.enqueue(() => ({ structuredContent: batchPayload(REMOTE_A, ['succeeded', 'queued'], [outputView('https://example.invalid/a.png')]), content: null }))
    h.saver.enqueue(() => ({ kind: 'saved', meta: { ...META } }))
    await h.scheduler.advance(1000)
    await until(() => h.store.readIndex().assets.length === 1, 'the next polling round recovered the fetching slot')
    await until(() => h.store.findRun(runId)?.slots[0]?.save === 'saved', 'the recovered slot commits')
  } finally {
    await chmod(h.store.layout.root, 0o700)
    watch.stop()
    await h.cleanup()
  }
})

test('迟到槽已变化：提交撞上已推进为 expired 的槽，失败投影不覆盖新槽，不泄漏 unhandledRejection', async () => {
  const h = await makeTrackerHarness()
  const watch = rejectionWatcher()
  watch.install()
  try {
    const runId = await h.seedRun({ count: 1, remoteId: REMOTE_SINGLE })
    h.connector.enqueue(() => ({ structuredContent: singlePayload(REMOTE_SINGLE, 'succeeded', outputView('https://example.invalid/a.png')), content: null }))
    // 保存窗口内槽位被其他路径推进（管线放行前先行过期）：提交撞非 fetching 槽，
    // 失败投影在 expired 上再被迁移表拒绝——两次都必须被遏制。
    h.saver.enqueue(async () => {
      await h.store.updateSlot(runId, 1, { save: 'expired' })
      return { kind: 'saved', meta: { ...META } }
    })
    await h.tracker.trackRun(runId)
    await until(() => h.store.findRun(runId)?.slots[0]?.save === 'expired', 'the interposed step moved the slot on')
    await pump()
    await pump()
    watch.assertNone()
    assert.equal(h.store.findRun(runId)?.slots[0]?.save, 'expired', 'the moved-on slot keeps its own state')
    assert.equal(h.store.findRun(runId)?.slots[0]?.errorCode, null, 'no failure code lands on the moved-on slot')
    assert.equal(h.store.readIndex().assets.length, 0, 'the late commit never registers an asset')
  } finally {
    watch.stop()
    await h.cleanup()
  }
})

test('迟到保存的清理抛错：discard 失败被遏制，槽保持在途原状，不泄漏 unhandledRejection', async () => {
  const h = await makeTrackerHarness()
  const watch = rejectionWatcher()
  watch.install()
  try {
    const runId = await h.seedRun({ count: 1, remoteId: REMOTE_SINGLE })
    h.connector.enqueue(() => ({ structuredContent: singlePayload(REMOTE_SINGLE, 'succeeded', outputView('https://example.invalid/a.png')), content: null }))
    let discardAttempted = false
    h.saver.pipeline.discard = async () => {
      discardAttempted = true
      throw new Error('discard io failed')
    }
    h.saver.enqueue(async () => {
      // 管线在途期间凭证换代失效：迟到保存走清理路径。
      h.access.bumpGeneration()
      h.access.notifyInvalidate()
      return { kind: 'saved', meta: { ...META } }
    })
    await h.tracker.trackRun(runId)
    await until(() => discardAttempted, 'the late save attempted its discard')
    await pump()
    await pump()
    watch.assertNone()
    assert.equal(h.store.readIndex().assets.length, 0, 'a stale-ticket save never writes the index')
    assert.equal(h.store.findRun(runId)?.slots[0]?.save, 'fetching', 'the reserved slot stays untouched for recovery')
  } finally {
    watch.stop()
    await h.cleanup()
  }
})
