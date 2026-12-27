/**
 * 创作台作品详情与删除确认行为测试（vitest，jsdom；画板 D/E、验收单 U09/U10/
 * U12 的组件行为部分、H11/H12 的迟到与单飞部分、V01/V03 的可自动化部分）：
 * 拦在真实读取层外侧替换全局 `fetch`、对象 URL 静态面与 anchor 激活，以 Host
 * 同源路由的真实响应形态（`status:'ok'` 信封、HTTP 200 业务错误、文件路由
 * 图片字节流与 content-disposition 下载名）驱动真实 `api.ts → use-asset-detail
 * / use-creative-image → AssetDetail / DeleteAssetDialog / ImagePreview`；不
 * mock 读取层与组件本身。覆盖——
 *
 * - 详情读取：asset 请求形状、元数据与完整提示词呈现、模型显示名解析、失败
 *   文案三分支（通用 / 作品不存在 / 索引损坏）与重试、assetId 切换重读。
 * - 原图与放大：ready 后只读一次 `original` 变体；放大层打开时详情层键盘
 *   让位（Esc 关预览回详情）；预览层「查看详情」回详情；焦点回大图按钮。
 * - 下载原件：`download` 变体、content-disposition 文件名进 anchor.download、
 *   对象 URL 回收、失败行内提示可重试、在途单飞、切作品后迟到响应不落地。
 * - 收藏与复用回调：按压态由 props 驱动、在途禁用、回调携带目标值；复用参数
 *   与继续创作只回调完整 detail 载荷，组件不自行发 create 或写草稿。
 * - 删除确认：取消 / Esc / 遮罩零请求、确认框打开时详情层 Esc 让位、确认单飞
 *   （confirm:true）、在途禁重复与禁取消、失败保持可重试、成功回调 onDeleted
 *   并关闭详情、焦点进出恢复。
 * - 焦点与资源：初始焦点、Tab 循环、Esc 关闭、卸载回收对象 URL。
 * 运行：`pnpm --filter @yootun/dsh-creative-workbench test`（vitest 段）。
 */
// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ReactElement, ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CREATIVE_FILE_PATH, CREATIVE_HOST_PATH } from '../../src/client/api.ts'
import { AssetDetail, type AssetDetailProps } from '../../src/client/AssetDetail.tsx'
import { DeleteAssetDialog } from '../../src/client/DeleteAssetDialog.tsx'
import { detailEn, detailZh, type DetailLocaleKey, type DetailTranslate } from '../../src/client/detail-locales.ts'
import type { ResultTranslate } from '../../src/client/result-locales.ts'
import {
  isCreativeAssetId,
  isCreativeRunId,
  type CreativeAssetDetail,
  type CreativeAssetId,
  type CreativeModelOption,
  type CreativeRunId,
} from '../../src/client/schema.ts'

// ---------------------------------------------------------------------------
// fetch 替身：按同源路由分流（JSON action 与文件读取两条真实路径）。
// ---------------------------------------------------------------------------

interface RecordedAction {
  readonly body: Record<string, unknown>
}

interface RecordedFileRequest {
  readonly assetId: string
  readonly variant: string
}

let actionRequests: RecordedAction[] = []
let fileRequests: RecordedFileRequest[] = []
let respondAction: (body: Record<string, unknown>) => Response | Promise<Response> = () => {
  throw new Error('test did not install an action responder')
}
let respondFile: (body: Record<string, unknown>) => Response | Promise<Response> = () => {
  throw new Error('test did not install a file responder')
}

const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const body = JSON.parse(typeof init?.body === 'string' ? init.body : 'null') as Record<string, unknown>
  if (String(input) === CREATIVE_FILE_PATH) {
    fileRequests.push({ assetId: String(body['assetId'] ?? ''), variant: String(body['variant'] ?? '') })
    return respondFile(body)
  }
  if (String(input) !== CREATIVE_HOST_PATH) throw new Error(`unexpected fetch url: ${String(input)}`)
  actionRequests.push({ body })
  return respondAction(body)
})

beforeEach(() => {
  actionRequests = []
  fileRequests = []
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

/** 已记录的 asset 请求体（按到达顺序）。 */
function assetBodies(): Record<string, unknown>[] {
  return actionRequests.map(request => request.body).filter(body => body['action'] === 'asset')
}

/** 已记录的 deleteAsset 请求体（按到达顺序）。 */
function deleteBodies(): Record<string, unknown>[] {
  return actionRequests.map(request => request.body).filter(body => body['action'] === 'deleteAsset')
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } })
}

function okEnvelope(payload: Record<string, unknown>): Response {
  return jsonResponse({ status: 'ok', ...payload })
}

function errorEnvelope(reason: string): Response {
  return jsonResponse({ status: 'error', reason })
}

/** 一个 PNG 字节文件响应（Host 文件路由成功形态：非 JSON、真实 MIME）。 */
function pngFileResponse(): Response {
  return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), {
    status: 200,
    headers: { 'content-type': 'image/png' },
  })
}

/** 下载变体响应：同上并附 Host 安全生成的 content-disposition 文件名。 */
function downloadFileResponse(name: string): Response {
  return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), {
    status: 200,
    headers: { 'content-type': 'image/png', 'content-disposition': `attachment; filename="${name}"` },
  })
}

