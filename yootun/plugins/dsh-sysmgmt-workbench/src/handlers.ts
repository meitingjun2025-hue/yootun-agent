/** Host action 实现：参数校验（route 层）→ Workbench caller → MCP 错误信封收敛为 reason 白名单。7 个写 action 在此补 confirm=true 与幂等键模板校验。 */
import { SysmgmtError, stableOr, SERVER_ERROR_CODES, type StableErrorCode } from './errors.ts'
import { ACTION_TOOL_MAP, type ActionArgs, type ActionHandler, type HandlerPayload } from './route.ts'
import { createWorkbenchCaller, type SysmgmtDomain, type SysmgmtWorkbenchFace } from './workbench.ts'

export interface SysmgmtHandlerDeps { callTool: (tool: string, domain: SysmgmtDomain, args: Record<string, unknown>) => Promise<{ structuredContent: unknown; content: unknown }> }
export function createSysmgmtHostDeps(options: { face: SysmgmtWorkbenchFace }): SysmgmtHandlerDeps { return { callTool: createWorkbenchCaller(options.face) } }

/** 32 位小写 hex attempt（浏览器生成；此处仅常量与校验）。 */
export const ATTEMPT_PATTERN = /^[0-9a-f]{32}$/u
export const employeeCreateKey = (attempt: string): string => `hr:admin:employee-create:${attempt}`
export const employeeUpdateKey = (employeeId: string, attempt: string): string => `hr:admin:employee:${employeeId}:${attempt}`
export const roleCreateKey = (attempt: string): string => `hr:admin:role-create:${attempt}`
export const roleTargetKey = (roleId: string, attempt: string): string => `hr:admin:role:${roleId}:${attempt}`
export const botQuotaGrantKey = (installId: string, platform: string, appId: string, attempt: string): string =>
  `im:bot:quota-grant:${installId}:${platform}:${appId}:${attempt}`
export const botQuotaRevokeKey = (installId: string, platform: string, appId: string, attempt: string): string =>
  `im:bot:quota-revoke:${installId}:${platform}:${appId}:${attempt}`

function matchesCreate(key: string, prefix: string): boolean { return key.startsWith(prefix) && ATTEMPT_PATTERN.test(key.slice(prefix.length)) }
function matchesTarget(key: string, prefix: string, targetId: string): boolean {
  const expected = `${prefix}${targetId}:`
  return key.startsWith(expected) && ATTEMPT_PATTERN.test(key.slice(expected.length))
}
function asString(args: ActionArgs, key: string): string { return typeof args[key] === 'string' ? args[key] as string : '' }

function hrErrorOfEnvelope(envelope: Record<string, unknown>, tool: string): SysmgmtError {
  const code = typeof envelope.code === 'string' ? envelope.code : ''
  const reason = stableOr(code)
  const message = typeof envelope.message === 'string' && envelope.message.trim() !== '' ? envelope.message : undefined
  // MEDIA_TASK_NOT_FOUND 的响应文案由 locale 提供；tools 原始 message 不进入 detail。
  const detail = (SERVER_ERROR_CODES as readonly string[]).includes(code) && code !== 'MEDIA_TASK_NOT_FOUND' ? message : undefined
  return new SysmgmtError(reason, `tool ${tool} failed with an error envelope (${reason})`, detail)
}
/** 结构化载荷中的 `error` 仅在具备 MCP 错误信封的 `requestId` 键时按传输错误处理。 */
function isMcpErrorEnvelope(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && 'requestId' in value
}
function businessFailureOr(error: unknown, tool: string): unknown {
  if (typeof error !== 'object' || error === null) return error
  const shape = error as { name?: unknown; code?: unknown; payload?: unknown }
  if (shape.name !== 'WorkbenchMcpError' || shape.code !== 'workbench_call_failed') return error
  const payload = shape.payload
  if (typeof payload !== 'object' || payload === null) return error
  const record = payload as Record<string, unknown>
  const nested = record.error
  const envelope = nested !== null && typeof nested === 'object' ? nested as Record<string, unknown> : typeof record.code === 'string' ? record : undefined
  return envelope === undefined ? error : hrErrorOfEnvelope(envelope, tool)
}
async function passthrough(deps: SysmgmtHandlerDeps, action: string, args: Record<string, unknown>): Promise<HandlerPayload> {
  const binding = ACTION_TOOL_MAP[action]
  if (binding === undefined) throw new SysmgmtError('SYSMGMT_ROUTE_UNKNOWN_ACTION', `no tool bound for ${action}`)
  const tool = binding.tools[0]
  if (tool === undefined) throw new SysmgmtError('SYSMGMT_ROUTE_UNKNOWN_ACTION', `no tool bound for ${action}`)
  let outcome: { structuredContent: unknown; content: unknown }
  try { outcome = await deps.callTool(tool, binding.domain, args) } catch (error: unknown) { throw businessFailureOr(error, tool) }
  const payload = outcome.structuredContent
  const data = payload !== null && typeof payload === 'object' ? payload as Record<string, unknown> : {}
  const envelope = data.error
  if (isMcpErrorEnvelope(envelope)) throw hrErrorOfEnvelope(envelope, tool)
  return { status: 'ready', data }
}
function toolArgs(args: ActionArgs): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(args)) if (value !== undefined) out[key] = value
  return out
}
function mediaListArgs(args: ActionArgs): Record<string, unknown> {
  const out = toolArgs(args)
  if (typeof out.createdBy === 'string') out.created_by = out.createdBy
  delete out.createdBy
  return out
}
const invalidKey = (template: string): SysmgmtError => new SysmgmtError('SYSMGMT_ROUTE_INVALID_REQUEST', `idempotencyKey must equal ${template}`)

