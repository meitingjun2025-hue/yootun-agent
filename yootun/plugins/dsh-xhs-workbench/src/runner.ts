/**
 * 单账号采集编排（与抖音 runner 单账号部分同构，实施单 1130 A2）：会话探测
 * （设备端实测优先）→ ok 上报 → 远端账号自愈 → 无头系统 Chrome → 数据中心
 * 采集（collectAccountDataOn）→ 逐篇详情采集（run 之前；1201）→ 入库编排
 * （ingestCollectedWorks，run 内背靠背写入）→ ok 恢复上报 → 落快照 v2 →
 * runs.json 终态。详情阶段停止（验证码/会话失效/异常）不阻断入库——已采数据
 * 照常结算、剩余篇目记缺口、该轮不做 ok 上报（会话失效另补失效标记 + 上报）。
 * 会话中途失效走过期收尾（部分成果入库保留、listComplete 强制 false、无作品
 * 不建 run）。取消只经 AbortController/dispose（本地 run 标 cancelled；远端
 * run 交由服务端租约回收，编排内不调 run_cancel）。
 * @module
 */
import { createHash } from 'node:crypto'
import { safeCode, XhsError } from './errors.ts'
import { accountSaveIdempotencyKey, sessionIdempotencyKey } from './idempotency.ts'
import { createIngestClient, ingestCollectedWorks, type IngestEvent } from './ingest.ts'
import {
  CollectError, collectAccountDataOn, collectWorkDetailsOn, NOTE_MANAGER_URL, OPEN_TIMEOUT_MS, SessionExpiredError,
  SIGN_WAIT_TIMEOUT_MS, type CollectedAccountData, type PartialAccountData, type WorkDetailsCollection,
} from './collector.ts'
import { WORK_PUBLISH_SINCE_ISO } from './parse.ts'
import { getAccount, hasStorageState, nextSessionSeqWithFloor, paths, readAccounts, saveSnapshot, stateRoot, updateAccount } from './state.ts'
import type { ProfileLocks } from '@yootun/dsh-workbench-host-kit'
import { createAttemptId, updateRun, type RunRecord } from './runs.ts'
import type { TaskRegistry } from './lifecycle.ts'
import {
  DEFAULT_BROWSER_CLOSE_TIMEOUT_MS, DEFAULT_LAUNCH_TIMEOUT_MS, browserCloseTimeoutMessage,
  closeContext, launchChrome, launchWithTimeout,
} from './chrome.ts'
import { detectCaptcha, probeSession, type XhsBrowserContext, type XhsPage } from './session.ts'
import type { ChromeFactory } from './chrome.ts'

export const DEFAULT_MAX_PAGES = 30

/** 探测结果有效期（一次采集内部的新鲜度窗口，不随部署环境变化）。 */
export const PROBE_REUSE_TTL_MS = 5 * 60 * 1000

/** 前置探测的带时间戳结果（有效期内复用；批量编排后续单接入）。 */
export interface ProbedSession {
  /** 探测得到的会话状态（ok 才可复用）。 */
  status: 'ok' | 'expired' | 'unknown'
  /** 探测时的账号资料（ok 上报身份与 account_save 展示字段来源）。 */
  profile: { accountId: string; nickname: string | null; avatar: string | null } | null
  /** 探测完成时刻（Date.now()）。 */
  probedAt: number
}

