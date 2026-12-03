/**
 * 账号总览页（多账号数据汇总，xhs-accounts-overview §2.7；对照视频号
 * OverviewPage 裁剪）：筛选条（账号 / 时间窗含自定义起止 / 排序）→ 汇总 KPI 6 卡
 * （空态「未采集数据」）→ 趋势图「观看 / 粉丝」切换（随筛选的时间窗与账号
 * 变化，默认观看；两条序列共用同一套槽位并按筛选窗口出图：≥ 7 天逐日一行、
 * < 7 天固定 7 槽靠右（左侧空位），粉丝 trendDaily、观看 viewDaily 同一日轴；
 * 切换只换序列不重新请求）→ 账号表现
 * 表（行点击 / Enter 选中）→ 单账号下钻（选中后展开：观看来源与观看时段
 * 两张卡（账号级观众快照，窗口选取见 pickAudienceSnapshot）左右并列 + 画像
 * 四维 2×2）。
 * 数据一次取多账号 + 合计趋势（overview.accounts：accountId 非空时 Host 并发
 * 合并 accountDetail）；画像仅单账号模式拉取（fans.profile.get）。缺失不补
 * 0；筛选键缓存（切回即时渲染 + 后台刷新）+ 请求代次与筛选键双重守卫；自定义
 * 日期空值不提交、越界纠偏只触发一次请求。
 * @module
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { SegmentedControl, Tag } from '@deepseek-ai/dsh-client-ui-primitives/client'
import {
  ChartFrame, ChartLegend, DataCard, DataState, FilterBar,
  FilterMenu, KpiCard, LineTrendChart,
  type FilterChip, type LineRow,
} from '@yootun/dsh-client-ui-kit'
// 与 api.ts 同一 kit 叶子路径：HostActionError 须与 hostAction 抛出的类同源，instanceof 才成立。
import { HostActionError } from '@yootun/dsh-client-ui-kit/src/host-action.ts'
import { hostAction } from './api.ts'
import type { AccountRow } from './accounts-machine.ts'
import {
  COVERED_REASON_KEYS, formatCount, formatDelta, reasonText,
  type Translate,
} from './format.ts'
import css from './workbench.module.css'
import { PortraitCards } from './PortraitCards.tsx'
import { ShareDonut } from './share-charts.tsx'
import { ViewPeriodChart } from './view-period-chart.tsx'
import {
  readAccountsOverview, readFansProfile,
  type XhsAccountAudienceSnapshot, type XhsAccountDetail, type XhsAccountsOverviewData,
  type XhsAccountsOverviewRow, type XhsFansProfile,
} from './schema.ts'

type LoadState = 'loading' | 'ready' | 'empty' | 'error' | 'partial'
/** 画像区状态（hidden = 全部账号模式不拉取画像）。 */
type ProfileState = 'loading' | 'ready' | 'empty' | 'error' | 'hidden'

export type TimeWindow = 'yesterday' | 'last_7d' | 'last_30d' | 'custom'
export type OverviewSort = 'imp' | 'view' | 'like' | 'net_fans' | 'followers' | 'works'

/** 总览筛选态（页面级持有，切 tab 保留）。 */
export interface OverviewFilters {
  accountId: string
  window: TimeWindow
  /** null = 尚未初始化（首次切 custom 时填昨日）；'' = 用户清空（不提交）。 */
  customFrom: string | null
  customTo: string | null
  sort: OverviewSort
}

/** 缺省筛选：全部账号 / last_7d / 按曝光（服务端 §2.4 默认排序）。 */
export const DEFAULT_OVERVIEW_FILTERS: OverviewFilters = {
  accountId: '', window: 'last_7d', customFrom: null, customTo: null, sort: 'imp',
}

export interface OverviewPageProps {
  t: Translate
  localeTag: string
  filters: OverviewFilters
  onFiltersChange: (filters: OverviewFilters) => void
  /** 账号列表（accounts.list 投影；供筛选下拉项与账号 chip 昵称，Host 已剔除远端墓碑行）。 */
  accounts: AccountRow[]
}

/** 缓存条目上限（超出按插入顺序淘汰）。 */
const CACHE_LIMIT = 32

/** 筛选键（缓存键与竞态守卫共用；五段字符串，非 custom 时日期为空串）。 */
function filterKeyOf(filters: OverviewFilters): string {
  return [
    filters.accountId, filters.window, filters.customFrom ?? '', filters.customTo ?? '',
    filters.sort,
  ].join('|')
}

/** 筛选态 → host action 请求参数：日期仅 custom 且两端齐备时透传。 */
function requestArgsOf(filters: OverviewFilters): Record<string, unknown> {
  const args: Record<string, unknown> = { window: filters.window, sort: filters.sort }
  if (filters.accountId !== '') args.accountId = filters.accountId
  if (filters.window === 'custom' && filters.customFrom !== null && filters.customTo !== null
    && filters.customFrom !== '' && filters.customTo !== '') {
    args.fromDay = filters.customFrom
    args.toDay = filters.customTo
  }
  return args
}

/** custom 窗口两端是否齐备（任一为空不发请求，保留上次渲染数据）。 */
function customRangeComplete(filters: OverviewFilters): boolean {
  return filters.window !== 'custom'
    || (filters.customFrom !== null && filters.customTo !== null
      && filters.customFrom !== '' && filters.customTo !== '')
}

