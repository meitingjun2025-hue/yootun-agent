/**
 * 账号总览页 client 测试（jsdom；账号总览页实施单 §2.7 + 附录 B T10/T11，1201
 * 单 C3 增补）：schema 投影（summary / trendDaily / accountDetail / 下钻
 * viewDaily 与 audience 快照 / 画像四维）、OverviewPage 渲染（汇总 KPI、
 * 合计趋势、账号表可用度）、筛选条（账号下拉与账号表行选中互通、窗口切换
 * 请求参数）、空态与下钻展开（趋势切换 +
 * 顶部趋势图「观看 / 粉丝」切换随筛选变化、下钻为观看来源快照卡 + 观看时段
 * 小时档卡 + 画像 2×2）、WorkbenchPage 五 tab。
 */
// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useState, type ReactNode } from 'react'
import { HostActionError } from '@yootun/dsh-client-ui-kit/src/host-action.ts'
import type { AccountRow } from '../../src/client/accounts-machine.ts'
import { OverviewPage, DEFAULT_OVERVIEW_FILTERS, type OverviewFilters } from '../../src/client/OverviewPage.tsx'
import { PortraitCards } from '../../src/client/PortraitCards.tsx'
import { WorkbenchPage } from '../../src/client/WorkbenchPage.tsx'
import { createRewriteStores } from '../../src/client/rewrite-stores.ts'
import { readAccountsOverview, readFansProfile } from '../../src/client/schema.ts'
import { en, zh, type XhsLocaleKey } from '../../src/client/locales.ts'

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
  // kit LineTrendChart 的宽度测量在 jsdom 无 ResizeObserver，注入空实现。
  vi.stubGlobal('ResizeObserver', class { observe(): void {} unobserve(): void {} disconnect(): void {} })
})

/** overview.accounts 的调用次数。 */
const overviewCalls = (): number =>
  apiMock.hostAction.mock.calls.filter(([action]) => action === 'overview.accounts').length

/** 最近一次 overview.accounts 调用的请求参数（hostAction 各 action 共用一个 mock）。 */
const lastOverviewArgs = (): unknown => {
  const last = apiMock.hostAction.mock.calls.filter(([action]) => action === 'overview.accounts').at(-1)
  if (last === undefined) throw new Error('overview.accounts 未被调用')
  return last[1]
}

/** 去掉汇总里的某个键（模拟旧服务端不返回新字段）。 */
const summaryWithout = (key: string): Record<string, unknown> =>
  Object.fromEntries(Object.entries(OVERVIEW_RESPONSE.summary as Record<string, unknown>).filter(([name]) => name !== key))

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
    viewDaily: [
      { day: '2026-11-27', view_count: 111 },
      { day: '2026-11-28', view_count: 120 },
      { day: '2026-11-29', view_count: 150 },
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
  availability: { account_metrics: 'ok', fans_trend: 'partial', audience_snapshot: 'ok' },
}

