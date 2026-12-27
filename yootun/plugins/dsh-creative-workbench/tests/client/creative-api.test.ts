/**
 * 创作台 client 读取层测试（实施单 §3.7、验收单 H02 的读取部分）：拦在真实
 * api.ts 外侧替换全局 `fetch`，把 Host 成功、HTTP 200 业务错误、413、405/403、
 * 非 JSON、断网与未知协议响应喂给真实 `api.ts → schema.ts`；不 mock 读取层
 * 本身，也不构造永远 resolve 的替身。wire fixture 按 `src/host/handlers.ts`
 * 的真实投影形状构造；路由路径与枚举事实逐一对照 `src/host`（值对齐加
 * `validateActionArgs` 行为对齐），防止 client 独立声明漂移。失败保持可区分：
 * 传输/信封失败收敛 `HostActionError`，成功载荷形状违规抛
 * `CreativeProtocolError`。
 * 运行：`pnpm --filter @yootun/dsh-creative-workbench test`（vitest 段）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HostActionError } from '@yootun/dsh-client-ui-kit/src/host-action.ts'
import {
  CREATIVE_FILE_PATH,
  CREATIVE_HOST_PATH,
  deleteCreativeAsset,
  fetchCreativeAsset,
  fetchCreativeBootstrap,
  fetchCreativeFile,
  fetchCreativeGallery,
  fetchCreativeRecent,
  fetchCreativeRun,
  resumeCreativeQuery,
  retryCreativeSave,
  setCreativeFavorite,
  submitCreativeIntent,
} from '../../src/client/api.ts'
import {
  BACKGROUNDS,
  CreativeProtocolError,
  FILE_VARIANTS,
  isCreativeAssetId,
  isCreativeIntentId,
  isCreativeRunId,
  newCreativeIntentId,
  OPTIMIZE_MODES,
  OUTPUT_FORMATS,
  RATIOS,
  REMOTE_SLOT_STATUSES,
  RESOLUTIONS,
  RUN_PHASES,
  SAVE_STATUSES,
  type CreativeAssetId,
  type CreativeIntentId,
  type CreativeRunId,
} from '../../src/client/schema.ts'
// Host 事实源（仅测试导入；client 源码不导入 Host 模块）。
import { RATIOS as HOST_RATIOS, RESOLUTIONS as HOST_RESOLUTIONS, RATIO_PIXELS } from '../../src/host/catalog.ts'
import { RUN_PHASES as HOST_RUN_PHASES, REMOTE_SLOT_STATUSES as HOST_REMOTE_SLOT_STATUSES, SAVE_STATUSES as HOST_SAVE_STATUSES } from '../../src/host/model.ts'
import { CreativeRouteError, FILE_ROUTE_PATH, FILE_VARIANTS as HOST_FILE_VARIANTS, ROUTE_PATH, validateActionArgs } from '../../src/host/protocol.ts'

// ---------------------------------------------------------------------------
// fetch 替身：记录请求并按用例注入响应（真实 api.ts 的最外侧防线）。
// ---------------------------------------------------------------------------

/** 一次被记录的 fetch 调用（同源 JSON POST）。 */
interface RecordedRequest {
  readonly url: string
  readonly body: unknown
  readonly init: RequestInit
}

let requests: RecordedRequest[] = []
let respond: (request: RecordedRequest) => Response | Promise<Response> = () => {
  throw new Error('test did not install a responder')
}

const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const request: RecordedRequest = {
    url: String(input),
    body: JSON.parse(typeof init?.body === 'string' ? init.body : 'null'),
    init: init ?? {},
  }
  requests.push(request)
  return respond(request)
})

beforeEach(() => {
  requests = []
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

/** One recorded request's read access（用例内断言请求形状）。 */
function requestAt(position: number): RecordedRequest {
  const request = requests[position]
  if (request === undefined) throw new Error(`no fetch call recorded at position ${String(position)}`)
  return request
}

// ---------------------------------------------------------------------------
// 响应构造（成功信封、错误信封、文件字节流）。
// ---------------------------------------------------------------------------

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } })
}

function okEnvelopeOf(payload: Record<string, unknown>): Response {
  return jsonResponse({ status: 'ok', ...payload })
}

function errorEnvelopeOf(reason: string, status = 200, detail?: string): Response {
  return jsonResponse({ status: 'error', reason, ...(detail === undefined ? {} : { detail }) }, status)
}

function fileResponseOf(bytes: readonly number[], mime: string, headers: Record<string, string> = {}): Response {
  // 字节直接作 body（不用 jsdom Blob 构造 undici Response，避免实现混用）。
  return new Response(new Uint8Array(bytes), { status: 200, headers: { 'content-type': mime, ...headers } })
}

/** 写流后中断的图片响应（字节已发出但连接重置）。 */
function brokenStreamResponse(): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))
      controller.error(new Error('connection reset mid-stream'))
    },
  })
  return new Response(stream, { status: 200, headers: { 'content-type': 'image/png' } })
}

// ---------------------------------------------------------------------------
// 失败捕获（类型化；未抛或抛错类型即用例失败）。
// ---------------------------------------------------------------------------

