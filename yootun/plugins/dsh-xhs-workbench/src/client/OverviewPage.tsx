/**
 * 账号总览页（多账号数据汇总，xhs-accounts-overview §2.7；对照视频号
 * OverviewPage 裁剪）：筛选条（时间窗含自定义起止 / 排序）→ 汇总 KPI 6 卡
 * （空态「未采集数据」）→ 粉丝总数趋势（summary.trendDaily，kit 单系列折线）
 * → 账号表现表（行点击 / Enter 选中）→ 单账号下钻（选中后展开：18 项窗口
 * 指标 + 逐日粉丝趋势 + 画像四维）。数据一次取多账号 + 合计趋势
 * （overview.accounts：accountId 非空时 Host 并发合并 accountDetail）；画像
 * 仅单账号模式拉取（fans.profile.get）。缺失不补 0；筛选键缓存（切回即时
 * 渲染 + 后台刷新）+ 请求代次与筛选键双重守卫；自定义日期空值不提交、越界
 * 纠偏只触发一次请求。
 * @module
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Tag } from '@deepseek-ai/dsh-client-ui-primitives/client'
import {
  ChartFrame, ChartLegend, ColumnChart, DataCard, DataState, DonutChart, FilterBar,
  FilterMenu, KpiCard, LineTrendChart, RankBars,
  type FilterChip, type LineRow, type PortraitSlice,
} from '@yootun/dsh-client-ui-kit'
// 与 api.ts 同一 kit 叶子路径：HostActionError 须与 hostAction 抛出的类同源，instanceof 才成立。
import { HostActionError } from '@yootun/dsh-client-ui-kit/src/host-action.ts'
import { hostAction } from './api.ts'
import {
  COVERED_REASON_KEYS, formatCount, formatDelta, formatPercent, formatSeconds, reasonText,
  type Translate,
} from './format.ts'
import css from './workbench.module.css'
import {
  readAccountsOverview, readFansProfile,
  type XhsAccountDetail, type XhsAccountsOverviewData, type XhsAccountsOverviewRow,
  type XhsOverviewTotals, type XhsFansProfile,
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
  /** 账号集合签名（账号 id 串接；增删账号即变化，变化清空筛选缓存）。 */
  accountsKey: string
}

/** 下钻 18 项窗口指标（15 计数 + 3 比率）的定义：labelKey + totals 字段 + 展示格式。 */
const DETAIL_CARDS: readonly { labelKey: Parameters<Translate>[0]; field: keyof XhsOverviewTotals; format: 'count' | 'percent' | 'seconds' }[] = [
  { labelKey: 'kpi.imp', field: 'imp_count', format: 'count' },
  { labelKey: 'kpi.view', field: 'view_count', format: 'count' },
  { labelKey: 'kpi.like', field: 'like_count', format: 'count' },
  { labelKey: 'kpi.collect', field: 'collect_count', format: 'count' },
  { labelKey: 'kpi.comment', field: 'comment_count', format: 'count' },
  { labelKey: 'kpi.share', field: 'share_count', format: 'count' },
  { labelKey: 'kpi.danmaku', field: 'danmaku_count', format: 'count' },
  { labelKey: 'kpi.quote', field: 'quote_count', format: 'count' },
  { labelKey: 'kpi.riseFans', field: 'rise_fans_count', format: 'count' },
  { labelKey: 'kpi.lossFans', field: 'loss_fans_count', format: 'count' },
  { labelKey: 'kpi.netFans', field: 'net_rise_fans_count', format: 'count' },
  { labelKey: 'kpi.publishNote', field: 'publish_note_num', format: 'count' },
  { labelKey: 'kpi.publishNormalNote', field: 'publish_normal_note_num', format: 'count' },
  { labelKey: 'kpi.publishVideoNote', field: 'publish_video_note_num', format: 'count' },
  { labelKey: 'kpi.homeView', field: 'home_view_count', format: 'count' },
  { labelKey: 'kpi.avgViewTime', field: 'avg_view_time_s', format: 'seconds' },
  { labelKey: 'kpi.coverClick', field: 'cover_click_rate_pct', format: 'percent' },
  { labelKey: 'kpi.videoFullView', field: 'video_full_view_rate_pct', format: 'percent' },
]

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

/** 省市分布取 Top 5（按人数降序；长尾不渲染成无限列表）。 */
function topSlices(slices: PortraitSlice[] | null): PortraitSlice[] {
  if (slices === null) return []
  return [...slices].sort((left, right) => right.count - left.count).slice(0, 5)
}

