/**
 * client 测试共用 Host action mock 与夹具：所有组件 / flow 测试统一经
 * `vi.mock('../../src/client/api.ts')` 指到这里的 `apiMock.hostAction`。
 * @module
 */
import { vi } from 'vitest'
import { en, type SysmgmtLocaleKey } from '../../src/client/locales.ts'
import type { BotBindingRow, EmployeeFull, EmployeeRow, RoleRow } from '../../src/client/schema.ts'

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
]

/** 机器人绑定行夹具：覆盖空接入点、有接入点与停用状态。 */
export const botBindingRows: BotBindingRow[] = [
  {
    installId: '00000000-0000-4000-8000-000000000001', platform: 'lark', appId: 'app-lark-001',
    botLabel: 'Lark Support Bot', endpoint: null, boundAt: '2026-12-01 10:00:00', enabled: true, lastReportedAt: null,
  },
  {
    installId: '00000000-0000-4000-8000-000000000002', platform: 'weixin', appId: 'app-weixin-001',
    botLabel: 'Weixin Assistant', endpoint: 'https://example.test/weixin/callback', boundAt: '2026-12-02 11:00:00',
    enabled: true, lastReportedAt: '2026-12-07 09:30:00',
  },
  {
    installId: '00000000-0000-4000-8000-000000000003', platform: 'wecom', appId: 'app-wecom-001',
    botLabel: 'WeCom Ops Bot', endpoint: 'https://example.test/wecom/callback', boundAt: '2026-12-03 12:00:00',
    enabled: false, lastReportedAt: null,
  },
]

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
