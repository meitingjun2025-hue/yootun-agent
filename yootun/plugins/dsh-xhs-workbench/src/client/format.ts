/**
 * 页面展示格式化与稳定 reason → 文案映射。reason 只显示稳定码文案：已知码出
 * 可行动文案并附原码，未知码走通用失败文案并附原码（不透传内部信息）。
 * REASON_KEYS 对 Host STABLE_ERROR_CODES 全集类型穷尽（含 not_found 在内的
 * 上传/路由/任务/看板稳定码）：新增稳定码而词典缺 `reason.<CODE>` 文案时本包
 * `build` 编译报错。
 * @module
 */
import type { StableErrorCode } from '../errors.ts'
import type { RouteRefusalReason } from '@yootun/dsh-workbench-host-kit'
import { zh, type XhsLocaleKey } from './locales.ts'

/** 页面翻译函数（词典键集见 locales.ts）。 */
export type Translate = (key: XhsLocaleKey, values?: Record<string, string | number>) => string

/**
 * 稳定 reason → 文案键：逐码 `reason.<CODE>` 词典键（全集穷尽，`satisfies`
 * 缺键即编译报错）。
 */
const REASON_KEYS: Readonly<Record<StableErrorCode, XhsLocaleKey>> = {
  'TASK_NOT_FOUND': 'reason.TASK_NOT_FOUND',
  'TASK_STATE_CONFLICT': 'reason.TASK_STATE_CONFLICT',
  'RESULT_NOT_READY': 'reason.RESULT_NOT_READY',
  'CONFIRMATION_REQUIRED': 'reason.CONFIRMATION_REQUIRED',
  'VALIDATION_ERROR': 'reason.VALIDATION_ERROR',
  'STEP_INPUT_TOO_LARGE': 'reason.STEP_INPUT_TOO_LARGE',
  'ASSET_NOT_FOUND': 'reason.ASSET_NOT_FOUND',
  'PROVIDER_ERROR': 'reason.PROVIDER_ERROR',
  'IDEMPOTENCY_CONFLICT': 'reason.IDEMPOTENCY_CONFLICT',
  'IDEMPOTENCY_IN_PROGRESS': 'reason.IDEMPOTENCY_IN_PROGRESS',
  'IDEMPOTENCY_OUTCOME_UNKNOWN': 'reason.IDEMPOTENCY_OUTCOME_UNKNOWN',
  'XHS_HOTBOARD_INVALID_ARGUMENT': 'reason.XHS_HOTBOARD_INVALID_ARGUMENT',
  'XHS_HOTBOARD_NOT_FOUND': 'reason.XHS_HOTBOARD_NOT_FOUND',
  'XHS_HOTBOARD_ACTIVE_RUN_EXISTS': 'reason.XHS_HOTBOARD_ACTIVE_RUN_EXISTS',
  'XHS_HOTBOARD_BUDGET_EXHAUSTED': 'reason.XHS_HOTBOARD_BUDGET_EXHAUSTED',
  'XHS_HOTBOARD_KEYWORD_EMPTY': 'reason.XHS_HOTBOARD_KEYWORD_EMPTY',
  'XHS_HOTBOARD_KEYWORD_CONFLICT': 'reason.XHS_HOTBOARD_KEYWORD_CONFLICT',
  'XHS_HOTBOARD_EVIDENCE_INSUFFICIENT': 'reason.XHS_HOTBOARD_EVIDENCE_INSUFFICIENT',
  'XHS_HOTBOARD_LABEL_CONFLICT': 'reason.XHS_HOTBOARD_LABEL_CONFLICT',
  'XHS_HOTBOARD_AI_SCHEMA_INVALID': 'reason.XHS_HOTBOARD_AI_SCHEMA_INVALID',
  'XHS_HOTBOARD_PROVIDER_FAILED': 'reason.XHS_HOTBOARD_PROVIDER_FAILED',
  'XHS_HOTBOARD_SETTING_TOML_MANAGED': 'reason.XHS_HOTBOARD_SETTING_TOML_MANAGED',
  'XHS_HOTBOARD_INTERNAL_ERROR': 'reason.XHS_HOTBOARD_INTERNAL_ERROR',
  'GOOGLE_CHROME_MISSING': 'reason.GOOGLE_CHROME_MISSING',
  'PLAYWRIGHT_DRIVER_MISSING': 'reason.PLAYWRIGHT_DRIVER_MISSING',
  'browser_launch_timeout': 'reason.browser_launch_timeout',
  'SESSION_EXPIRED': 'reason.SESSION_EXPIRED',
  'LOGIN_TIMEOUT': 'reason.LOGIN_TIMEOUT',
  'CAPTCHA_DETECTED': 'reason.CAPTCHA_DETECTED',
  'COLLECT_FAILED': 'reason.COLLECT_FAILED',
  'PROFILE_BUSY': 'reason.PROFILE_BUSY',
  'PUBLISH_FAILED': 'reason.PUBLISH_FAILED',
  'IDEMPOTENCY_KEY_REQUIRED': 'reason.IDEMPOTENCY_KEY_REQUIRED',
  'PROBE_FAILED': 'reason.PROBE_FAILED',
  'LOGIN_FAILED': 'reason.LOGIN_FAILED',
  'XHS_ROUTE_UNKNOWN_ACTION': 'reason.XHS_ROUTE_UNKNOWN_ACTION',
  'XHS_ROUTE_INVALID_REQUEST': 'reason.XHS_ROUTE_INVALID_REQUEST',
  'XHS_ROUTE_PAYLOAD_TOO_LARGE': 'reason.XHS_ROUTE_PAYLOAD_TOO_LARGE',
  'XHS_ROUTE_REFUSED': 'reason.XHS_ROUTE_REFUSED',
  'UNAUTHORIZED': 'reason.UNAUTHORIZED',
  'host_unreachable': 'reason.host_unreachable',
  'login_aborted': 'reason.login_aborted',
  'collect_cancelled': 'reason.collect_cancelled',
  'plugin_disposing': 'reason.plugin_disposing',
  'xhs_operation_request_failed': 'reason.xhs_operation_request_failed',
  'storage_state_missing': 'reason.storage_state_missing',
  'login_page_detected': 'reason.login_page_detected',
  'user_info_unavailable': 'reason.user_info_unavailable',
  'session_error': 'reason.session_error',
  'account_id_required': 'reason.account_id_required',
  'collect_id_required': 'reason.collect_id_required',
  'idempotency_key_required': 'reason.idempotency_key_required',
  'confirmation_required': 'reason.confirmation_required',
  'invalid_media_type': 'reason.invalid_media_type',
  'image_urls_required': 'reason.image_urls_required',
  'video_url_required': 'reason.video_url_required',
  'task_id_required': 'reason.task_id_required',
  'task_target_mismatch': 'reason.task_target_mismatch',
  'versions_unavailable': 'reason.versions_unavailable',
  'create_failed_no_task': 'reason.create_failed_no_task',
  'invalid_target': 'reason.invalid_target',
  'publish_id_required': 'reason.publish_id_required',
  'XHS_SESSION_EXPIRED': 'reason.XHS_SESSION_EXPIRED',
  'XHS_CAPTCHA_DETECTED': 'reason.XHS_CAPTCHA_DETECTED',
  'XHS_COLLECT_FAILED': 'reason.XHS_COLLECT_FAILED',
  'XHS_RUN_STATE_CORRUPT': 'reason.XHS_RUN_STATE_CORRUPT',
  'XHS_TOOL_UNAVAILABLE': 'reason.XHS_TOOL_UNAVAILABLE',
  'XHS_LIST_META_FAILED': 'reason.XHS_LIST_META_FAILED',
  'XHS_INGEST_ABORTED': 'reason.XHS_INGEST_ABORTED',
  'WORK_NOT_FOUND': 'reason.WORK_NOT_FOUND',
  'ACCOUNT_NOT_FOUND': 'reason.ACCOUNT_NOT_FOUND',
  'ACCOUNT_DELETED': 'reason.ACCOUNT_DELETED',
  // 账号删除路径（account.removeRemote）的三码（与 SERVER_COLLECT 段同组）。
  'RUN_STILL_ACTIVE': 'reason.RUN_STILL_ACTIVE',
  'DELETE_CLEANUP_FAILED': 'reason.DELETE_CLEANUP_FAILED',
  'LOCAL_CLEARED_REQUIRED': 'reason.LOCAL_CLEARED_REQUIRED',
  'INVALID_TIME_WINDOW': 'reason.INVALID_TIME_WINDOW',
  'INVALID_SORT': 'reason.INVALID_SORT',
  'work_id_required': 'reason.work_id_required',
  // AI 报表 13 码（xhs-report-client §2.3）：文案经 report.error.* 词典（展开自
  // 共享包，reportErrorText 优先解析），REASON_KEYS 只做全集穷尽约束；INVALID_
  // IDEMPOTENCY_KEY 是 report.regenerate 幂等键的路由拒绝码。
  'REPORT_NOT_FOUND': 'report.error.REPORT_NOT_FOUND',
  'REPORT_DISABLED': 'report.error.REPORT_DISABLED',
  'REPORT_INSUFFICIENT_DATA': 'report.error.REPORT_INSUFFICIENT_DATA',
  'REPORT_MODEL_FAILED': 'report.error.REPORT_MODEL_FAILED',
  'REPORT_SCHEMA_INVALID': 'report.error.REPORT_SCHEMA_INVALID',
  'REPORT_TIMEOUT': 'report.error.REPORT_TIMEOUT',
  'REPORT_TRUNCATED': 'report.error.REPORT_TRUNCATED',
  'REPORT_INPUT_TOO_LARGE': 'report.error.REPORT_INPUT_TOO_LARGE',
  'REPORT_PAYLOAD_TOO_LARGE': 'report.error.REPORT_PAYLOAD_TOO_LARGE',
  'REPORT_ENQUEUE_FAILED': 'report.error.REPORT_ENQUEUE_FAILED',
  'REPORT_MODEL_CONFIG_MISSING': 'report.error.REPORT_MODEL_CONFIG_MISSING',
  'REPORT_LEASE_EXPIRED': 'report.error.REPORT_LEASE_EXPIRED',
  'REPORT_PROMPT_INVALID': 'report.error.REPORT_PROMPT_INVALID',
  'INVALID_IDEMPOTENCY_KEY': 'reason.INVALID_IDEMPOTENCY_KEY',
  'collect_busy': 'reason.collect_busy',
  'no_eligible_account': 'reason.no_eligible_account',
  'session_required': 'reason.session_required',
  'risk_paused': 'reason.risk_paused',
} satisfies Readonly<Record<StableErrorCode, XhsLocaleKey>>

