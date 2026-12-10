/** 工作台 id：与 tools `HrWorkbenchId` 字面量逐一对应（契约测试锁定 5 值与顺序）。 */
export type WorkbenchId = 'wx' | 'xhs' | 'douyin' | 'hr' | 'sysmgmt'
export const WORKBENCH_IDS: readonly WorkbenchId[] = Object.freeze(['wx', 'xhs', 'douyin', 'hr', 'sysmgmt'])

/** Host 在 Workbench 门禁未激活、或尚未随新凭证就绪时给出的稳定原因码（路由投影与客户端复核共用）。 */
export const NOT_ACTIVATED_REASON = 'workbench_not_activated'

export type AccessStatus = 'unknown' | 'unrestricted' | 'restricted' | 'unavailable'
/** 当前激活 key 解析出的员工投影；未解析为 null。 */
export interface AccessEmployee {
  readonly employeeId: string
  readonly account: string
  readonly displayName: string
}
export interface WorkbenchAccessState {
  readonly status: AccessStatus
  /** restricted 时为集合（可为空）；其余 null。 */
  readonly allowed: readonly WorkbenchId[] | null
  readonly reason: string | null
}
/** Host `resolve` 的成功载荷（服务端出参原样透传）。 */
export interface AccessResolution {
  readonly mode: 'unrestricted' | 'restricted' | 'unavailable'
  readonly workbenches: readonly WorkbenchId[] | null
  readonly reason: string
  readonly employee?: AccessEmployee | null
  readonly role?: { code: string; name: string } | null
}
