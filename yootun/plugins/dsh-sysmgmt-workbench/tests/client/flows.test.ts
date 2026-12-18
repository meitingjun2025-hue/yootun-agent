/**
 * client 数据流测试：写请求体逐键与空串省略口径、幂等键位置、失败收敛。
 * 运行：`pnpm --filter @yootun/dsh-sysmgmt-workbench test`（vitest 段）。
 */
// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { apiMock } from './support.ts'
import { adjustBotQuota, botQuotaPayloadOf, employeeSavePayloadOf, failureOf, fetchBotBindings, fetchMediaSummary, fetchMediaTaskDetail, fetchMediaTasks, fetchRoles, roleSavePayloadOf, saveEmployee, saveRole } from '../../src/client/flows.ts'
import {
  mediaSummary, mediaSummaryWire, mediaTaskDetail, mediaTaskDetailErrorWire, mediaTaskDetailWire,
  mediaTaskRows, mediaTaskRowsWire,
} from './support.ts'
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

  it('serializes the trailing creative id, the legacy five, and the creative-only set verbatim', () => {
    const six = ['wx', 'xhs', 'douyin', 'hr', 'sysmgmt', 'creative']
    const createPayload = roleSavePayloadOf({ mode: 'create', form: { ...emptyRoleForm, name: 'All', code: 'all', workbenches: [...six] } })
    expect(createPayload.workbenches).toEqual(six)
    const legacyFive = ['wx', 'xhs', 'douyin', 'hr', 'sysmgmt']
    const updatePayload = roleSavePayloadOf({
      mode: 'edit', roleId: 'role-1', expectedVersion: 2,
      form: { ...emptyRoleForm, name: 'Legacy', workbenches: [...legacyFive] },
    })
    expect(updatePayload.workbenches).toEqual(legacyFive)
    const creativeOnly = roleSavePayloadOf({ mode: 'create', form: { ...emptyRoleForm, name: 'Creator', code: 'creator', workbenches: ['creative'] } })
    expect(creativeOnly.workbenches).toEqual(['creative'])
  })
})

describe('fetchRoles projection', () => {
  it('keeps the trailing creative id and drops non-string elements', async () => {
    hostAction.mockResolvedValue({
      items: [
        { roleId: 'role-9', code: 'creator', name: 'Creator', workbenches: ['wx', 'creative', 42, null], employeeCount: 0 },
        'not-an-object',
      ],
    })
    const data = await fetchRoles()
    expect(data.items).toHaveLength(1)
    expect(data.items[0]?.workbenches).toEqual(['wx', 'creative'])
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
        bindingId: 'binding-lark-1', employeeId: 'employee-1', employeeAccount: 'E001', employeeDisplayName: 'Zhao Fang',
        installId: '00000000-0000-4000-8000-000000000001', platform: 'lark', appId: 'app-lark-001',
        botLabel: 'Lark Support Bot', endpoint: null, boundAt: '2026-12-01 10:00:00', enabled: true, lastReportedAt: null,
        videoQuotaTotal: 50, videoQuotaUsed: 7, videoQuotaBalance: 43,
      }],
    })
    const data = await fetchBotBindings()
    expect(hostAction).toHaveBeenCalledWith('binding.list', {})
    expect(data).toEqual({
      items: [{
        bindingId: 'binding-lark-1', employeeId: 'employee-1', employeeAccount: 'E001', employeeDisplayName: 'Zhao Fang',
        installId: '00000000-0000-4000-8000-000000000001', platform: 'lark', appId: 'app-lark-001',
        botLabel: 'Lark Support Bot', endpoint: null, boundAt: '2026-12-01 10:00:00', enabled: true, lastReportedAt: null,
        videoQuotaTotal: 50, videoQuotaUsed: 7, videoQuotaBalance: 43,
      }],
    })
  })

  it('drops non-object entries and defaults missing text and enabled values', async () => {
    hostAction.mockResolvedValue({ items: [null, 42, { installId: 'install-2' }] })
    const data = await fetchBotBindings()
    expect(data.items).toEqual([{
      bindingId: null, employeeId: null, employeeAccount: null, employeeDisplayName: null,
      installId: 'install-2', platform: null, appId: null, botLabel: null,
      endpoint: null, boundAt: null, enabled: false, lastReportedAt: null,
      videoQuotaTotal: 0, videoQuotaUsed: 0, videoQuotaBalance: 0,
    }])
  })
})

