/**
 * 作品面板（账号作品页右侧，xhs-work-list §2.6）：KPI 行四卡（作品数 / 曝光
 * 合计 / 涨粉合计 / 封面点击率，值与状态全部来自 works.list 的 summary，卡片
 * 不重复列表的失败提示）→ 固定高度的列表区域（无账号引导 / 加载骨架 / 失败
 * 提示 + 重试 / 空列表 / 高密度 12 列作品表格）。表格列序冻结：封面 + 标题 +
 * 类型徽标；排序由服务端执行：表头三态循环发起重查并回第 1 页（可排序 10 列 =
 * 发布时间 + 9 数值列）；缺失恒显示「—」并带缺口 tooltip（data_gap reason），
 * 不造 0；封面点击率百分比 clamp。行单击 / Enter 打开详情；请求在途
 * aria-busy；表头 aria-sort。区域下方是 kit Pager（固定 10 条/页，total 来自
 * 服务端）。
 * @module
 */
import { type ReactNode } from 'react'
import { Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { DataState, isOnInteractiveTarget, KpiCard, Pager } from '@yootun/dsh-client-ui-kit'
import {
  EMPTY, formatCount, formatDateTime, formatPercent, formatSeconds, gapFieldLabel,
  gapReasonText, nextWorkSort, type Translate, type WorkSortKey, type WorkSortState,
} from './format.ts'
import css from './workbench.module.css'
import type { XhsWorkRow, XhsWorksSummary } from './schema.ts'
import { NoteTypeBadge, WorkCover } from './WorkCover.tsx'

type WorksLoadState = 'loading' | 'ready' | 'error' | 'partial'

/** 页大小（固定 10，服务端分页；不提供页码大小选择）。 */
export const WORKS_PAGE_SIZE = 10

/** 12 列定义（列序冻结；key = 可排序 10 列，封面 / 标题不可排）。 */
interface WorkColumn {
  labelKey: Parameters<Translate>[0]
  key: WorkSortKey | null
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
  /** 页/排序请求在途：表格 aria-busy、Pager 按钮禁用。 */
  worksBusy: boolean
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

/** 作品面板组件。 */
export function WorksPanel(props: WorksPanelProps): ReactNode {
  const t = props.t
  const columns = buildColumns()
  const sort = props.worksSort
  const visibleWorks = props.works
  const summary = props.worksSummary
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
                    return <th key={column.labelKey} scope='col'>{t(column.labelKey)}</th>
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
                    {columns.map(column => <td key={column.labelKey}>{column.cell(row, t, props.localeTag)}</td>)}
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
