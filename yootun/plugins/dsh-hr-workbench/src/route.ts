/**
 * Host 路由层：`/api/desktop/yootun/hr-workbench` 单端点 POST 分发。安全口径
 * （分册 08 §10.3，同 wx/xhs/douyin 工作台）：只接受 POST、loopback 远端 +
 * 浏览器来源标记信任判定（显式 Origin 精确匹配、显式跨站拒绝；Desktop
 * `forwardWebRequest` 转发剥离两枚标记时放行）、请求体上限、显式 action
 * allowlist、每 action 输入 schema 并拒绝未知字段、稳定错误码（不透传内部
 * 异常；服务端面向用户的说明文字经 `safeMessage` 受控投影进错误响应 `detail`，
 * 白名单外与 kit 自身拒绝不带）。信任判定、体读取与分发由
 * [kit](../../../packages/dsh-workbench-host-kit/src/route.ts) 承担，本模块
 * 只保留 HR 的 action 契约、校验器与稳定码实例化。
 *
 * action 契约 = 实施单 hr-comptime-ledger §3.4 冻结的 12 项（与 Workbench
 * 工具 1:1，{@linkcode ACTION_TOOL_MAP}）；写 action 的 `confirm` 由 Host 在
 * handler 层补齐，不经浏览器传入。幂等键分工（§2.2）：`import.commit` 只收
 * `previewToken`，键由 Host 自 token 派生（浏览器传 idempotencyKey 属未知字段
 * 拒绝）；`usage.register` / `usage.revoke` 的 `idempotencyKey` 由浏览器生成
 * 并持有（网络重试复用同一个），schema 只做类型与长度校验，模板校验在
 * handler 层。体上限 32MiB：`import.preview` 携带导入文件（xlsx / CSV）的 base64（解码后
 * ≤16MB，base64 后约 21MB，含 JSON 开销留有余量）。
 * @module
 */
import { createActionRoute, type ActionHandler as KitActionHandler, type HandlerPayload as KitHandlerPayload, type RouteRequest, type RouteResponse } from '@yootun/dsh-workbench-host-kit'
import { isStableCode, safeCode, HrError, type StableErrorCode } from './errors.ts'

/** 路由固定路径。 */
export const ROUTE_PATH = '/api/desktop/yootun/hr-workbench'

/** JSON 请求体上限（bytes；32MiB——import.preview 的 base64 文件（xlsx / CSV）是最大载荷）。 */
export const MAX_BODY_BYTES = 32 * 1024 * 1024

/** 16MB 解码上限对应的最大 base64 字符数（4 * ceil(16777216 / 3)）。 */
const FILE_BASE64_MAX_LENGTH = 22_369_624

export { permitted, sendJson, readJsonBody, ROUTE_REFUSAL_REASONS, type RouteRequest, type RouteResponse } from '@yootun/dsh-workbench-host-kit'

/** 字段输入契约的取值种类（本插件消费的 kit 档位子集）。 */
export type FieldKind = 'string' | 'boolean' | 'number' | 'integer' | 'date'

/** One whitelisted action's input contract. */
export interface ActionSchema {
  /** Allowed fields; anything else is rejected. */
  fields: Readonly<Record<string, FieldKind>>
  /** Required fields（缺失/null 拒绝；string 类型 trim 后空串同样按缺失拒绝）. */
  required?: readonly string[]
  /** Max length for each string field（缺省 128；trim 后超限拒绝，不截断）. */
  limits?: Readonly<Record<string, number>>
  /** 顶层封闭枚举（string 字段；仅值存在时校验）。 */
  enums?: Readonly<Record<string, readonly string[]>>
  /** 数值边界：integer 缺省正安全整数 [1, Number.MAX_SAFE_INTEGER]；number 闭区间（缺省只要求有限数值）。 */
  ranges?: Readonly<Record<string, { min?: number; max?: number }>>
}

const DEFAULT_STRING_LIMIT = 128

/**
 * Per-action input contracts（实施单 §3.4 冻结的 12 项；显式 allowlist；未知
 * 字段拒绝；长度/数值边界就地拒绝，不静默截断；封闭枚举外值拒绝）。
 */
