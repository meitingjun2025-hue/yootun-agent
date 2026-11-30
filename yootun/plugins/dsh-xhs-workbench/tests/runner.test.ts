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
import { CollectError, SessionExpiredError, type CollectedAccountData } from '../src/collector.ts'
import type { IngestWorkbench } from '../src/ingest.ts'
import { WORK_PUBLISH_SINCE_ISO } from '../src/parse.ts'
import { checkCollectionReadiness, collectOutcomeStatus, finishExpiredSession, projectResult, runCollect, type RunnerDeps } from '../src/runner.ts'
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
    ...data,
  })
}

/** 组装 runner deps（chromeFactory 走假 context；launch 与签名等待由 fakes 支撑）。 */
function runnerDeps(root: string, workbench: IngestWorkbench, options: {
  probeFn?: RunnerDeps['probeFn']
  collectFn?: RunnerDeps['collectFn']
} = {}): RunnerDeps {
  return {
    callTool: async (tool, args, signal) => workbench.callTool(tool, args, signal),
    root,
    locks: createProfileLocks(),
    chromeFactory: createFakeChrome().factory,
    probeFn: options.probeFn ?? okProbe,
    collectFn: options.collectFn ?? collectOf(),
    logger: { warn: () => undefined },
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
