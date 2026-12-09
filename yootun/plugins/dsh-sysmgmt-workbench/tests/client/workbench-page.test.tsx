/**
 * 中央面板集成测试：tab 切换、头部三态、错误 Retry、保存成功后的可见性刷新
 * 与一次性 Toast。Host action 统一由 support.apiMock 承载。
 * 运行：`pnpm --filter @yootun/dsh-sysmgmt-workbench test`（vitest 段）。
 */
// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import {
  apiMock, botBindingRows, employeeFull, employeeRows, mediaSummaryWire, mediaTaskRowsWire, roleRows,
} from './support.ts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WorkbenchPage } from '../../src/client/WorkbenchPage.tsx'
import type { WorkbenchPageProps } from '../../src/client/WorkbenchPage.tsx'
import type { WorkbenchAccessService } from '@yootun/dsh-workbench-access'
import { en, zh, type SysmgmtLocaleKey } from '../../src/client/locales.ts'

vi.mock('../../src/client/api.ts', () => ({
  hostAction: async (action: string, args?: Record<string, unknown>) => ({ status: 'ready', data: await apiMock.hostAction(action, args) }),
}))

const { hostAction } = apiMock

afterEach(cleanup)

beforeEach(() => {
  hostAction.mockReset()
  hostAction.mockImplementation(async action => {
    if (action === 'employee.list') return { items: employeeRows, total: 2, page: 1, pageSize: 20 }
    if (action === 'role.list') return { items: roleRows }
    if (action === 'binding.list') return { items: botBindingRows }
    if (action === 'employee.get') return { employee: employeeFull }
    if (action === 'media.list') return { total: mediaSummaryWire.total, items: mediaTaskRowsWire }
    if (action === 'media.summary') return mediaSummaryWire
    return {}
  })
})

const t = (key: SysmgmtLocaleKey, values?: Record<string, string | number>): string => {
  const text = en[key] ?? key
  if (values === undefined) return text
  return text.replace(/\{(\w+)\}/gu, (_match, token: string) => String(values[token] ?? `{${token}}`))
}

const localeSnapshot = { active: 'en' }
const locale = { subscribe: () => () => undefined, getSnapshot: () => localeSnapshot }

function accessService(refresh: () => Promise<void> = async () => undefined): WorkbenchAccessService {
  const listeners = new Set<() => void>()
  return {
    state: {
      getSnapshot: () => Object.freeze({ status: 'unrestricted', allowed: null, reason: 'test' }),
      subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
    },
    refresh,
    isAllowed: () => true,
    whileAllowed: () => () => undefined,
  }
}

function props(access: WorkbenchAccessService = accessService()): WorkbenchPageProps {
  return { t, locale, access }
}

function navTabs(): HTMLElement[] {
  return screen.getAllByRole('tab').filter(tab => tab.closest('[role="tablist"]')?.getAttribute('aria-label') === en.panel)
}

