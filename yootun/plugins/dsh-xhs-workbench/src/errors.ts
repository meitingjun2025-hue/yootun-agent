/**
 * 稳定错误模型（基线清单 §5 的白名单口径）：路由响应只允许出现本表码值。
 * 设备端本地码沿用旧插件 LOCAL_ERROR_CODES；任务链与看板码为 Workbench 服务端
 * envelope `error.code` 白名单（X4/X5 消费），传输/协议失败收敛为本域稳定码，
 * 原始错误不透传。
 * @module
 */

/** 服务端任务链稳定码（workbench_xhs_task_* / result_get envelope）。 */
const SERVER_TASK_ERROR_CODE_VALUES = [
  'TASK_NOT_FOUND',
  'TASK_STATE_CONFLICT',
  'RESULT_NOT_READY',
  'CONFIRMATION_REQUIRED',
  'VALIDATION_ERROR',
  'STEP_INPUT_TOO_LARGE',
  'ASSET_NOT_FOUND',
  'PROVIDER_ERROR',
  'IDEMPOTENCY_CONFLICT',
  'IDEMPOTENCY_IN_PROGRESS',
  'IDEMPOTENCY_OUTCOME_UNKNOWN',
] as const

export const SERVER_TASK_ERROR_CODES = Object.freeze([...SERVER_TASK_ERROR_CODE_VALUES])

/** 服务端爆款看板稳定码（workbench_xhs_hotboard_* envelope）。 */
const SERVER_HOTBOARD_ERROR_CODE_VALUES = [
  'XHS_HOTBOARD_INVALID_ARGUMENT',
  'XHS_HOTBOARD_NOT_FOUND',
  'XHS_HOTBOARD_ACTIVE_RUN_EXISTS',
  'XHS_HOTBOARD_BUDGET_EXHAUSTED',
  'XHS_HOTBOARD_KEYWORD_EMPTY',
  'XHS_HOTBOARD_KEYWORD_CONFLICT',
  'XHS_HOTBOARD_EVIDENCE_INSUFFICIENT',
  'XHS_HOTBOARD_LABEL_CONFLICT',
  'XHS_HOTBOARD_AI_SCHEMA_INVALID',
  'XHS_HOTBOARD_PROVIDER_FAILED',
  'XHS_HOTBOARD_SETTING_TOML_MANAGED',
  'XHS_HOTBOARD_INTERNAL_ERROR',
] as const

export const SERVER_HOTBOARD_ERROR_CODES = Object.freeze([...SERVER_HOTBOARD_ERROR_CODE_VALUES])

/** 服务端公共码（确认/校验/幂等，两组 envelope 共用）。 */
const SERVER_COMMON_ERROR_CODE_VALUES = [
  'CONFIRMATION_REQUIRED',
  'VALIDATION_ERROR',
  'IDEMPOTENCY_CONFLICT',
  'IDEMPOTENCY_IN_PROGRESS',
  'IDEMPOTENCY_OUTCOME_UNKNOWN',
] as const

export const SERVER_COMMON_ERROR_CODES = Object.freeze([...SERVER_COMMON_ERROR_CODE_VALUES])

/**
 * 服务端采集入库稳定码（workbench_xhs_account_save / session_status_report /
 * collect_* envelope；1130 实施单 §2.7，与抖音同名码同值）。默认只并入
 * SERVER_ERROR_CODES（safeCode 的服务端投影白名单）：编排内消化为 result.reason，
 * 不进路由顶层 reason 槽。例外：ACCOUNT_NOT_FOUND / ACCOUNT_DELETED /
 * WORK_NOT_FOUND 因账号作品读路径（works.list / work.get / work.trend）直达
 * 路由 reason 槽，同时进 STABLE_ERROR_CODES（见 LOCAL_ERROR_CODE_VALUES 尾注）
 * 并配 `reason.*` 页面文案。账号总览读路径（overview.accounts / fans.profile.get）
 * 同为直达 reason 槽的读路径：窗口与排序的确定性拒绝码 INVALID_TIME_WINDOW /
 * INVALID_SORT 同口径收录。
 */
