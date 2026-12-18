/**
 * client 测试共用 Host action mock 与夹具：所有组件 / flow 测试统一经
 * `vi.mock('../../src/client/api.ts')` 指到这里的 `apiMock.hostAction`。
 * @module
 */
import { vi } from 'vitest'
import { en, type SysmgmtLocaleKey } from '../../src/client/locales.ts'
import type { BotBindingRow, EmployeeFull, EmployeeRow, MediaTaskDetail, MediaTaskRow, MediaTaskSummaryData, RoleRow } from '../../src/client/schema.ts'

export const apiMock = { hostAction: vi.fn<(action: string, args?: Record<string, unknown>) => Promise<unknown>>() }

/** Page translate helper with the same interpolation contract as the client entry. */
export function testTranslate(key: SysmgmtLocaleKey, values?: Record<string, string | number>): string {
  const text = en[key]
  if (values === undefined) return text
  return text.replace(/\{(\w+)\}/gu, (match, token: string) => {
    const value = values[token]
    return value === undefined ? match : String(value)
  })
}

/** 员工列表行夹具。 */
export const employeeRows: EmployeeRow[] = [
  {
    employeeId: 'employee-1', account: 'E001', displayName: 'Zhao Fang', realName: 'Fang Zhao', department: 'People',
    roleId: 'role-1', roleCode: 'admin', roleName: 'System administrator', llmKeySet: true, llmKeyMasked: 'sk-••••••••a1b2',
  },
  {
    employeeId: 'employee-2', account: 'E002', displayName: 'Li Qiang', realName: null, department: 'Support',
    roleId: null, roleCode: null, roleName: null, llmKeySet: false, llmKeyMasked: null,
  },
]

/** 角色行夹具。 */
export const roleRows: RoleRow[] = [
  {
    roleId: 'role-1', code: 'admin', name: 'System administrator', workbenches: ['wx', 'sysmgmt'], description: 'Seeded admin',
    employeeCount: 1, version: 2, createdAt: '2026-12-07T10:00:00Z', updatedAt: '2026-12-07T10:00:00Z',
  },
  {
    roleId: 'role-2', code: 'viewer', name: 'Viewer', workbenches: [], description: null,
    employeeCount: 0, version: 1, createdAt: '2026-12-07T10:00:00Z', updatedAt: '2026-12-07T10:00:00Z',
  },
  {
    roleId: 'role-3', code: 'creator', name: 'Creator', workbenches: ['creative'], description: 'Creative workbench only',
    employeeCount: 0, version: 1, createdAt: '2026-12-07T10:00:00Z', updatedAt: '2026-12-07T10:00:00Z',
  },
]

/** 机器人绑定行夹具：覆盖空接入点、有接入点与停用状态。 */
export const botBindingRows: BotBindingRow[] = [
  {
    bindingId: 'binding-lark-1', employeeId: 'employee-1', employeeAccount: 'E001', employeeDisplayName: 'Zhao Fang',
    installId: '00000000-0000-4000-8000-000000000001', platform: 'lark', appId: 'app-lark-001',
    botLabel: 'Lark Support Bot', endpoint: null, boundAt: '2026-12-01 10:00:00', enabled: true, lastReportedAt: null,
    videoQuotaTotal: 50, videoQuotaUsed: 50, videoQuotaBalance: 0,
  },
  {
    bindingId: 'binding-weixin-2', employeeId: null, employeeAccount: null, employeeDisplayName: null,
    installId: '00000000-0000-4000-8000-000000000002', platform: 'weixin', appId: 'app-weixin-001',
    botLabel: 'Weixin Assistant', endpoint: 'https://example.test/weixin/callback', boundAt: '2026-12-02 11:00:00',
    enabled: true, lastReportedAt: '2026-12-07 09:30:00',
    videoQuotaTotal: 0, videoQuotaUsed: 0, videoQuotaBalance: 0,
  },
  {
    bindingId: 'binding-wecom-3', employeeId: null, employeeAccount: null, employeeDisplayName: null,
    installId: '00000000-0000-4000-8000-000000000003', platform: 'wecom', appId: 'app-wecom-001',
    botLabel: 'WeCom Ops Bot', endpoint: 'https://example.test/wecom/callback', boundAt: '2026-12-03 12:00:00',
    enabled: false, lastReportedAt: null,
    videoQuotaTotal: 0, videoQuotaUsed: 0, videoQuotaBalance: 0,
  },
]

/** 媒体任务列表夹具：覆盖两种产物、状态分层与 null id。 */
export const mediaTaskRows: MediaTaskRow[] = [
  {
    id: 'task-image-1', channel: 'jimeng', kind: 'image', status: 'succeeded', channelStatus: 'done',
    model: 'image-model-1', promptPreview: 'A sunset', referenceCount: 2, createdBy: 'creator-1',
    robotId: null,
    createdAt: '2026-12-07T06:00:00Z', updatedAt: '2026-12-07T06:02:00Z', thumbnailUrl: 'https://example.test/thumb.png', errorCode: null,
  },
  {
    id: 'task-video-1', channel: 'vidu', kind: 'video', status: 'failed', channelStatus: 'failed',
    model: 'video-model-1', promptPreview: 'A harbor', referenceCount: 0, createdBy: 'creator-2',
    robotId: '@im.bot',
    createdAt: '2026-12-07T07:00:00Z', updatedAt: '2026-12-07T07:03:00Z', thumbnailUrl: null, errorCode: 'UPSTREAM_TIMEOUT',
  },
  {
    id: null, channel: null, kind: null, status: 'queued', channelStatus: null,
    model: null, promptPreview: null, referenceCount: 0, createdBy: null,
    robotId: null,
    createdAt: null, updatedAt: null, thumbnailUrl: null, errorCode: null,
  },
]

