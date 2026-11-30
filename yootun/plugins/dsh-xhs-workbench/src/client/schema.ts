/**
 * 账号作品页 Host action 载荷 → 页面视图模型的投影层（xhs-work-list §2.2–2.4；
 * 对照抖音 schema.ts 的读取器方式）：字段名以 Workbench 服务端真实 schema 为准
 * （snake_case 直通）。缺失与非数值一律 null 不补 0；URL 只接受白名单。快照行
 * 含全部指标字段，趋势点由调用方按选中指标投影（同日多次采集按 captured_at
 * 取日收盘值）。
 * @module
 */
import { safeHttpUrl, safeWorkUrl } from './format.ts'

/** record 读取：对象返回原值，否则 undefined。 */
function recordOf(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/** 数值读取：有限数字原样返回，其余 null（缺失不补 0）。 */
export function numberOf(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

/** 文本读取：非字符串或 trim 后空串为 null。 */
export function textOf(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim()
  return text === '' ? null : text
}

/** 布尔读取：仅字面 true 为 true，其余 false。 */
export function booleanOf(value: unknown): boolean {
  return value === true
}

/** 数组读取：非数组为空数组。 */
export function arrayOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

// ---- works.list（§2.2）----

/** works.list 行（snake_case 真实字段；缺失为 null）。 */
export interface XhsWorkRow {
  account_id: string | null
  work_id: string
  title: string | null
  url: string | null
  cover_url: string | null
  note_type: string | null
  publish_time: string | null
  visibility: string | null
  latest_collected_at: string | null
  imp_count: number | null
  view_count: number | null
  like_count: number | null
  collect_count: number | null
  comment_count: number | null
  share_count: number | null
  fans_gain_count: number | null
  avg_view_time_s: number | null
  cover_click_rate_pct: number | null
  data_gap: Record<string, unknown> | null
}

/** works.list → XhsWorkRow[]（无 work_id 的行丢弃）。 */
export function readWorkRows(payload: Record<string, unknown>): XhsWorkRow[] {
  const rows: XhsWorkRow[] = []
  for (const entry of arrayOf(payload.works)) {
    const row = workRowOf(entry)
    if (row !== null) rows.push(row)
  }
  return rows
}

/** 单行投影（work.get 的 work 字段同构）。 */
function workRowOf(entry: unknown): XhsWorkRow | null {
  const record = recordOf(entry)
  if (record === undefined) return null
  const workId = textOf(record.work_id)
  if (workId === null) return null
  return {
    account_id: textOf(record.account_id),
    work_id: workId,
    title: textOf(record.title),
    url: safeWorkUrl(record.url),
    cover_url: safeHttpUrl(record.cover_url),
    note_type: textOf(record.note_type),
    publish_time: textOf(record.publish_time),
    visibility: textOf(record.visibility),
    latest_collected_at: textOf(record.latest_collected_at),
    imp_count: numberOf(record.imp_count),
    view_count: numberOf(record.view_count),
    like_count: numberOf(record.like_count),
    collect_count: numberOf(record.collect_count),
    comment_count: numberOf(record.comment_count),
    share_count: numberOf(record.share_count),
    fans_gain_count: numberOf(record.fans_gain_count),
    avg_view_time_s: numberOf(record.avg_view_time_s),
    cover_click_rate_pct: numberOf(record.cover_click_rate_pct),
    data_gap: recordOf(record.data_gap) ?? null,
  }
}

/** works.list summary（整账号聚合值；字段缺失为 null，不造 0）。 */
export interface XhsWorksSummary {
  work_count: number | null
  imp_count: number | null
  view_count: number | null
  fans_gain_count: number | null
  cover_click_rate_pct: number | null
  gap_count: number | null
}

/** works.list 分页投影：当页行 + 服务端 total + 整账号聚合 summary。 */
export interface XhsWorksPage {
  rows: XhsWorkRow[]
  total: number
  summary: XhsWorksSummary | null
}

/**
 * works.list → 分页投影：行复用 readWorkRows，total 缺失按 0，summary 从
 * snake_case 字段读取（聚合列全 NULL 时服务端下发 null，不造 0）。
 * @param payload - works.list Host 响应。
 * @returns 行、总数与整账号聚合值。
 */
export function readWorksPage(payload: Record<string, unknown>): XhsWorksPage {
  const summary = recordOf(payload.summary)
  return {
    rows: readWorkRows(payload),
    total: numberOf(payload.total) ?? 0,
    summary: summary === undefined ? null : {
      work_count: numberOf(summary.work_count),
      imp_count: numberOf(summary.imp_count),
      view_count: numberOf(summary.view_count),
      fans_gain_count: numberOf(summary.fans_gain_count),
      cover_click_rate_pct: numberOf(summary.cover_click_rate_pct),
      gap_count: numberOf(summary.gap_count),
    },
  }
}

// ---- work_get / work_trend（§2.3–2.4）----

/** 日度快照行（work_trend snapshots / work_get latest_snapshot 同构投影）。 */
export interface XhsSnapshotRow {
  account_id: string | null
  work_id: string | null
  day: string | null
  run_id: string | null
  captured_at: string | null
  imp_count: number | null
  view_count: number | null
  like_count: number | null
  collect_count: number | null
  comment_count: number | null
  share_count: number | null
  fans_gain_count: number | null
  avg_view_time_s: number | null
  cover_click_rate_pct: number | null
  data_gap: Record<string, unknown> | null
}

/** 快照行的可趋势数值字段（随行定义派生；snapshotTrendPoints 的 field 取值）。 */
export type XhsSnapshotMetricField = {
  [K in keyof XhsSnapshotRow]: XhsSnapshotRow[K] extends number | null ? K : never
}[keyof XhsSnapshotRow]

/** 快照行投影。 */
function snapshotRowOf(entry: unknown): XhsSnapshotRow | null {
  const record = recordOf(entry)
  if (record === undefined) return null
  return {
    account_id: textOf(record.account_id),
    work_id: textOf(record.work_id),
    day: textOf(record.day),
    run_id: textOf(record.run_id),
    captured_at: textOf(record.captured_at),
    imp_count: numberOf(record.imp_count),
    view_count: numberOf(record.view_count),
    like_count: numberOf(record.like_count),
    collect_count: numberOf(record.collect_count),
    comment_count: numberOf(record.comment_count),
    share_count: numberOf(record.share_count),
    fans_gain_count: numberOf(record.fans_gain_count),
    avg_view_time_s: numberOf(record.avg_view_time_s),
    cover_click_rate_pct: numberOf(record.cover_click_rate_pct),
    data_gap: recordOf(record.data_gap) ?? null,
  }
}

/** work.get 详情投影：作品当前值 + 最近一天快照（首采当天与当前值相同）。 */
export interface XhsWorkDetail {
  work: XhsWorkRow | null
  latest_snapshot: XhsSnapshotRow | null
}

/** work.get → 详情投影（Host `data` 信封直通）。 */
export function readWorkDetail(payload: Record<string, unknown>): XhsWorkDetail {
  const data = recordOf(payload.data) ?? {}
  const workRecord = recordOf(data.work)
  const snapshotRecord = recordOf(data.latest_snapshot)
  return {
    work: workRecord === undefined ? null : workRowOf(workRecord),
    latest_snapshot: snapshotRecord === undefined ? null : snapshotRowOf(snapshotRecord),
  }
}

/** work.trend 响应投影（快照序列 + total）。 */
export interface XhsWorkTrend {
  snapshots: XhsSnapshotRow[]
  total: number
}

/** work.trend → 投影。 */
export function readWorkTrend(payload: Record<string, unknown>): XhsWorkTrend {
  const data = recordOf(payload.data) ?? {}
  const snapshots = arrayOf(data.snapshots).map(snapshotRowOf).filter((row): row is XhsSnapshotRow => row !== null)
  return { snapshots, total: numberOf(data.total) ?? snapshots.length }
}

/** 趋势日点（kit workTrendRows / accountTrendRows 的入参形态）。 */
export interface XhsTrendPoint {
  day: string
  value: number | null
}

/**
 * 快照序列 → 指标趋势日点（旧 snapshotTrendPoints 同构）：同日多次采集按
 * captured_at 取最大（日收盘语义）；day 缺失回退 captured_at + 8h 的上海自然
 * 日，两者皆缺的行丢弃；指标值缺失的行不参与该指标曲线。
 * @param snapshots - work.trend 的快照投影。
 * @param field - 趋势指标字段名（imp_count 等）。
 * @returns 按自然日升序的日点。
 */
export function snapshotTrendPoints(snapshots: readonly XhsSnapshotRow[], field: XhsSnapshotMetricField): XhsTrendPoint[] {
  const byDay = new Map<string, { value: number; capturedMs: number }>()
  for (const row of snapshots) {
    const value = numberOf(row[field])
    if (value === null) continue
    const rowDay = row.day
    // captured_at 先行解析（非法日期串 NaN，不进入 toISOString，避免 RangeError）。
    const capturedMs = row.captured_at === null ? null : Date.parse(row.captured_at)
    // 语义日优先取 day；缺 day 时由合法 captured_at 换算上海自然日；两者皆缺的行丢弃。
    const day = rowDay ?? (capturedMs !== null && Number.isFinite(capturedMs)
      ? new Date(capturedMs + 8 * 3_600_000).toISOString().slice(0, 10)
      : null)
    if (day === null) continue
    // 同日多次采集按 captured_at 取最大（日收盘语义）；captured_at 缺失或非法时
    // 以该日 00:00Z 为序，仍可保留该点。
    const orderMs = capturedMs !== null && Number.isFinite(capturedMs) ? capturedMs : Date.parse(`${day}T00:00:00Z`)
    if (!Number.isFinite(orderMs)) continue
    const existing = byDay.get(day)
    if (existing === undefined || orderMs >= existing.capturedMs) {
      byDay.set(day, { value, capturedMs: orderMs })
    }
  }
  return [...byDay.entries()]
    .map(([day, entry]) => ({ day, value: entry.value }))
    .sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0))
}
