/**
 * 员工弹窗测试：新增 / 编辑字段、编辑拉全文、Key 显隐、清除互斥、client
 * 预检、并发重载与保存成功关闭。页面级 Toast 在 workbench-page 集成测试覆盖。
 * 运行：`pnpm --filter @yootun/dsh-sysmgmt-workbench test`（vitest 段）。
 */
// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { apiMock, employeeFull, employeeRows, roleRows, testTranslate } from './support.ts'
import { useReducer, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { KitLocaleProvider, createKitTranslate } from '@yootun/dsh-client-ui-kit'
import { en as kitEn } from '@yootun/dsh-client-ui-kit'
import { EmployeeDialog } from '../../src/client/EmployeeDialog.tsx'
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
    if (action === 'employee.get') return { employee: employeeFull }
    if (action === 'employee.create') return { employee: employeeRows[0] }
    return {}
  })
})

const t = testTranslate

function openedUi(mode: 'create' | 'edit'): WorkbenchUiState {
  const loaded = workbenchReducer(initialWorkbenchUi(), { type: 'employees.loaded', rows: [...employeeRows], at: '2026-12-07T10:00:00Z' })
  const withRoles = workbenchReducer(loaded, { type: 'roles.loaded', rows: [...roleRows] })
  const row = employeeRows[0]
  if (row === undefined) throw new Error('missing employee fixture')
  const action = mode === 'edit'
    ? { type: 'employeeDialog.open' as const, mode, row, roles: [...roleRows] }
    : { type: 'employeeDialog.open' as const, mode, roles: [...roleRows] }
  return workbenchReducer(withRoles, action)
}

function DialogHarness(props: { ui: WorkbenchUiState; onSaved?: () => void }): ReactNode {
  const [ui, dispatch] = useReducer(workbenchReducer, props.ui)
  return (
    <KitLocaleProvider value={createKitTranslate(kitEn)}>
      <EmployeeDialog t={t} ui={ui} dispatch={dispatch} onSaved={props.onSaved ?? (() => undefined)} />
    </KitLocaleProvider>
  )
}

describe('EmployeeDialog fields and edit loading', () => {
  it('renders create title and editable account', () => {
    render(<DialogHarness ui={openedUi('create')} />)
    expect(screen.getByRole('dialog', { name: en['dialog.employee.create'] })).not.toBeNull()
    expect(screen.getByLabelText('Display name')).not.toBeNull()
    expect(screen.getByLabelText('Account')).not.toBeNull()
    expect(screen.getByLabelText('Real name')).not.toBeNull()
    expect(screen.getByLabelText('Department')).not.toBeNull()
    expect(screen.getByLabelText('Department path')).not.toBeNull()
    expect(screen.getByText('Unassigned')).not.toBeNull()
  })

  it('opens edit with readonly account and fills llmKey after employee.get', async () => {
    render(<DialogHarness ui={openedUi('edit')} />)
    expect(screen.getByRole('dialog', { name: en['dialog.employee.edit'] })).not.toBeNull()
    expect(screen.queryByLabelText('Account')).toBeNull()
    expect(screen.getByText('E001')).not.toBeNull()
    const keyInput = await screen.findByLabelText('LLM key')
    expect((keyInput as HTMLInputElement).value).toBe(employeeFull.llmKey)
    hostAction.mockClear()
    fireEvent.change(screen.getByLabelText('Display name'), { target: { value: 'Typed Name' } })
    await new Promise(resolve => { setTimeout(resolve, 20) })
    expect(hostAction).not.toHaveBeenCalled()
  })

  it('toggles the key input between password and text', async () => {
    render(<DialogHarness ui={openedUi('edit')} />)
    const keyInput = await screen.findByLabelText('LLM key') as HTMLInputElement
    expect(keyInput.type).toBe('password')
    fireEvent.click(screen.getByRole('button', { name: en['action.show'] }))
    const revealed = screen.getByLabelText('LLM key') as HTMLInputElement
    expect(revealed.type).toBe('text')
    fireEvent.click(screen.getByRole('button', { name: en['action.hide'] }))
    expect((screen.getByLabelText('LLM key') as HTMLInputElement).type).toBe('password')
  })

  it('disables the key input and clears its draft when clear is checked', async () => {
    render(<DialogHarness ui={openedUi('edit')} />)
    const keyInput = await screen.findByLabelText('LLM key') as HTMLInputElement
    fireEvent.change(keyInput, { target: { value: 'new-key' } })
    fireEvent.click(screen.getByRole('checkbox', { name: en['field.llmKey.clear'] }))
    const clearedInput = screen.getByLabelText('LLM key') as HTMLInputElement
    expect(clearedInput.disabled).toBe(true)
    expect(clearedInput.value).toBe('')
  })
})

