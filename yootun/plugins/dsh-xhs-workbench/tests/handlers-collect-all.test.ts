/**
 * 批量采集 Host action 测试（node --test；假 Chrome/Workbench/probe/collect +
 * 注入零等待，不依赖真实时钟）：collectAll.start 成功批次 / 批次运行中重复
 * start / 单账号运行中启动批次 / 候选空批、collectAll.status 空投影、
 * collectAll.cancel 幂等、互斥矩阵 2.5 逐行、collect.running 的 batchRunning、
 * dispose 对批次 run 的等待（预算内收敛与预算耗尽告警）。
 * 运行：`node --test tests/handlers-collect-all.test.ts`。
 */
import assert from 'node:assert/strict'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { buildRouteHandlers, createXhsHostDeps, type XhsHostDeps } from '../src/handlers.ts'
import type { RunnerDeps } from '../src/runner.ts'
import { writeAccounts } from '../src/state.ts'
import type { XhsWorkbenchFace } from '../src/workbench.ts'
import { createFakeChrome } from './fakes.ts'

async function tempRoot(): Promise<string> {
  const root = join(tmpdir(), `xhs-batch-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
  await mkdir(root, { recursive: true })
  return root
}

/** 两个可采账号落盘（accounts.json + storage_state 备份文件）。 */
async function seedAccounts(root: string, accountIds: string[] = ['acc-a', 'acc-b']): Promise<void> {
  const accounts: Record<string, { accountId: string }> = {}
  for (const accountId of accountIds) accounts[accountId] = { accountId }
  await writeAccounts({ version: 1, accounts }, root)
  await mkdir(join(root, 'storage-state'), { recursive: true })
  for (const accountId of accountIds) {
    await writeFile(join(root, 'storage-state', `${accountId}.json`), '{"cookies":[]}\n', { mode: 0o600 })
  }
}

/** 按名应答的 Workbench fake：采集入库链全链可应答，其余工具按 {} 应答。 */
function namedIngestFace(): XhsWorkbenchFace {
  return {
    async callTool(_caller, _domain, name, args) {
      const record = args as Record<string, unknown>
      const runId = typeof record.runId === 'string' ? record.runId : 'run-x'
      switch (name) {
        case 'workbench_xhs_collect_run_start':
          return { structuredContent: { run: { run_id: runId, status: 'running' } }, content: null }
        case 'workbench_xhs_collect_run_set_list_meta':
          return { structuredContent: { run: { run_id: runId } }, content: null }
        case 'workbench_xhs_collect_ingest_batch':
          return {
            structuredContent: {
              run: { run_id: runId },
              batch: { batch_no: record.batchNo, status: 'completed', succeeded_work_ids: ['w1'], failed_work_ids: [] },
              replayed: false,
            },
            content: null,
          }
        case 'workbench_xhs_collect_ingest_daily':
          return { structuredContent: { run: { run_id: runId }, accountMetricsAccepted: 0, fansDailyAccepted: 0, fansProfileWritten: false }, content: null }
        case 'workbench_xhs_collect_run_finish':
          return { structuredContent: { run: { run_id: runId, status: 'completed' }, settlement: { not_in_list_marked: 0, fan_count: null } }, content: null }
        default:
          return { structuredContent: {}, content: null }
      }
    },
  }
}

/** 固定成果的数据中心采集接缝。 */
const fixedCollectFn: NonNullable<RunnerDeps['collectFn']> = async () => ({
  works: [{ work_id: 'w1', title: '一', url: 'https://www.xiaohongshu.com/explore/w1', publish_time: '2026-06-15T00:00:00.000Z', imp_count: 10, view_count: 5 }],
  total: 1,
  pagesDone: 1,
  truncated: false,
  outOfRangeCount: 0,
  missingPublishTimeCount: 0,
  accountMetrics: [],
  fansDaily: [],
  fansSummary: null,
  fansProfile: null,
  audienceSnapshots: [],
})

/** 探测接缝（profile.accountId 与请求账号一致，ok 上报身份门槛通过）。 */
function okProbeFn(): NonNullable<RunnerDeps['probeFn']> {
  return async options => ({ status: 'ok' as const, reason: null, profile: { accountId: options.accountId, nickname: null, avatar: null } })
}

/** 挂起式探测接缝：首个调用挂起进 gate（后续调用直接 ok），放行后批次继续推进。 */
function gatedProbeFn(gates: Array<() => void>): NonNullable<RunnerDeps['probeFn']> {
  let held = false
  return async options => {
    if (!held) {
      held = true
      await new Promise<void>(resolve => { gates.push(resolve) })
    }
    return { status: 'ok' as const, reason: null, profile: { accountId: options.accountId, nickname: null, avatar: null } }
  }
}

/** 放行挂起的探测（首个 gate 一次；后续探测直接返回）。 */
async function releaseGates(gates: Array<() => void>): Promise<void> {
  for (const resolve of gates.splice(0)) resolve()
  await tick()
}

/** 排空微任务链（探测/采集 promise 链推进）。 */
const tick = (): Promise<void> => new Promise<void>(resolve => { setTimeout(resolve, 0) })

/** 组装批量测试 deps（零等待错峰；探测/采集接缝可注入）。 */
async function batchDeps(root: string, options: {
  probeFn?: RunnerDeps['probeFn']
  collectFn?: RunnerDeps['collectFn']
} = {}): Promise<XhsHostDeps> {
  return createXhsHostDeps({
    root,
    workbench: namedIngestFace(),
    browserStatusFn: async () => ({ chromeAvailable: true, driverAvailable: true, platform: 'linux' }),
    logger: { warn: () => undefined },
    chromeFactory: createFakeChrome().factory,
    probeFn: options.probeFn ?? okProbeFn(),
    collectFn: options.collectFn ?? fixedCollectFn,
    // 详情阶段空成果（1201）：批量条目无详情请求与等待。
    collectDetailsFn: async () => ({ details: [], failures: [], stopReason: null }),
    batchSleep: async () => undefined,
    batchRand: () => 0,
  })
}

/** 收敛批次（等批次 run 与全部登记任务 settle）。 */
async function drain(deps: XhsHostDeps): Promise<void> {
  await deps.taskRegistry.awaitSettled()
}

test('collectAll.start：批次启动 → status running → 收敛 completed（全条目 completed）', async () => {
  const root = await tempRoot()
  await seedAccounts(root)
  const deps = await batchDeps(root)
  const handlers = buildRouteHandlers(deps)
  const started = await handlers['collectAll.start']!({}) as Record<string, unknown>
  assert.equal(started.status, 'ready')
  const batch = started.batch as Record<string, unknown>
  assert.equal(batch.status, 'running')
  assert.equal(batch.phase, 'probing')
  assert.equal(batch.total, 2)
  assert.equal(batch.batchId !== null, true)
  // 批次运行中 Host 已登记批次信号（dispose abort 面）。
  assert.equal([...deps.collectSignals.keys()].some(key => key.startsWith('batch:')), true)
  await drain(deps)
  const status = await handlers['collectAll.status']!({}) as Record<string, unknown>
  assert.equal(status.status, 'ready')
  const done = status.batch as Record<string, unknown>
  assert.equal(done.status, 'completed')
  assert.equal(done.phase, null)
  assert.equal(done.completedCount, 2)
  assert.equal(done.probedCount, 2)
  assert.equal(done.runnableTotal, 2)
  assert.equal((done.runningAccountIds as string[]).length, 0)
  const items = done.items as Array<Record<string, unknown>>
  assert.deepEqual(items.map(item => item.status).sort(), ['completed', 'completed'])
  // 批次信号随批次收敛清理。
  assert.equal([...deps.collectSignals.keys()].some(key => key.startsWith('batch:')), false)
  // 幂等登记表：批量路径与单账号共用同一张表（每账号一条批量键）。
  assert.equal(deps.collectIdempotency.size, 2)
  for (const key of deps.collectIdempotency.keys()) {
    assert.ok(key.startsWith('xhs:collect:batch-'), `批量幂等键 ${key}`)
    assert.ok(key.length <= 128)
  }
  await rm(root, { recursive: true, force: true })
})

test('collectAll.start：批次运行中重复 start → collect_busy（批次在途不重复启动）', async () => {
  const root = await tempRoot()
  await seedAccounts(root)
  const gates: Array<() => void> = []
  const deps = await batchDeps(root, { probeFn: gatedProbeFn(gates) })
  const handlers = buildRouteHandlers(deps)
  const started = await handlers['collectAll.start']!({}) as Record<string, unknown>
  assert.equal(started.status, 'ready')
  assert.equal(deps.batch.hasRunning(), true, '首个探测挂起期间批次保持运行')
  const again = await handlers['collectAll.start']!({}) as Record<string, unknown>
  assert.equal(again.status, 'error')
  assert.equal(again.reason, 'collect_busy')
  // 放行全部探测并收敛。
  await releaseGates(gates)
  await drain(deps)
  assert.equal(deps.batch.hasRunning(), false)
  await rm(root, { recursive: true, force: true })
})

test('collectAll.start：单账号采集运行中启动批次 → collect_busy', async () => {
  const root = await tempRoot()
  await seedAccounts(root, ['acc-a'])
  // 挂起式数据采集：单账号 run 保持 running，abort 时以拒绝收敛（取消终态）。
  const collectFn: NonNullable<RunnerDeps['collectFn']> = async (_page, options) => await new Promise((_resolve, reject) => {
    options.signal?.addEventListener('abort', () => reject(new Error('collect_aborted')), { once: true })
  })
  const deps = await batchDeps(root, { collectFn })
  const handlers = buildRouteHandlers(deps)
  const single = await handlers['collect.start']!({ accountId: 'acc-a', idempotencyKey: 'k-single' }) as Record<string, unknown>
  assert.equal(single.status, 'started')
  const batch = await handlers['collectAll.start']!({}) as Record<string, unknown>
  assert.equal(batch.status, 'error')
  assert.equal(batch.reason, 'collect_busy')
  // 清理：取消单账号采集并收敛。
  await handlers['collect.cancel']!({ collectId: String(single.collectId) })
  await drain(deps)
  await rm(root, { recursive: true, force: true })
})

test('collectAll.start：候选全部缺 storage_state → no_eligible_account + skipped 清单（批次不启动）', async () => {
  const root = await tempRoot()
  await seedAccounts(root)
  // 删除备份文件：全部账号确定不可采。
  for (const accountId of ['acc-a', 'acc-b']) {
    await rm(join(root, 'storage-state', `${accountId}.json`), { force: true })
  }
  const deps = await batchDeps(root)
  const handlers = buildRouteHandlers(deps)
  const started = await handlers['collectAll.start']!({}) as Record<string, unknown>
  assert.equal(started.status, 'error')
  assert.equal(started.reason, 'no_eligible_account')
  const skipped = started.skipped as Array<Record<string, unknown>>
  assert.deepEqual(skipped.map(item => ({ accountId: item.accountId, status: item.status, reason: item.reason })), [
    { accountId: 'acc-a', status: 'skipped', reason: 'storage_state_missing' },
    { accountId: 'acc-b', status: 'skipped', reason: 'storage_state_missing' },
  ])
  // 批次未创建：collectAll.status 返回空投影。
  const status = await handlers['collectAll.status']!({}) as Record<string, unknown>
  assert.equal(status.status, 'ready')
  const batch = status.batch as Record<string, unknown>
  assert.equal(batch.status, null)
  assert.equal(batch.batchId, null)
  assert.equal(batch.total, 0)
  await rm(root, { recursive: true, force: true })
})

test('collectAll.status / collectAll.cancel：无批次记录时空投影与幂等空操作', async () => {
  const root = await tempRoot()
  const deps = await batchDeps(root)
  const handlers = buildRouteHandlers(deps)
  const status = await handlers['collectAll.status']!({}) as Record<string, unknown>
  assert.equal(status.status, 'ready')
  const batch = status.batch as Record<string, unknown>
  assert.equal(batch.status, null)
  assert.equal(batch.batchId, null)
  assert.equal(batch.total, 0)
  assert.equal(Array.isArray(batch.items) ? batch.items.length : 0, 0)
  const cancelled = await handlers['collectAll.cancel']!({}) as Record<string, unknown>
  assert.equal(cancelled.status, 'ready')
  assert.equal((cancelled.batch as Record<string, unknown>).status, null)
  await rm(root, { recursive: true, force: true })
})

test('互斥矩阵：批次运行中单账号/登录/探测/删除拒绝，只读与取消不受限', async () => {
  const root = await tempRoot()
  await seedAccounts(root)
  const gates: Array<() => void> = []
  const deps = await batchDeps(root, { probeFn: gatedProbeFn(gates) })
  const handlers = buildRouteHandlers(deps)
  const started = await handlers['collectAll.start']!({}) as Record<string, unknown>
  assert.equal(started.status, 'ready')
  // 拒绝行（Host 层 collect_busy，不依赖页面置灰）。
  const collectStart = await handlers['collect.start']!({ accountId: 'acc-a', idempotencyKey: 'k-1' }) as Record<string, unknown>
  assert.deepEqual([collectStart.status, collectStart.reason], ['error', 'collect_busy'])
  const beginLogin = await handlers['account.beginLogin']!({ accountId: 'acc-a' }) as Record<string, unknown>
  assert.deepEqual([beginLogin.status, beginLogin.reason], ['error', 'collect_busy'])
  const probe = await handlers['account.probe']!({ accountId: 'acc-a' }) as Record<string, unknown>
  assert.deepEqual([probe.status, probe.reason], ['error', 'collect_busy'])
  const removeLocal = await handlers['account.removeLocal']!({ accountId: 'acc-a' }) as Record<string, unknown>
  assert.deepEqual([removeLocal.status, removeLocal.reason], ['error', 'collect_busy'])
  // 不受限行。
  const loginStatus = await handlers['account.loginStatus']!({ accountId: 'acc-a' }) as Record<string, unknown>
  assert.equal(loginStatus.status, 'ready')
  const collectStatus = await handlers['collect.status']!({ accountId: 'acc-a' }) as Record<string, unknown>
  assert.equal(collectStatus.status, 'ready')
  const collectCancel = await handlers['collect.cancel']!({ collectId: 'col-none' }) as Record<string, unknown>
  assert.deepEqual([collectCancel.status, collectCancel.reason], ['error', 'collect_id_required'])
  const batchStatus = await handlers['collectAll.status']!({}) as Record<string, unknown>
  assert.equal((batchStatus.batch as Record<string, unknown>).status, 'running')
  const running = await handlers['collect.running']!({}) as Record<string, unknown>
  assert.equal(running.batchRunning, true)
  const works = await handlers['works.list']!({ accountId: 'acc-a' }) as Record<string, unknown>
  assert.equal(works.status, 'ready')
  // 放行探测 → 批次进入采集阶段（确定性等待条目 running；deadline 仅兜底）。
  await releaseGates(gates)
  const deadline = Date.now() + 2000
  while (![...deps.collectRuns.values()].some(run => run.status === 'running') && Date.now() < deadline) {
    await tick()
  }
  // 批次内 running 条目的 collect.cancel：逐个取消拒绝（整批取消走 collectAll.cancel）。
  const runningCollectId = [...deps.collectRuns.entries()].find(([, run]) => run.status === 'running')?.[0]
  assert.ok(runningCollectId !== undefined, '批次条目已进入采集')
  const batchRunCancel = await handlers['collect.cancel']!({ collectId: runningCollectId }) as Record<string, unknown>
  assert.deepEqual([batchRunCancel.status, batchRunCancel.reason], ['error', 'collect_busy'], '批量 run 不可逐个取消')
  // collectAll.cancel：批次级取消（运行中条目走既有取消终态，未开始条目 failed）。
  const cancel = await handlers['collectAll.cancel']!({}) as Record<string, unknown>
  assert.equal(cancel.status, 'ready')
  await drain(deps)
  const final = await handlers['collectAll.status']!({}) as Record<string, unknown>
  const batch = final.batch as Record<string, unknown>
  assert.equal(batch.status, 'failed')
  assert.equal(batch.error, 'collect_cancelled')
  // 取消后入口恢复：collect.start 不再被批次互斥拒绝（PROFILE_BUSY 或 started）。
  const recovered = await handlers['collect.start']!({ accountId: 'acc-a', idempotencyKey: 'k-2' }) as Record<string, unknown>
  assert.notEqual(recovered.reason, 'collect_busy')
  await handlers['collect.cancel']!({ collectId: String(recovered.collectId ?? '') })
  await drain(deps)
  const runningAfter = await handlers['collect.running']!({}) as Record<string, unknown>
  assert.equal(runningAfter.batchRunning, false)
  await rm(root, { recursive: true, force: true })
})
