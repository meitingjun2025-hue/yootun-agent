/**
 * 小红书笔记基本数据采集（迁移旧 collector.js 全语义，设备端）：
 *
 * 无头复用该账号持久 Profile → 打开笔记管理页（页面加载签名 JS）→ 页面内调用
 * `window._webmsxyw` 生成 x-s/x-t → 签名 fetch posted 接口翻页（page 从 0 开始、
 * 响应 data.page 为下一页、notes 为空终止、翻页间隔 ≥1s）→ 采集结果落设备端
 * 本地快照文件（0600），不入库、不经 MCP 上报（Q10）。
 *
 * 采集实现契约（live 校准口径）：签名函数未暴露时 fail-loud（绝不静默当空列表）；
 * 字段映射 id→contentId、display_title→title、view_count→plays、likes→likes、
 * collected_count→collects、comments_count→comments、shared_count→shares、
 * visible_time（unix 秒）→publishedAt、type(normal|video)→noteType、sticky→置顶；
 * metrics 字段缺失记 dataGap 不补 0。
 * @module
 */
import { DEFAULT_BROWSER_CLOSE_TIMEOUT_MS, DEFAULT_LAUNCH_TIMEOUT_MS, browserCloseTimeoutMessage, closeContext, launchChrome, launchWithTimeout, type ChromeFactory } from './chrome.ts'
import { safeCode } from './errors.ts'
import {
  ANALYZE_PAGE_SIZE, filterInRange, mapAnalyzeWork, parseAccountAudienceSource, parseAccountBase, parseAccountViewPeriods,
  parseAnalyzeListPage, parseAudienceSource, parseAudienceSourceDetail, parseFansOverall, parseFansPortrait, parseNoteBase,
  requireBusinessOk, ParseCollectError, shanghaiDayEndMs, WORK_PUBLISH_SINCE_MS,
  type AccountAudienceSnapshot, type AccountAudienceSourceResult, type AccountMetricDailyRow,
  type AccountViewPeriodsResult, type AudienceSourceItem, type FansDailyRow, type FansPortraitItem, type FansProfilePayload,
  type NoteFans, type NoteKpi, type ViewDailyPoint,
} from './parse.ts'
import { detectCaptcha, type XhsBrowserContext, type XhsPage, type BrowserCloseBudget } from './session.ts'
import { ensureProfileDir, saveSnapshot, stateRoot, updateAccount, type SnapshotNote } from './state.ts'

/** 笔记管理页地址。 */
export const NOTE_MANAGER_URL = 'https://creator.xiaohongshu.com/new/note-manager'
/** posted 分页接口路径（页面内签名 fetch）。 */
export const POSTED_PATH = '/api/galaxy/v2/creator/note/user/posted'

/** 内容分析笔记列表（数据中心作品主源；服务端分页）。 */
export const ANALYZE_LIST_PATH = '/api/galaxy/creator/datacenter/note/analyze/list'
/** 单篇笔记核心数据（1201 详情采集：KPI 累计值 + day.view_list + 粉丝对比）。 */
export const NOTE_BASE_PATH = '/api/galaxy/creator/datacenter/note/base'
/** 单篇观看来源（1201 详情采集）。 */
export const NOTE_AUDIENCE_SOURCE_PATH = '/api/galaxy/creator/datacenter/note/audience/source'
/** 单篇观众画像（1201 详情采集）。 */
export const NOTE_AUDIENCE_SOURCE_DETAIL_PATH = '/api/galaxy/creator/datacenter/note/audience/source/detail'
/** 账号概览核心（7 日 / 30 日汇总 + 按日序列）。 */
export const ACCOUNT_BASE_PATH = '/api/galaxy/v2/creator/datacenter/account/base'
/** 粉丝总览（总数 / 新增 / 流失 按日）。 */
export const FANS_OVERALL_PATH = '/api/galaxy/creator/data/fans/overall_new'
/** 粉丝画像（性别 / 年龄 / 城市 / 兴趣）。 */
export const FANS_PORTRAIT_PATH = '/api/galaxy/creator/data/fans_portrait_new'
/** 账号级观看来源（seven / thirty 两窗口占比；1201 单 C2）。 */
export const ACCOUNT_AUDIENCE_SOURCE_PATH = '/api/galaxy/v2/creator/datacenter/audience/source/account'
/** 账号级观看时段（24 小时分布，只采只存；1201 单 C2）。 */
export const ACCOUNT_VIEW_PERIODS_PATH = '/api/galaxy/v2/creator/datacenter/audience/view/periods'

/** 单次采集页数上限（触达且还有下一页时 truncated 置位，绝不静默截断）。 */
export const DEFAULT_MAX_PAGES = 30
/** 翻页间隔（≥1s，旧口径）。 */
export const PAGE_INTERVAL_MS = 1000
/** 页面签名函数暴露等待预算（_webmsxyw；runner 会话打开段复用同值）。 */
export const SIGN_WAIT_TIMEOUT_MS = 20_000
/** 笔记管理页打开预算（goto；runner 会话打开段复用同值）。 */
export const OPEN_TIMEOUT_MS = 60_000
/** 详情阶段相邻请求间隔（每篇 3 请求 + 篇间 1 次；68 篇 ≈ 204 秒，1201 实施单成本口径）。 */
export const DETAIL_INTERVAL_MS = 1000

/** 带 code 的采集失败（CollectError.code ∈ 稳定本地码）。 */
export class CollectError extends Error {
  /** 稳定错误码（COLLECT_FAILED / SESSION_EXPIRED / CAPTCHA_DETECTED）。 */
  readonly code: string

  /**
   * @param code - stable public code.
   * @param message - diagnostic detail for logs.
   */
  constructor(code: string, message?: string) {
    super(message ?? code)
    this.name = 'CollectError'
    this.code = code
  }
}

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

