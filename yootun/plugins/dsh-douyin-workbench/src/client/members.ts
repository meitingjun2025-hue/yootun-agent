/**
 * 账号成员的纯逻辑层（1214 实施单 §6.6 / §6.13 第 10 条）：成员判定、筛选
 * 选项、弹层草稿、角色行展示数据与保存后筛选校准的单点实现，组件只消费产
 * 出值。无 React、DOM 与 Node 依赖，`node --test` 可直接加载本模块；对
 * schema.ts 与 OverviewPage.tsx 只做类型导入。
 * @module
 */
import type { AccountMembers, AccountRow, CatalogEntry, MemberRef } from './schema.ts'
import type { OverviewFilters } from './OverviewPage.tsx'

/** 编导人数上限；与 tools 的 MEMBER_DIRECTOR_MAX、路由 arrays.directors.maxItems 同值。 */
export const DIRECTOR_MAX = 5

/** 弹层草稿（directors 为有序 employeeId 列表；三个单值角色未设置为 null）。 */
export interface MemberDraft {
  /** 编导的有序 employeeId 列表（保持添加顺序，不重排）。 */
  directors: string[]
  /** 运营（未设置为 null）。 */
  operator: string | null
  /** 拍摄（未设置为 null）。 */
  shooter: string | null
  /** 剪辑（未设置为 null）。 */
  editor: string | null
}

/** 成员筛选选项（label 为花名；花名缺失时以 employeeId 代替）。 */
export interface MemberOption {
  /** 员工 ID。 */
  employeeId: string
  /** 选项展示文本。 */
  label: string
}

/** 成员角色（编导为多选，其余三个为单选）。 */
export type MemberRole = 'director' | 'operator' | 'shooter' | 'editor'

/** 已设置角色的展示行（names 中 null 位置由调用方替换为对应文案）。 */
export interface RoleLine {
  /** 角色标识。 */
  role: MemberRole
  /** 该角色的花名列表（单值角色恰一项；花名缺失的位置为 null）。 */
  names: (string | null)[]
}

/** 单值角色的固定遍历顺序（运营 → 拍摄 → 剪辑，与编导存储顺序共同构成 ID 汇总顺序）。 */
const SINGLE_ROLES = ['operator', 'shooter', 'editor'] as const

/** 花名展示文本：空串与 null 同归缺失（调用方以 employeeId 或文案兜底）。 */
function labelOf(ref: MemberRef): string | null {
  return ref.displayName !== null && ref.displayName !== '' ? ref.displayName : null
}

/**
 * Whether any of the four role slots is set（null 成员数据为 false）.
 * @param members - 账号成员投影。
 * @returns 任一角色非空时为真。
 */
export function hasAnyMember(members: AccountMembers | null): boolean {
  if (members === null) return false
  return members.directors.length > 0
    || members.operator !== null
    || members.shooter !== null
    || members.editor !== null
}

/**
 * 汇总四个角色的全部 employeeId：编导存储顺序 → 运营 → 拍摄 → 剪辑，同一
 * 员工兼任多角色只出现一次（保首次出现序）。
 * @param members - 账号成员投影。
 * @returns 去重后的 employeeId 列表（null 成员数据为空数组）。
 */
export function memberIdsOf(members: AccountMembers | null): string[] {
  if (members === null) return []
  const ids: string[] = members.directors.map(ref => ref.employeeId)
  for (const role of SINGLE_ROLES) {
    const slot = members[role]
    if (slot !== null) ids.push(slot.employeeId)
  }
  return [...new Set(ids)]
}

/**
 * Whether the employee holds any role on the account（总览「成员」筛选的
 * 账号范围判定）.
 * @param members - 账号成员投影。
 * @param employeeId - 员工 ID。
 * @returns 该 ID 在四个角色任一中时为真。
 */
export function accountInMemberScope(members: AccountMembers | null, employeeId: string): boolean {
  return memberIdsOf(members).includes(employeeId)
}

/**
 * 汇总目录中全部账号的成员为筛选选项：按 employeeId 去重（同一 ID 取首个
 * 出现的花名）；有花名的按现有负责人选项同款中文排序（zh-Hans-CN），花名
 * 为 null 或空串的以 employeeId 作标签排最后（内部按 employeeId 排序）。
 * @param catalog - 总览响应的账号目录。
 * @returns 选项列表。
 */
export function memberOptionsOf(catalog: ReadonlyArray<CatalogEntry>): MemberOption[] {
  const labels = new Map<string, string | null>()
  for (const entry of catalog) {
    const members = entry.members
    if (members === null) continue
    const refs: (MemberRef | null)[] = [...members.directors, members.operator, members.shooter, members.editor]
    for (const ref of refs) {
      if (ref === null) continue
      if (!labels.has(ref.employeeId)) labels.set(ref.employeeId, labelOf(ref))
    }
  }
  const named: MemberOption[] = []
  const unnamed: MemberOption[] = []
  for (const [employeeId, label] of labels) {
    if (label === null) unnamed.push({ employeeId, label: employeeId })
    else named.push({ employeeId, label })
  }
  named.sort((a, b) => a.label.localeCompare(b.label, 'zh-Hans-CN'))
  unnamed.sort((a, b) => (a.employeeId < b.employeeId ? -1 : a.employeeId > b.employeeId ? 1 : 0))
  return [...named, ...unnamed]
}

