/**
 * Access state-machine contract: four-state reduction, fail-open checks, the
 * registration lifetime, refresh notification behavior, and the failure retry
 * schedule (backoff, budget, cancellation, dispose).
 * 运行：`node --test tests/service.test.ts`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createAccessService, INITIAL_STATE, isAllowed, reduce, RETRY_DELAYS_MS, whileAllowed, type AccessObservable } from '../src/client/service.ts'
import type { AccessEmployee, AccessResolution, WorkbenchAccessState, WorkbenchId } from '../src/types.ts'

/** 让已触发的定时器回调里的 await 跑完（setTimeout 被 mock 时 setImmediate 仍真实）。 */
async function flush(): Promise<void> {
  await new Promise<void>(resolve => { setImmediate(resolve) })
}

function resolution(mode: AccessResolution['mode'], workbenches: readonly WorkbenchId[] | null = null, reason = 'test'): AccessResolution {
  return { mode, workbenches, reason }
}

/** A structured observable whose snapshot can be replaced and notified. */
function observable(initial: WorkbenchAccessState = INITIAL_STATE): AccessObservable & { set(state: WorkbenchAccessState): void } {
  let snapshot = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    set(state) {
      snapshot = state
      for (const listener of listeners) listener()
    },
  }
}

test('reduce：四态与 unavailable 快照保留口径', () => {
  const unknown = reduce(INITIAL_STATE, resolution('unrestricted', ['hr'], 'ignored'))
  assert.deepEqual(unknown, { status: 'unrestricted', allowed: null, reason: 'ignored' })
  const restricted = reduce(INITIAL_STATE, resolution('restricted', ['hr'], 'assigned'))
  assert.deepEqual(restricted, { status: 'restricted', allowed: ['hr'], reason: 'assigned' })
  assert.deepEqual([...restricted.allowed], ['hr'])
  const retained = reduce(restricted, resolution('unavailable', ['wx'], 'network'))
  assert.deepEqual(retained, { status: 'unavailable', allowed: ['hr'], reason: 'network' })
  assert.equal(retained.allowed, restricted.allowed)
  const unavailable = reduce({ status: 'unavailable', allowed: ['wx'], reason: 'old' }, resolution('unavailable', ['hr'], 'again'))
  assert.deepEqual(unavailable, { status: 'unavailable', allowed: ['wx'], reason: 'again' })
  const firstUnavailable = reduce(INITIAL_STATE, resolution('unavailable', ['hr'], 'offline'))
  assert.deepEqual(firstUnavailable, { status: 'unavailable', allowed: null, reason: 'offline' })
})

test('isAllowed：fail-open、restricted 集合与 unavailable 快照', () => {
  assert.equal(isAllowed(INITIAL_STATE, 'sysmgmt'), true)
  assert.equal(isAllowed({ status: 'unrestricted', allowed: null, reason: 'all' }, 'sysmgmt'), true)
  assert.equal(isAllowed({ status: 'unavailable', allowed: null, reason: 'offline' }, 'hr'), true)
  const restricted: WorkbenchAccessState = { status: 'restricted', allowed: ['hr'], reason: 'assigned' }
  assert.equal(isAllowed(restricted, 'hr'), true)
  assert.equal(isAllowed(restricted, 'sysmgmt'), false)
  assert.equal(isAllowed({ ...restricted, allowed: [] }, 'hr'), false)
  const unavailable: WorkbenchAccessState = { status: 'unavailable', allowed: ['hr'], reason: 'offline' }
  assert.equal(isAllowed(unavailable, 'hr'), true)
  assert.equal(isAllowed(unavailable, 'sysmgmt'), false)
})

test('employee：restricted 携带员工，unavailable 沿用，unrestricted 无员工时清空', async () => {
  let answer: AccessResolution = {
    mode: 'restricted', workbenches: ['hr'], reason: 'ok',
    employee: { employeeId: 'e1', account: 'a1', displayName: '员工一' },
  }
  const service = createAccessService(async () => answer, () => undefined)
  await service.refresh()
  assert.deepEqual(service.employee?.getSnapshot(), { employeeId: 'e1', account: 'a1', displayName: '员工一' })
  let notified = 0
  service.employee?.subscribe(() => { notified += 1 })
  answer = { mode: 'unavailable', workbenches: null, reason: 'network' }
  await service.refresh()
  assert.deepEqual(service.employee?.getSnapshot(), { employeeId: 'e1', account: 'a1', displayName: '员工一' }, 'unavailable 沿用上次员工')
  answer = { mode: 'unrestricted', workbenches: null, reason: 'workbench_tool_unavailable' }
  await service.refresh()
  assert.equal(service.employee?.getSnapshot(), null, 'unrestricted 无员工时清空')
  assert.equal(notified, 2)
  service.dispose()
})

