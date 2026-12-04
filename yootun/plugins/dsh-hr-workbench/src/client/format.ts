/**
 * 导入页展示格式化与稳定码 → `error.*` 词典键映射（hr-comptime-ledger 实施单
 * §1.5 / §3.4）：错误呈现词典文案为主、服务端说明文字（`HostActionError.detail`）
 * 为辅；未登记码显示码原文（同规则码未登记显示码原文的先例），不透传内部信息。
 * 时间固定 Asia/Shanghai（UTC+8），不依赖宿主时区。
 * @module
 */
import type { ExpiryRulesView, ImportSkippedRow } from './schema.ts'
import { zh, type HrLocaleKey, type Translate } from './locales.ts'

/** 展示占位符（缺失不伪装成 0）。 */
export const EMPTY = '—'

/**
 * 稳定码 → `error.<CODE>` 词典键（zh 键集为事实源）：命中返回键，未登记码返回
 * null（调用方显示码原文）。错误码全集见 locales.ts 错误段注释。
 * @param code - Host 响应中的稳定 reason 码。
 * @returns the dictionary key, or null for an unregistered code.
 */
export function errorKey(code: string): HrLocaleKey | null {
  const key = `error.${code}` as HrLocaleKey
  return Object.hasOwn(zh, key) ? key : null
}

/**
 * 稳定码 → 单行错误文案：登记码出词典文案，未登记码显示码原文（数据，不猜语义）。
 * @param code - Host 响应中的稳定 reason 码。
 * @param t - 页面翻译函数。
 * @returns the error copy.
 */
export function errorText(code: string, t: Translate): string {
  const key = errorKey(code)
  return key !== null ? t(key) : code
}

/**
 * 行级异常 `reasonCode` → `import.anomaly.reason.<CODE>` 词典键（§2.5 行级
 * 分类值，非错误码）：命中返回键，未登记码返回 null（调用方回退显示码原文）。
 * @param code - 预览异常行的 reasonCode 原码。
 * @returns the dictionary key, or null for an unregistered code.
 */
export function anomalyReasonKey(code: string): HrLocaleKey | null {
  const key = `import.anomaly.reason.${code}` as HrLocaleKey
  return Object.hasOwn(zh, key) ? key : null
}

/** 错误完整呈现的说明文字（服务端 detail；空白视为没有）。 */
export function detailText(detail: string | undefined): string | null {
  if (typeof detail !== 'string') return null
  const text = detail.trim()
  return text === '' ? null : text
}

/**
 * 小时数展示：一位小数 + 千分位（§2.4 口径；4 → "4.0"）；缺失为「—」。
 * @param value - 小时数或 null。
 * @param localeTag - 展示 locale（千分位分组符）。
 * @returns the formatted hours.
 */