/** 按序号取已记录的请求体；越界即失败（用例自身的守卫，不用非空断言）。 */
function bodyAt(bodies: Record<string, unknown>[], index: number): Record<string, unknown> {
  const body = bodies[index]
  if (body === undefined) throw new Error(`no recorded request body at index ${String(index)}`)
  return body
}

/** 按序号取查询到的元素；越界即失败（fireEvent 需要确定的元素）。 */
function nthElement<T>(elements: readonly T[], index: number): T {
  const element = elements[index]
  if (element === undefined) throw new Error(`no element at index ${String(index)}`)
  return element
}

// ---------------------------------------------------------------------------
// 对象 URL 静态面替身：记录创建与回收次序（jsdom 不实现 Blob URL）。
// ---------------------------------------------------------------------------

let blobUrlSeq = 0
let revokedUrls: string[] = []
const originalCreateObjectURL = URL.createObjectURL
const originalRevokeObjectURL = URL.revokeObjectURL

beforeEach(() => {
  blobUrlSeq = 0
  revokedUrls = []
  URL.createObjectURL = vi.fn(() => `blob:detail-${String(++blobUrlSeq)}`)
  URL.revokeObjectURL = vi.fn((url: string) => { revokedUrls.push(url) })
})

afterEach(() => {
  URL.createObjectURL = originalCreateObjectURL
  URL.revokeObjectURL = originalRevokeObjectURL
})

// ---------------------------------------------------------------------------
// anchor 激活替身：jsdom 的 anchor.click() 会尝试导航；替换原型方法记录
// download 属性与 href，等价验证「触发浏览器下载」这一意图。
// ---------------------------------------------------------------------------

interface RecordedDownload {
  readonly downloadName: string
  readonly href: string
}

let anchorClicks: RecordedDownload[] = []
const originalAnchorClick = HTMLAnchorElement.prototype.click

beforeEach(() => {
  anchorClicks = []
  HTMLAnchorElement.prototype.click = function fakeAnchorClick(this: HTMLAnchorElement): void {
    anchorClicks.push({ downloadName: this.download, href: this.href })
  }
})

afterEach(() => {
  HTMLAnchorElement.prototype.click = originalAnchorClick
})

// ---------------------------------------------------------------------------
// wire fixture（与 src/host/handlers.ts 投影同形状；ID 经 schema 自证合法）。
// ---------------------------------------------------------------------------

const UUID_A = '0f1e2d3c-4b5a-4678-9abc-def012345678'
const UUID_B = '1f2e3d4c-5b6a-4789-abcd-ef0123456789'

for (const uuid of [UUID_A, UUID_B]) {
  if (!isCreativeAssetId(`cwa-${uuid}`)) throw new Error(`fixture uuid is not asset-id shaped: ${uuid}`)
}

const ASSET_A = `cwa-${UUID_A}` as CreativeAssetId
const ASSET_B = `cwa-${UUID_B}` as CreativeAssetId
const RUN_A = `cwr-${UUID_A}` as CreativeRunId
const RUN_B = `cwr-${UUID_B}` as CreativeRunId

for (const runId of [RUN_A, RUN_B]) {
  if (!isCreativeRunId(runId)) throw new Error(`fixture uuid is not run-id shaped: ${runId}`)
}

/**
 * 延迟释放捕获器：响应器闭包把「手动 resolve」写进槽位，用例在就绪信号后取
 * 出调用。TS 对「初始 `null`、只在嵌套函数中赋值」的 let 变量收窄为 `never`
 * （守卫排除后不可调用），因此经对象属性中转——属性读取不受该限制，取局部
 * const 后调用类型稳定。
 */
function releaseSlot(): { set(release: () => void): void; captured(): boolean; take(): () => void } {
  const slot: { current: (() => void) | null } = { current: null }
  return {
    set(release) { slot.current = release },
    captured: () => slot.current !== null,
    take() {
      const release = slot.current
      if (release === null) throw new Error('deferred release was not captured')
      return release
    },
  }
}

/** 一条作品详情 fixture（wire 形状；字段可覆盖）。 */
function detailOf(overrides: Partial<CreativeAssetDetail> = {}): CreativeAssetDetail {
  return {
    assetId: ASSET_A,
    runId: RUN_A,
    index: 2,
    kind: 'image',
    createdAt: '2026-12-15T08:32:00Z',
    mime: 'image/png',
    width: 1248,
    height: 832,
    bytes: 251_000,
    favorite: false,
    prompt: '高山湖泊与白帆，复古旅行海报',
    settings: {
      channel: 'ark',
      model: 'doubao-seedream-5-5-261028',
      ratio: null,
      resolution: '1K',
      outputFormat: 'png',
      background: 'auto',
      optimizeMode: 'standard',
    },
    ...overrides,
  }
}

/** asset action 的成功信封（Host 投影形状）。 */
function assetEnvelope(detail: CreativeAssetDetail): Response {
  return okEnvelope({ asset: { ...detail } })
}

/** bootstrap 的可显示模型档案 fixture（详情用 displayName 解析）。 */
const MODELS: readonly CreativeModelOption[] = [
  {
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
  },
]

