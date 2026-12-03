/**
 * 账号作品页 Host action 载荷 → 页面视图模型的投影层（xhs-work-list §2.2；
 * 对照抖音 schema.ts 的读取器方式）：字段名以 Workbench 服务端真实 schema 为准
 * （snake_case 直通）。缺失与非数值一律 null 不补 0；URL 只接受白名单。
 * @module
 */
import type { ShareSlice } from './share-charts.tsx'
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

/** works.list 单行投影。 */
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

// ---- work.detail / work.viewTrend（1201 xhs-work-detail-ingest §2）----
//
// 字段名以详情批次契约同源的服务端出参为准（camelCase 直通）；缺失为 null 不造
// 0。UI 消费随详情弹层重做单（单 B）：kpi 卡、观看趋势、来源圆环与画像卡。

/** 服务端画像条目 → 百分比切片（title 即展示文本；value 即 0..100 百分点；color 直通，合法性由图表校验）。 */
function portraitSliceOf(entry: unknown): ShareSlice | null {
  const record = recordOf(entry)
  if (record === undefined) return null
  const title = textOf(record.title)
  const share = numberOf(record.value)
  if (title === null || share === null) return null
  return { key: title, label: title, share, color: textOf(record.color) }
}

/** 画像一个维度：空分布保留 null（渲染「该画像维度本次未提供」）。 */
export function portraitDimension(value: unknown): ShareSlice[] | null {
  if (!Array.isArray(value)) return null
  const slices = value.map(portraitSliceOf).filter((slice): slice is ShareSlice => slice !== null)
  return slices.length > 0 ? slices : null
}

/** work.detail 的 KPI 投影（11 个累计指标；缺失为 null；type 字面量保持 Record 约束兼容）。 */
export type XhsWorkDetailKpi = {
  impCount: number | null
  viewCount: number | null
  likeCount: number | null
  commentCount: number | null
  collectCount: number | null
  shareCount: number | null
  riseFansCount: number | null
  interactionCount: number | null
  viewTimeAvgS: number | null
  coverClickRatePct: number | null
  fullViewRatePct: number | null
}

/** work.detail 的粉丝对比投影（9 个 `*WithFans` 百分数；缺失为 null）。 */
export type XhsWorkDetailFans = {
  impRateWithFans: number | null
  viewRateWithFans: number | null
  likeRateWithFans: number | null
  commentRateWithFans: number | null
  collectRateWithFans: number | null
  shareRateWithFans: number | null
  interactionRateWithFans: number | null
  coverClickRateWithFans: number | null
  viewTimeAvgWithFans: number | null
}

/** work.detail 投影（尚未采到时 kpi/fans/audience 为 null）。 */
export interface XhsWorkDetailFresh {
  kpi: XhsWorkDetailKpi | null
  fans: XhsWorkDetailFans | null
  audience: XhsWorkAudience | null
  capturedAt: string | null
}

/** work.detail 的 audience 块投影（观看来源 + 画像四维 + 更新时间）。 */
export interface XhsWorkAudience {
  viewSource: Array<{ sourceType: number | null; title: string | null; valuePct: number | null; color: string | null; info: Record<string, unknown> | null }>
  gender: ShareSlice[] | null
  age: ShareSlice[] | null
  city: ShareSlice[] | null
  interest: ShareSlice[] | null
  sourceUpdatedAt: string | null
}

/**
 * work.detail → 详情投影（Host `data` 信封直通；kpi/fans 缺块为 null，块内字段
 * 逐键 numberOf 收敛）。
 * @param payload - work.detail Host 响应。
 * @returns the detail projection.
 */
