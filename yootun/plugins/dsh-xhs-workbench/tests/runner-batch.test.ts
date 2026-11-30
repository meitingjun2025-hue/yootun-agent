/**
 * 批量采集控制器测试（node --test；假 collect/probe + 注入 rand/sleep，不依赖
 * 真实时钟）：全局单飞与互斥、候选空批、串行探测三态、并发度与错峰/取号间隔
 * 接缝、条目与批次三态结算、批内熔断、取消链路、崩溃兜底、批量幂等键长度上界。
 * 运行：`node --test tests/runner-batch.test.ts`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  BATCH_STAGGER_BASE_MS, BATCH_STAGGER_SPREAD_MS, BATCH_TAKE_GAP_MS,
  batchCollectIdempotencyKey, createBatchCollectController, type BatchStatus, type CollectResult, type ProbedSession,
} from '../src/runner.ts'

/** 控制器 collect.start 端口的入参形状（fake 记录用）。 */
interface FakeCollectStartInput {
  accountId: string
  idempotencyKey: string
  signal?: AbortSignal | undefined
  probed?: ProbedSession | undefined
}

/** 可手动 settle 的单账号采集假件：start 记录入参，wait 等测试按账号放行结果。 */
function fakeCollect(): {
  collect: {
    start(input: FakeCollectStartInput): { started: boolean; run: unknown | null; reason?: string }
    wait(accountId: string): Promise<CollectResult | null>
    hasRunning(): boolean
  }
  starts: Array<{ accountId: string; idempotencyKey: string }>
  settle(accountId: string, result: CollectResult | null): void
  failNextWait(code: string): void
  setHasRunning(running: boolean): void
} {
  const starts: Array<{ accountId: string; idempotencyKey: string }> = []
  const waits = new Map<string, (result: CollectResult | null) => void>()
  let hasRunning = false
  let waitFailure: string | null = null
  return {
    collect: {
      start: input => {
        starts.push({ accountId: input.accountId, idempotencyKey: input.idempotencyKey })
        return { started: true, run: { accountId: input.accountId } }
      },
      wait: accountId => new Promise<CollectResult | null>((resolve, reject) => {
        waits.set(accountId, resolve)
        const failure = waitFailure
        if (failure !== null) {
          waitFailure = null
          reject(new Error(failure))
        }
      }),
      hasRunning: () => hasRunning,
    },
    starts,
    settle: (accountId, result) => { waits.get(accountId)?.(result) },
    failNextWait: code => { waitFailure = code },
    setHasRunning: running => { hasRunning = running },
  }
}

/** 探测结论表假件（ok 结果附带可复用暂存；记录在途数供串行断言）。 */
function fakeProbe(outcomes: Record<string, { sessionStatus: string; reason?: string }>): {
  probe(accountId: string, signal?: AbortSignal): Promise<{ sessionStatus: string; reason: string | null; probe?: ProbedSession }>
  inFlight(): number
  maxInFlight(): number
} {
  let current = 0
  let peak = 0
  return {
    async probe(accountId, signal) {
      current += 1
      peak = Math.max(peak, current)
      await Promise.resolve()
      current -= 1
      void signal
      const outcome = outcomes[accountId] ?? { sessionStatus: 'ok' }
      return outcome.sessionStatus === 'ok'
        ? { sessionStatus: 'ok', reason: null, probe: { status: 'ok', profile: { accountId, nickname: null, avatar: null }, probedAt: Date.now() } }
        : { sessionStatus: outcome.sessionStatus, reason: outcome.reason ?? null }
    },
    inFlight: () => current,
    maxInFlight: () => peak,
  }
}

/** 标准成功结果。 */
const readyResult = (accountId: string): CollectResult => ({
  status: 'ready', runId: `run-${accountId}`, runStatus: 'completed', listComplete: true, expectedWorkCount: 1,
})

/** 批次终态等待（批次 run promise 经 trackRun 登记）。 */
async function settleBatch(trackPromise: Promise<void> | undefined): Promise<void> {
  if (trackPromise !== undefined) await trackPromise
}

