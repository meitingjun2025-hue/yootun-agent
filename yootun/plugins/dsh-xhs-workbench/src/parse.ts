/**
 * 数据中心采集解析层（实施单 1130 §2.6 规则 R1–R14 的纯函数实现，输入为
 * 创作者中心接口响应的 JSON 结构；样本契约见 tests/fixtures/creator-api/
 * OVERVIEW.md）：
 *
 * R1 毫秒时间戳按 Asia/Shanghai 取自然日；R2 解析器不依赖序列方向、按 date
 * 对齐到 day 且同 day 以最后一次出现为准；R3 计数类取 count、三个比率类取
 * count_with_double（缺失退 count）；R4 同 day 多列表合并、缺失不补 0、只保留
 * `day < 今天(Asia/Shanghai)` 的行（R14：今天由设备端丢弃）；R5 `type` 1→normal
 * 2→video 其他 null 记缺口；R6 `analyze/list` 的 coverClickRate 为 0..1 小数
 * 上报 ×100（`note/base` 的已为百分数，第 3 单接入时另行定义常量不乘）；R7
 * 缺失不补 0（载荷省略该键）；R8 `post_time` 缺失行不入库计数；R9/R10 翻页
 * 范围与终止；R11 `success === true && code === 0` 为成功、`code === -1` 会话
 * 失效、其他非零采集失败。
 * @module
 */

/** 会话失效业务码（R11：creator 接口 `code === -1`）。 */
export const SESSION_EXPIRED_BUSINESS_CODE = -1

/** 采集范围起点（与抖音同字面量；服务端 publishSince 逐字节校验）。 */
export const WORK_PUBLISH_SINCE_ISO = '2026-05-31T16:00:00Z'

/** 采集范围起点的毫秒时间戳（analyze/list 的 post_begin_time 参数值）。 */
export const WORK_PUBLISH_SINCE_MS = Date.parse(WORK_PUBLISH_SINCE_ISO)

/** analyze/list 单页大小（首次联调值；接口拒绝或截断时经配置退 20）。 */
export const ANALYZE_PAGE_SIZE = 50

/** note_infos[].type → note_type 映射（样本只有 1=图文；2=视频待真机核对）。 */
export const NOTE_TYPE_MAP: Readonly<Record<number, 'normal' | 'video'>> = Object.freeze({ 1: 'normal', 2: 'video' })

/** 笔记详情页 URL 前缀（入库载荷 url 由设备端按 id 构造）。 */
export const COVER_URL_BASE = 'https://www.xiaohongshu.com/explore/'

/** analyze/list 的 coverClickRate 单位换算：0..1 小数 → 百分数（样本 0.118 → 页面 11.8%）。 */
export const ANALYZE_COVER_CLICK_RATE_SCALE = 100

/** 上海语义日（YYYY-MM-DD；毫秒时间戳 → Asia/Shanghai 自然日）。 */
export function shanghaiDayFromMs(ms: unknown): string | null {
  const num = typeof ms === 'number' ? ms : Number(ms)
  if (!Number.isFinite(num)) return null
  return new Date(num).toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' })
}

/** 上海今天（日度采集侧丢弃今天与未来行的参照；now 注入供测试）。 */
export function shanghaiTodayIso(now: () => number = Date.now): string {
  return shanghaiDayFromMs(now()) ?? '1970-01-01'
}

/**
 * 上海采集日 23:59:59.999 的毫秒时间戳（`analyze/list` 的 `post_end_time` 参数
 * 值；上海语义日 = shanghaiTodayIso 的次日 00:00 减 1 毫秒）。
 */
export function shanghaiDayEndMs(now: () => number = Date.now): number {
  return Date.parse(`${shanghaiTodayIso(now)}T00:00:00+08:00`) + 86_400_000 - 1
}