export function readWorkDetailFresh(payload: Record<string, unknown>): XhsWorkDetailFresh {
  const data = recordOf(payload.data) ?? {}
  const readBlock = <T extends Record<string, unknown>>(block: unknown, keys: readonly string[]): T | null => {
    const record = recordOf(block)
    if (record === undefined) return null
    const out: Record<string, unknown> = {}
    for (const key of keys) out[key] = numberOf(record[key])
    return out as T
  }
  const audienceRecord = recordOf(data.audience)
  const audience: XhsWorkAudience | null = audienceRecord === undefined ? null : {
    viewSource: arrayOf(audienceRecord.viewSource).map(entry => {
      const row = recordOf(entry)
      return {
        sourceType: row === undefined ? null : numberOf(row.sourceType),
        title: row === undefined ? null : textOf(row.title),
        valuePct: row === undefined ? null : numberOf(row.valuePct),
        color: row === undefined ? null : textOf(row.color),
        info: row === undefined ? null : recordOf(row.info) ?? null,
      }
    }),
    gender: portraitDimension(audienceRecord.gender),
    age: portraitDimension(audienceRecord.age),
    city: portraitDimension(audienceRecord.city),
    interest: portraitDimension(audienceRecord.interest),
    sourceUpdatedAt: textOf(audienceRecord.sourceUpdatedAt),
  }
  return {
    kpi: readBlock<XhsWorkDetailKpi>(data.kpi, [
      'impCount', 'viewCount', 'likeCount', 'commentCount', 'collectCount', 'shareCount',
      'riseFansCount', 'interactionCount', 'viewTimeAvgS', 'coverClickRatePct', 'fullViewRatePct',
    ]),
    fans: readBlock<XhsWorkDetailFans>(data.fans, [
      'impRateWithFans', 'viewRateWithFans', 'likeRateWithFans', 'commentRateWithFans', 'collectRateWithFans',
      'shareRateWithFans', 'interactionRateWithFans', 'coverClickRateWithFans', 'viewTimeAvgWithFans',
    ]),
    audience,
    capturedAt: textOf(data.capturedAt),
  }
}

/** work.viewTrend 的单点（观看按天日增量）。 */
export interface XhsWorkViewTrendPoint {
  day: string | null
  viewCount: number | null
}

/**
 * work.viewTrend → 日点数组（`data.points[]`；无 work_id 行的丢弃语义不适用，
 * 缺 day 的行保留为 null 由调用方决定展示）。
 * @param payload - work.viewTrend Host 响应。
 * @returns the daily points.
 */
export function readWorkViewTrend(payload: Record<string, unknown>): XhsWorkViewTrendPoint[] {
  const data = recordOf(payload.data) ?? {}
  return arrayOf(data.points).map(entry => {
    const point = recordOf(entry)
    return {
      day: point === undefined ? null : textOf(point.day),
      viewCount: point === undefined ? null : numberOf(point.viewCount),
    }
  })
}

// ---- overview.accounts / fans.profile.get（xhs-accounts-overview §2.4–2.5）----
//
// 字段名以 Workbench 服务端真实出参为准（snake_case 直通，含
// summary.trendDaily 行内 fans_count）。缺失与非数值一律 null 不补 0；画像
// 条目为服务端 {title, value, color} 投影。单账号下钻另投影 metrics.daily
// 逐日指标行与 audience 观众快照（1201 单 C3；缺失日不出行、不补 0）。

/** 起止日闭区间（YYYY-MM-DD；window / trendWindow 的形状）。 */
export interface XhsDayRange {
  startDay: string | null
  endDay: string | null
}

/** 窗口末日之前最近一个有粉丝数据的日子及合计（小红书粉丝源滞后一天时的回退展示）。 */
export interface XhsFansLatest {
  day: string
  fansCount: number | null
  netRiseFansCount: number | null
}

/** 窗口指标 totals（15 计数 + 3 比率 + work_count；缺失键投影为 null）。 */
export interface XhsOverviewTotals {
  imp_count: number | null
  view_count: number | null
  like_count: number | null
  collect_count: number | null
  comment_count: number | null
  share_count: number | null
  danmaku_count: number | null
  quote_count: number | null
  rise_fans_count: number | null
  loss_fans_count: number | null
  net_rise_fans_count: number | null
  publish_note_num: number | null
  publish_normal_note_num: number | null
  publish_video_note_num: number | null
  home_view_count: number | null
  avg_view_time_s: number | null
  cover_click_rate_pct: number | null
  video_full_view_rate_pct: number | null
  work_count: number | null
}

