/**
 * 单账号采集编排测试（node --test；假 probe/collector/workbench，实施单附录
 * B T15）：session_required 不建 run、探测 expired 不建远端 run、成功路径
 * runs.json 终态 completed 与 publishSince 字面量、采集期 SESSION_EXPIRED 走
 * 过期收尾（finish(failed) 结算）、CAPTCHA_DETECTED 落 failed；ok 恢复上报的
 * 三重防御（身份门槛 skip / 远端已 ok 对齐不重报 / 远端 seq floor 上报）。
 * 运行：`node --test tests/runner.test.ts`。
 */
import assert from 'node:assert/strict'
import { mkdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createProfileLocks } from '@yootun/dsh-workbench-host-kit'
import { CollectError, SessionExpiredError, type CollectedAccountData, type WorkDetailsCollection } from '../src/collector.ts'
import type { IngestWorkbench } from '../src/ingest.ts'
import { WORK_PUBLISH_SINCE_ISO } from '../src/parse.ts'
import { checkCollectionReadiness, collectOutcomeStatus, finishExpiredSession, progressFromEvent, projectResult, runCollect, type RunnerDeps } from '../src/runner.ts'
import { readRuns } from '../src/runs.ts'
import { getAccount, writeAccounts } from '../src/state.ts'
import { createFakeChrome, FakeWorkbenchError } from './fakes.ts'