test('批次运行中再次 start 拒绝（collect_busy）；单账号采集运行中同样拒绝', async () => {
  const gate: Array<() => void> = []
  const probe = async (accountId: string): Promise<{ sessionStatus: string; reason: string | null; probe?: ProbedSession }> => {
    await new Promise<void>(resolve => { gate.push(resolve) })
    return { sessionStatus: 'ok', reason: null, probe: { status: 'ok', profile: { accountId, nickname: null, avatar: null }, probedAt: Date.now() } }
  }
  const fake = fakeCollect()
  const controller = createBatchCollectController({ collect: fake.collect, probe, sleep: async () => undefined, rand: () => 0 })
  const first = controller.start([
    { accountId: 'acc-a', skipped: false, reason: null },
  ], { signal: new AbortController().signal })
  assert.equal(first.started, true)
  // 批次运行中（探测在途）重复 start → collect_busy。
  const again = controller.start([{ accountId: 'acc-a', skipped: false, reason: null }])
  assert.equal(again.started, false)
  assert.equal(again.reason, 'collect_busy')
  // 单账号采集运行中 → collect_busy（控制器层互斥；Host 层矩阵另有用例）。
  fake.setHasRunning(true)
  const third = controller.start([{ accountId: 'acc-c', skipped: false, reason: null }])
  assert.equal(third.started, false)
  assert.equal(third.reason, 'collect_busy')
  fake.setHasRunning(false)
  // 放行探测并结算批次，回归空闲。
  for (const resolve of gate.splice(0)) resolve()
  await new Promise<void>(resolve => { setTimeout(resolve, 0) })
  fake.settle('acc-a', readyResult('acc-a'))
  await settleBatch(first.runPromise)
  assert.equal(controller.running, false)
})

test('候选全部 skipped → no_eligible_account + skipped 清单，不启动批次', async () => {
  const fake = fakeCollect()
  const probed = fakeProbe({})
  const controller = createBatchCollectController({ collect: fake.collect, probe: probed.probe, sleep: async () => undefined })
  const outcome = controller.start([
    { accountId: 'acc-a', skipped: true, reason: 'storage_state_missing' },
    { accountId: 'acc-b', skipped: true, reason: 'storage_state_missing' },
  ])
  assert.equal(outcome.started, false)
  assert.equal(outcome.reason, 'no_eligible_account')
  assert.deepEqual(outcome.skipped?.map(item => ({ accountId: item.accountId, status: item.status, reason: item.reason })), [
    { accountId: 'acc-a', status: 'skipped', reason: 'storage_state_missing' },
    { accountId: 'acc-b', status: 'skipped', reason: 'storage_state_missing' },
  ])
  assert.equal(fake.starts.length, 0, '空批不启动任何采集')
  assert.equal(controller.status.status, null, '批次未创建（无投影记录）')
})

test('串行探测：ok → ready、expired → session_required、其他 → probe_failed；全部拦截 → failed', async () => {
  const fake = fakeCollect()
  const probed = fakeProbe({
    'acc-ok': { sessionStatus: 'ok' },
    'acc-expired': { sessionStatus: 'expired' },
    'acc-unknown': { sessionStatus: 'unknown', reason: 'login_page_detected' },
  })
  const controller = createBatchCollectController({ collect: fake.collect, probe: probed.probe, sleep: async () => undefined })
  const outcome = controller.start([
    { accountId: 'acc-unknown', skipped: false, reason: null },
    { accountId: 'acc-expired', skipped: false, reason: null },
    { accountId: 'acc-ok', skipped: false, reason: null },
  ], { signal: new AbortController().signal })
  assert.equal(outcome.started, true)
  // 清理：ok 条目进入采集后放行结算（不留挂起的 wait 阻塞测试进程）。
  await new Promise<void>(resolve => { setTimeout(resolve, 0) })
  fake.settle('acc-ok', readyResult('acc-ok'))
  await settleBatch(outcome.runPromise)
  const status = controller.status
  assert.equal(status.status, 'completed', '唯一 ok 条目采集成功 → 批次 completed')
  assert.equal(status.error, null)
  assert.equal(probed.maxInFlight(), 1, '探测全程串行')
  const byId = new Map(status.items.map(item => [item.accountId, item]))
  assert.equal(byId.get('acc-ok')?.status, 'completed', '唯一 ok 条目完成采集')
  assert.equal(byId.get('acc-expired')?.status, 'skipped')
  assert.equal(byId.get('acc-expired')?.reason, 'session_required')
  assert.equal(byId.get('acc-unknown')?.status, 'skipped')
  assert.equal(byId.get('acc-unknown')?.reason, 'probe_failed')
})

