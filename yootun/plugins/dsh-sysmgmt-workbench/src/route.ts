/** 同源路由：`/api/desktop/yootun/sysmgmt-workbench`，14 action 显式 allowlist。 */
import { createActionRoute, sendJson, type ActionHandler as KitActionHandler, type HandlerPayload as KitHandlerPayload, type RouteRequest, type RouteResponse } from '@yootun/dsh-workbench-host-kit'
import { STABLE_ERROR_CODES, SysmgmtError, safeCode, type StableErrorCode } from './errors.ts'
import type { SysmgmtDomain } from './workbench.ts'

export const ROUTE_PATH = '/api/desktop/yootun/sysmgmt-workbench'
/** 本页无文件上传；64KB 足够（llmKey ≤512）。 */
export const MAX_BODY_BYTES = 64 * 1024

export type FieldKind = 'string' | 'boolean' | 'integer' | 'stringList'
export interface ActionSchema {
  fields: Readonly<Record<string, FieldKind>>
  required?: readonly string[]
  limits?: Readonly<Record<string, number>>
  enums?: Readonly<Record<string, readonly string[]>>
  ranges?: Readonly<Record<string, { min?: number; max?: number }>>
}

/** 工作台 id 封闭枚举（与 tools HrWorkbenchId 逐一对应；creative 为末位）。 */
export const WORKBENCH_IDS: readonly string[] = Object.freeze(['wx', 'xhs', 'douyin', 'hr', 'sysmgmt', 'creative'])
export const ROLE_CODE_PATTERN = /^[a-z][a-z0-9_]{1,63}$/u

const EMPLOYEE_WRITE_FIELDS = {
  displayName: 'string', realName: 'string', department: 'string', departmentPath: 'string', roleId: 'string',
} as const
const EMPLOYEE_WRITE_LIMITS = { displayName: 128, realName: 128, department: 128, departmentPath: 256, roleId: 64, llmKey: 512, idempotencyKey: 128 } as const
const ROLE_WRITE_FIELDS = { name: 'string', workbenches: 'stringList', description: 'string' } as const
const ROLE_WRITE_LIMITS = { name: 128, description: 256, idempotencyKey: 128 } as const
const ROLE_WRITE_ENUMS = { workbenches: WORKBENCH_IDS } as const
const BOT_QUOTA_FIELDS = { installId: 'string', platform: 'string', appId: 'string', amount: 'integer', idempotencyKey: 'string' } as const
const BOT_QUOTA_LIMITS = { installId: 128, platform: 64, appId: 128, idempotencyKey: 256 } as const
const BOT_QUOTA_REQUIRED = ['installId', 'platform', 'appId', 'amount', 'idempotencyKey'] as const
const BOT_QUOTA_RANGES = { amount: { min: 1, max: 1_000_000 } } as const
const BOT_PLATFORM_IDS = ['lark', 'wecom', 'weixin'] as const

export const ACTION_SCHEMAS: Readonly<Record<string, ActionSchema>> = Object.freeze({
  'employee.list': { fields: { search: 'string' } },
  'employee.get': { required: ['employeeId'], fields: { employeeId: 'string' }, limits: { employeeId: 64 } },
  'employee.create': {
    required: ['account', 'displayName', 'idempotencyKey'],
    fields: { account: 'string', ...EMPLOYEE_WRITE_FIELDS, llmKey: 'string', idempotencyKey: 'string' },
    limits: { account: 128, ...EMPLOYEE_WRITE_LIMITS },
  },
  'employee.update': {
    required: ['employeeId', 'expectedVersion', 'displayName', 'idempotencyKey'],
    fields: { employeeId: 'string', expectedVersion: 'integer', ...EMPLOYEE_WRITE_FIELDS, llmKey: 'string', clearLlmKey: 'boolean', idempotencyKey: 'string' },
    limits: { employeeId: 64, ...EMPLOYEE_WRITE_LIMITS },
    ranges: { expectedVersion: { min: 0, max: Number.MAX_SAFE_INTEGER } },
  },
  'role.list': { fields: {} },
  'role.create': {
    required: ['code', 'name', 'workbenches', 'idempotencyKey'],
    fields: { code: 'string', ...ROLE_WRITE_FIELDS, idempotencyKey: 'string' },
    limits: { code: 64, ...ROLE_WRITE_LIMITS },
    enums: { ...ROLE_WRITE_ENUMS, code: [] as readonly string[] },  // code 的正则校验在下方 validate 内单独做
    ranges: { workbenches: { max: WORKBENCH_IDS.length } },
  },
  'role.update': {
    required: ['roleId', 'expectedVersion', 'name', 'workbenches', 'idempotencyKey'],
    fields: { roleId: 'string', expectedVersion: 'integer', ...ROLE_WRITE_FIELDS, idempotencyKey: 'string' },
    limits: { roleId: 64, ...ROLE_WRITE_LIMITS },
    enums: ROLE_WRITE_ENUMS,
    ranges: { expectedVersion: { min: 0, max: Number.MAX_SAFE_INTEGER }, workbenches: { max: WORKBENCH_IDS.length } },
  },
  'role.delete': { required: ['roleId', 'expectedVersion', 'idempotencyKey'], fields: { roleId: 'string', expectedVersion: 'integer', idempotencyKey: 'string' }, limits: { roleId: 64, idempotencyKey: 128 }, ranges: { expectedVersion: { min: 0, max: Number.MAX_SAFE_INTEGER } } },
  'binding.list': { fields: {} },
  'binding.quota.grant': {
    required: BOT_QUOTA_REQUIRED,
    fields: BOT_QUOTA_FIELDS,
    limits: BOT_QUOTA_LIMITS,
    enums: { platform: BOT_PLATFORM_IDS },
    ranges: BOT_QUOTA_RANGES,
  },
  'binding.quota.revoke': {
    required: BOT_QUOTA_REQUIRED,
    fields: BOT_QUOTA_FIELDS,
    limits: BOT_QUOTA_LIMITS,
    enums: { platform: BOT_PLATFORM_IDS },
    ranges: BOT_QUOTA_RANGES,
  },
  'media.list': {
    fields: { kind: 'string', status: 'string', createdBy: 'string', limit: 'integer', offset: 'integer' },
    limits: { createdBy: 128 },
    enums: {
      kind: ['image', 'video'],
      status: ['queued', 'running', 'succeeded', 'failed', 'cancelled', 'expired', 'unknown'],
    },
    ranges: { limit: { min: 1, max: 100 }, offset: { min: 0, max: Number.MAX_SAFE_INTEGER } },
  },
  'media.summary': {
    fields: { kind: 'string', createdBy: 'string' },
    limits: { createdBy: 128 },
    enums: { kind: ['image', 'video'] },
  },
  'media.get': { required: ['id'], fields: { id: 'string' }, limits: { id: 64 } },
})

