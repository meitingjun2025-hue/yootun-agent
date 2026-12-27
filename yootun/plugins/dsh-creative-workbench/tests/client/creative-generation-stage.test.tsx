/**
 * 创作台本次生成态舞台行为测试（vitest，jsdom；实施单
 * `docs/1218/features/creative-workbench-generation-stage.md` §5）：拦在真实
 * 读取层外侧替换全局 `fetch`、对象 URL 静态面，把真实 Host 响应喂给真实
 * `api.ts → flows.ts → creative-store → WorkbenchPage 全组件树`。覆盖用户真
 * 机反馈的可自动化部分——
 *
 * - 提交在途（延迟受理）中央不闪上一张旧图：无可操作上一张作品按钮、无保
 *   存表述（未受理不假称已生成）、舞台绑定提交时冻结快照（期间编辑草稿不
 *   改变显示）。
 * - 受理后生成态：单一状态文本、真实模型信息、本次参数取自受理投影。
 * - 过渡到保存与加载完成：保存相位呈现后画布承接已保存作品。
 * - 主动选历史保留：生成期间显式选择历史仍可查看旧图。
 * - 错误恢复：明确未受理就地呈现失败原因，无舞台、无假生成态。
 * 运行：`pnpm --filter @yootun/dsh-creative-workbench test`（vitest 段）。
 */
// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WorkbenchPage, type EmployeeObservable, type WorkbenchLocale, type WorkbenchTranslate } from '../../src/client/WorkbenchPage.tsx'
import { en, zh } from '../../src/client/locales.ts'
import { refZh } from '../../src/client/reference-locales.ts'
import { resultZh } from '../../src/client/result-locales.ts'
import { galleryZh } from '../../src/client/gallery-locales.ts'
import { detailZh } from '../../src/client/detail-locales.ts'
import { canvasZh } from '../../src/client/canvas-locales.ts'
import { CreativeWorkbenchStore } from '../../src/client/creative-store.ts'
import type { AccessEmployee } from '@yootun/dsh-workbench-access/src/types.ts'
import type { CreativeAssetId, CreativeRunId } from '../../src/client/schema.ts'

// ---------------------------------------------------------------------------
// fetch 替身：action JSON 与 /file 二进制两条路由（与 creative-page.test 同法）。
// ---------------------------------------------------------------------------

interface RecordedRequest {
  readonly url: string
  readonly body: Record<string, unknown>
}

let requests: RecordedRequest[] = []
let respond: (request: RecordedRequest) => Response | Promise<Response> = () => {
  throw new Error('test did not install a responder')
}

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 1])

const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const url = String(input)
  if (url.endsWith('/file')) {
    return new Response(PNG_BYTES, { status: 200, headers: { 'content-type': 'image/png' } })
  }
  const body = JSON.parse(typeof init?.body === 'string' ? init.body : 'null') as Record<string, unknown>
  const request: RecordedRequest = { url, body }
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
// 对象 URL 静态面替身（jsdom 不实现 Blob URL）。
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
// wire fixture：一段已保存历史 + 一次本次提交（runId/assetId 全程可辨）。
// ---------------------------------------------------------------------------

const OLD_UUID = '0a0a0a0a-4b5a-4678-9abc-def012345678'
const NEW_UUID = '0b1e2d3c-4b5a-4678-9abc-def012345678'
const RUN_OLD = `cwr-${OLD_UUID}` as CreativeRunId
const RUN_NEW = `cwr-${NEW_UUID}` as CreativeRunId
const ASSET_OLD = `cwa-${OLD_UUID}` as CreativeAssetId
const ASSET_NEW = `cwa-${NEW_UUID}` as CreativeAssetId

const OLD_PROMPT = '旧图提示词：东方明珠夜景'
const NEW_PROMPT = '本次新提示词：高山湖泊与白帆'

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

/** 本次提交的请求参数（比例/档位/格式全部异于默认，参数行可辨来源）。 */
const NEW_SETTINGS_WIRE = {
  channel: 'ark',
  model: 'doubao-seedream-5-5-261028',
  ratio: '3:4',
  resolution: '2K',
  outputFormat: 'jpeg',
  background: 'auto',
  optimizeMode: 'standard',
}

const OLD_SETTINGS_WIRE = {
  channel: 'ark',
  model: 'doubao-seedream-5-5-261028',
  ratio: null,
  resolution: '1K',
  outputFormat: 'png',
  background: 'auto',
  optimizeMode: 'standard',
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
  recent: [{
    runId: RUN_OLD,
    createdAt: '2026-12-17T08:32:00Z',
    updatedAt: '2026-12-17T08:33:00Z',
    phase: 'settled',
    requestedCount: 1,
    title: OLD_PROMPT,
    slots: [{ index: 1, remote: 'succeeded', save: 'saved', assetId: ASSET_OLD, errorCode: null }],
    cover: null,
  }],
  revision: 1,
}

function runWireOf(runId: CreativeRunId, phase: string, remote: string, save: string, prompt: string): Record<string, unknown> {
  return {
    runId,
    kind: 'image',
    createdAt: '2026-12-18T08:32:00Z',
    updatedAt: '2026-12-18T08:33:00Z',
    phase,
    requestedCount: 1,
    prompt,
    settings: runId === RUN_NEW ? NEW_SETTINGS_WIRE : OLD_SETTINGS_WIRE,
    referenceCount: 0,
    remoteId: null,
    slots: [{
      index: 1,
      remote,
      save,
      assetId: save === 'saved' ? (runId === RUN_NEW ? ASSET_NEW : ASSET_OLD) : null,
      errorCode: null,
    }],
    revision: 3,
  }
}

const UNKNOWN_UUID = '0c9e8d7c-4b5a-4678-9abc-def012345678'
const REJECTED_UUID = '0d8e7f6a-4b5a-4678-9abc-def012345678'
const RUN_UNKNOWN = `cwr-${UNKNOWN_UUID}` as CreativeRunId
const RUN_REJECTED = `cwr-${REJECTED_UUID}` as CreativeRunId

const FAILED_UUID = '0e7c6b5a-4b5a-4678-9abc-def012345678'
const RUN_FAILED = `cwr-${FAILED_UUID}` as CreativeRunId

const UNKNOWN_PROMPT = '结果不明批次提示词：雪山清晨'
const REJECTED_PROMPT = '未受理批次提示词：沙漠驼队'
const FAILED_PROMPT = '交付失败批次提示词：海边灯塔'

