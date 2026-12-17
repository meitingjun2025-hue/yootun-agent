/**
 * 创作台图库页行为测试（vitest，jsdom；画板 C、验收单 U08、H10/H12 的组件
 * 行为部分、V01–V03 的可自动化部分）：拦在真实读取层外侧替换全局 `fetch`、
 * `URL` 对象 URL 静态面与 `IntersectionObserver`，以 Host 同源路由的真实
 * 响应形态（`status:'ok'` 信封、HTTP 200 业务错误、文件路由图片字节流与稳定
 * 错误信封）驱动真实 `api.ts → use-gallery → GalleryPage / GalleryGrid`；
 * 不 mock 读取层与组件本身。替身的收藏状态跨请求保持（setFavorite 写入
 * gallery 查询据此过滤），使「收藏只改变筛选」的视图语义按真实数据呈现。
 * 覆盖——
 *
 * - 分页：首页无筛选无游标、加载更多携带游标并保留既有卡、条件改变重置游标。
 * - 空态区分：空图库 / 无收藏 / 无匹配 / 读取失败 / 索引损坏分别表达。
 * - 收藏：设置而非翻转、同项串行、在途重复点击不重复请求、失败回滚并播报、
 *   收藏视图取消收藏后移除、删除失效通知移除卡片。
 * - 代次与请求序号：迟到响应不落地、换员工重置、卸载后对象 URL 全量回收。
 * - 缩略图：进入视口才读取、只读 thumb 变体、失败可辨不阻塞其他卡。
 * - 选择模式：受控选中切换、不触发详情回调；浏览模式点卡回调详情。
 * 运行：`pnpm --filter @yootun/dsh-creative-workbench test`（vitest 段）。
 */
// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useState, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { KitLocaleProvider, createKitTranslate, zh as kitZh } from '@yootun/dsh-client-ui-kit'
import { CREATIVE_FILE_PATH, CREATIVE_HOST_PATH } from '../../src/client/api.ts'
import { GalleryPage } from '../../src/client/GalleryPage.tsx'
import { galleryEn, galleryZh, type GalleryLocaleKey } from '../../src/client/gallery-locales.ts'
import {
  isCreativeAssetId,
  type CreativeAssetId,
  type CreativeGalleryItem,
} from '../../src/client/schema.ts'
import type { AccessEmployee } from '@yootun/dsh-workbench-access/src/types.ts'
import type { EmployeeObservable } from '../../src/client/WorkbenchPage.tsx'

// ---------------------------------------------------------------------------
// fetch 替身：按同源路由分流（JSON action 与文件读取两条真实路径）。
// ---------------------------------------------------------------------------

/** 一次被记录的 action 请求体（同源 JSON POST）。 */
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

/** 已记录的 gallery 请求体（按到达顺序）。 */
function galleryBodies(): Record<string, unknown>[] {
  return actionRequests
    .map(request => request.body)
    .filter(body => body['action'] === 'gallery')
}