/** 路由层拒绝 reason → 文案键（kit 路由字面量，不进稳定码白名单；对 ROUTE_REFUSAL_REASONS 类型穷尽的显式分支）。 */
const ROUTE_REASON_KEYS: Readonly<Record<RouteRefusalReason, XhsLocaleKey>> = {
  forbidden: 'reason.forbidden',
  unknown_action: 'reason.unknown_action',
  method_not_allowed: 'reason.method_not_allowed',
}

/**
 * 稳定 reason → 单行文案；已知码给可行动文案并保留原码，未知码给通用文案并保留
 * 原码。上传 machine 的 not_found/done 等状态不经本函数（machine 已归一为
 * `uploadFailed` 文案键）。
 * @param reason - Host 响应中的稳定 reason。
 * @param t - 页面翻译函数。
 * @returns 展示文案。
 */
export function reasonText(reason: string, t: Translate): string {
  const key = (Object.hasOwn(REASON_KEYS, reason) ? REASON_KEYS[reason as StableErrorCode] : undefined)
    ?? (Object.hasOwn(ROUTE_REASON_KEYS, reason) ? ROUTE_REASON_KEYS[reason as RouteRefusalReason] : undefined)
  if (key !== undefined) return `${t(key)}（${reason}）`
  return t('error.unknownWithCode', { code: reason })
}

