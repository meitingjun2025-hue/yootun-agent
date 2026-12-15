/**
 * 账号作品页 client 测试（jsdom；xhs-work-list §2.6/§2.7 + 1201 弹层重做单 B
 * 行为锁定）：WorksPanel 的 KPI / 表格渲染、服务端排序回调、空态与缺失占位；
 * WorkDetailModal 的 KPI 8 卡 + 观看来源右侧 3 项 / 单观看趋势 / 来源圆环图例
 * （单 B 修正后不再渲染分来源明细行）/ 画像四维 / 四类空态 / 失败重试；WorkbenchPage 的取数
 * 切换（只发 work.detail + work.viewTrend）与五 tab 导航。
 */
// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WorksPanel } from '../../src/client/WorksPanel.tsx'
import { WorkDetailModal } from '../../src/client/WorkDetailModal.tsx'
import { WorkbenchPage } from '../../src/client/WorkbenchPage.tsx'
import { createRewriteStores } from '../../src/client/rewrite-stores.ts'
import { getAccountsMachine } from '../../src/client/AccountSidebar.tsx'
import type { AccountsMachine } from '../../src/client/accounts-machine.ts'
import { DEFAULT_WORK_SORT, type WorkSortState } from '../../src/client/format.ts'
import { en, type XhsLocaleKey } from '../../src/client/locales.ts'
import type { XhsWorkAudience, XhsWorkDetailFresh, XhsWorkRow, XhsWorksSummary, XhsWorkViewTrendPoint } from '../../src/client/schema.ts'

const apiMock = vi.hoisted(() => ({
  hostAction: vi.fn(),
  startUploadSession: vi.fn(),
  sendUploadBytes: vi.fn(),
  pollUploadStatus: vi.fn(),
}))
vi.mock('../../src/client/api.ts', () => apiMock)

afterEach(() => {
  cleanup()
  // machine 单例跨用例保留：停掉轮询与 active（快照残留由各用例自行管理）。
  getAccountsMachine().stop()
  vi.unstubAllGlobals()
})

let stores: ReturnType<typeof createRewriteStores>

beforeEach(() => {
  stores = createRewriteStores()
  apiMock.hostAction.mockReset()
  apiMock.startUploadSession.mockReset()
  apiMock.sendUploadBytes.mockReset()
  apiMock.pollUploadStatus.mockReset()
  apiMock.hostAction.mockImplementation(async (action: string) => {
    if (action === 'browser.status') return { status: 'ready', chromeAvailable: true, driverAvailable: true, platform: 'linux' }
    throw new Error(`unexpected action ${action}`)
  })
})

const t = (key: XhsLocaleKey, values?: Record<string, string | number>): string => {
  const text = en[key] ?? key
  if (values === undefined) return text
  return text.replace(/\{(\w+)\}/gu, (_match, token: string) => String(values[token] ?? `{${token}}`))
}

/** locale 座位假件：快照对象只建一次（引用稳定）；active 与用例文案口径一致（en）。 */
const localeSnapshot = { active: 'en' }
const locale = {
  subscribe: () => () => undefined,
  getSnapshot: () => localeSnapshot,
}

const ROW_A: XhsWorkRow = {
  account_id: 'acc-1',
  work_id: 'w1',
  title: '标题一',
  url: 'https://www.xiaohongshu.com/explore/w1',
  cover_url: null,
  note_type: 'video',
  publish_time: '2026-11-20T10:00:00.000Z',
  visibility: 'normal',
  latest_collected_at: '2026-11-29T10:00:00.000Z',
  imp_count: 1234,
  view_count: 1000,
  like_count: 100,
  collect_count: 10,
  comment_count: 5,
  share_count: 2,
  fans_gain_count: 3,
  avg_view_time_s: 12.5,
  cover_click_rate_pct: 8.1,
  data_gap: null,
}

const SUMMARY: XhsWorksSummary = {
  work_count: 42,
  imp_count: 56789,
  view_count: 50000,
  fans_gain_count: 7,
  cover_click_rate_pct: 4.25,
  gap_count: 0,
}

const ACCOUNT = {
  accountId: 'acc-1', nickname: '甲', avatar: null, publishWindowOpen: false,
  sessionStatus: 'ok', sessionCheckedAt: null, lastCollectedAt: '2026-11-20T10:00:00.000Z',
}

/** machine 单例跨用例保留：清掉上一用例残留的运行中采集（mock 需带 collect.cancel 分支）。 */
async function clearRunningCollect(machine: AccountsMachine): Promise<void> {
  if (machine.get().collect !== null) await machine.cancelCollectFlow()
}

/**
 * 直渲染 WorksPanel 用例的 machine 挂载：init 填充账号列表（active 才接受
 * refresh），挂载恢复三路查询（collect.running / collect.status 恢复）由用例
 * mock 承接。 afterEach 统一 stop。
 */
async function mountMachine(): Promise<AccountsMachine> {
  const machine = getAccountsMachine()
  await act(async () => { machine.init() })
  await act(async () => { await Promise.resolve() })
  return machine
}

