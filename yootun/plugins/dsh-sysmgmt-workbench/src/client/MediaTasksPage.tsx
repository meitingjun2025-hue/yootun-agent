/**
 * 媒体任务只读页：六项摘要、筛选、服务端分页表格与详情入口。本页不提供任何
 * 写操作，也不自动加载产物地址；详情完整参数只在用户打开弹窗时拉取。
 * @module
 */
import { useEffect, useState, type ReactNode } from 'react'
import { Button, Tag } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { DataCard, DataState, FilterBar, FilterMenu, KpiCard, Pager } from '@yootun/dsh-client-ui-kit'
import css from './workbench.module.css'
import { PAGE_SIZE } from './flows.ts'
import { MEDIA_STATUSES, mediaKindLabel, mediaStatusLabel, mediaStatusGroup, mediaStatusTone, mediaTimeText } from './format.ts'
import { MediaImageIcon, MediaVideoIcon } from './WorkbenchIcon.tsx'
import type { Translate } from './locales.ts'
import type { MediaTaskRow } from './schema.ts'
import type { WorkbenchUiAction, WorkbenchUiState } from './workbench-ui.ts'

export interface MediaTasksPageProps {
  t: Translate
  ui: WorkbenchUiState
  dispatch: (action: WorkbenchUiAction) => void
  /** 当前筛选与页码下的列表 + 摘要重载编排。 */
  onReload: () => void
}

/** 可空文本单元格：null → 占位；有值 → 单行省略且全文只在 title。 */
function MonoCell(props: { value: string | null }): ReactNode {
  if (props.value === null) return <span className={css.quiet}>—</span>
  return <span className={`${css.monoSecondary} ${css.ellipsisCell}`} title={props.value}>{props.value}</span>
}

/** 创建人：服务端 account 为 mono 主色；unknown / null 都明确显示未知。 */
function CreatorCell(props: { value: string | null; t: Translate }): ReactNode {
  if (props.value === null || props.value === 'unknown') {
    return <span className={css.quiet}>{props.t('media.creator.unknown')}</span>
  }
  return <span className={css.creatorAccount}>{props.value}</span>
}

/** 产物类型图标占位：即使服务端返回缩略图地址也不加载。 */
function KindIcon(props: { kind: string | null }): ReactNode {
  if (props.kind === 'video') return <MediaVideoIcon />
  if (props.kind === 'image') return <MediaImageIcon />
  return <span className={css.quiet}>—</span>
}

/** 状态筛选选项：精确状态前带分组，保证先读语义再读终态细节。 */
function statusItems(t: Translate): Array<{ id: string; label: string }> {
  return [
    { id: '', label: t('media.status.all') },
    ...MEDIA_STATUSES.map(status => ({
      id: status,
      label: `${mediaStatusGroup(t, status)} · ${mediaStatusLabel(t, status)}`,
    })),
  ]
}

/** 媒体任务表格行。 */
function MediaTaskTableRow(props: { row: MediaTaskRow; t: Translate; onOpen: () => void }): ReactNode {
  const { row, t, onOpen } = props
  return (
    <tr>
      <td className={css.nowrapCell}><KindIcon kind={row.kind} /></td>
      <td><MonoCell value={row.id} /></td>
      <td className={css.nowrapCell}><Tag tone='neutral'>{mediaKindLabel(t, row.kind)}</Tag></td>
      <td className={css.mediaModelCol}><MonoCell value={row.model} /></td>
      <td className={css.nowrapCell}>
        <span className={css.statusCell}>
          <Tag tone={mediaStatusTone(row.status)}>{mediaStatusLabel(t, row.status)}</Tag>
          <span className={css.statusGroup}>{mediaStatusGroup(t, row.status)}</span>
        </span>
      </td>
      <td><CreatorCell value={row.createdBy} t={t} /></td>
      <td><MonoCell value={row.robotId} /></td>
      <td className={css.nowrapCell} title={row.createdAt ?? undefined}>{mediaTimeText(row.createdAt)}</td>
      <td className={css.nowrapCell}>{row.errorCode === null ? <span className={css.quiet}>—</span> : <span className={css.monoSecondary}>{row.errorCode}</span>}</td>
      <td className={css.nowrapCell}>
        {row.id === null ? <span className={css.quiet}>—</span> : (
          <Button variant='ghost' size='sm' onClick={onOpen}>{t('media.action.detail')}</Button>
        )}
      </td>
    </tr>
  )
}