// 页面签名 fetch：调页面自身的 _webmsxyw 生成 x-s/x-t 后 fetch（同源带凭证）。
// live 实测：v2 posted 必须带签名头，裸 fetch 被拒（code=-1）；签名函数缺失返回
// __no_sign__，由宿主 fail-loud（绝不静默当空列表）。函数形式传给 page.evaluate
//（真机验收：源码字符串形式返回 undefined → 误报「响应非 JSON」）；函数体不得
// 引用 Node 侧变量（url 经参数传入）。
const signedFetchInPage = async (url: string): Promise<string> => {
  const signFn = (globalThis as { _webmsxyw?: unknown })['_webmsxyw']
  if (typeof signFn !== 'function') {
    return JSON.stringify({ __no_sign__: true })
  }
  const sign = (signFn as (target: string) => unknown)(url)
  const record = sign !== null && typeof sign === 'object' ? sign as Record<string, unknown> : {}
  const xs = record['X-s'] ?? record['x-s'] ?? record['xs']
  const xt = record['X-t'] ?? record['x-t'] ?? record['xt']
  if (typeof xs !== 'string' || xs === '') {
    return JSON.stringify({ __no_sign__: true })
  }
  const headers = { 'X-s': xs, 'X-t': String(typeof xt === 'number' ? xt : Math.floor(Date.now() / 1000)) }
  const r = await fetch(url, { credentials: 'same-origin', headers })
  return await r.text()
}

function businessCode(raw: Record<string, unknown>): unknown {
  if (raw.code !== undefined) return raw.code
  if (raw.errCode !== undefined) return raw.errCode
  return raw.retCode
}

function toIntOrNull(value: unknown): number | null {
  if (value === null || value === undefined || typeof value === 'boolean') return null
  if (typeof value === 'number') return Number.isFinite(value) ? Math.trunc(value) : null
  const text = String(value).trim()
  if (text === '') return null
  if (text.endsWith('万')) {
    const scaled = Number.parseFloat(text.slice(0, -1))
    return Number.isFinite(scaled) ? Math.trunc(scaled * 10000) : null
  }
  const parsed = Number(text)
  return Number.isFinite(parsed) ? Math.trunc(parsed) : null
}

/**
 * 单条笔记 → 快照行（字段缺失不补值，绝不编造）。
 * @param item - one raw posted item.
 * @returns the snapshot row, or null when the item carries no usable id.
 */
export function mapNote(item: unknown): SnapshotNote | null {
  if (item === null || typeof item !== 'object') return null
  const record = item as Record<string, unknown>
  const contentId = record.id !== undefined && record.id !== null ? String(record.id).trim() : ''
  if (contentId === '') return null
  const row: SnapshotNote = { contentId, title: typeof record.display_title === 'string' ? record.display_title : '' }
  // type: normal|video → noteType；未知值原样保留（不猜）
  const noteType = typeof record.type === 'string' && record.type !== '' ? record.type : null
  if (noteType !== null) row.noteType = noteType
  // visible_time（unix 秒）优先；缺失不补
  const visibleTime = toIntOrNull(record.visible_time)
  if (visibleTime !== null) row.publishedAt = new Date(visibleTime * 1000).toISOString()
  const metrics: NonNullable<SnapshotNote['metrics']> = {}
  const pairs: Array<[key: 'plays' | 'likes' | 'collects' | 'comments' | 'shares', source: string]> = [
    ['plays', 'view_count'],
    ['likes', 'likes'],
    ['collects', 'collected_count'],
    ['comments', 'comments_count'],
    ['shares', 'shared_count'],
  ]
  for (const [key, source] of pairs) {
    const value = toIntOrNull(record[source])
    if (value !== null) metrics[key] = value
  }
  if (Object.keys(metrics).length > 0) row.metrics = metrics
  const cover = Array.isArray(record.images_list)
    ? record.images_list.map(entry => entry !== null && typeof entry === 'object' ? (entry as Record<string, unknown>).url : null)
      .find(url => typeof url === 'string' && url.startsWith('http'))
    : null
  if (typeof cover === 'string') row.coverUrl = cover
  if (record.sticky) row.sticky = true
  return row
}

/** parsePostedPage 的结果。 */
export interface PostedPage {
  notes: SnapshotNote[]
  nextPage: number | null
}

/**
 * posted 响应 → 快照行与下一页。
 * @param raw - the parsed posted response.
 * @returns notes batch + next page.
 * @throws {CollectError} 结构漂移（code=0 但 notes 非数组）显式失败：静默按空页
 *   completed 会伪装成空采。
 */
export function parsePostedPage(raw: unknown): PostedPage {
  if (raw === null || typeof raw !== 'object') throw new CollectError('COLLECT_FAILED', 'posted response is not an object')
  const record = raw as Record<string, unknown>
  const data = record.data !== null && typeof record.data === 'object' ? record.data as Record<string, unknown> : record
  if (!Array.isArray(data.notes)) throw new CollectError('COLLECT_FAILED', 'posted data.notes is not an array')
  const notes = data.notes.map(item => mapNote(item)).filter((note): note is SnapshotNote => note !== null)
  const nextPage = Number.isInteger(data.page) ? data.page as number : null
  return { notes, nextPage }
}

/** 快照聚合（基本数据卡口径）：字段缺失不补 0，记缺口数 = 缺该指标的笔记条数。 */
export interface SnapshotSummary {
  notesCount: number
  totals: { plays: number; likes: number; collects: number; comments: number; shares: number }
  gaps: { plays: number; likes: number; collects: number; comments: number; shares: number }
  capturedAt: string | null
}

/**
 * 快照聚合（基本数据卡口径）：笔记数 = notes.length；观看/点赞/收藏/评论/分享 =
 * 对应 metrics 求和；字段缺失不补 0（记 dataGap）。
 * @param snapshot - the snapshot to aggregate.
 * @returns the summary projection.
 */
export function summarizeSnapshot(snapshot: { notes?: unknown; capturedAt?: unknown }): SnapshotSummary {
  const notes = Array.isArray(snapshot.notes) ? snapshot.notes : []
  const totals = { plays: 0, likes: 0, collects: 0, comments: 0, shares: 0 }
  const gaps = { plays: 0, likes: 0, collects: 0, comments: 0, shares: 0 }
  for (const note of notes) {
    const metrics = note !== null && typeof note === 'object' ? (note as SnapshotNote).metrics : undefined
    for (const key of Object.keys(totals) as Array<keyof typeof totals>) {
      const value = metrics !== undefined && typeof metrics === 'object' ? metrics[key] : undefined
      if (Number.isFinite(value)) totals[key] += value as number
      else gaps[key] += 1
    }
  }
  return {
    notesCount: notes.length,
    totals,
    gaps,
    capturedAt: typeof snapshot.capturedAt === 'string' ? snapshot.capturedAt : null,
  }
}

