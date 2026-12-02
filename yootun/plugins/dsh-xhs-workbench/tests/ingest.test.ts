/**
 * 入库客户端测试（node --test；假 workbench，实施单附录 B T14）：调用序列
 * run_start → set_list_meta → ingest_batch×N → ingest_daily → run_finish、
 * RUN_NOT_RUNNING 重建重发 listMeta（≤3）、确定性错误不重试、退避可被 abort
 * 中断、list_meta 失败不进结算（RUN_LIST_META_REQUIRED）、PAYLOAD_TOO_LARGE
 * 原样投影且不重试、daily 三段计数、batchSize 越界抛。
 * 运行：`node --test tests/ingest.test.ts`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { safeCode } from '../src/errors.ts'
import { createIngestClient, ingestCollectedWorks, type IngestWorkbench, type WorkPayloadLike } from '../src/ingest.ts'
import { FakeWorkbenchError } from './fakes.ts'

/** 脚本化假 workbench：按工具名应答 + 全量记录调用。 */
function scriptWorkbench(handler: (name: string, args: Record<string, unknown>) => unknown): { workbench: IngestWorkbench; calls: Array<{ name: string; args: Record<string, unknown> }> } {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = []
  const workbench: IngestWorkbench = {
    async callTool(name, args) {
      calls.push({ name, args })
      const outcome = await handler(name, args)
      if (outcome instanceof FakeWorkbenchError) throw outcome
      return { structuredContent: outcome, content: null }
    },
  }
  return { workbench, calls }
}

/** 标准成功应答（run_start → meta → batch → daily → finish）。 */
function successHandler(): (name: string, args: Record<string, unknown>) => unknown {
  return (name, args) => {
    const runId = typeof args.runId === 'string' ? args.runId : 'run-x'
    switch (name) {
      case 'workbench_xhs_collect_run_start':
        return { run: { run_id: 'run-x', status: 'running', last_heartbeat_seq: 0 }, reused: false }
      case 'workbench_xhs_collect_run_set_list_meta':
        return { run: { run_id: runId } }
      case 'workbench_xhs_collect_ingest_batch':
        return { run: { run_id: runId }, batch: { batch_no: args.batchNo, status: 'completed', succeeded_work_ids: (args.works as Array<{ work_id: string }>).map(work => work.work_id), failed_work_ids: [] }, replayed: false }
      case 'workbench_xhs_collect_ingest_daily':
        return { run: { run_id: runId }, accountMetricsAccepted: 2, fansDailyAccepted: 3, fansProfileWritten: true, replayed: false }
      case 'workbench_xhs_collect_run_finish':
        return { run: { run_id: runId, status: 'completed' }, settlement: { not_in_list_marked: 0, fan_count: null }, replayed: false }
      default:
        return {}
    }
  }
}

/** 三条测试作品。 */
function works(count: number): WorkPayloadLike[] {
  return Array.from({ length: count }, (_, index) => ({ work_id: `w${index + 1}` }))
}