async function caughtOf(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run()
  } catch (error: unknown) {
    return error
  }
  throw new Error('expected the call to reject')
}

async function hostActionFailureOf(run: () => Promise<unknown>): Promise<HostActionError> {
  const error = await caughtOf(run)
  if (error instanceof HostActionError) return error
  throw new Error(`expected a HostActionError but caught: ${error instanceof Error ? error.message : String(error)}`)
}

async function protocolFailureOf(run: () => Promise<unknown>): Promise<CreativeProtocolError> {
  const error = await caughtOf(run)
  if (error instanceof CreativeProtocolError) return error
  throw new Error(`expected a CreativeProtocolError but caught: ${error instanceof Error ? error.message : String(error)}`)
}

// ---------------------------------------------------------------------------
// fixture 品牌 ID（经 client 守卫收窄，不用断言；非法 fixture 立即失败）。
// ---------------------------------------------------------------------------

function intentIdOf(value: string): CreativeIntentId {
  if (!isCreativeIntentId(value)) throw new Error(`fixture intent id is invalid: ${value}`)
  return value
}

function runIdOf(value: string): CreativeRunId {
  if (!isCreativeRunId(value)) throw new Error(`fixture run id is invalid: ${value}`)
  return value
}

function assetIdOf(value: string): CreativeAssetId {
  if (!isCreativeAssetId(value)) throw new Error(`fixture asset id is invalid: ${value}`)
  return value
}

// ---------------------------------------------------------------------------
// wire fixture（按 src/host/handlers.ts 投影形状；ID 符合 src/host/ids.ts）。
// ---------------------------------------------------------------------------

const UUID = '0f1e2d3c-4b5a-4678-9abc-def012345678'
const UUID_B = '1f2e3d4c-5b6a-4678-8abc-9ef012345678'
const INTENT_ID = intentIdOf(`cwi-${UUID}`)
const RUN_ID = runIdOf(`cwr-${UUID}`)
const ASSET_ID = assetIdOf(`cwa-${UUID}`)
const ASSET_ID_B = assetIdOf(`cwa-${UUID_B}`)
const REMOTE_ID = 'ark_image_batch_00000000000000000000000000000001'

const SETTINGS_WIRE = {
  channel: 'ark',
  model: 'doubao-seedream-5-5-261028',
  ratio: null,
  resolution: '1K',
  outputFormat: 'png',
  background: 'auto',
  optimizeMode: 'standard',
}

/** 画板 B 的混合态槽位（1、3 成功，2 运行中且在存，4 确定失败）。 */
const SLOT_WIRES = [
  { index: 1, remote: 'succeeded', save: 'saved', assetId: ASSET_ID, errorCode: null },
  { index: 2, remote: 'running', save: 'fetching', assetId: ASSET_ID_B, errorCode: null },
  { index: 3, remote: 'succeeded', save: 'saved', assetId: null, errorCode: null },
  { index: 4, remote: 'failed', save: 'none', assetId: null, errorCode: 'MEDIA_REQUEST_REJECTED' },
] as const

const RUN_WIRE = {
  runId: RUN_ID,
  kind: 'image',
  createdAt: '2026-12-16T08:32:00Z',
  updatedAt: '2026-12-16T08:33:00Z',
  phase: 'tracking',
  requestedCount: 4,
  prompt: '高山湖泊与白帆，复古旅行海报',
  settings: SETTINGS_WIRE,
  referenceCount: 1,
  remoteId: REMOTE_ID,
  slots: SLOT_WIRES,
  revision: 7,
}

const RUN_SUMMARY_WIRE = {
  runId: RUN_ID,
  createdAt: '2026-12-16T08:32:00Z',
  updatedAt: '2026-12-16T08:33:00Z',
  phase: 'tracking',
  requestedCount: 4,
  title: '高山湖泊与白帆，复古旅行海报',
  cover: { assetId: ASSET_ID, mime: 'image/png', width: 1024, height: 1024 },
}

const MODEL_WIRE = {
  modelId: 'doubao-seedream-5-5-261028',
  displayName: 'Seedream 5.5',
  channel: 'ark',
  maxReferences: 10,
  maxCount: 4,
  sizeTiers: ['1K', '1.5K', '2K'],
  outputFormats: ['png', 'jpeg'],
  defaultOutputFormat: 'png',
  backgrounds: ['auto', 'opaque', 'transparent'],
  defaultBackground: 'auto',
  transparentBackgroundReferenceImages: null,
  optimizeModes: ['standard'],
  defaultOptimizeMode: 'standard',
}

const LIMITS_WIRE = {
  creationEnabled: true,
  maxCount: 4,
  maxReferences: 10,
  promptMaxCodepoints: 4000,
  maxBytesPerImage: 4194304,
  maxSourceBytesPerImage: 31457280,
  targetBytesPerImage: 3145728,
  maxEdgePixels: 8192,
  maxDecodedPixels: 6144,
  maxRequestBytes: 25165824,
}

