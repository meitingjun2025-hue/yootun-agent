/**
 * 员工信息页：三张 KPI、搜索 / 角色筛选、client 分页（20 行）与员工表。
 * LLM Key 明文只存活在每行 {@linkcode KeyCell} 的组件态；筛选、翻页或列表
 * 重拉使旧行卸载 / 依赖变化，全文立即回到掩码。组件只渲染，业务归约在页面
 * reducer。
 * @module
 */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Button, Tag } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { DataCard, DataState, FilterBar, FilterMenu, KpiCard, Pager } from '@yootun/dsh-client-ui-kit'
import css from './workbench.module.css'
import { EyeIcon, EyeOffIcon } from './WorkbenchIcon.tsx'
import { fetchEmployeeFull, failureOf, PAGE_SIZE, type FlowFailure } from './flows.ts'
import type { Translate } from './locales.ts'
import type { EmployeeRow, RoleRow } from './schema.ts'
import type { WorkbenchUiAction, WorkbenchUiState } from './workbench-ui.ts'

export interface EmployeesPageProps {
  t: Translate
  ui: WorkbenchUiState
  dispatch: (action: WorkbenchUiAction) => void
}

/** 搜索草稿在本地缓冲 300ms；触发 reducer 时才重置分页并做最终过滤。 */
function useDebouncedEmployeeSearch(ui: WorkbenchUiState, dispatch: (action: WorkbenchUiAction) => void): [string, (value: string) => void] {
  const [draft, setDraft] = useState(ui.employeeSearch)
  useEffect(() => {
    if (draft === ui.employeeSearch) return
    const timer = window.setTimeout(() => { dispatch({ type: 'employees.search', value: draft }) }, 300)
    return () => { window.clearTimeout(timer) }
  }, [dispatch, draft, ui.employeeSearch])
  return [draft, setDraft]
}

/**
 * 单行 Key 显示 / 隐藏状态机：明文缓存、失败与在途请求序号都属于本组件；
 * 行对象被列表重拉替换时作废在途响应并回到掩码。
 * @param props.row - the employee list row.
 * @param props.t - page translate function.
 * @returns the key cell.
 */
function KeyCell(props: { row: EmployeeRow; t: Translate }): ReactNode {
  const { row, t } = props
  const [revealed, setRevealed] = useState(false)
  const [full, setFull] = useState<string | null>(null)
  const [failure, setFailure] = useState<FlowFailure | null>(null)
  const [loading, setLoading] = useState(false)
  const requestSeq = useRef(0)

  useEffect(() => {
    requestSeq.current += 1
    setLoading(false)
    setRevealed(false)
    setFull(null)
    setFailure(null)
  }, [row])

  if (!row.llmKeySet) return <span className={css.quiet}>{t('key.notSet')}</span>
  if (row.employeeId === null) {
    return (
      <span className={css.keyCell}>
        <span className={css.monoSecondary}>{row.llmKeyMasked ?? '—'}</span>
      </span>
    )
  }

  const toggle = async (): Promise<void> => {
    if (loading) return
    if (revealed) {
      requestSeq.current += 1
      setLoading(false)
      setRevealed(false)
      setFull(null)
      return
    }
    if (full === null) {
      const seq = ++requestSeq.current
      setLoading(true)
      const employeeId = row.employeeId
      if (employeeId === null) return
      try {
        const data = await fetchEmployeeFull(employeeId)
        if (requestSeq.current !== seq) return
        const fullKey = data.employee?.llmKey ?? null
        if (data.employee === null || fullKey === null) {
          setFailure({ code: 'EMPLOYEE_NOT_FOUND', detail: undefined })
          return
        }
        setFull(fullKey)
        setFailure(null)
        setRevealed(true)
      } catch (error) {
        if (requestSeq.current !== seq) return
        setFailure(failureOf(error))
      } finally {
        if (requestSeq.current === seq) setLoading(false)
      }
      return
    }
    setRevealed(true)
  }

  return (
    <span className={css.keyCell}>
      {revealed && full !== null
        ? <span className={css.monoKey} title={full}>{full}</span>
        : <span className={css.monoSecondary} title={row.llmKeyMasked ?? undefined}>{row.llmKeyMasked ?? '—'}</span>}
      <Button
        variant='ghost'
        size='sm'
        disabled={loading}
        aria-busy={loading || undefined}
        aria-label={revealed ? t('key.hide') : t('key.show')}
        title={revealed ? t('key.hide') : t('key.show')}
        onClick={() => { void toggle() }}
      >
        {revealed ? <EyeOffIcon /> : <EyeIcon />}
      </Button>
      {failure !== null && <span className={css.cellError}>{t('key.loadFailed')}</span>}
    </span>
  )
}

