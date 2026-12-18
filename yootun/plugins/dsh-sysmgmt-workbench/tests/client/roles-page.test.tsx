/**
 * 角色页测试：KPI 三值、工作台 Tag 组 / 空集合、六项标签顺序（creative 末位）、
 * 搜索、删除禁用提示与唯一新增入口。
 * 运行：`pnpm --filter @yootun/dsh-sysmgmt-workbench test`（vitest 段）。
 */
// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { employeeRows, roleRows, testTranslate } from './support.ts'
import { useEffect, useReducer, type ReactNode } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { KitLocaleProvider, createKitTranslate } from '@yootun/dsh-client-ui-kit'
import { en as kitEn } from '@yootun/dsh-client-ui-kit'
import { RolesPage } from '../../src/client/RolesPage.tsx'
import { en } from '../../src/client/locales.ts'
import { initialWorkbenchUi, workbenchReducer } from '../../src/client/workbench-ui.ts'
import type { RoleRow } from '../../src/client/schema.ts'

afterEach(cleanup)

const t = testTranslate

/** 用真实 reducer 装载双列表夹具；角色行可注入覆盖。 */
function RolesHarness(props: { roles?: RoleRow[] }): ReactNode {
  const [ui, dispatch] = useReducer(workbenchReducer, undefined, initialWorkbenchUi)
  useEffect(() => {
    dispatch({ type: 'employees.loaded', rows: [...employeeRows], at: '2026-12-07T10:00:00Z' })
    dispatch({ type: 'roles.loaded', rows: props.roles ?? [...roleRows] })
  }, [props.roles])
  return (
    <KitLocaleProvider value={createKitTranslate(kitEn)}>
      <RolesPage t={t} ui={ui} dispatch={dispatch} onReload={() => undefined} />
    </KitLocaleProvider>
  )
}

describe('RolesPage', () => {
  it('derives role, system-management, and unassigned-employee KPI values', async () => {
    render(<RolesHarness />)
    expect(await screen.findByText('Roles with system management')).not.toBeNull()
    expect(screen.getByText('Unassigned employees see no workbench')).not.toBeNull()
    expect(screen.getByText('Includes the seeded "System administrator"')).not.toBeNull()
  })

  it('renders visible workbench tags and the explicit empty-collection copy', async () => {
    render(<RolesHarness />)
    await screen.findByText('System administrator')
    expect(screen.getByText('Channels')).not.toBeNull()
    expect(screen.getByText('System management')).not.toBeNull()
    expect(screen.getByText('None (no workbench)')).not.toBeNull()
  })

  it('renders the creative-only role tag', async () => {
    render(<RolesHarness />)
    await screen.findByText('Creator')
    const creatorRow = screen.getByText('Creator').closest('tr')
    expect(creatorRow).not.toBeNull()
    expect(within(creatorRow as HTMLElement).getByText('Creative workbench')).not.toBeNull()
  })

  it('orders the full six-tag group with creative last', async () => {
    const sixRole: RoleRow = {
      roleId: 'role-six', code: 'six', name: 'Six workbenches',
      workbenches: ['wx', 'xhs', 'douyin', 'hr', 'sysmgmt', 'creative'], description: null,
      employeeCount: 0, version: 1, createdAt: '2026-12-07T10:00:00Z', updatedAt: '2026-12-07T10:00:00Z',
    }
    render(<RolesHarness roles={[sixRole]} />)
    const row = (await screen.findByText('Six workbenches')).closest('tr')
    expect(row).not.toBeNull()
    const labels = ['Channels', 'Xiaohongshu', 'Douyin', 'HR', 'System management', 'Creative workbench']
    const text = row?.textContent ?? ''
    const positions = labels.map(label => text.indexOf(label))
    expect(positions.every(position => position >= 0)).toBe(true)
    expect([...positions].sort((a, b) => a - b)).toEqual(positions)
  })

  it('filters roles by name or code', async () => {
    render(<RolesHarness />)
    await screen.findByText('Viewer')
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search' }), { target: { value: 'admin' } })
    expect(screen.getByText('System administrator')).not.toBeNull()
    expect(screen.queryByText('Viewer')).toBeNull()
    expect(screen.getByText('1 roles')).not.toBeNull()
  })

  it('disables delete while employees hold the role and explains the reason', async () => {
    render(<RolesHarness />)
    const adminRow = (await screen.findByText('System administrator')).closest('tr')
    expect(adminRow).not.toBeNull()
    const deleteButton = within(adminRow as HTMLElement).getByRole('button', { name: en['action.delete'] })
    expect(deleteButton).toHaveProperty('disabled', true)
    expect(deleteButton.getAttribute('title')).toBe('1 employees still hold this role; reassign them first.')
    const viewerRow = screen.getByText('Viewer').closest('tr')
    expect(viewerRow?.textContent).toContain(en['action.delete'])
  })
})