/**
 * 成员投影 → 弹层草稿（值为各角色的 employeeId）。
 * @param members - 账号成员投影。
 * @returns 草稿（null 成员数据时 directors 为空数组、三个单值为 null）。
 */
export function draftOf(members: AccountMembers | null): MemberDraft {
  return {
    directors: members === null ? [] : members.directors.map(ref => ref.employeeId),
    operator: members?.operator?.employeeId ?? null,
    shooter: members?.shooter?.employeeId ?? null,
    editor: members?.editor?.employeeId ?? null,
  }
}

/**
 * Whether two drafts are equal: directors compared in order and the three
 * single-value slots compared exactly.
 * @param a - 左草稿。
 * @param b - 右草稿。
 * @returns 完全相等时为真。
 */
export function isSameDraft(a: MemberDraft, b: MemberDraft): boolean {
  if (a.directors.length !== b.directors.length) return false
  for (let index = 0; index < a.directors.length; index += 1) {
    if (a.directors[index] !== b.directors[index]) return false
  }
  return a.operator === b.operator && a.shooter === b.shooter && a.editor === b.editor
}

/**
 * 未知保存结果的核对判定（1215 F14 / 总单 §3.6.3）：刷新到的成员投影是否与
 * 本次保存意图一致——四个角色全量相等（directors 保序、单值精确）且版本恰为
 * 保存前版本 + 1。只凭角色相同不足以断言那张收据已成功；版本不同或成员数据
 * 不可读都判不匹配，由调用方让用户刷新对比后再决定。
 * @param members - 按原账号刷新得到的成员投影（可为 null）。
 * @param draft - 本次保存提交的草稿。
 * @param expectedVersion - 本次保存请求携带的保存前版本。
 * @returns 匹配时为真。
 */
export function matchesSaveIntent(members: AccountMembers | null, draft: MemberDraft, expectedVersion: number): boolean {
  if (members === null) return false
  if (members.version !== expectedVersion + 1) return false
  return isSameDraft(draftOf(members), draft)
}

/**
 * 已设置角色的展示行，顺序固定为编导、运营、拍摄、剪辑；四个角色全空或
 * 成员数据为 null 时返回空数组（调用方不渲染成员行）。
 * @param members - 账号成员投影。
 * @returns 角色行列表。
 */
export function roleLinesOf(members: AccountMembers | null): RoleLine[] {
  if (members === null) return []
  const lines: RoleLine[] = []
  if (members.directors.length > 0) {
    lines.push({ role: 'director', names: members.directors.map(ref => ref.displayName) })
  }
  const singles: readonly { role: Exclude<MemberRole, 'director'>; slot: MemberRef | null }[] = [
    { role: 'operator', slot: members.operator },
    { role: 'shooter', slot: members.shooter },
    { role: 'editor', slot: members.editor },
  ]
  for (const { role, slot } of singles) {
    if (slot !== null) lines.push({ role, names: [slot.displayName] })
  }
  return lines
}

/** 总览悬浮卡中的角色与花名。未设置的角色保留一行。 */
export interface MemberCardRow {
  /** 角色标识。 */
  role: MemberRole
  /** 该角色的花名文本；未设置为 null。 */
  text: string | null
}

/**
 * 悬浮卡的固定四行，顺序编导、运营、拍摄、剪辑：编导花名用「、」连接，
 * 花名缺失的位置替换为 `unknownLabel`；未设置的角色为 `null`。null 成员数据
 * 与四个角色全空都产出全 `null` 四行（调用方据此不挂浮层）。
 * @param members - 账号成员投影。
 * @param unknownLabel - 花名缺失位置的替换文案。
 * @returns 固定四行。
 */
export function memberCardRowsOf(members: AccountMembers | null, unknownLabel: string): MemberCardRow[] {
  const nameOf = (ref: MemberRef): string => labelOf(ref) ?? unknownLabel
  const directors = members?.directors ?? []
  const rows: MemberCardRow[] = [{ role: 'director', text: directors.length === 0 ? null : directors.map(nameOf).join('、') }]
  for (const role of SINGLE_ROLES) {
    const ref = members?.[role] ?? null
    rows.push({ role, text: ref === null ? null : nameOf(ref) })
  }
  return rows
}

/**
 * 保存成员成功后的总览筛选校准（1214 实施单 §6.7 第 4 步）：筛选成员已无人
 * 挂载则清空筛选与账号选择；否则已选账号不在刷新后的目录或不在该成员范围
 * 时清空账号选择（本次保存的账号是否保留由刷新后目录行自身的成员决定）。
 * 其余字段一律不动；无需变更时返回原对象（保持引用相等，避免多余渲染与查询）。
 * 刷新失败（null）由调用方跳过校准。
 * @param previous - 保存前的总览筛选态。
 * @param accounts - 刷新得到的账号目录行。
 * @returns 校准后的筛选态。
 */
export function calibrateMemberFilters(previous: OverviewFilters, accounts: ReadonlyArray<AccountRow>): OverviewFilters {
  const employeeId = previous.memberEmployeeId
  if (employeeId === '') return previous
  if (!accounts.some(row => accountInMemberScope(row.members, employeeId))) {
    return { ...previous, memberEmployeeId: '', accountIds: [] }
  }
  const picked = previous.accountIds[0]
  if (picked !== undefined) {
    const row = accounts.find(item => item.accountId === picked)
    if (row === undefined || !accountInMemberScope(row.members, employeeId)) {
      return { ...previous, accountIds: [] }
    }
  }
  return previous
}