/** 终态空 run 的近史摘要（无作品、无远端 ID；errorCode 为稳定诊断码）。 */
function terminalSummaryWire(runId: CreativeRunId, phase: 'submissionUnknown' | 'rejected', errorCode: string | null): Record<string, unknown> {
  return {
    runId,
    createdAt: '2026-12-18T09:00:00Z',
    updatedAt: '2026-12-18T09:00:10Z',
    phase,
    requestedCount: 1,
    title: phase === 'submissionUnknown' ? UNKNOWN_PROMPT : REJECTED_PROMPT,
    slots: [{ index: 1, remote: phase === 'submissionUnknown' ? 'pending' : 'failed', save: 'none', assetId: null, errorCode }],
    cover: null,
  }
}

/** 详情读取对终态空 run 不发生（无已保存槽）；防御性返回旧图详情。 */
function terminalRunWire(runId: CreativeRunId, phase: 'submissionUnknown' | 'rejected', errorCode: string | null): Record<string, unknown> {
  const summary = terminalSummaryWire(runId, phase, errorCode)
  return {
    ...summary,
    kind: 'image',
    prompt: summary.title,
    settings: OLD_SETTINGS_WIRE,
    referenceCount: 0,
    remoteId: null,
    revision: 3,
  }
}

/** 详情读取（画布取详情核对身份：runId/index/assetId 必须与请求一致）。 */
function detailWireOf(runId: CreativeRunId, assetId: CreativeAssetId, prompt: string): Record<string, unknown> {
  return {
    assetId,
    runId,
    index: 1,
    kind: 'image',
    createdAt: '2026-12-18T08:32:00Z',
    mime: 'image/png',
    width: 1024,
    height: 1024,
    bytes: 2048,
    favorite: false,
    prompt,
    settings: runId === RUN_NEW ? NEW_SETTINGS_WIRE : OLD_SETTINGS_WIRE,
  }
}

// ---------------------------------------------------------------------------
// 渲染替身（与首屏测试同构）。
// ---------------------------------------------------------------------------

const ALICE: AccessEmployee = { employeeId: 'emp-1', account: 'E-emp-1', displayName: '甲' }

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

/** 注册词典的合并键集（与 index.ts 的注册词典同构）。 */
const allZh: Record<string, string> = { ...zh, ...refZh, ...resultZh, ...galleryZh, ...detailZh, ...canvasZh }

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

const liveStores: CreativeWorkbenchStore[] = []

function renderPage(employee: EmployeeObservable, pollIntervalMs = 5): void {
  const store = new CreativeWorkbenchStore({ employee, pollIntervalMs })
  liveStores.push(store)
  render(<WorkbenchPage locale={LOCALE_SEAT} t={translate} employee={employee} store={store} />)
}

/** 在提示词编辑器（contenteditable，testid 定位）整段输入并派发 input。 */
function typePrompt(text: string): HTMLElement {
  const editor = screen.getByTestId('prompt-editor')
  fireEvent.input(editor, { target: { textContent: text } })
  return editor
}

/** 编辑器可见文本（contenteditable 无 value，textContent 即当前内容）。 */
function promptText(): string {
  return screen.getByTestId('prompt-editor').textContent ?? ''
}

function submitButton(): HTMLButtonElement {
  return screen.getByRole('button', { name: translate('action.generate', { count: 1 }) }) as HTMLButtonElement
}

