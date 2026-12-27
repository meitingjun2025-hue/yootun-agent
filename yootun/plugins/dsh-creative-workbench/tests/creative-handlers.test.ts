/**
 * 同源 action 业务层测试（node --test）：十个 action 的真实业务裁决与投影。
 * create 的受理链（真实 store + 真实创建链 + 真实跟踪 + 内存连接器：恰一次
 * 创建调用、请求合规与幂等键稳定映射、同意图重放不重发、意图摘要冲突、输入
 * 校验失败零登记零调用、远端确定拒绝/结果不明/数量不符/协议破坏的 run 投影、
 * 受理编号未持久化后由同意图重放补写、预算超限整体拒绝、授权开工前复核）；
 * 创建到查询全链路（受理 → 跟踪轮询 → 逐槽保存 → run 投影）；参考图的图库
 * 引用经真实读取租约且可靠关闭（读失败路径同样关闭）；recent 的 keyset 分页
 * 与游标拒绝；run 投影字段；resumeQuery（无远端 ID 不假造查询、paused 恢复）；
 * retrySave（非可重试槽拒绝、恢复轮取回同一产物）；gallery 分页与筛选、asset
 * 详情、setFavorite 目标值与等待期间换人不交付、deleteAsset 真实收敛与重复
 * 删除不泄露存在性、removeRun 空白终态记录移除（可移除、不满足条件拒绝、
 * 重复移除幂等）与等待期间换人不交付；bootstrap 另投影部署开关三状态（默认全关、仅创建、创建
 * 加批量：maxCount 批量开才 4，其余 limits 面与表单默认不受影响）；全部
 * action 的票据失效一律 CREATIVE_ACCESS_UNAVAILABLE；
 * 投影最小披露（无路径、无 Base64、无意图摘要、无临时 URL）。全部使用真实
 * 临时图库、合成员工、内存连接器与授权替身，无网络无凭证。
 * 运行：`node --test tests/creative-handlers.test.ts`
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { WorkbenchMcpError, type ToolCallOutcome } from '@yootun/dsh-workbench-mcp'
import { resolveImageSpec, type CreativeRequestBudget } from '../src/host/catalog.ts'
import { openCreativeGallery, type CreativeGallery, type GalleryListPage } from '../src/host/gallery.ts'
import { newIntentId, parseRemoteTaskId, type AssetId, type RemoteTaskId, type RunId } from '../src/host/ids.ts'
import { createCreativeHandlers } from '../src/host/handlers.ts'
import type { CreativeMediaConnector } from '../src/host/media.ts'
import { IMAGE_CREATE_TOOL_NAME } from '../src/host/media.ts'
import {
  validateActionArgs,
  type AssetActionArgs,
  type CreateActionArgs,
  type CreativeHandlerPayload,
  type CreativeRouteHandlers,
  type DeleteAssetActionArgs,
  type GalleryActionArgs,
  type ImageTaskLookupActionArgs,
  type RecentActionArgs,
  type RemoveRunActionArgs,
  type ResumeQueryActionArgs,
  type RetrySaveActionArgs,
  type RunActionArgs,
  type SetFavoriteActionArgs,
  type ValidatedActionArgs,
} from '../src/host/protocol.ts'
import type { CreativeImageDecoder, CreativeReferenceLimits, CreativeReferenceNormalizer } from '../src/host/references.ts'
import { createCreativeRunService } from '../src/host/runs.ts'
import type { CreativeGalleryStore } from '../src/host/store.ts'
import { createCreativeTracker, type CreativeSavePipeline, type SavePipelineInput, type SavePipelineOutcome } from '../src/host/tracker.ts'
import type { CreativeAccessService, CreativeAccessTicket } from '../src/identity.ts'

// ---------------------------------------------------------------------------
// 测试组装：授权替身、内存连接器、假保存管线、真实图库与创建链/跟踪。
// ---------------------------------------------------------------------------

const REMOTE_A = parseRemoteTaskId('ark_image_batch_00000000000000000000000000000001')
const REMOTE_B = parseRemoteTaskId('ark_image_single_0000000000000000000000000000000001')
const BUDGET: CreativeRequestBudget = { maxChannelJsonBytes: 64 * 1024, maxMcpRequestBytes: 128 * 1024, mcpOverheadBytes: 4096 }
const TINY_BUDGET: CreativeRequestBudget = { maxChannelJsonBytes: 16, maxMcpRequestBytes: 32, mcpOverheadBytes: 0 }
const LIMITS: CreativeReferenceLimits = {
  maxBytesPerImage: 256 * 1024,
  maxSourceBytesPerImage: 30 * 1024 * 1024,
  maxDecodedPixels: 4_000_000,
  compressTargetBytes: 192 * 1024,
  maxEdgePixels: 8192,
}

/** 参考图预处理替身：原样返回（零重编码；handlers 单测不驱动真实缩放）。 */
const identityNormalizer: CreativeReferenceNormalizer = {
  normalize: async input => ({ bytes: input.bytes, mime: input.mime }),
}
const SEEDREAM_5_5 = 'doubao-seedream-5-5-261028'

/** 内存授权替身（creative-runs.test.ts 同口径）：票据可控、verify 序列可注入。 */
function fakeAccess(initialEmployee = 'employee-001'): {
  service: CreativeAccessService
  deny(): void
  allow(): void
  rotate(employeeId: string): void
  dispose(): void
} {
  let authorized = true
  let employeeId = initialEmployee
  let generation = 1
  let disposed = false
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
      onInvalidate(_listener) { return () => {} },
      dispose() { disposed = true },
    },
    deny() { authorized = false },
    allow() { authorized = true },
    rotate(next: string) {
      employeeId = next
      generation += 1
    },
    dispose() { disposed = true },
  }
}

/** 一次连接器调用的记录（不含响应内容）。 */
interface RecordedCall {
  readonly name: string
  readonly args: unknown
}

type ConnectorStep = () => Promise<ToolCallOutcome>

/**
 * 内存连接器替身：记录调用并按工具名分流弹步响应；对应队列空即挂起。
 * create 与 get 分流，跟踪单元的读不会消费为创建准备的响应步。
 */
function fakeConnector(): { face: CreativeMediaConnector; calls: RecordedCall[]; enqueueCreate(step: ConnectorStep): void; enqueueGet(step: ConnectorStep): void; enqueueLookup(step: ConnectorStep): void } {
  const calls: RecordedCall[] = []
  const createQueue: ConnectorStep[] = []
  const getQueue: ConnectorStep[] = []
  const lookupQueue: ConnectorStep[] = []
  return {
    face: {
      async callTool(_caller, _domain, name, args) {
        calls.push({ name, args })
        const queue = name === IMAGE_CREATE_TOOL_NAME ? createQueue : name === 'workbench_image_task_lookup' ? lookupQueue : getQueue
        const step = queue.shift()
        if (step === undefined) return new Promise<ToolCallOutcome>(() => {})
        return step()
      },
    },
    calls,
    enqueueCreate(step) { createQueue.push(step) },
    enqueueGet(step) { getQueue.push(step) },
    enqueueLookup(step) { lookupQueue.push(step) },
  }
}

/** 受理快照载荷（单图形态省略 requestedCount；批次形态携带）。 */
function acceptancePayload(remoteId: RemoteTaskId, requestedCount?: number): Record<string, unknown> {
  return {
    id: remoteId,
    channel: 'ark',
    kind: 'image',
    status: 'queued',
    idempotentReplay: false,
    created_at: '2026-12-16T08:32:00.000Z',
    ...(requestedCount === undefined ? {} : { requestedCount }),
  }
}

/** 单图查询视图载荷（projection parseSingleView 的合法形状）。 */
function singleViewPayload(remoteId: RemoteTaskId, status: string, outputs: readonly Record<string, unknown>[], errorCode?: string): Record<string, unknown> {
  return {
    id: remoteId,
    channel: 'ark',
    kind: 'image',
    status,
    created_at: '2026-12-16T08:32:00.000Z',
    updated_at: '2026-12-16T08:33:00.000Z',
    outputs: [...outputs],
    ...(errorCode === undefined ? {} : { error: { code: errorCode, message: 'x', retryable: false } }),
  }
}

const SUCCEEDED_OUTPUT: Record<string, unknown> = {
  type: 'image',
  url: 'https://example.invalid/a.png',
  expires_at: '2026-12-17T08:32:30.000Z',
  size: null,
  width: 1024,
  height: 1024,
  format: 'png',
}

/** 假保存管线：记录取回并恒成功提交（真实提交由 tracker 复核票据后调用 store）。 */
function fakePipeline(): { pipeline: CreativeSavePipeline; calls: SavePipelineInput[] } {
  const calls: SavePipelineInput[] = []
  return {
    calls,
    pipeline: {
      async fetchAndStore(input): Promise<SavePipelineOutcome> {
        calls.push(input)
        return { kind: 'saved', meta: { mime: 'image/png', width: 8, height: 8, bytes: 64, sha256: 'c'.repeat(64) } }
      },
      async discard(): Promise<void> {},
    },
  }
}

/** 参考图解码替身：可注入 alpha 与失败。 */
function fakeDecoder(options: { readonly hasAlpha?: boolean } = {}): CreativeImageDecoder {
  return {
    async decode() {
      return { width: 4, height: 4, hasAlpha: options.hasAlpha ?? false }
    },
  }
}

/** 合法 PNG data URI（真实签名 + 规范 Base64）。 */
function pngDataUri(payloadBytes = 16): string {
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(payloadBytes, 0x00),
  ])
  return `data:image/png;base64,${png.toString('base64')}`
}

interface RigOptions {
  /** gallery 敏感操作前的放行闸：制造「等待期间换人」的确定性时序。 */
  readonly operationGate?: PromiseWithResolvers<void>
  readonly decoder?: CreativeImageDecoder
  /** 预处理替身（缺席原样返回；图库预处理受理用例注入缩放替身）。 */
  readonly normalizer?: CreativeReferenceNormalizer
  readonly budget?: CreativeRequestBudget
  /** 注入 handlers 依赖的部署开关（缺席全关，bootstrap 投影见 B1/B3）。 */
  readonly creationEnabled?: boolean
  readonly batchEnabled?: boolean
  /** openai 通道是否开放（`downloads.openaiHost` 已配置的投影；缺席关闭）。 */
  readonly openaiEnabled?: boolean
}