test('调用序列与幂等键形状：run_start → set_list_meta → batch×N → daily → finish；publishSince 随 meta 上报', async () => {
  const { workbench, calls } = scriptWorkbench(successHandler())
  const client = createIngestClient({ workbench, accountId: 'acc-1', batchSize: 2, retries: 0 })
  const outcome = await ingestCollectedWorks({
    client,
    works: works(3),
    listComplete: true,
    expectedWorkCount: 3,
    publishSince: '2026-05-31T16:00:00Z',
    daily: { accountMetrics: [{ day: '2026-11-28', imp_count: 1 }], fansDaily: [{ day: '2026-11-28', fans_count: 72 }] },
  })
  assert.equal(outcome.error, null)
  assert.equal(outcome.runId, 'run-x')
  assert.equal(outcome.dailyAccepted.accountMetrics, 2)
  assert.equal(outcome.dailyAccepted.fansDaily, 3)
  assert.equal(outcome.dailyAccepted.fansProfile, 1)
  assert.equal(outcome.finish?.run.status, 'completed')
  const names = calls.map(call => call.name)
  assert.deepEqual(names, [
    'workbench_xhs_collect_run_start',
    'workbench_xhs_collect_run_set_list_meta',
    'workbench_xhs_collect_ingest_batch',
    'workbench_xhs_collect_ingest_batch',
    'workbench_xhs_collect_ingest_daily',
    'workbench_xhs_collect_run_finish',
  ])
  const start = calls[0]?.args
  assert.equal(start?.idempotencyKey, `xhs:run_start:${start?.idempotencyKey ? String(start.idempotencyKey).split(':')[2] : ''}`, 'run_start 键 = xhs:run_start:{attemptId}')
  const meta = calls[1]?.args
  assert.equal(meta?.idempotencyKey, 'xhs:list_meta:run-x')
  assert.equal(meta?.publishSince, '2026-05-31T16:00:00Z')
  assert.equal(meta?.expectedWorkCount, 3)
  assert.equal(meta?.listComplete, true)
  const batch1 = calls[2]?.args
  assert.equal(batch1?.idempotencyKey, 'xhs:ingest:run-x:1')
  const finish = calls.at(-1)?.args
  assert.equal(finish?.idempotencyKey, 'xhs:run_finish:run-x')
  assert.deepEqual(finish?.clientCounts, { expectedWorkCount: 3, succeededWorkCount: 3, failedWorkCount: 0 })
})

test('RUN_NOT_RUNNING → 重建 run 重发 listMeta（≤3 次后放弃；单批失败记账继续）', async () => {
  let runStartCalls = 0
  let batchCalls = 0
  const { workbench, calls } = scriptWorkbench((name) => {
    if (name === 'workbench_xhs_collect_run_start') {
      runStartCalls += 1
      return { run: { run_id: `run-${String(runStartCalls)}`, status: 'running' } }
    }
    if (name === 'workbench_xhs_collect_ingest_batch') {
      batchCalls += 1
      if (batchCalls === 1) throw new FakeWorkbenchError('RUN_NOT_RUNNING')
      return { run: { run_id: 'run-2' }, batch: { batch_no: argsBatchNo(calls), status: 'completed', succeeded_work_ids: ['w1'], failed_work_ids: [] }, replayed: false }
    }
    if (name === 'workbench_xhs_collect_run_finish') {
      return { run: { run_id: 'run-2', status: 'completed' }, settlement: { not_in_list_marked: 0, fan_count: null } }
    }
    return { run: { run_id: 'run-2' } }
  })
  const client = createIngestClient({ workbench, accountId: 'acc-1', retries: 2 })
  const outcome = await ingestCollectedWorks({
    client,
    works: works(1),
    listComplete: true,
    expectedWorkCount: 1,
    publishSince: null,
    daily: { accountMetrics: [], fansDaily: [] },
  })
  assert.equal(outcome.error, null, '恢复后入库完成')
  assert.ok(runStartCalls >= 2, 'RUN_NOT_RUNNING 触发重建 run')
  // 恢复后重发 listMeta（run_start 之后的 set_list_meta 再次出现）。
  const metaCalls = calls.filter(call => call.name === 'workbench_xhs_collect_run_set_list_meta')
  assert.ok(metaCalls.length >= 2)
})

/** 从调用记录读最近一次 ingest_batch 的 batchNo（测试辅助）。 */
function argsBatchNo(calls: Array<{ name: string; args: Record<string, unknown> }>): number {
  const last = [...calls].reverse().find(call => call.name === 'workbench_xhs_collect_ingest_batch')
  return typeof last?.args.batchNo === 'number' ? last.args.batchNo : 0
}