/** totals 记录 → 投影（缺失键 null，不补 0）。 */
function readTotals(record: Record<string, unknown> | undefined): XhsOverviewTotals {
  const field = (key: keyof XhsOverviewTotals): number | null =>
    record === undefined ? null : numberOf(record[key])
  return {
    imp_count: field('imp_count'),
    view_count: field('view_count'),
    like_count: field('like_count'),
    collect_count: field('collect_count'),
    comment_count: field('comment_count'),
    share_count: field('share_count'),
    danmaku_count: field('danmaku_count'),
    quote_count: field('quote_count'),
    rise_fans_count: field('rise_fans_count'),
    loss_fans_count: field('loss_fans_count'),
    net_rise_fans_count: field('net_rise_fans_count'),
    publish_note_num: field('publish_note_num'),
    publish_normal_note_num: field('publish_normal_note_num'),
    publish_video_note_num: field('publish_video_note_num'),
    home_view_count: field('home_view_count'),
    avg_view_time_s: field('avg_view_time_s'),
    cover_click_rate_pct: field('cover_click_rate_pct'),
    video_full_view_rate_pct: field('video_full_view_rate_pct'),
    work_count: field('work_count'),
  }
}

/** 粉丝趋势 totals（rise/leave/net 三键；net 可为负）。 */
export interface XhsFansTotals {
  rise_fans_count: number | null
  leave_fans_count: number | null
  net_rise_fans_count: number | null
}

/** fans totals 记录 → 投影。 */
function readFansTotals(record: Record<string, unknown> | undefined): XhsFansTotals {
  const field = (key: keyof XhsFansTotals): number | null =>
    record === undefined ? null : numberOf(record[key])
  return { rise_fans_count: field('rise_fans_count'), leave_fans_count: field('leave_fans_count'), net_rise_fans_count: field('net_rise_fans_count') }
}

/** summary.fansLatest 投影：day 缺失或非法 → 整体 null；数值缺失为 null，不补 0。 */
function readFansLatest(value: unknown): XhsFansLatest | null {
  const record = recordOf(value)
  if (record === undefined) return null
  const day = textOf(record.day)
  if (day === null) return null
  return { day, fansCount: numberOf(record.fansCount), netRiseFansCount: numberOf(record.netRiseFansCount) }
}

/** 单日范围记录读取（startDay / endDay 缺失为 null）。 */
function readDayRange(record: unknown): XhsDayRange {
  const dayRange = recordOf(record)
  return {
    startDay: dayRange === undefined ? null : textOf(dayRange.startDay),
    endDay: dayRange === undefined ? null : textOf(dayRange.endDay),
  }
}

/** 窗口块共同投影（daysObserved / daysExpected / rowAvailability）。 */
export interface XhsWindowMeta {
  daysObserved: number | null
  daysExpected: number | null
  rowAvailability: string | null
}

/** overview.accounts 顶层 summary 投影。 */
export interface XhsAccountsOverviewSummary {
  /** 过滤后的账号数（= rows.length 的服务端口径）。 */
  accountCount: number | null
  /** 过滤前未删除账号总数。 */
  accountTotal: number | null
  /** 数据窗口（yesterday 为末日单日）。 */
  window: XhsDayRange
  /** 多账号汇总 totals（15 计数求和 + 3 比率跨账号重新加权 + work_count）。 */
  totals: XhsOverviewTotals
  /** 粉丝窗口求和（净增可负）。 */
  fans_totals: XhsFansTotals
  /** 窗口末日之前最近一个有粉丝数据的日子及合计（服务端始终下发；旧服务端缺失为 null）。 */
  fansLatest: XhsFansLatest | null
  /** 各账号 followerTotalCount 之和（全部缺失 null）。 */
  followerTotalCount: number | null
  /** 合计趋势窗口（max(窗口天数, 7)，以窗口末日为锚）。 */
  trendWindow: XhsDayRange
  /** 合计粉丝趋势逐日行（缺失日 null，行不省略）。 */
  trendDaily: Array<{ day: string; fans_count: number | null }>
  /** 合计观看趋势逐日行（与 trendDaily 同窗同行数；旧服务端不返回时为空数组）。 */
  viewDaily: Array<{ day: string; view_count: number | null }>
  /** 汇总窗口内有日表行的去重日历天数（分源）。 */
  daysObserved: { account_metrics: number | null; fans_trend: number | null }
  /** 分源可用性（ok / partial / no_data；缺失 null；audience_snapshot 由单账号下钻并入）。 */
  availability: { account_metrics: string | null; fans_trend: string | null; audience_snapshot: string | null }
}