/** 采集结果。 */
export interface CollectResult {
  pagesDone: number
  notesTotal: number
  truncated: boolean
  snapshotPath: string
  summary: SnapshotSummary
}

/**
 * 采集主流程：无头复用账号 Profile → 笔记管理页签名 fetch 翻页 → 快照落盘。
 * 会话失效（跳 /login 或登录框可见）→ SESSION_EXPIRED；验证码出现 →
 * CAPTCHA_DETECTED；签名函数缺失 → COLLECT_FAILED（fail-loud，不静默空采）。
 * Profile 互斥由调用方（handlers 层）持有。Chrome 启动受 `launchTimeoutMs`
 * 预算；迟到的启动结果立即关闭（promise 交 trackCleanup 登记）。
 * @param options - accountId/root/chrome factory/页数上限/间隔/进度回调/signal。
 * @returns the collection result（含快照路径与聚合）。
 * @throws {CollectError} 采集链路上的稳定失败。
 */
export async function collectNotes(options: {
  accountId: string
  root?: string
  maxPages?: number
  pageIntervalMs?: number
  chromeFactory?: ChromeFactory | undefined
  sleepFn?: ((ms: number) => Promise<void>) | undefined
  onProgress?: ((progress: { pagesDone: number; notesTotal: number }) => void) | null
  signal?: AbortSignal | undefined
  /** Chrome 启动预算毫秒（Config.launchTimeoutMs 透传）。 */
  launchTimeoutMs?: number | undefined
  /** 迟到启动结果清理 promise 的登记接缝（dispose 等待）。 */
  trackCleanup?: ((promise: Promise<void>) => void) | undefined
} & BrowserCloseBudget): Promise<CollectResult> {
  const root = options.root ?? stateRoot()
  const accountId = options.accountId
  const maxPages = options.maxPages ?? DEFAULT_MAX_PAGES
  const pageIntervalMs = options.pageIntervalMs ?? PAGE_INTERVAL_MS
  const sleepFn = options.sleepFn ?? sleep
  const signal = options.signal
  if (accountId === '') throw new CollectError('COLLECT_FAILED', 'accountId required')
  const profileDir = await ensureProfileDir(accountId, root)
  const chromeFactory = options.chromeFactory ?? launchChrome
  let context: XhsBrowserContext | null = null
  const closeTimeoutMs = options.browserCloseTimeoutMs ?? DEFAULT_BROWSER_CLOSE_TIMEOUT_MS
  const closeTimeout = (target: { close(): Promise<void> }): Promise<void> => closeContext(target, closeTimeoutMs, () => {
    options.onBrowserCloseTimeout?.(browserCloseTimeoutMessage(accountId))
  })
  /** 每个 await 点检查 abort（控制流收窄不跨循环迭代，用函数包装）。 */
  const aborted = (): boolean => signal?.aborted === true
  try {
    if (aborted()) throw new CollectError('COLLECT_FAILED', 'collect_aborted')
    ;({ context } = await launchWithTimeout(() => chromeFactory({ headless: true, profileDir }), options.launchTimeoutMs ?? DEFAULT_LAUNCH_TIMEOUT_MS, result => {
      // 迟到成功：立即关闭（采集已按超时失败返回）；promise 同步交登记表。
      const cleanup = closeTimeout(result.context).catch(() => undefined)
      options.trackCleanup?.(cleanup)
      return cleanup
    }))
    const page: XhsPage = context.pages()[0] ?? await context.newPage()
    await page.goto(NOTE_MANAGER_URL, { waitUntil: 'domcontentloaded', timeout: OPEN_TIMEOUT_MS })
    // 会话失效：跳 /login 或登录框可见
    const loginBoxVisible = await page.isVisible('div[class*="login-box"]').catch(() => false)
    if (String(page.url()).includes('/login') || loginBoxVisible) {
      throw new CollectError('SESSION_EXPIRED', 'login page detected')
    }
    // 签名函数依赖页面加载：超时 fail-loud（创作者中心改版即显式失败，不静默空采）
    try {
      await page.waitForFunction(() => typeof (globalThis as { _webmsxyw?: unknown })['_webmsxyw'] === 'function', { timeout: SIGN_WAIT_TIMEOUT_MS })
    } catch {
      if (await detectCaptcha(page)) throw new CollectError('CAPTCHA_DETECTED', 'captcha detected')
      throw new CollectError('COLLECT_FAILED', 'sign function _webmsxyw unavailable')
    }

    const notes: SnapshotNote[] = []
    let pagesDone = 0
    let pageNo = 0
    // 触达单次采集页数上限且还有下一页时置位：绝不静默截断（completed 也要可辨）。
    let truncated = false
    for (;;) {
      if (aborted()) throw new CollectError('COLLECT_FAILED', 'collect_aborted')
      if (pagesDone >= maxPages) {
        truncated = true
        break
      }
      const text = await page.evaluate(signedFetchInPage, `${POSTED_PATH}?tab=0&page=${pageNo}`)
      let raw: unknown
      try {
        raw = JSON.parse(text)
      } catch {
        throw new CollectError('SESSION_EXPIRED', 'posted response is not JSON')
      }
      if (raw === null || typeof raw !== 'object') throw new CollectError('COLLECT_FAILED', 'posted response is not an object')
      if ((raw as Record<string, unknown>)['__no_sign__'] === true) {
        throw new CollectError('COLLECT_FAILED', 'sign function _webmsxyw unavailable')
      }
      const code = businessCode(raw as Record<string, unknown>)
      if (code !== 0 && code !== '0') throw new CollectError('COLLECT_FAILED', `posted business code ${String(code).slice(0, 32)}`)
      const { notes: batch, nextPage } = parsePostedPage(raw)
      notes.push(...batch)
      pagesDone += 1
      options.onProgress?.({ pagesDone, notesTotal: notes.length })
      // 终止条件：本页为空，或响应未给下一页，或下一页不前进
      if (batch.length === 0 || nextPage === null || nextPage <= pageNo) break
      pageNo = nextPage
      await sleepFn(pageIntervalMs)
      if (await detectCaptcha(page)) throw new CollectError('CAPTCHA_DETECTED', 'captcha detected')
    }

    // 快照只在未取消时落盘：终局 break 之后 abort 仍可能到达（最后一页取数或
    // 翻页间隔期间取消），此处复查，避免「已取消却写入本次快照/回写最近采集时间」。
    if (aborted()) throw new CollectError('COLLECT_FAILED', 'collect_aborted')
    const snapshot = {
      schemaVersion: 1 as const,
      accountId,
      capturedAt: new Date().toISOString(),
      source: 'creator-web' as const,
      notes,
      ...(truncated ? { truncated: true as const } : {}),
    }
    const snapshotPath = await saveSnapshot(accountId, snapshot, root)
    await updateAccount(accountId, { lastCollectedAt: snapshot.capturedAt }, root)
    return { pagesDone, notesTotal: notes.length, truncated, snapshotPath, summary: summarizeSnapshot(snapshot) }
  } finally {
    if (context !== null) await closeTimeout(context)
  }
}

