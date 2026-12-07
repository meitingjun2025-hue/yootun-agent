/**
 * 删除角色弹窗测试：无持有员工可确认、有持有员工禁用并改文案、服务端
 * ROLE_IN_USE 兜底同一提示、成功回调。运行：包 vitest 段。
 */
// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { apiMock, employeeRows, roleRows, testTranslate } from './support.ts'
import { useReducer, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DeleteRoleDialog } from '../../src/client/DeleteRoleDialog.tsx'
import { en } from '../../src/client/locales.ts'
import { initialWorkbenchUi, workbenchReducer, type WorkbenchUiState } from '../../src/client/workbench-ui.ts'

vi.mock('../../src/client/api.ts', () => ({
  hostAction: async (action: string, args?: Record<string, unknown>) => ({ status: 'ready', data: await apiMock.hostAction(action, args) }),
}))

const { hostAction } = apiMock

afterEach(cleanup)

beforeEach(() => {
  hostAction.mockReset()
  hostAction.mockImplementation(async action => {
    if (action === 'role.delete') return { roleId: roleRows[1]?.roleId, deleted: true, idempotentReplay: false }
    return {}
  })
})

const t = testTranslate

function deleteUi(roleIndex: 0 | 1): WorkbenchUiState {
  const loaded = workbenchReducer(initialWorkbenchUi(), { type: 'employees.loaded', rows: [...employeeRows], at: '2026-12-07T10:00:00Z' })
  const role = roleRows[roleIndex]
  if (role === undefined) throw new Error('missing role fixture')
  return workbenchReducer(loaded, { type: 'deleteDialog.open', role })
}

function DialogHarness(props: { ui: WorkbenchUiState; onDeleted?: () => void }): ReactNode {
  const [ui, dispatch] = useReducer(workbenchReducer, props.ui)
  return <DeleteRoleDialog t={t} ui={ui} dispatch={dispatch} onDeleted={props.onDeleted ?? (() => undefined)} />
}

describe('DeleteRoleDialog', () => {
  it('allows confirmation when no employee holds the role', async () => {
    const onDeleted = vi.fn()
    render(<DialogHarness ui={deleteUi(1)} onDeleted={onDeleted} />)
    const confirm = screen.getByRole('button', { name: en['action.confirmDelete'] }) as HTMLButtonElement
    expect(confirm.disabled).toBe(false)
    fireEvent.click(confirm)
    await waitFor(() => { expect(onDeleted).toHaveBeenCalledTimes(1) })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('replaces copy and disables confirmation while employees hold the role', () => {
    render(<DialogHarness ui={deleteUi(0)} />)
    const confirm = screen.getByRole('button', { name: en['action.confirmDelete'] }) as HTMLButtonElement
    expect(confirm.disabled).toBe(true)
    expect(screen.getByText('1 employees still hold this role; reassign them first.')).not.toBeNull()
    expect(screen.queryByText(en['dialog.delete.desc'].replace('{name}', 'System administrator'))).toBeNull()
  })

  it('maps concurrent ROLE_IN_USE to the same actionable copy', () => {
    const ui = workbenchReducer(deleteUi(1), { type: 'deleteDialog.failed', failure: { code: 'ROLE_IN_USE', detail: undefined } })
    render(<DialogHarness ui={ui} />)
    expect(screen.getByText('1 employees still hold this role; reassign them first.')).not.toBeNull()
  })
})
