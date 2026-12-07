/**
 * 员工页测试：KPI 推导、搜索 / 角色筛选 / client 分页、KeyCell 全文生命周期、
 * 失败保留掩码、列表更新自动掩码与空态。不经过 WorkbenchPage 外壳。
 * 运行：`pnpm --filter @yootun/dsh-sysmgmt-workbench test`（vitest 段）。
 */
// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { apiMock, employeeFull, testTranslate } from './support.ts'
import { useEffect, useReducer, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { KitLocaleProvider, createKitTranslate } from '@yootun/dsh-client-ui-kit'
import { en as kitEn } from '@yootun/dsh-client-ui-kit'
import { EmployeesPage } from '../../src/client/EmployeesPage.tsx'
import { en } from '../../src/client/locales.ts'
import type { EmployeeRow, RoleRow } from '../../src/client/schema.ts'
import { initialWorkbenchUi, workbenchReducer } from '../../src/client/workbench-ui.ts'

vi.mock('../../src/client/api.ts', () => ({
  hostAction: async (action: string, args?: Record<string, unknown>) => ({ status: 'ready', data: await apiMock.hostAction(action, args) }),
}))

const { hostAction } = apiMock

afterEach(cleanup)

beforeEach(() => {
  hostAction.mockReset()
  hostAction.mockImplementation(async action => {
    if (action === 'employee.get') return { employee: employeeFull }
    return {}
  })
})

const t = testTranslate
const roleRows: RoleRow[] = [{
  roleId: 'role-1', code: 'admin', name: 'System administrator', workbenches: ['sysmgmt'], description: null,
  employeeCount: 0, version: 1, createdAt: null, updatedAt: null,
}]

function employee(index: number): EmployeeRow {
  const id = String(index + 1).padStart(3, '0')
  return {
    employeeId: `employee-${id}`, account: `E${id}`, displayName: `Employee ${id}`, realName: null, department: 'Support',
    roleId: index === 0 ? 'role-1' : null, roleCode: index === 0 ? 'admin' : null, roleName: index === 0 ? 'System administrator' : null,
    llmKeySet: index === 0, llmKeyMasked: index === 0 ? 'sk-••••••••a1b2' : null,
  }
}

/** 用真实 reducer 装载夹具，避免测试自造页面状态偏离页面实现。 */
function EmployeesHarness(props: { employees: EmployeeRow[]; roles?: RoleRow[] }): ReactNode {
  const [ui, dispatch] = useReducer(workbenchReducer, undefined, initialWorkbenchUi)
  useEffect(() => {
    dispatch({ type: 'roles.loaded', rows: props.roles ?? roleRows })
    dispatch({ type: 'employees.loaded', rows: props.employees, at: '2026-12-07T10:00:00Z' })
  }, [props.employees, props.roles])
  return (
    <KitLocaleProvider value={createKitTranslate(kitEn)}>
      <EmployeesPage t={t} ui={ui} dispatch={dispatch} />
    </KitLocaleProvider>
  )
}

describe('EmployeesPage KPI and filters', () => {
  it('derives three KPI values from employee rows', async () => {
    render(<EmployeesHarness employees={[employee(0), employee(1), employee(2)]} />)
    expect(await screen.findByText('3')).not.toBeNull()
    expect(screen.getAllByText('1')).toHaveLength(2)
    expect(screen.getByText('3 in total')).not.toBeNull()
    expect(screen.getByText('2 unassigned; they see no workbench')).not.toBeNull()
    expect(screen.getByText('2 without a key')).not.toBeNull()
  })

  it('client-pages 21 rows and resets to page 1 after search', async () => {
    render(<EmployeesHarness employees={Array.from({ length: 21 }, (_, index) => employee(index))} />)
    await screen.findByText('21 employees')
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
    expect(await screen.findByText('E021')).not.toBeNull()
    expect(screen.queryByText('E001')).toBeNull()
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search' }), { target: { value: 'E021' } })
    await waitFor(() => { expect(screen.getByText('1 employees')).not.toBeNull() })
    expect(screen.getByText('E021')).not.toBeNull()
    expect(screen.queryByText('E002')).toBeNull()
  })

  it('filters by role through the official menu and resets pagination', async () => {
    render(<EmployeesHarness employees={Array.from({ length: 21 }, (_, index) => employee(index))} />)
    await screen.findByText('21 employees')
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
    await screen.findByText('E021')
    fireEvent.click(screen.getByRole('button', { name: 'Role' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'System administrator' }))
    expect(await screen.findByText('1 employees')).not.toBeNull()
    expect(screen.getByText('E001')).not.toBeNull()
    expect(screen.queryByText('E002')).toBeNull()
  })

  it('shows the shared empty state when no row matches', async () => {
    render(<EmployeesHarness employees={[employee(0)]} />)
    await screen.findByText('E001')
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search' }), { target: { value: 'missing' } })
    expect(await screen.findByText(en['employees.empty'])).not.toBeNull()
  })
})

describe('Employee KeyCell state machine', () => {
  const FULL_KEY = 'sk-live-9f3a7c2e5b8d4a6110c3e7f2d9b8a4c6'
  it('has no reveal affordance when llmKeySet is false', async () => {
    render(<EmployeesHarness employees={[employee(1)]} />)
    await screen.findByText('Not set')
    expect(screen.queryByRole('button', { name: en['key.show'] })).toBeNull()
  })

  it('does not request employee.get when a key-bearing row has no id', async () => {
    const missingId: EmployeeRow = { ...employee(0), employeeId: null }
    render(<EmployeesHarness employees={[missingId]} />)
    await screen.findByText('sk-••••••••a1b2')
    expect(screen.queryByRole('button', { name: en['key.show'] })).toBeNull()
    expect(hostAction).not.toHaveBeenCalled()
  })

  it('treats a missing employee or cleared key as a failed reveal', async () => {
    hostAction.mockImplementation(async action => {
      if (action === 'employee.get') return { employee: null }
      return {}
    })
    render(<EmployeesHarness employees={[employee(0)]} />)
    await screen.findByText('sk-••••••••a1b2')
    fireEvent.click(screen.getByRole('button', { name: en['key.show'] }))
    expect(await screen.findByText(en['key.loadFailed'])).not.toBeNull()
    expect(screen.getByRole('button', { name: en['key.show'] })).not.toBeNull()
    expect(screen.queryByRole('button', { name: en['key.hide'] })).toBeNull()
    expect(screen.queryByText(FULL_KEY)).toBeNull()
  })

  it('fetches only through this cell, shows full key, and hides again', async () => {
    render(<EmployeesHarness employees={[employee(0)]} />)
    await screen.findByText('sk-••••••••a1b2')
    fireEvent.click(screen.getByRole('button', { name: en['key.show'] }))
    expect(await screen.findByText(FULL_KEY)).not.toBeNull()
    expect(hostAction).toHaveBeenCalledWith('employee.get', { employeeId: 'employee-001' })
    fireEvent.click(screen.getByRole('button', { name: en['key.hide'] }))
    expect(await screen.findByText('sk-••••••••a1b2')).not.toBeNull()
    expect(screen.queryByRole('button', { name: en['key.hide'] })).toBeNull()
  })

  it('keeps one in-flight employee.get while the reveal button is disabled', async () => {
    let resolveFull!: (value: unknown) => void
    hostAction.mockImplementation(action => {
      if (action !== 'employee.get') return Promise.resolve({})
      return new Promise(resolve => { resolveFull = resolve as (value: unknown) => void })
    })
    render(<EmployeesHarness employees={[employee(0)]} />)
    await screen.findByText('sk-••••••••a1b2')
    const show = screen.getByRole('button', { name: en['key.show'] })
    fireEvent.click(show)
    expect(await screen.findByRole('button', { name: en['key.show'] })).toHaveProperty('disabled', true)
    fireEvent.click(screen.getByRole('button', { name: en['key.show'] }))
    expect(hostAction).toHaveBeenCalledTimes(1)
    resolveFull({ employee: employeeFull })
    expect(await screen.findByText(FULL_KEY)).not.toBeNull()
    expect((screen.getByRole('button', { name: en['key.hide'] }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('discards an old employee.get response after the row object is replaced', async () => {
    let resolveFull!: (value: unknown) => void
    hostAction.mockImplementation(action => {
      if (action !== 'employee.get') return Promise.resolve({})
      return new Promise(resolve => { resolveFull = resolve as (value: unknown) => void })
    })
    const initial = [employee(0)]
    const { rerender } = render(<EmployeesHarness employees={initial} />)
    await screen.findByText('sk-••••••••a1b2')
    fireEvent.click(screen.getByRole('button', { name: en['key.show'] }))
    expect(hostAction).toHaveBeenCalledTimes(1)
    const replaced = [employee(0)]
    rerender(<EmployeesHarness employees={replaced} />)
    await screen.findByText('sk-••••••••a1b2')
    resolveFull({ employee: employeeFull })
    await new Promise(resolve => { setTimeout(resolve, 20) })
    expect(screen.queryByText(FULL_KEY)).toBeNull()
    expect(screen.getByText('sk-••••••••a1b2')).not.toBeNull()
  })

  it('keeps the mask and shows the local load-failed copy when employee.get fails', async () => {
    hostAction.mockImplementation(async action => {
      if (action === 'employee.get') throw Object.assign(new Error('route failed'), { name: 'HostActionError', code: 'TIMEOUT' })
      return {}
    })
    render(<EmployeesHarness employees={[employee(0)]} />)
    await screen.findByText('sk-••••••••a1b2')
    fireEvent.click(screen.getByRole('button', { name: en['key.show'] }))
    expect(await screen.findByText(en['key.loadFailed'])).not.toBeNull()
    expect(screen.getByText('sk-••••••••a1b2')).not.toBeNull()
    expect(screen.queryByRole('button', { name: en['key.hide'] })).toBeNull()
  })

  it('resets a revealed full key when the list row is replaced', async () => {
    const initial = [employee(0)]
    const { rerender } = render(<EmployeesHarness employees={initial} />)
    await screen.findByText('sk-••••••••a1b2')
    fireEvent.click(screen.getByRole('button', { name: en['key.show'] }))
    await screen.findByText(FULL_KEY)
    const first = initial[0]
    if (first === undefined) throw new Error('missing employee fixture')
    const replaced: EmployeeRow[] = [{ ...first, llmKeyMasked: 'sk-••••••••zzzz' }]
    rerender(<EmployeesHarness employees={replaced} />)
    await screen.findByText('sk-••••••••zzzz')
    expect(screen.queryByText(FULL_KEY)).toBeNull()
    expect(screen.getByRole('button', { name: en['key.show'] })).not.toBeNull()
  })
})