export const ACTION_SCHEMAS: Readonly<Record<string, ActionSchema>> = Object.freeze({
  'import.preview': {
    required: ['fileBase64', 'fileName'],
    fields: { fileBase64: 'string', fileName: 'string', periodLabel: 'string' },
    limits: { fileBase64: FILE_BASE64_MAX_LENGTH, fileName: 255, periodLabel: 64 },
  },
  'import.commit': { required: ['previewToken'], fields: { previewToken: 'string' }, limits: { previewToken: 64 } },
  'import.batches.list': {
    fields: { page: 'integer', pageSize: 'integer' },
    ranges: { page: { min: 1, max: 10000 }, pageSize: { min: 1, max: 200 } },
  },
  'import.batch.get': { required: ['batchId'], fields: { batchId: 'string' }, limits: { batchId: 64 } },
  'employee.list': { fields: { search: 'string' } },
  'summary.list': {
    fields: { search: 'string', sortBy: 'string', sortOrder: 'string', asOf: 'date' },
    enums: { sortBy: ['balance', 'nearest_expiry'], sortOrder: ['asc', 'desc'] },
  },
  'ledger.list': {
    fields: { employeeId: 'string', search: 'string', status: 'string', expiryFrom: 'date', expiryTo: 'date', page: 'integer', pageSize: 'integer', asOf: 'date' },
    limits: { employeeId: 64 },
    enums: { status: ['active', 'expiring', 'expired', 'used_up', 'voided'] },
    ranges: { page: { min: 1, max: 10000 }, pageSize: { min: 1, max: 200 } },
  },
  'usage.register': {
    required: ['employeeId', 'usageDate', 'hours'],
    fields: { employeeId: 'string', usageDate: 'date', hours: 'number', note: 'string', dryRun: 'boolean', idempotencyKey: 'string' },
    limits: { employeeId: 64, note: 512, idempotencyKey: 128 },
    // 服务端 hours 合法域 = 0.5 的倍数 ∈ (0, 1000]；Host 下限取最小合法值 0.5
    // 闭区间（0.25 等非 0.5 倍数由服务端按精度拒绝），上限与工具契约一致。
    // idempotencyKey 由浏览器生成并持有（dryRun=true 不传）；模板（前缀 /
    // 目标标识 / attemptUuid 形态）在 handler 层校验（§2.2）。
    ranges: { hours: { min: 0.5, max: 1000 } },
  },
  'usage.revoke': {
    required: ['usageId', 'reason', 'idempotencyKey'],
    fields: { usageId: 'string', reason: 'string', idempotencyKey: 'string' },
    limits: { usageId: 64, reason: 512, idempotencyKey: 128 },
  },
  'usage.list': {
    fields: { search: 'string', employeeId: 'string', dateFrom: 'date', dateTo: 'date', page: 'integer', pageSize: 'integer' },
    limits: { employeeId: 64 },
    ranges: { page: { min: 1, max: 10000 }, pageSize: { min: 1, max: 200 } },
  },
  'export': {
    required: ['kind'],
    fields: { kind: 'string', search: 'string', asOf: 'date', employeeId: 'string', status: 'string', expiryFrom: 'date', expiryTo: 'date' },
    limits: { employeeId: 64 },
    enums: { kind: ['summary', 'ledger'], status: ['active', 'expiring', 'expired', 'used_up', 'voided'] },
  },
  'audit.list': {
    fields: { employeeId: 'string', entityType: 'string', page: 'integer', pageSize: 'integer' },
    limits: { employeeId: 64 },
    enums: { entityType: ['employee', 'credit', 'role', 'usage', 'batch', 'export'] },
    ranges: { page: { min: 1, max: 10000 }, pageSize: { min: 1, max: 200 } },
  },
})

/**
 * Validate one request body against the action's schema: unknown actions,
 * unknown fields, missing required fields, wrong types, over-limit strings,
 * out-of-range numbers and non-enum values are rejected
 * (`HR_ROUTE_INVALID_REQUEST`); strings are trimmed but never truncated —
 * over-limit input fails loud; dates must be real calendar dates; page/pageSize
 * bounds follow the tool contract (§2.3).
 * @param action - the whitelisted action name.
 * @param body - the parsed request body.
 * @returns the validated arguments.
 * @throws {HrError} `HR_ROUTE_UNKNOWN_ACTION` / `HR_ROUTE_INVALID_REQUEST`.
 */
