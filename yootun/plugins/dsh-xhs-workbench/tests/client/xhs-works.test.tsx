/**
 * 账号作品页 client 测试（jsdom；xhs-work-list §2.6/§2.7 行为锁定）：
 * WorksPanel 的 KPI / 表格渲染、服务端排序回调、空态与缺失占位；WorkDetailModal
 * 的趋势 0 / 1 / 多点投影；WorkbenchPage 的五 tab 导航、默认账号作品与禁用占位。
 */
// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WorksPanel } from '../../src/client/WorksPanel.tsx'
import { WorkDetailModal } from '../../src/client/WorkDetailModal.tsx'
import { WorkbenchPage } from '../../src/client/WorkbenchPage.tsx'
import { DEFAULT_WORK_SORT, type WorkSortState } from '../../src/client/format.ts'
import { en, type XhsLocaleKey } from '../../src/client/locales.ts'
import type { XhsSnapshotRow, XhsWorkRow, XhsWorksSummary } from '../../src/client/schema.ts'

const apiMock = vi.hoisted(() => ({
  hostAction: vi.fn(),
  startUploadSession: vi.fn(),
  sendUploadBytes: vi.fn(),
  pollUploadStatus: vi.fn(),
}))
vi.mock('../../src/client/api.ts', () => apiMock)

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