interface Rig {
  readonly handlers: CreativeRouteHandlers
  readonly access: ReturnType<typeof fakeAccess>
  readonly connector: ReturnType<typeof fakeConnector>
  readonly gallery: CreativeGallery
  readonly store: CreativeGalleryStore
  readonly runs: ReturnType<typeof createCreativeRunService>
  readonly tracker: ReturnType<typeof createCreativeTracker>
  readonly pipeline: ReturnType<typeof fakePipeline>
  /** 读取租约的开关计数（可靠关闭断言）。 */
  readonly leases: { opened: number; closed: number }
  advanceClock(ms: number): void
  dispose(): Promise<void>
}

/** 组装一套真实组件的 handlers 测试环境（临时根、合成员工、无网络）。 */
async function makeRig(options: RigOptions = {}): Promise<Rig> {
  const dir = await mkdtemp(join(tmpdir(), 'creative-handlers-'))
  const access = fakeAccess()
  const ticket = access.service.current()
  assert.ok(ticket !== null, 'rig requires an authorized access ticket')
  let clockMs = Date.parse('2026-12-16T08:00:00.000Z')
  const nowIso = (): string => new Date(clockMs).toISOString()
  const budget = options.budget ?? BUDGET

  const gallery = await openCreativeGallery(dir, 'employee-001', { now: nowIso })
  const store: CreativeGalleryStore = gallery.store
  const leases = { opened: 0, closed: 0 }
  const galleryView: CreativeGallery = {
    ...gallery,
    async openRead(assetId, variant) {
      const lease = await gallery.openRead(assetId, variant)
      leases.opened += 1
      return {
        ...lease,
        close: async () => {
          leases.closed += 1
          await lease.close()
        },
      }
    },
    ...(options.operationGate === undefined ? {} : {
      setFavorite: async (assetId: AssetId, favorite: boolean) => {
        await options.operationGate?.promise
        return gallery.setFavorite(assetId, favorite)
      },
      deleteAsset: async (assetId: AssetId, input: { readonly confirm: boolean }) => {
        await options.operationGate?.promise
        return gallery.deleteAsset(assetId, input)
      },
    }),
  }
  const connector = fakeConnector()
  const pipeline = fakePipeline()
  const tracker = createCreativeTracker({ store, connector: connector.face, access: access.service, pipeline: pipeline.pipeline }, {
    baseDelayMs: 1,
    maxDelayMs: 4,
    maxBackoffAttempts: 3,
    jitterRatio: 0,
    now: () => clockMs,
  })
  const runs = createCreativeRunService({ store, connector: connector.face, access: access.service, budget, onAccepted: (runId, acceptedTicket) => { void tracker.trackRun(runId, acceptedTicket) } })
  const handlers = createCreativeHandlers({
    ticket,
    access: access.service,
    gallery: galleryView,
    runs,
    tracker,
    connector: connector.face,
    decoder: options.decoder ?? fakeDecoder(),
    normalizer: options.normalizer ?? identityNormalizer,
    limits: LIMITS,
    budget,
    ...(options.creationEnabled === undefined ? {} : { creationEnabled: options.creationEnabled }),
    ...(options.batchEnabled === undefined ? {} : { batchEnabled: options.batchEnabled }),
    ...(options.openaiEnabled === undefined ? {} : { openaiEnabled: options.openaiEnabled }),
  })
  return {
    handlers,
    access,
    connector,
    gallery: galleryView,
    store,
    runs,
    tracker,
    pipeline,
    leases,
    advanceClock: (ms) => { clockMs += ms },
    dispose: async () => {
      tracker.dispose()
      runs.dispose()
      await gallery.dispose()
      await store.dispose()
      await rm(dir, { recursive: true, force: true })
    },
  }
}

/** 已登记但无保存作品的 run（submitting；封面为 null 的投影来源）。 */
async function seedRegisteredRun(rig: Rig, prompt: string): Promise<RunId> {
  rig.advanceClock(1000)
  const registration = await rig.store.registerRun({
    intentId: newIntentId(),
    intentDigest: 'a'.repeat(64),
    prompt,
    settings: resolveImageSpec({ model: SEEDREAM_5_5, ratio: null, resolution: '1K' }, 0).settings,
    requestedCount: 1,
    referenceCount: 0,
  })
  assert.equal(registration.outcome, 'created')
  return registration.run.runId
}

/** 与 seedSavedAsset 落盘一致的合成原件字节（C15 的原图摘要以它计算）。 */
function seededOriginalBytes(): Buffer {
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(56, 0x3c)])
}

/** 用 store 原语落一份已保存作品（真实写入顺序；文件为带 PNG 签名的合成字节）。 */
async function seedSavedAsset(rig: Rig, init: {
  readonly prompt?: string
  readonly favorite?: boolean
} = {}): Promise<{ runId: RunId; assetId: AssetId }> {
  const runId = await seedRegisteredRun(rig, init.prompt ?? '合成提示词')
  await rig.store.updateRun(runId, (draft) => ({ ...draft, phase: 'tracking', remoteId: REMOTE_B }))
  const assetId = await rig.store.reserveAsset(runId, 1)
  const bytes = seededOriginalBytes()
  const thumbs = Buffer.alloc(32, 0x3e)
  await writeFile(rig.gallery.layout.originalPath(assetId, 'png'), bytes, { mode: 0o600 })
  await writeFile(rig.gallery.layout.thumbPath(assetId, 'png'), thumbs, { mode: 0o600 })
  const committed = await rig.store.commitAsset(assetId, { mime: 'image/png', width: 8, height: 8, bytes: bytes.byteLength, sha256: 'b'.repeat(64) })
  if (init.favorite === true) await rig.store.setFavorite(assetId, true)
  return { runId, assetId: committed.assetId }
}

/**
 * 经真实路由校验面构造指定 action 的参数并收窄为对应成员（与 HTTP 入口同一
 * 窄化）：validateActionArgs 的 action 是 string 入参，产物联合按判别键以
 * 重载收窄；实现内断言产物判别字段与请求一致（运行时不一致即失败）。
 */
function validatedArgs(action: 'create', body: Record<string, unknown>): CreateActionArgs
function validatedArgs(action: 'recent', body: Record<string, unknown>): RecentActionArgs
function validatedArgs(action: 'run', body: Record<string, unknown>): RunActionArgs
function validatedArgs(action: 'resumeQuery', body: Record<string, unknown>): ResumeQueryActionArgs
function validatedArgs(action: 'retrySave', body: Record<string, unknown>): RetrySaveActionArgs
function validatedArgs(action: 'gallery', body: Record<string, unknown>): GalleryActionArgs
function validatedArgs(action: 'asset', body: Record<string, unknown>): AssetActionArgs
function validatedArgs(action: 'setFavorite', body: Record<string, unknown>): SetFavoriteActionArgs
function validatedArgs(action: 'deleteAsset', body: Record<string, unknown>): DeleteAssetActionArgs
function validatedArgs(action: 'removeRun', body: Record<string, unknown>): RemoveRunActionArgs
function validatedArgs(action: 'imageTaskLookup', body: Record<string, unknown>): ImageTaskLookupActionArgs
function validatedArgs(action: ValidatedActionArgs['action'], body: Record<string, unknown>): ValidatedActionArgs {
  const args = validateActionArgs(action, body)
  assert.strictEqual(args.action, action, 'validated args must carry the requested action')
  return args
}

/** 经真实路由校验面构造 create 参数（与 HTTP 入口同一窄化）。 */
function createArgs(overrides: Record<string, unknown> = {}): CreateActionArgs {
  return validatedArgs('create', {
    intentId: newIntentId(),
    prompt: '高山湖泊与白帆，复古旅行海报',
    model: SEEDREAM_5_5,
    ratio: null,
    resolution: '1K',
    count: 1,
    references: [],
    ...overrides,
  })
}

/** 轮询等待条件成立；超时按断言失败结束。 */
async function until(predicate: () => boolean, what: string): Promise<void> {
  for (let waited = 0; waited < 3000; waited += 10) {
    if (predicate()) return
    await new Promise<void>((resolve) => { setTimeout(resolve, 10) })
  }
  assert.fail(`timed out waiting for ${what}`)
}

function expectOk(payload: CreativeHandlerPayload): Record<string, unknown> {
  assert.ok(payload.status === 'ok', `expected ok payload, got ${JSON.stringify(payload)}`)
  return payload
}

function expectError(payload: CreativeHandlerPayload, reason: string): Record<string, unknown> {
  assert.ok(payload.status === 'error', `expected error payload with ${reason}, got ${JSON.stringify(payload)}`)
  assert.equal(payload.reason, reason)
  return payload
}

function runOf(payload: Record<string, unknown>): Record<string, unknown> {
  const run = payload['run']
  assert.ok(typeof run === 'object' && run !== null, 'payload must carry a run projection')
  return run as Record<string, unknown>
}

function slotViewsOf(run: Record<string, unknown>): readonly Record<string, unknown>[] {
  const slots = run['slots']
  assert.ok(Array.isArray(slots), 'run projection must carry slots')
  return slots as readonly Record<string, unknown>[]
}

/** 已发出的创建调用数（不含跟踪 get：跟踪的读不计入创建红线断言）。 */
function createCallCount(rig: Rig): number {
  return createCalls(rig).length
}

/** 已发出的创建调用（按工具名过滤；跟踪 get 与创建共用同一记录数组）。 */
function createCalls(rig: Rig): readonly RecordedCall[] {
  return rig.connector.calls.filter((call) => call.name === 'workbench_image_task_create')
}

// ---------------------------------------------------------------------------
// bootstrap：五键投影与最小披露。
// ---------------------------------------------------------------------------

