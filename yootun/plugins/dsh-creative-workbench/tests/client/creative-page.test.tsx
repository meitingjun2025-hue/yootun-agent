/**
 * 创作台页面组合行为测试（vitest，jsdom；验收单 U04/U05/U07/U08/U10/U12 与
 * §1.3.4–§1.3.7 的可自动化部分）：拦在真实读取层外侧替换全局 `fetch`、对象
 * URL 静态面与图片解码器，把真实 Host 响应喂给真实
 * `api.ts → flows.ts → creative-store → WorkbenchPage 全组件树`；不 mock 读取
 * 层与页面本身。覆盖——
 *
 * - 注册周期草稿：面板卸载重挂载后草稿与参考保留；换员工清空并重载。
 * - 近史：选历史只改预览不覆盖草稿；近史封面受控读取。
 * - 结果区：保存失败重试取回同一产物；明确失败槽经确认新建一张（取消不产
 *   生请求）；未知槽无任何动作入口。
 * - 参考与提交：本机文件与图库引用同列有序、提交顺序一致；解析中禁提交且
 *   主按钮与守卫一致。
 * - 图库与详情：详情收藏走页面级写并刷新图库列表；删除完成后图库移除、近
 *   史刷新、草稿引用转失败；复用参数 / 继续创作的覆盖确认与取消。
 * 运行：`pnpm --filter @yootun/dsh-creative-workbench test`（vitest 段）。
 */
// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WorkbenchPage, type EmployeeObservable, type WorkbenchLocale, type WorkbenchTranslate } from '../../src/client/WorkbenchPage.tsx'
import { zh } from '../../src/client/locales.ts'
import { refZh } from '../../src/client/reference-locales.ts'
import { resultZh } from '../../src/client/result-locales.ts'
import { galleryZh } from '../../src/client/gallery-locales.ts'
import { canvasZh } from '../../src/client/canvas-locales.ts'
import { detailZh } from '../../src/client/detail-locales.ts'
import { CreativeWorkbenchStore } from '../../src/client/creative-store.ts'
import type { PreprocessLimits, PreparedImage } from '../../src/client/image-preprocess.ts'
import type { AccessEmployee } from '@yootun/dsh-workbench-access/src/types.ts'
import type { CreativeAssetId } from '../../src/client/schema.ts'

// ---------------------------------------------------------------------------
// 合并词典与渲染座位（与 index.ts 注册词典同构）。
// ---------------------------------------------------------------------------

const allZh: Record<string, string> = { ...zh, ...refZh, ...resultZh, ...galleryZh, ...detailZh, ...canvasZh }

const translate: WorkbenchTranslate = (key, values) => {
  const text = allZh[key]
  if (text === undefined) throw new Error(`unexpected locale key: ${String(key)}`)
  if (values === undefined) return text
  return text.replace(/\{(\w+)\}/gu, (match, token: string) => {
    const value = values[token]
    return value === undefined ? match : String(value)
  })
}

/** 快照常量：useSyncExternalStore 要求两次变化之间引用稳定。 */
const LOCALE_SNAPSHOT = { active: 'zh' }
const LOCALE_SEAT: WorkbenchLocale = {
  subscribe: () => () => undefined,
  getSnapshot: () => LOCALE_SNAPSHOT,
}

// ---------------------------------------------------------------------------
// fetch 替身：action JSON 与 /file 二进制两条路由；记录全部请求。
// ---------------------------------------------------------------------------

interface RecordedRequest {
  readonly url: string
  readonly body: unknown
}

interface RecordedFileRequest {
  readonly assetId: string
  readonly variant: string
}

let requests: RecordedRequest[] = []
let fileRequests: RecordedFileRequest[] = []
let respond: (request: RecordedRequest) => Response | Promise<Response> = () => {
  throw new Error('test did not install a responder')
}

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 1])

const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const url = String(input)
  const parsedBody = JSON.parse(typeof init?.body === 'string' ? init.body : 'null') as unknown
  if (url.endsWith('/file')) {
    const record = (parsedBody ?? {}) as Record<string, unknown>
    const fileRequest: RecordedFileRequest = {
      assetId: String(record['assetId'] ?? ''),
      variant: String(record['variant'] ?? ''),
    }
    fileRequests.push(fileRequest)
    return new Response(PNG_BYTES, { status: 200, headers: { 'content-type': 'image/png' } })
  }
  const request: RecordedRequest = { url, body: parsedBody }
  requests.push(request)
  return respond(request)
})

beforeEach(() => {
  requests = []
  fileRequests = []
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  cleanup()
  for (const store of liveStores) store.dispose()
  liveStores.length = 0
  vi.unstubAllGlobals()
  URL.createObjectURL = originalCreateObjectURL
  URL.revokeObjectURL = originalRevokeObjectURL
})

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } })
}

function okEnvelopeOf(payload: Record<string, unknown>): Response {
  return jsonResponse({ status: 'ok', ...payload })
}

// ---------------------------------------------------------------------------
// 对象 URL 静态面替身（jsdom 不实现 Blob URL；记录创建与回收次序）。
// ---------------------------------------------------------------------------

let blobUrlSeq = 0
const originalCreateObjectURL = URL.createObjectURL
const originalRevokeObjectURL = URL.revokeObjectURL

beforeEach(() => {
  URL.createObjectURL = vi.fn(() => {
    blobUrlSeq += 1
    return `blob:mock-${String(blobUrlSeq)}`
  })
  URL.revokeObjectURL = vi.fn(() => undefined)
})

// ---------------------------------------------------------------------------
// 预处理替身（jsdom 无 createImageBitmap/canvas）：立即按固定测量就绪。
// ---------------------------------------------------------------------------

/** 8×8 结构 PNG（带 IHDR 声明），供提交 dataUri 编码与预览 blob。 */
const PREPARED_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 8, 0, 0, 0, 8, 8, 2, 0, 0, 0,
  0, 0, 0, 1, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
])

