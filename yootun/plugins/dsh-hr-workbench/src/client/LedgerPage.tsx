/**
 * 调休台账页（hr-comptime-ledger 实施单 §1.5 / §2.9–§2.12）：页级 FilterBar
 * （搜索 220px + 排序 SegmentedTabs sm）+ KpiCard×5（全部取自 `summary.list`
 * 的 `kpi`）+ 余额概览卡（行内「登记」+ 合计行 + 卡内「导出余额表」）+ 逐笔
 * 明细卡（卡内状态 / 到期区间筛选只作用于本表与其导出 + 规则 outline Tag +
 * `ledger.auditNote` 脚注 + Pager + 卡内「导出台账」）+ 使用记录卡（行内
 * 「撤销」+ 空态 + Pager）+ 页面底部说明行与「操作记录」入口。查询口径：
 * `search` 同时进入 summary / ledger / usage（防抖后发请求）；状态与到期
 * 区间 chip 只进入 ledger；筛选变化重置对应分页（reducer）。搜索输入即时
 * 落 reducer、防抖后生效，避免每键三类请求。手动刷新（refreshSeq）重拉三
 * 类并记「更新于」——pending 计数在请求被新查询取代时同样收账，busy 不悬
 * 挂；登记 / 撤销成功后立即重拉三类并经 onNotice 发一次性通知。在途请求
 * 各以单调序号守卫竞态并在卸载时失效。
 * @module
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Button, Input, SegmentedTabs, Tag } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { DataCard, DataState, FilterBar, FilterMenu, KpiCard, Pager, type FilterChip } from '@yootun/dsh-client-ui-kit'
import { AuditDialog } from './AuditDialog.tsx'
import { employeeRegisterForm, RegisterDialog } from './RegisterDialog.tsx'
import { RevokeDialog } from './RevokeDialog.tsx'
import { fetchLedger, fetchSummary, fetchUsage, LEDGER_PAGE_SIZE, USAGE_PAGE_SIZE } from './flows.ts'
import {
  dateDayText, hoursText, ledgerTagKey, ledgerTagTone, percentText, ruleFull, ruleShort, usageTagKey, formatStamp, EMPTY,
} from './format.ts'
import type { Translate } from './locales.ts'
import { ledgerQuery, summaryQuery, usageQuery } from './workbench-ui.ts'
import type { LedgerData, LedgerStatus, SummaryData, UsageData } from './schema.ts'
import type { HeaderStatusPatch } from './WorkbenchPage.tsx'
import type { SummarySortBy, WorkbenchUiAction, WorkbenchUiState } from './workbench-ui.ts'
import css from './workbench.module.css'

/** 搜索防抖（毫秒；同 douyin 工作台 MaterialPage 口径）。 */
export const SEARCH_DEBOUNCE_MS = 300

/** 单数据区的加载态。 */
type LoadState = 'loading' | 'ready' | 'error'

/** 明细卡状态筛选的单选项（全部 + 服务端五态枚举）。 */
const STATUS_OPTIONS = ['all', 'active', 'expiring', 'expired', 'used_up', 'voided'] as const

/** 派生状态值守卫（FilterMenu 的 id → reducer 封闭枚举）。 */
function ledgerStatusOf(id: string): LedgerStatus | null {
  return id === 'active' || id === 'expiring' || id === 'expired' || id === 'used_up' || id === 'voided' ? id : null
}

export interface LedgerPageProps {
  t: Translate
  /** locale 语言标签（数字格式化）。 */
  localeTag: string
  /** 页面 UI 态（reducer 全量；本页消费筛选 / 排序 / 弹窗切片）。 */
  state: WorkbenchUiState
  dispatch: (action: WorkbenchUiAction) => void
  /** header 刷新计数（变化即手动重拉三类并记「更新于」）。 */
  refreshSeq: number
  /** 导出在途（卡内导出按钮与 header 菜单联动禁用）。 */
  exporting: boolean
  /** header 状态行上报（手动刷新在途 / 完成时刻）。 */
  onStatus: (patch: HeaderStatusPatch) => void
  /** 页面级一次性通知（登记 / 撤销成功由弹窗回调发出）。 */
  onNotice: (text: string, tone?: 'success') => void
  /** 导出（header 菜单与卡内按钮共用；参数组装在 WorkbenchPage）。 */
  onExport: (kind: 'summary' | 'ledger') => void
}