/** 对象守卫（非对象返回 null，调用方走兜底链）。 */
function recordOf(value: unknown): Record<string, unknown> | null {
  if (value === null || value === undefined || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

/** unknown[] → 对象行数组守卫（非对象行剔除）。 */
function objectsOf(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return []
  const rows: Record<string, unknown>[] = []
  for (const item of value) {
    const record = recordOf(item)
    if (record !== null) rows.push(record)
  }
  return rows
}

/**
 * 严格数值转换：缺失（null/undefined/''/布尔/非有限数）返回 null，不伪造成 0
 * （R7：绝不上报 0 冒充；合法 0 原样上报）。`-0` 收敛为 0。
 */
export function toNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null
  const num = Number(value)
  if (!Number.isFinite(num)) return null
  return num === 0 ? 0 : num
}

/** 截断整数；经 toNumber 判缺；`-0` 收敛为 0。 */
export function toInt(value: unknown): number | null {
  const num = toNumber(value)
  if (num === null) return null
  const truncated = Math.trunc(num)
  return truncated === 0 ? 0 : truncated
}

/** 非负整数（计数列 ge=0 守卫；负值是接口侧异常，返回 null 记缺口）。 */
function nonNegativeInt(value: unknown): number | null {
  const num = toInt(value)
  return num !== null && num >= 0 ? num : null
}

/** 非负数值取 2 位小数（时长/比率的 ge=0 守卫）。 */
function nonNegativeRound2(value: unknown): number | null {
  const num = toNumber(value)
  if (num === null || num < 0) return null
  return Math.round(num * 100) / 100
}

/** 百分数守卫（0..100；越界返回 null 记缺口，避免服务端整批拒绝）。 */
function pct0to100(value: unknown): number | null {
  const num = toNumber(value)
  if (num === null || num < 0 || num > 100) return null
  return Math.round(num * 100) / 100
}

/** 按 schema 边界收敛文本：超长截断；null/undefined 与空串返回 null；不 trim。 */
export function clampText(value: unknown, max: number): string | null {
  if (value === null || value === undefined) return null
  const text = String(value)
  if (text === '') return null
  return text.length > max ? text.slice(0, max) : text
}

/** http(s) URL 白名单化（头像/封面入库前的协议守卫）。 */
function httpUrlOrNull(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const candidate = value.trim()
  if (!/^https?:\/\//iu.test(candidate)) return null
  return candidate.slice(0, 2048)
}

/** 采集失败（稳定码 COLLECT_FAILED / SESSION_EXPIRED；由 collector 抛出）。 */
export class ParseCollectError extends Error {
  /** 稳定码（与 collector.CollectError.code 同一取值域）。 */
  readonly code: 'COLLECT_FAILED' | 'SESSION_EXPIRED'

  constructor(code: 'COLLECT_FAILED' | 'SESSION_EXPIRED', message: string) {
    super(message)
    this.name = 'ParseCollectError'
    this.code = code
  }
}

/** R11 业务码判定：creator 接口 `success === true && code === 0` 为成功。 */
export function isBusinessOk(payload: Record<string, unknown>): boolean {
  return payload.success === true && payload.code === 0
}

/**
 * R11 业务码 → 结果或抛错：`code === -1` → SESSION_EXPIRED；其他非零 →
 * COLLECT_FAILED。由 collector.signedFetchJson 在业务码判定处调用。
 */
export function requireBusinessOk(payload: Record<string, unknown>): void {
  if (isBusinessOk(payload)) return
  if (payload.code === SESSION_EXPIRED_BUSINESS_CODE) throw new ParseCollectError('SESSION_EXPIRED', `business code ${String(payload.code)}`)
  throw new ParseCollectError('COLLECT_FAILED', `business code ${String(payload.code).slice(0, 32)}`)
}

/** analyze/list 单页解析的行（原始 note_infos 行的对象投影；id 缺失行剔除）。 */
export interface AnalyzeListPage {
  works: Record<string, unknown>[]
  /** 服务端总数（data.total；缺失为 null）。 */
  total: number | null
  /** 下一页（R10：`page_num × page_size >= total` 时为 null；total 缺失时 null）。 */
  nextPage: number | null
  /** 原始行数（含被剔除的无 id 行；进度与终止判定用）。 */
  rawCount: number
}

/**
 * `note/analyze/list` 单页解析（R10/R11）：业务码由调用方先行判定；`data.total`
 * 直读；给定了本页 pageNum/pageSize 时按 R10 计算 nextPage，否则 null（终止由
 * 空页判定兜底）。id 缺失行不入 works（rawCount 仍按原始行数）。
 * @param raw - the parsed business payload（`{success, code, data}`）.
 * @param options - 本页翻页参数（R10 终止条件计算）。
 * @returns the page projection.
 * @throws {ParseCollectError} `data.note_infos` 非数组（结构漂移 fail-loud）。
 */
export function parseAnalyzeListPage(raw: unknown, options: { pageNum?: number; pageSize?: number } = {}): AnalyzeListPage {
  const payload = recordOf(raw)
  if (payload === null) throw new ParseCollectError('COLLECT_FAILED', 'analyze/list response is not an object')
  const data = recordOf(payload.data)
  if (data === null || !Array.isArray(data.note_infos)) {
    throw new ParseCollectError('COLLECT_FAILED', 'analyze/list data.note_infos is not an array')
  }
  const rows = objectsOf(data.note_infos)
  const works = rows.filter(row => {
    const id = row.id !== undefined && row.id !== null ? String(row.id).trim() : ''
    return id !== ''
  })
  const total = nonNegativeInt(data.total)
  let nextPage: number | null = null
  const { pageNum, pageSize } = options
  if (total !== null && pageNum !== undefined && pageSize !== undefined && pageNum >= 1 && pageSize >= 1) {
    nextPage = pageNum * pageSize < total ? pageNum + 1 : null
  }
  return { works, total, nextPage, rawCount: rows.length }
}

/** 设备端缺口信封（R13 词表由服务端收口；设备端只产 not_exposed）。 */
type DataGap = Record<string, { reason: string; at: string }>

/**
 * analyze/list 行 → 入库载荷（§2.5 映射；R5/R6/R7）：字段缺失时省略该键（服务
 * 置 NULL 记 not_exposed），`type` 非法映射为 null 并显式记 data_gap.note_type。
 * @param row - one `note_infos[]` row.
 * @param options - observedAt（data_gap 时刻，缺省当前时刻）。
 * @returns the ingest payload, or null when the row carries no usable id.
 */
export function mapAnalyzeWork(row: unknown, options: { observedAt?: string } = {}): ({ work_id: string } & Record<string, unknown>) | null {
  const record = recordOf(row)
  if (record === null) return null
  const workId = record.id !== undefined && record.id !== null ? String(record.id).trim() : ''
  if (workId === '') return null
  const observedAt = options.observedAt ?? new Date().toISOString()
  const payload: { work_id: string } & Record<string, unknown> = { work_id: workId }
  const title = clampText(record.title, 1024)
  if (title !== null) payload.title = title
  payload.url = `${COVER_URL_BASE}${workId}`
  const coverUrl = httpUrlOrNull(record.cover_url)
  if (coverUrl !== null) payload.cover_url = coverUrl
  // R5：type 1→normal、2→video、其他 null + data_gap.note_type = not_exposed。
  const mappedType = typeof record.type === 'number' ? NOTE_TYPE_MAP[record.type] : undefined
  const gaps: DataGap = {}
  if (mappedType !== undefined) payload.note_type = mappedType
  else gaps.note_type = { reason: 'not_exposed', at: observedAt }
  // R8 的入界判定在 filterInRange；此处只做毫秒 → ISO 换算。
  const postTimeMs = toNumber(record.post_time)
  if (postTimeMs !== null) payload.publish_time = new Date(postTimeMs).toISOString()
  const counterPairs: Array<[key: string, source: string]> = [
    ['imp_count', 'imp_count'],
    ['view_count', 'read_count'],
    ['like_count', 'like_count'],
    ['collect_count', 'fav_count'],
    ['comment_count', 'comment_count'],
    ['share_count', 'share_count'],
    ['danmaku_count', 'danmaku_count'],
    ['fans_gain_count', 'increase_fans_count'],
  ]
  for (const [key, source] of counterPairs) {
    const value = nonNegativeInt(record[source])
    if (value !== null) payload[key] = value
  }
  const avgViewTime = nonNegativeRound2(record.view_time_avg)
  if (avgViewTime !== null) payload.avg_view_time_s = avgViewTime
  // R6：coverClickRate 是 0..1 小数（样本 0.118 → 页面 11.8%），×100 后上报。
  const coverClickRate = toNumber(record.coverClickRate)
  if (coverClickRate !== null) {
    const pct = pct0to100(coverClickRate * ANALYZE_COVER_CLICK_RATE_SCALE)
    if (pct !== null) payload.cover_click_rate_pct = pct
  }
  if (Object.keys(gaps).length > 0) payload.data_gap = gaps
  return payload
}

/** 范围过滤结果（R8/R9 计数透传进度事件）。 */
export interface FilterInRangeResult {
  kept: ({ work_id: string } & Record<string, unknown>)[]
  outOfRangeCount: number
  missingPublishTimeCount: number
}

/**
 * 采集范围过滤（R8/R9）：`post_time` 缺失/非法行计数不入库（无法判定是否在
 * 范围内）；早于范围起点的行计入 outOfRangeCount。
 * @param works - mapped ingest payloads（须含 post_time 已换算的 publish_time）.
 * @param sinceIso - 范围起点 ISO（缺省 {@linkcode WORK_PUBLISH_SINCE_ISO}）。
 * @returns kept + 两个计数。
 */
export function filterInRange(works: Array<Record<string, unknown>>, sinceIso: string = WORK_PUBLISH_SINCE_ISO): FilterInRangeResult {
  const sinceMs = Date.parse(sinceIso)
  const kept: ({ work_id: string } & Record<string, unknown>)[] = []
  let outOfRangeCount = 0
  let missingPublishTimeCount = 0
  for (const work of works) {
    const publishTime = typeof work.publish_time === 'string' ? Date.parse(work.publish_time) : Number.NaN
    if (!Number.isFinite(publishTime)) {
      missingPublishTimeCount += 1
      continue
    }
    if (publishTime < sinceMs) {
      outOfRangeCount += 1
      continue
    }
    kept.push(work as { work_id: string } & Record<string, unknown>)
  }
  return { kept, outOfRangeCount, missingPublishTimeCount }
}

/** 账号日度单行（snake 列名直投服务端 XhsAccountMetricDailyItem；R7 缺失省略键）。 */
export type AccountMetricDailyRow = { day: string } & Record<string, unknown>

/** 粉丝日度单行（snake 列名直投服务端 XhsFansDailyItem）。 */
export type FansDailyRow = { day: string } & Record<string, unknown>

/** 粉丝画像单类分布行（只取 title/value/color，丢 set_*）。 */
export interface FansPortraitItem {
  title: string
  value: number
  color: string | null
}

/** 粉丝画像载荷（直投服务端 XhsFansProfilePayload；四类全缺返回 null）。 */
export interface FansProfilePayload {
  gender: FansPortraitItem[] | null
  age: FansPortraitItem[] | null
  city: FansPortraitItem[] | null
  interest: FansPortraitItem[] | null
}

/** 账号日度计数类列表 → 列名（R3：取 count）。 */
const ACCOUNT_METRIC_COUNT_LISTS: Readonly<Array<readonly [listName: string, column: string]>> = Object.freeze([
  ['impl_count_list', 'imp_count'],
  ['view_list', 'view_count'],
  ['like_list', 'like_count'],
  ['collect_list', 'collect_count'],
  ['comment_list', 'comment_count'],
  ['share_list', 'share_count'],
  ['danmaku_list', 'danmaku_count'],
  ['quote_list', 'quote_count'],
  ['rise_fans_list', 'rise_fans_count'],
  ['loss_fans_count_list', 'loss_fans_count'],
  ['publish_note_num_list', 'publish_note_num'],
  ['publish_normal_note_num_list', 'publish_normal_note_num'],
  ['publish_video_note_num_list', 'publish_video_note_num'],
  ['home_view_list', 'home_view_count'],
])

/** 账号日度比率类列表 → 列名（R3：取 count_with_double，缺失/null 退 count）。 */
const ACCOUNT_METRIC_DOUBLE_LISTS: Readonly<Array<readonly [listName: string, column: string]>> = Object.freeze([
  ['avg_view_time_list', 'avg_view_time_s'],
  ['cover_click_rate_list', 'cover_click_rate_pct'],
  ['video_full_view_rate_list', 'video_full_view_rate_pct'],
])

/** 按日序列单点取值（R3）：比率类优先 count_with_double（缺失/null 退 count）。 */
function pointValue(point: Record<string, unknown>, preferDouble: boolean): number | null {
  if (preferDouble) {
    const double = toNumber(point.count_with_double)
    if (double !== null) return double
  }
  return toNumber(point.count)
}

/** parseAccountBase 的结果。 */
export interface AccountBaseResult {
  metrics: AccountMetricDailyRow[]
}

/**
 * `account/base` 解析（R1–R4）：`data.thirty.*_list` 按日对齐合并；不依赖序列
 * 方向（倒序输入按 day 升序输出）；同 day 同列以最后一次出现为准；缺失列表的
 * day 对应列省略（不补 0）；`day >= 今天(Asia/Shanghai)` 的行丢弃（R4/R14，
 * todayIso 注入供测试）。net_rise_fans_count 可负，其余计数列负值该列省略。
 * @param raw - the parsed business payload.
 * @param options - todayIso 接缝（缺省真实时钟的上海今天）。
 * @returns metrics rows sorted by day ascending.
 */
export function parseAccountBase(raw: unknown, options: { todayIso?: string } = {}): AccountBaseResult {
  const payload = recordOf(raw)
  const data = payload === null ? null : recordOf(payload.data)
  const thirty = data === null ? null : recordOf(data.thirty)
  const today = options.todayIso ?? shanghaiTodayIso()
  if (thirty === null) return { metrics: [] }
  /** day → 行（输入行顺序内后写覆盖先写，R2 同 day 以最后一次出现为准）。 */
  const byDay = new Map<string, Record<string, unknown>>()
  const applyList = (listName: string, column: string, preferDouble: boolean, nonNegativeOnly: boolean): void => {
    const list = Array.isArray(thirty[listName]) ? thirty[listName] as unknown[] : []
    for (const item of list) {
      const point = recordOf(item)
      if (point === null) continue
      const day = shanghaiDayFromMs(point.date)
      if (day === null) continue
      if (day >= today) continue
      const value = pointValue(point, preferDouble)
      if (value === null || (nonNegativeOnly && value < 0)) continue
      const row = byDay.get(day) ?? { day }
      row[column] = value
      byDay.set(day, row)
    }
  }
  for (const [listName, column] of ACCOUNT_METRIC_COUNT_LISTS) applyList(listName, column, false, true)
  // net_rise_fans_count 可负：单独解析，不施加 ge=0 过滤。
  applyList('net_rise_fans_count_list', 'net_rise_fans_count', false, false)
  for (const [listName, column] of ACCOUNT_METRIC_DOUBLE_LISTS) applyList(listName, column, true, false)
  const metrics = [...byDay.values()]
    .map(row => row as AccountMetricDailyRow)
    .sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0))
  return { metrics }
}

