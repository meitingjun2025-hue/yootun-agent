/**
 * 作品面板（账号作品页右侧，xhs-work-list §2.6）：工具行（采集本账号全部——
 * 运行中且本账号在采时呈「采集中…」并禁用——+ 刷新 + 最近采集时间文本，采集
 * 状态取账号 machine 单例）→ 工具行下方状态区：运行中进度文案 + 「取消采集」
 * 按钮，或最近一次采集终态提示（完成 / 部分完成 / 失败 + 入库作品数；详情中
 * 途停止时另起一行停止提示）→ KPI 行四卡（作品数 / 曝光合计 / 涨粉合计 / 封
 * 面点击率，值与状态全部来自 works.list 的 summary，卡片不重复列表的失败提
 * 示）→ 固定高度的列表区域（无账号引导 / 加载骨架 / 失败提示 + 重试 / 空列
 * 表 / 高密度 12 列作品表格）。表格列序冻结：封面 + 标题 + 类型徽标；排序由
 * 服务端执行：表头三态循环发起重查并回第 1 页（可排序 10 列 = 发布时间 +
 * 9 数值列）；缺失恒显示「—」并带缺口 tooltip（data_gap reason），不造 0；
 * 封面点击率百分比 clamp。行单击 / Enter 打开详情；请求在途 aria-busy；表头
 * aria-sort。区域下方是 kit Pager（固定 10 条/页，total 来自服务端）。
 * @module
 */
