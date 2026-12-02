/**
 * Workbench 入库客户端（与抖音 ingest 同构，实施单 1130 A2）：run_start →
 * set_list_meta → 分批 ingest_batch → ingest_daily（账号日度 + 粉丝日度 + 粉丝
 * 画像三段）→ run_finish 的幂等键与参数形状冻结；确定性错误不重试；
 * RUN_NOT_RUNNING/RUN_NOT_FOUND 重建 run 重发 listMeta（≤3 次）；其余指数退避
 * min(8000, 500·2^(n-1)) ≤3 次（退避等待可被 abort 中断，abort 后不再发起下一
 * 次重试）。list_meta 失败不得进入结算（服务端 RUN_LIST_META_REQUIRED 会拒绝）；
 * daily 失败只记事件不影响结算；V1 编排不启用周期性心跳（租约续期依赖每批
 * ingest_batch 写入）。G-1：本编排内不存在 workbench_xhs_collect_run_cancel 的
 * 任何调用（采集取消只经 AbortController/dispose；ACTION_TOOL_MAP 无 cancel 绑定）。
 * @module
 */
import {
  attemptUuid, heartbeatIdempotencyKey, ingestBatchIdempotencyKey, ingestDailyIdempotencyKey,
  ingestDetailBatchIdempotencyKey, listMetaIdempotencyKey, runFinishIdempotencyKey, runStartIdempotencyKey,
} from './idempotency.ts'
import { safeCode } from './errors.ts'
import { resolveClientStatus, type AccountAudienceSnapshot } from './parse.ts'

/** 批次大小与档位（服务端 schema 上限）。 */
export const BATCH_SIZE = 50
export const MAX_BATCH_NO = 100_000
export const DEFAULT_RETRIES = 3

/** 确定性错误：不退避重试（零副作用/契约拒绝）。 */
export const DETERMINISTIC_ERRORS = new Set([
  'RUN_ACCOUNT_MISMATCH', 'RUN_LIST_META_REQUIRED', 'HEARTBEAT_SEQ_REGRESSED', 'INVALID_IDEMPOTENCY_KEY',
  'CONFIRMATION_REQUIRED', 'VALIDATION_ERROR', 'ACCOUNT_NOT_FOUND', 'UNAUTHORIZED', 'PAYLOAD_TOO_LARGE',
  'XHS_TOOL_UNAVAILABLE', 'PUBLISH_SINCE_MISMATCH',
])

/** 可恢复错误：重建 run（新 attempt + 重发 listMeta）后可重试。 */
export const RECOVERABLE_ERRORS = new Set(['RUN_NOT_RUNNING', 'RUN_NOT_FOUND'])

