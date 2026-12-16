/** 同源 Host action 调用器（kit 统一实现；30 秒缺省预算足够）。 */
import { createHostAction, type HostResponse } from '@yootun/dsh-client-ui-kit/src/host-action.ts'
import type { AccessEmployee, AccessResolution, CreativeGrantProjection, WorkbenchId } from '../types.ts'

/** Same-origin access route path. */
export const HOST_PATH = '/api/desktop/yootun/workbench-access'
export type { HostResponse }
/** The access resolver action caller；授权解析 opt-in 严格口径，只信任精确 HTTP 200（实施单 §2.6）。 */
export const hostAction = createHostAction(HOST_PATH, { requireHttp200: true })

/** 结构坏损载荷的稳定投影：不可用 + 创作台不可判定（撤销 creative，旧面板沿用旧授权，退避复核）。 */
function badPayloadResolution(): AccessResolution {
  return { mode: 'unavailable', workbenches: null, reason: 'bad_payload', employee: null, creative: { kind: 'undecidable' } }
}

/** 展示字段的读取口径：只接受字符串，其余（对象、数字、数组、null、缺失）按空字符串。 */
function asDisplayText(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/**
 * 同源 JSON 边界的安全员工投影：`employeeId` 必须是真实非空非纯空白字符串，否则
 * 整个投影不可信、返回 null（服务与创作台判定按未解析拒绝，不在此改写、也不以
 * 展示值兜底）；通过后原值透传，不 trim。`account` / `displayName` 是纯展示字段，
 * 只接受字符串，非字符串与缺失一律投影为空字符串——不字符串化对象，保证页面
 * 拿到可安全渲染的文本。形状非对象（null、数组、原始值）返回 null。
 */
function safeEmployeeProjection(raw: unknown): AccessEmployee | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  const employeeId = record.employeeId
  if (typeof employeeId !== 'string' || employeeId === '' || employeeId.trim() === '') return null
  return {
    employeeId,
    account: asDisplayText(record.account),
    displayName: asDisplayText(record.displayName),
  }
}

/**
 * 校验同源响应信封里的 `data` 载荷（不可信 HTTP 边界）：结构坏损（非对象、mode
 * 非法、`workbenches` 非 null 或数组、reason 非字符串、载荷缺失）整体投影为
 * unavailable + creative 不可判定。本函数绝不抛出：载荷不可读是可恢复的解析
 * 失败，按退避复核，不中断服务。
 * @param data - the envelope's `data` field as received over HTTP.
 * @returns the resolution the visibility service may consume.
 */
export function readResolutionData(data: unknown): AccessResolution {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return badPayloadResolution()
  const record = data as Record<string, unknown>
  const mode = record.mode
  if (mode !== 'unrestricted' && mode !== 'restricted' && mode !== 'unavailable') return badPayloadResolution()
  if (record.workbenches !== null && !Array.isArray(record.workbenches)) return badPayloadResolution()
  if (typeof record.reason !== 'string') return badPayloadResolution()
  const employee = safeEmployeeProjection(record.employee)
  const workbenches = record.workbenches as readonly WorkbenchId[] | null
  const creative = record.creative === undefined ? undefined : readCreativeGrant(mode, record.reason, employee, record.creative)
  if (mode === 'unavailable') {
    // 与既有 client 口径一致：unavailable 载荷统一 reason，集合与员工不落快照（服务沿用上次 known）。
    return { mode: 'unavailable', workbenches: null, reason: 'unavailable', employee: null, ...(creative === undefined ? {} : { creative }) }
  }
  return { mode, workbenches, reason: record.reason, employee, ...(creative === undefined ? {} : { creative }) }
}

/**
 * 校验同源信封后再解析 `data` 载荷：创作台授权只信任 `status: 'ready'` 的信封
 * （1215 实施单 §2.6）。其他业务状态（pending、unavailable 等）与其携带的
 * `data` 相矛盾——可能是中间层应答或路由变体——整体按结构坏损投影（unavailable
 * + creative 不可判定），不读取载荷作为授权依据。既有 `status: 'error'` 信封由
 * kit 抛 {@linkcode HostActionError}，不会进入本函数。
 * @param response - the validated Host response envelope.
 * @returns the resolution the visibility service may consume.
 */
export function readResolutionResponse(response: HostResponse): AccessResolution {
  if (response.status !== 'ready') return badPayloadResolution()
  return readResolutionData(response.data)
}

/**
 * 校验载荷自带的创作台严格授权投影；缺投影返回 `undefined`，由服务的 client 侧
 * 严格口径接管（回退要求 reason ok 与纯契约集合，理由异常与混合坏集合不授予）。
 * 形状畸形（null、未知 kind、员工 id 不可读）或证据冲突（授权员工与 employee
 * 投影不一致、mode 非 restricted、reason 非 ok）一律收敛为 `undecidable`：同源
 * 路由产出的投影恒一致，冲突只能来自不经本路由的载荷。集合纯净性不在此处复核，
 * 坏集合由服务侧严格判定拒绝（不得先过滤再洗白为合法 creative）。
 */
function readCreativeGrant(mode: AccessResolution['mode'], reason: string, employee: AccessEmployee | null, projection: unknown): CreativeGrantProjection {
  if (projection === null || typeof projection !== 'object' || Array.isArray(projection)) return { kind: 'undecidable' }
  const record = projection as Record<string, unknown>
  if (record.kind === 'denied' || record.kind === 'undecidable') return { kind: record.kind }
  if (record.kind !== 'granted') return { kind: 'undecidable' }
  const employeeId = record.employeeId
  if (mode !== 'restricted' || reason !== 'ok') return { kind: 'undecidable' }
  if (typeof employeeId !== 'string' || employeeId === '' || employeeId.trim() === '') return { kind: 'undecidable' }
  if (employee === null || employee.employeeId !== employeeId) return { kind: 'undecidable' }
  return { kind: 'granted', employeeId }
}