/** 已记录的 setFavorite 请求体。 */
function favoriteBodies(): Record<string, unknown>[] {
  return actionRequests
    .map(request => request.body)
    .filter(body => body['action'] === 'setFavorite')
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

/** 按序号取已记录的请求体；越界即失败（用例自身的守卫，不用非空断言）。 */
function bodyAt(bodies: Record<string, unknown>[], index: number): Record<string, unknown> {
  const body = bodies[index]
  if (body === undefined) throw new Error(`no recorded request body at index ${String(index)}`)
  return body
}

/** 按序号取查询到的元素；越界即失败（fireEvent 需要确定的元素）。 */
function nthElement(elements: HTMLElement[], index: number): HTMLElement {
  const element = elements[index]
  if (element === undefined) throw new Error(`no element at index ${String(index)}`)
  return element
}

/**
 * 手动放行的单次响应屏障：`promise` 由 fetch 替身作为在途请求的响应返回，
 * `resolve` 供用例在断言时机放行；放行携带的响应体由调用点按已记录的请求构造。
 */
interface ResponseBarrier {
  readonly promise: Promise<Response>
  resolve(response: Response): void
}

function responseBarrier(): ResponseBarrier {
  let resolveBarrier!: (response: Response) => void
  const promise = new Promise<Response>(resolve => { resolveBarrier = resolve })
  return {
    promise,
    resolve: response => { resolveBarrier(response) },
  }
}

// ---------------------------------------------------------------------------
// IntersectionObserver 替身：记录实例，用例手动触发进入视口。
// ---------------------------------------------------------------------------

interface RecordedObserver {
  callback: (entries: Array<{ isIntersecting: boolean }>) => void
  observed: Element[]
  disconnected: boolean
}

let observers: RecordedObserver[] = []
const originalIntersectionObserver = globalThis.IntersectionObserver

beforeEach(() => {
  observers = []
  vi.stubGlobal('IntersectionObserver', class {
    callback: (entries: Array<{ isIntersecting: boolean }>) => void
    observed: Element[]
    disconnected = false
    constructor(callback: (entries: Array<{ isIntersecting: boolean }>) => void) {
      this.callback = callback
      this.observed = []
      observers.push(this)
    }
    observe(element: Element): void {
      this.observed.push(element)
    }
    disconnect(): void {
      this.disconnected = true
    }
  })
})

afterEach(() => {
  globalThis.IntersectionObserver = originalIntersectionObserver
})

/** 触发全部观察目标进入视口（懒加载放行）。 */
function revealThumbs(): void {
  for (const observer of observers) {
    if (observer.disconnected) continue
    observer.callback(observer.observed.map(() => ({ isIntersecting: true })))
  }
}

/**
 * 等待 `count` 个懒加载观察者就绪后再放行触发。GalleryThumb 的挂载 effect
 * 经 React 调度器异步 flush，卡片 DOM 已出现不代表 observer 已订阅；就绪前
 * 触发命中空观察者列表且无后续触发，fileRequests 恒为 0。就绪 = 活跃
 * （未 disconnect）且已 observe 缩略图占位元素。
 */
async function waitForThumbsObserved(count: number): Promise<void> {
  await waitFor(() => {
    const ready = observers.filter(observer => !observer.disconnected && observer.observed.length > 0)
    if (ready.length !== count) {
      throw new Error(`thumb observers not ready: ${String(ready.length)}/${String(count)}`)
    }
  })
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
  URL.createObjectURL = vi.fn(() => `blob:gallery-${String(++blobUrlSeq)}`)
  URL.revokeObjectURL = vi.fn((url: string) => { revokedUrls.push(url) })
})

afterEach(() => {
  URL.createObjectURL = originalCreateObjectURL
  URL.revokeObjectURL = originalRevokeObjectURL
})

// ---------------------------------------------------------------------------
// wire fixture（与 src/host/gallery.ts 投影同形状；ID 经 schema 自证合法）。
// ---------------------------------------------------------------------------

const UUIDS = [
  '0f1e2d3c-4b5a-4678-9abc-def012345678',
  '1f2e3d4c-5b6a-4789-abcd-ef0123456789',
  '2a3b4c5d-6e7f-4a9b-8c9d-0e1f2a3b4c5d',
  '3b4c5d6e-7f8a-4b1c-9d2e-3f4a5b6c7d8e',
  '4c5d6e7f-8a9b-4c2d-ae3f-4f5a6b7c8d9e',
  '5d6e7f8a-9b0c-4d3e-bf4a-5a6b7c8d9e0f',
  '6e7f8a9b-0c1d-4e4f-8a5b-6b7c8d9e0f1a',
  '7f8a9b0c-1d2e-4f5a-9b6c-7c8d9e0f1a2b',
  '8a9b0c1d-2e3f-4a6b-8c7d-8d9e0f1a2b3c',
] as const

for (const uuid of UUIDS) {
  if (!isCreativeAssetId(`cwa-${uuid}`)) throw new Error(`fixture uuid is not asset-id shaped: ${uuid}`)
}

/** 一条作品摘要 fixture（默认未收藏；UUID 按 position 轮转保证键唯一）。 */
function itemOf(position: number, overrides: Partial<CreativeGalleryItem> = {}): CreativeGalleryItem {
  const uuid = UUIDS[position % UUIDS.length]
  return {
    assetId: `cwa-${uuid}` as CreativeAssetId,
    runId: `cwr-${uuid}` as CreativeGalleryItem['runId'],
    index: 1,
    kind: 'image',
    createdAt: '2026-12-15T08:32:00Z',
    mime: 'image/png',
    width: 1024,
    height: 1024,
    bytes: 251_000,
    favorite: false,
    title: `山林 ${String(position)}`,
    modelLabel: 'Seedream 5.5',
    ...overrides,
  }
}

// ---------------------------------------------------------------------------
// 词典翻译替身（zh 事实源 + {token} 替换，与接线注册的 bind 同构）。
// ---------------------------------------------------------------------------

