/**
 * 创作台参考条与草稿处理行为测试（vitest，jsdom；画板 A/F/H/I 的参考图部分，
 * 验收单 U05 与 H03/H04 客户端裁决、V01–V03 可自动化部分）：拦在真实读取层
 * 外侧替换全局 `fetch`、`URL` 对象 URL 静态面与图片解码器，驱动真实
 * `api.ts → use-references → ReferenceStrip`；不 mock 读取层与组件本身。覆盖——
 *
 * - 本地选择、拖入、粘贴与图库引用进入同一有序草稿；解码乱序不改变用户顺序。
 * - 上限 10、内容摘要去重、坏图逐原因拒绝；已有项不丢、不静默截断。
 * - 解析中禁提交；移除、前移、后移；图库作品被删后引用转为失败并阻止生成。
 * - 换员工、卸载、重置时回收对象 URL、抑制迟到回调；提交才编码 dataUri。
 * - 组件受控渲染：空态、条目、序号语义、键盘与触屏按钮、拖放与粘贴入口、
 *   礼貌播报区、发送说明与阻断原因。
 * 运行：`pnpm --filter @yootun/dsh-creative-workbench test`（vitest 段）。
 */
// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PreprocessError, type PreparedImage } from '../../src/client/image-preprocess.ts'
import { refEn, refZh, type RefTranslate } from '../../src/client/reference-locales.ts'
import {
  galleryAssetIdsOf,
  referenceRejectionNoticeOf,
  ReferenceAssemblyError,
  referenceArgsOf,
  type ReferenceAddResult,
  type ReferenceImagePreparer,
  type ReferenceItem,
  type ReferenceSource,
} from '../../src/client/references.ts'
import { ReferenceStrip } from '../../src/client/ReferenceStrip.tsx'
import { PREPROCESS_CONCURRENCY, useReferences } from '../../src/client/use-references.ts'
import { isCreativeAssetId, type CreativeAssetId, type CreativeBootstrapLimits, type CreativeReferenceArg } from '../../src/client/schema.ts'

// ---------------------------------------------------------------------------
// fetch 替身：只服务图库缩略图读取（api.ts 的文件路由形态：非 JSON 图片字节
// 或 JSON 错误信封）；记录请求并按用例排队响应。
// ---------------------------------------------------------------------------

interface RecordedFileRequest {
  readonly assetId: string
  readonly variant: string
}

let fileRequests: RecordedFileRequest[] = []
let thumbQueue: Array<() => Response | Promise<Response>> = []

const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>
  const request: RecordedFileRequest = { assetId: String(body['assetId'] ?? ''), variant: String(body['variant'] ?? '') }
  fileRequests.push(request)
  const next = thumbQueue.shift()
  if (next === undefined) throw new Error('test did not queue a file response')
  return next()
})

/** 排队一个 PNG 缩略图响应（Host 文件路由成功形态）。 */
function queueThumbBytes(): void {
  thumbQueue.push(() => new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), {
    status: 200,
    headers: { 'content-type': 'image/png' },
  }))
}

/** 排队一个文件路由错误信封（写流前的稳定 JSON）。 */
function queueThumbError(reason = 'CREATIVE_ASSET_NOT_FOUND'): void {
  thumbQueue.push(() => new Response(JSON.stringify({ status: 'error', reason }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  }))
}

// ---------------------------------------------------------------------------
// 对象 URL 静态面替身：记录创建与回收次序（jsdom 不实现 Blob URL）。
// ---------------------------------------------------------------------------

let blobUrlSeq = 0
const revokedUrls: string[] = []
const createdUrls: string[] = []

const originalCreateObjectURL = URL.createObjectURL
const originalRevokeObjectURL = URL.revokeObjectURL

beforeEach(() => {
  blobUrlSeq = 0
  createdUrls.length = 0
  revokedUrls.length = 0
  fileRequests = []
  thumbQueue = []
  URL.createObjectURL = vi.fn((blob: Blob) => {
    const url = `blob:creative-ref-${String(++blobUrlSeq)}-${String(blob.size)}`
    createdUrls.push(url)
    return url
  })
  URL.revokeObjectURL = vi.fn((url: string) => { revokedUrls.push(url) })
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  URL.createObjectURL = originalCreateObjectURL
  URL.revokeObjectURL = originalRevokeObjectURL
})

// ---------------------------------------------------------------------------
// fixture：limits、图片文件与受控解码器。
// ---------------------------------------------------------------------------

const LIMITS: CreativeBootstrapLimits = {
  creationEnabled: true,
  maxCount: 4,
  maxReferences: 10,
  promptMaxCodepoints: 4000,
  maxBytesPerImage: 1_000_000,
  maxSourceBytesPerImage: 30_000_000,
  targetBytesPerImage: 900_000,
  maxEdgePixels: 8192,
  maxDecodedPixels: 6144,
  maxRequestBytes: 25_165_824,
}

const UUID = '0f1e2d3c-4b5a-4678-9abc-def012345678'

/** 经品牌守卫产出合法 fixture 作品 ID（ID 形状漂移在此失败，产出品牌类型）。 */
function assetIdFixture(candidate: string): CreativeAssetId {
  if (!isCreativeAssetId(candidate)) throw new Error('fixture asset id must pass the brand guard')
  return candidate
}

const ASSET_ID = assetIdFixture(`cwa-${UUID}`)

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 4, 5, 6])

function pngFile(name = 'a.png', bytes: Uint8Array<ArrayBuffer> = PNG_BYTES): File {
  return new File([bytes], name, { type: 'image/png' })
}

/** 内容互不相同的 PNG（独立种子），供需要多张独立图片的用例使用。 */
function variedPng(name: string, seed: number): File {
  return new File(
    [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, seed, seed + 1, seed + 2])],
    name,
    { type: 'image/png' },
  )
}

function jpegFile(name = 'b.jpg'): File {
  return new File([JPEG_BYTES], name, { type: 'image/jpeg' })
}

interface ManualPreparer {
  readonly prepareImage: ReferenceImagePreparer
  readonly calls: () => number
  /** 放行第 index 次调用：以原图 `file` 的原样产物（快路径语义）与给定测量。 */
  settle(index: number, image: { width: number; height: number; hasAlpha: boolean }): void
  fail(index: number, error?: unknown): void
}