export function buildRouteHandlers(deps: SysmgmtHandlerDeps): Record<string, ActionHandler> {
  return {
    'employee.list': async args => passthrough(deps, 'employee.list', toolArgs(args)),
    'employee.get': async args => passthrough(deps, 'employee.get', toolArgs(args)),
    'employee.create': async args => {
      const key = asString(args, 'idempotencyKey')
      if (!matchesCreate(key, 'hr:admin:employee-create:')) throw invalidKey('hr:admin:employee-create:{attemptUuid}')
      return passthrough(deps, 'employee.create', { ...toolArgs(args), confirm: true })
    },
    'employee.update': async args => {
      const employeeId = asString(args, 'employeeId')
      const key = asString(args, 'idempotencyKey')
      if (!matchesTarget(key, 'hr:admin:employee:', employeeId)) throw invalidKey('hr:admin:employee:{employeeId}:{attemptUuid}')
      return passthrough(deps, 'employee.update', { ...toolArgs(args), confirm: true })
    },
    'role.list': async args => passthrough(deps, 'role.list', toolArgs(args)),
    'role.create': async args => {
      const key = asString(args, 'idempotencyKey')
      if (!matchesCreate(key, 'hr:admin:role-create:')) throw invalidKey('hr:admin:role-create:{attemptUuid}')
      return passthrough(deps, 'role.create', { ...toolArgs(args), confirm: true })
    },
    'role.update': async args => {
      const roleId = asString(args, 'roleId')
      const key = asString(args, 'idempotencyKey')
      if (!matchesTarget(key, 'hr:admin:role:', roleId)) throw invalidKey('hr:admin:role:{roleId}:{attemptUuid}')
      return passthrough(deps, 'role.update', { ...toolArgs(args), confirm: true })
    },
    'role.delete': async args => {
      const roleId = asString(args, 'roleId')
      const key = asString(args, 'idempotencyKey')
      if (!matchesTarget(key, 'hr:admin:role:', roleId)) throw invalidKey('hr:admin:role:{roleId}:{attemptUuid}')
      return passthrough(deps, 'role.delete', { ...toolArgs(args), confirm: true })
    },
    'binding.list': async args => passthrough(deps, 'binding.list', toolArgs(args)),
    'binding.quota.grant': async args => {
      const installId = asString(args, 'installId')
      const platform = asString(args, 'platform')
      const appId = asString(args, 'appId')
      const key = asString(args, 'idempotencyKey')
      const expected = `${installId}:${platform}:${appId}`
      if (!matchesTarget(key, 'im:bot:quota-grant:', expected)) {
        throw invalidKey('im:bot:quota-grant:{installId}:{platform}:{appId}:{attempt}')
      }
      return passthrough(deps, 'binding.quota.grant', { ...toolArgs(args), confirm: true })
    },
    'binding.quota.revoke': async args => {
      const installId = asString(args, 'installId')
      const platform = asString(args, 'platform')
      const appId = asString(args, 'appId')
      const key = asString(args, 'idempotencyKey')
      const expected = `${installId}:${platform}:${appId}`
      if (!matchesTarget(key, 'im:bot:quota-revoke:', expected)) {
        throw invalidKey('im:bot:quota-revoke:{installId}:{platform}:{appId}:{attempt}')
      }
      return passthrough(deps, 'binding.quota.revoke', { ...toolArgs(args), confirm: true })
    },
    'media.list': async args => passthrough(deps, 'media.list', mediaListArgs(args)),
    'media.summary': async args => passthrough(deps, 'media.summary', mediaListArgs(args)),
    'media.get': async args => passthrough(deps, 'media.get', toolArgs(args)),
  }
}
export type { StableErrorCode }