import { useSyncExternalStore, type ReactNode } from 'react'
import { Button, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { DataState, isOnInteractiveTarget, KpiCard, Pager } from '@yootun/dsh-client-ui-kit'
import {
  EMPTY, formatCount, formatDateTime, formatPercent, formatSeconds, gapFieldLabel,
  gapReasonText, nextWorkSort, type Translate, type WorkSortKey, type WorkSortState,
} from './format.ts'
import css from './workbench.module.css'
import type { XhsWorkRow, XhsWorksSummary } from './schema.ts'
import { NoteTypeBadge, WorkCover } from './WorkCover.tsx'
import { getAccountsMachine } from './AccountSidebar.tsx'
import type { CollectState } from './accounts-machine.ts'

type WorksLoadState = 'loading' | 'ready' | 'error' | 'partial'

/** 页大小（固定 10，服务端分页；不提供页码大小选择）。 */
export const WORKS_PAGE_SIZE = 10

/** 12 列定义（列序冻结；key = 可排序 10 列，封面 / 标题不可排）。 */
interface WorkColumn {
  labelKey: Parameters<Translate>[0]
  key: WorkSortKey | null
  /** 固定宽列的表头/单元格类（如封面列钉最小内容宽，剩余空间让给标题列）。 */
  className?: string | undefined
  cell: (row: XhsWorkRow, t: Translate, localeTag: string) => ReactNode
}

export interface WorksPanelProps {
  t: Translate
  localeTag: string
  accountId: string
  works: XhsWorkRow[]
  worksState: WorksLoadState
  worksSort: WorkSortState
  /** 当前页（1 起）。 */
  worksPage: number
  /** 服务端 total（整账号行数；Pager 共用）。 */
  worksTotal: number
  /** works.list summary 整账号聚合值。 */
  worksSummary: XhsWorksSummary | null
  /** 页/排序请求在途：表格 aria-busy、Pager 按钮禁用、刷新按钮禁用。 */
  worksBusy: boolean
  /** 批量采集运行中：工具行的采集按钮一并禁用（与左栏 batchBusy 同源）。 */
  batchBusy: boolean
  onSortChange: (next: WorkSortState) => void
  onPageChange: (page: number) => void
  onRetryWorks: () => void
  onOpenWork: (accountId: string, row: XhsWorkRow) => void
}

/** 缺口单元格：值缺失时显示「—」并带缺口 tooltip（data_gap[field].reason）。 */
function GapCell(props: { row: XhsWorkRow; field: string; text: string; t: Translate }): ReactNode {
  const gap = props.row.data_gap
  const info = gap !== null && typeof gap === 'object' ? (gap as Record<string, unknown>)[props.field] : undefined
  const reason = info !== null && typeof info === 'object' && typeof (info as Record<string, unknown>).reason === 'string'
    ? (info as Record<string, unknown>).reason as string
    : null
  if (props.text !== EMPTY || reason === null) return <span>{props.text}</span>
  return (
    <Tooltip label={props.t('works.gapCell', { field: gapFieldLabel(props.field, props.t), reason: gapReasonText(reason, props.t) })} onlyWhenClipped portal>
      <span>{props.text}</span>
    </Tooltip>
  )
}

/** 数值列格（缺失恒「—」；缺口行带 tooltip）。 */
function numCell(row: XhsWorkRow, field: 'imp_count' | 'view_count' | 'like_count' | 'collect_count' | 'comment_count' | 'share_count' | 'fans_gain_count', t: Translate, localeTag: string): ReactNode {
  return <GapCell row={row} field={field} text={formatCount(row[field], localeTag)} t={t} />
}

/** 采集终态的摘要投影（collect.start 结果投影的白名单视图）。 */
interface CollectSummaryView {
  status: 'completed' | 'partial' | 'failed'
  /** 入库成功作品数（result.succeededWorkCount，缺失回退 ingest 成功清单长度）。 */
  works: number | null
}

/** 终态 run 投影 → 摘要（取消态不给提示：取消未保存，无作品数可报；无投影返回 null）。 */
function summaryOf(collect: CollectState | null): CollectSummaryView | null {
  if (collect === null) return null
  const status = collect.collectStatus
  if (status !== 'completed' && status !== 'partial' && status !== 'failed') return null
  const result = collect.result
  const works = typeof result?.succeededWorkCount === 'number' && Number.isFinite(result.succeededWorkCount)
    ? result.succeededWorkCount
    : Array.isArray(result?.ingest?.succeededWorkIds) ? result.ingest.succeededWorkIds.length : null
  return { status, works }
}

/** 详情采集中途停止提示（1201：作品已入库，缺口数 = 详情总量 − 已完成；验证码单独给原因）。 */
function stoppedHintOf(collect: CollectState, t: Translate): string | null {
  const reason = collect.detailStopReason ?? null
  if (reason === null || reason === '') return null
  const missing = Math.max(0, (collect.detailTotal ?? 0) - (collect.detailDone ?? 0))
  return t(reason === 'CAPTCHA_DETECTED' ? 'accounts.detailStoppedCaptcha' : 'accounts.detailStopped', { count: missing })
}

/** 运行中进度文案三选一：详情阶段进行中 / 中途停止提示 / 页数与篇数。 */
function progressTextOf(collect: CollectState, t: Translate): string {
  const detailTotal = collect.detailTotal ?? 0
  const detailDone = collect.detailDone ?? 0
  if (detailTotal > 0 && detailDone < detailTotal) {
    return t('accounts.collectingDetail', { done: detailDone, total: detailTotal })
  }
  return stoppedHintOf(collect, t) ?? t('accounts.collecting', { pages: collect.pagesDone, notes: collect.notesTotal })
}

/** 作品面板组件。 */
export function WorksPanel(props: WorksPanelProps): ReactNode {
  const t = props.t
  const columns = buildColumns()
  const sort = props.worksSort
  const visibleWorks = props.works
  const summary = props.worksSummary
  // 顶部工具行（对齐视频号作品表 toolbar 口径）：采集本账号全部（运行中且本账
  // 号在采时呈「采集中…」并禁用）+ 刷新（重拉当前账号作品列表）+ 最近采集时
  // 间文本。采集状态取账号 machine 单例（与 AccountSidebar 同一实例，无需页面
  // 转传）。
  const machine = getAccountsMachine()
  const accountsState = useSyncExternalStore(machine.subscribe, machine.get, machine.get)
  const collectRunning = accountsState.collect !== null && accountsState.collect.collectStatus === 'running'
  const collectHere = collectRunning
    && (accountsState.collect?.accountId === props.accountId || accountsState.collect?.accountId === '')
  const loginWaiting = accountsState.login !== null && accountsState.login.status === 'waiting'
  const collectLocked = props.accountId === '' || loginWaiting || accountsState.probing.size > 0
    || props.batchBusy || (collectRunning && !collectHere) || accountsState.chromeAvailable === false
  const accountRow = accountsState.accounts.find(row => row.accountId === props.accountId) ?? null
  // 最近一次采集终态（保留到下次采集开始）：只对本账号的 completed/partial/failed
  // 提示（cancelled 不提示——未保存，无作品数可报）；详情中途停止另起一行。
  const lastSummary = summaryOf(accountsState.lastCollect !== null && accountsState.lastCollect.accountId === props.accountId ? accountsState.lastCollect : null)
  const lastStoppedHint = accountsState.lastCollect !== null && lastSummary !== null ? stoppedHintOf(accountsState.lastCollect, t) : null
  // 列表区域四态：无账号引导 / 加载骨架 / 失败（提示 + 重试）/ 空列表 / 表格。
  // 部分失败（worksState = partial）保留已展示的行。
  const listLoading = props.worksState === 'loading' && props.accountId !== ''
  const listFailed = props.worksState === 'error'
  const listState = props.accountId === ''
    ? 'blank'
    : listLoading ? 'loading' : listFailed ? 'error' : visibleWorks.length === 0 ? 'blank' : 'ready'
  // KPI 卡不重复列表的失败提示：加载中呈骨架，其余按值渲染（缺失为「—」）。
  const kpiState = listLoading ? 'loading' : 'ready'

  return (
    <div className={css.worksPanelBody}>
      <div className={css.workToolbar}>
        <div className={css.workToolbarRow}>
          <Button
            variant='primary'
            size='sm'
            disabled={collectLocked || collectHere}
            aria-busy={collectHere || undefined}
            onClick={() => { void machine.startCollectFlow(props.accountId) }}
          >
            {collectHere ? t('works.collecting') : t('works.collect')}
          </Button>
          <Button
            variant='outline'
            size='sm'
            disabled={props.accountId === '' || props.worksBusy || collectRunning}
            aria-busy={props.worksBusy || undefined}
            onClick={props.onRetryWorks}
          >
            {props.worksBusy ? t('works.refreshing') : t('works.refresh')}
          </Button>
          <span className={css.toolbarNote}>
            {t('works.latestCollectedAt', { time: accountRow?.lastCollectedAt != null ? formatDateTime(accountRow.lastCollectedAt) : '—' })}
          </span>
        </div>
        {(collectHere && accountsState.collect !== null) || lastSummary !== null ? (
          <div className={css.toolbarStatus} role='status' aria-live='polite' aria-busy={collectHere || undefined}>
            {collectHere && accountsState.collect !== null && (
              <>
                {/* 详情阶段进行中（1201）切详情文案；中途停止切停止提示。 */}
                <span>{progressTextOf(accountsState.collect, t)}</span>
                <Button variant='ghost' size='sm' onClick={() => { void machine.cancelCollectFlow() }}>
                  {t('works.cancel')}
                </Button>
              </>
            )}
            {lastSummary !== null && (
              <span className={css.toolbarStatusFull} data-tone={lastSummary.status}>
                {lastSummary.status === 'failed'
                  ? t('works.collectSummary.failed')
                  : t(lastSummary.status === 'partial' ? 'works.collectSummary.partial' : 'works.collectSummary.completed', { works: lastSummary.works ?? 0 })}
              </span>
            )}
            {lastStoppedHint !== null && <span className={css.toolbarStatusFull}>{lastStoppedHint}</span>}
          </div>
        ) : null}
      </div>
      <div className={css.summaryGrid}>
        <KpiCard label={t('works.kpi.worksTotal')} value={formatCount(summary?.work_count ?? null, props.localeTag)} state={kpiState} />
        <KpiCard label={t('works.kpi.impTotal')} value={formatCount(summary?.imp_count ?? null, props.localeTag)} state={kpiState} />
        <KpiCard label={t('works.kpi.fansGainTotal')} value={formatCount(summary?.fans_gain_count ?? null, props.localeTag)} state={kpiState} />
        <KpiCard label={t('works.kpi.coverClick')} value={formatPercent(summary?.cover_click_rate_pct ?? null)} footnote={t('works.kpi.coverClickHint')} state={kpiState} />
      </div>
      <div className={`${css.tableWrap} ${css.worksTableWrap}`} role='region' aria-label={t('works.table.scrollLabel')} tabIndex={0} data-state={listState === 'ready' ? undefined : listState}>
        {listState === 'blank' && props.accountId === '' && <DataState state='empty' emptyLabel={t('works.noAccount')} />}
        {listState === 'blank' && props.accountId !== '' && <DataState state='empty' emptyLabel={t('works.empty')} />}
        {listState === 'loading' && <DataState state='loading' shape='rows' skeletonRows={WORKS_PAGE_SIZE} />}
        {listState === 'error' && <DataState state='error' onRetry={props.onRetryWorks} />}
        {listState === 'ready' && (
          <table className={css.workTable} aria-label={t('works.table.label')} aria-busy={props.worksBusy || undefined}>
            <thead>
              <tr>
                {columns.map(column => {
                  if (column.key === null) {
                    return <th key={column.labelKey} scope='col' className={column.className}>{t(column.labelKey)}</th>
                  }
                  const active = sort.key === column.key
                  const direction = active ? sort.direction : 'default'
                  return (
                    <th
                      key={column.labelKey}
                      scope='col'
                      aria-sort={direction === 'desc' ? 'descending' : direction === 'asc' ? 'ascending' : 'none'}
                    >
                      <button
                        type='button'
                        className={css.sortButton}
                        data-active={active || undefined}
                        aria-label={t('sort.aria', {
                          label: t(column.labelKey),
                          order: direction === 'desc' ? t('sort.desc') : direction === 'asc' ? t('sort.asc') : t('sort.default'),
                        })}
                        onClick={() => { props.onSortChange(nextWorkSort(sort, column.key as WorkSortKey)) }}
                      >
                        <span className={css.sortText}>{t(column.labelKey)}</span>
                        <span className={css.sortArrow} aria-hidden='true'>
                          {direction === 'desc' ? '↓' : direction === 'asc' ? '↑' : '↕'}
                        </span>
                      </button>
                    </th>
                  )
                })}
              </tr>
            </thead>
            <tbody>
              {visibleWorks.map(row => {
                const title = row.title ?? row.work_id
                return (
                  <tr
                    key={row.work_id}
                    tabIndex={0}
                    aria-label={t('row.detailAria', { title })}
                    onClick={event => { if (!isOnInteractiveTarget(event)) props.onOpenWork(props.accountId, row) }}
                    onKeyDown={event => {
                      if (event.key === 'Enter') {
                        event.preventDefault()
                        props.onOpenWork(props.accountId, row)
                      }
                    }}
                  >
                    {columns.map(column => <td key={column.labelKey} className={column.className}>{column.cell(row, t, props.localeTag)}</td>)}
                  </tr>
                )
              })}
            </tbody>
          </table>
        )}
      </div>
      {/* 页脚占位恒定：无数据时不渲染 Pager 但保留其高度，列表区域高度不随数据变化。 */}
      <div className={css.pagerSlot}>
        {visibleWorks.length > 0 && (
          <Pager
            page={props.worksPage}
            pageSize={WORKS_PAGE_SIZE}
            total={props.worksTotal}
            onPage={props.onPageChange}
            busy={props.worksBusy}
          />
        )}
      </div>
    </div>
  )
}

/** 12 列定义（数值格式化缺失恒「—」）。 */
function buildColumns(): WorkColumn[] {
  return [
    {
      labelKey: 'col.cover',
      key: null,
      className: css.colCover,
      cell: (row, t) => <WorkCover t={t} coverUrl={row.cover_url} />,
    },
    {
      labelKey: 'col.title',
      key: null,
      cell: (row, t) => (
        <span className={css.workCell}>
          <Tooltip label={row.title ?? row.work_id} onlyWhenClipped portal><span className={css.workTitleCell}>{row.title ?? row.work_id}</span></Tooltip>
          <NoteTypeBadge noteType={row.note_type} t={t} />
        </span>
      ),
    },
    { labelKey: 'col.publishTime', key: 'publish_time', cell: row => <span className={css.cellNowrap}>{formatDateTime(row.publish_time)}</span> },
    { labelKey: 'col.imp', key: 'imp_count', cell: (row, t, localeTag) => numCell(row, 'imp_count', t, localeTag) },
    { labelKey: 'col.view', key: 'view_count', cell: (row, t, localeTag) => numCell(row, 'view_count', t, localeTag) },
    { labelKey: 'col.like', key: 'like_count', cell: (row, t, localeTag) => numCell(row, 'like_count', t, localeTag) },
    { labelKey: 'col.collect', key: 'collect_count', cell: (row, t, localeTag) => numCell(row, 'collect_count', t, localeTag) },
    { labelKey: 'col.comment', key: 'comment_count', cell: (row, t, localeTag) => numCell(row, 'comment_count', t, localeTag) },
    { labelKey: 'col.share', key: 'share_count', cell: (row, t, localeTag) => numCell(row, 'share_count', t, localeTag) },
    { labelKey: 'col.fansGain', key: 'fans_gain_count', cell: (row, t, localeTag) => numCell(row, 'fans_gain_count', t, localeTag) },
    { labelKey: 'col.avgViewTime', key: 'avg_view_time_s', cell: (row, t) => <GapCell row={row} field='avg_view_time_s' text={formatSeconds(row.avg_view_time_s, t)} t={t} /> },
    { labelKey: 'col.coverClick', key: 'cover_click_rate_pct', cell: (row, t) => <GapCell row={row} field='cover_click_rate_pct' text={formatPercent(row.cover_click_rate_pct)} t={t} /> },
  ]
}