/**
 * 报表域错误码 → 文案（xhs-report-client §2.4；照抖音 domainErrorText 的解析
 * 顺序）：缺码回退 `report.error.default`；词典已有 `report.error.<code>`（展开
 * 自共享包，13 个报表码与 4 个通用码）优先；其余走统一映射 {@linkcode REASON_KEYS}
 * / 路由拒绝表；未登记码回退通用文案并附原码。
 * @param code - 稳定错误码。
 * @param t - 页面翻译函数。
 * @returns 展示文案。
 */
export function reportErrorText(code: string | null, t: Translate): string {
  if (code === null || code === '') return t('report.error.default')
  const domainKey = `report.error.${code}`
  if (Object.hasOwn(zh, domainKey)) return t(domainKey as XhsLocaleKey)
  return reasonText(code, t)
}

/** 工作流步骤标识 → 文案键（未登记步骤回退服务端原文；旧 STEP_LABEL_KEYS 同表）。 */
const STEP_LABEL_KEYS: Readonly<Record<string, XhsLocaleKey>> = {
  ingest: 'step.ingest',
  probe: 'step.probe',
  asr: 'step.asr',
  correct_transcript: 'step.correct_transcript',
  frames: 'step.frames',
  vision: 'step.vision',
  images_vision: 'step.images_vision',
  fact_card: 'step.fact_card',
  style_portrait: 'step.style_portrait',
  copywriting: 'step.copywriting',
  quality: 'step.quality',
  finalize: 'step.finalize',
}

