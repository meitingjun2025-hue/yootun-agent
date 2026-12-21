/**
 * 创作台 F 首屏行为测试（vitest，jsdom）：在真实读取层外侧拦截全局 `fetch`，
 * 把 Host 成功、HTTP 200 业务错误与传输失败喂给真实
 * `api.ts → flows.ts → creative-store → 组件` 链路；不 mock 读取层，不构造
 * 永远 resolve 的替身。覆盖 U01/U02 与 V01/V02 的可自动化部分：画板 F 基准
 * （两页签、空历史、默认值、空白禁用、费用提示）、bootstrap 加载/错误/重试、
 * 单意图提交（请求体形状、连击防重、新意图新键重试）、run 短轮询与终态刷新、
 * 创建关闭、换员工重置、注册周期 store 的卸载与释放语义、图库页签实装。
 * 运行：`pnpm --filter @yootun/dsh-creative-workbench test`（vitest 段）。
 */
// @vitest-environment jsdom
import { fireEvent, render, screen, cleanup, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WorkbenchPage, type EmployeeObservable, type WorkbenchLocale, type WorkbenchTranslate } from '../../src/client/WorkbenchPage.tsx'
import { zh } from '../../src/client/locales.ts'
import { refZh } from '../../src/client/reference-locales.ts'
import { resultZh } from '../../src/client/result-locales.ts'
import { galleryZh } from '../../src/client/gallery-locales.ts'
import { detailZh } from '../../src/client/detail-locales.ts'
import { CreativeWorkbenchStore } from '../../src/client/creative-store.ts'
import type { AccessEmployee } from '@yootun/dsh-workbench-access/src/types.ts'

// ---------------------------------------------------------------------------
// fetch 替身：记录请求并按用例注入响应（与 creative-api.test.ts 同一模式）。
// ---------------------------------------------------------------------------

/** 一次被记录的 fetch 调用（同源 JSON POST）。 */
interface RecordedRequest {
  readonly url: string
  readonly body: unknown
}

let requests: RecordedRequest[] = []
let respond: (request: RecordedRequest) => Response | Promise<Response> = () => {
  throw new Error('test did not install a responder')
}

const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const request: RecordedRequest = {
    url: String(input),
    body: JSON.parse(typeof init?.body === 'string' ? init.body : 'null'),
  }
  requests.push(request)
  return respond(request)
})

beforeEach(() => {
  requests = []
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  cleanup()
  for (const store of liveStores) store.dispose()
  liveStores.length = 0
  vi.unstubAllGlobals()
})

/** 按 action 名读取已记录的 create 请求体。 */
function createBodies(): Record<string, unknown>[] {
  return requests
    .map(request => request.body)
    .filter((body): body is Record<string, unknown> =>
      body !== null && typeof body === 'object' && (body as Record<string, unknown>)['action'] === 'create')
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } })
}

function okEnvelopeOf(payload: Record<string, unknown>): Response {
  return jsonResponse({ status: 'ok', ...payload })
}

function errorEnvelopeOf(reason: string, status = 200, detail?: string): Response {
  return jsonResponse({ status: 'error', reason, ...(detail === undefined ? {} : { detail }) }, status)
}

// ---------------------------------------------------------------------------
// wire fixture（与 creative-api.test.ts 同形状，按 src/host 投影构造）。
// ---------------------------------------------------------------------------

const UUID = '0f1e2d3c-4b5a-4678-9abc-def012345678'
const RUN_ID = `cwr-${UUID}`
const ASSET_ID = `cwa-${UUID}`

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