/** parseFansOverall 的结果（daily + summary；summary.fanCount 供 account_save）。 */
export interface FansOverallResult {
  daily: FansDailyRow[]
  summary: { fanCount: number | null; rise: number | null; loss: number | null } | null
}

/**
 * `fans/overall_new` 解析（R1–R4）：`data.thirty.{fans,rise_fans,leave_fans}_list`
 * 按日对齐（正序输入亦按 day 升序输出）；`day >= 今天` 丢弃；summary 取
 * `thirty.{fans_count,rise_fans_count,leave_fans_count}`（缺失为 null；三段全缺
 * 时 summary 为 null）。
 */
export function parseFansOverall(raw: unknown, options: { todayIso?: string } = {}): FansOverallResult {
  const payload = recordOf(raw)
  const data = payload === null ? null : recordOf(payload.data)
  const thirty = data === null ? null : recordOf(data.thirty)
  const today = options.todayIso ?? shanghaiTodayIso()
  if (thirty === null) return { daily: [], summary: null }
  const byDay = new Map<string, Record<string, unknown>>()
  const pairs: Readonly<Array<readonly [listName: string, column: string]>> = Object.freeze([
    ['fans_list', 'fans_count'],
    ['rise_fans_list', 'rise_fans_count'],
    ['leave_fans_list', 'leave_fans_count'],
  ])
  for (const [listName, column] of pairs) {
    const list = Array.isArray(thirty[listName]) ? thirty[listName] as unknown[] : []
    for (const item of list) {
      const point = recordOf(item)
      if (point === null) continue
      const day = shanghaiDayFromMs(point.date)
      if (day === null) continue
      if (day >= today) continue
      const value = nonNegativeInt(point.count)
      if (value === null) continue
      const row = byDay.get(day) ?? { day }
      row[column] = value
      byDay.set(day, row)
    }
  }
  const fanCount = nonNegativeInt(thirty.fans_count)
  const rise = nonNegativeInt(thirty.rise_fans_count)
  const loss = nonNegativeInt(thirty.leave_fans_count)
  const summary = fanCount === null && rise === null && loss === null
    ? null
    : { fanCount, rise, loss }
  const daily = [...byDay.values()]
    .map(row => row as FansDailyRow)
    .sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0))
  return { daily, summary }
}

