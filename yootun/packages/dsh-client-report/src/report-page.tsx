/**
 * AI 报表页（列表/详情双态，上移自抖音工作台 `ReportPage.tsx`）：列表 =
 * SegmentedControl 日报/周报（切换重置分页）+ 刷新 + 7 列表（周期/状态 Tag
 * 五态/版本/覆盖账号/生成时间/说明失败码文案/查看 ghost）+ 加载更多 + 空态；
 * 详情 = 工具栏（返回/版本 Menu/生成中·提交中 status/重新生成
 * RiskConfirmation/导出 HTML ghost）+ 详情正文。F03/F09：`regenerate` 读取
 * 受理投影，可信目标立即打开目标详情（第一条详情请求就是目标 ID，新建与复用
 * 共用同一入口）；无可信目标或**结果未知**（传输收敛、发出后超时/取消、平台
 * 兜底码、幂等处理中/结果未知、无法识别的失败——请求可能已被受理，不得当拒绝）
 * 进入「提交结果待核对」，只读同类型同周期全部版本候选（去重、重复数据有限
 * 停止、坏页与无结果分开提示、失败保留已读候选、未穷尽不判无结果、有界分页 +
 * 显式继续），候选与
 * 版本分页走严格页读取，不自动重提也不武断认领。详情观察以视图代次实现所有
 * 权：openDetail/切版/closeDetail/卸载递增代次并作废在途读合并记录，每个
 * `await` 后复核，过时结果不写状态、不计失败、不清新计时器；轮询用一次性
 * `setTimeout`（结算后才排下一次，同目标同时至多一次在途读），连续 5 次真实
 * 失败或读到不可信载荷停止并显示「查询暂停」，权限等不可恢复失败立即暂停并
 * 直接给出原因，重试重建完整观察。「重新生成」确认后以
 * `{regenerateKeyPrefix}:{reportId}:{32hex}` 幂等键提交，同步拦重入，同一次
 * 点击的重试复用同键；同步锁按发起视图的代次归属，提交在途时关闭重开的新视图
 * 可明确另起（新键），旧请求的迟到收尾不清新视图的忙态；HTML 导出只对已就绪且
 * ID 与当前目标一致的详情开放
 * （文件名 = filePrefix + 日报或周报 + 周期）。请求函数、错误文案、文件名
 * 前缀、幂等键前缀、作品卡指标布局、账号明细列与平台口径文案由插件注入（后
 * 两者缺省为包内现行六列与词典）：本包不持有任何插件路径；页面内仅有的两处
 * 码判定是跨平台基础设施层固定语义（写请求「明确拒绝」允许清单、轮询不可恢复
 * 码），写请求其余失败一律保守归入「提交结果待核对」，业务错误码仍全部经注入
 * 的 errorText 解析。
 * @module
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { Button, Menu, RiskConfirmation, SegmentedControl, Tag } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { DataState } from '@yootun/dsh-client-ui-kit'
import css from './report.module.css'
import { attemptId, formatDateTime, shiftDay } from './format.ts'
import { createReportTranslate, type ReportLocaleKey, type ReportTranslate } from './locales.ts'
import { readRegenerateAck, readReportDetail, readReportIdentity, readReportList, ReportListBadPageError, type ReportDetail, type ReportListItem, type ReportWork } from './schema.ts'
import { periodTitle, ReportDetailBody, ReportDetailSkeleton } from './report-detail.tsx'
import { serializeReportHtml } from './report-export.ts'

/** 作品卡的指标布局，由插件声明。 */
export interface ReportWorkLayout {
  /** 卡片主行，4 个计数指标。 */
  primary: ReadonlyArray<{ key: string; label: string }>
  /** 次要指标行。 */
  secondary: ReadonlyArray<{ key: string; label: string; kind: 'count' | 'percent' | 'seconds' }>
  /** 完播进度条；不传不渲染。 */
  progress?: { key: string; kind: 'percent'; label: string }
}

/** 账号明细表的一个指标列（列序即注入序，跟在账号 / 成员 / 现有粉丝之后）。 */
export interface ReportAccountColumn {
  /** `ReportAccountRow.metrics` 的指标键；键为 `netFans` 的列带符号渲染。 */
  key: string
  /** 表头文案。 */
  label: string
}

/** 详情轮询间隔缺省值（服务端未给有效建议时的页面既有策略，毫秒）。 */
const DEFAULT_POLL_INTERVAL_MS = 5000

/** 轮询连续真实失败上限（达到即停止自动查询并显示「查询暂停」）。 */
const MAX_POLL_FAILURES = 5

/**
 * 版本清单单页上限。清单翻页读完，单次读取最多 {@linkcode VERSIONS_MAX_PAGES}
 * 页（重复数据也会有限停止），防止病态分页无限请求。
 */
const VERSIONS_PAGE_LIMIT = 50

/** 版本清单单次读取的页数上限（有界翻页；到达即停，显示已读部分并提示）。 */
const VERSIONS_MAX_PAGES = 10

/** 待核对候选分页单页上限（与主列表一致）。 */
const VERIFY_PAGE_LIMIT = 20

/** 待核对候选单次读取的页数上限（有界分页：达上限停下，等用户显式继续）。 */
const VERIFY_MAX_PAGES = 5

/**
 * 写请求「明确拒绝」的稳定码允许清单：失败方给出了权威答复，不存在「答复没送
 * 达」的未知态——权限与信任拒绝、调用未发起的可用性拒绝、路由停机、参数与幂等
 * 键校验、幂等冲突（同键不同载荷）、服务端报表业务码（REPORT_* 全家族：源不
 * 存在、功能未开放、超时、模型失败等，超时/失败可查看历史核对）。这些码按原
 * 错误分层展示原因并保留源版可操作性。其余一切失败都保守归为「提交结果不明」
 * 进入只读核对：传输收敛（host_unreachable）、连接器发出后超时/取消/网络/协议/
 * 服务器错误/调用中失效（workbench_call_* 系）、平台兜底码（三平台各自的收敛
 * 兜底，经 requestFailedCode 注入，不在本表枚举）、幂等处理中与结果未知
 * （IDEMPOTENCY_IN_PROGRESS / IDEMPOTENCY_OUTCOME_UNKNOWN）、白名单外服务端码
 * （workbench_call_failed 的掩蔽语义）、无法识别的码与非 Error 值——写请求可能
 * 已被受理，不得当拒绝，也不自动重提。本表只含跨平台契约与基础设施的固定语义，
 * 不枚举平台码。
 */
