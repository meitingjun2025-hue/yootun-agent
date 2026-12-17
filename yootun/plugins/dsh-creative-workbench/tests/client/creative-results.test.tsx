/**
 * 创作台结果网格与预览层测试（vitest，jsdom；画板 A/B、验收单 U03/U04、
 * V01–V03 的组件行为部分）：拦在真实 `fetchCreativeFile` 外侧替换全局
 * `fetch` 与 `URL` 对象 URL 静态面，以 Host 文件路由的真实响应形态（图片
 * MIME 字节流、稳定错误信封）驱动真实 `api.ts → use-creative-image.ts →
 * ResultGrid / ImagePreview`；不 mock 组件与读取层本身。覆盖——
 *
 * - 槽位显示派生的封闭联合全集（remote 七态 × save 七态的合法组合）。
 * - `runId:index` 固定槽位：1–4 张不补空位、乱序返回不挪位、序号标注。
 * - 正常进行态只读「生成中」，无耗时、无百分比、无伪进度。
 * - 保存失败「重试保存」与明确失败「重新生成 1 张」两种回调；未知槽无任何
 *   自动重发或诱导按钮。
 * - 缩略图仅在本机可读（saved）时加载；失败可辨且不阻塞其他槽。
 * - 预览层：portal、焦点进入与恢复、Esc/遮罩关闭、缩放控件与键盘、object
 *   URL 释放、迟到响应隔离。
 * 运行：`pnpm --filter @yootun/dsh-creative-workbench test`（vitest 段）。
 */
// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useState, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resultEn, resultZh, type ResultLocaleKey } from '../../src/client/result-locales.ts'
import { slotDisplayOf, type ResultSlotRef } from '../../src/client/ResultGrid.tsx'
import { ResultGrid } from '../../src/client/ResultGrid.tsx'
import { ImagePreview } from '../../src/client/ImagePreview.tsx'
import { useCreativeImage } from '../../src/client/use-creative-image.ts'
import {
  isCreativeAssetId,
  type CreativeAssetId,
  type CreativeRun,
  type CreativeRunId,
  type CreativeRunSlot,
  type CreativeFileVariant,
} from '../../src/client/schema.ts'

// ---------------------------------------------------------------------------
// fetch 替身：只喂文件路由的真实响应形态（组件不直接发 JSON action）。
// ---------------------------------------------------------------------------

interface RecordedFileRequest {
  readonly assetId: string
  readonly variant: string
}

let fileRequests: RecordedFileRequest[] = []
/** 用例排队的手动响应：按请求到达顺序 shift；空队列即拒绝（断言零请求用例）。 */
let queuedResponses: Array<() => Response | Promise<Response>> = []

const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>
  const request: RecordedFileRequest = {
    assetId: String(body['assetId'] ?? ''),
    variant: String(body['variant'] ?? ''),
  }
  fileRequests.push(request)
  const next = queuedResponses.shift()
  if (next === undefined) throw new Error('test did not queue a file response')
  return next()
})

/** 排队一个 PNG 原始字节响应（Host 文件路由成功形态：非 JSON、真实 MIME）。 */
function queuePngBytes(): void {
  // 最小可识别字节即可；读取层只校验 MIME 与非空体，不做图片解码。
  queuedResponses.push(() => new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), {
    status: 200,
    headers: { 'content-type': 'image/png' },
  }))
}

/** 排队一个文件路由错误信封（写流前的稳定 JSON）。 */
function queueFileError(reason: string): void {
  queuedResponses.push(() => new Response(JSON.stringify({ status: 'error', reason }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  }))
}

// ---------------------------------------------------------------------------
// 对象 URL 静态面替身：记录创建与回收次序（jsdom 不实现 Blob URL）。
// ---------------------------------------------------------------------------

let blobUrlSeq = 0
const revokedUrls: string[] = []

const originalCreateObjectURL = URL.createObjectURL
const originalRevokeObjectURL = URL.revokeObjectURL

beforeEach(() => {
  blobUrlSeq = 0
  revokedUrls.length = 0
  fileRequests = []
  queuedResponses = []
  URL.createObjectURL = vi.fn(() => `blob:creative-${String(++blobUrlSeq)}`)
  URL.revokeObjectURL = vi.fn((url: string) => { revokedUrls.push(url) })
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  URL.createObjectURL = originalCreateObjectURL
  URL.revokeObjectURL = originalRevokeObjectURL
})

/** 最近一次创建的对象 URL（各用例断言起点）。 */
function lastBlobUrl(): string {
  const created = (URL.createObjectURL as ReturnType<typeof vi.fn>).mock.results
  const last = created[created.length - 1]
  if (last === undefined || last.type !== 'return') throw new Error('no object URL created')
  return String(last.value)
}

// ---------------------------------------------------------------------------
// fixture：run/slot 构造（wire 形状与 src/host/handlers.ts 投影一致）。
// ---------------------------------------------------------------------------