// ---- 数据中心采集（1130 采集入库；实施单 A2 collector.ts）----

/** 页面内签名 fetch + JSON 解析 + R11 业务码判定的组合结果。 */
type SignedJson = unknown

/**
 * 页面内签名 fetch 单个接口并解析（R11）：签名函数缺失 → COLLECT_FAILED
 * （fail-loud）；响应非 JSON → SESSION_EXPIRED（creator 对失效会话返回非 JSON
 * 登录页）；`success === true && code === 0` 为成功、`code === -1` →
 * SESSION_EXPIRED、其他非零 → COLLECT_FAILED。path 含 query（由调用方拼接）。
 * @param page - the creator-center page.
 * @param path - API path with query string.
 * @returns the parsed business payload.
 * @throws {CollectError} 稳定码见上。
 */
export async function signedFetchJson(page: XhsPage, path: string): Promise<SignedJson> {
  const text = await page.evaluate(signedFetchInPage, path)
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    throw new CollectError('SESSION_EXPIRED', 'response is not JSON')
  }
  if (raw === null || typeof raw !== 'object') throw new CollectError('COLLECT_FAILED', 'response is not an object')
  if ((raw as Record<string, unknown>)['__no_sign__'] === true) {
    throw new CollectError('COLLECT_FAILED', 'sign function _webmsxyw unavailable')
  }
  // parse 层的 ParseCollectError 归一为 CollectError：同一 SESSION_EXPIRED 语义
  // （非 JSON 与 code=-1）必须同走 collector 的过期收尾链路（部分成果保留），
  // 绝不让业务码路径绕过 SessionExpiredError 的挂载。
  try {
    requireBusinessOk(raw as Record<string, unknown>)
  } catch (error) {
    if (error instanceof ParseCollectError) throw new CollectError(error.code, error.message)
    throw error
  }
  return raw
}

/** 会话中途失效时挂载的部分成果（过期收尾入库保留；listComplete 强制 false）。 */
export interface PartialAccountData {
  works: Array<{ work_id: string } & Record<string, unknown>>
  total: number | null
  pagesDone: number
  outOfRangeCount: number
  missingPublishTimeCount: number
}

/** 会话失效（确定性证据；采集立即中止，部分成果挂错误带出）。 */
export class SessionExpiredError extends CollectError {
  /** 已采集的部分成果（范围内已过滤）。 */
  readonly partial: PartialAccountData

  constructor(partial: PartialAccountData, message?: string) {
    super('SESSION_EXPIRED', message ?? 'session expired')
    this.name = 'SessionExpiredError'
    this.partial = partial
  }
}

/** 数据中心作品列表采集的翻页选项。 */
export interface AnalyzeCollectOptions {
  /** 单页大小（缺省 {@linkcode ANALYZE_PAGE_SIZE}；接口拒绝时经配置退 20）。 */
  pageSize?: number | undefined
  /** 页数上限（缺省 {@linkcode DEFAULT_MAX_PAGES}）。 */
  maxPages?: number | undefined
  /** 翻页间隔毫秒（缺省 {@linkcode PAGE_INTERVAL_MS}）。 */
  pageIntervalMs?: number | undefined
  /** 等待接缝（测试注入零等待）。 */
  sleepFn?: ((ms: number) => Promise<void>) | undefined
  /** 时钟接缝（post_end_time 取值；缺省 Date.now，测试注入）。 */
  nowFn?: (() => number) | undefined
  onProgress?: ((info: { pagesDone: number; worksTotal: number; total: number | null }) => void) | null
  signal?: AbortSignal | undefined
}

/** collectAnalyzeListOn 的结果（works 为范围过滤后的入库载荷）。 */
export interface AnalyzeListCollection {
  works: Array<{ work_id: string } & Record<string, unknown>>
  total: number | null
  pagesDone: number
  truncated: boolean
  outOfRangeCount: number
  missingPublishTimeCount: number
}

/**
 * 内容分析笔记列表采集（R9/R10）：`analyze/list?post_begin_time=<范围起点毫秒>
 * &post_end_time=<采集日 23:59:59.999 毫秒>&type=0&page_size=<N>&page_num=<从
 * 1 起>` 翻页，本地按 `post_time` 范围防御性过滤；跨页按 work_id 去重；
 * `page_num × page_size >= total` 或本页为空终止；触达页数上限且 total 未覆盖
 * → truncated=true。翻页间隔 ≥1s，间隔后查验证码。
 * @param page - the creator-center page（签名函数已就绪）.
 * @param options - pageSize/maxPages/interval/progress/signal.
 * @returns the collection（含两个范围计数）.
 * @throws {CollectError} 采集链路上的稳定失败。
 * @throws {SessionExpiredError} 会话中途失效（partial 挂已采集成果）。
 */