test('employee：换 key 后员工读面更新并通知一次', async () => {
  let employee: AccessEmployee = { employeeId: 'e1', account: 'a1', displayName: '员工一' }
  const service = createAccessService(
    async () => ({ mode: 'restricted', workbenches: ['hr'], reason: 'ok', employee }),
    () => undefined,
  )
  await service.refresh()
  let notified = 0
  service.employee?.subscribe(() => { notified += 1 })
  employee = { employeeId: 'e2', account: 'a2', displayName: '员工二' }
  await service.refresh()
  assert.deepEqual(service.employee?.getSnapshot(), { employeeId: 'e2', account: 'a2', displayName: '员工二' })
  assert.equal(notified, 1)
  service.dispose()
})

test('employee：状态三字段不变时，仅员工变化也通知一次', async () => {
  let employee: AccessEmployee = { employeeId: 'e1', account: 'a1', displayName: '员工一' }
  const service = createAccessService(
    async () => ({ mode: 'unrestricted', workbenches: null, reason: 'same', employee }),
    () => undefined,
  )
  await service.refresh()
  const before = service.state.getSnapshot()
  let notified = 0
  service.state.subscribe(() => { notified += 1 })
  employee = { employeeId: 'e2', account: 'a2', displayName: '员工二' }
  await service.refresh()
  assert.deepEqual(service.state.getSnapshot(), before, '状态三字段不变')
  assert.equal(notified, 1, '仅员工变化也通知')
  assert.deepEqual(service.employee?.getSnapshot(), { employeeId: 'e2', account: 'a2', displayName: '员工二' })
  service.dispose()
})

test('whileAllowed：首次同步注册、禁止撤回、恢复重挂、退订清理且重复退订无副作用', () => {
  const state = observable()
  let allowed = true
  let registrations = 0
  let disposals = 0
  const stop = whileAllowed(state, () => allowed, 'hr', () => {
    registrations += 1
    return () => { disposals += 1 }
  })
  assert.equal(registrations, 1)
  assert.equal(disposals, 0)
  allowed = false
  state.set({ status: 'restricted', allowed: ['wx'], reason: 'assigned' })
  assert.equal(registrations, 1)
  assert.equal(disposals, 1)
  allowed = true
  state.set(INITIAL_STATE)
  assert.equal(registrations, 2)
  assert.equal(disposals, 1)
  stop()
  assert.equal(registrations, 2)
  assert.equal(disposals, 2)
  stop()
  allowed = false
  state.set({ status: 'restricted', allowed: [], reason: 'none' })
  assert.equal(registrations, 2)
  assert.equal(disposals, 2)
})

test('refresh：失败进入 unavailable 且沿用 restricted 快照，回调收到传输稳定码', async () => {
  const restrictedAllowed = ['hr'] as const
  let fail = false
  const service = createAccessService(async () => {
    if (fail) throw new Error('transport failed')
    return resolution('restricted', restrictedAllowed, 'assigned')
  }, (reason) => { assert.equal(reason, 'transport_error') })
  await service.refresh()
  assert.deepEqual(service.state.getSnapshot(), { status: 'restricted', allowed: restrictedAllowed, reason: 'assigned' })
  fail = true
  await service.refresh()
  assert.deepEqual(service.state.getSnapshot(), { status: 'unavailable', allowed: restrictedAllowed, reason: 'host_unreachable' })
  service.dispose()
})

test('refresh：相同状态不通知，变化恰好通知一次', async () => {
  const same = resolution('unrestricted', null, 'all')
  const changed = resolution('restricted', ['hr'], 'assigned')
  let fetches = 0
  let notifications = 0
  const service = createAccessService(async () => {
    fetches += 1
    return fetches === 1 ? same : changed
  }, () => undefined)
  const unsubscribe = service.state.subscribe(() => { notifications += 1 })
  await service.refresh()
  await service.refresh()
  assert.equal(notifications, 2, '首次 unknown → unrestricted 和 unrestricted → restricted 各通知一次')
  assert.deepEqual(service.state.getSnapshot(), { status: 'restricted', allowed: ['hr'], reason: 'assigned' })
  unsubscribe()
  await service.refresh()
  assert.equal(notifications, 2, '第三次同一 restricted 载荷不通知')
})

