/** 工作台 id：与 tools `HrWorkbenchId` 字面量逐一对应（契约测试锁定 6 值与顺序；creative 末位追加，1215 实施单 §2.6）。 */
export type WorkbenchId = 'wx' | 'xhs' | 'douyin' | 'hr' | 'sysmgmt' | 'creative'
export const WORKBENCH_IDS: readonly WorkbenchId[] = Object.freeze(['wx', 'xhs', 'douyin', 'hr', 'sysmgmt', 'creative'])

/** 创作台工作台 id（tools `CREATIVE_WORKBENCH_ID` 同名；授权判定与严格解析共用）。 */
export const CREATIVE_WORKBENCH_ID: WorkbenchId = 'creative'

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
/**
 * 创作台严格授权的路由投影（与 route.ts 的 `readCreativeEmployee` 同一口径，
 * 由 Host 路由对原始载荷预解析）：`granted` 携带可信员工；`denied` 是明确无权；
 * `undecidable` 表示载荷不可读（畸形员工、畸形或含未知项的集合），两端都按拒绝处理，
 * 不得降级成无权或放行。
 */
export type CreativeGrantProjection =
  | { readonly kind: 'granted'; readonly employeeId: string }
  | { readonly kind: 'denied' }
  | { readonly kind: 'undecidable' }

/** Host `resolve` 的成功载荷（服务端出参原样透传，外加创作台严格授权投影）。 */
export interface AccessResolution {
  readonly mode: 'unrestricted' | 'restricted' | 'unavailable'
  readonly workbenches: readonly WorkbenchId[] | null
  readonly reason: string
  readonly employee?: AccessEmployee | null
  readonly role?: { code: string; name: string } | null
  /**
   * 创作台严格授权投影；由本仓 Host 路由写入。缺省表示载荷不经本路由（直连
   * 工具或旧消费者自造），此时 creative 判定回退到 client 侧的严格口径。
   */
  readonly creative?: CreativeGrantProjection
}