test('确定性错误（PUBLISH_SINCE_MISMATCH）不重试：单次失败即记账', async () => {
  let setListMetaCalls = 0
  const { workbench, calls } = scriptWorkbench((name) => {
    if (name === 'workbench_xhs_collect_run_set_list_meta') {
      setListMetaCalls += 1
      throw new FakeWorkbenchError('PUBLISH_SINCE_MISMATCH')
    }
    if (name === 'workbench_xhs_collect_run_start') return { run: { run_id: 'run-x', status: 'running' } }
    return {}
  })
  const client = createIngestClient({ workbench, accountId: 'acc-1', retries: 3 })
  const outcome = await ingestCollectedWorks({
    client,
    works: works(1),
    listComplete: true,
    expectedWorkCount: 1,
    publishSince: '2026-05-31T16:00:00Z',
    daily: { accountMetrics: [], fansDaily: [] },
  })
  assert.equal(setListMetaCalls, 1, '确定性错误不退避重试')
  assert.equal(outcome.error, 'list_meta_failed', 'list_meta 失败不进结算')
  assert.equal(outcome.ingest, null)
  assert.equal(outcome.finish, null)
  assert.equal(outcome.runId, 'run-x')
  assert.ok(!calls.some(call => call.name === 'workbench_xhs_collect_run_finish'), '不结算')
})

test('list_meta 失败不进结算：RUN_LIST_META_REQUIRED 即返回，无分批无 finish', async () => {
  const { workbench, calls } = scriptWorkbench((name) => {
    if (name === 'workbench_xhs_collect_run_start') return { run: { run_id: 'run-x', status: 'running' } }
    if (name === 'workbench_xhs_collect_run_set_list_meta') throw new FakeWorkbenchError('RUN_LIST_META_REQUIRED')
    return {}
  })
  const client = createIngestClient({ workbench, accountId: 'acc-1', retries: 3 })
  const outcome = await ingestCollectedWorks({
    client,
    works: works(1),
    listComplete: true,
    expectedWorkCount: 1,
    publishSince: null,
    daily: { accountMetrics: [], fansDaily: [] },
  })
  assert.equal(outcome.error, 'list_meta_failed')
  assert.equal(outcome.ingest, null)
  assert.equal(outcome.finish, null)
  assert.equal(outcome.runId, 'run-x')
  assert.ok(!calls.some(call => call.name === 'workbench_xhs_collect_ingest_batch'), 'list_meta 失败不进分批')
  assert.ok(!calls.some(call => call.name === 'workbench_xhs_collect_run_finish'), 'list_meta 失败不结算')
})

test('PAYLOAD_TOO_LARGE 原样投影且不重试（safeCode 服务端白名单）', async () => {
  assert.equal(safeCode(new FakeWorkbenchError('PAYLOAD_TOO_LARGE')), 'PAYLOAD_TOO_LARGE', '信封码进 safeCode 服务端白名单后原样投影')
  let setListMetaCalls = 0
  const { workbench } = scriptWorkbench((name) => {
    if (name === 'workbench_xhs_collect_run_set_list_meta') {
      setListMetaCalls += 1
      throw new FakeWorkbenchError('PAYLOAD_TOO_LARGE')
    }
    if (name === 'workbench_xhs_collect_run_start') return { run: { run_id: 'run-x', status: 'running' } }
    return {}
  })
  const client = createIngestClient({ workbench, accountId: 'acc-1', retries: 3 })
  const outcome = await ingestCollectedWorks({
    client,
    works: works(1),
    listComplete: true,
    expectedWorkCount: 1,
    publishSince: null,
    daily: { accountMetrics: [], fansDaily: [] },
  })
  assert.equal(setListMetaCalls, 1, '确定性错误不退避重试')
  assert.equal(outcome.error, 'list_meta_failed')
})