/** 单类画像分布解析：title 必填、value 非负、color ≤16；行内剔除不合格行。 */
function portraitBlock(value: unknown, maxItems: number): FansPortraitItem[] | null {
  if (!Array.isArray(value)) return null
  const rows: FansPortraitItem[] = []
  for (const item of value) {
    const record = recordOf(item)
    if (record === null) continue
    const title = clampText(record.title, 64)
    const num = toNumber(record.value)
    if (title === null || num === null || num < 0) continue
    rows.push({ title, value: num, color: clampText(record.color, 16) })
    if (rows.length >= maxItems) break
  }
  return rows.length > 0 ? rows : null
}

/**
 * `fans_portrait_new` 解析：只取 `data.{gender,age,city,interest}[]` 的
 * title/value/color（丢 set_* 等）；每类 ≤32（服务端 schema 上限）；四类全缺
 * 返回 null（本次未暴露，调用方不携带该段）。
 */
export function parseFansPortrait(raw: unknown): FansProfilePayload | null {
  const payload = recordOf(raw)
  const data = payload === null ? null : recordOf(payload.data)
  if (data === null) return null
  const result: FansProfilePayload = {
    gender: portraitBlock(data.gender, 32),
    age: portraitBlock(data.age, 32),
    city: portraitBlock(data.city, 32),
    interest: portraitBlock(data.interest, 32),
  }
  const hasAny = Object.values(result).some(block => block !== null)
  return hasAny ? result : null
}