const eagerPreparer = (): Promise<PreparedImage> => {
  return Promise.resolve({
    blob: new Blob([PREPARED_PNG], { type: 'image/png' }),
    processed: false,
    width: 8,
    height: 8,
    hasAlpha: false,
    sourceDigest: 'e'.repeat(64),
  })
}

/** 挂起预处理：调用排队，由用例显式放行（验证解析中禁提交）。settle 前必须
 * 先等到预处理被调用（内容摘要的微任务在其前完成，全量单线程下晚于渲染）。 */
function manualPreparer(): {
  prepareImage: (file: File, limits: PreprocessLimits) => Promise<PreparedImage>
  calls(): number
  settleAll(): void
} {
  const deferred: Array<{ resolve: (prepared: PreparedImage) => void; file: File }> = []
  let callCount = 0
  return {
    prepareImage: file => new Promise(resolve => {
      callCount += 1
      deferred.push({ resolve, file })
    }),
    calls: () => callCount,
    settleAll: () => {
      for (const entry of deferred.splice(0)) {
        entry.resolve({ blob: new Blob([PREPARED_PNG], { type: 'image/png' }), processed: false, width: 8, height: 8, hasAlpha: false, sourceDigest: 'e'.repeat(64) })
      }
    },
  }
}

// ---------------------------------------------------------------------------
// wire fixture（与首屏测试同形状，按 src/host 投影构造）。
// ---------------------------------------------------------------------------

const UUID = '0f1e2d3c-4b5a-4678-9abc-def012345678'
const RUN_ID = `cwr-${UUID}`
const ASSET_ID = `cwa-${UUID}` as CreativeAssetId

const MODEL_WIRE = {
  modelId: 'doubao-seedream-5-5-261028',
  displayName: 'Seedream 5.5',
  channel: 'ark',
  maxReferences: 5,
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
  maxReferences: 5,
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
    ratioPixels: {
      '1:1': { '1K': { width: 1024, height: 1024 }, '1.5K': { width: 1536, height: 1536 }, '2K': { width: 2048, height: 2048 } },
      '3:2': { '1K': { width: 1248, height: 832 }, '1.5K': { width: 1872, height: 1248 }, '2K': { width: 2496, height: 1664 } },
      '2:3': { '1K': { width: 832, height: 1248 }, '1.5K': { width: 1248, height: 1872 }, '2K': { width: 1664, height: 2496 } },
      '4:3': { '1K': { width: 1152, height: 864 }, '1.5K': { width: 1792, height: 1344 }, '2K': { width: 2368, height: 1776 } },
      '3:4': { '1K': { width: 864, height: 1152 }, '1.5K': { width: 1344, height: 1792 }, '2K': { width: 1776, height: 2368 } },
      '16:9': { '1K': { width: 1344, height: 756 }, '1.5K': { width: 2048, height: 1152 }, '2K': { width: 2688, height: 1512 } },
      '9:16': { '1K': { width: 756, height: 1344 }, '1.5K': { width: 1152, height: 2048 }, '2K': { width: 1512, height: 2688 } },
    },
  },
  limits: LIMITS_WIRE,
  recent: [],
  revision: 1,
}

const DETAIL_SETTINGS_WIRE = {
  channel: 'ark',
  model: 'doubao-seedream-5-5-261028',
  ratio: '3:2',
  resolution: '1.5K',
  outputFormat: 'jpeg',
  background: 'opaque',
  optimizeMode: 'standard',
}

const GALLERY_ITEM_WIRE = {
  title: '高山湖泊与白帆，复古旅行海报',
  modelLabel: 'Seedream 5.5',
  assetId: ASSET_ID,
  runId: RUN_ID,
  index: 1,
  kind: 'image',
  createdAt: '2026-12-16T08:32:00Z',
  mime: 'image/png',
  width: 1024,
  height: 1024,
  bytes: 2048,
  favorite: false,
}

const DETAIL_WIRE = {
  ...GALLERY_ITEM_WIRE,
  prompt: '高山湖泊与白帆，复古旅行海报',
  settings: DETAIL_SETTINGS_WIRE,
}

function slotWire(index: number, remote: string, save: string, assetId: string | null = null, errorCode: string | null = null): Record<string, unknown> {
  return { index, remote, save, assetId, errorCode }
}

function runWireOf(phase: string, slots: readonly Record<string, unknown>[], prompt = '高山湖泊与白帆'): Record<string, unknown> {
  return {
    runId: RUN_ID,
    kind: 'image',
    createdAt: '2026-12-16T08:32:00Z',
    updatedAt: '2026-12-16T08:33:00Z',
    phase,
    requestedCount: slots.length,
    prompt,
    settings: {
      channel: 'ark',
      model: 'doubao-seedream-5-5-261028',
      ratio: null,
      resolution: '1K',
      outputFormat: 'png',
      background: 'auto',
      optimizeMode: 'standard',
    },
    referenceCount: 0,
    remoteId: null,
    slots,
    revision: 3,
  }
}

// ---------------------------------------------------------------------------
// 渲染辅助。
// ---------------------------------------------------------------------------

const ALICE: AccessEmployee = { employeeId: 'emp-1', account: 'E-emp-1', displayName: '甲' }
const BOB: AccessEmployee = { employeeId: 'emp-2', account: 'E-emp-2', displayName: '乙' }

/** 可手动推进的员工读面替身。 */
class EmployeeSeat implements EmployeeObservable {
  private current: AccessEmployee | null = ALICE
  private readonly listeners = new Set<() => void>()

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  readonly getSnapshot = (): AccessEmployee | null => this.current

  set(employee: AccessEmployee | null): void {
    this.current = employee
    for (const listener of [...this.listeners]) listener()
  }
}

const liveStores: CreativeWorkbenchStore[] = []

function mountPage(seat: EmployeeSeat, prepareImage?: (file: File, limits: PreprocessLimits) => Promise<PreparedImage>): CreativeWorkbenchStore {
  const store = new CreativeWorkbenchStore({ employee: seat, pollIntervalMs: 5, prepareImage })
  liveStores.push(store)
  return store
}