/** 受控预处理替身：调用按序排队，由用例逐个放行或拒绝（不 mock 读取层）。 */
function manualPreparer(): ManualPreparer {
  const deferred: Array<{ resolve: (prepared: PreparedImage) => void; reject: (error: unknown) => void; file: File }> = []
  let callCount = 0
  const prepareImage: ReferenceImagePreparer = (file) => new Promise<PreparedImage>((resolve, reject) => {
    callCount += 1
    deferred.push({ resolve, reject, file })
  })
  return {
    prepareImage,
    calls: () => callCount,
    settle: (index, image) => {
      const entry = deferred[index]
      if (entry === undefined) throw new Error(`no pending prepare at ${String(index)}`)
      entry.resolve({ blob: entry.file, processed: false, ...image, sourceDigest: 'd'.repeat(64) })
    },
    fail: (index, error) => {
      const entry = deferred[index]
      if (entry === undefined) throw new Error(`no pending prepare at ${String(index)}`)
      entry.reject(error ?? new Error('prepare failed'))
    },
  }
}

/** 等待受控预处理收到第 count 次调用（内容摘要的 microtask 在其前完成）。 */
async function waitForDecodeCalls(hook: ManualPreparer, count: number): Promise<void> {
  await waitFor(() => { expect(hook.calls()).toBe(count) })
}

/** 等待列表达到期望长度（批量异步裁决完成后断言的入口）。 */
async function waitForItemCount(items: () => readonly ReferenceItem[], count: number): Promise<void> {
  await waitFor(() => { expect(items().length).toBe(count) })
}

/** 等待指定数量的项进入 ready（预处理 settle 的微任务续体落定）。 */
async function waitForReady(items: () => readonly ReferenceItem[], count: number): Promise<void> {
  await waitFor(() => {
    expect(items().filter(item => item.phase === 'ready').length).toBe(count)
  })
}

/**
 * 有界并发窗口的分批放行（1221 实施单）：批处理在途并发为 2，预处理注册按
 * 批推进——本辅助按同一节奏等每批注册到位后逐个 settle/fail，复现真实时序。
 */
async function settleDecodeBatches(
  hook: ManualPreparer,
  total: number,
  image: { width: number; height: number; hasAlpha: boolean },
  failureAt?: ReadonlyMap<number, unknown>,
  /** 既有调用累计起点（同一 hook 上第二批次的累计计数，默认 0）。 */
  start = 0,
): Promise<void> {
  let done = start
  while (done < total) {
    const batchEnd = Math.min(done + PREPROCESS_CONCURRENCY, total)
    await waitForDecodeCalls(hook, batchEnd)
    for (let index = done; index < batchEnd; index += 1) {
      const failure = failureAt?.get(index)
      if (failure !== undefined) act(() => { hook.fail(index, failure) })
      else act(() => { hook.settle(index, image) })
    }
    done = batchEnd
  }
}

// ---------------------------------------------------------------------------
// hook 渲染辅助。
// ---------------------------------------------------------------------------

/** 员工读面替身（与 hook 消费面同构：subscribe + getSnapshot）。 */
interface EmployeeSeat {
  readonly subscribe: (listener: () => void) => () => void
  readonly getSnapshot: () => { readonly employeeId: string } | null
}

function useTestReferences(prepareImage?: ReferenceImagePreparer, employee?: EmployeeSeat | null) {
  return renderHook(() => useReferences({ limits: LIMITS, prepareImage, employee }))
}

type HookResult = ReturnType<typeof useTestReferences>['result']

/** 图库引用等待缩略图落定（对象 URL 出现或 thumbState 失败）。 */
async function waitForThumbSettled(hook: HookResult, key: string, loaded: boolean): Promise<void> {
  await waitFor(() => {
    const item = hook.current.state.items.find(entry => entry.key === key)
    expect(item).toBeDefined()
    expect(item?.thumbState).toBe(loaded ? 'loaded' : 'failed')
  })
}

// ===========================================================================
// hook：草稿处理行为（顺序、预算、去重、生命周期）。
// ===========================================================================