function translateOf(dictionary: Record<GalleryLocaleKey, string>): (key: GalleryLocaleKey, values?: Record<string, string | number>) => string {
  return (key, values) => {
    const text = dictionary[key]
    if (text === undefined) throw new Error(`unexpected gallery locale key: ${String(key)}`)
    if (values === undefined) return text
    return text.replace(/\{(\w+)\}/gu, (match, token: string) => {
      const value = values[token]
      return value === undefined ? match : String(value)
    })
  }
}

const tZh = translateOf(galleryZh)

/** en 与 zh 键集全量同步（接线合并的前提）。 */
describe('gallery 词典', () => {
  it('en 覆盖 zh 的全部键，无多余键', () => {
    expect(Object.keys(galleryEn).sort()).toEqual(Object.keys(galleryZh).sort())
  })
})

// ---------------------------------------------------------------------------
// 员工读面替身（与 ctx.yootunWorkbenchAccess.employee 同构，可手动换人）。
// ---------------------------------------------------------------------------

interface EmployeeSeat {
  readonly observable: EmployeeObservable
  setEmployee(employeeId: string | null): void
}

function employeeSeat(employeeId: string | null): EmployeeSeat {
  const snapshotOf = (id: string | null): AccessEmployee | null =>
    id === null ? null : { employeeId: id, account: id, displayName: id }
  let snapshot: AccessEmployee | null = snapshotOf(employeeId)
  const listeners = new Set<() => void>()
  return {
    observable: {
      subscribe(listener: () => void): () => void {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
      getSnapshot(): AccessEmployee | null {
        return snapshot
      },
    },
    setEmployee(next: string | null): void {
      snapshot = snapshotOf(next)
      for (const listener of listeners) listener()
    },
  }
}

// ---------------------------------------------------------------------------
// 删除失效通知替身（接线方删除完成后推送的可注入通道）。
// ---------------------------------------------------------------------------

interface InvalidationSeat {
  readonly source: {
    subscribe(listener: (assetId: CreativeAssetId) => void): () => void
  }
  notifyDeleted(assetId: CreativeAssetId): void
}

function invalidationSeat(): InvalidationSeat {
  const listeners = new Set<(assetId: CreativeAssetId) => void>()
  return {
    source: {
      subscribe(listener: (assetId: CreativeAssetId) => void): () => void {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    },
    notifyDeleted(assetId: CreativeAssetId): void {
      for (const listener of listeners) listener(assetId)
    },
  }
}

// ---------------------------------------------------------------------------
// 渲染替身：KitLocaleProvider 包裹（DataState loading 骨架的前置条件）。
// ---------------------------------------------------------------------------

function renderGallery(ui: ReactNode): ReturnType<typeof render> {
  return render(<KitLocaleProvider value={createKitTranslate(kitZh)}>{ui}</KitLocaleProvider>)
}

interface GalleryHarnessOptions {
  readonly items: readonly CreativeGalleryItem[]
  /** 第二页 items（提供即首页返回非空游标）。 */
  readonly moreItems?: readonly CreativeGalleryItem[]
  readonly selection?: { selected: ReadonlySet<string>; onToggle(assetId: CreativeAssetId): void }
  readonly onOpenDetail?: (assetId: CreativeAssetId) => void
  readonly debounceMs?: number
  readonly invalidations?: InvalidationSeat
}

interface GalleryHarness {
  readonly onOpenDetail: (assetId: CreativeAssetId) => void
  readonly seat: EmployeeSeat
  readonly container: HTMLElement
}

/**
 * 挂载图库页：替身在服务端侧维护收藏状态（setFavorite 写入，gallery 查询
 * 据此投影 favorite 并在 favoriteOnly 下过滤），跨请求一致。
 */
function mountGallery(options: GalleryHarnessOptions): GalleryHarness {
  const seat = employeeSeat('employee-a')
  const onOpenDetail = options.onOpenDetail ?? vi.fn()
  const favorites = new Map<string, boolean>(
    [...options.items, ...options.moreItems ?? []].map(item => [item.assetId, item.favorite]),
  )
  respondFile = () => pngFileResponse()
  respondAction = body => {
    if (body['action'] === 'gallery') {
      const isAppend = typeof body['cursor'] === 'string' && body['cursor'] !== ''
      // 已收藏筛选按全集重新分页（真实 Host 语义）；游标翻页只在全部视图给下一页。
      const paged = body['favoriteOnly'] === true
        ? [...options.items, ...options.moreItems ?? []].filter(item => favorites.get(item.assetId) === true)
        : isAppend
          ? options.moreItems ?? []
          : options.items
      const projected = paged.map(item => {
        const favorite = favorites.get(item.assetId)
        return favorite === undefined || favorite === item.favorite ? item : { ...item, favorite }
      })
      const nextCursor = isAppend || !options.moreItems || body['favoriteOnly'] === true ? null : 'gcursor-page-2'
      return okEnvelope({ items: projected, nextCursor })
    }
    if (body['action'] === 'setFavorite') {
      favorites.set(String(body['assetId']), body['favorite'] === true)
      return okEnvelope({ assetId: body['assetId'], favorite: body['favorite'], revision: 2 })
    }
    throw new Error(`unexpected action in harness: ${String(body['action'])}`)
  }
  const rendered = renderGallery(
    <GalleryPage
      t={tZh}
      employee={seat.observable}
      debounceMs={options.debounceMs}
      selection={options.selection}
      invalidations={options.invalidations?.source}
      onOpenDetail={onOpenDetail}
    />,
  )
  return { onOpenDetail, seat, container: rendered.container }
}

// ---------------------------------------------------------------------------
// 加载、分页与空态区分（U08 / §1.5）。
// ---------------------------------------------------------------------------

describe('图库加载与分页', () => {
  it('首次加载发出无筛选、无游标、无 limit 的 gallery 请求并渲染卡片', async () => {
    mountGallery({ items: [itemOf(0), itemOf(1)] })
    await waitFor(() => expect(screen.getAllByRole('button', { name: /在工作台预览/ })).toHaveLength(2))
    const bodies = galleryBodies()
    expect(bodies).toHaveLength(1)
    expect(Object.keys(bodyAt(bodies, 0)).sort()).toEqual(['action'])
    expect(screen.getByText('已加载 2 张')).toBeTruthy()
  })

  it('空图库、无收藏、无匹配分别表达，不一律显示空', async () => {
    mountGallery({ items: [] })
    await waitFor(() => expect(screen.getByText('还没有保存的作品')).toBeTruthy())
    // 切已收藏：无收藏文案。
    fireEvent.click(screen.getByRole('tab', { name: '已收藏' }))
    await waitFor(() => expect(screen.getByText('还没有收藏的作品')).toBeTruthy())
    // 搜索无匹配：文案携带关键词。
    fireEvent.change(screen.getByRole('searchbox', { name: '搜索提示词' }), { target: { value: '雪山' } })
    await waitFor(() => expect(screen.getByText('没有匹配「雪山」的作品')).toBeTruthy())
  })

  it('读取失败显示失败态并可重试；索引损坏显示独立文案', async () => {
    let failure: 'none' | 'network' | 'store' = 'network'
    respondAction = body => {
      if (body['action'] !== 'gallery') throw new Error('unexpected action')
      if (failure === 'network') return errorEnvelope('host_unreachable')
      if (failure === 'store') return errorEnvelope('CREATIVE_STORE_INVALID')
      return okEnvelope({ items: [itemOf(0)], nextCursor: null })
    }
    renderGallery(<GalleryPage t={tZh} employee={employeeSeat('employee-a').observable} onOpenDetail={vi.fn()} />)
    await waitFor(() => expect(screen.getByText('图库加载失败')).toBeTruthy())
    failure = 'store'
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await waitFor(() => expect(screen.getByText('本机图库索引异常，需要修复后才能读取')).toBeTruthy())
    failure = 'none'
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await waitFor(() => expect(screen.getAllByRole('button', { name: /在工作台预览/ })).toHaveLength(1))
  })

  it('加载更多携带游标追加并保留既有卡；游标耗尽后入口消失', async () => {
    mountGallery({ items: [itemOf(0)], moreItems: [itemOf(1)] })
    await waitFor(() => expect(screen.getAllByRole('button', { name: /在工作台预览/ })).toHaveLength(1))
    fireEvent.click(screen.getByRole('button', { name: '加载更多' }))
    await waitFor(() => expect(screen.getAllByRole('button', { name: /在工作台预览/ })).toHaveLength(2))
    const bodies = galleryBodies()
    expect(bodies).toHaveLength(2)
    expect(bodyAt(bodies, 1)['cursor']).toBe('gcursor-page-2')
    expect(screen.getByText('已加载 2 张')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '加载更多' })).toBeNull()
  })

  it('追加失败保留列表并提示，再次点击成功追加', async () => {
    let firstAppendFailed = true
    respondAction = body => {
      if (body['action'] !== 'gallery') throw new Error('unexpected action')
      if (body['cursor'] === undefined) return okEnvelope({ items: [itemOf(0)], nextCursor: 'gcursor-page-2' })
      if (firstAppendFailed) {
        firstAppendFailed = false
        return errorEnvelope('CREATIVE_STORE_BUSY')
      }
      return okEnvelope({ items: [itemOf(1)], nextCursor: null })
    }
    renderGallery(<GalleryPage t={tZh} employee={employeeSeat('employee-a').observable} onOpenDetail={vi.fn()} />)
    await waitFor(() => expect(screen.getAllByRole('button', { name: /在工作台预览/ })).toHaveLength(1))
    fireEvent.click(screen.getByRole('button', { name: '加载更多' }))
    await waitFor(() => expect(screen.getByText('加载更多失败，请重试')).toBeTruthy())
    expect(screen.getAllByRole('button', { name: /在工作台预览/ })).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: '加载更多' }))
    await waitFor(() => expect(screen.getAllByRole('button', { name: /在工作台预览/ })).toHaveLength(2))
    expect(screen.queryByText('加载更多失败，请重试')).toBeNull()
  })

  it('翻页后切换筛选重置游标：新请求携带筛选且无 cursor', async () => {
    mountGallery({ items: [itemOf(0)], moreItems: [itemOf(1, { favorite: true })] })
    await waitFor(() => expect(screen.getAllByRole('button', { name: /在工作台预览/ })).toHaveLength(1))
    fireEvent.click(screen.getByRole('button', { name: '加载更多' }))
    await waitFor(() => expect(galleryBodies()).toHaveLength(2))
    fireEvent.click(screen.getByRole('tab', { name: '已收藏' }))
    await waitFor(() => expect(galleryBodies()).toHaveLength(3))
    const body = bodyAt(galleryBodies(), 2)
    expect(body['favoriteOnly']).toBe(true)
    expect(body['cursor']).toBeUndefined()
    // 已收藏视图只显示收藏项（替身按收藏状态过滤）。
    await waitFor(() => expect(screen.getAllByRole('button', { name: /在工作台预览/ })).toHaveLength(1))
  })

  it('搜索输入防抖合并为一次请求并携带 query；清除立即重查', async () => {
    mountGallery({ items: [itemOf(0)], debounceMs: 0 })
    await waitFor(() => expect(galleryBodies()).toHaveLength(1))
    const input = screen.getByRole('searchbox', { name: '搜索提示词' })
    fireEvent.change(input, { target: { value: '山' } })
    fireEvent.change(input, { target: { value: '山湖' } })
    fireEvent.change(input, { target: { value: '山湖' } })
    await waitFor(() => {
      const recorded = galleryBodies()
      const last = bodyAt(recorded, recorded.length - 1)
      expect(last['query']).toBe('山湖')
    })
    expect(galleryBodies().filter(body => body['query'] === '山')).toHaveLength(0)
    fireEvent.click(screen.getByRole('button', { name: '清除搜索' }))
    await waitFor(() => {
      const recorded = galleryBodies()
      const last = bodyAt(recorded, recorded.length - 1)
      expect(last['query']).toBeUndefined()
    })
  })
})