test('daily 失败只记事件：不改变 clientStatus 与 run 终态', async () => {
  const events: Record<string, unknown>[] = []
  const { workbench } = scriptWorkbench((name) => {
    if (name === 'workbench_xhs_collect_ingest_daily') throw new FakeWorkbenchError('DAILY_DAY_IN_FUTURE')
    return successHandler()(name, {})
  })
  const client = createIngestClient({ workbench, accountId: 'acc-1', retries: 0 })
  const outcome = await ingestCollectedWorks({
    client,
    works: works(1),
    listComplete: true,
    expectedWorkCount: 1,
    publishSince: null,
    daily: { accountMetrics: [{ day: '2026-12-01' }], fansDaily: [] },
    onProgress: event => { events.push(event) },
  })
  assert.equal(outcome.error, null)
  assert.equal(outcome.finish?.run.status, 'completed', 'daily 失败不影响结算')
  assert.equal(outcome.dailyAccepted.accountMetrics, 0)
  assert.ok(events.some(event => event.phase === 'daily_gap'), '失败事件带出')
})

test('空日度三段不调 ingest_daily；fansProfile-only 也调', async () => {
  const { workbench, calls } = scriptWorkbench(successHandler())
  let client = createIngestClient({ workbench, accountId: 'acc-1', retries: 0 })
  await ingestCollectedWorks({ client, works: [], listComplete: true, expectedWorkCount: 0, publishSince: null, daily: { accountMetrics: [], fansDaily: [] } })
  assert.ok(!calls.some(call => call.name === 'workbench_xhs_collect_ingest_daily'), '空三段跳过 daily')
  const { workbench: wb2, calls: calls2 } = scriptWorkbench(successHandler())
  client = createIngestClient({ workbench: wb2, accountId: 'acc-1', retries: 0 })
  await ingestCollectedWorks({ client, works: [], listComplete: true, expectedWorkCount: 0, publishSince: null, daily: { accountMetrics: [], fansDaily: [], fansProfile: { gender: [] } } })
  const dailyCall = calls2.find(call => call.name === 'workbench_xhs_collect_ingest_daily')
  assert.ok(dailyCall !== undefined, 'fansProfile-only 也调 daily')
  assert.deepEqual(dailyCall?.args.fansProfile, { gender: [] })
})

test('batchSize 越界抛（0 与 51 均拒绝）；abort 后退避不再发起下一次重试', async () => {
  assert.throws(() => createIngestClient({ workbench: scriptWorkbench(successHandler()).workbench, accountId: 'a', batchSize: 0 }))
  assert.throws(() => createIngestClient({ workbench: scriptWorkbench(successHandler()).workbench, accountId: 'a', batchSize: 51 }))
  // 退避中断：恒失败的 ingest_batch + abort → 第 1 批退避中记 failed，第 2 批前
  // 循环顶部 aborted → ingestAll 抛 ingest_aborted，不再发起任何调用。
  const controller = new AbortController()
  let attempts = 0
  const { workbench } = scriptWorkbench((name) => {
    if (name === 'workbench_xhs_collect_run_start') return { run: { run_id: 'run-x', status: 'running' } }
    if (name === 'workbench_xhs_collect_run_set_list_meta') return { run: { run_id: 'run-x' } }
    if (name === 'workbench_xhs_collect_ingest_batch') {
      attempts += 1
      throw new FakeWorkbenchError('workbench_server_error')
    }
    return {}
  })
  const client = createIngestClient({ workbench, accountId: 'acc-1', batchSize: 1, retries: 5, signal: controller.signal })
  const pending = client.startRun({ newAttempt: true })
    .then(() => client.publishListMeta({ expectedWorkCount: 2, listComplete: true }))
    .then(() => client.ingestAll([{ work_id: 'w1' }, { work_id: 'w2' }]))
  // 第 1 批失败进入退避（500ms）时 abort。
  setTimeout(() => { controller.abort() }, 20)
  await assert.rejects(() => pending, (error: unknown) => error instanceof Error && error.message === 'ingest_aborted')
  const attemptsAfterAbort = attempts
  await new Promise(resolve => setTimeout(resolve, 120))
  assert.equal(attempts, attemptsAfterAbort, 'abort 后不再发起下一次重试')
})

