/**
 * `POST /api/desktop/yootun/workbench-access` 单 action `resolve`：调 Workbench MCP 的
 * `workbench_hr_access_my_workbenches`，把服务端出参透传给 client；工具未广播 / 未激活 →
 * unrestricted；传输失败 → unavailable（client 沿用上次 known）。信任判定与体上限复用
 * host-kit。响应恒 200（拒绝按 kit 口径 403 / 405）。
 */
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@yootun/dsh-workbench-mcp'
import { permitted, readJsonBody, sendJson, type RouteRequest, type RouteResponse } from '@yootun/dsh-workbench-host-kit'
import { NOT_ACTIVATED_REASON, WORKBENCH_IDS, type AccessResolution, type WorkbenchId } from './types.ts'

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
  }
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