export async function collectAnalyzeListOn(page: XhsPage, options: AnalyzeCollectOptions = {}): Promise<AnalyzeListCollection> {
  const pageSize = options.pageSize ?? ANALYZE_PAGE_SIZE
  const maxPages = options.maxPages ?? DEFAULT_MAX_PAGES
  const pageIntervalMs = options.pageIntervalMs ?? PAGE_INTERVAL_MS
  const sleepFn = options.sleepFn ?? sleep
  // post_end_time 固定为采集日 23:59:59.999（Asia/Shanghai；1201 §1）：与列表
  // 行的防御性范围过滤无关，只收窄服务端扫描窗。
  const postEndTimeMs = shanghaiDayEndMs(options.nowFn ?? Date.now)
  const signal = options.signal
  const aborted = (): boolean => signal?.aborted === true
  const collected: Array<{ work_id: string } & Record<string, unknown>> = []
  const seen = new Set<string>()
  let total: number | null = null
  let pagesDone = 0
  let truncated = false
  let outOfRangeCount = 0
  let missingPublishTimeCount = 0
  for (let pageNum = 1; ; pageNum += 1) {
    if (aborted()) throw new CollectError('COLLECT_FAILED', 'collect_aborted')
    if (pagesDone >= maxPages) {
      truncated = true
      break
    }
    const path = `${ANALYZE_LIST_PATH}?post_begin_time=${String(WORK_PUBLISH_SINCE_MS)}&post_end_time=${String(postEndTimeMs)}&type=0&page_size=${String(pageSize)}&page_num=${String(pageNum)}`
    let raw: SignedJson
    try {
      raw = await signedFetchJson(page, path)
    } catch (error) {
      if (error instanceof CollectError && error.code === 'SESSION_EXPIRED') {
        const filtered = filterInRange(collected)
        throw new SessionExpiredError({
          works: filtered.kept,
          total,
          pagesDone,
          outOfRangeCount: outOfRangeCount + filtered.outOfRangeCount,
          missingPublishTimeCount: missingPublishTimeCount + filtered.missingPublishTimeCount,
        })
      }
      throw error
    }
    const parsed = parseAnalyzeListPage(raw, { pageNum, pageSize })
    total = parsed.total
    pagesDone += 1
    for (const row of parsed.works) {
      const payload = mapAnalyzeWork(row)
      if (payload === null || seen.has(payload.work_id)) continue
      seen.add(payload.work_id)
      collected.push(payload)
    }
    options.onProgress?.({ pagesDone, worksTotal: collected.length, total })
    // R10 终止：本页为空，或 total 已覆盖（nextPage null）。
    if (parsed.works.length === 0 || parsed.nextPage === null) break
    await sleepFn(pageIntervalMs)
    if (await detectCaptcha(page)) throw new CollectError('CAPTCHA_DETECTED', 'captcha detected')
  }
  if (aborted()) throw new CollectError('COLLECT_FAILED', 'collect_aborted')
  const filtered = filterInRange(collected)
  return {
    works: filtered.kept,
    total,
    pagesDone,
    truncated,
    outOfRangeCount: outOfRangeCount + filtered.outOfRangeCount,
    missingPublishTimeCount: missingPublishTimeCount + filtered.missingPublishTimeCount,
  }
}

/** 账号概览按日序列采集（R1–R4）。 */
export async function collectAccountBaseOn(page: XhsPage): Promise<{ metrics: AccountMetricDailyRow[] }> {
  const raw = await signedFetchJson(page, ACCOUNT_BASE_PATH)
  return parseAccountBase(raw)
}

/** 粉丝总览日度采集（daily + summary；summary.fanCount 供 account_save）。 */
export async function collectFansOverallOn(page: XhsPage): Promise<{ daily: FansDailyRow[]; summary: { fanCount: number | null; rise: number | null; loss: number | null } | null }> {
  const raw = await signedFetchJson(page, FANS_OVERALL_PATH)
  return parseFansOverall(raw)
}

/** 粉丝画像采集（丢 set_*；四类全缺为 null）。 */
export async function collectFansPortraitOn(page: XhsPage): Promise<FansProfilePayload | null> {
  const raw = await signedFetchJson(page, FANS_PORTRAIT_PATH)
  return parseFansPortrait(raw)
}

/** 账号级观看来源采集（1201 单 C2；两窗口切片 + 窗口日期）。 */
export async function collectAccountAudienceSourceOn(page: XhsPage): Promise<AccountAudienceSourceResult> {
  return parseAccountAudienceSource(await signedFetchJson(page, ACCOUNT_AUDIENCE_SOURCE_PATH))
}

/** 账号级观看时段采集（1201 单 C2；两窗口 24 小时分布 + 窗口日期）。 */
export async function collectAccountViewPeriodsOn(page: XhsPage): Promise<AccountViewPeriodsResult> {
  return parseAccountViewPeriods(await signedFetchJson(page, ACCOUNT_VIEW_PERIODS_PATH))
}

/**
 * 两接口结果 → `audienceSnapshots`（每窗口一项）：窗口日期取来源接口的
 * `*_begin_time` / `*_end_time`，缺失退时段接口的同名字段；窗口日期不齐（服
 * 务端契约必填）或该窗口两段都空（服务端契约禁止同空）的窗口不出现在数组里。
 */
export function buildAudienceSnapshots(source: AccountAudienceSourceResult, periods: AccountViewPeriodsResult): AccountAudienceSnapshot[] {
  const snapshots: AccountAudienceSnapshot[] = []
  for (const entry of [
    {
      window: 'seven' as const,
      slices: source.seven,
      points: periods.seven,
      beginDay: source.sevenBeginDay ?? periods.sevenBeginDay,
      endDay: source.sevenEndDay ?? periods.sevenEndDay,
    },
    {
      window: 'thirty' as const,
      slices: source.thirty,
      points: periods.thirty,
      beginDay: source.thirtyBeginDay ?? periods.thirtyBeginDay,
      endDay: source.thirtyEndDay ?? periods.thirtyEndDay,
    },
  ]) {
    if (entry.beginDay === null || entry.endDay === null) continue
    if (entry.slices.length === 0 && entry.points.length === 0) continue
    snapshots.push({
      window: entry.window,
      windowBeginDay: entry.beginDay,
      windowEndDay: entry.endDay,
      viewSource: entry.slices,
      viewPeriods: entry.points,
    })
  }
  return snapshots
}

/** 数据中心采集的汇总结果（works 已范围过滤；日度、画像与观众快照为载荷投影）。 */
export interface CollectedAccountData {
  works: Array<{ work_id: string } & Record<string, unknown>>
  total: number | null
  pagesDone: number
  truncated: boolean
  outOfRangeCount: number
  missingPublishTimeCount: number
  accountMetrics: AccountMetricDailyRow[]
  fansDaily: FansDailyRow[]
  fansSummary: { fanCount: number | null; rise: number | null; loss: number | null } | null
  fansProfile: FansProfilePayload | null
  /** 账号级观看来源/时段快照（1201 单 C2；窗口全缺为空数组）。 */
  audienceSnapshots: AccountAudienceSnapshot[]
}