// ---------------------------------------------------------------------------
// 词典翻译替身（zh 事实源 + {token} 替换，与接线注册的 bind 同构）。
// ---------------------------------------------------------------------------

function translateOf(dictionary: Record<DetailLocaleKey, string>): DetailTranslate {
  return (key, values) => {
    const text = dictionary[key]
    if (text === undefined) throw new Error(`unexpected detail locale key: ${String(key)}`)
    if (values === undefined) return text
    return text.replace(/\{(\w+)\}/gu, (match, token: string) => {
      const value = values[token]
      return value === undefined ? match : String(value)
    })
  }
}

const tZh = translateOf(detailZh)

/** result 词典替身（ImagePreview 消费；键集为 result-locales 事实源的子集）。 */
const previewTranslate: ResultTranslate = (key, values) => {
  void values
  const table: Record<string, string> = {
    'result.previewDialog': '图片预览',
    'result.previewClose': '关闭预览',
    'result.previewFit': '适应窗口',
    'result.previewActual': '原始大小',
    'result.previewZoomIn': '放大',
    'result.previewZoomOut': '缩小',
    'result.previewLoading': '正在加载原图',
    'result.previewLoadFailed': '原图加载失败',
    'result.previewRetry': '重新加载',
    'result.actionDetail': '查看详情',
  }
  const text = table[key]
  if (text === undefined) throw new Error(`unexpected result locale key: ${String(key)}`)
  return text
}

/** en 与 zh 键集全量同步（接线合并的前提）。 */
describe('detail 词典', () => {
  it('en 覆盖 zh 的全部键，无多余键', () => {
    expect(Object.keys(detailEn).sort()).toEqual(Object.keys(detailZh).sort())
  })
})

// ---------------------------------------------------------------------------
// 渲染替身：外层触发按钮 + 详情弹层（焦点恢复的还原对象）。
// ---------------------------------------------------------------------------

interface DetailHarnessOptions {
  readonly detail: CreativeAssetDetail
  /** asset 响应的替代安装器（缺省恒返回 options.detail）。 */
  readonly respondAsset?: (body: Record<string, unknown>) => Response | Promise<Response>
  readonly respondFile?: (body: Record<string, unknown>) => Response | Promise<Response>
  readonly models?: readonly CreativeModelOption[]
  readonly favorite?: boolean
  readonly favoritePending?: boolean
  readonly onToggleFavorite?: AssetDetailProps['onToggleFavorite']
  readonly onReuse?: AssetDetailProps['onReuse']
  readonly onContinue?: AssetDetailProps['onContinue']
  readonly onDeleted?: AssetDetailProps['onDeleted']
  readonly onClose?: AssetDetailProps['onClose']
  /** 缺省挂载后立即打开详情层；焦点时序用例传 false 手动打开。 */
  readonly autoOpen?: boolean
}

interface DetailHarness {
  readonly trigger: HTMLElement
  /** 打开详情层（真实接线中的「点卡 → setState → 挂载弹层」；打开前可先聚焦触发器）。 */
  readonly openDetail: () => void
  /** 关闭详情层（onClose 的接线行为：卸载弹层）。 */
  readonly closeDetail: () => void
  readonly setAssetId: (assetId: CreativeAssetId) => void
  readonly unmount: () => void
}

/** 挂载详情弹层宿主：trigger 按钮可先获焦点再打开（真实接线中的触发器角色）。 */
function mountDetail(options: DetailHarnessOptions): DetailHarness {
  const onToggleFavorite = options.onToggleFavorite ?? vi.fn()
  const onReuse = options.onReuse ?? vi.fn()
  const onContinue = options.onContinue ?? vi.fn()
  const onDeleted = options.onDeleted ?? vi.fn()
  const onClose = options.onClose ?? vi.fn()
  respondFile = options.respondFile ?? (() => pngFileResponse())
  // 缺省响应器按 action 分流：asset 读返回挂载 fixture，写动作（deleteAsset）
  // 返回成功信封——缺省 Host 行为是成功，专门用例用 respondAsset 覆盖。
  respondAction = options.respondAsset ?? (body => (body['action'] === 'deleteAsset'
    ? okEnvelope({ assetId: String(body['assetId']), deleted: true, revision: 7 })
    : assetEnvelope(options.detail)))
  const Harness = (props: { assetId: CreativeAssetId; open: boolean }): ReactElement => (
    <>
      <button type='button' data-testid='detail-trigger'>打开详情</button>
      {props.open && (
        <AssetDetail
          t={tZh}
          previewT={previewTranslate}
          assetId={props.assetId}
          models={options.models ?? MODELS}
          favorite={options.favorite}
          favoritePending={options.favoritePending}
          onToggleFavorite={onToggleFavorite}
          onReuse={onReuse}
          onContinue={onContinue}
          onDeleted={onDeleted}
          onClose={onClose}
        />
      )}
    </>
  )
  const rendered = render(<Harness assetId={options.detail.assetId} open={false} />)
  const rerenderHarness = (assetId: CreativeAssetId, open: boolean): void => {
    rendered.rerender(<Harness assetId={assetId} open={open} />)
  }
  const harness: DetailHarness = {
    trigger: rendered.container.querySelector('[data-testid="detail-trigger"]') ?? rendered.container,
    openDetail: () => { rerenderHarness(options.detail.assetId, true) },
    closeDetail: () => { rerenderHarness(options.detail.assetId, false) },
    setAssetId: assetId => { rerenderHarness(assetId, true) },
    unmount: rendered.unmount,
  }
  if (options.autoOpen !== false) harness.openDetail()
  return harness
}