describe('参考草稿处理（use-references）', () => {
  it('本地单图按用户顺序进入草稿：reading → ready，创建预览对象 URL', async () => {
    const hook = manualPreparer()
    const { result } = useTestReferences(hook.prepareImage)
    act(() => { result.current.actions.addFiles([pngFile('a.png')]) })
    expect(result.current.state.items).toHaveLength(1)
    expect(result.current.state.items[0]?.phase).toBe('reading')
    expect(result.current.state.items[0]?.previewUrl).toBeNull()
    expect(result.current.state.submitBlocked).toBe(true)
    expect(result.current.state.blockReason).toBe('reading')

    await waitForDecodeCalls(hook, 1)
    act(() => { hook.settle(0, { width: 96, height: 64, hasAlpha: true }) })
    await waitForReady(() => result.current.state.items, 1)
    const item = result.current.state.items[0]
    expect(item?.phase).toBe('ready')
    expect(item?.previewUrl).toBe(createdUrls[0])
    expect(item?.width).toBe(96)
    expect(item?.height).toBe(64)
    expect(item?.hasAlpha).toBe(true)
    expect(item?.bytes).toBe(PNG_BYTES.length)
    expect(result.current.state.submitBlocked).toBe(false)
    // 播报一次成功结论。
    expect(result.current.state.lastResult?.addedCount).toBe(1)
    expect(result.current.state.lastResult?.rejected).toHaveLength(0)
  })

  it('同批多图乱序完成解码不改变用户顺序（先选在前，后完成不挪位）', async () => {
    const hook = manualPreparer()
    const { result } = useTestReferences(hook.prepareImage)
    act(() => { result.current.actions.addFiles([variedPng('first.png', 1), jpegFile('second.jpg'), variedPng('third.png', 2)]) })
    expect(result.current.state.items.map(item => item.name)).toEqual(['first.png', 'second.jpg', 'third.png'])
    // 有界并发：首批 2 张在途，按 1、0 完成后第二批（第 3 张）才注册、随后完成
    // ——在途完成顺序仍不影响用户顺序。
    await waitForDecodeCalls(hook, 2)
    act(() => { hook.settle(1, { width: 10, height: 10, hasAlpha: false }) })
    act(() => { hook.settle(0, { width: 20, height: 20, hasAlpha: true }) })
    await waitForDecodeCalls(hook, 3)
    act(() => { hook.settle(2, { width: 30, height: 30, hasAlpha: false }) })
    await waitForReady(() => result.current.state.items, 3)
    expect(result.current.state.items.map(item => item.name)).toEqual(['first.png', 'second.jpg', 'third.png'])
    expect(result.current.state.items.map(item => item.phase)).toEqual(['ready', 'ready', 'ready'])
    expect(result.current.state.items[0]?.width).toBe(20)
    expect(result.current.state.items[1]?.width).toBe(10)
    expect(result.current.state.items[2]?.width).toBe(30)
  })

  it('本地与图库引用交错添加保持同一序列，图库缩略图经同源文件路由读取', async () => {
    const hook = manualPreparer()
    const { result } = useTestReferences(hook.prepareImage)
    queueThumbBytes()
    act(() => { result.current.actions.addFiles([variedPng('local.png', 1)]) })
    act(() => { result.current.actions.addGalleryRefs([ASSET_ID]) })
    act(() => { result.current.actions.addFiles([jpegFile('local2.jpg')]) })
    expect(result.current.state.items.map(item => item.kind)).toEqual(['file', 'gallery', 'file'])
    expect(fileRequests).toEqual([{ assetId: ASSET_ID, variant: 'thumb' }])
    await waitForDecodeCalls(hook, 2)
    act(() => { hook.settle(0, { width: 8, height: 8, hasAlpha: false }) })
    act(() => { hook.settle(1, { width: 9, height: 9, hasAlpha: false }) })
    await waitForThumbSettled(result, `gallery:${ASSET_ID}`, true)
    await waitForReady(() => result.current.state.items, 3)
    expect(result.current.state.items[1]?.previewUrl).toBe(createdUrls.find(url => url.includes('blob:creative-ref')))
    expect(result.current.state.submitBlocked).toBe(false)
    // 组装顺序与草稿一致：本地 data URI 与图库 assetId 交错有序。
    let args: readonly CreativeReferenceArg[] = []
    await act(async () => { args = await result.current.actions.toReferenceArgs() })
    expect(args).toHaveLength(3)
    expect(args[0]).toEqual({ kind: 'inline', dataUri: expect.stringMatching(/^data:image\/png;base64,/u) })
    expect(args[1]).toEqual({ kind: 'gallery', assetId: ASSET_ID })
    expect(args[2]).toEqual({ kind: 'inline', dataUri: expect.stringMatching(/^data:image\/jpeg;base64,/u) })
  })

  it('图库重复与跨批次重复均拒绝且不清空已有项；摘要判定不受文件名影响', async () => {
    const hook = manualPreparer()
    const { result } = useTestReferences(hook.prepareImage)
    const sourceBytes = PNG_BYTES
    act(() => { result.current.actions.addFiles([pngFile('a.png', sourceBytes)]) })
    await waitForDecodeCalls(hook, 1)
    act(() => { hook.settle(0, { width: 10, height: 10, hasAlpha: false }) })
    await waitForReady(() => result.current.state.items, 1)

    // 同字节异名 → duplicate；同 assetId 图库引用 → duplicate。
    act(() => { result.current.actions.addFiles([pngFile('renamed.png', sourceBytes)]) })
    await waitForItemCount(() => result.current.state.items, 1)
    expect(result.current.state.lastResult?.addedCount).toBe(0)
    expect(result.current.state.lastResult?.rejected).toEqual([{ code: 'duplicate', count: 1 }])
    // 首次图库引用是合法添加（图库项登记即就绪，缩略图仍在加载）。
    act(() => { result.current.actions.addGalleryRefs([ASSET_ID]) })
    await waitForItemCount(() => result.current.state.items, 2)
    expect(result.current.state.items[1]?.kind).toBe('gallery')
    // 同 assetId 再次引用 → duplicate，数量不变、已有项完好。
    act(() => { result.current.actions.addGalleryRefs([ASSET_ID]) })
    await waitForItemCount(() => result.current.state.items, 2)
    expect(result.current.state.lastResult?.addedCount).toBe(0)
    expect(result.current.state.lastResult?.rejected).toEqual([{ code: 'duplicate', count: 1 }])
    // 已有项原样保留。
    expect(result.current.state.items[0]?.name).toBe('a.png')
    expect(result.current.state.items[0]?.phase).toBe('ready')
  })

  it('第 11 张与批量超额逐项拒绝并保留已有项；第 6–10 张正常入列', async () => {
    const hook = manualPreparer()
    const { result } = useTestReferences(hook.prepareImage)
    // 前 6 张（旧上限 5 之上）全部入列：容量按新上限 10 收敛。
    const six = Array.from({ length: 6 }, (_, index) => variedPng(`${String(index + 1)}.png`, index + 1))
    act(() => { result.current.actions.addFiles(six) })
    await settleDecodeBatches(hook, 6, { width: 10, height: 10, hasAlpha: false })
    await waitForReady(() => result.current.state.items, 6)
    expect(result.current.state.lastResult?.rejected).toHaveLength(0)

    // 补足到 10 张满载：全部入列。
    const lastFour = Array.from({ length: 4 }, (_, index) => variedPng(`${String(index + 7)}.png`, index + 7))
    act(() => { result.current.actions.addFiles(lastFour) })
    // 第二批从既有累计 6 次起推进（同一受控 preparer 的调用计数不回零）。
    await settleDecodeBatches(hook, 10, { width: 10, height: 10, hasAlpha: false }, undefined, 6)
    await waitForReady(() => result.current.state.items, 10)
    expect(result.current.state.lastResult?.rejected).toHaveLength(0)

    // 第 11 张（选择）：拒绝、不进列表、已有 10 项完好。
    act(() => { result.current.actions.addFiles([variedPng('11.png', 11)]) })
    await waitForItemCount(() => result.current.state.items, 10)
    expect(result.current.state.lastResult?.rejected).toEqual([{ code: 'over_limit', count: 1 }])

    // 批量拖入 3 张：全部超额拒绝（容量 0），不静默截断合法项。
    act(() => { result.current.actions.addFiles([variedPng('11.png', 11), variedPng('12.png', 12), variedPng('13.png', 13)]) })
    await waitForItemCount(() => result.current.state.items, 10)
    expect(result.current.state.lastResult?.rejected).toEqual([{ code: 'over_limit', count: 3 }])

    // 已有 9 项时批量 3 张：1 张入列、2 张超额（逐项说明）。
    act(() => { result.current.actions.removeItem(result.current.state.items[9]?.key ?? '') })
    await waitForItemCount(() => result.current.state.items, 9)
    act(() => { result.current.actions.addFiles([variedPng('11.png', 11), variedPng('12.png', 12), variedPng('13.png', 13)]) })
    await waitForDecodeCalls(hook, 11)
    act(() => { hook.settle(10, { width: 10, height: 10, hasAlpha: false }) })
    await waitForReady(() => result.current.state.items, 10)
    expect(result.current.state.lastResult?.addedCount).toBe(1)
    expect(result.current.state.lastResult?.rejected).toEqual([{ code: 'over_limit', count: 2 }])
  })

  it('预检拒绝：错 MIME、空文件、超大不进入列表且逐原因播报', async () => {
    const { result } = useTestReferences()
    // 1221 起预检按原文件上限（30 MiB 量级）拒绝；限内大图进入安全预处理。
    const oversized = new File([new Uint8Array(LIMITS.maxSourceBytesPerImage + 1)], 'big.png', { type: 'image/png' })
    const badMime = new File([PNG_BYTES], 'drawing.svg', { type: 'image/svg+xml' })
    const empty = new File([], 'empty.png', { type: 'image/png' })
    act(() => { result.current.actions.addFiles([oversized, badMime, empty]) })
    expect(result.current.state.items).toHaveLength(0)
    expect(result.current.state.lastResult?.addedCount).toBe(0)
    expect(result.current.state.lastResult?.rejected).toEqual([
      { code: 'too_large', count: 1 },
      { code: 'unsupported_format', count: 1 },
      { code: 'empty_file', count: 1 },
    ])
    expect(createdUrls).toHaveLength(0)
  })

  it('解码失败与超像素：逐项拒绝（原因聚合播报）且合法项保留', async () => {
    const hook = manualPreparer()
    const { result } = useTestReferences(hook.prepareImage)
    // 三张：第二张带合法签名但解码失败（受控 fail）、第三张像素超限、第一张合法。
    const signedGarbage = new File(
      [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9, 9])],
      'fake.png',
      { type: 'image/png' },
    )
    act(() => { result.current.actions.addFiles([variedPng('good.png', 1), signedGarbage, variedPng('huge.png', 2)]) })
    await waitForDecodeCalls(hook, 2)
    act(() => { hook.settle(0, { width: 10, height: 10, hasAlpha: false }) })
    act(() => { hook.fail(1, new TypeError('invalid image')) })
    await waitForDecodeCalls(hook, 3)
    act(() => { hook.fail(2, new PreprocessError('too_many_pixels', 'the source image declares an unusable pixel count')) })
    await waitForReady(() => result.current.state.items, 1)
    // 批量播报在全部落定后一次性记录：等它落地再断言（reject 的续体在微任务链后段）。
    await waitFor(() => { expect(result.current.state.lastResult).not.toBeNull() })
    expect(result.current.state.items[0]?.name).toBe('good.png')
    expect(result.current.state.items[0]?.phase).toBe('ready')
    expect(result.current.state.lastResult?.addedCount).toBe(1)
    expect(result.current.state.lastResult?.rejected).toEqual([
      { code: 'undecodable', count: 1 },
      { code: 'too_many_pixels', count: 1 },
    ])
    expect(createdUrls).toHaveLength(1)
  })

  it('移除回收对象 URL 并重排序号；移除解析中项后迟到解码不落地', async () => {
    const hook = manualPreparer()
    const { result } = useTestReferences(hook.prepareImage)
    act(() => { result.current.actions.addFiles([variedPng('1.png', 1), variedPng('2.png', 2)]) })
    await waitForDecodeCalls(hook, 2)
    act(() => { hook.settle(0, { width: 10, height: 10, hasAlpha: false }) })
    act(() => { hook.settle(1, { width: 20, height: 20, hasAlpha: false }) })
    await waitForReady(() => result.current.state.items, 2)
    const firstKey = result.current.state.items[0]?.key ?? ''
    act(() => { result.current.actions.removeItem(firstKey) })
    expect(result.current.state.items.map(item => item.name)).toEqual(['2.png'])
    expect(revokedUrls).toEqual([createdUrls[0]])
    // 移除后剩余项仍可组装（ready 不受影响）。
    let args: readonly CreativeReferenceArg[] = []
    await act(async () => { args = await result.current.actions.toReferenceArgs() })
    expect(args).toHaveLength(1)

    // 移除解析中项：有界窗口按在册过滤——被移除的项不再启动处理，也无 URL。
    const second = manualPreparer()
    const { result: result2 } = useTestReferences(second.prepareImage)
    act(() => { result2.current.actions.addFiles([variedPng('pending.png', 9)]) })
    const pendingKey = result2.current.state.items[0]?.key ?? ''
    act(() => { result2.current.actions.removeItem(pendingKey) })
    expect(result2.current.state.items).toHaveLength(0)
    expect(result2.current.state.submitBlocked).toBe(false)
    const urlsBeforeLateArrival = createdUrls.length
    // 批处理落地后核对：被移除项从未进入预处理（0 次调用）、列表保持空。
    await act(async () => { await new Promise(resolve => { setTimeout(resolve, 20) }) })
    expect(second.calls()).toBe(0)
    expect(result2.current.state.items).toHaveLength(0)
    expect(createdUrls).toHaveLength(urlsBeforeLateArrival)

    // 已启动批次中的失败不误报：在途项被移除后到达的失败按取消收敛（'late'），
    // 不计入拒绝播报；在册项的成功照常计数。
    const third = manualPreparer()
    const { result: result3 } = useTestReferences(third.prepareImage)
    act(() => { result3.current.actions.addFiles([variedPng('removed.png', 7), variedPng('kept.png', 8)]) })
    await waitForDecodeCalls(third, 2)
    const removedKey = result3.current.state.items[0]?.key ?? ''
    act(() => { result3.current.actions.removeItem(removedKey) })
    act(() => { third.fail(0, new PreprocessError('undecodable', 'the image could not be decoded')) })
    act(() => { third.settle(1, { width: 10, height: 10, hasAlpha: false }) })
    await waitForReady(() => result3.current.state.items, 1)
    await waitFor(() => { expect(result3.current.state.lastResult).not.toBeNull() })
    expect(result3.current.state.lastResult?.addedCount).toBe(1)
    expect(result3.current.state.lastResult?.rejected).toHaveLength(0)
  })

  it('前移/后移交换顺序且键稳定；首项前移与末项后移无效', async () => {
    const hook = manualPreparer()
    const { result } = useTestReferences(hook.prepareImage)
    act(() => { result.current.actions.addFiles([variedPng('1.png', 1), variedPng('2.png', 2), variedPng('3.png', 3)]) })
    await settleDecodeBatches(hook, 3, { width: 10, height: 10, hasAlpha: false })
    await waitForReady(() => result.current.state.items, 3)
    const keys = result.current.state.items.map(item => item.key)
    act(() => { result.current.actions.moveItem(keys[2] ?? '', -1) })
    expect(result.current.state.items.map(item => item.name)).toEqual(['1.png', '3.png', '2.png'])
    expect(result.current.state.items.map(item => item.key)).toEqual([keys[0], keys[2], keys[1]])
    act(() => { result.current.actions.moveItem(keys[2] ?? '', 1) })
    expect(result.current.state.items.map(item => item.name)).toEqual(['1.png', '2.png', '3.png'])
    // 边界无效但无害。
    act(() => { result.current.actions.moveItem(keys[0] ?? '', -1) })
    act(() => { result.current.actions.moveItem(keys[2] ?? '', 1) })
    expect(result.current.state.items.map(item => item.name)).toEqual(['1.png', '2.png', '3.png'])
  })

  it('图库缩略图失败保留引用可提交；图库作品被删转失败并阻止生成', async () => {
    const { result } = useTestReferences()
    queueThumbError()
    act(() => { result.current.actions.addGalleryRefs([ASSET_ID]) })
    // 登记即就绪（提交只送 assetId），缩略图失败只影响预览。
    expect(result.current.state.items[0]?.phase).toBe('ready')
    await waitForThumbSettled(result, `gallery:${ASSET_ID}`, false)
    expect(result.current.state.items[0]?.previewUrl).toBeNull()
    expect(result.current.state.submitBlocked).toBe(false)
    let args: readonly CreativeReferenceArg[] = []
    await act(async () => { args = await result.current.actions.toReferenceArgs() })
    expect(args).toEqual([{ kind: 'gallery', assetId: ASSET_ID }])

    // 删除联动：引用转 failed，阻止提交，行内可辨。
    act(() => { result.current.actions.markGalleryAssetDeleted(ASSET_ID) })
    expect(result.current.state.items[0]?.phase).toBe('failed')
    expect(result.current.state.items[0]?.errorCode).toBe('gallery_missing')
    expect(result.current.state.submitBlocked).toBe(true)
    expect(result.current.state.blockReason).toBe('failed')
    await act(async () => {
      await expect(result.current.actions.toReferenceArgs()).rejects.toBeInstanceOf(ReferenceAssemblyError)
    })
    // 移除失败项后恢复可提交。
    act(() => { result.current.actions.removeItem(`gallery:${ASSET_ID}`) })
    expect(result.current.state.submitBlocked).toBe(false)
  })

  it('存在解析中或失败项时组装被拒：不隐式丢参考', async () => {
    const hook = manualPreparer()
    const { result } = useTestReferences(hook.prepareImage)
    act(() => { result.current.actions.addFiles([variedPng('reading.png', 1)]) })
    await act(async () => {
      await expect(result.current.actions.toReferenceArgs()).rejects.toBeInstanceOf(ReferenceAssemblyError)
    })
    await waitForDecodeCalls(hook, 1)
    act(() => { hook.settle(0, { width: 10, height: 10, hasAlpha: false }) })
    await waitForReady(() => result.current.state.items, 1)
    let args: readonly CreativeReferenceArg[] = []
    await act(async () => { args = await result.current.actions.toReferenceArgs() })
    expect(args).toHaveLength(1)
  })

  it('换员工清空草稿、回收全部对象 URL 并抑制迟到回调', async () => {
    const hook = manualPreparer()
    const seat: { current: { readonly employeeId: string } | null; readonly listeners: Set<() => void> } = {
      current: { employeeId: 'emp-1' },
      listeners: new Set(),
    }
    const employee: EmployeeSeat = {
      subscribe: listener => { seat.listeners.add(listener); return () => { seat.listeners.delete(listener) } },
      getSnapshot: () => seat.current,
    }
    const { result } = useTestReferences(hook.prepareImage, employee)
    act(() => { result.current.actions.addFiles([variedPng('mine.png', 1)]) })
    await waitForDecodeCalls(hook, 1)
    act(() => { hook.settle(0, { width: 10, height: 10, hasAlpha: false }) })
    await waitForReady(() => result.current.state.items, 1)
    expect(createdUrls).toHaveLength(1)

    // 换人：清空 + 回收；旧解码迟到不落地。
    act(() => {
      seat.current = { employeeId: 'emp-2' }
      for (const listener of [...seat.listeners]) listener()
    })
    await waitForItemCount(() => result.current.state.items, 0)
    expect(revokedUrls).toEqual([createdUrls[0]])
    act(() => { hook.settle(0, { width: 99, height: 99, hasAlpha: false }) })
    await act(async () => { await Promise.resolve() })
    expect(result.current.state.items).toHaveLength(0)
    expect(createdUrls).toHaveLength(1)
  })

  it('卸载回收全部对象 URL；reset 同样清空并回收', async () => {
    const hook = manualPreparer()
    const { result, unmount } = useTestReferences(hook.prepareImage)
    act(() => { result.current.actions.addFiles([variedPng('1.png', 1), variedPng('2.png', 2)]) })
    await waitForDecodeCalls(hook, 2)
    act(() => { hook.settle(0, { width: 10, height: 10, hasAlpha: false }) })
    act(() => { hook.settle(1, { width: 20, height: 20, hasAlpha: false }) })
    await waitForReady(() => result.current.state.items, 2)
    expect(createdUrls).toHaveLength(2)
    unmount()
    expect(revokedUrls.sort()).toEqual([...createdUrls].sort())

    // 占位出现早于预处理启动。重置时让一项已有预览，另一项仍在处理中。
    const second = manualPreparer()
    const { result: result2 } = useTestReferences(second.prepareImage)
    act(() => { result2.current.actions.addFiles([variedPng('ready.png', 3)]) })
    await waitForDecodeCalls(second, 1)
    act(() => { second.settle(0, { width: 10, height: 10, hasAlpha: false }) })
    await waitForReady(() => result2.current.state.items, 1)
    const previewCount = createdUrls.length
    act(() => { result2.current.actions.addFiles([variedPng('pending.png', 4)]) })
    await waitForDecodeCalls(second, 2)
    expect(result2.current.state.items.map(item => item.phase)).toEqual(['ready', 'reading'])
    expect(previewCount).toBe(3)
    act(() => { result2.current.actions.reset() })
    expect(result2.current.state.items).toHaveLength(0)
    expect(result2.current.state.lastResult).toBeNull()
    expect(revokedUrls).toEqual(createdUrls)
    await act(async () => { second.settle(1, { width: 20, height: 20, hasAlpha: false }) })
    expect(result2.current.state.items).toHaveLength(0)
    expect(result2.current.state.lastResult).toBeNull()
    expect(createdUrls).toHaveLength(previewCount)
  })

  it('提交时才编码 dataUri：内容与 MIME 前缀正确、顺序与草稿一致', async () => {
    const hook = manualPreparer()
    const { result } = useTestReferences(hook.prepareImage)
    const jpegSrc = jpegFile('photo.jpg')
    act(() => { result.current.actions.addFiles([variedPng('a.png', 1), jpegSrc]) })
    await waitForDecodeCalls(hook, 2)
    act(() => { hook.settle(0, { width: 10, height: 10, hasAlpha: false }) })
    act(() => { hook.settle(1, { width: 12, height: 12, hasAlpha: false }) })
    await waitForReady(() => result.current.state.items, 2)
    let args: readonly CreativeReferenceArg[] = []
    await act(async () => { args = await result.current.actions.toReferenceArgs() })
    expect(args).toHaveLength(2)
    const first = args[0]
    const second = args[1]
    expect(first?.kind).toBe('inline')
    if (first?.kind === 'inline') {
      expect(first.dataUri).toMatch(/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/u)
      expect(atob(first.dataUri.slice(first.dataUri.indexOf(',') + 1))).toBe(String.fromCharCode(...PNG_BYTES))
    }
    expect(second?.kind).toBe('inline')
    if (second?.kind === 'inline') {
      expect(second.dataUri).toMatch(/^data:image\/jpeg;base64,/u)
    }
    // 组装不改变草稿（无 URL 创建、无回收）。
    expect(createdUrls).toHaveLength(2)
    expect(revokedUrls).toHaveLength(0)
  })

  it('纯函数：galleryAssetIdsOf 去重保序、referenceRejectionNoticeOf 聚合拒绝文案', () => {
    // en 词典与 zh 键集全量同步（plugin-ui-ux §七）。
    expect(Object.keys(refEn).sort()).toEqual(Object.keys(refZh).sort())
    const items: ReferenceItem[] = [
      { key: 'file-0', kind: 'file', phase: 'ready', name: 'a.png', assetId: null, previewUrl: 'u1', thumbState: 'none', width: 1, height: 1, hasAlpha: false, bytes: 3, errorCode: null },
      { key: `gallery:${ASSET_ID}`, kind: 'gallery', phase: 'ready', name: '', assetId: ASSET_ID, previewUrl: 'u2', thumbState: 'loaded', width: null, height: null, hasAlpha: null, bytes: null, errorCode: null },
      { key: `gallery:${ASSET_ID}`, kind: 'gallery', phase: 'ready', name: '', assetId: ASSET_ID, previewUrl: null, thumbState: 'loading', width: null, height: null, hasAlpha: null, bytes: null, errorCode: null },
    ]
    expect(galleryAssetIdsOf(items)).toEqual([ASSET_ID])
    const t: RefTranslate = (key, values) => {
      const text = refZh[key]
      if (values === undefined) return text
      return text.replace(/\{(\w+)\}/gu, (match, token: string) => values[token] === undefined ? match : String(values[token]))
    }
    // 拒绝原因聚合播报；成功数不进播报——当前列表计数是数量的唯一表达
    //（REF-01：常驻「已添加 N 张」会把最近增量冒充当前状态）。
    const result: ReferenceAddResult = {
      addedCount: 2,
      rejected: [{ code: 'duplicate', count: 1 }, { code: 'over_limit', count: 2 }],
    }
    expect(referenceRejectionNoticeOf(result, t)).toBe('1 张与已有参考图重复；2 张超出参考图上限')
    const allRejected: ReferenceAddResult = { addedCount: 0, rejected: [{ code: 'unsupported_format', count: 1 }] }
    expect(referenceRejectionNoticeOf(allRejected, t)).toBe('1 张不是支持的 PNG/JPEG 图片')
    // 全部成功：无拒绝文案（空串，组件侧不渲染播报区）。
    const allAdded: ReferenceAddResult = { addedCount: 1, rejected: [] }
    expect(referenceRejectionNoticeOf(allAdded, t)).toBe('')
  })

  it('纯函数：referenceArgsOf 对未就绪列表拒绝且不编码任何文件', async () => {
    const sources = new Map<string, ReferenceSource>([['file-0', { kind: 'file', file: pngFile() }]])
    const items: ReferenceItem[] = [
      { key: 'file-0', kind: 'file', phase: 'reading', name: 'a.png', assetId: null, previewUrl: null, thumbState: 'none', width: null, height: null, hasAlpha: null, bytes: PNG_BYTES.length, errorCode: null },
    ]
    await expect(referenceArgsOf(items, sources)).rejects.toBeInstanceOf(ReferenceAssemblyError)
    expect(createdUrls).toHaveLength(0)
  })
})