// ---------------------------------------------------------------------------
// 收藏（U08 / H10：设置而非翻转、失败回滚、避免重复操作）。
// ---------------------------------------------------------------------------

describe('收藏操作', () => {
  it('点击收藏发出 setFavorite 目标值并更新按压态', async () => {
    mountGallery({ items: [itemOf(0)] })
    await waitFor(() => expect(screen.getAllByRole('button', { name: /在工作台预览/ })).toHaveLength(1))
    fireEvent.click(screen.getByRole('button', { name: '收藏' }))
    await waitFor(() => expect(screen.getByRole('button', { name: '取消收藏', pressed: true })).toBeTruthy())
    const bodies = favoriteBodies()
    expect(bodies).toHaveLength(1)
    const favoriteBody = bodyAt(bodies, 0)
    expect(favoriteBody['favorite']).toBe(true)
    expect(isCreativeAssetId(String(favoriteBody['assetId']))).toBe(true)
  })

  it('同项连续设置两次按序发出两个请求，最终为目标值', async () => {
    mountGallery({ items: [itemOf(0)] })
    await waitFor(() => expect(screen.getAllByRole('button', { name: /在工作台预览/ })).toHaveLength(1))
    fireEvent.click(screen.getByRole('button', { name: '收藏' }))
    await waitFor(() => expect(favoriteBodies()).toHaveLength(1))
    fireEvent.click(screen.getByRole('button', { name: '取消收藏' }))
    await waitFor(() => expect(screen.getByRole('button', { name: '收藏', pressed: false })).toBeTruthy())
    const bodies = favoriteBodies()
    expect(bodies).toHaveLength(2)
    expect(bodyAt(bodies, 0)['favorite']).toBe(true)
    expect(bodyAt(bodies, 1)['favorite']).toBe(false)
  })

  it('在途重复点击同一目标不重复请求', async () => {
    const favoriteGate = responseBarrier()
    respondAction = body => {
      if (body['action'] === 'gallery') return okEnvelope({ items: [itemOf(0)], nextCursor: null })
      if (body['action'] === 'setFavorite') return favoriteGate.promise
      throw new Error('unexpected action')
    }
    renderGallery(<GalleryPage t={tZh} employee={employeeSeat('employee-a').observable} onOpenDetail={vi.fn()} />)
    await waitFor(() => expect(screen.getAllByRole('button', { name: /在工作台预览/ })).toHaveLength(1))
    fireEvent.click(screen.getByRole('button', { name: '收藏' }))
    // 等待乐观目标值渲染后，在途重复点击同一目标：不追加请求。
    await waitFor(() => expect(screen.getByRole('button', { name: '取消收藏', pressed: true })).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: '取消收藏' }))
    expect(favoriteBodies()).toHaveLength(1)
    const favoriteBody = bodyAt(favoriteBodies(), 0)
    favoriteGate.resolve(okEnvelope({ assetId: favoriteBody['assetId'], favorite: favoriteBody['favorite'], revision: 2 }))
    await waitFor(() => expect(screen.getByRole('button', { name: '取消收藏', pressed: true })).toBeTruthy())
    expect(favoriteBodies()).toHaveLength(1)
  })

  it('收藏写失败回滚显示值并经播报区报告', async () => {
    respondAction = body => {
      if (body['action'] === 'gallery') return okEnvelope({ items: [itemOf(0)], nextCursor: null })
      if (body['action'] === 'setFavorite') return errorEnvelope('CREATIVE_STORE_BUSY')
      throw new Error('unexpected action')
    }
    renderGallery(<GalleryPage t={tZh} employee={employeeSeat('employee-a').observable} onOpenDetail={vi.fn()} />)
    await waitFor(() => expect(screen.getAllByRole('button', { name: /在工作台预览/ })).toHaveLength(1))
    fireEvent.click(screen.getByRole('button', { name: '收藏' }))
    await waitFor(() => expect(screen.getByRole('button', { name: '收藏', pressed: false })).toBeTruthy())
    expect(screen.getByText('收藏操作失败，请重试')).toBeTruthy()
    expect(favoriteBodies()).toHaveLength(1)
  })

  it('已收藏视图取消收藏成功后卡片移除；全部视图原地更新', async () => {
    mountGallery({ items: [itemOf(0, { favorite: true }), itemOf(1, { favorite: true })] })
    await waitFor(() => expect(screen.getAllByRole('button', { name: /在工作台预览/ })).toHaveLength(2))
    // 全部视图取消收藏：卡片保留、显示值原地更新为未收藏。
    fireEvent.click(nthElement(screen.getAllByRole('button', { name: '取消收藏' }), 0))
    await waitFor(() => expect(screen.getAllByRole('button', { name: /在工作台预览/ })).toHaveLength(2))
    expect(screen.getAllByRole('button', { name: '收藏', pressed: false })).toHaveLength(1)
    expect(screen.getAllByRole('button', { name: '取消收藏', pressed: true })).toHaveLength(1)
    // 切已收藏：替身按收藏状态过滤，只剩原第二张。
    fireEvent.click(screen.getByRole('tab', { name: '已收藏' }))
    await waitFor(() => expect(screen.getAllByRole('button', { name: /在工作台预览/ })).toHaveLength(1))
    fireEvent.click(screen.getByRole('button', { name: '取消收藏' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: /在工作台预览/ })).toBeNull())
    expect(screen.getByText('还没有收藏的作品')).toBeTruthy()
  })

  it('删除失效通知移除对应卡片', async () => {
    const invalidations = invalidationSeat()
    mountGallery({ items: [itemOf(0), itemOf(1)], invalidations })
    await waitFor(() => expect(screen.getAllByRole('button', { name: /在工作台预览/ })).toHaveLength(2))
    const firstCard = nthElement(screen.getAllByRole('button', { name: /在工作台预览/ }), 0).closest('li')
    const assetId = firstCard?.getAttribute('data-asset-id') ?? ''
    expect(isCreativeAssetId(assetId)).toBe(true)
    invalidations.notifyDeleted(assetId as CreativeAssetId)
    await waitFor(() => expect(screen.getAllByRole('button', { name: /在工作台预览/ })).toHaveLength(1))
    expect(screen.getByText('已加载 1 张')).toBeTruthy()
  })
})

