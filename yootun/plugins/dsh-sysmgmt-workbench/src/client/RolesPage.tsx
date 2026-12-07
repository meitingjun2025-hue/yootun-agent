/**
 * 角色管理页：三张 KPI、搜索、角色表与行内编辑 / 删除入口。角色数小，不做
 * client 分页；可见工作台以官方 neutral Tag 组呈现。删除入口在仍有员工时禁用
 * 并用 title 说明原因，服务端 `ROLE_IN_USE` 由删除弹窗兜底。
 * @module
 */
import type { ReactNode } from 'react'
import { Button, Tag } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { DataCard, DataState, FilterBar, KpiCard } from '@yootun/dsh-client-ui-kit'
import css from './workbench.module.css'
import { workbenchLabel, WORKBENCH_IDS, type WorkbenchLabelId } from './format.ts'
import type { Translate } from './locales.ts'
import type { RoleRow } from './schema.ts'
import type { WorkbenchUiAction, WorkbenchUiState } from './workbench-ui.ts'

export interface RolesPageProps {
  t: Translate
  ui: WorkbenchUiState
  dispatch: (action: WorkbenchUiAction) => void
  /** 角色加载失败后的重试回调（页面组件保留双列表同一次加载编排）。 */
  onReload: () => void
}

/** 角色表格行。 */
function RoleTableRow(props: {
  row: RoleRow
  t: Translate
  onEdit: (row: RoleRow) => void
  onDelete: (row: RoleRow) => void
}): ReactNode {
  const { row, t, onEdit, onDelete } = props
  const inUse = row.employeeCount > 0
  const knownWorkbenches = row.workbenches.filter((id): id is WorkbenchLabelId => (WORKBENCH_IDS as readonly string[]).includes(id))
  return (
    <tr>
      <td className={css.nowrapCell}>{row.name ?? '—'}</td>
      <td><span className={css.monoSecondary}>{row.code ?? '—'}</span></td>
      <td>
        {knownWorkbenches.length === 0
          ? <span className={css.quiet}>{t('role.noWorkbench')}</span>
          : (
            <span className={css.tagGroup}>
              {knownWorkbenches.map(id => <Tag key={id} tone='neutral'>{workbenchLabel(t, id)}</Tag>)}
            </span>
          )}
      </td>
      <td className={css.numCol}>{row.employeeCount}</td>
      <td className={css.rowActionCol}>
        <Button variant='ghost' size='sm' onClick={() => { onEdit(row) }}>{t('action.edit')}</Button>
        <Button
          variant='ghost'
          size='sm'
          disabled={inUse}
          title={inUse ? t('dialog.delete.inUse', { count: row.employeeCount }) : undefined}
          onClick={() => { onDelete(row) }}
        >
          {t('action.delete')}
        </Button>
      </td>
    </tr>
  )
}

/**
 * Render the roles tab body.
 * @param props.t - page translate function.
 * @param props.ui - the whole page reducer state.
 * @param props.dispatch - page reducer dispatch.
 * @param props.onReload - retry both page lists after a roles load failure.
 * @returns the roles page element.
 */
export function RolesPage(props: RolesPageProps): ReactNode {
  const { t, ui, dispatch, onReload } = props
  const filtered = ui.roles.filter(row =>
    ui.rolesSearch === '' || (row.name ?? '').includes(ui.rolesSearch) || (row.code ?? '').includes(ui.rolesSearch),
  )
  const sysmgmtCount = ui.roles.filter(row => row.workbenches.includes('sysmgmt')).length
  const unassignedCount = ui.employees.filter(row => row.roleId === null).length

  return (
    <div className={css.page}>
      <div className={css.kpiGrid}>
        <KpiCard label={t('kpi.roles')} value={ui.roles.length} footnote={t('kpi.roles.foot')} />
        <KpiCard label={t('kpi.sysmgmtRoles')} value={sysmgmtCount} footnote={t('kpi.sysmgmtRoles.foot')} />
        <KpiCard label={t('kpi.unassigned')} value={unassignedCount} footnote={t('kpi.unassigned.foot')} />
      </div>
      <DataCard title={t('roles.title')} description={t('roles.desc')} state={ui.rolesState === 'idle' ? 'loading' : ui.rolesState} onRetry={onReload}>
        <FilterBar
          search={{
            value: ui.rolesSearch,
            placeholder: t('roles.search'),
            onChange: value => { dispatch({ type: 'roles.search', value }) },
          }}
        >
          <span className={css.countText}>{t('roles.count', { count: filtered.length })}</span>
        </FilterBar>
        <div className={css.tableWrap}>
          <table className={css.dataTable}>
            <thead>
              <tr>
                <th scope='col'>{t('col.role')}</th>
                <th scope='col'>{t('col.code')}</th>
                <th scope='col'>{t('col.workbenches')}</th>
                <th scope='col' className={css.numCol}>{t('col.employeeCount')}</th>
                <th scope='col' className={css.rowActionCol}>{t('col.actions')}</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map(row => (
                <RoleTableRow
                  key={row.roleId ?? `${row.code ?? 'role'}`}
                  row={row}
                  t={t}
                  onEdit={editRow => { dispatch({ type: 'roleDialog.open', mode: 'edit', row: editRow }) }}
                  onDelete={deleteRow => { dispatch({ type: 'deleteDialog.open', role: deleteRow }) }}
                />
              ))}
            </tbody>
          </table>
        </div>
        {ui.rolesState === 'ready' && filtered.length === 0 && <DataState state='empty' emptyLabel={t('roles.empty')} />}
      </DataCard>
    </div>
  )
}