/**
 * 服务端步骤标识 → 本地化步骤名。
 * @param step - 服务端步骤标识。
 * @param t - 页面翻译函数。
 * @returns 展示步骤名。
 */
export function stepLabel(step: string, t: Translate): string {
  const key = STEP_LABEL_KEYS[step]
  return key !== undefined ? t(key) : step
}

/** 失败原因受控短语 → 引导文案键（旧 FAILURE_HINT_RULES 同表，未登记返回空）。 */
const FAILURE_HINT_RULES: ReadonlyArray<{ code: string; message: string; key: XhsLocaleKey }> = [
  { code: 'copywriting_failed', message: 'no fact or reference basis for copywriting', key: 'failure.hintNoFactNoReference' },
]

/**
 * 失败原因受控短语 → 可操作引导文案；未登记组合返回空（界面只显示通用失败文案）。
 * @param errorCode - 服务端受控错误码。
 * @param errorMessage - 服务端受控原因短语。
 * @param t - 页面翻译函数。
 * @returns 引导文案，或空串。
 */
export function failureHint(errorCode: string, errorMessage: string, t: Translate): string {
  if (errorCode === '') return ''
  for (const rule of FAILURE_HINT_RULES) {
    if (rule.code === errorCode && rule.message === errorMessage) return t(rule.key)
  }
  return ''
}

/** quality issues（软性问题码）→ 文案键（旧 ISSUE_TEXT_KEYS 同表，未登记跳过不猜）。 */
const ISSUE_TEXT_KEYS: Readonly<Record<string, XhsLocaleKey>> = {
  'field_missing:coverCopy': 'issue.field_missing:coverCopy',
  'field_missing:leadGuide': 'issue.field_missing:leadGuide',
  similarity_high: 'issue.similarity_high',
  lead_guide_overpromise: 'issue.lead_guide_overpromise',
}

/**
 * 结果版本软性问题码 → 文案键列表。
 * @param issues - 服务端问题码数组。
 * @returns 已登记问题码的文案键（未登记码跳过，不猜语义）。
 */
export function issueKeys(issues: unknown): XhsLocaleKey[] {
  if (!Array.isArray(issues)) return []
  return issues
    .map(issue => typeof issue === 'string' ? ISSUE_TEXT_KEYS[issue] : undefined)
    .filter((key): key is XhsLocaleKey => key !== undefined)
}