/** 媒体摘要夹具：KPI 六卡直接取这些七态计数与今日计费值。 */
export const mediaSummary: MediaTaskSummaryData = {
  total: 42,
  counts: { queued: 3, running: 2, succeeded: 21, failed: 9, cancelled: 4, expired: 2, unknown: 1 },
  todayChargedRequests: 12,
}

/** media.get 夹具：覆盖 request/prompt、result、产物与错误。 */
export const mediaTaskDetail: MediaTaskDetail = {
  id: 'task-image-1', channel: 'jimeng', kind: 'image', status: 'succeeded', channelStatus: 'done',
  createdBy: 'creator-1', robotId: null,
  createdAt: '2026-12-07T06:00:00Z', updatedAt: '2026-12-07T06:02:00Z',
  outputs: [{
    type: 'image', url: 'https://example.test/output.png', expiresAt: '2026-12-08T06:00:00Z',
    size: '1.2 MB', width: 1024, height: 768, format: 'png',
  }],
  result: { images: [{ url: 'https://example.test/output.png' }] },
  request: { size: '1024x768', watermark: false, ratio: '4:3', resolution: '1k', generate_audio: true },
  prompt: 'A sunset over the harbor',
  error: null,
}

/** tools `workbench_media_tasks_list` 实际 wire 形态：snake_case 字段名。 */
export const mediaTaskRowsWire: Array<Record<string, unknown>> = [
  {
    id: 'task-image-1', channel: 'jimeng', kind: 'image', status: 'succeeded', channel_status: 'done',
    model: 'image-model-1', prompt_preview: 'A sunset', reference_count: 2, created_by: 'creator-1',
    robot_id: null,
    created_at: '2026-12-07T06:00:00Z', updated_at: '2026-12-07T06:02:00Z',
    thumbnail_url: 'https://example.test/thumb.png', error_code: null,
  },
  {
    id: 'task-video-1', channel: 'vidu', kind: 'video', status: 'failed', channel_status: 'failed',
    model: 'video-model-1', prompt_preview: 'A harbor', reference_count: 0, created_by: 'creator-2',
    robot_id: '@im.bot',
    created_at: '2026-12-07T07:00:00Z', updated_at: '2026-12-07T07:03:00Z',
    thumbnail_url: null, error_code: 'UPSTREAM_TIMEOUT',
  },
  {
    id: null, channel: null, kind: null, status: 'queued', channel_status: null,
    model: null, prompt_preview: null, reference_count: 0, created_by: null,
    robot_id: null,
    created_at: null, updated_at: null, thumbnail_url: null, error_code: null,
  },
]

/** tools `workbench_media_tasks_summary` 实际 wire 形态。 */
export const mediaSummaryWire: Record<string, unknown> = {
  total: 42,
  counts: { queued: 3, running: 2, succeeded: 21, failed: 9, cancelled: 4, expired: 2, unknown: 1 },
  today_charged_requests: 12,
}

/** tools `workbench_media_task_get` 实际 wire 形态（成功任务无 error 键）。 */
export const mediaTaskDetailWire: Record<string, unknown> = {
  id: 'task-image-1', channel: 'jimeng', kind: 'image', status: 'succeeded', channel_status: 'done',
  created_by: 'creator-1', robot_id: null,
  created_at: '2026-12-07T06:00:00Z', updated_at: '2026-12-07T06:02:00Z',
  outputs: [{
    type: 'image', url: 'https://example.test/output.png', expires_at: '2026-12-08T06:00:00Z',
    size: '1.2 MB', width: 1024, height: 768, format: 'png',
  }],
  result: { images: [{ url: 'https://example.test/output.png' }] },
  request: { size: '1024x768', watermark: false, ratio: '4:3', resolution: '1k', generate_audio: true },
  prompt: 'A sunset over the harbor',
}

/** tools 详情失败形态：验证 error.channel_code 到 camelCase 视图模型的投影。 */
export const mediaTaskDetailErrorWire: Record<string, unknown> = {
  ...mediaTaskDetailWire,
  status: 'failed',
  result: null,
  outputs: mediaTaskDetailWire.outputs,
  error: {
    code: 'UPSTREAM_TIMEOUT', message: 'Upstream failed', retryable: false, channel_code: 'CH-007',
  },
}

/** employee.get 的可编辑详情。 */
export const employeeFull: EmployeeFull = {
  ...(employeeRows[0] ?? {
    employeeId: 'employee-1', account: 'E001', displayName: 'Zhao Fang', realName: 'Fang Zhao', department: 'People',
    roleId: 'role-1', roleCode: 'admin', roleName: 'System administrator', llmKeySet: true, llmKeyMasked: 'sk-••••••••a1b2',
  }),
  departmentPath: 'Company/People',
  role: { roleId: 'role-1', code: 'admin', name: 'System administrator' },
  llmKey: 'sk-live-9f3a7c2e5b8d4a6110c3e7f2d9b8a4c6', llmKeyMasked: 'sk-••••••••a4c6',
  version: 7, firstSeenAt: '2026-12-07T09:00:00Z', lastSeenAt: '2026-12-07T09:30:00Z',
}