const REGEN_EXPLICIT_REJECTION_CODES: ReadonlySet<string> = new Set([
  // 权限与信任拒绝：执行前被路由/连接器/服务端拒绝，重试不会成功。
  'UNAUTHORIZED',
  'forbidden',
  'unknown_action',
  'workbench_unauthorized',
  'workbench_tool_denied',
  // 调用未发起的可用性拒绝：连接器在发起调用前失败，写请求没有到达服务端。
  'workbench_not_activated',
  'workbench_credential_unavailable',
  'workbench_tool_unavailable',
  // 路由层停机拒绝：请求在插件处置时被路由拒绝，连接器调用未发起。
  'plugin_disposing',
  // 服务端契约拒绝：参数与幂等键校验、幂等冲突。
  'VALIDATION_ERROR',
  'CONFIRMATION_REQUIRED',
  'INVALID_IDEMPOTENCY_KEY',
  'IDEMPOTENCY_KEY_REQUIRED',
  'idempotency_key_required',
  'IDEMPOTENCY_CONFLICT',
  // 服务端报表业务码全家族：权威业务答复（未开放/源不存在/超时/模型失败等），
  // 失败与不足的版本核对走查看历史，不走待核对。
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
])

/**
 * 提取写请求失败的稳定码：Error 带非空字符串 `code`（HostActionError 与各平台
 * 错误类的投影形态，与 `message` 同值）时取 `code`，否则取 `message`；非 Error
 * 值或空消息回退注入的平台兜底码 `requestFailedCode`（未注入时为 null）。
 */
function regenErrorCodeOf(error: unknown, fallbackCode: string | null): string | null {
  if (!(error instanceof Error)) return fallbackCode
  const code = (error as { code?: unknown }).code
  if (typeof code === 'string' && code !== '') return code
  const message = error.message
  return message === '' ? fallbackCode : message
}

/**
 * 查询不可恢复的稳定码（本机 Host 路由的信任拒绝与未知 action）：重试不会
 * 成功，轮询第一次遇到即暂停并直接给出对应原因，不消耗连续失败容忍次数。
 */
const POLL_UNRECOVERABLE_CODES: ReadonlySet<string> = new Set(['forbidden', 'unknown_action'])

/**
 * 详情读取的可区分结果：`ok` 为可信且 ID 匹配的成功；`failed` 为真实请求失败
 * （计轮询容忍次数）；`untrusted` 为坏包或身份不符（不写入、不导出、不当
 * pending）；`stale` 为视图已切换的过时结果（三不计：失败、计时器、通知）。
 * `primary` 为 true 表示本次调用发起了请求；合并在途读的加入者不驱动轮询续排
 * 与结算副作用。
 */
type DetailRead =
  | { kind: 'ok'; detail: ReportDetail; primary: boolean }
  | { kind: 'failed'; message: string | null; primary: boolean }
  | { kind: 'untrusted'; primary: boolean }
  | { kind: 'stale' }

/** 「提交结果待核对」的视图状态（受理无可信目标或结果未知时进入）。 */
interface RegenVerifyState {
  /** 发起提交的源版本 ID（仅作展示上下文；候选与源 ID 之间没有认领关系）。 */
  sourceId: string
  /** 候选读取范围：与源详情同类型同周期（服务端过滤 + 本地复核）。 */
  reportType: string
  periodStart: string | null
  /** 已读候选（按 reportId 去重，跨继续读取批次累积）。 */
  candidates: ReportListItem[]
  /** `loading` 翻页读取中；`ready` 本批读完；`error` 中途失败（保留已读候选）。 */
  phase: 'loading' | 'ready' | 'error'
  /** 列表数据出现重复（有限停止，不再继续翻页）。 */
  duplicateCursor: boolean
  /** 候选载荷坏页（`items` 不是数组；与读取失败、无结果分开提示）。 */
  badPage: boolean
  /** 已读页数（含历史继续批次；有界分页计数）。 */
  pagesRead: number
  /** 服务端已无下一页；`false` 且 `phase: 'ready'` 时显示「继续读取」入口。 */
  exhausted: boolean
  /** 下一批的读取位置（服务端游标原样保存；null = 无）。 */
  nextCursor: string | null
  /** 已使用过的读取位置（跨批次累积，重复检测）。 */
  usedCursors: string[]
  /** 已收候选的 reportId（跨批次去重）。 */
  seenIds: string[]
}

/** 报表页组件的 props（注入面见模块注释）。 */
export interface ReportPageProps {
  /** 请求函数：各插件用自己的 hostAction 构造。action 名为 report.list、report.get、report.regenerate。 */
  request: (action: string, args?: Record<string, unknown>) => Promise<Record<string, unknown>>
  /** 当前语言：选择报表词条与数值、日期的格式。取值与两个插件页面的 localeTag 相同。 */
  locale: 'zh' | 'en'
  /** 稳定码到文案：报表码、连接失败码、路由拒绝码都经它解析；码为空时给出该域的默认文案。 */
  errorText: (code: string | null) => string
  /** 轻通知（导出完成、重新生成失败等）。 */
  onNotice: (text: string, tone?: 'success') => void
  /** 导出文件名前缀，由插件词典提供（如「抖音运营」「视频号运营」）。 */
  filePrefix: string
  /** 「重新生成」幂等键的前缀（如 douyin:report_regenerate），键为前缀加 reportId 加本包生成的后缀。 */
  regenerateKeyPrefix: string
  /** 请求失败的兜底码：详情读取抛非 Error 值与不可信详情载荷时传给 errorText 的稳定码；不传传 null，由注入方给域默认文案。 */
  requestFailedCode?: string | undefined
  /** 作品卡的指标布局，由插件声明。 */
  work: ReportWorkLayout
  /** 作品卡的扩展区；视频号用它渲染流量来源与最大流失点，抖音不传。 */
  renderWorkExtra?: ((work: ReportWork) => ReactNode) | undefined
  /** 账号明细表的指标列（账号 / 成员 / 现有粉丝 三列之后）。缺省为现行的
   *  plays / netFans / publishes / likes / comments / shares 六列与包内文案。 */
  accountColumns?: ReadonlyArray<ReportAccountColumn> | undefined
  /** 平台口径文案覆盖：键为包内 ReportLocaleKey，值覆盖该语言的词典项。
   *  只影响文案，不影响结构。 */
  copy?: Partial<Record<ReportLocaleKey, string>> | undefined
}

