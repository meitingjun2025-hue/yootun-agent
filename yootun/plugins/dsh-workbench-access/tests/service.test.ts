/**
 * Access state-machine contract: four-state reduction, fail-open checks, the
 * registration lifetime, refresh notification behavior, and the failure retry
 * schedule (backoff, budget, cancellation, dispose).
 * 运行：`node --test tests/service.test.ts`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createAccessService, INITIAL_STATE, isAllowed, isCreativeAllowed, reduce, RETRY_DELAYS_MS, whileAllowed, whileCreativeAllowed, type AccessEmployeeObservable, type AccessObservable } from '../src/client/service.ts'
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

/** 员工读面假件：快照可替换并通知（结构与服务的 employee observable 相同）。 */
function employeeObservable(initial: AccessEmployee | null = null): AccessEmployeeObservable & { set(employee: AccessEmployee | null): void } {
  let snapshot = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    set(employee) {
      snapshot = employee
      for (const listener of listeners) listener()
    },
  }
}

/** 注册寿命观测：记录 register / dispose 顺序。 */
function lifecycle(order: string[], label: string): () => () => void {
  return () => {
    order.push(`register:${label}`)
    return () => { order.push(`dispose:${label}`) }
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

// --- creative 工作台：严格判定与员工代次绑定（1215 创作台实施单 §2.6.2/§3.4.7） ---

test('isCreativeAllowed：仅 restricted 明确含 creative 且存在可信员工', () => {
  const employee: AccessEmployee = { employeeId: 'e1', account: 'a1', displayName: '员工一' }
  assert.equal(isCreativeAllowed(INITIAL_STATE, employee), false, 'unknown 严格拒绝')
  assert.equal(isCreativeAllowed({ status: 'unrestricted', allowed: null, reason: 'provisioning' }, employee), false, '兼容开放不授予')
  assert.equal(isCreativeAllowed({ status: 'unavailable', allowed: null, reason: 'offline' }, employee), false, '不可用不授予')
  assert.equal(isCreativeAllowed({ status: 'restricted', allowed: ['hr'], reason: 'ok' }, employee), false, '角色无 creative')
  assert.equal(isCreativeAllowed({ status: 'restricted', allowed: ['hr', 'creative'], reason: 'ok' }, employee), true)
  assert.equal(isCreativeAllowed({ status: 'restricted', allowed: ['hr', 'creative'], reason: 'ok' }, null), false, '无可信员工')
  assert.equal(isCreativeAllowed({ status: 'unavailable', allowed: ['creative'], reason: 'offline' }, employee), false, 'unavailable 沿用的集合也不授予')
})

test('creative：服务严格拒绝 unknown / 不可用 / 兼容开放 / 无员工，旧面板 fail-open 不变', async () => {
  let answer: AccessResolution = resolution('restricted', ['hr', 'creative'], 'ok')
  const employee: AccessEmployee = { employeeId: 'e1', account: 'a1', displayName: '员工一' }
  const withEmployee = (): AccessResolution => ({ ...answer, employee })
  const service = createAccessService(async () => withEmployee(), () => undefined)
  // unknown：creative 严格拒绝；旧面板 fail-open 允许。
  assert.equal(service.isAllowed('creative'), false)
  assert.equal(service.isAllowed('hr'), true)
  // restricted 含 creative + 员工：允许。
  await service.refresh()
  assert.equal(service.isAllowed('creative'), true)
  // 撤 creative 后拒绝，hr 不受影响。
  answer = resolution('restricted', ['hr'], 'ok')
  await service.refresh()
  assert.equal(service.isAllowed('creative'), false)
  assert.equal(service.isAllowed('hr'), true)
  // 兼容开放（provisioning）：creative 拒绝，旧面板允许。
  answer = resolution('unrestricted', null, 'provisioning')
  await service.refresh()
  assert.equal(service.isAllowed('creative'), false)
  assert.equal(service.isAllowed('hr'), true)
  service.dispose()
})

test('creative：注册寿命严格绑定授权与员工', async () => {
  let answer: AccessResolution = { mode: 'restricted', workbenches: ['hr', 'creative'], reason: 'ok', employee: { employeeId: 'e1', account: 'a1', displayName: '员工一' } }
  const service = createAccessService(async () => answer, () => undefined)
  await service.refresh()
  const order: string[] = []
  const stop = service.whileAllowed('creative', lifecycle(order, 'creative'))
  assert.deepEqual(order, ['register:creative'])
  // 撤权（restricted 不含 creative）→ 注销。
  answer = { mode: 'restricted', workbenches: ['hr'], reason: 'ok', employee: { employeeId: 'e1', account: 'a1', displayName: '员工一' } }
  await service.refresh()
  assert.deepEqual(order, ['register:creative', 'dispose:creative'])
  // 恢复授权 → 重注册。
  answer = { mode: 'restricted', workbenches: ['hr', 'creative'], reason: 'ok', employee: { employeeId: 'e1', account: 'a1', displayName: '员工一' } }
  await service.refresh()
  assert.deepEqual(order, ['register:creative', 'dispose:creative', 'register:creative'])
  stop()
  assert.deepEqual(order, ['register:creative', 'dispose:creative', 'register:creative', 'dispose:creative'])
  service.dispose()
})

test('creative：凭证变化同步撤销员工与注册，迟到结果不恢复', async () => {
  const resolvers: Array<(value: AccessResolution) => void> = []
  const service = createAccessService(
    () => new Promise<AccessResolution>(resolve => { resolvers.push(resolve) }),
    () => undefined,
  )
  const E1: AccessEmployee = { employeeId: 'e1', account: 'a1', displayName: '员工一' }
  const E2: AccessEmployee = { employeeId: 'e2', account: 'a2', displayName: '员工二' }
  const first = service.refresh()
  resolvers[0]?.({ mode: 'restricted', workbenches: ['hr', 'creative'], reason: 'ok', employee: E1 })
  await first
  const order: string[] = []
  const stop = service.whileAllowed('creative', lifecycle(order, 'creative'))
  assert.deepEqual(order, ['register:creative'])
  // 旧凭证解析在途时凭证变化：撤销必须同步发生（await 之前）。
  const stale = service.refresh()
  const rotated = service.refresh({ afterCredentialChange: true })
  assert.equal(service.employee?.getSnapshot(), null, '换凭证同步撤销员工读面')
  assert.deepEqual(order, ['register:creative', 'dispose:creative'], 'creative 注册同步注销')
  // 旧凭证的迟到结果（甲、creative 在位）不恢复任何状态。
  resolvers[1]?.({ mode: 'restricted', workbenches: ['hr', 'creative'], reason: 'ok', employee: E1 })
  await stale
  assert.equal(service.employee?.getSnapshot(), null, '迟到结果不恢复员工')
  assert.deepEqual(order, ['register:creative', 'dispose:creative'], '迟到结果不重注册')
  // 新凭证解析：乙、授权仍在 → 重注册。
  resolvers[2]?.({ mode: 'restricted', workbenches: ['hr', 'creative'], reason: 'ok', employee: E2 })
  await rotated
  assert.deepEqual(service.employee?.getSnapshot(), E2)
  assert.deepEqual(order, ['register:creative', 'dispose:creative', 'register:creative'], '新员工重新注册')
  stop()
  service.dispose()
})

test('creative：凭证变化后解析失败（unavailable）保持撤销，旧面板不受员工撤销影响', async () => {
  let answer: AccessResolution = { mode: 'restricted', workbenches: ['hr', 'creative'], reason: 'ok', employee: { employeeId: 'e1', account: 'a1', displayName: '员工一' } }
  const service = createAccessService(async () => answer, () => undefined)
  await service.refresh()
  const order: string[] = []
  const stopCreative = service.whileAllowed('creative', lifecycle(order, 'creative'))
  const stopHr = service.whileAllowed('hr', lifecycle(order, 'hr'))
  assert.deepEqual(order, ['register:creative', 'register:hr'])
  answer = { mode: 'unavailable', workbenches: null, reason: 'network' }
  await service.refresh({ afterCredentialChange: true })
  // creative 因员工同步撤销而注销；旧面板 hr 的 fail-open 判定不含员工，保持注册。
  assert.equal(service.employee?.getSnapshot(), null)
  assert.deepEqual(order, ['register:creative', 'register:hr', 'dispose:creative'])
  assert.equal(service.isAllowed('hr'), true, 'unavailable 沿用 restricted 快照，旧面板不受影响')
  // 同一员工恢复授权后 creative 重注册（unavailable 沿用集合 + 员工恢复）。
  answer = { mode: 'restricted', workbenches: ['hr', 'creative'], reason: 'ok', employee: { employeeId: 'e1', account: 'a1', displayName: '员工一' } }
  await service.refresh()
  assert.deepEqual(order, ['register:creative', 'register:hr', 'dispose:creative', 'register:creative'])
  stopCreative()
  stopHr()
  service.dispose()
})

test('creative：同角色员工切换先注销再注册', async () => {
  const E1: AccessEmployee = { employeeId: 'e1', account: 'a1', displayName: '员工一' }
  const E2: AccessEmployee = { employeeId: 'e2', account: 'a2', displayName: '员工二' }
  let employee: AccessEmployee = E1
  const service = createAccessService(
    async () => ({ mode: 'restricted', workbenches: ['hr', 'creative'], reason: 'ok', employee }),
    () => undefined,
  )
  await service.refresh()
  const order: string[] = []
  const stop = service.whileAllowed('creative', lifecycle(order, 'creative'))
  assert.deepEqual(order, ['register:creative'])
  employee = E2
  await service.refresh()
  assert.deepEqual(order, ['register:creative', 'dispose:creative', 'register:creative'], '员工切换注销后再注册')
  assert.deepEqual(service.employee?.getSnapshot(), E2)
  stop()
  service.dispose()
})

test('whileCreativeAllowed：员工身份参与注册寿命，退订幂等', () => {
  const state = observable({ status: 'restricted', allowed: ['creative'], reason: 'ok' })
  const employee = employeeObservable({ employeeId: 'e1', account: 'a1', displayName: '员工一' })
  const order: string[] = []
  const stop = whileCreativeAllowed(state, employee, lifecycle(order, 'creative'))
  assert.deepEqual(order, ['register:creative'])
  // 同一员工内容不变：不重挂。
  employee.set({ employeeId: 'e1', account: 'a1', displayName: '员工一' })
  assert.deepEqual(order, ['register:creative'])
  // 员工切换 → 注销再注册。
  employee.set({ employeeId: 'e2', account: 'a2', displayName: '员工二' })
  assert.deepEqual(order, ['register:creative', 'dispose:creative', 'register:creative'])
  // 员工清空 → 注销。
  employee.set(null)
  assert.deepEqual(order, ['register:creative', 'dispose:creative', 'register:creative', 'dispose:creative'])
  // 授权撤除后员工恢复 → 不注册（严格判定仍拒绝）。
  state.set({ status: 'restricted', allowed: ['hr'], reason: 'ok' })
  employee.set({ employeeId: 'e2', account: 'a2', displayName: '员工二' })
  assert.equal(order.length, 4, '无 creative 集合不注册')
  // 重新授权 → 注册；unknown → 严格拒绝注销。
  state.set({ status: 'restricted', allowed: ['creative'], reason: 'ok' })
  assert.equal(order.length, 5)
  state.set(INITIAL_STATE)
  assert.equal(order.length, 6, 'unknown 严格拒绝注销')
  stop()
  assert.equal(order.length, 6, '退订时无在途注册，不再重复 dispose')
  stop()
  assert.equal(order.length, 6, '重复退订无副作用')
})