const SERVER_COLLECT_ERROR_CODE_VALUES = [
  'INVALID_IDEMPOTENCY_KEY',
  'ACCOUNT_NOT_FOUND',
  'ACCOUNT_DELETED',
  // 账号删除（workbench_xhs_account_remove envelope；与抖音/视频号同名码同值）。
  'RUN_STILL_ACTIVE',
  'DELETE_CLEANUP_FAILED',
  'LOCAL_CLEARED_REQUIRED',
  'WORK_NOT_FOUND',
  'INVALID_TIME_WINDOW',
  'INVALID_SORT',
  'SESSION_SEQ_REGRESSED',
  'RUN_NOT_FOUND',
  'RUN_NOT_RUNNING',
  'RUN_ACCOUNT_MISMATCH',
  'RUN_LIST_META_REQUIRED',
  'RUN_COUNT_MISMATCH',
  'RUN_ALREADY_FINISHED',
  'HEARTBEAT_SEQ_REGRESSED',
  'PUBLISH_SINCE_MISMATCH',
  'DAILY_DAY_IN_FUTURE',
  'PAYLOAD_TOO_LARGE',
] as const

export const SERVER_COLLECT_ERROR_CODES = Object.freeze([...SERVER_COLLECT_ERROR_CODE_VALUES])

/**
 * 服务端 AI 报表稳定码（workbench_xhs_report_* envelope；xhs-report-client
 * 实施单 §2.3，与抖音 13 码同集）。默认只并入 SERVER_ERROR_CODES（safeCode
 * 的服务端投影白名单），例外见 LOCAL_ERROR_CODE_VALUES 尾注。
 */
const SERVER_REPORT_ERROR_CODE_VALUES = [
  'REPORT_NOT_FOUND',
  'REPORT_DISABLED',
  'REPORT_INSUFFICIENT_DATA',
  'REPORT_MODEL_FAILED',
  'REPORT_SCHEMA_INVALID',
  'REPORT_TIMEOUT',
  'REPORT_TRUNCATED',
  'REPORT_INPUT_TOO_LARGE',
  'REPORT_PAYLOAD_TOO_LARGE',
  'REPORT_ENQUEUE_FAILED',
  'REPORT_MODEL_CONFIG_MISSING',
  'REPORT_LEASE_EXPIRED',
  'REPORT_PROMPT_INVALID',
] as const

export const SERVER_REPORT_ERROR_CODES = Object.freeze([...SERVER_REPORT_ERROR_CODE_VALUES])