/** 维度完整总数（占比分母：长尾截断后 share 仍按全量计算）。 */
function dimensionTotal(slices: PortraitSlice[]): number {
  return slices.reduce((sum, slice) => sum + slice.count, 0)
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
  if (accountsKeyRef.current !== props.accountsKey) {
    accountsKeyRef.current = props.accountsKey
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
  // ① 6 卡数据源：全部账号取 summary（下钻有独立 18 项区，不切数据源）。
  const totals = summary !== null && summary.accountCount !== 0 ? summary.totals : null
  const fansTotals = summary?.fans_totals ?? null
  const followerTotalCount = summary?.followerTotalCount ?? null
  const summaryAvailability = summary?.availability ?? null
  const metricsHasData = totals !== null
    && (totals.imp_count !== null || totals.view_count !== null || totals.work_count !== null)
  const metricsState = overviewState === 'loading'
    ? 'loading'
    : overviewState === 'error'
      ? 'error'
      : serverState(summaryAvailability?.account_metrics ?? null, metricsHasData)
  const fansHasData = fansTotals !== null
    && (fansTotals.net_rise_fans_count !== null || fansTotals.rise_fans_count !== null
      || fansTotals.leave_fans_count !== null || followerTotalCount !== null)
  const fansCardsState = overviewState === 'loading'
    ? 'loading'
    : overviewState === 'error'
      ? 'error'
      : serverState(summaryAvailability?.fans_trend ?? null, fansHasData)

  // ② 合计趋势：服务端 trendDaily 已是 max(窗口天数, 7) 行（缺失日 null 断线）。
  const trendRows: LineRow[] = useMemo(() => {
    if (summary === null) return []
    return summary.trendDaily.map(row => ({ day: row.day, value: row.fans_count }))
  }, [summary])
  const trendStart = summary?.trendWindow.startDay ?? null
  const trendEnd = summary?.trendWindow.endDay ?? null
  const trendHasData = trendRows.some(row => row.value !== null)
  const trendLabel = trendStart !== null && trendEnd !== null
    ? trendStart === trendEnd
      ? trendStart.slice(5)
      : `${trendStart.slice(5)} – ${trendEnd.slice(5)}`
    : windowLabel
  const fansAvailability = summaryAvailability?.fans_trend ?? null
  const trendPartial = fansAvailability === 'partial' && trendHasData
  const trendState = overviewState === 'loading'
    ? 'loading'
    : overviewState === 'error'
      ? 'error'
      : chartState(serverState(fansAvailability, trendHasData), trendHasData)

  // chips：时间窗恒显示；账号 / 排序按偏离缺省显示。
  const chips: FilterChip[] = []
  if (filters.accountId !== '') {
    const picked = data?.rows.find(row => row.account_id === filters.accountId)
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
  const portraitAria = (title: string, count: number): string => t('portrait.aria', { title, count })
  const barAria = (name: string, count: number, share: number): string => t('portrait.barAria', { name, count, share })
  const columnAria = (name: string, count: number, share: number): string => t('portrait.columnAria', { name, count, share })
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
                  value={<span className={netTone(formatDelta(fansTotals?.net_rise_fans_count ?? null, locale).tone)}>{formatDelta(fansTotals?.net_rise_fans_count ?? null, locale).text}</span>}
                  state={kpiState(fansCardsState, fansTotals?.net_rise_fans_count ?? null)}
                  onRetry={retry}
                  emptyLabel={t('overview.notCollected')}
                />
                <KpiCard
                  label={t('kpi.fansTotal')}
                  value={formatCount(followerTotalCount, locale)}
                  state={kpiState(fansCardsState, followerTotalCount)}
                  onRetry={retry}
                  emptyLabel={t('overview.notCollected')}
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
      {/* ② 合计趋势：服务端已按 max(窗口天数, 7) 给行；缺失日 null 断线。 */}
      <ChartFrame
        title={t('chart.fansTrendRange', { range: trendLabel })}
        ariaLabel={t('chart.fansTrendAria')}
        height='fit'
        state={trendState}
        emptyLabel={t('overview.notCollected')}
        onRetry={retry}
        legend={<ChartLegend items={[{ id: 'fans-total', label: t('chart.fansSeries'), color: '--yt-chart-1' }]} />}
        footnote={trendPartial ? `${t('overview.dataSource')} · ${t('overview.metricsPartial')}` : t('overview.dataSource')}
      >
        {trendHasData && (
          <div className={css.refreshDim} data-refreshing={refreshing || undefined}>
            <LineTrendChart
              rows={trendRows}
              seriesLabel={t('chart.fansSeries')}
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
      {/* ④ 单账号下钻（选中后展开）：18 项窗口指标 + 逐日粉丝趋势 + 画像四维。 */}
      {filters.accountId !== '' && (
        <DetailSection
          t={t}
          localeTag={locale}
          accountId={filters.accountId}
          windowLabel={windowLabel}
          detail={detail}
          profile={profile}
          profileState={profileState}
          refreshing={refreshing}
          onRetry={retry}
          portraitAria={portraitAria}
          barAria={barAria}
          columnAria={columnAria}
        />
      )}
    </div>
  )
}

/** 上海语义的「昨日」（YYYY-MM-DD；custom 窗口初值与 date input 上界共用）。 */
function recentDay(): string {
  return new Date(Date.now() + 8 * 3_600_000 - 86_400_000).toISOString().slice(0, 10)
}

/**
 * 单账号下钻区块：18 项窗口指标（缺失显示「—」，yesterday 窗口带较前日环比）
 * + 粉丝总数逐日趋势（accountDetail.fansTrend.daily）+ 画像四维
 * （fans.profile.get）。窗口块无数据（rowAvailability=no_data）时呈「未采集」
 * 空态，不显示 0；partial 时 footnote 显示 daysObserved/daysExpected。
 */
function DetailSection(props: {
  t: Translate
  localeTag: string
  accountId: string
  windowLabel: string
  detail: XhsAccountDetail | null
  profile: XhsFansProfile | null
  profileState: ProfileState
  refreshing: boolean
  onRetry: () => void
  portraitAria: (title: string, count: number) => string
  barAria: (name: string, count: number, share: number) => string
  columnAria: (name: string, count: number, share: number) => string
}): ReactNode {
  const t = props.t
  const locale = props.localeTag
  const metrics = props.detail?.metrics ?? null
  const fansTrend = props.detail?.fansTrend ?? null
  const detailRows: LineRow[] = useMemo(() => {
    if (fansTrend === null) return []
    return fansTrend.daily.map(row => ({ day: row.day, value: row.fans_count }))
  }, [fansTrend])
  const detailTrendHasData = detailRows.some(row => row.value !== null)
  const metricsRowAvailability = metrics?.rowAvailability ?? 'no_data'
  const metricsHasData = metrics !== null
    && DETAIL_CARDS.some(card => metrics.totals[card.field] !== null)
  const metricsState: LoadState = metricsHasData
    ? (metricsRowAvailability === 'partial' ? 'partial' : 'ready')
    : 'empty'
  const trendState: LoadState = detailTrendHasData
    ? ((fansTrend?.rowAvailability ?? null) === 'partial' ? 'partial' : 'ready')
    : 'empty'
  /** 环比文本：yesterday 窗口且前日有值时给 delta 文案；缺失返回 undefined。 */
  const deltaText = (field: keyof XhsOverviewTotals): { direction: 'up' | 'down' | 'flat'; text: string } | undefined => {
    const current = metrics?.totals[field]
    const previous = metrics?.previousTotals?.[field]
    if (current === null || current === undefined || previous === null || previous === undefined) return undefined
    const delta = current - previous
    if (delta === 0) return undefined
    const formatted = formatDelta(delta, locale)
    return { direction: formatted.tone, text: t('overview.detail.previousDay', { delta: formatted.text }) }
  }
  const formatValue = (value: number | null, format: 'count' | 'percent' | 'seconds'): string => {
    if (format === 'percent') return formatPercent(value)
    if (format === 'seconds') return formatSeconds(value, t)
    return formatCount(value, locale)
  }
  const metricsFootnote = metricsState === 'partial' && metrics !== null
    ? `${t('overview.dataSource')} · ${t('overview.availability.partial', {
        observed: metrics.daysObserved ?? 0,
        expected: metrics.daysExpected ?? 0,
      })}`
    : t('overview.dataSource')
  const profile = props.profile
  return (
    <>
      <DataCard
        title={t('overview.section.singleAccount', { window: props.windowLabel })}
        state='ready'
        footnote={metricsFootnote}
      >
        <DataState
          state={metricsState === 'ready' || metricsState === 'partial' ? 'ready' : metricsState}
          shape='block'
          emptyLabel={t('overview.notCollected')}
          onRetry={props.onRetry}
        >
          <div className={css.refreshDim} data-refreshing={props.refreshing || undefined}>
            <div className={css.kpiGrid6} role='group' aria-label={t('overview.detail.metrics')}>
              {DETAIL_CARDS.map(card => {
                const value = metrics?.totals[card.field] ?? null
                const delta = metricsRowAvailability !== 'no_data' ? deltaText(card.field) : undefined
                return (
                  <KpiCard
                    key={card.labelKey}
                    label={t(card.labelKey)}
                    value={formatValue(value, card.format)}
                    state={kpiState(metricsState, value)}
                    {...(delta !== undefined ? { delta } : {})}
                    onRetry={props.onRetry}
                    emptyLabel={t('overview.notCollected')}
                  />
                )
              })}
            </div>
          </div>
        </DataState>
      </DataCard>
      <ChartFrame
        title={t('chart.fansTrendRange', { range: props.windowLabel })}
        ariaLabel={t('chart.fansTrendAria')}
        height='fit'
        state={trendState}
        emptyLabel={t('overview.notCollected')}
        onRetry={props.onRetry}
        legend={<ChartLegend items={[{ id: 'fans-total', label: t('chart.fansSeries'), color: '--yt-chart-1' }]} />}
        footnote={t('overview.dataSource')}
      >
        {detailTrendHasData && (
          <div className={css.refreshDim} data-refreshing={props.refreshing || undefined}>
            <LineTrendChart
              rows={detailRows}
              seriesLabel={t('chart.fansSeries')}
              localeTag={locale}
              emptyText={t('chart.trendEmpty')}
              singleHint={t('chart.trendSingleHint')}
            />
          </div>
        )}
      </ChartFrame>
      <DataCard
        title={t('overview.section.portrait')}
        description={profile?.day !== null && profile?.day !== undefined
          ? t('overview.portraitAsOf', { day: profile.day })
          : t('overview.portraitAsOfCurrent')}
        state={props.profileState === 'ready' || props.profileState === 'empty' || props.profileState === 'hidden' ? 'ready' : props.profileState}
      >
        {profile === null ? (
          <p className={css.sidebarHint}>{t('portrait.dimMissing')}</p>
        ) : (
          <div className={css.refreshDim} data-refreshing={props.refreshing || undefined}>
            <div className={css.portraitGrid}>
              <PortraitCard title={t('portrait.gender')}>
                {profile.gender !== null
                  ? <DonutChart slices={profile.gender} localeTag={locale} totalLabel={t('portrait.total')} title={t('portrait.gender')} aria={props.portraitAria} />
                  : <p className={css.chartEmpty}>{t('portrait.dimMissing')}</p>}
              </PortraitCard>
              <PortraitCard title={t('portrait.age')}>
                {profile.age !== null
                  ? <ColumnChart slices={profile.age} localeTag={locale} aria={props.columnAria} />
                  : <p className={css.chartEmpty}>{t('portrait.dimMissing')}</p>}
              </PortraitCard>
            </div>
            <div className={css.portraitGrid}>
              <PortraitCard
                title={t('portrait.city')}
                {...(profile.city !== null ? { note: t('portrait.topNote', { top: Math.min(5, profile.city.length), total: profile.city.length }) } : {})}
              >
                {profile.city !== null
                  ? <RankBars slices={topSlices(profile.city)} total={dimensionTotal(profile.city)} localeTag={locale} aria={props.barAria} />
                  : <p className={css.chartEmpty}>{t('portrait.dimMissing')}</p>}
              </PortraitCard>
              <PortraitCard
                title={t('portrait.interest')}
                {...(profile.interest !== null ? { note: t('portrait.topNote', { top: Math.min(5, profile.interest.length), total: profile.interest.length }) } : {})}
              >
                {profile.interest !== null
                  ? <RankBars slices={topSlices(profile.interest)} total={dimensionTotal(profile.interest)} localeTag={locale} aria={props.barAria} />
                  : <p className={css.chartEmpty}>{t('portrait.dimMissing')}</p>}
              </PortraitCard>
            </div>
          </div>
        )}
      </DataCard>
    </>
  )
}

/** 单维画像卡：标题行（小标题 + 截断说明）+ 图形或维度缺失文案。 */
function PortraitCard(props: { title: string; note?: string; children: ReactNode }): ReactNode {
  return (
    <div className={css.portraitCard}>
      <span className={css.portraitCardTitleRow}>
        <span className={css.portraitCardTitle}>{props.title}</span>
        {props.note !== undefined && <span className={css.portraitCardNote}>{props.note}</span>}
      </span>
      {props.children}
    </div>
  )
}