/** 等待详情就绪（提示词标题出现即 asset 响应已落地）。 */
async function waitForReady(): Promise<void> {
  await waitFor(() => expect(screen.getByText('提示词')).toBeTruthy())
}

// ---------------------------------------------------------------------------
// 详情读取与呈现（U09 的可读性部分）。
// ---------------------------------------------------------------------------

describe('详情读取与呈现', () => {
  it('挂载发 asset 请求且请求体只含 assetId，呈现元数据与完整提示词', async () => {
    mountDetail({ detail: detailOf() })
    await waitForReady()
    const bodies = assetBodies()
    expect(bodies).toHaveLength(1)
    const body = bodyAt(bodies, 0)
    expect(Object.keys(body).sort()).toEqual(['action', 'assetId'])
    expect(isCreativeAssetId(String(body['assetId']))).toBe(true)
    // 模型显示名解析、比例自动、格式、实际尺寸、批内序号。
    expect(screen.getByText('Seedream 5.5')).toBeTruthy()
    expect(screen.getByText('自动')).toBeTruthy()
    expect(screen.getByText('PNG')).toBeTruthy()
    expect(screen.getByText('1248 × 832')).toBeTruthy()
    expect(screen.getByText('第 2 张')).toBeTruthy()
    // 完整提示词（非截断展示）。短单行提示词下标题与全文同文（getByText 单数
    // 查询会多命中）：标题区与全文区各渲染一份完整文本，正好锁住该场景。
    expect(screen.getAllByText('高山湖泊与白帆，复古旅行海报')).toHaveLength(2)
    expect(screen.getByRole('button', { name: '复用参数' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '继续创作' })).toBeTruthy()
  })

  it('多行提示词标题取首个非空行且超长安全截断', async () => {
    const longLine = '山'.repeat(100)
    mountDetail({ detail: detailOf({ prompt: `\n  ${longLine}\n第二行提示词` }) })
    await waitForReady()
    const heading = screen.getByTestId('detail-title')
    expect(heading.textContent).toBe(`${'山'.repeat(80)}…`)
  })

  it('models 缺省时模型元数据显示 modelId 原文', async () => {
    mountDetail({ detail: detailOf(), models: [] })
    await waitForReady()
    expect(screen.getByText('doubao-seedream-5-5-261028')).toBeTruthy()
  })

  it('ready 前不读文件；就绪后只读一次 original 变体', async () => {
    const releaseAsset = releaseSlot()
    mountDetail({
      detail: detailOf(),
      respondAsset: () => new Promise<Response>(resolve => {
        releaseAsset.set(() => resolve(assetEnvelope(detailOf())))
      }),
    })
    expect(fileRequests).toHaveLength(0)
    expect(screen.getByText('正在加载详情')).toBeTruthy()
    releaseAsset.take()()
    await waitFor(() => expect(fileRequests).toHaveLength(1))
    expect(nthElement(fileRequests, 0).variant).toBe('original')
    // 详情大图按钮渲染后不再追加文件请求。
    await waitFor(() => expect(screen.getByRole('button', { name: '放大查看原图' })).toBeTruthy())
    expect(fileRequests).toHaveLength(1)
  })

  it('读取失败显示通用失败文案并可重试；重试成功呈现详情', async () => {
    let failing = true
    mountDetail({
      detail: detailOf(),
      respondAsset: () => (failing ? errorEnvelope('host_unreachable') : assetEnvelope(detailOf())),
    })
    await waitFor(() => expect(screen.getByText('详情加载失败')).toBeTruthy())
    failing = false
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await waitForReady()
  })

  it('作品不存在与索引损坏分别表达', async () => {
    let reason: 'missing' | 'store' = 'missing'
    mountDetail({
      detail: detailOf(),
      respondAsset: () => errorEnvelope(reason === 'missing' ? 'CREATIVE_ASSET_NOT_FOUND' : 'CREATIVE_STORE_INVALID'),
    })
    await waitFor(() => expect(screen.getByText('作品不存在或已被删除')).toBeTruthy())
    reason = 'store'
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await waitFor(() => expect(screen.getByText('本机图库索引异常，需要修复后才能读取')).toBeTruthy())
  })

  it('assetId 切换重读详情，迟到旧响应不落地', async () => {
    const releaseOld = releaseSlot()
    const oldDetail = detailOf()
    const nextDetail = detailOf({ assetId: ASSET_B, runId: RUN_B, prompt: '落日余晖下的海岸线', index: 1 })
    let harness: DetailHarness | null = null
    try {
      harness = mountDetail({
        detail: oldDetail,
        respondAsset: body => {
          if (String(body['assetId']) === ASSET_A) {
            return new Promise<Response>(resolve => {
              releaseOld.set(() => resolve(assetEnvelope(oldDetail)))
            })
          }
          return Promise.resolve(assetEnvelope(nextDetail))
        },
      })
      await waitFor(() => expect(releaseOld.captured()).toBe(true))
      harness.setAssetId(ASSET_B)
      // 新详情全文区落地（短单行标题与全文同文，用 selector 定位全文段落）。
      await waitFor(() => expect(screen.getByText('落日余晖下的海岸线', { selector: 'p' })).toBeTruthy())
      releaseOld.take()()
      expect(screen.getByText('落日余晖下的海岸线', { selector: 'p' })).toBeTruthy()
      expect(screen.queryByText('高山湖泊与白帆，复古旅行海报')).toBeNull()
    } finally {
      harness?.unmount()
    }
  })
})

