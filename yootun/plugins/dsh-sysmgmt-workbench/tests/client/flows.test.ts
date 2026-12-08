/**
 * client 数据流测试：写请求体逐键与空串省略口径、幂等键位置、失败收敛。
 * 运行：`pnpm --filter @yootun/dsh-sysmgmt-workbench test`（vitest 段）。
 */
// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { apiMock } from './support.ts'
import { employeeSavePayloadOf, failureOf, fetchBotBindings, saveEmployee, saveRole } from '../../src/client/flows.ts'
import { emptyForm, emptyRoleForm } from '../../src/client/workbench-ui.ts'

const { hostAction } = apiMock

vi.mock('../../src/client/api.ts', () => ({
  hostAction: async (action: string, args?: Record<string, unknown>) => ({ status: 'ready', data: await apiMock.hostAction(action, args) }),
}))

beforeEach(() => {
  hostAction.mockReset()
  hostAction.mockResolvedValue({})
})

describe('saveEmployee request projection', () => {
  it('create sends required display/account fields and omits empty optional fields', async () => {
    await saveEmployee({ mode: 'create', form: { ...emptyForm, displayName: '赵芳', account: 'E001', roleId: 'role-1', llmKey: 'sk-live-key' } }, 'hr:admin:employee-create:a')
    expect(hostAction).toHaveBeenCalledWith('employee.create', {
      account: 'E001',
      displayName: '赵芳',
      roleId: 'role-1',
      llmKey: 'sk-live-key',
      idempotencyKey: 'hr:admin:employee-create:a',
    })
  })

  it('update sends explicit null for cleared fields and roleId, omits llmKey while clearLlmKey is checked', async () => {
    await saveEmployee({
      mode: 'edit', employeeId: 'employee-1', expectedVersion: 3,
      form: { ...emptyForm, displayName: '赵芳', clearLlmKey: true },
    }, 'hr:admin:employee:employee-1:a')
    expect(hostAction).toHaveBeenCalledWith('employee.update', {
      employeeId: 'employee-1',
      expectedVersion: 3,
      displayName: '赵芳',
      realName: null,
      department: null,
      departmentPath: null,
      roleId: null,
      clearLlmKey: true,
      idempotencyKey: 'hr:admin:employee:employee-1:a',
    })
    expect('llmKey' in (hostAction.mock.lastCall?.[1] as Record<string, unknown>)).toBe(false)
  })
})

describe('saveEmployee update role projection', () => {
  it('sends a selected role instead of clearing it', async () => {
    await saveEmployee({
      mode: 'edit', employeeId: 'employee-1', expectedVersion: 7,
      form: { ...emptyForm, displayName: 'Zhao Fang', roleId: 'role-1' },
    }, 'hr:admin:employee:employee-1:a')
    expect(hostAction).toHaveBeenCalledWith('employee.update', expect.objectContaining({ roleId: 'role-1' }))
  })

  it('clears a role only when the form explicitly has no role', async () => {
    await saveEmployee({
      mode: 'edit', employeeId: 'employee-1', expectedVersion: 7,
      form: { ...emptyForm, displayName: 'Zhao Fang', roleId: '' },
    }, 'hr:admin:employee:employee-1:a')
    expect(hostAction).toHaveBeenCalledWith('employee.update', expect.objectContaining({ roleId: null }))
  })
})

describe('employee save idempotency payload', () => {
  it('does not let the display-only showKey field change the retry payload', () => {
    const form = { ...emptyForm, displayName: 'Zhao Fang', account: 'E001', llmKey: 'sk-live-key', roleId: 'role-1' }
    const masked = employeeSavePayloadOf({ mode: 'create', form: { ...form, showKey: false } })
    const revealed = employeeSavePayloadOf({ mode: 'create', form: { ...form, showKey: true } })
    expect(revealed).toEqual(masked)
    expect('showKey' in masked).toBe(false)
    expect('showKey' in revealed).toBe(false)
  })
})

describe('saveRole request projection', () => {
  it('create sends immutable code and an explicit workbench array', async () => {
    const form = { ...emptyRoleForm, name: 'System administrator', code: 'admin', workbenches: ['sysmgmt'], description: '' }
    await saveRole({ mode: 'create', form }, 'hr:admin:role-create:a')
    expect(hostAction).toHaveBeenCalledWith('role.create', {
      code: 'admin',
      name: 'System administrator',
      workbenches: ['sysmgmt'],
      idempotencyKey: 'hr:admin:role-create:a',
    })
    expect('description' in (hostAction.mock.lastCall?.[1] as Record<string, unknown>)).toBe(false)
  })

  it('update omits code, sends explicit null description and the expected optimistic version', async () => {
    await saveRole({
      mode: 'edit', roleId: 'role-1', expectedVersion: 2,
      form: { ...emptyRoleForm, name: 'Viewer', workbenches: [] },
    }, 'hr:admin:role:role-1:a')
    expect(hostAction).toHaveBeenCalledWith('role.update', {
      name: 'Viewer',
      workbenches: [],
      description: null,
      roleId: 'role-1',
      expectedVersion: 2,
      idempotencyKey: 'hr:admin:role:role-1:a',
    })
  })
})

describe('failure normalization', () => {
  it('keeps HostActionError code and drops unknown errors to INTERNAL_ERROR', () => {
    const actionError = new Error('transport rejected')
    actionError.name = 'HostActionError'
    Object.defineProperty(actionError, 'code', { value: 'CONCURRENT_MODIFICATION' })
    Object.defineProperty(actionError, 'detail', { value: 'version changed' })
    expect(failureOf(actionError)).toEqual({ code: 'CONCURRENT_MODIFICATION', detail: 'version changed' })
    expect(failureOf(new TypeError('unexpected'))).toEqual({ code: 'INTERNAL_ERROR', detail: undefined })
  })
})

describe('fetchBotBindings', () => {
  it('calls binding.list with an empty payload and projects valid rows', async () => {
    hostAction.mockResolvedValue({
      items: [{
        installId: '00000000-0000-4000-8000-000000000001', platform: 'lark', appId: 'app-lark-001',
        botLabel: 'Lark Support Bot', endpoint: null, boundAt: '2026-12-01 10:00:00', enabled: true, lastReportedAt: null,
      }],
    })
    const data = await fetchBotBindings()
    expect(hostAction).toHaveBeenCalledWith('binding.list', {})
    expect(data).toEqual({
      items: [{
        installId: '00000000-0000-4000-8000-000000000001', platform: 'lark', appId: 'app-lark-001',
        botLabel: 'Lark Support Bot', endpoint: null, boundAt: '2026-12-01 10:00:00', enabled: true, lastReportedAt: null,
      }],
    })
  })

  it('drops non-object entries and defaults missing text and enabled values', async () => {
    hostAction.mockResolvedValue({ items: [null, 42, { installId: 'install-2' }] })
    const data = await fetchBotBindings()
    expect(data.items).toEqual([{
      installId: 'install-2', platform: null, appId: null, botLabel: null,
      endpoint: null, boundAt: null, enabled: false, lastReportedAt: null,
    }])
  })
})
