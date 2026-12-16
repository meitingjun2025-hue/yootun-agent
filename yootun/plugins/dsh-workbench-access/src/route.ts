/**
 * `POST /api/desktop/yootun/workbench-access` 单 action `resolve`：调 Workbench MCP 的
 * `workbench_hr_access_my_workbenches`，把服务端出参透传给 client；工具未广播 / 未激活 →
 * unrestricted；传输失败 → unavailable（client 沿用上次 known）。信任判定与体上限复用
 * host-kit。响应恒 200（拒绝按 kit 口径 403 / 405）。另导出 Host 侧严格解析
 * {@linkcode resolveCreativeEmployee}（1215 创作台实施单 §3.4.4）：同一工具、不降级的
 * 判定口径，身份只来自网关侧，不经浏览器，也不走 Host HTTP 自调。
 */
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@yootun/dsh-workbench-mcp'
import { permitted, readJsonBody, sendJson, type RouteRequest, type RouteResponse } from '@yootun/dsh-workbench-host-kit'
import { CREATIVE_WORKBENCH_ID, NOT_ACTIVATED_REASON, WORKBENCH_IDS, type AccessResolution, type CreativeGrantProjection, type WorkbenchId } from './types.ts'

/** 同源路由路径。 */
export const ROUTE_PATH = '/api/desktop/yootun/workbench-access'
/** 唯一 action。 */
export const ACTION = 'resolve'
/** Workbench MCP 工具名。 */
export const TOOL = 'workbench_hr_access_my_workbenches'
/** Request body byte cap. */
const MAX_BODY_BYTES = 64 * 1024

/** Whether a tool payload item is one of the frozen Workbench ids. */
function isWorkbenchId(value: string): value is WorkbenchId {
  return (WORKBENCH_IDS as readonly string[]).includes(value)
}

/** Whether an unknown-typed payload item is one of the frozen Workbench ids. */
function isWorkbenchIdValue(value: unknown): value is WorkbenchId {
  return typeof value === 'string' && isWorkbenchId(value)
}

/** The caller-typed Workbench MCP face consumed by this route. */
export interface AccessFace {
  callTool(caller: 'workbench-access', domain: 'hr', name: string, args: unknown, signal?: AbortSignal): Promise<{ structuredContent: unknown; content: unknown }>
}

/** 连接器错误码 → 载荷（§2.2）。 */
function resolutionOfError(code: unknown): AccessResolution {
  const name = typeof code === 'string' ? code : ''
  if (name === 'workbench_tool_unavailable' || name === NOT_ACTIVATED_REASON || name === 'workbench_tool_denied') {
    return { mode: 'unrestricted', workbenches: null, reason: name }
  }
  return { mode: 'unavailable', workbenches: null, reason: name === '' ? 'transport_error' : name }
}

/** Validate and project the tool's structured payload. */
function readResolution(payload: unknown): AccessResolution {
  if (payload === null || typeof payload !== 'object') return resolutionOfError('bad_payload')
  const record = payload as Record<string, unknown>
  const mode = record.mode
  if (mode !== 'unrestricted' && mode !== 'restricted') return resolutionOfError('bad_payload')
  const list = Array.isArray(record.workbenches) ? record.workbenches.filter((v): v is WorkbenchId => typeof v === 'string' && isWorkbenchId(v)) : null
  return {
    mode,
    workbenches: list,
    reason: typeof record.reason === 'string' ? record.reason : '',
    employee: record.employee && typeof record.employee === 'object' ? record.employee as NonNullable<AccessResolution['employee']> : null,
    role: record.role && typeof record.role === 'object' ? record.role as NonNullable<AccessResolution['role']> : null,
    // 旧面板的兼容投影不变（未知项过滤照旧）；creative 另附严格授权投影供 client 消费。
    creative: creativeGrantOf(payload),
  }
}

/** The strict creative-employee projection a Host may rely on; the minimum the workbench needs. */
export interface CreativeEmployee {
  readonly employeeId: string
}

/**
 * 严格解析失败的稳定拒绝：只携带稳定码与固定诊断文本，绝不含服务端载荷值。
 * 连接器的传输/协议投影错误原样传播（其本身即稳定码、无敏感值）；本类只覆盖
 * 「工具成功返回但载荷不可读」的情形。
 */
export class CreativeResolveError extends Error {
  /** Stable machine code; callers branch on this, never on the message. */
  readonly code = 'workbench_protocol_error'

  constructor() {
    super('creative workbench access resolution is not a readable payload')
    this.name = 'CreativeResolveError'
  }
}

/**
 * Strict read of the access tool's structured payload (Host-side resolver):
 * returns the employee only for `restricted` + `ok` with a trusted employee
 * whose role explicitly includes `creative`（与 tools `has_creative_access` 同口径）。
 * `unrestricted` is the provisioning compatibility opening（§2.6.2）and never
 * grants; every other definite no-grant (no identity, unknown key, no role, a
 * role without `creative`) and a missing/absent employee projection resolve
 * `null`. Anything undecidable — unknown mode, a malformed employee, an
 * employeeId that is empty or pure whitespace, or a workbench set that is not
 * an array of frozen contract ids（畸形混合项不得先过滤再洗白为合法 creative）—
 * throws instead of guessing.
 * @param payload - the tool's structuredContent.
 * @returns the employee projection, or `null` when there is no explicit creative grant.
 * @throws {CreativeResolveError} the payload is not a readable access resolution.
 */
