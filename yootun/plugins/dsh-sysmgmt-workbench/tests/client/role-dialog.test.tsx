/**
 * 角色弹窗测试：新增 / 编辑、代码只读、六个固定顺序复选框（creative 末位）、
 * 系统管理警示、代码正则预检、P01 编辑序列（旧五项 → 全选 → 只选创作台）
 * 与「改其他字段 / 其他复选框不吞 creative」。运行：`pnpm --filter @yootun/dsh-sysmgmt-workbench test`。
 */
// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { apiMock, roleRows, testTranslate } from './support.ts'
import { useReducer, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { KitLocaleProvider, createKitTranslate } from '@yootun/dsh-client-ui-kit'
import { en as kitEn } from '@yootun/dsh-client-ui-kit'
import { RoleDialog } from '../../src/client/RoleDialog.tsx'
import { WORKBENCH_LABELS, type WorkbenchLabelId } from '../../src/client/format.ts'
import { en } from '../../src/client/locales.ts'
import css from '../../src/client/workbench.module.css'
import { initialWorkbenchUi, workbenchReducer, type RoleForm, type WorkbenchUiState } from '../../src/client/workbench-ui.ts'
import type { RoleRow } from '../../src/client/schema.ts'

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

/** P01 的旧五项编辑行（本地构造，不进共享夹具）；复选框标签经产品映射取 en 词条。 */
const LEGACY_FIVE: readonly WorkbenchLabelId[] = ['wx', 'xhs', 'douyin', 'hr', 'sysmgmt']
const SIX_IDS: readonly WorkbenchLabelId[] = [...LEGACY_FIVE, 'creative']
function legacyRow(): RoleRow {
  return {
    roleId: 'role-legacy', code: 'legacy', name: 'Legacy role', workbenches: [...LEGACY_FIVE], description: null,
    employeeCount: 0, version: 4, createdAt: '2026-12-07T10:00:00Z', updatedAt: '2026-12-07T10:00:00Z',
  }
}

function openedUi(mode: 'create' | 'edit', row?: RoleRow): WorkbenchUiState {
  const loaded = workbenchReducer(initialWorkbenchUi(), { type: 'roles.loaded', rows: [...roleRows] })
  const target = row ?? roleRows[0]
  if (target === undefined) throw new Error('missing role fixture')
  const action = mode === 'edit'
    ? { type: 'roleDialog.open' as const, mode, row: target }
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

/** 第 n 次（0 起）role 写调用的 workbenches 载荷。 */
function savedWorkbenches(callIndex: number): unknown {
  const call = hostAction.mock.calls[callIndex]
  if (call === undefined) throw new Error(`missing host call ${callIndex}`)
  const args = call[1]
  if (args === undefined || !Array.isArray(args.workbenches)) throw new Error('missing workbenches payload')
  return args.workbenches
}

/** 打开编辑弹窗（可指定初始工作台集合）、按序切换复选框并保存一次；保存成功后卸载，供同用例下一轮复用。 */
async function editAndSave(
  initialWorkbenches: readonly string[],
  checkboxClicks: Array<{ label: string; checked: boolean }>,
  patch?: Partial<RoleForm>,
): Promise<void> {
  const row = { ...legacyRow(), workbenches: [...initialWorkbenches] }
  const session = render(<DialogHarness ui={openedUi('edit', row)} />)
  for (const click of checkboxClicks) {
    fireEvent.click(screen.getByRole('checkbox', { name: click.label }))
  }
  if (patch?.name !== undefined) fireEvent.change(screen.getByLabelText('Role name'), { target: { value: patch.name } })
  fireEvent.click(screen.getByRole('button', { name: en['action.save'] }))
  await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull() })
  session.unmount()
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
    const checkboxLabels = ['Channels', 'Xiaohongshu', 'Douyin', 'HR', 'System management', 'Creative workbench']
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

  it('renders six workbench checkboxes in frozen order with creative last', () => {
    render(<DialogHarness ui={openedUi('create')} />)
    const labels = ['Channels', 'Xiaohongshu', 'Douyin', 'HR', 'System management', 'Creative workbench']
    const boxes = labels.map(label => screen.getByRole('checkbox', { name: label }))
    expect(boxes.every(box => box instanceof HTMLInputElement)).toBe(true)
    expect(boxes.map(box => (box as HTMLInputElement).checked)).toEqual([false, false, false, false, false, false])
    const group = boxes[0] instanceof HTMLInputElement ? (boxes[0] as HTMLInputElement).closest('div') : null
    const renderedLabels = [...(group?.querySelectorAll('label') ?? [])].map(label => label.textContent)
    expect(renderedLabels).toEqual(labels)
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

  it('opens a legacy role with the five legacy boxes checked and creative unchecked', () => {
    render(<DialogHarness ui={openedUi('edit', legacyRow())} />)
    const checked = LEGACY_FIVE.map(id => screen.getByRole('checkbox', { name: en[WORKBENCH_LABELS[id]] }) as HTMLInputElement)
    expect(checked.every(box => box.checked)).toBe(true)
    expect((screen.getByRole('checkbox', { name: 'Creative workbench' }) as HTMLInputElement).checked).toBe(false)
  })

  it('opens a creative role with creative checked', () => {
    const creativeRow = roleRows[2]
    if (creativeRow === undefined) throw new Error('missing creative role fixture')
    render(<DialogHarness ui={openedUi('edit', creativeRow)} />)
    expect((screen.getByRole('checkbox', { name: 'Creative workbench' }) as HTMLInputElement).checked).toBe(true)
  })

  it('saves legacy five, then all six with creative last, then creative only', async () => {
    hostAction.mockImplementation(async action => {
      if (action === 'role.update') return { role: roleRows[0], idempotentReplay: false }
      return {}
    })
    // 第一轮：保持旧五项原样保存（往返不变）。
    await editAndSave(LEGACY_FIVE, [])
    expect(savedWorkbenches(0)).toEqual([...LEGACY_FIVE])
    // 第二轮：在旧五项上勾选 creative 后保存，载荷为六项固定顺序，旧五项无损。
    await editAndSave(LEGACY_FIVE, [{ label: 'Creative workbench', checked: true }])
    expect(savedWorkbenches(1)).toEqual([...SIX_IDS])
    // 第三轮：从六项状态取消五个旧项，只保留创作台。
    await editAndSave(SIX_IDS, LEGACY_FIVE.map(id => ({ label: en[WORKBENCH_LABELS[id]], checked: false })))
    expect(savedWorkbenches(2)).toEqual(['creative'])
  })

  it('does not swallow creative while other fields and checkboxes change', async () => {
    hostAction.mockImplementation(async action => {
      if (action === 'role.update') return { role: roleRows[0], idempotentReplay: false }
      return {}
    })
    // 在旧五项上勾 creative，随后改名称字段并取消再加回 Channels，creative 保留。
    await editAndSave(
      LEGACY_FIVE,
      [{ label: 'Creative workbench', checked: true }, { label: 'Channels', checked: false }, { label: 'Channels', checked: true }],
      { name: 'Renamed legacy' },
    )
    const call = hostAction.mock.calls[0]?.[1] as Record<string, unknown>
    expect(call.workbenches).toEqual([...SIX_IDS])
    expect(call.name).toBe('Renamed legacy')
  })
})