beforeEach(() => {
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

/** 快照行夹具（day 与 captured_at 同日，日收盘投影直接可用）。 */
function snap(day: string, imp: number | null): XhsSnapshotRow {
  return {
    account_id: 'acc-1', work_id: 'w1', day, run_id: 'r1', captured_at: `${day}T12:00:00.000Z`,
    imp_count: imp, view_count: imp === null ? null : imp * 2, like_count: 1, collect_count: 0,
    comment_count: 0, share_count: 0, fans_gain_count: 0, avg_view_time_s: 3, cover_click_rate_pct: 2,
    data_gap: null,
  }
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

  function renderWorksPanel(overrides: PanelOverrides = {}): { onSortChange: ReturnType<typeof vi.fn>; onOpenWork: ReturnType<typeof vi.fn>; onPageChange: ReturnType<typeof vi.fn> } {
    const onSortChange = vi.fn()
    const onOpenWork = vi.fn()
    const onPageChange = vi.fn()
    render(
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
        onSortChange={onSortChange}
        onPageChange={onPageChange}
        onRetryWorks={vi.fn()}
        onOpenWork={onOpenWork}
      />,
    )
    return { onSortChange, onOpenWork, onPageChange }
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
})

describe('WorkDetailModal（作品详情弹层）', () => {
  beforeEach(() => {
    // kit LineTrendChart 的宽度测量在 jsdom 无 ResizeObserver，注入空实现。
    vi.stubGlobal('ResizeObserver', class { observe(): void {} unobserve(): void {} disconnect(): void {} })
  })

  function renderModal(props: { trendSnapshots?: XhsSnapshotRow[] } = {}): void {
    render(
      <WorkDetailModal
        t={t}
        localeTag='en'
        target={{ accountId: 'acc-1', row: ROW_A }}
        detail={{ work: ROW_A, latest_snapshot: null }}
        detailState='ready'
        trendSnapshots={props.trendSnapshots ?? []}
        onRetry={vi.fn()}
        onClose={vi.fn()}
      />,
    )
  }

  it('趋势 0 点：无快照显示空态文案', () => {
    renderModal()
    expect(screen.getByText(en['trend.empty'])).not.toBeNull()
  })

  it('趋势 1 点：提示采集多天后生成趋势，不显示空态', () => {
    renderModal({ trendSnapshots: [snap('2026-11-27', 10)] })
    expect(screen.getByText(en['trend.singleHint'])).not.toBeNull()
    expect(screen.queryByText(en['trend.empty'])).toBeNull()
  })

  it('趋势多点（含 0 值日）：曲线渲染，0 不当缺失，核心指标卡齐全', () => {
    renderModal({ trendSnapshots: [snap('2026-11-27', 10), snap('2026-11-28', 0), snap('2026-11-29', 9)] })
    expect(screen.queryByText(en['trend.empty'])).toBeNull()
    expect(screen.queryByText(en['trend.singleHint'])).toBeNull()
    expect(document.querySelector('svg')).not.toBeNull()
    expect(screen.getByText('1,234')).not.toBeNull()
  })

  it('work.get 失败（detailState=error）展示重试入口，行数据仍乐观呈现', () => {
    render(
      <WorkDetailModal
        t={t}
        localeTag='en'
        target={{ accountId: 'acc-1', row: ROW_A }}
        detail={null}
        detailState='error'
        trendSnapshots={[]}
        onRetry={vi.fn()}
        onClose={vi.fn()}
      />,
    )
    expect(screen.getByText('标题一')).not.toBeNull()
    // kit DataState 的重试入口（无 Provider 时 zh 默认文案）。
    expect(screen.getByRole('button', { name: '重试' })).not.toBeNull()
  })
})

describe('WorkbenchPage 五 tab 导航（xhs-work-list §2.7）', () => {
  function mockHost(): void {
    apiMock.hostAction.mockImplementation(async (action: string) => {
      if (action === 'browser.status') return { status: 'ready', chromeAvailable: true, driverAvailable: true, platform: 'linux' }
      if (action === 'accounts.list') return { status: 'ready', accounts: [ACCOUNT] }
      if (action === 'works.list') {
        return { status: 'ready', accountId: 'acc-1', works: [ROW_A], total: 1, limit: 10, offset: 0, summary: SUMMARY }
      }
      if (action === 'work.get') return { status: 'ready', data: { work: ROW_A, latest_snapshot: null } }
      if (action === 'work.trend') return { status: 'ready', data: { snapshots: [snap('2026-11-27', 10)], total: 1 } }
      throw new Error(`unexpected action ${action}`)
    })
  }

  it('五个 tab 顺序冻结（账号作品 / 账号总览 / 爆款仿写 / 车衣爆款看板 / 报表），默认选中账号作品', () => {
    mockHost()
    render(<WorkbenchPage t={t} locale={locale} />)
    const navTabs = screen.getAllByRole('tab').filter(tab => tab.closest('[role="tablist"]')?.getAttribute('aria-label') === en.panel)
    expect(navTabs.map(tab => tab.textContent)).toEqual([
      en['tab.works'], en['tab.overview'], en['tab.rewrite'], en['tab.hotboard'], en['tab.report'],
    ])
    expect(navTabs[0]?.getAttribute('aria-selected')).toBe('true')
  })

  it('默认账号作品页：左栏账号管理可达，右侧作品表格渲染所选账号数据', async () => {
    mockHost()
    render(<WorkbenchPage t={t} locale={locale} />)
    await waitFor(() => expect(screen.getByRole('button', { name: en['accounts.add'] })).not.toBeNull())
    await waitFor(() => expect(screen.getByText('标题一')).not.toBeNull())
  })

  it('report 禁用占位：点击不切换、保持置灰 title 提示', () => {
    mockHost()
    render(<WorkbenchPage t={t} locale={locale} />)
    const reportTab = screen.getByRole('tab', { name: en['tab.report'] })
    expect(reportTab.getAttribute('aria-selected')).toBe('false')
    fireEvent.click(reportTab)
    expect(reportTab.getAttribute('aria-selected')).toBe('false')
    // 面板未切换：账号作品页元素仍在；置灰提示在 label 内 span 的 title 上。
    expect(screen.getByRole('button', { name: en['accounts.add'] })).not.toBeNull()
    expect(reportTab.querySelector('span[title]')?.getAttribute('title')).toBe(en['tab.report.disabledHint'])
    // 账号总览 tab 无置灰提示（本单已启用）。
    expect(screen.getByRole('tab', { name: en['tab.overview'] }).querySelector('span[title]')).toBeNull()
  })
})