/** overview.accounts 单账号行投影。 */
export interface XhsAccountsOverviewRow {
  account_id: string
  nickname: string | null
  avatar: string | null
  red_id: string | null
  session_status: string | null
  /** 窗口内最新非空粉丝数（服务端已回退账号记录值；仍可能 null）。 */
  follower_total_count: number | null
  /** 窗口指标块（无 window 键，范围由 summary.window 表达）。 */
  metrics: XhsWindowMeta & { totals: XhsOverviewTotals }
  /** 粉丝趋势块（无 window 键、无逐日 daily；趋势只由 summary.trendDaily 提供）。 */
  fans_trend: XhsWindowMeta & { totals: XhsFansTotals; followerTotalCount: number | null }
}

/** overview.accounts 顶层投影（含单账号模式的下钻合并块）。 */
export interface XhsAccountsOverviewData {
  /** 回传的入参窗口枚举（yesterday / last_7d / last_30d / custom）。 */
  window: string | null
  summary: XhsAccountsOverviewSummary
  rows: XhsAccountsOverviewRow[]
  /** accountId 非空时 Host 并发合并的单账号窗口块；全账号模式 null。 */
  accountDetail: XhsAccountDetail | null
}

/** 观看时段单个小时档（startHour 0..23、endHour 1..24；viewCount 为该档观看次数）。 */
export interface XhsViewPeriodSlot {
  startHour: number
  endHour: number
  viewCount: number
}

/** 账号级观众快照单窗口（C1 `audience{seven,thirty}`）。 */
export interface XhsAccountAudienceSnapshot {
  /** 快照统计窗口起始日（YYYY-MM-DD；缺失 null）。 */
  windowBeginDay: string | null
  /** 快照统计窗口截止日（YYYY-MM-DD；缺失 null）。 */
  windowEndDay: string | null
  /** 观看来源行（color 为账号级接口下发色，缺失 null；valuePct 为 0..100 百分点）。 */
  viewSource: Array<{ sourceType: number | null; title: string | null; valuePct: number | null; color: string | null }>
  /** 观看时段小时档（按 startHour 升序；越界档丢弃，同一 startHour 只留后出现的一档）。 */
  viewPeriods: XhsViewPeriodSlot[]
}

/** 合计趋势逐日行投影（trendDaily / viewDaily 同构：缺 day 的行丢弃，数值缺失 null）。 */
function readDailyValues(value: unknown, key: string): Array<{ day: string; value: number | null }> {
  const series: Array<{ day: string; value: number | null }> = []
  for (const entry of arrayOf(value)) {
    const record = recordOf(entry)
    if (record === undefined) continue
    const day = textOf(record.day)
    if (day === null) continue
    series.push({ day, value: numberOf(record[key]) })
  }
  return series
}

/** 观看时段单档投影：startHour / endHour 须为契约范围内的整数、viewCount 为非负数，否则丢弃该档。 */
function viewPeriodOf(value: unknown): XhsViewPeriodSlot | null {
  const record = recordOf(value)
  if (record === undefined) return null
  const startHour = numberOf(record.startHour)
  const endHour = numberOf(record.endHour)
  const viewCount = numberOf(record.viewCount)
  if (startHour === null || endHour === null || viewCount === null || viewCount < 0) return null
  if (!Number.isInteger(startHour) || startHour < 0 || startHour > 23) return null
  if (!Number.isInteger(endHour) || endHour < 1 || endHour > 24) return null
  return { startHour, endHour, viewCount }
}