/**
 * machine 错误键 → 文案键（createFailed/pollFailed 等 UI 级错误，非 Host 稳定
 * 码）：createInProgress/Unknown/Conflict 直取既有 reason.* 词条（幂等三态的
 * 可行动文案与稳定码词典同源），createPending 是提交结果待核对的 machine 级文案。
 * @param error - machine 错误键。
 * @param t - 页面翻译函数。
 * @returns 展示文案；未知键返回空串。
 */
export function machineErrorText(error: string, t: Translate): string {
  const keys: Readonly<Record<string, XhsLocaleKey>> = {
    pollFailed: 'error.machine.pollFailed',
    resultFailed: 'error.machine.resultFailed',
    createFailed: 'error.machine.createFailed',
    createPending: 'error.machine.createPending',
    createInProgress: 'reason.IDEMPOTENCY_IN_PROGRESS',
    createUnknown: 'reason.IDEMPOTENCY_OUTCOME_UNKNOWN',
    createConflict: 'reason.IDEMPOTENCY_CONFLICT',
    failed: 'error.task.stateFailed',
    cancelled: 'error.task.stateCancelled',
    cancelFailed: 'error.machine.cancelFailed',
  }
  const key = keys[error]
  return key !== undefined ? t(key) : ''
}

/** 稳定码 → reason.* 词典键的覆盖集合（测试与诊断用）。 */
export const COVERED_REASON_KEYS = REASON_KEYS

/**
 * 字节量展示（旧 formatBytes 同口径）：0/非法为空串，B/KB/MB 两级换算。
 * @param value - 字节数。
 * @returns 展示文本。
 */
export function formatBytes(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return ''
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
  return `${(value / 1024 / 1024).toFixed(1)} MB`
}

/**
 * 小红书正文纯文本化（「复制全文」用；旧 toXhsPlainText 同规则）：剥离双星粗体/
 * 双下划线斜体/行首井号标题/行首短横列表（→ 「· 」）与正文尾部纯文本话题串。
 * @param body - markdown 正文。
 * @returns 纯文本正文。
 */
