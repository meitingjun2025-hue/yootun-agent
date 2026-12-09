/**
 * Host action 调用与 schema 投影的薄编排：本模块不持有状态。写路径只生成
 * 浏览器幂等键，`confirm: true` 由 Host 补齐；空串可选字段省略，Host 路由对
 * 可选 string 缺失不透传，服务端 None / 缺省按「清空 / 不改」语义解释。
 * @module
 */
import { hostAction, type HostResponse } from './api.ts'
import type { HostActionError } from '@yootun/dsh-client-ui-kit'
import {
  readBotBindings, readBotQuotaMutation, readEmployeeFull, readEmployeeList, readRoleDelete, readRoleMutation, readRoles,
  readMediaSummary, readMediaTaskDetail, readMediaTasks,
  type BotBindingsData, type BotQuotaMutationData, type EmployeeFullData, type EmployeeListData, type MediaTaskDetail,
  type MediaTaskListData, type MediaTaskSummaryData, type RoleDeleteData,
  type RoleMutationData, type RolesData,
} from './schema.ts'
import type { DialogForm, QuotaAdjustmentForm, RoleForm } from './workbench-ui.ts'

/** 员工列表 client 分页大小（实施单 §9.8.1 冻结）。 */
export const PAGE_SIZE = 20

/** HostActionError 的落态（code + 可选受控说明）。 */
export interface FlowFailure {
  code: string
  detail: string | undefined
}

/**
 * kit 响应信封 → 载荷 Record：hostAction 返回 kit 信封，业务载荷在 `data` 键
 * 下；schema 读取器按顶层字段读取，先在此解包。
 * @param response - hostAction 返回的信封。
 * @returns the payload record.
 */
function payloadOf(response: HostResponse): Record<string, unknown> {
  const data: unknown = response.data
  return data !== null && typeof data === 'object' && !Array.isArray(data)
    ? data as Record<string, unknown>
    : {}
}

/**
 * HostActionError → 落态；其他异常兜底收敛为 `INTERNAL_ERROR`，不透传内部信息。
 * @param error - flows 调用抛出的失败。
 * @returns the normalized failure.
 */
export function failureOf(error: unknown): FlowFailure {
  const actionError: HostActionError | undefined = error instanceof Error && error.name === 'HostActionError'
    ? error as HostActionError
    : undefined
  if (actionError === undefined) return { code: 'INTERNAL_ERROR', detail: undefined }
  return { code: actionError.code, detail: actionError.detail }
}

/** 可选文本字段：空串省略。 */
function optionalText(value: string): string | undefined {
  return value === '' ? undefined : value
}

/**
 * 拉取员工全量列表（本期服务端不分页；搜索 / 角色筛选与分页都是 client 状态）。
 * @returns the employee list projection.
 * @throws {HostActionError} 稳定 reason + 受控说明。
 */
export async function fetchEmployees(): Promise<EmployeeListData> {
  return readEmployeeList(payloadOf(await hostAction('employee.list', {})))
}

/**
 * 拉取员工详情（行内全文与编辑弹窗共用；llmKey 只在此响应出现）。
 * @param employeeId - 目标员工 id。
 * @returns the employee full projection.
 * @throws {HostActionError} 稳定 reason + 受控说明。
 */
export async function fetchEmployeeFull(employeeId: string): Promise<EmployeeFullData> {
  return readEmployeeFull(payloadOf(await hostAction('employee.get', { employeeId })))
}

/**
 * 拉取角色列表（角色数小，不做 client 分页）。
 * @returns the roles projection.
 * @throws {HostActionError} 稳定 reason + 受控说明。
 */
export async function fetchRoles(): Promise<RolesData> {
  return readRoles(payloadOf(await hostAction('role.list', {})))
}

/**
 * 拉取机器人绑定列表（只读；行数小，不做 client 分页）。
 * @returns the bot bindings projection.
 * @throws {HostActionError} 稳定 reason + 受控说明。
 */
export async function fetchBotBindings(): Promise<BotBindingsData> {
  return readBotBindings(payloadOf(await hostAction('binding.list', {})))
}

/** 媒体任务列表与摘要共用的筛选值（空串表示不筛）。 */
export interface MediaTaskFilters {
  kind: string
  status: string
  createdBy: string
}