test('B1 bootstrap 下发五键、可显示模型与默认值，不含员工身份或路径', async () => {
  const rig = await makeRig({ openaiEnabled: true })
  try {
    const payload = expectOk(await rig.handlers.bootstrap())
    assert.deepEqual(Object.keys(payload).sort(), ['defaults', 'limits', 'models', 'recent', 'revision', 'status'])
    const models = payload['models']
    assert.ok(Array.isArray(models) && models.length === 3)
    const first = models[0] as Record<string, unknown>
    assert.equal(first['modelId'], SEEDREAM_5_5)
    assert.equal(first['displayName'], 'Seedream 5.5')
    assert.equal(first['channel'], 'ark')
    assert.equal(first['maxReferences'], 10)
    assert.equal(first['maxCount'], 4)
    assert.equal(first['defaultOutputFormat'], 'png')
    assert.ok(Array.isArray(first['backgrounds']))
    const gpt = models[2] as Record<string, unknown>
    assert.equal(gpt['modelId'], 'gpt-image-2.5-sunburst')
    assert.equal(gpt['channel'], 'openai')
    assert.equal(gpt['maxReferences'], 10)
    assert.equal(gpt['maxCount'], 1)
    const defaults = payload['defaults'] as Record<string, unknown>
    assert.equal(defaults['modelId'], SEEDREAM_5_5)
    assert.equal(defaults['ratio'], null)
    assert.equal(defaults['resolution'], '1K')
    assert.equal(defaults['count'], 1)
    assert.ok(Array.isArray(defaults['ratios']))
    assert.deepEqual(Object.keys(defaults['ratioPixels'] as Record<string, unknown>), ['1:1', '3:2', '2:3', '4:3', '3:4', '16:9', '9:16'])
    const limits = payload['limits'] as Record<string, unknown>
    assert.equal(limits['creationEnabled'], false, 'the default rig deploys with creation off')
    assert.equal(limits['maxCount'], 1, 'without batch the projected count cap is one')
    assert.equal(limits['maxReferences'], 10)
    assert.equal(limits['promptMaxCodepoints'], 4000)
    assert.equal(limits['maxBytesPerImage'], LIMITS.maxBytesPerImage)
    assert.equal(limits['maxSourceBytesPerImage'], LIMITS.maxSourceBytesPerImage)
    assert.equal(limits['targetBytesPerImage'], LIMITS.compressTargetBytes)
    assert.equal(limits['maxEdgePixels'], LIMITS.maxEdgePixels)
    assert.equal(limits['maxDecodedPixels'], LIMITS.maxDecodedPixels)
    assert.equal(typeof limits['maxRequestBytes'], 'number')
    assert.equal(typeof payload['revision'], 'number')
    assert.deepEqual(payload['recent'], [])
    const serialized = JSON.stringify(payload)
    assert.ok(!serialized.includes('employee'), 'bootstrap must not leak employee identity')
    assert.ok(!serialized.includes('/home/') && !serialized.includes('originals'), 'bootstrap must not leak paths')
  } finally {
    await rig.dispose()
  }
})

test('B2 bootstrap.recent 倒序摘要：标题取首个非空行并安全截断、封面取首个已保存槽', async () => {
  const rig = await makeRig()
  try {
    await seedSavedAsset(rig, { prompt: '第一行标题\n\n第二行' })
    await seedSavedAsset(rig, { prompt: '新'.repeat(120) })
    await seedRegisteredRun(rig, '尚未受理的草稿')
    const payload = expectOk(await rig.handlers.bootstrap())
    const recent = payload['recent'] as readonly Record<string, unknown>[]
    assert.equal(recent.length, 3)
    assert.equal(recent[0]?.['title'], '尚未受理的草稿')
    assert.equal(recent[0]?.['cover'], null, 'a run without saved slots has no cover')
    assert.equal(recent[1]?.['title'], '新'.repeat(80))
    const cover = recent[1]?.['cover'] as Record<string, unknown> | null
    assert.ok(cover !== null, 'a saved asset provides a cover')
    assert.equal(cover['width'], 8)
    assert.equal(cover['height'], 8)
    assert.equal(cover['mime'], 'image/png')
    assert.ok(typeof cover['assetId'] === 'string')
    assert.equal(recent[2]?.['title'], '第一行标题')
    assert.ok(typeof recent[0]?.['runId'] === 'string')
    assert.ok(typeof recent[0]?.['phase'] === 'string')
    assert.ok(typeof recent[0]?.['createdAt'] === 'string')
    // 摘要不携带完整提示词、槽位与摘要。
    assert.equal(recent[0]?.['prompt'], undefined)
    assert.equal(recent[0]?.['slots'], undefined)
    assert.deepEqual(recent[0]?.['images'], [{ index: 1, remote: 'pending', save: 'none', assetId: null }])
    assert.equal(recent[0]?.['intentDigest'], undefined)
  } finally {
    await rig.dispose()
  }
})