test('全部探测拦截 → 批次 failed 且 error = no_eligible_account（绝不伪装完成）', async () => {
  const fake = fakeCollect()
  const probed = fakeProbe({
    'acc-expired': { sessionStatus: 'expired' },
    'acc-unknown': { sessionStatus: 'unknown' },
  })
  const controller = createBatchCollectController({ collect: fake.collect, probe: probed.probe, sleep: async () => undefined })
  const outcome = controller.start([
    { accountId: 'acc-expired', skipped: false, reason: null },
    { accountId: 'acc-unknown', skipped: false, reason: null },
  ], { signal: new AbortController().signal })
  await settleBatch(outcome.runPromise)
  const status = controller.status
  assert.equal(status.status, 'failed')
  assert.equal(status.error, 'no_eligible_account')
  assert.equal(status.phase, null, '终态不携带阶段')
  assert.equal(status.finishedAt, null, '全拦截路径不进入阶段 2（与抖音投影同构，finishedAt 保持 null）')
  assert.equal(fake.starts.length, 0)
})

test('并发度 = min(配置, ready 数)；首取错峰与取号间隔经注入 sleep 断言', async () => {
  const fake = fakeCollect()
  const probed = fakeProbe({})
  const sleeps: number[] = []
  const controller = createBatchCollectController({
    collect: fake.collect,
    probe: probed.probe,
    concurrency: 2,
    rand: () => 0.5,
    sleep: async ms => { sleeps.push(ms) },
  })
  const outcome = controller.start([
    { accountId: 'acc-a', skipped: false, reason: null },
    { accountId: 'acc-b', skipped: false, reason: null },
    { accountId: 'acc-c', skipped: false, reason: null },
  ], { signal: new AbortController().signal })
  assert.equal(outcome.batch?.concurrency, 2, '并发度在启动时按 min(2, 3) 落定')
  // 放行全部采集：探测排空后两个 worker 先各持一个条目，再放行游标推进到的 acc-c。
  await new Promise<void>(resolve => { setTimeout(resolve, 0) })
  fake.settle('acc-a', readyResult('acc-a'))
  fake.settle('acc-b', readyResult('acc-b'))
  await new Promise<void>(resolve => { setTimeout(resolve, 0) })
  fake.settle('acc-c', readyResult('acc-c'))
  await settleBatch(outcome.runPromise)
  const status = controller.status
  assert.equal(status.concurrency, 2, '阶段 2 的生效并发度')
  assert.equal(status.status, 'completed')
  // 两个 worker：首取错峰 = workerIndex × (3000 + 0.5×5000)，即 [0, 5500]；
  // 其后取号间隔 = 0.5×3000 = 1500。
  const stagger = sleeps.slice(0, 2).sort((a, b) => a - b)
  assert.deepEqual(stagger, [0, BATCH_STAGGER_BASE_MS + 0.5 * BATCH_STAGGER_SPREAD_MS])
  for (const gap of sleeps.slice(2)) {
    assert.ok(gap >= 0 && gap <= BATCH_TAKE_GAP_MS, `取号间隔上界 ${gap}`)
    assert.equal(gap, 0.5 * BATCH_TAKE_GAP_MS)
  }
})