export function readCreativeEmployee(payload: unknown): CreativeEmployee | null {
  if (payload === null || typeof payload !== 'object') throw new CreativeResolveError()
  const record = payload as Record<string, unknown>
  if (record.mode === 'unrestricted') return null
  if (record.mode === 'restricted') {
    // 非 ok 原因（no_identity / key_not_found / no_role）与缺员工投影都是明确的
    // 无权（旧服务不携带 employee 也不授予）；reason 形状畸形按无权 fail-closed。
    if (record.reason !== 'ok') return null
    const employee = record.employee
    if (employee === null || employee === undefined) return null
    if (typeof employee !== 'object') throw new CreativeResolveError()
    const employeeId = (employee as { employeeId?: unknown }).employeeId
    // 员工 id 必须非空且非纯空白；不做 trim 改写身份值。
    if (typeof employeeId !== 'string' || employeeId === '' || employeeId.trim() === '') throw new CreativeResolveError()
    if (!Array.isArray(record.workbenches)) throw new CreativeResolveError()
    // 授权集合的每一项都必须是冻结契约中的工作台 id；含畸形或未知项的集合使
    // 授权不可判定，不得取过滤后的子集当作明确 creative 授权。
    if (!record.workbenches.every(isWorkbenchIdValue)) throw new CreativeResolveError()
    return record.workbenches.includes(CREATIVE_WORKBENCH_ID) ? { employeeId } : null
  }
  throw new CreativeResolveError()
}

/**
 * Route the same raw payload through {@linkcode readCreativeEmployee} into the
 * transportable grant projection: `granted` carries the employee, a definite
 * no-grant collapses to `denied`, and an unreadable payload collapses to
 * `undecidable`（不携带服务端字段值）。
 * @param payload - the tool's structuredContent.
 * @returns the grant projection for the client-side visibility service.
 */
function creativeGrantOf(payload: unknown): CreativeGrantProjection {
  try {
    const employee = readCreativeEmployee(payload)
    return employee === null ? { kind: 'denied' } : { kind: 'granted', employeeId: employee.employeeId }
  } catch (error: unknown) {
    if (error instanceof CreativeResolveError) return { kind: 'undecidable' }
    throw error
  }
}

/**
 * Resolve the current credential's creative-workbench employee strictly
 * (Host-side; never from the browser, never via Host HTTP self-calls): the
 * employee only when the access tool reports a trusted employee whose role
 * explicitly includes `creative`; a definite no-grant resolves `null`;
 * undecidable outcomes (transport, protocol, malformed payloads) reject with
 * stable errors carrying no sensitive values. Callers treat any rejection as
 * 「不可判定」：暂停创作台访问，不得当作无权降级。
 * @param face - the caller-typed Workbench MCP face.
 * @param signal - cancellation for the underlying tool call.
 * @returns the employee projection, or `null` when the current credential has no explicit `creative` grant.
 * @throws {WorkbenchMcpError} connector transport projections（稳定码，无敏感值）.
 * @throws {CreativeResolveError} the tool succeeded but the payload is not readable.
 */
export async function resolveCreativeEmployee(face: AccessFace, signal?: AbortSignal): Promise<CreativeEmployee | null> {
  const outcome = await face.callTool('workbench-access', 'hr', TOOL, {}, signal)
  return readCreativeEmployee(outcome.structuredContent)
}

/**
 * Create the same-origin access resolver route.
 * @param origin - reads the exact bound webServer origin.
 * @param face - the caller-typed Workbench MCP face.
 * @returns the request handler.
 */
export function createAccessRouteHandler(origin: () => string, face: AccessFace): (req: RouteRequest, res: RouteResponse) => Promise<void> {
  return async (req, res) => {
    if (req.method !== 'POST') { sendJson(res, 405, { status: 'error', reason: 'method_not_allowed' }); return }
    if (!permitted(req, origin())) { sendJson(res, 403, { status: 'error', reason: 'forbidden' }); return }
    const body = await readJsonBody(req, { maxBytes: MAX_BODY_BYTES }).catch(() => null)
    if (body === null) { sendJson(res, 400, { status: 'error', reason: 'bad_request' }); return }
    if (body.action !== ACTION) { sendJson(res, 400, { status: 'error', reason: 'unknown_action' }); return }
    let resolution: AccessResolution
    try {
      const outcome = await face.callTool('workbench-access', 'hr', TOOL, {})
      resolution = readResolution(outcome.structuredContent)
    } catch (error: unknown) {
      resolution = resolutionOfError((error as { code?: unknown }).code)
    }
    sendJson(res, 200, { status: 'ready', data: resolution })
  }
}