async function typePrompt(text: string): Promise<HTMLTextAreaElement> {
  const textarea = screen.getByPlaceholderText(zh['form.promptPlaceholder']) as HTMLTextAreaElement
  fireEvent.change(textarea, { target: { value: text } })
  return textarea
}

function submitButton(count = 1): HTMLButtonElement {
  return screen.getByRole('button', { name: translate('action.generate', { count }) }) as HTMLButtonElement
}

/** 经参考条隐藏 input 添加一个本机 PNG 文件。 */
async function addLocalFile(name = 'a.png'): Promise<void> {
  const input = document.querySelector('input[type="file"]') as HTMLInputElement
  fireEvent.change(input, { target: { files: [new File([PNG_BYTES], name, { type: 'image/png' })] } })
  await waitFor(() => {
    expect(screen.getByAltText(translate('ref.itemFile', { index: 1, name }))).toBeDefined()
  }, { timeout: 3000 })
}

function createBodies(): Record<string, unknown>[] {
  return requests
    .map(request => request.body)
    .filter((body): body is Record<string, unknown> =>
      body !== null && typeof body === 'object' && (body as Record<string, unknown>)['action'] === 'create')
}

function actionCalls(action: string): Record<string, unknown>[] {
  return requests
    .map(request => request.body)
    .filter((body): body is Record<string, unknown> =>
      body !== null && typeof body === 'object' && (body as Record<string, unknown>)['action'] === action)
}

// ---------------------------------------------------------------------------
// 用例。
// ---------------------------------------------------------------------------