/** parseUserInfo 的结果（账号标识与展示字段；fanCount 接口不提供）。 */
export interface UserInfoResult {
  accountId: string
  nickname: string | null
  avatar: string | null
  redId: string | null
}

/**
 * `user/info` 解析：`data.userId` 必填（缺失返回 null）；userName / userAvatar /
 * redId 原样（avatar 经 http(s) 白名单）。
 */
export function parseUserInfo(raw: unknown): UserInfoResult | null {
  const payload = recordOf(raw)
  const data = payload === null ? null : recordOf(payload.data)
  if (data === null) return null
  const accountId = typeof data.userId === 'string' && data.userId.trim() !== '' ? data.userId.trim() : null
  if (accountId === null) return null
  return {
    accountId: accountId.slice(0, 80),
    nickname: clampText(data.userName, 256),
    avatar: httpUrlOrNull(data.userAvatar),
    redId: clampText(data.redId, 64),
  }
}

// ---- 单篇作品详情（1201 详情采集单；输入为 note/base 与 note/audience/* 响应）----

/** `note/base` 顶层累计 KPI（camelCase 直投详情批次契约；缺失键省略 = 服务端 NULL）。 */
export interface NoteKpi {
  impCount?: number
  viewCount?: number
  likeCount?: number
  commentCount?: number
  collectCount?: number
  shareCount?: number
  riseFansCount?: number
  interactionCount?: number
  viewTimeAvgS?: number
  coverClickRatePct?: number
  fullViewRatePct?: number
}

/** `note/base` 粉丝维度对比（`*_with_fans` 百分数；缺失键省略）。 */
export interface NoteFans {
  impRateWithFans?: number
  viewRateWithFans?: number
  likeRateWithFans?: number
  commentRateWithFans?: number
  collectRateWithFans?: number
  shareRateWithFans?: number
  interactionRateWithFans?: number
  coverClickRateWithFans?: number
  viewTimeAvgWithFans?: number
}

/** 观看按天日增量单点（day 为 YYYY-MM-DD 上海语义日；viewCount 为当日增量）。 */
export interface ViewDailyPoint {
  day: string
  viewCount: number
}

/** parseNoteBase 的结果（notePostDays = `note_post_days`，非负；-1/缺失为 null）。 */
export interface NoteBaseResult {
  kpi: NoteKpi
  fans: NoteFans
  viewDaily: ViewDailyPoint[]
  notePostDays: number | null
}

/** 观看来源单类分来源指标（计数 + 比率；缺失键省略）。 */
export interface AudienceSourceInfo {
  impCount?: number
  viewCount?: number
  likeCount?: number
  collectCount?: number
  commentCount?: number
  interactionCount?: number
  clickRatePct?: number
  impRatePct?: number
  viewRatePct?: number
  interactionRatePct?: number
  viewTimeAvgS?: number
}

/** 观看来源单类（info = 分来源指标；「其他来源」无 info 键 → null）。 */
export interface AudienceSourceItem {
  sourceType: number
  title: string
  valuePct: number
  info: AudienceSourceInfo | null
}

/** parseAudienceSource 的结果（no_data=true → viewSource 空数组）。 */
export interface AudienceSourceResult {
  viewSource: AudienceSourceItem[]
  /** `data.last_update_time`（毫秒 → ISO）；缺失为 null。 */
  sourceUpdatedAt: string | null
}

/** parseAudienceSourceDetail 的结果（四维画像，与粉丝画像同构；空维度为 null）。 */
export interface AudienceSourceDetailResult {
  gender: FansPortraitItem[] | null
  age: FansPortraitItem[] | null
  city: FansPortraitItem[] | null
  interest: FansPortraitItem[] | null
}

/** 真实月日校验（按目标年历，含闰年；推年产出日期前的守卫）。 */
function isRealMonthDay(year: number, mmdd: string): boolean {
  const match = /^(\d{2})-(\d{2})$/.exec(mmdd)
  if (match === null) return false
  const month = Number(match[1])
  const day = Number(match[2])
  if (month < 1 || month > 12 || day < 1) return false
  return day <= new Date(Date.UTC(year, month, 0)).getUTCDate()
}

/**
 * 按天序列单点的语义日：`date` 实测为毫秒时间戳（上海日直换）；字符串形态
 * `"MM-DD HH:mm"` 不带年份，按 `note_info.post_time` 推年——月日 ≥ 发布日取发
 * 布年，早于发布日取发布年 + 1（跨年）。post_time 缺失或月日非真实日期时该行
 * 记缺口丢弃。
 */