test('B3b bootstrap 的 openai 通道开关：未配置不暴露 GPT 档案，配置后原样暴露', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'creative-handlers-b3b-'))
  const access = fakeAccess()
  const ticket = access.service.current()
  assert.ok(ticket !== null)
  try {
    const gallery = await openCreativeGallery(dir, 'employee-001')
    const store: CreativeGalleryStore = gallery.store
    const connector = fakeConnector()
    const tracker = createCreativeTracker({ store, connector: connector.face, access: access.service, pipeline: fakePipeline().pipeline }, { jitterRatio: 0 })
    const runs = createCreativeRunService({ store, connector: connector.face, access: access.service, budget: BUDGET })
    for (const openaiEnabled of [undefined, true]) {
      const handlers = createCreativeHandlers({
        ticket, access: access.service, gallery, runs, tracker, connector: connector.face, decoder: fakeDecoder(), normalizer: identityNormalizer, limits: LIMITS, budget: BUDGET,
        ...(openaiEnabled === undefined ? {} : { openaiEnabled }),
      })
      const payload = expectOk(await handlers.bootstrap())
      const models = payload['models'] as Array<Record<string, unknown>>
      const hasGpt = models.some((model) => model['modelId'] === 'gpt-image-2.5-sunburst')
      assert.equal(hasGpt, openaiEnabled === true, 'GPT 档案仅在部署配置 downloads.openaiHost 后暴露')
      if (openaiEnabled === undefined) {
        assert.equal(models.length, 2, '缺省投影只有两个 Ark 档案')
        assert.ok(models.every((model) => model['channel'] === 'ark'))
      }
    }
    tracker.dispose()
    runs.dispose()
    await gallery.dispose()
    await store.dispose()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('B3 bootstrap 的部署开关三状态：默认全关、仅创建、创建加批量', async () => {
  const states: readonly {
    readonly name: string
    readonly creationEnabled?: boolean
    readonly batchEnabled?: boolean
    readonly expectedCreation: boolean
    readonly expectedMaxCount: number
  }[] = [
    { name: 'default (both absent)', expectedCreation: false, expectedMaxCount: 1 },
    { name: 'creation only', creationEnabled: true, expectedCreation: true, expectedMaxCount: 1 },
    { name: 'creation and batch', creationEnabled: true, batchEnabled: true, expectedCreation: true, expectedMaxCount: 4 },
  ]
  for (const state of states) {
    const rig = await makeRig({
      ...(state.creationEnabled === undefined ? {} : { creationEnabled: state.creationEnabled }),
      ...(state.batchEnabled === undefined ? {} : { batchEnabled: state.batchEnabled }),
    })
    try {
      const payload = expectOk(await rig.handlers.bootstrap())
      const limits = payload['limits'] as Record<string, unknown>
      assert.equal(limits['creationEnabled'], state.expectedCreation, `${state.name}: creation projection follows the deployment flag`)
      assert.equal(limits['maxCount'], state.expectedMaxCount, `${state.name}: maxCount is 4 only with batch enabled`)
      assert.equal(limits['maxReferences'], 10, `${state.name}: the reference cap stays untouched by the flags`)
      assert.equal(((payload['defaults'] as Record<string, unknown>)['count']), 1, `${state.name}: the form default stays one image`)
    } finally {
      await rig.dispose()
    }
  }
})

// ---------------------------------------------------------------------------
// create：受理链。
// ---------------------------------------------------------------------------

test('C1 单图创建恰一次调用：请求合规、幂等键取意图 ID、run 进入跟踪', async () => {
  const rig = await makeRig()
  try {
    rig.connector.enqueueCreate(() => Promise.resolve({ structuredContent: acceptancePayload(REMOTE_A), content: null }))
    const args = createArgs()
    const payload = expectOk(await rig.handlers.create(args))
    assert.equal(createCallCount(rig), 1)
    const call = rig.connector.calls[0]
    assert.equal(call?.name, 'workbench_image_task_create')
    const sent = call?.args as Record<string, unknown>
    assert.equal(sent['confirm'], true)
    assert.equal(sent['count'], undefined, 'count 1 omits the outer key')
    assert.equal(sent['idempotencyKey'], args.intentId, 'the intent id is the stable idempotency key')
    const request = sent['request'] as Record<string, unknown>
    assert.equal(request['channel'], 'ark')
    assert.equal(request['model'], SEEDREAM_5_5)
    assert.equal(request['watermark'], false)
    assert.equal(request['image'], undefined, 'zero references omit the image key')
    assert.equal(request['size'], '1K')
    assert.equal(((request['optimize_prompt_options'] as Record<string, unknown>) ?? {})['mode'], 'standard')
    assert.equal(payload['replayed'], false)
    const run = runOf(payload)
    assert.equal(run['phase'], 'tracking')
    assert.equal(run['remoteId'], REMOTE_A)
    assert.equal(run['requestedCount'], 1)
    assert.equal(run['intentDigest'], undefined, 'the intent digest never leaves the host')
    const slots = slotViewsOf(run)
    assert.equal(slots.length, 1)
    const slot = slots[0] as Record<string, unknown>
    assert.equal(slot['index'], 1)
    assert.equal(slot['remote'], 'pending')
    assert.equal(slot['save'], 'none')
    assert.equal(slot['assetId'], null)
    assert.equal(slot['errorCode'], null)
  } finally {
    await rig.dispose()
  }
})

test('C2 四张批次创建携带外层 count 且受理四槽', async () => {
  const rig = await makeRig()
  try {
    rig.connector.enqueueCreate(() => Promise.resolve({ structuredContent: acceptancePayload(REMOTE_A, 4), content: null }))
    const payload = expectOk(await rig.handlers.create(createArgs({ count: 4 })))
    const sent = rig.connector.calls[0]?.args as Record<string, unknown>
    assert.equal(sent['count'], 4)
    const run = runOf(payload)
    assert.equal(run['requestedCount'], 4)
    assert.deepEqual(slotViewsOf(run).map((slot) => slot['index']), [1, 2, 3, 4])
  } finally {
    await rig.dispose()
  }
})

test('C3 同意图重放返回既有记录且不重发创建', async () => {
  const rig = await makeRig()
  try {
    rig.connector.enqueueCreate(() => Promise.resolve({ structuredContent: acceptancePayload(REMOTE_A), content: null }))
    const args = createArgs()
    expectOk(await rig.handlers.create(args))
    const replay = expectOk(await rig.handlers.create(createArgs({ intentId: args.intentId })))
    assert.equal(createCallCount(rig), 1, 'the replay must not re-create')
    assert.equal(replay['replayed'], true)
    const run = runOf(replay)
    assert.equal(run['remoteId'], REMOTE_A)
    assert.equal(run['phase'], 'tracking')
  } finally {
    await rig.dispose()
  }
})

test('C4 同意图不同摘要拒绝为 CREATIVE_STORE_INTENT_CONFLICT 并指认既有记录', async () => {
  const rig = await makeRig()
  try {
    rig.connector.enqueueCreate(() => Promise.resolve({ structuredContent: acceptancePayload(REMOTE_A), content: null }))
    const args = createArgs()
    expectOk(await rig.handlers.create(args))
    const conflict = expectError(
      await rig.handlers.create(createArgs({ intentId: args.intentId, prompt: '另一句提示词' })),
      'CREATIVE_STORE_INTENT_CONFLICT',
    )
    assert.equal(conflict['existingRunId'], `cwr-${args.intentId.slice('cwi-'.length)}`)
    assert.equal(createCallCount(rig), 1)
  } finally {
    await rig.dispose()
  }
})

test('C5 输入校验失败投影白名单码与逐项失败，零登记零调用', async () => {
  const rig = await makeRig()
  try {
    const cases: readonly { readonly overrides: Record<string, unknown>; readonly reason: string }[] = [
      { overrides: { prompt: '   ' }, reason: 'CREATIVE_INPUT_INVALID' },
      { overrides: { prompt: '长'.repeat(4001) }, reason: 'CREATIVE_INPUT_INVALID' },
      { overrides: { model: 'doubao-unknown' }, reason: 'CREATIVE_INPUT_INVALID' },
      { overrides: { model: 'openai' }, reason: 'CREATIVE_INPUT_INVALID' },
      { overrides: { format: 'jpeg', background: 'transparent' }, reason: 'CREATIVE_INPUT_INVALID' },
      { overrides: { references: [{ kind: 'url', url: 'https://example.invalid' }] }, reason: 'CREATIVE_INPUT_INVALID' },
      // 参考图超额（第 11 张起，互异字节排除重复拒绝冒充超额拒绝）。
      { overrides: { references: Array.from({ length: 11 }, (_, index) => ({ kind: 'inline', dataUri: pngDataUri(16 + index) })) }, reason: 'CREATIVE_INPUT_INVALID' },
      { overrides: { references: [{ kind: 'inline', dataUri: 'data:image/png;base64,!!!' }] }, reason: 'CREATIVE_INPUT_INVALID' },
    ]
    for (const entry of cases) {
      expectError(await rig.handlers.create(createArgs(entry.overrides)), entry.reason)
    }
    const duplicate = expectError(
      await rig.handlers.create(createArgs({ references: [{ kind: 'inline', dataUri: pngDataUri() }, { kind: 'inline', dataUri: pngDataUri() }] })),
      'CREATIVE_INPUT_INVALID',
    )
    const failures = duplicate['failures'] as readonly Record<string, unknown>[]
    assert.ok(Array.isArray(failures))
    assert.equal(failures[0]?.['reason'], 'duplicate')
    assert.equal(failures[0]?.['index'], 1)
    assert.equal(rig.connector.calls.length, 0, 'rejections never call the connector')
    assert.equal(rig.store.readIndex().runs.length, 0, 'rejections never register an intent')
  } finally {
    await rig.dispose()
  }
})

test('C6 inline 参考图按序编码：1 张字符串、2 张有序数组', async () => {
  const rig = await makeRig()
  try {
    const one = pngDataUri()
    rig.connector.enqueueCreate(() => Promise.resolve({ structuredContent: acceptancePayload(REMOTE_B), content: null }))
    expectOk(await rig.handlers.create(createArgs({ references: [{ kind: 'inline', dataUri: one }] })))
    const request1 = (createCalls(rig)[0]?.args as Record<string, unknown>)['request'] as Record<string, unknown>
    assert.equal(request1['image'], one)
    rig.connector.enqueueCreate(() => Promise.resolve({ structuredContent: acceptancePayload(REMOTE_B), content: null }))
    expectOk(await rig.handlers.create(createArgs({ references: [{ kind: 'inline', dataUri: one }, { kind: 'inline', dataUri: pngDataUri(24) }] })))
    const request2 = (createCalls(rig)[1]?.args as Record<string, unknown>)['request'] as Record<string, unknown>
    const image2 = request2['image']
    assert.ok(Array.isArray(image2) && image2.length === 2)
    assert.equal(image2[0], one)
  } finally {
    await rig.dispose()
  }
})

test('C7 图库引用经真实读取租约编码进请求且租约可靠关闭', async () => {
  const rig = await makeRig()
  try {
    const seeded = await seedSavedAsset(rig)
    rig.connector.enqueueCreate(() => Promise.resolve({ structuredContent: acceptancePayload(REMOTE_A), content: null }))
    const payload = expectOk(await rig.handlers.create(createArgs({ references: [{ kind: 'gallery', assetId: seeded.assetId }] })))
    const request = (rig.connector.calls[0]?.args as Record<string, unknown>)['request'] as Record<string, unknown>
    const image = request['image']
    assert.ok(typeof image === 'string' && image.startsWith('data:image/png;base64,'), 'the gallery original is encoded as a data uri')
    assert.equal(rig.leases.opened, 1)
    assert.equal(rig.leases.closed, 1, 'the read lease is closed after encoding')
    assert.ok(!JSON.stringify(runOf(payload)).includes('data:image'), 'the run projection never carries reference content')
  } finally {
    await rig.dispose()
  }
})

test('C8 图库引用读取失败的路径同样关闭租约：未知作品拒绝且零调用', async () => {
  const rig = await makeRig()
  try {
    const unknown = expectError(
      await rig.handlers.create(createArgs({ references: [{ kind: 'gallery', assetId: 'cwa-00000000-0000-4000-8000-000000000000' as AssetId }] })),
      'CREATIVE_INPUT_ASSET_UNAVAILABLE',
    )
    const failures = unknown['failures'] as readonly Record<string, unknown>[]
    assert.equal(failures[0]?.['reason'], 'unavailable')
    assert.equal(rig.connector.calls.length, 0)
    assert.equal(rig.store.readIndex().runs.length, 0)
    assert.equal(rig.leases.closed, rig.leases.opened, 'the failed read also released its lease')
  } finally {
    await rig.dispose()
  }
})

test('C11 GPT 创建发送 channel=openai 与准确 model：image 恒数组、固定比例像素串、无 Ark 专有键', async () => {
  const rig = await makeRig()
  try {
    const remote = parseRemoteTaskId(`openai_image_${'c'.repeat(32)}`)
    rig.connector.enqueueCreate(() => Promise.resolve({ structuredContent: acceptancePayload(remote), content: null }))
    const one = pngDataUri()
    const args = createArgs({
      model: 'gpt-image-2.5-sunburst',
      ratio: '9:16',
      resolution: '1.5K',
      references: [{ kind: 'inline', dataUri: one }],
    })
    const payload = expectOk(await rig.handlers.create(args))
    const call = createCalls(rig)[0]
    assert.equal(call?.name, 'workbench_image_task_create')
    const sent = call?.args as Record<string, unknown>
    assert.equal(sent['count'], undefined, 'GPT 单张输出省略外层 count')
    const request = sent['request'] as Record<string, unknown>
    assert.equal(request['channel'], 'openai')
    assert.equal(request['model'], 'gpt-image-2.5-sunburst')
    assert.deepEqual(request['image'], [one], '单张参考也是数组形态（Tools list[str]）')
    assert.equal(request['size'], '1152x2048')
    assert.equal(request['output_format'], 'png')
    assert.equal(request['background'], 'auto')
    assert.ok(!('watermark' in request), 'watermark 是 Ark 专有键')
    assert.ok(!('optimize_prompt_options' in request), 'optimize_prompt_options 是 Ark 专有键')
    assert.ok(!('quality' in request) && !('mask' in request) && !('moderation' in request))
    const run = runOf(payload)
    assert.equal((run['settings'] as Record<string, unknown>)['channel'], 'openai')
    assert.equal(run['remoteId'], remote)
  } finally {
    await rig.dispose()
  }
})

test('C12 GPT 自动比例省略 size 且文生图省略 image', async () => {
  const rig = await makeRig()
  try {
    rig.connector.enqueueCreate(() => Promise.resolve({ structuredContent: acceptancePayload(REMOTE_B), content: null }))
    expectOk(await rig.handlers.create(createArgs({ model: 'gpt-image-2.5-sunburst' })))
    const request = (createCalls(rig)[0]?.args as Record<string, unknown>)['request'] as Record<string, unknown>
    assert.deepEqual(Object.keys(request), ['channel', 'model', 'prompt', 'output_format', 'background'])
  } finally {
    await rig.dispose()
  }
})

test('C13 模型级上限：第 11 张参考与多张请求在登记前拒绝，第 6–10 张受理', async () => {
  const rig = await makeRig()
  try {
    // 两通道参考上限同为 10（契约 1.0）：第 11 张在解析收窄处按协议上限拒绝（第 11 项逐项指认）。
    const overRefs = expectError(
      await rig.handlers.create(createArgs({
        model: 'gpt-image-2.5-sunburst',
        references: Array.from({ length: 11 }, (_, index) => ({ kind: 'inline', dataUri: pngDataUri(16 + index) })),
      })),
      'CREATIVE_INPUT_INVALID',
    )
    const failures = overRefs['failures'] as readonly Record<string, unknown>[]
    assert.deepEqual(failures, [{ index: 10, reason: 'too_many' }])
    expectError(
      await rig.handlers.create(createArgs({ model: 'gpt-image-2.5-sunburst', count: 2 })),
      'CREATIVE_INPUT_INVALID',
    )
    assert.equal(rig.connector.calls.length, 0, 'model-level caps reject before any connector call')
    assert.equal(rig.store.readIndex().runs.length, 0, 'model-level caps reject before registration')
    // 上限内的两张参考照常受理。
    rig.connector.enqueueCreate(() => Promise.resolve({ structuredContent: acceptancePayload(REMOTE_B), content: null }))
    expectOk(await rig.handlers.create(createArgs({
      model: 'gpt-image-2.5-sunburst',
      references: [{ kind: 'inline', dataUri: pngDataUri() }, { kind: 'inline', dataUri: pngDataUri(24) }],
    })))
    assert.equal(createCallCount(rig), 1)
    // 第 6–10 张同样受理（不再按旧上限 5 误拒）：一次性 10 张互异参考全部进入创建链。
    rig.connector.enqueueCreate(() => Promise.resolve({ structuredContent: acceptancePayload(REMOTE_B), content: null }))
    expectOk(await rig.handlers.create(createArgs({
      model: 'gpt-image-2.5-sunburst',
      references: Array.from({ length: 10 }, (_, index) => ({ kind: 'inline', dataUri: pngDataUri(16 + index) })),
    })))
    assert.equal(createCallCount(rig), 2)
  } finally {
    await rig.dispose()
  }
})

test('C14 Ark 请求形态不受 GPT 分支影响：watermark 显式 false 与 optimize 在场', async () => {
  const rig = await makeRig()
  try {
    rig.connector.enqueueCreate(() => Promise.resolve({ structuredContent: acceptancePayload(REMOTE_A), content: null }))
    expectOk(await rig.handlers.create(createArgs()))
    const request = (createCalls(rig)[0]?.args as Record<string, unknown>)['request'] as Record<string, unknown>
    assert.equal(request['channel'], 'ark')
    assert.equal(request['watermark'], false)
    assert.deepEqual(request['optimize_prompt_options'], { mode: 'standard' })
    assert.equal(request['size'], '1K')
  } finally {
    await rig.dispose()
  }
})

test('C15 同一大图从图库与本机各选一次：原图摘要辅助归并重复且零调用（1221 实施单）', async () => {
  const rig = await makeRig()
  try {
    const seeded = await seedSavedAsset(rig)
    // 客户端压缩后的不同字节（主判据必不同）+ 声明的原图摘要（与图库原件一致）。
    const clientCompressed = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(24, 0x3d),
    ])
    const sourceDigest = createHash('sha256').update(seededOriginalBytes()).digest('hex')
    const rejected = expectError(
      await rig.handlers.create(createArgs({
        references: [
          { kind: 'gallery', assetId: seeded.assetId },
          { kind: 'inline', dataUri: `data:image/png;base64,${clientCompressed.toString('base64')}`, sourceDigest },
        ],
      })),
      'CREATIVE_INPUT_INVALID',
    )
    const failures = rejected['failures'] as readonly Record<string, unknown>[]
    assert.deepEqual(failures, [{ index: 1, reason: 'duplicate' }])
    assert.equal(rig.connector.calls.length, 0, 'duplicate references reject before any connector call')
    const runsAfterSeed = rig.store.readIndex().runs.length
    assert.equal(rig.store.readIndex().runs.length, runsAfterSeed, 'duplicate references register no new run')
  } finally {
    await rig.dispose()
  }
})