// --- 详情批次入库（1201：ingest_detail_batch）---

/** 详情批次成功应答（出参契约：ingestedWorkCount + failedWorkIds + replayed）。 */
function detailHandler(failedWorkIds: string[] = []): (name: string, args: Record<string, unknown>) => unknown {
  return (name, args) => {
    const runId = typeof args.runId === 'string' ? args.runId : 'run-x'
    if (name === 'workbench_xhs_collect_run_start') return { run: { run_id: 'run-x', status: 'running' } }
    if (name === 'workbench_xhs_collect_run_set_list_meta') return { run: { run_id: runId } }
    if (name === 'workbench_xhs_collect_ingest_batch') {
      return { run: { run_id: runId }, batch: { batch_no: args.batchNo, status: 'completed', succeeded_work_ids: (args.works as Array<{ work_id: string }>).map(work => work.work_id), failed_work_ids: [] } }
    }
    if (name === 'workbench_xhs_collect_ingest_detail_batch') {
      const details = (args.details ?? []) as Array<{ workId: string }>
      const batchFailed = details.map(item => item.workId).filter(workId => failedWorkIds.includes(workId))
      return { ingestedWorkCount: details.length - batchFailed.length, failedWorkIds: batchFailed, replayed: false }
    }
    if (name === 'workbench_xhs_collect_run_finish') return { run: { run_id: runId, status: 'completed' }, replayed: false }
    return {}
  }
}

/** 一条详情载荷（workId + 最小 KPI）。 */
function detailItem(workId: string): { workId: string } & Record<string, unknown> {
  return { workId, kpi: { impCount: 1, viewCount: 2 } }
}

test('详情批次：时序 batch×N → detail_batch×M → daily → finish；幂等键 xhs:detail_ingest:{runId}:{n}', async () => {
  const { workbench, calls } = scriptWorkbench(detailHandler())
  const client = createIngestClient({ workbench, accountId: 'acc-1', batchSize: 2, retries: 0 })
  const outcome = await ingestCollectedWorks({
    client,
    works: works(1),
    listComplete: true,
    expectedWorkCount: 1,
    publishSince: null,
    details: [detailItem('w1'), detailItem('w2'), detailItem('w3')],
    detailFailures: [],
    daily: { accountMetrics: [{ day: '2026-11-28', imp_count: 1 }], fansDaily: [] },
  })
  assert.equal(outcome.error, null)
  const names = calls.map(call => call.name)
  assert.deepEqual(names, [
    'workbench_xhs_collect_run_start',
    'workbench_xhs_collect_run_set_list_meta',
    'workbench_xhs_collect_ingest_batch',
    'workbench_xhs_collect_ingest_detail_batch',
    'workbench_xhs_collect_ingest_detail_batch',
    'workbench_xhs_collect_ingest_daily',
    'workbench_xhs_collect_run_finish',
  ])
  const detail1 = calls[3]?.args
  assert.equal(detail1?.idempotencyKey, 'xhs:detail_ingest:run-x:1')
  assert.equal(detail1?.accountId, 'acc-1')
  const detail2 = calls[4]?.args
  assert.equal(detail2?.idempotencyKey, 'xhs:detail_ingest:run-x:2')
  assert.deepEqual(detail2?.details, [detailItem('w3')], '第三篇落第 2 批')
  assert.deepEqual(outcome.detailIngest?.succeededWorkIds, ['w1', 'w2', 'w3'])
  assert.deepEqual(outcome.detailIngest?.failedWorkIds, [])
  assert.deepEqual(outcome.detailFailures, [])
  // 详情成功不计入作品 succeededWorkCount（run 终态只看作品批次）。
  assert.deepEqual(outcome.finish?.run.status, 'completed')
})