// ---------------------------------------------------------------------------
// 原图放大层集成（U09；详情与预览焦点陷阱互斥）。
// ---------------------------------------------------------------------------

describe('放大层集成', () => {
  it('点大图打开预览层并读取 original；Esc 关预览回详情，详情保持打开', async () => {
    mountDetail({ detail: detailOf() })
    const imageButton = await waitFor(() => screen.getByRole('button', { name: '放大查看原图' }))
    expect(fileRequests).toHaveLength(1)
    fireEvent.click(imageButton)
    expect(screen.getByRole('dialog', { name: '图片预览' })).toBeTruthy()
    expect(fileRequests).toHaveLength(2)
    expect(nthElement(fileRequests, 1).variant).toBe('original')
    // 预览层打开时详情层的 Esc 让位：关预览、不关详情。
    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '图片预览' })).toBeNull())
    expect(screen.getByText('提示词')).toBeTruthy()
    expect(screen.getByRole('button', { name: '关闭详情' })).toBeTruthy()
  })

  it('预览层「查看详情」回到详情', async () => {
    mountDetail({ detail: detailOf() })
    const imageButton = await waitFor(() => screen.getByRole('button', { name: '放大查看原图' }))
    fireEvent.click(imageButton)
    fireEvent.click(screen.getByRole('button', { name: '查看详情' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '图片预览' })).toBeNull())
    expect(screen.getByText('提示词')).toBeTruthy()
  })

  it('预览层关闭后焦点回大图按钮', async () => {
    mountDetail({ detail: detailOf() })
    const imageButton = await waitFor(() => screen.getByRole('button', { name: '放大查看原图' }))
    // 真实浏览器点击会先聚焦按钮；fireEvent 不移动焦点，focus 模拟该行为
    // （预览层据此记录恢复目标，关闭时焦点回大图按钮）。
    imageButton.focus()
    fireEvent.click(imageButton)
    expect(screen.getByRole('dialog', { name: '图片预览' })).toBeTruthy()
    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '图片预览' })).toBeNull())
    expect(document.activeElement).toBe(imageButton)
  })
})

// ---------------------------------------------------------------------------
// 下载原件（U09/U12；文件名与 URL 回收、失败可重试、单飞、迟到隔离）。
// ---------------------------------------------------------------------------