/** 本域（设备端）稳定码（沿用旧插件白名单 + 路由层新增）。 */
const LOCAL_ERROR_CODE_VALUES = [
  'GOOGLE_CHROME_MISSING',
  'PLAYWRIGHT_DRIVER_MISSING',
  'SESSION_EXPIRED',
  'LOGIN_TIMEOUT',
  'CAPTCHA_DETECTED',
  'COLLECT_FAILED',
  'PROFILE_BUSY',
  'PUBLISH_FAILED',
  'IDEMPOTENCY_KEY_REQUIRED',
  'PROBE_FAILED',
  'LOGIN_FAILED',
  'XHS_ROUTE_UNKNOWN_ACTION',
  'XHS_ROUTE_INVALID_REQUEST',
  'XHS_ROUTE_PAYLOAD_TOO_LARGE',
  'XHS_ROUTE_REFUSED',
  // 2026-11-26 连接器鉴权投影与 Host action 传输收敛码（分册 08 §5.2）。
  'UNAUTHORIZED',
  'host_unreachable',
  'login_aborted',
  // 采集取消终态（collect.cancel；run.status='cancelled' 的固定 error 码）。
  'collect_cancelled',
  'plugin_disposing',
  // Chrome 启动超预算（host-lifecycle-budget；launchWithTimeout，safeCode 按类名映射）。
  'browser_launch_timeout',
  'xhs_operation_request_failed',
  // 旧 session.js 探测/会话判定的小写原因码（ProbeResult.reason 可携带，client 半据此映射提示）。
  'storage_state_missing',
  'login_page_detected',
  'user_info_unavailable',
  'session_error',
  // 旧路由的确定性校验小写 reason（handlers 直返，client 半据此映射提示）。
  'account_id_required',
  'collect_id_required',
  'work_id_required',
  'idempotency_key_required',
  'confirmation_required',
  'invalid_media_type',
  'image_urls_required',
  'video_url_required',
  'task_id_required',
  // 任务读/写响应的目标校验拒绝码（投影 taskId 缺失或与请求目标不一致）。
  'task_target_mismatch',
  'versions_unavailable',
  'create_failed_no_task',
  'invalid_target',
  'publish_id_required',
  // 1130 采集入库（实施单 §2.7）：runs.json 语义损坏与采集编排链稳定码。
  'XHS_SESSION_EXPIRED',
  'XHS_CAPTCHA_DETECTED',
  'XHS_COLLECT_FAILED',
  'XHS_RUN_STATE_CORRUPT',
  'XHS_TOOL_UNAVAILABLE',
  'XHS_LIST_META_FAILED',
  'XHS_INGEST_ABORTED',
  // 账号作品读路径（xhs-work-list §2.9）与账号总览读路径（xhs-accounts-overview
  // §2.9）的路由可达服务端码：works.list / work.get / work.trend / overview.accounts
  // / fans.profile.get 直接面向页面消费，账号缺失、作品缺失与窗口/排序的确定性
  // 拒绝必须以稳定码到达路由 reason 槽（其余 SERVER_COLLECT 码在编排内消化，
  // 仍不进本白名单）。
  'ACCOUNT_NOT_FOUND',
  'ACCOUNT_DELETED',
  'WORK_NOT_FOUND',
  'INVALID_TIME_WINDOW',
  'INVALID_SORT',
  // 账号删除路径（account.removeRemote）的路由可达服务端码：本机已清前置复查
  // 直返 LOCAL_CLEARED_REQUIRED；远端失败经 safeCode 投影 RUN_STILL_ACTIVE /
  // DELETE_CLEANUP_FAILED——三码直达路由 reason 槽供页面两步删除提示（其余
  // SERVER_COLLECT 码在编排内消化，仍不进本白名单），文案见 reason.* 词典。
  'RUN_STILL_ACTIVE',
  'DELETE_CLEANUP_FAILED',
  'LOCAL_CLEARED_REQUIRED',
  // AI 报表三 action（xhs-report-client §2.3）的路由可达服务端码：report.list /
  // get / regenerate 直接面向报表页消费，13 个 REPORT_* 码经信封与抛错两路原样
  // 投影到路由 reason 槽，是 SERVER 分段「不进 STABLE」口径的显式例外（与上面
  // 五码同款）；INVALID_IDEMPOTENCY_KEY 基线已在 SERVER_COLLECT 段（safeCode 的
  // 服务端投影白名单），进本白名单是为 report.regenerate 幂等键模板的路由拒绝
  // 可达——模板不匹配在此层拒绝，与抖音同名 action 同口径。
  'REPORT_NOT_FOUND',
  'REPORT_DISABLED',
  'REPORT_INSUFFICIENT_DATA',
  'REPORT_MODEL_FAILED',
  'REPORT_SCHEMA_INVALID',
  'REPORT_TIMEOUT',
  'REPORT_TRUNCATED',
  'REPORT_INPUT_TOO_LARGE',
  'REPORT_PAYLOAD_TOO_LARGE',
  'REPORT_ENQUEUE_FAILED',
  'REPORT_MODEL_CONFIG_MISSING',
  'REPORT_LEASE_EXPIRED',
  'REPORT_PROMPT_INVALID',
  'INVALID_IDEMPOTENCY_KEY',
  // 1130 批量采集（xhs-collect-all 实施单 §2.3）：入口互斥、候选空批、采集
  // 前置（collectAll 条目 reason）与批内熔断（collectAll 条目 reason）。
  'collect_busy',
  'no_eligible_account',
  'session_required',
  'risk_paused',
] as const