const RUN_ID = 'cwr-1f0e8d5c-9b2a-4c7e-8f61-3a5b7c9d1e2f' as CreativeRunId
const ASSET_ONE = 'cwa-2a4b6c8e-1d3f-4577-a9b1-c3e5f70911a3' as CreativeAssetId
const ASSET_TWO = 'cwa-3b5c7d9f-2e4a-4668-b0c2-d4f6081020b4' as CreativeAssetId

/** 常规 run 头部（固定单 Ark 模型、settled 由用例覆写）。 */
function runOf(phase: CreativeRun['phase'], slots: readonly CreativeRunSlot[]): CreativeRun {
  return {
    runId: RUN_ID,
    kind: 'image',
    createdAt: '2026-12-15T08:32:00Z',
    updatedAt: '2026-12-15T08:33:00Z',
    phase,
    requestedCount: slots.length,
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
    referenceCount: 0,
    remoteId: 'ark_image_batch_00000000000000000000000000000001' as CreativeRun['remoteId'],
    slots,
    revision: 3,
  }
}

/** 一个槽位 fixture（缺省 pending/none）。 */
function slotOf(
  index: number,
  remote: CreativeRunSlot['remote'] = 'pending',
  save: CreativeRunSlot['save'] = 'none',
  assetId: CreativeAssetId | null = null,
  errorCode: string | null = null,
): CreativeRunSlot {
  return { index, remote, save, assetId, errorCode }
}

/** 画板 B 混合态：第 1、3 张已保存，第 2 张运行中，第 4 张明确失败。 */
function mixedBatchRun(): CreativeRun {
  return runOf('tracking', [
    slotOf(1, 'succeeded', 'saved', ASSET_ONE),
    slotOf(2, 'running'),
    slotOf(3, 'succeeded', 'saved', ASSET_TWO),
    slotOf(4, 'failed', 'none', null, 'MEDIA_RATE_LIMITED'),
  ])
}

// ---------------------------------------------------------------------------
// 词典翻译替身（zh 事实源 + {token} 替换，与 slot 注册的 bind 同构）。
// ---------------------------------------------------------------------------

function translateOf(dictionary: Record<ResultLocaleKey, string>): (key: ResultLocaleKey, values?: Record<string, string | number>) => string {
  return (key, values) => {
    const text = dictionary[key]
    if (text === undefined) throw new Error(`unexpected result locale key: ${String(key)}`)
    if (values === undefined) return text
    return text.replace(/\{(\w+)\}/gu, (match, token: string) => {
      const value = values[token]
      return value === undefined ? match : String(value)
    })
  }
}

const tZh = translateOf(resultZh)

/**
 * flushLoad 的冲刷轮次上界：一轮宏任务边界即让在排微任务链（fetch 恢复 →
 * blob 消费 → setState）全部走完，轮次只给 React 调度器留节拍余量；它是
 * 等待的上界，不是时长假设，超界抛出最后一次的真实断言错误。
 */
const LOAD_FLUSH_ROUNDS = 20

/**
 * 在 act 内等待「fetch → blob → 对象 URL → setState」链落定到 `until` 断言
 * 的状态：每轮冲刷一个宏任务边界（事件循环保证该边界前排队的微任务链在此
 * 之前全部完成）再探查一次，`until` 通过即返回。React 19 下 act 外异步更新
 * 依赖调度器节拍，冲刷必须留在 act 边界之间；固定 sleep 以时长充当条件，在
 * CI 负载下会间歇失败，这里的等待条件就是状态本身。
 */
async function flushLoad(until: () => void): Promise<void> {
  for (let round = 0; ; round += 1) {
    await act(async () => {
      await new Promise(resolve => { setTimeout(resolve, 0) })
    })
    try {
      until()
      return
    } catch (error) {
      if (round >= LOAD_FLUSH_ROUNDS) throw error
      // 未到期望状态：继续下一轮冲刷后再探查。
    }
  }
}

// ---------------------------------------------------------------------------
// 回调记录替身。
// ---------------------------------------------------------------------------

interface RecordedActions {
  readonly retrySave: ResultSlotRef[]
  readonly regenerate: ResultSlotRef[]
  readonly openAsset: Array<{ assetId: CreativeAssetId; slot: ResultSlotRef }>
  readonly select: ResultSlotRef[]
}

function recordedActions(): RecordedActions {
  const actions: RecordedActions = { retrySave: [], regenerate: [], openAsset: [], select: [] }
  return actions
}