function viewDailyDay(point: Record<string, unknown>, postTimeMs: number | null): string | null {
  if (typeof point.date === 'number' && Number.isFinite(point.date)) return shanghaiDayFromMs(point.date)
  if (typeof point.date !== 'string' || postTimeMs === null) return null
  const match = /^(\d{2})-(\d{2})/.exec(point.date.trim())
  const postDay = shanghaiDayFromMs(postTimeMs)
  if (match === null || postDay === null) return null
  const mmdd = `${match[1]}-${match[2]}`
  const year = Number(postDay.slice(0, 4))
  const resolvedYear = mmdd >= postDay.slice(5) ? year : year + 1
  if (!isRealMonthDay(resolvedYear, mmdd)) return null
  return `${resolvedYear}-${mmdd}`
}

/**
 * `note/base` 解析（1201 实施单 §2 字段口径）：顶层累计 KPI 与 `*_with_fans`
 * 粉丝对比、`day.view_list` 观看按天日增量（同 day 以最后一次出现为准；只更新
 * 到发布后第 14 天，接口不给今天行）、`note_post_days`。刚发布的空态
 * （`note_post_days=-1`、无 `day` 键）返回空 viewDaily；暂无指标的 `-1` 占位按
 * 负值记缺口不透传。响应无互动量直发字段：`interactionCount` 优先取
 * `interaction_count`，缺失取 赞+评+藏+享 之和（四项全有才求和）。
 * @param raw - the parsed business payload（`{success, code, data}`）.
 * @returns the detail projection.
 * @throws {ParseCollectError} `data` 非对象（结构漂移 fail-loud：静默空态会把
 *   接口故障伪装成「刚发布无数据」）。
 */
export function parseNoteBase(raw: unknown): NoteBaseResult {
  const payload = recordOf(raw)
  const data = payload === null ? null : recordOf(payload.data)
  if (data === null) throw new ParseCollectError('COLLECT_FAILED', 'note/base response data is not an object')
  const kpi: NoteKpi = {}
  const counters: Array<[key: keyof NoteKpi, source: string]> = [
    ['impCount', 'impl_count'],
    ['viewCount', 'view_count'],
    ['likeCount', 'like_count'],
    ['commentCount', 'comment_count'],
    ['collectCount', 'collect_count'],
    ['shareCount', 'share_count'],
    ['riseFansCount', 'rise_fans_count'],
  ]
  for (const [key, source] of counters) {
    const value = nonNegativeInt(data[source])
    if (value !== null) kpi[key] = value
  }
  // interactionCount：优先直发字段；实测样本无该键 → 赞+评+藏+享之和（四项全
  // 有才求和，任一缺失记缺口不编造部分和）。
  const directInteraction = nonNegativeInt(data.interaction_count)
  if (directInteraction !== null) {
    kpi.interactionCount = directInteraction
  } else {
    const parts = [data.like_count, data.comment_count, data.collect_count, data.share_count].map(nonNegativeInt)
    if (parts.every(part => part !== null)) {
      kpi.interactionCount = (parts[0] ?? 0) + (parts[1] ?? 0) + (parts[2] ?? 0) + (parts[3] ?? 0)
    }
  }
  const viewTimeAvg = nonNegativeRound2(data.view_time_avg)
  if (viewTimeAvg !== null) kpi.viewTimeAvgS = viewTimeAvg
  const coverClickRate = pct0to100(data.cover_click_rate)
  if (coverClickRate !== null) kpi.coverClickRatePct = coverClickRate
  const fullViewRate = pct0to100(data.full_view_rate)
  if (fullViewRate !== null) kpi.fullViewRatePct = fullViewRate
  const fans: NoteFans = {}
  const fanPairs: Array<[key: keyof NoteFans, source: string]> = [
    ['impRateWithFans', 'impl_count_rate_with_fans'],
    ['viewRateWithFans', 'view_rate_with_fans'],
    ['likeRateWithFans', 'like_rate_with_fans'],
    ['commentRateWithFans', 'comment_rate_with_fans'],
    ['collectRateWithFans', 'collect_rate_with_fans'],
    ['shareRateWithFans', 'share_rate_with_fans'],
    ['interactionRateWithFans', 'interaction_rate_with_fans'],
    ['coverClickRateWithFans', 'cover_click_rate_with_fans'],
    ['viewTimeAvgWithFans', 'view_time_avg_with_fans'],
  ]
  for (const [key, source] of fanPairs) {
    const value = pct0to100(data[source])
    if (value !== null) fans[key] = value
  }
  const postTimeMs = toNumber(recordOf(data.note_info)?.post_time)
  const day = recordOf(data.day)
  const viewDaily: ViewDailyPoint[] = []
  if (day !== null) {
    const byDay = new Map<string, number>()
    for (const point of objectsOf(Array.isArray(day.view_list) ? day.view_list : [])) {
      const resolved = viewDailyDay(point, postTimeMs)
      const value = nonNegativeInt(point.count)
      if (resolved === null || value === null) continue
      byDay.set(resolved, value)
    }
    for (const [dayKey, viewCount] of byDay) viewDaily.push({ day: dayKey, viewCount })
    viewDaily.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0))
  }
  const notePostDays = nonNegativeInt(data.note_post_days)
  return { kpi, fans, viewDaily, notePostDays }
}