/**
 * 已打开页面上的数据中心采集（顺序：作品列表 → 账号日度 → 粉丝日度 → 粉丝
 * 画像 → 观看来源 → 观看时段；后四者背靠背，同既有账号级请求口径）。作品列表
 * 会话失效时抛 {@linkcode SessionExpiredError}（部分成果带出）；三个日度/画像
 * 接口失败直接抛（无部分成果语义）。观看来源/时段接口：CAPTCHA_DETECTED /
 * SESSION_EXPIRED 与既有账号级请求同口径传播；其余 CollectError 只记段落缺口
 * （该接口段为空 + logger warn），不阻断采集——两段都空或窗口日期不齐的窗口
 * 不进 `audienceSnapshots`。
 * @param page - the creator-center page（签名函数已就绪）.
 * @param options - 列表翻页选项 + 进度回调 + 段落缺口日志接缝.
 * @returns the collected data.
 */
export async function collectAccountDataOn(page: XhsPage, options: Omit<AnalyzeCollectOptions, 'onProgress'> & {
  onProgress?: ((info: { phase: string; detail?: Record<string, unknown> }) => void) | null
  /** 段落缺口的 Host 日志接缝（观看来源/时段接口失败记 warn；缺省静默）。 */
  logger?: { warn(message: string): void } | undefined
} = {}): Promise<CollectedAccountData> {
  const emit = options.onProgress ?? null
  emit?.({ phase: 'list' })
  const list = await collectAnalyzeListOn(page, {
    ...(options.pageSize !== undefined ? { pageSize: options.pageSize } : {}),
    ...(options.maxPages !== undefined ? { maxPages: options.maxPages } : {}),
    ...(options.pageIntervalMs !== undefined ? { pageIntervalMs: options.pageIntervalMs } : {}),
    ...(options.sleepFn !== undefined ? { sleepFn: options.sleepFn } : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    onProgress: info => { emit?.({ phase: 'list', detail: info }) },
  })
  emit?.({ phase: 'list_done', detail: { pagesDone: list.pagesDone, worksTotal: list.works.length, truncated: list.truncated } })
  emit?.({ phase: 'daily' })
  const accountBase = await collectAccountBaseOn(page)
  const fansOverall = await collectFansOverallOn(page)
  emit?.({ phase: 'daily_done', detail: { accountMetrics: accountBase.metrics.length, fansDaily: fansOverall.daily.length } })
  let fansProfile: FansProfilePayload | null = null
  try {
    fansProfile = await collectFansPortraitOn(page)
  } catch (error) {
    // 画像接口本次取不到只记缺口，不阻塞采集（服务端 fansProfile 段省略）。
    if (!(error instanceof CollectError)) throw error
    emit?.({ phase: 'fans_profile_failed', detail: { reason: error.code } })
  }
  // 观看来源/时段（1201 单 C2）：风控类错误传播（不对验证码/失效会话继续硬
  // 采），其余 CollectError 记段落缺口继续（与粉丝画像同口径的独立降级）。
  let audienceSource: AccountAudienceSourceResult = { seven: [], thirty: [], sevenBeginDay: null, sevenEndDay: null, thirtyBeginDay: null, thirtyEndDay: null }
  try {
    audienceSource = await collectAccountAudienceSourceOn(page)
  } catch (error) {
    if (!(error instanceof CollectError) || error.code === 'CAPTCHA_DETECTED' || error.code === 'SESSION_EXPIRED') throw error
    options.logger?.warn(`xhs account audience source fetch failed: ${error.code}`)
    emit?.({ phase: 'audience_source_failed', detail: { reason: error.code } })
  }
  let audiencePeriods: AccountViewPeriodsResult = { seven: [], thirty: [], sevenBeginDay: null, sevenEndDay: null, thirtyBeginDay: null, thirtyEndDay: null }
  try {
    audiencePeriods = await collectAccountViewPeriodsOn(page)
  } catch (error) {
    if (!(error instanceof CollectError) || error.code === 'CAPTCHA_DETECTED' || error.code === 'SESSION_EXPIRED') throw error
    options.logger?.warn(`xhs account audience view periods fetch failed: ${error.code}`)
    emit?.({ phase: 'audience_periods_failed', detail: { reason: error.code } })
  }
  const audienceSnapshots = buildAudienceSnapshots(audienceSource, audiencePeriods)
  emit?.({ phase: 'audience_done', detail: { audienceSnapshots: audienceSnapshots.length } })
  return {
    works: list.works,
    total: list.total,
    pagesDone: list.pagesDone,
    truncated: list.truncated,
    outOfRangeCount: list.outOfRangeCount,
    missingPublishTimeCount: list.missingPublishTimeCount,
    accountMetrics: accountBase.metrics,
    fansDaily: fansOverall.daily,
    fansSummary: fansOverall.summary,
    fansProfile,
    audienceSnapshots,
  }
}

/** collectAccountData（无头入口）的结果。 */
export interface CollectAccountDataResult {
  pagesDone: number
  worksTotal: number
  truncated: boolean
  snapshotPath: string
}

/**
 * 数据中心采集无头入口（与 collectNotes 同骨架）：无头复用该账号持久 Profile →
 * 打开笔记管理页（签名 JS 加载）→ 会话/验证码判定 → 签名等待 → 数据中心采集
 * （列表 + 日度 + 画像 + 观众快照）→ 落快照 v2（notes 恒空数组）→ 回写最近
 * 采集时间与粉丝总数。Profile 互斥由调用方持有；Chrome 启动受 `launchTimeoutMs`
 * 预算。
 * @param options - accountId/root/chrome factory/翻页选项/进度/signal/预算。
 * @returns the collection result（含快照路径）。
 * @throws {CollectError} 采集链路上的稳定失败。
 */
export async function collectAccountData(options: {
  accountId: string
  root?: string
  pageSize?: number
  maxPages?: number
  pageIntervalMs?: number
  chromeFactory?: ChromeFactory | undefined
  sleepFn?: ((ms: number) => Promise<void>) | undefined
  onProgress?: ((info: { phase: string; detail?: Record<string, unknown> }) => void) | null
  signal?: AbortSignal | undefined
  launchTimeoutMs?: number | undefined
  trackCleanup?: ((promise: Promise<void>) => void) | undefined
} & BrowserCloseBudget): Promise<CollectAccountDataResult> {
  const root = options.root ?? stateRoot()
  const accountId = options.accountId
  const signal = options.signal
  if (accountId === '') throw new CollectError('COLLECT_FAILED', 'accountId required')
  const profileDir = await ensureProfileDir(accountId, root)
  const chromeFactory = options.chromeFactory ?? launchChrome
  let context: XhsBrowserContext | null = null
  const closeTimeoutMs = options.browserCloseTimeoutMs ?? DEFAULT_BROWSER_CLOSE_TIMEOUT_MS
  const closeTimeout = (target: { close(): Promise<void> }): Promise<void> => closeContext(target, closeTimeoutMs, () => {
    options.onBrowserCloseTimeout?.(browserCloseTimeoutMessage(accountId))
  })
  const aborted = (): boolean => signal?.aborted === true
  try {
    if (aborted()) throw new CollectError('COLLECT_FAILED', 'collect_aborted')
    ;({ context } = await launchWithTimeout(() => chromeFactory({ headless: true, profileDir }), options.launchTimeoutMs ?? DEFAULT_LAUNCH_TIMEOUT_MS, result => {
      const cleanup = closeTimeout(result.context).catch(() => undefined)
      options.trackCleanup?.(cleanup)
      return cleanup
    }))
    const page: XhsPage = context.pages()[0] ?? await context.newPage()
    await page.goto(NOTE_MANAGER_URL, { waitUntil: 'domcontentloaded', timeout: OPEN_TIMEOUT_MS })
    const loginBoxVisible = await page.isVisible('div[class*="login-box"]').catch(() => false)
    if (String(page.url()).includes('/login') || loginBoxVisible) {
      throw new CollectError('SESSION_EXPIRED', 'login page detected')
    }
    try {
      await page.waitForFunction(() => typeof (globalThis as { _webmsxyw?: unknown })['_webmsxyw'] === 'function', { timeout: SIGN_WAIT_TIMEOUT_MS })
    } catch {
      if (await detectCaptcha(page)) throw new CollectError('CAPTCHA_DETECTED', 'captcha detected')
      throw new CollectError('COLLECT_FAILED', 'sign function _webmsxyw unavailable')
    }
    const data = await collectAccountDataOn(page, {
      ...(options.pageSize !== undefined ? { pageSize: options.pageSize } : {}),
      ...(options.maxPages !== undefined ? { maxPages: options.maxPages } : {}),
      ...(options.pageIntervalMs !== undefined ? { pageIntervalMs: options.pageIntervalMs } : {}),
      ...(options.sleepFn !== undefined ? { sleepFn: options.sleepFn } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      ...(options.onProgress !== undefined && options.onProgress !== null ? { onProgress: options.onProgress } : {}),
    })
    if (aborted()) throw new CollectError('COLLECT_FAILED', 'collect_aborted')
    const snapshot = {
      schemaVersion: 2 as const,
      accountId,
      capturedAt: new Date().toISOString(),
      source: 'creator-web' as const,
      notes: [] as SnapshotNote[],
      works: data.works,
      accountMetrics: data.accountMetrics,
      fansDaily: data.fansDaily,
      fansProfile: data.fansProfile,
      ...(data.audienceSnapshots.length > 0 ? { audienceSnapshots: data.audienceSnapshots } : {}),
      ...(data.truncated ? { truncated: true as const } : {}),
    }
    const snapshotPath = await saveSnapshot(accountId, snapshot, root)
    await updateAccount(accountId, {
      lastCollectedAt: snapshot.capturedAt,
      ...(data.fansSummary !== null && data.fansSummary.fanCount !== null ? { fanCount: data.fansSummary.fanCount } : {}),
    }, root)
    return { pagesDone: data.pagesDone, worksTotal: data.works.length, truncated: data.truncated, snapshotPath }
  } finally {
    if (context !== null) await closeTimeout(context)
  }
}

// ---- 逐篇作品详情采集（1201 详情采集单）----

/** 单篇详情入库载荷（camelCase 直投 `ingest_detail_batch` 契约；type 字面量保
 * 持与 `IngestDetailItem` 的 Record 索引签名兼容）。契约不含 `capturedAt`：
 * 服务端 `captured_at` 由服务端自己写（1201 §2）。 */
export type WorkDetailPayload = {
  workId: string
  kpi: NoteKpi
  fans: NoteFans
  viewDaily: ViewDailyPoint[]
  audience: {
    viewSource: AudienceSourceItem[]
    gender: FansPortraitItem[] | null
    age: FansPortraitItem[] | null
    city: FansPortraitItem[] | null
    interest: FansPortraitItem[] | null
    sourceUpdatedAt: string | null
  }
}

/** 单篇详情失败（workId + 稳定码；单篇失败不阻塞整轮）。 */
export interface WorkDetailFailure {
  workId: string
  error: string
}

/** collectWorkDetailsOn 的结果（details 为成功篇载荷；failures 为失败篇清单；
 * stopReason = 详情阶段停止原因，null = 完整跑完）。 */
export interface WorkDetailsCollection {
  details: WorkDetailPayload[]
  failures: WorkDetailFailure[]
  /** 停止原因（CAPTCHA_DETECTED / SESSION_EXPIRED / safeCode(error)）；null = 完整跑完。 */
  stopReason: string | null
  /** 停止时的底层错误信息（截 200 字符，仅进 Host 诊断日志，不进 runs.json / 页面）；缺省 = 无。 */
  stopMessage?: string | null
}

/** 逐篇详情采集的选项（间隔与等待接缝；signal 贯穿篇间与篇内检查点）。 */
export interface WorkDetailCollectOptions {
  /** 相邻请求间隔毫秒（缺省 {@linkcode DETAIL_INTERVAL_MS}）。 */
  intervalMs?: number | undefined
  /** 等待接缝（测试注入零等待）。 */
  sleepFn?: ((ms: number) => Promise<void>) | undefined
  onProgress?: ((info: { workId: string; done: number; total: number }) => void) | null
  signal?: AbortSignal | undefined
}

/**
 * 已打开页面上的单篇详情采集（1201 §1）：依次 `note/base` →
 * `note/audience/source` → `note/audience/source/detail`，相邻请求间隔
 * `intervalMs`（间隔后查验证码）。任一接口抛错直接传播（失败归类由
 * {@linkcode collectWorkDetailsOn} 收敛：取消整轮中止，风控/会话失效与其余
 * 错误停止阶段，单篇失败记缺口继续）。
 * @param page - the creator-center page（签名函数已就绪）.
 * @param noteId - one note id（与 `note_infos[].id` 同一值）.
 * @param options - interval/wait seams + signal.
 * @returns the detail payload.
 * @throws {CollectError} 采集链路上的稳定失败（含间隔后的 CAPTCHA_DETECTED）。
 */
export async function collectWorkDetailOn(page: XhsPage, noteId: string, options: WorkDetailCollectOptions = {}): Promise<WorkDetailPayload> {
  const intervalMs = options.intervalMs ?? DETAIL_INTERVAL_MS
  const sleepFn = options.sleepFn ?? sleep
  const aborted = (): boolean => options.signal?.aborted === true
  const noteQuery = `?note_id=${encodeURIComponent(noteId)}`
  const base = parseNoteBase(await signedFetchJson(page, `${NOTE_BASE_PATH}${noteQuery}`))
  if (aborted()) throw new CollectError('COLLECT_FAILED', 'collect_aborted')
  await sleepFn(intervalMs)
  if (await detectCaptcha(page)) throw new CollectError('CAPTCHA_DETECTED', 'captcha detected')
  const source = parseAudienceSource(await signedFetchJson(page, `${NOTE_AUDIENCE_SOURCE_PATH}${noteQuery}`))
  if (aborted()) throw new CollectError('COLLECT_FAILED', 'collect_aborted')
  await sleepFn(intervalMs)
  if (await detectCaptcha(page)) throw new CollectError('CAPTCHA_DETECTED', 'captcha detected')
  const portrait = parseAudienceSourceDetail(await signedFetchJson(page, `${NOTE_AUDIENCE_SOURCE_DETAIL_PATH}${noteQuery}`))
  return {
    workId: noteId,
    kpi: base.kpi,
    fans: base.fans,
    viewDaily: base.viewDaily,
    audience: {
      viewSource: source.viewSource,
      gender: portrait.gender,
      age: portrait.age,
      city: portrait.city,
      interest: portrait.interest,
      sourceUpdatedAt: source.sourceUpdatedAt,
    },
  }
}

/**
 * 逐篇详情采集（1201 §1「详情」阶段）：对列表中的每篇笔记依次三接口，逐篇推进
 * 进度；篇间检查 signal（取消 → 既有 collect_aborted 错误，由 runner 收敛为
 * 取消终态、不建 run）与验证码。失败语义（详情失败不阻断入库）：
 * - 单篇失败（CAPTCHA_DETECTED / SESSION_EXPIRED 之外的 CollectError）记入
 *   failures、继续下一篇；
 * - CAPTCHA_DETECTED / SESSION_EXPIRED：停止阶段（不对验证码页继续硬采），当前
 *   篇 + 剩余篇目全部记入 failures（reason = 该稳定码），返回 stopReason；
 * - 其它错误（浏览器链路等非 CollectError）：同样停止，剩余篇目 reason =
 *   safeCode(error)。
 * 已采到的 details/failures 照常返回——入库编排正常结算，run 内只剩背靠背写入。
 * @param page - the creator-center page（签名函数已就绪）.
 * @param noteIds - note ids（作品列表行的 work_id）.
 * @param options - interval/wait/progress/signal.
 * @returns the collection（details + failures + stopReason）.
 * @throws {CollectError} 取消（collect_aborted；唯一剩余抛错路径）。
 */
export async function collectWorkDetailsOn(page: XhsPage, noteIds: string[], options: WorkDetailCollectOptions = {}): Promise<WorkDetailsCollection> {
  const intervalMs = options.intervalMs ?? DETAIL_INTERVAL_MS
  const sleepFn = options.sleepFn ?? sleep
  const signal = options.signal
  const aborted = (): boolean => signal?.aborted === true
  const details: WorkDetailPayload[] = []
  const failures: WorkDetailFailure[] = []
  const total = noteIds.length
  let done = 0
  let index = 0
  let stopReason: string | null = null
  let stopMessage: string | null = null
  /** 停止详情阶段：fromIndex 起的剩余篇目（含正在采的当前篇）全部记缺口。 */
  const failRest = (fromIndex: number, reason: string, message: string | null = null): void => {
    stopReason = reason
    stopMessage = message
    for (const remaining of noteIds.slice(fromIndex)) failures.push({ workId: remaining, error: reason })
  }
  /** 底层错误信息（截 200 字符）：只供 Host 日志定位停止原因，不进 runs.json / 页面。 */
  const stopMessageOf = (error: unknown): string | null =>
    error instanceof Error && error.message !== '' ? error.message.slice(0, 200) : null
  for (const noteId of noteIds) {
    // 篇间间隔（首篇除外）：与篇内间隔同口径，间隔后查验证码；篇间是取消的
    // 主检查点（1201 §1「取消在篇间生效」）。
    if (index > 0) {
      if (aborted()) throw new CollectError('COLLECT_FAILED', 'collect_aborted')
      await sleepFn(intervalMs)
      if (await detectCaptcha(page)) {
        failRest(index, 'CAPTCHA_DETECTED')
        break
      }
    }
    index += 1
    try {
      details.push(await collectWorkDetailOn(page, noteId, options))
    } catch (error) {
      // 取消优先于失败归类：篇内检查点/等待窗口中受理的 abort 不伪装成单篇失败。
      if (aborted()) throw new CollectError('COLLECT_FAILED', 'collect_aborted')
      if (error instanceof CollectError && (error.code === 'CAPTCHA_DETECTED' || error.code === 'SESSION_EXPIRED')) {
        failRest(index - 1, error.code, stopMessageOf(error))
        break
      }
      if (error instanceof CollectError) {
        failures.push({ workId: noteId, error: error.code })
        done += 1
        options.onProgress?.({ workId: noteId, done, total })
        continue
      }
      failRest(index - 1, safeCode(error), stopMessageOf(error))
      break
    }
    done += 1
    options.onProgress?.({ workId: noteId, done, total })
  }
  return { details, failures, stopReason, stopMessage }
}