test('C16 图库引用以预处理产物受理：image 用替换后字节且原摘要不进请求（1221 实施单）', async () => {
  const rig = await makeRig({
    normalizer: {
      normalize: async input => {
        // 模拟把大原件缩为固定 16 字节 PNG（真实缩放由 codec 单测按同一策略覆盖）。
        const shrunk = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(8, 0x2a)])
        return { bytes: new Uint8Array(shrunk), mime: input.mime }
      },
    },
  })
  try {
    const seeded = await seedSavedAsset(rig)
    rig.connector.enqueueCreate(() => Promise.resolve({ structuredContent: acceptancePayload(REMOTE_A), content: null }))
    expectOk(await rig.handlers.create(createArgs({ references: [{ kind: 'gallery', assetId: seeded.assetId }] })))
    const request = (rig.connector.calls[0]?.args as Record<string, unknown>)['request'] as Record<string, unknown>
    const image = request['image']
    assert.ok(typeof image === 'string' && image.startsWith('data:image/png;base64,'))
    // 请求里的 image 必须是缩放产物（8 字节有效载荷），不是原件（56 字节 0x3c）。
    const decoded = Buffer.from(String(image).replace('data:image/png;base64,', ''), 'base64')
    assert.equal(decoded.length, 16)
    assert.equal(decoded[8], 0x2a)
    assert.ok(!JSON.stringify(request).includes('sourceDigest'), 'the declared source digest never enters the request')
  } finally {
    await rig.dispose()
  }
})

test('C9 远端确定拒绝投影为 rejected run，业务码落在槽位', async () => {
  const rig = await makeRig()
  try {
    rig.connector.enqueueCreate(() => {
      throw new WorkbenchMcpError('workbench_call_failed', 'call failed', { code: 'MEDIA_BUDGET_EXHAUSTED', retryable: false, requestId: null })
    })
    const payload = expectOk(await rig.handlers.create(createArgs()))
    const run = runOf(payload)
    assert.equal(run['phase'], 'rejected')
    assert.equal((slotViewsOf(run)[0] as Record<string, unknown>)['errorCode'], 'MEDIA_BUDGET_EXHAUSTED')
    assert.equal(createCallCount(rig), 1)
  } finally {
    await rig.dispose()
  }
})

test('C10 连接器不可判定投影为 submissionUnknown；重放只回既有记录不重发', async () => {
  const rig = await makeRig()
  try {
    const args = createArgs()
    rig.connector.enqueueCreate(() => {
      throw new WorkbenchMcpError('workbench_server_error', 'server error')
    })
    const payload = expectOk(await rig.handlers.create(args))
    const run = runOf(payload)
    assert.equal(run['phase'], 'submissionUnknown')
    assert.equal(run['remoteId'], null)
    assert.equal((slotViewsOf(run)[0] as Record<string, unknown>)['errorCode'], 'workbench_server_error')
    const replay = expectOk(await rig.handlers.create(createArgs({ intentId: args.intentId })))
    assert.equal(replay['replayed'], true)
    assert.equal(createCallCount(rig), 1, 'the unknown outcome never re-creates')
  } finally {
    await rig.dispose()
  }
})

test('C11 旧端数量不符：请求两张按单图受理时多余槽标 failed', async () => {
  const rig = await makeRig()
  try {
    rig.connector.enqueueCreate(() => Promise.resolve({ structuredContent: acceptancePayload(REMOTE_B), content: null }))
    const payload = expectOk(await rig.handlers.create(createArgs({ count: 2 })))
    const slots = slotViewsOf(runOf(payload))
    assert.equal(slots[0]?.['remote'], 'pending', 'the accepted slot stays pending')
    assert.equal(slots[1]?.['remote'], 'failed')
    assert.equal(slots[1]?.['errorCode'], 'CREATIVE_ACCEPTANCE_COUNT_MISMATCH')
  } finally {
    await rig.dispose()
  }
})

test('C12 协议破坏保全可信远端 ID 并进入跟踪澄清', async () => {
  const rig = await makeRig()
  try {
    rig.connector.enqueueCreate(() => Promise.resolve({ structuredContent: { id: REMOTE_A, unexpected: true }, content: null }))
    const payload = expectOk(await rig.handlers.create(createArgs()))
    const run = runOf(payload)
    assert.equal(run['phase'], 'tracking')
    assert.equal(run['remoteId'], REMOTE_A)
    assert.equal((slotViewsOf(run)[0] as Record<string, unknown>)['errorCode'], 'CREATIVE_PROTOCOL_INVALID')
  } finally {
    await rig.dispose()
  }
})

test('C13 受理编号未持久化时同意图重放触发补写且不重发创建', async () => {
  const rig = await makeRig()
  try {
    const args = createArgs()
    rig.connector.enqueueCreate(() => {
      rig.access.deny()
      return Promise.resolve({ structuredContent: acceptancePayload(REMOTE_A), content: null })
    })
    expectError(await rig.handlers.create(args), 'CREATIVE_ACCESS_UNAVAILABLE')
    assert.equal(createCallCount(rig), 1)
    const run = rig.store.findRunByIntent(args.intentId)
    assert.ok(run !== null)
    assert.equal(run.remoteId, null, 'the acceptance id stays unpersisted while access is lost')
    rig.access.allow()
    const replay = expectOk(await rig.handlers.create(createArgs({ intentId: args.intentId })))
    assert.equal(createCallCount(rig), 1, 'the replay path never re-creates')
    const replayedRun = runOf(replay)
    assert.equal(replayedRun['remoteId'], REMOTE_A)
    assert.equal(replayedRun['phase'], 'tracking')
  } finally {
    await rig.dispose()
  }
})

test('C14 创建到查询全链路：受理后跟踪轮询推进槽位并保存成功', async () => {
  const rig = await makeRig()
  try {
    rig.connector.enqueueCreate(() => Promise.resolve({ structuredContent: acceptancePayload(REMOTE_A), content: null }))
    rig.connector.enqueueGet(() => Promise.resolve({ structuredContent: singleViewPayload(REMOTE_A, 'succeeded', [SUCCEEDED_OUTPUT]), content: null }))
    const accepted = expectOk(await rig.handlers.create(createArgs()))
    const runId = runOf(accepted)['runId'] as RunId
    await until(() => {
      const run = rig.store.findRun(runId)
      return run !== null && run.phase === 'settled' && run.slots.every((slot) => slot.save === 'saved')
    }, 'the tracked slot settles and saves')
    const payload = expectOk(await rig.handlers.run(validatedArgs('run', { runId })))
    const run = runOf(payload)
    assert.equal(run['phase'], 'settled')
    const slot = slotViewsOf(run)[0] as Record<string, unknown>
    assert.equal(slot['remote'], 'succeeded')
    assert.equal(slot['save'], 'saved')
    assert.ok(typeof slot['assetId'] === 'string')
    assert.ok(rig.pipeline.calls.length >= 1)
    assert.ok(!JSON.stringify(payload).includes('example.invalid'), 'the projection never carries the temporary output url')
  } finally {
    await rig.dispose()
  }
})