describe('WorksPanel（作品面板）', () => {
  interface PanelOverrides {
    accountId?: string
    works?: XhsWorkRow[]
    worksSort?: WorkSortState
    worksState?: 'loading' | 'ready' | 'error' | 'partial'
    worksTotal?: number
    worksSummary?: XhsWorksSummary | null
  }

  function renderWorksPanel(overrides: PanelOverrides = {}): { onSortChange: ReturnType<typeof vi.fn>; onOpenWork: ReturnType<typeof vi.fn>; onPageChange: ReturnType<typeof vi.fn>; view: ReturnType<typeof render> } {
    const onSortChange = vi.fn()
    const onOpenWork = vi.fn()
    const onPageChange = vi.fn()
    const view = render(
      <WorksPanel
        t={t}
        localeTag='en'
        accountId={overrides.accountId ?? 'acc-1'}
        works={overrides.works ?? [ROW_A]}
        worksState={overrides.worksState ?? 'ready'}
        worksSort={overrides.worksSort ?? DEFAULT_WORK_SORT}
        worksPage={1}
        worksTotal={overrides.worksTotal ?? 11}
        worksSummary={overrides.worksSummary !== undefined ? overrides.worksSummary : SUMMARY}
        worksBusy={false}
        batchBusy={false}
        onSortChange={onSortChange}
        onPageChange={onPageChange}
        onRetryWorks={vi.fn()}
        onOpenWork={onOpenWork}
      />,
    )
    return { onSortChange, onOpenWork, onPageChange, view }
  }

  it('KPI 四卡取 summary 值渲染，表格行渲染标题 / 类型徽标 / 计数', () => {
    renderWorksPanel()
    expect(screen.getByText(en['works.kpi.worksTotal'])).not.toBeNull()
    expect(screen.getByText('42')).not.toBeNull()
    expect(screen.getByText('56.8K')).not.toBeNull()
    expect(screen.getByText('4.25%')).not.toBeNull()
    expect(screen.getByText('标题一')).not.toBeNull()
    expect(screen.getByText(en['col.type.video'])).not.toBeNull()
    expect(screen.getByText('1,234')).not.toBeNull()
    expect(screen.getByText('8.1%')).not.toBeNull()
  })

  it('KPI 计数在英文界面走 locale compact 单位（万不泄漏到 en）', () => {
    renderWorksPanel({ worksSummary: { ...SUMMARY, work_count: 56000 } })
    expect(screen.getByText('56K')).not.toBeNull()
  })

  it('点击数值表头发起服务端排序回调（default → desc）', () => {
    const { onSortChange } = renderWorksPanel()
    fireEvent.click(screen.getByRole('button', { name: `${en['col.imp']}: ${en['sort.default']}` }))
    expect(onSortChange).toHaveBeenCalledWith({ key: 'imp_count', direction: 'desc' })
  })

  it('排序三态循环后半程：同列 desc → asc → 回默认', () => {
    const descState: WorkSortState = { key: 'imp_count', direction: 'desc' }
    const { onSortChange: onFromDesc } = renderWorksPanel({ worksSort: descState })
    fireEvent.click(screen.getByRole('button', { name: `${en['col.imp']}: ${en['sort.desc']}` }))
    expect(onFromDesc).toHaveBeenCalledWith({ key: 'imp_count', direction: 'asc' })
    const { onSortChange: onFromAsc } = renderWorksPanel({ worksSort: { key: 'imp_count', direction: 'asc' } })
    fireEvent.click(screen.getByRole('button', { name: `${en['col.imp']}: ${en['sort.asc']}` }))
    expect(onFromAsc).toHaveBeenCalledWith(DEFAULT_WORK_SORT)
  })

  it('行单击打开详情回调（携带账号与行数据）；分页器存在', () => {
    const { onOpenWork, onPageChange } = renderWorksPanel()
    fireEvent.click(screen.getByText('标题一'))
    expect(onOpenWork).toHaveBeenCalledWith('acc-1', ROW_A)
    // total 11 / 页大小 10 → 第 2 页可达（kit Pager，无 Provider 时 zh 默认文案）。
    fireEvent.click(screen.getByRole('button', { name: '下一页' }))
    expect(onPageChange).toHaveBeenCalledWith(2)
  })

  it('无账号引导与空列表分别呈现（不造数据）', () => {
    renderWorksPanel({ accountId: '', works: [], worksTotal: 0, worksSummary: null })
    expect(screen.getByText(en['works.noAccount'])).not.toBeNull()
  })

  it('有账号但无作品时空列表文案', () => {
    renderWorksPanel({ works: [], worksTotal: 0, worksSummary: null })
    expect(screen.getByText(en['works.empty'])).not.toBeNull()
  })

  it('缺失恒显示「—」并带缺口 tooltip 数据（不造 0）', () => {
    renderWorksPanel({ works: [{ ...ROW_A, imp_count: null, data_gap: { imp_count: { reason: 'not_exposed' } } }] })
    expect(screen.getByText('—')).not.toBeNull()
  })

  it('表头采集按钮词条「采集本账号全部」与「最近采集时间：」文本（对齐视频号）', async () => {
    apiMock.hostAction.mockImplementation(async (action: string) => {
      if (action === 'browser.status') return { status: 'ready', chromeAvailable: true, driverAvailable: true, platform: 'linux' }
      if (action === 'accounts.list') return { status: 'ready', accounts: [ACCOUNT] }
      if (action === 'collect.running') return { status: 'ready', runningAccountIds: [], batchRunning: false }
      // 挂载恢复查询（带 accountId）：无运行中 run。
      if (action === 'collect.status') return { status: 'ready', collect: null }
      throw new Error(`unexpected action ${action}`)
    })
    await mountMachine()
    renderWorksPanel()
    const collectButton = screen.getByRole('button', { name: en['works.collect'] }) as HTMLButtonElement
    expect(collectButton.disabled).toBe(false)
    expect(screen.queryByRole('button', { name: en['works.collecting'] })).toBeNull()
    // 账号行的 lastCollectedAt（UTC+8 展示）驱动「最近采集时间：」文本。
    expect(screen.getByText(en['works.latestCollectedAt'].replace('{time}', '2026-11-20 18:00'))).not.toBeNull()
    // 无采集运行：状态区不渲染。
    expect(screen.queryByRole('button', { name: en['works.cancel'] })).toBeNull()
    expect(screen.queryByText(en['works.collectSummary.completed'].replace('{works}', '7'))).toBeNull()
  })

  it('运行中且本账号在采：按钮呈「采集中…」禁用 + aria-busy，状态行出现「取消采集」按钮与进度文案', async () => {
    const machine = getAccountsMachine()
    apiMock.hostAction.mockImplementation(async (action: string, args?: Record<string, unknown>) => {
      if (action === 'browser.status') return { status: 'ready', chromeAvailable: true, driverAvailable: true, platform: 'linux' }
      if (action === 'accounts.list') return { status: 'ready', accounts: [ACCOUNT] }
      if (action === 'collect.start') {
        return { status: 'started', collectId: 'col-w1', collect: { collectId: 'col-w1', accountId: args?.accountId, collectStatus: 'running', pagesDone: 2, notesTotal: 5, truncated: false, error: null } }
      }
      if (action === 'collect.cancel') {
        return { status: 'ready', collect: { collectId: 'col-w1', accountId: 'acc-1', collectStatus: 'cancelled', pagesDone: 0, notesTotal: 0, truncated: false, error: 'collect_cancelled' } }
      }
      if (action === 'collect.running') return { status: 'ready', runningAccountIds: [], batchRunning: false }
      if (action === 'collect.status') return { status: 'ready', collect: null }
      throw new Error(`unexpected action ${action}`)
    })
    await mountMachine()
    renderWorksPanel()
    await act(async () => { await machine.startCollectFlow('acc-1') })
    const collecting = screen.getByRole('button', { name: en['works.collecting'] }) as HTMLButtonElement
    expect(collecting.disabled).toBe(true)
    expect(collecting.getAttribute('aria-busy')).toBe('true')
    // 取消入口在状态行（ghost sm），按钮本身不再变「取消」。
    expect(screen.getByRole('button', { name: en['works.cancel'] })).not.toBeNull()
    expect(screen.getByText('Collecting… (2 pages / 5 notes)')).not.toBeNull()
  })

  it('终态提示行：completed / partial / failed 各自文案 + 入库作品数；详情中途停止另起一行', async () => {
    const machine = getAccountsMachine()
    const RESULT = { runStatus: 'succeeded', succeededWorkCount: 7, ingest: { succeededWorkIds: ['w1'], failedWorkIds: [] }, dailyAccepted: null }
    /** 当次采集的终态投影（用例内逐段切换）。 */
    let terminal: Record<string, unknown> = { collectStatus: 'completed', result: RESULT }
    apiMock.hostAction.mockImplementation(async (action: string) => {
      if (action === 'browser.status') return { status: 'ready', chromeAvailable: true, driverAvailable: true, platform: 'linux' }
      if (action === 'accounts.list') return { status: 'ready', accounts: [ACCOUNT] }
      if (action === 'collect.start') {
        return { status: 'started', collectId: 'col-w2', collect: { collectId: 'col-w2', accountId: 'acc-1', pagesDone: 2, notesTotal: 5, truncated: false, error: null, ...terminal } }
      }
      if (action === 'collect.cancel') {
        return { status: 'ready', collect: { collectId: 'col-w2', accountId: 'acc-1', collectStatus: 'cancelled', pagesDone: 0, notesTotal: 0, truncated: false, error: 'collect_cancelled' } }
      }
      if (action === 'collect.running') return { status: 'ready', runningAccountIds: [], batchRunning: false }
      if (action === 'collect.status') return { status: 'ready', collect: null }
      throw new Error(`unexpected action ${action}`)
    })
    await mountMachine()
    renderWorksPanel()
    await act(async () => { await clearRunningCollect(machine) })
    await act(async () => { await machine.startCollectFlow('acc-1') })
    expect(screen.getByText(en['works.collectSummary.completed'].replace('{works}', '7'))).not.toBeNull()
    expect(screen.queryByRole('button', { name: en['works.cancel'] })).toBeNull()

    // partial + 验证码中途停止：摘要行 + 停止提示行（缺口 2 篇详情）。
    terminal = { collectStatus: 'partial', detailDone: 3, detailTotal: 5, detailStopReason: 'CAPTCHA_DETECTED', result: RESULT }
    await act(async () => { await machine.startCollectFlow('acc-1') })
    expect(screen.getByText(en['works.collectSummary.partial'].replace('{works}', '7'))).not.toBeNull()
    expect(screen.getByText(en['accounts.detailStoppedCaptcha'].replace('{count}', '2'))).not.toBeNull()

    // failed：失败文案（无入库作品数）。
    terminal = { collectStatus: 'failed' }
    await act(async () => { await machine.startCollectFlow('acc-1') })
    expect(screen.getByText(en['works.collectSummary.failed'])).not.toBeNull()
  })

  it('cancelled 终态不显示终态提示行（cancelled 未入库无作品数可报）', async () => {
    const machine = getAccountsMachine()
    apiMock.hostAction.mockImplementation(async (action: string) => {
      if (action === 'browser.status') return { status: 'ready', chromeAvailable: true, driverAvailable: true, platform: 'linux' }
      if (action === 'accounts.list') return { status: 'ready', accounts: [ACCOUNT] }
      if (action === 'collect.start') {
        return { status: 'started', collectId: 'col-w4', collect: { collectId: 'col-w4', accountId: 'acc-1', collectStatus: 'cancelled', pagesDone: 1, notesTotal: 2, truncated: false, error: null } }
      }
      if (action === 'collect.running') return { status: 'ready', runningAccountIds: [], batchRunning: false }
      if (action === 'collect.status') return { status: 'ready', collect: null }
      throw new Error(`unexpected action ${action}`)
    })
    await mountMachine()
    renderWorksPanel()
    await act(async () => { await machine.startCollectFlow('acc-1') })
    expect(screen.queryByText(/works ingested/u)).toBeNull()
    expect(screen.queryByText(en['works.collectSummary.failed'])).toBeNull()
    // 按钮回「采集本账号全部」。
    expect(screen.getByRole('button', { name: en['works.collect'] })).not.toBeNull()
  })

  it('非本账号终态不串显：acc-2 采集完成后 acc-1 面板无提示行，acc-2 面板显示自己的入库数', async () => {
    const machine = getAccountsMachine()
    const RESULT_B = { runStatus: 'succeeded', succeededWorkCount: 9, ingest: { succeededWorkIds: ['b1'], failedWorkIds: [] }, dailyAccepted: null }
    apiMock.hostAction.mockImplementation(async (action: string, args?: Record<string, unknown>) => {
      if (action === 'browser.status') return { status: 'ready', chromeAvailable: true, driverAvailable: true, platform: 'linux' }
      if (action === 'accounts.list') return { status: 'ready', accounts: [ACCOUNT] }
      if (action === 'collect.start') {
        return { status: 'started', collectId: 'col-b', collect: { collectId: 'col-b', accountId: args?.accountId, collectStatus: 'completed', pagesDone: 2, notesTotal: 4, truncated: false, error: null, result: RESULT_B } }
      }
      if (action === 'collect.running') return { status: 'ready', runningAccountIds: [], batchRunning: false }
      if (action === 'collect.status') return { status: 'ready', collect: null }
      throw new Error(`unexpected action ${action}`)
    })
    await mountMachine()
    await act(async () => { await clearRunningCollect(machine) })
    const { view } = renderWorksPanel()
    await act(async () => { await machine.startCollectFlow('acc-2') })
    // acc-1 面板：不显示 acc-2 的终态；按钮回「采集本账号全部」。
    expect(screen.queryByText(en['works.collectSummary.completed'].replace('{works}', '9'))).toBeNull()
    expect(screen.getByRole('button', { name: en['works.collect'] })).not.toBeNull()
    view.unmount()
    // acc-2 面板：显示自己的终态（证明终态存在，acc-1 只是不串显）。
    renderWorksPanel({ accountId: 'acc-2' })
    expect(screen.getByText(en['works.collectSummary.completed'].replace('{works}', '9'))).not.toBeNull()
  })

  it('其它账号采集中：本账号的「采集本账号全部」禁用（跨账号并发由该条件拦截）', async () => {
    const machine = getAccountsMachine()
    apiMock.hostAction.mockImplementation(async (action: string, args?: Record<string, unknown>) => {
      if (action === 'browser.status') return { status: 'ready', chromeAvailable: true, driverAvailable: true, platform: 'linux' }
      if (action === 'accounts.list') return { status: 'ready', accounts: [ACCOUNT] }
      if (action === 'collect.start') {
        return { status: 'started', collectId: 'col-w5', collect: { collectId: 'col-w5', accountId: args?.accountId, collectStatus: 'running', pagesDone: 0, notesTotal: 0, truncated: false, error: null } }
      }
      if (action === 'collect.cancel') {
        return { status: 'ready', collect: { collectId: 'col-w5', accountId: 'acc-1', collectStatus: 'cancelled', pagesDone: 0, notesTotal: 0, truncated: false, error: 'collect_cancelled' } }
      }
      if (action === 'collect.running') return { status: 'ready', runningAccountIds: [], batchRunning: false }
      if (action === 'collect.status') return { status: 'ready', collect: null }
      throw new Error(`unexpected action ${action}`)
    })
    await mountMachine()
    await act(async () => { await clearRunningCollect(machine) })
    await act(async () => { await machine.startCollectFlow('acc-1') })
    const { view } = renderWorksPanel({ accountId: 'acc-2' })
    const collect = screen.getByRole('button', { name: en['works.collect'] }) as HTMLButtonElement
    expect(collect.disabled).toBe(true)
    // acc-2 面板自身不在采：无取消按钮与进度文案。
    expect(screen.queryByRole('button', { name: en['works.cancel'] })).toBeNull()
    view.unmount()
    await act(async () => { await clearRunningCollect(machine) })
  })

  it('详情阶段进行中：状态行显示详情进度文案（done/total），不再显示页数进度', async () => {
    const machine = getAccountsMachine()
    apiMock.hostAction.mockImplementation(async (action: string, args?: Record<string, unknown>) => {
      if (action === 'browser.status') return { status: 'ready', chromeAvailable: true, driverAvailable: true, platform: 'linux' }
      if (action === 'accounts.list') return { status: 'ready', accounts: [ACCOUNT] }
      if (action === 'collect.start') {
        return { status: 'started', collectId: 'col-w6', collect: { collectId: 'col-w6', accountId: args?.accountId, collectStatus: 'running', pagesDone: 3, notesTotal: 5, detailDone: 2, detailTotal: 5, truncated: false, error: null } }
      }
      if (action === 'collect.cancel') {
        return { status: 'ready', collect: { collectId: 'col-w6', accountId: 'acc-1', collectStatus: 'cancelled', pagesDone: 0, notesTotal: 0, truncated: false, error: 'collect_cancelled' } }
      }
      if (action === 'collect.running') return { status: 'ready', runningAccountIds: [], batchRunning: false }
      if (action === 'collect.status') return { status: 'ready', collect: null }
      throw new Error(`unexpected action ${action}`)
    })
    await mountMachine()
    await act(async () => { await clearRunningCollect(machine) })
    renderWorksPanel()
    await act(async () => { await machine.startCollectFlow('acc-1') })
    expect(screen.getByText(en['accounts.collectingDetail'].replace('{done}', '2').replace('{total}', '5'))).not.toBeNull()
    expect(screen.queryByText(/pages \/ notes/u)).toBeNull()
    expect(screen.getByRole('button', { name: en['works.collecting'] })).not.toBeNull()
    await act(async () => { await clearRunningCollect(machine) })
  })
})