/** 观看时段小时档投影（图表以 startHour 为键：同一档只留后出现的一行，结果按 startHour 升序）。 */
function viewPeriodsOf(value: unknown): XhsViewPeriodSlot[] {
  const byStart = new Map<number, XhsViewPeriodSlot>()
  for (const entry of arrayOf(value)) {
    const slot = viewPeriodOf(entry)
    if (slot !== null) byStart.set(slot.startHour, slot)
  }
  return [...byStart.values()].sort((left, right) => left.startHour - right.startHour)
}

/** 观众快照单窗口投影（块缺失为 null；行内逐键收敛，不造行）。 */
function audienceSnapshotOf(value: unknown): XhsAccountAudienceSnapshot | null {
  const record = recordOf(value)
  if (record === undefined) return null
  return {
    windowBeginDay: textOf(record.windowBeginDay),
    windowEndDay: textOf(record.windowEndDay),
    viewSource: arrayOf(record.viewSource).map(entry => {
      const row = recordOf(entry)
      return {
        sourceType: row === undefined ? null : numberOf(row.sourceType),
        title: row === undefined ? null : textOf(row.title),
        valuePct: row === undefined ? null : numberOf(row.valuePct),
        color: row === undefined ? null : textOf(row.color),
      }
    }),
    viewPeriods: viewPeriodsOf(record.viewPeriods),
  }
}

/** 单账号下钻合并块（Host overview.accounts 的 accountDetail 字段投影）。 */
export interface XhsAccountDetail {
  /** 窗口指标块（yesterday 窗口另带 previousTotals 供环比）。 */
  metrics: (XhsWindowMeta & { totals: XhsOverviewTotals; previousTotals: XhsOverviewTotals | null }) | null
  /** 粉丝趋势块（含逐日 daily 与 previousTotals）。 */
  fansTrend: (XhsWindowMeta & {
    totals: XhsFansTotals
    previousTotals: XhsFansTotals | null
    followerTotalCount: number | null
    daily: Array<{ day: string; fans_count: number | null; net_rise_fans_count: number | null }>
  }) | null
  /** 账号级观众快照（seven / thirty 两窗口；块缺失为 null，单窗口缺失为 null）。 */
  audience: { seven: XhsAccountAudienceSnapshot | null; thirty: XhsAccountAudienceSnapshot | null } | null
}

/** previousTotals 记录读取（缺失键 null）。 */
function readOptionalTotals(value: unknown): XhsOverviewTotals | null {
  const record = recordOf(value)
  return record === undefined ? null : readTotals(record)
}

/** previousTotals（粉丝三键）读取。 */
function readOptionalFansTotals(value: unknown): XhsFansTotals | null {
  const record = recordOf(value)
  return record === undefined ? null : readFansTotals(record)
}

/** 单账号 fans_trend 块投影（含逐日 daily；行内 snake_case 直通）。 */
function readAccountFansTrend(value: unknown): XhsAccountDetail['fansTrend'] {
  const record = recordOf(value)
  if (record === undefined) return null
  const daily = Array.isArray(record.daily) ? record.daily : []
  const rows: NonNullable<XhsAccountDetail['fansTrend']>['daily'] = []
  for (const entry of daily) {
    const dayRecord = recordOf(entry)
    if (dayRecord === undefined) continue
    const day = textOf(dayRecord.day)
    if (day === null) continue
    rows.push({
      day,
      fans_count: numberOf(dayRecord.fans_count),
      net_rise_fans_count: numberOf(dayRecord.net_rise_fans_count),
    })
  }
  return {
    totals: readFansTotals(recordOf(record.totals)),
    previousTotals: readOptionalFansTotals(record.previousTotals),
    followerTotalCount: numberOf(record.followerTotalCount),
    daysObserved: numberOf(record.daysObserved),
    daysExpected: numberOf(record.daysExpected),
    rowAvailability: textOf(record.rowAvailability),
    daily: rows,
  }
}

/**
 * overview.accounts → 汇总 + 逐账号行 + 单账号合并块（缺失不补 0；缺
 * account_id 的行丢弃）。单账号模式 accountDetail 为 null 时不造空块。
 * @param payload - overview.accounts Host 响应。
 * @returns 顶层投影。
 */
