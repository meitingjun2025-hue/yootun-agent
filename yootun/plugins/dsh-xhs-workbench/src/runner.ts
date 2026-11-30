/**
 * 单账号采集编排（与抖音 runner 单账号部分同构，实施单 1130 A2）：会话探测
 * （设备端实测优先）→ ok 上报 → 远端账号自愈 → 无头系统 Chrome → 数据中心
 * 采集（collectAccountDataOn）→ 入库编排（ingestCollectedWorks）→ ok 恢复上报
 * → 落快照 v2 → runs.json 终态。会话中途失效走过期收尾（部分成果入库保留、
 * listComplete 强制 false、无作品不建 run）。取消只经 AbortController/dispose
 * （本地 run 标 cancelled；远端 run 交由服务端租约回收，编排内不调 run_cancel）。
 * @module
 */
import { safeCode, XhsError } from './errors.ts'
import { accountSaveIdempotencyKey, sessionIdempotencyKey } from './idempotency.ts'
import { createIngestClient, ingestCollectedWorks, type IngestEvent } from './ingest.ts'
import { CollectError, collectAccountDataOn, NOTE_MANAGER_URL, SessionExpiredError, type CollectedAccountData, type PartialAccountData } from './collector.ts'
import { WORK_PUBLISH_SINCE_ISO } from './parse.ts'
import { getAccount, hasStorageState, nextSessionSeq, paths, saveSnapshot, stateRoot, updateAccount } from './state.ts'
import type { ProfileLocks } from '@yootun/dsh-workbench-host-kit'
import { createAttemptId, updateRun, type RunRecord } from './runs.ts'
import type { TaskRegistry } from './lifecycle.ts'
import {
  DEFAULT_BROWSER_CLOSE_TIMEOUT_MS, DEFAULT_LAUNCH_TIMEOUT_MS, browserCloseTimeoutMessage,
  closeContext, launchWithTimeout,
} from './chrome.ts'
import { detectCaptcha, probeSession, type XhsBrowserContext, type XhsPage } from './session.ts'
import type { ChromeFactory } from './chrome.ts'

export const DEFAULT_MAX_PAGES = 30
const OPEN_TIMEOUT_MS = 60_000
const SIGN_WAIT_TIMEOUT_MS = 20_000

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
  chromeFactory?: ChromeFactory | undefined
  /** 会话探测接缝（缺省 probeSession；测试注入受控三态）。 */
  probeFn?: typeof probeSession | undefined
  /** 数据中心采集接缝（缺省 collectAccountDataOn；测试注入固定成果/抛错）。 */
  collectFn?: ((page: XhsPage, options: {
    maxPages?: number | undefined
    onProgress?: ((info: { phase: string; detail?: Record<string, unknown> }) => void) | null
    signal?: AbortSignal | undefined
  }) => Promise<CollectedAccountData>) | undefined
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
}, signal?: AbortSignal): Promise<{ ok: boolean; error: string | null }> {
  try {
    const seq = await nextSessionSeq(accountId, deps.root)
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

/** 采集成功后的 ok 恢复上报（会话仍有效；失败不改变采集结果）。 */
export async function reportSessionOk(deps: RunnerDeps, accountId: string, options: {
  onProgress?: ((event: Record<string, unknown>) => void) | undefined
  signal?: AbortSignal | undefined
} = {}): Promise<{ reported: boolean; error: string | null }> {
  const report = await reportSessionStatus(deps, accountId, { sessionStatus: 'ok' }, options.signal)
  if (!report.ok) options.onProgress?.({ phase: 'session_ok_report_failed', error: report.error })
  else options.onProgress?.({ phase: 'session_ok_reported' })
  return { reported: report.ok, error: report.error }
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
  /** 分批入库明细（§2.8：批账本 + 成功/失败作品 id 列表，Q3 验收口径）。 */
  ingest?: { batchLog: { batchNo: number; status: string; error: string | null }[]; succeededWorkIds: string[]; failedWorkIds: string[] }
  dailyAccepted?: { accountMetrics: number; fansDaily: number; fansProfile: number }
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
  const persistFinalRun = async (patch: { runId?: string | null; status: RunRecord['status']; error: string | null; publishSince?: string }): Promise<void> => {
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
        chromeFactory: options.chromeFactory ?? deps.chromeFactory,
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
    const report = await reportSessionOk(deps, accountId, { onProgress: emit, signal })
    if (!report.reported) emit({ phase: 'session_report_failed', error: report.error })

    // 2) 远端账号自愈（失败不阻断）。
    await ensureRemoteAccount(deps, accountId, { onProgress: emit, signal })
    if (aborted()) throw new XhsError('collect_cancelled', 'collect_cancelled')

    // 3) 无头系统 Chrome（与 collectNotes 同款启动参数；与旧口径一致）。
    emit({ phase: 'session_open' })
    const profileDir = paths(root).profileDir(accountId)
    const chromeFactory = options.chromeFactory ?? deps.chromeFactory
    if (chromeFactory === undefined) throw new XhsError('GOOGLE_CHROME_MISSING', 'chrome factory unavailable')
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

    // 5) 入库编排（batch 失败记缺口不阻断；list_meta 失败返回 ingest_failed）。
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
        daily: {
          accountMetrics: collected.accountMetrics,
          fansDaily: collected.fansDaily,
          ...(collected.fansProfile !== null ? { fansProfile: collected.fansProfile } : {}),
        },
        newAttempt: options.newAttempt ?? true,
        onProgress: emit,
        signal,
      })
    } catch (error) {
      if (aborted()) throw new XhsError('collect_cancelled', 'collect_cancelled')
      const reason = safeCode(error)
      await persistFinalRun({ runId: client.runId, status: 'failed', error: reason })
      return { status: 'ingest_failed', reason, runId: client.runId, remoteSync: 'failed' }
    }
    if (aborted()) throw new XhsError('collect_cancelled', 'collect_cancelled')
    if (ingestOutcome.error !== null) {
      await persistFinalRun({ runId: ingestOutcome.runId, status: 'failed', error: ingestOutcome.error })
      return { status: 'ingest_failed', reason: ingestOutcome.error, runId: ingestOutcome.runId, remoteSync: 'failed' }
    }

    // 6) ok 恢复上报（任何失败不改变采集/入库结果）。
    const okReport = await reportSessionOk(deps, accountId, { onProgress: emit, signal })

    // 7) 落快照 v2（works/日度/画像留档；回写最近采集时间与粉丝总数）。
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
      },
      dailyAccepted: ingestOutcome.dailyAccepted,
      remoteSync: okReport.reported ? 'ok' : 'failed',
      snapshotPath,
    }
    await persistFinalRun({ runId: ingestOutcome.runId, status: runStatus ?? 'completed', error: null, publishSince: WORK_PUBLISH_SINCE_REPORT })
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
    deps.logger?.warn(`xhs collect ${accountId}: ${reason}`)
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
    },
    dailyAccepted: result.dailyAccepted ?? { accountMetrics: 0, fansDaily: 0, fansProfile: 0 },
    remoteSync: result.remoteSync ?? null,
  }
}

/** ingest 进度事件类型的再导出（handlers 投影用）。 */
export type { IngestEvent }