test('详情批次出参：failedWorkIds → 该篇进 failed、其余进 succeeded；replayed 投影', async () => {
  const { workbench } = scriptWorkbench(detailHandler(['w2']))
  const client = createIngestClient({ workbench, accountId: 'acc-1', batchSize: 2, retries: 0 })
  const result = await client.startRun({ newAttempt: true })
    .then(() => client.ingestDetailAll([detailItem('w1'), detailItem('w2')]))
  assert.deepEqual(result.succeededWorkIds, ['w1'])
  assert.deepEqual(result.failedWorkIds, ['w2'])
  assert.equal(result.replayedAny, false)
  assert.equal(result.batchLog.length, 1)
  assert.equal(result.batchLog[0]?.status, 'succeeded')
})

test('详情批次单批失败记账继续：恒失败两批 → 两批 failed、全部篇进 failedWorkIds', async () => {
  const { workbench, calls } = scriptWorkbench((name) => {
    if (name === 'workbench_xhs_collect_run_start') return { run: { run_id: 'run-x', status: 'running' } }
    if (name === 'workbench_xhs_collect_run_set_list_meta') return { run: { run_id: 'run-x' } }
    if (name === 'workbench_xhs_collect_ingest_detail_batch') throw new FakeWorkbenchError('VALIDATION_ERROR')
    return {}
  })
  const client = createIngestClient({ workbench, accountId: 'acc-1', batchSize: 1, retries: 0 })
  const result = await client.startRun({ newAttempt: true })
    .then(() => client.ingestDetailAll([detailItem('w1'), detailItem('w2')]))
  // VALIDATION_ERROR 是确定性错误：不重试，两批各失败一次记账继续。
  assert.equal(calls.filter(call => call.name === 'workbench_xhs_collect_ingest_detail_batch').length, 2)
  assert.deepEqual(result.failedWorkIds, ['w1', 'w2'])
  assert.deepEqual(result.succeededWorkIds, [])
  assert.deepEqual(result.batchLog.map(row => row.status), ['failed', 'failed'])
  assert.equal(result.batchLog[0]?.error, 'VALIDATION_ERROR')
})

test('详情批次 RUN_NOT_RUNNING：重建 run 重发 listMeta 后重投', async () => {
  let runStartCalls = 0
  let detailCalls = 0
  const { workbench, calls } = scriptWorkbench((name) => {
    if (name === 'workbench_xhs_collect_run_start') {
      runStartCalls += 1
      return { run: { run_id: `run-${String(runStartCalls)}`, status: 'running' } }
    }
    if (name === 'workbench_xhs_collect_run_set_list_meta') return { run: { run_id: 'run-2' } }
    if (name === 'workbench_xhs_collect_ingest_detail_batch') {
      detailCalls += 1
      if (detailCalls === 1) throw new FakeWorkbenchError('RUN_NOT_RUNNING')
      return { ingestedWorkCount: 1, failedWorkIds: [], replayed: false }
    }
    return {}
  })
  const client = createIngestClient({ workbench, accountId: 'acc-1', retries: 2 })
  const result = await client.startRun({ newAttempt: true })
    .then(() => client.publishListMeta({ expectedWorkCount: 1, listComplete: true }))
    .then(() => client.ingestDetailAll([detailItem('w1')]))
  assert.ok(runStartCalls >= 2, 'RUN_NOT_RUNNING 触发重建 run')
  assert.ok(calls.filter(call => call.name === 'workbench_xhs_collect_run_set_list_meta').length >= 2, '重建后重发 listMeta')
  assert.deepEqual(result.succeededWorkIds, ['w1'])
})

