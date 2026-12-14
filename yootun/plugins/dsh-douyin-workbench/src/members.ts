/**
 * 账号成员的 Host 侧 wire 校验（1214 实施单 §6.5）：成员投影与员工目录的
 * 读取规则在此单点实现，handlers 只消费产出值。无 React 与 Node 依赖；
 * 读路径降级为「无成员数据」，不抛错。tools.dofe.ai 是成员投影契约的唯一
 * 来源（实施单 §2.4 / §2.5）。
 * @module
 */

/** 账号成员可选人员的部门：与员工表 department 精确相等（需求方 2026-12-14 确认）。 */
export const MEMBER_DEPARTMENT = '新媒体部'

/** One member reference in a members payload（displayName 为花名，只是展示快照）。 */
export interface HostMemberRef {
  /** 员工 ID（唯一标识）。 */
  employeeId: string
  /** 花名（员工行缺失时为 null）。 */
  displayName: string | null
}

/** 成员投影（读工具账号行的 members 子对象；内部键为驼峰）。 */
export interface HostMembers {
  /** 乐观锁版本（等于服务端 members_version，非负安全整数）。 */
  version: number
  /** 编导的有序引用列表（顺序等于存储顺序）。 */
  directors: HostMemberRef[]
  /** 运营（未设置为 null）。 */
  operator: HostMemberRef | null
  /** 拍摄（未设置为 null）。 */
  shooter: HostMemberRef | null
  /** 剪辑（未设置为 null）。 */
  editor: HostMemberRef | null
}

/** 员工目录选项（employee.list 响应的白名单投影行）。 */
export interface EmployeeOption {
  /** 员工 ID。 */
  employeeId: string
  /** 花名（展示用）。 */
  displayName: string
  /** 登录账号（可空）。 */
  account: string | null
  /** 部门（可空自由文本）。 */
  department: string | null
}

/**
 * Whether one raw value is a valid member reference: `employeeId` a non-empty
 * string and `displayName` a string or null.
 */
function isMemberRef(value: unknown): value is HostMemberRef {
  if (typeof value !== 'object' || value === null) return false
  const employeeId = (value as { employeeId?: unknown }).employeeId
  const displayName = (value as { displayName?: unknown }).displayName
  return typeof employeeId === 'string' && employeeId !== '' && (typeof displayName === 'string' || displayName === null)
}

/**
 * Read one single-value role slot: null passes through, a valid ref passes
 * through, a missing key or a malformed value is rejected (`undefined`).
 */
function readSingleRef(value: unknown): HostMemberRef | null | undefined {
  if (value === undefined) return undefined
  if (value === null) return null
  return isMemberRef(value) ? value : undefined
}

/**
 * 校验并投影一个 members 对象：`version` 是非负安全整数，`directors` 是数组且
 * 每项满足 {@linkcode isMemberRef}，三个单值键满足同形或为 null（缺键与畸形
 * 同属结构不符——服务端投影一律带全部五个子键，实施单 §2.4）。
 * @param value - 读工具账号行中的 members 原始值。
 * @returns 投影结果；结构不符返回 null（读路径降级为「无成员数据」，不抛错）。
 */
export function readMembersPayload(value: unknown): HostMembers | null {
  if (typeof value !== 'object' || value === null) return null
  const record = value as Record<string, unknown>
  const version = record.version
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 0) return null
  if (!Array.isArray(record.directors) || !record.directors.every(isMemberRef)) return null
  const operator = readSingleRef(record.operator)
  const shooter = readSingleRef(record.shooter)
  const editor = readSingleRef(record.editor)
  if (operator === undefined || shooter === undefined || editor === undefined) return null
  return { version, directors: [...record.directors], operator, shooter, editor }
}

/**
 * 员工目录白名单投影：只读 `payload.items`，保持服务端顺序；只保留
 * employeeId / displayName / account / department，角色、Key 掩码、可用余额、
 * 实名、部门路径等键一律不进入返回值；缺 employeeId 或 displayName 非字符串
 * 的行丢弃。
 * @param payload - `workbench_hr_employee_list` 的 structuredContent。
 * @returns 目录选项列表。
 */
export function readEmployeeOptions(payload: unknown): EmployeeOption[] {
  const items = payload !== null && typeof payload === 'object' && Array.isArray((payload as { items?: unknown }).items)
    ? (payload as { items: unknown[] }).items
    : []
  const options: EmployeeOption[] = []
  for (const item of items) {
    if (typeof item !== 'object' || item === null) continue
    const record = item as Record<string, unknown>
    const employeeId = record.employeeId
    const displayName = record.displayName
    if (typeof employeeId !== 'string' || employeeId === '') continue
    if (typeof displayName !== 'string') continue
    const account = record.account
    const department = record.department
    options.push({
      employeeId,
      displayName,
      account: typeof account === 'string' ? account : null,
      department: typeof department === 'string' ? department : null,
    })
  }
  return options
}
