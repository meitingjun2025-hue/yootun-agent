/**
 * 稳定错误模型（sysmgmt-workbench 实施单 §6.8 / §9.2）：路由响应只允许出现本表码值。
 * 服务端业务码为 Workbench envelope `error.code` 白名单；连接器传输失败收敛为
 * TIMEOUT / NETWORK，其余收敛为 INTERNAL_ERROR——原始错误与传输细节不透传，
 * 日志与响应不得出现 Authorization、Cookie、本地路径、上游原文、LLM Key。
 * @module
 */

/** 服务端管理域稳定码（workbench_hr_* / workbench_media_* envelope）。 */
const SERVER_SYSMGMT_ERROR_CODE_VALUES = [
  'EMPLOYEE_NOT_FOUND', 'EMPLOYEE_ACCOUNT_CONFLICT', 'LLM_KEY_CONFLICT',
  'ROLE_NOT_FOUND', 'ROLE_CODE_CONFLICT', 'ROLE_IN_USE',
  'CONCURRENT_MODIFICATION', 'VALIDATION_ERROR',
  'INVALID_IDEMPOTENCY_KEY', 'IDEMPOTENCY_CONFLICT', 'IDEMPOTENCY_IN_PROGRESS', 'IDEMPOTENCY_OUTCOME_UNKNOWN',
  'CONFIRMATION_REQUIRED',
  'MEDIA_TASK_NOT_FOUND',
  'IM_BOT_QUOTA_BELOW_USED', 'IM_BOT_BINDING_NOT_FOUND',
  'INTERNAL_ERROR', 'TIMEOUT', 'NETWORK',
] as const
export const SERVER_SYSMGMT_ERROR_CODES = Object.freeze([...SERVER_SYSMGMT_ERROR_CODE_VALUES])

/** 本域（设备端）稳定码：路由层 + 调用缝拒绝。 */
const LOCAL_ERROR_CODE_VALUES = [
  'SYSMGMT_ROUTE_UNKNOWN_ACTION', 'SYSMGMT_ROUTE_INVALID_REQUEST', 'SYSMGMT_ROUTE_PAYLOAD_TOO_LARGE', 'SYSMGMT_ROUTE_REFUSED',
  'SYSMGMT_TOOL_UNAVAILABLE',
  'host_unreachable',
] as const
export const LOCAL_ERROR_CODES = Object.freeze([...LOCAL_ERROR_CODE_VALUES])
export const STABLE_ERROR_CODES = Object.freeze([...new Set([...SERVER_SYSMGMT_ERROR_CODES, ...LOCAL_ERROR_CODE_VALUES])])
export type StableErrorCode = typeof STABLE_ERROR_CODES[number]
export const SERVER_ERROR_CODES = SERVER_SYSMGMT_ERROR_CODES

export class SysmgmtError extends Error {
  readonly code: StableErrorCode
  declare readonly detail?: string
  constructor(code: StableErrorCode, message: string, detail?: string) {
    super(message); this.name = 'SysmgmtError'; this.code = code
    if (detail !== undefined) this.detail = detail
  }
}

export function serverCodeOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const payload = (error as { payload?: unknown }).payload
  if (typeof payload !== 'object' || payload === null) return undefined
  const nested = (payload as { error?: { code?: unknown } }).error
  const code = typeof nested === 'object' && nested !== null ? nested.code : (payload as { code?: unknown }).code
  return typeof code === 'string' && code !== '' ? code : undefined
}

export function safeCode(error: unknown): StableErrorCode {
  if (error instanceof SysmgmtError) return error.code
  if (error instanceof Error && error.name === 'WorkbenchMcpError') {
    const server = serverCodeOf(error)
    if (server !== undefined) return stableOr(server)
    const code = (error as Error & { code?: unknown }).code
    if (code === 'workbench_call_timeout') return 'TIMEOUT'
    if (code === 'workbench_network_error') return 'NETWORK'
    return 'INTERNAL_ERROR'
  }
  const server = serverCodeOf(error)
  if (server !== undefined) return stableOr(server)
  return 'INTERNAL_ERROR'
}

export function isStableCode(value: string): value is StableErrorCode {
  return (STABLE_ERROR_CODES as readonly string[]).includes(value)
}
export function stableOr(code: string, fallback: StableErrorCode = 'INTERNAL_ERROR'): StableErrorCode {
  return (STABLE_ERROR_CODES as readonly string[]).includes(code) ? code as StableErrorCode : fallback
}