/** 最近到期日列的单元格文本：`MM-DD · {days} 天`；无可用额度为「—」。 */
function nearestCell(item: { nearestExpiry: string | null; nearestDays: number | null }, t: Translate): string {
  if (item.nearestExpiry === null) return EMPTY
  const day = dateDayText(item.nearestExpiry)
  if (day === EMPTY) return EMPTY
  return item.nearestDays === null ? day : `${day} · ${t('ledger.nearestDays', { days: item.nearestDays })}`
}

/**
 * Render the comp-time ledger page.
 * @param props.t - page translate function.
 * @param props.localeTag - display locale tag.
 * @param props.state - page UI state.
 * @param props.dispatch - page UI reducer dispatch.
 * @param props.refreshSeq - header refresh counter.
 * @param props.exporting - export in flight.
 * @param props.onStatus - header status reporter.
 * @param props.onNotice - transient notice reporter.
 * @param props.onExport - export initiator.
 * @returns the page.
 */
export function LedgerPage(props: LedgerPageProps): ReactNode {
  const { t, localeTag, state, dispatch, refreshSeq, exporting, onStatus, onNotice, onExport } = props

  // 搜索防抖：输入即时落 reducer（重置分页），防抖后作为查询生效。
  const [deferredSearch, setDeferredSearch] = useState(state.search)
  useEffect(() => {
    if (state.search === deferredSearch) return
    const timer = setTimeout(() => { setDeferredSearch(state.search) }, SEARCH_DEBOUNCE_MS)
    return () => { clearTimeout(timer) }
  }, [state.search, deferredSearch])
  const effectiveState = useMemo<WorkbenchUiState>(() => ({ ...state, search: deferredSearch }), [state, deferredSearch])
  const summaryArgs = summaryQuery(effectiveState)
  const ledgerArgs = ledgerQuery(effectiveState)
  const usageArgs = usageQuery(effectiveState)

  // 三类数据各持加载态与守卫序号；手动刷新 pending 计数协调「更新于」——
  // 被新查询取代的 manual 请求 settle 时同样收账（stale 分支内），busy 不悬挂。
  const [summary, setSummary] = useState<{ state: LoadState; data: SummaryData | null }>({ state: 'loading', data: null })
  const [ledger, setLedger] = useState<{ state: LoadState; data: LedgerData | null }>({ state: 'loading', data: null })
  const [usage, setUsage] = useState<{ state: LoadState; data: UsageData | null }>({ state: 'loading', data: null })
  const [ledgerBusy, setLedgerBusy] = useState(false)
  const [usageBusy, setUsageBusy] = useState(false)
  const [auditOpen, setAuditOpen] = useState(false)
  const summarySeq = useRef(0)
  const ledgerSeq = useRef(0)
  const usageSeq = useRef(0)
  const manualRun = useRef({ pending: 0, failed: false })
  const summaryLastRefresh = useRef(refreshSeq)
  const ledgerLastRefresh = useRef(refreshSeq)
  const usageLastRefresh = useRef(refreshSeq)

  const finishManual = (failed: boolean): void => {
    const run = manualRun.current
    run.failed = run.failed || failed
    run.pending -= 1
    if (run.pending <= 0) {
      onStatus(run.failed ? { refreshing: false } : { refreshedAt: formatStamp(new Date().toISOString()), refreshing: false })
    }
  }

  const loadSummary = (manual: boolean): void => {
    const seq = ++summarySeq.current
    if (manual) {
      if (manualRun.current.pending === 0) manualRun.current.failed = false
      manualRun.current.pending += 1
      onStatus({ refreshing: true })
    }
    void fetchSummary(summaryArgs).then(data => {
      if (summarySeq.current !== seq) {
        if (manual) finishManual(false)
        return
      }
      setSummary({ state: 'ready', data })
      if (manual) finishManual(false)
    }).catch(() => {
      if (summarySeq.current !== seq) {
        if (manual) finishManual(true)
        return
      }
      setSummary(previous => ({ state: 'error', data: previous.data }))
      if (manual) finishManual(true)
    })
  }

  const loadLedger = (manual: boolean): void => {
    const seq = ++ledgerSeq.current
    if (manual) {
      if (manualRun.current.pending === 0) manualRun.current.failed = false
      manualRun.current.pending += 1
      onStatus({ refreshing: true })
    }
    setLedgerBusy(true)
    void fetchLedger(ledgerArgs).then(data => {
      if (ledgerSeq.current !== seq) {
        if (manual) finishManual(false)
        return
      }
      setLedger({ state: 'ready', data })
      setLedgerBusy(false)
      if (manual) finishManual(false)
    }).catch(() => {
      if (ledgerSeq.current !== seq) {
        if (manual) finishManual(true)
        return
      }
      setLedger(previous => ({ state: 'error', data: previous.data }))
      setLedgerBusy(false)
      if (manual) finishManual(true)
    })
  }

  const loadUsage = (manual: boolean): void => {
    const seq = ++usageSeq.current
    if (manual) {
      if (manualRun.current.pending === 0) manualRun.current.failed = false
      manualRun.current.pending += 1
      onStatus({ refreshing: true })
    }
    setUsageBusy(true)
    void fetchUsage(usageArgs).then(data => {
      if (usageSeq.current !== seq) {
        if (manual) finishManual(false)
        return
      }
      setUsage({ state: 'ready', data })
      setUsageBusy(false)
      if (manual) finishManual(false)
    }).catch(() => {
      if (usageSeq.current !== seq) {
        if (manual) finishManual(true)
        return
      }
      setUsage(previous => ({ state: 'error', data: previous.data }))
      setUsageBusy(false)
      if (manual) finishManual(true)
    })
  }

  useEffect(() => {
    const manual = refreshSeq !== summaryLastRefresh.current
    summaryLastRefresh.current = refreshSeq
    loadSummary(manual)
    return () => { summarySeq.current += 1 }
    // 查询参数以序列化串可比（args 对象每次渲染重建）；副作用按值触发。
  }, [JSON.stringify(summaryArgs), refreshSeq])

  useEffect(() => {
    const manual = refreshSeq !== ledgerLastRefresh.current
    ledgerLastRefresh.current = refreshSeq
    loadLedger(manual)
    return () => { ledgerSeq.current += 1 }
  }, [JSON.stringify(ledgerArgs), refreshSeq])

  useEffect(() => {
    const manual = refreshSeq !== usageLastRefresh.current
    usageLastRefresh.current = refreshSeq
    loadUsage(manual)
    return () => { usageSeq.current += 1 }
  }, [JSON.stringify(usageArgs), refreshSeq])

  // 登记 / 撤销成功后的立即重拉（绕过搜索防抖；非手动口径，不动「更新于」）。
  const reloadAll = (): void => {
    loadSummary(false)
    loadLedger(false)
    loadUsage(false)
  }

  const summaryData = summary.data
  const kpi = summaryData?.kpi ?? null
  const summaryItems = summaryData?.items ?? []

  const sortItems = [
    {
      value: 'balance' as SummarySortBy,
      label: `${t('sort.balance')}${state.summarySort.sortBy === 'balance' ? (state.summarySort.sortOrder === 'desc' ? ' ↓' : ' ↑') : ''}`,
      id: 'hr-sort-balance',
      panelId: 'hr-panel-body',
    },
    {
      value: 'nearest_expiry' as SummarySortBy,
      label: `${t('sort.nearestExpiry')}${state.summarySort.sortBy === 'nearest_expiry' ? (state.summarySort.sortOrder === 'desc' ? ' ↓' : ' ↑') : ''}`,
      id: 'hr-sort-nearest',
      panelId: 'hr-panel-body',
    },
  ] as const

  const handleSort = (value: SummarySortBy): void => {
    if (value === state.summarySort.sortBy) {
      dispatch({ type: 'summarySort', sort: { sortBy: value, sortOrder: state.summarySort.sortOrder === 'desc' ? 'asc' : 'desc' } })
    } else {
      dispatch({ type: 'summarySort', sort: { sortBy: value, sortOrder: 'desc' } })
    }
  }

  const filters = state.detailFilters
  const expiryChipActive = filters.expiryFrom !== null || filters.expiryTo !== null
  const chips: FilterChip[] = []
  if (filters.status !== null) {
    chips.push({
      id: 'status',
      label: `${t('filter.status')}：${statusLabel(filters.status, t)}`,
      ...(ledger.data !== null ? { count: ledger.data.total } : {}),
      onClear: () => { dispatch({ type: 'detailFilter', patch: { status: null } }) },
    })
  }
  if (expiryChipActive) {
    chips.push({
      id: 'expiry',
      label: `${t('filter.expiry')}：${filters.expiryFrom ?? '…'} ~ ${filters.expiryTo ?? '…'}`,
      ...(ledger.data !== null ? { count: ledger.data.total } : {}),
      onClear: () => { dispatch({ type: 'detailFilter', patch: { expiryFrom: null, expiryTo: null } }) },
    })
  }

  const statusItems = STATUS_OPTIONS.map(option => ({
    id: option,
    label: option === 'all' ? t('filter.all') : statusLabel(option, t),
  }))

  const usageFind = (usageId: string | null) =>
    usageId === null ? null : (usage.data?.items.find(row => row.usageId === usageId) ?? null)

  const kpiRetry = (): void => { loadSummary(false) }
  const expiryRules = summaryData?.expiryRules ?? null

  return (
    <div className={css.ledgerPage}>
      <FilterBar
        search={{ value: state.search, placeholder: t('filter.search'), onChange: value => { dispatch({ type: 'search', value }) } }}
      >
        <SegmentedTabs size='sm' items={sortItems} value={state.summarySort.sortBy} onChange={handleSort} label={`${t('sort.balance')} / ${t('sort.nearestExpiry')}`} />
      </FilterBar>

      <div className={css.ledgerKpiGrid}>
        <KpiCard
          label={t('kpi.available')}
          state={summary.state}
          {...(summary.state === 'error' ? { onRetry: kpiRetry } : {})}
          value={`${hoursText(kpi?.availableHours ?? null, localeTag)}h`}
          footnote={kpi === null ? undefined : t('kpi.available.foot', { headcount: summaryItems.length, asOf: dateDayText(summaryData?.asOf ?? null) })}
        />
        <KpiCard
          label={t('kpi.expiring')}
          state={summary.state}
          {...(summary.state === 'error' ? { onRetry: kpiRetry } : {})}
          value={<span className={css.warnValue}>{`${hoursText(kpi?.expiring30dHours ?? null, localeTag)}h`}</span>}
          footnote={kpi === null ? undefined : t('kpi.expiring.foot', { ratio: percentText(kpi.expiring30dHours, kpi.availableHours) })}
        />
        <KpiCard
          label={t('kpi.expired')}
          state={summary.state}
          {...(summary.state === 'error' ? { onRetry: kpiRetry } : {})}
          value={`${hoursText(kpi?.expiredUnusedHours ?? null, localeTag)}h`}
          footnote={kpi === null ? undefined : t('kpi.expired.foot')}
        />
        <KpiCard
          label={t('kpi.monthNew')}
          state={summary.state}
          {...(summary.state === 'error' ? { onRetry: kpiRetry } : {})}
          value={`${hoursText(kpi?.monthNewHours ?? null, localeTag)}h`}
          footnote={kpi === null ? undefined : t('kpi.monthNew.foot', { credits: kpi.monthNewCredits ?? 0 })}
        />
        <KpiCard
          label={t('kpi.used')}
          state={summary.state}
          {...(summary.state === 'error' ? { onRetry: kpiRetry } : {})}
          value={`${hoursText(kpi?.registeredHours ?? null, localeTag)}h`}
          footnote={kpi === null ? undefined : t('kpi.used.foot', { count: kpi.registeredCount ?? 0, revoked: kpi.revokedCount ?? 0 })}
        />
      </div>

      <DataCard
        title={t('ledger.summary.title')}
        description={t('ledger.summary.desc')}
        actions={(
          <Button variant='ghost' size='sm' disabled={exporting} onClick={() => { onExport('summary') }}>
            {t('action.export.summary')}
          </Button>
        )}
      >
        <DataState
          state={summary.state}
          shape='rows'
          skeletonRows={4}
          onRetry={summary.state === 'error' ? kpiRetry : undefined}
        >
          {summaryData !== null && (
            <div className={css.batchesBody}>
              <div className={css.tableWrap} role='region' aria-label={t('ledger.summary.title')} tabIndex={0}>
                <table className={css.dataTable}>
                  <thead>
                    <tr>
                      <th scope='col' aria-sort='none'>{t('column.employee')}</th>
                      <th scope='col' aria-sort='none'>{t('column.department')}</th>
                      <th scope='col' aria-sort='none' className={css.numCol}>{t('kpi.available')}</th>
                      <th scope='col' aria-sort='none' className={css.numCol}>{t('kpi.expiring')}</th>
                      <th scope='col' aria-sort='none' className={css.numCol}>{t('kpi.expired')}</th>
                      <th scope='col' aria-sort='none'>{t('sort.nearestExpiry')}</th>
                      <th scope='col' aria-sort='none' />
                    </tr>
                  </thead>
                  <tbody>
                    {summaryItems.map(item => (
                      <tr key={item.employee.employeeId ?? ''}>
                        <td>
                          <span className={css.employeeName}>{item.employee.displayName ?? '—'}</span>
                          <span className={css.accountMono}>{item.employee.account ?? '—'}</span>
                        </td>
                        <td>{item.employee.department ?? '—'}</td>
                        <td className={css.numCol}>{`${hoursText(item.availableHours, localeTag)}h`}</td>
                        <td className={`${css.numCol} ${css.warnValue}`}>{`${hoursText(item.expiring30dHours, localeTag)}h`}</td>
                        <td className={css.numCol}>{`${hoursText(item.expiredUnusedHours, localeTag)}h`}</td>
                        <td>{nearestCell(item, t)}</td>
                        <td className={css.rowActionCol}>
                          <Button
                            variant='ghost'
                            size='sm'
                            onClick={() => {
                              if (item.employee.employeeId === null) return
                              dispatch({ type: 'registerOpen', form: employeeRegisterForm(item.employee.employeeId, item.employee.displayName ?? '') })
                            }}
                          >
                            {t('action.registerRow')}
                          </Button>
                        </td>
                      </tr>
                    ))}
                    <tr className={css.totalRow}>
                      <td>{t('ledger.totalRow', { headcount: summaryItems.length })}</td>
                      <td />
                      <td className={css.numCol}>{`${hoursText(kpi?.availableHours ?? null, localeTag)}h`}</td>
                      <td className={`${css.numCol} ${css.warnValue}`}>{`${hoursText(kpi?.expiring30dHours ?? null, localeTag)}h`}</td>
                      <td className={css.numCol}>{`${hoursText(kpi?.expiredUnusedHours ?? null, localeTag)}h`}</td>
                      <td>{earliestNearest(summaryItems)}</td>
                      <td />
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </DataState>
      </DataCard>

      <DataCard
        title={t('ledger.detail.title')}
        description={t('ledger.detail.desc')}
        actions={(
          <Button variant='ghost' size='sm' disabled={exporting} onClick={() => { onExport('ledger') }}>
            {t('action.export.ledger')}
          </Button>
        )}
        footnote={t('ledger.auditNote')}
      >
        <div className={css.detailFilters}>
          <FilterMenu
            label={t('filter.status')}
            visibleLabel={t('filter.status')}
            currentLabel={filters.status === null ? t('filter.all') : statusLabel(filters.status, t)}
            items={statusItems}
            selectedId={filters.status ?? 'all'}
            onSelect={id => { dispatch({ type: 'detailFilter', patch: { status: ledgerStatusOf(id) } }) }}
          />
          <div className={css.expiryRange}>
            <span className={css.filterGroupLabel}>{t('filter.expiry')}</span>
            <Input
              type='date'
              value={filters.expiryFrom ?? ''}
              aria-label={`${t('filter.expiry')} ≥`}
              onChange={event => { dispatch({ type: 'detailFilter', patch: { expiryFrom: event.target.value === '' ? null : event.target.value } }) }}
            />
            <span aria-hidden='true'>~</span>
            <Input
              type='date'
              value={filters.expiryTo ?? ''}
              aria-label={`${t('filter.expiry')} ≤`}
              onChange={event => { dispatch({ type: 'detailFilter', patch: { expiryTo: event.target.value === '' ? null : event.target.value } }) }}
            />
          </div>
          {chips.length > 0 && (
            <div className={css.chipRow}>
              {chips.map(chip => (
                <span key={chip.id} className={css.chip}>
                  <span className={css.chipLabel}>
                    {chip.label}
                    {chip.count !== undefined && <span className={css.chipCount}>{chip.count}</span>}
                  </span>
                  <button type='button' className={css.chipClear} aria-label={`${t('filter.clear')}: ${chip.label}`} onClick={chip.onClear}>×</button>
                </span>
              ))}
              <button type='button' className={css.clearAllButton} onClick={() => { dispatch({ type: 'detailFilter', patch: { status: null, expiryFrom: null, expiryTo: null } }) }}>
                {t('filter.clearAll')}
              </button>
            </div>
          )}
        </div>
        <DataState
          state={ledger.state}
          shape='rows'
          skeletonRows={6}
          onRetry={ledger.state === 'error' ? () => { loadLedger(false) } : undefined}
        >
          {ledger.data !== null && (
            <div className={css.batchesBody}>
              <div className={css.tableWrap} role='region' aria-label={t('ledger.detail.title')} tabIndex={0}>
                <table className={`${css.dataTable} ${css.ledgerTable}`} aria-busy={ledgerBusy || undefined}>
                  <thead>
                    <tr>
                      <th scope='col' aria-sort='none'>{t('column.employee')}</th>
                      <th scope='col' aria-sort='none'>{t('column.approvalNo')}</th>
                      <th scope='col' aria-sort='none'>{t('column.overtimeDate')}</th>
                      <th scope='col' aria-sort='none' className={css.reasonCol}>{t('column.reason')}</th>
                      <th scope='col' aria-sort='none'>{t('column.overtimeType')}</th>
                      <th scope='col' aria-sort='none' className={css.numCol}>{t('column.granted')}</th>
                      <th scope='col' aria-sort='none' className={css.numCol}>{t('column.used')}</th>
                      <th scope='col' aria-sort='none' className={css.numCol}>{t('column.remaining')}</th>
                      <th scope='col' aria-sort='none'>{t('column.expiryDate')}</th>
                      <th scope='col' aria-sort='none'>{t('column.rule')}</th>
                      <th scope='col' aria-sort='none' className={css.numCol}>{t('ledger.detail.days')}</th>
                      <th scope='col' aria-sort='none'>{t('column.status')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {ledger.data.items.map(row => {
                      const tagKey = row.status === null ? null : ledgerTagKey(row.status, row.conflict)
                      return (
                        <tr key={row.creditId ?? ''}>
                          <td>
                            <span className={css.employeeName}>{row.employee.displayName ?? '—'}</span>
                            <span className={css.accountMono}>{row.employee.account ?? '—'}</span>
                          </td>
                          <td className={css.accountMono}>{row.approvalNo ?? '—'}</td>
                          <td className={css.nowrapCell}>{row.overtimeDate ?? '—'}</td>
                          <td className={`${css.reasonCell} ${css.reasonCol}`} title={row.reason ?? undefined}>{row.reason ?? '—'}</td>
                          <td className={css.nowrapCell}>{row.overtimeType ?? '—'}</td>
                          <td className={css.numCol}>{hoursText(row.hoursGranted, localeTag)}</td>
                          <td className={css.numCol}>{hoursText(row.hoursUsed, localeTag)}</td>
                          <td className={css.numCol}>{hoursText(row.hoursRemaining, localeTag)}</td>
                          <td className={css.nowrapCell}>{row.expiryDate ?? '—'}</td>
                          <td>
                            {row.ruleCode !== null && (
                              <span className={css.ruleTagWrap} title={ruleFull(row.ruleCode, expiryRules, t)}>
                                <Tag tone='outline'>{ruleShort(row.ruleCode, t)}</Tag>
                              </span>
                            )}
                          </td>
                          <td className={css.numCol}>{row.daysRemaining === null ? '—' : String(row.daysRemaining)}</td>
                          <td className={css.nowrapCell}>
                            {tagKey !== null && row.status !== null
                              ? <Tag tone={ledgerTagTone(row.status, row.conflict)}>{t(tagKey)}</Tag>
                              : (row.status ?? '—')}
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
              <Pager
                page={ledger.data.page}
                pageSize={LEDGER_PAGE_SIZE}
                total={ledger.data.total}
                busy={ledgerBusy}
                onPage={page => { dispatch({ type: 'detailPage', page }) }}
              />
            </div>
          )}
        </DataState>
      </DataCard>

      <DataCard title={t('ledger.usage.title')} description={t('ledger.usage.desc')}>
        <DataState
          state={usage.state === 'ready' && (usage.data === null || usage.data.items.length === 0) ? 'empty' : usage.state}
          shape='rows'
          skeletonRows={4}
          emptyLabel={t('ledger.usage.empty')}
          onRetry={usage.state === 'error' ? () => { loadUsage(false) } : undefined}
        >
          {usage.data !== null && (
            <div className={css.batchesBody}>
              <div className={css.tableWrap} role='region' aria-label={t('ledger.usage.title')} tabIndex={0}>
                <table className={css.dataTable} aria-busy={usageBusy || undefined}>
                  <thead>
                    <tr>
                      <th scope='col' aria-sort='none'>{t('column.employee')}</th>
                      <th scope='col' aria-sort='none'>{t('column.usageDate')}</th>
                      <th scope='col' aria-sort='none' className={css.numCol}>{t('column.hours')}</th>
                      <th scope='col' aria-sort='none'>{t('column.note')}</th>
                      {/* 操作人（actorId）不在界面显示；usage.list 出参仍返回该字段。 */}
                      <th scope='col' aria-sort='none'>{t('column.registeredAt')}</th>
                      <th scope='col' aria-sort='none'>{t('column.status')}</th>
                      <th scope='col' aria-sort='none' />
                    </tr>
                  </thead>
                  <tbody>
                    {usage.data.items.map(row => {
                      const tagKey = usageTagKey(row.status)
                      return (
                        <tr key={row.usageId ?? ''}>
                          <td>
                            <span className={css.employeeName}>{row.employee.displayName ?? '—'}</span>
                            <span className={css.accountMono}>{row.employee.account ?? '—'}</span>
                          </td>
                          <td>{row.usageDate ?? '—'}</td>
                          <td className={css.numCol}>{hoursText(row.hours, localeTag)}</td>
                          <td className={css.reasonCell} title={row.note ?? undefined}>{row.note ?? '—'}</td>
                          <td className={css.accountMono}>{formatStamp(row.createdAt)}</td>
                          <td>
                            {tagKey !== null
                              ? <Tag tone={row.status === 'revoked' ? 'outline' : 'neutral'}>{t(tagKey)}</Tag>
                              : (row.status ?? '—')}
                          </td>
                          <td className={css.rowActionCol}>
                            {row.status === 'active' && row.usageId !== null && (
                              <Button variant='ghost' size='sm' onClick={() => { dispatch({ type: 'revokeOpen', usageId: row.usageId ?? '' }) }}>
                                {t('action.revoke')}
                              </Button>
                            )}
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
              <Pager
                page={usage.data.page}
                pageSize={USAGE_PAGE_SIZE}
                total={usage.data.total}
                busy={usageBusy}
                onPage={page => { dispatch({ type: 'usagePage', page }) }}
              />
            </div>
          )}
        </DataState>
      </DataCard>

      <div className={css.footerNote}>
        <span>{t('ledger.footerNote')}</span>
        <Button variant='ghost' size='sm' onClick={() => { setAuditOpen(true) }}>{t('action.audit')}</Button>
      </div>

      {state.register.open && (
        <RegisterDialog
          t={t}
          localeTag={localeTag}
          state={state.register}
          dispatch={dispatch}
          ledgerRows={ledger.data?.items ?? []}
          onCommitted={(result, hours) => {
            onNotice(t('notice.registered', {
              hours: hoursText(hours, localeTag),
              balance: result.balanceAfter === null ? EMPTY : hoursText(result.balanceAfter, localeTag),
            }), 'success')
            reloadAll()
          }}
        />
      )}
      {state.revoke.open && (
        <RevokeDialog
          t={t}
          localeTag={localeTag}
          state={state.revoke}
          dispatch={dispatch}
          usage={usageFind(state.revoke.usageId)}
          onCommitted={(hours, balanceAfter) => {
            onNotice(t('notice.revoked', {
              hours: hoursText(hours, localeTag),
              balance: balanceAfter === null ? EMPTY : hoursText(balanceAfter, localeTag),
            }), 'success')
            reloadAll()
          }}
        />
      )}
      {auditOpen && <AuditDialog t={t} onClose={() => { setAuditOpen(false) }} />}
    </div>
  )
}

/** 额度状态 → 状态标签文案（tag.*；未登记回退状态码原文）。 */
function statusLabel(status: 'active' | 'expiring' | 'expired' | 'used_up' | 'voided', t: Translate): string {
  const key = ledgerTagKey(status, false)
  return key !== null ? t(key) : status
}

/** 各行最近到期日的最小值（合计行展示，短日期；无可用额度为「—」）。 */
function earliestNearest(items: readonly { nearestExpiry: string | null }[]): string {
  let earliest: string | null = null
  for (const item of items) {
    if (item.nearestExpiry !== null && (earliest === null || item.nearestExpiry < earliest)) earliest = item.nearestExpiry
  }
  return earliest === null ? EMPTY : dateDayText(earliest)
}