export const LOCAL_ERROR_CODES = Object.freeze([...LOCAL_ERROR_CODE_VALUES])

/** 全部对外合法码值（路由 reason 的唯一合法取值）。 */
export const STABLE_ERROR_CODES = Object.freeze([
  ...new Set([...SERVER_TASK_ERROR_CODES, ...SERVER_HOTBOARD_ERROR_CODES, ...SERVER_COMMON_ERROR_CODES, ...LOCAL_ERROR_CODES]),
])

export type StableErrorCode = typeof STABLE_ERROR_CODES[number]

/** 服务端白名单码合集（envelope 投影用；本地收敛判断不用）。 */
export const SERVER_ERROR_CODES = Object.freeze([...new Set([...SERVER_TASK_ERROR_CODES, ...SERVER_HOTBOARD_ERROR_CODES, ...SERVER_COMMON_ERROR_CODES, ...SERVER_COLLECT_ERROR_CODES, ...SERVER_REPORT_ERROR_CODES])])

/** 带稳定码的错误（内部诊断用；只有 code 对外）。 */
export class XhsError extends Error {
  /** Stable code from {@link STABLE_ERROR_CODES}. */
  readonly code: StableErrorCode

  /**
   * @param code - stable public code.
   * @param message - diagnostic text for logs (never returned to callers).
   */
  constructor(code: StableErrorCode, message: string) {
    super(message)
    this.name = 'XhsError'
    this.code = code
  }
}

/**
 * Extract the server's stable code from a Workbench business failure: the
 * payload's nested `error.code` (Tools contract shape). Unknown codes map to
 * the safe fallback.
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
 * Normalize any thrown cause into a stable code (旧 index.js 顶层 catch 口径)：
 * errors carrying a whitelisted `code`（CollectError / 本地失败）project it;
 * Chrome/driver missing project by class name; connector transport failures
 * project by their stable code（2026-11-26 起 `workbench_unauthorized` 显式投影
 * `UNAUTHORIZED`、`workbench_server_error` 投影兜底码，分册 08 §5.2）; Workbench
 * business failures project their server code (when whitelisted); everything
 * else collapses to the legacy tool-call fallback `xhs_operation_request_failed`.
 * @param error - anything thrown.
 * @returns one of {@link STABLE_ERROR_CODES}.
 */
export function safeCode(error: unknown): StableErrorCode {
  if (error instanceof XhsError) return error.code
  const name = error instanceof Error ? error.name : undefined
  if (name === 'ChromeMissingError') return 'GOOGLE_CHROME_MISSING'
  if (name === 'DriverMissingError') return 'PLAYWRIGHT_DRIVER_MISSING'
  if (name === 'BrowserLaunchTimeoutError') return 'browser_launch_timeout'
  const direct = error instanceof Error ? (error as Error & { code?: unknown }).code : undefined
  if (direct === 'workbench_unauthorized') return 'UNAUTHORIZED'
  if (direct === 'workbench_server_error') return 'xhs_operation_request_failed'
  if (typeof direct === 'string' && (STABLE_ERROR_CODES as readonly string[]).includes(direct)) return direct as StableErrorCode
  const server = serverCodeOf(error)
  if (server !== undefined && (SERVER_ERROR_CODES as readonly string[]).includes(server)) return server as StableErrorCode
  return 'xhs_operation_request_failed'
}