export function validateActionArgs(action: string, body: Record<string, unknown>): ActionArgs {
  const schema = ACTION_SCHEMAS[action]
  if (schema === undefined) throw new HrError('HR_ROUTE_UNKNOWN_ACTION', `unknown action ${action}`)
  for (const key of Object.keys(body)) {
    // `action` 是分发键本身，不属于各 action 的参数 schema。
    if (key === 'action') continue
    if (!(key in schema.fields)) throw new HrError('HR_ROUTE_INVALID_REQUEST', `unknown field "${key}" for ${action}`)
  }
  for (const key of schema.required ?? []) {
    // 必填字段缺失/null 拒绝；string 类型 trim 后空串同样按缺失拒绝。
    const value = body[key]
    const isStringField = schema.fields[key] === 'string'
    if (value === undefined || value === null
      || (isStringField && (typeof value !== 'string' || value.trim() === ''))) {
      throw new HrError('HR_ROUTE_INVALID_REQUEST', `missing required field "${key}" for ${action}`)
    }
  }
  const args: ActionArgs = {}
  for (const [key, kind] of Object.entries(schema.fields)) {
    const value = body[key]
    if (value === undefined || value === null) continue
    if (kind === 'boolean') {
      if (typeof value !== 'boolean') throw new HrError('HR_ROUTE_INVALID_REQUEST', `field "${key}" must be boolean`)
      args[key] = value
      continue
    }
    if (kind === 'number') {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new HrError('HR_ROUTE_INVALID_REQUEST', `field "${key}" must be a finite number`)
      }
      const range = schema.ranges?.[key]
      const belowMin = range?.min !== undefined && value < range.min
      const aboveMax = range?.max !== undefined && value > range.max
      if (belowMin || aboveMax) throw new HrError('HR_ROUTE_INVALID_REQUEST', `field "${key}" out of range`)
      args[key] = value
      continue
    }
    if (kind === 'integer') {
      // 十进制数值或纯十进制字符串（前导零归一）；十六进制、指数、小数一律拒绝。
      const num = typeof value === 'number' ? value : typeof value === 'string' && /^[0-9]+$/.test(value.trim()) ? Number(value.trim()) : Number.NaN
      if (!Number.isInteger(num) || !Number.isFinite(num)) {
        throw new HrError('HR_ROUTE_INVALID_REQUEST', `field "${key}" must be an integer`)
      }
      const range = schema.ranges?.[key]
      const min = range?.min ?? 1
      const max = range?.max ?? Number.MAX_SAFE_INTEGER
      if (num < min || num > max) throw new HrError('HR_ROUTE_INVALID_REQUEST', `field "${key}" out of range`)
      args[key] = num
      continue
    }
    if (kind === 'date') {
      if (typeof value !== 'string') throw new HrError('HR_ROUTE_INVALID_REQUEST', `field "${key}" must be a date string`)
      const text = value.trim()
      if (!isCalendarDate(text)) throw new HrError('HR_ROUTE_INVALID_REQUEST', `field "${key}" must be a real calendar date (YYYY-MM-DD)`)
      args[key] = text
      continue
    }
    if (typeof value !== 'string') throw new HrError('HR_ROUTE_INVALID_REQUEST', `field "${key}" must be a string`)
    const text = value.trim()
    if (text === '') continue
    const limit = schema.limits?.[key] ?? DEFAULT_STRING_LIMIT
    // 只 trim 不截断：超长输入确定拒绝（base64 载荷与长文本均不得静默截断）。
    if (text.length > limit) throw new HrError('HR_ROUTE_INVALID_REQUEST', `field "${key}" exceeds ${String(limit)} characters`)
    const allowed = schema.enums?.[key]
    if (allowed !== undefined && !allowed.includes(text)) {
      throw new HrError('HR_ROUTE_INVALID_REQUEST', `field "${key}" is not an allowed value`)
    }
    args[key] = text
  }
  return args
}

/** 按月天数（含闰年）校验 YYYY-MM-DD 真实日历日期。 */
function isCalendarDate(text: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text)
  if (match === null) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  if (month < 1 || month > 12 || day < 1) return false
  return day <= new Date(Date.UTC(year, month, 0)).getUTCDate()
}

/** One handled action's arguments after validation. */
export type ActionArgs = Record<string, string | boolean | number | undefined>

/**
 * Handler 响应的判别联合：error 分支的 reason 必须是稳定码白名单成员——未收录
 * reason 码编译期报错（新增 reason 码必须先进 STABLE_ERROR_CODES）。
 */
export type HandlerPayload = KitHandlerPayload<'ready', StableErrorCode>

/** One action's business handler: receives validated args, returns the JSON payload. */
export type ActionHandler = KitActionHandler<'ready', StableErrorCode, ActionArgs>