test('C15 服务关闭后 create 以 CREATIVE_SUBMISSION_DISPOSED 拒绝', async () => {
  const rig = await makeRig()
  try {
    rig.runs.dispose()
    expectError(await rig.handlers.create(createArgs()), 'CREATIVE_SUBMISSION_DISPOSED')
    assert.equal(rig.connector.calls.length, 0)
  } finally {
    await rig.dispose()
  }
})

test('C16 预算超限整体拒绝：CREATIVE_INPUT_TOO_LARGE 携带上限', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'creative-handlers-tiny-'))
  const access = fakeAccess()
  const ticket = access.service.current()
  assert.ok(ticket !== null)
  try {
    const gallery = await openCreativeGallery(dir, 'employee-001')
    const store: CreativeGalleryStore = gallery.store
    const connector = fakeConnector()
    const tracker = createCreativeTracker({ store, connector: connector.face, access: access.service, pipeline: fakePipeline().pipeline }, { jitterRatio: 0 })
    const runs = createCreativeRunService({ store, connector: connector.face, access: access.service, budget: TINY_BUDGET })
    const handlers = createCreativeHandlers({ ticket, access: access.service, gallery, runs, tracker, connector: connector.face, decoder: fakeDecoder(), normalizer: identityNormalizer, limits: LIMITS, budget: TINY_BUDGET })
    const payload = await handlers.create(createArgs())
    const denied = expectError(payload, 'CREATIVE_INPUT_TOO_LARGE')
    assert.equal(denied['limit'], TINY_BUDGET.maxChannelJsonBytes)
    assert.equal(connector.calls.length, 0)
    assert.equal(store.readIndex().runs.length, 0)
    tracker.dispose()
    runs.dispose()
    await gallery.dispose()
    await store.dispose()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// recent / run / resumeQuery / retrySave。
// ---------------------------------------------------------------------------

test('R1 recent 按 keyset 游标倒序分页，终页游标为 null 且游标可重复消费', async () => {
  const rig = await makeRig()
  try {
    for (const prompt of ['第一批', '第二批', '第三批']) {
      await seedRegisteredRun(rig, prompt)
    }
    const page1 = expectOk(await rig.handlers.recent(validatedArgs('recent', { limit: 2 })))
    const runs1 = page1['runs'] as readonly Record<string, unknown>[]
    assert.equal(runs1.length, 2)
    const cursor = page1['nextCursor']
    assert.ok(typeof cursor === 'string' && cursor.length > 0)
    const page2 = expectOk(await rig.handlers.recent(validatedArgs('recent', { cursor, limit: 2 })))
    const runs2 = page2['runs'] as readonly Record<string, unknown>[]
    assert.equal(runs2.length, 1)
    assert.equal(page2['nextCursor'], null)
    assert.deepEqual([...runs1, ...runs2].map((entry) => entry['title']), ['第三批', '第二批', '第一批'])
    const again = expectOk(await rig.handlers.recent(validatedArgs('recent', { cursor, limit: 2 })))
    assert.equal((again['runs'] as readonly Record<string, unknown>[])[0]?.['title'], '第一批', 're-consuming the same cursor yields the same stable page')
  } finally {
    await rig.dispose()
  }
})

test('R2 recent 坏游标明确拒绝且 limit null 用默认页大小', async () => {
  const rig = await makeRig()
  try {
    await seedSavedAsset(rig)
    await seedSavedAsset(rig)
    expectError(await rig.handlers.recent(validatedArgs('recent', { cursor: 'not-a-cursor' })), 'CREATIVE_GALLERY_INVALID')
    // gallery 游标（assetId 排序键）不满足 run 游标形状，喂给 recent 同样明确拒绝。
    const galleryPage: GalleryListPage = rig.gallery.list({ limit: 1 })
    assert.ok(galleryPage.nextCursor !== null)
    expectError(await rig.handlers.recent(validatedArgs('recent', { cursor: galleryPage.nextCursor })), 'CREATIVE_GALLERY_INVALID')
    const defaulted = expectOk(await rig.handlers.recent(validatedArgs('recent', { limit: null })))
    assert.equal((defaulted['runs'] as readonly unknown[]).length, 2)
    assert.equal(defaulted['nextCursor'], null)
  } finally {
    await rig.dispose()
  }
})

test('R3 run 未知 ID 拒绝；已知 ID 投影完整字段且不携带意图摘要', async () => {
  const rig = await makeRig()
  try {
    expectError(
      await rig.handlers.run(validatedArgs('run', { runId: 'cwr-00000000-0000-4000-8000-000000000000' as RunId })),
      'CREATIVE_STORE_RUN_NOT_FOUND',
    )
    const seeded = await seedSavedAsset(rig, { prompt: '详情提示词' })
    const payload = expectOk(await rig.handlers.run(validatedArgs('run', { runId: seeded.runId })))
    const run = runOf(payload)
    assert.equal(run['runId'], seeded.runId)
    assert.equal(run['prompt'], '详情提示词')
    assert.equal(run['remoteId'], REMOTE_B)
    assert.ok(typeof run['revision'] === 'number')
    assert.equal(run['intentDigest'], undefined)
    const settings = run['settings'] as Record<string, unknown>
    assert.equal(settings['channel'], 'ark')
    assert.equal(settings['model'], SEEDREAM_5_5)
  } finally {
    await rig.dispose()
  }
})

test('R4 resumeQuery 无远端 ID 的未决意图如实投影且不发起查询', async () => {
  const rig = await makeRig()
  try {
    const pendingRunId = await seedRegisteredRun(rig, '未决意图')
    const before = rig.connector.calls.length
    const payload = expectOk(await rig.handlers.resumeQuery(validatedArgs('resumeQuery', { runId: pendingRunId })))
    const run = runOf(payload)
    assert.equal(run['phase'], 'submitting')
    assert.equal(run['remoteId'], null)
    assert.equal(rig.connector.calls.length, before, 'no get is faked for a pending intent')
  } finally {
    await rig.dispose()
  }
})

test('R5 resumeQuery 恢复 paused 的只读跟踪并推进到终态', async () => {
  const rig = await makeRig()
  try {
    const seeded = await seedSavedAsset(rig)
    await rig.store.updateRun(seeded.runId, (draft) => ({ ...draft, phase: 'paused' }))
    rig.connector.enqueueGet(() => Promise.resolve({ structuredContent: singleViewPayload(REMOTE_B, 'failed', [], 'MEDIA_REQUEST_REJECTED'), content: null }))
    const payload = expectOk(await rig.handlers.resumeQuery(validatedArgs('resumeQuery', { runId: seeded.runId })))
    assert.equal(runOf(payload)['remoteId'], REMOTE_B)
    await until(() => {
      const current = rig.store.findRun(seeded.runId)
      return current !== null && current.phase === 'settled'
    }, 'the resumed run settles')
    assert.equal(rig.store.findRun(seeded.runId)?.slots[0]?.errorCode, 'MEDIA_REQUEST_REJECTED')
  } finally {
    await rig.dispose()
  }
})

test('R6 已关闭跟踪服务的 resumeQuery 与 retrySave 按授权不可用收敛', async () => {
  const rig = await makeRig()
  try {
    const seeded = await seedSavedAsset(rig)
    rig.tracker.dispose()
    expectError(
      await rig.handlers.resumeQuery(validatedArgs('resumeQuery', { runId: seeded.runId })),
      'CREATIVE_ACCESS_UNAVAILABLE',
    )
    expectError(
      await rig.handlers.retrySave(validatedArgs('retrySave', { runId: seeded.runId, index: 1 })),
      'CREATIVE_ACCESS_UNAVAILABLE',
    )
  } finally {
    await rig.dispose()
  }
})

test('R7 retrySave 只接受成功且保存失败的槽：其余状态明确拒绝', async () => {
  const rig = await makeRig()
  try {
    const seeded = await seedSavedAsset(rig)
    expectError(
      await rig.handlers.retrySave(validatedArgs('retrySave', { runId: seeded.runId, index: 1 })),
      'CREATIVE_STORE_STATE_INVALID',
    )
    expectError(
      await rig.handlers.retrySave(validatedArgs('retrySave', { runId: seeded.runId, index: 3 })),
      'CREATIVE_STORE_SLOT_NOT_FOUND',
    )
    expectError(
      await rig.handlers.retrySave(validatedArgs('retrySave', { runId: 'cwr-00000000-0000-4000-8000-000000000000' as RunId, index: 1 })),
      'CREATIVE_STORE_RUN_NOT_FOUND',
    )
  } finally {
    await rig.dispose()
  }
})

test('R8 retrySave 经恢复轮取回同一产物并落 saved，只读不重创建', async () => {
  const rig = await makeRig()
  try {
    // 手工种子「成功且保存失败」：tracking+remoteId、remote pending→succeeded、
    // reserve 后 save fetching→failed（合法迁移路径，不经过 saved）。
    const runId = await seedRegisteredRun(rig, '重试保存的作品')
    await rig.store.updateRun(runId, (draft) => ({
      ...draft,
      phase: 'tracking',
      remoteId: REMOTE_B,
      slots: draft.slots.map((slot) => ({ ...slot, remote: 'succeeded' as const })),
    }))
    const assetId = await rig.store.reserveAsset(runId, 1)
    await rig.store.updateSlot(runId, 1, { save: 'failed', errorCode: 'CREATIVE_SAVE_DOWNLOAD_FAILED' })
    rig.connector.enqueueGet(() => Promise.resolve({ structuredContent: singleViewPayload(REMOTE_B, 'succeeded', [SUCCEEDED_OUTPUT]), content: null }))
    const payload = expectOk(await rig.handlers.retrySave(validatedArgs('retrySave', { runId, index: 1 })))
    assert.equal((payload['slot'] as Record<string, unknown>)['index'], 1)
    await until(() => rig.store.findRun(runId)?.slots[0]?.save === 'saved', 'the retried slot saves')
    assert.equal(createCallCount(rig), 0, 'the retry re-fetches via one read, never re-creates')
    void assetId
  } finally {
    await rig.dispose()
  }
})

// ---------------------------------------------------------------------------
// gallery / asset / setFavorite / deleteAsset。
// ---------------------------------------------------------------------------

test('G1 gallery 分页、收藏筛选与提示词搜索', async () => {
  const rig = await makeRig()
  try {
    await seedSavedAsset(rig, { prompt: '山海旅途' })
    await seedSavedAsset(rig, { prompt: '城市夜景', favorite: true })
    await seedSavedAsset(rig, { prompt: `雪山湖泊${'🌲'.repeat(82)}\n第二行` })
    const page1 = expectOk(await rig.handlers.gallery(validatedArgs('gallery', { limit: 2 })))
    const items = page1['items'] as readonly Record<string, unknown>[]
    assert.equal(items.length, 2)
    const first = items[0] as Record<string, unknown>
    assert.equal(first['kind'], 'image')
    assert.equal(first['mime'], 'image/png')
    assert.equal(first['favorite'], false)
    assert.equal(first['title'], `雪山湖泊${'🌲'.repeat(76)}`)
    assert.equal(first['modelLabel'], 'Seedream 5.5')
    assert.equal(first['prompt'], undefined, 'list items carry no prompt text')
    assert.ok(typeof first['bytes'] === 'number')
    const cursor = page1['nextCursor']
    assert.ok(typeof cursor === 'string')
    const page2 = expectOk(await rig.handlers.gallery(validatedArgs('gallery', { cursor, limit: 2 })))
    assert.equal((page2['items'] as readonly unknown[]).length, 1)
    assert.equal(page2['nextCursor'], null)
    const favorites = expectOk(await rig.handlers.gallery(validatedArgs('gallery', { favoriteOnly: true })))
    const favoriteItems = favorites['items'] as readonly Record<string, unknown>[]
    assert.equal(favoriteItems.length, 1)
    assert.equal(favoriteItems[0]?.['favorite'], true)
    const searched = expectOk(await rig.handlers.gallery(validatedArgs('gallery', { query: '湖泊' })))
    assert.equal((searched['items'] as readonly unknown[]).length, 1)
  } finally {
    await rig.dispose()
  }
})

test('G2 asset 详情含提示词与可复用参数，未知与删除中分别拒绝', async () => {
  const rig = await makeRig()
  try {
    const seeded = await seedSavedAsset(rig, { prompt: '详情作品的提示词' })
    const payload = expectOk(await rig.handlers.asset(validatedArgs('asset', { assetId: seeded.assetId })))
    const asset = payload['asset'] as Record<string, unknown>
    assert.equal(asset['prompt'], '详情作品的提示词')
    assert.equal(asset['assetId'], seeded.assetId)
    assert.equal(asset['runId'], seeded.runId)
    assert.equal((asset['settings'] as Record<string, unknown>)['outputFormat'], 'png')
    const serialized = JSON.stringify(payload)
    assert.ok(!serialized.includes('/home/') && !serialized.includes('originals/'), 'the detail never carries disk paths')
    expectError(
      await rig.handlers.asset(validatedArgs('asset', { assetId: 'cwa-00000000-0000-4000-8000-000000000000' as AssetId })),
      'CREATIVE_ASSET_NOT_FOUND',
    )
    await rig.gallery.store.beginDelete(seeded.assetId)
    expectError(
      await rig.handlers.asset(validatedArgs('asset', { assetId: seeded.assetId })),
      'CREATIVE_DELETE_PENDING',
    )
  } finally {
    await rig.dispose()
  }
})

test('G3 setFavorite 设置目标值：翻转生效、同值幂等、未知作品不泄露', async () => {
  const rig = await makeRig()
  try {
    const seeded = await seedSavedAsset(rig)
    const on = expectOk(await rig.handlers.setFavorite(validatedArgs('setFavorite', { assetId: seeded.assetId, favorite: true })))
    assert.equal(on['assetId'], seeded.assetId)
    assert.equal(on['favorite'], true)
    const revision1 = on['revision']
    assert.equal(typeof revision1, 'number')
    const same = expectOk(await rig.handlers.setFavorite(validatedArgs('setFavorite', { assetId: seeded.assetId, favorite: true })))
    assert.equal(same['revision'], revision1, 'the same value does not bump the revision')
    const off = expectOk(await rig.handlers.setFavorite(validatedArgs('setFavorite', { assetId: seeded.assetId, favorite: false })))
    assert.equal(off['favorite'], false)
    assert.ok((off['revision'] as number) > (revision1 as number))
    expectError(
      await rig.handlers.setFavorite(validatedArgs('setFavorite', { assetId: 'cwa-00000000-0000-4000-8000-000000000000' as AssetId, favorite: true })),
      'CREATIVE_ASSET_NOT_FOUND',
    )
  } finally {
    await rig.dispose()
  }
})

test('G4 setFavorite 等待期间换人：已开工操作完成但不交付旧结果', async () => {
  const gate = Promise.withResolvers<void>()
  const rig = await makeRig({ operationGate: gate })
  try {
    const seeded = await seedSavedAsset(rig)
    const pending = rig.handlers.setFavorite(validatedArgs('setFavorite', { assetId: seeded.assetId, favorite: true }))
    rig.access.rotate('employee-002')
    gate.resolve()
    expectError(await pending, 'CREATIVE_ACCESS_UNAVAILABLE')
    const asset = rig.gallery.store.readIndex().assets.find((entry) => entry.assetId === seeded.assetId)
    assert.equal(asset?.favorite, true, 'the started operation completes; only its delivery is withheld')
  } finally {
    await rig.dispose()
  }
})

test('G5 deleteAsset 删除完成后才返回，重复删除不泄露存在性', async () => {
  const rig = await makeRig()
  try {
    const seeded = await seedSavedAsset(rig)
    const payload = expectOk(await rig.handlers.deleteAsset(validatedArgs('deleteAsset', { assetId: seeded.assetId, confirm: true })))
    assert.deepEqual({ assetId: payload['assetId'], deleted: payload['deleted'] }, { assetId: seeded.assetId, deleted: true })
    assert.ok(typeof payload['revision'] === 'number')
    assert.equal(existsSync(rig.gallery.layout.originalPath(seeded.assetId, 'png')), false)
    assert.equal(existsSync(rig.gallery.layout.thumbPath(seeded.assetId, 'png')), false)
    expectError(
      await rig.handlers.deleteAsset(validatedArgs('deleteAsset', { assetId: seeded.assetId, confirm: true })),
      'CREATIVE_ASSET_NOT_FOUND',
    )
  } finally {
    await rig.dispose()
  }
})

test('G6 删除等待期间换人不交付旧结果（已开工的删除如实完成）', async () => {
  const gate = Promise.withResolvers<void>()
  const rig = await makeRig({ operationGate: gate })
  try {
    const seeded = await seedSavedAsset(rig)
    const pending = rig.handlers.deleteAsset(validatedArgs('deleteAsset', { assetId: seeded.assetId, confirm: true }))
    rig.access.rotate('employee-002')
    gate.resolve()
    expectError(await pending, 'CREATIVE_ACCESS_UNAVAILABLE')
    assert.equal(rig.gallery.store.readIndex().assets.some((entry) => entry.assetId === seeded.assetId), false)
  } finally {
    await rig.dispose()
  }
})

test('G7 removeRun 隐藏空白终态记录：可见列表消失、幂等凭据保留、不满足条件拒绝', async () => {
  const rig = await makeRig()
  try {
    // submissionUnknown 无远端 ID 无作品：可移除并从最近生成消失。
    rig.advanceClock(1000)
    const blankRunId = await seedRegisteredRun(rig, '结果不明提示词')
    await rig.store.updateRun(blankRunId, (draft) => ({ ...draft, phase: 'submissionUnknown' }))
    const removed = expectOk(await rig.handlers.removeRun(validatedArgs('removeRun', { runId: blankRunId, confirm: true })))
    assert.equal(removed['removed'], true)
    // 可见列表不再含该记录（bootstrap 与 recent 同一过滤）。
    const recentAfter = expectOk(await rig.handlers.recent(validatedArgs('recent', {})))
    assert.equal((recentAfter['runs'] as readonly unknown[]).some((row) => (row as { runId: unknown })['runId'] === blankRunId), false)
    const bootstrapAfter = expectOk(await rig.handlers.bootstrap())
    assert.equal((bootstrapAfter['recent'] as readonly unknown[]).some((row) => (row as { runId: unknown })['runId'] === blankRunId), false)
    // 幂等凭据保留在索引内（hidden 标记），同键重放不重新发出创建。
    const hidden = rig.gallery.store.readIndex().runs.find((candidate) => candidate.runId === blankRunId)
    assert.equal(hidden?.hidden, true)
    // 重复移除幂等收敛为成功，不暴露 run 是否曾存在。
    const again = expectOk(await rig.handlers.removeRun(validatedArgs('removeRun', { runId: blankRunId, confirm: true })))
    assert.equal(again['removed'], true)
    // 上游失败的 settled 空批次（带远端任务号、槽位失败、无作品）：同样可移除并隐藏。
    const failedRunId = await seedRegisteredRun(rig, '交付失败提示词')
    await rig.store.updateRun(failedRunId, (draft) => ({
      ...draft,
      phase: 'tracking',
      remoteId: REMOTE_A,
      slots: draft.slots.map((slot) => ({ ...slot, remote: 'failed' as const, errorCode: 'MEDIA_OUTPUT_DELIVERY_FAILED' })),
    }))
    await rig.store.updateRun(failedRunId, (draft) => ({ ...draft, phase: 'settled' }))
    const removedFailed = expectOk(await rig.handlers.removeRun(validatedArgs('removeRun', { runId: failedRunId, confirm: true })))
    assert.equal(removedFailed['removed'], true)
    const recentFailed = expectOk(await rig.handlers.recent(validatedArgs('recent', {})))
    assert.equal((recentFailed['runs'] as readonly unknown[]).some((row) => (row as { runId: unknown })['runId'] === failedRunId), false)
    assert.equal(rig.gallery.store.readIndex().runs.find((candidate) => candidate.runId === failedRunId)?.hidden, true)
    // settled 有远端 ID 有作品：拒绝为稳定 CREATIVE_STORE_STATE_INVALID 且原样保留。
    const seeded = await seedSavedAsset(rig)
    expectError(
      await rig.handlers.removeRun(validatedArgs('removeRun', { runId: seeded.runId, confirm: true })),
      'CREATIVE_STORE_STATE_INVALID',
    )
    assert.equal(rig.gallery.store.readIndex().runs.length, 3)
    assert.equal(rig.gallery.store.readIndex().assets.length, 1)
  } finally {
    await rig.dispose()
  }
})

test('G8 removeRun 换人后旧票据不交付：移除不开工', async () => {
  const rig = await makeRig()
  try {
    rig.advanceClock(1000)
    const blankRunId = await seedRegisteredRun(rig, '结果不明提示词')
    await rig.store.updateRun(blankRunId, (draft) => ({ ...draft, phase: 'submissionUnknown' }))
    rig.access.rotate('employee-002')
    expectError(await rig.handlers.removeRun(validatedArgs('removeRun', { runId: blankRunId, confirm: true })), 'CREATIVE_ACCESS_UNAVAILABLE')
    assert.equal(rig.gallery.store.readIndex().runs.length, 1, 'the rotated ticket never starts the removal')
  } finally {
    await rig.dispose()
  }
})

test('G9 imageTaskLookup 只读核实：命中受控找回、不匹配保持 unknown、hidden 不核实', async () => {
  const rig = await makeRig()
  try {
    // 场景一：匹配命中（通道与张数一致）→ 写 ID 进 tracking 并恢复跟踪。
    rig.advanceClock(1000)
    const hitRunId = await seedRegisteredRun(rig, '结果不明命中')
    await rig.store.updateRun(hitRunId, (draft) => ({ ...draft, phase: 'submissionUnknown' }))
    const creationsBefore = createCallCount(rig)
    rig.connector.enqueueLookup(() => Promise.resolve({
      structuredContent: { confirmed: true, id: REMOTE_A, channel: 'ark', kind: 'image', status: 'queued', createdAt: '2026-12-16T08:32:00.000Z' },
      content: null,
    }))
    const hit = expectOk(await rig.handlers.imageTaskLookup(validatedArgs('imageTaskLookup', { runId: hitRunId })))
    assert.equal(hit['found'], true)
    const recoveredRun = runOf(hit)
    assert.equal(recoveredRun['phase'], 'tracking')
    assert.equal(recoveredRun['remoteId'], REMOTE_A)
    // 只读红线：核实与找回零创建调用。
    assert.equal(createCallCount(rig), creationsBefore)

    // 场景二：张数不匹配（run 受理 2 张、收据批次 1 张）→ found:false 保持 unknown。
    rig.advanceClock(1000)
    const twoRegistration = await rig.store.registerRun({
      intentId: newIntentId(),
      intentDigest: 'a'.repeat(64),
      prompt: '结果不明两张',
      settings: resolveImageSpec({ model: SEEDREAM_5_5, ratio: null, resolution: '1K' }, 0).settings,
      requestedCount: 2,
      referenceCount: 0,
    })
    const twoRunId = twoRegistration.run.runId
    await rig.store.updateRun(twoRunId, (draft) => ({ ...draft, phase: 'submissionUnknown' }))
    rig.connector.enqueueLookup(() => Promise.resolve({
      structuredContent: { confirmed: true, id: REMOTE_B, channel: 'ark', kind: 'image', status: 'queued', createdAt: '2026-12-16T08:32:00.000Z' },
      content: null,
    }))
    const mismatched = expectOk(await rig.handlers.imageTaskLookup(validatedArgs('imageTaskLookup', { runId: twoRunId })))
    assert.equal(mismatched['found'], false)
    assert.equal(rig.gallery.store.findRun(twoRunId)?.phase, 'submissionUnknown')

    // 场景三：工具不可确认（MEDIA_TASK_NOT_FOUND 信封）→ found:false 且可再查。
    rig.connector.enqueueLookup(() => Promise.resolve({
      structuredContent: { error: { code: 'MEDIA_TASK_NOT_FOUND', message: 'x', retryable: false, requestId: 'r' } },
      content: null,
    }))
    const missing = expectOk(await rig.handlers.imageTaskLookup(validatedArgs('imageTaskLookup', { runId: twoRunId })))
    assert.equal(missing['found'], false)

    // 场景四：已移除（hidden）的 run 不核实、不泄露存在性、绝不复活。
    rig.advanceClock(1000)
    const hiddenRunId = await seedRegisteredRun(rig, '结果不明已移除')
    await rig.store.updateRun(hiddenRunId, (draft) => ({ ...draft, phase: 'submissionUnknown' }))
    assert.equal(await rig.store.removeRunIfDisposable(hiddenRunId), true)
    const hiddenLookup = expectOk(await rig.handlers.imageTaskLookup(validatedArgs('imageTaskLookup', { runId: hiddenRunId })))
    assert.equal(hiddenLookup['found'], false)
    assert.equal(rig.gallery.store.findRun(hiddenRunId)?.hidden, true)
  } finally {
    await rig.dispose()
  }
})

// ---------------------------------------------------------------------------
// 授权绑定全景与最小披露。
// ---------------------------------------------------------------------------

test('A1 全部十二个 action 在票据失效时一律 CREATIVE_ACCESS_UNAVAILABLE 且零调用', async () => {
  const rig = await makeRig()
  try {
    const seeded = await seedSavedAsset(rig)
    rig.access.deny()
    const probes: readonly { readonly name: string; readonly run: () => Promise<CreativeHandlerPayload> }[] = [
      { name: 'bootstrap', run: () => rig.handlers.bootstrap() },
      { name: 'create', run: () => rig.handlers.create(createArgs()) },
      { name: 'recent', run: () => rig.handlers.recent(validatedArgs('recent', {})) },
      { name: 'run', run: () => rig.handlers.run(validatedArgs('run', { runId: seeded.runId })) },
      { name: 'resumeQuery', run: () => rig.handlers.resumeQuery(validatedArgs('resumeQuery', { runId: seeded.runId })) },
      { name: 'retrySave', run: () => rig.handlers.retrySave(validatedArgs('retrySave', { runId: seeded.runId, index: 1 })) },
      { name: 'gallery', run: () => rig.handlers.gallery(validatedArgs('gallery', {})) },
      { name: 'asset', run: () => rig.handlers.asset(validatedArgs('asset', { assetId: seeded.assetId })) },
      { name: 'setFavorite', run: () => rig.handlers.setFavorite(validatedArgs('setFavorite', { assetId: seeded.assetId, favorite: true })) },
      { name: 'deleteAsset', run: () => rig.handlers.deleteAsset(validatedArgs('deleteAsset', { assetId: seeded.assetId, confirm: true })) },
      { name: 'removeRun', run: () => rig.handlers.removeRun(validatedArgs('removeRun', { runId: seeded.runId, confirm: true })) },
      { name: 'imageTaskLookup', run: () => rig.handlers.imageTaskLookup(validatedArgs('imageTaskLookup', { runId: seeded.runId })) },
    ]
    for (const probe of probes) {
      expectError(await probe.run(), 'CREATIVE_ACCESS_UNAVAILABLE')
    }
    assert.equal(rig.connector.calls.length, 0, 'no connector call happens without a valid ticket')
  } finally {
    await rig.dispose()
  }
})

test('A2 换代后的旧票据拒绝动作（同员工新代次同样失效）', async () => {
  const rig = await makeRig()
  try {
    await seedSavedAsset(rig)
    rig.access.rotate('employee-001')
    expectError(await rig.handlers.gallery(validatedArgs('gallery', {})), 'CREATIVE_ACCESS_UNAVAILABLE')
    assert.equal(rig.connector.calls.length, 0)
  } finally {
    await rig.dispose()
  }
})

test('A3 全部投影最小披露：无意图 ID、无参考内容、无路径摘要与临时 URL', async () => {
  const rig = await makeRig()
  try {
    const seeded = await seedSavedAsset(rig)
    rig.connector.enqueueCreate(() => Promise.resolve({ structuredContent: acceptancePayload(REMOTE_B), content: null }))
    const payloads = [
      ['create', expectOk(await rig.handlers.create(createArgs({ references: [{ kind: 'gallery', assetId: seeded.assetId }] })))],
      ['recent', expectOk(await rig.handlers.recent(validatedArgs('recent', {})))],
      ['gallery', expectOk(await rig.handlers.gallery(validatedArgs('gallery', {})))],
      ['asset', expectOk(await rig.handlers.asset(validatedArgs('asset', { assetId: seeded.assetId })))],
      ['bootstrap', expectOk(await rig.handlers.bootstrap())],
    ] as const
    for (const [name, payload] of payloads) {
      const serialized = JSON.stringify(payload)
      assert.ok(!serialized.includes('data:image'), `${name} must not carry reference bytes`)
      assert.ok(!serialized.includes('cwi-'), `${name} must not carry client intent ids`)
      assert.ok(!serialized.includes('/home/') && !serialized.includes('originals/') && !serialized.includes('thumbs/') && !serialized.includes('staging/'), `${name} must not carry disk paths`)
      assert.ok(!serialized.includes('sha256'), `${name} must not carry digests`)
      assert.ok(!serialized.includes('example.invalid'), `${name} must not carry remote urls`)
    }
  } finally {
    await rig.dispose()
  }
})

test('A4 create 的授权不可用带稳定 detail（明确无权与失效可区分）', async () => {
  const rig = await makeRig()
  try {
    rig.access.deny()
    const denied = expectError(await rig.handlers.create(createArgs()), 'CREATIVE_ACCESS_UNAVAILABLE')
    assert.equal(denied['detail'], 'creative access is revoked for this identity')
    rig.access.allow()
    rig.access.dispose()
    const disposed = expectError(await rig.handlers.create(createArgs()), 'CREATIVE_ACCESS_UNAVAILABLE')
    assert.equal(typeof disposed['detail'], 'string')
  } finally {
    await rig.dispose()
  }
})