/**
 * `note/audience/source` 解析：`data.source[]` 的 `source_type`（int ≥0）与
 * `value_with_double`（缺失退 `value`，0..100 守卫）必填——缺 `sourceType` 或
 * `valuePct` 的行丢弃（服务端 schema 非空约束，含 null 行会让整批 ≤50 篇被拒，
 * 且无来源类型或占比的行无法展示）；`info` 分来源指标，「其他来源」（无 `info`
 * 键）的 info 为 null；`no_data=true` 或 source 缺失返回空列表。
 * `sourceUpdatedAt` ← `data.last_update_time`（毫秒 → ISO）。
 */
export function parseAudienceSource(raw: unknown): AudienceSourceResult {
  const payload = recordOf(raw)
  const data = payload === null ? null : recordOf(payload.data)
  if (data === null || data.no_data === true) return { viewSource: [], sourceUpdatedAt: null }
  const lastUpdateMs = toNumber(data.last_update_time)
  const sourceUpdatedAt = lastUpdateMs !== null ? new Date(lastUpdateMs).toISOString() : null
  const viewSource: AudienceSourceItem[] = []
  for (const row of objectsOf(data.source)) {
    const title = clampText(row.title, 64)
    if (title === null) continue
    const sourceType = toInt(row.source_type)
    const valuePct = pct0to100(row.value_with_double) ?? pct0to100(row.value)
    if (sourceType === null || sourceType < 0 || valuePct === null) continue
    const infoRecord = recordOf(row.info)
    let info: AudienceSourceInfo | null = null
    if (infoRecord !== null) {
      info = {}
      const infoCounters: Array<[key: keyof AudienceSourceInfo, source: string]> = [
        ['impCount', 'imp_count'],
        ['viewCount', 'view_count'],
        ['likeCount', 'like_count'],
        ['collectCount', 'collect_count'],
        ['commentCount', 'comment_count'],
        ['interactionCount', 'interaction_count'],
      ]
      for (const [key, source] of infoCounters) {
        const value = nonNegativeInt(infoRecord[source])
        if (value !== null) info[key] = value
      }
      const infoRates: Array<[key: keyof AudienceSourceInfo, source: string]> = [
        ['clickRatePct', 'click_rate'],
        ['impRatePct', 'imp_rate'],
        ['viewRatePct', 'view_rate'],
        ['interactionRatePct', 'interaction_rate'],
      ]
      for (const [key, source] of infoRates) {
        const value = pct0to100(infoRecord[source])
        if (value !== null) info[key] = value
      }
      const infoViewTime = nonNegativeRound2(infoRecord.view_time_avg)
      if (infoViewTime !== null) info.viewTimeAvgS = infoViewTime
    }
    viewSource.push({ sourceType, title, valuePct, info })
  }
  return { viewSource, sourceUpdatedAt }
}

/**
 * `note/audience/source/detail` 解析：`data.{gender,age,city,interest}[]` 的
 * title/value/color（与 `fans_portrait_new` 同构；每类 ≤32）；四维独立收敛，
 * 空维度为 null。
 */
export function parseAudienceSourceDetail(raw: unknown): AudienceSourceDetailResult {
  const payload = recordOf(raw)
  const data = payload === null ? null : recordOf(payload.data)
  if (data === null) return { gender: null, age: null, city: null, interest: null }
  return {
    gender: portraitBlock(data.gender, 32),
    age: portraitBlock(data.age, 32),
    city: portraitBlock(data.city, 32),
    interest: portraitBlock(data.interest, 32),
  }
}

// ---- 账号级观众快照（1201 单 C2；输入为 datacenter/audience/source/account 与 audience/view/periods 响应）----

/** 账号级观看来源每窗口上限（服务端 ingest_daily schema ≤32）。 */
export const ACCOUNT_AUDIENCE_SOURCE_MAX_ITEMS = 32

/** 账号级观看时段每窗口上限（24 小时分布）。 */
export const ACCOUNT_VIEW_PERIODS_MAX_ITEMS = 24

/** 账号级观看来源单切片（直投 ingest_daily `viewSource[]`；`source_type` 非法行丢弃）。 */
export interface AudienceSourceSlice {
  sourceType: number
  title: string
  valuePct: number
  color: string | null
}

/** parseAccountAudienceSource 的结果（两窗口切片 + 四个窗口日期，毫秒 → 上海语义日）。 */
export interface AccountAudienceSourceResult {
  seven: AudienceSourceSlice[]
  thirty: AudienceSourceSlice[]
  sevenBeginDay: string | null
  sevenEndDay: string | null
  thirtyBeginDay: string | null
  thirtyEndDay: string | null
}

/** 账号级观看时段单点（`start_point` 0..23 / `end_point` 1..24；越界行丢弃）。 */
export interface AccountViewPeriodPoint {
  startHour: number
  endHour: number
  viewCount: number
}

/** parseAccountViewPeriods 的结果（两窗口 24 小时分布 + 四个窗口日期）。 */
export interface AccountViewPeriodsResult {
  seven: AccountViewPeriodPoint[]
  thirty: AccountViewPeriodPoint[]
  sevenBeginDay: string | null
  sevenEndDay: string | null
  thirtyBeginDay: string | null
  thirtyEndDay: string | null
}

/** ingest_daily `audienceSnapshots[]` 单窗口（服务端 `XhsAccountAudienceSnapshot` 同形）。 */
export interface AccountAudienceSnapshot {
  window: 'seven' | 'thirty'
  windowBeginDay: string
  windowEndDay: string
  viewSource: AudienceSourceSlice[]
  viewPeriods: AccountViewPeriodPoint[]
}

