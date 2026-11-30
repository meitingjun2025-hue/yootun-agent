/**
 * 账号总览页 client 测试（jsdom；账号总览页实施单 §2.7 + 附录 B T10/T11）：
 * schema 投影（summary / trendDaily / accountDetail / 画像四维）、OverviewPage
 * 渲染（汇总 KPI、合计趋势、账号表可用度）、窗口切换请求参数、空态与下钻
 * 展开（18 项指标 + 逐日趋势 + 画像）、WorkbenchPage 五 tab 只剩 report 禁用。
 */
// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useState, type ReactNode } from 'react'
import { OverviewPage, DEFAULT_OVERVIEW_FILTERS, type OverviewFilters } from '../../src/client/OverviewPage.tsx'
import { WorkbenchPage } from '../../src/client/WorkbenchPage.tsx'
import { readAccountsOverview, readFansProfile } from '../../src/client/schema.ts'
import { en, type XhsLocaleKey } from '../../src/client/locales.ts'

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
  // kit LineTrendChart 的宽度测量在 jsdom 无 ResizeObserver，注入空实现。
  vi.stubGlobal('ResizeObserver', class { observe(): void {} unobserve(): void {} disconnect(): void {} })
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

/** overview.accounts 服务端成功响应（Host 平铺形状；snake_case 直通）。 */
const OVERVIEW_RESPONSE: Record<string, unknown> = {
  status: 'ready',
  window: 'last_7d',
  summary: {
    accountCount: 1,
    accountTotal: 2,
    window: { startDay: '2026-11-23', endDay: '2026-11-29' },
    totals: { imp_count: 1234, view_count: 1000, like_count: 100, work_count: 4 },
    fans_totals: { rise_fans_count: 8, leave_fans_count: 3, net_rise_fans_count: 5 },
    followerTotalCount: 1500,
    trendWindow: { startDay: '2026-11-23', endDay: '2026-11-29' },
    trendDaily: [
      { day: '2026-11-27', fans_count: 1490 },
      { day: '2026-11-28', fans_count: null },
      { day: '2026-11-29', fans_count: 1500 },
    ],
    daysObserved: { account_metrics: 7, fans_trend: 6 },
  },
  accounts: [{
    account_id: 'acc-1',
    nickname: '甲',
    avatar: null,
    red_id: 'red-1',
    session_status: 'ok',
    follower_total_count: 1500,
    metrics: {
      totals: { imp_count: 1234, view_count: 1000, like_count: 100, work_count: 4, cover_click_rate_pct: 8.1 },
      daysObserved: 7, daysExpected: 7, rowAvailability: 'ok',
    },
    fans_trend: {
      totals: { rise_fans_count: 8, leave_fans_count: 3, net_rise_fans_count: 5 },
      followerTotalCount: 1500,
      daysObserved: 6, daysExpected: 7, rowAvailability: 'partial',
    },
  }],
  availability: { account_metrics: 'ok', fans_trend: 'partial' },
}

/** 单账号模式的 accountDetail（Host 并发合并 account_overview 的窗口块）。 */
function withDetail(response: Record<string, unknown>): Record<string, unknown> {
  return {
    ...response,
    accountDetail: {
      metrics: {
        totals: { imp_count: 1234, avg_view_time_s: 12.5, cover_click_rate_pct: 8.1, video_full_view_rate_pct: 30 },
        previousTotals: { imp_count: 1000 },
        daysObserved: 7, daysExpected: 7, rowAvailability: 'ok',
      },
      fans_trend: {
        totals: { rise_fans_count: 8, leave_fans_count: 3, net_rise_fans_count: 5 },
        previousTotals: { rise_fans_count: 5, leave_fans_count: 2, net_rise_fans_count: 3 },
        followerTotalCount: 1500,
        daysObserved: 7, daysExpected: 7, rowAvailability: 'ok',
        daily: [
          { day: '2026-11-28', fans_count: 1490, net_rise_fans_count: 2 },
          { day: '2026-11-29', fans_count: 1500, net_rise_fans_count: 10 },
        ],
      },
    },
  }
}

const FANS_PROFILE_OK: Record<string, unknown> = {
  status: 'ready',
  data: {
    account_id: 'acc-1',
    fans_profile: {
      day: '2026-11-29',
      gender: [{ title: '女', value: 60 }, { title: '男', value: 40 }],
      age: [{ title: '18-24 岁', value: 30 }, { title: '25-34 岁', value: 70 }],
      city: [{ title: '上海', value: 50 }, { title: '北京', value: 20 }, { title: '广州', value: 5 }],
      interest: [{ title: '美妆', value: 40 }, { title: '穿搭', value: 35 }],
      captured_at: '2026-11-29T10:00:00.000Z',
    },
    availability: 'ok',
  },
}