describe('bot quota flows', () => {
  it('projects the target triple without mode and routes grant/revoke separately', async () => {
    const input = { installId: 'install-1', platform: 'weixin', appId: '@im.bot', amount: 5, mode: 'increase' } as const
    expect(botQuotaPayloadOf(input)).toEqual({ installId: 'install-1', platform: 'weixin', appId: '@im.bot', amount: 5 })
    hostAction.mockResolvedValue({ bindingId: 'binding-1', videoQuota: { total: 15, used: 2, balance: 13 }, idempotentReplay: false })
    const granted = await adjustBotQuota(input, `im:bot:quota-grant:install-1:weixin:@im.bot:${'a'.repeat(32)}`)
    expect(hostAction).toHaveBeenLastCalledWith('binding.quota.grant', expect.objectContaining({ amount: 5 }))
    expect(granted).toEqual({ bindingId: 'binding-1', videoQuota: { total: 15, used: 2, balance: 13 }, idempotentReplay: false })
    await adjustBotQuota({ ...input, amount: 2, mode: 'decrease' }, `im:bot:quota-revoke:install-1:weixin:@im.bot:${'a'.repeat(32)}`)
    expect(hostAction).toHaveBeenLastCalledWith('binding.quota.revoke', expect.objectContaining({ amount: 2 }))
  })

  it('rejects a malformed quota response without inventing quota values', async () => {
    hostAction.mockResolvedValue({ bindingId: 'binding-1', videoQuota: { total: 1, used: 1 } })
    await expect(adjustBotQuota({
      installId: 'install-1', platform: 'weixin', appId: '@im.bot', amount: 1, mode: 'increase',
    }, 'key')).resolves.toMatchObject({ videoQuota: null })
  })
})

describe('media task flows', () => {
  it('fetches a server page with active filters and PAGE_SIZE pagination', async () => {
    hostAction.mockResolvedValue({ total: 42, items: mediaTaskRowsWire })
    const data = await fetchMediaTasks({ kind: 'image', status: 'failed', createdBy: ' creator-1 ' }, 3)
    expect(hostAction).toHaveBeenCalledWith('media.list', {
      kind: 'image', status: 'failed', createdBy: 'creator-1', limit: 20, offset: 40,
    })
    expect(data).toEqual({ total: 42, items: mediaTaskRows })
  })

  it('omits empty media filters but always sends list paging', async () => {
    hostAction.mockResolvedValue({ total: 0, items: [] })
    await fetchMediaTasks({ kind: '', status: '', createdBy: '   ' }, 1)
    expect(hostAction).toHaveBeenCalledWith('media.list', { limit: 20, offset: 0 })
  })

  it('fetches summary without status and omits empty filters', async () => {
    hostAction.mockResolvedValue(mediaSummaryWire)
    const data = await fetchMediaSummary({ kind: 'video', status: 'failed', createdBy: ' creator-2 ' })
    expect(hostAction).toHaveBeenCalledWith('media.summary', { kind: 'video', createdBy: 'creator-2' })
    expect(data).toEqual(mediaSummary)
  })

  it('fetches task detail with only the id', async () => {
    hostAction.mockResolvedValue(mediaTaskDetailWire)
    const data = await fetchMediaTaskDetail('task-image-1')
    expect(hostAction).toHaveBeenCalledWith('media.get', { id: 'task-image-1' })
    expect(data).toEqual(mediaTaskDetail)
  })

  it('falls back when an old detail envelope lacks request and prompt', async () => {
    const { request: _request, prompt: _prompt, ...legacyDetail } = mediaTaskDetail
    hostAction.mockResolvedValue(legacyDetail)
    const data = await fetchMediaTaskDetail('task-image-1')
    expect(data.request).toEqual({})
    expect(data.prompt).toBeNull()
  })

  it('keeps the stable Host error code and controlled detail for media calls', async () => {
    const actionError = new Error('tool rejected')
    actionError.name = 'HostActionError'
    Object.defineProperty(actionError, 'code', { value: 'MEDIA_TASK_NOT_FOUND' })
    Object.defineProperty(actionError, 'detail', { value: undefined })
    hostAction.mockRejectedValue(actionError)
    await expect(fetchMediaTaskDetail('missing')).rejects.toMatchObject({ name: 'HostActionError', code: 'MEDIA_TASK_NOT_FOUND' })
    expect(failureOf(actionError)).toEqual({ code: 'MEDIA_TASK_NOT_FOUND', detail: undefined })
  })

  it('projects the real snake_case tools payloads into camelCase view fields', async () => {
    hostAction.mockImplementation(action => {
      if (action === 'media.list') return Promise.resolve({ total: 42, items: mediaTaskRowsWire })
      if (action === 'media.summary') return Promise.resolve(mediaSummaryWire)
      return Promise.resolve(mediaTaskDetailErrorWire)
    })
    const [list, summary, taskDetail] = await Promise.all([
      fetchMediaTasks({ kind: '', status: '', createdBy: '' }, 1),
      fetchMediaSummary({ kind: '', status: '', createdBy: '' }),
      fetchMediaTaskDetail('task-image-1'),
    ])

    expect(list.items[0]).toMatchObject({
      createdBy: 'creator-1',
      createdAt: '2026-12-07T06:00:00Z',
      channelStatus: 'done',
      promptPreview: 'A sunset',
      referenceCount: 2,
    })
    expect(list.items[1]).toMatchObject({ errorCode: 'UPSTREAM_TIMEOUT' })
    expect(summary).toMatchObject({ todayChargedRequests: 12 })
    expect(taskDetail).toMatchObject({
      channelStatus: 'done',
      createdAt: '2026-12-07T06:00:00Z',
      updatedAt: '2026-12-07T06:02:00Z',
    })
    expect(taskDetail.outputs[0]).toMatchObject({ expiresAt: '2026-12-08T06:00:00Z' })
    expect(taskDetail.error).toEqual({
      code: 'UPSTREAM_TIMEOUT', message: 'Upstream failed', retryable: false, channelCode: 'CH-007',
    })
  })
})