describe('WorkDetailModal（作品详情弹层，1201 单 B 重做）', () => {
  beforeEach(() => {
    // kit LineTrendChart 的宽度测量在 jsdom 无 ResizeObserver，注入空实现。
    vi.stubGlobal('ResizeObserver', class { observe(): void {} unobserve(): void {} disconnect(): void {} })
  })

  const AUDIENCE: XhsWorkAudience = {
    viewSource: [
      {
        sourceType: 1, title: '首页推荐', valuePct: 95.9, color: '#FF2442',
        info: { impCount: 73159, viewCount: 16082, likeCount: 492, collectCount: 48, commentCount: 26, interactionCount: 566 },
      },
      { sourceType: 99, title: '其他来源', valuePct: 2.7, color: null, info: null },
    ],
    gender: [{ key: '女性', label: '女性', share: 97 }, { key: '男性', label: '男性', share: 3 }],
    age: [{ key: '25-34', label: '25-34', share: 56 }, { key: '18-24', label: '18-24', share: 25 }],
    city: [{ key: '海外', label: '海外', share: 16 }, { key: '上海', label: '上海', share: 8 }],
    interest: [{ key: '娱乐', label: '娱乐', share: 18 }, { key: '生活记录', label: '生活记录', share: 15 }],
    sourceUpdatedAt: '2026-11-16T00:00:00+08:00',
  }

  const DETAIL_READY: XhsWorkDetailFresh = {
    kpi: {
      impCount: 89972, viewCount: 19465, likeCount: 589, commentCount: 28, collectCount: 56,
      shareCount: 24, riseFansCount: 3, interactionCount: 697, viewTimeAvgS: 32,
      coverClickRatePct: 22.6, fullViewRatePct: 0,
    },
    fans: null,
    audience: AUDIENCE,
    capturedAt: '2026-12-01T22:50:21+08:00',
  }

  const VIEW_TREND: XhsWorkViewTrendPoint[] = [
    { day: '2026-11-09', viewCount: 410 }, { day: '2026-11-10', viewCount: 279 },
    { day: '2026-11-11', viewCount: 240 }, { day: '2026-11-12', viewCount: 162 },
    { day: '2026-11-13', viewCount: 153 }, { day: '2026-11-14', viewCount: 122 },
    { day: '2026-11-15', viewCount: 150 },
  ]

  interface ModalOverrides {
    detail?: XhsWorkDetailFresh | null
    detailState?: 'loading' | 'ready' | 'error'
    viewTrend?: XhsWorkViewTrendPoint[]
    viewTrendState?: 'loading' | 'ready' | 'error'
    onRetryDetail?: () => void
    onRetryViewTrend?: () => void
  }

  function renderModal(overrides: ModalOverrides = {}): void {
    render(
      <WorkDetailModal
        t={t}
        localeTag='en'
        target={{ accountId: 'acc-1', row: ROW_A }}
        detail={overrides.detail !== undefined ? overrides.detail : DETAIL_READY}
        detailState={overrides.detailState ?? 'ready'}
        viewTrend={overrides.viewTrend !== undefined ? overrides.viewTrend : VIEW_TREND}
        viewTrendState={overrides.viewTrendState ?? 'ready'}
        onRetryDetail={overrides.onRetryDetail ?? vi.fn()}
        onRetryViewTrend={overrides.onRetryViewTrend ?? vi.fn()}
        onClose={vi.fn()}
      />,
    )
  }

  it('核心数据 8 卡（计数类）；比率 / 时长 3 项挪到观看来源右侧', () => {
    renderModal()
    const core = within(screen.getByRole('region', { name: en['detail.section.core'] }))
    const sources = within(screen.getByRole('region', { name: en['detail.section.sources'] }))
    // 核心数据只留 8 个计数指标。
    for (const key of ['col.imp', 'col.view', 'col.like', 'col.comment', 'col.collect', 'col.share', 'col.fansGain', 'detail.kpi.interaction'] as const) {
      expect(core.getByText(en[key])).not.toBeNull()
    }
    // 比率 / 时长 3 项从核心数据挪到观看来源分区，每项标签全页只出现一次。
    for (const key of ['kpi.avgViewTime', 'col.coverClick', 'kpi.videoFullView'] as const) {
      expect(core.queryByText(en[key])).toBeNull()
      expect(sources.getByText(en[key])).not.toBeNull()
      expect(screen.getAllByText(en[key])).toHaveLength(1)
    }
    // 格式化值：千分位直排（589 < 1 万）、秒单位（en 's'）、两位百分比、0 不当缺失。
    expect(core.getByText('589')).not.toBeNull()
    expect(sources.getByText('32s')).not.toBeNull()
    expect(sources.getByText('22.6%')).not.toBeNull()
    expect(sources.getByText('0%')).not.toBeNull()
    // 头部乐观基准 + 详情采集时间行。
    expect(screen.getByText('标题一')).not.toBeNull()
    expect(screen.getByText(en['detail.capturedAt'].replace('{time}', '2026-12-01 22:50'))).not.toBeNull()
  })

  it('kpi 有、来源缺块 → 来源分区左侧显示空态文案，右侧 3 项指标照常', () => {
    renderModal({ detail: { kpi: DETAIL_READY.kpi, fans: null, audience: null, capturedAt: null } })
    const sources = within(screen.getByRole('region', { name: en['detail.section.sources'] }))
    expect(sources.getByText(en['detail.emptyDetail'])).not.toBeNull()
    expect(sources.getByText('32s')).not.toBeNull()
    expect(sources.getByText('22.6%')).not.toBeNull()
    expect(sources.getByText('0%')).not.toBeNull()
    // 没有来源份额时不渲染无份额圆环。
    expect(sources.queryByRole('img')).toBeNull()
  })

  it('kpi 缺块、来源有数据 → 圆环照常，右侧 3 项指标各显示缺失占位', () => {
    renderModal({ detail: { kpi: null, fans: null, audience: AUDIENCE, capturedAt: null } })
    const sources = within(screen.getByRole('region', { name: en['detail.section.sources'] }))
    expect(sources.getByRole('img', { name: t('detail.source.aria', { title: en['detail.section.sources'], share: '99%' }) })).not.toBeNull()
    expect(sources.getAllByText('—')).toHaveLength(3)
  })

  it('观看趋势 7 点：单系列曲线渲染，无趋势空态与单点提示，不再有指标切换器', () => {
    renderModal()
    expect(screen.getByText(en['detail.section.viewTrend'])).not.toBeNull()
    expect(screen.queryByText(en['detail.emptyViewTrend'])).toBeNull()
    expect(screen.queryByText(en['trend.singleHint'])).toBeNull()
    // 无 SegmentedControl（旧「趋势指标」切换器已随词条一起删除）。
    expect(screen.queryByRole('radiogroup')).toBeNull()
  })

  it('观看来源：圆环图例只显示名称 + 百分比，不再渲染分来源明细行', () => {
    renderModal()
    expect(screen.getByText(en['detail.section.sources'])).not.toBeNull()
    // 图例：95.9 / 2.7 取整为 96% / 3%；汇总 aria 98.6 → 99%。
    expect(screen.getByText('首页推荐 96%')).not.toBeNull()
    expect(screen.getByText('其他来源 3%')).not.toBeNull()
    expect(screen.getByRole('img', { name: t('detail.source.aria', { title: en['detail.section.sources'], share: '99%' }) })).not.toBeNull()
    // 明细行已删：info 六项计数与列名不再出现（互动数标签只剩 KPI 卡一处）。
    expect(screen.queryByText('73.2K')).toBeNull()
    expect(screen.queryByText('16.1K')).toBeNull()
    expect(screen.queryByText('492')).toBeNull()
    expect(screen.queryByText('95.9%')).toBeNull()
    expect(screen.getAllByText(en['detail.kpi.interaction'])).toHaveLength(1)
  })

  it('观众画像：四维卡渲染（与总览下钻同源 PortraitCards），图例 / 柱顶 / 条尾只显示百分比', () => {
    renderModal()
    expect(screen.getByText(en['detail.section.audience'])).not.toBeNull()
    expect(screen.getByText(en['portrait.gender'])).not.toBeNull()
    expect(screen.getByText(en['portrait.age'])).not.toBeNull()
    expect(screen.getByText(en['portrait.city'])).not.toBeNull()
    expect(screen.getByText(en['portrait.interest'])).not.toBeNull()
    expect(screen.queryByText(en['portrait.dimMissing'])).toBeNull()
    // 性别环图例（97 + 3 = 100 合计）与年龄柱顶百分比（柱下无个数）。
    expect(screen.getByText('女性 97%')).not.toBeNull()
    expect(screen.getByText('男性 3%')).not.toBeNull()
    expect(screen.getByRole('img', { name: t('portrait.aria', { title: en['portrait.gender'], share: '100%' }) })).not.toBeNull()
    expect(screen.getByText('56%')).not.toBeNull()
    expect(screen.getByLabelText(t('portrait.sliceAria', { name: '25-34', share: '56%' }))).not.toBeNull()
    // 城市横条行尾百分比（不再显示人数）。
    expect(screen.getByLabelText(t('portrait.sliceAria', { name: '海外', share: '16%' }))).not.toBeNull()
    // 城市 / 兴趣两卡都有 Top 截断说明（夹具各 2 项全量）。
    expect(screen.getAllByText(en['portrait.topNote'].replace('{top}', '2').replace('{total}', '2'))).toHaveLength(2)
  })

  it('空态：kpi 与 audience 均 null → 核心 / 来源 / 画像三分区显示「尚未采集」', () => {
    renderModal({ detail: { kpi: null, fans: null, audience: null, capturedAt: null } })
    expect(screen.getAllByText(en['detail.emptyDetail'])).toHaveLength(3)
    expect(screen.getByText(en['detail.section.core'])).not.toBeNull()
  })

  it('空态：capturedAt null 时头部不显示详情采集行', () => {
    renderModal({ detail: { ...DETAIL_READY, capturedAt: null } })
    expect(screen.queryByText(/Details captured/u)).toBeNull()
  })

  it('空态：points 空 → 趋势分区「暂无按天数据」', () => {
    renderModal({ viewTrend: [] })
    expect(screen.getByText(en['detail.emptyViewTrend'])).not.toBeNull()
  })

  it('空态：viewSource 空数组 → 来源分区空态（画像仍渲染）', () => {
    renderModal({ detail: { ...DETAIL_READY, audience: { ...AUDIENCE, viewSource: [] } } })
    expect(screen.getByText(en['detail.emptyViewSource'])).not.toBeNull()
    expect(screen.getByText(en['portrait.gender'])).not.toBeNull()
  })

  it('空态：viewSource 行的 valuePct 全缺失 → 来源分区空态（不渲染无份额圆环）', () => {
    renderModal({
      detail: {
        ...DETAIL_READY,
        audience: { ...AUDIENCE, viewSource: [{ ...AUDIENCE.viewSource[0]!, valuePct: null, color: null }] },
      },
    })
    expect(screen.getByText(en['detail.emptyViewSource'])).not.toBeNull()
  })

  it('空态：单个画像维度 null → 该卡显示维度缺失，其余维度照常渲染', () => {
    renderModal({ detail: { ...DETAIL_READY, audience: { ...AUDIENCE, age: null } } })
    expect(screen.getAllByText(en['portrait.dimMissing'])).toHaveLength(1)
    expect(screen.getByText(en['portrait.age'])).not.toBeNull()
    expect(screen.getByText(en['portrait.gender'])).not.toBeNull()
  })

  it('失败 + 重试：work.detail 失败 → 三个分区各自重试入口，行数据头部乐观保留', () => {
    const onRetryDetail = vi.fn()
    const onRetryViewTrend = vi.fn()
    renderModal({ detail: null, detailState: 'error', onRetryDetail, onRetryViewTrend })
    expect(screen.getByText('标题一')).not.toBeNull()
    // 核心数据 / 来源 / 画像三分区重试（趋势独立 ready 无重试）。
    expect(screen.getAllByRole('button', { name: '重试' })).toHaveLength(3)
    fireEvent.click(screen.getAllByRole('button', { name: '重试' })[0]!)
    expect(onRetryDetail).toHaveBeenCalledTimes(1)
    expect(onRetryViewTrend).not.toHaveBeenCalled()
    expect(screen.queryByText('589')).toBeNull()
  })

  it('失败 + 重试：work.viewTrend 失败 → 仅趋势分区重试，其余分区不受影响', () => {
    const onRetryViewTrend = vi.fn()
    renderModal({ viewTrendState: 'error', onRetryViewTrend })
    expect(screen.getByText('589')).not.toBeNull()
    expect(screen.getAllByRole('button', { name: '重试' })).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(onRetryViewTrend).toHaveBeenCalledTimes(1)
  })

  it('加载中：分区骨架（无 KPI 值、无重试按钮），行数据头部乐观呈现', () => {
    renderModal({ detailState: 'loading' })
    expect(screen.getByText('标题一')).not.toBeNull()
    expect(screen.queryByText('589')).toBeNull()
    expect(screen.queryByRole('button', { name: '重试' })).toBeNull()
  })
})