const BOOTSTRAP_WIRE = {
  models: [MODEL_WIRE],
  defaults: {
    modelId: 'doubao-seedream-5-5-261028',
    ratio: null,
    resolution: '1K',
    count: 1,
    ratios: ['1:1', '3:2', '2:3', '4:3', '3:4', '16:9', '9:16'],
    ratioPixels: RATIO_PIXELS,
  },
  limits: LIMITS_WIRE,
  recent: [RUN_SUMMARY_WIRE],
  revision: 3,
}

const GALLERY_ITEM_WIRE = {
  title: '冬日山林',
  modelLabel: 'Seedream 5.5',
  assetId: ASSET_ID,
  runId: RUN_ID,
  index: 1,
  kind: 'image',
  createdAt: '2026-12-16T08:32:00Z',
  mime: 'image/png',
  width: 1024,
  height: 1024,
  bytes: 251,
  favorite: false,
}

const ASSET_DETAIL_WIRE = {
  ...GALLERY_ITEM_WIRE,
  prompt: '高山湖泊与白帆，复古旅行海报',
  settings: SETTINGS_WIRE,
}

/** create 的最小合法 wire 输入（Host `validateActionArgs` 行为对齐用）。 */
const CREATE_BASE_WIRE = {
  intentId: INTENT_ID,
  prompt: 'x',
  model: 'doubao-seedream-5-5-261028',
  ratio: null,
  resolution: '1K',
  count: 1,
  references: [],
}

// ---------------------------------------------------------------------------
// 常量对齐（client 独立声明 vs Host 事实源；漂移在此显式失败）。
// ---------------------------------------------------------------------------

describe('client facts align with the host sources', () => {
  it('uses the same action route path as src/host/protocol.ts', () => {
    expect(CREATIVE_HOST_PATH).toBe(ROUTE_PATH)
  })

  it('uses the same file route path as src/host/protocol.ts', () => {
    expect(CREATIVE_FILE_PATH).toBe(FILE_ROUTE_PATH)
  })

  it('matches the remote slot statuses of src/host/model.ts', () => {
    expect(REMOTE_SLOT_STATUSES).toEqual(HOST_REMOTE_SLOT_STATUSES)
  })

  it('matches the save statuses of src/host/model.ts', () => {
    expect(SAVE_STATUSES).toEqual(HOST_SAVE_STATUSES)
  })

  it('matches the run phases of src/host/model.ts', () => {
    expect(RUN_PHASES).toEqual(HOST_RUN_PHASES)
  })

  it('matches the ratios and resolutions of src/host/catalog.ts', () => {
    expect(RATIOS).toEqual(HOST_RATIOS)
    expect(RESOLUTIONS).toEqual(HOST_RESOLUTIONS)
  })

  it('matches the file variants of src/host/protocol.ts', () => {
    expect(FILE_VARIANTS).toEqual(HOST_FILE_VARIANTS)
  })

  it('accepts exactly the client output formats on the host create validator', () => {
    for (const format of OUTPUT_FORMATS) {
      expect(() => validateActionArgs('create', { ...CREATE_BASE_WIRE, format })).not.toThrow()
    }
    expect(() => validateActionArgs('create', { ...CREATE_BASE_WIRE, format: 'webp' })).toThrow(CreativeRouteError)
  })

  it('accepts exactly the client backgrounds on the host create validator', () => {
    for (const background of BACKGROUNDS) {
      expect(() => validateActionArgs('create', { ...CREATE_BASE_WIRE, background })).not.toThrow()
    }
    expect(() => validateActionArgs('create', { ...CREATE_BASE_WIRE, background: 'matte' })).toThrow(CreativeRouteError)
  })

  it('accepts exactly the client optimize modes on the host create validator', () => {
    for (const optimize of OPTIMIZE_MODES) {
      expect(() => validateActionArgs('create', { ...CREATE_BASE_WIRE, optimize })).not.toThrow()
    }
    expect(() => validateActionArgs('create', { ...CREATE_BASE_WIRE, optimize: 'aggressive' })).toThrow(CreativeRouteError)
  })
})

// ---------------------------------------------------------------------------
// 请求形状（同源路由、逐键发送体、可选键省略）。
// ---------------------------------------------------------------------------