describe('下载原件', () => {
  it('点下载发 download 变体请求，文件名进 anchor.download 且对象 URL 回收', async () => {
    mountDetail({
      detail: detailOf(),
      respondFile: body => (String(body['variant']) === 'download' ? downloadFileResponse('cwa-abc-2.png') : pngFileResponse()),
    })
    await waitForReady()
    fireEvent.click(screen.getByRole('button', { name: '下载原件' }))
    await waitFor(() => expect(anchorClicks).toHaveLength(1))
    const download = nthElement(anchorClicks, 0)
    expect(download.downloadName).toBe('cwa-abc-2.png')
    expect(download.href.startsWith('blob:detail-')).toBe(true)
    await waitFor(() => expect(revokedUrls).toHaveLength(1))
    // 下载完成后按钮恢复、无失败提示。
    expect(screen.getByRole('button', { name: '下载原件' })).toBeTruthy()
    expect(screen.queryByText('下载失败，请重试')).toBeNull()
  })

  it('下载失败显示行内提示并可重试；重试成功后提示消失', async () => {
    let failing = true
    mountDetail({
      detail: detailOf(),
      respondFile: body => {
        if (String(body['variant']) !== 'download') return pngFileResponse()
        return failing ? errorEnvelope('CREATIVE_STORE_BUSY') : downloadFileResponse('cwa-abc-2.png')
      },
    })
    await waitForReady()
    fireEvent.click(screen.getByRole('button', { name: '下载原件' }))
    await waitFor(() => expect(screen.getByText('下载失败，请重试')).toBeTruthy())
    expect(anchorClicks).toHaveLength(0)
    failing = false
    fireEvent.click(screen.getByRole('button', { name: '下载原件' }))
    await waitFor(() => expect(anchorClicks).toHaveLength(1))
    expect(screen.queryByText('下载失败，请重试')).toBeNull()
  })

  it('在途重复点击不重复请求（单飞）', async () => {
    const releaseDownload = releaseSlot()
    mountDetail({
      detail: detailOf(),
      respondFile: body => {
        if (String(body['variant']) !== 'download') return pngFileResponse()
        return new Promise(resolve => {
          releaseDownload.set(() => resolve(downloadFileResponse('cwa-abc-2.png')))
        })
      },
    })
    await waitForReady()
    fireEvent.click(screen.getByRole('button', { name: '下载原件' }))
    await waitFor(() => expect(screen.getByRole('button', { name: '正在下载' })).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: '正在下载' }))
    expect(fileRequests.filter(request => request.variant === 'download')).toHaveLength(1)
    releaseDownload.take()()
    await waitFor(() => expect(anchorClicks).toHaveLength(1))
    expect(fileRequests.filter(request => request.variant === 'download')).toHaveLength(1)
  })

  it('切换作品后迟到的旧下载响应不落地', async () => {
    const releaseOldDownload = releaseSlot()
    const nextDetail = detailOf({ assetId: ASSET_B, runId: RUN_B, prompt: '落日余晖下的海岸线', index: 1 })
    let harness: DetailHarness | null = null
    try {
      harness = mountDetail({
        detail: detailOf(),
        respondAsset: body => (String(body['assetId']) === ASSET_A
          ? Promise.resolve(assetEnvelope(detailOf()))
          : Promise.resolve(assetEnvelope(nextDetail))),
        respondFile: body => {
          if (String(body['variant']) !== 'download') return pngFileResponse()
          if (String(body['assetId']) === ASSET_A) {
            return new Promise(resolve => {
              releaseOldDownload.set(() => resolve(downloadFileResponse('cwa-old-2.png')))
            })
          }
          return Promise.resolve(downloadFileResponse('cwa-new-1.png'))
        },
      })
      await waitForReady()
      fireEvent.click(screen.getByRole('button', { name: '下载原件' }))
      await waitFor(() => expect(screen.getByRole('button', { name: '正在下载' })).toBeTruthy())
      harness.setAssetId(ASSET_B)
      await waitFor(() => expect(screen.getByText('落日余晖下的海岸线', { selector: 'p' })).toBeTruthy())
      releaseOldDownload.take()()
      expect(anchorClicks).toHaveLength(0)
      expect(screen.queryByText('下载失败，请重试')).toBeNull()
    } finally {
      harness?.unmount()
    }
  })
})

// ---------------------------------------------------------------------------
// 收藏与复用回调（U10；收藏显示值由主页驱动，组件只回调）。
// ---------------------------------------------------------------------------