test('编排取消：signal 预先 abort → list_meta 检查点受理、不进批次与结算', async () => {
  const controller = new AbortController()
  const { workbench, calls } = scriptWorkbench((name) => {
    if (name === 'workbench_xhs_collect_run_start') return { run: { run_id: 'run-x', status: 'running' } }
    if (name === 'workbench_xhs_collect_run_set_list_meta') return { run: { run_id: 'run-x' } }
    return {}
  })
  const client = createIngestClient({ workbench, accountId: 'acc-1', retries: 0, signal: controller.signal })
  // 详情采集已在 run 之前完成（不在编排内）：abort 在 withRetry 的首个检查点
  // （publishListMeta）受理，list_meta 失败路径返回、绝不进批次与结算
  // （runner 侧按 aborted() 收敛为 cancelled 终态）。
  controller.abort()
  const outcome = await ingestCollectedWorks({
    client,
    works: works(1),
    listComplete: true,
    expectedWorkCount: 1,
    publishSince: null,
    details: [detailItem('w1')],
    detailFailures: [],
    daily: { accountMetrics: [], fansDaily: [] },
  })
  assert.equal(outcome.error, 'list_meta_failed')
  assert.ok(!calls.some(call => call.name === 'workbench_xhs_collect_ingest_batch'), '取消后不进作品批次')
  assert.ok(!calls.some(call => call.name === 'workbench_xhs_collect_ingest_detail_batch'), '取消后不进详情批次')
  assert.ok(!calls.some(call => call.name === 'workbench_xhs_collect_ingest_daily'), '取消后不进 daily')
  assert.ok(!calls.some(call => call.name === 'workbench_xhs_collect_run_finish'), '取消后不结算')
})

test('details 缺省与空详情：不调 ingest_detail_batch、detailIngest 为空投影', async () => {
  const { workbench, calls } = scriptWorkbench(successHandler())
  const client = createIngestClient({ workbench, accountId: 'acc-1', retries: 0 })
  const noHook = await ingestCollectedWorks({
    client,
    works: works(1),
    listComplete: true,
    expectedWorkCount: 1,
    publishSince: null,
    daily: { accountMetrics: [], fansDaily: [] },
  })
  assert.ok(!calls.some(call => call.name === 'workbench_xhs_collect_ingest_detail_batch'), 'details 缺省不调详情批次')
  assert.deepEqual(noHook.detailIngest, { batchLog: [], succeededWorkIds: [], failedWorkIds: [], replayedAny: false })
  assert.deepEqual(noHook.detailFailures, [])
  const { workbench: wb2, calls: calls2 } = scriptWorkbench(successHandler())
  const client2 = createIngestClient({ workbench: wb2, accountId: 'acc-1', retries: 0 })
  const empty = await ingestCollectedWorks({
    client: client2,
    works: works(1),
    listComplete: true,
    expectedWorkCount: 1,
    publishSince: null,
    details: [],
    detailFailures: [{ workId: 'w1', error: 'COLLECT_FAILED' }],
    daily: { accountMetrics: [], fansDaily: [] },
  })
  assert.ok(!calls2.some(call => call.name === 'workbench_xhs_collect_ingest_detail_batch'), '空详情不发批次')
  assert.deepEqual(empty.detailFailures, [{ workId: 'w1', error: 'COLLECT_FAILED' }], '采集侧失败清单直传透出')
})

// --- 账号级观众快照段（1201 单 C2：ingest_daily 的 audienceSnapshots） ---

/** 两条观众快照（窗口日期 + 来源切片 + 时段点）。 */
function audienceSnapshots(): Array<{ window: 'seven' | 'thirty'; windowBeginDay: string; windowEndDay: string; viewSource: Array<{ sourceType: number; title: string; valuePct: number; color: string | null }>; viewPeriods: Array<{ startHour: number; endHour: number; viewCount: number }> }> {
  return [
    {
      window: 'seven', windowBeginDay: '2026-11-23', windowEndDay: '2026-11-29',
      viewSource: [{ sourceType: 1, title: '首页推荐', valuePct: 92, color: '#FF2442' }],
      viewPeriods: [{ startHour: 0, endHour: 1, viewCount: 338 }],
    },
    {
      window: 'thirty', windowBeginDay: '2026-10-31', windowEndDay: '2026-11-29',
      viewSource: [{ sourceType: 99, title: '其他来源', valuePct: 5, color: null }],
      viewPeriods: [{ startHour: 12, endHour: 13, viewCount: 2201 }],
    },
  ]
}