test('条目与批次三态结算：completed / partial / failed 与批次三态', async () => {
  const run = async (results: Array<CollectResult | null>): Promise<BatchStatus> => {
    const fake = fakeCollect()
    const probed = fakeProbe({})
    const controller = createBatchCollectController({
      collect: fake.collect, probe: probed.probe, concurrency: 1, sleep: async () => undefined,
    })
    const accounts = results.map((_result, index) => ({ accountId: `acc-${index}`, skipped: false, reason: null }))
    const outcome = controller.start(accounts, { signal: new AbortController().signal })
    // 逐个放行（并发 1：条目按游标顺序启动）。
    for (const [index, result] of results.entries()) {
      await new Promise<void>(resolve => { setTimeout(resolve, 0) })
      fake.settle(`acc-${index}`, result)
    }
    await settleBatch(outcome.runPromise)
    return controller.status
  }
  const failedResult = (): CollectResult => ({ status: 'collect_failed', reason: 'CAPTCHA_DETECTED' })

  const allDone = await run([readyResult('a'), readyResult('b')])
  assert.equal(allDone.status, 'completed')
  assert.deepEqual([allDone.completedCount, allDone.partialCount, allDone.failedCount, allDone.skippedCount], [2, 0, 0, 0])

  const mixed = await run([readyResult('a'), failedResult()])
  assert.equal(mixed.status, 'partial')
  const failedItem = mixed.items.find(item => item.accountId === 'acc-1')
  assert.equal(failedItem?.status, 'failed')
  assert.equal(failedItem?.reason, 'CAPTCHA_DETECTED')
  assert.ok(failedItem?.collect !== undefined && failedItem.collect.status === 'failed')

  const partialResult = (): CollectResult => ({ status: 'ready', runStatus: 'partial', listComplete: false, expectedWorkCount: 2 })
  const withPartial = await run([readyResult('a'), partialResult()])
  assert.equal(withPartial.status, 'partial', '部分成功绝不伪装成整体成功')
  assert.equal(withPartial.items.find(item => item.accountId === 'acc-1')?.status, 'partial')

  const allFailed = await run([failedResult(), failedResult()])
  assert.equal(allFailed.status, 'failed')

  // 取消路径（wait settle null）也按 failed 条目结算批次。
  const cancelled = await run([null])
  assert.equal(cancelled.status, 'failed')
  assert.equal(cancelled.items[0]?.status, 'failed')
})

test('两个会话失效信号 → 剩余条目 risk_paused、批次 error = risk_paused', async () => {
  const fake = fakeCollect()
  const probed = fakeProbe({})
  const controller = createBatchCollectController({
    collect: fake.collect, probe: probed.probe, concurrency: 1, sleep: async () => undefined,
  })
  const outcome = controller.start([
    { accountId: 'acc-a', skipped: false, reason: null },
    { accountId: 'acc-b', skipped: false, reason: null },
    { accountId: 'acc-c', skipped: false, reason: null },
  ], { signal: new AbortController().signal })
  // 并发 1：逐个放行，前两个返回会话失效（风控信号 ×2），第三个应被熔断暂停。
  for (const accountId of ['acc-a', 'acc-b']) {
    await new Promise<void>(resolve => { setTimeout(resolve, 0) })
    fake.settle(accountId, { status: 'session_expired', reason: 'session_invalid' })
  }
  await settleBatch(outcome.runPromise)
  const status = controller.status
  assert.equal(status.error, 'risk_paused')
  assert.equal(status.status, 'failed', '无任何成功 → 批次 failed')
  const byId = new Map(status.items.map(item => [item.accountId, item]))
  assert.equal(byId.get('acc-c')?.status, 'skipped')
  assert.equal(byId.get('acc-c')?.reason, 'risk_paused')
  assert.equal(byId.get('acc-c')?.finishedAt !== null, true, '熔断条目记暂停时刻')
  assert.equal(byId.get('acc-a')?.status, 'failed')
  assert.equal(byId.get('acc-a')?.reason, 'session_invalid', '会话失效条目按采集失败结算并携带原因')
})