// ---------------------------------------------------------------------------
// 代次与请求序号隔离（H06/H12 的迟到响应部分）。
// ---------------------------------------------------------------------------

describe('迟到响应与员工代次', () => {
  it('条件变化后旧响应不落地', async () => {
    const firstPageGate = responseBarrier()
    respondAction = body => {
      if (body['action'] !== 'gallery') throw new Error('unexpected action')
      if (body['favoriteOnly'] === true) return okEnvelope({ items: [itemOf(1, { favorite: true })], nextCursor: null })
      return firstPageGate.promise
    }
    renderGallery(<GalleryPage t={tZh} employee={employeeSeat('employee-a').observable} onOpenDetail={vi.fn()} />)
    // 首页请求已在途（替身已返回屏障 promise）。
    await waitFor(() => expect(galleryBodies()).toHaveLength(1))
    // 先切筛选（第二页立即返回），再放行迟到的首页响应。
    fireEvent.click(screen.getByRole('tab', { name: '已收藏' }))
    await waitFor(() => expect(screen.getAllByRole('button', { name: /在工作台预览/ })).toHaveLength(1))
    firstPageGate.resolve(okEnvelope({ items: [itemOf(0), itemOf(2)], nextCursor: null }))
    await waitFor(() => {
      expect(screen.getAllByRole('button', { name: /在工作台预览/ })).toHaveLength(1)
      expect(screen.getByText('已加载 1 张')).toBeTruthy()
    })
  })

  it('换员工重置列表并隔离旧响应', async () => {
    const oldEmployeeGate = responseBarrier()
    const seat = employeeSeat('employee-a')
    respondAction = body => {
      if (body['action'] !== 'gallery') throw new Error('unexpected action')
      if (seat.observable.getSnapshot()?.employeeId === 'employee-a') return oldEmployeeGate.promise
      return okEnvelope({ items: [itemOf(1)], nextCursor: null })
    }
    renderGallery(<GalleryPage t={tZh} employee={seat.observable} onOpenDetail={vi.fn()} />)
    // 旧员工首页请求已在途（替身已返回屏障 promise）。
    await waitFor(() => expect(galleryBodies()).toHaveLength(1))
    seat.setEmployee('employee-b')
    await waitFor(() => expect(screen.getAllByRole('button', { name: /在工作台预览/ })).toHaveLength(1))
    oldEmployeeGate.resolve(okEnvelope({ items: [itemOf(0)], nextCursor: null }))
    await waitFor(() => {
      expect(screen.getAllByRole('button', { name: /在工作台预览/ })).toHaveLength(1)
      expect(screen.getByText('已加载 1 张')).toBeTruthy()
    })
  })

  it('卸载后全部对象 URL 被回收', async () => {
    respondFile = () => pngFileResponse()
    respondAction = body => {
      if (body['action'] !== 'gallery') throw new Error('unexpected action')
      return okEnvelope({ items: [itemOf(0), itemOf(1)], nextCursor: null })
    }
    const { container, unmount } = renderGallery(
      <GalleryPage t={tZh} employee={employeeSeat('employee-a').observable} onOpenDetail={vi.fn()} />,
    )
    await waitFor(() => expect(screen.getAllByRole('button', { name: /在工作台预览/ })).toHaveLength(2))
    await waitForThumbsObserved(2)
    revealThumbs()
    await waitFor(() => expect(fileRequests).toHaveLength(2))
    const created = container.querySelectorAll('img').length
    expect(created).toBe(2)
    unmount()
    expect(revokedUrls).toHaveLength(created)
  })
})