/** Host 依赖注入（runner 侧；workbench caller / probe / collector 可注入测试）。 */
export interface RunnerDeps {
  callTool: (tool: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<{ structuredContent: unknown; content: unknown }>
  root: string
  /** 账号 profile 锁实例（采集全程持锁；随 deps 创建）。 */
  locks: ProfileLocks
  /** Chrome launcher 接缝（缺省 launchChrome；测试注入 fake context）。 */
  chromeFactory?: ChromeFactory | undefined
  /** 会话探测接缝（缺省 probeSession；测试注入受控三态）。 */
  probeFn?: typeof probeSession | undefined
  /** 数据中心采集接缝（缺省 collectAccountDataOn；测试注入固定成果/抛错）。 */
  collectFn?: ((page: XhsPage, options: {
    maxPages?: number | undefined
    onProgress?: ((info: { phase: string; detail?: Record<string, unknown> }) => void) | null
    signal?: AbortSignal | undefined
    /** 段落缺口日志接缝（观看来源/时段接口失败记 warn；透传 deps.logger）。 */
    logger?: { warn(message: string): void } | undefined
  }) => Promise<CollectedAccountData>) | undefined
  /** 逐篇详情采集接缝（缺省 collectWorkDetailsOn；测试注入固定成果/抛错）。 */
  collectDetailsFn?: ((page: XhsPage, noteIds: string[], options: {
    onProgress?: ((info: { workId: string; done: number; total: number }) => void) | null
    signal?: AbortSignal | undefined
  }) => Promise<WorkDetailsCollection>) | undefined
  maxPages?: number
  logger?: { warn(message: string): void } | undefined
  /** context.close 的等待预算毫秒（Config.browserCloseTimeoutMs 透传）。 */
  browserCloseTimeoutMs?: number | undefined
  /** Chrome 启动预算毫秒（Config.launchTimeoutMs 透传）。 */
  launchTimeoutMs?: number | undefined
}

/** 采集范围上报字面量（与抖音同值；服务端逐字节校验）。 */
export const WORK_PUBLISH_SINCE_REPORT = WORK_PUBLISH_SINCE_ISO

/** 采集资格检查：本地 storage_state 存在（失效文件仍存在，有效性由设备端判定）。 */
export async function checkCollectionReadiness(options: { accountId: string; root: string }): Promise<{ ready: boolean; reason: string | null }> {
  const usable = await hasStorageState(options.accountId, options.root)
  return usable ? { ready: true, reason: null } : { ready: false, reason: 'session_required' }
}

/** 远端账号自愈：登录期 account_save 可能失败；幂等 upsert，失败不阻断。 */
export async function ensureRemoteAccount(deps: RunnerDeps, accountId: string, options: {
  onProgress?: ((event: Record<string, unknown>) => void) | undefined
  signal?: AbortSignal | undefined
} = {}): Promise<{ ok: boolean; error: string | null }> {
  options.onProgress?.({ phase: 'account_sync' })
  try {
    const record = await getAccount(accountId, deps.root).catch(() => undefined)
    const payload: Record<string, unknown> = {
      accountId,
      sessionRef: paths(deps.root).vaultRef(accountId),
      idempotencyKey: accountSaveIdempotencyKey(accountId),
    }
    if (typeof record?.nickname === 'string' && record.nickname !== '') payload.nickname = record.nickname
    if (typeof record?.avatar === 'string' && record.avatar !== '') payload.avatar = record.avatar
    if (typeof record?.redId === 'string' && record.redId !== '') payload.redId = record.redId
    if (typeof record?.fanCount === 'number' && Number.isFinite(record.fanCount)) payload.fanCount = record.fanCount
    await deps.callTool('workbench_xhs_account_save', payload, options.signal)
    return { ok: true, error: null }
  } catch (error) {
    const reason = safeCode(error)
    options.onProgress?.({ phase: 'account_sync_failed', error: reason })
    return { ok: false, error: reason }
  }
}

/** 会话状态上报（幂等键 = accountId+seq；新 seq 单调递增，失败返回不抛错）。 */
export async function reportSessionStatus(deps: RunnerDeps, accountId: string, state: {
  sessionStatus: 'ok' | 'expired' | 'unknown'
  /** 远端 seq 下限（ok 恢复上报的对账结果；缺省 0 = 纯本地递增）。 */
  floorSessionSeq?: number | undefined
}, signal?: AbortSignal): Promise<{ ok: boolean; error: string | null }> {
  try {
    const seq = await nextSessionSeqWithFloor(accountId, deps.root, state.floorSessionSeq ?? 0)
    const checkedAt = new Date().toISOString()
    await updateAccount(accountId, { sessionStatus: state.sessionStatus, sessionCheckedAt: checkedAt, sessionSeq: seq }, deps.root)
    await deps.callTool('workbench_xhs_session_status_report', {
      accountId,
      sessionStatus: state.sessionStatus,
      sessionSeq: seq,
      checkedAt,
      sessionRef: paths(deps.root).vaultRef(accountId),
      idempotencyKey: sessionIdempotencyKey(accountId, seq),
    }, signal)
    return { ok: true, error: null }
  } catch (error) {
    return { ok: false, error: safeCode(error) }
  }
}

/** reportSessionOk 的结果（skipped 带稳定原因，不改变采集结果；与抖音同构）。 */
export interface SessionOkReport {
  reported: boolean
  skipped: string | null
  reason: string | null
}

/**
 * ok 恢复上报（三重防御，与抖音 reportSessionOkAfterCollect 同构）：身份门槛
 * （探测 profile.accountId 必须一致，绝不放行串号）；远端账号缺失跳过；远端
 * 已 ok 不消耗新序号、仅本机对齐远端下限；否则以 max(本地, 远端) 为 floor 取
 * 新序号上报。任何 skip / 失败不抛错、不改变采集结果。
 */
export async function reportSessionOk(deps: RunnerDeps, accountId: string, options: {
  /** 探测（或登录）读到的页面资料；null 或账号不一致一律跳过。 */
  profile: { accountId: string } | null
  onProgress?: ((event: Record<string, unknown>) => void) | undefined
  signal?: AbortSignal | undefined
}): Promise<SessionOkReport> {
  const emit = options.onProgress
  // 身份门槛：只有会话页身份验证一致才允许 ok 上报（绝不放行串号）。
  if (options.profile === null || options.profile.accountId !== accountId) {
    emit?.({ phase: 'session_ok_report_skipped', reason: 'profile_unverified' })
    return { reported: false, skipped: 'profile_unverified', reason: null }
  }
  // 远端账号对账：登录期 account_save 可能未落库，缺失即跳过。
  let remoteAccount: Record<string, unknown> | null = null
  let remoteSeq = 0
  try {
    const outcome = await deps.callTool('workbench_xhs_account_list', { accountId }, options.signal)
    const payload = outcome.structuredContent && typeof outcome.structuredContent === 'object' && !Array.isArray(outcome.structuredContent)
      ? outcome.structuredContent as Record<string, unknown>
      : {}
    const rows = Array.isArray(payload.accounts) ? payload.accounts as Record<string, unknown>[] : []
    remoteAccount = rows.find(row => row.account_id === accountId) ?? null
    remoteSeq = Number(remoteAccount?.session_seq ?? 0)
  } catch {
    // account_list 不可达按远端缺失处理：对账失败不阻断 ok 上报链路。
    remoteAccount = null
  }
  if (remoteAccount === null) {
    emit?.({ phase: 'session_ok_report_skipped', reason: 'remote_account_unavailable' })
    return { reported: false, skipped: 'remote_account_unavailable', reason: null }
  }
  const localRecord = await getAccount(accountId, deps.root).catch(() => undefined)
  const localSeq = Number(localRecord?.sessionSeq ?? 0)
  if (remoteAccount.session_status === 'ok') {
    // 远端已 ok：不消耗新 seq，仅本机对齐远端下限（already_ok）；对齐写失败
    // 只跳过对齐（尽力而为），不改变采集结果。
    if (remoteSeq > localSeq) {
      await updateAccount(accountId, { sessionSeq: remoteSeq, sessionCheckedAt: new Date().toISOString() }, deps.root).catch((error: unknown) => {
        emit?.({ phase: 'session_ok_report_align_failed', error: safeCode(error) })
      })
    }
    emit?.({ phase: 'session_ok_report_skipped', reason: 'already_ok' })
    return { reported: false, skipped: 'already_ok', reason: null }
  }
  const report = await reportSessionStatus(deps, accountId, { sessionStatus: 'ok', floorSessionSeq: remoteSeq }, options.signal)
  if (!report.ok) {
    emit?.({ phase: 'session_ok_report_failed', error: report.error })
    return { reported: false, skipped: null, reason: report.error }
  }
  emit?.({ phase: 'session_ok_reported' })
  return { reported: true, skipped: null, reason: null }
}

/** 单账号采集 run 的终态投影（collect.start 响应 result 的来源）。 */
export interface CollectResult {
  status: 'ready' | 'session_expired' | 'collect_failed' | 'ingest_failed'
  reason?: string | null
  runId?: string | null
  runStatus?: string | null
  listComplete?: boolean
  expectedWorkCount?: number
  publishSince?: string | null
  truncated?: boolean
  outOfRangeCount?: number
  missingPublishTimeCount?: number
  succeededWorkCount?: number
  failedWorkCount?: number
  /** 分批入库明细（§2.8：批账本 + 成功/失败作品 id 列表，Q3 验收口径；详情两键随 1201 详情阶段）。 */
  ingest?: {
    batchLog: { batchNo: number; status: string; error: string | null }[]
    succeededWorkIds: string[]
    failedWorkIds: string[]
    /** 详情批次入库成功的 workId（1201：单篇详情成功清单）。 */
    detailSucceededWorkIds: string[]
    /** 详情采集与入库失败的 workId 并集（去重；缺失不影响 run 终态）。 */
    detailFailedWorkIds: string[]
  }
  /** 详情阶段停止原因（1201：CAPTCHA_DETECTED / SESSION_EXPIRED 等；null = 完整跑完）。 */
  detailStopReason?: string | null
  dailyAccepted?: { accountMetrics: number; fansDaily: number; fansProfile: number; audienceSnapshots: number }
  remoteSync?: 'ok' | 'failed' | 'skipped'
  /** 快照 v2 落盘路径（仅成功路径携带；响应投影不含本地路径，白名单字段）。 */
  snapshotPath?: string
}

/**
 * 编排结果 → 面板横幅三态：编排 ready 但服务端 run 判 partial 或列表扫描不
 * 完整时绝不显示「采集完成」。
 * @param result - 单账号采集的终态结果。
 * @returns completed / partial / failed。
 */
export function collectOutcomeStatus(result: Pick<CollectResult, 'status' | 'runStatus' | 'listComplete'>): 'completed' | 'partial' | 'failed' {
  if (result.status !== 'ready') return 'failed'
  if (result.runStatus === 'failed') return 'failed'
  return result.runStatus === 'partial' || result.listComplete !== true ? 'partial' : 'completed'
}

/** runCollection 的注入（在 RunnerDeps 之上扩展）。 */
export interface RunOptions {
  accountId: string
  root?: string
  attemptId?: string
  maxPages?: number
  newAttempt?: boolean
  onProgress?: ((event: Record<string, unknown>) => void) | undefined
  signal?: AbortSignal | undefined
  taskRegistry?: TaskRegistry | undefined
  /** Chrome launcher 接缝（缺省 launchChrome；测试注入 fake context）。 */
  chromeFactory?: ChromeFactory | undefined
  /** 前置探测结果（有效期内复用，过期或非 ok 照旧重新探测）。 */
  probed?: ProbedSession | undefined
  /** 时钟接缝（测试注入；缺省 Date.now）。 */
  now?: (() => number) | undefined
  /** context.close 的等待预算毫秒（Config.browserCloseTimeoutMs 透传）。 */
  browserCloseTimeoutMs?: number | undefined
  /** Chrome 启动预算毫秒（Config.launchTimeoutMs 透传）。 */
  launchTimeoutMs?: number | undefined
}

/**
 * 单账号采集全流程：全程持有账号 profile 锁（调用方 handlers 持锁后进入）；
 * runs.json 记录 running→终态全生命周期；abort 在每个 await 点检查提前退出，
 * 终态 cancelled。
 */
/**
 * Host 日志用的失败描述：稳定码 + 底层错误信息（截 200 字符）。页面与 runs.json
 * 只带稳定码；底层信息只为定位未分类失败（如浏览器层超时），不含 cookie / token。
 * @param error - the thrown cause.
 * @param reason - the stable code projected by `safeCode`.
 * @returns `<reason> (<message>)`；无可用信息时只返回 `<reason>`。
 */
function describeFailure(error: unknown, reason: string): string {
  const message = error instanceof Error ? error.message.trim().slice(0, 200) : ''
  return message === '' || message === reason ? reason : `${reason} (${message})`
}

export async function runCollect(deps: RunnerDeps, options: RunOptions): Promise<CollectResult> {
  const root = options.root ?? stateRoot()
  const accountId = options.accountId
  const attemptId = options.attemptId ?? createAttemptId()
  const signal = options.signal
  // abort 检查走函数边界：try 块内的 const 收窄会延续进 catch（CFA）。
  const aborted = (): boolean => signal?.aborted === true
  const emit = (event: Record<string, unknown>): void => {
    options.onProgress?.(event)
    // 进度落盘（fire-and-forget：root 队列串行不丢写，失败只告警）。
    const progress = progressFromEvent(event)
    if (progress !== null) {
      const write = updateRun(root, accountId, attemptId, { progress }).catch((error: unknown) => {
        deps.logger?.warn(`xhs runs.json progress update failed (${attemptId}): ${safeCode(error)}`)
      })
      options.taskRegistry?.track(write)
    }
  }
  /** 终态落盘（await 保证 handler 收尾时已持久；写失败 warn 可见）。 */
  const persistFinalRun = async (patch: { runId?: string | null; status: RunRecord['status']; error: string | null; publishSince?: string; detailStopReason?: string | null }): Promise<void> => {
    const write = updateRun(root, accountId, attemptId, { ...patch, finishedAt: new Date().toISOString() })
    options.taskRegistry?.track(write)
    try {
      await write
    } catch (error) {
      deps.logger?.warn(`xhs runs.json final state write failed (${attemptId}): ${safeCode(error)}`)
    }
  }
  /** runId 落盘 barrier（ingest persistence 接缝）。 */
  const persistAttempt = async (state: { runAttemptId: string; runId: string | null; heartbeatSeq: number }): Promise<void> => {
    const write = updateRun(root, accountId, attemptId, { runId: state.runId, publishSince: WORK_PUBLISH_SINCE_REPORT })
    options.taskRegistry?.track(write)
    try {
      await write
    } catch (error) {
      deps.logger?.warn(`xhs runs.json runId persist failed (${attemptId}): ${safeCode(error)}`)
      options.onProgress?.({ phase: 'run_persist_failed', reason: safeCode(error) })
    }
  }
  let page: XhsPage | null = null
  let context: XhsBrowserContext | null = null
  const closeTimeoutMs = options.browserCloseTimeoutMs ?? deps.browserCloseTimeoutMs ?? DEFAULT_BROWSER_CLOSE_TIMEOUT_MS
  const launchTimeoutMs = options.launchTimeoutMs ?? deps.launchTimeoutMs ?? DEFAULT_LAUNCH_TIMEOUT_MS
  const warnCloseTimeout = (message: string): void => { deps.logger?.warn(message) }
  const closeTimeout = (target: { close(): Promise<void> }): Promise<void> => closeContext(target, closeTimeoutMs, () => {
    warnCloseTimeout(browserCloseTimeoutMessage(accountId))
  })
  try {
    // 0) 会话前置：storage_state 缺失不建 run（readiness reason 透出）。
    emit({ phase: 'probing' })
    const readiness = await checkCollectionReadiness({ accountId, root })
    if (!readiness.ready) {
      await persistFinalRun({ status: 'failed', error: readiness.reason ?? 'session_required' })
      return { status: 'collect_failed', reason: readiness.reason ?? 'session_required', remoteSync: 'skipped' }
    }
    // 1) 会话探测（本地实测优先）。有效期内复用前置探测（ok + TTL 内）；过期
    //    或非 ok 照旧重新探测。
    const now = options.now ?? Date.now
    const probed = options.probed
    const reusable = probed !== undefined
      && probed.status === 'ok'
      && now() - probed.probedAt <= PROBE_REUSE_TTL_MS
    const probe = reusable
      ? { status: 'ok' as const, reason: null, profile: probed.profile }
      : await (deps.probeFn ?? probeSession)({
        accountId,
        root,
        chromeFactory: options.chromeFactory ?? deps.chromeFactory ?? launchChrome,
        signal,
        launchTimeoutMs,
        browserCloseTimeoutMs: closeTimeoutMs,
        onBrowserCloseTimeout: warnCloseTimeout,
      })
    if (probe.status !== 'ok') {
      // 探测非 ok：先上报（expired 确定性证据），再终态落盘——不启动远端 run。
      const reported = await reportSessionStatus(deps, accountId, { sessionStatus: probe.status }, signal)
      const reason = probe.status === 'expired' ? 'session_expired' : 'probe_failed'
      await persistFinalRun({ status: 'failed', error: reason })
      return { status: 'collect_failed', reason, remoteSync: reported.ok ? 'ok' : 'failed' }
    }
    const report = await reportSessionOk(deps, accountId, { profile: probe.profile, onProgress: emit, signal })
    // skip（身份不一致 / 远端缺失 / 远端已 ok）是稳定投影不是失败，不发失败事件。
    if (!report.reported && report.skipped === null) emit({ phase: 'session_report_failed', error: report.reason })

    // 2) 远端账号自愈（失败不阻断）。
    await ensureRemoteAccount(deps, accountId, { onProgress: emit, signal })
    if (aborted()) throw new XhsError('collect_cancelled', 'collect_cancelled')

    // 3) 无头系统 Chrome（与 collectNotes 同款启动参数；与旧口径一致）。
    emit({ phase: 'session_open' })
    const profileDir = paths(root).profileDir(accountId)
    const chromeFactory = options.chromeFactory ?? deps.chromeFactory ?? launchChrome
    ;({ context } = await launchWithTimeout(
      () => chromeFactory({ headless: true, profileDir }),
      launchTimeoutMs,
      result => {
        // 迟到成功：立即关闭（采集已按超时失败返回）；promise 同步交登记表。
        const cleanup = closeTimeout(result.context).catch(() => undefined)
        options.taskRegistry?.track(cleanup)
        return cleanup
      },
    ))
    page = context.pages()[0] ?? await context.newPage()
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

    // 4) 数据中心采集（中途 SessionExpired 挂部分成果走过期收尾）。
    emit({ phase: 'list' })
    let collected: CollectedAccountData
    try {
      collected = await (deps.collectFn ?? collectAccountDataOn)(page, {
        maxPages: options.maxPages ?? deps.maxPages ?? DEFAULT_MAX_PAGES,
        onProgress: info => emit({ phase: info.phase, ...(info.detail ?? {}) }),
        signal,
        logger: deps.logger,
      })
    } catch (error) {
      if (error instanceof SessionExpiredError) {
        const outcome = await finishExpiredSession(deps, accountId, {
          partial: error.partial,
          onProgress: emit,
          signal,
        })
        await persistFinalRun({ runId: outcome.runId ?? null, status: 'failed', error: 'session_invalid', publishSince: WORK_PUBLISH_SINCE_REPORT })
        return outcome
      }
      throw error
    }
    emit({
      phase: 'collected',
      listComplete: !collected.truncated,
      expectedWorkCount: collected.works.length,
      truncated: collected.truncated,
      outOfRangeCount: collected.outOfRangeCount,
      missingPublishTimeCount: collected.missingPublishTimeCount,
    })

    // 4.5) 逐篇详情采集（1201：run 之前——run 内只允许背靠背写入，服务端 run
    //    租约 120s，68 篇 × 3 请求 × 1s 间隔的详情采集在 run 内必然超租约，
    //    ingest_daily 报 RUN_NOT_RUNNING）。取消在此抛 collect_aborted（整轮
    //    中止、不建 run）；验证码/会话失效/异常停止详情阶段（stopReason 带出），
    //    已采作品与已采详情照常走入库结算（详情失败不阻断入库）。
    emit({ phase: 'detail', detailTotal: collected.works.length })
    // page 的非空收窄不进闭包：此处先快照（步骤 3 已打开页面）。
    const detailPage: XhsPage = page
    const detailCollection = await (deps.collectDetailsFn ?? collectWorkDetailsOn)(detailPage, collected.works.map(work => work.work_id), {
      onProgress: info => emit({ phase: 'detail_done', detailDone: info.done, detailTotal: info.total }),
      signal,
    })
    emit({
      phase: 'detail_collected',
      detailDone: detailCollection.details.length,
      detailFailed: detailCollection.failures.length,
      ...(detailCollection.stopReason !== null ? { detailStopReason: detailCollection.stopReason } : {}),
    })
    // 停止原因只以稳定码进 runs.json / 页面；底层错误信息只进 Host 日志，供定位环境类失败。
    if (detailCollection.stopReason !== null) {
      deps.logger?.warn(`xhs detail phase stopped (${accountId}) at ${detailCollection.details.length}/${collected.works.length}: ${detailCollection.stopReason}${detailCollection.stopMessage ? ` ${detailCollection.stopMessage}` : ''}`)
    }

    // 5) 入库编排（batch 失败记缺口不阻断；list_meta 失败返回 ingest_failed）。
    //    详情已采集完毕：run_start → set_list_meta → ingest_batch×N →
    //    ingest_detail_batch×M → ingest_daily → run_finish 全程背靠背。
    emit({ phase: 'ingesting' })
    const client = createIngestClient({
      workbench: { callTool: async (tool, args, callSignal) => deps.callTool(tool, args, callSignal) },
      accountId,
      persistence: { persistAttempt },
      signal,
    })
    let ingestOutcome
    try {
      ingestOutcome = await ingestCollectedWorks({
        client,
        works: collected.works,
        listComplete: !collected.truncated,
        expectedWorkCount: collected.works.length,
        publishSince: WORK_PUBLISH_SINCE_REPORT,
        details: detailCollection.details,
        detailFailures: detailCollection.failures,
        daily: {
          accountMetrics: collected.accountMetrics,
          fansDaily: collected.fansDaily,
          ...(collected.fansProfile !== null ? { fansProfile: collected.fansProfile } : {}),
          ...(collected.audienceSnapshots.length > 0 ? { audienceSnapshots: collected.audienceSnapshots } : {}),
        },
        newAttempt: options.newAttempt ?? true,
        onProgress: emit,
        signal,
      })
    } catch (error) {
      if (aborted()) throw new XhsError('collect_cancelled', 'collect_cancelled')
      const reason = safeCode(error)
      deps.logger?.warn(`xhs ingest ${accountId}: ${describeFailure(error, reason)}`)
      await persistFinalRun({ runId: client.runId, status: 'failed', error: reason })
      return { status: 'ingest_failed', reason, runId: client.runId, remoteSync: 'failed' }
    }
    if (aborted()) throw new XhsError('collect_cancelled', 'collect_cancelled')
    if (ingestOutcome.error !== null) {
      await persistFinalRun({ runId: ingestOutcome.runId, status: 'failed', error: ingestOutcome.error })
      return { status: 'ingest_failed', reason: ingestOutcome.error, runId: ingestOutcome.runId, remoteSync: 'failed' }
    }

    // 6) ok 恢复上报（任何 skip / 失败不改变采集/入库结果）。详情阶段停止
    //    （验证码/会话失效/异常）的会话绝不上报 ok：跳过（remoteSync 记
    //    skipped）；会话失效再补既有失效标记 + 上报（finishExpiredSession 的
    //    reportSessionStatus 语义）。
    let okReport: SessionOkReport
    if (detailCollection.stopReason !== null) {
      if (detailCollection.stopReason === 'SESSION_EXPIRED') {
        await reportSessionStatus(deps, accountId, { sessionStatus: 'expired' }, signal)
      }
      okReport = { reported: false, skipped: detailCollection.stopReason, reason: null }
    } else {
      okReport = await reportSessionOk(deps, accountId, { profile: probe.profile, onProgress: emit, signal })
    }

    // 7) 落快照 v2（works/日度/画像/观众快照留档；回写最近采集时间与粉丝总数）。
    const capturedAt = new Date().toISOString()
    const snapshotPath = await saveSnapshot(accountId, {
      schemaVersion: 2,
      accountId,
      capturedAt,
      source: 'creator-web',
      notes: [],
      works: collected.works,
      accountMetrics: collected.accountMetrics,
      fansDaily: collected.fansDaily,
      fansProfile: collected.fansProfile,
      ...(collected.audienceSnapshots.length > 0 ? { audienceSnapshots: collected.audienceSnapshots } : {}),
      ...(collected.truncated ? { truncated: true as const } : {}),
    }, root)
    await updateAccount(accountId, {
      lastCollectedAt: capturedAt,
      ...(collected.fansSummary !== null && collected.fansSummary.fanCount !== null ? { fanCount: collected.fansSummary.fanCount } : {}),
    }, root).catch((error: unknown) => {
      deps.logger?.warn(`xhs account update after collect failed (${accountId}): ${safeCode(error)}`)
    })

    const finishRun = (ingestOutcome.finish?.run ?? {}) as Record<string, unknown>
    const runStatus = normalizeRemoteRunStatus(typeof finishRun.status === 'string' ? finishRun.status : null)
    // 详情失败清单 = 采集侧单篇失败 ∪ 详情批次入库失败（去重保序；单篇失败不
    // 改变 run 终态——作品数据已完整）。
    const detailFailed = new Set(ingestOutcome.detailFailures.map(failure => failure.workId))
    const detailFailedWorkIds = [...detailFailed, ...(ingestOutcome.detailIngest?.failedWorkIds ?? []).filter(workId => !detailFailed.has(workId))]
    const result: CollectResult = {
      status: 'ready',
      runId: ingestOutcome.runId,
      runStatus,
      listComplete: !collected.truncated,
      expectedWorkCount: collected.works.length,
      publishSince: WORK_PUBLISH_SINCE_REPORT,
      truncated: collected.truncated,
      outOfRangeCount: collected.outOfRangeCount,
      missingPublishTimeCount: collected.missingPublishTimeCount,
      succeededWorkCount: ingestOutcome.ingest?.succeededWorkIds.length ?? 0,
      failedWorkCount: ingestOutcome.ingest?.failedWorkIds.length ?? 0,
      ingest: {
        batchLog: ingestOutcome.ingest?.batchLog ?? [],
        succeededWorkIds: ingestOutcome.ingest?.succeededWorkIds ?? [],
        failedWorkIds: ingestOutcome.ingest?.failedWorkIds ?? [],
        detailSucceededWorkIds: ingestOutcome.detailIngest?.succeededWorkIds ?? [],
        detailFailedWorkIds,
      },
      detailStopReason: detailCollection.stopReason,
      dailyAccepted: ingestOutcome.dailyAccepted,
      remoteSync: okReport.reported ? 'ok' : okReport.skipped !== null ? 'skipped' : 'failed',
      snapshotPath,
    }
    await persistFinalRun({ runId: ingestOutcome.runId, status: runStatus ?? 'completed', error: null, publishSince: WORK_PUBLISH_SINCE_REPORT, ...(detailCollection.stopReason !== null ? { detailStopReason: detailCollection.stopReason } : {}) })
    return result
  } catch (error) {
    // 取消（dispose/abort）：浏览器关闭，本地 run 标 cancelled（远端 run 交由
    // 服务端租约回收；编排内不调用 run_cancel）。
    if (aborted() || (error instanceof XhsError && error.code === 'collect_cancelled')) {
      await persistFinalRun({ status: 'cancelled', error: 'collect_cancelled' })
      return { status: 'collect_failed', reason: 'collect_cancelled', remoteSync: 'skipped' }
    }
    if (error instanceof SessionExpiredError) {
      const outcome = await finishExpiredSession(deps, accountId, {
        partial: error.partial,
        onProgress: emit,
        signal,
      })
      await persistFinalRun({ runId: outcome.runId ?? null, status: 'failed', error: 'session_invalid', publishSince: WORK_PUBLISH_SINCE_REPORT })
      return outcome
    }
    const reason = safeCode(error)
    deps.logger?.warn(`xhs collect ${accountId}: ${describeFailure(error, reason)}`)
    await persistFinalRun({ status: 'failed', error: reason })
    return { status: 'collect_failed', reason, remoteSync: 'skipped' }
  } finally {
    if (context !== null) await closeTimeout(context)
  }
}

/**
 * 会话过期收尾：markSessionExpired（新 seq）+ 尽力上报；有部分成果 = 建 run →
 * listComplete:false 强制声明 → ingestAll → finish(clientStatus:'failed')；无
 * 作品 = 不建 run（expected=0 无法诚实结算），只上报 expired。
 */
export async function finishExpiredSession(deps: RunnerDeps, accountId: string, options: {
  partial: PartialAccountData
  onProgress?: ((event: Record<string, unknown>) => void) | undefined
  signal?: AbortSignal | undefined
}): Promise<CollectResult> {
  const emit = options.onProgress
  emit?.({ phase: 'session_expired' })
  const expiredReport = await reportSessionStatus(deps, accountId, { sessionStatus: 'expired' }, options.signal)
  const partial = options.partial
  if (partial.works.length === 0) {
    return {
      status: 'session_expired',
      reason: 'session_invalid',
      runId: null,
      runStatus: null,
      listComplete: false,
      expectedWorkCount: 0,
      publishSince: WORK_PUBLISH_SINCE_REPORT,
      outOfRangeCount: partial.outOfRangeCount,
      missingPublishTimeCount: partial.missingPublishTimeCount,
      succeededWorkCount: 0,
      failedWorkCount: 0,
      remoteSync: expiredReport.ok ? 'ok' : 'failed',
    }
  }
  try {
    const client = createIngestClient({ workbench: { callTool: async (tool, args, signal) => deps.callTool(tool, args, signal) }, accountId, signal: options.signal })
    await client.startRun({ newAttempt: true })
    await client.publishListMeta({
      expectedWorkCount: partial.works.length,
      // 被中断的采集绝不声明完整 → 服务端必结算 partial。
      listComplete: false,
      publishSince: WORK_PUBLISH_SINCE_REPORT,
    })
    const ingest = await client.ingestAll(partial.works, { observedCount: partial.works.length })
    const finish = await client.finish({
      clientStatus: 'failed',
      clientCounts: {
        expectedWorkCount: partial.works.length,
        succeededWorkCount: ingest.succeededWorkIds.length,
        failedWorkCount: ingest.failedWorkIds.length,
      },
    })
    const finishRun = finish.run
    return {
      status: 'session_expired',
      reason: 'session_invalid',
      runId: client.runId,
      runStatus: normalizeRemoteRunStatus(typeof finishRun.status === 'string' ? finishRun.status : null),
      listComplete: false,
      expectedWorkCount: partial.works.length,
      publishSince: WORK_PUBLISH_SINCE_REPORT,
      outOfRangeCount: partial.outOfRangeCount,
      missingPublishTimeCount: partial.missingPublishTimeCount,
      succeededWorkCount: ingest.succeededWorkIds.length,
      failedWorkCount: ingest.failedWorkIds.length,
      remoteSync: expiredReport.ok ? 'ok' : 'failed',
    }
  } catch (error) {
    emit?.({ phase: 'session_expired_finish_failed', error: safeCode(error) })
    return {
      status: 'session_expired',
      reason: 'session_invalid',
      runId: null,
      listComplete: false,
      expectedWorkCount: partial.works.length,
      publishSince: WORK_PUBLISH_SINCE_REPORT,
      outOfRangeCount: partial.outOfRangeCount,
      missingPublishTimeCount: partial.missingPublishTimeCount,
      succeededWorkCount: 0,
      failedWorkCount: 0,
      remoteSync: expiredReport.ok ? 'ok' : 'failed',
    }
  }
}

/**
 * 远端 run 状态白名单归一：意外字符串落 'failed'（绝不把未登记值写进
 * runs.json——readRuns 会对整文件抛 XHS_RUN_STATE_CORRUPT，殃及全部账号）。
 */
const REMOTE_RUN_STATUS_WHITELIST: ReadonlySet<string> = new Set(['completed', 'partial', 'failed', 'cancelled', 'interrupted'])

/** 按白名单归一远端状态；null（未取到）原样返回。 */
function normalizeRemoteRunStatus(status: string | null): RunRecord['status'] | null {
  if (status === null) return null
  return REMOTE_RUN_STATUS_WHITELIST.has(status) ? status as RunRecord['status'] : 'failed'
}

/** 进度事件 → collect.status 投影（白名单形状；非进度事件返回 null）。 */
export function progressFromEvent(event: Record<string, unknown>): Record<string, unknown> | null {
  const phase = event.phase
  switch (phase) {
    case 'list_done':
      return { phase: 'list_done', pagesDone: event.pagesDone, worksTotal: event.worksTotal }
    case 'batch_done':
      return { phase: 'batch_done', batchNo: event.batchNo, totalBatches: event.totalBatches, succeeded: event.succeeded, failed: event.failed }
    case 'detail_done':
      return { phase: 'detail_done', detailDone: event.detailDone, detailTotal: event.detailTotal }
    case 'daily_ingested':
      return { phase: 'daily_ingested', dailyAccepted: event.dailyAccepted }
    case 'collected':
      return { phase: 'collected', expectedWorkCount: event.expectedWorkCount }
    case 'run_persist_failed':
      return { phase: 'run_persist_failed', reason: event.reason }
    default:
      return null
  }
}

/**
 * 结果投影（collect.start / collect.status 响应 result 字段的来源；实施单 2.8
 * 字段集）。snapshotPath 是本地路径，按红线不进响应投影。
 */
export function projectResult(result: CollectResult): Record<string, unknown> {
  return {
    runId: result.runId ?? null,
    runStatus: result.runStatus ?? null,
    listComplete: result.listComplete ?? null,
    expectedWorkCount: result.expectedWorkCount ?? null,
    publishSince: result.publishSince ?? null,
    truncated: result.truncated ?? null,
    outOfRangeCount: result.outOfRangeCount ?? null,
    missingPublishTimeCount: result.missingPublishTimeCount ?? null,
    succeededWorkCount: result.succeededWorkCount ?? null,
    failedWorkCount: result.failedWorkCount ?? null,
    ingest: {
      batchLog: result.ingest?.batchLog ?? [],
      succeededWorkIds: result.ingest?.succeededWorkIds ?? [],
      failedWorkIds: result.ingest?.failedWorkIds ?? [],
      detailSucceededWorkIds: result.ingest?.detailSucceededWorkIds ?? [],
      detailFailedWorkIds: result.ingest?.detailFailedWorkIds ?? [],
    },
    detailStopReason: result.detailStopReason ?? null,
    dailyAccepted: result.dailyAccepted ?? { accountMetrics: 0, fansDaily: 0, fansProfile: 0, audienceSnapshots: 0 },
    remoteSync: result.remoteSync ?? null,
  }
}

/** ingest 进度事件类型的再导出（handlers 投影用）。 */
export type { IngestEvent }

// ---- 批量采集控制器（xhs-collect-all 实施单；与抖音 runner 批量部分逐函数同构）----

/** 批量采集并发缺省值（Config.batchConcurrency 未传时的运行时兜底）。 */
export const DEFAULT_BATCH_CONCURRENCY = 3
/** worker 启动错峰：第 k 个 worker 首取前等待 k ×（基数 + rand×跨度）毫秒。 */
export const BATCH_STAGGER_BASE_MS = 3_000
export const BATCH_STAGGER_SPREAD_MS = 5_000
/** 相邻取号间隔上限（rand×跨度毫秒）。 */
export const BATCH_TAKE_GAP_MS = 3_000
/** 批内熔断阈值：同批风控信号达到该数量即暂停剩余账号。 */
export const BATCH_RISK_PAUSE_THRESHOLD = 2

/** 可被 signal 立即打断的等待（阶段 2 缺省等待接缝）：批次取消时提前返回。 */
export const interruptibleSleep = (ms: number, signal?: AbortSignal): Promise<void> => new Promise(resolve => {
  if (signal?.aborted === true) { resolve(); return }
  const wake = (): void => {
    clearTimeout(timer)
    signal?.removeEventListener('abort', wake)
    resolve()
  }
  const timer = setTimeout(wake, ms)
  signal?.addEventListener('abort', wake, { once: true })
})

/** 批量条目投影。 */
export interface BatchItem {
  accountId: string
  status: 'queued' | 'probing' | 'ready' | 'running' | 'completed' | 'partial' | 'failed' | 'skipped'
  reason: string | null
  /** 条目终态时刻（熔断暂停的条目写暂停时刻；其余条目 null）。 */
  finishedAt: string | null
  collect?: { status: string; error: string | null; result: Record<string, unknown> | null } | undefined
}

/** 批量状态投影（collectAll.status）。 */
export interface BatchStatus {
  batchId: string | null
  status: 'running' | 'completed' | 'partial' | 'failed' | null
  phase: 'probing' | 'collecting' | null
  startedAt: string | null
  finishedAt: string | null
  error: string | null
  currentAccountId: string | null
  /** 运行中的账号（按启动顺序；终态后为空数组）。 */
  runningAccountIds: string[]
  /** 生效并发度（未启动过的空状态为 0）。 */
  concurrency: number
  total: number
  runnableTotal: number
  runnableDone: number
  completedCount: number
  partialCount: number
  failedCount: number
  skippedCount: number
  probedCount: number
  items: BatchItem[]
}

interface BatchState {
  batchId: string
  status: 'running' | 'completed' | 'partial' | 'failed'
  phase: 'probing' | 'collecting'
  startedAt: string
  finishedAt: string | null
  error: string | null
  currentAccountId: string | null
  /** 运行中的账号（按启动顺序；worker 取号/结算时维护，与 currentAccountId 同步）。 */
  runningAccountIds: string[]
  /** 生效并发度（阶段 2 启动时按 min(配置并发度, ready 账号数) 落定）。 */
  concurrency: number
  items: BatchItem[]
  /** batch 级取消信号（dispose/采集取消贯穿 probe 与逐账号采集）。 */
  signal: AbortSignal | undefined
}

/**
 * 批量采集控制器：全局单飞幂等、与单账号互斥、稳定排序、no_eligible_account、
 * 串行 probing → 受控并发 collecting（worker 队列 + 启动错峰 + 批内熔断）、
 * 全拦截 batch failed、复用单账号启动函数、结算三态。
 */
export function createBatchCollectController(options: {
  collect: {
    start(input: {
      accountId: string
      /** 幂等键（控制器按 batchId + accountId 生成，batchCollectIdempotencyKey）。 */
      idempotencyKey: string
      /** 批次级信号（贯穿单账号编排；dispose/批次取消共用）。 */
      signal?: AbortSignal | undefined
      /** 阶段 1 的探测结果（TTL 内复用；缺省由编排自行探测）。 */
      probed?: ProbedSession | undefined
    }): { started: boolean; run: unknown | null; reason?: string }
    /** 等待该账号当前采集的终态结果（被取消时 resolve null）。 */
    wait(accountId: string): Promise<CollectResult | null>
    hasRunning(): boolean
  }
  probe: (accountId: string, signal?: AbortSignal) => Promise<{ sessionStatus: string; reason: string | null; probe?: ProbedSession }>
  logger?: { warn(message: string): void } | undefined
  /** 整次 batch run promise 交给调用方任务登记；dispose 等待它。 */
  trackRun?: ((promise: Promise<void>) => void) | undefined
  /** 阶段 2 并发 worker 数（Config.batchConcurrency；缺省 3；生效值 = min(并发度, ready 账号数)）。 */
  concurrency?: number | undefined
  /** 随机数接缝（返回 [0,1)；错峰与取号间隔抖动；测试注入定值）。 */
  rand?: (() => number) | undefined
  /** 等待接缝（毫秒；可被批次 signal 打断；测试注入零等待）。 */
  sleep?: ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined
}) {
  let state: BatchState | null = null
  // 批次序号随控制器实例创建（模块级可变状态归位；序号只在 batchId 里出现）。
  let batchOrdinal = 0
  const projectItems = (items: BatchItem[]): Record<string, unknown>[] => items.map(item => ({
    accountId: item.accountId,
    status: item.status,
    reason: item.reason,
    ...(item.collect !== undefined ? { collect: item.collect } : {}),
  }))
  const project = (): BatchStatus => {
    // 闭包内不保留 let 收窄：进入即快照。
    const snapshot = state
    if (snapshot === null) {
      return { batchId: null, status: null, phase: null, startedAt: null, finishedAt: null, error: null, currentAccountId: null, runningAccountIds: [], concurrency: 0, total: 0, runnableTotal: 0, runnableDone: 0, completedCount: 0, partialCount: 0, failedCount: 0, skippedCount: 0, probedCount: 0, items: [] }
    }
    const count = (status: BatchItem['status']): number => snapshot.items.filter(item => item.status === status).length
    const skipped = count('skipped')
    const completed = count('completed')
    const partial = count('partial')
    const failed = count('failed')
    const probed = snapshot.items.filter(item => ['ready', 'running', 'completed', 'partial', 'failed'].includes(item.status)).length
    return {
      batchId: snapshot.batchId,
      status: snapshot.status,
      phase: snapshot.status === 'running' ? snapshot.phase : null,
      startedAt: snapshot.startedAt,
      finishedAt: snapshot.finishedAt,
      error: snapshot.error,
      currentAccountId: snapshot.currentAccountId,
      runningAccountIds: snapshot.runningAccountIds,
      concurrency: snapshot.concurrency,
      total: snapshot.items.length,
      runnableTotal: snapshot.items.length - skipped,
      runnableDone: completed + partial + failed,
      completedCount: completed,
      partialCount: partial,
      failedCount: failed,
      skippedCount: skipped,
      probedCount: probed,
      items: snapshot.items,
    }
  }
  return {
    get status(): BatchStatus { return project() },
    get running(): boolean { return state !== null && state.status === 'running' },
    hasRunning(): boolean { return this.running },

    /** Start one batch (single-flight; serial probes, then concurrent collects). */
    start(accounts: Array<{ accountId: string; skipped: boolean; reason: string | null }>, startOptions?: { signal?: AbortSignal }): { started: boolean; batch?: BatchStatus; reason?: string; skipped?: Record<string, unknown>[]; runPromise?: Promise<void> } {
      if (state !== null && state.status === 'running') {
        return { started: false, reason: 'collect_busy', batch: project() }
      }
      if (options.collect.hasRunning()) return { started: false, reason: 'collect_busy' }
      const items: BatchItem[] = [...accounts]
        .sort((a, b) => a.accountId.localeCompare(b.accountId))
        .map(account => account.skipped
          ? { accountId: account.accountId, status: 'skipped', reason: account.reason ?? 'not_eligible', finishedAt: null }
          : { accountId: account.accountId, status: 'queued', reason: null, finishedAt: null })
      const runnable = items.filter(item => item.status === 'queued')
      if (runnable.length === 0) {
        return { started: false, reason: 'no_eligible_account', skipped: projectItems(items) }
      }
      batchOrdinal += 1
      state = {
        batchId: `batch-${Date.now().toString(36)}-${String(batchOrdinal)}`,
        status: 'running',
        phase: 'probing',
        startedAt: new Date().toISOString(),
        finishedAt: null,
        error: null,
        currentAccountId: null,
        runningAccountIds: [],
        concurrency: Math.min(
          Math.max(1, options.concurrency ?? DEFAULT_BATCH_CONCURRENCY),
          Math.max(1, items.filter(item => item.status === 'queued').length),
        ),
        items,
        signal: startOptions?.signal,
      }
      const run = this.run().catch((error: unknown) => {
        const reason = safeCode(error)
        options.logger?.warn(`xhs batch ${state?.batchId}: ${reason}`)
        if (state !== null) {
          state.error = reason
          for (const item of state.items) {
            if (item.status === 'queued' || item.status === 'probing' || item.status === 'running') {
              item.status = 'failed'
              item.reason = reason
            }
          }
          // 崩溃即无运行中账号：投影必须回到空集合（currentAccountId 派生口径）。
          state.runningAccountIds = []
          state.currentAccountId = null
          state.status = 'failed'
          state.finishedAt = new Date().toISOString()
        }
      })
      options.trackRun?.(run)
      return { started: true, batch: project(), runPromise: run }
    },

    async run(): Promise<void> {
      // let 捕获变量的收窄不跨 await：进入即快照到 const。
      const current = state
      if (current === null) return
      // batch 级取消检查（函数边界；abort 后剩余项稳定落失败、不再启动下一账号、
      // 不再发起任何 Workbench 写调用）。
      const cancelled = (): boolean => current.signal?.aborted === true
      const failRest = (reason: string): void => {
        for (const item of current.items) {
          if (item.status === 'queued' || item.status === 'probing' || item.status === 'running' || item.status === 'ready') {
            item.status = 'failed'
            item.reason = reason
          }
        }
      }
      try {
        // 阶段 1：串行 probing（缓存口径的 ok 只是上次探测结果，实测才诚实）。
        current.phase = 'probing'
        // 阶段 1 探测结果按账号暂存（批次级：run 结束随闭包回收，即「批次结束清空」）。
        const probedByAccount = new Map<string, ProbedSession>()
        for (const item of current.items) {
          if (item.status !== 'queued') continue
          if (cancelled()) {
            item.status = 'failed'
            item.reason = 'collect_cancelled'
            continue
          }
          item.status = 'probing'
          let probeResult: { sessionStatus: string; reason: string | null; probe?: ProbedSession | undefined }
          try {
            probeResult = await options.probe(item.accountId, current.signal)
          } catch (error) {
            probeResult = { sessionStatus: 'unknown', reason: safeCode(error), probe: undefined }
          }
          if (cancelled()) {
            item.status = 'failed'
            item.reason = 'collect_cancelled'
            continue
          }
          if (probeResult.sessionStatus === 'ok') {
            item.status = 'ready'
            item.reason = null
            // 阶段 1 的探测结果交给阶段 2 复用（probe 缺席时该账号回落重新探测）。
            if (probeResult.probe !== undefined) probedByAccount.set(item.accountId, probeResult.probe)
          } else {
            item.status = 'skipped'
            item.reason = probeResult.sessionStatus === 'expired' ? 'session_required' : 'probe_failed'
          }
        }
        if (cancelled()) {
          failRest('collect_cancelled')
          current.status = 'failed'
          current.error = 'collect_cancelled'
          return
        }
        const runnable = current.items.filter(item => item.status === 'ready')
        if (runnable.length === 0) {
          // 全部被探测拦截：绝不伪装完成。
          current.status = 'failed'
          current.error = 'no_eligible_account'
          return
        }
        // 阶段 2：受控并发 collecting（worker 队列共享取数游标；同账号仍单飞）。
        current.phase = 'collecting'
        const concurrency = Math.max(1, options.concurrency ?? DEFAULT_BATCH_CONCURRENCY)
        const workerCount = Math.min(concurrency, runnable.length)
        current.concurrency = workerCount
        const rand = options.rand ?? Math.random
        const sleepFor = options.sleep ?? interruptibleSleep
        let nextIndex = 0
        let riskSignals = 0
        let paused = false
        const updateCurrentAccount = (): void => {
          current.currentAccountId = current.runningAccountIds[0] ?? null
        }
        const releaseRunning = (accountId: string): void => {
          const at = current.runningAccountIds.indexOf(accountId)
          if (at >= 0) current.runningAccountIds.splice(at, 1)
          updateCurrentAccount()
        }
        // 风控信号：探测通过后采集途中会话失效（status 或失败原因承载）。
        const isRiskSignal = (result: CollectResult | null): boolean => {
          if (result === null) return false
          if (result.status === 'session_expired') return true
          return result.status === 'collect_failed' && (result.reason === 'session_expired' || result.reason === 'probe_failed')
        }
        const pauseRest = (): void => {
          current.error = 'risk_paused'
          const pausedAt = new Date().toISOString()
          for (const item of runnable) {
            if (item.status === 'queued' || item.status === 'ready') {
              item.status = 'skipped'
              item.reason = 'risk_paused'
              item.finishedAt = pausedAt
            }
          }
        }
        const runWorker = async (workerIndex: number): Promise<void> => {
          let firstTake = true
          for (;;) {
            if (paused || cancelled() || nextIndex >= runnable.length) return
            // 启动错峰：首取 workerIndex × 随机 3–8 秒，其后取号间隔随机 0–3 秒。
            const delay = firstTake
              ? workerIndex * (BATCH_STAGGER_BASE_MS + rand() * BATCH_STAGGER_SPREAD_MS)
              : rand() * BATCH_TAKE_GAP_MS
            firstTake = false
            await sleepFor(delay, current.signal)
            if (paused || cancelled() || nextIndex >= runnable.length) return
            const item = runnable[nextIndex]
            if (item === undefined) return
            nextIndex += 1
            item.status = 'running'
            current.runningAccountIds.push(item.accountId)
            updateCurrentAccount()
            const probed = probedByAccount.get(item.accountId)
            const started = options.collect.start({
              accountId: item.accountId,
              // 幂等键由控制器生成（batchId + accountId；与单账号路径同一登记表）。
              idempotencyKey: batchCollectIdempotencyKey(current.batchId, item.accountId),
              ...(current.signal !== undefined ? { signal: current.signal } : {}),
              ...(probed !== undefined ? { probed } : {}),
            })
            if (!started.started) {
              item.status = 'failed'
              item.reason = started.reason ?? 'collect_failed'
              releaseRunning(item.accountId)
              continue
            }
            const result = await options.collect.wait(item.accountId)
            // 与单账号同口径（collectOutcomeStatus）：部分失败绝不伪装成整体成功。
            const outcome = result !== null ? collectOutcomeStatus(result) : 'failed'
            item.collect = {
              status: outcome,
              error: result?.reason ?? null,
              result: result === null ? null : projectResult(result),
            }
            if (cancelled()) {
              item.status = 'failed'
              item.reason = 'collect_cancelled'
            } else {
              item.status = outcome
              item.reason = item.status === 'failed' ? result?.reason ?? 'collect_failed' : null
            }
            releaseRunning(item.accountId)
            if (!cancelled() && isRiskSignal(result)) {
              riskSignals += 1
              if (riskSignals >= BATCH_RISK_PAUSE_THRESHOLD && !paused) {
                paused = true
                pauseRest()
              }
            }
          }
        }
        const workers: Promise<void>[] = []
        for (let workerIndex = 0; workerIndex < workerCount; workerIndex += 1) workers.push(runWorker(workerIndex))
        await Promise.all(workers)
        if (cancelled()) {
          failRest('collect_cancelled')
          current.status = 'failed'
          current.error = 'collect_cancelled'
          return
        }
      } finally {
        if (current.status === 'running') {
          const completed = current.items.filter(item => item.status === 'completed').length
          const partial = current.items.filter(item => item.status === 'partial').length
          const failed = current.items.filter(item => item.status === 'failed').length
          current.status = completed === 0 && partial === 0 ? 'failed' : failed > 0 || partial > 0 ? 'partial' : 'completed'
          current.finishedAt = new Date().toISOString()
        }
      }
    },
  }
}

/**
 * 批量条目的幂等键（与单账号路径同一登记表）：`xhs:collect:batch-{batchId}-{accountId}`。
 * batchId 由控制器生成（base36 时间戳 + 序号，短格式）；accountId 超长时尾部以
 * sha256 短 hash 收敛，保证键长不超过路由 idempotencyKey 的 128 上限且同批不同
 * 账号的键不碰撞。
 */
export function batchCollectIdempotencyKey(batchId: string, accountId: string): string {
  const prefix = `xhs:collect:${batchId}-`
  const space = 128 - prefix.length
  if (accountId.length <= space) return `${prefix}${accountId}`
  const digest = createHash('sha256').update(accountId).digest('hex').slice(0, 8)
  return `${prefix}${accountId.slice(0, Math.max(8, space - 9))}-${digest}`.slice(0, 128)
}

/** 批量入口的候选筛选：缓存口径只排除确定不可采的账号；会话有效性一律由阶段 1 实测决定。 */
export async function batchCandidates(deps: RunnerDeps, signal?: AbortSignal): Promise<Array<{ accountId: string; skipped: boolean; reason: string | null }>> {
  const local = await readAccounts(deps.root)
  const result: Array<{ accountId: string; skipped: boolean; reason: string | null }> = []
  // abort 检查走函数边界（const 收窄不跨 await）。
  const aborted = (): boolean => signal?.aborted === true
  for (const record of Object.values(local.accounts)) {
    const accountId = record?.accountId
    if (typeof accountId !== 'string' || accountId === '') continue
    if (aborted()) throw new XhsError('collect_cancelled', 'batch candidates aborted')
    if (!(await hasStorageState(accountId, deps.root))) {
      if (aborted()) throw new XhsError('collect_cancelled', 'batch candidates aborted')
      result.push({ accountId, skipped: true, reason: 'storage_state_missing' })
      continue
    }
    if (aborted()) throw new XhsError('collect_cancelled', 'batch candidates aborted')
    result.push({ accountId, skipped: false, reason: null })
  }
  return result
}