describe('WorkbenchPage 五 tab 导航与详情取数（xhs-work-list §2.7；1201 单 B）', () => {
  function mockHost(): void {
    apiMock.hostAction.mockImplementation(async (action: string) => {
      if (action === 'browser.status') return { status: 'ready', chromeAvailable: true, driverAvailable: true, platform: 'linux' }
      if (action === 'accounts.list') return { status: 'ready', accounts: [ACCOUNT] }
      if (action === 'works.list') {
        return { status: 'ready', accountId: 'acc-1', works: [ROW_A], total: 1, limit: 10, offset: 0, summary: SUMMARY }
      }
      if (action === 'work.detail') {
        return { status: 'ready', data: { kpi: { impCount: 1234, viewCount: 1000 }, fans: null, audience: null, capturedAt: '2026-12-01T10:00:00.000Z' } }
      }
      if (action === 'work.viewTrend') return { status: 'ready', data: { points: [{ day: '2026-11-27', viewCount: 10 }] } }
      throw new Error(`unexpected action ${action}`)
    })
  }

  it('五个 tab 顺序冻结（账号作品 / 账号总览 / 爆款仿写 / 车衣爆款看板 / 报表），默认选中账号作品', () => {
    mockHost()
    render(<WorkbenchPage t={t} locale={locale} stores={stores} />)
    const navTabs = screen.getAllByRole('tab').filter(tab => tab.closest('[role="tablist"]')?.getAttribute('aria-label') === en.panel)
    expect(navTabs.map(tab => tab.textContent)).toEqual([
      en['tab.works'], en['tab.overview'], en['tab.rewrite'], en['tab.hotboard'], en['tab.report'],
    ])
    expect(navTabs[0]?.getAttribute('aria-selected')).toBe('true')
  })

  it('默认账号作品页：左栏账号管理可达，右侧作品表格渲染所选账号数据', async () => {
    mockHost()
    render(<WorkbenchPage t={t} locale={locale} stores={stores} />)
    await waitFor(() => expect(screen.getByRole('button', { name: en['accounts.add'] })).not.toBeNull())
    await waitFor(() => expect(screen.getByText('标题一')).not.toBeNull())
  })

  it('打开详情只发 work.detail 与 work.viewTrend（days: 7），不再请求 work.get / work.trend', async () => {
    mockHost()
    render(<WorkbenchPage t={t} locale={locale} stores={stores} />)
    await waitFor(() => expect(screen.getByText('标题一')).not.toBeNull())
    fireEvent.click(screen.getByText('标题一'))
    const calls = apiMock.hostAction.mock.calls.map(call => call[0])
    expect(calls).toContain('work.detail')
    expect(calls).toContain('work.viewTrend')
    expect(calls).not.toContain('work.get')
    expect(calls).not.toContain('work.trend')
    const trendCall = apiMock.hostAction.mock.calls.find(call => call[0] === 'work.viewTrend')
    expect(trendCall?.[1]).toEqual({ accountId: 'acc-1', workId: 'w1', days: 7 })
  })

  it('并行取数的到达顺序不影响详情：趋势先返回、详情后返回时弹层内仍渲染 KPI（序号守卫按请求族独立）', async () => {
    apiMock.hostAction.mockImplementation(async (action: string) => {
      if (action === 'browser.status') return { status: 'ready', chromeAvailable: true, driverAvailable: true, platform: 'linux' }
      if (action === 'accounts.list') return { status: 'ready', accounts: [ACCOUNT] }
      if (action === 'works.list') {
        return { status: 'ready', accountId: 'acc-1', works: [ROW_A], total: 1, limit: 10, offset: 0, summary: SUMMARY }
      }
      if (action === 'work.detail') {
        // 真实网络里 work.detail 比 work.viewTrend 慢：推迟一个宏任务再回。
        await new Promise(resolve => setTimeout(resolve, 0))
        return { status: 'ready', data: { kpi: { impCount: 1234, viewCount: 1000, interactionCount: 777 }, fans: null, audience: null, capturedAt: '2026-12-01T10:00:00.000Z' } }
      }
      if (action === 'work.viewTrend') return { status: 'ready', data: { points: [{ day: '2026-11-27', viewCount: 10 }] } }
      throw new Error(`unexpected action ${action}`)
    })
    render(<WorkbenchPage t={t} locale={locale} stores={stores} />)
    await waitFor(() => expect(screen.getByText('标题一')).not.toBeNull())
    fireEvent.click(screen.getByText('标题一'))
    const dialog = await screen.findByRole('dialog')
    // 777 只出现在弹层的「互动数」卡（行数据与表格里没有这个值）。
    await waitFor(() => expect(within(dialog).getByText('777')).not.toBeNull())
    expect(within(dialog).getByText('1,234')).not.toBeNull()
  })

  it('跨目标迟到响应：打开 A → 关闭 → 打开 B 后，A 的 work.detail / work.viewTrend 迟到返回被丢弃，弹层仍是 B 的数据', async () => {
    const ROW_B: XhsWorkRow = { ...ROW_A, work_id: 'w2', title: '标题二', url: 'https://www.xiaohongshu.com/explore/w2' }
    let resolveDetailA: (value: unknown) => void = () => undefined
    let resolveTrendA: (value: unknown) => void = () => undefined
    // A 的两族请求挂起，直到 B 的数据渲染后才返回。
    const detailA = new Promise<unknown>(resolve => { resolveDetailA = resolve })
    const trendA = new Promise<unknown>(resolve => { resolveTrendA = resolve })
    apiMock.hostAction.mockImplementation(async (action: string, args: { workId?: string } = {}) => {
      if (action === 'browser.status') return { status: 'ready', chromeAvailable: true, driverAvailable: true, platform: 'linux' }
      if (action === 'accounts.list') return { status: 'ready', accounts: [ACCOUNT] }
      if (action === 'works.list') {
        return { status: 'ready', accountId: 'acc-1', works: [ROW_A, ROW_B], total: 2, limit: 10, offset: 0, summary: SUMMARY }
      }
      if (action === 'work.detail') {
        if (args.workId === 'w1') return detailA
        // 888 只出现在 B 的「互动数」卡。
        return { status: 'ready', data: { kpi: { impCount: 1234, viewCount: 1000, interactionCount: 888 }, fans: null, audience: null, capturedAt: '2026-12-01T10:00:00.000Z' } }
      }
      if (action === 'work.viewTrend') {
        if (args.workId === 'w1') return trendA
        return { status: 'ready', data: { points: [{ day: '2026-11-27', viewCount: 22 }] } }
      }
      throw new Error(`unexpected action ${action}`)
    })
    // kit LineTrendChart 的宽度测量在 jsdom 无 ResizeObserver，注入空实现。
    vi.stubGlobal('ResizeObserver', class { observe(): void {} unobserve(): void {} disconnect(): void {} })
    render(<WorkbenchPage t={t} locale={locale} stores={stores} />)
    await waitFor(() => expect(screen.getByText('标题一')).not.toBeNull())
    fireEvent.click(screen.getByText('标题一'))
    const dialogA = await screen.findByRole('dialog')
    fireEvent.click(within(dialogA).getByRole('button', { name: en['detail.close'] }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    fireEvent.click(screen.getByText('标题二'))
    const dialogB = await screen.findByRole('dialog')
    await waitFor(() => expect(within(dialogB).getByText('888')).not.toBeNull())
    await waitFor(() => expect(
      within(dialogB).getByRole('button', { name: `2026-11-27 ${en['col.view']} 22` }),
    ).not.toBeNull())
    await act(async () => {
      resolveDetailA({ status: 'ready', data: { kpi: { interactionCount: 777 }, fans: null, audience: null, capturedAt: null } })
      resolveTrendA({ status: 'ready', data: { points: [{ day: '2026-11-26', viewCount: 11 }] } })
    })
    expect(within(dialogB).queryByText('777')).toBeNull()
    expect(within(dialogB).getByText('888')).not.toBeNull()
    expect(screen.queryByRole('button', { name: `2026-11-26 ${en['col.view']} 11` })).toBeNull()
  })

  it('报表 tab 已启用：点击切换选中，五 tab 均无置灰提示（总览/报表两占位已接入解禁）', () => {
    mockHost()
    render(<WorkbenchPage t={t} locale={locale} stores={stores} />)
    const reportTab = screen.getByRole('tab', { name: en['tab.report'] })
    expect(reportTab.getAttribute('aria-selected')).toBe('false')
    fireEvent.click(reportTab)
    expect(reportTab.getAttribute('aria-selected')).toBe('true')
    // 五 tab 全部可用：任何 tab 的 label 内都没有置灰提示（span[title]）。
    expect(reportTab.querySelector('span[title]')).toBeNull()
    expect(screen.getByRole('tab', { name: en['tab.overview'] }).querySelector('span[title]')).toBeNull()
  })
})