export function readAccountsOverview(payload: Record<string, unknown>): XhsAccountsOverviewData {
  const summaryRecord = recordOf(payload.summary)
  // availability 由服务端在响应顶层下发（accounts_overview 返回值顶层键），Host 平铺透传。
  const availability = recordOf(payload.availability)
  const daysObserved = recordOf(summaryRecord?.daysObserved)
  const trendDaily = readDailyValues(summaryRecord?.trendDaily, 'fans_count')
    .map(row => ({ day: row.day, fans_count: row.value }))
  const viewDaily = readDailyValues(summaryRecord?.viewDaily, 'view_count')
    .map(row => ({ day: row.day, view_count: row.value }))
  const numberField = (key: string): number | null =>
    summaryRecord === undefined ? null : numberOf(summaryRecord[key])
  const accounts = Array.isArray(payload.accounts) ? payload.accounts : []
  const rows: XhsAccountsOverviewRow[] = []
  for (const entry of accounts) {
    const record = recordOf(entry)
    if (record === undefined) continue
    const accountId = textOf(record.account_id)
    if (accountId === null) continue
    const metrics = recordOf(record.metrics)
    const fansTrend = recordOf(record.fans_trend)
    rows.push({
      account_id: accountId,
      nickname: textOf(record.nickname),
      avatar: safeHttpUrl(record.avatar),
      red_id: textOf(record.red_id),
      session_status: textOf(record.session_status),
      follower_total_count: numberOf(record.follower_total_count),
      metrics: {
        totals: readTotals(recordOf(metrics?.totals)),
        daysObserved: metrics === undefined ? null : numberOf(metrics.daysObserved),
        daysExpected: metrics === undefined ? null : numberOf(metrics.daysExpected),
        rowAvailability: metrics === undefined ? null : textOf(metrics.rowAvailability),
      },
      fans_trend: {
        totals: readFansTotals(recordOf(fansTrend?.totals)),
        followerTotalCount: fansTrend === undefined ? null : numberOf(fansTrend.followerTotalCount),
        daysObserved: fansTrend === undefined ? null : numberOf(fansTrend.daysObserved),
        daysExpected: fansTrend === undefined ? null : numberOf(fansTrend.daysExpected),
        rowAvailability: fansTrend === undefined ? null : textOf(fansTrend.rowAvailability),
      },
    })
  }
  // 单账号下钻块：Host 只在 accountId 非空时合并（缺块即 null，不造空壳）。
  const detailRecord = recordOf(payload.accountDetail)
  const accountDetail: XhsAccountDetail | null = detailRecord === undefined ? null : {
    metrics: detailRecord.metrics === undefined || detailRecord.metrics === null ? null : (() => {
      const metrics = recordOf(detailRecord.metrics)
      if (metrics === undefined) return null
      return {
        totals: readTotals(recordOf(metrics.totals)),
        previousTotals: readOptionalTotals(metrics.previousTotals),
        daysObserved: numberOf(metrics.daysObserved),
        daysExpected: numberOf(metrics.daysExpected),
        rowAvailability: textOf(metrics.rowAvailability),
      }
    })(),
    fansTrend: readAccountFansTrend(detailRecord.fans_trend),
    audience: (() => {
      const audienceRecord = recordOf(detailRecord.audience)
      if (audienceRecord === undefined) return null
      return {
        seven: audienceSnapshotOf(audienceRecord.seven),
        thirty: audienceSnapshotOf(audienceRecord.thirty),
      }
    })(),
  }
  return {
    window: textOf(payload.window),
    summary: {
      accountCount: numberField('accountCount'),
      accountTotal: numberField('accountTotal'),
      window: readDayRange(summaryRecord?.window),
      totals: readTotals(recordOf(summaryRecord?.totals)),
      fans_totals: readFansTotals(recordOf(summaryRecord?.fans_totals)),
      fansLatest: readFansLatest(summaryRecord?.fansLatest),
      followerTotalCount: numberField('followerTotalCount'),
      trendWindow: readDayRange(summaryRecord?.trendWindow),
      trendDaily,
      viewDaily,
      daysObserved: {
        account_metrics: daysObserved === undefined ? null : numberOf(daysObserved.account_metrics),
        fans_trend: daysObserved === undefined ? null : numberOf(daysObserved.fans_trend),
      },
      availability: {
        account_metrics: availability === undefined ? null : textOf(availability.account_metrics),
        fans_trend: availability === undefined ? null : textOf(availability.fans_trend),
        audience_snapshot: availability === undefined ? null : textOf(availability.audience_snapshot),
      },
    },
    rows,
    accountDetail,
  }
}