describe('request shapes', () => {
  it('bootstrap posts the bare action with the kit transport contract', async () => {
    respond = () => okEnvelopeOf(BOOTSTRAP_WIRE)
    await fetchCreativeBootstrap()
    const request = requestAt(0)
    expect(request.url).toBe(CREATIVE_HOST_PATH)
    expect(request.init.method).toBe('POST')
    expect(request.init.credentials).toBe('same-origin')
    expect(request.init.redirect).toBe('error')
    expect(request.init.headers).toMatchObject({ 'content-type': 'application/json' })
    expect(request.body).toEqual({ action: 'bootstrap' })
  })

  it('create sends all ten fields in order and omits absent optional keys', async () => {
    respond = () => okEnvelopeOf({ run: RUN_WIRE, replayed: false })
    await submitCreativeIntent({
      intentId: INTENT_ID,
      prompt: '高山湖泊与白帆，复古旅行海报',
      model: 'doubao-seedream-5-5-261028',
      ratio: '3:2',
      resolution: '1K',
      count: 4,
      references: [
        { kind: 'inline', dataUri: 'data:image/png;base64,aGVsbG8=' },
        { kind: 'gallery', assetId: ASSET_ID },
      ],
    })
    expect(requestAt(0).body).toEqual({
      action: 'create',
      intentId: INTENT_ID,
      prompt: '高山湖泊与白帆，复古旅行海报',
      model: 'doubao-seedream-5-5-261028',
      ratio: '3:2',
      resolution: '1K',
      count: 4,
      references: [
        { kind: 'inline', dataUri: 'data:image/png;base64,aGVsbG8=' },
        { kind: 'gallery', assetId: ASSET_ID },
      ],
    })
  })

  it('recent forwards an explicit null cursor and page size, omitting undefined keys', async () => {
    respond = () => okEnvelopeOf({ runs: [], nextCursor: null })
    await fetchCreativeRecent({ cursor: null, limit: 24 })
    expect(requestAt(0).body).toEqual({ action: 'recent', cursor: null, limit: 24 })
    await fetchCreativeRecent()
    expect(requestAt(1).body).toEqual({ action: 'recent' })
  })

  it('gallery sends the filter with pagination and omits undefined keys', async () => {
    respond = () => okEnvelopeOf({ items: [], nextCursor: null })
    await fetchCreativeGallery({ query: ' 白帆 ', favoriteOnly: true })
    expect(requestAt(0).body).toEqual({ action: 'gallery', query: ' 白帆 ', favoriteOnly: true })
  })

  it('deleteAsset always carries the explicit confirm flag', async () => {
    respond = () => okEnvelopeOf({ assetId: ASSET_ID, deleted: true, revision: 4 })
    await deleteCreativeAsset(ASSET_ID)
    expect(requestAt(0).body).toEqual({ action: 'deleteAsset', assetId: ASSET_ID, confirm: true })
  })

  it('run, resumeQuery, retrySave, asset and setFavorite send their single-purpose bodies', async () => {
    respond = () => okEnvelopeOf({ run: RUN_WIRE })
    await fetchCreativeRun(RUN_ID)
    expect(requestAt(0).body).toEqual({ action: 'run', runId: RUN_ID })
    await resumeCreativeQuery(RUN_ID)
    expect(requestAt(1).body).toEqual({ action: 'resumeQuery', runId: RUN_ID })
    respond = () => okEnvelopeOf({ slot: SLOT_WIRES[1] })
    await retryCreativeSave(RUN_ID, 2)
    expect(requestAt(2).body).toEqual({ action: 'retrySave', runId: RUN_ID, index: 2 })
    respond = () => okEnvelopeOf({ asset: ASSET_DETAIL_WIRE })
    await fetchCreativeAsset(ASSET_ID)
    expect(requestAt(3).body).toEqual({ action: 'asset', assetId: ASSET_ID })
    respond = () => okEnvelopeOf({ assetId: ASSET_ID, favorite: true, revision: 5 })
    await setCreativeFavorite(ASSET_ID, true)
    expect(requestAt(4).body).toEqual({ action: 'setFavorite', assetId: ASSET_ID, favorite: true })
  })

  it('file reads post the asset id and variant to the dedicated file route', async () => {
    respond = () => fileResponseOf([0x89, 0x50], 'image/png')
    await fetchCreativeFile(ASSET_ID, 'thumb')
    const request = requestAt(0)
    expect(request.url).toBe(CREATIVE_FILE_PATH)
    expect(request.init.method).toBe('POST')
    expect(request.init.credentials).toBe('same-origin')
    expect(request.body).toEqual({ assetId: ASSET_ID, variant: 'thumb' })
  })
})

// ---------------------------------------------------------------------------
// 成功响应（真实投影 → 强类型）。
// ---------------------------------------------------------------------------