test('取消：运行中条目与未开始条目均落 collect_cancelled，取消后不再启动下一账号', async () => {
  const fake = fakeCollect()
  const probed = fakeProbe({})
  const batchAbort = new AbortController()
  const controller = createBatchCollectController({
    collect: fake.collect, probe: probed.probe, concurrency: 1, sleep: async () => undefined,
  })
  const outcome = controller.start([
    { accountId: 'acc-a', skipped: false, reason: null },
    { accountId: 'acc-b', skipped: false, reason: null },
  ], { signal: batchAbort.signal })
  // 等第一个条目进入运行（worker 取号 → collect.start）。
  await new Promise<void>(resolve => { setTimeout(resolve, 0) })
  assert.deepEqual(fake.starts.map(start => start.accountId), ['acc-a'], '取消前只启动了第一个账号')
  batchAbort.abort()
  fake.settle('acc-a', null)
  await settleBatch(outcome.runPromise)
  const status = controller.status
  assert.equal(status.status, 'failed')
  assert.equal(status.error, 'collect_cancelled')
  assert.equal(status.runningAccountIds.length, 0)
  const byId = new Map(status.items.map(item => [item.accountId, item]))
  assert.equal(byId.get('acc-a')?.status, 'failed')
  assert.equal(byId.get('acc-a')?.reason, 'collect_cancelled')
  assert.equal(byId.get('acc-b')?.status, 'failed')
  assert.equal(byId.get('acc-b')?.reason, 'collect_cancelled')
  assert.equal(fake.starts.length, 1, '取消后不再启动下一账号')
})

test('run() 抛出未预期异常 → 批次 failed、剩余条目 failed、runningAccountIds 清空', async () => {
  const fake = fakeCollect()
  const probed = fakeProbe({})
  const controller = createBatchCollectController({
    collect: fake.collect, probe: probed.probe, concurrency: 1, sleep: async () => undefined,
    logger: { warn: () => undefined },
  })
  const outcome = controller.start([
    { accountId: 'acc-a', skipped: false, reason: null },
    { accountId: 'acc-b', skipped: false, reason: null },
  ], { signal: new AbortController().signal })
  await new Promise<void>(resolve => { setTimeout(resolve, 0) })
  fake.failNextWait('worker crashed')
  fake.settle('acc-a', readyResult('acc-a'))
  await settleBatch(outcome.runPromise)
  const status = controller.status
  assert.equal(status.status, 'failed')
  assert.equal(status.error !== null, true, '批次 error 为安全化后的错误码')
  assert.equal(status.runningAccountIds.length, 0, '崩溃后运行中列表清空')
  assert.equal(status.currentAccountId, null)
  const byId = new Map(status.items.map(item => [item.accountId, item]))
  assert.equal(byId.get('acc-a')?.status, 'completed', '已结算条目保持终态，不被崩溃兜底改写')
  assert.equal(byId.get('acc-b')?.status, 'failed', '崩溃时未完成条目兜底为 failed')
})

test('批量幂等键：常态不超过 128 上限、超长账号 ID 收敛后仍唯一且稳定', () => {
  const key = batchCollectIdempotencyKey('batch-m3abcde-1', 'acc-1')
  assert.equal(key, 'xhs:collect:batch-m3abcde-1-acc-1')
  assert.ok(key.length <= 128)
  const longId = 'a'.repeat(200)
  const longKey = batchCollectIdempotencyKey('batch-m3abcde-1', longId)
  assert.ok(longKey.length <= 128, `超长账号 ID 收敛后 ${longKey.length}`)
  assert.notEqual(longKey, batchCollectIdempotencyKey('batch-m3abcde-1', 'b'.repeat(200)), '不同账号的键不碰撞')
  assert.equal(longKey, batchCollectIdempotencyKey('batch-m3abcde-1', longId), '同账号键稳定')
})