/** fans.profile.get 顶层投影（画像 + 快照日；无画像返回 null，不造空分布）。 */
export interface XhsFansProfile {
  day: string | null
  gender: ShareSlice[] | null
  age: ShareSlice[] | null
  city: ShareSlice[] | null
  interest: ShareSlice[] | null
}

/**
 * fans.profile.get → 画像四维投影（gender / age / city / interest；小红书条目
 * title 即展示文本，无编码映射）。无画像（availability=no_data / 缺块）返回 null。
 * @param payload - fans.profile.get Host 响应（data 信封与 work.get 同构）。
 * @returns 画像投影或 null。
 */
export function readFansProfile(payload: Record<string, unknown>): XhsFansProfile | null {
  const data = recordOf(payload.data) ?? payload
  const envelope = recordOf(data.fans_profile)
  if (envelope === undefined) return null
  const profile: XhsFansProfile = {
    day: textOf(envelope.day),
    gender: portraitDimension(envelope.gender),
    age: portraitDimension(envelope.age),
    city: portraitDimension(envelope.city),
    interest: portraitDimension(envelope.interest),
  }
  const hasAny = profile.gender !== null || profile.age !== null || profile.city !== null || profile.interest !== null
  return hasAny ? profile : null
}
// ---- collectAll（xhs-collect-all §2.7；批量面板数据源）----

/** collectAll.status 投影的单条目（批量面板未完成明细行）。 */
export interface XhsBatchItemView {
  accountId: string
  status: string
  reason: string | null
}

/** collectAll.status 投影（批量面板数据源）。 */
export interface XhsBatchView {
  status: string | null
  phase: string | null
  total: number
  runnableTotal: number
  runnableDone: number
  completedCount: number
  partialCount: number
  failedCount: number
  skippedCount: number
  probedCount: number
  currentAccountId: string | null
  /** 运行中的账号（按启动顺序；缺失为 []）。 */
  runningAccountIds: string[]
  /** 生效并发度（未启动过的空状态为 0）。 */
  concurrency: number
  /** 批次级原因（熔断暂停为 risk_paused；缺失为 null）。 */
  error: string | null
  items: XhsBatchItemView[]
}

/** collectAll.start / collectAll.status / collectAll.cancel → XhsBatchView（缺字段按 0/null/[] 兜底，不抛错）。 */
export function readBatchStatus(payload: Record<string, unknown>): XhsBatchView {
  const record = recordOf(payload.batch) ?? payload
  const items: XhsBatchItemView[] = []
  for (const entry of arrayOf(record.items)) {
    const item = recordOf(entry)
    if (item === undefined) continue
    const accountId = textOf(item.accountId)
    if (accountId === null) continue
    items.push({ accountId, status: textOf(item.status) ?? 'unknown', reason: textOf(item.reason) })
  }
  return {
    status: textOf(record.status),
    phase: textOf(record.phase),
    total: numberOf(record.total) ?? 0,
    runnableTotal: numberOf(record.runnableTotal) ?? 0,
    runnableDone: numberOf(record.runnableDone) ?? 0,
    completedCount: numberOf(record.completedCount) ?? 0,
    partialCount: numberOf(record.partialCount) ?? 0,
    failedCount: numberOf(record.failedCount) ?? 0,
    skippedCount: numberOf(record.skippedCount) ?? 0,
    probedCount: numberOf(record.probedCount) ?? 0,
    currentAccountId: textOf(record.currentAccountId),
    runningAccountIds: arrayOf(record.runningAccountIds)
      .map(id => typeof id === 'string' ? id : '')
      .filter(id => id !== ''),
    concurrency: numberOf(record.concurrency) ?? 0,
    error: textOf(record.error),
    items,
  }
}