// ---------------------------------------------------------------------------
// 缩略图懒加载（H12：按需读取、只读 thumb、失败可辨）。
// ---------------------------------------------------------------------------

describe('缩略图懒加载', () => {
  it('进入视口前不读取文件；放行后只读 thumb 变体', async () => {
    respondFile = () => pngFileResponse()
    respondAction = body => {
      if (body['action'] !== 'gallery') throw new Error('unexpected action')
      return okEnvelope({ items: [itemOf(0), itemOf(1)], nextCursor: null })
    }
    const { container } = renderGallery(
      <GalleryPage t={tZh} employee={employeeSeat('employee-a').observable} onOpenDetail={vi.fn()} />,
    )
    await waitFor(() => expect(screen.getAllByRole('button', { name: /在工作台预览/ })).toHaveLength(2))
    await waitForThumbsObserved(2)
    expect(screen.getByText('山林 0')).toBeTruthy()
    expect(screen.getAllByText('Seedream 5.5')).toHaveLength(2)
    expect(fileRequests).toHaveLength(0)
    expect(container.querySelectorAll('img')).toHaveLength(0)
    revealThumbs()
    await waitFor(() => expect(fileRequests).toHaveLength(2))
    for (const request of fileRequests) expect(request.variant).toBe('thumb')
    await waitFor(() => expect(container.querySelectorAll('img')).toHaveLength(2))
  })

  it('缩略图读取失败显示可辨文字，不阻塞其他卡', async () => {
    respondFile = body => {
      if (String(body['assetId']).endsWith(UUIDS[1])) return errorEnvelope('CREATIVE_ASSET_NOT_FOUND')
      return pngFileResponse()
    }
    respondAction = body => {
      if (body['action'] !== 'gallery') throw new Error('unexpected action')
      return okEnvelope({ items: [itemOf(0), itemOf(1)], nextCursor: null })
    }
    const { container } = renderGallery(
      <GalleryPage t={tZh} employee={employeeSeat('employee-a').observable} onOpenDetail={vi.fn()} />,
    )
    await waitFor(() => expect(screen.getAllByRole('button', { name: /在工作台预览/ })).toHaveLength(2))
    await waitForThumbsObserved(2)
    revealThumbs()
    await waitFor(() => expect(screen.getByText('缩略图加载失败')).toBeTruthy())
    expect(container.querySelectorAll('img')).toHaveLength(1)
  })
})