/** 报表页组件。 */
export function ReportPage(props: ReportPageProps): ReactNode {
  const t = createReportTranslate(props.locale, props.copy)
  const [reportType, setReportType] = useState<'daily' | 'weekly'>('daily')
  const [items, setItems] = useState<ReportListItem[]>([])
  const [listState, setListState] = useState<'loading' | 'ready' | 'error'>('loading')
  const [listError, setListError] = useState<string | null>(null)
  // 「加载更多」的失败提示（失败列表保留已加载数据，按钮旁提示与重试；
  // 首屏失败才整块错误）。null = 无在途错误。
  const [moreError, setMoreError] = useState<string | null>(null)
  // 详情结算 succeeded 后的静默列表刷新失败：保留已加载行，只提示待刷新。
  const [listStale, setListStale] = useState(false)
  const [hasMore, setHasMore] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [detailId, setDetailId] = useState<string | null>(null)
  const [detail, setDetail] = useState<ReportDetail | null>(null)
  const [detailState, setDetailState] = useState<'loading' | 'ready' | 'error'>('loading')
  const [detailError, setDetailError] = useState<string | null>(null)
  const [versions, setVersions] = useState<ReportListItem[]>([])
  const [versionsState, setVersionsState] = useState<'loading' | 'ready' | 'error'>('loading')
  const [pollPaused, setPollPaused] = useState(false)
  // 查询暂停的直接原因码（权限等不可恢复失败时给出对应指引；普通连续失败为 null）。
  const [pollPausedCode, setPollPausedCode] = useState<string | null>(null)
  const [versionsPartial, setVersionsPartial] = useState(false)
  const [regenVerify, setRegenVerify] = useState<RegenVerifyState | null>(null)
  const [regenerating, setRegenerating] = useState(false)
  const [regenConfirmOpen, setRegenConfirmOpen] = useState(false)
  const [regenAck, setRegenAck] = useState(false)
  const [regenKey, setRegenKey] = useState<string | null>(null)
  const [exportingHtml, setExportingHtml] = useState(false)
  const cursorRef = useRef<string | null>(null)
  // 视图所有权代次：openDetail / closeDetail / 卸载递增；每个 await 后复核，
  // 代次不符的结果一律丢弃（不写状态、不计失败、不排计时器）。
  const viewEpochRef = useRef(0)
  // 在途详情读：创建时的视图代次 + 目标 ID + promise + 一次性 token。合并只对
  // 同一视图内的同目标读生效；视图代次变化时整体作废（关闭/切版后重开同一目标
  // 必须重发读取，不得 join 旧视图的过时在途）。清理按 token 身份比对，旧读的
  // 收尾不清掉新视图的记录。
  const inFlightRef = useRef<{ view: number; id: string; token: symbol; promise: Promise<DetailRead> } | null>(null)
  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const listSeqRef = useRef(0)
  const versionsSeqRef = useRef(0)
  const verifySeqRef = useRef(0)
  const regenAttemptRef = useRef(0)
  // 重新生成的同步重入闸门：记录发起视图的代次。同一视图内的第二次调用（确认框
  // 双击等 regenerating state 尚未提交的事件帧）被拦下；提交在途时关闭重开的新
  // 视图不受旧锁影响，旧请求的迟到收尾只清自己视图的锁，不解锁新视图的在途提交。
  const regenBusyRef = useRef<number | null>(null)
  const requestFailedCode = props.requestFailedCode ?? null

  const stopPollTimer = useCallback((): void => {
    if (pollTimerRef.current !== null) {
      clearTimeout(pollTimerRef.current)
      pollTimerRef.current = null
    }
  }, [])

  useEffect(() => () => {
    viewEpochRef.current += 1
    stopPollTimer()
    inFlightRef.current = null
  }, [stopPollTimer])

  const loadList = useCallback(async (options?: { more?: boolean; silent?: boolean }): Promise<void> => {
    const seq = ++listSeqRef.current
    if (options?.more === true) setLoadingMore(true)
    else if (options?.silent !== true) {
      setListState('loading')
      setMoreError(null)
    }
    try {
      const res = await props.request('report.list', {
        reportType,
        limit: 20,
        ...(options?.more === true && cursorRef.current !== null ? { cursor: cursorRef.current } : {}),
      })
      if (listSeqRef.current !== seq) return
      const view = readReportList(res)
      cursorRef.current = view.nextCursor
      setHasMore(view.nextCursor !== null)
      setItems(previous => (options?.more === true ? [...previous, ...view.items] : view.items))
      setListState('ready')
      setListError(null)
      setMoreError(null)
      setListStale(false)
    } catch (error) {
      if (listSeqRef.current !== seq) return
      // 加载更多失败保留已加载的行，只在按钮旁提示；静默刷新失败只标记待刷新；
      // 首屏失败才整块错误。
      if (options?.more === true) {
        setMoreError(error instanceof Error ? error.message : requestFailedCode)
      } else if (options?.silent === true) {
        setListStale(true)
      } else {
        setListState('error')
        setListError(error instanceof Error ? error.message : requestFailedCode)
      }
    } finally {
      if (listSeqRef.current === seq) setLoadingMore(false)
    }
  }, [props.request, requestFailedCode, reportType])

  useEffect(() => {
    cursorRef.current = null
    setItems([])
    void loadList()
  }, [loadList])

  /**
   * 详情读取（可区分成功、真实失败、不可信载荷、过时结果）。合并只发生在同一
   * 视图代次内的同目标读取（手动刷新与轮询 tick 不另发请求）；跨视图一律重发，
   * 不 join 旧视图的过时在途。首个 `await` 后复核视图代次，再核读取身份：返回
   * ID 与请求不符或状态缺失的载荷为 `untrusted`，不写入页面状态。收尾按
   * promise 身份清理在途记录，旧读不覆盖新读的记录。
   */
  const loadDetail = useCallback(async (reportId: string, options?: { silent?: boolean }): Promise<DetailRead> => {
    const view = viewEpochRef.current
    const joined = inFlightRef.current
    if (joined !== null && joined.view === view && joined.id === reportId) {
      const outcome = await joined.promise
      if (viewEpochRef.current !== view) return { kind: 'stale' }
      return outcome.kind === 'stale' ? outcome : { ...outcome, primary: false }
    }
    if (options?.silent !== true) setDetailState('loading')
    const token = Symbol('detail-read')
    const promise = (async (): Promise<DetailRead> => {
      try {
        const res = await props.request('report.get', { reportId })
        if (viewEpochRef.current !== view) return { kind: 'stale' }
        const identity = readReportIdentity(res)
        if (identity.reportId !== reportId || identity.status === null) return { kind: 'untrusted', primary: true }
        const projected = readReportDetail(res)
        setDetail(projected)
        setDetailState('ready')
        setDetailError(null)
        return { kind: 'ok', detail: projected, primary: true }
      } catch (error) {
        if (viewEpochRef.current !== view) return { kind: 'stale' }
        return { kind: 'failed', message: error instanceof Error ? error.message : requestFailedCode, primary: true }
      } finally {
        if (inFlightRef.current !== null && inFlightRef.current.token === token) inFlightRef.current = null
      }
    })()
    inFlightRef.current = { view, id: reportId, token, promise }
    return promise
  }, [props.request, requestFailedCode])

  /**
   * 版本清单（只读切换；带独立请求身份，失败不阻断可信详情）。翻页读完同类型
   * 同周期的全部版本：严格页读取（缺 `items`、损坏行与非字符串游标算坏页，不
   * 静默伪装成空清单）、行本地复核同类型同周期（与待核对候选同口径：行缺类型
   * 键或缺周期键不能证明同类型同周期，不进当前报告的菜单）、按 reportId 去重、
   * 重复游标有限停止、单次读取页数有界；重复游标与到达页数上限都表示清单可能
   * 不止已读部分，保留已读部分并提示不完整。
   */
  const loadVersions = useCallback(async (report: Pick<ReportDetail, 'reportType' | 'periodStart'>, view: number): Promise<void> => {
    const seq = ++versionsSeqRef.current
    setVersionsState('loading')
    try {
      const collected = new Map<string, ReportListItem>()
      const usedCursors = new Set<string>()
      let cursor: string | null = null
      let partial = false
      for (let page = 0; page < VERSIONS_MAX_PAGES; page += 1) {
        const res = await props.request('report.list', {
          reportType: report.reportType,
          ...(report.periodStart !== null ? { periodStart: report.periodStart } : {}),
          allVersions: true,
          limit: VERSIONS_PAGE_LIMIT,
          ...(cursor !== null ? { cursor } : {}),
        })
        if (viewEpochRef.current !== view || versionsSeqRef.current !== seq) return
        const current = readReportList(res, { strict: true })
        for (const item of current.items) {
          const samePeriod = report.periodStart === null || item.periodStart === report.periodStart
          if (item.reportType === report.reportType && samePeriod && !collected.has(item.reportId)) collected.set(item.reportId, item)
        }
        if (cursor !== null) usedCursors.add(cursor)
        if (current.nextCursor === null) break
        if (usedCursors.has(current.nextCursor)) {
          partial = true
          break
        }
        cursor = current.nextCursor
        if (page === VERSIONS_MAX_PAGES - 1) partial = true
      }
      if (viewEpochRef.current !== view || versionsSeqRef.current !== seq) return
      setVersions([...collected.values()])
      setVersionsPartial(partial)
      setVersionsState('ready')
    } catch {
      if (viewEpochRef.current !== view || versionsSeqRef.current !== seq) return
      setVersionsState('error')
    }
  }, [props.request])

  /**
   * 待核对候选读取：按读取位置翻同类型同周期的完整候选列表。严格页读取（缺
   * `items`、损坏行与非字符串游标算坏页，丢弃不可信信息不得伪装成无结果）、
   * 去重（跨继续批次）、重复游标有限停止、坏页与读取失败保留已读候选并分别
   * 提示；单次读取最多 {@linkcode VERIFY_MAX_PAGES} 页，到达上限停下
   * （`exhausted: false`），由用户显式继续（`resume` 传入当前状态从上次位置
   * 续读，不从头重读）。源详情带周期时行必须给出相同周期才算匹配（缺周期键的
   * 行不当同周期候选，不跨周期认领）。
   */
  const loadVerifyCandidates = useCallback(async (scope: { reportType: string; periodStart: string | null }, view: number, resume?: RegenVerifyState): Promise<void> => {
    const seq = ++verifySeqRef.current
    const firstPage = resume === undefined
    setRegenVerify(previous => previous === null ? previous : {
      ...previous,
      candidates: firstPage ? [] : previous.candidates,
      phase: 'loading',
      duplicateCursor: false,
      badPage: false,
    })
    const seen = new Set<string>(firstPage ? [] : resume?.seenIds ?? [])
    const usedCursors = new Set<string>(firstPage ? [] : resume?.usedCursors ?? [])
    const collected: ReportListItem[] = firstPage ? [] : [...resume?.candidates ?? []]
    let duplicate = false
    let badPage = false
    let cursor = firstPage ? null : resume?.nextCursor ?? null
    let pages = firstPage ? 0 : resume?.pagesRead ?? 0
    let exhausted = false
    try {
      while (pages < (firstPage ? 0 : resume?.pagesRead ?? 0) + VERIFY_MAX_PAGES) {
        const res = await props.request('report.list', {
          reportType: scope.reportType,
          ...(scope.periodStart !== null ? { periodStart: scope.periodStart } : {}),
          allVersions: true,
          limit: VERIFY_PAGE_LIMIT,
          ...(cursor !== null ? { cursor } : {}),
        })
        if (viewEpochRef.current !== view || verifySeqRef.current !== seq) return
        const page = readReportList(res, { strict: true })
        pages += 1
        for (const item of page.items) {
          // 服务端过滤为准，本地按同类型同周期复核；行缺类型键（投影为空串）
          // 或缺周期键不能证明同类型同周期，不当作本次提交的候选（不跨周期
          // 认领，与版本菜单复核同口径）。
          const samePeriod = scope.periodStart === null || item.periodStart === scope.periodStart
          if (item.reportType === scope.reportType && samePeriod && !seen.has(item.reportId)) {
            seen.add(item.reportId)
            collected.push(item)
          }
        }
        if (cursor !== null) usedCursors.add(cursor)
        if (page.nextCursor === null) {
          exhausted = true
          break
        }
        if (usedCursors.has(page.nextCursor)) {
          duplicate = true
          break
        }
        cursor = page.nextCursor
      }
      if (viewEpochRef.current !== view || verifySeqRef.current !== seq) return
      setRegenVerify(previous => previous === null ? previous : {
        ...previous,
        candidates: collected,
        phase: 'ready',
        duplicateCursor: duplicate,
        badPage: false,
        pagesRead: pages,
        exhausted,
        nextCursor: exhausted ? null : cursor,
        usedCursors: [...usedCursors],
        seenIds: [...seen],
      })
    } catch (error) {
      if (viewEpochRef.current !== view || verifySeqRef.current !== seq) return
      badPage = error instanceof ReportListBadPageError
      setRegenVerify(previous => previous === null ? previous : {
        ...previous,
        candidates: collected,
        phase: 'error',
        duplicateCursor: duplicate,
        badPage,
        pagesRead: pages,
        exhausted,
        nextCursor: exhausted ? null : cursor,
        usedCursors: [...usedCursors],
        seenIds: [...seen],
      })
    }
  }, [props.request])

  /**
   * 详情观察流程：非 silent 首读 + 版本清单 + 在途则按间隔轮询。轮询用一次性
   * `setTimeout`：结算后仍活跃（pending/running）才排下一次；慢但成功不计失败；
   * 真实失败累计到上限停止并显示「查询暂停」；不可信载荷直接暂停。合并加入者
   * 不驱动续排与结算副作用。每次 openDetail/重试新建本流程，失败计数随之清零。
   */
  const observe = useCallback((reportId: string, view: number, intervalMs: number): void => {
    let failures = 0
    const interval = intervalMs
    const schedule = (): void => {
      if (viewEpochRef.current !== view) return
      stopPollTimer()
      pollTimerRef.current = setTimeout(() => {
        pollTimerRef.current = null
        void tick()
      }, interval)
    }
    const settle = (projected: ReportDetail): void => {
      if (projected.status === 'pending' || projected.status === 'running') {
        schedule()
        return
      }
      if (projected.status === 'succeeded') {
        // 只有服务端 succeeded 才静默刷新主列表的当前版；列表失败只提示待刷新。
        void loadList({ silent: true })
      }
    }
    const tick = async (): Promise<void> => {
      if (viewEpochRef.current !== view) return
      const outcome = await loadDetail(reportId, { silent: true })
      if (outcome.kind === 'stale' || !outcome.primary) return
      if (outcome.kind === 'ok') {
        failures = 0
        if (outcome.detail.status === 'succeeded') {
          // 成功结算同步一次版本清单（新当前版以服务端为准）与主列表。
          void loadVersions(outcome.detail, view)
        }
        settle(outcome.detail)
      } else if (outcome.kind === 'failed') {
        if (outcome.message !== null && POLL_UNRECOVERABLE_CODES.has(outcome.message)) {
          // 权限等不可恢复失败：重试不会成功，第一次即暂停并直接给出对应原因，
          // 不消耗连续失败容忍次数。
          setPollPaused(true)
          setPollPausedCode(outcome.message)
        } else {
          failures += 1
          if (failures >= MAX_POLL_FAILURES) setPollPaused(true)
          else schedule()
        }
      } else if (outcome.kind === 'untrusted') {
        setPollPaused(true)
      }
    }
    void (async () => {
      const outcome = await loadDetail(reportId)
      if (viewEpochRef.current !== view) return
      if (outcome.kind === 'ok') {
        if (outcome.primary) {
          // 打开目标即拉版本清单（在途/历史版也需要菜单）；其余由 settle 驱动。
          void loadVersions(outcome.detail, view)
          settle(outcome.detail)
        }
      } else if (outcome.kind === 'failed') {
        setDetailState('error')
        setDetailError(outcome.message)
      } else if (outcome.kind === 'untrusted') {
        // 坏包不展示内容也不进入轮询：以域默认文案呈现加载失败。
        setDetailState('error')
        setDetailError(requestFailedCode)
      }
    })()
  }, [loadDetail, loadList, loadVersions, requestFailedCode])

  /**
   * 打开一个目标：递增视图代次、作废旧视图的在途合并记录、清空旧正文并锁导出，
   * 第一条详情请求就是该 ID。上一视图的提交中/确认框状态一并清零，不残留到
   * 新视图。
   */
  const openDetail = useCallback((reportId: string, options?: { pollIntervalMs?: number | null }): void => {
    const view = ++viewEpochRef.current
    stopPollTimer()
    inFlightRef.current = null
    setDetailId(reportId)
    setDetail(null)
    setDetailState('loading')
    setDetailError(null)
    setVersions([])
    setVersionsState('loading')
    setVersionsPartial(false)
    setPollPaused(false)
    setPollPausedCode(null)
    setRegenVerify(null)
    setRegenKey(null)
    setRegenConfirmOpen(false)
    setRegenAck(false)
    setRegenerating(false)
    void observe(reportId, view, options?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS)
  }, [observe])

  const closeDetail = useCallback((): void => {
    viewEpochRef.current += 1
    stopPollTimer()
    inFlightRef.current = null
    setDetailId(null)
    setDetail(null)
    setVersions([])
    setVersionsState('loading')
    setVersionsPartial(false)
    setPollPaused(false)
    setPollPausedCode(null)
    setRegenVerify(null)
    setRegenKey(null)
    setRegenConfirmOpen(false)
    setRegenAck(false)
    setRegenerating(false)
  }, [stopPollTimer])

  /** 查询暂停后的重试：重建完整观察流程（首读 + 版本清单 + 轮询），不发写请求。 */
  const resumeObservation = useCallback((): void => {
    if (detailId === null) return
    setPollPaused(false)
    setPollPausedCode(null)
    void observe(detailId, viewEpochRef.current, DEFAULT_POLL_INTERVAL_MS)
    // observe 的 async 部分自行驱动状态；此处无需 await。
  }, [detailId, observe])

  /** 版本清单加载失败后的重试（详情正文不受影响）。 */
  const reloadVersions = useCallback((): void => {
    if (detail === null) return
    void loadVersions(detail, viewEpochRef.current)
  }, [detail, loadVersions])

  /** 待核对候选的刷新入口：清空已读候选从头重读（沿用同一读取范围；不重新提交）。 */
  const refreshVerify = useCallback((): void => {
    if (regenVerify === null) return
    void loadVerifyCandidates({ reportType: regenVerify.reportType, periodStart: regenVerify.periodStart }, viewEpochRef.current)
  }, [loadVerifyCandidates, regenVerify])

  /** 待核对候选的显式继续入口：从上次读取位置续读下一批（不去重置，不重新提交）。 */
  const continueVerify = useCallback((): void => {
    if (regenVerify === null || regenVerify.phase !== 'ready' || regenVerify.exhausted || regenVerify.nextCursor === null) return
    void loadVerifyCandidates(
      { reportType: regenVerify.reportType, periodStart: regenVerify.periodStart },
      viewEpochRef.current,
      regenVerify,
    )
  }, [loadVerifyCandidates, regenVerify])

  /** 进入「提交结果待核对」：按源详情的读取范围发起候选读取（只读，不重新提交）。 */
  const enterRegenVerify = useCallback((sourceId: string, source: Pick<ReportDetail, 'reportType' | 'periodStart'>, view: number): void => {
    const scope = { reportType: source.reportType, periodStart: source.periodStart }
    setRegenVerify({
      sourceId,
      ...scope,
      candidates: [],
      phase: 'loading',
      duplicateCursor: false,
      badPage: false,
      pagesRead: 0,
      exhausted: false,
      nextCursor: null,
      usedCursors: [],
      seenIds: [],
    })
    void loadVerifyCandidates(scope, view)
  }, [loadVerifyCandidates])

  /**
   * 重新生成（确认后）：同步段固定源 ID、周期、报告类型、视图代次与本次键，
   * 同步闸门按视图代次拦同视图重入（双击）；提交在途关闭重开的新视图不受旧锁
   * 影响，明确确认后另起新键。受理可信目标 → 打开目标详情（服务端建议间隔随
   * 行）；无可信目标或结果未知 → 进入「提交结果待核对」（只读候选，不自动重
   * 提）；明确拒绝 → 按原错误分层展示原因，保留源版与可操作性。迟到的
   * `finally` 只清自己视图的锁与自己这轮的忙态。
   */
  const regenerate = useCallback((): void => {
    const view = viewEpochRef.current
    if (regenBusyRef.current === view || regenerating || detail === null || detailId === null) return
    regenBusyRef.current = view
    const sourceId = detailId
    const source = detail
    const attempt = ++regenAttemptRef.current
    const key = regenKey ?? `${props.regenerateKeyPrefix}:${sourceId}:${attemptId()}`
    setRegenKey(key)
    setRegenerating(true)
    void (async () => {
      try {
        const res = await props.request('report.regenerate', { reportId: sourceId, idempotencyKey: key })
        if (viewEpochRef.current !== view) return
        const ack = readRegenerateAck(res)
        if (ack.reportId !== null) {
          // 新建与复用共用同一入口；下一次操作在新视图里生成新键。
          setRegenKey(null)
          openDetail(ack.reportId, { pollIntervalMs: ack.pollIntervalMs })
          return
        }
        // 无可信目标：不虚构结果，进入待核对；再次生成需要用户明确确认并换新键。
        setRegenKey(null)
        enterRegenVerify(sourceId, source, view)
      } catch (error) {
        if (viewEpochRef.current !== view) return
        // 明确拒绝（权限、校验、幂等冲突、报表域确定性拒绝）：按原错误分层展示
        // 原因，保留源版与可操作性，本次键保留给同意图重试。其余失败保守视为
        // 「提交结果不明」（传输收敛、发出后超时/取消、平台兜底码、幂等处理中/
        // 结果未知、无法识别的码与非 Error 值）：请求可能已被受理，不得当拒绝，
        // 也不自动重提；进入只读核对，用户明确另起一次操作才重新确认并生成新键。
        const code = regenErrorCodeOf(error, requestFailedCode)
        if (code !== null && REGEN_EXPLICIT_REJECTION_CODES.has(code)) {
          props.onNotice(props.errorText(code))
          return
        }
        setRegenKey(null)
        enterRegenVerify(sourceId, source, view)
      } finally {
        if (regenBusyRef.current === view) regenBusyRef.current = null
        if (regenAttemptRef.current === attempt) setRegenerating(false)
      }
    })()
  }, [detail, detailId, enterRegenVerify, openDetail, props, regenKey, regenerating])

  /** 详情已就绪且 ID 与当前目标一致、非在途状态时才可导出（失败/不足版仍按原规则可导出）。 */
  const exportReady = detail !== null
    && detailId !== null
    && detail.reportId === detailId
    && detail.status !== 'pending'
    && detail.status !== 'running'

  /** HTML 导出：自包含单文件（token 解析内联 + details 全展开）；输入从同一已验证详情推导。 */
  const exportHtml = useCallback((): void => {
    if (!exportReady) return
    const target = detail
    if (target === null || detailId === null || target.reportId !== detailId) return
    setExportingHtml(true)
    try {
      const html = serializeReportHtml(target, t, props.locale, props.accountColumns)
      const blob = new Blob([html], { type: 'text/html;charset=utf-8' })
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = `${reportFileStem(target, props.filePrefix, t)}.html`
      document.body.appendChild(anchor)
      anchor.click()
      anchor.remove()
      URL.revokeObjectURL(url)
      props.onNotice(t('report.htmlDone'))
    } catch {
      props.onNotice(t('report.exportFailed'))
    } finally {
      setExportingHtml(false)
    }
  }, [detail, detailId, exportReady, props, t])

  if (detailId !== null) {
    const generating = detail?.status === 'pending' || detail?.status === 'running'
    return (
      <div className={css.pageBody}>
        <div className={css.workToolbarRow}>
          <Button variant='ghost' size='sm' onClick={closeDetail}>{t('report.back')}</Button>
          <VersionMenu versions={versions} selectedId={detailId} t={t} onSelect={id => openDetail(id)} />
          {versionsState === 'error' && detail !== null && (
            <Button variant='ghost' size='sm' onClick={reloadVersions}>{t('report.versionLoadFailed')}</Button>
          )}
          {versionsState === 'ready' && versionsPartial && (
            <span className={css.inlineHint}>{t('report.versionPartial')}</span>
          )}
          <span className={css.workToolbarRow}>
            {generating && <span className={css.inlineHint} role='status'>{t('report.generating')}</span>}
            {regenerating && <span className={css.inlineHint} role='status'>{t('report.submitting')}</span>}
            <Button
              variant='ghost'
              size='sm'
              disabled={detail === null || generating || regenerating}
              aria-busy={regenerating || undefined}
              onClick={() => { setRegenAck(false); setRegenConfirmOpen(true) }}
            >
              {regenerating ? t('report.submitting') : t('report.regenerate')}
            </Button>
            <Button variant='ghost' size='sm' disabled={exportingHtml || !exportReady} aria-busy={exportingHtml || undefined} onClick={exportHtml}>
              {exportingHtml ? t('report.exporting') : t('report.exportHtml')}
            </Button>
          </span>
        </div>
        {pollPaused && (
          <p className={css.inlineHint} role='status'>
            {`${t('report.pollPaused')} · ${pollPausedCode !== null ? props.errorText(pollPausedCode) : t('report.pollPausedHint')}`}
            <Button variant='ghost' size='sm' onClick={resumeObservation}>{t('report.retry')}</Button>
          </p>
        )}
        {regenVerify !== null && (
          <section className={css.reportInsufficient} role='status'>
            <p>{t('report.verifyTitle')}</p>
            <p className={css.inlineHint}>{t('report.verifyHint')}</p>
            {regenVerify.phase === 'loading' && <p className={css.inlineHint}>{t('report.refreshing')}</p>}
            {regenVerify.phase === 'error' && regenVerify.badPage && <p className={css.formError} role='alert'>{t('report.verifyBadPage')}</p>}
            {regenVerify.phase === 'error' && !regenVerify.badPage && <p className={css.formError} role='alert'>{t('report.verifyListFailed')}</p>}
            {regenVerify.duplicateCursor && <p className={css.inlineHint}>{t('report.verifyDuplicate')}</p>}
            {/* 空态只表示「已穷尽且读到的列表没有匹配候选」：读取失败与坏页是数据
                问题，重复游标与到达页数上限是未穷尽，都不说成「查无候选」。 */}
            {regenVerify.phase === 'ready' && regenVerify.exhausted && !regenVerify.duplicateCursor && regenVerify.candidates.length === 0 && (
              <p className={css.inlineHint}>{t('report.verifyEmpty')}</p>
            )}
            {regenVerify.phase === 'ready' && !regenVerify.duplicateCursor && !regenVerify.exhausted && (
              <>
                {regenVerify.candidates.length > 0 && (
                  <p className={css.inlineHint}>{t('report.verifyTruncated', { count: regenVerify.candidates.length })}</p>
                )}
                <Button variant='ghost' size='sm' onClick={continueVerify}>{t('report.verifyMore')}</Button>
              </>
            )}
            {regenVerify.candidates.length > 0 && (
              <div className={`${css.tableWrap} ${css.verifyTableWrap}`} role='region' aria-label={t('report.verifyTitle')} tabIndex={0}>
                <table className={css.dataTable} aria-label={t('report.verifyTitle')}>
                  <thead>
                    <tr>
                      {[t('report.col.period'), t('report.col.status'), t('report.col.version'), t('report.col.generatedAt'), ''].map((label, index) => (
                        <th key={index} scope='col' className={index === 4 ? css.cellAction : undefined}>{label}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {regenVerify.candidates.map(item => {
                      const pill = statusPill(item)
                      return (
                        <tr key={item.reportId}>
                          <td className={css.cellMain}>{periodTitle(item, t)}</td>
                          <td><Tag tone={pill.tone}>{t(pill.label)}</Tag></td>
                          <td>{item.version === null ? '—' : `v${item.version}${item.isCurrent ? t('report.versionCurrent') : ''}`}</td>
                          <td>{formatDateTime(item.finishedAt ?? item.createdAt)}</td>
                          <td className={css.cellAction}>
                            <Button variant='ghost' size='sm' onClick={() => openDetail(item.reportId)}>{t('report.view')}</Button>
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            )}
            <Button variant='ghost' size='sm' onClick={refreshVerify}>{t('report.verifyRetry')}</Button>
          </section>
        )}
        {detailState === 'loading'
          ? (
            // 加载态与最终内容形状相似（KPI 数值骨架 + 趋势图形骨架 + 账号表行骨架），
            // 不用整块骨架。
            <ReportDetailSkeleton t={t} weekly={(detail?.reportType ?? reportType) === 'weekly'} />
          )
          : (
            <DataState state={detailState} shape='block' onRetry={resumeObservation}>
              {detailState === 'error' && detailError !== null && (
                <p className={css.formError} role='alert'>{props.errorText(detailError)}</p>
              )}
              {detailState === 'ready' && detail !== null && (
                <ReportDetailBody
                  detail={detail}
                  t={t}
                  locale={props.locale}
                  errorText={props.errorText}
                  work={props.work}
                  renderWorkExtra={props.renderWorkExtra}
                  accountColumns={props.accountColumns}
                  onRegenerate={() => { setRegenAck(false); setRegenConfirmOpen(true) }}
                />
              )}
            </DataState>
          )}
        {regenConfirmOpen && detail !== null && (
          <RiskConfirmation
            open
            title={t('report.regenerateTitle')}
            description={t('report.regenerateBody')}
            acknowledgeLabel={t('report.regenerateBody')}
            cancelLabel={t('report.cancel')}
            closeLabel={t('report.dialogClose')}
            confirmLabel={t('report.regenerateConfirm')}
            acknowledged={regenAck}
            onAcknowledgedChange={setRegenAck}
            onCancel={() => { setRegenConfirmOpen(false); setRegenAck(false) }}
            onConfirm={() => { setRegenConfirmOpen(false); regenerate() }}
          />
        )}
      </div>
    )
  }

  return (
    <div className={css.pageBody}>
      <div className={css.workToolbarRow}>
        <SegmentedControl
          id='yootun-report-type'
          options={[{ value: 'daily', label: t('report.daily') }, { value: 'weekly', label: t('report.weekly') }]}
          value={reportType}
          onChange={value => { setReportType(value) }}
          label={t('report.regionLabel')}
        />
        <Button variant='ghost' size='sm' disabled={listState === 'loading'} aria-busy={listState === 'loading' || undefined} onClick={() => { void loadList() }}>
          {listState === 'loading' ? t('report.refreshing') : t('report.refresh')}
        </Button>
      </div>
      {listState === 'error' && (
        <p className={css.formError} role='alert'>{props.errorText(listError)}</p>
      )}
      {listStale && listState === 'ready' && (
        <p className={css.inlineHint} role='status'>
          {t('report.listStale')}
          <Button variant='ghost' size='sm' onClick={() => { void loadList() }}>{t('report.retry')}</Button>
        </p>
      )}
      <DataState state={listState} shape='rows' onRetry={() => { void loadList() }}>
        {listState === 'ready' && items.length === 0 && (
          <div className={css.emptyState} role='status'><p>{t('report.empty')}</p></div>
        )}
        {items.length > 0 && (
          <div className={css.tableWrap} role='region' aria-label={t('report.regionLabel')} tabIndex={0}>
            <table className={css.dataTable} aria-label={t('report.regionLabel')}>
              <thead>
                <tr>
                  {[t('report.col.period'), t('report.col.status'), t('report.col.version'), t('report.col.coverage'),
                    t('report.col.generatedAt'), t('report.col.note'), ''].map((label, index) => (
                      <th key={index} scope='col' className={index === 6 ? css.cellAction : undefined}>{label}</th>
                    ))}
                </tr>
              </thead>
              <tbody>
                {items.map(item => {
                  const pill = statusPill(item)
                  return (
                    <tr key={item.reportId}>
                      <td className={css.cellMain}>{periodTitle({ reportType: item.reportType, periodStart: item.periodStart, periodEnd: item.periodEnd }, t)}</td>
                      <td><Tag tone={pill.tone}>{t(pill.label)}</Tag></td>
                      <td>{item.version === null ? '—' : `v${item.version}`}</td>
                      <td>{item.coveredAccounts !== null || item.totalAccounts !== null ? `${item.coveredAccounts ?? '—'}/${item.totalAccounts ?? '—'}` : '—'}</td>
                      <td>{formatDateTime(item.finishedAt ?? item.createdAt)}</td>
                      <td className={css.cellNote}>
                        {item.status === 'failed' && item.errorCode !== null
                          ? props.errorText(item.errorCode)
                          : item.summary ?? '—'}
                      </td>
                      <td className={css.cellAction}><Button variant='ghost' size='sm' onClick={() => openDetail(item.reportId)}>{t('report.view')}</Button></td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
        {hasMore && items.length > 0 && (
          <div className={css.loadMoreRow}>
            <Button variant='ghost' size='sm' disabled={loadingMore} aria-busy={loadingMore || undefined} onClick={() => { void loadList({ more: true }) }}>
              {t('report.loadMore')}
            </Button>
            {moreError !== null && (
              <span className={css.loadMoreError}>
                <span className={css.formError} role='alert'>{props.errorText(moreError)}</span>
                <Button variant='ghost' size='sm' onClick={() => { void loadList({ more: true }) }}>{t('report.retry')}</Button>
              </span>
            )}
          </div>
        )}
      </DataState>
    </div>
  )
}

/**
 * 版本 Menu（v{n} · 状态 · 当前）。`selectedId` 是用户正在看的版本；「当前」
 * 标记只按服务端 `isCurrent`——选中历史版或在途版时，菜单仍准确标记真正的
 * 当前版，列表未返回时不猜。
 */
function VersionMenu(props: { versions: ReportListItem[]; selectedId: string; t: ReportTranslate; onSelect: (id: string) => void }): ReactNode {
  const [open, setOpen] = useState(false)
  if (props.versions.length === 0) return null
  const selected = props.versions.find(item => item.reportId === props.selectedId)
  const labelOf = (item: ReportListItem): string => {
    const pill = statusPill(item)
    return `v${item.version ?? '—'} · ${props.t(pill.label)}${item.isCurrent ? props.t('report.versionCurrent') : ''}`
  }
  return (
    <Menu
      open={open}
      anchor={(
        <Button
          variant='outline'
          size='sm'
          aria-haspopup='menu'
          aria-expanded={open}
          aria-label={props.t('report.version')}
          onClick={() => { setOpen(value => !value) }}
        >
          {selected !== undefined ? labelOf(selected) : props.t('report.version')}
        </Button>
      )}
      items={props.versions.map(item => ({ id: item.reportId, label: labelOf(item) }))}
      selectedId={props.selectedId}
      onSelect={id => {
        setOpen(false)
        props.onSelect(id)
      }}
      onClose={() => { setOpen(false) }}
    />
  )
}

/** 状态 → Tag tone + 词典键（五态）。 */
function statusPill(item: { status: string; coreAvailable: boolean | null }): { tone: 'success' | 'warning' | 'danger' | 'neutral'; label: ReportLocaleKey } {
  if (item.status === 'succeeded') {
    return item.coreAvailable === false
      ? { tone: 'warning', label: 'report.status.incomplete' }
      : { tone: 'success', label: 'report.status.succeeded' }
  }
  if (item.status === 'failed') return { tone: 'danger', label: 'report.status.failed' }
  if (item.status === 'insufficient') return { tone: 'warning', label: 'report.status.insufficient' }
  return { tone: 'neutral', label: 'report.status.running' }
}

/** 导出文件名主干（{filePrefix}{日报|周报}_{start}；前缀由插件 props 给出）。 */
function reportFileStem(detail: ReportDetail, filePrefix: string, t: ReportTranslate): string {
  const start = detail.periodStart ?? ''
  if (detail.reportType === 'weekly') {
    return `${filePrefix}${t('report.weekly')}_${start}~${shiftDay(detail.periodEnd ?? '', -1)}`
  }
  return `${filePrefix}${t('report.daily')}_${start}`
}