describe('收藏与复用回调', () => {
  it('favorite prop 驱动按压态；点击回调携带目标值；在途禁用', async () => {
    const onToggleFavorite = vi.fn()
    const pressedHarness = mountDetail({ detail: detailOf({ favorite: true }), favorite: true, favoritePending: false, onToggleFavorite })
    await waitForReady()
    const pressed = screen.getByRole('button', { name: '取消收藏' })
    expect(pressed.getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(pressed)
    expect(onToggleFavorite).toHaveBeenCalledTimes(1)
    expect(onToggleFavorite.mock.calls[0]?.[0]).toBe(ASSET_A)
    expect(onToggleFavorite.mock.calls[0]?.[1]).toBe(false)
    // 组件自身不发任何收藏写请求（由主页执行）。
    expect(actionRequests.filter(request => request.body['action'] === 'setFavorite')).toHaveLength(0)
    // 卸载第一次挂载再挂第二个：弹层共享全局 screen，残留的旧「提示词」节点会
    // 提前满足全屏 waitForReady，使下一次断言跑在新详情就绪之前。
    pressedHarness.unmount()
    // 在途禁用。
    const pendingHarness = mountDetail({ detail: detailOf(), favorite: false, favoritePending: true, onToggleFavorite: vi.fn() })
    // 以目标就绪条件同步（收藏按钮出现即新详情 ready），不用全屏文本查询。
    await waitFor(() => expect(screen.getByRole('button', { name: '收藏' })).toBeTruthy())
    expect((screen.getByRole('button', { name: '收藏' }) as HTMLButtonElement).disabled).toBe(true)
    pendingHarness.unmount()
  })

  it('favorite prop 缺省时按压态取详情自身值', async () => {
    mountDetail({ detail: detailOf({ favorite: true }) })
    await waitForReady()
    expect(screen.getByRole('button', { name: '取消收藏' }).getAttribute('aria-pressed')).toBe('true')
  })

  it('复用参数与继续创作只回调完整 detail 载荷，不发创建请求', async () => {
    const onReuse = vi.fn()
    const onContinue = vi.fn()
    mountDetail({ detail: detailOf(), onReuse, onContinue })
    await waitForReady()
    fireEvent.click(screen.getByRole('button', { name: '复用参数' }))
    fireEvent.click(screen.getByRole('button', { name: '继续创作' }))
    expect(onReuse).toHaveBeenCalledTimes(1)
    expect(onContinue).toHaveBeenCalledTimes(1)
    const reused = onReuse.mock.calls[0]?.[0] as CreativeAssetDetail | undefined
    expect(reused?.assetId).toBe(ASSET_A)
    expect(reused?.prompt).toBe('高山湖泊与白帆，复古旅行海报')
    expect(reused?.settings.resolution).toBe('1K')
    expect(reused?.settings.ratio).toBeNull()
    // 组件不自行发起创建或任何写动作。
    expect(actionRequests.filter(request => request.body['action'] === 'create')).toHaveLength(0)
    expect(deleteBodies()).toHaveLength(0)
  })
})

// ---------------------------------------------------------------------------
// 删除确认与执行（U12/H11；先确认可取消、单飞、失败可重试、成功通知）。
// ---------------------------------------------------------------------------

describe('删除确认与执行', () => {
  it('点删除打开确认框：范围文案含标题与不可撤销说明，焦点进入确认框取消按钮', async () => {
    mountDetail({ detail: detailOf() })
    await waitForReady()
    fireEvent.click(screen.getByRole('button', { name: '删除作品' }))
    expect(screen.getByRole('dialog', { name: '删除这张图片？' })).toBeTruthy()
    expect(screen.getByText(/将从本机图库移除「高山湖泊与白帆，复古旅行海报」的记录、原图和缩略图/)).toBeTruthy()
    expect(screen.getByText(/此操作无法撤销/)).toBeTruthy()
    expect(screen.getByRole('button', { name: '确认删除' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '取消' })).toBeTruthy()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '取消' }))
  })

  it('取消按钮、Esc 与遮罩关闭确认框且零删除请求，焦点回删除按钮', async () => {
    mountDetail({ detail: detailOf() })
    await waitForReady()
    const deleteButton = screen.getByRole('button', { name: '删除作品' })
    // 按钮 取消（真实浏览器点击会聚焦触发按钮，focus 模拟该行为；确认框据此
    // 记录恢复目标，关闭时焦点回删除按钮）。
    deleteButton.focus()
    fireEvent.click(deleteButton)
    expect(screen.getByRole('dialog', { name: '删除这张图片？' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '删除这张图片？' })).toBeNull())
    expect(document.activeElement).toBe(deleteButton)
    // Esc 取消。
    deleteButton.focus()
    fireEvent.click(deleteButton)
    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '删除这张图片？' })).toBeNull())
    // 遮罩取消。
    deleteButton.focus()
    fireEvent.click(deleteButton)
    fireEvent.mouseDown(screen.getByTestId('delete-mask'))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '删除这张图片？' })).toBeNull())
    expect(deleteBodies()).toHaveLength(0)
    expect(screen.getByText('提示词')).toBeTruthy()
  })

  it('确认框打开时详情层 Esc 让位：Esc 取消确认框而不关闭详情', async () => {
    const onClose = vi.fn()
    mountDetail({ detail: detailOf(), onClose })
    await waitForReady()
    fireEvent.click(screen.getByRole('button', { name: '删除作品' }))
    expect(screen.getByRole('dialog', { name: '删除这张图片？' })).toBeTruthy()
    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '删除这张图片？' })).toBeNull())
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByText('提示词')).toBeTruthy()
  })

  it('确认发出 deleteAsset confirm:true；成功回调 onDeleted 并关闭详情', async () => {
    const onDeleted = vi.fn()
    const onClose = vi.fn()
    mountDetail({ detail: detailOf(), onDeleted, onClose })
    await waitForReady()
    fireEvent.click(screen.getByRole('button', { name: '删除作品' }))
    fireEvent.click(screen.getByRole('button', { name: '确认删除' }))
    await waitFor(() => expect(deleteBodies()).toHaveLength(1))
    const body = bodyAt(deleteBodies(), 0)
    expect(body['confirm']).toBe(true)
    expect(body['assetId']).toBe(ASSET_A)
    await waitFor(() => {
      expect(onDeleted).toHaveBeenCalledTimes(1)
      expect(onDeleted.mock.calls[0]?.[0]).toBe(ASSET_A)
      expect(onClose).toHaveBeenCalledTimes(1)
    })
  })

  it('在途禁重复提交且取消、Esc、遮罩全部禁用；完成回调通知', async () => {
    const releaseDelete = releaseSlot()
    const onDeleted = vi.fn()
    let harness: DetailHarness | null = null
    try {
      harness = mountDetail({
        detail: detailOf(),
        onDeleted,
        respondAsset: body => {
          if (body['action'] === 'asset') return Promise.resolve(assetEnvelope(detailOf()))
          if (body['action'] === 'deleteAsset') {
            return new Promise(resolve => {
              releaseDelete.set(() => resolve(okEnvelope({ assetId: body['assetId'], deleted: true, revision: 7 })))
            })
          }
          throw new Error(`unexpected action: ${String(body['action'])}`)
        },
      })
      await waitForReady()
      fireEvent.click(screen.getByRole('button', { name: '删除作品' }))
      fireEvent.click(screen.getByRole('button', { name: '确认删除' }))
      await waitFor(() => expect(screen.getByRole('button', { name: '正在删除' })).toBeTruthy())
      // 在途重复确认不追加请求。
      fireEvent.click(screen.getByRole('button', { name: '正在删除' }))
      expect(deleteBodies()).toHaveLength(1)
      // 在途取消、Esc、遮罩全部禁用（确认框保持）。
      expect((screen.getByRole('button', { name: '取消' }) as HTMLButtonElement).disabled).toBe(true)
      fireEvent.keyDown(window, { key: 'Escape' })
      expect(screen.getByRole('dialog', { name: '删除这张图片？' })).toBeTruthy()
      fireEvent.mouseDown(screen.getByTestId('delete-mask'))
      expect(screen.getByRole('dialog', { name: '删除这张图片？' })).toBeTruthy()
      releaseDelete.take()()
      await waitFor(() => expect(onDeleted).toHaveBeenCalledTimes(1))
      expect(onDeleted.mock.calls[0]?.[0]).toBe(ASSET_A)
    } finally {
      harness?.unmount()
    }
  })

  it('删除失败确认框保持且显示可重试提示，详情不关闭；重试成功后回调并关闭', async () => {
    const onClose = vi.fn()
    let failing = true
    mountDetail({
      detail: detailOf(),
      onClose,
      respondAsset: body => {
        if (body['action'] === 'asset') return Promise.resolve(assetEnvelope(detailOf()))
        if (body['action'] === 'deleteAsset') {
          return failing
            ? Promise.resolve(errorEnvelope('CREATIVE_STORE_BUSY'))
            : Promise.resolve(okEnvelope({ assetId: body['assetId'], deleted: true, revision: 7 }))
        }
        throw new Error(`unexpected action: ${String(body['action'])}`)
      },
    })
    await waitForReady()
    fireEvent.click(screen.getByRole('button', { name: '删除作品' }))
    fireEvent.click(screen.getByRole('button', { name: '确认删除' }))
    await waitFor(() => expect(screen.getByText('文件删除未完成，可重试')).toBeTruthy())
    // 确认框保持打开、详情未关闭、确认按钮恢复可用。
    expect(screen.getByRole('dialog', { name: '删除这张图片？' })).toBeTruthy()
    expect(onClose).not.toHaveBeenCalled()
    expect((screen.getByRole('button', { name: '确认删除' }) as HTMLButtonElement).disabled).toBe(false)
    // 重试成功：回调 + 关闭。
    failing = false
    fireEvent.click(screen.getByRole('button', { name: '确认删除' }))
    await waitFor(() => expect(deleteBodies()).toHaveLength(2))
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
  })
})

