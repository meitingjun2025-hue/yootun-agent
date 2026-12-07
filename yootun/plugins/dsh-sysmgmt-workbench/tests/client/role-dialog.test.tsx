/**
 * 角色弹窗测试：新增 / 编辑、代码只读、五个固定顺序复选框、系统管理警示、
 * 代码正则预检与保存成功。运行：`pnpm --filter @yootun/dsh-sysmgmt-workbench test`。
 */
// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { apiMock, roleRows, testTranslate } from './support.ts'
import { useReducer, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { KitLocaleProvider, createKitTranslate } from '@yootun/dsh-client-ui-kit'
import { en as kitEn } from '@yootun/dsh-client-ui-kit'
import { RoleDialog } from '../../src/client/RoleDialog.tsx'
import { en } from '../../src/client/locales.ts'
import css from '../../src/client/workbench.module.css'
import { initialWorkbenchUi, workbenchReducer, type WorkbenchUiState } from '../../src/client/workbench-ui.ts'

vi.mock('../../src/client/api.ts', () => ({
  hostAction: async (action: string, args?: Record<string, unknown>) => ({ status: 'ready', data: await apiMock.hostAction(action, args) }),
}))

const { hostAction } = apiMock

afterEach(cleanup)

beforeEach(() => {
  hostAction.mockReset()
  hostAction.mockImplementation(async action => {
    if (action === 'role.create') return { role: roleRows[0], idempotentReplay: false }
    return {}
  })
})

const t = testTranslate

function openedUi(mode: 'create' | 'edit'): WorkbenchUiState {
  const loaded = workbenchReducer(initialWorkbenchUi(), { type: 'roles.loaded', rows: [...roleRows] })
  const row = roleRows[0]
  if (row === undefined) throw new Error('missing role fixture')
  const action = mode === 'edit'
    ? { type: 'roleDialog.open' as const, mode, row }
    : { type: 'roleDialog.open' as const, mode }
  return workbenchReducer(loaded, action)
}

function DialogHarness(props: { ui: WorkbenchUiState; onSaved?: () => void }): ReactNode {
  const [ui, dispatch] = useReducer(workbenchReducer, props.ui)
  return (
    <KitLocaleProvider value={createKitTranslate(kitEn)}>
      <RoleDialog t={t} ui={ui} dispatch={dispatch} onSaved={props.onSaved ?? (() => undefined)} />
    </KitLocaleProvider>
  )
}

describe('RoleDialog', () => {
  it('renders create fields and a mutable role code', () => {
    render(<DialogHarness ui={openedUi('create')} />)
    expect(screen.getByRole('dialog', { name: en['dialog.role.create'] })).not.toBeNull()
    expect(screen.getByLabelText('Role name')).not.toBeNull()
    expect(screen.getByLabelText('Role code')).not.toBeNull()
    expect(screen.getByLabelText('Description')).not.toBeNull()
  })

  it('scopes role field label layout without breaking official checkbox labels', () => {
    render(<DialogHarness ui={openedUi('create')} />)
    const fieldLabels = ['Role name', 'Role code', 'Description']
    for (const label of fieldLabels) {
      const input = screen.getByLabelText(label)
      expect(input.closest('label')?.className).toBe(css.fieldLabelBox)
    }
    const checkboxLabels = ['Channels', 'Xiaohongshu', 'Douyin', 'HR', 'System management']
    for (const label of checkboxLabels) {
      const checkbox = screen.getByRole('checkbox', { name: label })
      expect(checkbox.closest('label')?.className).not.toBe(css.fieldLabelBox)
    }
  })

  it('opens edit with readonly immutable code', () => {
    render(<DialogHarness ui={openedUi('edit')} />)
    expect(screen.getByRole('dialog', { name: en['dialog.role.edit'] })).not.toBeNull()
    expect(screen.queryByLabelText('Role code')).toBeNull()
    expect(screen.getByText('admin')).not.toBeNull()
    expect(screen.getByLabelText('Role name')).toHaveProperty('value', 'System administrator')
  })

  it('renders five workbench checkboxes in frozen order', () => {
    render(<DialogHarness ui={openedUi('create')} />)
    const labels = ['Channels', 'Xiaohongshu', 'Douyin', 'HR', 'System management']
    const boxes = labels.map(label => screen.getByRole('checkbox', { name: label }))
    expect(boxes.every(box => box instanceof HTMLInputElement)).toBe(true)
    expect(boxes.map(box => (box as HTMLInputElement).checked)).toEqual([false, false, false, false, false])
  })

  it('shows the system-management warning only while that workbench is checked', () => {
    render(<DialogHarness ui={openedUi('edit')} />)
    const sysmgmt = screen.getByRole('checkbox', { name: 'System management' }) as HTMLInputElement
    expect(sysmgmt.checked).toBe(true)
    expect(screen.getByText(en['dialog.role.sysmgmtWarning'])).not.toBeNull()
    fireEvent.click(sysmgmt)
    expect(screen.queryByText(en['dialog.role.sysmgmtWarning'])).toBeNull()
  })

  it('applies the role-code regex before enabling save', () => {
    render(<DialogHarness ui={openedUi('create')} />)
    const save = screen.getByRole('button', { name: en['action.save'] }) as HTMLButtonElement
    fireEvent.change(screen.getByLabelText('Role name'), { target: { value: 'Viewer' } })
    fireEvent.change(screen.getByLabelText('Role code'), { target: { value: 'Viewer' } })
    expect(save.disabled).toBe(true)
    fireEvent.change(screen.getByLabelText('Role code'), { target: { value: 'viewer' } })
    expect(save.disabled).toBe(false)
  })

  it('closes and calls onSaved after create succeeds', async () => {
    const onSaved = vi.fn()
    render(<DialogHarness ui={openedUi('create')} onSaved={onSaved} />)
    fireEvent.change(screen.getByLabelText('Role name'), { target: { value: 'Viewer' } })
    fireEvent.change(screen.getByLabelText('Role code'), { target: { value: 'viewer' } })
    fireEvent.click(screen.getByRole('button', { name: en['action.save'] }))
    await waitFor(() => { expect(onSaved).toHaveBeenCalledTimes(1) })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('keeps the version fixed when the role list refreshes while edit is open', async () => {
    hostAction.mockImplementation(async action => {
      if (action === 'role.update') return { role: roleRows[0], idempotentReplay: false }
      return {}
    })
    const loaded = workbenchReducer(initialWorkbenchUi(), { type: 'roles.loaded', rows: [...roleRows] })
    const role = roleRows[0]
    if (role === undefined) throw new Error('missing role fixture')
    const opened = workbenchReducer(loaded, { type: 'roleDialog.open', mode: 'edit', row: role })
    const refreshed: typeof roleRows = [{ ...role, version: 9 }]
    const ui = workbenchReducer(opened, { type: 'roles.loaded', rows: refreshed })
    const onSaved = vi.fn()
    render(<DialogHarness ui={ui} onSaved={onSaved} />)
    fireEvent.click(screen.getByRole('button', { name: en['action.save'] }))
    await waitFor(() => { expect(onSaved).toHaveBeenCalledTimes(1) })
    expect(hostAction).toHaveBeenCalledWith('role.update', expect.objectContaining({ roleId: 'role-1', expectedVersion: 2 }))
  })
})