describe('WorkbenchPage', () => {
  it('renders all four frozen tabs, lazy-loads media, and suppresses bots/media primary actions', async () => {
    render(<WorkbenchPage {...props()} />)
    await screen.findByText(en['employees.title'])
    const tabs = navTabs()
    expect(tabs.map(tab => tab.textContent)).toEqual([en['tab.employees'], en['tab.roles'], en['tab.bots'], en['tab.media']])
    expect(screen.getByRole('button', { name: en['action.addEmployee'] })).not.toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: en['tab.roles'] }))
    expect(await screen.findByRole('heading', { name: en['roles.title'] })).not.toBeNull()
    expect(screen.getByRole('button', { name: en['action.addRole'] })).not.toBeNull()
    expect(screen.getByRole('tabpanel').getAttribute('aria-labelledby')).toBe('sysmgmt-tab-roles')
    fireEvent.click(screen.getByRole('tab', { name: en['tab.bots'] }))
    expect(await screen.findByRole('heading', { name: en['bots.title'] })).not.toBeNull()
    expect(screen.getByRole('tabpanel').getAttribute('aria-labelledby')).toBe('sysmgmt-tab-bots')
    expect(screen.queryByRole('button', { name: 'Add employee' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'New role' })).toBeNull()

    expect(screen.queryByRole('heading', { name: en['media.title'] })).toBeNull()
    expect(hostAction).not.toHaveBeenCalledWith('media.list', expect.anything())
    fireEvent.click(screen.getByRole('tab', { name: en['tab.media'] }))
    expect(await screen.findByRole('heading', { name: en['media.title'] })).not.toBeNull()
    expect(await screen.findByText('task-image-1')).not.toBeNull()
    expect(hostAction).toHaveBeenCalledWith('media.list', { limit: 20, offset: 0 })
    expect(hostAction).toHaveBeenCalledWith('media.summary', {})
    expect(screen.queryByRole('button', { name: 'Add employee' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'New role' })).toBeNull()
  })

  it('keeps the media panel independent when the employee list has failed', async () => {
    hostAction.mockImplementation(async action => {
      if (action === 'employee.list') throw Object.assign(new Error('route failed'), { name: 'HostActionError', code: 'INTERNAL_ERROR' })
      if (action === 'role.list') return { items: roleRows }
      if (action === 'binding.list') return { items: botBindingRows }
      if (action === 'media.list') return { total: 1, items: [mediaTaskRowsWire[0]] }
      if (action === 'media.summary') return mediaSummaryWire
      return {}
    })
    render(<WorkbenchPage {...props()} />)
    expect(await screen.findByText(en['header.status.failed'])).not.toBeNull()
    expect(screen.getByRole('button', { name: 'Retry' })).not.toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: en['tab.media'] }))
    expect(await screen.findByRole('heading', { name: en['media.title'] })).not.toBeNull()
    expect(await screen.findByText('task-image-1')).not.toBeNull()
    expect(screen.getByText(en['header.status.failed'])).not.toBeNull()
    expect(hostAction).toHaveBeenCalledWith('media.list', { limit: 20, offset: 0 })
    expect(hostAction).toHaveBeenCalledWith('media.summary', {})
  })

  it('shows loading, synced, and failed header states', async () => {
    let resolveEmployees: ((value: unknown) => void) | undefined
    hostAction.mockImplementation(action => new Promise((resolve, reject) => {
      if (action === 'employee.list') resolveEmployees = resolve as (value: unknown) => void
      else if (action === 'role.list') resolve({ items: roleRows })
      else if (action === 'binding.list') resolve({ items: botBindingRows })
      else reject(new Error('unused'))
    }))
    render(<WorkbenchPage {...props()} />)
    expect(await screen.findByText(en['header.status.loading'])).not.toBeNull()
    resolveEmployees?.({ items: employeeRows, total: 2, page: 1, pageSize: 20 })
    await waitFor(() => { expect(screen.queryByText(en['header.status.loading'])).toBeNull() })
    expect(screen.getByText(en['header.status.synced'].replace('{time}', ''), { exact: false })).not.toBeNull()

    cleanup()
    hostAction.mockImplementation(async action => {
      if (action === 'employee.list') throw Object.assign(new Error('route failed'), { name: 'HostActionError', code: 'INTERNAL_ERROR' })
      if (action === 'binding.list') return { items: botBindingRows }
      return { items: roleRows }
    })
    const failed = render(<WorkbenchPage {...props()} />)
    expect(await failed.findByText(en['header.status.failed'])).not.toBeNull()
  })

  it('retries both lists after an employee load failure', async () => {
    let shouldFail = true
    hostAction.mockImplementation(async action => {
      if (action === 'employee.list' && shouldFail) throw Object.assign(new Error('route failed'), { name: 'HostActionError', code: 'INTERNAL_ERROR' })
      if (action === 'employee.list') return { items: employeeRows, total: 2, page: 1, pageSize: 20 }
      if (action === 'binding.list') return { items: botBindingRows }
      return { items: roleRows }
    })
    render(<WorkbenchPage {...props()} />)
    await screen.findByText(en['header.status.failed'])
    shouldFail = false
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText(en['employees.title'])).not.toBeNull()
    expect(screen.queryByText(en['header.status.failed'])).toBeNull()
  })

  it('retries bot bindings in place while employees and roles stay usable', async () => {
    let shouldFailBindings = true
    hostAction.mockImplementation(async action => {
      if (action === 'binding.list' && shouldFailBindings) throw Object.assign(new Error('route failed'), { name: 'HostActionError', code: 'TIMEOUT' })
      if (action === 'binding.list') return { items: botBindingRows }
      if (action === 'role.list') return { items: roleRows }
      return { items: employeeRows, total: 2, page: 1, pageSize: 20 }
    })
    render(<WorkbenchPage {...props()} />)
    await screen.findByText(en['employees.title'])
    fireEvent.click(screen.getByRole('tab', { name: en['tab.bots'] }))
    expect(await screen.findByRole('button', { name: 'Retry' })).not.toBeNull()
    shouldFailBindings = false
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await within(await screen.findByRole('table')).findByText('Lark Support Bot')).not.toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: en['tab.roles'] }))
    expect(await screen.findByRole('heading', { name: en['roles.title'] })).not.toBeNull()
    expect(screen.getByText('Viewer')).not.toBeNull()
  })

  it('refreshes workbench access and shows a toast after saving an employee', async () => {
    const refresh = vi.fn(async () => undefined)
    hostAction.mockImplementation(async action => {
      if (action === 'employee.create') return { employee: employeeRows[0] }
      if (action === 'role.list') return { items: roleRows }
      return { items: employeeRows, total: 2, page: 1, pageSize: 20 }
    })
    render(<WorkbenchPage {...props(accessService(refresh))} />)
    await screen.findByText(en['employees.title'])
    fireEvent.click(screen.getByRole('button', { name: en['action.addEmployee'] }))
    fireEvent.change(await screen.findByLabelText('Display name'), { target: { value: 'Zhao Fang' } })
    fireEvent.change(screen.getByLabelText('Account'), { target: { value: 'E001' } })
    fireEvent.click(screen.getByRole('button', { name: en['action.save'] }))
    await waitFor(() => { expect(refresh).toHaveBeenCalledTimes(1) })
    expect(await screen.findByText(en['dialog.employee.saved'])).not.toBeNull()
    expect(screen.queryByRole('dialog', { name: en['dialog.employee.create'] })).toBeNull()
  })

  it('does not preload media after quota adjustment when the media tab has never loaded', async () => {
    render(<WorkbenchPage {...props()} />)
    await screen.findByText(en['employees.title'])
    fireEvent.click(screen.getByRole('tab', { name: en['tab.bots'] }))
    const weixinRow = (await within(screen.getByRole('table')).findByText('Weixin Assistant')).closest('tr') as HTMLElement
    fireEvent.click(within(weixinRow).getByRole('button', { name: en['bots.quota.adjust'] }))
    hostAction.mockResolvedValueOnce({
      bindingId: 'binding-weixin-2',
      videoQuota: { total: 1, used: 0, balance: 1 },
      idempotentReplay: false,
    })
    const beforeSave = hostAction.mock.calls.length
    fireEvent.click(screen.getByRole('button', { name: en['bots.quota.confirm'] }))
    await vi.waitFor(() => { expect(hostAction.mock.calls.slice(beforeSave).map(([action]) => action)).toContain('binding.list') })
    expect(await screen.findByText(en['bots.quota.success'])).not.toBeNull()
    const savedActions = hostAction.mock.calls.slice(beforeSave).map(([action]) => action)
    expect(savedActions).not.toContain('media.list')
    expect(savedActions).not.toContain('media.summary')

    const beforeOpen = hostAction.mock.calls.length
    fireEvent.click(screen.getByRole('tab', { name: en['tab.media'] }))
    expect(await screen.findByText('task-image-1')).not.toBeNull()
    const openedActions = hostAction.mock.calls.slice(beforeOpen).map(([action]) => action)
    expect(openedActions.filter(action => action === 'media.list')).toHaveLength(1)
    expect(openedActions).toContain('media.summary')
  })

  it('refreshes previously loaded media after quota adjustment and shows a toast', async () => {
    render(<WorkbenchPage {...props()} />)
    await screen.findByText(en['employees.title'])
    fireEvent.click(screen.getByRole('tab', { name: en['tab.media'] }))
    expect(await screen.findByText('task-image-1')).not.toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: en['tab.bots'] }))
    const weixinRow = (await within(screen.getByRole('table')).findByText('Weixin Assistant')).closest('tr') as HTMLElement
    fireEvent.click(within(weixinRow).getByRole('button', { name: en['bots.quota.adjust'] }))
    hostAction.mockResolvedValueOnce({
      bindingId: 'binding-weixin-2',
      videoQuota: { total: 1, used: 0, balance: 1 },
      idempotentReplay: false,
    })
    const before = hostAction.mock.calls.length
    fireEvent.click(screen.getByRole('button', { name: en['bots.quota.confirm'] }))
    await vi.waitFor(() => expect(hostAction.mock.calls.length).toBeGreaterThan(before + 4))
    expect(await screen.findByText(en['bots.quota.success'])).not.toBeNull()
    const refreshedActions = hostAction.mock.calls.slice(before).map(([action]) => action)
    expect(refreshedActions).toContain('binding.quota.grant')
    expect(refreshedActions).toContain('binding.list')
    expect(refreshedActions).toContain('media.list')
    expect(refreshedActions).toContain('media.summary')
  })

  it('uses Chinese copy through the same public page API', async () => {
    const chineseT = (key: SysmgmtLocaleKey): string => zh[key]
    render(<WorkbenchPage {...props()} t={chineseT} />)
    expect(await screen.findByRole('region', { name: zh.panel })).not.toBeNull()
    expect(screen.getByText(zh['panel.subtitle'])).not.toBeNull()
  })

  it('maps role-deleted notice kind to dictionary copy without raw tokens', async () => {
    hostAction.mockImplementation(async action => {
      if (action === 'role.delete') return { roleId: 'role-2', deleted: true, idempotentReplay: false }
      if (action === 'role.list') return { items: roleRows }
      return { items: employeeRows, total: 2, page: 1, pageSize: 20 }
    })
    render(<WorkbenchPage {...props()} />)
    await screen.findByText(en['employees.title'])
    fireEvent.click(screen.getByRole('tab', { name: en['tab.roles'] }))
    const viewerRow = (await screen.findByText('Viewer')).closest('tr')
    expect(viewerRow).not.toBeNull()
    fireEvent.click(within(viewerRow as HTMLElement).getByRole('button', { name: en['action.delete'] }))
    const dialog = await screen.findByRole('dialog', { name: en['dialog.delete.title'] })
    fireEvent.click(within(dialog).getByRole('button', { name: en['action.confirmDelete'] }))
    expect(await screen.findByText(en['dialog.delete.done'])).not.toBeNull()
    expect(screen.queryByText('role.deleted')).toBeNull()
  })
})