/** 员工表格行（角色 Tag 与 KeyCell 都保持 td 内层 inline 级）。 */
function EmployeeTableRow(props: {
  row: EmployeeRow
  roles: readonly RoleRow[]
  t: Translate
  onEdit: (row: EmployeeRow) => void
}): ReactNode {
  const { row, roles, t, onEdit } = props
  const role = roles.find(candidate => candidate.roleId !== null && candidate.roleId === row.roleId)
  const roleLabel = role?.name ?? row.roleName ?? row.roleCode ?? '—'
  return (
    <tr>
      <td>
        <div>
          <span className={css.employeeName}>{row.displayName ?? '—'}</span>
          <span className={css.accountMono} title={row.account ?? undefined}>{row.account ?? '—'}</span>
        </div>
      </td>
      <td className={css.nowrapCell}>{row.realName ?? '—'}</td>
      <td className={css.nowrapCell}>{row.department ?? '—'}</td>
      <td>
        {row.roleId === null
          ? <span className={css.quiet}>{t('role.unassigned')}</span>
          : <Tag tone='neutral'>{roleLabel}</Tag>}
      </td>
      <td><KeyCell row={row} t={t} /></td>
      <td className={css.rowActionCol}>
        <Button variant='ghost' size='sm' onClick={() => { onEdit(row) }}>{t('action.edit')}</Button>
      </td>
    </tr>
  )
}

/**
 * Render the employees tab body.
 * @param props.t - page translate function.
 * @param props.ui - the whole page reducer state.
 * @param props.dispatch - page reducer dispatch.
 * @returns the employees page element.
 */
export function EmployeesPage(props: EmployeesPageProps): ReactNode {
  const { t, ui, dispatch } = props
  const [searchDraft, setSearchDraft] = useDebouncedEmployeeSearch(ui, dispatch)
  const filtered = ui.employees
    .filter(row => ui.employeeRoleFilter === '' || row.roleId === ui.employeeRoleFilter)
    .filter(row => ui.employeeSearch === '' || (row.displayName ?? '').includes(ui.employeeSearch) || (row.account ?? '').toLowerCase().includes(ui.employeeSearch.toLowerCase()))
  const pageRows = filtered.slice((ui.employeePage - 1) * PAGE_SIZE, ui.employeePage * PAGE_SIZE)
  const assignedCount = ui.employees.filter(row => row.roleId !== null).length
  const keysCount = ui.employees.filter(row => row.llmKeySet).length
  const roleFilterLabel = ui.employeeRoleFilter === ''
    ? t('employees.roleFilter.all')
    : t('employees.roleFilter', { role: ui.roles.find(role => role.roleId === ui.employeeRoleFilter)?.name ?? ui.employeeRoleFilter })

  return (
    <div className={css.page}>
      <div className={css.kpiGrid}>
        <KpiCard
          label={t('kpi.employees')}
          value={ui.employees.length}
          footnote={t('kpi.employees.foot', { count: ui.employees.length })}
        />
        <KpiCard
          label={t('kpi.assigned')}
          value={assignedCount}
          footnote={t('kpi.assigned.foot', { count: ui.employees.length - assignedCount })}
        />
        <KpiCard
          label={t('kpi.keys')}
          value={keysCount}
          footnote={t('kpi.keys.foot', { count: ui.employees.length - keysCount })}
        />
      </div>
      <DataCard title={t('employees.title')} description={t('employees.desc')}>
        <FilterBar
          search={{
            value: searchDraft,
            onChange: value => { setSearchDraft(value) },
            placeholder: t('employees.search'),
          }}
        >
          <FilterMenu
            label={t('col.role')}
            currentLabel={roleFilterLabel}
            items={[
              { id: '', label: t('employees.roleFilter.all') },
              ...ui.roles.filter(role => role.roleId !== null).map(role => ({ id: role.roleId ?? '', label: role.name ?? role.code ?? role.roleId ?? '' })),
            ]}
            selectedId={ui.employeeRoleFilter}
            onSelect={roleId => { dispatch({ type: 'employees.roleFilter', roleId }) }}
          />
          <span className={css.countText}>{t('employees.count', { count: filtered.length })}</span>
        </FilterBar>
        <div className={css.tableWrap}>
          <table className={css.dataTable}>
            <thead>
              <tr>
                <th scope='col'>{t('col.employee')}</th>
                <th scope='col'>{t('col.realName')}</th>
                <th scope='col'>{t('col.department')}</th>
                <th scope='col'>{t('col.role')}</th>
                <th scope='col'>{t('col.llmKey')}</th>
                <th scope='col' className={css.rowActionCol}>{t('col.actions')}</th>
              </tr>
            </thead>
            <tbody>
              {pageRows.map(row => (
                <EmployeeTableRow
                  key={row.employeeId ?? `${row.account ?? 'row'}`}
                  row={row}
                  roles={ui.roles}
                  t={t}
                  onEdit={editRow => { dispatch({ type: 'employeeDialog.open', mode: 'edit', row: editRow, roles: ui.roles }) }}
                />
              ))}
            </tbody>
          </table>
        </div>
        {filtered.length === 0 && <DataState state='empty' emptyLabel={t('employees.empty')} />}
        <Pager
          page={ui.employeePage}
          pageSize={PAGE_SIZE}
          total={filtered.length}
          onPage={page => { dispatch({ type: 'employees.page', page }) }}
        />
      </DataCard>
      <div className={css.footerNote}><span>{t('footer.note')}</span></div>
    </div>
  )
}