/**
 * Render the media tasks tab body.
 * @param props.t - page translate function.
 * @param props.ui - the whole page reducer state.
 * @param props.dispatch - page reducer dispatch.
 * @param props.onReload - retry/refresh the list and summary through one orchestration.
 * @returns the media tasks page element.
 */
export function MediaTasksPage(props: MediaTasksPageProps): ReactNode {
  const { t, ui, dispatch, onReload } = props
  const [createdByDraft, setCreatedByDraft] = useState(ui.mediaCreatedBy)

  // 提交值外部变化（清空 / 回第 1 页）时同步本地草稿；本地输入经 300ms debounce 提交。
  useEffect(() => { setCreatedByDraft(ui.mediaCreatedBy) }, [ui.mediaCreatedBy])
  useEffect(() => {
    if (createdByDraft === ui.mediaCreatedBy) return
    const timer = setTimeout(() => {
      dispatch({ type: 'media.filter', patch: { createdBy: createdByDraft } })
    }, 300)
    return () => clearTimeout(timer)
  }, [createdByDraft, dispatch, ui.mediaCreatedBy])

  const summary = ui.mediaSummary
  const summaryState = ui.mediaSummaryState === 'idle' || ui.mediaSummaryState === 'loading' ? 'loading' : 'ready'
  const activeFilters: Array<{ id: string; label: string; onClear: () => void }> = []
  if (ui.mediaKind !== '') {
    activeFilters.push({
      id: 'kind',
      label: `${t('media.kind')}: ${mediaKindLabel(t, ui.mediaKind)}`,
      onClear: () => { dispatch({ type: 'media.filter', patch: { kind: '' } }) },
    })
  }
  if (ui.mediaStatus !== '') {
    activeFilters.push({
      id: 'status',
      label: `${t('media.status')}: ${mediaStatusGroup(t, ui.mediaStatus)} · ${mediaStatusLabel(t, ui.mediaStatus)}`,
      onClear: () => { dispatch({ type: 'media.filter', patch: { status: '' } }) },
    })
  }
  if (ui.mediaCreatedBy.trim() !== '') {
    activeFilters.push({
      id: 'createdBy',
      label: `${t('media.createdBySearch')}: ${ui.mediaCreatedBy.trim()}`,
      onClear: () => { dispatch({ type: 'media.filter', patch: { createdBy: '' } }) },
    })
  }

  return (
    <div className={css.page}>
      {ui.mediaSummaryState === 'error' && <Tag tone='warning'>{t('media.summary.failed')}</Tag>}
      <div className={css.mediaKpiGrid}>
        <KpiCard label={t('media.kpi.total')} value={summary?.total ?? 0} footnote={t('media.kpi.total.foot')} state={summaryState} />
        <KpiCard
          label={t('media.kpi.requesting')}
          value={(summary?.counts.queued ?? 0) + (summary?.counts.running ?? 0)}
          footnote={t('media.kpi.requesting.foot', { queued: summary?.counts.queued ?? 0, running: summary?.counts.running ?? 0 })}
          state={summaryState}
        />
        <KpiCard label={t('media.kpi.completed')} value={summary?.counts.succeeded ?? 0} footnote={t('media.kpi.completed.foot')} state={summaryState} />
        <KpiCard label={t('media.kpi.failed')} value={summary?.counts.failed ?? 0} footnote={t('media.kpi.failed.foot')} state={summaryState} />
        <KpiCard
          label={t('media.kpi.ended')}
          value={(summary?.counts.cancelled ?? 0) + (summary?.counts.expired ?? 0) + (summary?.counts.unknown ?? 0)}
          footnote={t('media.kpi.ended.foot', {
            cancelled: summary?.counts.cancelled ?? 0,
            expired: summary?.counts.expired ?? 0,
            unknown: summary?.counts.unknown ?? 0,
          })}
          state={summaryState}
        />
        <KpiCard label={t('media.kpi.todayCharged')} value={summary?.todayChargedRequests ?? 0} footnote={t('media.kpi.todayCharged.foot')} state={summaryState} />
      </div>

      <DataCard
        title={t('media.title')}
        description={t('media.desc')}
        actions={<Button variant='ghost' size='sm' onClick={onReload}>{t('media.refresh')}</Button>}
        state={ui.mediaState === 'idle' ? 'loading' : ui.mediaState}
        onRetry={onReload}
        footnote={t('media.footnote')}
      >
        <FilterBar
          search={{
            value: createdByDraft,
            placeholder: t('media.createdBySearch'),
            onChange: setCreatedByDraft,
          }}
          chips={activeFilters}
          onClearAll={() => { dispatch({ type: 'media.filter', patch: { kind: '', status: '', createdBy: '' } }) }}
        >
          <FilterMenu
            label={t('media.kindFilter')}
            visibleLabel={t('media.kind')}
            currentLabel={ui.mediaKind === '' ? t('media.kind.all') : mediaKindLabel(t, ui.mediaKind)}
            items={[
              { id: '', label: t('media.kind.all') },
              { id: 'image', label: t('media.kind.image') },
              { id: 'video', label: t('media.kind.video') },
            ]}
            selectedId={ui.mediaKind}
            onSelect={kind => { dispatch({ type: 'media.filter', patch: { kind } }) }}
          />
          <FilterMenu
            label={t('media.statusFilter')}
            visibleLabel={t('media.status')}
            currentLabel={ui.mediaStatus === '' ? t('media.status.all') : `${mediaStatusGroup(t, ui.mediaStatus)} · ${mediaStatusLabel(t, ui.mediaStatus)}`}
            items={statusItems(t)}
            selectedId={ui.mediaStatus}
            onSelect={status => { dispatch({ type: 'media.filter', patch: { status } }) }}
          />
          <span className={css.countText}>{t('media.count', { count: ui.mediaTotal })}</span>
        </FilterBar>

        <div className={css.tableWrap}>
          <table className={css.dataTable}>
            <thead>
              <tr>
                <th scope='col'>{t('media.col.thumbnail')}</th>
                <th scope='col'>{t('media.col.id')}</th>
                <th scope='col'>{t('media.col.kind')}</th>
                <th scope='col' className={css.mediaModelCol}>{t('media.col.model')}</th>
                <th scope='col'>{t('media.col.status')}</th>
                <th scope='col'>{t('media.col.createdBy')}</th>
                <th scope='col'>{t('media.col.robotId')}</th>
                <th scope='col'>{t('media.col.createdAt')}</th>
                <th scope='col'>{t('media.col.errorCode')}</th>
                <th scope='col'>{t('media.col.actions')}</th>
              </tr>
            </thead>
            <tbody>
              {ui.media.map((row, index) => (
                <MediaTaskTableRow
                  key={`${row.id ?? `row-${index}`}:${row.createdAt ?? ''}`}
                  row={row}
                  t={t}
                  onOpen={() => {
                    if (row.id !== null) dispatch({ type: 'mediaDetail.open', row })
                  }}
                />
              ))}
            </tbody>
          </table>
        </div>

        {ui.mediaState === 'ready' && ui.media.length === 0 && <DataState state='empty' emptyLabel={t('media.empty')} />}
        <Pager
          page={ui.mediaPage}
          pageSize={PAGE_SIZE}
          total={ui.mediaTotal}
          onPage={page => { dispatch({ type: 'media.page', page }) }}
          busy={ui.mediaState === 'loading'}
        />
      </DataCard>
    </div>
  )
}