describe('successful reads', () => {
  it('bootstrap delivers models, defaults, limits, recent and revision', async () => {
    respond = () => okEnvelopeOf(BOOTSTRAP_WIRE)
    const bootstrap = await fetchCreativeBootstrap()
    expect(bootstrap.models[0]?.modelId).toBe('doubao-seedream-5-5-261028')
    expect(bootstrap.defaults.count).toBe(1)
    expect(bootstrap.defaults.ratio).toBeNull()
    expect(bootstrap.defaults.ratioPixels['3:2']['1K']).toEqual({ width: 1248, height: 832 })
    expect(bootstrap.limits.creationEnabled).toBe(true)
    expect(bootstrap.limits.maxCount).toBe(4)
    expect(bootstrap.limits.maxReferences).toBe(10)
    expect(bootstrap.limits.promptMaxCodepoints).toBe(4000)
    expect(bootstrap.recent[0]?.cover?.assetId).toBe(ASSET_ID)
    expect(bootstrap.revision).toBe(3)
  })

  it('create delivers the accepted run with the replayed flag false', async () => {
    respond = () => okEnvelopeOf({ run: RUN_WIRE, replayed: false })
    const outcome = await submitCreativeIntent({
      intentId: INTENT_ID,
      prompt: '高山湖泊与白帆，复古旅行海报',
      model: 'doubao-seedream-5-5-261028',
      ratio: null,
      resolution: '1K',
      count: 1,
      references: [],
    })
    expect(outcome.replayed).toBe(false)
    expect(outcome.run.runId).toBe(RUN_ID)
    expect(outcome.run.phase).toBe('tracking')
    expect(outcome.run.slots).toHaveLength(4)
    expect(outcome.run.slots[0]?.assetId).toBe(ASSET_ID)
    expect(outcome.run.slots[3]?.errorCode).toBe('MEDIA_REQUEST_REJECTED')
  })

  it('create marks a same-intent replay; recent, run and resumeQuery deliver projections', async () => {
    respond = () => okEnvelopeOf({ run: RUN_WIRE, replayed: true })
    const outcome = await submitCreativeIntent({
      intentId: INTENT_ID,
      prompt: 'x',
      model: 'doubao-seedream-5-5-261028',
      ratio: null,
      resolution: '1K',
      count: 1,
      references: [],
    })
    expect(outcome.replayed).toBe(true)
    respond = () => okEnvelopeOf({ runs: [RUN_SUMMARY_WIRE], nextCursor: 'cursor-1' })
    const recent = await fetchCreativeRecent()
    expect(recent.runs[0]?.title).toBe('高山湖泊与白帆，复古旅行海报')
    expect(recent.nextCursor).toBe('cursor-1')
    respond = () => okEnvelopeOf({ run: RUN_WIRE })
    const run = await fetchCreativeRun(RUN_ID)
    expect(run.remoteId).toBe(REMOTE_ID)
    const resumed = await resumeCreativeQuery(RUN_ID)
    expect(resumed.runId).toBe(RUN_ID)
  })

  it('retrySave, gallery, asset, setFavorite and deleteAsset deliver their payloads', async () => {
    respond = () => okEnvelopeOf({ slot: SLOT_WIRES[1] })
    const slot = await retryCreativeSave(RUN_ID, 2)
    expect(slot.index).toBe(2)
    expect(slot.save).toBe('fetching')
    respond = () => okEnvelopeOf({ items: [GALLERY_ITEM_WIRE], nextCursor: null })
    const gallery = await fetchCreativeGallery()
    expect(gallery.items[0]?.favorite).toBe(false)
    expect(gallery.nextCursor).toBeNull()
    respond = () => okEnvelopeOf({ asset: ASSET_DETAIL_WIRE })
    const asset = await fetchCreativeAsset(ASSET_ID)
    expect(asset.prompt).toBe('高山湖泊与白帆，复古旅行海报')
    expect(asset.settings.model).toBe('doubao-seedream-5-5-261028')
    respond = () => okEnvelopeOf({ assetId: ASSET_ID, favorite: true, revision: 5 })
    const favorite = await setCreativeFavorite(ASSET_ID, true)
    expect(favorite).toEqual({ assetId: ASSET_ID, favorite: true, revision: 5 })
    respond = () => okEnvelopeOf({ assetId: ASSET_ID, deleted: true, revision: 6 })
    const deleted = await deleteCreativeAsset(ASSET_ID)
    expect(deleted.deleted).toBe(true)
  })

  it('file reads deliver image blobs, the actual mime and the download name', async () => {
    respond = () => fileResponseOf([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a], 'image/png')
    const thumb = await fetchCreativeFile(ASSET_ID, 'thumb')
    expect(thumb.blob.size).toBe(6)
    expect(thumb.mime).toBe('image/png')
    expect(thumb.downloadName).toBeNull()
    respond = () => fileResponseOf([0xff, 0xd8], 'image/jpeg')
    const original = await fetchCreativeFile(ASSET_ID, 'original')
    expect(original.mime).toBe('image/jpeg')
    respond = () => fileResponseOf([0x89, 0x50], 'image/png; charset=binary', {
      'content-disposition': `attachment; filename="${ASSET_ID}.png"`,
    })
    const download = await fetchCreativeFile(ASSET_ID, 'download')
    expect(download.downloadName).toBe(`${ASSET_ID}.png`)
    expect(download.mime).toBe('image/png')
  })
})

// ---------------------------------------------------------------------------
// 传输与信封失败（断网、非 JSON、413、结构性拒绝、HTTP 200 业务错误）。
// ---------------------------------------------------------------------------