/**
 * 拉取媒体任务服务端分页列表。
 * @param filters - 类型 / 状态 / 创建人精确筛选；空串省略。
 * @param page - 1 起始页码，映射为 Host 的 offset。
 * @returns the media task list projection.
 * @throws {HostActionError} 稳定 reason + 受控说明。
 */
export async function fetchMediaTasks(filters: MediaTaskFilters, page: number): Promise<MediaTaskListData> {
  const payload = await hostAction('media.list', {
    ...(filters.kind === '' ? {} : { kind: filters.kind }),
    ...(filters.status === '' ? {} : { status: filters.status }),
    ...(filters.createdBy.trim() === '' ? {} : { createdBy: filters.createdBy.trim() }),
    limit: PAGE_SIZE,
    offset: (page - 1) * PAGE_SIZE,
  })
  return readMediaTasks(payloadOf(payload))
}

/**
 * 拉取当前筛选下的媒体任务摘要。
 * @param filters - 类型 / 创建人精确筛选；状态不参与摘要口径。
 * @returns the media summary projection.
 * @throws {HostActionError} 稳定 reason + 受控说明。
 */
export async function fetchMediaSummary(filters: MediaTaskFilters): Promise<MediaTaskSummaryData> {
  const payload = await hostAction('media.summary', {
    ...(filters.kind === '' ? {} : { kind: filters.kind }),
    ...(filters.createdBy.trim() === '' ? {} : { createdBy: filters.createdBy.trim() }),
  })
  return readMediaSummary(payloadOf(payload))
}

/**
 * 拉取媒体任务详情。
 * @param id - 非空服务端任务 id。
 * @returns the media task detail projection.
 * @throws {HostActionError} 稳定 reason + 受控说明。
 */
export async function fetchMediaTaskDetail(id: string): Promise<MediaTaskDetail> {
  return readMediaTaskDetail(payloadOf(await hostAction('media.get', { id })))
}

/** 配额调整输入：目标绑定三元组与调整方向；amount 由调用方完成范围校验。 */
export interface AdjustBotQuotaInput {
  installId: string
  platform: string
  appId: string
  amount: number
  mode: QuotaAdjustmentForm['mode']
}

/**
 * 配额请求体投影（不含幂等键）：幂等台账与实际请求共用这一个字段事实源。
 * @param input - 目标绑定与调整值。
 * @returns the Host request body without its idempotency key.
 */
export function botQuotaPayloadOf(input: AdjustBotQuotaInput): Record<string, unknown> {
  return {
    installId: input.installId,
    platform: input.platform,
    appId: input.appId,
    amount: input.amount,
  }
}

/**
 * 增加或减少微信机器人视频额度。
 * @param input - 目标绑定与调整值。
 * @param idempotencyKey - Host 校验的完整幂等键。
 * @returns the quota mutation projection.
 * @throws {HostActionError} 稳定 reason + 受控说明。
 */
export async function adjustBotQuota(input: AdjustBotQuotaInput, idempotencyKey: string): Promise<BotQuotaMutationData> {
  const action = input.mode === 'increase' ? 'binding.quota.grant' : 'binding.quota.revoke'
  const payload = { ...botQuotaPayloadOf(input), idempotencyKey }
  return readBotQuotaMutation(payloadOf(await hostAction(action, payload)))
}

/** 员工保存入参：新增不带 id / 版本，编辑必须带乐观版本。 */
export type SaveEmployeeInput =
  | { mode: 'create'; form: DialogForm }
  | { mode: 'edit'; employeeId: string; expectedVersion: number; form: DialogForm }

/**
 * 员工保存请求体投影（不含幂等键）：幂等台账与实际请求共用这一个字段事实源；
 * `showKey` 只切换输入框形态，不是请求字段，因此不参与重试载荷键。
 * @param input - 新增 / 编辑表单与目标标识。
 * @returns the Host request body without its idempotency key.
 */