/** 汇总响应 → 页面状态（partial 有值为 partial；no_data / 空集为 empty）。 */
function overviewStateOf(data: XhsAccountsOverviewData): LoadState {
  const { summary } = data
  if (summary.accountCount === 0) return 'empty'
  const metrics = summary.availability.account_metrics
  const fans = summary.availability.fans_trend
  if (metrics === 'no_data' && fans === 'no_data') return 'empty'
  if (metrics === 'partial' || fans === 'partial') return 'partial'
  return 'ready'
}

/** 服务端 availability 取值 → 卡片状态。 */
function serverState(value: string | null, hasData: boolean): LoadState {
  if (value === 'partial') return hasData ? 'partial' : 'empty'
  if (value === 'no_data') return 'empty'
  return hasData ? 'ready' : 'empty'
}

/** KPI 卡状态：加载/错误优先；partial 有值按 ready 直排，缺失按 empty。 */
function kpiState(cardState: LoadState, value: number | null): LoadState {
  if (cardState === 'ready' || cardState === 'partial') return value === null ? 'empty' : 'ready'
  return cardState
}

/** 图表卡状态：partial 有数据按 ready 呈现，空态归 empty。 */
function chartState(state: LoadState, hasData: boolean): LoadState {
  if (state === 'partial') return hasData ? 'ready' : 'empty'
  if (state === 'ready') return hasData ? 'ready' : 'empty'
  return state
}

/** 取两日中较早者（字典序即日期序；空值让位）。 */
function minDay(left: string | null, right: string): string {
  return left !== null && left !== '' && left < right ? left : right
}

/** 起止日闭区间的天数（缺失或非法返回 null）。 */
function dayCountOf(startDay: string | null, endDay: string | null): number | null {
  if (startDay === null || endDay === null) return null
  const startMs = Date.parse(`${startDay}T00:00:00Z`)
  const endMs = Date.parse(`${endDay}T00:00:00Z`)
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return null
  return Math.round((endMs - startMs) / 86_400_000) + 1
}