export function toXhsPlainText(body: string): string {
  let text = String(body ?? '').replace(/\r\n/g, '\n')
  text = text.replace(/\*\*([^*]*)\*\*/g, '$1').replace(/__([^_]*)__/g, '$1')
  text = text.replace(/^#{1,6}\s+/gm, '')
  text = text.replace(/^[-*]\s+/gm, '· ')
  text = text.replace(/^\s*#\S+(?:\s+#\S+)*\s*$/gm, '')
  text = text.replace(/\n{3,}/g, '\n\n')
  return text.trim()
}

/**
 * 复制全文文本化：标题 + 正文 + 标签（#前缀），空段跳过（旧 composeFullText 同规则）。
 * @param edited - 当前编辑态。
 * @returns 剪贴板文本。
 */
export function composeFullText(edited: { title: string; body: string; tags: string[] }): string {
  const tags = edited.tags.map(tag => `#${tag}`).join(' ')
  return [edited.title, edited.body, tags].map(part => String(part ?? '').trim()).filter(Boolean).join('\n\n')
}

/** locale 服务的语言 id → 工作台标签（zh 开头归中文，其余归英文）。 */
export function localeTagOf(activeLocaleId: string): 'zh' | 'en' {
  return activeLocaleId.startsWith('zh') ? 'zh' : 'en'
}

// ---- 账号作品页展示格式化（xhs-work-list §2.6；与抖音 format.ts 同构）----

/** 展示占位符（缺失不伪装成 0）。 */
export const EMPTY = '—'

/** locale compact 格式化缓存（zh 万/亿、en K/M）。 */
const COMPACT_FORMATS = new Map<string, Intl.NumberFormat>()

/**
 * 计数展示：缺失为「—」；≥1 万用 locale compact 单位（zh 万/亿），以下千分位直排。
 * @param value - 计数或 null。
 * @param localeTag - 展示 locale（'zh' | 'en'）。
 * @returns 展示计数。
 */
export function formatCount(value: number | null, localeTag: string = 'zh'): string {
  if (value === null || !Number.isFinite(value)) return EMPTY
  if (Math.abs(value) >= 10000) {
    let formatter = COMPACT_FORMATS.get(localeTag)
    if (formatter === undefined) {
      formatter = new Intl.NumberFormat(localeTag, { notation: 'compact', maximumFractionDigits: 1 })
      COMPACT_FORMATS.set(localeTag, formatter)
    }
    return formatter.format(value)
  }
  return value.toLocaleString('en-US')
}

/**
 * 百分比展示：0..100 clamp 后两位小数；缺失为「—」（不把缺失伪装成 0%）。
 * @param value - 百分比数值或 null。
 * @returns 展示百分比。
 */
export function formatPercent(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return EMPTY
  const bounded = Math.max(0, Math.min(100, value))
  return `${Math.round(bounded * 100) / 100}%`
}

/**
 * ISO 时间 → 上海时区 `YYYY-MM-DD HH:mm`（固定 UTC+8，不依赖宿主时区）；
 * 非法/缺失返回「—」。
 * @param value - ISO 8601 时间或 null。
 * @returns 展示时间。
 */
export function formatDateTime(value: string | null): string {
  if (typeof value !== 'string' || value.trim() === '') return EMPTY
  const ms = Date.parse(value.trim())
  if (!Number.isFinite(ms)) return EMPTY
  const shifted = new Date(ms + 8 * 3_600_000)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())} ${pad(shifted.getUTCHours())}:${pad(shifted.getUTCMinutes())}`
}

/**
 * 秒数值展示：两位小数 + 单位；缺失为「—」。
 * @param value - 秒数或 null。
 * @param t - 页面翻译函数（单位文案）。
 * @returns 展示时长。
 */
export function formatSeconds(value: number | null, t: Translate): string {
  if (value === null || !Number.isFinite(value)) return EMPTY
  return `${Math.round(value * 100) / 100}${t('unit.seconds')}`
}

/** 增量的方向语义（涨跌色只做辅助，文本符号同时表达方向）。 */
export type DeltaTone = 'up' | 'down' | 'flat'

/**
 * 增量展示（净增粉等可负指标）：正数 + 前缀、负数 − 前缀，0 与缺失为「—」；
 * 文本与方向由调用方按 tone 上色。
 * @param value - 增量数值或 null。
 * @param localeTag - 展示 locale。
 * @returns 文本与方向。
 */
export function formatDelta(value: number | null, localeTag: string): { text: string; tone: DeltaTone } {
  if (value === null || !Number.isFinite(value) || value === 0) return { text: EMPTY, tone: 'flat' }
  return value > 0
    ? { text: `+${formatCount(value, localeTag)}`, tone: 'up' }
    : { text: `-${formatCount(Math.abs(value), localeTag)}`, tone: 'down' }
}

// ---- 作品表排序（三态状态机；排序由服务端执行，默认态即发布时间降序）----

/** 可排序列（与服务端 work_list sort 枚举一致：发布时间 + 9 个数值列）。 */
export type WorkSortKey =
  | 'publish_time'
  | 'imp_count'
  | 'view_count'
  | 'like_count'
  | 'collect_count'
  | 'comment_count'
  | 'share_count'
  | 'fans_gain_count'
  | 'avg_view_time_s'
  | 'cover_click_rate_pct'

/** 排序态：default 即服务端默认（发布时间降序，key=null）。 */
export interface WorkSortState {
  key: WorkSortKey | null
  direction: 'default' | 'desc' | 'asc'
}

/** 默认排序态（发布时间降序）。 */
export const DEFAULT_WORK_SORT: WorkSortState = { key: null, direction: 'default' }

/**
 * 表头排序三态状态机：default → desc → asc → default；点击另一列直接 desc。
 * 排序执行在服务端，调用方以返回态重新查询并回第 1 页。
 * @param currentState - 当前排序态。
 * @param columnKey - 被点击的列。
 * @returns 下一个排序态。
 */
export function nextWorkSort(currentState: WorkSortState, columnKey: WorkSortKey): WorkSortState {
  if (currentState.key !== columnKey || currentState.direction === 'default') {
    return { key: columnKey, direction: 'desc' }
  }
  if (currentState.direction === 'desc') return { key: columnKey, direction: 'asc' }
  return { ...DEFAULT_WORK_SORT }
}

// ---- 数据缺口 ----

/**
 * 缺口 reason → 文案（已知 reason 精确映射；未知 reason 收敛「其他原因」）。
 * @param reason - data_gap 条目的 reason。
 * @param t - 页面翻译函数。
 * @returns 展示文案。
 */
export function gapReasonText(reason: string | null, t: Translate): string {
  if (reason === 'not_exposed') return t('gap.reason.not_exposed')
  return t('gap.reason.other')
}

/**
 * 缺口字段名 → 列文案键（列字段复用表格文案；未知字段「其他指标」）。
 * @param field - data_gap 字段名。
 * @param t - 页面翻译函数。
 * @returns 展示字段名。
 */
export function gapFieldLabel(field: string, t: Translate): string {
  const key = GAP_FIELD_KEYS[field]
  return key !== undefined ? t(key) : t('gap.field.other')
}

/** 缺口字段名 → 列文案键（与表格列文案共用；未知字段走 gap.field.other）。 */
const GAP_FIELD_KEYS: Readonly<Record<string, XhsLocaleKey>> = {
  note_type: 'col.noteType',
  imp_count: 'col.imp',
  view_count: 'col.view',
  like_count: 'col.like',
  collect_count: 'col.collect',
  comment_count: 'col.comment',
  share_count: 'col.share',
  fans_gain_count: 'col.fansGain',
  avg_view_time_s: 'col.avgViewTime',
  cover_click_rate_pct: 'col.coverClick',
}

// ---- 安全 URL ----

/**
 * 作品链接域名白名单：仅 http(s) 且主机名固定 xiaohongshu.com 家族（设备端
 * 只按 id 构造 explore 域链接）；不满足返回 null（按普通文本展示）。
 * @param value - 链接字符串。
 * @returns 安全链接或 null。
 */
export function safeWorkUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed === '') return null
  try {
    const url = new URL(trimmed)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
    const host = url.hostname.toLowerCase()
    if (host !== 'www.xiaohongshu.com' && host !== 'xiaohongshu.com' && !host.endsWith('.xiaohongshu.com')) return null
    return trimmed
  } catch {
    return null
  }
}

/**
 * 头像/封面地址白名单：仅 http(s) 绝对地址。
 * @param value - URL 字符串。
 * @returns 安全 URL 或 null。
 */
export function safeHttpUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed === '') return null
  try {
    const url = new URL(trimmed)
    return url.protocol === 'http:' || url.protocol === 'https:' ? trimmed : null
  } catch {
    return null
  }
}

/**
 * 头像降级首字符（白名单失败/缺失时取昵称首字符）。
 * @param name - 昵称或账号 ID。
 * @returns 首字符（空名回退「·」）。
 */
export function avatarFallbackChar(name: string): string {
  const trimmed = name.trim()
  return trimmed === '' ? '·' : trimmed.slice(0, 1)
}

// ---- 批量采集未完成原因（xhs-collect-all §2.7）----

/**
 * 批量 skipped/failed 稳定原因 → 文案键；未知码收敛通用失败文案。
 * @param reason - 批量条目稳定原因。
 * @returns 词典键。
 */
export function batchReasonKey(reason: string | null): XhsLocaleKey {
  if (reason === null || reason === '') return 'batch.reason.failed'
  if (reason === 'session_required' || reason === 'session_invalid' || reason === 'session_expired') return 'batch.reason.sessionExpired'
  if (reason === 'storage_state_missing') return 'batch.reason.storageMissing'
  if (reason === 'probe_failed') return 'batch.reason.probeFailed'
  if (reason === 'ingest_failed') return 'batch.reason.ingestFailed'
  if (reason === 'risk_paused') return 'batch.reason.riskPaused'
  if (reason === 'collect_cancelled') return 'batch.reason.cancelled'
  if (reason === 'PROFILE_BUSY') return 'reason.PROFILE_BUSY'
  return 'batch.reason.failed'
}