export function employeeSavePayloadOf(input: SaveEmployeeInput): Record<string, unknown> {
  const form = input.form
  if (input.mode === 'create') {
    const payload: Record<string, unknown> = {
      account: form.account,
      displayName: form.displayName,
    }
    if (form.realName !== '') payload.realName = form.realName
    if (form.department !== '') payload.department = form.department
    if (form.departmentPath !== '') payload.departmentPath = form.departmentPath
    if (form.roleId !== '') payload.roleId = form.roleId
    if (form.llmKey !== '') payload.llmKey = form.llmKey
    return payload
  }
  // Update 是全量替换：留空的展示字段显式发 null（服务端置空），roleId 为 null 取消分配。
  const payload: Record<string, unknown> = {
    employeeId: input.employeeId,
    expectedVersion: input.expectedVersion,
    displayName: form.displayName,
    realName: optionalText(form.realName) ?? null,
    department: optionalText(form.department) ?? null,
    departmentPath: optionalText(form.departmentPath) ?? null,
    roleId: null,
  }
  if (form.roleId !== '') payload.roleId = form.roleId
  if (!form.clearLlmKey && form.llmKey !== '') payload.llmKey = form.llmKey
  if (form.clearLlmKey) payload.clearLlmKey = true
  return payload
}

/**
 * 新增或更新员工。更新时 `roleId: null` 表示取消分配；勾选清除 Key 时省略
 * `llmKey`，未勾选且留空也省略（服务端保持原值）。
 * @param input - 新增 / 编辑表单与目标标识。
 * @param idempotencyKey - Host 校验的完整幂等键。
 * @returns the saved employee projection.
 * @throws {HostActionError} 稳定 reason + 受控说明。
 */
export async function saveEmployee(input: SaveEmployeeInput, idempotencyKey: string): Promise<EmployeeFullData> {
  const payload = { ...employeeSavePayloadOf(input), idempotencyKey }
  return readEmployeeFull(payloadOf(await hostAction(input.mode === 'create' ? 'employee.create' : 'employee.update', payload)))
}

/** 角色保存入参：新增必须给代码，编辑代码不可改。 */
export type SaveRoleInput =
  | { mode: 'create'; form: RoleForm }
  | { mode: 'edit'; roleId: string; expectedVersion: number; form: RoleForm }

/**
 * 角色保存请求体投影（不含幂等键）：幂等台账与实际请求共用这一个字段事实源。
 * @param input - 新增 / 编辑表单与目标标识。
 * @returns the Host request body without its idempotency key.
 */
export function roleSavePayloadOf(input: SaveRoleInput): Record<string, unknown> {
  const base = { name: input.form.name, workbenches: [...input.form.workbenches] }
  const description = optionalText(input.form.description)
  // Update 是全量替换：说明留空显式发 null（服务端置空）；Create 的可选项留空则省略。
  return input.mode === 'create'
    ? { ...base, code: input.form.code, ...(description === undefined ? {} : { description }) }
    : { ...base, description: description ?? null, roleId: input.roleId, expectedVersion: input.expectedVersion }
}

/**
 * 新增或更新角色。工作台数组恒传（空数组表示不授予任何工作台）；说明空串省略。
 * @param input - 新增 / 编辑表单与目标标识。
 * @param idempotencyKey - Host 校验的完整幂等键。
 * @returns the saved role projection.
 * @throws {HostActionError} 稳定 reason + 受控说明。
 */
export async function saveRole(input: SaveRoleInput, idempotencyKey: string): Promise<RoleMutationData> {
  const payload = { ...roleSavePayloadOf(input), idempotencyKey }
  return readRoleMutation(payloadOf(await hostAction(input.mode === 'create' ? 'role.create' : 'role.update', payload)))
}

/**
 * 删除角色。服务端在并发新增持有员工时以 `ROLE_IN_USE` 兜底拒绝。
 * @param roleId - 目标角色 id。
 * @param expectedVersion - 打开删除弹窗时行的乐观版本。
 * @param idempotencyKey - Host 校验的完整幂等键。
 * @returns the delete projection.
 * @throws {HostActionError} 稳定 reason + 受控说明。
 */
export async function deleteRole(roleId: string, expectedVersion: number, idempotencyKey: string): Promise<RoleDeleteData> {
  return readRoleDelete(payloadOf(await hostAction('role.delete', { roleId, expectedVersion, idempotencyKey })))
}