describe('创作台页面组合行为', () => {
  it('面板卸载重挂载：同一 store 下草稿与参考保留；切员工清空并重载', async () => {
    const seat = new EmployeeSeat()
    let bootstrapCalls = 0
    respond = request => {
      const body = request.body as { action: string }
      if (body.action === 'bootstrap') {
        bootstrapCalls += 1
        return okEnvelopeOf(BOOTSTRAP_WIRE)
      }
      if (body.action === 'gallery') return okEnvelopeOf({ items: [], nextCursor: null })
      throw new Error(`unexpected action: ${String(body.action)}`)
    }
    const store = mountPage(seat, eagerPreparer)
    const view = render(<WorkbenchPage locale={LOCALE_SEAT} t={translate} employee={seat} store={store} />)
    await screen.findByText(zh['form.prompt'])
    await typePrompt('跨面板存活的草稿')
    await addLocalFile('ref-a.png')
    expect(bootstrapCalls).toBe(1)
    view.unmount()

    // 面板重挂载（同一注册周期 store）：草稿与参考原样恢复，不重载 bootstrap。
    render(<WorkbenchPage locale={LOCALE_SEAT} t={translate} employee={seat} store={store} />)
    const textarea = screen.getByPlaceholderText(zh['form.promptPlaceholder']) as HTMLTextAreaElement
    await waitFor(() => { expect(textarea.value).toBe('跨面板存活的草稿') })
    expect(screen.getByAltText(translate('ref.itemFile', { index: 1, name: 'ref-a.png' }))).toBeDefined()
    expect(screen.getByText(translate('ref.count', { count: 1, max: 5 }))).toBeDefined()
    expect(bootstrapCalls).toBe(1)

    // 换员工：草稿与参考清空、bootstrap 重载（切员工清空，§1.3.7）。
    seat.set(BOB)
    await waitFor(() => { expect(bootstrapCalls).toBe(2) })
    await screen.findByText(zh['form.prompt'])
    expect((screen.getByPlaceholderText(zh['form.promptPlaceholder']) as HTMLTextAreaElement).value).toBe('')
    expect(screen.getByText(translate('ref.empty'))).toBeDefined()
  })

  it('选历史只改预览：草稿不被覆盖，run 请求落到所选 runId', async () => {
    const seat = new EmployeeSeat()
    respond = request => {
      const body = request.body as { action: string; runId?: string }
      switch (body.action) {
        case 'asset': return okEnvelopeOf({ asset: DETAIL_WIRE })
        case 'bootstrap': return okEnvelopeOf({ ...BOOTSTRAP_WIRE, recent: [{
          runId: RUN_ID,
          createdAt: '2026-12-16T08:32:00Z',
          updatedAt: '2026-12-16T08:33:00Z',
          phase: 'settled',
          requestedCount: 1,
          title: '高山湖泊与白帆',
          cover: null,
          images: [slotWire(1, 'succeeded', 'saved', ASSET_ID)],
        }] })
        case 'create': return okEnvelopeOf({ run: runWireOf('settled', [slotWire(1, 'succeeded', 'saved', ASSET_ID)]), replayed: false })
        case 'run': return okEnvelopeOf({ run: runWireOf('settled', [slotWire(1, 'succeeded', 'saved', ASSET_ID)]) })
        case 'recent': return okEnvelopeOf({ runs: [{
          runId: RUN_ID,
          createdAt: '2026-12-16T08:32:00Z',
          updatedAt: '2026-12-16T08:33:00Z',
          phase: 'settled',
          requestedCount: 1,
          title: '高山湖泊与白帆',
          cover: null,
          images: [slotWire(1, 'succeeded', 'saved', ASSET_ID)],
        }], nextCursor: null })
        default: throw new Error(`unexpected action: ${String(body.action)}`)
      }
    }
    const store = mountPage(seat)
    render(<WorkbenchPage locale={LOCALE_SEAT} t={translate} employee={seat} store={store} />)
    await screen.findByText(zh['form.prompt'])
    await typePrompt('甲的新草稿')
    // 选近史行：预览切到该 run（run 请求携带其 runId），草稿保持不变。
    fireEvent.click(screen.getByRole('button', { name: /高山湖泊与白帆/u }))
    await waitFor(() => {
      const runCalls = actionCalls('run')
      expect(runCalls.some(call => call['runId'] === RUN_ID)).toBe(true)
    })
    expect(await screen.findByTestId('studio-canvas')).toBeDefined()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByRole('button', { name: zh['action.backToActive'] })).toBeNull()
    expect((screen.getByPlaceholderText(zh['form.promptPlaceholder']) as HTMLTextAreaElement).value).toBe('甲的新草稿')
  })

  it('紧凑历史：预览标题旁按钮打开浮层，选择后关闭浮层并切换预览；Esc 关闭', async () => {
    const seat = new EmployeeSeat()
    respond = request => {
      const body = request.body as { action: string; runId?: string }
      switch (body.action) {
        case 'asset': return okEnvelopeOf({ asset: DETAIL_WIRE })
        case 'bootstrap': return okEnvelopeOf({ ...BOOTSTRAP_WIRE, recent: [{
          runId: RUN_ID,
          createdAt: '2026-12-16T08:32:00Z',
          updatedAt: '2026-12-16T08:33:00Z',
          phase: 'settled',
          requestedCount: 1,
          title: '高山湖泊与白帆',
          cover: null,
          images: [slotWire(1, 'succeeded', 'saved', ASSET_ID)],
        }] })
        case 'run': return okEnvelopeOf({ run: runWireOf('settled', [slotWire(1, 'succeeded', 'saved', ASSET_ID)]) })
        default: throw new Error(`unexpected action: ${String(body.action)}`)
      }
    }
    const store = mountPage(seat)
    render(<WorkbenchPage locale={LOCALE_SEAT} t={translate} employee={seat} store={store} />)
    await screen.findByText(zh['form.prompt'])
    // 入口按钮常驻 DOM（可见性由容器查询控制，jsdom 只验语义）。
    const toggle = screen.getByRole('button', { name: zh['history.openPanel'] })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    const popover = screen.getByRole('dialog', { name: zh['history.openPanel'] })
    // 浮层内近史行选择：关闭浮层、run 请求落到所选 runId、预览切换。
    fireEvent.click(within(popover).getByRole('button', { name: /高山湖泊与白帆/u }))
    await waitFor(() => {
      expect(actionCalls('run').some(call => call['runId'] === RUN_ID)).toBe(true)
    })
    expect(screen.queryByRole('dialog', { name: zh['history.openPanel'] })).toBeNull()
    expect(await screen.findByTestId('studio-canvas')).toBeDefined()
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    // 再次打开后 Esc 关闭（焦点回触发器语义由层组件 effect 承担）。
    fireEvent.click(toggle)
    expect(screen.getByRole('dialog', { name: zh['history.openPanel'] })).toBeDefined()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: zh['history.openPanel'] })).toBeNull()
  })

  it('保存失败重试：retrySave 取回同一产物并更新槽位显示', async () => {
    const seat = new EmployeeSeat()
    respond = request => {
      const body = request.body as { action: string; index?: number }
      switch (body.action) {
        case 'bootstrap': return okEnvelopeOf(BOOTSTRAP_WIRE)
        case 'create': return okEnvelopeOf({
          run: runWireOf('settled', [slotWire(1, 'succeeded', 'failed', null, 'CREATIVE_SAVE_FAILED')]),
          replayed: false,
        })
        case 'asset': return okEnvelopeOf({ asset: DETAIL_WIRE })
        case 'retrySave':
          expect(body['index']).toBe(1)
          return okEnvelopeOf({ slot: slotWire(1, 'succeeded', 'saved', ASSET_ID) })
        default: throw new Error(`unexpected action: ${String(body.action)}`)
      }
    }
    const store = mountPage(seat)
    render(<WorkbenchPage locale={LOCALE_SEAT} t={translate} employee={seat} store={store} />)
    await screen.findByText(zh['form.prompt'])
    await typePrompt('一句描述')
    fireEvent.click(submitButton())
    expect(await within(screen.getByRole('region', { name: zh['preview.title'] })).findByText(translate('result.slotSaveFailed'))).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: translate('result.actionRetrySave') }))
    // 重试成功：槽位转为已保存，原文案消失。
    expect(await screen.findByTestId('studio-canvas')).toBeDefined()
    expect(screen.queryByText(translate('result.slotSaveFailed'))).toBeNull()
    expect(actionCalls('retrySave')).toHaveLength(1)
  })

  it('明确失败槽确认新建一张：取消不请求，确认按原参数发 count=1 新意图', async () => {
    const seat = new EmployeeSeat()
    respond = request => {
      const body = request.body as { action: string }
      switch (body.action) {
        case 'bootstrap': return okEnvelopeOf(BOOTSTRAP_WIRE)
        case 'create': return okEnvelopeOf({
          run: runWireOf('settled', [
            slotWire(1, 'succeeded', 'saved', ASSET_ID),
            slotWire(2, 'failed', 'none', null, 'MEDIA_REQUEST_REJECTED'),
          ]),
          replayed: false,
        })
        default: throw new Error(`unexpected action: ${String(body.action)}`)
      }
    }
    const store = mountPage(seat)
    render(<WorkbenchPage locale={LOCALE_SEAT} t={translate} employee={seat} store={store} />)
    await screen.findByText(zh['form.prompt'])
    await typePrompt('高山湖泊与白帆')
    fireEvent.click(submitButton())
    const failedImage = await screen.findByRole('button', { name: /第 2 张.*生成请求被拒绝/u })
    fireEvent.click(failedImage)
    expect(failedImage.getAttribute('aria-current')).toBe('true')
    expect(createBodies()).toHaveLength(1)

    // 打开确认层后取消：零新增请求。
    fireEvent.click(screen.getByRole('button', { name: translate('result.actionRegenerate') }))
    expect(screen.getByText(zh['confirm.regenerateTitle'])).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: zh['confirm.cancel'] }))
    expect(screen.queryByText(zh['confirm.regenerateTitle'])).toBeNull()
    expect(createBodies()).toHaveLength(1)

    // 确认：按原批提示词与参数新建一次 1 张生成（新意图新键）。
    fireEvent.click(screen.getByRole('button', { name: translate('result.actionRegenerate') }))
    fireEvent.click(screen.getByRole('button', { name: zh['confirm.regenerateAccept'] }))
    await waitFor(() => { expect(createBodies()).toHaveLength(2) })
    const regenerate = createBodies()[1]
    if (regenerate === undefined) throw new Error('regenerate request missing')
    expect(regenerate['count']).toBe(1)
    expect(regenerate['prompt']).toBe('高山湖泊与白帆')
    expect(regenerate['model']).toBe('doubao-seedream-5-5-261028')
    expect(regenerate['references']).toEqual([])
    expect(regenerate['intentId']).not.toBe(createBodies()[0]?.['intentId'])
  })

  it('原批参考无法找回时：确认后回填草稿要求重选，不隐式切成文生图', async () => {
    const seat = new EmployeeSeat()
    let createCount = 0
    respond = request => {
      const body = request.body as { action: string }
      switch (body.action) {
        case 'bootstrap': return okEnvelopeOf(BOOTSTRAP_WIRE)
        case 'create':
          createCount += 1
          return okEnvelopeOf({
            run: { ...runWireOf('settled', [slotWire(1, 'failed', 'none', null, 'MEDIA_REQUEST_REJECTED')], '带参考的一句话'), referenceCount: 2 },
            replayed: false,
          })
        default: throw new Error(`unexpected action: ${String(body.action)}`)
      }
    }
    const store = mountPage(seat)
    render(<WorkbenchPage locale={LOCALE_SEAT} t={translate} employee={seat} store={store} />)
    await screen.findByText(zh['form.prompt'])
    await typePrompt('带参考的一句话')
    fireEvent.click(submitButton())
    expect(await within(screen.getByRole('region', { name: zh['preview.title'] })).findByText(translate('result.slotFailedRejected'))).toBeDefined()
    // 提交后清空参考草稿模拟「原始参考已不可用」（面板往返后无草稿参考）。
    store.actions.resetReferences()
    fireEvent.click(screen.getByRole('button', { name: translate('result.actionRegenerate') }))
    // 确认层正文是回填说明；接受后不创建，回到表单聚焦提示词。
    expect(screen.getByText(zh['confirm.regenerateRefsBody'])).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: zh['confirm.regenerateAccept'] }))
    expect(createCount).toBe(1)
    expect((screen.getByPlaceholderText(zh['form.promptPlaceholder']) as HTMLTextAreaElement).value).toBe('带参考的一句话')
    expect(screen.getByText(translate('ref.empty'))).toBeDefined()
  })

  it('未知槽禁重发：只呈现结果未确定提示，无任何动作入口', async () => {
    const seat = new EmployeeSeat()
    respond = request => {
      const body = request.body as { action: string }
      switch (body.action) {
        case 'bootstrap': return okEnvelopeOf(BOOTSTRAP_WIRE)
        case 'create': return okEnvelopeOf({
          run: runWireOf('settled', [slotWire(1, 'unknown', 'none', null, null)]),
          replayed: false,
        })
        default: throw new Error(`unexpected action: ${String(body.action)}`)
      }
    }
    const store = mountPage(seat)
    render(<WorkbenchPage locale={LOCALE_SEAT} t={translate} employee={seat} store={store} />)
    await screen.findByText(zh['form.prompt'])
    await typePrompt('一句描述')
    fireEvent.click(submitButton())
    expect(await within(screen.getByRole('region', { name: zh['preview.title'] })).findByText(translate('result.slotUnknown'))).toBeDefined()
    // 未确定结果的中央状态区不提供重发动作。
    const slotCard = within(screen.getByRole('region', { name: zh['preview.title'] })).getByText(translate('result.slotUnknown')).closest('[role=status]')
    expect(slotCard?.querySelectorAll('button') ?? []).toHaveLength(0)
    expect(createBodies()).toHaveLength(1)
  })

  it('本机文件与图库引用同列有序提交：references 顺序与展示一致；解析中禁提交', async () => {
    const seat = new EmployeeSeat()
    const decoder = manualPreparer()
    respond = request => {
      const body = request.body as { action: string }
      switch (body.action) {
        case 'bootstrap': return okEnvelopeOf(BOOTSTRAP_WIRE)
        case 'gallery': return okEnvelopeOf({ items: [GALLERY_ITEM_WIRE], nextCursor: null })
        case 'create': return okEnvelopeOf({ run: runWireOf('tracking', [slotWire(1, 'queued', 'none')]), replayed: false })
        default: throw new Error(`unexpected action: ${String(body.action)}`)
      }
    }
    const store = mountPage(seat, decoder.prepareImage)
    render(<WorkbenchPage locale={LOCALE_SEAT} t={translate} employee={seat} store={store} />)
    await screen.findByText(zh['form.prompt'])
    await typePrompt('混合参考一句话')
    // 本机文件进入解析中：主按钮禁用（与 store 守卫一致）并给可见原因。
    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(input, { target: { files: [new File([PNG_BYTES], 'local-a.png', { type: 'image/png' })] } })
    await screen.findByText(translate('ref.blockReading'), undefined, { timeout: 3000 })
    expect(submitButton().disabled).toBe(true)
    // 解析完成：按钮恢复；再从图库弹层追加一件作品引用。先等解码器被调用
    // （内容摘要的微任务在其前完成），再放行。
    await waitFor(() => { expect(decoder.calls()).toBe(1) }, { timeout: 3000 })
    decoder.settleAll()
    await waitFor(() => { expect(submitButton().disabled).toBe(false) }, { timeout: 3000 })
    fireEvent.click(screen.getByRole('button', { name: translate('ref.galleryPick') }))
    expect(screen.getByText(zh['picker.title'])).toBeDefined()
    // 选择模式下点卡为受控切换（aria-pressed），确认后按序入列。
    const card = await screen.findByRole('button', { name: translate('gallery.select') })
    fireEvent.click(card)
    expect(card.getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByText(translate('picker.selectedCount', { count: 1, max: 4 }))).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: zh['picker.confirm'] }))
    expect(screen.queryByText(zh['picker.title'])).toBeNull()
    await waitFor(() => {
      expect(screen.getByAltText(translate('ref.itemGallery', { index: 2 }))).toBeDefined()
    })
    // 提交：references[0] 本机 dataUri、references[1] 图库 assetId（顺序一致）。
    fireEvent.click(submitButton())
    await waitFor(() => { expect(createBodies()).toHaveLength(1) })
    const body = createBodies()[0]
    if (body === undefined) throw new Error('create request missing')
    const references = body['references'] as Record<string, string>[]
    expect(references).toHaveLength(2)
    expect(references[0]?.['kind']).toBe('inline')
    expect(String(references[0]?.['dataUri'])).toMatch(/^data:image\/png;base64,/u)
    expect(references[1]).toEqual({ kind: 'gallery', assetId: ASSET_ID })
  })

  it('详情收藏与删除刷新：收藏刷新图库列表；删除后列表移除、近史刷新、草稿引用转失败', async () => {
    const seat = new EmployeeSeat()
    let deleted = false
    let recentCalls = 0
    respond = request => {
      const body = request.body as { action: string; favorite?: boolean }
      switch (body.action) {
        case 'bootstrap': return okEnvelopeOf(BOOTSTRAP_WIRE)
        case 'gallery':
          if (deleted) return okEnvelopeOf({ items: [], nextCursor: null })
          return okEnvelopeOf({ items: [GALLERY_ITEM_WIRE], nextCursor: null })
        case 'asset': return okEnvelopeOf({ asset: DETAIL_WIRE })
        case 'setFavorite':
          expect(body['favorite']).toBe(true)
          return okEnvelopeOf({ assetId: ASSET_ID, favorite: true, revision: 2 })
        case 'run': return okEnvelopeOf({ run: runWireOf('settled', [slotWire(1, 'succeeded', 'saved', ASSET_ID)]) })
        case 'deleteAsset':
          deleted = true
          return okEnvelopeOf({ assetId: ASSET_ID, deleted: true, revision: 3 })
        case 'recent':
          recentCalls += 1
          return okEnvelopeOf({ runs: [], nextCursor: null })
        default: throw new Error(`unexpected action: ${String(body.action)}`)
      }
    }
    const store = mountPage(seat, eagerPreparer)
    render(<WorkbenchPage locale={LOCALE_SEAT} t={translate} employee={seat} store={store} />)
    await screen.findByText(zh['form.prompt'])
    // 先把该作品加进参考草稿（删除后引用必须转失败，§1.5）。
    fireEvent.click(screen.getByRole('button', { name: translate('ref.galleryPick') }))
    fireEvent.click(await screen.findByRole('button', { name: translate('gallery.select') }))
    fireEvent.click(screen.getByRole('button', { name: zh['picker.confirm'] }))
    await waitFor(() => {
      expect(screen.getByAltText(translate('ref.itemGallery', { index: 1 }))).toBeDefined()
    })
    fireEvent.click(screen.getByRole('tab', { name: zh['tab.gallery'] }))
    fireEvent.click(await screen.findByRole('button', { name: translate('gallery.openDetail', { month: 12, day: 16 }) }))
    const canvas = within(await screen.findByTestId('studio-canvas'))
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.click(canvas.getByRole('button', { name: translate('canvas.actionFavorite') }))
    await waitFor(() => { expect(actionCalls('setFavorite')).toHaveLength(1) })
    expect(canvas.getByRole('button', { name: translate('canvas.actionUnfavorite') }).getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(canvas.getByRole('button', { name: translate('canvas.actionDelete') }))
    expect(screen.getByText(zh['confirm.deleteTitle'])).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: zh['confirm.deleteAccept'] }))
    await waitFor(() => { expect(screen.queryByTestId('studio-canvas')).toBeNull() })
    fireEvent.click(screen.getByRole('tab', { name: zh['tab.gallery'] }))
    expect(await screen.findByText(translate('gallery.empty'))).toBeDefined()
    expect(recentCalls).toBeGreaterThanOrEqual(1)
    // 切回工作台：被删作品的参考引用转失败并阻止生成（要求重新选择）。
    fireEvent.click(screen.getByRole('tab', { name: zh['tab.workbench'] }))
    await typePrompt('引用已删作品的一句话')
    expect(await screen.findByText(translate('ref.galleryMissing'))).toBeDefined()
    expect(screen.getByText(translate('ref.blockFailed', { count: 1 }))).toBeDefined()
    expect(submitButton().disabled).toBe(true)
    // 移除失败引用后恢复可提交。
    fireEvent.click(screen.getByRole('button', { name: translate('ref.removeItem', { index: 1 }) }))
    await waitFor(() => { expect(submitButton().disabled).toBe(false) })
  })

  it('复用参数与继续创作：覆盖确认与取消、回填内容、唯一参考与数量重置', async () => {
    const seat = new EmployeeSeat()
    respond = request => {
      const body = request.body as { action: string }
      switch (body.action) {
        case 'bootstrap': return okEnvelopeOf(BOOTSTRAP_WIRE)
        case 'gallery': return okEnvelopeOf({ items: [GALLERY_ITEM_WIRE], nextCursor: null })
        case 'asset': return okEnvelopeOf({ asset: DETAIL_WIRE })
        // 新语义（UX-07）：应用后预览定位来源批次（详情数据的 runId），
        // 历史预览按 runId 重读该批投影并锚定原序号那张。
        case 'run': return okEnvelopeOf({ run: runWireOf('settled', [slotWire(1, 'succeeded', 'saved', ASSET_ID)]) })
        default: throw new Error(`unexpected action: ${String(body.action)}`)
      }
    }
    const store = mountPage(seat, eagerPreparer)
    render(<WorkbenchPage locale={LOCALE_SEAT} t={translate} employee={seat} store={store} />)
    await screen.findByText(zh['form.prompt'])
    fireEvent.click(screen.getByRole('tab', { name: zh['tab.gallery'] }))
    fireEvent.click(await screen.findByRole('button', { name: translate('gallery.openDetail', { month: 12, day: 16 }) }))
    expect(await screen.findByTestId('studio-canvas')).toBeDefined()

    // 草稿干净：复用参数直接回填（提示词、比例 3:2、档位 1.5K、格式 JPEG、
    // 数量 1），自动切回工作台并关闭详情，不发起创建。
    fireEvent.click(screen.getByRole('button', { name: translate('detail.actionReuse') }))
    expect(screen.queryByText(translate('detail.dialogLabel'))).toBeNull()
    expect(screen.getByRole('tab', { name: zh['tab.workbench'] }).getAttribute('aria-selected')).toBe('true')
    await waitFor(() => {
      expect((screen.getByPlaceholderText(zh['form.promptPlaceholder']) as HTMLTextAreaElement).value).toBe('高山湖泊与白帆，复古旅行海报')
    })
    expect((screen.getByLabelText(zh['form.ratio']) as HTMLSelectElement).value).toBe('3:2')
    expect((screen.getByLabelText(zh['form.resolution']) as HTMLSelectElement).value).toBe('1.5K')
    expect(screen.getByText(translate('ref.empty'))).toBeDefined()
    // 预览定位来源批次（不是当前批次空态），来源槽位带定位标注。
    await waitFor(() => {
      expect(actionCalls('run').some(call => call['runId'] === RUN_ID)).toBe(true)
    })
    expect(screen.getByTestId('canvas-meta').textContent).toContain(translate('canvas.slotLabel', { index: 1 }))
    expect(screen.queryByText(zh['preview.emptyTitle'])).toBeNull()

    // 继续创作：草稿已回填（dirty）→ 先出覆盖确认；取消则详情保持、原样保留。
    fireEvent.click(screen.getByRole('tab', { name: zh['tab.gallery'] }))
    fireEvent.click(await screen.findByRole('button', { name: translate('gallery.openDetail', { month: 12, day: 16 }) }))
    fireEvent.click(await screen.findByRole('button', { name: translate('canvas.actionContinue') }))
    expect(screen.getByText(zh['confirm.overwriteTitle'])).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: zh['confirm.cancel'] }))
    expect(screen.queryByText(zh['confirm.overwriteTitle'])).toBeNull()
    expect(screen.getByTestId('studio-canvas')).toBeDefined()
    // 切回工作台核对草稿未被覆盖（预览也未被取消动作切换）。
    fireEvent.click(screen.getByRole('tab', { name: zh['tab.workbench'] }))
    expect((screen.getByPlaceholderText(zh['form.promptPlaceholder']) as HTMLTextAreaElement).value).toBe('高山湖泊与白帆，复古旅行海报')
    expect(screen.getByTestId('canvas-meta').textContent).toContain(translate('canvas.slotLabel', { index: 1 }))
    // 再次打开详情继续创作并确认：草稿回填 + 该作品成为唯一参考。
    fireEvent.click(screen.getByRole('tab', { name: zh['tab.gallery'] }))
    fireEvent.click(await screen.findByRole('button', { name: translate('gallery.openDetail', { month: 12, day: 16 }) }))
    fireEvent.click(await screen.findByRole('button', { name: translate('canvas.actionContinue') }))
    fireEvent.click(screen.getByRole('button', { name: zh['confirm.overwriteAccept'] }))
    expect(screen.queryByText(translate('detail.dialogLabel'))).toBeNull()
    expect(screen.getByRole('tab', { name: zh['tab.workbench'] }).getAttribute('aria-selected')).toBe('true')
    await waitFor(() => {
      expect(screen.getByAltText(translate('ref.itemGallery', { index: 1 }))).toBeDefined()
    })
    expect(screen.getByText(translate('ref.count', { count: 1, max: 5 }))).toBeDefined()
    expect(createBodies()).toHaveLength(0)
  })

  it('GPT 模型：切换收敛数量并提示、参考超限明确阻断、wire 发送 openai 分支', async () => {
    const seat = new EmployeeSeat()
    // 夹具兼容（2026-12-21 前的旧投影）：本用例的 GPT 档案带 `maxReferences: 2`
    // ——上限值永远来自 bootstrap 投影，前端无硬编码；用它守护「页面按投影上
    // 限收敛与阻断」的逻辑在旧服务值下依然成立。当前真实投影的 5 张上限由下
    // 一个用例（当前 GPT 5 张提交正例）守护。
    const gptModel = {
      ...MODEL_WIRE,
      modelId: 'gpt-image-2.5-sunburst',
      displayName: 'GPT Image 2.5 Sunburst',
      channel: 'openai',
      maxReferences: 2,
      maxCount: 1,
    }
    respond = request => {
      const body = request.body as { action: string }
      switch (body.action) {
        case 'bootstrap': return okEnvelopeOf({ ...BOOTSTRAP_WIRE, models: [MODEL_WIRE, gptModel] })
        case 'create': return okEnvelopeOf({ run: runWireOf('tracking', [slotWire(1, 'queued', 'none')]), replayed: false })
        case 'recent': return okEnvelopeOf({ runs: [], nextCursor: null })
        default: throw new Error(`unexpected action: ${String(body.action)}`)
      }
    }
    const store = mountPage(seat, eagerPreparer)
    render(<WorkbenchPage locale={LOCALE_SEAT} t={translate} employee={seat} store={store} />)
    await screen.findByText(zh['form.prompt'])
    const modelSelect = screen.getByLabelText(zh['form.model']) as HTMLSelectElement
    // Seedream 下数量选 4、参考加满 3 张（上限内，不阻断）。
    fireEvent.click(screen.getAllByRole('radio')[3] as Element)
    expect(submitButton(4)).toBeDefined()
    await typePrompt('GPT 一句话')
    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    for (const [position, name] of ['g1.png', 'g2.png', 'g3.png'].entries()) {
      const bytes = new Uint8Array([...PNG_BYTES, position + 1])
      fireEvent.change(input, { target: { files: [new File([bytes], name, { type: 'image/png' })] } })
    }
    // 准确就绪信号：三张全部就绪（各自的 alt 出现）且不再有「读取中」项——
    // 只等第 3 张出现时前两张可能仍在读取，refsReading 会优先于 refsOverLimit，
    // 切模型后的超限提示就依赖这个全就绪时点，不能用固定等待。
    await waitFor(() => {
      for (const [position, name] of ['g1.png', 'g2.png', 'g3.png'].entries()) {
        expect(screen.getByAltText(translate('ref.itemFile', { index: position + 1, name }))).toBeDefined()
      }
      expect(screen.queryByText(refZh['ref.reading'])).toBeNull()
    }, { timeout: 3000 })
    expect(screen.queryByText(zh['confirm.blockedRefsOverLimit'])).toBeNull()

    // 切到 GPT：数量收敛为 1（仅单张输出）且「已调整」提示明示数量变化——付费
    // 意图的调整对用户可见，不静默；3 张参考超出 GPT 上限 2 → 提交明确阻断并
    // 给移除提示（不静默截断、不丢弃草稿）。
    fireEvent.change(modelSelect, { target: { value: 'gpt-image-2.5-sunburst' } })
    expect(screen.queryByRole('button', { name: translate('action.generate', { count: 4 }) })).toBeNull()
    expect(submitButton(1)).toBeDefined()
    expect(screen.getByText(translate('form.modelResets', { fields: `${zh['form.count']} 4 → 1` }))).toBeDefined()
    expect(screen.getByText(zh['confirm.blockedRefsOverLimit'])).toBeDefined()
    expect(submitButton(1).disabled).toBe(true)
    // 移除第 3 张后回到上限内：阻断解除。
    fireEvent.click(screen.getByRole('button', { name: translate('ref.removeItem', { index: 3 }) }))
    await waitFor(() => {
      expect(screen.queryByText(zh['confirm.blockedRefsOverLimit'])).toBeNull()
    })
    expect(submitButton(1).disabled).toBe(false)

    // GPT wire：channel=openai、准确 model、固定比例像素串（9:16 1.5K）、无 Ark 专有键。
    fireEvent.change(screen.getByLabelText(zh['form.ratio']), { target: { value: '9:16' } })
    fireEvent.change(screen.getByLabelText(zh['form.resolution']), { target: { value: '1.5K' } })
    fireEvent.click(submitButton(1))
    await waitFor(() => { expect(createBodies()).toHaveLength(1) })
    const body = createBodies()[0]
    if (body === undefined) throw new Error('create request missing')
    expect(body['count']).toBe(1)
    // 客户端发送平铺 action 字段（Host 据所选模型组装 openai/ark 分支请求，
    // wire 形态由 Host 侧 C11–C13 用例守护）；此处核对模型与参数如实下发。
    expect(body['model']).toBe('gpt-image-2.5-sunburst')
    expect(body['ratio']).toBe('9:16')
    expect(body['resolution']).toBe('1.5K')
    expect((body['references'] as unknown[]).length).toBe(2)
  })

  it('GPT 当前 5 张上限：五张参考全部就绪后提交放行，wire 携带 5 张有序 references（2026-12-21 正例）', async () => {
    const seat = new EmployeeSeat()
    // 当前真实投影：GPT 参考上限 5（Tools 2026-12-21 由 2 放宽）。
    const gptModel = {
      ...MODEL_WIRE,
      modelId: 'gpt-image-2.5-sunburst',
      displayName: 'GPT Image 2.5 Sunburst',
      channel: 'openai',
      maxReferences: 5,
      maxCount: 1,
    }
    respond = request => {
      const body = request.body as { action: string }
      switch (body.action) {
        case 'bootstrap': return okEnvelopeOf({ ...BOOTSTRAP_WIRE, models: [MODEL_WIRE, gptModel] })
        case 'create': return okEnvelopeOf({ run: runWireOf('tracking', [slotWire(1, 'queued', 'none')]), replayed: false })
        case 'recent': return okEnvelopeOf({ runs: [], nextCursor: null })
        default: throw new Error(`unexpected action: ${String(body.action)}`)
      }
    }
    const store = mountPage(seat, eagerPreparer)
    render(<WorkbenchPage locale={LOCALE_SEAT} t={translate} employee={seat} store={store} />)
    await screen.findByText(zh['form.prompt'])
    const modelSelect = screen.getByLabelText(zh['form.model']) as HTMLSelectElement
    await typePrompt('GPT 五张参考')
    // 五张独立图片逐一加入，全部就绪且无超限阻断。
    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    for (const [position, name] of ['p1.png', 'p2.png', 'p3.png', 'p4.png', 'p5.png'].entries()) {
      const bytes = new Uint8Array([...PNG_BYTES, position + 1])
      fireEvent.change(input, { target: { files: [new File([bytes], name, { type: 'image/png' })] } })
    }
    await waitFor(() => {
      for (const [position, name] of ['p1.png', 'p2.png', 'p3.png', 'p4.png', 'p5.png'].entries()) {
        expect(screen.getByAltText(translate('ref.itemFile', { index: position + 1, name }))).toBeDefined()
      }
      expect(screen.queryByText(refZh['ref.reading'])).toBeNull()
    }, { timeout: 3000 })
    expect(screen.queryByText(zh['confirm.blockedRefsOverLimit'])).toBeNull()

    // 切到 GPT（上限 5）：五张全部保留，提交不被阻断。
    fireEvent.change(modelSelect, { target: { value: 'gpt-image-2.5-sunburst' } })
    expect(screen.getByText(translate('ref.count', { count: 5, max: 5 }))).toBeDefined()
    expect(submitButton(1).disabled).toBe(false)
    fireEvent.click(submitButton(1))
    await waitFor(() => { expect(createBodies()).toHaveLength(1) })
    const body = createBodies()[0]
    if (body === undefined) throw new Error('create request missing')
    expect(body['model']).toBe('gpt-image-2.5-sunburst')
    const references = body['references'] as Array<{ kind: string }>
    expect(references).toHaveLength(5)
    for (const reference of references) expect(reference.kind).toBe('inline')
  })
})