export type ActionArgs = Record<string, string | string[] | boolean | number | null | undefined>
export type HandlerPayload = KitHandlerPayload<'ready', StableErrorCode>
export type ActionHandler = KitActionHandler<'ready', StableErrorCode, ActionArgs>
export type ActionToolBinding = { kind: 'remote'; domain: SysmgmtDomain; tools: readonly [string] }

/** action → 工具（host 测试对账）。 */
export const ACTION_TOOL_MAP: Readonly<Record<string, ActionToolBinding>> = Object.freeze({
  'employee.list': { kind: 'remote', domain: 'hr', tools: ['workbench_hr_employee_list'] },
  'employee.get': { kind: 'remote', domain: 'hr', tools: ['workbench_hr_employee_get'] },
  'employee.create': { kind: 'remote', domain: 'hr', tools: ['workbench_hr_employee_create'] },
  'employee.update': { kind: 'remote', domain: 'hr', tools: ['workbench_hr_employee_update'] },
  'role.list': { kind: 'remote', domain: 'hr', tools: ['workbench_hr_role_list'] },
  'role.create': { kind: 'remote', domain: 'hr', tools: ['workbench_hr_role_create'] },
  'role.update': { kind: 'remote', domain: 'hr', tools: ['workbench_hr_role_update'] },
  'role.delete': { kind: 'remote', domain: 'hr', tools: ['workbench_hr_role_delete'] },
  'binding.list': { kind: 'remote', domain: 'im', tools: ['workbench_im_bot_bindings_list'] },
  'binding.quota.grant': { kind: 'remote', domain: 'im', tools: ['workbench_im_bot_quota_grant'] },
  'binding.quota.revoke': { kind: 'remote', domain: 'im', tools: ['workbench_im_bot_quota_revoke'] },
  'media.list': { kind: 'remote', domain: 'media', tools: ['workbench_media_tasks_list'] },
  'media.summary': { kind: 'remote', domain: 'media', tools: ['workbench_media_tasks_summary'] },
  'media.get': { kind: 'remote', domain: 'media', tools: ['workbench_media_task_get'] },
})