/** 渲染网格并挂接记录回调（统一入口；返回句柄供交互断言）。 */
function renderGrid(run: CreativeRun, actions = recordedActions(), dictionary = resultZh): { actions: RecordedActions; rerender: (next: CreativeRun) => void } {
  const t = translateOf(dictionary)
  let current = run
  const views: { actions: RecordedActions; rerender: (next: CreativeRun) => void } = {
    actions,
    rerender: (next: CreativeRun) => {
      current = next
      rerenderAll(<ResultGrid t={t} run={current} onRetrySave={slot => { actions.retrySave.push(slot) }} onRegenerate={slot => { actions.regenerate.push(slot) }} onOpenAsset={(assetId, slot) => { actions.openAsset.push({ assetId, slot }) }} onSelect={slot => { actions.select.push(slot) }} />)
    },
  }
  const { rerender: rerenderAll } = render(
    <ResultGrid t={t} run={current} onRetrySave={slot => { actions.retrySave.push(slot) }} onRegenerate={slot => { actions.regenerate.push(slot) }} onOpenAsset={(assetId, slot) => { actions.openAsset.push({ assetId, slot }) }} onSelect={slot => { actions.select.push(slot) }} />,
  )
  return views
}

/** 取第 index 个槽位卡（li 内含序号徽标文本）。 */
function slotCard(index: number): HTMLElement {
  const grid = screen.getByRole('list', { name: resultZh['result.gridLabel'] })
  const cards = within(grid).getAllByRole('listitem')
  const card = cards[index - 1]
  if (card === undefined) throw new Error(`no slot card at index ${String(index)}`)
  return card
}

// ---------------------------------------------------------------------------
// 槽位显示派生（封闭联合全集）。
// ---------------------------------------------------------------------------

describe('创作台槽位显示派生', () => {
  it('受理前与进行中派生为生成中', () => {
    expect(slotDisplayOf(slotOf(1, 'pending'))).toEqual({ kind: 'generating' })
    expect(slotDisplayOf(slotOf(1, 'queued'))).toEqual({ kind: 'generating' })
    expect(slotDisplayOf(slotOf(1, 'running'))).toEqual({ kind: 'generating' })
  })

  it('未知结果独立成态，不并入失败', () => {
    expect(slotDisplayOf(slotOf(1, 'unknown'))).toEqual({ kind: 'unknown' })
  })

  it('确定未成功（失败、取消、过期）派生为失败并保留来源与错误码', () => {
    expect(slotDisplayOf(slotOf(1, 'failed', 'none', null, 'MEDIA_REQUEST_REJECTED'))).toEqual({ kind: 'failed', remote: 'failed', errorCode: 'MEDIA_REQUEST_REJECTED' })
    expect(slotDisplayOf(slotOf(1, 'cancelled'))).toEqual({ kind: 'failed', remote: 'cancelled', errorCode: null })
    expect(slotDisplayOf(slotOf(1, 'expired'))).toEqual({ kind: 'failed', remote: 'expired', errorCode: null })
  })

  it('远端成功后按保存轴派生', () => {
    expect(slotDisplayOf(slotOf(1, 'succeeded', 'fetching'))).toEqual({ kind: 'saving' })
    expect(slotDisplayOf(slotOf(1, 'succeeded', 'saved', ASSET_ONE))).toEqual({ kind: 'saved', assetId: ASSET_ONE })
    expect(slotDisplayOf(slotOf(1, 'succeeded', 'failed', null, 'CREATIVE_SAVE_FAILED'))).toEqual({ kind: 'saveFailed', errorCode: 'CREATIVE_SAVE_FAILED' })
    expect(slotDisplayOf(slotOf(1, 'succeeded', 'expired'))).toEqual({ kind: 'saveExpired' })
    expect(slotDisplayOf(slotOf(1, 'succeeded', 'deleting'))).toEqual({ kind: 'deleting' })
    expect(slotDisplayOf(slotOf(1, 'succeeded', 'deleted'))).toEqual({ kind: 'deleted' })
  })

  it('saved 却缺作品 ID 的协议偏差按保存失败可辨（不崩溃、不冒充已保存）', () => {
    expect(slotDisplayOf(slotOf(1, 'succeeded', 'saved', null))).toEqual({ kind: 'saveFailed', errorCode: null })
  })
})

// ---------------------------------------------------------------------------
// 结果网格渲染（画板 B、U03/U04）。
// ---------------------------------------------------------------------------