describe('EmployeeDialog validation and mutation', () => {
  it('disables save until required create fields are present', () => {
    render(<DialogHarness ui={openedUi('create')} />)
    const save = screen.getByRole('button', { name: en['action.save'] }) as HTMLButtonElement
    expect(save.disabled).toBe(true)
    fireEvent.change(screen.getByLabelText('Display name'), { target: { value: 'Zhao Fang' } })
    expect(save.disabled).toBe(true)
    fireEvent.change(screen.getByLabelText('Account'), { target: { value: 'E001' } })
    expect(save.disabled).toBe(false)
  })

  it('rejects a key together with clear-key client-side', async () => {
    const withFull = workbenchReducer(openedUi('edit'), { type: 'employeeDialog.reloaded', full: employeeFull })
    const dialog = withFull.employeeDialog
    if (dialog === null) throw new Error('missing dialog state')
    const ui: WorkbenchUiState = {
      ...withFull,
      employeeDialog: {
        ...dialog,
        form: { ...dialog.form, llmKey: 'new-key', clearLlmKey: true },
      },
    }
    render(<DialogHarness ui={ui} />)
    const save = screen.getByRole('button', { name: en['action.save'] }) as HTMLButtonElement
    expect(save.disabled).toBe(true)
  })

  it('closes and calls onSaved after a successful create', async () => {
    const onSaved = vi.fn()
    render(<DialogHarness ui={openedUi('create')} onSaved={onSaved} />)
    fireEvent.change(screen.getByLabelText('Display name'), { target: { value: 'Zhao Fang' } })
    fireEvent.change(screen.getByLabelText('Account'), { target: { value: 'E001' } })
    fireEvent.click(screen.getByRole('button', { name: en['action.save'] }))
    await waitFor(() => { expect(onSaved).toHaveBeenCalledTimes(1) })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('fails the full-fetch loading state when the employee is missing', async () => {
    hostAction.mockImplementation(async action => {
      if (action === 'employee.get') return { employee: null }
      return {}
    })
    render(<DialogHarness ui={openedUi('edit')} />)
    expect(await screen.findByRole('button', { name: en['action.reload'] })).not.toBeNull()
    expect(screen.getByText(en['error.EMPLOYEE_NOT_FOUND'])).not.toBeNull()
    expect(screen.queryByText(en['header.status.loading'])).toBeNull()
  })

  it('reuses the create idempotency key after toggling key visibility', async () => {
    const onSaved = vi.fn()
    let createCount = 0
    hostAction.mockImplementation(async action => {
      if (action === 'employee.create') {
        createCount += 1
        if (createCount === 1) throw Object.assign(new Error('timed out'), { name: 'HostActionError', code: 'TIMEOUT' })
        return { employee: employeeRows[0] }
      }
      return {}
    })
    render(<DialogHarness ui={openedUi('create')} onSaved={onSaved} />)
    fireEvent.change(screen.getByLabelText('Display name'), { target: { value: 'Zhao Fang' } })
    fireEvent.change(screen.getByLabelText('Account'), { target: { value: 'E001' } })
    fireEvent.click(screen.getByRole('button', { name: en['action.save'] }))
    expect(await screen.findByText(en['error.TIMEOUT'])).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: en['action.show'] }))
    fireEvent.click(screen.getByRole('button', { name: en['action.hide'] }))
    fireEvent.click(screen.getByRole('button', { name: en['action.save'] }))
    await waitFor(() => { expect(onSaved).toHaveBeenCalledTimes(1) })
    const createCalls = hostAction.mock.calls.filter(([action]) => action === 'employee.create')
    expect(createCalls).toHaveLength(2)
    const firstKey = (createCalls[0]?.[1] as { idempotencyKey?: string }).idempotencyKey
    const secondKey = (createCalls[1]?.[1] as { idempotencyKey?: string }).idempotencyKey
    expect(firstKey).toBe(secondKey)
    expect(firstKey).toMatch(/^hr:admin:employee-create:[0-9a-f]{32}$/u)
  })

  it('shows reload after concurrent modification and refetches the full employee', async () => {
    const failedUi = workbenchReducer(openedUi('edit'), {
      type: 'employeeDialog.reloaded', full: employeeFull,
    })
    const ui = workbenchReducer(failedUi, { type: 'employeeDialog.failed', failure: { code: 'CONCURRENT_MODIFICATION', detail: undefined } })
    render(<DialogHarness ui={ui} />)
    const reload = screen.getByRole('button', { name: en['action.reload'] })
    fireEvent.click(reload)
    await waitFor(() => { expect(hostAction).toHaveBeenCalledWith('employee.get', { employeeId: 'employee-1' }) })
    expect(screen.getByLabelText('LLM key')).not.toBeNull()
  })

  it('gives a failed full fetch a retryable error state', async () => {
    hostAction.mockImplementation(async action => {
      if (action === 'employee.get') throw Object.assign(new Error('route failed'), { name: 'HostActionError', code: 'TIMEOUT' })
      return {}
    })
    render(<DialogHarness ui={openedUi('edit')} />)
    expect(await screen.findByRole('button', { name: en['action.reload'] })).not.toBeNull()
    expect(screen.queryByText(en['header.status.loading'])).toBeNull()
    hostAction.mockImplementation(async action => {
      if (action === 'employee.get') return { employee: employeeFull }
      return {}
    })
    fireEvent.click(screen.getByRole('button', { name: en['action.reload'] }))
    expect(await screen.findByLabelText('LLM key')).toHaveProperty('value', employeeFull.llmKey)
    expect(screen.queryByRole('button', { name: en['action.reload'] })).toBeNull()
  })

  it('resets the whole form after concurrent reload and saves the server version', async () => {
    const serverFull = { ...employeeFull, displayName: 'Server Name', version: 9 }
    hostAction.mockImplementation(async action => {
      if (action === 'employee.get') return { employee: serverFull }
      if (action === 'employee.update') return { employee: serverFull }
      return {}
    })
    const loaded = workbenchReducer(openedUi('edit'), { type: 'employeeDialog.reloaded', full: employeeFull })
    const ui = workbenchReducer(loaded, { type: 'employeeDialog.failed', failure: { code: 'CONCURRENT_MODIFICATION', detail: undefined } })
    const onSaved = vi.fn()
    render(<DialogHarness ui={ui} onSaved={onSaved} />)
    fireEvent.change(screen.getByLabelText('Display name'), { target: { value: 'Local Name' } })
    fireEvent.click(screen.getByRole('button', { name: en['action.reload'] }))
    const displayName = await screen.findByLabelText('Display name') as HTMLInputElement
    await new Promise(resolve => { setTimeout(resolve, 20) })
    expect(hostAction.mock.calls).toEqual([['employee.get', { employeeId: 'employee-1' }]])
    await waitFor(() => { expect(displayName.value).toBe('Server Name') })
    expect(screen.queryByRole('button', { name: en['action.reload'] })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: en['action.save'] }))
    await waitFor(() => { expect(onSaved).toHaveBeenCalledTimes(1) })
    expect(hostAction).toHaveBeenCalledWith('employee.update', expect.objectContaining({
      employeeId: 'employee-1', expectedVersion: 9, displayName: 'Server Name',
    }))
  })

  it('restores and saves the server department path after full load', async () => {
    hostAction.mockImplementation(async action => {
      if (action === 'employee.update') return { employee: employeeRows[0] }
      return {}
    })
    const ui = workbenchReducer(openedUi('edit'), { type: 'employeeDialog.reloaded', full: employeeFull })
    const onSaved = vi.fn()
    render(<DialogHarness ui={ui} onSaved={onSaved} />)
    const departmentPath = screen.getByLabelText('Department path') as HTMLInputElement
    expect(departmentPath.value).toBe('Company/People')
    fireEvent.click(screen.getByRole('button', { name: en['action.save'] }))
    await waitFor(() => { expect(onSaved).toHaveBeenCalledTimes(1) })
    expect(hostAction).toHaveBeenCalledWith('employee.update', expect.objectContaining({
      departmentPath: 'Company/People',
    }))
  })

  it('scopes form label layout without breaking the official checkbox label', () => {
    const ui = workbenchReducer(openedUi('edit'), { type: 'employeeDialog.reloaded', full: employeeFull })
    render(<DialogHarness ui={ui} />)
    const fieldInput = screen.getByLabelText('Department path')
    expect(fieldInput.closest('label')?.className).toBe(css.fieldLabelBox)
    const checkbox = screen.getByRole('checkbox', { name: en['field.llmKey.clear'] })
    expect(checkbox.closest('label')?.className).not.toBe(css.fieldLabelBox)
  })

  it('expands the key input inside its flex row', () => {
    const ui = workbenchReducer(openedUi('edit'), { type: 'employeeDialog.reloaded', full: employeeFull })
    render(<DialogHarness ui={ui} />)
    const keyInput = screen.getByLabelText('LLM key')
    expect(keyInput.parentElement?.className).toContain(css.keyInputField)
  })
})