/** Workbench face 的结构化子集（测试注入面；signal 原样透传）。 */
export interface IngestWorkbench {
  callTool(tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<{ structuredContent: unknown; content: unknown }>
}

/** 退避等待：abort 即刻中断（dispose/取消不得等满退避窗口）。 */
async function sleepAbortable(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (signal === undefined) {
    await new Promise<void>(resolve => setTimeout(resolve, ms))
    return
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new Error('ingest_retry_aborted'))
    }
    if (signal.aborted) {
      onAbort()
      return
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/** ingest 进度事件（phase 白名单投影）。 */
export type IngestEvent = Record<string, unknown>

/** 客户端持久化 attempt 的接缝（runs.json 写盘由调用方注入；runId barrier）。 */
export interface AttemptPersistence {
  /** Persist {runAttemptId, runId, heartbeatSeq}（runId 落盘 barrier；fail loud 由调用方决定）。 */
  persistAttempt(state: { runAttemptId: string; runId: string | null; heartbeatSeq: number }): Promise<void>
}

/** Workbench 服务端载荷读取（structuredContent 的对象投影）。 */
function payloadOf(outcome: { structuredContent: unknown }): Record<string, unknown> {
  return outcome.structuredContent && typeof outcome.structuredContent === 'object' && !Array.isArray(outcome.structuredContent)
    ? outcome.structuredContent as Record<string, unknown>
    : {}
}

/** ingest_daily 载荷（accountMetrics/fansDaily 行 + 可选 fansProfile / audienceSnapshots）。 */
export interface DailyPayload {
  accountMetrics: Record<string, unknown>[]
  fansDaily: Record<string, unknown>[]
  fansProfile?: unknown
  /** 账号级观看来源/时段快照（1201 单 C2；非空才随工具参数携带）。 */
  audienceSnapshots?: AccountAudienceSnapshot[]
}

/** 单篇详情入库载荷（camelCase 直投 `ingest_detail_batch`；collector.WorkDetailPayload 的结构子集）。 */
export interface IngestDetailItem extends Record<string, unknown> {
  workId: string
}

/** ingest_daily 结果（四段计数投影；fansProfileWritten 投影 0/1，audienceSnapshotsWritten 缺失记 0）。 */
export interface DailyAccepted {
  accountMetrics: number
  fansDaily: number
  fansProfile: number
  audienceSnapshots: number
}

/** ingest 客户端（run 级状态机 + 重试 + 事件）。 */
export interface IngestClient {
  readonly runId: string | null
  readonly heartbeatSeq: number
  setProgress(onProgress: ((event: IngestEvent) => void) | undefined): void
  startRun(options: { newAttempt: boolean }): Promise<{ runId: string; reused: boolean }>
  publishListMeta(meta: { expectedWorkCount: number; listComplete: boolean; publishSince?: string | undefined }): Promise<void>
  heartbeat(): Promise<void>
  ingestAll(works: Record<string, unknown>[], options?: { observedCount?: number }): Promise<IngestBatchResult>
  ingestDetailAll(details: IngestDetailItem[]): Promise<IngestBatchResult>
  ingestDaily(daily: DailyPayload): Promise<{ replayed: boolean; accepted: DailyAccepted }>
  finish(options: { clientStatus: string; clientCounts?: { expectedWorkCount: number; succeededWorkCount: number; failedWorkCount: number } | null }): Promise<{ run: Record<string, unknown>; replayed: boolean }>
}

/** 分批入库结果。 */
export interface IngestBatchResult {
  batchLog: { batchNo: number; status: 'succeeded' | 'failed'; error: string | null }[]
  succeededWorkIds: string[]
  failedWorkIds: string[]
  replayedAny: boolean
}

/**
 * Build the ingest client bound to one account's collect run.
 * @param options.workbench - the Workbench caller seam.
 * @param options.accountId - the collecting account.
 * @param options.attemptId - initial run attempt id（newAttempt=false 时复用）.
 * @param options.persistence - runs.json 写盘接缝（runId barrier）.
 * @param options.batchSize - batch size（1..50）.
 * @param options.retries - retry budget per operation.
 * @returns the ingest client.
 * @throws when batchSize is out of range (`batch_size_out_of_range`).
 */
export function createIngestClient(options: {
  workbench: IngestWorkbench
  accountId: string
  attemptId?: string
  persistence?: AttemptPersistence | undefined
  batchSize?: number
  retries?: number
  /** 采集链路 abort 信号：贯穿全部 Workbench 调用与退避等待。 */
  signal?: AbortSignal | undefined
}): IngestClient {
  const batchSize = options.batchSize ?? BATCH_SIZE
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 50) {
    throw new Error('batch_size_out_of_range')
  }
  const retries = options.retries ?? DEFAULT_RETRIES
  const accountId = options.accountId
  const signal = options.signal
  let runAttemptId = options.attemptId ?? attemptUuid()
  let runId: string | null = null
  let heartbeatSeq = 0
  let listMeta: { expectedWorkCount: number; listComplete: boolean; publishSince?: string | undefined } | null = null
  let onProgress: ((event: IngestEvent) => void) | undefined
  const emit = (event: IngestEvent): void => { onProgress?.(event) }
  const persist = async (): Promise<void> => {
    await options.persistence?.persistAttempt({ runAttemptId, runId, heartbeatSeq })
  }

  /** 一次工具调用的错误分类读出（stable code 由 errors.safeCode 收敛后进入）。 */
  const classify = (error: unknown): string => safeCode(error)

  /** withRetry：确定性直接抛；可恢复走 onRecover；其余指数退避（可被 abort
   * 中断；abort 后不再发起下一次重试）；全部 ≤retries。 */
  const aborted = (): boolean => signal?.aborted === true
  const withRetry = async <T>(operation: () => Promise<T>, hooks: { onRecover?: (() => Promise<void>) | undefined } = {}): Promise<T> => {
    let attempt = 0
    for (;;) {
      if (aborted()) throw new Error('ingest_aborted')
      try {
        return await operation()
      } catch (error) {
        if (aborted()) throw error
        const code = classify(error)
        if (DETERMINISTIC_ERRORS.has(code)) throw error
        if (RECOVERABLE_ERRORS.has(code) && hooks.onRecover !== undefined) {
          attempt += 1
          if (attempt > retries) throw error
          await hooks.onRecover()
          continue
        }
        attempt += 1
        if (attempt > retries) throw error
        await sleepAbortable(Math.min(8000, 500 * 2 ** (attempt - 1)), signal)
      }
    }
  }

  const client: IngestClient = {
    get runId(): string | null { return runId },
    get heartbeatSeq(): number { return heartbeatSeq },
    setProgress(handler) { onProgress = handler },

    async startRun({ newAttempt }) {
      if (newAttempt) runAttemptId = attemptUuid()
      const idempotencyKey = runStartIdempotencyKey(runAttemptId)
      const outcome = await options.workbench.callTool('workbench_xhs_collect_run_start', { accountId, idempotencyKey }, signal)
      const payload = payloadOf(outcome)
      const run = (payload.run && typeof payload.run === 'object' ? payload.run : {}) as Record<string, unknown>
      const newRunId = typeof run.run_id === 'string' ? run.run_id : null
      if (newRunId === null) throw new Error('run_start_missing_run_id')
      const reused = runId === newRunId
      const reclaimedRunId = runId !== null && runId !== newRunId ? runId : null
      runId = newRunId
      const lastSeq = Number(run.last_heartbeat_seq ?? 0)
      heartbeatSeq = Number.isFinite(lastSeq) && lastSeq > 0 ? lastSeq : 0
      listMeta = null
      await persist()
      emit({ phase: 'run_started', runId, reused, ...(reclaimedRunId !== null ? { reclaimedRunId } : {}) })
      return { runId, reused }
    },

    async publishListMeta(meta) {
      if (runId === null) throw new Error('run_not_started')
      listMeta = meta
      const args: Record<string, unknown> = {
        runId,
        expectedWorkCount: meta.expectedWorkCount,
        listComplete: meta.listComplete,
        idempotencyKey: listMetaIdempotencyKey(runId),
      }
      // publishSince 仅真值时携带（undefined 属性会被宿主整调用拒绝）。
      if (meta.publishSince !== undefined && meta.publishSince !== null && meta.publishSince !== '') args.publishSince = meta.publishSince
      await withRetry(() => options.workbench.callTool('workbench_xhs_collect_run_set_list_meta', args, signal))
      emit({ phase: 'list_meta', expectedWorkCount: meta.expectedWorkCount, listComplete: meta.listComplete, ...(meta.publishSince !== undefined ? { publishSince: meta.publishSince } : {}) })
    },

    async heartbeat() {
      if (runId === null) throw new Error('run_not_started')
      heartbeatSeq += 1
      await persist()
      await options.workbench.callTool('workbench_xhs_collect_run_heartbeat', {
        runId,
        heartbeatSeq,
        idempotencyKey: heartbeatIdempotencyKey(runId, heartbeatSeq),
      }, signal)
    },

    async ingestAll(works, batchOptions = {}) {
      if (runId === null) throw new Error('run_not_started')
      const batchLog: IngestBatchResult['batchLog'] = []
      const succeededWorkIds: string[] = []
      const failedWorkIds: string[] = []
      let replayedAny = false
      const totalBatches = Math.max(1, Math.ceil(works.length / batchSize))
      for (let offset = 0, batchNo = 1; offset < works.length || (works.length === 0 && batchNo === 1); offset += batchSize, batchNo += 1) {
        if (batchNo > MAX_BATCH_NO) throw new Error('batch_no_out_of_range')
        const slice = works.slice(offset, offset + batchSize)
        if (slice.length === 0) break
        if (aborted()) throw new Error('ingest_aborted')
        const attempt = async (): Promise<void> => {
          const outcome = await options.workbench.callTool('workbench_xhs_collect_ingest_batch', {
            runId,
            accountId,
            batchNo,
            works: slice,
            idempotencyKey: ingestBatchIdempotencyKey(runId ?? '', batchNo),
          }, signal)
          const payload = payloadOf(outcome)
          const batch = (payload.batch && typeof payload.batch === 'object' ? payload.batch : {}) as Record<string, unknown>
          const succeeded = Array.isArray(batch.succeeded_work_ids) ? batch.succeeded_work_ids.map(String) : []
          const failed = Array.isArray(batch.failed_work_ids) ? batch.failed_work_ids.map(String) : []
          succeededWorkIds.push(...succeeded)
          failedWorkIds.push(...failed)
          if (payload.replayed === true) replayedAny = true
          batchLog.push({ batchNo, status: 'succeeded', error: null })
          emit({
            phase: 'batch_done', batchNo, totalBatches,
            succeeded: succeededWorkIds.length, failed: failedWorkIds.length,
            expected: batchOptions.observedCount ?? works.length,
          })
        }
        try {
          await withRetry(attempt, {
            onRecover: async () => {
              // 先快照再重建：startRun 会清 listMeta；重建后的新 run 必须重发
              // 列表元信息（服务端 RUN_LIST_META_REQUIRED 会拒绝缺 meta 的批次）。
              const pendingMeta = listMeta
              await client.startRun({ newAttempt: true })
              if (pendingMeta !== null) await client.publishListMeta(pendingMeta)
              emit({ phase: 'run_recovered', runId })
            },
          })
        } catch (error) {
          // 单批最终失败：记录后继续后续批（单批失败由服务端账本记 failed）。
          batchLog.push({ batchNo, status: 'failed', error: safeCode(error) })
          failedWorkIds.push(...slice.map(work => String(work.work_id ?? '')))
          emit({ phase: 'batch_failed', batchNo, reason: safeCode(error) })
        }
      }
      return { batchLog, succeededWorkIds, failedWorkIds, replayedAny }
    },

    async ingestDetailAll(details) {
      if (runId === null) throw new Error('run_not_started')
      const batchLog: IngestBatchResult['batchLog'] = []
      const succeededWorkIds: string[] = []
      const failedWorkIds: string[] = []
      let replayedAny = false
      const totalBatches = Math.max(1, Math.ceil(details.length / batchSize))
      for (let offset = 0, batchNo = 1; offset < details.length; offset += batchSize, batchNo += 1) {
        if (batchNo > MAX_BATCH_NO) throw new Error('batch_no_out_of_range')
        const slice = details.slice(offset, offset + batchSize)
        if (slice.length === 0) break
        if (aborted()) throw new Error('ingest_aborted')
        const attempt = async (): Promise<void> => {
          const outcome = await options.workbench.callTool('workbench_xhs_collect_ingest_detail_batch', {
            runId,
            accountId,
            batchNo,
            details: slice,
            idempotencyKey: ingestDetailBatchIdempotencyKey(runId ?? '', batchNo),
          }, signal)
          // 出参契约（1201 §2）：{ ingestedWorkCount, failedWorkIds, replayed }；
          // succeeded 由本批 workId 减 failedWorkIds 收敛（服务端不下发成功清单）。
          const payload = payloadOf(outcome)
          const failed = Array.isArray(payload.failedWorkIds) ? payload.failedWorkIds.map(String) : []
          const failedSet = new Set(failed)
          const succeeded = slice.map(item => String(item.workId)).filter(workId => !failedSet.has(workId))
          succeededWorkIds.push(...succeeded)
          failedWorkIds.push(...failed)
          if (payload.replayed === true) replayedAny = true
          batchLog.push({ batchNo, status: 'succeeded', error: null })
          emit({ phase: 'detail_batch_done', batchNo, totalBatches, succeeded: succeededWorkIds.length, failed: failedWorkIds.length })
        }
        try {
          await withRetry(attempt, {
            onRecover: async () => {
              // 与作品批次同构：先快照再重建（startRun 清 listMeta；重建后的新
              // run 必须重发列表元信息才能继续入库）。
              const pendingMeta = listMeta
              await client.startRun({ newAttempt: true })
              if (pendingMeta !== null) await client.publishListMeta(pendingMeta)
              emit({ phase: 'run_recovered', runId })
            },
          })
        } catch (error) {
          // 单批最终失败：失败篇记账后继续后续批（详情批次失败不改 run 终态）。
          batchLog.push({ batchNo, status: 'failed', error: safeCode(error) })
          failedWorkIds.push(...slice.map(item => String(item.workId)))
          emit({ phase: 'detail_batch_failed', batchNo, reason: safeCode(error) })
        }
      }
      return { batchLog, succeededWorkIds, failedWorkIds, replayedAny }
    },

    async ingestDaily(daily) {
      if (runId === null) throw new Error('run_not_started')
      const hasProfile = daily.fansProfile !== undefined && daily.fansProfile !== null && typeof daily.fansProfile === 'object'
      const snapshots = Array.isArray(daily.audienceSnapshots) ? daily.audienceSnapshots : []
      if (daily.accountMetrics.length === 0 && daily.fansDaily.length === 0 && !hasProfile && snapshots.length === 0) {
        return { replayed: false, accepted: { accountMetrics: 0, fansDaily: 0, fansProfile: 0, audienceSnapshots: 0 } }
      }
      const args: Record<string, unknown> = {
        runId,
        accountId,
        accountMetrics: daily.accountMetrics,
        fansDaily: daily.fansDaily,
        idempotencyKey: ingestDailyIdempotencyKey(runId),
      }
      // fansProfile 仅对象时携带；audienceSnapshots 仅非空时携带（undefined
      // 属性会被宿主整调用拒绝）。
      if (hasProfile) args.fansProfile = daily.fansProfile
      if (snapshots.length > 0) args.audienceSnapshots = snapshots
      const outcome = await withRetry(() => options.workbench.callTool('workbench_xhs_collect_ingest_daily', args, signal))
      const payload = payloadOf(outcome)
      const accepted: DailyAccepted = {
        accountMetrics: Number.isFinite(Number(payload.accountMetricsAccepted)) ? Number(payload.accountMetricsAccepted) : daily.accountMetrics.length,
        fansDaily: Number.isFinite(Number(payload.fansDailyAccepted)) ? Number(payload.fansDailyAccepted) : daily.fansDaily.length,
        fansProfile: payload.fansProfileWritten === true ? 1 : 0,
        // 服务端出参缺失记 0（快照段是本轮新增，旧应答不带该字段）。
        audienceSnapshots: Number.isFinite(Number(payload.audienceSnapshotsWritten)) ? Number(payload.audienceSnapshotsWritten) : 0,
      }
      emit({ phase: 'daily_ingested', dailyAccepted: accepted })
      return { replayed: payload.replayed === true, accepted }
    },

    async finish({ clientStatus, clientCounts }) {
      if (runId === null) throw new Error('run_not_started')
      const args: Record<string, unknown> = { runId, clientStatus, idempotencyKey: runFinishIdempotencyKey(runId) }
      if (clientCounts !== undefined && clientCounts !== null) args.clientCounts = clientCounts
      const outcome = await withRetry(() => options.workbench.callTool('workbench_xhs_collect_run_finish', args, signal))
      const payload = payloadOf(outcome)
      const run = (payload.run && typeof payload.run === 'object' ? payload.run : {}) as Record<string, unknown>
      emit({ phase: 'finished', status: run.status ?? null, replayed: payload.replayed === true })
      return { run, replayed: payload.replayed === true }
    },
  }
  return client
}

/** ingestCollectedWorks 的注入。 */
export interface IngestDeps {
  client: IngestClient
  works: WorkPayloadLike[]
  listComplete: boolean
  expectedWorkCount: number
  publishSince: string | null
  daily: DailyPayload
  /** run 之前已采集的逐篇详情（1201：详情阶段在 run_start 之前完成，run 内只入批）。 */
  details?: IngestDetailItem[] | undefined
  /** 详情采集阶段的单篇失败清单（采集侧记缺口；不阻塞入库结算）。 */
  detailFailures?: Array<{ workId: string; error: string }> | undefined
  newAttempt?: boolean
  onProgress?: ((event: IngestEvent) => void) | undefined
  signal?: AbortSignal | undefined
}

/** 作品载荷的最小形状（parse.ts mapAnalyzeWork 输出的结构化子集）。 */
export interface WorkPayloadLike extends Record<string, unknown> {
  work_id: string
}

/** ingestCollectedWorks 的结果。 */
export interface IngestOutcome {
  runId: string | null
  ingest: IngestBatchResult | null
  /** 详情批次入库结果（details 缺省或详情空时为空投影，非 null）。 */
  detailIngest: IngestBatchResult | null
  /** 详情采集阶段的单篇失败清单（采集侧记缺口）。 */
  detailFailures: Array<{ workId: string; error: string }>
  finish: { run: Record<string, unknown>; replayed: boolean } | null
  dailyAccepted: DailyAccepted
  error: string | null
}

/**
 * 总入库编排（1201 缺陷修复后的时序）：startRun → list_meta（失败即返回不进入
 * 结算）→ ingest_batch×N → ingest_detail_batch×M（deps.details 直传，采集已在
 * run 之前完成）→ daily（失败/空三段只记事件）→ finish——run 内全部背靠背写入，
 * 不再做任何页面采集（服务端 run 租约 120s，run 内长时间零写入会被租约回收，
 * 后续 ingest_daily 报 RUN_NOT_RUNNING）。
 */
export async function ingestCollectedWorks(deps: IngestDeps): Promise<IngestOutcome> {
  const client = deps.client
  client.setProgress(deps.onProgress)
  const emptyDetailIngest: IngestBatchResult = { batchLog: [], succeededWorkIds: [], failedWorkIds: [], replayedAny: false }
  const started = await client.startRun({ newAttempt: deps.newAttempt ?? true })
  try {
    await client.publishListMeta({
      expectedWorkCount: deps.expectedWorkCount,
      listComplete: deps.listComplete,
      ...(deps.publishSince !== null && deps.publishSince !== '' ? { publishSince: deps.publishSince } : {}),
    })
  } catch (error) {
    // list_meta 失败不得进入结算（服务端 RUN_LIST_META_REQUIRED 会拒绝）。
    emitSafe(deps.onProgress, { phase: 'list_meta_failed', error: safeCode(error) })
    return { runId: started.runId, ingest: null, detailIngest: null, detailFailures: [], finish: null, dailyAccepted: { accountMetrics: 0, fansDaily: 0, fansProfile: 0, audienceSnapshots: 0 }, error: 'list_meta_failed' }
  }
  const ingest = deps.works.length > 0
    ? await client.ingestAll(deps.works, { observedCount: deps.expectedWorkCount })
    : { batchLog: [], succeededWorkIds: [], failedWorkIds: [], replayedAny: false }
  // 详情批次：run 之前采集的 details 背靠背入批（单篇失败清单透传不改 run 终态）。
  let detailIngest: IngestBatchResult = emptyDetailIngest
  const detailFailures: Array<{ workId: string; error: string }> = deps.detailFailures ?? []
  const details = deps.details ?? []
  if (details.length > 0) {
    detailIngest = await client.ingestDetailAll(details)
  }
  let dailyAccepted: DailyAccepted = { accountMetrics: 0, fansDaily: 0, fansProfile: 0, audienceSnapshots: 0 }
  const dailySnapshots = Array.isArray(deps.daily.audienceSnapshots) ? deps.daily.audienceSnapshots : []
  const hasDaily = deps.daily.accountMetrics.length > 0 || deps.daily.fansDaily.length > 0
    || (deps.daily.fansProfile !== undefined && deps.daily.fansProfile !== null && typeof deps.daily.fansProfile === 'object')
    || dailySnapshots.length > 0
  if (hasDaily) {
    try {
      const outcome = await client.ingestDaily(deps.daily)
      dailyAccepted = outcome.accepted
    } catch (error) {
      // daily 失败只记事件，不改变 clientStatus 与 run 终态。
      emitSafe(deps.onProgress, { phase: 'daily_gap', reason: safeCode(error) })
    }
  }
  const succeeded = ingest.succeededWorkIds.length
  const failed = ingest.failedWorkIds.length
  const clientStatus = resolveClientStatus({
    listComplete: deps.listComplete,
    expected: deps.expectedWorkCount,
    succeeded,
    failed,
  })
  const finish = await client.finish({
    clientStatus,
    clientCounts: { expectedWorkCount: deps.expectedWorkCount, succeededWorkCount: succeeded, failedWorkCount: failed },
  })
  return { runId: started.runId, ingest, detailIngest, detailFailures, finish, dailyAccepted, error: null }
}

/** 旁路发射（onProgress 可能缺省）。 */
function emitSafe(onProgress: ((event: IngestEvent) => void) | undefined, event: IngestEvent): void {
  onProgress?.(event)
}