test('refresh：失败后按 1s / 3s / 10s 退避自动重试，成功即停止', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  assert.deepEqual([...RETRY_DELAYS_MS], [1_000, 3_000, 10_000])
  let attempts = 0
  const service = createAccessService(async () => {
    attempts += 1
    if (attempts <= 3) throw new Error('transport failed')
    return resolution('restricted', ['hr'], 'assigned')
  }, () => undefined)
  await service.refresh()
  assert.equal(attempts, 1)
  await flush()
  t.mock.timers.tick(999)
  await flush()
  assert.equal(attempts, 1, '1s 未到不重试')
  t.mock.timers.tick(1)
  await flush()
  assert.equal(attempts, 2, '1s 后第一次重试')
  t.mock.timers.tick(2_999)
  await flush()
  assert.equal(attempts, 2, '第二次重试间隔 3s')
  t.mock.timers.tick(1)
  await flush()
  assert.equal(attempts, 3, '3s 后第二次重试')
  t.mock.timers.tick(10_000)
  await flush()
  assert.equal(attempts, 4, '10s 后第三次重试')
  assert.deepEqual(service.state.getSnapshot(), { status: 'restricted', allowed: ['hr'], reason: 'assigned' })
  t.mock.timers.tick(3_600_000)
  await flush()
  assert.equal(attempts, 4, '成功后不再重试')
  service.dispose()
})

test('凭证变化后的解析仍报未激活：按退避复核，门禁就绪后拿到员工', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const employee: AccessEmployee = { employeeId: 'e1', account: 'a1', displayName: '员工一' }
  let attempts = 0
  const service = createAccessService(async () => {
    attempts += 1
    return attempts === 1
      ? resolution('unrestricted', null, 'workbench_not_activated')
      : { mode: 'restricted', workbenches: ['hr'], reason: 'ok', employee }
  }, () => undefined)
  await service.refresh({ afterCredentialChange: true })
  assert.equal(attempts, 1)
  assert.equal(service.employee?.getSnapshot(), null, '首次解析时门禁尚未就绪')
  t.mock.timers.tick(1_000)
  await flush()
  assert.equal(attempts, 2, '1s 后复核一次')
  assert.deepEqual(service.employee?.getSnapshot(), employee, '复核拿到员工')
  t.mock.timers.tick(3_600_000)
  await flush()
  assert.equal(attempts, 2, '脱离未激活后不再复核')
  service.dispose()
})

test('未激活复核沿用重试预算：连续未激活在 3 次复核后停止', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let attempts = 0
  const unavailable: string[] = []
  const service = createAccessService(async () => {
    attempts += 1
    return resolution('unrestricted', null, 'workbench_not_activated')
  }, (reason) => { unavailable.push(reason) })
  await service.refresh({ afterCredentialChange: true })
  for (const delay of [1_000, 3_000, 10_000]) {
    t.mock.timers.tick(delay)
    await flush()
  }
  assert.equal(attempts, 4, '首次 + 3 次复核')
  t.mock.timers.tick(3_600_000)
  await flush()
  assert.equal(attempts, 4, '预算耗尽后停止')
  assert.deepEqual(unavailable, [], '未激活复核不按 unavailable 上报')
  assert.deepEqual(service.state.getSnapshot(), { status: 'unrestricted', allowed: null, reason: 'workbench_not_activated' })
  service.dispose()
})

test('未激活复核只对凭证变化后的解析生效', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const cases: Array<{ label: string; reason: string; afterCredentialChange: boolean }> = [
    { label: '启动期解析', reason: 'workbench_not_activated', afterCredentialChange: false },
    { label: '凭证变化后的其他 unrestricted 原因', reason: 'workbench_tool_unavailable', afterCredentialChange: true },
  ]
  for (const entry of cases) {
    let attempts = 0
    const service = createAccessService(async () => { attempts += 1; return resolution('unrestricted', null, entry.reason) }, () => undefined)
    await service.refresh(entry.afterCredentialChange ? { afterCredentialChange: true } : undefined)
    t.mock.timers.tick(3_600_000)
    await flush()
    assert.equal(attempts, 1, entry.label)
    service.dispose()
  }
})