export function hoursText(value: number | null, localeTag: string): string {
  if (value === null || !Number.isFinite(value)) return EMPTY
  return new Intl.NumberFormat(localeTag, { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(value)
}

/**
 * 字节量展示：0 / 非法为空串，B / KB / MB 两级换算（与 xhs 工作台同口径）。
 * @param value - 字节数。
 * @returns the formatted size.
 */
export function formatBytes(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return ''
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
  return `${(value / 1024 / 1024).toFixed(1)} MB`
}

/**
 * ISO 时间 → 上海时区 `MM-DD HH:mm`（导入记录时间列，固定 UTC+8）；
 * 非法 / 缺失返回「—」。
 * @param value - ISO 8601 时间或 null。
 * @returns the display stamp.
 */
export function formatStamp(value: string | null): string {
  if (value === null || value.trim() === '') return EMPTY
  const ms = Date.parse(value.trim())
  if (!Number.isFinite(ms)) return EMPTY
  const shifted = new Date(ms + 8 * 3_600_000)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())} ${pad(shifted.getUTCHours())}:${pad(shifted.getUTCMinutes())}`
}

/**
 * 加班日期范围展示：`YYYY-MM-DD ~ YYYY-MM-DD`；整体缺失或两侧皆空为「—」。
 * @param range - 日期范围或 null。
 * @returns the range text.
 */
export function dateRangeText(range: { from: string | null; to: string | null } | null): string {
  if (range === null) return EMPTY
  if (range.from !== null && range.to !== null) return `${range.from} ~ ${range.to}`
  return range.from ?? range.to ?? EMPTY
}

/** 提交周期展示（periodLabel 直显；缺失为「—」）。 */
export function periodText(label: string | null): string {
  return label ?? EMPTY
}

/**
 * 操作人展示：`actorId` 为 unknown / 空时显示「—」，其余原值（mono 呈现）。
 * @param actorId - 操作者 id 或 null。
 * @returns the display text.
 */
export function actorText(actorId: string | null): string {
  if (actorId === null || actorId === '' || actorId === 'unknown') return EMPTY
  return actorId
}

/** 编码名展示（服务端嗅探值 `utf-8` → `UTF-8`）；缺失为「—」。 */
export function encodingText(encoding: string | null): string {
  return encoding === null ? EMPTY : encoding.toUpperCase()
}

/**
 * 规则短名：登记的 `rule.<CODE>.short` 出文案（「规则 A」），未登记码显示码原文。
 * @param ruleCode - 服务端固化在额度上的规则码。
 * @param t - 页面翻译函数。
 * @returns the short rule name.
 */
export function ruleShort(ruleCode: string, t: Translate): string {
  const key = `rule.${ruleCode}.short` as HrLocaleKey
  return Object.hasOwn(zh, key) ? t(key) : ruleCode
}

/**
 * 规则命中摘要（预览 KPI / 确认说明的 {rule} 值）：命中数 > 0 的规则短名按
 * TRANSITION_2026 → ROLLING_3M 固定次序以「 / 」连接；无命中为「—」。
 * @param ruleHits - 预览响应的两规则命中计数。
 * @param t - 页面翻译函数。
 * @returns the rule summary.
 */
export function ruleSummaryText(ruleHits: { TRANSITION_2026: number; ROLLING_3M: number }, t: Translate): string {
  const parts: string[] = []
  if (ruleHits.TRANSITION_2026 > 0) parts.push(ruleShort('TRANSITION_2026', t))
  if (ruleHits.ROLLING_3M > 0) parts.push(ruleShort('ROLLING_3M', t))
  return parts.length === 0 ? EMPTY : parts.join(' / ')
}

/**
 * 规则说明行两段文案：第一行为窗口说明（{days} 取自预览响应的
 * `expiringWindowDays`，不在前端硬编码配置值）；第二行为规则 A / B 全文
 * （{cutoff} / {fixedDate} / {months} 同取响应）。数值缺失时对应全文段以
 * 码原文占位不成立——调用方仅在 {@linkcode ExpiryRulesView} 完整时调用。
 * @param rules - 预览响应的有效期规则快照。
 * @param t - 页面翻译函数。
 * @returns the two note lines.
 */
export function ruleNoteLines(rules: ExpiryRulesView, t: Translate): [string, string] {
  const first = t('rule.note', { days: rules.expiringWindowDays })
  const second = [
    `${ruleShort('TRANSITION_2026', t)}：${t('rule.TRANSITION_2026.full', { cutoff: rules.transitionCutoff, fixedDate: rules.transitionFixedDate })}`,
    `${ruleShort('ROLLING_3M', t)}：${t('rule.ROLLING_3M.full', { cutoff: rules.transitionCutoff, months: rules.rollingMonths })}`,
  ].join('；')
  return [first, second]
}

/**
 * 跳过计数分解（跳过 KPI foot 的三个占位符值）：按跳过行 `statusRaw` 原文分组
 * （§2.6 状态精确匹配的四个枚举值；已通过 + 额度已冲销的跳过行不属于三段，
 * 不计入）。来源是预览响应的 `skippedRows[]`（≤200 条）：服务端未下发分解
 * 计数，列表被截断时（`skippedTruncated`）foot 数字只代表已返回部分——已知
 * 限制，随 6b 与服务端计数口径对齐。
 * @param rows - 跳过行投影列表。
 * @returns the three status counts.
 */
export function skippedFootCounts(rows: readonly ImportSkippedRow[]): { rejected: number; pending: number; cancelled: number } {
  const counts = { rejected: 0, pending: 0, cancelled: 0 }
  for (const row of rows) {
    if (row.statusRaw === '已驳回') counts.rejected += 1
    else if (row.statusRaw === '审批中') counts.pending += 1
    else if (row.statusRaw === '已撤销') counts.cancelled += 1
  }
  return counts
}