// ---------------------------------------------------------------------------
// 焦点与关闭（V03；详情层自身的键盘路径）。
// ---------------------------------------------------------------------------

describe('焦点与关闭', () => {
  it('打开时初始焦点在关闭按钮；Esc 回调 onClose；关闭后焦点恢复触发器', async () => {
    const onClose = vi.fn()
    let harness: DetailHarness | null = null
    try {
      harness = mountDetail({ detail: detailOf(), onClose, autoOpen: false })
      harness.trigger.focus()
      harness.openDetail()
      await waitForReady()
      expect(document.activeElement).toBe(screen.getByRole('button', { name: '关闭详情' }))
      fireEvent.keyDown(window, { key: 'Escape' })
      expect(onClose).toHaveBeenCalledTimes(1)
      // 真实接线：主页收到 onClose 卸载弹层，触发器保留，焦点回它。
      harness.closeDetail()
      expect(document.activeElement).toBe(harness.trigger)
    } finally {
      harness?.unmount()
    }
  })

  it('Tab 在详情层内循环（尾到头、头到尾）', async () => {
    mountDetail({ detail: detailOf() })
    await waitFor(() => expect(screen.getByRole('button', { name: '关闭详情' })).toBeTruthy())
    const closeButton = screen.getByRole('button', { name: '关闭详情' })
    const continueButton = screen.getByRole('button', { name: '继续创作' })
    continueButton.focus()
    // 尾部元素上 Tab 回到第一个可聚焦元素（关闭按钮）。
    fireEvent.keyDown(window, { key: 'Tab' })
    expect(document.activeElement).toBe(closeButton)
    // 关闭按钮上 Shift+Tab 回到最后一个可聚焦元素。
    fireEvent.keyDown(window, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(continueButton)
  })

  it('卸载回收已创建的对象 URL（详情原图）', async () => {
    let harness: DetailHarness | null = null
    try {
      harness = mountDetail({ detail: detailOf() })
      await waitFor(() => expect(screen.getByRole('button', { name: '放大查看原图' })).toBeTruthy())
      expect(revokedUrls).toHaveLength(0)
    } finally {
      harness?.unmount()
    }
    expect(revokedUrls).toHaveLength(1)
  })
})

// ---------------------------------------------------------------------------
// DeleteAssetDialog 受控直挂（标题截断与取消回调的组件级验证）。
// ---------------------------------------------------------------------------

describe('DeleteAssetDialog 受控行为', () => {
  it('超长标题在范围文案中安全截断且取消回调被调用', () => {
    const onCancel = vi.fn()
    const longTitle = `湖${'畔'.repeat(100)}`
    const view: ReactNode = (
      <DeleteAssetDialog
        t={tZh}
        title={longTitle}
        pending={false}
        failed={false}
        onConfirm={vi.fn()}
        onCancel={onCancel}
      />
    )
    render(view)
    const expectedTitle = `湖${'畔'.repeat(39)}…`
    expect(screen.getByText(/将从本机图库移除/).textContent).toContain(expectedTitle)
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(onCancel).toHaveBeenCalledTimes(1)
  })
})