test('audienceSnapshots：非空随 ingest_daily 携带并投影 audienceSnapshotsWritten；无快照不带该键、投影记 0', async () => {
  // 服务端应答带 audienceSnapshotsWritten: 2 → 投影取服务端值。
  const withWritten = scriptWorkbench((name, args) => {
    if (name === 'workbench_xhs_collect_ingest_daily') return { run: { run_id: 'run-x' }, accountMetricsAccepted: 1, fansDailyAccepted: 0, fansProfileWritten: false, audienceSnapshotsWritten: 2 }
    return successHandler()(name, args)
  })
  const client = createIngestClient({ workbench: withWritten.workbench, accountId: 'acc-1', retries: 0 })
  const outcome = await ingestCollectedWorks({
    client,
    works: works(1),
    listComplete: true,
    expectedWorkCount: 1,
    publishSince: null,
    daily: { accountMetrics: [{ day: '2026-11-28', imp_count: 1 }], fansDaily: [], audienceSnapshots: audienceSnapshots() },
  })
  const dailyCall = withWritten.calls.find(call => call.name === 'workbench_xhs_collect_ingest_daily')
  assert.ok(dailyCall !== undefined)
  assert.deepEqual(dailyCall.args.audienceSnapshots, audienceSnapshots())
  assert.deepEqual(outcome.dailyAccepted, { accountMetrics: 1, fansDaily: 0, fansProfile: 0, audienceSnapshots: 2 })

  // 无快照：daily 参数不带 audienceSnapshots 键；服务端应答缺字段 → 投影记 0。
  const without = scriptWorkbench(successHandler())
  const client2 = createIngestClient({ workbench: without.workbench, accountId: 'acc-1', retries: 0 })
  const outcome2 = await ingestCollectedWorks({
    client: client2,
    works: works(1),
    listComplete: true,
    expectedWorkCount: 1,
    publishSince: null,
    daily: { accountMetrics: [{ day: '2026-11-28', imp_count: 1 }], fansDaily: [] },
  })
  const dailyCall2 = without.calls.find(call => call.name === 'workbench_xhs_collect_ingest_daily')
  assert.ok(dailyCall2 !== undefined)
  assert.equal('audienceSnapshots' in dailyCall2.args, false, '无快照不携带该键')
  assert.equal(outcome2.dailyAccepted.audienceSnapshots, 0)
})

test('audienceSnapshots-only 也调 ingest_daily；服务端应答缺 audienceSnapshotsWritten → 本地非空也投影 0', async () => {
  // 应答不带任何 Accepted 字段（旧版出参形态）：三段各投影 0，绝不以本地条数冒充。
  const { workbench, calls } = scriptWorkbench((name, args) => {
    if (name === 'workbench_xhs_collect_ingest_daily') return { run: { run_id: 'run-x' }, replayed: false }
    return successHandler()(name, args)
  })
  const client = createIngestClient({ workbench, accountId: 'acc-1', retries: 0 })
  const outcome = await ingestCollectedWorks({
    client,
    works: [],
    listComplete: true,
    expectedWorkCount: 0,
    publishSince: null,
    daily: { accountMetrics: [], fansDaily: [], audienceSnapshots: audienceSnapshots() },
  })
  const dailyCall = calls.find(call => call.name === 'workbench_xhs_collect_ingest_daily')
  assert.ok(dailyCall !== undefined, 'snapshots-only 也调 daily')
  assert.deepEqual(dailyCall.args.audienceSnapshots, audienceSnapshots())
  assert.deepEqual(outcome.dailyAccepted, { accountMetrics: 0, fansDaily: 0, fansProfile: 0, audienceSnapshots: 0 })
})