test('refresh：连续失败最多重试 3 次后停止；显式 refresh 重置预算', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let attempts = 0
  const reasons: string[] = []
  const service = createAccessService(async () => {
    attempts += 1
    throw Object.assign(new Error('down'), { code: 'host_unreachable' })
  }, (reason) => { reasons.push(reason) })
  await service.refresh()
  for (const delay of [1_000, 3_000, 10_000]) {
    t.mock.timers.tick(delay)
    await flush()
  }
  assert.equal(attempts, 4, '首次 + 3 次重试')
  assert.deepEqual(reasons, ['host_unreachable', 'host_unreachable', 'host_unreachable', 'host_unreachable'])
  t.mock.timers.tick(3_600_000)
  await flush()
  assert.equal(attempts, 4, '预算耗尽后不再自动重试')
  assert.deepEqual(service.state.getSnapshot(), { status: 'unavailable', allowed: null, reason: 'host_unreachable' })
  await service.refresh()
  assert.equal(attempts, 5, '显式 refresh 立即发起一次解析')
  t.mock.timers.tick(1_000)
  await flush()
  assert.equal(attempts, 6, '显式 refresh 后预算重置，1s 后再次重试')
  service.dispose()
})

test('refresh：Host 投影为 unavailable 的 200 载荷同样触发重试；unrestricted 不重试', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const answers: AccessResolution[] = [
    { mode: 'unavailable', workbenches: null, reason: 'unavailable' },
    resolution('unrestricted', null, 'workbench_tool_unavailable'),
  ]
  let attempts = 0
  const reasons: string[] = []
  const service = createAccessService(async () => {
    attempts += 1
    return answers[attempts - 1] ?? resolution('restricted', ['hr'], 'assigned')
  }, (reason) => { reasons.push(reason) })
  await service.refresh()
  assert.deepEqual(service.state.getSnapshot(), { status: 'unavailable', allowed: null, reason: 'unavailable' })
  t.mock.timers.tick(1_000)
  await flush()
  assert.equal(attempts, 2, 'unavailable 载荷后 1s 重试')
  assert.deepEqual(service.state.getSnapshot(), { status: 'unrestricted', allowed: null, reason: 'workbench_tool_unavailable' })
  t.mock.timers.tick(3_600_000)
  await flush()
  assert.equal(attempts, 2, 'unrestricted 是确定答案，不再重试')
  assert.deepEqual(reasons, ['unavailable'])
  service.dispose()
})

test('refresh：新的 refresh 取消挂起的重试；dispose 后不再重试', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let attempts = 0
  let fail = true
  const service = createAccessService(async () => {
    attempts += 1
    if (fail) throw new Error('transport failed')
    return resolution('unrestricted', null, 'all')
  }, () => undefined)
  await service.refresh()
  fail = false
  await service.refresh()
  t.mock.timers.tick(3_600_000)
  await flush()
  assert.equal(attempts, 2, '显式 refresh 取消了挂起的重试')
  assert.deepEqual(service.state.getSnapshot(), { status: 'unrestricted', allowed: null, reason: 'all' })
  fail = true
  await service.refresh()
  service.dispose()
  t.mock.timers.tick(3_600_000)
  await flush()
  assert.equal(attempts, 3, 'dispose 后不再重试')
})

test('refresh：并发时只有最新一次的结果落到状态', async () => {
  const resolvers: Array<(value: AccessResolution) => void> = []
  let notifications = 0
  const service = createAccessService(
    () => new Promise<AccessResolution>(resolve => { resolvers.push(resolve) }),
    () => undefined,
  )
  service.state.subscribe(() => { notifications += 1 })
  const first = service.refresh()
  const second = service.refresh()
  resolvers[0]?.(resolution('restricted', ['wx'], 'stale'))
  await first
  assert.deepEqual(service.state.getSnapshot(), INITIAL_STATE, '旧请求的结果不落状态')
  assert.equal(notifications, 0)
  resolvers[1]?.(resolution('restricted', ['hr'], 'latest'))
  await second
  assert.deepEqual(service.state.getSnapshot(), { status: 'restricted', allowed: ['hr'], reason: 'latest' })
  assert.equal(notifications, 1)
  service.dispose()
})

test('dispose：丢弃在途结果并清空订阅', async () => {
  let resolveFetch: ((value: AccessResolution) => void) | undefined
  let fetches = 0
  let notifications = 0
  const service = createAccessService(
    () => {
      fetches += 1
      return new Promise<AccessResolution>(resolve => { resolveFetch = resolve })
    },
    () => undefined,
  )
  service.state.subscribe(() => { notifications += 1 })
  const pending = service.refresh()
  service.dispose()
  resolveFetch?.(resolution('restricted', ['hr'], 'assigned'))
  await pending
  assert.deepEqual(service.state.getSnapshot(), INITIAL_STATE)
  assert.equal(notifications, 0)
  await service.refresh()
  assert.equal(fetches, 1, 'dispose 后 refresh 不再发起解析')
})