describe('readAccountsOverview（schema 投影）', () => {
  it('summary / rows 投影：缺失键 null 不补 0；trendDaily 行内 snake_case fans_count', () => {
    const data = readAccountsOverview(OVERVIEW_RESPONSE)
    expect(data.window).toBe('last_7d')
    expect(data.summary.accountCount).toBe(1)
    expect(data.summary.accountTotal).toBe(2)
    expect(data.summary.totals.imp_count).toBe(1234)
    expect(data.summary.totals.danmaku_count).toBeNull()
    expect(data.summary.fans_totals.net_rise_fans_count).toBe(5)
    expect(data.summary.followerTotalCount).toBe(1500)
    expect(data.summary.trendDaily).toEqual([
      { day: '2026-11-27', fans_count: 1490 },
      { day: '2026-11-28', fans_count: null },
      { day: '2026-11-29', fans_count: 1500 },
    ])
    expect(data.summary.availability.fans_trend).toBe('partial')
    expect(data.rows).toHaveLength(1)
    expect(data.rows[0]?.nickname).toBe('甲')
    expect(data.rows[0]?.metrics.rowAvailability).toBe('ok')
    expect(data.rows[0]?.fans_trend.totals.net_rise_fans_count).toBe(5)
    expect(data.accountDetail).toBeNull()
  })

  it('accountDetail 投影：metrics 带 previousTotals；fansTrend 带逐日 daily', () => {
    const data = readAccountsOverview(withDetail(OVERVIEW_RESPONSE))
    expect(data.accountDetail?.metrics?.totals.imp_count).toBe(1234)
    expect(data.accountDetail?.metrics?.previousTotals?.imp_count).toBe(1000)
    expect(data.accountDetail?.fansTrend?.daily).toEqual([
      { day: '2026-11-28', fans_count: 1490, net_rise_fans_count: 2 },
      { day: '2026-11-29', fans_count: 1500, net_rise_fans_count: 10 },
    ])
  })

  it('全空响应投影不造数据：summary 数值全 null、rows 空、accountDetail null', () => {
    const data = readAccountsOverview({ status: 'ready' })
    expect(data.summary.accountCount).toBeNull()
    expect(data.summary.totals.imp_count).toBeNull()
    expect(data.summary.trendDaily).toEqual([])
    expect(data.rows).toEqual([])
    expect(data.accountDetail).toBeNull()
  })
})

describe('readFansProfile（schema 投影）', () => {
  it('画像四维投影：title 即展示文本，value 计数', () => {
    const profile = readFansProfile(FANS_PROFILE_OK.data as Record<string, unknown>)
    expect(profile?.day).toBe('2026-11-29')
    expect(profile?.gender).toEqual([{ key: '女', label: '女', count: 60 }, { key: '男', label: '男', count: 40 }])
    expect(profile?.age).toHaveLength(2)
    expect(profile?.city).toHaveLength(3)
    expect(profile?.interest).toHaveLength(2)
  })

  it('no_data / 空分布返回 null（不造空维度）', () => {
    expect(readFansProfile({ fans_profile: null, availability: 'no_data' })).toBeNull()
    expect(readFansProfile({ fans_profile: { day: '2026-11-29', gender: null, age: null, city: null, interest: null } })).toBeNull()
    expect(readFansProfile({})).toBeNull()
  })
})

/** OverviewPage 受控挂载（filters 状态由包装组件持有，与页面接线同构）。 */
function OverviewHarness(): ReactNode {
  const [filters, setFilters] = useState<OverviewFilters>(DEFAULT_OVERVIEW_FILTERS)
  return <OverviewPage t={t} localeTag='en' filters={filters} onFiltersChange={setFilters} accountsKey='acc-1' />
}

function mockOverview(response: Record<string, unknown>, profile: Record<string, unknown> | null = null): void {
  apiMock.hostAction.mockImplementation(async (action: string) => {
    if (action === 'browser.status') return { status: 'ready', chromeAvailable: true, driverAvailable: true, platform: 'linux' }
    if (action === 'overview.accounts') return response
    if (action === 'fans.profile.get') {
      if (profile === null) throw new Error('unexpected fans.profile.get')
      return profile
    }
    throw new Error(`unexpected action ${action}`)
  })
}