describe('创作台结果网格', () => {
  it('四张乱序混合态按槽位序固定渲染：不补空位、序号标注', () => {
    renderGrid(mixedBatchRun())
    const grid = screen.getByRole('list', { name: resultZh['result.gridLabel'] })
    expect(grid.getAttribute('data-count')).toBe('4')
    expect(within(grid).getAllByRole('listitem'), '只有实际槽位数，无第 5 个空槽').toHaveLength(4)
    expect(within(slotCard(1)).getByText(resultZh['result.slotLabel'].replace('{index}', '1'))).toBeDefined()
    expect(within(slotCard(2)).getByText(resultZh['result.slotLabel'].replace('{index}', '2'))).toBeDefined()
    expect(within(slotCard(3)).getByText(resultZh['result.slotLabel'].replace('{index}', '3'))).toBeDefined()
    expect(within(slotCard(4)).getByText(resultZh['result.slotLabel'].replace('{index}', '4'))).toBeDefined()
    expect(within(slotCard(1)).getByText(resultZh['result.slotSaved'])).toBeDefined()
    expect(within(slotCard(2)).getByText(resultZh['result.slotGenerating'])).toBeDefined()
    expect(within(slotCard(3)).getByText(resultZh['result.slotSaved'])).toBeDefined()
    expect(within(slotCard(4)).getByText(resultZh['result.slotFailedRateLimited'])).toBeDefined()
  })

  it('第 2 张稍后成功：原第 3 张不挪位、不被覆盖（U03）', async () => {
    // 初次渲染槽 1、3 均已保存，各排队一份缩略图字节。
    queuePngBytes()
    queuePngBytes()
    const views = renderGrid(mixedBatchRun())
    // 记录槽 1 的缩略图地址，rerender 后核对未变。
    await flushLoad(() => expect(slotCard(1).querySelector('img')).not.toBeNull())
    const firstSlotImage = slotCard(1).querySelector('img')
    const firstImageSrc = firstSlotImage?.getAttribute('src')
    const updated = mixedBatchRun().slots.map(entry =>
      entry.index === 2 ? slotOf(2, 'succeeded', 'saved', ASSET_TWO) : entry)
    queuePngBytes()
    views.rerender(runOf('tracking', [updated[0] ?? slotOf(1), updated[1] ?? slotOf(2), updated[2] ?? slotOf(3), updated[3] ?? slotOf(4)]))
    const cards = screen.getByRole('list', { name: resultZh['result.gridLabel'] }).querySelectorAll('li')
    expect(within(slotCard(2)).getByText(resultZh['result.slotSaved'])).toBeDefined()
    expect(within(slotCard(3)).getByText(resultZh['result.slotSaved'])).toBeDefined()
    expect(within(slotCard(4)).getByText(resultZh['result.slotFailedRateLimited'])).toBeDefined()
    // 槽 1 的缩略图不被重渲染覆盖（复用同一 DOM 节点）。
    expect(cards[0]?.querySelector('img')?.getAttribute('src')).toBe(firstImageSrc)
    await flushLoad(() => expect(slotCard(2).querySelector('img')).not.toBeNull())
  })

  it('一、二、三张各自声明数量，三张不造第四个生成中', () => {
    renderGrid(runOf('tracking', [slotOf(1, 'succeeded', 'saved', ASSET_ONE)]))
    expect(screen.getByRole('list', { name: resultZh['result.gridLabel'] }).getAttribute('data-count')).toBe('1')
    cleanup()

    renderGrid(runOf('tracking', [slotOf(1, 'queued'), slotOf(2, 'queued')]))
    expect(screen.getByRole('list', { name: resultZh['result.gridLabel'] }).getAttribute('data-count')).toBe('2')
    cleanup()

    renderGrid(runOf('tracking', [slotOf(1, 'running'), slotOf(2, 'succeeded', 'saved', ASSET_ONE), slotOf(3, 'running')]))
    const grid = screen.getByRole('list', { name: resultZh['result.gridLabel'] })
    expect(grid.getAttribute('data-count')).toBe('3')
    expect(within(grid).getAllByRole('listitem')).toHaveLength(3)
  })

  it('进行态只读「生成中」，不出现耗时、百分比或伪进度', () => {
    renderGrid(runOf('tracking', [slotOf(1, 'running'), slotOf(2, 'queued')]))
    const card = slotCard(1)
    expect(within(card).getByText(resultZh['result.slotGenerating'])).toBeDefined()
    expect(card.textContent).not.toMatch(/%|秒|已用|倒计时|elapsed|percent/iu)
    expect(within(slotCard(2)).getByText(resultZh['result.slotGenerating'])).toBeDefined()
  })

  it('明确失败槽给出原因与「重新生成 1 张」，回调携带槽位引用', () => {
    const actions = recordedActions()
    renderGrid(runOf('settled', [
      slotOf(1, 'failed', 'none', null, 'MEDIA_RATE_LIMITED'),
    ]), actions)
    fireEvent.click(within(slotCard(1)).getByRole('button', { name: resultZh['result.actionRegenerate'] }))
    expect(actions.regenerate).toEqual([{
      runId: RUN_ID,
      index: 1,
      assetId: null,
      remote: 'failed',
      save: 'none',
      errorCode: 'MEDIA_RATE_LIMITED',
    }])
  })

  it('失败槽未知错误码落通用失败文案，不直出原始码', () => {
    renderGrid(runOf('settled', [slotOf(1, 'failed', 'none', null, 'SOME_NEW_UPSTREAM_CODE')]))
    expect(within(slotCard(1)).getByText(resultZh['result.slotFailed'])).toBeDefined()
    expect(slotCard(1).textContent).not.toContain('SOME_NEW_UPSTREAM_CODE')
  })

  it('取消与远端过期槽映射到各自的失败原因', () => {
    renderGrid(runOf('settled', [slotOf(1, 'cancelled'), slotOf(2, 'expired')]))
    expect(within(slotCard(1)).getByText(resultZh['result.slotFailedCancelled'])).toBeDefined()
    expect(within(slotCard(2)).getByText(resultZh['result.slotFailedExpiredTask'])).toBeDefined()
  })

  it('保存失败槽给「重试保存」回调；保存过期槽无任何动作按钮', () => {
    const actions = recordedActions()
    renderGrid(runOf('settled', [
      slotOf(1, 'succeeded', 'failed', null, 'CREATIVE_SAVE_FAILED'),
      slotOf(2, 'succeeded', 'expired'),
    ]), actions)
    fireEvent.click(within(slotCard(1)).getByRole('button', { name: resultZh['result.actionRetrySave'] }))
    expect(actions.retrySave).toEqual([{
      runId: RUN_ID,
      index: 1,
      assetId: null,
      remote: 'succeeded',
      save: 'failed',
      errorCode: 'CREATIVE_SAVE_FAILED',
    }])
    expect(within(slotCard(1)).getByText(resultZh['result.slotSaveFailed'])).toBeDefined()
    expect(within(slotCard(2)).getByText(resultZh['result.slotSaveExpired'])).toBeDefined()
    expect(within(slotCard(2)).queryAllByRole('button')).toEqual([])
  })

  it('未知槽只提示可能已计费，不提供重试或重新生成按钮（U04）', () => {
    renderGrid(runOf('settled', [slotOf(1, 'unknown'), slotOf(2, 'unknown')]))
    expect(within(slotCard(1)).getByText(resultZh['result.slotUnknown'])).toBeDefined()
    expect(within(slotCard(2)).queryAllByRole('button')).toEqual([])
  })

  it('已删除槽从展示列表移除且不发任何文件读取（UX-06）', async () => {
    // 新语义：已确认删除的槽不渲染卡片（不再留空卡），列数声明随之变化。
    queuePngBytes()
    renderGrid(runOf('settled', [
      slotOf(1, 'succeeded', 'deleted'),
      slotOf(2, 'succeeded', 'saved', ASSET_ONE),
    ]))
    const grid = screen.getByRole('list', { name: resultZh['result.gridLabel'] })
    expect(grid.getAttribute('data-count'), '列数声明用展示列表（现存 1）').toBe('1')
    expect(within(grid).getAllByRole('listitem'), '已删槽不留空卡').toHaveLength(1)
    // 现存卡保留原始序号（第 2 张），不因补位重编号。
    expect(within(slotCard(1)).getByText(resultZh['result.slotLabel'].replace('{index}', '2'))).toBeDefined()
    expect(within(slotCard(1)).getByText(resultZh['result.slotSaved'])).toBeDefined()
    expect(screen.queryByText(resultZh['result.slotDeleted'])).toBeNull()
    await flushLoad(() => expect(fileRequests).toEqual([{ assetId: ASSET_ONE, variant: 'thumb' }]))
  })

  it('已保存槽从本机读取缩略图并展示，详情按钮回调携带作品 ID', async () => {
    queuePngBytes()
    const actions = recordedActions()
    renderGrid(runOf('settled', [slotOf(1, 'succeeded', 'saved', ASSET_ONE)]), actions)
    // alt='' 的装饰图不进可访问性树，断言走 DOM 查询。
    await flushLoad(() => expect(slotCard(1).querySelector('img')).not.toBeNull())
    expect(fileRequests).toEqual([{ assetId: ASSET_ONE, variant: 'thumb' }])
    expect(slotCard(1).querySelector('img')?.getAttribute('src')).toBe('blob:creative-1')
    fireEvent.click(within(slotCard(1)).getByRole('button', { name: resultZh['result.actionDetail'] }))
    expect(actions.openAsset).toEqual([{ assetId: ASSET_ONE, slot: { runId: RUN_ID, index: 1, assetId: ASSET_ONE, remote: 'succeeded', save: 'saved', errorCode: null } }])
  })

  it('缩略图读取失败槽内可辨，不阻塞其他槽展示', async () => {
    queueFileError('CREATIVE_ASSET_NOT_FOUND')
    queuePngBytes()
    renderGrid(runOf('tracking', [
      slotOf(1, 'succeeded', 'saved', ASSET_ONE),
      slotOf(2, 'succeeded', 'saved', ASSET_TWO),
    ]))
    await flushLoad(() => {
      expect(within(slotCard(1)).getByText(resultZh['result.imageLoadFailed'])).toBeDefined()
      expect(slotCard(2).querySelector('img')).not.toBeNull()
    })
    expect(revokedUrls, '失败路径不遗留对象 URL').toEqual([])
  })

  it('已保存槽点击图片回调选中该张（进入页面画布，不再弹预览层）', async () => {
    queuePngBytes()
    const actions = recordedActions()
    renderGrid(runOf('settled', [slotOf(1, 'succeeded', 'saved', ASSET_ONE)]), actions)
    await flushLoad(() => expect(slotCard(1).querySelector('img')).not.toBeNull())
    fireEvent.click(screen.getByRole('button', { name: resultZh['result.openCanvas'].replace('{index}', '1') }))
    expect(actions.select).toEqual([{ runId: RUN_ID, index: 1, assetId: ASSET_ONE, remote: 'succeeded', save: 'saved', errorCode: null }])
    expect(screen.queryByRole('dialog', { name: resultZh['result.previewDialog'] })).toBeNull()
  })

  it('英文词典渲染同一行为（键集成对、走词典）', async () => {
    queuePngBytes()
    renderGrid(runOf('settled', [slotOf(1, 'failed', 'none', null, 'MEDIA_RATE_LIMITED')]), recordedActions(), resultEn)
    expect(screen.getByText(resultEn['result.slotFailedRateLimited'])).toBeDefined()
    expect(screen.getByRole('button', { name: resultEn['result.actionRegenerate'] })).toBeDefined()
  })
})