async function tempRoot(): Promise<string> {
  const root = join(tmpdir(), `xhs-runner-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
  await mkdir(join(root, 'storage-state'), { recursive: true })
  return root
}

/** 带 storage_state 备份文件的状态根（readiness 通过）。 */
async function readyRoot(): Promise<string> {
  const root = await tempRoot()
  await writeFile(join(root, 'storage-state', 'acc-1.json'), '{"cookies":[]}\n', { mode: 0o600 })
  return root
}

async function writeFile(path: string, content: string, options?: { mode?: number }): Promise<void> {
  const { writeFile: fsWrite } = await import('node:fs/promises')
  await fsWrite(path, content, options)
}

/** 假 workbench：按工具名应答 + 记录调用。 */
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

/** 标准入库成功应答。 */
function successIngest(name: string, args: Record<string, unknown>): unknown {
  const runId = typeof args.runId === 'string' ? args.runId : 'run-x'
  switch (name) {
    case 'workbench_xhs_collect_run_start':
      return { run: { run_id: 'run-x', status: 'running' } }
    case 'workbench_xhs_collect_run_set_list_meta':
      return { run: { run_id: runId } }
    case 'workbench_xhs_collect_ingest_batch':
      return { run: { run_id: runId }, batch: { batch_no: args.batchNo, status: 'completed', succeeded_work_ids: (args.works as Array<{ work_id: string }>).map(work => work.work_id), failed_work_ids: [] } }
    case 'workbench_xhs_collect_ingest_daily':
      return { run: { run_id: runId }, accountMetricsAccepted: 1, fansDailyAccepted: 1, fansProfileWritten: true }
    case 'workbench_xhs_collect_run_finish':
      return { run: { run_id: runId, status: 'completed' }, settlement: { not_in_list_marked: 0, fan_count: null } }
    default:
      return {}
  }
}

/** ok 探测接缝。 */
const okProbe: NonNullable<RunnerDeps['probeFn']> = async () => ({ status: 'ok', reason: null, profile: { accountId: 'acc-1', nickname: '昵称甲', avatar: null } })

/** 固定成果采集接缝。 */
function collectOf(data: Partial<CollectedAccountData> = {}): NonNullable<RunnerDeps['collectFn']> {
  return async () => ({
    works: [{ work_id: 'w1', title: '一', publish_time: '2026-06-15T00:00:00.000Z' }],
    total: 1, pagesDone: 1, truncated: false, outOfRangeCount: 0, missingPublishTimeCount: 0,
    accountMetrics: [{ day: '2026-11-28', imp_count: 1 }],
    fansDaily: [{ day: '2026-11-28', fans_count: 72 }],
    fansSummary: { fanCount: 72, rise: 17, loss: 2 },
    fansProfile: { gender: [{ title: '男性', value: 18, color: null }], age: null, city: null, interest: null },
    audienceSnapshots: [],
    ...data,
  })
}

/** 组装 runner deps（chromeFactory 走假 context；launch 与签名等待由 fakes 支撑）。 */
function runnerDeps(root: string, workbench: IngestWorkbench, options: {
  probeFn?: RunnerDeps['probeFn']
  collectFn?: RunnerDeps['collectFn']
  /** 逐篇详情采集接缝（缺省空成果：详情阶段零请求零等待，按用例显式注入）。 */
  collectDetailsFn?: RunnerDeps['collectDetailsFn']
  /** 传入即收集 logger.warn 文案（断言诊断日志用）。 */
  warns?: string[]
} = {}): RunnerDeps {
  return {
    callTool: async (tool, args, signal) => workbench.callTool(tool, args, signal),
    root,
    locks: createProfileLocks(),
    chromeFactory: createFakeChrome().factory,
    probeFn: options.probeFn ?? okProbe,
    collectFn: options.collectFn ?? collectOf(),
    // 详情阶段缺省空成果（1201）：无详情可采 → 无 ingest_detail_batch 调用。
    collectDetailsFn: options.collectDetailsFn ?? (async () => ({ details: [], failures: [], stopReason: null })),
    logger: { warn: (message: string) => { options.warns?.push(message) } },
  }
}

test('checkCollectionReadiness：storage_state 缺失 → session_required（不建 run）', async () => {
  const root = await tempRoot()
  try {
    assert.deepEqual(await checkCollectionReadiness({ accountId: 'acc-none', root }), { ready: false, reason: 'session_required' })
    await writeFile(join(root, 'storage-state', 'acc-1.json'), '{"cookies":[]}\n', { mode: 0o600 })
    assert.deepEqual(await checkCollectionReadiness({ accountId: 'acc-1', root }), { ready: true, reason: null })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('列表阶段未分类错误：collect_failed 投影兜底码，Host 日志带底层错误信息', async () => {
  const root = await readyRoot()
  const { workbench, calls } = scriptWorkbench(successIngest)
  const warns: string[] = []
  try {
    const result = await runCollect(runnerDeps(root, workbench, {
      warns,
      collectFn: async () => { throw new Error('Navigation timeout of 30000ms exceeded') },
    }), { accountId: 'acc-1', root })
    assert.equal(result.status, 'collect_failed')
    // 未分类错误（浏览器层超时）收敛为域兜底码；runs.json 与页面只有稳定码。
    assert.equal(result.reason, 'xhs_operation_request_failed')
    const runs = await readRuns(root)
    assert.equal(Object.values(runs)[0]?.error, 'xhs_operation_request_failed')
    assert.ok(!calls.some(call => call.name.startsWith('workbench_xhs_collect_run_start')), '不建远端 run')
    // 底层错误信息只进 Host 日志。
    const warn = warns.find(message => message.startsWith('xhs collect acc-1: '))
    assert.equal(warn, 'xhs collect acc-1: xhs_operation_request_failed (Navigation timeout of 30000ms exceeded)')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('探测 expired：上报 expired、runs.json 落 failed、不建远端 run', async () => {
  const root = await readyRoot()
  const { workbench, calls } = scriptWorkbench(successIngest)
  try {
    const result = await runCollect(runnerDeps(root, workbench, {
      probeFn: async () => ({ status: 'expired', reason: 'login_page_detected', profile: null }),
    }), { accountId: 'acc-1', root })
    assert.equal(result.status, 'collect_failed')
    assert.equal(result.reason, 'session_expired')
    assert.equal(result.remoteSync, 'ok')
    const remoteCalls = calls.filter(call => call.name.startsWith('workbench_xhs_collect_run_start'))
    assert.equal(remoteCalls.length, 0, '探测失败不建远端 run')
    assert.ok(calls.some(call => call.name === 'workbench_xhs_session_status_report'), 'expired 结论已上报')
    const runs = await readRuns(root)
    const record = Object.values(runs)[0]
    assert.equal(record?.status, 'failed')
    assert.equal(record?.error, 'session_expired')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('成功路径：runs.json 终态 completed、publishSince 字面量、远端参数含 publishSince、快照 v2 落盘', async () => {
  const root = await readyRoot()
  await writeAccounts({ version: 1, accounts: { 'acc-1': { accountId: 'acc-1', nickname: '昵称甲', fanCount: 72 } } }, root)
  const { workbench, calls } = scriptWorkbench(successIngest)
  try {
    const result = await runCollect(runnerDeps(root, workbench), { accountId: 'acc-1', root })
    assert.equal(result.status, 'ready')
    assert.equal(result.runId, 'run-x')
    assert.equal(result.runStatus, 'completed')
    assert.equal(result.publishSince, WORK_PUBLISH_SINCE_ISO)
    assert.equal(result.listComplete, true)
    assert.equal(result.expectedWorkCount, 1)
    assert.equal(result.dailyAccepted?.accountMetrics, 1)
    assert.equal(collectOutcomeStatus(result), 'completed')
    const meta = calls.find(call => call.name === 'workbench_xhs_collect_run_set_list_meta')
    assert.equal(meta?.args.publishSince, WORK_PUBLISH_SINCE_ISO)
    const save = calls.find(call => call.name === 'workbench_xhs_account_save')
    assert.equal(save?.args.accountId, 'acc-1')
    assert.equal(save?.args.nickname, '昵称甲', '本地资料随 account_save 自愈')
    assert.equal(save?.args.fanCount, 72)
    const runs = await readRuns(root)
    const record = Object.values(runs)[0]
    assert.equal(record?.status, 'completed')
    assert.equal(record?.publishSince, WORK_PUBLISH_SINCE_ISO)
    assert.equal(record?.runId, 'run-x')
    const dataDir = join(root, 'data', 'acc-1')
    const entries = await (await import('node:fs/promises')).readdir(dataDir)
    assert.equal(entries.filter(name => name.startsWith('data-')).length, 1, '快照 v2 落盘')
    const snapshot = JSON.parse(await readFile(join(dataDir, entries[0] ?? ''), 'utf8')) as { schemaVersion: number; works: unknown[]; fansProfile: unknown }
    assert.equal(snapshot.schemaVersion, 2)
    assert.equal(snapshot.works.length, 1)
    assert.ok(snapshot.fansProfile !== null)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('采集期 SESSION_EXPIRED：部分成果走过期收尾（finish failed 结算），runs.json 落 failed', async () => {
  const root = await readyRoot()
  const { workbench, calls } = scriptWorkbench(successIngest)
  try {
    const result = await runCollect(runnerDeps(root, workbench, { collectFn: async () => {
      throw new SessionExpiredError({
        works: [{ work_id: 'w-partial', publish_time: '2026-06-15T00:00:00.000Z' }],
        total: null, pagesDone: 1, outOfRangeCount: 0, missingPublishTimeCount: 0,
      })
    } }), { accountId: 'acc-1', root })
    assert.equal(result.status, 'session_expired')
    assert.equal(result.runId, 'run-x', '部分成果建远端 run')
    assert.equal(result.runStatus, 'completed', '服务端按 clientStatus=failed 结算（fake 应答 completed）')
    assert.equal(result.listComplete, false, '过期收尾绝不声明完整')
    const finish = calls.find(call => call.name === 'workbench_xhs_collect_run_finish')
    assert.equal(finish?.args.clientStatus, 'failed')
    const meta = calls.find(call => call.name === 'workbench_xhs_collect_run_set_list_meta')
    assert.equal(meta?.args.listComplete, false)
    const runs = await readRuns(root)
    const record = Object.values(runs)[0]
    assert.equal(record?.status, 'failed')
    assert.equal(record?.error, 'session_invalid')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('CAPTCHA_DETECTED：run 落 failed 且无远端 run_start（不绕过）', async () => {
  const root = await readyRoot()
  const { workbench, calls } = scriptWorkbench(successIngest)
  try {
    const result = await runCollect(runnerDeps(root, workbench, {
      collectFn: async () => { throw new CollectError('CAPTCHA_DETECTED', 'captcha detected') },
    }), { accountId: 'acc-1', root })
    assert.equal(result.status, 'collect_failed')
    assert.equal(result.reason, 'CAPTCHA_DETECTED')
    assert.equal(collectOutcomeStatus(result), 'failed')
    assert.ok(!calls.some(call => call.name === 'workbench_xhs_collect_run_start'), '验证码出现不建 run')
    const runs = await readRuns(root)
    const record = Object.values(runs)[0]
    assert.equal(record?.status, 'failed')
    assert.equal(record?.error, 'CAPTCHA_DETECTED')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('finishExpiredSession：无部分成果不建 run（只上报 expired）', async () => {
  const root = await readyRoot()
  const { workbench, calls } = scriptWorkbench(successIngest)
  try {
    const result = await finishExpiredSession(runnerDeps(root, workbench), 'acc-1', {
      partial: { works: [], total: null, pagesDone: 0, outOfRangeCount: 0, missingPublishTimeCount: 0 },
    })
    assert.equal(result.status, 'session_expired')
    assert.equal(result.runId, null, '无作品不建 run')
    assert.ok(!calls.some(call => call.name === 'workbench_xhs_collect_run_start'))
    assert.ok(calls.some(call => call.name === 'workbench_xhs_session_status_report'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('身份门槛：探测 profile.accountId 不一致 → ok 上报全程跳过（session_status_report 零调用）', async () => {
  const root = await readyRoot()
  const { workbench, calls } = scriptWorkbench(successIngest)
  try {
    const result = await runCollect(runnerDeps(root, workbench, {
      probeFn: async () => ({ status: 'ok', reason: null, profile: { accountId: 'acc-other', nickname: '别的号', avatar: null } }),
    }), { accountId: 'acc-1', root })
    assert.equal(result.status, 'ready', '身份不匹配只跳过上报，不阻断采集')
    assert.equal(result.remoteSync, 'skipped')
    assert.ok(!calls.some(call => call.name === 'workbench_xhs_session_status_report'), '绝不放行串号上报')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('远端已 ok：本地 seq 对齐远端下限、不消耗新序号、不再上报', async () => {
  const root = await readyRoot()
  await writeAccounts({ version: 1, accounts: { 'acc-1': { accountId: 'acc-1', sessionSeq: 3, sessionStatus: 'expired' } } }, root)
  const { workbench, calls } = scriptWorkbench((name, args) => {
    if (name === 'workbench_xhs_account_list') {
      return { accounts: [{ account_id: 'acc-1', session_seq: 5, session_status: 'ok' }] }
    }
    return successIngest(name, args)
  })
  try {
    const result = await runCollect(runnerDeps(root, workbench), { accountId: 'acc-1', root })
    assert.equal(result.status, 'ready')
    assert.ok(!calls.some(call => call.name === 'workbench_xhs_session_status_report'), '远端已 ok 不再消耗新序号上报')
    const record = await getAccount('acc-1', root)
    assert.equal(record?.sessionSeq, 5, '本地 seq 对齐远端下限（3 → 5）')
    assert.equal(result.remoteSync, 'skipped')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('远端 seq 高于本地：以远端为 floor 取新序号上报（多设备 stale 防御）', async () => {
  const root = await readyRoot()
  await writeAccounts({ version: 1, accounts: { 'acc-1': { accountId: 'acc-1', sessionSeq: 3, sessionStatus: 'expired' } } }, root)
  const { workbench, calls } = scriptWorkbench((name, args) => {
    if (name === 'workbench_xhs_account_list') {
      return { accounts: [{ account_id: 'acc-1', session_seq: 9, session_status: 'expired' }] }
    }
    return successIngest(name, args)
  })
  try {
    const result = await runCollect(runnerDeps(root, workbench), { accountId: 'acc-1', root })
    assert.equal(result.status, 'ready')
    const reports = calls.filter(call => call.name === 'workbench_xhs_session_status_report')
    assert.ok(reports.length >= 1, '远端非 ok → 恢复上报发生')
    assert.equal(reports[0]?.args.sessionSeq, 10, 'floor = max(本地 3, 远端 9) 后 +1')
    const record = await getAccount('acc-1', root)
    assert.ok((record?.sessionSeq ?? 0) >= 10, '本地 seq 已推进到 floor 之后')
    assert.equal(result.remoteSync, 'ok')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('projectResult：白名单投影（无 snapshotPath；本地路径不进响应）', () => {
  const projected = projectResult({
    status: 'ready', runId: 'run-x', runStatus: 'completed', listComplete: true,
    expectedWorkCount: 1, publishSince: WORK_PUBLISH_SINCE_ISO, succeededWorkCount: 1,
    failedWorkCount: 0, snapshotPath: '/home/user/.dofe/secret',
  })
  assert.equal((projected as Record<string, unknown>).runId, 'run-x')
  assert.equal((projected as Record<string, unknown>).remoteSync, null)
  assert.ok(!JSON.stringify(projected).includes('/home/user'), '本地路径不进投影')
})

// --- 详情阶段（1201：进度、批次入库、单篇失败不改终态、取消）---

/** 详情批次成功应答（挂进 successIngest 的脚本）。 */
function withDetailIngest(failedWorkIds: string[] = []): (name: string, args: Record<string, unknown>) => unknown {
  return (name, args) => {
    if (name === 'workbench_xhs_collect_ingest_detail_batch') {
      const details = (args.details ?? []) as Array<{ workId: string }>
      const batchFailed = details.map(item => item.workId).filter(workId => failedWorkIds.includes(workId))
      return { ingestedWorkCount: details.length - batchFailed.length, failedWorkIds: batchFailed, replayed: false }
    }
    return successIngest(name, args)
  }
}

/** 固定详情采集接缝（details + failures + stopReason；推进与真实现同形状的逐篇进度）。 */
function detailsOf(collection: Partial<WorkDetailsCollection> = {}): NonNullable<RunnerDeps['collectDetailsFn']> {
  return async (_page, _noteIds, options) => {
    const rows: WorkDetailsCollection = {
      details: [{
        workId: 'w1',
        kpi: { impCount: 10, viewCount: 5, interactionCount: 3 },
        fans: {},
        viewDaily: [{ day: '2026-11-01', viewCount: 2 }],
        audience: { viewSource: [], gender: null, age: null, city: null, interest: null, sourceUpdatedAt: null },
      }],
      failures: [],
      stopReason: null,
      ...collection,
    }
    for (const detail of rows.details) {
      options.onProgress?.({ workId: detail.workId, done: rows.details.indexOf(detail) + 1, total: rows.details.length + rows.failures.length })
    }
    return rows
  }
}

test('详情阶段在 run 之前：run_start → meta → ingest_batch → ingest_detail_batch → daily → finish；进度与 result 投影', async () => {
  const root = await readyRoot()
  const { workbench, calls } = scriptWorkbench(withDetailIngest())
  const events: Record<string, unknown>[] = []
  try {
    const result = await runCollect(runnerDeps(root, workbench, { collectDetailsFn: detailsOf() }), {
      accountId: 'acc-1',
      root,
      onProgress: event => { events.push(event) },
    })
    assert.equal(result.status, 'ready')
    assert.equal(result.runStatus, 'completed', '单篇详情成功不改 run 终态')
    // 时序（1201 缺陷修复）：详情采集在 run_start 之前，run 内背靠背入库——
    // run_start → set_list_meta → ingest_batch → ingest_detail_batch → daily → finish。
    // （successIngest 对 account_list 应答 {}：ok 上报按远端缺失 skip，不产生
    // session_status_report 调用。）
    const names = calls.map(call => call.name)
    assert.deepEqual(names, [
      'workbench_xhs_account_list',
      'workbench_xhs_account_save',
      'workbench_xhs_collect_run_start',
      'workbench_xhs_collect_run_set_list_meta',
      'workbench_xhs_collect_ingest_batch',
      'workbench_xhs_collect_ingest_detail_batch',
      'workbench_xhs_collect_ingest_daily',
      'workbench_xhs_collect_run_finish',
      'workbench_xhs_account_list',
    ])
    const detailCall = calls.find(call => call.name === 'workbench_xhs_collect_ingest_detail_batch')
    assert.equal(detailCall?.args.runId, 'run-x')
    assert.deepEqual((detailCall?.args.details as Array<{ workId: string }>)[0]?.workId, 'w1')
    assert.deepEqual(detailCall?.args.idempotencyKey, 'xhs:detail_ingest:run-x:1')
    // 进度事件：detail 总量与逐篇推进（runs.json 的 progress 投影同形状）。
    assert.deepEqual(progressFromEvent({ phase: 'detail_done', detailDone: 1, detailTotal: 1 }), { phase: 'detail_done', detailDone: 1, detailTotal: 1 })
    assert.ok(events.some(event => event.phase === 'detail'), '详情阶段起始事件带 detailTotal')
    assert.ok(events.some(event => event.phase === 'detail_done' && event.detailDone === 1), '逐篇完成事件')
    // result 投影：详情成功清单独立于作品清单；详情完整跑完 detailStopReason 为 null。
    assert.deepEqual(result.ingest?.detailSucceededWorkIds, ['w1'])
    assert.deepEqual(result.ingest?.detailFailedWorkIds, [])
    assert.deepEqual(result.ingest?.succeededWorkIds, ['w1'], '作品清单不受详情影响')
    assert.equal(result.detailStopReason, null)
    const projected = projectResult(result)
    assert.equal(projected.detailStopReason, null)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('详情单篇失败不改 run 终态：采集侧失败与批次失败并集进 detailFailedWorkIds', async () => {
  const root = await readyRoot()
  const { workbench } = scriptWorkbench(withDetailIngest(['w1']))
  try {
    const result = await runCollect(runnerDeps(root, workbench, {
      collectDetailsFn: detailsOf({ failures: [{ workId: 'w2', error: 'COLLECT_FAILED' }] }),
    }), { accountId: 'acc-1', root })
    assert.equal(result.status, 'ready')
    assert.equal(result.runStatus, 'completed', '单篇失败不改变 run 终态（作品数据已完整）')
    assert.deepEqual(result.ingest?.detailSucceededWorkIds, [])
    // 采集侧 w2（去重保序在前）∪ 批次侧 w1。
    assert.deepEqual(result.ingest?.detailFailedWorkIds, ['w2', 'w1'])
    assert.equal(result.detailStopReason, null, '单篇失败不置 stopReason')
    const runs = await readRuns(root)
    assert.equal(Object.values(runs)[0]?.status, 'completed')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('详情阶段取消：run 之前中止 → 不建远端 run、无任何入库调用、本地 run cancelled', async () => {
  const root = await readyRoot()
  const controller = new AbortController()
  const { workbench, calls } = scriptWorkbench(withDetailIngest())
  try {
    const result = await runCollect(runnerDeps(root, workbench, {
      // 模拟 collectWorkDetailsOn 的篇间取消检查点：abort 受理后抛既有取消错误。
      collectDetailsFn: async () => {
        controller.abort()
        throw new CollectError('COLLECT_FAILED', 'collect_aborted')
      },
    }), { accountId: 'acc-1', root, signal: controller.signal })
    assert.equal(result.status, 'collect_failed')
    assert.equal(result.reason, 'collect_cancelled')
    // 取消在详情阶段（run 之前）：远端 run 与入库链路零调用（服务端不再留下
    // 等租约过期的 running run）。
    const runCalls = calls.filter(call => call.name.startsWith('workbench_xhs_collect_run_start') || call.name === 'workbench_xhs_collect_ingest_batch' || call.name === 'workbench_xhs_collect_ingest_detail_batch')
    assert.deepEqual(runCalls, [], '取消后不建 run、不入库')
    const runs = await readRuns(root)
    assert.equal(Object.values(runs)[0]?.status, 'cancelled')
    assert.equal(Object.values(runs)[0]?.error, 'collect_cancelled')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('详情阶段 CAPTCHA 停止：作品 + 已采详情照常入库、剩余记缺口、不做 ok 上报、detailStopReason 投影', async () => {
  const root = await readyRoot()
  const { workbench, calls } = scriptWorkbench(withDetailIngest())
  const warns: string[] = []
  try {
    const result = await runCollect(runnerDeps(root, workbench, {
      warns,
      collectDetailsFn: detailsOf({
        details: [],
        failures: [
          { workId: 'w1', error: 'CAPTCHA_DETECTED' },
        ],
        stopReason: 'CAPTCHA_DETECTED',
        stopMessage: 'simulated underlying failure',
      }),
    }), { accountId: 'acc-1', root })
    // 停止原因进 Host 诊断日志（稳定码 + 底层错误信息），页面与 runs.json 只有稳定码。
    const stopWarn = warns.find(message => message.startsWith('xhs detail phase stopped'))
    assert.ok(stopWarn?.includes('CAPTCHA_DETECTED') && stopWarn.includes('simulated underlying failure'))
    assert.equal(result.status, 'ready')
    assert.equal(result.runStatus, 'completed', '详情停止不改 run 终态（作品列表完整）')
    assert.equal(result.detailStopReason, 'CAPTCHA_DETECTED')
    assert.deepEqual(result.ingest?.detailFailedWorkIds, ['w1'])
    // 照常入库结算：run_start → … → run_finish 全链发生。
    const names = calls.map(call => call.name)
    assert.ok(names.includes('workbench_xhs_collect_run_start'), '照常建 run')
    assert.ok(names.includes('workbench_xhs_collect_run_finish'), '照常结算 finish')
    // 出过验证码的会话绝不上报 ok：探测后的 ok 上报按远端缺失 skip（无调用），
    // 详情停止后同样不产生 session_status_report 调用。
    const reports = calls.filter(call => call.name === 'workbench_xhs_session_status_report')
    assert.equal(reports.length, 0, '详情停止后不做 ok 恢复上报')
    assert.equal(result.remoteSync, 'skipped')
    // 投影可见（collect.status 的 result 字段同形状）。
    const projected = projectResult(result)
    assert.equal(projected.detailStopReason, 'CAPTCHA_DETECTED')
    // runs.json 终态带 detailStopReason。
    const runs = await readRuns(root)
    assert.equal(Object.values(runs)[0]?.detailStopReason, 'CAPTCHA_DETECTED')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('详情阶段 SESSION_EXPIRED 停止：照常入库 + 失效标记上报 expired + 不做 ok 上报', async () => {
  const root = await readyRoot()
  const { workbench, calls } = scriptWorkbench(withDetailIngest())
  try {
    const result = await runCollect(runnerDeps(root, workbench, {
      collectDetailsFn: detailsOf({
        details: [],
        failures: [{ workId: 'w1', error: 'SESSION_EXPIRED' }],
        stopReason: 'SESSION_EXPIRED',
      }),
    }), { accountId: 'acc-1', root })
    assert.equal(result.status, 'ready')
    assert.equal(result.detailStopReason, 'SESSION_EXPIRED')
    assert.equal(result.runStatus, 'completed')
    assert.equal(result.remoteSync, 'skipped', '不把失效会话上报为 ok')
    // 会话失效既有收尾：入库后补 expired 上报（唯一一次 session_status_report）。
    const reports = calls.filter(call => call.name === 'workbench_xhs_session_status_report')
    assert.equal(reports.length, 1, 'expired 上报恰好一次（探测后 ok 上报按远端缺失 skip）')
    assert.equal(reports[0]?.args.sessionStatus, 'expired')
    const names = calls.map(call => call.name)
    const expiredAt = names.indexOf('workbench_xhs_session_status_report')
    const finishAt = names.indexOf('workbench_xhs_collect_run_finish')
    assert.ok(finishAt >= 0 && expiredAt > finishAt, 'expired 上报在入库结算之后')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// --- 账号级观众快照（1201 单 C2：daily 载荷、快照留档、result 投影计数） ---

/** 一条 seven 窗口观众快照（与 parse 契约同形）。 */
const audienceSnapshotSeven = {
  window: 'seven' as const,
  windowBeginDay: '2026-11-23',
  windowEndDay: '2026-11-29',
  viewSource: [{ sourceType: 1, title: '首页推荐', valuePct: 92, color: '#FF2442' }],
  viewPeriods: [{ startHour: 0, endHour: 1, viewCount: 338 }],
}

test('audienceSnapshots：采集成果随 ingest_daily 投递、快照 v2 留档、dailyAccepted 取服务端 audienceSnapshotsWritten', async () => {
  const root = await readyRoot()
  const { workbench, calls } = scriptWorkbench((name, args) => {
    if (name === 'workbench_xhs_collect_ingest_daily') {
      return { run: { run_id: 'run-x' }, accountMetricsAccepted: 1, fansDailyAccepted: 1, fansProfileWritten: true, audienceSnapshotsWritten: 1 }
    }
    return successIngest(name, args)
  })
  try {
    const result = await runCollect(runnerDeps(root, workbench, {
      collectFn: collectOf({ audienceSnapshots: [audienceSnapshotSeven] }),
    }), { accountId: 'acc-1', root })
    assert.equal(result.status, 'ready')
    const daily = calls.find(call => call.name === 'workbench_xhs_collect_ingest_daily')
    assert.ok(daily !== undefined)
    assert.deepEqual(daily.args.audienceSnapshots, [audienceSnapshotSeven])
    assert.equal(result.dailyAccepted?.audienceSnapshots, 1, '取服务端 audienceSnapshotsWritten')
    // 快照 v2 留档（非空才落键）。
    const dataDir = join(root, 'data', 'acc-1')
    const entries = await (await import('node:fs/promises')).readdir(dataDir)
    const snapshot = JSON.parse(await readFile(join(dataDir, entries[0] ?? ''), 'utf8')) as { audienceSnapshots?: unknown }
    assert.deepEqual(snapshot.audienceSnapshots, [audienceSnapshotSeven])
    // collect.status 的 result 投影透传计数。
    const projected = projectResult(result) as { dailyAccepted?: { audienceSnapshots?: number } }
    assert.equal(projected.dailyAccepted?.audienceSnapshots, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('audienceSnapshots：采集成果为空 → daily 不带该键、快照省键、投影缺省 0', async () => {
  const root = await readyRoot()
  const { workbench, calls } = scriptWorkbench(successIngest)
  try {
    const result = await runCollect(runnerDeps(root, workbench, {
      collectFn: collectOf({ audienceSnapshots: [] }),
    }), { accountId: 'acc-1', root })
    assert.equal(result.status, 'ready')
    const daily = calls.find(call => call.name === 'workbench_xhs_collect_ingest_daily')
    assert.ok(daily !== undefined)
    assert.equal('audienceSnapshots' in daily.args, false, '空快照不携带该键')
    const dataDir = join(root, 'data', 'acc-1')
    const entries = await (await import('node:fs/promises')).readdir(dataDir)
    const snapshot = JSON.parse(await readFile(join(dataDir, entries[0] ?? ''), 'utf8')) as { audienceSnapshots?: unknown }
    assert.equal('audienceSnapshots' in snapshot, false, '快照空数组省键')
    // projectResult 缺省投影补零（collect.status 在早退路径也形状完整）。
    const projected = projectResult({ status: 'ready' }) as { dailyAccepted?: Record<string, number> }
    assert.deepEqual(projected.dailyAccepted, { accountMetrics: 0, fansDaily: 0, fansProfile: 0, audienceSnapshots: 0 })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