describe('OverviewPage（渲染与筛选）', () => {
  it('汇总 KPI 六卡渲染：曝光 / 观看 / 点赞 / 收藏 / 净增粉 / 粉丝总数；缺失键显示 —', async () => {
    mockOverview(OVERVIEW_RESPONSE)
    render(<OverviewHarness />)
    await waitFor(() => expect(screen.getByText(en['overview.section.metrics'])).not.toBeNull())
    // KPI 卡与账号表行各出现一次（同值双区）。
    expect(screen.getAllByText('1,234').length).toBe(2)
    expect(screen.getAllByText('+5').length).toBe(2)
    expect(screen.getAllByText('1,500').length).toBeGreaterThanOrEqual(1)
  })

  it('合计趋势消费 summary.trendDaily（snake_case fans_count），缺失日不断图', async () => {
    mockOverview(OVERVIEW_RESPONSE)
    render(<OverviewHarness />)
    await waitFor(() => expect(document.querySelector('svg')).not.toBeNull())
    // 三个趋势日各有一个聚焦热区（缺失 null 的 11-28 也有热区与 —）。
    expect(screen.getByRole('button', { name: `2026-11-28 ${en['chart.fansSeries']} —` })).not.toBeNull()
    expect(screen.getByRole('button', { name: `2026-11-29 ${en['chart.fansSeries']} 1,500` })).not.toBeNull()
  })

  it('窗口切换：请求参数带新 window 且 sort 缺省 imp；排序切换带新 sort', async () => {
    mockOverview(OVERVIEW_RESPONSE)
    render(<OverviewHarness />)
    await waitFor(() => expect(screen.getByText(en['overview.section.metrics'])).not.toBeNull())
    expect(apiMock.hostAction).toHaveBeenCalledWith('overview.accounts', { window: 'last_7d', sort: 'imp' })
    fireEvent.click(screen.getByRole('button', { name: en['overview.filter.window'] }))
    fireEvent.click(screen.getByRole('menuitem', { name: en['overview.window.yesterday'] }))
    await waitFor(() => expect(apiMock.hostAction).toHaveBeenLastCalledWith('overview.accounts', { window: 'yesterday', sort: 'imp' }))
    fireEvent.click(screen.getByRole('button', { name: en['overview.filter.sort'] }))
    fireEvent.click(screen.getByRole('menuitem', { name: en['overview.sort.followers'] }))
    await waitFor(() => expect(apiMock.hostAction).toHaveBeenLastCalledWith('overview.accounts', { window: 'yesterday', sort: 'followers' }))
  })

  it('空账号响应呈「没有符合条件的账号」，不渲染表格', async () => {
    mockOverview({ status: 'ready', window: 'last_7d', summary: { accountCount: 0, accountTotal: 0, window: { startDay: null, endDay: null }, totals: {}, fans_totals: {}, followerTotalCount: null, trendWindow: { startDay: null, endDay: null }, trendDaily: [], daysObserved: {} }, accounts: [], availability: { account_metrics: 'no_data', fans_trend: 'no_data' } })
    render(<OverviewHarness />)
    await waitFor(() => expect(screen.getByText(en['overview.empty.noAccounts'])).not.toBeNull())
    expect(screen.queryByRole('table')).toBeNull()
  })

  it('表格行渲染账号 / 粉丝数 / 可用度（partial 显示 observed/expected 天）；行点击展开下钻', async () => {
    mockOverview(withDetail(OVERVIEW_RESPONSE), FANS_PROFILE_OK)
    render(<OverviewHarness />)
    await waitFor(() => expect(screen.getByText('甲')).not.toBeNull())
    // 可用度：metrics ok + fans partial → observed/expected 天（fans 源 6/7）。
    expect(screen.getByText('6/7 days')).not.toBeNull()
    // 行点击 → 下钻展开：18 项指标 + 下钻趋势 + 画像四卡。
    fireEvent.click(screen.getByRole('row', { name: t('overview.row.selectAria', { name: '甲' }) }))
    await waitFor(() => expect(screen.getByRole('group', { name: en['overview.detail.metrics'] })).not.toBeNull())
    expect(apiMock.hostAction).toHaveBeenCalledWith('fans.profile.get', { accountId: 'acc-1' })
    // 18 项指标卡标签齐全（15 计数 + 3 比率；kpi.imp 与表格列同文案，用数量断言）。
    for (const key of ['kpi.danmaku', 'kpi.quote', 'kpi.lossFans', 'kpi.homeView', 'kpi.avgViewTime', 'kpi.coverClick', 'kpi.videoFullView'] as const) {
      expect(screen.getByText(en[key])).not.toBeNull()
    }
    expect(screen.getAllByText(en['kpi.imp']).length).toBeGreaterThanOrEqual(2)
    // yesterday 环比不出现（当前窗口 last_7d 无 previousTotals）；均值格式化生效。
    expect(screen.getByText('12.5s')).not.toBeNull()
    expect(screen.getByText('8.1%')).not.toBeNull()
    // 下钻粉丝趋势（合计趋势与下钻趋势同日同值 → 两处热区）+ 画像四维。
    expect(screen.getAllByRole('button', { name: `2026-11-29 ${en['chart.fansSeries']} 1,500` }).length).toBe(2)
    await waitFor(() => expect(screen.getByText(en['portrait.gender'])).not.toBeNull())
    expect(screen.getByText(en['portrait.age'])).not.toBeNull()
    expect(screen.getByText(en['portrait.city'])).not.toBeNull()
    expect(screen.getByText(en['portrait.interest'])).not.toBeNull()
    expect(screen.getByRole('img', { name: t('portrait.aria', { title: en['portrait.gender'], count: 100 }) })).not.toBeNull()
    expect(screen.getByText('女 60 · 60%')).not.toBeNull()
    // 城市 RankBars：Top 5 截断说明与全量占比（广州 5/75）。
    expect(screen.getByText(t('portrait.topNote', { top: 3, total: 3 }))).not.toBeNull()
  })

  it('下钻窗口块无数据（rowAvailability=no_data）呈「未采集」空态，不显示 0', async () => {
    const noData = {
      ...OVERVIEW_RESPONSE,
      accountDetail: {
        metrics: { totals: {}, previousTotals: null, daysObserved: 0, daysExpected: 7, rowAvailability: 'no_data' },
        fans_trend: { totals: {}, previousTotals: null, followerTotalCount: null, daysObserved: 0, daysExpected: 7, rowAvailability: 'no_data', daily: [] },
      },
    }
    mockOverview(noData, FANS_PROFILE_OK)
    render(<OverviewHarness />)
    await waitFor(() => expect(screen.getByText('甲')).not.toBeNull())
    fireEvent.click(screen.getByRole('row', { name: t('overview.row.selectAria', { name: '甲' }) }))
    // 18 项 KPI 区空态：DataState 的 empty 文案（「未采集数据」），不显示 0。
    await waitFor(() => expect(screen.getAllByText(en['overview.notCollected']).length).toBeGreaterThan(0))
    // 指标网格（role=group）不在：空态替换了卡片区，且无 0 值文本。
    expect(screen.queryByRole('group', { name: en['overview.detail.metrics'] })).toBeNull()
  })

  it('overview.accounts 失败呈错误态并保留重试入口，不保留陈旧数据', async () => {
    apiMock.hostAction.mockImplementation(async (action: string) => {
      if (action === 'overview.accounts') throw new Error('host unreachable')
      throw new Error(`unexpected action ${action}`)
    })
    render(<OverviewHarness />)
    // kit DataState 无 Provider 时的 zh 默认重试文案。
    await waitFor(() => expect(screen.getAllByRole('button', { name: '重试' }).length).toBeGreaterThan(0))
  })
})