describe('transport and envelope failures stay distinguishable', () => {
  it('converges network failures to host_unreachable', async () => {
    respond = () => Promise.reject(new TypeError('fetch failed'))
    const error = await hostActionFailureOf(() => fetchCreativeBootstrap())
    expect(error.code).toBe('host_unreachable')
  })

  it('converges non-JSON bodies to host_unreachable', async () => {
    respond = () => new Response('<html>gateway error</html>', { status: 200, headers: { 'content-type': 'text/html' } })
    const error = await hostActionFailureOf(() => fetchCreativeBootstrap())
    expect(error.code).toBe('host_unreachable')
  })

  it('surfaces the payload-too-large reason from the 413 envelope', async () => {
    respond = () => errorEnvelopeOf('CREATIVE_ROUTE_PAYLOAD_TOO_LARGE', 413)
    const error = await hostActionFailureOf(() => submitCreativeIntent({
      intentId: INTENT_ID,
      prompt: 'x',
      model: 'doubao-seedream-5-5-261028',
      ratio: null,
      resolution: '1K',
      count: 1,
      references: [],
    }))
    expect(error.code).toBe('CREATIVE_ROUTE_PAYLOAD_TOO_LARGE')
  })

  it('surfaces the structural refusal reasons from 405/403/400 envelopes', async () => {
    respond = () => errorEnvelopeOf('method_not_allowed', 405)
    expect((await hostActionFailureOf(() => fetchCreativeBootstrap())).code).toBe('method_not_allowed')
    respond = () => errorEnvelopeOf('forbidden', 403)
    expect((await hostActionFailureOf(() => fetchCreativeRun(RUN_ID))).code).toBe('forbidden')
    respond = () => errorEnvelopeOf('unknown_action', 400)
    expect((await hostActionFailureOf(() => fetchCreativeBootstrap())).code).toBe('unknown_action')
  })

  it('surfaces stable business reasons and the controlled detail from HTTP 200 envelopes', async () => {
    respond = () => errorEnvelopeOf('CREATIVE_ACCESS_UNAVAILABLE', 200, 'creative access is revoked for this identity')
    const revoked = await hostActionFailureOf(() => fetchCreativeBootstrap())
    expect(revoked.code).toBe('CREATIVE_ACCESS_UNAVAILABLE')
    expect(revoked.detail).toBe('creative access is revoked for this identity')
    respond = () => errorEnvelopeOf('CREATIVE_STORE_RUN_NOT_FOUND')
    expect((await hostActionFailureOf(() => fetchCreativeRun(RUN_ID))).code).toBe('CREATIVE_STORE_RUN_NOT_FOUND')
    respond = () => errorEnvelopeOf('CREATIVE_BATCH_DISABLED')
    expect((await hostActionFailureOf(() => fetchCreativeBootstrap())).code).toBe('CREATIVE_BATCH_DISABLED')
  })

  it('keeps the reason on the error without echoing unknown envelope fields', async () => {
    respond = () => errorEnvelopeOf('CREATIVE_STORE_INTENT_CONFLICT')
    const error = await hostActionFailureOf(() => fetchCreativeRun(RUN_ID))
    expect(error.code).toBe('CREATIVE_STORE_INTENT_CONFLICT')
    expect('existingRunId' in error).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// 未知协议（成功载荷形状违规 → CreativeProtocolError，绝不默认成空集合）。
// ---------------------------------------------------------------------------

describe('unknown protocol payloads are rejected explicitly', () => {
  it('rejects a bootstrap model missing its output format list', async () => {
    respond = () => okEnvelopeOf({ ...BOOTSTRAP_WIRE, models: [{ ...MODEL_WIRE, outputFormats: undefined }] })
    const error = await protocolFailureOf(() => fetchCreativeBootstrap())
    expect(error.message).toContain('bootstrap.models[0].outputFormats')
  })

  it('rejects a bootstrap model missing the model-level caps or channel', async () => {
    respond = () => okEnvelopeOf({ ...BOOTSTRAP_WIRE, models: [{ ...MODEL_WIRE, maxReferences: undefined }] })
    const error = await protocolFailureOf(() => fetchCreativeBootstrap())
    expect(error.message).toContain('bootstrap.models[0].maxReferences')
    respond = () => okEnvelopeOf({ ...BOOTSTRAP_WIRE, models: [{ ...MODEL_WIRE, channel: 'gemini' }] })
    await protocolFailureOf(() => fetchCreativeBootstrap())
  })

  it('accepts an openai-channel model option and openai run settings', async () => {
    respond = () => okEnvelopeOf({
      ...BOOTSTRAP_WIRE,
      models: [MODEL_WIRE, {
        ...MODEL_WIRE,
        modelId: 'gpt-image-2.5-sunburst',
        displayName: 'GPT Image 2.5 Sunburst',
        channel: 'openai',
        maxReferences: 2,
        maxCount: 1,
      }],
    })
    const bootstrap = await fetchCreativeBootstrap()
    const gpt = bootstrap.models[1]
    expect(gpt?.channel).toBe('openai')
    expect(gpt?.maxReferences).toBe(2)
    expect(gpt?.maxCount).toBe(1)
    respond = () => okEnvelopeOf({ run: { ...RUN_WIRE, settings: { ...RUN_WIRE.settings, channel: 'openai', model: 'gpt-image-2.5-sunburst' } } })
    const run = await fetchCreativeRun(RUN_ID)
    expect(run.settings.channel).toBe('openai')
  })

  it('rejects a bootstrap maxCount outside the deployed 1|4 pair', async () => {
    respond = () => okEnvelopeOf({ ...BOOTSTRAP_WIRE, limits: { ...LIMITS_WIRE, maxCount: 3 } })
    await protocolFailureOf(() => fetchCreativeBootstrap())
  })

  it('rejects drifted protocol constants (maxReferences, promptMaxCodepoints, defaults.count)', async () => {
    respond = () => okEnvelopeOf({ ...BOOTSTRAP_WIRE, limits: { ...LIMITS_WIRE, maxReferences: 4 } })
    await protocolFailureOf(() => fetchCreativeBootstrap())
    respond = () => okEnvelopeOf({ ...BOOTSTRAP_WIRE, limits: { ...LIMITS_WIRE, promptMaxCodepoints: 8000 } })
    await protocolFailureOf(() => fetchCreativeBootstrap())
    respond = () => okEnvelopeOf({ ...BOOTSTRAP_WIRE, defaults: { ...BOOTSTRAP_WIRE.defaults, count: 2 } })
    await protocolFailureOf(() => fetchCreativeBootstrap())
  })

  it('reads a run with referenceCount 10 and rejects 11 as protocol drift', async () => {
    respond = () => okEnvelopeOf({ run: { ...RUN_WIRE, referenceCount: 10 } })
    const run = await fetchCreativeRun(RUN_ID)
    expect(run.referenceCount).toBe(10)
    respond = () => okEnvelopeOf({ run: { ...RUN_WIRE, referenceCount: 11 } })
    await protocolFailureOf(() => fetchCreativeRun(RUN_ID))
  })

  it('rejects a recent summary with a bad date or a malformed cover asset id', async () => {
    respond = () => okEnvelopeOf({
      ...BOOTSTRAP_WIRE,
      recent: [{ ...RUN_SUMMARY_WIRE, createdAt: '2026-12-16 08:32:00' }],
    })
    const error = await protocolFailureOf(() => fetchCreativeBootstrap())
    expect(error.message).toContain('bootstrap.recent[0].createdAt')
    respond = () => okEnvelopeOf({
      ...BOOTSTRAP_WIRE,
      recent: [{ ...RUN_SUMMARY_WIRE, cover: { ...RUN_SUMMARY_WIRE.cover, assetId: 'asset-1' } }],
    })
    await protocolFailureOf(() => fetchCreativeBootstrap())
  })

  it('rejects a run response without its wrapper key', async () => {
    respond = () => okEnvelopeOf({})
    const error = await protocolFailureOf(() => fetchCreativeRun(RUN_ID))
    expect(error.message).toContain('run.run')
  })

  it('rejects slot counts and indexes that do not cover 1..requestedCount', async () => {
    respond = () => okEnvelopeOf({ run: { ...RUN_WIRE, slots: SLOT_WIRES.slice(0, 3) } })
    const error = await protocolFailureOf(() => fetchCreativeRun(RUN_ID))
    expect(error.message).toContain('run.run.slots')
    respond = () => okEnvelopeOf({
      run: { ...RUN_WIRE, slots: [SLOT_WIRES[0], { ...SLOT_WIRES[1], index: 1 }, SLOT_WIRES[2], SLOT_WIRES[3]] },
    })
    const duplicate = await protocolFailureOf(() => fetchCreativeRun(RUN_ID))
    expect(duplicate.message).toContain('run.run.slots indexes')
    respond = () => okEnvelopeOf({
      run: { ...RUN_WIRE, slots: [{ ...SLOT_WIRES[0], index: 2 }, SLOT_WIRES[1], SLOT_WIRES[2], SLOT_WIRES[3]] },
    })
    await protocolFailureOf(() => fetchCreativeRun(RUN_ID))
  })

  it('rejects unknown remote/save enums and drifted settings values', async () => {
    respond = () => okEnvelopeOf({
      run: { ...RUN_WIRE, slots: [{ ...SLOT_WIRES[0], remote: 'generating' }, SLOT_WIRES[1], SLOT_WIRES[2], SLOT_WIRES[3]] },
    })
    const remote = await protocolFailureOf(() => fetchCreativeRun(RUN_ID))
    expect(remote.message).toContain('run.run.slots[0].remote')
    respond = () => okEnvelopeOf({
      run: { ...RUN_WIRE, slots: [{ ...SLOT_WIRES[0], save: 'kept' }, SLOT_WIRES[1], SLOT_WIRES[2], SLOT_WIRES[3]] },
    })
    const save = await protocolFailureOf(() => fetchCreativeRun(RUN_ID))
    expect(save.message).toContain('run.run.slots[0].save')
    respond = () => okEnvelopeOf({ run: { ...RUN_WIRE, settings: { ...SETTINGS_WIRE, resolution: '4K' } } })
    await protocolFailureOf(() => fetchCreativeRun(RUN_ID))
    respond = () => okEnvelopeOf({ run: { ...RUN_WIRE, settings: { ...SETTINGS_WIRE, ratio: '16/9' } } })
    await protocolFailureOf(() => fetchCreativeRun(RUN_ID))
    respond = () => okEnvelopeOf({ run: { ...RUN_WIRE, phase: 'finished' } })
    await protocolFailureOf(() => fetchCreativeRun(RUN_ID))
  })

  it('rejects malformed remote ids and non-boolean flags', async () => {
    respond = () => okEnvelopeOf({ run: { ...RUN_WIRE, remoteId: 'ark image batch 1' } })
    await protocolFailureOf(() => fetchCreativeRun(RUN_ID))
    respond = () => okEnvelopeOf({ run: RUN_WIRE, replayed: undefined })
    await protocolFailureOf(() => submitCreativeIntent({
      intentId: INTENT_ID,
      prompt: 'x',
      model: 'doubao-seedream-5-5-261028',
      ratio: null,
      resolution: '1K',
      count: 1,
      references: [],
    }))
    respond = () => okEnvelopeOf({ assetId: ASSET_ID, favorite: 1, revision: 5 })
    await protocolFailureOf(() => setCreativeFavorite(ASSET_ID, true))
  })

  it('rejects gallery pages with duplicate slot keys or a bad cursor', async () => {
    respond = () => okEnvelopeOf({ items: [GALLERY_ITEM_WIRE, { ...GALLERY_ITEM_WIRE, assetId: ASSET_ID_B }], nextCursor: null })
    const error = await protocolFailureOf(() => fetchCreativeGallery())
    expect(error.message).toContain('gallery.items slot keys')
    respond = () => okEnvelopeOf({ items: [GALLERY_ITEM_WIRE], nextCursor: '' })
    await protocolFailureOf(() => fetchCreativeGallery())
    respond = () => okEnvelopeOf({ items: [GALLERY_ITEM_WIRE], nextCursor: 12 })
    await protocolFailureOf(() => fetchCreativeGallery())
  })

  it('rejects asset details with an unknown mime and deletions that deny the deletion', async () => {
    respond = () => okEnvelopeOf({ asset: { ...ASSET_DETAIL_WIRE, mime: 'image/webp' } })
    await protocolFailureOf(() => fetchCreativeAsset(ASSET_ID))
    respond = () => okEnvelopeOf({ assetId: ASSET_ID, deleted: false, revision: 6 })
    await protocolFailureOf(() => deleteCreativeAsset(ASSET_ID))
  })
})

// ---------------------------------------------------------------------------
// 文件读取失败（错误信封、非图片、空体、中断、坏下载名）。
// ---------------------------------------------------------------------------

describe('file read failures stay distinguishable', () => {
  it('surfaces the stable asset-not-found reason from the file route envelope', async () => {
    respond = () => errorEnvelopeOf('CREATIVE_ASSET_NOT_FOUND')
    const error = await hostActionFailureOf(() => fetchCreativeFile(ASSET_ID, 'thumb'))
    expect(error.code).toBe('CREATIVE_ASSET_NOT_FOUND')
  })

  it('surfaces the payload-too-large and structural reasons from file route envelopes', async () => {
    respond = () => errorEnvelopeOf('CREATIVE_ROUTE_PAYLOAD_TOO_LARGE', 413)
    expect((await hostActionFailureOf(() => fetchCreativeFile(ASSET_ID, 'original'))).code)
      .toBe('CREATIVE_ROUTE_PAYLOAD_TOO_LARGE')
    respond = () => errorEnvelopeOf('method_not_allowed', 405)
    expect((await hostActionFailureOf(() => fetchCreativeFile(ASSET_ID, 'original'))).code)
      .toBe('method_not_allowed')
  })

  it('converges network failures and mid-stream aborts to host_unreachable', async () => {
    respond = () => Promise.reject(new TypeError('fetch failed'))
    expect((await hostActionFailureOf(() => fetchCreativeFile(ASSET_ID, 'thumb'))).code).toBe('host_unreachable')
    respond = () => brokenStreamResponse()
    expect((await hostActionFailureOf(() => fetchCreativeFile(ASSET_ID, 'original'))).code).toBe('host_unreachable')
  })

  it('rejects non-image content types and empty bodies as protocol violations', async () => {
    respond = () => new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } })
    const mime = await protocolFailureOf(() => fetchCreativeFile(ASSET_ID, 'thumb'))
    expect(mime.message).toContain('file response content-type')
    respond = () => fileResponseOf([], 'image/png')
    await protocolFailureOf(() => fetchCreativeFile(ASSET_ID, 'thumb'))
  })

  it('rejects a json ok body and missing or unsafe download names as protocol violations', async () => {
    respond = () => okEnvelopeOf({})
    await protocolFailureOf(() => fetchCreativeFile(ASSET_ID, 'thumb'))
    respond = () => fileResponseOf([0x89, 0x50], 'image/png')
    await protocolFailureOf(() => fetchCreativeFile(ASSET_ID, 'download'))
    respond = () => fileResponseOf([0x89, 0x50], 'image/png', { 'content-disposition': 'attachment; filename="../escape.png"' })
    await protocolFailureOf(() => fetchCreativeFile(ASSET_ID, 'download'))
  })
})

// ---------------------------------------------------------------------------
// 意图 ID 生成（浏览器 Web Crypto；格式与唯一性）。
// ---------------------------------------------------------------------------

describe('intent id generation', () => {
  it('generates valid cwi- prefixed ids and never repeats', () => {
    const first = newCreativeIntentId()
    const second = newCreativeIntentId()
    expect(first).not.toBe(second)
    expect(isCreativeIntentId(first)).toBe(true)
    expect(isCreativeIntentId(second)).toBe(true)
    expect(first.startsWith('cwi-')).toBe(true)
  })
})
