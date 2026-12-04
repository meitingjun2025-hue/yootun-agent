/**
 * 稳定错误模型（hr-comptime-ledger 实施单 §2.5 冻结的白名单口径）：路由响应
 * 只允许出现本表码值。服务端业务码为 Workbench envelope `error.code` 白名单
 * （实施单 §2.5 全表）；连接器传输失败收敛为 TIMEOUT / NETWORK，其余连接器码
 * 与未知原因收敛为 INTERNAL_ERROR——原始错误与传输细节不透传，日志与响应不得
 * 出现 Authorization、Cookie、本地路径、上游原文。
 * @module
 */

/** 服务端 HR 调休域稳定码（workbench_hr_* envelope；实施单 §2.5 全表冻结）。 */
const SERVER_HR_ERROR_CODE_VALUES = [
  'IMPORT_FILE_UNSUPPORTED',
  'PAYLOAD_TOO_LARGE',
  'IMPORT_EMPTY',
  'IMPORT_HEADER_MISSING',
  'IMPORT_PARSE_FAILED',
  'PREVIEW_NOT_FOUND',
  'PREVIEW_EXPIRED',
  'EMPLOYEE_NOT_FOUND',
  'BATCH_NOT_FOUND',
  'HOURS_PRECISION_INVALID',
  'INSUFFICIENT_BALANCE',
  'USAGE_NOT_FOUND',
  'USAGE_ALREADY_REVOKED',
  'CONCURRENT_MODIFICATION',
  'EXPORT_TOO_LARGE',
  'INVALID_IDEMPOTENCY_KEY',
  'IDEMPOTENCY_CONFLICT',
  'IDEMPOTENCY_IN_PROGRESS',
  'IDEMPOTENCY_OUTCOME_UNKNOWN',
  'CONFIRMATION_REQUIRED',
  // 服务端公共码（校验失败与内部错误；实施单 §2.5 尾注四码）。
  'VALIDATION_ERROR',
  'INTERNAL_ERROR',
  'TIMEOUT',
  'NETWORK',
] as const

export const SERVER_HR_ERROR_CODES = Object.freeze([...SERVER_HR_ERROR_CODE_VALUES])

/** 本域（设备端）稳定码：路由层 + 调用缝拒绝。 */
const LOCAL_ERROR_CODE_VALUES = [
  'HR_ROUTE_UNKNOWN_ACTION',
  'HR_ROUTE_INVALID_REQUEST',
  'HR_ROUTE_PAYLOAD_TOO_LARGE',
  'HR_ROUTE_REFUSED',
  'HR_TOOL_UNAVAILABLE',
  // Host action 传输收敛码（kit createHostAction 统一产出，client 半消费）。
  'host_unreachable',
] as const

export const LOCAL_ERROR_CODES = Object.freeze([...LOCAL_ERROR_CODE_VALUES])

/** 全部对外合法码值（路由 reason 的唯一合法取值）。 */
export const STABLE_ERROR_CODES = Object.freeze([
  ...new Set([...SERVER_HR_ERROR_CODES, ...LOCAL_ERROR_CODES]),
])

export type StableErrorCode = typeof STABLE_ERROR_CODES[number]

/** 服务端白名单码合集（envelope 投影用；本地收敛判断不用）。 */
export const SERVER_ERROR_CODES = SERVER_HR_ERROR_CODES

/** 带稳定码的错误（内部诊断用；对外只有 code 与可选 detail 说明文字）。 */
export class HrError extends Error {
  /** Stable code from {@link STABLE_ERROR_CODES}. */
  readonly code: StableErrorCode
  /**
   * 服务端面向用户的说明文字（实施单 §2.5 路径 A 的 envelope `message`，如缺失
   * 列名、可用余额）；由 route 层的 `safeMessage` 受控投影进错误响应 `detail`。
   * 仅在构造时传入非 `undefined` 才存在该属性（`declare` 声明：es2024 的类
   * 字段 define 语义会把普通声明定义为 `undefined` 值的键）；`message`（诊断
   * 文本）仍不外发。
   */
  declare readonly detail?: string

  /**
   * @param code - stable public code.
   * @param message - diagnostic text for logs (never returned to callers).
   * @param detail - server-provided user-facing text（仅 trim 后非空时传入）。
   */
  constructor(code: StableErrorCode, message: string, detail?: string) {
    super(message)
    this.name = 'HrError'
    this.code = code
    if (detail !== undefined) this.detail = detail
  }
}

/**
 * Extract the server's stable code from a Workbench business failure: the
 * payload's nested `error.code`（Tools contract shape）. Unknown codes map to
 * the safe fallback by {@link safeCode}.
 * @param error - a thrown WorkbenchMcpError-shaped failure.
 * @returns the stable code, or `undefined` when the failure carries none.
 */
export function serverCodeOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const payload = (error as { payload?: unknown }).payload
  if (typeof payload !== 'object' || payload === null) return undefined
  const nested = (payload as { error?: { code?: unknown } }).error
  const code = typeof nested === 'object' && nested !== null ? nested.code : (payload as { code?: unknown }).code
  return typeof code === 'string' && code !== '' ? code : undefined
}

/**
 * Normalize any thrown cause into a stable code（实施单 §2.5 白名单口径）：
 * {@link HrError} projects its code; Workbench business failures carry the
 * server's stable envelope in `payload`（连接器投影为 workbench_call_failed +
 * payload）——envelope code 白名单内原样投影、白名单外收敛 INTERNAL_ERROR；
 * connector transport failures converge to TIMEOUT（call timeout）与
 * NETWORK（network error），其余连接器码与未知原因收敛 INTERNAL_ERROR。
 * @param error - anything thrown.
 * @returns one of {@link STABLE_ERROR_CODES}.
 */
export function safeCode(error: unknown): StableErrorCode {
  if (error instanceof HrError) return error.code
  const name = error instanceof Error ? error.name : undefined
  if (name === 'WorkbenchMcpError') {
    const server = serverCodeOf(error)
    if (server !== undefined) return stableOr(server)
    const code = error instanceof Error ? (error as Error & { code?: unknown }).code : undefined
    if (code === 'workbench_call_timeout') return 'TIMEOUT'
    if (code === 'workbench_network_error') return 'NETWORK'
    return 'INTERNAL_ERROR'
  }
  const server = serverCodeOf(error)
  if (server !== undefined) return stableOr(server)
  return 'INTERNAL_ERROR'
}

/** Whether one reason string is a route-legal stable code. */
export function isStableCode(value: string): value is StableErrorCode {
  return (STABLE_ERROR_CODES as readonly string[]).includes(value)
}

/** 字符串码 → 稳定码（白名单成员直通，否则落 INTERNAL_ERROR）。 */
export function stableOr(code: string, fallback: StableErrorCode = 'INTERNAL_ERROR'): StableErrorCode {
  return (STABLE_ERROR_CODES as readonly string[]).includes(code) ? code as StableErrorCode : fallback
}