/** 颜色守卫：缺失或长度 >16 置 null（截断会产生伪造的部分颜色值，不如整体置空）。 */
function colorOrNull(value: unknown): string | null {
  return typeof value === 'string' && value !== '' && value.length <= 16 ? value : null
}

/** 窗口时间戳（毫秒）→ 上海语义日（缺失/非法为 null；null 直传 shanghaiDayFromMs 会被 Number() 收敛成 0 伪日）。 */
function audienceWindowDay(ms: unknown): string | null {
  const num = toNumber(ms)
  return num !== null ? shanghaiDayFromMs(num) : null
}

/** 四个窗口时间戳（毫秒）→ 上海语义日（缺失/非法为 null）。 */
function audienceWindowDays(data: Record<string, unknown>): Pick<AccountAudienceSourceResult, 'sevenBeginDay' | 'sevenEndDay' | 'thirtyBeginDay' | 'thirtyEndDay'> {
  return {
    sevenBeginDay: audienceWindowDay(data.seven_begin_time),
    sevenEndDay: audienceWindowDay(data.seven_end_time),
    thirtyBeginDay: audienceWindowDay(data.thirty_begin_time),
    thirtyEndDay: audienceWindowDay(data.thirty_end_time),
  }
}

/** 单窗口观看来源切片解析：title/value/sourceType 任一非法丢行（服务端非空约束）；≤32 项。 */
function audienceSourceBlock(value: unknown): AudienceSourceSlice[] {
  const rows: AudienceSourceSlice[] = []
  for (const record of objectsOf(value)) {
    const title = clampText(record.title, 64)
    const valuePct = pct0to100(record.value)
    const sourceType = toInt(record.source_type)
    if (title === null || valuePct === null || sourceType === null || sourceType < 0) continue
    rows.push({ sourceType, title, valuePct, color: colorOrNull(record.color) })
    if (rows.length >= ACCOUNT_AUDIENCE_SOURCE_MAX_ITEMS) break
  }
  return rows
}

/** 单窗口 24 小时分布解析：起点/终点/计数任一越界丢行；≤24 项。 */
function viewPeriodsBlock(value: unknown): AccountViewPeriodPoint[] {
  const rows: AccountViewPeriodPoint[] = []
  for (const record of objectsOf(value)) {
    const startHour = toInt(record.start_point)
    const endHour = toInt(record.end_point)
    const viewCount = nonNegativeInt(record.count)
    if (startHour === null || startHour < 0 || startHour > 23) continue
    if (endHour === null || endHour < 1 || endHour > 24) continue
    if (viewCount === null) continue
    rows.push({ startHour, endHour, viewCount })
    if (rows.length >= ACCOUNT_VIEW_PERIODS_MAX_ITEMS) break
  }
  return rows
}

/**
 * `datacenter/audience/source/account` 解析：`data.{seven,thirty}[]` 的
 * `source_type`（int ≥0）/`title`/`value`（0..100）必填——任一缺失或越界的行
 * 丢弃（服务端 ingest_daily schema 非空约束，null 行会让整批被拒）；`color`
 * 缺失或长度 >16 置 null；`*_begin_time` / `*_end_time` 毫秒 → 上海语义日
 * （缺失为 null）。窗口列表缺失宽容为空（与 `parseAudienceSource` 的 no_data
 * 口径一致），`data` 非对象为结构漂移 fail-loud。
 * @param raw - the parsed business payload（`{success, code, data}`）.
 * @returns the account audience source projection.
 * @throws {ParseCollectError} `data` 非对象。
 */
export function parseAccountAudienceSource(raw: unknown): AccountAudienceSourceResult {
  const payload = recordOf(raw)
  const data = payload === null ? null : recordOf(payload.data)
  if (data === null) throw new ParseCollectError('COLLECT_FAILED', 'audience/source/account response data is not an object')
  return {
    seven: audienceSourceBlock(data.seven),
    thirty: audienceSourceBlock(data.thirty),
    ...audienceWindowDays(data),
  }
}

/**
 * `audience/view/periods` 解析：`data.{seven,thirty}[]` 的 `start_point`
 * （0..23）/`end_point`（1..24）/`count`（非负整数）任一越界丢行；≤24 项；
 * 四个窗口时间戳与 `parseAccountAudienceSource` 同口径。`data` 非对象为结构
 * 漂移 fail-loud。
 * @param raw - the parsed business payload（`{success, code, data}`）.
 * @returns the account view periods projection.
 * @throws {ParseCollectError} `data` 非对象。
 */
export function parseAccountViewPeriods(raw: unknown): AccountViewPeriodsResult {
  const payload = recordOf(raw)
  const data = payload === null ? null : recordOf(payload.data)
  if (data === null) throw new ParseCollectError('COLLECT_FAILED', 'audience/view/periods response data is not an object')
  return {
    seven: viewPeriodsBlock(data.seven),
    thirty: viewPeriodsBlock(data.thirty),
    ...audienceWindowDays(data),
  }
}

/** 客户端结算状态（服务端按账本重算，仅参考；与抖音同语义）。 */
export function resolveClientStatus(options: {
  listComplete: boolean
  expected: number
  succeeded: number
  failed: number
}): 'completed' | 'partial' | 'failed' {
  if (!options.listComplete) return 'partial'
  if (options.succeeded === options.expected) return 'completed'
  if (options.expected > 0 && options.succeeded === 0) return 'failed'
  return 'partial'
}