// ---------------------------------------------------------------------------
// 选择模式与详情回调（参考图选择供调用；U05 接线前提）。
// ---------------------------------------------------------------------------

describe('选择模式与回调接线', () => {
  it('浏览模式点卡触发详情回调', async () => {
    const onOpenDetail = vi.fn()
    mountGallery({ items: [itemOf(0)], onOpenDetail })
    await waitFor(() => expect(screen.getAllByRole('button', { name: /在工作台预览/ })).toHaveLength(1))
    fireEvent.click(screen.getByRole('button', { name: /在工作台预览/ }))
    expect(onOpenDetail).toHaveBeenCalledTimes(1)
    expect(isCreativeAssetId(String(onOpenDetail.mock.calls[0]?.[0]))).toBe(true)
  })

  it('选择模式下点卡回调受控切换且不触发详情；收藏按钮仍并列可用', async () => {
    const onToggle = vi.fn()
    const onOpenDetail = vi.fn()
    mountGallery({
      items: [itemOf(0), itemOf(1)],
      selection: { selected: new Set<string>(), onToggle },
      onOpenDetail,
    })
    await waitFor(() => expect(screen.getAllByRole('button', { name: /选择该作品/ })).toHaveLength(2))
    fireEvent.click(nthElement(screen.getAllByRole('button', { name: /选择该作品/ }), 0))
    expect(onToggle).toHaveBeenCalledTimes(1)
    expect(isCreativeAssetId(String(onToggle.mock.calls[0]?.[0]))).toBe(true)
    expect(onOpenDetail).not.toHaveBeenCalled()
    expect(screen.getAllByRole('button', { name: '收藏' })).toHaveLength(2)
  })

  it('受控选中集合驱动按压语义与选中标记', async () => {
    const seat = employeeSeat('employee-a')
    respondAction = body => {
      if (body['action'] !== 'gallery') throw new Error('unexpected action')
      return okEnvelope({ items: [itemOf(0), itemOf(1)], nextCursor: null })
    }
    const Harness = (): ReactNode => {
      const [selected, setSelected] = useState<ReadonlySet<string>>(new Set())
      return (
        <GalleryPage
          t={tZh}
          employee={seat.observable}
          onOpenDetail={vi.fn()}
          selection={{
            selected,
            onToggle: assetId => {
              setSelected(previous => {
                const next = new Set(previous)
                if (next.has(assetId)) next.delete(assetId)
                else next.add(assetId)
                return next
              })
            },
          }}
        />
      )
    }
    const { container } = renderGallery(<Harness />)
    await waitFor(() => expect(screen.getAllByRole('button', { name: /选择该作品/ })).toHaveLength(2))
    fireEvent.click(nthElement(screen.getAllByRole('button', { name: /选择该作品/ }), 0))
    const selectedButton = screen.getByRole('button', { name: '取消选择该作品', pressed: true })
    expect(selectedButton.closest('li')?.hasAttribute('data-selected')).toBe(true)
    expect(container.querySelectorAll('[data-selected]')).toHaveLength(1)
    // 再次点击取消选择。
    fireEvent.click(selectedButton)
    await waitFor(() => expect(screen.getAllByRole('button', { name: /选择该作品/ })).toHaveLength(2))
    expect(container.querySelectorAll('[data-selected]')).toHaveLength(0)
  })
})