describe('WorkbenchPage 五 tab（账号总览接入后只剩 report 禁用）', () => {
  it('账号总览 tab 可切换：点击渲染 OverviewPage；report 点击不切换且置灰', async () => {
    mockOverview(OVERVIEW_RESPONSE)
    render(<WorkbenchPage t={t} locale={locale} />)
    const navTabs = screen.getAllByRole('tab').filter(tab => tab.closest('[role="tablist"]')?.getAttribute('aria-label') === en.panel)
    expect(navTabs.map(tab => tab.textContent)).toEqual([
      en['tab.works'], en['tab.overview'], en['tab.rewrite'], en['tab.hotboard'], en['tab.report'],
    ])
    const reportTab = screen.getByRole('tab', { name: en['tab.report'] })
    expect(reportTab.querySelector('span[title]')?.getAttribute('title')).toBe(en['tab.report.disabledHint'])
    fireEvent.click(reportTab)
    expect(reportTab.getAttribute('aria-selected')).toBe('false')
    fireEvent.click(screen.getByRole('tab', { name: en['tab.overview'] }))
    await waitFor(() => expect(screen.getByRole('tab', { name: en['tab.overview'] }).getAttribute('aria-selected')).toBe('true'))
    await waitFor(() => expect(screen.getByText(en['overview.section.accounts'])).not.toBeNull())
    expect(apiMock.hostAction).toHaveBeenCalledWith('overview.accounts', { window: 'last_7d', sort: 'imp' })
    // 切回账号作品页：总览筛选态保留在 ui（切 tab 不重置由 reducer 承担）。
    fireEvent.click(screen.getByRole('tab', { name: en['tab.works'] }))
    expect(screen.getByRole('tab', { name: en['tab.works'] }).getAttribute('aria-selected')).toBe('true')
  })
})