/** 受控说明文字的长度上限（字符；超长截断，实施单 §3.4 冻结 512）。 */
const SAFE_MESSAGE_MAX_LENGTH = 512

/**
 * 受控说明投影（kit `safeMessage` 注入面）：仅取 {@link HrError} 的 `detail`
 * （服务端路径 A 的面向用户说明文字，实施单 §2.5），trim 后截断到 512 字符；
 * 其余错误（本地校验、连接器超时 / 网络等）一律返回 `undefined`，不带说明。
 * @param error - anything thrown by handlers or validation.
 * @returns the user-facing text, or `undefined` when none is available.
 */
function safeMessage(error: unknown): string | undefined {
  if (!(error instanceof HrError)) return undefined
  const detail = error.detail
  if (typeof detail !== 'string') return undefined
  const text = detail.trim()
  if (text === '') return undefined
  return text.length > SAFE_MESSAGE_MAX_LENGTH ? text.slice(0, SAFE_MESSAGE_MAX_LENGTH) : text
}

/**
 * Build the POST handler for the route（分发矩阵由 kit {@linkcode createActionRoute}
 * 承担：405 `method_not_allowed`、403 `forbidden`、400 `unknown_action`、413
 * 体超限、稳定码白名单收敛）。本函数只绑定 HR 的 schema、校验器、稳定码前缀
 * 与受控说明投影（`safeMessage`：服务端 envelope 说明文字进 `detail`，见
 * {@linkcode safeMessage}）。
 * @param expectedOrigin - origin provider (the local webServer binds during init).
 * @param handlers - per-action business handlers (must cover the allowlist).
 * @returns the webServer route handler.
 */
export function createRouteHandler(
  expectedOrigin: () => string,
  handlers: Readonly<Record<string, ActionHandler>>,
): (req: RouteRequest, res: RouteResponse) => Promise<void> {
  return createActionRoute<'ready', StableErrorCode, ActionArgs>({
    expectedOrigin,
    actionSchemas: ACTION_SCHEMAS,
    validate: validateActionArgs,
    handlers,
    codes: {
      invalidRequest: 'HR_ROUTE_INVALID_REQUEST',
      payloadTooLarge: 'HR_ROUTE_PAYLOAD_TOO_LARGE',
      routeCodePrefix: 'HR_ROUTE',
    },
    safeCode,
    isStableCode,
    safeMessage,
    maxBodyBytes: MAX_BODY_BYTES,
  })
}

/**
 * action → Workbench 工具绑定（实施单 §2.2 / §3.4 冻结，与工具 1:1）。全部
 * 12 个 action 均为一 action 一门面工具的纯转发，无本地 action。
 */
export type ActionToolBinding = { kind: 'remote'; domain: 'hr'; tools: readonly [string] }

/** Per-action remote bindings（host 测试对账：工具名逐字等于实施单 §2.2 清单）。 */
export const ACTION_TOOL_MAP: Readonly<Record<string, ActionToolBinding>> = Object.freeze({
  'import.preview': { kind: 'remote', domain: 'hr', tools: ['workbench_hr_comptime_import_preview'] },
  'import.commit': { kind: 'remote', domain: 'hr', tools: ['workbench_hr_comptime_import_commit'] },
  'import.batches.list': { kind: 'remote', domain: 'hr', tools: ['workbench_hr_comptime_import_batches_list'] },
  'import.batch.get': { kind: 'remote', domain: 'hr', tools: ['workbench_hr_comptime_import_batch_get'] },
  'employee.list': { kind: 'remote', domain: 'hr', tools: ['workbench_hr_employee_list'] },
  'summary.list': { kind: 'remote', domain: 'hr', tools: ['workbench_hr_comptime_summary_list'] },
  'ledger.list': { kind: 'remote', domain: 'hr', tools: ['workbench_hr_comptime_ledger_list'] },
  'usage.register': { kind: 'remote', domain: 'hr', tools: ['workbench_hr_comptime_usage_register'] },
  'usage.revoke': { kind: 'remote', domain: 'hr', tools: ['workbench_hr_comptime_usage_revoke'] },
  'usage.list': { kind: 'remote', domain: 'hr', tools: ['workbench_hr_comptime_usage_list'] },
  'export': { kind: 'remote', domain: 'hr', tools: ['workbench_hr_comptime_export'] },
  'audit.list': { kind: 'remote', domain: 'hr', tools: ['workbench_hr_comptime_audit_list'] },
})
