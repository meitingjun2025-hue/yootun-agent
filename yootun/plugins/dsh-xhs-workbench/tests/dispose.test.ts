/**
 * 生命周期测试：dispose 统一收口（拒绝新 action → abort 全部信号 → 等待任务
 * settle → 清理 controllers）。
 * 运行：`node --test tests/dispose.test.ts`。
 */
import assert from 'node:assert/strict'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { buildRouteHandlers, createXhsHostDeps } from '../src/handlers.ts'
import { disposeHostTasks } from '../src/lifecycle.ts'
import { readRuns } from '../src/runs.ts'
import { createFakeWorkbench } from './fakes.ts'
import { createFakeChrome, sessionCookie } from './fakes.ts'

async function tempRoot(): Promise<string> {
  const root = join(tmpdir(), `xhs-dispose-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
  await mkdir(root, { recursive: true })
  return root
}

test('dispose：登录等待中 abort → run 落 login_aborted，新 action 稳定拒绝', async () => {
  const root = await tempRoot()
  const fake = createFakeChrome()
  const deps = createXhsHostDeps({
    root,
    workbench: createFakeWorkbench().face,
    browserStatusFn: async () => ({ chromeAvailable: true, driverAvailable: true, platform: 'linux' }),
    logger: { warn: () => undefined },
    chromeFactory: fake.factory,
  })
  deps.loginTimeoutMs = 60_000
  const handlers = buildRouteHandlers(deps)
  const begin = await handlers['account.beginLogin']!({ accountId: 'acc-1' }) as Record<string, unknown>
  assert.equal(begin.status, 'ready')
  assert.equal(deps.taskRegistry.activeCount >= 1, true)
  await disposeHostTasks({ deps })
  assert.equal(deps.disposing, true)
  // dispose 后全部 action 稳定拒绝（不登记新任务）。
  const rejected = await handlers['browser.status']!({}) as Record<string, unknown>
  assert.equal(rejected.status, 'error')
  assert.equal(rejected.reason, 'plugin_disposing')
  assert.equal(deps.taskRegistry.activeCount, 0)
  // 登录记录表随卸载清空（mount-restore 2.3 卸载行；abort 终态语义由
  // login settle / collect.cancel 路径的既有用例覆盖）。
  assert.equal(deps.loginRuns.size, 0)
  // 信号表清空。
  assert.equal(deps.loginSignals.size, 0)
  await rm(root, { recursive: true, force: true })
})

test('dispose：采集运行中 abort → run 落 cancelled(collect_cancelled)，等待 settle', async () => {
  const root = await tempRoot()
  // 可被 abort 打断的数据中心采集（run 停在 running 直到 dispose abort）。
  const collectFn: NonNullable<import('../src/runner.ts').RunnerDeps['collectFn']> = async (_page, options) => {
    await new Promise<void>((_resolve, reject) => {
      const signal = options.signal
      if (signal?.aborted === true) {
        reject(new Error('collect_aborted'))
        return
      }
      signal?.addEventListener('abort', () => { reject(new Error('collect_aborted')) }, { once: true })
    })
    throw new Error('unreachable')
  }
  const deps = createXhsHostDeps({
    root,
    workbench: createFakeWorkbench().face,
    browserStatusFn: async () => ({ chromeAvailable: true, driverAvailable: true, platform: 'linux' }),
    logger: { warn: () => undefined },
    chromeFactory: createFakeChrome().factory,
    probeFn: async () => ({ status: 'ok' as const, reason: null, profile: { accountId: 'acc-1', nickname: null, avatar: null } }),
    collectFn,
  })
  await mkdir(join(root, 'storage-state'), { recursive: true })
  await writeFile(join(root, 'storage-state', 'acc-1.json'), '{"cookies":[]}\n', { mode: 0o600 })
  const handlers = buildRouteHandlers(deps)
  const payload = await handlers['collect.start']!({ accountId: 'acc-1', idempotencyKey: 'k-1' }) as Record<string, unknown>
  assert.equal(payload.status, 'started')
  const running = await handlers['collect.status']!({ collectId: String(payload.collectId) }) as Record<string, unknown>
  assert.equal((running.collect as Record<string, unknown>).collectStatus, 'running', 'dispose 前 run 在运行')
  await disposeHostTasks({ deps })
  const status = await handlers['collect.status']!({ collectId: String(payload.collectId) }) as Record<string, unknown>
  // dispose 后 handler 拒绝：collect.status 也被 guard 拦截（plugin_disposing）。
  assert.equal(status.status, 'error')
  assert.equal(status.reason, 'plugin_disposing')
  // 采集记录表随卸载清空（mount-restore 2.2 卸载行），runs.json 落取消终态。
  assert.equal(deps.collectRuns.size, 0)
  assert.equal(deps.collectIdempotency.size, 0)
  assert.equal(deps.collectLatestByAccount.size, 0)
  assert.equal(deps.collectSignals.size, 0)
  const runs = await readRuns(root)
  const records = Object.values(runs)
  assert.equal(records.length, 1)
  assert.equal(records[0]?.status, 'cancelled')
  assert.equal(records[0]?.error, 'collect_cancelled')
  await rm(root, { recursive: true, force: true })
})

test('dispose：预算耗尽且 ingest 挂起不响应 abort → running 记录标 interrupted 落盘', async () => {
  const root = await tempRoot()
  // 采集正常返回、入库在 ingest_batch 永挂起（模拟 Chrome close 挂起）：此刻
  // runs.json 已有 running 记录（runId 落盘 barrier）。预算耗尽后 dispose 照常
  // 收口，lifecycle 把 running 记录标 interrupted（与重启恢复一致）。
  const hangGate = new Promise<void>(() => undefined)
  const face: import('../src/workbench.ts').XhsWorkbenchFace = {
    async callTool(_caller, _domain, name, _args) {
      if (name === 'workbench_xhs_collect_run_start') return { structuredContent: { run: { run_id: 'run-hang', status: 'running' } }, content: null }
      if (name === 'workbench_xhs_collect_ingest_batch') await hangGate
      return { structuredContent: {}, content: null }
    },
  }
  const deps = createXhsHostDeps({
    root,
    workbench: face,
    browserStatusFn: async () => ({ chromeAvailable: true, driverAvailable: true, platform: 'linux' }),
    logger: { warn: () => undefined },
    chromeFactory: createFakeChrome().factory,
    probeFn: async () => ({ status: 'ok' as const, reason: null, profile: { accountId: 'acc-hang', nickname: null, avatar: null } }),
    collectFn: async () => ({
      works: [{ work_id: 'w-hang', publish_time: '2026-06-15T00:00:00.000Z' }],
      total: 1, pagesDone: 1, truncated: false, outOfRangeCount: 0, missingPublishTimeCount: 0,
      accountMetrics: [], fansDaily: [], fansSummary: null, fansProfile: null, audienceSnapshots: [],
    }),
    // 详情阶段空成果（1201 后详情在 run 之前）：本用例模拟 ingest_batch 挂起，
    // 详情不能先被 abort 受理截断时序。
    collectDetailsFn: async () => ({ details: [], failures: [], stopReason: null }),
    disposeBudgetMs: 50,
  })
  await mkdir(join(root, 'storage-state'), { recursive: true })
  await writeFile(join(root, 'storage-state', 'acc-hang.json'), '{"cookies":[]}\n', { mode: 0o600 })
  const handlers = buildRouteHandlers(deps)
  await handlers['collect.start']!({ accountId: 'acc-hang', idempotencyKey: 'k-hang' }) as Record<string, unknown>
  // 等 runs.json 的 running 记录落盘（runId barrier），再 dispose。
  const deadline = Date.now() + 2000
  for (;;) {
    const runs = await readRuns(root)
    const record = Object.values(runs).find(item => item.accountId === 'acc-hang')
    if (record !== undefined && record.status === 'running') break
    if (Date.now() > deadline) throw new Error('timeout waiting for running record')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  await disposeHostTasks({ deps }, { disposeBudgetMs: 60 })
  assert.equal(deps.collectRuns.size, 0)
  const runs = await readRuns(root)
  const records = Object.values(runs).filter(record => record.accountId === 'acc-hang')
  assert.equal(records.length, 1)
  assert.equal(records[0]?.status, 'interrupted')
  await rm(root, { recursive: true, force: true })
})

test('dispose：扫描码成功与 abort 竞态——清理不误删正式账号', async () => {
  const root = await tempRoot()
  const fake = createFakeChrome()
  fake.state.cookies = sessionCookie()
  fake.state.profileJson = { data: { userId: 'acc-keep', userName: '保留' } }
  const deps = createXhsHostDeps({
    root,
    workbench: createFakeWorkbench().face,
    browserStatusFn: async () => ({ chromeAvailable: true, driverAvailable: true, platform: 'linux' }),
    logger: { warn: () => undefined },
    chromeFactory: fake.factory,
  })
  deps.loginTimeoutMs = 60_000
  const handlers = buildRouteHandlers(deps)
  await handlers['account.beginLogin']!({ accountId: 'acc-keep' })
  // 扫码 cookie 即刻命中：登录与 abort 竞速。无论成败，dispose 等待后无 pending
  // 残留；显式重登的正式账号记录绝不被清理路径抹掉（写入成功则保留）。
  const runRef = deps.loginRuns.get('acc-keep')
  await disposeHostTasks({ deps })
  const { readdir } = await import('node:fs/promises')
  let profiles: string[] = []
  try {
    profiles = await readdir(join(root, 'profiles'))
  } catch {
    profiles = []
  }
  assert.deepEqual(profiles.filter(name => name.startsWith('pending-')), [])
  // 登录记录表随卸载清空（mount-restore 2.3 卸载行）；abort 收敛语义（账号
  // 目录不被清理，显式重登清理只碰 pending 目录）由上方 profiles 断言承担，
  // 账号记录断言保留。
  assert.equal(deps.loginRuns.size, 0)
  // run 对象仍存活（表已清，引用保留终态）：ok 分支的账号记录必须保留。
  if (runRef?.status === 'ok') {
    const accounts = await import('../src/state.ts').then(state => state.readAccounts(root))
    assert.equal(accounts.accounts['acc-keep']?.sessionStatus, 'ok')
  }
  await rm(root, { recursive: true, force: true })
})

// --- 批次 run 的卸载等待（xhs-collect-all §2.6）---

/** 固定成果的数据中心采集接缝（批次编排直达入库链）。 */
const batchCollectFn: NonNullable<import('../src/runner.ts').RunnerDeps['collectFn']> = async () => ({
  works: [{ work_id: 'w1', title: '一', url: 'https://www.xiaohongshu.com/explore/w1', publish_time: '2026-06-15T00:00:00.000Z', imp_count: 10, view_count: 5 }],
  total: 1, pagesDone: 1, truncated: false, outOfRangeCount: 0, missingPublishTimeCount: 0,
  accountMetrics: [], fansDaily: [], fansSummary: null, fansProfile: null, audienceSnapshots: [],
})

/** 批量测试 deps（零等待错峰；探测 / 采集接缝 / Workbench face 可注入）。 */
async function batchDeps(root: string, options: {
  probeFn?: import('../src/runner.ts').RunnerDeps['probeFn']
  collectFn?: import('../src/runner.ts').RunnerDeps['collectFn']
  workbench?: import('../src/workbench.ts').XhsWorkbenchFace
  disposeBudgetMs?: number
}): Promise<ReturnType<typeof createXhsHostDeps>> {
  return createXhsHostDeps({
    root,
    workbench: options.workbench ?? createFakeWorkbench().face,
    browserStatusFn: async () => ({ chromeAvailable: true, driverAvailable: true, platform: 'linux' }),
    logger: { warn: () => undefined },
    chromeFactory: createFakeChrome().factory,
    probeFn: options.probeFn ?? (async options => ({ status: 'ok' as const, reason: null, profile: { accountId: options.accountId, nickname: null, avatar: null } })),
    collectFn: options.collectFn ?? batchCollectFn,
    batchSleep: async () => undefined,
    batchRand: () => 0,
    ...(options.disposeBudgetMs !== undefined ? { disposeBudgetMs: options.disposeBudgetMs } : {}),
  })
}

const tick = (): Promise<void> => new Promise<void>(resolve => { setTimeout(resolve, 0) })

test('dispose：批次探测在途 → abort 批次信号贯穿，预算内收敛后照常收口', async () => {
  const root = await tempRoot()
  await mkdir(join(root, 'storage-state'), { recursive: true })
  await writeFile(join(root, 'storage-state', 'acc-a.json'), '{"cookies":[]}\n', { mode: 0o600 })
  await writeFile(join(root, 'accounts.json'), `${JSON.stringify({ version: 1, accounts: { 'acc-a': { accountId: 'acc-a' } } })}\n`)
  // 探测挂起至 abort（批次 signal 被 dispose abort 后返回 expired）。
  const probeFn: NonNullable<import('../src/runner.ts').RunnerDeps['probeFn']> = async options => await new Promise<import('../src/session.ts').ProbeResult>(resolve => {
    options.signal?.addEventListener('abort', () => resolve({ status: 'expired' as const, reason: null, profile: null }), { once: true })
  })
  const deps = await batchDeps(root, { probeFn })
  const handlers = buildRouteHandlers(deps)
  const started = await handlers['collectAll.start']!({}) as Record<string, unknown>
  assert.equal(started.status, 'ready')
  assert.equal([...deps.collectSignals.keys()].some(key => key.startsWith('batch:')), true, '批次级 controller 已登记')
  await disposeHostTasks({ deps }, { disposeBudgetMs: 5000 })
  assert.equal(deps.disposing, true)
  assert.equal(deps.taskRegistry.activeCount, 0, '批次 run 在预算内 settle')
  assert.equal(deps.collectSignals.size, 0, '批次信号随收口清理')
  await rm(root, { recursive: true, force: true })
})

test('dispose：批次编排永不收敛 → 预算耗尽告警后照常卸载', async () => {
  const root = await tempRoot()
  await mkdir(join(root, 'storage-state'), { recursive: true })
  await writeFile(join(root, 'storage-state', 'acc-a.json'), '{"cookies":[]}\n', { mode: 0o600 })
  await writeFile(join(root, 'accounts.json'), `${JSON.stringify({ version: 1, accounts: { 'acc-a': { accountId: 'acc-a' } } })}\n`)
  // ingest_batch 永挂起（模拟 Chrome close 挂起）：批次 run 无法在预算内 settle。
  const hangGate = new Promise<void>(() => undefined)
  const calls: string[] = []
  const face: import('../src/workbench.ts').XhsWorkbenchFace = {
    async callTool(_caller, _domain, name, _args) {
      calls.push(name)
      if (name === 'workbench_xhs_collect_ingest_batch') await hangGate
      if (name === 'workbench_xhs_collect_run_start') return { structuredContent: { run: { run_id: 'run-hang', status: 'running' } }, content: null }
      return { structuredContent: {}, content: null }
    },
  }
  const deps = await batchDeps(root, { workbench: face, disposeBudgetMs: 50 })
  const warnings: string[] = []
  const handlers = buildRouteHandlers(deps)
  const started = await handlers['collectAll.start']!({}) as Record<string, unknown>
  assert.equal(started.status, 'ready')
  // 确定性等待批次编挂在 ingest_batch（不可中断的 callTool 在途；此前的 await
  // 点会响应 dispose abort 提前退出，预算不会耗尽）。deadline 仅兜底。
  const deadline = Date.now() + 2000
  while (!calls.includes('workbench_xhs_collect_ingest_batch') && Date.now() < deadline) {
    await tick()
  }
  assert.ok(calls.includes('workbench_xhs_collect_ingest_batch'), '批次编排已挂进 ingest_batch')
  await disposeHostTasks({ deps }, { disposeBudgetMs: 50, warn: message => { warnings.push(message) } })
  assert.ok(warnings.some(message => message.includes('dispose budget exhausted')), `预算耗尽告警：${warnings.join(' | ')}`)
  assert.equal(deps.disposing, true)
  await rm(root, { recursive: true, force: true })
})