// ---------------------------------------------------------------------------
// 受控图片加载 hook（代次隔离与对象 URL 生命周期）。
// ---------------------------------------------------------------------------

/** 直接挂 hook 的探针组件：把状态镜像到 data 属性便于断言。 */
function ImageProbe(props: { assetId: CreativeAssetId | null; variant: CreativeFileVariant }): ReactNode {
  const state = useCreativeImage({ assetId: props.assetId, variant: props.variant })
  return (
    <div data-kind={state.kind} data-url={state.kind === 'ready' ? state.url : ''}>
      {state.kind === 'ready' ? <img src={state.url} alt='' /> : null}
    </div>
  )
}

describe('创作台受控图片加载', () => {
  it('无作品 ID 保持 idle，不发请求', () => {
    render(<ImageProbe assetId={null} variant='thumb' />)
    expect(document.querySelector('[data-kind="idle"]')).not.toBeNull()
    expect(fileRequests).toEqual([])
  })

  it('加载成功交付对象 URL，卸载时释放', async () => {
    queuePngBytes()
    const { unmount } = render(<ImageProbe assetId={ASSET_ONE} variant='original' />)
    await flushLoad(() => expect(document.querySelector('[data-kind="ready"]')).not.toBeNull())
    expect(fileRequests).toEqual([{ assetId: ASSET_ONE, variant: 'original' }])
    const url = lastBlobUrl()
    unmount()
    expect(revokedUrls).toEqual([url])
  })

  it('失败收敛为稳定码落态，不产生对象 URL', async () => {
    queueFileError('CREATIVE_ASSET_NOT_FOUND')
    render(<ImageProbe assetId={ASSET_ONE} variant='thumb' />)
    await flushLoad(() => expect(document.querySelector('[data-kind="failed"]')).not.toBeNull())
    expect((URL.createObjectURL as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled()
  })

  it('换作品先释放旧 URL 再加载新图', async () => {
    queuePngBytes()
    const { rerender } = render(<ImageProbe assetId={ASSET_ONE} variant='thumb' />)
    await flushLoad(() => expect(document.querySelector('[data-kind="ready"]')).not.toBeNull())
    const firstUrl = lastBlobUrl()
    queuePngBytes()
    rerender(<ImageProbe assetId={ASSET_TWO} variant='thumb' />)
    await flushLoad(() => expect(document.querySelector('[data-kind="ready"]')).not.toBeNull())
    expect(revokedUrls).toEqual([firstUrl])
    expect(lastBlobUrl()).not.toBe(firstUrl)
  })

  it('迟到响应被代次隔离：不落地、不覆盖新图、不新建对象 URL', async () => {
    // 第一个请求挂起；换 ID 后第二个立即就绪；随后放行挂起的旧响应。
    let releaseFirst: (() => void) | undefined
    queuedResponses.push(() => new Promise<Response>(resolve => { releaseFirst = () => resolve(new Response(new Uint8Array([0x89, 0x50]), { status: 200, headers: { 'content-type': 'image/png' } })) }))
    const { rerender } = render(<ImageProbe assetId={ASSET_ONE} variant='thumb' />)
    queuePngBytes()
    rerender(<ImageProbe assetId={ASSET_TWO} variant='thumb' />)
    await flushLoad(() => expect(document.querySelector('[data-kind="ready"]')).not.toBeNull())
    const secondUrl = lastBlobUrl()
    releaseFirst?.()
    // 让出一轮宏任务：事件循环保证该边界前，迟到响应排队的微任务链（fetch
    // 恢复 → blob 消费 → 代次检查）全部走完；act 包裹使代次检查失效的回归
    // 更新也在此提交、被下方断言捕捉。不依赖固定时长。
    await act(async () => { await new Promise(resolve => { setTimeout(resolve, 0) }) })
    const node = document.querySelector('[data-kind="ready"]')
    expect(node?.getAttribute('data-url')).toBe(secondUrl)
    expect(lastBlobUrl(), '迟到响应不创建新的对象 URL').toBe(secondUrl)
  })
})

// ---------------------------------------------------------------------------
// 预览层（portal、缩放、焦点、关闭与释放）。
// ---------------------------------------------------------------------------

/** 带触发器的预览层挂载：点击触发器打开，验证焦点恢复。 */
function PreviewHarness(props: { onClose?: () => void; onOpenDetail?: (assetId: CreativeAssetId) => void }): ReactNode {
  const [open, setOpen] = useState(false)
  const slot: ResultSlotRef = { runId: RUN_ID, index: 2, assetId: ASSET_ONE, remote: 'succeeded', save: 'saved', errorCode: null }
  return (
    <div>
      <button type='button' onClick={() => { setOpen(true) }}>打开预览</button>
      {open
        ? (
            <ImagePreview
              t={tZh}
              slot={slot}
              prompt='高山湖泊与白帆，复古旅行海报'
              onClose={() => { props.onClose?.(); setOpen(false) }}
              onOpenDetail={assetId => { props.onOpenDetail?.(assetId); setOpen(false) }}
            />
          )
        : null}
    </div>
  )
}

describe('创作台预览层', () => {
  it('portal 到 body、焦点进入关闭按钮，Esc 与遮罩关闭后焦点回触发器', async () => {
    queuePngBytes()
    let closed = 0
    render(<PreviewHarness onClose={() => { closed += 1 }} />)
    const trigger = screen.getByRole('button', { name: '打开预览' })
    trigger.focus()
    fireEvent.click(trigger)
    const dialog = screen.getByRole('dialog', { name: resultZh['result.previewDialog'] })
    expect(dialog.parentElement).toBe(document.body)
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: resultZh['result.previewClose'] }))
    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => expect(closed).toBe(1))
    await waitFor(() => expect(screen.getByRole('button', { name: '打开预览' })).toBe(document.activeElement))
  })

  it('原图经本机读取后展示，加载失败给出重试入口', async () => {
    queueFileError('CREATIVE_STORE_BUSY')
    let reopened = 0
    function RetryHarness(): ReactNode {
      const [open, setOpen] = useState(true)
      const slot: ResultSlotRef = { runId: RUN_ID, index: 1, assetId: ASSET_ONE, remote: 'succeeded', save: 'saved', errorCode: null }
      return open
        ? (
            <ImagePreview
              t={tZh}
              slot={slot}
              prompt='p'
              onClose={() => { setOpen(false) }}
              onOpenDetail={() => { reopened += 1 }}
            />
          )
        : <button type='button' onClick={() => { setOpen(true) }}>重开</button>
    }
    const view = render(<RetryHarness />)
    await flushLoad(() => expect(screen.getByText(resultZh['result.previewLoadFailed'])).toBeDefined())
    expect(revokedUrls, '失败路径不遗留对象 URL').toEqual([])
    queuePngBytes()
    fireEvent.click(screen.getByRole('button', { name: resultZh['result.previewRetry'] }))
    await flushLoad(() => expect(screen.getByRole('dialog', { name: resultZh['result.previewDialog'] }).getAttribute('data-load')).toBe('ready'))
    view.unmount()
  })

  it('缩放控件与键盘：放大、缩小、适应窗口、原始大小并夹在边界内', async () => {
    queuePngBytes()
    function StaticPreview(): ReactNode {
      const slot: ResultSlotRef = { runId: RUN_ID, index: 1, assetId: ASSET_ONE, remote: 'succeeded', save: 'saved', errorCode: null }
      return (
        <ImagePreview
          t={tZh}
          slot={slot}
          prompt='p'
          onClose={() => undefined}
          onOpenDetail={() => undefined}
        />
      )
    }
    render(<StaticPreview />)
    const dialog = () => screen.getByRole('dialog', { name: resultZh['result.previewDialog'] })
    await flushLoad(() => expect(dialog().getAttribute('data-load')).toBe('ready'))
    expect(dialog().getAttribute('data-zoom-mode')).toBe('fit')

    fireEvent.click(within(dialog()).getByRole('button', { name: resultZh['result.previewActual'] }))
    expect(dialog().getAttribute('data-zoom-mode')).toBe('free')
    expect(dialog().getAttribute('data-zoom')).toBe('100')

    fireEvent.click(within(dialog()).getByRole('button', { name: resultZh['result.previewZoomIn'] }))
    expect(dialog().getAttribute('data-zoom')).toBe('125')
    for (let i = 0; i < 20; i++) fireEvent.click(within(dialog()).getByRole('button', { name: resultZh['result.previewZoomIn'] }))
    expect(dialog().getAttribute('data-zoom')).toBe('400')
    fireEvent.click(within(dialog()).getByRole('button', { name: resultZh['result.previewZoomOut'] }))
    expect(dialog().getAttribute('data-zoom')).toBe('320')
    for (let i = 0; i < 20; i++) fireEvent.click(within(dialog()).getByRole('button', { name: resultZh['result.previewZoomOut'] }))
    expect(dialog().getAttribute('data-zoom')).toBe('25')

    fireEvent.keyDown(window, { key: '0' })
    expect(dialog().getAttribute('data-zoom-mode')).toBe('fit')
    fireEvent.keyDown(window, { key: '1' })
    expect(dialog().getAttribute('data-zoom-mode')).toBe('free')
    expect(dialog().getAttribute('data-zoom')).toBe('100')
    fireEvent.keyDown(window, { key: '+' })
    expect(dialog().getAttribute('data-zoom')).toBe('125')
    fireEvent.keyDown(window, { key: '-' })
    expect(dialog().getAttribute('data-zoom')).toBe('100')
  })

  it('Tab 在层内控件循环，不落到页面其余部分', async () => {
    queuePngBytes()
    function StaticPreview(): ReactNode {
      const slot: ResultSlotRef = { runId: RUN_ID, index: 1, assetId: ASSET_ONE, remote: 'succeeded', save: 'saved', errorCode: null }
      return <ImagePreview t={tZh} slot={slot} prompt='p' onClose={() => undefined} onOpenDetail={() => undefined} />
    }
    render(<div><button type='button'>页面外按钮</button><StaticPreview /></div>)
    const dialog = () => screen.getByRole('dialog', { name: resultZh['result.previewDialog'] })
    await flushLoad(() => expect(dialog().getAttribute('data-load')).toBe('ready'))
    const controls = within(dialog()).getAllByRole('button')
    // fireEvent.focus 只派发事件不移动焦点，用 DOM focus() 置于最后一个控件。
    controls[controls.length - 1]?.focus()
    expect(document.activeElement).toBe(controls[controls.length - 1])
    fireEvent.keyDown(window, { key: 'Tab' })
    expect(document.activeElement).toBe(controls[0])
    fireEvent.keyDown(window, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(controls[controls.length - 1])
  })

  it('查看详情回调携带作品 ID 并关闭预览', async () => {
    queuePngBytes()
    const openedAssets: CreativeAssetId[] = []
    render(<PreviewHarness onOpenDetail={assetId => { openedAssets.push(assetId) }} />)
    fireEvent.click(screen.getByRole('button', { name: '打开预览' }))
    const dialog = () => screen.getByRole('dialog', { name: resultZh['result.previewDialog'] })
    await flushLoad(() => expect(dialog().getAttribute('data-load')).toBe('ready'))
    fireEvent.click(within(dialog()).getByRole('button', { name: resultZh['result.actionDetail'] }))
    expect(openedAssets).toEqual([ASSET_ONE])
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('快速关闭时在途原图响应被代次隔离，字节不落地', async () => {
    let releaseOriginal: (() => void) | undefined
    queuedResponses.push(() => new Promise<Response>(resolve => { releaseOriginal = () => resolve(new Response(new Uint8Array([0x89, 0x50]), { status: 200, headers: { 'content-type': 'image/png' } })) }))
    const createObjectURL = URL.createObjectURL as ReturnType<typeof vi.fn>
    const view = render(<PreviewHarness />)
    fireEvent.click(screen.getByRole('button', { name: '打开预览' }))
    fireEvent.click(within(screen.getByRole('dialog', { name: resultZh['result.previewDialog'] })).getByRole('button', { name: resultZh['result.previewClose'] }))
    releaseOriginal?.()
    // 在 act 内让出一轮宏任务：事件循环保证该边界前，迟到响应排队的微任务链
    // （fetch 恢复 → blob 消费 → 代次检查）全部走完再断言；不依赖固定时长。
    await act(async () => { await new Promise(resolve => { setTimeout(resolve, 0) }) })
    expect(createObjectURL, '关闭后在途响应不创建对象 URL').not.toHaveBeenCalled()
    expect(document.querySelector('[data-load="ready"]')).toBeNull()
    view.unmount()
  })

  it('关闭预览释放原图对象 URL', async () => {
    queuePngBytes()
    render(<PreviewHarness />)
    fireEvent.click(screen.getByRole('button', { name: '打开预览' }))
    const dialog = () => screen.getByRole('dialog', { name: resultZh['result.previewDialog'] })
    await flushLoad(() => expect(dialog().getAttribute('data-load')).toBe('ready'))
    const url = lastBlobUrl()
    fireEvent.click(within(dialog()).getByRole('button', { name: resultZh['result.previewClose'] }))
    expect(revokedUrls).toEqual([url])
  })
})

// ---------------------------------------------------------------------------
// 作品 ID 形状自证（fixture 防漂移）。
// ---------------------------------------------------------------------------

describe('创作台结果测试 fixture', () => {
  it('run 与作品 ID 均为合法形状', () => {
    expect(RUN_ID).toMatch(/^cwr-[0-9a-f-]{36}$/u)
    expect(isCreativeAssetId(ASSET_ONE)).toBe(true)
    expect(isCreativeAssetId(ASSET_TWO)).toBe(true)
  })
})