describe('创作台本次生成态舞台', () => {
  it('延迟受理不闪旧图：中央只有本次提交态，绑定冻结快照，无保存表述', async () => {
    let releaseCreate: ((response: Response) => void) | undefined
    respond = request => {
      const body = request.body
      switch (body['action']) {
        case 'bootstrap': return okEnvelopeOf(BOOTSTRAP_WIRE)
        case 'asset': return okEnvelopeOf({ asset: detailWireOf(RUN_OLD, ASSET_OLD, OLD_PROMPT) })
        case 'create': return new Promise<Response>(resolve => { releaseCreate = resolve })
        case 'run': return okEnvelopeOf({ run: String(body['runId']) === RUN_NEW
          ? runWireOf(RUN_NEW, 'tracking', 'queued', 'none', NEW_PROMPT)
          : runWireOf(RUN_OLD, 'settled', 'succeeded', 'saved', OLD_PROMPT) })
        default: throw new Error(`unexpected action: ${String(body['action'])}`)
      }
    }
    renderPage(new EmployeeSeat())
    await screen.findByText(zh['form.prompt'])
    await typePrompt(NEW_PROMPT)
    fireEvent.click(submitButton())

    // 提交在途：中央只有本次提交态舞台；无画布、无旧图、无任何可操作的
    // 上一张作品按钮（近史栏保留选择入口是主动选历史，不属于中央）。
    const stage = await screen.findByTestId('generation-stage')
    expect(stage.getAttribute('data-phase')).toBe('submitting')
    expect(stage.getAttribute('role')).toBe('status')
    expect(screen.queryByTestId('studio-canvas')).toBeNull()
    expect(screen.queryByTestId('canvas-image')).toBeNull()
    expect(screen.queryByTestId('canvas-actions')).toBeNull()
    // 未受理不假称已生成：无保存表述、无完成态画布元信息。
    expect(screen.queryByText(zh['preview.saving'])).toBeNull()
    expect(screen.queryByText(canvasZh['canvas.saveSaved'])).toBeNull()
    expect(screen.queryByTestId('canvas-meta')).toBeNull()
    // 舞台绑定提交时冻结快照：提示词、模型与参数行如实。
    expect(screen.getByTestId('generation-stage-prompt').textContent).toBe(NEW_PROMPT)
    expect(screen.getByTestId('generation-stage-params').textContent).toContain('自动')
    expect(screen.getByTestId('generation-stage-params').textContent).toContain('1K')

    // 快照绑定而非可变草稿：延迟受理期间编辑草稿，舞台显示不变。
    await typePrompt('被编辑的草稿提示词')
    expect(screen.getByTestId('generation-stage-prompt').textContent).toBe(NEW_PROMPT)
    expect(promptText()).toBe('被编辑的草稿提示词')

    // 放行受理：进入生成相位（用例收尾，衔接下一用例的详细断言）。
    releaseCreate?.(okEnvelopeOf({ run: runWireOf(RUN_NEW, 'tracking', 'queued', 'none', NEW_PROMPT), replayed: false }))
    await waitFor(() => {
      expect(screen.getByTestId('generation-stage').getAttribute('data-phase')).toBe('generating')
    })
  })

  it('受理后生成态：单一状态文本、真实模型信息、本次参数取自受理投影', async () => {
    respond = request => {
      const body = request.body
      switch (body['action']) {
        case 'bootstrap': return okEnvelopeOf(BOOTSTRAP_WIRE)
        case 'asset': return okEnvelopeOf({ asset: detailWireOf(RUN_OLD, ASSET_OLD, OLD_PROMPT) })
        case 'create': return okEnvelopeOf({ run: runWireOf(RUN_NEW, 'tracking', 'running', 'none', NEW_PROMPT), replayed: false })
        case 'run': return okEnvelopeOf({ run: String(body['runId']) === RUN_NEW
          ? runWireOf(RUN_NEW, 'tracking', 'running', 'none', NEW_PROMPT)
          : runWireOf(RUN_OLD, 'settled', 'succeeded', 'saved', OLD_PROMPT) })
        default: throw new Error(`unexpected action: ${String(body['action'])}`)
      }
    }
    renderPage(new EmployeeSeat(), 200)
    await screen.findByText(zh['form.prompt'])
    await typePrompt(NEW_PROMPT)
    fireEvent.click(submitButton())
    await waitFor(() => {
      expect(screen.getByTestId('generation-stage').getAttribute('data-phase')).toBe('generating')
    })

    // 单一状态文本：中央标题是唯一的生成中文本（近史瓦片状态是另一词典键）。
    expect(screen.getAllByText(zh['preview.generating'])).toHaveLength(1)
    // 正中只有可读模型显示名，不重复直出 modelId。
    expect(screen.getByTestId('generation-stage').textContent).toContain('Seedream 5.5')
    expect(screen.getByTestId('generation-stage').textContent).not.toContain('doubao-seedream')
    // 本次参数取自受理投影（3:4 / 2K / 1 张 / JPEG），不是草稿默认值。
    const params = screen.getByTestId('generation-stage-params').textContent ?? ''
    expect(params).toContain('3:4')
    expect(params).toContain('2K')
    expect(params).toContain(translate('stage.countValue', { count: 1 }))
    expect(params).toContain('JPEG')
    expect(screen.getByTestId('generation-stage-prompt').textContent).toBe(NEW_PROMPT)
    // 无假进度：无进度百分比或耗时文本（进行态只读生成中）。
    expect(screen.queryByText(translate('preview.progress', { done: 0, total: 1 }))).toBeNull()

    // 受理后编辑草稿：舞台仍绑定受理投影。
    await typePrompt('生成期间改掉的提示词')
    expect(screen.getByTestId('generation-stage-prompt').textContent).toBe(NEW_PROMPT)
  })

  it('过渡到保存并加载完成：保存相位呈现后画布承接已保存作品', async () => {
    let saveComplete = false
    respond = request => {
      const body = request.body
      switch (body['action']) {
        case 'bootstrap': return okEnvelopeOf(BOOTSTRAP_WIRE)
        case 'asset': {
          const assetId = String(body['assetId'])
          return okEnvelopeOf({ asset: assetId === ASSET_NEW
            ? detailWireOf(RUN_NEW, ASSET_NEW, NEW_PROMPT)
            : detailWireOf(RUN_OLD, ASSET_OLD, OLD_PROMPT) })
        }
        case 'create': return okEnvelopeOf({ run: runWireOf(RUN_NEW, 'settled', 'succeeded', 'fetching', NEW_PROMPT), replayed: false })
        case 'run':
          if (body['runId'] === RUN_OLD) {
            return okEnvelopeOf({ run: runWireOf(RUN_OLD, 'settled', 'succeeded', 'saved', OLD_PROMPT) })
          }
          return okEnvelopeOf({ run: runWireOf(RUN_NEW, 'settled', 'succeeded', saveComplete ? 'saved' : 'fetching', NEW_PROMPT) })
        case 'recent': return okEnvelopeOf({ runs: [], nextCursor: null })
        default: throw new Error(`unexpected action: ${String(body['action'])}`)
      }
    }
    renderPage(new EmployeeSeat(), 20)
    await screen.findByText(zh['form.prompt'])
    await typePrompt(NEW_PROMPT)
    fireEvent.click(submitButton())
    // 先核对保存阶段及文案，再允许后续轮询取到已保存的作品。
    await waitFor(() => {
      expect(screen.getByTestId('generation-stage').getAttribute('data-phase')).toBe('saving')
      expect(screen.getByText(zh['preview.saving'])).toBeDefined()
    })
    saveComplete = true
    await waitFor(() => {
      expect(screen.queryByTestId('generation-stage')).toBeNull()
    })
    expect((await screen.findByTestId('canvas-image')).getAttribute('alt')).toBe(NEW_PROMPT)
    expect(screen.getByTestId('studio-canvas')).toBeDefined()
  })

  it('生成中新建创作：本批次留在近史并可从近史跟随到落定作品', async () => {
    let released = false
    const summaryWire = (): Record<string, unknown> => ({
      runId: RUN_NEW,
      createdAt: '2026-12-18T09:10:00Z',
      updatedAt: '2026-12-18T09:10:05Z',
      phase: released ? 'settled' : 'tracking',
      requestedCount: 1,
      title: NEW_PROMPT,
      images: [{ index: 1, remote: released ? 'succeeded' : 'queued', save: released ? 'saved' : 'none', assetId: released ? ASSET_NEW : null }],
      cover: null,
    })
    respond = request => {
      const body = request.body
      switch (body['action']) {
        case 'bootstrap': return okEnvelopeOf(BOOTSTRAP_WIRE)
        case 'asset': return okEnvelopeOf({ asset: detailWireOf(RUN_NEW, ASSET_NEW, NEW_PROMPT) })
        case 'create': return okEnvelopeOf({ run: runWireOf(RUN_NEW, 'tracking', 'queued', 'none', NEW_PROMPT), replayed: false })
        case 'run': return okEnvelopeOf({ run: String(body['runId']) === RUN_NEW
          ? runWireOf(RUN_NEW, released ? 'settled' : 'tracking', released ? 'succeeded' : 'queued', released ? 'saved' : 'none', NEW_PROMPT)
          : runWireOf(RUN_OLD, 'settled', 'succeeded', 'saved', OLD_PROMPT) })
        case 'recent': return okEnvelopeOf({ runs: [summaryWire(), ...BOOTSTRAP_WIRE.recent as Record<string, unknown>[]], nextCursor: null })
        default: throw new Error(`unexpected action: ${String(body['action'])}`)
      }
    }
    renderPage(new EmployeeSeat(), 10)
    await screen.findByText(zh['form.prompt'])
    await typePrompt(NEW_PROMPT)
    fireEvent.click(submitButton())
    await waitFor(() => { expect(screen.getByTestId('generation-stage').getAttribute('data-phase')).toBe('generating') })
    // 新建创作：中央回到新草稿（无舞台），但本批次留在近史，不再从页面消失。
    fireEvent.click(screen.getByRole('button', { name: new RegExp(zh['action.new']) }))
    await waitFor(() => { expect(screen.queryByTestId('generation-stage')).toBeNull() })
    const tile = await screen.findByRole('button', { name: new RegExp('高山湖泊与白帆') })
    expect(tile.getAttribute('aria-label')).toContain(resultZh['result.slotGenerating'])
    // 从近史选回：watched 快照承接生成态，随后台落定自动换成原图画布（无需再点）。
    fireEvent.click(tile)
    await waitFor(() => { expect(screen.getByTestId('generation-stage').getAttribute('data-phase')).toBe('generating') })
    released = true
    await screen.findByTestId('canvas-image')
    expect(screen.queryByTestId('generation-stage')).toBeNull()
    expect(requests.filter(row => row.body['action'] === 'create')).toHaveLength(1)
  })

  it('重载后近史中的进行中批次：选中即跟随落定，不停在一次性的生成中快照', async () => {
    let released = false
    const trackingSummary = {
      runId: RUN_NEW,
      createdAt: '2026-12-18T09:10:00Z',
      updatedAt: '2026-12-18T09:10:05Z',
      phase: 'tracking',
      requestedCount: 1,
      title: NEW_PROMPT,
      images: [{ index: 1, remote: 'queued', save: 'none', assetId: null }],
      cover: null,
    }
    respond = request => {
      const body = request.body
      switch (body['action']) {
        case 'bootstrap': return okEnvelopeOf({ ...BOOTSTRAP_WIRE, recent: [trackingSummary, ...BOOTSTRAP_WIRE.recent as Record<string, unknown>[]] })
        case 'asset': return okEnvelopeOf({ asset: detailWireOf(RUN_NEW, ASSET_NEW, NEW_PROMPT) })
        case 'run': return okEnvelopeOf({ run: String(body['runId']) === RUN_NEW
          ? runWireOf(RUN_NEW, released ? 'settled' : 'tracking', released ? 'succeeded' : 'queued', released ? 'saved' : 'none', NEW_PROMPT)
          : runWireOf(RUN_OLD, 'settled', 'succeeded', 'saved', OLD_PROMPT) })
        case 'recent': return okEnvelopeOf({ runs: [trackingSummary, ...BOOTSTRAP_WIRE.recent as Record<string, unknown>[]], nextCursor: null })
        default: throw new Error(`unexpected action: ${String(body['action'])}`)
      }
    }
    renderPage(new EmployeeSeat(), 10)
    await screen.findByText(zh['form.prompt'])
    // 首屏自动落到最新的进行中批次：中央是生成态舞台。
    await waitFor(() => { expect(screen.getByTestId('generation-stage').getAttribute('data-phase')).toBe('generating') })
    // 后台落定：只读跟随把中央推进到原图画布，不停在一次性快照的「生成中」。
    released = true
    await screen.findByTestId('canvas-image')
    expect(screen.queryByTestId('generation-stage')).toBeNull()
    expect(requests.filter(row => row.body['action'] === 'create')).toHaveLength(0)
  })

  it('主动选历史保留：生成期间显式选择历史仍可查看旧图', async () => {
    respond = request => {
      const body = request.body
      switch (body['action']) {
        case 'bootstrap': return okEnvelopeOf(BOOTSTRAP_WIRE)
        case 'asset': return okEnvelopeOf({ asset: detailWireOf(RUN_OLD, ASSET_OLD, OLD_PROMPT) })
        case 'create': return okEnvelopeOf({ run: runWireOf(RUN_NEW, 'tracking', 'queued', 'none', NEW_PROMPT), replayed: false })
        case 'run': return okEnvelopeOf({ run: String(body['runId']) === RUN_NEW
          ? runWireOf(RUN_NEW, 'tracking', 'queued', 'none', NEW_PROMPT)
          : runWireOf(RUN_OLD, 'settled', 'succeeded', 'saved', OLD_PROMPT) })
        default: throw new Error(`unexpected action: ${String(body['action'])}`)
      }
    }
    renderPage(new EmployeeSeat(), 200)
    await screen.findByText(zh['form.prompt'])
    await typePrompt(NEW_PROMPT)
    fireEvent.click(submitButton())
    await waitFor(() => {
      expect(screen.getByTestId('generation-stage').getAttribute('data-phase')).toBe('generating')
    })
    // 显式选择近史中的旧图：画布呈现旧图，舞台退出（主动选择优先于生成态）。
    fireEvent.click(screen.getByRole('button', { name: new RegExp(OLD_PROMPT) }))
    expect(await screen.findByTestId('canvas-image')).toBeDefined()
    expect(screen.queryByTestId('generation-stage')).toBeNull()
    expect(screen.getByTestId('studio-canvas')).toBeDefined()
  })

  it('错误恢复：明确未受理就地呈现失败原因，无舞台无假生成态，历史仍可查看', async () => {
    respond = request => {
      const body = request.body
      switch (body['action']) {
        case 'bootstrap': return okEnvelopeOf(BOOTSTRAP_WIRE)
        case 'asset': return okEnvelopeOf({ asset: detailWireOf(RUN_OLD, ASSET_OLD, OLD_PROMPT) })
        case 'create': return jsonResponse({ status: 'error', reason: 'CREATIVE_STORE_BUSY' })
        case 'run': return okEnvelopeOf({ run: runWireOf(RUN_OLD, 'settled', 'succeeded', 'saved', OLD_PROMPT) })
        default: throw new Error(`unexpected action: ${String(body['action'])}`)
      }
    }
    renderPage(new EmployeeSeat())
    await screen.findByText(zh['form.prompt'])
    await typePrompt(NEW_PROMPT)
    fireEvent.click(submitButton())
    // 明确前置拒绝：表单就地呈现可重试失败；无舞台、无生成表述。
    expect(await screen.findByText(zh['error.busy'])).toBeDefined()
    expect(screen.queryByTestId('generation-stage')).toBeNull()
    // 预览回退近史（既有错误恢复语义）：历史画布仍在，但本次提交没有舞台假态。
    expect(await screen.findByTestId('studio-canvas')).toBeDefined()
    // 失败后可按新意图重提（错误恢复入口不变）。
    expect(submitButton().disabled).toBe(false)
  })

  it('结果未确定终态：舞台单一状态、核实提示、稳定诊断码与移除入口，左右无生成表述', async () => {
    const bootstrapWire = {
      ...BOOTSTRAP_WIRE,
      recent: [...BOOTSTRAP_WIRE.recent, terminalSummaryWire(RUN_UNKNOWN, 'submissionUnknown', 'CREATIVE_PROTOCOL_INVALID')],
    }
    respond = request => {
      const body = request.body
      switch (body['action']) {
        case 'bootstrap': return okEnvelopeOf(bootstrapWire)
        case 'asset': return okEnvelopeOf({ asset: detailWireOf(RUN_OLD, ASSET_OLD, OLD_PROMPT) })
        case 'run': return okEnvelopeOf({ run: String(body['runId']) === RUN_UNKNOWN
          ? terminalRunWire(RUN_UNKNOWN, 'submissionUnknown', 'CREATIVE_PROTOCOL_INVALID')
          : runWireOf(RUN_OLD, 'settled', 'succeeded', 'saved', OLD_PROMPT) })
        case 'imageTaskLookup': return okEnvelopeOf({ found: false })
        default: throw new Error(`unexpected action: ${String(body['action'])}`)
      }
    }
    renderPage(new EmployeeSeat())
    await screen.findByText(zh['form.prompt'])
    // 近史瓦片不再是「生成中」：终态短语可辨，完整状态进可访问名。
    expect(screen.getByText(resultZh['result.tileUnknown'])).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: /结果未确定，可能已计费/ }))
    // 中央是 unknown 舞台而非生成中：不把不确定当失败或成功，附可理解的核实提示。
    const stage = await screen.findByTestId('generation-stage')
    expect(stage.getAttribute('data-phase')).toBe('unknown')
    expect(screen.getByText(zh['preview.unknown'])).toBeDefined()
    expect(screen.getByText(zh['preview.unknownHint'])).toBeDefined()
    expect(screen.queryByText(zh['preview.generating'])).toBeNull()
    expect(screen.queryByTestId('studio-canvas')).toBeNull()
    // 诊断码行：只显示经固定形状过滤的稳定码。
    expect(screen.getByTestId('generation-stage-code').textContent).toBe('CREATIVE_PROTOCOL_INVALID')
    // 可本机移除的空白记录：入口在舞台终态操作槽。
    expect(screen.getByRole('button', { name: zh['action.removeRun'] })).toBeDefined()
  })

  it('诊断码过滤：非固定形状的上游文本不进入舞台', async () => {
    const bootstrapWire = {
      ...BOOTSTRAP_WIRE,
      recent: [...BOOTSTRAP_WIRE.recent, terminalSummaryWire(RUN_UNKNOWN, 'submissionUnknown', 'boom with /etc/passwd 上游消息')],
    }
    respond = request => {
      const body = request.body
      switch (body['action']) {
        case 'bootstrap': return okEnvelopeOf(bootstrapWire)
        case 'asset': return okEnvelopeOf({ asset: detailWireOf(RUN_OLD, ASSET_OLD, OLD_PROMPT) })
        case 'run': return okEnvelopeOf({ run: terminalRunWire(RUN_UNKNOWN, 'submissionUnknown', 'boom with /etc/passwd 上游消息') })
        case 'imageTaskLookup': return okEnvelopeOf({ found: false })
        default: throw new Error(`unexpected action: ${String(body['action'])}`)
      }
    }
    renderPage(new EmployeeSeat())
    await screen.findByText(zh['form.prompt'])
    fireEvent.click(screen.getByRole('button', { name: /结果未确定，可能已计费/ }))
    await screen.findByTestId('generation-stage')
    // 任意上游自由文本不显示；诊断码行整行缺省。
    expect(screen.queryByTestId('generation-stage-code')).toBeNull()
    expect(screen.queryByText(/boom/)).toBeNull()
    expect(screen.queryByText(/passwd/)).toBeNull()
  })

  it('未受理终态：按稳定码映射原因、瓦片未受理、移除入口保留', async () => {
    const bootstrapWire = {
      ...BOOTSTRAP_WIRE,
      recent: [...BOOTSTRAP_WIRE.recent, terminalSummaryWire(RUN_REJECTED, 'rejected', 'CREATIVE_ACCESS_LOST')],
    }
    respond = request => {
      const body = request.body
      switch (body['action']) {
        case 'bootstrap': return okEnvelopeOf(bootstrapWire)
        case 'asset': return okEnvelopeOf({ asset: detailWireOf(RUN_OLD, ASSET_OLD, OLD_PROMPT) })
        case 'run': return okEnvelopeOf({ run: terminalRunWire(RUN_REJECTED, 'rejected', 'CREATIVE_ACCESS_LOST') })
        default: throw new Error(`unexpected action: ${String(body['action'])}`)
      }
    }
    renderPage(new EmployeeSeat())
    await screen.findByText(zh['form.prompt'])
    expect(screen.getByText(resultZh['result.tileRejected'])).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: /本次生成未受理/ }))
    const stage = await screen.findByTestId('generation-stage')
    expect(stage.getAttribute('data-phase')).toBe('rejected')
    // 原因按稳定码映射为可读文案，不透传上游自由文本。
    expect(screen.getByText(zh['error.forbidden'])).toBeDefined()
    expect(screen.getByTestId('generation-stage-code').textContent).toBe('CREATIVE_ACCESS_LOST')
    expect(screen.getByRole('button', { name: zh['action.removeRun'] })).toBeDefined()
  })

  it('移除空白记录：确认框说明仅本机；确认后 Host 移除、近史与中央清理、焦点转空态', async () => {
    let recentRuns: Record<string, unknown>[] = [...BOOTSTRAP_WIRE.recent as Record<string, unknown>[], terminalSummaryWire(RUN_UNKNOWN, 'submissionUnknown', 'CREATIVE_PROTOCOL_INVALID')]
    respond = request => {
      const body = request.body
      switch (body['action']) {
        case 'bootstrap': return okEnvelopeOf({ ...BOOTSTRAP_WIRE, recent: recentRuns })
        case 'recent': return okEnvelopeOf({ runs: recentRuns, nextCursor: null })
        case 'asset': return okEnvelopeOf({ asset: detailWireOf(RUN_OLD, ASSET_OLD, OLD_PROMPT) })
        case 'run': return okEnvelopeOf({ run: String(body['runId']) === RUN_UNKNOWN
          ? terminalRunWire(RUN_UNKNOWN, 'submissionUnknown', 'CREATIVE_PROTOCOL_INVALID')
          : runWireOf(RUN_OLD, 'settled', 'succeeded', 'saved', OLD_PROMPT) })
        case 'removeRun': {
          expect(body['confirm']).toBe(true)
          expect(body['runId']).toBe(RUN_UNKNOWN)
          recentRuns = recentRuns.filter(row => row['runId'] !== RUN_UNKNOWN)
          return okEnvelopeOf({ runId: RUN_UNKNOWN, removed: true })
        }
        case 'imageTaskLookup': return okEnvelopeOf({ found: false })
        default: throw new Error(`unexpected action: ${String(body['action'])}`)
      }
    }
    renderPage(new EmployeeSeat())
    await screen.findByText(zh['form.prompt'])
    fireEvent.click(screen.getByRole('button', { name: /结果未确定，可能已计费/ }))
    await screen.findByTestId('generation-stage')
    // 打开确认框：文案明确仅本机、不取消或重发远端任务。
    fireEvent.click(screen.getByRole('button', { name: zh['action.removeRun'] }))
    expect(await screen.findByText(zh['confirm.removeRunTitle'])).toBeDefined()
    expect(screen.getByText(zh['confirm.removeRunBody'])).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: zh['confirm.removeRunAccept'] }))
    // 移除持久化生效：近史瓦片消失、焦点转到下一张（旧图预览承接）、无舞台残留。
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: /结果未确定，可能已计费/ })).toBeNull()
    })
    expect(screen.queryByTestId('generation-stage')).toBeNull()
    expect(await screen.findByTestId('studio-canvas')).toBeDefined()
    // Host 只收到一次显式确认的移除请求。
    const removeRequests = requests.filter(row => row.body['action'] === 'removeRun')
    expect(removeRequests.length).toBe(1)
  })

  it('上游失败的空批次：状态块提供移除入口，有作品的批次没有；确认后近史与中央清理', async () => {
    const failedSummary = (): Record<string, unknown> => ({
      runId: RUN_FAILED,
      createdAt: '2026-12-22T03:07:34Z',
      updatedAt: '2026-12-22T03:08:00Z',
      phase: 'settled',
      requestedCount: 1,
      title: FAILED_PROMPT,
      images: [{ index: 1, remote: 'failed', save: 'none', assetId: null }],
      cover: null,
    })
    // 最新在前：首屏自动落到失败批次。
    let recentRuns: Record<string, unknown>[] = [failedSummary(), ...BOOTSTRAP_WIRE.recent as Record<string, unknown>[]]
    respond = request => {
      const body = request.body
      switch (body['action']) {
        case 'bootstrap': return okEnvelopeOf({ ...BOOTSTRAP_WIRE, recent: recentRuns })
        case 'recent': return okEnvelopeOf({ runs: recentRuns, nextCursor: null })
        case 'asset': return okEnvelopeOf({ asset: detailWireOf(RUN_OLD, ASSET_OLD, OLD_PROMPT) })
        case 'run': return okEnvelopeOf({ run: String(body['runId']) === RUN_FAILED
          ? {
              ...runWireOf(RUN_FAILED, 'settled', 'failed', 'none', FAILED_PROMPT),
              remoteId: 'ark_image_single_00000000000000000000000000000001',
              slots: [{ index: 1, remote: 'failed', save: 'none', assetId: null, errorCode: 'MEDIA_OUTPUT_DELIVERY_FAILED' }],
            }
          : runWireOf(RUN_OLD, 'settled', 'succeeded', 'saved', OLD_PROMPT) })
        case 'removeRun': {
          expect(body['confirm']).toBe(true)
          expect(body['runId']).toBe(RUN_FAILED)
          recentRuns = recentRuns.filter(row => row['runId'] !== RUN_FAILED)
          return okEnvelopeOf({ runId: RUN_FAILED, removed: true })
        }
        default: throw new Error(`unexpected action: ${String(body['action'])}`)
      }
    }
    renderPage(new EmployeeSeat(), 10)
    await screen.findByText(zh['form.prompt'])
    // 首屏自动落到最新的失败批次：settled 不进舞台，失败状态块带再次生成与移除入口。
    await waitFor(() => { expect(screen.queryByTestId('generation-stage')).toBeNull() })
    expect(screen.getByRole('button', { name: resultZh['result.actionRegenerate'] })).toBeDefined()
    expect(screen.getByRole('button', { name: zh['action.removeRun'] })).toBeDefined()
    // 有作品的旧批次：没有移除入口。
    fireEvent.click(screen.getByRole('button', { name: /东方明珠/ }))
    await screen.findByTestId('studio-canvas')
    expect(screen.queryByRole('button', { name: zh['action.removeRun'] })).toBeNull()
    // 回到失败批次：确认框明确仅本机；确认后近史瓦片消失、中央承接旧图。
    fireEvent.click(screen.getByRole('button', { name: new RegExp('海边灯塔') }))
    fireEvent.click(await screen.findByRole('button', { name: zh['action.removeRun'] }))
    expect(await screen.findByText(zh['confirm.removeRunTitle'])).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: zh['confirm.removeRunAccept'] }))
    await waitFor(() => { expect(screen.queryByRole('button', { name: new RegExp('海边灯塔') })).toBeNull() })
    expect(await screen.findByTestId('studio-canvas')).toBeDefined()
    expect(screen.queryByTestId('generation-stage')).toBeNull()
    expect(requests.filter(row => row.body['action'] === 'removeRun')).toHaveLength(1)
    expect(requests.filter(row => row.body['action'] === 'create')).toHaveLength(0)
  })

  it('移除失败：记录保留、页面提示可重试', async () => {
    const bootstrapWire = {
      ...BOOTSTRAP_WIRE,
      recent: [...BOOTSTRAP_WIRE.recent, terminalSummaryWire(RUN_UNKNOWN, 'submissionUnknown', 'CREATIVE_PROTOCOL_INVALID')],
    }
    respond = request => {
      const body = request.body
      switch (body['action']) {
        case 'bootstrap': return okEnvelopeOf(bootstrapWire)
        case 'asset': return okEnvelopeOf({ asset: detailWireOf(RUN_OLD, ASSET_OLD, OLD_PROMPT) })
        case 'run': return okEnvelopeOf({ run: String(body['runId']) === RUN_UNKNOWN
          ? terminalRunWire(RUN_UNKNOWN, 'submissionUnknown', 'CREATIVE_PROTOCOL_INVALID')
          : runWireOf(RUN_OLD, 'settled', 'succeeded', 'saved', OLD_PROMPT) })
        case 'removeRun': return jsonResponse({ status: 'error', reason: 'CREATIVE_STORE_STATE_INVALID' })
        case 'imageTaskLookup': return okEnvelopeOf({ found: false })
        default: throw new Error(`unexpected action: ${String(body['action'])}`)
      }
    }
    renderPage(new EmployeeSeat())
    await screen.findByText(zh['form.prompt'])
    fireEvent.click(screen.getByRole('button', { name: /结果未确定，可能已计费/ }))
    await screen.findByTestId('generation-stage')
    fireEvent.click(screen.getByRole('button', { name: zh['action.removeRun'] }))
    fireEvent.click(await screen.findByRole('button', { name: zh['confirm.removeRunAccept'] }))
    expect(await screen.findByText(zh['action.removeFailed'])).toBeDefined()
    expect(screen.getByRole('button', { name: /结果未确定，可能已计费/ })).toBeDefined()
    expect(screen.getByTestId('generation-stage')).toBeDefined()
  })

  it('找回结果命中：查回后从 tracking 跟随落定，实际渲染原图，零创建请求', async () => {
    const recoveredRemoteId = 'ark_image_single_00000000000000000000000000000001'
    let lookupCalls = 0
    // 场景时钟：查回时 run 在 Host 侧仍是 tracking；release() 模拟后台随后落定
    // （settled + 已保存）。'run' 读取按当前时钟返回。
    let released = false
    const trackingWire = (): Record<string, unknown> => ({
      ...terminalRunWire(RUN_UNKNOWN, 'submissionUnknown', null),
      phase: 'tracking',
      remoteId: recoveredRemoteId,
      slots: [{ index: 1, remote: 'queued', save: 'none', assetId: null, errorCode: null }],
    })
    const savedWire = (): Record<string, unknown> => ({
      ...terminalRunWire(RUN_UNKNOWN, 'submissionUnknown', null),
      phase: 'settled',
      remoteId: recoveredRemoteId,
      slots: [{ index: 1, remote: 'succeeded', save: 'saved', assetId: ASSET_NEW, errorCode: null }],
    })
    respond = request => {
      const body = request.body
      switch (body['action']) {
        case 'bootstrap': return okEnvelopeOf({
          ...BOOTSTRAP_WIRE,
          recent: [...BOOTSTRAP_WIRE.recent as Record<string, unknown>[], terminalSummaryWire(RUN_UNKNOWN, 'submissionUnknown', 'CREATIVE_PROTOCOL_INVALID')],
        })
        case 'asset': return okEnvelopeOf({ asset: { ...detailWireOf(RUN_NEW, ASSET_NEW, UNKNOWN_PROMPT), runId: RUN_UNKNOWN } })
        case 'run': return okEnvelopeOf({ run: String(body['runId']) === RUN_UNKNOWN
          ? (released ? savedWire() : trackingWire())
          : runWireOf(RUN_OLD, 'settled', 'succeeded', 'saved', OLD_PROMPT) })
        case 'recent': return okEnvelopeOf({
          runs: released
            ? [{ ...terminalSummaryWire(RUN_UNKNOWN, 'submissionUnknown', null), phase: 'settled', slots: [{ index: 1, remote: 'succeeded', save: 'saved', assetId: ASSET_NEW, errorCode: null }] }]
            : [{ ...terminalSummaryWire(RUN_UNKNOWN, 'submissionUnknown', 'CREATIVE_PROTOCOL_INVALID'), phase: 'tracking', slots: [{ index: 1, remote: 'queued', save: 'none', assetId: null, errorCode: null }] }],
          nextCursor: null,
        })
        case 'imageTaskLookup': {
          lookupCalls += 1
          return okEnvelopeOf({ found: true, run: trackingWire() })
        }
        default: throw new Error(`unexpected action: ${String(body['action'])}`)
      }
    }
    renderPage(new EmployeeSeat(), 10)
    await screen.findByText(zh['form.prompt'])
    // 自动核实有界：加载后对 unknown run 恰好一次只读查找（此刻返回 tracking）。
    await waitFor(() => { expect(lookupCalls).toBe(1) })
    // 打开该历史：查回后近史瓦片已是 tracking 文案；watched 快照承接 tracking，
    // 中央是生成态舞台（没有假完成态画布）。
    fireEvent.click(screen.getByRole('button', { name: new RegExp(UNKNOWN_PROMPT) }))
    const stage = await screen.findByTestId('generation-stage')
    expect(stage.getAttribute('data-phase')).toBe('generating')
    expect(screen.queryByTestId('canvas-image')).toBeNull()
    // 后台落定：watched 轮询只读跟随，直到实际渲染出原图画布（不仅检查相位）。
    released = true
    await screen.findByTestId('canvas-image')
    expect(screen.queryByTestId('generation-stage')).toBeNull()
    // 只读红线：全程零创建请求；同 run 不再自动重查（有界）。
    expect(requests.filter(row => row.body['action'] === 'create')).toHaveLength(0)
    expect(lookupCalls).toBe(1)
  })

  it('当前提交结果不明（active unknown）手动找回：承接 tracking 并跟随落定渲染原图', async () => {
    let lookupCalls = 0
    let released = false
    const trackingWire = (): Record<string, unknown> => ({
      ...runWireOf(RUN_NEW, 'tracking', 'queued', 'none', NEW_PROMPT),
      phase: 'tracking',
      remoteId: 'ark_image_single_00000000000000000000000000000001',
    })
    respond = request => {
      const body = request.body
      switch (body['action']) {
        case 'bootstrap': return okEnvelopeOf(BOOTSTRAP_WIRE)
        case 'asset': return okEnvelopeOf({ asset: { ...detailWireOf(RUN_NEW, ASSET_NEW, NEW_PROMPT), runId: RUN_NEW } })
        case 'create': return okEnvelopeOf({ run: runWireOf(RUN_NEW, 'submissionUnknown', 'pending', 'none', NEW_PROMPT), replayed: false })
        case 'run': return okEnvelopeOf({ run: String(body['runId']) === RUN_NEW
          ? (released ? runWireOf(RUN_NEW, 'settled', 'succeeded', 'saved', NEW_PROMPT) : trackingWire())
          : runWireOf(RUN_OLD, 'settled', 'succeeded', 'saved', OLD_PROMPT) })
        case 'recent': return okEnvelopeOf({ runs: [], nextCursor: null })
        case 'imageTaskLookup': {
          lookupCalls += 1
          return okEnvelopeOf({ found: true, run: trackingWire() })
        }
        default: throw new Error(`unexpected action: ${String(body['action'])}`)
      }
    }
    renderPage(new EmployeeSeat(), 10)
    await screen.findByText(zh['form.prompt'])
    await typePrompt(NEW_PROMPT)
    fireEvent.click(submitButton())
    // 提交结果不明：active run 落 unknown，舞台呈 unknown 与核实提示。
    const stage = await screen.findByTestId('generation-stage')
    expect(stage.getAttribute('data-phase')).toBe('unknown')
    // 手动找回：active 立即承接 tracking（舞台转生成态），随后落定渲染原图。
    fireEvent.click(screen.getByRole('button', { name: zh['action.recoverRun'] }))
    await waitFor(() => {
      expect(screen.getByTestId('generation-stage').getAttribute('data-phase')).toBe('generating')
    })
    released = true
    await screen.findByTestId('canvas-image')
    expect(screen.queryByTestId('generation-stage')).toBeNull()
    expect(lookupCalls).toBe(1)
    expect(requests.filter(row => row.body['action'] === 'create')).toHaveLength(1)
  })

  it('查回迟到回调不抢：确认到达前已切换预览，中央不被顶替', async () => {
    let releaseLookup: ((response: Response) => void) | undefined
    // 确认到达即 Host 已写远端 ID：此后的 run / recent 投影是 tracking（单调）。
    let lookupSettled = false
    respond = request => {
      const body = request.body
      switch (body['action']) {
        case 'bootstrap': return okEnvelopeOf({
          ...BOOTSTRAP_WIRE,
          recent: [...BOOTSTRAP_WIRE.recent as Record<string, unknown>[], terminalSummaryWire(RUN_UNKNOWN, 'submissionUnknown', 'CREATIVE_PROTOCOL_INVALID')],
        })
        case 'asset': return okEnvelopeOf({ asset: body['assetId'] === ASSET_NEW
          ? { ...detailWireOf(RUN_NEW, ASSET_NEW, UNKNOWN_PROMPT), runId: RUN_UNKNOWN }
          : detailWireOf(RUN_OLD, ASSET_OLD, OLD_PROMPT) })
        case 'run': return okEnvelopeOf({ run: String(body['runId']) === RUN_UNKNOWN
          ? lookupSettled
            ? { ...terminalRunWire(RUN_UNKNOWN, 'submissionUnknown', null), phase: 'tracking', remoteId: 'ark_image_single_00000000000000000000000000000001', slots: [{ index: 1, remote: 'queued', save: 'none', assetId: null, errorCode: null }] }
            : terminalRunWire(RUN_UNKNOWN, 'submissionUnknown', 'CREATIVE_PROTOCOL_INVALID')
          : runWireOf(RUN_OLD, 'settled', 'succeeded', 'saved', OLD_PROMPT) })
        case 'recent': return okEnvelopeOf({
          runs: [...BOOTSTRAP_WIRE.recent as Record<string, unknown>[], { ...terminalSummaryWire(RUN_UNKNOWN, 'submissionUnknown', 'CREATIVE_PROTOCOL_INVALID'), phase: lookupSettled ? 'tracking' : 'submissionUnknown', slots: [lookupSettled ? { index: 1, remote: 'queued', save: 'none', assetId: null, errorCode: null } : { index: 1, remote: 'pending', save: 'none', assetId: null, errorCode: 'CREATIVE_PROTOCOL_INVALID' }] }],
          nextCursor: null,
        })
        case 'imageTaskLookup': return new Promise<Response>(resolve => { releaseLookup = resolve })
        default: throw new Error(`unexpected action: ${String(body['action'])}`)
      }
    }
    renderPage(new EmployeeSeat())
    await screen.findByText(zh['form.prompt'])
    // 自动核实被挂起（响应未到）；先查看旧图历史。
    fireEvent.click(screen.getByRole('button', { name: /东方明珠/ }))
    await screen.findByTestId('studio-canvas')
    // 现在确认到达（watched 只更新它自己的键）；中央仍是旧图，不被顶替。
    lookupSettled = true
    releaseLookup?.(okEnvelopeOf({ found: true, run: { ...terminalRunWire(RUN_UNKNOWN, 'submissionUnknown', null), phase: 'tracking', remoteId: 'ark_image_single_00000000000000000000000000000001', slots: [{ index: 1, remote: 'queued', save: 'none', assetId: null, errorCode: null }] } }))
    await waitFor(() => {
      // watched 只登记它自己的键：中央仍是旧图画布，无舞台顶替。
      expect(screen.queryByTestId('generation-stage')).toBeNull()
      expect(screen.getByTestId('studio-canvas')).toBeDefined()
    })
    // 切回该 run：watched 承接找回后的 tracking（无需再查，相位随后台推进）。
    fireEvent.click(screen.getByRole('button', { name: new RegExp(UNKNOWN_PROMPT) }))
    await screen.findByTestId('generation-stage')
    await waitFor(() => {
      const phases = ['generating', 'saving', 'settled']
      expect(phases.includes(screen.getByTestId('generation-stage').getAttribute('data-phase') ?? '')).toBe(true)
    })
  })

  it('找回结果不可确认：保持 unknown、可理解提示、可再查', async () => {
    let lookupCalls = 0
    respond = request => {
      const body = request.body
      switch (body['action']) {
        case 'bootstrap': return okEnvelopeOf({
          ...BOOTSTRAP_WIRE,
          recent: [...BOOTSTRAP_WIRE.recent as Record<string, unknown>[], terminalSummaryWire(RUN_UNKNOWN, 'submissionUnknown', 'CREATIVE_PROTOCOL_INVALID')],
        })
        case 'asset': return okEnvelopeOf({ asset: detailWireOf(RUN_OLD, ASSET_OLD, OLD_PROMPT) })
        case 'run': return okEnvelopeOf({ run: String(body['runId']) === RUN_UNKNOWN
          ? terminalRunWire(RUN_UNKNOWN, 'submissionUnknown', 'CREATIVE_PROTOCOL_INVALID')
          : runWireOf(RUN_OLD, 'settled', 'succeeded', 'saved', OLD_PROMPT) })
        case 'imageTaskLookup': {
          lookupCalls += 1
          return okEnvelopeOf({ found: false })
        }
        default: throw new Error(`unexpected action: ${String(body['action'])}`)
      }
    }
    renderPage(new EmployeeSeat())
    await screen.findByText(zh['form.prompt'])
    await waitFor(() => { expect(lookupCalls).toBe(1) })
    fireEvent.click(screen.getByRole('button', { name: /结果未确定，可能已计费/ }))
    await screen.findByTestId('generation-stage')
    fireEvent.click(screen.getByRole('button', { name: zh['action.recoverRun'] }))
    // 不可确认：播报可理解提示，舞台保持 unknown，不移除、不重发。
    expect(await screen.findByText(zh['result.lookupUnconfirmed'])).toBeDefined()
    expect(screen.getByTestId('generation-stage').getAttribute('data-phase')).toBe('unknown')
    expect(screen.getByRole('button', { name: zh['action.removeRun'] })).toBeDefined()
    expect(screen.getByRole('button', { name: zh['action.recoverRun'] })).not.toHaveProperty('disabled', true)
    // 手动再查不受有界限制：再点一次仍发起查找。
    fireEvent.click(screen.getByRole('button', { name: zh['action.recoverRun'] }))
    await waitFor(() => { expect(lookupCalls).toBeGreaterThanOrEqual(2) })
  })

  it('国际化与键集：新增舞台键 zh/en 成对，en 文案为 sentence case 事实源同步', async () => {
    for (const key of ['preview.submitting', 'preview.unknown', 'preview.unknownHint', 'preview.rejected', 'stage.label', 'stage.promptLabel', 'stage.paramsLabel', 'stage.countValue', 'stage.diagnosticCode', 'action.removeRun', 'action.removeFailed', 'action.recoverRun', 'result.lookupUnconfirmed', 'confirm.removeRunTitle', 'confirm.removeRunBody', 'confirm.removeRunAccept'] as const) {
      expect(zh[key]).toBeDefined()
      expect(en[key]).toBeDefined()
      expect(en[key]).not.toBe(zh[key])
    }
    // zh 键集与 en 键集完全一致（词典同步门约的本地断言）。
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort())
  })
})