/** 账号总览页组件。 */
export function OverviewPage(props: OverviewPageProps): ReactNode {
  const t = props.t
  const filters = props.filters
  const [data, setData] = useState<XhsAccountsOverviewData | null>(null)
  const [overviewState, setOverviewState] = useState<LoadState>('loading')
  /** 总览加载失败的稳定 reason（HostActionError.code）；成功 / 缓存命中即清空。 */
  const [errorReason, setErrorReason] = useState<string | null>(null)
  const [profile, setProfile] = useState<XhsFansProfile | null>(null)
  const [profileState, setProfileState] = useState<ProfileState>('hidden')
  const [refreshing, setRefreshing] = useState(false)
  const seqRef = useRef(0)
  /** 发起请求时的筛选键：响应回来时筛选键已变即丢弃（A→B→A 快速切换防回写）。 */
  const requestKeyRef = useRef('')
  /** 筛选键 → 最近真实响应（切回即时渲染 + 后台刷新；仅内存）。 */
  const cacheRef = useRef(new Map<string, XhsAccountsOverviewData>())
  /** 账号集合签名：新增 / 删除账号即视为缓存失效（与 wx OverviewPage 同构）。 */
  const accountsKeyRef = useRef('')
  const accountsKey = props.accounts.map(row => row.accountId).join(',')
  if (accountsKeyRef.current !== accountsKey) {
    accountsKeyRef.current = accountsKey
    cacheRef.current.clear()
  }

  const load = useCallback(async (current: OverviewFilters): Promise<void> => {
    const key = filterKeyOf(current)
    // custom 两端不齐备：不发请求，保留上次渲染。
    if (!customRangeComplete(current)) return
    const seq = ++seqRef.current
    requestKeyRef.current = key
    const cached = cacheRef.current.get(key)
    if (cached !== undefined) {
      // 同筛选键缓存命中：即时渲染缓存值（ready），后台刷新期间淡化。
      setData(cached)
      setOverviewState(overviewStateOf(cached))
      setErrorReason(null)
      setRefreshing(true)
    } else {
      // 无缓存：清空已渲染值进 loading（旧筛选数值不得在新筛选名下展示）。
      setData(null)
      setOverviewState('loading')
    }
    const single = current.accountId !== ''
    setProfileState(single ? 'loading' : 'hidden')
    if (!single) setProfile(null)
    try {
      const res = await hostAction('overview.accounts', requestArgsOf(current))
      if (seqRef.current !== seq || requestKeyRef.current !== key) return
      const next = readAccountsOverview(res)
      cacheRef.current.set(key, next)
      while (cacheRef.current.size > CACHE_LIMIT) {
        const oldest = cacheRef.current.keys().next().value
        if (oldest === undefined) break
        cacheRef.current.delete(oldest)
      }
      setErrorReason(null)
      setData(next)
      setOverviewState(overviewStateOf(next))
    } catch (error: unknown) {
      if (seqRef.current !== seq || requestKeyRef.current !== key) return
      // 失败丢已渲染值进 error，不保留陈旧数据（ACCOUNT_NOT_FOUND / INVALID_TIME_WINDOW 等同）。
      setData(null)
      setOverviewState('error')
      // 稳定 reason 供失败原因提示行；hostAction 承诺只抛 HostActionError，其余按无 reason 处理。
      setErrorReason(error instanceof HostActionError && error.code !== '' ? error.code : null)
    }
    if (!single) {
      setRefreshing(false)
      return
    }
    try {
      const res = await hostAction('fans.profile.get', { accountId: current.accountId })
      if (seqRef.current !== seq || requestKeyRef.current !== key) return
      const nextProfile = readFansProfile(res)
      setProfile(nextProfile)
      setProfileState(nextProfile !== null ? 'ready' : 'empty')
    } catch {
      if (seqRef.current !== seq || requestKeyRef.current !== key) return
      setProfile(null)
      setProfileState('error')
    } finally {
      if (seqRef.current === seq) setRefreshing(false)
    }
  }, [])

  useEffect(() => {
    void load(filters)
  }, [filters, load])

  /** 单次筛选更新入口（联动纠偏在此完成，保证一次 setState 一次请求）。 */
  const updateFilters = useCallback((next: OverviewFilters): void => {
    props.onFiltersChange(next)
  }, [props])

  /** 表格行选中：账号筛选同步（单次 setState）。 */
  const selectAccountFromRow = useCallback((accountId: string): void => {
    updateFilters({ ...filters, accountId })
  }, [filters, updateFilters])

  /** 自定义日期修改（联动）：越界纠偏 + 空值不提交，单次 setState。 */
  const applyCustomRange = useCallback((key: 'customFrom' | 'customTo', value: string): void => {
    if (value === '') {
      // 清空：受控值记为空串但不提交（不发请求），直到两端都合法才发。
      updateFilters({ ...filters, [key]: '' })
      return
    }
    if (key === 'customFrom') {
      // 修改起始致 from > to → 截止跟随为新起始。
      const customTo = filters.customTo !== null && filters.customTo !== '' && value > filters.customTo ? value : filters.customTo
      updateFilters({ ...filters, customFrom: value, customTo })
      return
    }
    // 修改截止致 to < from → 起始跟随为新截止。
    const customFrom = filters.customFrom !== null && filters.customFrom !== '' && value < filters.customFrom ? value : filters.customFrom
    updateFilters({ ...filters, customTo: value, customFrom })
  }, [filters, updateFilters])

  /** 时间窗切换：custom 首次进入补昨日初值；切回枚举保留已填值。 */
  const changeWindow = useCallback((window: TimeWindow): void => {
    if (window !== 'custom') {
      updateFilters({ ...filters, window })
      return
    }
    const yesterday = recentDay()
    const customFrom = filters.customFrom === null || filters.customFrom === '' ? yesterday : filters.customFrom
    const customTo = filters.customTo === null || filters.customTo === '' ? yesterday : filters.customTo
    updateFilters({ ...filters, window, customFrom, customTo })
  }, [filters, updateFilters])

  const retry = (): void => { void load(filters) }
  const yesterday = recentDay()
  const windowLabel = filters.window === 'custom'
    ? (filters.customFrom ?? '') !== '' && (filters.customTo ?? '') !== ''
      ? t('overview.range.custom', { from: filters.customFrom ?? '', to: filters.customTo ?? '' })
      // 任一端为空（用户清空中）：chip 回退「自定义」，不显示悬空的半截区间。
      : t('overview.window.custom')
    : t(`overview.window.${filters.window}` as 'overview.window.yesterday')

  const summary = data?.summary ?? null
  const detail: XhsAccountDetail | null = data?.accountDetail ?? null
  // ① 6 卡数据源：全部账号取 summary（单账号选中时即为该账号的窗口指标，下钻不重复出指标卡）。
  const totals = summary !== null && summary.accountCount !== 0 ? summary.totals : null
  const fansTotals = summary?.fans_totals ?? null
  const followerTotalCount = summary?.followerTotalCount ?? null
  const summaryAvailability = summary?.availability ?? null
  // 粉丝回退（fansLatest）：小红书粉丝源比账号指标滞后一天，窗口值缺失而回退
  // 值在时两卡显示回退值并给「最新至 {day}」脚注；两处都没有维持「未采集数据」。
  const fansLatest = summary?.fansLatest ?? null
  /** fansLatest 至少带一个可用值；两值全 null 时各处回退与滞后文案都不生效。 */
  const fansLatestWithValues = fansLatest !== null
    && (fansLatest.netRiseFansCount !== null || fansLatest.fansCount !== null)
    ? fansLatest
    : null
  const netRiseWindow = fansTotals?.net_rise_fans_count ?? null
  const netRiseValue = netRiseWindow ?? fansLatest?.netRiseFansCount ?? null
  const followersValue = followerTotalCount ?? fansLatest?.fansCount ?? null
  const metricsHasData = totals !== null
    && (totals.imp_count !== null || totals.view_count !== null || totals.work_count !== null)
  const metricsState = overviewState === 'loading'
    ? 'loading'
    : overviewState === 'error'
      ? 'error'
      : serverState(summaryAvailability?.account_metrics ?? null, metricsHasData)
  const fansHasData = (fansTotals !== null
    && (fansTotals.net_rise_fans_count !== null || fansTotals.rise_fans_count !== null
      || fansTotals.leave_fans_count !== null || followerTotalCount !== null))
    || fansLatestWithValues !== null
  const fansServerState = serverState(summaryAvailability?.fans_trend ?? null, fansHasData)
  // 回退值在而服务端窗口报 no_data：卡片不落空态（按 partial 呈现，kpiState 由
  // 回退值非空收敛为 ready）；回退值也缺失时维持 empty。
  const fansCardsState = overviewState === 'loading'
    ? 'loading'
    : overviewState === 'error'
      ? 'error'
      : fansServerState === 'empty' && fansHasData ? 'partial' : fansServerState
  /** 回退生效（窗口值缺失而 fansLatest 有对应值）时 KPI 卡脚注「最新至 {day}」。 */
  const fansLatestFootnote = (windowValue: number | null, fallbackValue: number | null): string | undefined =>
    windowValue === null && fallbackValue !== null && fansLatest !== null
      ? t('overview.fansLatestAt', { day: fansLatest.day })
      : undefined
  const netRiseFootnote = fansLatestFootnote(netRiseWindow, netRiseValue)
  const followersFootnote = fansLatestFootnote(followerTotalCount, followersValue)

  // ② 趋势图「观看 / 粉丝」切换（随筛选的时间窗与账号变化，默认观看）。两条序列
  // 都取 summary：服务端按 max(窗口天数, 7) 给趋势行，这里按筛选窗口
  // summary.window 出槽位——窗口 < 7 天固定 7 槽、窗口日靠右、左侧补空位
  // （昨日即最右侧单点）；≥ 7 天逐日一行与趋势窗口同界；缺失日 null 断线。
  // 旧服务端不返回 viewDaily 时观看序列为空、落空态；窗口起止日缺失时不裁剪
  // 不补位。
  const trendStart = summary?.window.startDay ?? null
  const trendEnd = summary?.window.endDay ?? null
  const trendRows: LineRow[] = useMemo(() => {
    if (summary === null) return []
    return slottedTrendRows(summary.trendDaily, row => row.fans_count, trendStart, trendEnd)
  }, [summary, trendStart, trendEnd])
  const viewTrendRows: LineRow[] = useMemo(() => {
    if (summary === null) return []
    return slottedTrendRows(summary.viewDaily, row => row.view_count, trendStart, trendEnd)
  }, [summary, trendStart, trendEnd])
  const trendLabel = trendStart !== null && trendEnd !== null
    ? trendStart === trendEnd
      ? trendStart.slice(5)
      : `${trendStart.slice(5)} – ${trendEnd.slice(5)}`
    : windowLabel
  // 序列选择（页面局部态）：默认观看；切窗口 / 换账号不重置，序列随同一响应切换。
  const [trendSeries, setTrendSeries] = useState<'views' | 'fans'>('views')
  const seriesIsViews = trendSeries === 'views'
  const seriesRows = seriesIsViews ? viewTrendRows : trendRows
  const seriesHasData = seriesRows.some(row => row.value !== null)
  const seriesLabel = seriesIsViews ? t('chart.viewSeries') : t('chart.fansSeries')
  // 序列级状态：观看随 account_metrics、粉丝随 fans_trend 的行可用度；无任何有效
  // 点呈「未采集」空态（不换数据源兜底）。
  const seriesAvailability = seriesIsViews
    ? (summaryAvailability?.account_metrics ?? null)
    : (summaryAvailability?.fans_trend ?? null)
  const trendPartial = seriesAvailability === 'partial' && seriesHasData
  const trendState = overviewState === 'loading'
    ? 'loading'
    : overviewState === 'error'
      ? 'error'
      : chartState(serverState(seriesAvailability, seriesHasData), seriesHasData)
  // 粉丝序列窗口内无点而 fansLatest 在：空态文案改为「粉丝数据最新至 {day}」
  //（趋势图不画窗口外的点，回退只进文案不进图）；观看序列空态不受影响。
  const trendEmptyLabel = !seriesIsViews && !seriesHasData && fansLatestWithValues !== null
    ? t('overview.fansTrendLatestAt', { day: fansLatestWithValues.day })
    : t('overview.notCollected')

  // chips：时间窗恒显示；账号 / 排序按偏离缺省显示。
  const chips: FilterChip[] = []
  if (filters.accountId !== '') {
    const picked = props.accounts.find(row => row.accountId === filters.accountId)
    chips.push({
      id: 'account',
      label: t('overview.chip.account', { value: picked?.nickname ?? filters.accountId }),
      onClear: () => { selectAccountFromRow('') },
    })
  }
  chips.push({
    id: 'window',
    label: t('overview.chip.window', { value: windowLabel }),
    onClear: () => {
      // 清除时间窗 chip → 回 last_7d 且清空自定义日期。
      updateFilters({ ...filters, window: 'last_7d', customFrom: null, customTo: null })
    },
  })
  if (filters.sort !== 'imp') {
    chips.push({
      id: 'sort',
      label: t('overview.chip.sort', { value: t(`overview.sort.${filters.sort}` as 'overview.sort.imp') }),
      onClear: () => { updateFilters({ ...filters, sort: 'imp' }) },
    })
  }

  const windowItems = [
    { id: 'yesterday', label: t('overview.window.yesterday') },
    { id: 'last_7d', label: t('overview.window.last_7d') },
    { id: 'last_30d', label: t('overview.window.last_30d') },
    { id: 'custom', label: t('overview.window.custom') },
  ]
  const accountLabel = t('overview.filter.account')
  const accountItems = [
    { id: '', label: t('overview.filter.account.all') },
    ...props.accounts.map(row => ({ id: row.accountId, label: row.nickname ?? row.accountId })),
  ]
  const sortLabel = t('overview.filter.sort')
  const sortItems = (['imp', 'view', 'like', 'net_fans', 'followers', 'works'] as const).map(id => ({
    id,
    label: t(`overview.sort.${id}` as 'overview.sort.imp'),
  }))
  const locale = props.localeTag
  const accountsTotal = summary?.accountTotal ?? data?.rows.length ?? 0
  const rows = data?.rows ?? []
  const windowDays = dayCountOf(summary?.window.startDay ?? null, summary?.window.endDay ?? null)
  const metricsFootnote = metricsState === 'partial' && summary !== null
    ? `${t('overview.dataSource')} · ${t('overview.availability.partial', {
        observed: summary.daysObserved.account_metrics ?? 0,
        expected: windowDays ?? 0,
      })}`
    : t('overview.dataSource')
  const netTone = (tone: 'up' | 'down' | 'flat'): string | undefined =>
    tone === 'up' ? css.deltaUp : tone === 'down' ? css.deltaDown : undefined
  /** 行级可用度 → 文案（ok / partial 带 observed/expected / no_data）。 */
  const availabilityText = (row: XhsAccountsOverviewRow): string => {
    if (row.metrics.rowAvailability === 'ok' && row.fans_trend.rowAvailability === 'ok') return t('overview.availability.full')
    if (row.metrics.rowAvailability === 'no_data' && row.fans_trend.rowAvailability === 'no_data') return t('overview.availability.none')
    // 至少一源非 ok：以非 ok 源（partial 优先于 no_data 的已采天数）表达 observed/expected。
    const partial = row.metrics.rowAvailability === 'ok' ? row.fans_trend : row.metrics
    return t('overview.availability.partial', { observed: partial.daysObserved ?? 0, expected: partial.daysExpected ?? 0 })
  }
  /** 失败原因提示：稳定码全集内的已知 reason 出专有文案（附原码）；缺失 / 未知码不提示，保持通用失败态。 */
  const errorHint = overviewState === 'error' && errorReason !== null
    && Object.hasOwn(COVERED_REASON_KEYS, errorReason)
    ? reasonText(errorReason, t)
    : null

  return (
    <div className={css.overviewBody}>
      <FilterBar
        chips={chips}
        onClearAll={() => { props.onFiltersChange({ ...DEFAULT_OVERVIEW_FILTERS }) }}
      >
        <FilterMenu
          label={accountLabel}
          visibleLabel={accountLabel}
          currentLabel={filters.accountId === ''
            ? t('overview.filter.account.all')
            : props.accounts.find(row => row.accountId === filters.accountId)?.nickname ?? filters.accountId}
          items={accountItems}
          selectedId={filters.accountId}
          onSelect={selectAccountFromRow}
        />
        <FilterMenu
          label={t('overview.filter.window')}
          visibleLabel={t('overview.filter.window')}
          currentLabel={windowLabel}
          items={windowItems}
          selectedId={filters.window}
          onSelect={id => { changeWindow(id as TimeWindow) }}
        />
        {filters.window === 'custom' && (
          <span className={css.customRange}>
            <input
              type='date'
              className={css.dateInput}
              aria-label={t('overview.filter.customFrom')}
              value={filters.customFrom ?? ''}
              max={minDay(filters.customTo, yesterday)}
              onChange={event => { applyCustomRange('customFrom', event.target.value) }}
            />
            <span className={css.customRangeDash} aria-hidden='true'>-</span>
            <input
              type='date'
              className={css.dateInput}
              aria-label={t('overview.filter.customTo')}
              value={filters.customTo ?? ''}
              min={filters.customFrom ?? undefined}
              max={yesterday}
              onChange={event => { applyCustomRange('customTo', event.target.value) }}
            />
          </span>
        )}
        <FilterMenu
          label={sortLabel}
          visibleLabel={sortLabel}
          currentLabel={t(`overview.sort.${filters.sort}` as 'overview.sort.imp')}
          items={sortItems}
          selectedId={filters.sort}
          onSelect={id => { updateFilters({ ...filters, sort: id as OverviewSort }) }}
        />
      </FilterBar>
      {/* 失败原因提示行（与下方 DataState 错误空态并存：一行专有原因 + 重试按钮），
          超长自定义窗口被拒（INVALID_TIME_WINDOW）等场景不再只有通用「加载失败」。 */}
      {errorHint !== null && (
        <p className={css.errorReasonHint} role='status'>{errorHint}</p>
      )}
      {/* ① 汇总 KPI 6 卡（第 2 单采集入库后有值；缺失键显示「—」不显示 0）。 */}
      <DataState
        state={metricsState === 'ready' || metricsState === 'partial' || metricsState === 'empty' ? 'ready' : metricsState}
        shape='block'
        onRetry={retry}
      >
        <section className={css.tabBody} aria-label={t('overview.section.metrics')}>
          <DataCard
            title={t('overview.section.metrics')}
            description={accountsTotal === 1
              ? t('overview.section.accountsCountOne')
              : t('overview.section.accountsCount', { count: accountsTotal })}
            state='ready'
            footnote={metricsFootnote}
          >
            <div className={css.refreshDim} data-refreshing={refreshing || undefined}>
              <div className={css.kpiGrid6}>
                <KpiCard
                  label={t('kpi.imp')}
                  value={formatCount(totals?.imp_count ?? null, locale)}
                  state={kpiState(metricsState, totals?.imp_count ?? null)}
                  onRetry={retry}
                  emptyLabel={t('overview.notCollected')}
                />
                <KpiCard
                  label={t('kpi.view')}
                  value={formatCount(totals?.view_count ?? null, locale)}
                  state={kpiState(metricsState, totals?.view_count ?? null)}
                  onRetry={retry}
                  emptyLabel={t('overview.notCollected')}
                />
                <KpiCard
                  label={t('kpi.like')}
                  value={formatCount(totals?.like_count ?? null, locale)}
                  state={kpiState(metricsState, totals?.like_count ?? null)}
                  onRetry={retry}
                  emptyLabel={t('overview.notCollected')}
                />
                <KpiCard
                  label={t('kpi.collect')}
                  value={formatCount(totals?.collect_count ?? null, locale)}
                  state={kpiState(metricsState, totals?.collect_count ?? null)}
                  onRetry={retry}
                  emptyLabel={t('overview.notCollected')}
                />
                <KpiCard
                  label={t('kpi.netFans')}
                  value={<span className={netTone(formatDelta(netRiseValue, locale).tone)}>{formatDelta(netRiseValue, locale).text}</span>}
                  state={kpiState(fansCardsState, netRiseValue)}
                  onRetry={retry}
                  emptyLabel={t('overview.notCollected')}
                  {...(netRiseFootnote !== undefined ? { footnote: netRiseFootnote } : {})}
                />
                <KpiCard
                  label={t('kpi.fansTotal')}
                  value={formatCount(followersValue, locale)}
                  state={kpiState(fansCardsState, followersValue)}
                  onRetry={retry}
                  emptyLabel={t('overview.notCollected')}
                  {...(followersFootnote !== undefined ? { footnote: followersFootnote } : {})}
                />
              </div>
              {metricsState === 'empty' && (
                <p className={css.sidebarHint} role='status'>{t('overview.notCollected')}</p>
              )}
              {metricsState === 'partial' && (
                <p className={css.sidebarHint} role='status'>{t('overview.metricsPartial')}</p>
              )}
            </div>
          </DataCard>
        </section>
      </DataState>
      {/* ② 趋势图「观看 / 粉丝」切换：随筛选的时间窗与账号变化，默认观看；切换只换序列不重新请求。 */}
      <ChartFrame
        title={seriesIsViews
          ? t('chart.viewTrendRange', { range: trendLabel })
          : t('chart.fansTrendRange', { range: trendLabel })}
        ariaLabel={seriesIsViews ? t('chart.viewTrendAria') : t('chart.fansTrendAria')}
        height='fit'
        state={trendState}
        emptyLabel={trendEmptyLabel}
        onRetry={retry}
        legend={
          <span className={css.trendSeriesArea}>
            <SegmentedControl
              id='xhs-overview-trend-series'
              value={trendSeries}
              options={[
                { value: 'views', label: t('overview.trend.views') },
                { value: 'fans', label: t('overview.trend.fans') },
              ]}
              onChange={setTrendSeries}
              label={t('overview.trend.metric')}
            />
            <ChartLegend items={[{ id: seriesIsViews ? 'view-count' : 'fans-total', label: seriesLabel, color: '--yt-chart-1' }]} />
          </span>
        }
        footnote={trendPartial ? `${t('overview.dataSource')} · ${t('overview.metricsPartial')}` : t('overview.dataSource')}
      >
        {seriesHasData && (
          <div className={css.refreshDim} data-refreshing={refreshing || undefined}>
            <LineTrendChart
              rows={seriesRows}
              seriesLabel={seriesLabel}
              localeTag={locale}
              emptyText={t('chart.trendEmpty')}
              singleHint={t('chart.trendSingleHint')}
            />
          </div>
        )}
      </ChartFrame>
      {/* ③ 账号表现表（服务端已按 sort 排序；行点击 / Enter 选中账号）。 */}
      <DataCard
        title={t('overview.section.accounts')}
        description={filters.accountId !== ''
          ? t('overview.section.accountsCountOne')
          : t('overview.section.accountsCount', { count: summary?.accountCount ?? rows.length })}
        state='ready'
        footnote={t('overview.followersSumNote')}
      >
        {rows.length === 0 ? (
          <p className={css.sidebarHint}>{overviewState === 'loading' ? t('state.loading') : t('overview.empty.noAccounts')}</p>
        ) : (
          <div className={css.overviewTableWrap} role='region' aria-label={t('overview.section.accounts')} tabIndex={0}>
            <table className={css.accountTable} aria-label={t('overview.section.accounts')}>
              <thead>
                <tr>
                  <th scope='col' className={css.num}>{t('overview.col.rank')}</th>
                  <th scope='col'>{t('overview.col.account')}</th>
                  <th scope='col' className={css.num}>{t('overview.col.followers')}</th>
                  <th scope='col' className={css.num}>{t('col.imp')}</th>
                  <th scope='col' className={css.num}>{t('col.view')}</th>
                  <th scope='col' className={css.num}>{t('overview.col.netFans')}</th>
                  <th scope='col' className={css.num}>{t('overview.col.works')}</th>
                  <th scope='col' className={css.num}>{t('overview.col.availability')}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row, index) => {
                  const selected = row.account_id === filters.accountId
                  const sessionTag = row.session_status === 'ok'
                    ? { label: t('overview.tag.sessionOk'), tone: 'neutral' as const }
                    : row.session_status === 'expired'
                      ? { label: t('overview.tag.sessionExpired'), tone: 'danger' as const }
                      : null
                  const net = formatDelta(row.fans_trend.totals.net_rise_fans_count, locale)
                  return (
                    <tr
                      key={row.account_id}
                      tabIndex={0}
                      aria-selected={selected || undefined}
                      aria-current={selected || undefined}
                      aria-label={t('overview.row.selectAria', { name: row.nickname ?? row.account_id })}
                      className={selected ? css.rowSelected : undefined}
                      onClick={() => { selectAccountFromRow(row.account_id) }}
                      onKeyDown={event => {
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault()
                          selectAccountFromRow(row.account_id)
                        }
                      }}
                    >
                      <td className={css.num}>{index + 1}</td>
                      <td>
                        <span className={css.accountCell}>
                          <span>{row.nickname ?? row.account_id}</span>
                          {sessionTag !== null && <Tag tone={sessionTag.tone}>{sessionTag.label}</Tag>}
                        </span>
                      </td>
                      <td className={css.num}>{formatCount(row.follower_total_count, locale)}</td>
                      <td className={css.num}>{formatCount(row.metrics.totals.imp_count, locale)}</td>
                      <td className={css.num}>{formatCount(row.metrics.totals.view_count, locale)}</td>
                      <td className={css.num}><span className={netTone(net.tone)}>{net.text}</span></td>
                      <td className={css.num}>{formatCount(row.metrics.totals.work_count, locale)}</td>
                      <td className={css.num}>{availabilityText(row)}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </DataCard>
      {/* ④ 单账号下钻（选中后展开）：观看/粉丝趋势切换 + 观看来源 + 画像四维。 */}
      {filters.accountId !== '' && (
        <DetailSection
          t={t}
          localeTag={locale}
          timeWindow={filters.window}
          overviewState={overviewState}
          detail={detail}
          profile={profile}
          profileState={profileState}
          refreshing={refreshing}
          onRetry={retry}
        />
      )}
    </div>
  )
}

/** 短窗口（昨日 / 自定义 2–6 天）趋势的固定槽位数：窗口日靠右、左侧补空位。 */
const TREND_SLOT_COUNT = 7

/**
 * 筛选窗口 → 折线槽位（观看 / 粉丝两条序列共用同一套槽位）。窗口起止齐备时
 * 按窗口天数分派：≥ 7 天逐日一行（闭区间裁剪，与趋势窗口同界——近 7 天 7 点、
 * 近 30 天 30 点）；< 7 天固定 7 槽、窗口日靠右、左侧补 emptySlot 空位（kit
 * 不画点、不出热区、不出轴标签）。起止缺失或非法（旧服务端）不裁剪不补位。
 * 窗口内的日服务端缺失数值为 null（断线，不补 0）。
 * @param rows - 服务端逐日行（按趋势窗口给出）。
 * @param valueOf - 取该行的序列值（缺失为 null，不补 0）。
 * @param startDay - 筛选窗口首日。
 * @param endDay - 筛选窗口末日。
 * @returns 折线行（短窗口总长恒为 7）。
 */
function slottedTrendRows<T extends { day: string }>(
  rows: readonly T[],
  valueOf: (row: T) => number | null,
  startDay: string | null,
  endDay: string | null,
): LineRow[] {
  const project = (row: T): LineRow => ({ day: row.day, value: valueOf(row) })
  if (startDay === null || endDay === null) return rows.map(project)
  const startMs = Date.parse(`${startDay}T00:00:00Z`)
  const endMs = Date.parse(`${endDay}T00:00:00Z`)
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return rows.map(project)
  const windowDays = Math.round((endMs - startMs) / 86_400_000) + 1
  if (windowDays >= TREND_SLOT_COUNT) {
    return rows.filter(row => row.day >= startDay && row.day <= endDay).map(project)
  }
  const byDay = new Map(rows.map(row => [row.day, valueOf(row)]))
  const windowRows: LineRow[] = Array.from({ length: windowDays }, (_, index) => {
    const day = new Date(startMs + index * 86_400_000).toISOString().slice(0, 10)
    return { day, value: byDay.get(day) ?? null }
  })
  const pad: LineRow[] = Array.from({ length: TREND_SLOT_COUNT - windowDays }, () => ({ day: '', value: null, emptySlot: true }))
  return [...pad, ...windowRows]
}

/** 上海语义的「昨日」（YYYY-MM-DD；custom 窗口初值与 date input 上界共用）。 */
function recentDay(): string {
  return new Date(Date.now() + 8 * 3_600_000 - 86_400_000).toISOString().slice(0, 10)
}

/**
 * 单账号下钻区块：观看来源与观看时段两卡左右并列（账号级观众快照，窗口选取见
 * pickAudienceSnapshot）+ 画像四维（fans.profile.get）。趋势图在页面顶部随筛选
 * 展示，不在此重复。各分区无数据时呈空态，不显示 0。
 */
function DetailSection(props: {
  t: Translate
  localeTag: string
  timeWindow: TimeWindow
  overviewState: LoadState
  detail: XhsAccountDetail | null
  profile: XhsFansProfile | null
  profileState: ProfileState
  refreshing: boolean
  onRetry: () => void
}): ReactNode {
  const t = props.t
  const locale = props.localeTag
  const profile = props.profile
  return (
    <>
      <div className={css.overviewAudienceGrid}>
        <ViewSourceCard
          t={t}
          localeTag={locale}
          timeWindow={props.timeWindow}
          detail={props.detail}
          overviewState={props.overviewState}
          refreshing={props.refreshing}
          onRetry={props.onRetry}
        />
        <ViewPeriodCard
          t={t}
          localeTag={locale}
          timeWindow={props.timeWindow}
          detail={props.detail}
          overviewState={props.overviewState}
          refreshing={props.refreshing}
          onRetry={props.onRetry}
        />
      </div>
      <DataCard
        title={t('overview.section.portrait')}
        description={profile?.day !== null && profile?.day !== undefined
          ? t('overview.portraitAsOf', { day: profile.day })
          : t('overview.portraitAsOfCurrent')}
        state={props.profileState === 'ready' || props.profileState === 'empty' || props.profileState === 'hidden' ? 'ready' : props.profileState}
        onRetry={props.onRetry}
      >
        {profile === null ? (
          <p className={css.sidebarHint}>{t('portrait.dimMissing')}</p>
        ) : (
          <div className={`${css.refreshDim} ${css.overviewPortrait}`} data-refreshing={props.refreshing || undefined}>
            <PortraitCards t={t} profile={profile} />
          </div>
        )}
      </DataCard>
    </>
  )
}

/**
 * 账号级观众快照的窗口选取：last_30d 取 thirty、其余取 seven；所选窗口无快照
 * 而另一窗口有时退另一窗口（调用方如实显示该快照的统计周期）。
 */
function pickAudienceSnapshot(audience: XhsAccountDetail['audience'], timeWindow: TimeWindow): XhsAccountAudienceSnapshot | null {
  if (audience === null) return null
  return timeWindow === 'last_30d' ? audience.thirty ?? audience.seven : audience.seven ?? audience.thirty
}

/** 快照的统计周期文案「统计周期 MM-DD 至 MM-DD」；窗口日期不齐时不出。 */
function audiencePeriodText(t: Translate, snapshot: XhsAccountAudienceSnapshot | null): string | undefined {
  return snapshot !== null && snapshot.windowBeginDay !== null && snapshot.windowEndDay !== null
    ? t('overview.audience.period', { from: snapshot.windowBeginDay.slice(5), to: snapshot.windowEndDay.slice(5) })
    : undefined
}

/** 观众卡共用的入参（观看来源 / 观看时段）。 */
interface AudienceCardProps {
  t: Translate
  localeTag: string
  timeWindow: TimeWindow
  detail: XhsAccountDetail | null
  overviewState: LoadState
  refreshing: boolean
  onRetry: () => void
}

/**
 * 观看来源卡（1201 单 C3 定稿图 1）：账号级观众快照的来源占比圆环（接口色
 * 直通），标题旁标注所选快照的统计周期（窗口选取见 pickAudienceSnapshot）。
 * 两窗口全缺呈「采集后显示」空态；快照无可见来源行（valuePct 全缺或 ≤ 0）
 * 呈「暂无观看来源数据」。加载 / 失败随总览请求（复用页面失败原因行），快照
 * 数据不单独发请求。图例按内容宽、圆环紧随其后整体靠左。
 */
function ViewSourceCard(props: AudienceCardProps): ReactNode {
  const t = props.t
  const snapshot = pickAudienceSnapshot(props.detail?.audience ?? null, props.timeWindow)
  // 圆环行要求 title 与 valuePct 齐备；share ≤ 0 的行由 ShareDonut 自行隐藏。
  const slices = (snapshot?.viewSource ?? []).flatMap(row => row.title === null || row.valuePct === null ? [] : [{
    key: String(row.sourceType ?? row.title),
    label: row.title,
    share: row.valuePct,
    color: row.color,
  }])
  const visibleSlices = slices.filter(slice => slice.share > 0)
  const state: LoadState = props.overviewState === 'loading'
    ? 'loading'
    : props.overviewState === 'error'
      ? 'error'
      : visibleSlices.length === 0 ? 'empty' : 'ready'
  // 空态区分口径：无快照（含退窗口后仍缺）是采集未覆盖；有快照但无可见行是
  // 接口本次未下发来源分布。
  const emptyLabel = snapshot === null ? t('overview.audience.notCollected') : t('overview.viewSource.empty')
  const period = audiencePeriodText(t, snapshot)
  return (
    <DataCard
      title={t('overview.section.viewSource')}
      {...(period !== undefined ? { description: period } : {})}
      state='ready'
    >
      <DataState
        state={state}
        shape='rows'
        emptyLabel={emptyLabel}
        onRetry={props.onRetry}
      >
        {visibleSlices.length > 0 && (
          <div className={css.refreshDim} data-refreshing={props.refreshing || undefined}>
            <ShareDonut
              adjacent
              slices={visibleSlices}
              title={t('overview.section.viewSource')}
              aria={(title, share) => t('portrait.aria', { title, share })}
            />
          </div>
        )}
      </DataState>
    </DataCard>
  )
}

/**
 * 观看时段卡：账号级观众快照的小时档柱状分布，与观看来源卡左右并列；窗口
 * 选取、退窗口与统计周期口径同观看来源卡。两窗口全缺呈「采集后显示」空态；
 * 快照无可用小时档呈「暂无观看时段数据」。加载 / 失败随总览请求，不单独发请求。
 */
function ViewPeriodCard(props: AudienceCardProps): ReactNode {
  const t = props.t
  const snapshot = pickAudienceSnapshot(props.detail?.audience ?? null, props.timeWindow)
  const periods = snapshot?.viewPeriods ?? []
  const state: LoadState = props.overviewState === 'loading'
    ? 'loading'
    : props.overviewState === 'error'
      ? 'error'
      : periods.length === 0 ? 'empty' : 'ready'
  const emptyLabel = snapshot === null ? t('overview.audience.notCollected') : t('overview.viewPeriod.empty')
  const period = audiencePeriodText(t, snapshot)
  return (
    <DataCard
      title={t('overview.section.viewPeriod')}
      {...(period !== undefined ? { description: period } : {})}
      state='ready'
    >
      <DataState
        state={state}
        shape='chart'
        emptyLabel={emptyLabel}
        onRetry={props.onRetry}
      >
        {state === 'ready' && (
          <div className={css.refreshDim} data-refreshing={props.refreshing || undefined}>
            <ViewPeriodChart periods={periods} t={t} localeTag={props.localeTag} />
          </div>
        )}
      </DataState>
    </DataCard>
  )
}
