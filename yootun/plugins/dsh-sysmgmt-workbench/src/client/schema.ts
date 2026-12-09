/**
 * Host action 载荷 → 页面视图模型的投影层：字段名 camelCase 直通，缺失与类型
 * 不符收敛为 null / 空集合 / 0，不造业务事实。`employee.list` 本期不分页，
 * KPI 三值由全量 items 在读取器中统一推导，避免各调用点口径漂移。
 * @module
 */

/** record 读取：对象返回原值，否则 undefined。 */
function recordOf(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/** 数值读取：有限数字原样返回，其余 null（缺失不补 0）。 */
export function numberOf(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

/** 文本读取：非字符串或 trim 后空串为 null。 */
export function textOf(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim()
  return text === '' ? null : text
}

/** 布尔读取：仅字面 true 为 true，其余 false。 */
export function booleanOf(value: unknown): boolean {
  return value === true
}

/** 数组读取：非数组为空数组。 */
export function arrayOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

/** 计数读取：缺失按 0（服务端显式键；0 只兜旧信封）。 */
function countOf(value: unknown): number {
  return numberOf(value) ?? 0
}

/** 员工列表行：列表接口只给掩码，全文只在 `employee.get` 响应中出现。 */
export interface EmployeeRow {
  employeeId: string | null
  account: string | null
  displayName: string | null
  realName: string | null
  department: string | null
  roleId: string | null
  roleCode: string | null
  roleName: string | null
  llmKeySet: boolean
  llmKeyMasked: string | null
}

/** 员工详情：编辑弹窗与行内全文展示的完整投影。 */
export interface EmployeeFull extends EmployeeRow {
  departmentPath: string | null
  role: { roleId: string; code: string | null; name: string | null } | null
  llmKey: string | null
  llmKeyMasked: string | null
  version: number | null
  firstSeenAt: string | null
  lastSeenAt: string | null
}

/** 角色行（workbenches 为服务端返回的可见工作台 id 数组）。 */
export interface RoleRow {
  roleId: string | null
  code: string | null
  name: string | null
  workbenches: string[]
  description: string | null
  employeeCount: number
  version: number | null
  createdAt: string | null
  updatedAt: string | null
}

/** employee.list 投影：assigned / unassigned / keySet 由同一 items 推导。 */
export type EmployeeListData = {
  items: EmployeeRow[]
  total: number
  page: number
  pageSize: number
  assignedCount: number
  unassignedCount: number
  keySetCount: number
}

/** role.list 投影。 */
export type RolesData = { items: RoleRow[] }

/** employee.get 投影。 */
export type EmployeeFullData = { employee: EmployeeFull | null }

/** 角色 create / update 投影。 */
export type RoleMutationData = { role: RoleRow | null; idempotentReplay: boolean }

/** role.delete 投影。 */
export type RoleDeleteData = { roleId: string | null; deleted: boolean; idempotentReplay: boolean }

/** 员工行投影（非对象行丢弃）。 */
function employeeRowOf(entry: unknown): EmployeeRow | null {
  const record = recordOf(entry)
  if (record === undefined) return null
  return {
    employeeId: textOf(record.employeeId),
    account: textOf(record.account),
    displayName: textOf(record.displayName),
    realName: textOf(record.realName),
    department: textOf(record.department),
    roleId: textOf(record.roleId),
    roleCode: textOf(record.roleCode),
    roleName: textOf(record.roleName),
    llmKeySet: booleanOf(record.llmKeySet),
    llmKeyMasked: textOf(record.llmKeyMasked),
  }
}

/** 对象行列表投影。 */
function rowsOf<T>(value: unknown, project: (entry: unknown) => T | null): T[] {
  const rows: T[] = []
  for (const entry of arrayOf(value)) {
    const row = project(entry)
    if (row !== null) rows.push(row)
  }
  return rows
}

/** 员工详情角色投影。 */
function fullRoleOf(value: unknown): EmployeeFull['role'] {
  const record = recordOf(value)
  const roleId = textOf(record?.roleId)
  if (roleId === null) return null
  return { roleId, code: textOf(record?.code), name: textOf(record?.name) }
}

/** 员工详情投影。 */
function employeeFullOf(entry: unknown): EmployeeFull | null {
  const record = recordOf(entry)
  if (record === undefined) return null
  const row = employeeRowOf(record)
  if (row === null) return null
  return {
    ...row,
    departmentPath: textOf(record.departmentPath),
    role: fullRoleOf(record.role),
    llmKey: textOf(record.llmKey),
    llmKeyMasked: textOf(record.llmKeyMasked),
    version: numberOf(record.version),
    firstSeenAt: textOf(record.firstSeenAt),
    lastSeenAt: textOf(record.lastSeenAt),
  }
}

/** 角色行投影（workbenches 非字符串元素丢弃，不猜测工作台语义）。 */
function roleRowOf(entry: unknown): RoleRow | null {
  const record = recordOf(entry)
  if (record === undefined) return null
  return {
    roleId: textOf(record.roleId),
    code: textOf(record.code),
    name: textOf(record.name),
    workbenches: arrayOf(record.workbenches).filter((item): item is string => typeof item === 'string'),
    description: textOf(record.description),
    employeeCount: countOf(record.employeeCount),
    version: numberOf(record.version),
    createdAt: textOf(record.createdAt),
    updatedAt: textOf(record.updatedAt),
  }
}

/**
 * employee.list 响应投影。
 * @param payload - Host 响应业务载荷。
 * @returns the employee list projection.
 */
export function readEmployeeList(payload: Record<string, unknown>): EmployeeListData {
  const items = rowsOf(payload.items, employeeRowOf)
  const assignedCount = items.filter(item => item.roleId !== null).length
  return {
    items,
    total: countOf(payload.total),
    page: countOf(payload.page),
    pageSize: countOf(payload.pageSize),
    assignedCount,
    unassignedCount: items.length - assignedCount,
    keySetCount: items.filter(item => item.llmKeySet).length,
  }
}

/**
 * employee.get 响应投影。
 * @param payload - Host 响应业务载荷。
 * @returns the employee full projection.
 */
export function readEmployeeFull(payload: Record<string, unknown>): EmployeeFullData {
  return { employee: employeeFullOf(payload.employee) }
}

/**
 * role.list 响应投影。
 * @param payload - Host 响应业务载荷。
 * @returns the roles projection.
 */
export function readRoles(payload: Record<string, unknown>): RolesData {
  return { items: rowsOf(payload.items, roleRowOf) }
}

/**
 * role.create / role.update 响应投影。
 * @param payload - Host 响应业务载荷。
 * @returns the role mutation projection.
 */
export function readRoleMutation(payload: Record<string, unknown>): RoleMutationData {
  return {
    role: roleRowOf(payload.role),
    idempotentReplay: booleanOf(payload.idempotentReplay),
  }
}

/**
 * role.delete 响应投影。
 * @param payload - Host 响应业务载荷。
 * @returns the role delete projection.
 */
export function readRoleDelete(payload: Record<string, unknown>): RoleDeleteData {
  return {
    roleId: textOf(payload.roleId),
    deleted: booleanOf(payload.deleted),
    idempotentReplay: booleanOf(payload.idempotentReplay),
  }
}

/** 视频配额三值（`balance` 是服务端投影的计算值，客户端不重新造口径）。 */
export interface VideoQuota {
  total: number
  used: number
  balance: number
}

/** binding.quota.grant / revoke 响应投影。 */
export interface BotQuotaMutationData {
  bindingId: string | null
  videoQuota: VideoQuota | null
  idempotentReplay: boolean
}

/** 机器人绑定行（服务端 project_binding 投影；文本缺失为 null，enabled 缺省 false）。 */
export interface BotBindingRow {
  bindingId: string | null
  employeeId: string | null
  employeeAccount: string | null
  employeeDisplayName: string | null
  installId: string | null
  platform: string | null
  appId: string | null
  botLabel: string | null
  endpoint: string | null
  boundAt: string | null
  enabled: boolean
  lastReportedAt: string | null
  videoQuotaTotal: number
  videoQuotaUsed: number
  videoQuotaBalance: number
}

/** binding.list 响应投影。 */
export interface BotBindingsData {
  items: BotBindingRow[]
}

/** 机器人绑定行投影（非对象元素丢弃，不猜测字段语义）。 */
function botBindingRowOf(entry: unknown): BotBindingRow | null {
  const record = recordOf(entry)
  if (record === undefined) return null
  return {
    bindingId: textOf(record.bindingId),
    employeeId: textOf(record.employeeId),
    employeeAccount: textOf(record.employeeAccount),
    employeeDisplayName: textOf(record.employeeDisplayName),
    installId: textOf(record.installId),
    platform: textOf(record.platform),
    appId: textOf(record.appId),
    botLabel: textOf(record.botLabel),
    endpoint: textOf(record.endpoint),
    boundAt: textOf(record.boundAt),
    enabled: booleanOf(record.enabled),
    lastReportedAt: textOf(record.lastReportedAt),
    videoQuotaTotal: countOf(record.videoQuotaTotal),
    videoQuotaUsed: countOf(record.videoQuotaUsed),
    videoQuotaBalance: countOf(record.videoQuotaBalance),
  }
}

/**
 * binding.list 响应投影。
 * @param payload - Host 响应业务载荷。
 * @returns the bot bindings projection.
 */
export function readBotBindings(payload: Record<string, unknown>): BotBindingsData {
  return { items: rowsOf(payload.items, botBindingRowOf) }
}

/** 视频配额三值投影（非对象或任一值缺失时收敛为 null，不猜测 0）。 */
function videoQuotaOf(value: unknown): VideoQuota | null {
  const record = recordOf(value)
  const total = numberOf(record?.total)
  const used = numberOf(record?.used)
  const balance = numberOf(record?.balance)
  return total === null || used === null || balance === null ? null : { total, used, balance }
}

/**
 * binding.quota.grant / revoke 响应投影。
 * @param payload - Host 响应业务载荷。
 * @returns the quota mutation projection.
 */
export function readBotQuotaMutation(payload: Record<string, unknown>): BotQuotaMutationData {
  return {
    bindingId: textOf(payload.bindingId),
    videoQuota: videoQuotaOf(payload.videoQuota),
    idempotentReplay: booleanOf(payload.idempotentReplay),
  }
}

/** 媒体任务列表行（媒体 wire 的既有 snake_case 投影；robotId 兼容 camelCase）。 */
export interface MediaTaskRow {
  id: string | null
  channel: string | null
  kind: string | null
  status: string | null
  channelStatus: string | null
  model: string | null
  promptPreview: string | null
  referenceCount: number
  createdBy: string | null
  robotId: string | null
  createdAt: string | null
  updatedAt: string | null
  thumbnailUrl: string | null
  errorCode: string | null
}

/** 媒体任务七态计数。 */
export interface MediaTaskCounts {
  queued: number
  running: number
  succeeded: number
  failed: number
  cancelled: number
  expired: number
  unknown: number
}

/** media.summary 投影：缺失计数按 0，不伪造有值事实。 */
export interface MediaTaskSummaryData {
  total: number
  counts: MediaTaskCounts
  todayChargedRequests: number
}

/** 媒体产物投影（URL 只用于用户主动打开的链接）。 */
export interface MediaOutputRow {
  type: string | null
  url: string | null
  expiresAt: string | null
  size: string | null
  width: number | null
  height: number | null
  format: string | null
}

/** 媒体任务错误投影（通道自由码只展示，不进入 Host 稳定码表）。 */
export interface MediaTaskErrorRow {
  code: string | null
  message: string | null
  retryable: boolean
  channelCode: string | null
}

/** media.get 投影：`request` / `result` 保持 JSON 自由形态。 */
export interface MediaTaskDetail {
  id: string | null
  channel: string | null
  kind: string | null
  status: string | null
  channelStatus: string | null
  createdBy: string | null
  robotId: string | null
  createdAt: string | null
  updatedAt: string | null
  outputs: MediaOutputRow[]
  result: unknown
  request: unknown
  prompt: string | null
  error: MediaTaskErrorRow | null
}

/** media.list 投影。 */
export interface MediaTaskListData {
  total: number
  items: MediaTaskRow[]
}

/** 媒体任务行投影（非对象行丢弃）。 */
function mediaTaskRowOf(entry: unknown): MediaTaskRow | null {
  const record = recordOf(entry)
  if (record === undefined) return null
  return {
    id: textOf(record.id),
    channel: textOf(record.channel),
    kind: textOf(record.kind),
    status: textOf(record.status),
    channelStatus: textOf(record.channel_status),
    model: textOf(record.model),
    promptPreview: textOf(record.prompt_preview),
    referenceCount: countOf(record.reference_count),
    createdBy: textOf(record.created_by),
    robotId: textOf(record.robot_id ?? record.robotId),
    createdAt: textOf(record.created_at),
    updatedAt: textOf(record.updated_at),
    thumbnailUrl: textOf(record.thumbnail_url),
    errorCode: textOf(record.error_code),
  }
}

/** 媒体产物行投影（非对象行丢弃）。 */
function mediaOutputRowOf(entry: unknown): MediaOutputRow | null {
  const record = recordOf(entry)
  if (record === undefined) return null
  return {
    type: textOf(record.type),
    url: textOf(record.url),
    expiresAt: textOf(record.expires_at),
    size: textOf(record.size),
    width: numberOf(record.width),
    height: numberOf(record.height),
    format: textOf(record.format),
  }
}

/** 媒体任务错误投影（非对象收敛为 null）。 */
function mediaTaskErrorOf(value: unknown): MediaTaskErrorRow | null {
  const record = recordOf(value)
  if (record === undefined) return null
  return {
    code: textOf(record.code),
    message: textOf(record.message),
    retryable: booleanOf(record.retryable),
    channelCode: textOf(record.channel_code),
  }
}

/**
 * media.list 响应投影。
 * @param payload - Host 响应业务载荷。
 * @returns the media task list projection.
 */
export function readMediaTasks(payload: Record<string, unknown>): MediaTaskListData {
  return { total: countOf(payload.total), items: rowsOf(payload.items, mediaTaskRowOf) }
}

/**
 * media.summary 响应投影。
 * @param payload - Host 响应业务载荷。
 * @returns the media task summary projection.
 */
export function readMediaSummary(payload: Record<string, unknown>): MediaTaskSummaryData {
  const counts = recordOf(payload.counts)
  return {
    total: countOf(payload.total),
    counts: {
      queued: countOf(counts?.queued),
      running: countOf(counts?.running),
      succeeded: countOf(counts?.succeeded),
      failed: countOf(counts?.failed),
      cancelled: countOf(counts?.cancelled),
      expired: countOf(counts?.expired),
      unknown: countOf(counts?.unknown),
    },
    todayChargedRequests: countOf(payload.today_charged_requests),
  }
}

/**
 * media.get 响应投影。
 * @param payload - Host 响应业务载荷。
 * @returns the media task detail projection.
 */
export function readMediaTaskDetail(payload: Record<string, unknown>): MediaTaskDetail {
  return {
    id: textOf(payload.id),
    channel: textOf(payload.channel),
    kind: textOf(payload.kind),
    status: textOf(payload.status),
    channelStatus: textOf(payload.channel_status),
    createdBy: textOf(payload.created_by ?? payload.createdBy),
    robotId: textOf(payload.robot_id ?? payload.robotId),
    createdAt: textOf(payload.created_at),
    updatedAt: textOf(payload.updated_at),
    outputs: rowsOf(payload.outputs, mediaOutputRowOf),
    result: payload.result,
    request: recordOf(payload.request) ?? {},
    prompt: textOf(payload.prompt),
    error: mediaTaskErrorOf(payload.error),
  }
}