/** 单账号模式的 accountDetail（Host 并发合并 account_overview 的窗口块；1201 单 C3 含 audience 快照）。 */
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
      audience: {
        seven: {
          window: 'seven',
          windowBeginDay: '2026-11-23', windowEndDay: '2026-11-29',
          viewSource: [
            { sourceType: 1, title: '首页推荐', valuePct: 93, color: '#FF2442' },
            { sourceType: 2, title: '搜索', valuePct: 2, color: '#ff6b3d' },
            { sourceType: 0, title: '其他来源', valuePct: 5, color: null },
          ],
          // 乱序下发；越界档（endHour 26；仅 startHour 越界的 24 / 24）与缺字段的档由读取器丢弃。
          viewPeriods: [
            { startHour: 21, endHour: 22, viewCount: 900 },
            { startHour: 0, endHour: 1, viewCount: 300 },
            { startHour: 2, endHour: 3, viewCount: 335 },
            { startHour: 25, endHour: 26, viewCount: 9999 },
            { startHour: 24, endHour: 24, viewCount: 8888 },
            { startHour: 5 },
          ],
        },
        thirty: {
          window: 'thirty',
          windowBeginDay: '2026-10-31', windowEndDay: '2026-11-29',
          viewSource: [{ sourceType: 1, title: '首页推荐', valuePct: 88, color: '#FF2442' }],
          viewPeriods: [{ startHour: 13, endHour: 14, viewCount: 1200 }],
        },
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
  it('summary / rows 投影：缺失键 null 不补 0；trendDaily / viewDaily 行内 snake_case', () => {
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
    expect(data.summary.viewDaily).toEqual([
      { day: '2026-11-27', view_count: 111 },
      { day: '2026-11-28', view_count: 120 },
      { day: '2026-11-29', view_count: 150 },
    ])
    expect(data.summary.availability.fans_trend).toBe('partial')
    expect(data.summary.availability.audience_snapshot).toBe('ok')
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

  it('accountDetail.audience 投影：viewPeriods 越界 / 缺字段档丢弃、按 startHour 升序、同档留后者、缺键为空数组', () => {
    const data = readAccountsOverview(withDetail(OVERVIEW_RESPONSE))
    expect(data.accountDetail?.audience?.seven?.viewPeriods).toEqual([
      { startHour: 0, endHour: 1, viewCount: 300 },
      { startHour: 2, endHour: 3, viewCount: 335 },
      { startHour: 21, endHour: 22, viewCount: 900 },
    ])
    expect(data.accountDetail?.audience?.thirty?.viewPeriods).toEqual([{ startHour: 13, endHour: 14, viewCount: 1200 }])
    // 缺 viewPeriods 键的快照为空数组，不造档。
    const noPeriods = withDetail(OVERVIEW_RESPONSE)
    ;(noPeriods.accountDetail as Record<string, unknown>).audience = { seven: { windowBeginDay: '2026-11-23', windowEndDay: '2026-11-29', viewSource: [] }, thirty: null }
    expect(readAccountsOverview(noPeriods).accountDetail?.audience?.seven?.viewPeriods).toEqual([])
    // 同一 startHour 出现两次只留后出现的一档。
    const dup = withDetail(OVERVIEW_RESPONSE)
    ;(dup.accountDetail as Record<string, unknown>).audience = { seven: { viewPeriods: [{ startHour: 3, endHour: 4, viewCount: 1 }, { startHour: 3, endHour: 4, viewCount: 7 }] }, thirty: null }
    expect(readAccountsOverview(dup).accountDetail?.audience?.seven?.viewPeriods).toEqual([{ startHour: 3, endHour: 4, viewCount: 7 }])
  })

  it('accountDetail.audience 投影：seven / thirty 快照窗口日期与 viewSource color 直通', () => {
    const data = readAccountsOverview(withDetail(OVERVIEW_RESPONSE))
    expect(data.accountDetail?.audience?.seven?.windowBeginDay).toBe('2026-11-23')
    expect(data.accountDetail?.audience?.seven?.windowEndDay).toBe('2026-11-29')
    expect(data.accountDetail?.audience?.seven?.viewSource).toEqual([
      { sourceType: 1, title: '首页推荐', valuePct: 93, color: '#FF2442' },
      { sourceType: 2, title: '搜索', valuePct: 2, color: '#ff6b3d' },
      { sourceType: 0, title: '其他来源', valuePct: 5, color: null },
    ])
    expect(data.accountDetail?.audience?.thirty?.windowBeginDay).toBe('2026-10-31')
    expect(data.accountDetail?.audience?.thirty?.viewSource).toEqual([
      { sourceType: 1, title: '首页推荐', valuePct: 88, color: '#FF2442' },
    ])
  })

  it('容错：audience 缺块 null、availability.audience_snapshot 缺失 null；viewDaily 缺 day 的行丢弃、旧服务端不返回时为空数组', () => {
    const data = readAccountsOverview({
      ...OVERVIEW_RESPONSE,
      summary: { ...summaryWithout('viewDaily'), viewDaily: [{ view_count: 5 }, { day: '2026-11-28', view_count: 120 }] },
      availability: { account_metrics: 'ok', fans_trend: 'ok' },
      accountDetail: { metrics: { totals: {} }, fans_trend: null },
    })
    expect(data.accountDetail?.audience).toBeNull()
    // 缺 day 的行丢弃（第一行），合法行保留。
    expect(data.summary.viewDaily).toEqual([{ day: '2026-11-28', view_count: 120 }])
    expect(data.summary.availability.audience_snapshot).toBeNull()
    expect(readAccountsOverview({ ...OVERVIEW_RESPONSE, summary: summaryWithout('viewDaily') }).summary.viewDaily).toEqual([])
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
  it('画像四维投影：title 即展示文本，value 即 0..100 百分点', () => {
    const profile = readFansProfile(FANS_PROFILE_OK.data as Record<string, unknown>)
    expect(profile?.day).toBe('2026-11-29')
    expect(profile?.gender).toEqual([
      { key: '女', label: '女', share: 60, color: null },
      { key: '男', label: '男', share: 40, color: null },
    ])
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

/** harness 账号列表：acc-1 与 OVERVIEW_RESPONSE 的账号行对应，acc-2 仅出现在下拉。 */
const HARNESS_ACCOUNTS: AccountRow[] = [
  { accountId: 'acc-1', nickname: '甲', avatar: null, sessionStatus: 'ok', sessionCheckedAt: null, lastCollectedAt: null },
  { accountId: 'acc-2', nickname: '乙', avatar: null, sessionStatus: 'ok', sessionCheckedAt: null, lastCollectedAt: null },
]

/** OverviewPage 受控挂载（filters 状态由包装组件持有，与页面接线同构）。 */
function OverviewHarness(): ReactNode {
  const [filters, setFilters] = useState<OverviewFilters>(DEFAULT_OVERVIEW_FILTERS)
  return <OverviewPage t={t} localeTag='en' filters={filters} onFiltersChange={setFilters} accounts={HARNESS_ACCOUNTS} />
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

/** 换曝光数的总览响应（竞态 / 缓存用例区分前后两次数据；summary 与行内同改）。 */
function withImp(imp: number): Record<string, unknown> {
  const next = structuredClone(OVERVIEW_RESPONSE)
  const summary = next.summary as Record<string, unknown>
  const totals = summary.totals as Record<string, unknown>
  totals.imp_count = imp
  const row = (next.accounts as Record<string, unknown>[])[0] as Record<string, unknown>
  const rowMetrics = row.metrics as Record<string, unknown>
  const rowTotals = rowMetrics.totals as Record<string, unknown>
  rowTotals.imp_count = imp
  return next
}

/** 受控延迟 mock：每次 overview.accounts 登记一个手动 resolve 的挂起响应。 */
function mockOverviewDeferred(): { calls: { resolve: (value: Record<string, unknown>) => void }[] } {
  const calls: { resolve: (value: Record<string, unknown>) => void }[] = []
  apiMock.hostAction.mockImplementation(async (action: string) => {
    if (action === 'browser.status') return { status: 'ready', chromeAvailable: true, driverAvailable: true, platform: 'linux' }
    if (action === 'overview.accounts') {
      let resolve!: (value: Record<string, unknown>) => void
      const promise = new Promise<Record<string, unknown>>(res => { resolve = res })
      calls.push({ resolve })
      return promise
    }
    throw new Error(`unexpected action ${action}`)
  })
  return { calls }
}

/** 排空挂起响应的微任务链（resolve → load 续体 → setState → 重渲染）。 */
async function settleResponse(): Promise<void> {
  await act(async () => { await Promise.resolve() })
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

  it('趋势图默认观看：消费 summary.viewDaily（snake_case view_count），全部账号模式同样有数据；切粉丝换为 trendDaily', async () => {
    mockOverview(OVERVIEW_RESPONSE)
    render(<OverviewHarness />)
    await waitFor(() => expect(document.querySelector('svg')).not.toBeNull())
    // 默认视图（全部账号 + 近 7 天）即有观看逐日序列，三个趋势日各有一个聚焦热区。
    expect(screen.getByRole('button', { name: `2026-11-28 ${en['chart.viewSeries']} 120` })).not.toBeNull()
    expect(screen.getByRole('button', { name: `2026-11-29 ${en['chart.viewSeries']} 150` })).not.toBeNull()
    // 默认不画粉丝序列；切「粉丝」后换为 trendDaily（缺失 null 的 11-28 也保留热区与 —），不发新请求。
    expect(screen.queryByRole('button', { name: new RegExp(` ${en['chart.fansSeries']} `) })).toBeNull()
    const calls = overviewCalls()
    fireEvent.click(screen.getByRole('tab', { name: en['overview.trend.fans'] }))
    expect(screen.getByRole('button', { name: `2026-11-28 ${en['chart.fansSeries']} —` })).not.toBeNull()
    expect(screen.getByRole('button', { name: `2026-11-29 ${en['chart.fansSeries']} 1,500` })).not.toBeNull()
    expect(screen.queryByRole('button', { name: new RegExp(` ${en['chart.viewSeries']} `) })).toBeNull()
    expect(overviewCalls()).toBe(calls)
  })

  it('旧服务端不返回 viewDaily：观看序列落「未采集」空态，切粉丝仍有合计粉丝趋势', async () => {
    mockOverview({ ...OVERVIEW_RESPONSE, summary: summaryWithout('viewDaily') })
    render(<OverviewHarness />)
    await waitFor(() => expect(screen.getAllByText(en['overview.notCollected']).length).toBeGreaterThan(0))
    expect(screen.queryByRole('button', { name: new RegExp(` ${en['chart.viewSeries']} `) })).toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: en['overview.trend.fans'] }))
    expect(screen.getByRole('button', { name: `2026-11-29 ${en['chart.fansSeries']} 1,500` })).not.toBeNull()
  })

  it('趋势行按筛选窗口裁剪：昨日窗口只保留窗口内的日（单点 + 单日标题），观看与粉丝同受裁剪', async () => {
    // 服务端对昨日窗口仍按 max(窗口天数, 7) 给趋势行；summary.window 是筛选窗口。
    const base = summaryWithout('')
    const days = ['2026-11-23', '2026-11-28', '2026-11-29']
    mockOverview({
      ...OVERVIEW_RESPONSE,
      window: 'yesterday',
      summary: {
        ...base,
        window: { startDay: '2026-11-29', endDay: '2026-11-29' },
        trendWindow: { startDay: '2026-11-23', endDay: '2026-11-29' },
        viewDaily: days.map(day => ({ day, view_count: day === '2026-11-29' ? 150 : 99 })),
        trendDaily: days.map(day => ({ day, fans_count: day === '2026-11-29' ? 1500 : 900 })),
      },
    })
    render(<OverviewHarness />)
    await waitFor(() => expect(screen.getByRole('button', { name: `2026-11-29 ${en['chart.viewSeries']} 150` })).not.toBeNull())
    // 窗口外的 11-23 / 11-28 不进趋势图；标题取筛选窗口（单日）而非 7 天趋势窗口。
    expect(screen.queryByRole('button', { name: `2026-11-28 ${en['chart.viewSeries']} 99` })).toBeNull()
    expect(screen.queryByRole('button', { name: `2026-11-23 ${en['chart.viewSeries']} 99` })).toBeNull()
    expect(screen.getByText(t('chart.viewTrendRange', { range: '11-29' }))).not.toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: en['overview.trend.fans'] }))
    expect(screen.getByRole('button', { name: `2026-11-29 ${en['chart.fansSeries']} 1,500` })).not.toBeNull()
    expect(screen.queryByRole('button', { name: `2026-11-28 ${en['chart.fansSeries']} 900` })).toBeNull()
    expect(screen.getByText(t('chart.fansTrendRange', { range: '11-29' }))).not.toBeNull()
  })

  it('趋势行裁剪容错：窗口起止日缺失时不裁剪（旧服务端），近 7 日窗口全画', async () => {
    mockOverview({ ...OVERVIEW_RESPONSE, summary: { ...summaryWithout(''), window: { startDay: null, endDay: null } } })
    render(<OverviewHarness />)
    await waitFor(() => expect(screen.getByRole('button', { name: `2026-11-27 ${en['chart.viewSeries']} 111` })).not.toBeNull())
    expect(screen.getByRole('button', { name: `2026-11-29 ${en['chart.viewSeries']} 150` })).not.toBeNull()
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

  it('筛选条首列「账号」下拉：默认全部账号，打开后菜单项恰为全部账号与各账号昵称', async () => {
    mockOverview(OVERVIEW_RESPONSE)
    render(<OverviewHarness />)
    // 默认触发按钮文案为「全部账号」。
    const accountButton = screen.getByRole('button', { name: en['overview.filter.account'] })
    expect(accountButton.textContent).toBe(en['overview.filter.account.all'])
    // 打开后菜单项恰为三项（其余筛选菜单未打开，不渲染各自 items）。
    fireEvent.click(accountButton)
    const labels = (await screen.findAllByRole('menuitem')).map(item => item.textContent)
    expect(labels).toEqual([en['overview.filter.account.all'], '甲', '乙'])
  })

  it('下拉选账号「甲」：overview.accounts 带 accountId 且 window / sort 保持，出现账号 chip', async () => {
    mockOverview(withDetail(OVERVIEW_RESPONSE), FANS_PROFILE_OK)
    render(<OverviewHarness />)
    await waitFor(() => expect(screen.getByText('甲')).not.toBeNull())
    fireEvent.click(screen.getByRole('button', { name: en['overview.filter.account'] }))
    fireEvent.click(await screen.findByRole('menuitem', { name: '甲' }))
    await waitFor(() => expect(lastOverviewArgs()).toEqual({ window: 'last_7d', sort: 'imp', accountId: 'acc-1' }))
    expect(screen.getByText(t('overview.chip.account', { value: '甲' }))).not.toBeNull()
  })

  it('清除账号 chip：后续请求不再带 accountId，chip 消失，按钮回到全部账号', async () => {
    mockOverview(OVERVIEW_RESPONSE)
    render(<OverviewHarness />)
    await waitFor(() => expect(screen.getByText('甲')).not.toBeNull())
    fireEvent.click(screen.getByRole('button', { name: en['overview.filter.account'] }))
    fireEvent.click(await screen.findByRole('menuitem', { name: '甲' }))
    await waitFor(() => expect(lastOverviewArgs()).toEqual({ window: 'last_7d', sort: 'imp', accountId: 'acc-1' }))
    // chip 单项清除按钮（kit 默认 zh 文案「清除: <chip 文案>」）。
    fireEvent.click(screen.getByRole('button', { name: `清除: ${t('overview.chip.account', { value: '甲' })}` }))
    await waitFor(() => expect(lastOverviewArgs()).toEqual({ window: 'last_7d', sort: 'imp' }))
    expect(screen.queryByText(t('overview.chip.account', { value: '甲' }))).toBeNull()
    expect(screen.getByRole('button', { name: en['overview.filter.account'] }).textContent)
      .toBe(en['overview.filter.account.all'])
  })

  it('「清除全部」：账号 chip 消失、筛选回缺省（请求不带 accountId）', async () => {
    mockOverview(OVERVIEW_RESPONSE)
    render(<OverviewHarness />)
    await waitFor(() => expect(screen.getByText('甲')).not.toBeNull())
    fireEvent.click(screen.getByRole('button', { name: en['overview.filter.account'] }))
    fireEvent.click(await screen.findByRole('menuitem', { name: '甲' }))
    await waitFor(() => expect(screen.getByText(t('overview.chip.account', { value: '甲' }))).not.toBeNull())
    // 清除全部按钮（kit 默认 zh 文案）。
    fireEvent.click(screen.getByRole('button', { name: '清除全部' }))
    await waitFor(() => expect(lastOverviewArgs()).toEqual({ window: 'last_7d', sort: 'imp' }))
    expect(screen.queryByText(t('overview.chip.account', { value: '甲' }))).toBeNull()
    expect(screen.getByRole('button', { name: en['overview.filter.account'] }).textContent)
      .toBe(en['overview.filter.account.all'])
  })

  it('账号表行选中与下拉互通：行点击选中后「账号」按钮文案变为该账号昵称', async () => {
    mockOverview(OVERVIEW_RESPONSE)
    render(<OverviewHarness />)
    await waitFor(() => expect(screen.getByText('甲')).not.toBeNull())
    fireEvent.click(screen.getByRole('row', { name: t('overview.row.selectAria', { name: '甲' }) }))
    expect(screen.getByRole('button', { name: en['overview.filter.account'] }).textContent).toBe('甲')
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
    // 行点击 → 下钻展开：趋势切换 + 下钻趋势 + 观看来源 + 画像四卡（18 项指标块已按
    // 用户要求移除：顶部六卡即该账号的窗口指标）。
    fireEvent.click(screen.getByRole('row', { name: t('overview.row.selectAria', { name: '甲' }) }))
    await waitFor(() => expect(screen.getByText(en['overview.section.viewSource'])).not.toBeNull())
    expect(apiMock.hostAction).toHaveBeenCalledWith('fans.profile.get', { accountId: 'acc-1' })
    // 18 项指标块已移除：只在该块出现的指标标签不再渲染；kpi.imp 与表格列头
    // col.imp 同文案，剩余顶部汇总 KPI 卡与表格列头两处。
    for (const key of ['kpi.danmaku', 'kpi.homeView', 'kpi.avgViewTime'] as const) {
      expect(screen.queryByText(en[key])).toBeNull()
    }
    expect(screen.getAllByText(en['kpi.imp']).length).toBe(2)
    // 趋势图只有顶部一张（下钻不重复出图），选中账号后仍是默认的观看序列。
    expect(screen.getAllByRole('tab', { name: en['overview.trend.views'] })).toHaveLength(1)
    expect(screen.getByRole('button', { name: `2026-11-29 ${en['chart.viewSeries']} 150` })).not.toBeNull()
    await waitFor(() => expect(screen.getByText(en['portrait.gender'])).not.toBeNull())
    expect(screen.getByText(en['portrait.age'])).not.toBeNull()
    expect(screen.getByText(en['portrait.city'])).not.toBeNull()
    expect(screen.getByText(en['portrait.interest'])).not.toBeNull()
    // 性别环：图例只显示百分比（60 + 40 = 100 合计），行文本即可见明细。
    expect(screen.getByRole('img', { name: t('portrait.aria', { title: en['portrait.gender'], share: '100%' }) })).not.toBeNull()
    expect(screen.getByText('女 60%')).not.toBeNull()
    // 兴趣标签（只显示名称）与地域横条（前 10 截断说明 + 行尾百分比）。
    expect(screen.getByText(t('portrait.topNote', { top: 2, total: 2 }))).not.toBeNull()
    expect(screen.getByText(t('portrait.topNote', { top: 3, total: 3 }))).not.toBeNull()
    expect(screen.getByLabelText(t('portrait.sliceAria', { name: '广州', share: '5%' }))).not.toBeNull()
  })

  it('下钻窗口块无数据（rowAvailability=no_data）：观看来源与观看时段呈「采集后显示」；顶部趋势图取 summary 不受影响', async () => {
    const noData = {
      ...OVERVIEW_RESPONSE,
      accountDetail: {
        metrics: { totals: {}, previousTotals: null, daysObserved: 0, daysExpected: 7, rowAvailability: 'no_data' },
        fans_trend: { totals: {}, previousTotals: null, followerTotalCount: null, daysObserved: 0, daysExpected: 7, rowAvailability: 'no_data', daily: [] },
        audience: null,
      },
    }
    mockOverview(noData, FANS_PROFILE_OK)
    render(<OverviewHarness />)
    await waitFor(() => expect(screen.getByText('甲')).not.toBeNull())
    fireEvent.click(screen.getByRole('row', { name: t('overview.row.selectAria', { name: '甲' }) }))
    await waitFor(() => expect(screen.getAllByText(en['overview.audience.notCollected'])).toHaveLength(2))
    expect(screen.getByRole('button', { name: `2026-11-29 ${en['chart.viewSeries']} 150` })).not.toBeNull()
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

  it('overview.accounts 拒绝带稳定 reason INVALID_TIME_WINDOW：渲染专有原因文案并保留重试入口', async () => {
    apiMock.hostAction.mockImplementation(async (action: string) => {
      if (action === 'overview.accounts') throw new HostActionError('INVALID_TIME_WINDOW')
      throw new Error(`unexpected action ${action}`)
    })
    render(<OverviewHarness />)
    // 超长自定义窗口被拒：reasonText 对已知稳定码出专有文案并附原码，不再是笼统「加载失败」。
    await waitFor(() => expect(
      screen.getByText(`${en['reason.INVALID_TIME_WINDOW']}（INVALID_TIME_WINDOW）`),
    ).not.toBeNull())
    expect(screen.getAllByRole('button', { name: '重试' }).length).toBeGreaterThan(0)
  })

  it('overview.accounts 失败无稳定 reason（错误非 HostActionError）：不渲染原因提示行', async () => {
    apiMock.hostAction.mockImplementation(async (action: string) => {
      if (action === 'overview.accounts') throw new Error('boom')
      throw new Error(`unexpected action ${action}`)
    })
    render(<OverviewHarness />)
    await waitFor(() => expect(screen.getAllByRole('button', { name: '重试' }).length).toBeGreaterThan(0))
    expect(screen.queryByText(`${en['reason.INVALID_TIME_WINDOW']}（INVALID_TIME_WINDOW）`)).toBeNull()
  })

  it('竞态守卫：last_7d→last_30d→last_7d 快速切窗，先前 last_7d 的迟到响应被丢弃', async () => {
    const { calls } = mockOverviewDeferred()
    render(<OverviewHarness />)
    // 首次 last_7d 请求挂起（imp 1111 暂不返回）。
    expect(calls.length).toBe(1)
    // 切 last_30d：第二次请求发出，返回 imp 2222。
    fireEvent.click(screen.getByRole('button', { name: en['overview.filter.window'] }))
    fireEvent.click(screen.getByRole('menuitem', { name: en['overview.window.last_30d'] }))
    await settleResponse()
    expect(calls.length).toBe(2)
    calls[1]?.resolve(withImp(2222))
    await settleResponse()
    expect(screen.getAllByText('2,222').length).toBe(2)
    // 切回 last_7d：首次从未返回、缓存无条目 → 第三次真实请求（新代次）。
    fireEvent.click(screen.getByRole('button', { name: en['overview.filter.window'] }))
    fireEvent.click(screen.getByRole('menuitem', { name: en['overview.window.last_7d'] }))
    await settleResponse()
    expect(calls.length).toBe(3)
    // 旧筛选数值不得在新筛选名下展示（无缓存路径先进 loading）。
    expect(screen.queryByText('2,222')).toBeNull()
    calls[2]?.resolve(withImp(3333))
    await settleResponse()
    expect(screen.getAllByText('3,333').length).toBe(2)
    // 迟到的首次 last_7d 响应（imp 1111）此刻才返回：代次不匹配被丢弃，页面仍是后一次数据。
    calls[0]?.resolve(withImp(1111))
    await settleResponse()
    expect(screen.getAllByText('3,333').length).toBe(2)
    expect(screen.queryByText('1,111')).toBeNull()
    expect(apiMock.hostAction.mock.calls.filter(([action]) => action === 'overview.accounts').length).toBe(3)
  })

  it('缓存命中：同筛选键切回即时渲染缓存值，后台刷新仍发一次请求并落地新数据', async () => {
    const { calls } = mockOverviewDeferred()
    render(<OverviewHarness />)
    expect(calls.length).toBe(1)
    calls[0]?.resolve(withImp(1234))
    await settleResponse()
    expect(screen.getAllByText('1,234').length).toBe(2)
    // 切 last_30d 并挂起（不返回），再切回 last_7d：缓存命中仍发起后台刷新。
    fireEvent.click(screen.getByRole('button', { name: en['overview.filter.window'] }))
    fireEvent.click(screen.getByRole('menuitem', { name: en['overview.window.last_30d'] }))
    await settleResponse()
    expect(calls.length).toBe(2)
    fireEvent.click(screen.getByRole('button', { name: en['overview.filter.window'] }))
    fireEvent.click(screen.getByRole('menuitem', { name: en['overview.window.last_7d'] }))
    await settleResponse()
    expect(calls.length).toBe(3)
    // 后台刷新响应未到时页面已即时渲染缓存值（而非 loading 空屏）。
    expect(screen.getAllByText('1,234').length).toBe(2)
    calls[2]?.resolve(withImp(4321))
    await settleResponse()
    // 后台刷新落地：缓存值被新响应替换。
    expect(screen.getAllByText('4,321').length).toBe(2)
    expect(screen.queryByText('1,234')).toBeNull()
  })

  it('yesterday 窗口下钻：overview.accounts 请求带 accountId（18 项环比块已移除）', async () => {
    mockOverview(withDetail(OVERVIEW_RESPONSE), FANS_PROFILE_OK)
    render(<OverviewHarness />)
    await waitFor(() => expect(screen.getByText('甲')).not.toBeNull())
    // 切 yesterday 窗口（真实 Host 仅该窗口返回 previousTotals），等数据回来再展开下钻。
    fireEvent.click(screen.getByRole('button', { name: en['overview.filter.window'] }))
    fireEvent.click(screen.getByRole('menuitem', { name: en['overview.window.yesterday'] }))
    await waitFor(() => expect(apiMock.hostAction).toHaveBeenCalledWith('overview.accounts', { window: 'yesterday', sort: 'imp' }))
    await waitFor(() => expect(screen.getByText('甲')).not.toBeNull())
    fireEvent.click(screen.getByRole('row', { name: t('overview.row.selectAria', { name: '甲' }) }))
    await waitFor(() => expect(screen.getByText(en['overview.section.viewSource'])).not.toBeNull())
    expect(apiMock.hostAction).toHaveBeenCalledWith('overview.accounts', { window: 'yesterday', sort: 'imp', accountId: 'acc-1' })
  })

  it('趋势图随筛选变化且只有一张：默认观看取 summary.viewDaily；选中账号、切粉丝、切回观看都不发新请求', async () => {
    mockOverview(withDetail(OVERVIEW_RESPONSE), FANS_PROFILE_OK)
    render(<OverviewHarness />)
    // 全部账号模式（默认视图）：观看序列来自 summary.viewDaily，页面只有一张趋势图。
    await waitFor(() => expect(screen.getByRole('button', { name: `2026-11-29 ${en['chart.viewSeries']} 150` })).not.toBeNull())
    expect(screen.getAllByRole('tab', { name: en['overview.trend.views'] })).toHaveLength(1)
    // 选中账号后仍是同一张图、同一序列（下钻不重复出趋势图）。
    fireEvent.click(screen.getByRole('row', { name: t('overview.row.selectAria', { name: '甲' }) }))
    await waitFor(() => expect(screen.getByText(en['overview.section.viewSource'])).not.toBeNull())
    expect(screen.getAllByRole('tab', { name: en['overview.trend.views'] })).toHaveLength(1)
    expect(screen.getByRole('button', { name: `2026-11-28 ${en['chart.viewSeries']} 120` })).not.toBeNull()
    // 基线在展开完成后取（行点击选账号本身触发过一次请求）。
    const callsAfterSelect = overviewCalls()
    // 切粉丝：换为 summary.trendDaily（缺失 null 的 11-28 也保留热区），无新请求。
    fireEvent.click(screen.getByRole('tab', { name: en['overview.trend.fans'] }))
    expect(screen.getByRole('button', { name: `2026-11-28 ${en['chart.fansSeries']} —` })).not.toBeNull()
    expect(screen.getByRole('button', { name: `2026-11-29 ${en['chart.fansSeries']} 1,500` })).not.toBeNull()
    expect(screen.queryByRole('button', { name: `2026-11-29 ${en['chart.viewSeries']} 150` })).toBeNull()
    expect(overviewCalls()).toBe(callsAfterSelect)
    // 切回观看：观看序列恢复，仍无新请求。
    fireEvent.click(screen.getByRole('tab', { name: en['overview.trend.views'] }))
    expect(screen.getByRole('button', { name: `2026-11-29 ${en['chart.viewSeries']} 150` })).not.toBeNull()
    expect(overviewCalls()).toBe(callsAfterSelect)
  })

  it('观看来源卡：近 7 日取 seven 快照并标统计周期；切近 30 日换 thirty 快照与周期', async () => {
    mockOverview(withDetail(OVERVIEW_RESPONSE), FANS_PROFILE_OK)
    render(<OverviewHarness />)
    await waitFor(() => expect(screen.getByText('甲')).not.toBeNull())
    fireEvent.click(screen.getByRole('row', { name: t('overview.row.selectAria', { name: '甲' }) }))
    // last_7d → seven：统计周期文案 + 图例百分比（93 + 2 + 5 = 100 合计）。
    // 统计周期文案由观看来源与观看时段两卡共用 → 2 处。
    await waitFor(() => expect(screen.getAllByText(t('overview.audience.period', { from: '11-23', to: '11-29' }))).toHaveLength(2))
    expect(screen.getByText('首页推荐 93%')).not.toBeNull()
    expect(screen.getByRole('img', { name: t('portrait.aria', { title: en['overview.section.viewSource'], share: '100%' }) })).not.toBeNull()
    // 切 last_30d → thirty：快照与统计周期随之切换（88% 单来源）。
    fireEvent.click(screen.getByRole('button', { name: en['overview.filter.window'] }))
    fireEvent.click(screen.getByRole('menuitem', { name: en['overview.window.last_30d'] }))
    await waitFor(() => expect(screen.getAllByText(t('overview.audience.period', { from: '10-31', to: '11-29' }))).toHaveLength(2))
    expect(screen.getByText('首页推荐 88%')).not.toBeNull()
    expect(screen.queryByText('搜索 2%')).toBeNull()
  })

  it('观看时段卡：近 7 日取 seven 小时档（只有接口下发的档位可聚焦）；切近 30 日换 thirty 小时档', async () => {
    mockOverview(withDetail(OVERVIEW_RESPONSE), FANS_PROFILE_OK)
    render(<OverviewHarness />)
    await waitFor(() => expect(screen.getByText('甲')).not.toBeNull())
    fireEvent.click(screen.getByRole('row', { name: t('overview.row.selectAria', { name: '甲' }) }))
    const slot = (start: string, end: string, count: string): HTMLElement => screen.getByRole('button', { name: t('overview.viewPeriod.slotAria', { start, end, count }) })
    await waitFor(() => expect(slot('02:00', '03:00', '335')).not.toBeNull())
    expect(slot('00:00', '01:00', '300')).not.toBeNull()
    expect(slot('21:00', '22:00', '900')).not.toBeNull()
    // 整图 aria：300 + 335 + 900 = 1,535；越界档 9999 不出现。
    expect(screen.getByRole('group', { name: t('overview.viewPeriod.aria', { count: '1,535' }) })).not.toBeNull()
    // 可聚焦的小时档只有接口下发的 3 个（未下发档位不造 0、不可聚焦）。
    expect(screen.getAllByRole('button', { name: /: [\d,]+ views$/u })).toHaveLength(3)
    fireEvent.click(screen.getByRole('button', { name: en['overview.filter.window'] }))
    fireEvent.click(screen.getByRole('menuitem', { name: en['overview.window.last_30d'] }))
    await waitFor(() => expect(slot('13:00', '14:00', '1,200')).not.toBeNull())
    expect(screen.queryByRole('button', { name: t('overview.viewPeriod.slotAria', { start: '02:00', end: '03:00', count: '335' }) })).toBeNull()
  })

  it('观看来源退窗口：所选窗口无快照而另一窗口有时退另一窗口，统计周期如实标注', async () => {
    const noSeven = withDetail(OVERVIEW_RESPONSE)
    ;(noSeven.accountDetail as Record<string, unknown>).audience = {
      seven: null,
      thirty: {
        window: 'thirty',
        windowBeginDay: '2026-10-31', windowEndDay: '2026-11-29',
        viewSource: [{ sourceType: 1, title: '首页推荐', valuePct: 88, color: '#FF2442' }],
      },
    }
    mockOverview(noSeven, FANS_PROFILE_OK)
    render(<OverviewHarness />)
    await waitFor(() => expect(screen.getByText('甲')).not.toBeNull())
    fireEvent.click(screen.getByRole('row', { name: t('overview.row.selectAria', { name: '甲' }) }))
    // last_7d 的 seven 缺失 → 退 thirty，周期如实显示 thirty 的 10-31 ~ 11-29；
    // 观看时段卡同样退到 thirty：该快照无小时档 → 「暂无观看时段数据」。
    await waitFor(() => expect(screen.getAllByText(t('overview.audience.period', { from: '10-31', to: '11-29' }))).toHaveLength(2))
    expect(screen.getByText('首页推荐 88%')).not.toBeNull()
    expect(screen.getByText(en['overview.viewPeriod.empty'])).not.toBeNull()
  })

  it('观看来源空态：两窗口全缺两卡均「采集后显示」；快照无可见来源行（valuePct 全缺或 ≤ 0）「暂无观看来源数据」', async () => {
    const noAudience = withDetail(OVERVIEW_RESPONSE)
    ;(noAudience.accountDetail as Record<string, unknown>).audience = null
    mockOverview(noAudience, FANS_PROFILE_OK)
    render(<OverviewHarness />)
    await waitFor(() => expect(screen.getByText('甲')).not.toBeNull())
    fireEvent.click(screen.getByRole('row', { name: t('overview.row.selectAria', { name: '甲' }) }))
    // 两窗口全缺：观看来源与观看时段两卡都是「采集后显示」。
    await waitFor(() => expect(screen.getAllByText(en['overview.audience.notCollected'])).toHaveLength(2))
    cleanup()
    const noVisible = withDetail(OVERVIEW_RESPONSE)
    ;(noVisible.accountDetail as Record<string, unknown>).audience = {
      seven: {
        window: 'seven',
        windowBeginDay: '2026-11-23', windowEndDay: '2026-11-29',
        viewSource: [{ sourceType: 1, title: '首页推荐', valuePct: 0, color: '#FF2442' }, { sourceType: 2, title: '搜索', valuePct: null, color: null }],
      },
      thirty: null,
    }
    mockOverview(noVisible, FANS_PROFILE_OK)
    render(<OverviewHarness />)
    await waitFor(() => expect(screen.getByText('甲')).not.toBeNull())
    fireEvent.click(screen.getByRole('row', { name: t('overview.row.selectAria', { name: '甲' }) }))
    await waitFor(() => expect(screen.getByText(en['overview.viewSource.empty'])).not.toBeNull())
  })

  it('画像空态：fans_profile 为 null 时画像分区显示维度缺失文案，其它分区不受影响', async () => {
    const emptyProfile: Record<string, unknown> = {
      status: 'ready',
      data: { account_id: 'acc-1', fans_profile: null, availability: 'no_data' },
    }
    mockOverview(withDetail(OVERVIEW_RESPONSE), emptyProfile)
    render(<OverviewHarness />)
    await waitFor(() => expect(screen.getByText('甲')).not.toBeNull())
    fireEvent.click(screen.getByRole('row', { name: t('overview.row.selectAria', { name: '甲' }) }))
    await waitFor(() => expect(screen.getAllByText(en['portrait.dimMissing']).length).toBeGreaterThan(0))
    // 其它分区不受影响：趋势切换与观看来源卡都在。
    expect(screen.getByRole('tab', { name: en['overview.trend.views'] })).not.toBeNull()
    expect(screen.getByText(en['overview.section.viewSource'])).not.toBeNull()
  })

  it('画像接口失败：画像卡错误态带重试入口，点击后重新请求 fans.profile.get 并恢复画像', async () => {
    let profileCalls = 0
    apiMock.hostAction.mockImplementation(async (action: string) => {
      if (action === 'browser.status') return { status: 'ready', chromeAvailable: true, driverAvailable: true, platform: 'linux' }
      if (action === 'overview.accounts') return withDetail(OVERVIEW_RESPONSE)
      if (action === 'fans.profile.get') {
        profileCalls += 1
        if (profileCalls === 1) throw new Error('boom')
        return FANS_PROFILE_OK
      }
      throw new Error(`unexpected action ${action}`)
    })
    render(<OverviewHarness />)
    await waitFor(() => expect(screen.getByText('甲')).not.toBeNull())
    fireEvent.click(screen.getByRole('row', { name: t('overview.row.selectAria', { name: '甲' }) }))
    const portraitCard = (): HTMLElement => {
      const card = screen.getByRole('heading', { name: en['overview.section.portrait'] }).closest('section')
      if (card === null) throw new Error('画像卡 section 未找到')
      return card
    }
    // kit DataState 无 Provider 时的 zh 默认文案；重试入口在画像卡内（就近可行动）。
    await waitFor(() => expect(within(portraitCard()).getByRole('alert')).not.toBeNull())
    expect(within(portraitCard()).getByText('加载失败')).not.toBeNull()
    expect(profileCalls).toBe(1)
    fireEvent.click(within(portraitCard()).getByRole('button', { name: '重试' }))
    await waitFor(() => expect(within(portraitCard()).getByText('18-24 岁')).not.toBeNull())
    expect(profileCalls).toBe(2)
    expect(within(portraitCard()).queryByRole('alert')).toBeNull()
  })

  it('兴趣标签（ShareTags）：按占比降序取前 8、只显示名称不带数字、aria 带占比、share ≤ 0 不显示', () => {
    const profile = {
      gender: null,
      age: null,
      city: null,
      interest: [
        { key: '穿搭', label: '穿搭', share: 35, color: null },
        { key: '娱乐', label: '娱乐', share: 0, color: null },
        { key: '美妆', label: '美妆', share: 40, color: null },
        { key: '美食', label: '美食', share: 90, color: null },
        { key: '旅行', label: '旅行', share: 12, color: null },
        { key: '教育', label: '教育', share: 3, color: null },
        { key: '运动', label: '运动', share: 8, color: null },
        { key: '摄影', label: '摄影', share: 2, color: null },
        { key: '音乐', label: '音乐', share: 1, color: null },
        { key: '情感', label: '情感', share: 4, color: null },
      ],
    }
    render(<PortraitCards t={t} profile={profile} />)
    // 前 8 截断说明（10 项取 8）。
    expect(screen.getByText(t('portrait.topNote', { top: 8, total: 10 }))).not.toBeNull()
    // 降序取前 8：美食 90 → 美妆 40 → 穿搭 35 → 旅行 12 → 运动 8 → 情感 4 → 教育 3 → 摄影 2；音乐（第 9）截断、娱乐（0）隐藏。
    const list = screen.getByText('美食').closest('ul')
    expect(list).not.toBeNull()
    expect(Array.from(list!.querySelectorAll('li')).map(li => li.textContent)).toEqual([
      '美食', '美妆', '穿搭', '旅行', '运动', '情感', '教育', '摄影',
    ])
    // 标签可见文本只含名称（不带百分比数字），占比仅进 aria。
    expect(screen.getByText('美食').textContent).toBe('美食')
    expect(screen.getByLabelText(t('portrait.sliceAria', { name: '美食', share: '90%' }))).not.toBeNull()
    expect(screen.queryByText('音乐')).toBeNull()
    expect(screen.queryByText('娱乐')).toBeNull()
  })
})

describe('趋势槽位与粉丝回退', () => {
  /** 昨日窗口响应：summary.window 单日 2026-11-29，趋势窗口仍是 7 天（11-23..11-29）。 */
  function yesterdayResponse(options: {
    summary?: Record<string, unknown>
    availability?: Record<string, unknown>
  } = {}): Record<string, unknown> {
    return {
      ...OVERVIEW_RESPONSE,
      window: 'yesterday',
      summary: {
        ...summaryWithout(''),
        window: { startDay: '2026-11-29', endDay: '2026-11-29' },
        trendWindow: { startDay: '2026-11-23', endDay: '2026-11-29' },
        ...options.summary,
      },
      ...(options.availability === undefined ? {} : { availability: options.availability }),
    }
  }

  /** aria 含观看系列名的热区按钮。 */
  const viewButtons = (): HTMLElement[] =>
    screen.getAllByRole('button').filter(button => button.getAttribute('aria-label')?.includes(en['chart.viewSeries']) === true)

  it('schema 投影 fansLatest：day 缺失/非法 → 整体 null；数值缺失 null 不补 0；缺失键 null', () => {
    const withFansLatest = (fansLatest: unknown): Record<string, unknown> => ({
      ...OVERVIEW_RESPONSE,
      summary: { ...summaryWithout(''), fansLatest },
    })
    expect(readAccountsOverview(withFansLatest({ day: '2026-11-28', fansCount: 1490, netRiseFansCount: 3 })).summary.fansLatest)
      .toEqual({ day: '2026-11-28', fansCount: 1490, netRiseFansCount: 3 })
    expect(readAccountsOverview(withFansLatest({ day: '2026-11-28' })).summary.fansLatest)
      .toEqual({ day: '2026-11-28', fansCount: null, netRiseFansCount: null })
    expect(readAccountsOverview(withFansLatest({ fansCount: 1490 })).summary.fansLatest).toBeNull()
    expect(readAccountsOverview(withFansLatest({ day: 42, fansCount: 1490 })).summary.fansLatest).toBeNull()
    // 旧服务端不返回该键：null，不报错。
    expect(readAccountsOverview(OVERVIEW_RESPONSE).summary.fansLatest).toBeNull()
    expect(readAccountsOverview({ status: 'ready' }).summary.fansLatest).toBeNull()
  })

  it('昨日窗口：7 槽点靠右——唯一热区在最右位、窗口外日无热区、空位无 x 轴标签、单点刻度全整数', async () => {
    mockOverview(yesterdayResponse({
      summary: {
        viewDaily: [
          { day: '2026-11-27', view_count: 99 },
          { day: '2026-11-28', view_count: 120 },
          { day: '2026-11-29', view_count: 1048 },
        ],
      },
    }))
    render(<OverviewHarness />)
    await waitFor(() => expect(screen.getByRole('button', { name: `2026-11-29 ${en['chart.viewSeries']} 1,048` })).not.toBeNull())
    // 槽位：窗口内 11-29 一行 + 左侧 6 个空位（无热区）；窗口外 11-27/11-28 不画。
    expect(viewButtons()).toHaveLength(1)
    expect(screen.queryByRole('button', { name: `2026-11-28 ${en['chart.viewSeries']} 120` })).toBeNull()
    expect(screen.queryByRole('button', { name: `2026-11-27 ${en['chart.viewSeries']} 99` })).toBeNull()
    // 点画在最右槽位（viewBox 宽 680、绘图区右缘 668 附近）。
    const svg = document.querySelector('svg')
    expect(svg).not.toBeNull()
    expect(Number(svg!.querySelector('circle')?.getAttribute('cx'))).toBeGreaterThan(640)
    // 空位行不产 x 轴日标签；末日 11-29 落在刻度位上照常出标签（唯一日标签）。
    const texts = Array.from(svg!.querySelectorAll('text')).map(node => node.textContent ?? '')
    expect(texts.filter(text => text.includes('-'))).toEqual(['11-29'])
    const ticks = texts.filter(text => !text.includes('-'))
    expect(ticks).toHaveLength(5)
    expect(new Set(ticks).size).toBe(5)
    expect(ticks).toContain('1,048')
    for (const tick of ticks) expect(tick).toMatch(/^-?[\d,]+$/u)
  })

  it('账号表现表列头更名「数据覆盖」（en Data coverage），旧「可用度 / Availability」不再出现', async () => {
    // 词条内容锁定（zh/en 成对改名；渲染侧 locale 走 en）。
    expect(zh['overview.col.availability']).toBe('数据覆盖')
    expect(en['overview.col.availability']).toBe('Data coverage')
    mockOverview(OVERVIEW_RESPONSE)
    render(<OverviewHarness />)
    await waitFor(() => expect(screen.getByText(en['overview.section.metrics'])).not.toBeNull())
    expect(screen.getByRole('columnheader', { name: en['overview.col.availability'] })).not.toBeNull()
    expect(screen.queryByRole('columnheader', { name: 'Availability' })).toBeNull()
  })

  it('近 7 天窗口：逐日 7 槽全画热区（不补空位），首点仍在绘图区左缘', async () => {
    mockOverview({
      ...OVERVIEW_RESPONSE,
      summary: {
        ...summaryWithout(''),
        window: { startDay: '2026-11-23', endDay: '2026-11-29' },
        viewDaily: Array.from({ length: 7 }, (_, index) => ({ day: `2026-11-2${3 + index}`, view_count: 100 + index })),
      },
    })
    render(<OverviewHarness />)
    await waitFor(() => expect(screen.getByRole('button', { name: `2026-11-29 ${en['chart.viewSeries']} 106` })).not.toBeNull())
    expect(viewButtons()).toHaveLength(7)
    expect(Number(document.querySelector('svg circle')?.getAttribute('cx'))).toBeLessThan(60)
  })

  it('昨日窗口 + fansLatest：净增粉/粉丝总数显示回退值与「最新至」脚注；粉丝趋势空态给滞后文案；窗口外不画点', async () => {
    mockOverview(yesterdayResponse({
      summary: {
        fans_totals: { rise_fans_count: null, leave_fans_count: null, net_rise_fans_count: null },
        followerTotalCount: null,
        fansLatest: { day: '2026-11-28', fansCount: 1490, netRiseFansCount: 3 },
        trendDaily: [{ day: '2026-11-28', fans_count: 1490 }],
        viewDaily: [{ day: '2026-11-28', view_count: 88 }],
        daysObserved: { account_metrics: 1, fans_trend: 0 },
      },
      availability: { account_metrics: 'ok', fans_trend: 'no_data' },
    }))
    render(<OverviewHarness />)
    await waitFor(() => expect(screen.getByText('+3')).not.toBeNull())
    // 两卡回退值 + 两处「最新至」脚注（en）；服务端 fans_trend no_data 不落空态。
    expect(screen.getByText('1,490')).not.toBeNull()
    expect(screen.getAllByText('Latest as of 2026-11-28')).toHaveLength(2)
    // 默认观看序列窗口内无点：空态仍是通用文案，滞后文案只给粉丝序列。
    expect(screen.queryByText('Follower data is available up to 2026-11-28')).toBeNull()
    // 窗口外的 11-28 观看点不画。
    expect(screen.queryByRole('button', { name: `2026-11-28 ${en['chart.viewSeries']} 88` })).toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: en['overview.trend.fans'] }))
    // 粉丝窗口内无点：空态文案改为「粉丝数据最新至 {day}」，窗口外的点不画。
    expect(screen.getByText('Follower data is available up to 2026-11-28')).not.toBeNull()
    expect(screen.queryByRole('button', { name: `2026-11-28 ${en['chart.fansSeries']} 1,490` })).toBeNull()
  })

  it('窗口值在时不显示「最新至」脚注（fansLatest 只在窗口缺失时生效）', async () => {
    mockOverview({
      ...OVERVIEW_RESPONSE,
      summary: { ...summaryWithout(''), fansLatest: { day: '2026-11-28', fansCount: 1490, netRiseFansCount: 3 } },
    })
    render(<OverviewHarness />)
    await waitFor(() => expect(screen.getAllByText('+5').length).toBe(2))
    expect(screen.queryByText(/Latest as of/u)).toBeNull()
  })

  it('fansLatest 缺失：昨日窗口粉丝两卡与趋势空态维持「未采集数据」', async () => {
    mockOverview(yesterdayResponse({
      summary: {
        fans_totals: { rise_fans_count: null, leave_fans_count: null, net_rise_fans_count: null },
        followerTotalCount: null,
        trendDaily: [{ day: '2026-11-28', fans_count: 1490 }],
        viewDaily: [{ day: '2026-11-28', view_count: 88 }],
        daysObserved: { account_metrics: 1, fans_trend: 0 },
      },
      availability: { account_metrics: 'ok', fans_trend: 'no_data' },
    }))
    render(<OverviewHarness />)
    await waitFor(() => expect(screen.getAllByText('Not collected').length).toBeGreaterThanOrEqual(2))
    fireEvent.click(screen.getByRole('tab', { name: en['overview.trend.fans'] }))
    expect(screen.getAllByText('Not collected').length).toBeGreaterThanOrEqual(2)
    expect(screen.queryByText('Follower data is available up to 2026-11-28')).toBeNull()
  })

  it('fansLatest 两值全 null：粉丝趋势空态仍是通用「未采集数据」，不出滞后文案', async () => {
    mockOverview(yesterdayResponse({
      summary: {
        fans_totals: { rise_fans_count: null, leave_fans_count: null, net_rise_fans_count: null },
        followerTotalCount: null,
        fansLatest: { day: '2026-11-28', fansCount: null, netRiseFansCount: null },
        trendDaily: [{ day: '2026-11-28', fans_count: 1490 }],
        viewDaily: [{ day: '2026-11-28', view_count: 88 }],
        daysObserved: { account_metrics: 1, fans_trend: 0 },
      },
      availability: { account_metrics: 'ok', fans_trend: 'no_data' },
    }))
    render(<OverviewHarness />)
    await waitFor(() => expect(screen.getAllByText('Not collected').length).toBeGreaterThanOrEqual(2))
    fireEvent.click(screen.getByRole('tab', { name: en['overview.trend.fans'] }))
    expect(screen.queryByText('Follower data is available up to 2026-11-28')).toBeNull()
    expect(screen.getAllByText('Not collected').length).toBeGreaterThanOrEqual(2)
  })

  it('自定义 3 天窗口：4 个空位 + 3 个窗口日，点靠右，空位无 x 轴标签', async () => {
    mockOverview(yesterdayResponse({
      summary: {
        window: { startDay: '2026-11-27', endDay: '2026-11-29' },
        viewDaily: [
          { day: '2026-11-27', view_count: 10 },
          { day: '2026-11-28', view_count: 20 },
          { day: '2026-11-29', view_count: 30 },
        ],
      },
    }))
    render(<OverviewHarness />)
    await waitFor(() => expect(screen.getByRole('button', { name: `2026-11-29 ${en['chart.viewSeries']} 30` })).not.toBeNull())
    expect(viewButtons()).toHaveLength(3)
    // 7 槽中窗口日占第 5–7 槽（viewBox 宽 680）：首点远离左缘。
    expect(Number(document.querySelector('svg circle')?.getAttribute('cx'))).toBeGreaterThan(450)
    // x 轴 5 等分刻度位落在第 5、7 槽（两个窗口日）；4 个空位不出标签。
    const texts = Array.from(document.querySelector('svg')!.querySelectorAll('text')).map(node => node.textContent ?? '')
    expect(texts.filter(text => text.includes('-'))).toEqual(['11-27', '11-29'])
  })

  it('近 30 天窗口：30 行逐日全画、不补空位，首点在绘图区左缘', async () => {
    const start = Date.UTC(2026, 9, 31)
    mockOverview({
      ...OVERVIEW_RESPONSE,
      summary: {
        ...summaryWithout(''),
        window: { startDay: '2026-10-31', endDay: '2026-11-29' },
        viewDaily: Array.from({ length: 30 }, (_, index) => ({
          day: new Date(start + index * 86_400_000).toISOString().slice(0, 10),
          view_count: 100 + index,
        })),
      },
    })
    render(<OverviewHarness />)
    await waitFor(() => expect(screen.getByRole('button', { name: `2026-11-29 ${en['chart.viewSeries']} 129` })).not.toBeNull())
    expect(viewButtons()).toHaveLength(30)
    expect(Number(document.querySelector('svg circle')?.getAttribute('cx'))).toBeLessThan(60)
  })

  it('窗口起止倒置 / 起止缺失：不裁剪不补位，服务端行原样全画', async () => {
    const viewDaily = [
      { day: '2026-11-27', view_count: 1 },
      { day: '2026-11-28', view_count: 2 },
      { day: '2026-11-29', view_count: 3 },
    ]
    let view = render(<OverviewHarness />)
    for (const window of [{ startDay: '2026-11-29', endDay: '2026-11-27' }, { startDay: 'not-a-day', endDay: '2026-11-29' }, null]) {
      mockOverview(yesterdayResponse({ summary: { window, viewDaily } }))
      view.unmount()
      view = render(<OverviewHarness />)
      await waitFor(() => expect(screen.getByRole('button', { name: `2026-11-29 ${en['chart.viewSeries']} 3` })).not.toBeNull())
      expect(viewButtons()).toHaveLength(3)
      expect(Number(document.querySelector('svg circle')?.getAttribute('cx'))).toBeLessThan(60)
    }
  })
})

describe('WorkbenchPage 五 tab（总览与报表均已接入，全部可用）', () => {
  it('账号总览 tab 可切换：点击渲染 OverviewPage；报表 tab 同样已启用（无置灰提示）', async () => {
    mockOverview(OVERVIEW_RESPONSE)
    render(<WorkbenchPage t={t} locale={locale} stores={stores} />)
    const navTabs = screen.getAllByRole('tab').filter(tab => tab.closest('[role="tablist"]')?.getAttribute('aria-label') === en.panel)
    expect(navTabs.map(tab => tab.textContent)).toEqual([
      en['tab.works'], en['tab.overview'], en['tab.rewrite'], en['tab.hotboard'], en['tab.report'],
    ])
    // 五 tab 全部可用：任何 tab 的 label 内都没有置灰提示（span[title]）。
    const reportTab = screen.getByRole('tab', { name: en['tab.report'] })
    expect(reportTab.querySelector('span[title]')).toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: en['tab.overview'] }))
    await waitFor(() => expect(screen.getByRole('tab', { name: en['tab.overview'] }).getAttribute('aria-selected')).toBe('true'))
    await waitFor(() => expect(screen.getByText(en['overview.section.accounts'])).not.toBeNull())
    expect(apiMock.hostAction).toHaveBeenCalledWith('overview.accounts', { window: 'last_7d', sort: 'imp' })
    // 切回账号作品页：总览筛选态保留在 ui（切 tab 不重置由 reducer 承担）。
    fireEvent.click(screen.getByRole('tab', { name: en['tab.works'] }))
    expect(screen.getByRole('tab', { name: en['tab.works'] }).getAttribute('aria-selected')).toBe('true')
  })
})