/** 校验：HR 的 string / boolean / integer 三种照抄，新增 stringList（枚举、去重、trim 空项跳过；长度上限按 trim/去重前的原始数组判定）；code 正则单独校验。 */
export function validateActionArgs(action: string, body: Record<string, unknown>): ActionArgs {
  const schema = ACTION_SCHEMAS[action]
  if (schema === undefined) throw new SysmgmtError('SYSMGMT_ROUTE_UNKNOWN_ACTION', `unknown action ${action}`)
  for (const key of Object.keys(body)) {
    if (key === 'action') continue
    if (!(key in schema.fields)) throw new SysmgmtError('SYSMGMT_ROUTE_INVALID_REQUEST', `unknown field "${key}" for ${action}`)
  }
  for (const key of schema.required ?? []) {
    const value = body[key]
    const isString = schema.fields[key] === 'string'
    const isList = schema.fields[key] === 'stringList'
    if (value === undefined || value === null || (isString && (typeof value !== 'string' || value.trim() === '')) || (isList && !Array.isArray(value))) {
      throw new SysmgmtError('SYSMGMT_ROUTE_INVALID_REQUEST', `missing required field "${key}" for ${action}`)
    }
  }
  const args: ActionArgs = {}
  for (const [key, kind] of Object.entries(schema.fields)) {
    const value = body[key]
    // 未出现的键省略；显式 null 原样透传（Update 的全量替换语义：null = 置空 / 取消分配）。
    if (value === undefined) continue
    if (value === null) { args[key] = null; continue }
    if (kind === 'boolean') {
      if (typeof value !== 'boolean') throw new SysmgmtError('SYSMGMT_ROUTE_INVALID_REQUEST', `field "${key}" must be boolean`)
      args[key] = value; continue
    }
    if (kind === 'integer') {
      const num = typeof value === 'number' ? value : typeof value === 'string' && /^[0-9]+$/u.test(value.trim()) ? Number(value.trim()) : Number.NaN
      if (!Number.isInteger(num)) throw new SysmgmtError('SYSMGMT_ROUTE_INVALID_REQUEST', `field "${key}" must be an integer`)
      const range = schema.ranges?.[key]
      if (num < (range?.min ?? 0) || num > (range?.max ?? Number.MAX_SAFE_INTEGER)) throw new SysmgmtError('SYSMGMT_ROUTE_INVALID_REQUEST', `field "${key}" out of range`)
      args[key] = num; continue
    }
    if (kind === 'stringList') {
      if (!Array.isArray(value)) throw new SysmgmtError('SYSMGMT_ROUTE_INVALID_REQUEST', `field "${key}" must be an array`)
      // 上限按原始数组判定（与 Tools 列表 Field max_length 同口径），trim/去重不改变可放行的原始长度。
      const max = schema.ranges?.[key]?.max
      if (max !== undefined && value.length > max) throw new SysmgmtError('SYSMGMT_ROUTE_INVALID_REQUEST', `field "${key}" has too many items`)
      const allowed = schema.enums?.[key]
      const seen = new Set<string>()
      const out: string[] = []
      for (const item of value) {
        if (typeof item !== 'string') throw new SysmgmtError('SYSMGMT_ROUTE_INVALID_REQUEST', `field "${key}" items must be strings`)
        const text = item.trim()
        if (text === '') continue
        if (allowed !== undefined && !allowed.includes(text)) throw new SysmgmtError('SYSMGMT_ROUTE_INVALID_REQUEST', `field "${key}" has a value outside the enum`)
        if (!seen.has(text)) { seen.add(text); out.push(text) }
      }
      args[key] = out; continue
    }
    if (typeof value !== 'string') throw new SysmgmtError('SYSMGMT_ROUTE_INVALID_REQUEST', `field "${key}" must be a string`)
    const text = value.trim()
    if (text === '') continue
    const limit = schema.limits?.[key] ?? 128
    if (text.length > limit) throw new SysmgmtError('SYSMGMT_ROUTE_INVALID_REQUEST', `field "${key}" exceeds ${String(limit)} characters`)
    const allowed = schema.enums?.[key]
    if (allowed !== undefined && allowed.length > 0 && !allowed.includes(text)) throw new SysmgmtError('SYSMGMT_ROUTE_INVALID_REQUEST', `field "${key}" is not an allowed value`)
    if (key === 'code' && !ROLE_CODE_PATTERN.test(text)) throw new SysmgmtError('SYSMGMT_ROUTE_INVALID_REQUEST', 'field "code" must match ^[a-z][a-z0-9_]{1,63}$')
    args[key] = text
  }
  return args
}

function safeMessage(error: unknown): string | undefined {
  if (!(error instanceof SysmgmtError)) return undefined
  const detail = error.detail
  if (typeof detail !== 'string') return undefined
  const text = detail.trim()
  return text === '' ? undefined : text.length > 512 ? text.slice(0, 512) : text
}

export function createRouteHandler(expectedOrigin: () => string, handlers: Readonly<Record<string, ActionHandler>>): (req: RouteRequest, res: RouteResponse) => Promise<void> {
  return createActionRoute<'ready', StableErrorCode, ActionArgs>({
    expectedOrigin, actionSchemas: ACTION_SCHEMAS, validate: validateActionArgs, handlers,
    codes: { invalidRequest: 'SYSMGMT_ROUTE_INVALID_REQUEST', payloadTooLarge: 'SYSMGMT_ROUTE_PAYLOAD_TOO_LARGE', routeCodePrefix: 'SYSMGMT_ROUTE' },
    safeCode, isStableCode: (code): code is StableErrorCode => (STABLE_ERROR_CODES as readonly string[]).includes(code), safeMessage, maxBodyBytes: MAX_BODY_BYTES,
  })
}
export { sendJson, type RouteRequest, type RouteResponse }