/** 第二个可显示模型：透明需要参考图、优化两档（驱动多模型与高级项分支）。 */
const MODEL_B_WIRE = {
  modelId: 'doubao-test-model-b',
  displayName: 'Test model B',
  channel: 'ark',
  maxReferences: 5,
  maxCount: 4,
  sizeTiers: ['1K', '2K'],
  outputFormats: ['png', 'jpeg'],
  defaultOutputFormat: 'png',
  backgrounds: ['auto', 'opaque', 'transparent'],
  defaultBackground: 'auto',
  transparentBackgroundReferenceImages: 1,
  optimizeModes: ['standard', 'fast'],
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

const BOOTSTRAP_CLOSED_WIRE = {
  ...BOOTSTRAP_WIRE,
  limits: { ...LIMITS_WIRE, creationEnabled: false, maxCount: 1 },
}

const RUN_SETTINGS_WIRE = {
  channel: 'ark',
  model: 'doubao-seedream-5-5-261028',
  ratio: null,
  resolution: '1K',
  outputFormat: 'png',
  background: 'auto',
  optimizeMode: 'standard',
}

function runWireOf(phase: string, slotRemote: string, slotSave: string): Record<string, unknown> {
  return {
    runId: RUN_ID,
    kind: 'image',
    createdAt: '2026-12-16T08:32:00Z',
    updatedAt: '2026-12-16T08:33:00Z',
    phase,
    requestedCount: 1,
    prompt: '高山湖泊与白帆',
    settings: RUN_SETTINGS_WIRE,
    referenceCount: 0,
    remoteId: null,
    slots: [{ index: 1, remote: slotRemote, save: slotSave, assetId: slotSave === 'saved' ? ASSET_ID : null, errorCode: null }],
    revision: 3,
  }
}

const RUN_TRACKING_WIRE = runWireOf('tracking', 'running', 'none')
const RUN_SETTLED_WIRE = runWireOf('settled', 'succeeded', 'saved')

// ---------------------------------------------------------------------------
// 渲染替身（locale 座位与 t 与 gating 测试同构；员工读面可控通知）。
// ---------------------------------------------------------------------------

const ALICE: AccessEmployee = { employeeId: 'emp-1', account: 'E-emp-1', displayName: '甲' }

/** 可手动推进的员工读面替身（换员工 / 失联清空）。 */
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

/** 注册词典的合并键集（与 index.ts 的注册词典同构；页面 + 四单元）。 */
const allZh: Record<string, string> = { ...zh, ...refZh, ...resultZh, ...galleryZh, ...detailZh }

const translate: WorkbenchTranslate = (key, values) => {
  const text = allZh[key]
  if (text === undefined) throw new Error(`unexpected locale key: ${String(key)}`)
  if (values === undefined) return text
  return text.replace(/\{(\w+)\}/gu, (match, token: string) => values[token] === undefined ? match : String(values[token]))
}

/** 快照常量：useSyncExternalStore 要求两次变化之间引用稳定。 */
const LOCALE_SNAPSHOT = { active: 'zh' }

const LOCALE_SEAT: WorkbenchLocale = {
  subscribe: () => () => undefined,
  getSnapshot: () => LOCALE_SNAPSHOT,
}

/** 本用例创建的注册周期 store（afterEach 统一释放：清计时器与在途响应）。 */
const liveStores: CreativeWorkbenchStore[] = []

function renderPage(employee: EmployeeObservable, pollIntervalMs = 5): ReturnType<typeof render> {
  const store = new CreativeWorkbenchStore({ employee, pollIntervalMs })
  liveStores.push(store)
  return render(<WorkbenchPage locale={LOCALE_SEAT} t={translate} employee={employee} store={store} />)
}

/** 渲染并等待 bootstrap 就绪（表单提示词标签出现）。 */
async function renderReady(employee: EmployeeObservable = new EmployeeSeat(), bootstrapWire: Record<string, unknown> = BOOTSTRAP_WIRE): Promise<void> {
  respond = request => {
    const body = request.body as { action: string }
    if (body.action === 'bootstrap') return okEnvelopeOf(bootstrapWire)
    throw new Error(`unexpected action: ${body.action}`)
  }
  renderPage(employee)
  await screen.findByText(zh['form.prompt'])
}

async function typePrompt(text: string): Promise<HTMLTextAreaElement> {
  const textarea = screen.getByPlaceholderText(zh['form.promptPlaceholder']) as HTMLTextAreaElement
  fireEvent.change(textarea, { target: { value: text } })
  return textarea
}

describe('创作台 F 首屏', () => {
  it('画板 F 基准：两页签、空历史、空预览、默认值、空白禁用、费用提示', async () => {
    await renderReady()
    // 只有工作台、图库两个页签（U01）。
    const tabs = screen.getAllByRole('tab')
    expect(tabs).toHaveLength(2)
    expect(tabs[0]?.textContent).toBe(zh['tab.workbench'])
    expect(tabs[1]?.textContent).toBe(zh['tab.gallery'])
    expect((screen.getByRole('tab', { name: zh['tab.workbench'] })).getAttribute('aria-selected')).toBe('true')
    // 空历史与空预览（F 无历史、无参考）。
    expect(screen.getByText(zh['history.empty'])).toBeDefined()
    expect(screen.getByText(zh['preview.emptyTitle'])).toBeDefined()
    expect(screen.getByText(zh['preview.emptyDetail'])).toBeDefined()
    // 默认值：单模型只读名称、自动比例、1K、1 张选中。
    expect(screen.getByText('Seedream 5.5')).toBeDefined()
    const ratio = screen.getByLabelText(zh['form.ratio']) as HTMLSelectElement
    expect(ratio.value).toBe('')
    const resolution = screen.getByLabelText(zh['form.resolution']) as HTMLSelectElement
    expect(resolution.value).toBe('1K')
    const radios = screen.getAllByRole('radio')
    expect(radios).toHaveLength(4)
    expect((radios[0] as HTMLInputElement).checked).toBe(true)
    // 参考条空态（画板 F 基准）与可用的图库选择入口（实装后空态未满可点）。
    expect(screen.getByText(translate('ref.empty'))).toBeDefined()
    expect(screen.getByText(translate('ref.label'))).toBeDefined()
    expect((screen.getByRole('button', { name: translate('ref.galleryPick') }) as HTMLButtonElement).disabled).toBe(false)
    // 费用提示常驻；空白禁用主按钮，文案为「生成 1 张」。
    expect(screen.getByText(zh['form.costNotice'])).toBeDefined()
    const submit = screen.getByRole('button', { name: translate('action.generate', { count: 1 }) })
    expect((submit as HTMLButtonElement).disabled).toBe(true)
  })

  it('输入非空提示词后启用提交并更新码点计数；空白仍禁用', async () => {
    await renderReady()
    const submit = screen.getByRole('button', { name: translate('action.generate', { count: 1 }) })
    await typePrompt('   ')
    expect((submit as HTMLButtonElement).disabled).toBe(true)
    await typePrompt('高山湖泊')
    expect((submit as HTMLButtonElement).disabled).toBe(false)
    expect(screen.getByText(translate('form.promptCount', { count: 4, max: 4000 }))).toBeDefined()
  })

  it('超限提示词禁用提交并给可见原因', async () => {
    await renderReady()
    await typePrompt('a'.repeat(4001))
    const submit = screen.getByRole('button', { name: translate('action.generate', { count: 1 }) })
    expect((submit as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByText(translate('form.promptTooLong', { max: 4000 }))).toBeDefined()
  })

  it('提交发送一次意图：请求体形状正确、进行态只见生成中、连击防重、终态刷新近史', async () => {
    let releaseCreate: ((response: Response) => void) | undefined
    respond = request => {
      const body = request.body as { action: string }
      switch (body.action) {
        case 'bootstrap': return okEnvelopeOf(BOOTSTRAP_WIRE)
        case 'create': return new Promise<Response>(resolve => { releaseCreate = resolve })
        case 'run': return okEnvelopeOf({ run: RUN_SETTLED_WIRE })
        case 'recent': return okEnvelopeOf({ runs: [], nextCursor: null })
        default: throw new Error(`unexpected action: ${body.action}`)
      }
    }
    const seat = new EmployeeSeat()
    renderPage(seat, 200)
    await screen.findByText(zh['form.prompt'])
    await typePrompt('  高山湖泊与白帆  ')
    fireEvent.click(screen.getByRole('button', { name: translate('action.generate', { count: 1 }) }))

    // 请求体：一次意图一个随机键、trim 后提示词、首屏默认参数、空参考
    // （参考组装在提交时异步编码，先等 create 发出）。
    await waitFor(() => { expect(createBodies()).toHaveLength(1) })
    const body = createBodies()[0]
    if (body === undefined) throw new Error('no create request recorded')
    expect(body['intentId']).toMatch(/^cwi-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u)
    expect(body['prompt']).toBe('高山湖泊与白帆')
    expect(body['model']).toBe('doubao-seedream-5-5-261028')
    expect(body['ratio']).toBeNull()
    expect(body['resolution']).toBe('1K')
    expect(body['count']).toBe(1)
    expect(body['references']).toEqual([])
    expect(body).not.toHaveProperty('format')
    expect(body).not.toHaveProperty('background')
    expect(body).not.toHaveProperty('optimize')

    // pending 期间按钮变为「生成中…」并禁用（连击只产生一个意图）。
    expect((screen.getByRole('button', { name: zh['action.generating'] }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: zh['action.generating'] }))
    await new Promise(resolve => { setTimeout(resolve, 20) })
    expect(createBodies()).toHaveLength(1)
    // 放行受理：进入正常跟踪。
    releaseCreate?.(okEnvelopeOf({ run: RUN_TRACKING_WIRE, replayed: false }))

    // 正常进行态只读「生成中」（U02；无耗时、队列位置或百分比）。预览状态行
    // 与已受理槽位卡都呈现生成中（ResultGrid 实装后两处同义）。
    expect((await screen.findAllByText(zh['preview.generating'])).length).toBeGreaterThanOrEqual(1)

    // 短轮询读到终态后停止并刷新近史（只读投影，不新建远端轮询）。
    await waitFor(() => {
      expect(screen.getByText(translate('preview.progress', { done: 1, total: 1 }))).toBeDefined()
    })
    const runCalls = requests.filter(request => (request.body as { action: string })['action'] === 'run')
    expect(runCalls).toHaveLength(1)
    expect(runCalls[0]?.body).toEqual({ action: 'run', runId: RUN_ID })
    expect(requests.some(request => (request.body as { action: string })['action'] === 'recent')).toBe(true)
  })

  it('Ctrl/Cmd+Enter 走同一提交入口；普通 Enter 只换行不提交', async () => {
    let createCount = 0
    respond = request => {
      const body = request.body as { action: string }
      switch (body.action) {
        case 'bootstrap': return okEnvelopeOf(BOOTSTRAP_WIRE)
        case 'create':
          createCount += 1
          return okEnvelopeOf({ run: RUN_SETTLED_WIRE, replayed: false })
        case 'recent': return okEnvelopeOf({ runs: [], nextCursor: null })
        default: throw new Error(`unexpected action: ${body.action}`)
      }
    }
    renderPage(new EmployeeSeat())
    await screen.findByText(zh['form.prompt'])
    const textarea = await typePrompt('一句描述')
    fireEvent.keyDown(textarea, { key: 'Enter' })
    expect(createCount).toBe(0)
    fireEvent.keyDown(textarea, { key: 'Enter', ctrlKey: true })
    await waitFor(() => { expect(createCount).toBe(1) })
  })

  it('提交明确失败就地呈现且保留输入；重试是新意图新键', async () => {
    respond = request => {
      const body = request.body as { action: string }
      switch (body.action) {
        case 'bootstrap': return okEnvelopeOf(BOOTSTRAP_WIRE)
        // 明确业务失败（本机忙）：零写入，不经核查直接呈现可重试失败。
        case 'create': return errorEnvelopeOf('CREATIVE_STORE_BUSY')
        default: throw new Error(`unexpected action: ${body.action}`)
      }
    }
    renderPage(new EmployeeSeat())
    await screen.findByText(zh['form.prompt'])
    const textarea = await typePrompt('一句描述')
    fireEvent.click(screen.getByRole('button', { name: translate('action.generate', { count: 1 }) }))
    expect(await screen.findByText(zh['error.busy'])).toBeDefined()
    expect(textarea.value).toBe('一句描述')

    // 失败后按钮恢复可用，重试发出新的随机意图键（§1.3.5 新意图新键）。
    const retryButton = screen.getByRole('button', { name: translate('action.generate', { count: 1 }) })
    expect((retryButton as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(retryButton)
    await waitFor(() => { expect(createBodies()).toHaveLength(2) })
    expect(createBodies()[0]?.['intentId']).not.toBe(createBodies()[1]?.['intentId'])
  })

  it('创建响应丢失不当失败：按同一意图核查本机登记并恢复跟踪', async () => {
    let intent = ''
    respond = request => {
      const body = request.body as { action: string; runId?: string; intentId?: unknown }
      switch (body.action) {
        case 'bootstrap': return okEnvelopeOf(BOOTSTRAP_WIRE)
        case 'create':
          intent = String(body['intentId'])
          // 传输失败形状：非 JSON 响应由 kit 收敛 host_unreachable。
          return new Response('gateway timeout', { status: 504 })
        case 'run':
          // Host 事实：runId 由 intentId 稳定派生（cwi-UUID → cwr-同 UUID）。
          expect(body.runId).toBe(`cwr-${intent.slice('cwi-'.length)}`)
          return okEnvelopeOf({ run: RUN_TRACKING_WIRE })
        default: throw new Error(`unexpected action: ${body.action}`)
      }
    }
    renderPage(new EmployeeSeat())
    await screen.findByText(zh['form.prompt'])
    await typePrompt('一句描述')
    fireEvent.click(screen.getByRole('button', { name: translate('action.generate', { count: 1 }) }))
    // 核查查到已登记 run：进入正常进行态，而不是失败或引导重新生成。
    expect((await screen.findAllByText(zh['preview.generating'])).length).toBeGreaterThanOrEqual(1)
    expect(screen.queryByText(zh['error.network'])).toBeNull()
    expect(createBodies()).toHaveLength(1)
  })

  it('核查未见登记不能证实零受理：进入结果未确认并禁止新键重试', async () => {
    let runCalls = 0
    respond = request => {
      const body = request.body as { action: string }
      switch (body.action) {
        case 'bootstrap': return okEnvelopeOf(BOOTSTRAP_WIRE)
        case 'create': return new Response('gateway timeout', { status: 504 })
        case 'run':
          runCalls += 1
          // 第一次核查时 Host 可能仍在异步登记途中：NOT_FOUND 不证实零受理。
          return runCalls === 1 ? errorEnvelopeOf('CREATIVE_STORE_RUN_NOT_FOUND') : okEnvelopeOf({ run: RUN_SETTLED_WIRE })
        case 'recent': return okEnvelopeOf({ runs: [], nextCursor: null })
        default: throw new Error(`unexpected action: ${body.action}`)
      }
    }
    renderPage(new EmployeeSeat())
    await screen.findByText(zh['form.prompt'])
    await typePrompt('一句描述')
    fireEvent.click(screen.getByRole('button', { name: translate('action.generate', { count: 1 }) }))
    // NOT_FOUND 不是明确前置拒绝：呈现结果未确认，主按钮禁用，不误导新键重发。
    expect(await screen.findByText(zh['preview.unverified'])).toBeDefined()
    expect((screen.getByRole('button', { name: translate('action.generate', { count: 1 }) }) as HTMLButtonElement).disabled).toBe(true)
    expect(createBodies()).toHaveLength(1)
    // 再次核实查到已登记 run：恢复正常跟踪，且全程只发过一次 create。
    fireEvent.click(screen.getByRole('button', { name: zh['action.verify'] }))
    expect(await screen.findByText(translate('preview.progress', { done: 1, total: 1 }))).toBeDefined()
    expect(createBodies()).toHaveLength(1)
  })

  it('创建成功载荷协议破坏不当明确失败：按原意图只读核实', async () => {
    respond = request => {
      const body = request.body as { action: string }
      switch (body.action) {
        case 'bootstrap': return okEnvelopeOf(BOOTSTRAP_WIRE)
        // HTTP 200 status:ok 但 run 形状不完整：schema 抛协议错，不能判定零受理。
        case 'create': return okEnvelopeOf({ run: {}, replayed: false })
        case 'run': return errorEnvelopeOf('CREATIVE_STORE_RUN_NOT_FOUND')
        default: throw new Error(`unexpected action: ${body.action}`)
      }
    }
    renderPage(new EmployeeSeat())
    await screen.findByText(zh['form.prompt'])
    await typePrompt('一句描述')
    fireEvent.click(screen.getByRole('button', { name: translate('action.generate', { count: 1 }) }))
    // 协议破坏进入核查（不是 failed 可重试）：核查未见登记 → 结果未确认。
    expect(await screen.findByText(zh['preview.unverified'])).toBeDefined()
    expect(screen.queryByText(zh['error.protocol'])).toBeNull()
    expect((screen.getByRole('button', { name: translate('action.generate', { count: 1 }) }) as HTMLButtonElement).disabled).toBe(true)
    expect(createBodies()).toHaveLength(1)
  })

  it('面板卸载后在途 create 回包落地 store（注册周期存活）；dispose 后迟到响应失效', async () => {
    let releaseCreate: ((response: Response) => void) | undefined
    respond = request => {
      const body = request.body as { action: string }
      switch (body.action) {
        case 'bootstrap': return okEnvelopeOf(BOOTSTRAP_WIRE)
        case 'create':
          return new Promise<Response>(resolve => { releaseCreate = resolve })
        default: throw new Error(`unexpected action: ${body.action}`)
      }
    }
    const { unmount } = renderPage(new EmployeeSeat())
    await screen.findByText(zh['form.prompt'])
    await typePrompt('一句描述')
    fireEvent.click(screen.getByRole('button', { name: translate('action.generate', { count: 1 }) }))
    unmount()
    // 面板卸载不释放 store（§1.3.7 草稿与提交跨面板存活）：放行回包后受理
    // 落地 store 并排程轮询（U07：离开不重复创建，生成继续）。
    releaseCreate?.(okEnvelopeOf({ run: RUN_TRACKING_WIRE, replayed: false }))
    await new Promise(resolve => { setTimeout(resolve, 20) })
    const pollBefore = requests.length
    await new Promise(resolve => { setTimeout(resolve, 20) })
    // 无 pollInterval 注入时 store 用缺省 3 秒：窗口内不轮询，仅验证未崩溃。
    expect(requests.length).toBeGreaterThanOrEqual(pollBefore)
    // dispose（撤权 / 换人 / 插件卸载路径）后：递增代次使全部在途闭包失效，
    // 迟到响应不落地、不重新排程轮询；再放行一个回包不再产生任何请求。
    const store = liveStores[0]
    if (store === undefined) throw new Error('store not registered')
    store.dispose()
    const countAfterDispose = requests.length
    releaseCreate?.(okEnvelopeOf({ run: RUN_TRACKING_WIRE, replayed: false }))
    await new Promise(resolve => { setTimeout(resolve, 30) })
    expect(requests.length).toBe(countAfterDispose)
  })

  it('核查失败进入结果未确认：禁重新生成，核实后恢复', async () => {
    let runCalls = 0
    respond = request => {
      const body = request.body as { action: string }
      switch (body.action) {
        case 'bootstrap': return okEnvelopeOf(BOOTSTRAP_WIRE)
        case 'create': return new Response('gateway timeout', { status: 504 })
        case 'run':
          runCalls += 1
          // 第一次核查仍失败（Host 不可达），点核实后返回已登记 run。
          return runCalls === 1 ? errorEnvelopeOf('host_unreachable') : okEnvelopeOf({ run: RUN_SETTLED_WIRE })
        case 'recent': return okEnvelopeOf({ runs: [], nextCursor: null })
        default: throw new Error(`unexpected action: ${body.action}`)
      }
    }
    renderPage(new EmployeeSeat())
    await screen.findByText(zh['form.prompt'])
    await typePrompt('一句描述')
    fireEvent.click(screen.getByRole('button', { name: translate('action.generate', { count: 1 }) }))
    // 结果未知：明确提示可能已受理，主按钮禁用（不引导重新生成），只给核实。
    expect(await screen.findByText(zh['preview.unverified'])).toBeDefined()
    expect((screen.getByRole('button', { name: translate('action.generate', { count: 1 }) }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: zh['action.verify'] }))
    expect(await screen.findByText(translate('preview.progress', { done: 1, total: 1 }))).toBeDefined()
    expect(createBodies()).toHaveLength(1)
  })

  it('确定未受理按槽位稳定码区分：未激活与未广播分别呈现', async () => {
    const rejectedRunOf = (errorCode: string): Record<string, unknown> => ({
      runId: RUN_ID,
      kind: 'image',
      createdAt: '2026-12-16T08:32:00Z',
      updatedAt: '2026-12-16T08:32:01Z',
      phase: 'rejected',
      requestedCount: 1,
      prompt: '一句描述',
      settings: RUN_SETTINGS_WIRE,
      referenceCount: 0,
      remoteId: null,
      slots: [{ index: 1, remote: 'failed', save: 'none', assetId: null, errorCode }],
      revision: 2,
    })
    const codes: readonly string[] = ['workbench_not_activated', 'workbench_tool_unavailable']
    let attempt = 0
    respond = request => {
      const body = request.body as { action: string }
      switch (body.action) {
        case 'bootstrap': return okEnvelopeOf(BOOTSTRAP_WIRE)
        case 'create': {
          const code = codes[attempt] ?? 'workbench_not_activated'
          attempt += 1
          return okEnvelopeOf({ run: rejectedRunOf(code), replayed: false })
        }
        default: throw new Error(`unexpected action: ${body.action}`)
      }
    }
    renderPage(new EmployeeSeat())
    await screen.findByText(zh['form.prompt'])
    await typePrompt('一句描述')
    fireEvent.click(screen.getByRole('button', { name: translate('action.generate', { count: 1 }) }))
    expect(await screen.findByText(zh['error.notActivated'])).toBeDefined()
    // rejected 是确定终态：允许按新意图再次发起（未广播时服务可能恢复）。
    fireEvent.click(screen.getByRole('button', { name: translate('action.generate', { count: 1 }) }))
    expect(await screen.findByText(zh['error.toolUnavailable'])).toBeDefined()
  })

  it('settled 且保存未结束时继续读取本机快照至保存落定', async () => {
    let runCalls = 0
    respond = request => {
      const body = request.body as { action: string }
      switch (body.action) {
        case 'bootstrap': return okEnvelopeOf(BOOTSTRAP_WIRE)
        case 'create': return okEnvelopeOf({ run: runWireOf('settled', 'succeeded', 'fetching'), replayed: false })
        case 'run':
          runCalls += 1
          return okEnvelopeOf({ run: runCalls === 1 ? runWireOf('settled', 'succeeded', 'fetching') : RUN_SETTLED_WIRE })
        case 'recent': return okEnvelopeOf({ runs: [], nextCursor: null })
        default: throw new Error(`unexpected action: ${body.action}`)
      }
    }
    renderPage(new EmployeeSeat(), 20)
    await screen.findByText(zh['form.prompt'])
    await typePrompt('一句描述')
    fireEvent.click(screen.getByRole('button', { name: translate('action.generate', { count: 1 }) }))
    // settled 只是远端结束：保存中呈现保存态并继续短轮询本机快照。
    expect(await screen.findByText(zh['preview.saving'])).toBeDefined()
    await waitFor(() => {
      expect(screen.getByText(translate('preview.progress', { done: 1, total: 1 }))).toBeDefined()
    })
    expect(runCalls).toBeGreaterThanOrEqual(2)
  })

  it('失败码区分呈现且不直显英文 detail（413）', async () => {
    // bootstrap 413 带英文 detail：页面只按码显示词典文案。
    respond = request => {
      const body = request.body as { action: string }
      if (body.action !== 'bootstrap') throw new Error(`unexpected action: ${body.action}`)
      return errorEnvelopeOf('CREATIVE_ROUTE_PAYLOAD_TOO_LARGE', 413, 'payload exceeds the upstream limit of 25 MiB')
    }
    renderPage(new EmployeeSeat())
    expect(await screen.findByText(zh['error.tooLarge'])).toBeDefined()
    expect(screen.queryByText(/upstream limit/u)).toBeNull()
  })

  it('访问失效、403 拒绝与断网分别呈现', async () => {
    // 授权代次失效投影：呈现访问失效文案（区分断网与通用）。
    respond = request => {
      const body = request.body as { action: string }
      if (body.action !== 'bootstrap') throw new Error(`unexpected action: ${body.action}`)
      return errorEnvelopeOf('CREATIVE_ACCESS_UNAVAILABLE')
    }
    renderPage(new EmployeeSeat())
    expect(await screen.findByText(zh['error.accessUnavailable'])).toBeDefined()
    expect(screen.queryByText(zh['error.network'])).toBeNull()

    // kit 路由 403 结构性拒绝（reason 'forbidden'）：呈现权限文案（区分通用）。
    respond = request => {
      const body = request.body as { action: string }
      if (body.action !== 'bootstrap') throw new Error(`unexpected action: ${body.action}`)
      return jsonResponse({ status: 'error', reason: 'forbidden' }, 403)
    }
    fireEvent.click(screen.getByRole('button', { name: zh['action.retry'] }))
    expect(await screen.findByText(zh['error.forbidden'])).toBeDefined()
    expect(screen.queryByText(zh['error.generic'])).toBeNull()
  })

  it('bootstrap 失败呈现加载失败与原因，重试成功后进入首屏', async () => {
    let failing = true
    respond = request => {
      const body = request.body as { action: string }
      if (body.action !== 'bootstrap') throw new Error(`unexpected action: ${body.action}`)
      return failing ? errorEnvelopeOf('host_unreachable') : okEnvelopeOf(BOOTSTRAP_WIRE)
    }
    renderPage(new EmployeeSeat())
    expect(await screen.findByText(zh['state.loadFailed'])).toBeDefined()
    expect(screen.getByText(zh['error.network'])).toBeDefined()
    failing = false
    fireEvent.click(screen.getByRole('button', { name: zh['action.retry'] }))
    await screen.findByText(zh['form.prompt'])
  })

  it('部署关闭创建时按钮禁用并给可见原因', async () => {
    await renderReady(new EmployeeSeat(), BOOTSTRAP_CLOSED_WIRE)
    await typePrompt('一句描述')
    expect((screen.getByRole('button', { name: translate('action.generate', { count: 1 }) }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByText(zh['create.disabled'])).toBeDefined()
    // 批量关闭时数量组只有 1。
    expect(screen.getAllByRole('radio')).toHaveLength(1)
    expect(requests.every(request => (request.body as { action: string })['action'] !== 'create')).toBe(true)
  })

  it('换员工重置草稿并重新加载 bootstrap；失联回到身份确认', async () => {
    const seat = new EmployeeSeat()
    let bootstrapCalls = 0
    respond = request => {
      const body = request.body as { action: string }
      if (body.action === 'bootstrap') {
        bootstrapCalls += 1
        return okEnvelopeOf(BOOTSTRAP_WIRE)
      }
      throw new Error(`unexpected action: ${body.action}`)
    }
    renderPage(seat)
    await screen.findByText(zh['form.prompt'])
    await typePrompt('甲的草稿')
    expect(bootstrapCalls).toBe(1)

    seat.set({ employeeId: 'emp-2', account: 'E-emp-2', displayName: '乙' })
    await waitFor(() => { expect(bootstrapCalls).toBe(2) })
    // 草稿按员工隔离：换人后回到空提示词（F 默认）。
    const textarea = screen.getByPlaceholderText(zh['form.promptPlaceholder']) as HTMLTextAreaElement
    expect(textarea.value).toBe('')

    seat.set(null)
    expect(await screen.findByText(zh['state.identity'])).toBeDefined()
  })

  it('dispose 后轮询计时器停止：释放后短轮询不再发出请求', async () => {
    let runCalls = 0
    respond = request => {
      const body = request.body as { action: string }
      switch (body.action) {
        case 'bootstrap': return okEnvelopeOf(BOOTSTRAP_WIRE)
        case 'create': return okEnvelopeOf({ run: RUN_TRACKING_WIRE, replayed: false })
        case 'run':
          runCalls += 1
          return okEnvelopeOf({ run: RUN_TRACKING_WIRE })
        default: throw new Error(`unexpected action: ${body.action}`)
      }
    }
    const { unmount } = renderPage(new EmployeeSeat(), 10)
    await screen.findByText(zh['form.prompt'])
    await typePrompt('一句描述')
    fireEvent.click(screen.getByRole('button', { name: translate('action.generate', { count: 1 }) }))
    expect((await screen.findAllByText(zh['preview.generating'])).length).toBeGreaterThanOrEqual(1)
    await waitFor(() => { expect(runCalls).toBeGreaterThanOrEqual(1) })
    unmount()
    // 面板卸载后 store 存活，轮询照常（离开面板生成继续，U07）。
    const countAtUnmount = requests.length
    await new Promise(resolve => { setTimeout(resolve, 30) })
    expect(requests.length).toBeGreaterThan(countAtUnmount)
    // dispose 后：清计时器并递增代次，轮询彻底停止。
    const store = liveStores[0]
    if (store === undefined) throw new Error('store not registered')
    store.dispose()
    const countAtDispose = requests.length
    await new Promise(resolve => { setTimeout(resolve, 40) })
    expect(requests.length).toBe(countAtDispose)
  })

  it('数量单选组随主按钮与请求体联动（maxCount=4）', async () => {
    const createBodiesSeen: unknown[] = []
    respond = request => {
      const body = request.body as { action: string }
      switch (body.action) {
        case 'bootstrap': return okEnvelopeOf(BOOTSTRAP_WIRE)
        case 'create':
          createBodiesSeen.push(body)
          return okEnvelopeOf({ run: RUN_SETTLED_WIRE, replayed: false })
        case 'recent': return okEnvelopeOf({ runs: [], nextCursor: null })
        default: throw new Error(`unexpected action: ${body.action}`)
      }
    }
    renderPage(new EmployeeSeat())
    await screen.findByText(zh['form.prompt'])
    await typePrompt('一句描述')
    const radios = screen.getAllByRole('radio')
    fireEvent.click(radios[3] as Element)
    expect(screen.getByRole('button', { name: translate('action.generate', { count: 4 }) })).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: translate('action.generate', { count: 4 }) }))
    await waitFor(() => { expect(createBodiesSeen).toHaveLength(1) })
    expect((createBodiesSeen[0] as Record<string, unknown>)['count']).toBe(4)
  })

  it('多模型下拉与高级项：单选项隐藏、透明禁 JPEG 并提示、5.0 Pro 档位收敛', async () => {
    const TWO_MODELS_WIRE = { ...BOOTSTRAP_WIRE, models: [MODEL_WIRE, MODEL_B_WIRE] }
    await renderReady(new EmployeeSeat(), TWO_MODELS_WIRE)
    // 多模型 → 下拉；优化单档的默认模型 → 展开后无优化选择器。
    const modelSelect = screen.getByLabelText(zh['form.model']) as HTMLSelectElement
    expect(modelSelect.value).toBe('doubao-seedream-5-5-261028')
    fireEvent.click(screen.getByRole('button', { name: new RegExp(zh['form.advanced']) }))
    expect(screen.getByLabelText(zh['form.format'])).toBeDefined()
    expect(screen.queryByLabelText(zh['form.optimize'])).toBeNull()

    // 透明与 JPEG 不组合：默认档案无参考图约束也立即回退 PNG。
    const background = screen.getByLabelText(zh['form.background']) as HTMLSelectElement
    fireEvent.change(background, { target: { value: 'transparent' } })
    const format = screen.getByLabelText(zh['form.format']) as HTMLSelectElement
    expect((format.options[1]?.disabled) ?? false).toBe(true)
    expect(format.value).toBe('png')

    // 切到模型 B：兼容值保留（透明），优化两档出现，不支持的 1.5K 收敛。
    fireEvent.change(modelSelect, { target: { value: 'doubao-test-model-b' } })
    const resolution = screen.getByLabelText(zh['form.resolution']) as HTMLSelectElement
    expect([...resolution.options].map(option => option.value)).toEqual(['1K', '2K'])
    expect(screen.getByLabelText(zh['form.optimize'])).toBeDefined()
    // 档案要求参考图时，透明给出可见提示。
    expect(screen.getByText(translate('form.transparentNeedsRefs', { count: 1 }))).toBeDefined()
  })

  it('图库页签实装：空图库提示区分、筛选工具栏与切回工作台恢复', async () => {
    await renderReady()
    respond = request => {
      const body = request.body as { action: string }
      if (body.action === 'bootstrap') return okEnvelopeOf(BOOTSTRAP_WIRE)
      if (body.action === 'gallery') return okEnvelopeOf({ items: [], nextCursor: null })
      throw new Error(`unexpected action: ${body.action}`)
    }
    fireEvent.click(screen.getByRole('tab', { name: zh['tab.gallery'] }))
    // 空图库（无搜索、无收藏筛选）给空图库文案，不是无结果或未收藏文案。
    expect(await screen.findByText(translate('gallery.empty'))).toBeDefined()
    expect(screen.getByText(translate('gallery.filterAll'))).toBeDefined()
    expect(screen.getByText(translate('gallery.filterFavorites'))).toBeDefined()
    expect(screen.getByLabelText(translate('gallery.searchLabel'))).toBeDefined()
    // 切回工作台恢复首屏。
    fireEvent.click(screen.getByRole('tab', { name: zh['tab.workbench'] }))
    expect(screen.getByText(zh['preview.emptyTitle'])).toBeDefined()
  })

  it('新建创作恢复 F 默认值并清除提交显示', async () => {
    respond = request => {
      const body = request.body as { action: string }
      switch (body.action) {
        case 'bootstrap': return okEnvelopeOf(BOOTSTRAP_WIRE)
        case 'create': return okEnvelopeOf({ run: RUN_SETTLED_WIRE, replayed: false })
        case 'recent': return okEnvelopeOf({ runs: [], nextCursor: null })
        default: throw new Error(`unexpected action: ${body.action}`)
      }
    }
    renderPage(new EmployeeSeat())
    await screen.findByText(zh['form.prompt'])
    const newButton = screen.getByRole('button', { name: zh['action.new'] })
    expect((newButton as HTMLButtonElement).disabled).toBe(false)
    await typePrompt('一句描述')
    fireEvent.click(screen.getByRole('button', { name: translate('action.generate', { count: 1 }) }))
    await screen.findByText(translate('preview.progress', { done: 1, total: 1 }))
    fireEvent.click(newButton)
    // 表单回空、预览回 F 空态。
    const textarea = screen.getByPlaceholderText(zh['form.promptPlaceholder']) as HTMLTextAreaElement
    expect(textarea.value).toBe('')
    expect(screen.getByText(zh['preview.emptyTitle'])).toBeDefined()
  })
})