// ===========================================================================
// 组件：ReferenceStrip 受控渲染与操作入口。
// ===========================================================================

/** 组件 harness：中文翻译 + 回调记录，渲染受控 props。 */
function StripHarness(props: {
  items: readonly ReferenceItem[]
  result?: ReferenceAddResult | null
  blockReason?: 'reading' | 'failed' | null
  maxReferences?: number
}): { readonly calls: string[] } {
  const calls: string[] = []
  const t: RefTranslate = (key, values) => {
    const text = refZh[key]
    if (values === undefined) return text
    return text.replace(/\{(\w+)\}/gu, (match, token: string) => values[token] === undefined ? match : String(values[token]))
  }
  render(<ReferenceStrip
    t={t}
    items={props.items}
    maxReferences={props.maxReferences ?? 10}
    result={props.result ?? null}
    blockReason={props.blockReason ?? null}
    onAddFiles={files => { calls.push(`files:${String(files.length)}`) }}
    onGalleryPick={() => { calls.push('gallery') }}
    onRemove={key => { calls.push(`remove:${key}`) }}
    onMove={(key, direction) => { calls.push(`move:${key}:${String(direction)}`) }}
  />)
  return { calls }
}

describe('参考条组件（ReferenceStrip）', () => {
  it('空态呈现画板 F 基准：添加按钮、说明文字、0/10 计数与图库入口', () => {
    const harness = StripHarness({ items: [] })
    expect(screen.getByText(refZh['ref.label'])).toBeDefined()
    expect(screen.getByText(refZh['ref.count'].replace('{count}', '0').replace('{max}', '10'))).toBeDefined()
    expect(screen.getByText(refZh['ref.empty'])).toBeDefined()
    const add = screen.getByRole('button', { name: refZh['ref.add'] })
    expect((add as HTMLButtonElement).disabled).toBe(false)
    const gallery = screen.getByRole('button', { name: refZh['ref.galleryPick'] })
    expect((gallery as HTMLButtonElement).disabled).toBe(false)
    expect(harness.calls).toHaveLength(0)
  })

  it('条目渲染缩略图与序号语义；解析中与图库删除失败可辨', () => {
    const items: ReferenceItem[] = [
      { key: 'file-0', kind: 'file', phase: 'ready', name: 'a.png', assetId: null, previewUrl: 'blob:a', thumbState: 'none', width: 10, height: 10, hasAlpha: false, bytes: 3, errorCode: null },
      { key: 'file-1', kind: 'file', phase: 'reading', name: 'b.png', assetId: null, previewUrl: null, thumbState: 'none', width: null, height: null, hasAlpha: null, bytes: 3, errorCode: null },
      { key: `gallery:${ASSET_ID}`, kind: 'gallery', phase: 'failed', name: '', assetId: ASSET_ID, previewUrl: null, thumbState: 'none', width: null, height: null, hasAlpha: null, bytes: null, errorCode: 'gallery_missing' },
    ]
    StripHarness({ items })
    // 序号语义进入可访问名称；预览 img 只给就绪项。
    expect(screen.getByRole('img', { name: refZh['ref.itemFile'].replace('{index}', '1').replace('{name}', 'a.png') }).getAttribute('src')).toBe('blob:a')
    expect(screen.getByText(refZh['ref.reading'])).toBeDefined()
    expect(screen.getByText(refZh['ref.galleryMissing'])).toBeDefined()
    // 第 3 项无图库缩略图时的中性占位不渲染 img。
    expect(screen.queryByRole('img', { name: refZh['ref.itemGallery'].replace('{index}', '3') })).toBeNull()
  })

  it('移除、前移、后移按钮回调带键与方向；首项无前移、末项无后移', () => {
    const items: ReferenceItem[] = [
      { key: 'file-0', kind: 'file', phase: 'ready', name: 'a.png', assetId: null, previewUrl: 'blob:a', thumbState: 'none', width: 1, height: 1, hasAlpha: false, bytes: 3, errorCode: null },
      { key: 'file-1', kind: 'file', phase: 'ready', name: 'b.png', assetId: null, previewUrl: 'blob:b', thumbState: 'none', width: 1, height: 1, hasAlpha: false, bytes: 3, errorCode: null },
    ]
    const harness = StripHarness({ items })
    fireEvent.click(screen.getByRole('button', { name: refZh['ref.removeItem'].replace('{index}', '1') }))
    expect(harness.calls).toContain('remove:file-0')
    harness.calls.length = 0
    // 「后移第 1 张」（moveForward）→ 方向 +1。
    fireEvent.click(screen.getByRole('button', { name: refZh['ref.moveForward'].replace('{index}', '1') }))
    expect(harness.calls).toEqual(['move:file-0:1'])
    harness.calls.length = 0
    // 「前移第 2 张」（moveBackward）→ 方向 -1。
    fireEvent.click(screen.getByRole('button', { name: refZh['ref.moveBackward'].replace('{index}', '2') }))
    expect(harness.calls).toEqual(['move:file-1:-1'])
    // 第 1 项没有前移按钮、第 2 项没有后移按钮（边界隐藏而非禁用）。
    expect(screen.queryByRole('button', { name: refZh['ref.moveBackward'].replace('{index}', '1') })).toBeNull()
    expect(screen.queryByRole('button', { name: refZh['ref.moveForward'].replace('{index}', '2') })).toBeNull()
  })

  it('满员禁用添加与图库入口并给原因；阻断原因文案随状态切换', () => {
    const items: ReferenceItem[] = Array.from({ length: 10 }, (_, index) => ({
      key: `file-${String(index)}`,
      kind: 'file' as const,
      phase: 'ready' as const,
      name: `${String(index)}.png`,
      assetId: null,
      previewUrl: null,
      thumbState: 'none' as const,
      width: 1,
      height: 1,
      hasAlpha: false,
      bytes: 3,
      errorCode: null,
    }))
    StripHarness({ items, blockReason: 'reading' })
    expect(screen.queryByRole('button', { name: refZh['ref.addMore'] })).toBeNull()
    expect((screen.getByRole('button', { name: refZh['ref.galleryPick'] }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByText(refZh['ref.blockReading'])).toBeDefined()
    cleanup()
    // failed 阻断与 hook 状态一致：恰有一个图库删除失败项（文案带计数）。
    const withFailed: ReferenceItem[] = [...items.slice(0, 9), { ...items[9] as ReferenceItem, phase: 'failed' as const, errorCode: 'gallery_missing' as const }]
    StripHarness({ items: withFailed, blockReason: 'failed' })
    expect(screen.getByText(refZh['ref.blockFailed'].replace('{count}', '1'))).toBeDefined()
  })

  it('添加按钮触发文件选择；input change 交付文件并允许重复选择同一文件', () => {
    const calls: string[][] = []
    const t: RefTranslate = key => refZh[key]
    let delivered: readonly File[] = []
    const { container } = render(<ReferenceStrip
      t={t}
      items={[]}
      maxReferences={10}
      result={null}
      blockReason={null}
      onAddFiles={files => { delivered = files; calls.push(files.map(file => file.name)) }}
      onGalleryPick={() => undefined}
      onRemove={() => undefined}
      onMove={() => undefined}
    />)
    const input = container.querySelector('input[type="file"]') as HTMLInputElement
    expect(input.multiple).toBe(true)
    expect(input.accept).toBe('image/png,image/jpeg')
    fireEvent.click(screen.getByRole('button', { name: refZh['ref.add'] }))
    // 第一次选择后 input.value 被清空，允许再次选择同一文件。
    const first = pngFile('a.png')
    Object.defineProperty(input, 'files', { value: [first], configurable: true })
    fireEvent.change(input)
    expect(delivered).toEqual([first])
    expect(input.value).toBe('')
    Object.defineProperty(input, 'files', { value: [pngFile('a.png')], configurable: true })
    fireEvent.change(input)
    expect(calls).toHaveLength(2)
  })

  it('拖入文件交付 onAddFiles 并给出拖放态；离开放开取消高亮', () => {
    const delivered: Array<readonly File[]> = []
    const t: RefTranslate = key => refZh[key]
    const { container } = render(<ReferenceStrip
      t={t}
      items={[]}
      maxReferences={10}
      result={null}
      blockReason={null}
      onAddFiles={files => { delivered.push(files) }}
      onGalleryPick={() => undefined}
      onRemove={() => undefined}
      onMove={() => undefined}
    />)
    const region = container.firstElementChild as HTMLElement
    const dropTarget = region.querySelector('[data-dropzone]') as HTMLElement
    expect(dropTarget).not.toBeNull()
    fireEvent.dragEnter(dropTarget, { dataTransfer: { files: [] } })
    expect(dropTarget.getAttribute('data-dragging')).toBe('true')
    fireEvent.dragOver(dropTarget, { dataTransfer: { files: [] } })
    expect(dropTarget.getAttribute('data-dragging')).toBe('true')
    const files = [pngFile('dropped.png'), jpegFile('d2.jpg')]
    fireEvent.drop(dropTarget, { dataTransfer: { files } })
    expect(delivered).toEqual([files])
    expect(dropTarget.getAttribute('data-dragging')).toBe('false')
    fireEvent.dragLeave(dropTarget, { dataTransfer: { files: [] } })
    expect(dropTarget.getAttribute('data-dragging')).toBe('false')
  })

  it('粘贴图片交付 onAddFiles；普通文本粘贴不拦截', () => {
    const delivered: Array<readonly File[]> = []
    const t: RefTranslate = key => refZh[key]
    const { container } = render(<ReferenceStrip
      t={t}
      items={[]}
      maxReferences={10}
      result={null}
      blockReason={null}
      onAddFiles={files => { delivered.push(files) }}
      onGalleryPick={() => undefined}
      onRemove={() => undefined}
      onMove={() => undefined}
    />)
    const region = container.firstElementChild as HTMLElement
    const dropTarget = region.querySelector('[data-dropzone]') as HTMLElement
    const pasted = [pngFile('pasted.png')]
    fireEvent.paste(dropTarget, { clipboardData: { files: pasted } })
    expect(delivered).toEqual([pasted])
    // 文本粘贴：无图片文件时不交付、不 preventDefault。
    const event = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'clipboardData', { value: { files: [], getData: () => 'plain text' } })
    fireEvent(dropTarget, event)
    expect(delivered).toHaveLength(1)
    expect(event.defaultPrevented).toBe(false)
  })

  it('图库选择按钮触发回调；有参考时常驻发送说明，全部成功无播报区', () => {
    const calls: string[] = []
    const t: RefTranslate = key => refZh[key]
    const items: ReferenceItem[] = [
      { key: 'file-0', kind: 'file', phase: 'ready', name: 'a.png', assetId: null, previewUrl: 'blob:a', thumbState: 'none', width: 1, height: 1, hasAlpha: false, bytes: 3, errorCode: null },
    ]
    const result: ReferenceAddResult = { addedCount: 1, rejected: [] }
    render(<ReferenceStrip
      t={t}
      items={items}
      maxReferences={10}
      result={result}
      blockReason={null}
      onAddFiles={() => undefined}
      onGalleryPick={() => { calls.push('gallery') }}
      onRemove={() => undefined}
      onMove={() => undefined}
    />)
    fireEvent.click(screen.getByRole('button', { name: refZh['ref.galleryPick'] }))
    expect(calls).toEqual(['gallery'])
    // 全部成功不再有常驻「已添加」播报（计数行表达当前数量，REF-01）；
    // 有参考时常驻发送说明。
    expect(screen.queryByRole('status')).toBeNull()
    expect(screen.getByText(refZh['ref.sendNotice'])).toBeDefined()
  })
})
