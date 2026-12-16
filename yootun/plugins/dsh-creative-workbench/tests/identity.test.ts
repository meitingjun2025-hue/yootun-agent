/**
 * 授权代次管理测试（node --test）：并发合并、明确无权不重试、不可判定有界复核、
 * 同角色换员工、凭证切换同步取消、迟到结果丢弃、票据作废、失效订阅与卸载释放、
 * 失效原因分流（凭证快速复核 / 连续传输失效退避有界 / 卸载不重连）、dispose 同步
 * 作废票据与恰一次通知、verify 严格复核（按代次合并、失效与卸载作废、超时与卸载
 * 释放悬挂解析）、超时对 abort 迟到落定的优先级（不授予、不恢复旧票据）、失效
 * 回调内卸载不排任何新定时器、失效回调内新显式 verify 的单飞保留、同结果快照
 * 引用稳定、授权结算回调内卸载时 verify 与同次合并等待者一律以 null 结束。
 * 替身只替换最外层解析函数与连接器失效订阅，状态机走真实实现；时间
 * 类断言用 node:test mock 定时器与排程台账给出时间证据，不轮询真实时钟。
 * 运行：`node --test tests/identity.test.ts`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createCreativeAccessService, RETRY_DELAYS_MS, type ConnectorInvalidation, type CreativeAccessDeps, type CreativeAccessTicket } from '../src/identity.ts'

/** 一次挂起的解析调用：signal 供取消断言，settle/fail 由用例脚本控制。 */
interface PendingResolve {
  readonly signal: AbortSignal
  settle(employee: { readonly employeeId: string } | null): void
  fail(error: unknown): void
}

/** 结构契约替身：解析挂起入队、连接器失效订阅登记，两者均由用例显式驱动。 */
function createFakeDeps(): {
  deps: CreativeAccessDeps
  pending: PendingResolve[]
  fireInvalidate(reason?: ConnectorInvalidation): void
  unsubscribeCount(): number
  /** 登记每次解析发起前的同步钩子（用例模拟「解析即传输失效」等连接器行为）。 */
  onResolveSideEffect(fn: (() => void) | undefined): void
} {
  const pending: PendingResolve[] = []
  const invalidateListeners = new Set<(reason?: ConnectorInvalidation) => void>()
  let unsubscribed = 0
  let resolveSideEffect: (() => void) | undefined
  const deps: CreativeAccessDeps = {
    resolve: (signal) => {
      resolveSideEffect?.()
      return new Promise<{ readonly employeeId: string } | null>((resolve, reject) => {
        pending.push({
          signal,
          settle: (employee) => resolve(employee),
          fail: (error) => reject(error),
        })
      })
    },
    onConnectorInvalidate: (listener) => {
      invalidateListeners.add(listener)
      return () => {
        invalidateListeners.delete(listener)
        unsubscribed += 1
      }
    },
  }
  return {
    deps,
    pending,
    fireInvalidate: (reason) => {
      for (const listener of [...invalidateListeners]) listener(reason)
    },
    unsubscribeCount: () => unsubscribed,
    onResolveSideEffect: (fn) => { resolveSideEffect = fn },
  }
}

/** 放行微任务与一轮定时器，让在途 settle 与 setTimeout(0) 的新解析走到稳定点。 */
async function tick(): Promise<void> {
  await new Promise<void>((resolve) => { setTimeout(resolve, 0) })
  await new Promise<void>((resolve) => { setImmediate(resolve) })
}

/**
 * 轮询等待条件成立：重试与新解析走真实宏任务定时器，负载下触发时机有抖动，
 * 断言不依赖固定轮数的一次 tick。
 */
async function waitFor(check: () => boolean, description: string): Promise<void> {
  const deadline = Date.now() + 2_000
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${description}`)
    await new Promise<void>((resolve) => { setTimeout(resolve, 1) })
  }
  await tick()
}

/**
 * 受控时钟下的确定性屏障：放行微任务与检查阶段，使在途落定走到稳定点。mock
 * 定时器只随 `t.mock.timers.tick` 推进，不受此屏障影响，也不引入真实等待。
 */
async function flush(): Promise<void> {
  await Promise.resolve()
  await new Promise<void>((resolve) => { setImmediate(resolve) })
}

/**
 * 定时器排程台账：包住 mock 定时器的全局 `setTimeout` / `clearTimeout`，记账
 * 排程与销账，为「回调内卸载后绝不排新任务、在册定时器清零」提供排程证据。
 * 必须在 `t.mock.timers.enable` 之后安装、用例结束前 `restore`；句柄仍由
 * `t.mock.timers.tick` 推进，node:test 在用例结束自动还原 mock 定时器本身。
 */
function installTimerLedger(): {
  /** 累计排程数：卸载后绝不排新任务，以其不再增长为证据。 */
  scheduledCount(): number
  /** 已排程且未 clear 的定时器数：全部清零即无残留任务。 */
  liveCount(): number
  restore(): void
} {
  const mockedSchedule = globalThis.setTimeout
  const mockedClear = globalThis.clearTimeout
  const live = new Set<NodeJS.Timeout>()
  let scheduled = 0
  const schedule = ((callback: () => void, delayMs?: number) => {
    scheduled += 1
    const handle = mockedSchedule(callback, delayMs)
    live.add(handle)
    return handle
  }) as typeof mockedSchedule
  const clear = ((handle?: NodeJS.Timeout) => {
    if (handle !== undefined && handle !== null) live.delete(handle)
    mockedClear(handle)
  }) as typeof mockedClear
  globalThis.setTimeout = schedule
  globalThis.clearTimeout = clear
  return {
    scheduledCount: () => scheduled,
    liveCount: () => live.size,
    restore: () => {
      globalThis.setTimeout = mockedSchedule
      globalThis.clearTimeout = mockedClear
    },
  }
}

const employeeOf = (employeeId: string) => ({ employeeId })

test('组装即首跑：解析成功落 authorized，票据可用', async () => {
  const fake = createFakeDeps()
  const service = createCreativeAccessService(fake.deps)
  assert.equal(service.state.getSnapshot().phase, 'pending')
  assert.equal(service.current(), null)
  assert.equal(fake.pending.length, 1, '组装后恰好一次在途解析')

  fake.pending[0]?.settle(employeeOf('emp-1'))
  await tick()
  const state = service.state.getSnapshot()
  assert.equal(state.phase, 'authorized')
  assert.equal(state.employeeId, 'emp-1')
  assert.equal(state.generation, 1)
  const ticket = service.current()
  assert.notEqual(ticket, null)
  assert.equal(ticket?.employeeId, 'emp-1')
  assert.equal(ticket?.generation, 1)
  assert.equal(ticket?.isCurrent(), true)
  service.dispose()
})

test('并发合并：在途解析期间多次 refresh 只发一次请求', async () => {
  const fake = createFakeDeps()
  const service = createCreativeAccessService(fake.deps)
  service.refresh()
  service.refresh()
  assert.equal(fake.pending.length, 1, '在途未作废时 refresh 合并')

  fake.pending[0]?.settle(employeeOf('emp-1'))
  await tick()
  assert.equal(service.state.getSnapshot().phase, 'authorized')
  assert.equal(fake.pending.length, 1, '合并不产生第二次请求')
  service.dispose()
})

test('明确无权：unauthorized 不重试、无票据', async () => {
  const fake = createFakeDeps()
  const service = createCreativeAccessService(fake.deps, { retryDelays: [1, 1, 1] })
  fake.pending[0]?.settle(null)
  await tick()
  const state = service.state.getSnapshot()
  assert.equal(state.phase, 'unauthorized')
  assert.equal(state.employeeId, null)
  assert.equal(state.generation, 1)
  assert.equal(service.current(), null)
  assert.equal(fake.pending.length, 1, '仅首跑一次解析')

  await tick()
  await tick()
  assert.equal(fake.pending.length, 1, '确定性无权答案不触发自动重试')
  service.dispose()
})

test('不可判定：unavailable 带稳定原因，退避序列耗尽即停', async () => {
  const fake = createFakeDeps()
  const service = createCreativeAccessService(fake.deps, { retryDelays: [1, 1, 1] })
  fake.pending[0]?.fail(Object.assign(new Error('gate'), { code: 'workbench_not_activated' }))
  await tick()
  let state = service.state.getSnapshot()
  assert.equal(state.phase, 'unavailable')
  assert.equal(state.reason, 'workbench_not_activated')

  // 退避序列 [1,1,1]：三次重试后预算耗尽，不再发起新解析。
  for (let round = 2; round <= 4; round += 1) {
    await waitFor(() => fake.pending.length >= round, `第 ${String(round - 1)} 次重试发起新解析`)
    fake.pending[fake.pending.length - 1]?.fail(Object.assign(new Error('x'), { code: 'transport_error' }))
    await tick()
  }
  await tick()
  await tick()
  state = service.state.getSnapshot()
  assert.equal(state.phase, 'unavailable')
  assert.equal(fake.pending.length, 4, '重试预算 1+3 次后停止')
  assert.equal(service.current(), null, 'unavailable 期间无票据（暂停访问）')
  service.dispose()
})

test('重试期间落定确定性答案：立即转 authorized 并停止后续重试', async () => {
  const fake = createFakeDeps()
  const service = createCreativeAccessService(fake.deps, { retryDelays: [1, 1, 1] })
  fake.pending[0]?.fail(Object.assign(new Error('x'), { code: 'transport_error' }))
  await waitFor(() => fake.pending.length >= 2, '第一次退避重试发起')
  fake.pending[1]?.settle(employeeOf('emp-1'))
  await tick()
  assert.equal(service.state.getSnapshot().phase, 'authorized')
  assert.equal(fake.pending.length, 2, '成功后不再重试')
  await tick()
  await tick()
  assert.equal(fake.pending.length, 2)
  service.dispose()
})

test('同角色换员工：代次递增、旧票据作废、失效订阅收到通知', async () => {
  const fake = createFakeDeps()
  const service = createCreativeAccessService(fake.deps)
  fake.pending[0]?.settle(employeeOf('emp-1'))
  await tick()
  const first = service.current()
  const invalidations: number[] = []
  service.onInvalidate(() => { invalidations.push(service.state.getSnapshot().generation) })

  service.refresh()
  fake.pending[1]?.settle(employeeOf('emp-2'))
  await tick()
  const state = service.state.getSnapshot()
  assert.equal(state.phase, 'authorized')
  assert.equal(state.employeeId, 'emp-2')
  assert.equal(state.generation, 2)
  assert.equal(first?.isCurrent(), false, '旧员工票据作废')
  assert.equal(service.current()?.employeeId, 'emp-2')
  assert.deepEqual(invalidations, [2], '换员工恰好通知一次失效，代次已是新值')
  service.dispose()
})

test('凭证切换：同步作废在途与代次，再在新连接上重新解析', async () => {
  const fake = createFakeDeps()
  const service = createCreativeAccessService(fake.deps)
  fake.pending[0]?.settle(employeeOf('emp-1'))
  await tick()
  const before = service.state.getSnapshot()
  assert.equal(before.phase, 'authorized')

  // 发起一次慢解析（挂起），随后连接器失效（凭证换代）。
  service.refresh()
  assert.equal(fake.pending.length, 2)
  const inFlight = fake.pending[1]
  fake.fireInvalidate()

  // 同步段断言：不等待任何宏任务，取消已发生。
  const state = service.state.getSnapshot()
  assert.equal(state.phase, 'pending')
  assert.equal(state.employeeId, null)
  assert.equal(state.generation, before.generation + 1)
  assert.equal(inFlight?.signal.aborted, true, '在途解析被立即取消')
  assert.equal(service.current(), null)

  // 新解析在宏任务之后发出，落定新员工。
  await waitFor(() => fake.pending.length >= 3, '失效后补一次解析')
  fake.pending[2]?.settle(employeeOf('emp-2'))
  await tick()
  assert.equal(service.state.getSnapshot().employeeId, 'emp-2')
  assert.equal(service.state.getSnapshot().phase, 'authorized')
  service.dispose()
})

test('凭证切换后旧解析的迟到结果被丢弃，不覆盖新代次', async () => {
  const fake = createFakeDeps()
  const service = createCreativeAccessService(fake.deps)
  fake.pending[0]?.settle(employeeOf('emp-1'))
  await tick()
  const stale = fake.pending[0]
  service.refresh()
  const voided = fake.pending[1]
  fake.fireInvalidate()
  await waitFor(() => fake.pending.length >= 3, '失效后已补新解析')

  // 旧代次的两条结果（原首跑与被作废的 refresh）先后迟到。
  stale?.settle(employeeOf('emp-1'))
  await tick()
  voided?.settle(employeeOf('emp-1'))
  await tick()
  let state = service.state.getSnapshot()
  assert.equal(state.phase, 'pending', '迟到结果不落状态')

  fake.pending[2]?.fail(Object.assign(new Error('x'), { code: 'workbench_not_activated' }))
  await tick()
  state = service.state.getSnapshot()
  assert.equal(state.phase, 'unavailable', '新代次的不可判定答案独立生效')
  assert.equal(state.reason, 'workbench_not_activated')
  assert.equal(service.state.getSnapshot().employeeId, null, '不跨身份复用旧员工')
  service.dispose()
})

test('unavailable 落定使既有票据作废', async () => {
  const fake = createFakeDeps()
  const service = createCreativeAccessService(fake.deps, { retryDelays: [] })
  fake.pending[0]?.settle(employeeOf('emp-1'))
  await tick()
  const ticket = service.current()
  assert.notEqual(ticket, null)

  service.refresh()
  fake.pending[1]?.fail(Object.assign(new Error('x'), { code: 'workbench_unauthorized' }))
  await tick()
  assert.equal(service.state.getSnapshot().phase, 'unavailable')
  assert.equal(ticket?.isCurrent(), false)
  service.dispose()
})

test('卸载释放：abort 在途、退订连接器、refresh 与迟到结果均无副作用', async () => {
  const fake = createFakeDeps()
  const service = createCreativeAccessService(fake.deps, { retryDelays: [1, 1, 1] })
  fake.pending[0]?.settle(employeeOf('emp-1'))
  await tick()
  service.refresh()
  const inFlight = fake.pending[1]
  const snapshot = service.state.getSnapshot()
  const stateListenerCalls: number[] = []
  service.state.subscribe(() => { stateListenerCalls.push(service.state.getSnapshot().generation) })

  service.dispose()
  assert.equal(inFlight?.signal.aborted, true)
  assert.equal(fake.unsubscribeCount(), 1, '连接器失效订阅已退订')
  assert.equal(service.current(), null, '卸载后无票据')

  service.refresh()
  await tick()
  assert.equal(fake.pending.length, 2, '卸载后 refresh 不发新解析（首跑+卸载前 refresh）')

  // 连接器失效事件在退订后到达：不产生新代次、不排新解析。
  fake.fireInvalidate()
  await tick()
  assert.equal(fake.pending.length, 2)
  assert.equal(service.state.getSnapshot(), snapshot, '快照引用不变')

  inFlight?.settle(employeeOf('emp-9'))
  await tick()
  assert.equal(service.state.getSnapshot(), snapshot, '迟到的授权结果不复活状态')

  service.dispose()
  await tick()
  assert.equal(stateListenerCalls.length, 0, '卸载后状态订阅者不再收到通知')
})

test('dispose 幂等且 RETRY_DELAYS_MS 冻结', () => {
  const fake = createFakeDeps()
  const service = createCreativeAccessService(fake.deps, { retryDelays: [] })
  fake.pending[0]?.settle(null)
  service.dispose()
  service.dispose()
  assert.equal(fake.unsubscribeCount(), 1, '重复 dispose 只退订一次')
  assert.equal(Object.isFrozen(RETRY_DELAYS_MS), true)
})

test('dispose：已签发票据同步作废，失效通知恰一次且重入安全', async () => {
  const fake = createFakeDeps()
  const service = createCreativeAccessService(fake.deps)
  fake.pending[0]?.settle(employeeOf('emp-1'))
  await tick()
  const ticket = service.current()
  assert.notEqual(ticket, null)
  const invalidations: number[] = []
  service.onInvalidate(() => {
    invalidations.push(service.state.getSnapshot().generation)
    // 重入：订阅者回调内再次卸载，不得二次分发通知。
    service.dispose()
  })

  service.dispose()
  assert.equal(ticket?.isCurrent(), false, '处置前已签发的票据同步作废')
  assert.equal(invalidations.length, 1, '卸载失效通知恰一次')
  assert.equal(service.current(), null)

  service.refresh()
  const late = service.verify()
  await tick()
  await late
  assert.equal(fake.pending.length, 1, '卸载后 refresh 与 verify 均不发新解析')
  fake.fireInvalidate('credential')
  await tick()
  assert.equal(fake.pending.length, 1, '退订后连接器失效无效果')
  fake.pending[0]?.settle(employeeOf('emp-9'))
  await tick()
  assert.equal(service.state.getSnapshot().employeeId, 'emp-1', '迟到授权结果不复活状态')
})

test('连续传输失效：退避有界，预算不被失效重置', async () => {
  const fake = createFakeDeps()
  // 模拟 401 口径：每次解析一发起，连接器先传输失效，解析随即抛 workbench_unauthorized。
  fake.onResolveSideEffect(() => { fake.fireInvalidate('transport') })
  const service = createCreativeAccessService(fake.deps, { retryDelays: [1, 1, 1], resolveTimeoutMs: 200 })
  // 每个在途解析都补一发拒绝：被失效作废的解析，其迟到结果按代次自检丢弃。
  const failAll = (): void => {
    for (const entry of fake.pending) entry.fail(Object.assign(new Error('stale'), { code: 'workbench_unauthorized' }))
  }

  failAll()
  await waitFor(() => service.state.getSnapshot().phase === 'unavailable', '预算耗尽落显式暂停')
  failAll()
  await tick()
  assert.equal(fake.pending.length, 4, '首跑加预算 3 次，解析总数有界')
  const state = service.state.getSnapshot()
  assert.equal(state.phase, 'unavailable')
  assert.equal(state.reason, 'transport_error')
  service.dispose()
})

test('传输失效风暴：预算耗尽后继续推进窗口不再发起新解析', async () => {
  const fake = createFakeDeps()
  // 解析一发起即触发连接器传输失效（401 口径）：失效不断重置预算的实现会
  // 每窗口一次解析、永不停歇。
  fake.onResolveSideEffect(() => { fake.fireInvalidate('transport') })
  const service = createCreativeAccessService(fake.deps, { retryDelays: [1, 1, 1], resolveTimeoutMs: 200 })
  await waitFor(() => service.state.getSnapshot().phase === 'unavailable', '预算耗尽落显式暂停')
  const settled = fake.pending.length
  // 失效不断重置预算的实现会在此处每窗口一次解析、永不停歇。
  for (let window = 0; window < 16; window += 1) {
    await new Promise<void>((resolve) => { setTimeout(resolve, 1) })
  }
  await tick()
  assert.equal(fake.pending.length, settled, '16 个 1ms 窗口内无新解析：预算未被失效重置')
  assert.equal(fake.pending.length, 4, '解析总数恰为首跑加预算 3 次')
  assert.equal(service.state.getSnapshot().phase, 'unavailable')
  service.dispose()
})

test('卸载不重连：连接器卸载失效落显式暂停且不排解析', async () => {
  const fake = createFakeDeps()
  const service = createCreativeAccessService(fake.deps, { retryDelays: [1, 1, 1] })
  fake.pending[0]?.settle(employeeOf('emp-1'))
  await tick()
  const ticket = service.current()
  fake.fireInvalidate('dispose')
  const state = service.state.getSnapshot()
  assert.equal(state.phase, 'unavailable')
  assert.equal(state.reason, 'connector_disposed')
  assert.equal(ticket?.isCurrent(), false)
  assert.equal(service.current(), null)
  await tick()
  await tick()
  assert.equal(fake.pending.length, 1, '卸载失效不触发任何新解析')
  service.dispose()
})

test('同凭证撤权：无自动轮询，verify 即时复核出新答案', async () => {
  const fake = createFakeDeps()
  const service = createCreativeAccessService(fake.deps)
  fake.pending[0]?.settle(employeeOf('emp-1'))
  await tick()
  const first = service.current()
  assert.notEqual(first, null)

  const verdict = service.verify()
  assert.equal(fake.pending.length, 2, 'verify 发起新的严格解析')
  fake.pending[1]?.settle(null)
  assert.equal(await verdict, null, '撤权答案以 null 结束，调用方暂停')
  await tick()
  const state = service.state.getSnapshot()
  assert.equal(state.phase, 'unauthorized')
  assert.equal(state.employeeId, null)
  assert.equal(first?.isCurrent(), false, '撤权使既有票据作废')
  assert.equal(service.current(), null)

  for (let round = 0; round < 20; round += 1) await tick()
  assert.equal(fake.pending.length, 2, 'unauthorized 后无自动长期轮询')

  const next = service.verify()
  assert.equal(fake.pending.length, 3, '下一次敏感操作前的 verify 再次严格解析')
  fake.pending[2]?.settle(employeeOf('emp-1'))
  const ticket = await next
  assert.equal(ticket?.employeeId, 'emp-1')
  assert.equal(ticket?.isCurrent(), true, '恢复授权后 verify 返回当前代次新票据')
  assert.equal(service.state.getSnapshot().generation, ticket?.generation)
  service.dispose()
})

test('verify 按当前代次合并：并发与 refresh 共享一次解析', async () => {
  const fake = createFakeDeps()
  const service = createCreativeAccessService(fake.deps)
  fake.pending[0]?.settle(employeeOf('emp-1'))
  await tick()
  service.refresh()
  assert.equal(fake.pending.length, 2)
  const first = service.verify()
  const second = service.verify()
  assert.equal(fake.pending.length, 2, 'verify 合并在途解析，不新增请求')

  fake.pending[1]?.settle(employeeOf('emp-2'))
  const ticketA = await first
  const ticketB = await second
  assert.equal(ticketA?.employeeId, 'emp-2')
  assert.equal(ticketB?.generation, ticketA?.generation, '并发 verify 拿到同一代次票据')
  assert.equal(ticketA?.isCurrent(), true)
  assert.equal(service.state.getSnapshot().generation, ticketA?.generation)

  const soloFirst = service.verify()
  const soloSecond = service.verify()
  assert.equal(fake.pending.length, 3, '无在途时并发 verify 只发一次解析')
  fake.pending[2]?.settle(employeeOf('emp-2'))
  const soloA = await soloFirst
  const soloB = await soloSecond
  assert.equal(soloA?.employeeId, 'emp-2')
  assert.equal(soloA?.generation, service.state.getSnapshot().generation)
  assert.equal(soloB?.generation, soloA?.generation)
  service.dispose()
})

test('verify 等待中的失效与卸载以 null 结束，不返回跨代票据', async () => {
  const fake = createFakeDeps()
  const service = createCreativeAccessService(fake.deps)
  fake.pending[0]?.settle(employeeOf('emp-1'))
  await tick()
  const stale = service.current()
  const pending1 = service.verify()
  assert.equal(fake.pending.length, 2)
  fake.fireInvalidate('credential')
  assert.equal(await pending1, null, '失效作废在途解析，verify 以 null 结束')

  await waitFor(() => fake.pending.length >= 3, '失效后补一次解析')
  fake.pending[2]?.settle(employeeOf('emp-2'))
  await tick()
  assert.equal(service.current()?.employeeId, 'emp-2')
  assert.equal(stale?.isCurrent(), false, '旧票据不因新解析复活')

  const pending2 = service.verify()
  assert.equal(fake.pending.length, 4)
  service.dispose()
  assert.equal(await pending2, null, '卸载立即结束挂起的 verify')
})

test('verify 对悬挂解析有界：超时落 unavailable 并按退避复核', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const fake = createFakeDeps()
  const service = createCreativeAccessService(fake.deps, { retryDelays: [5], resolveTimeoutMs: 5 })
  try {
    const verdict = service.verify()
    t.mock.timers.tick(5)
    assert.equal(await verdict, null, '悬挂解析超时后 verify 以 null 结束，不永久挂起')
    const state = service.state.getSnapshot()
    assert.equal(state.phase, 'unavailable')
    assert.equal(state.reason, 'resolve_timeout')

    // 受控时钟推进退避后重试解析在册：落定重试不与其解析超时赛跑。
    t.mock.timers.tick(5)
    assert.equal(fake.pending.length, 2, '退避复核发起')
    fake.pending[1]?.settle(employeeOf('emp-1'))
    await flush()
    assert.equal(service.state.getSnapshot().phase, 'authorized', '超时不随 verify 跟随，退避复核独立恢复')
    assert.equal(fake.pending[0]?.signal.aborted, true, '超时时在途解析被取消')
  } finally {
    service.dispose()
  }
})

test('dispose 释放悬挂解析：超时与退避 timer 不再驱动任何后续', async () => {
  const fake = createFakeDeps()
  const service = createCreativeAccessService(fake.deps, { retryDelays: [5], resolveTimeoutMs: 5 })
  const pending = service.verify()
  assert.equal(fake.pending.length, 1)
  service.dispose()
  assert.equal(await pending, null, '卸载立即结束挂起的 verify')
  // 推进超过解析超时与退避预算：timer 已随作废释放，无迟到落定或新解析。
  await new Promise<void>((resolve) => { setTimeout(resolve, 20) })
  await tick()
  assert.equal(fake.pending.length, 1, '卸载后超时与退避 timer 均不驱动新解析')
  assert.equal(service.state.getSnapshot().phase, 'pending', '卸载不落新状态')
})

test('失效通知内重入失效收敛：订阅者各恰一次，代次单调', async () => {
  const fake = createFakeDeps()
  const service = createCreativeAccessService(fake.deps)
  fake.pending[0]?.settle(employeeOf('emp-1'))
  await tick()
  const before = service.state.getSnapshot().generation
  let calls = 0
  service.onInvalidate(() => {
    calls += 1
    if (calls === 1) fake.fireInvalidate('credential')
  })

  fake.fireInvalidate('credential')
  assert.equal(calls, 1, '通知回调内重入失效不再递归分发')
  assert.equal(service.state.getSnapshot().generation, before + 1, '重入失效不额外递增代次')
  assert.equal(service.state.getSnapshot().phase, 'pending')
  service.dispose()
})

test('失效原因分流：凭证换代立即快速复核，传输失效走退避', async () => {
  const fake = createFakeDeps()
  const service = createCreativeAccessService(fake.deps, { retryDelays: [3] })
  fake.pending[0]?.settle(employeeOf('emp-1'))
  await tick()

  fake.fireInvalidate('credential')
  await waitFor(() => fake.pending.length >= 2, '凭证换代后立即发起新解析')
  fake.pending[1]?.settle(employeeOf('emp-2'))
  await tick()
  assert.equal(service.current()?.employeeId, 'emp-2')

  fake.fireInvalidate('transport')
  const before = fake.pending.length
  assert.equal(service.state.getSnapshot().phase, 'pending')
  await waitFor(() => fake.pending.length >= before + 1, '传输失效按退避复核')
  fake.pending[fake.pending.length - 1]?.settle(employeeOf('emp-2'))
  await tick()
  assert.equal(service.state.getSnapshot().phase, 'authorized', '退避复核落定恢复授权')
  service.dispose()
})

test('verify 超时优先：abort 引发的迟到授权值按 resolve_timeout 结算，不授予', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const ledger = installTimerLedger()
  const service = createCreativeAccessService({
    // 解析在 abort 时回授有效员工：超时已先落定，迟到值一律不可用。
    resolve: (signal) => new Promise((resolve) => { signal.addEventListener('abort', () => resolve(employeeOf('emp-9'))) }),
    onConnectorInvalidate: () => () => {},
  }, { resolveTimeoutMs: 5, retryDelays: [] })
  try {
    const verdict = service.verify()
    t.mock.timers.tick(5)
    assert.equal(await verdict, null, '超时优先：迟到授权值不授予票据')
    const state = service.state.getSnapshot()
    assert.equal(state.phase, 'unavailable')
    assert.equal(state.reason, 'resolve_timeout')
    assert.equal(state.employeeId, null)
    assert.equal(service.current(), null)
    assert.equal(ledger.liveCount(), 0, '结算后无残留定时器')
  } finally {
    service.dispose()
    ledger.restore()
  }
})

test('verify 超时作废旧代次：迟到同员工值不恢复旧票据', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const ledger = installTimerLedger()
  const fake = createFakeDeps()
  let resolver: CreativeAccessDeps['resolve'] = fake.deps.resolve
  const service = createCreativeAccessService(
    { resolve: (signal) => resolver(signal), onConnectorInvalidate: fake.deps.onConnectorInvalidate },
    { resolveTimeoutMs: 5, retryDelays: [] },
  )
  try {
    fake.pending[0]?.settle(employeeOf('emp-1'))
    await flush()
    const stale = service.current()
    assert.notEqual(stale, null)

    // 第二次解析在 abort 时回授同一员工：超时必须作废旧代次，而非复用旧授权。
    resolver = (signal) => new Promise((resolve) => { signal.addEventListener('abort', () => resolve(employeeOf('emp-1'))) })
    const verdict = service.verify()
    t.mock.timers.tick(5)
    assert.equal(await verdict, null, '超时后迟到的同员工值不返回票据')
    const state = service.state.getSnapshot()
    assert.equal(state.phase, 'unavailable')
    assert.equal(state.reason, 'resolve_timeout')
    assert.equal(state.generation, 2, '超时递增代次，旧票据随之作废')
    assert.equal(stale?.isCurrent(), false, '旧票据不因迟到同员工值复活')
    assert.equal(service.current(), null, '不恢复旧票据')
    assert.equal(ledger.liveCount(), 0)
  } finally {
    service.dispose()
    ledger.restore()
  }
})

test('verify 超时优先：abort 引发的放弃式 null 与 reject 均按 resolve_timeout 结算', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const ledger = installTimerLedger()
  try {
    // 放弃式 null 源于取消而非明确无权答案：超时已先落定，按不可判定结算。
    const nullService = createCreativeAccessService({
      resolve: (signal) => new Promise((resolve) => { signal.addEventListener('abort', () => resolve(null)) }),
      onConnectorInvalidate: () => () => {},
    }, { resolveTimeoutMs: 5, retryDelays: [] })
    const nullVerdict = nullService.verify()
    t.mock.timers.tick(5)
    assert.equal(await nullVerdict, null)
    const nullState = nullService.state.getSnapshot()
    assert.equal(nullState.phase, 'unavailable', '放弃式 null 不落 unauthorized')
    assert.equal(nullState.reason, 'resolve_timeout')
    nullService.dispose()

    // abort 引发的拒绝：按超时而非拒绝稳定码结算。
    const rejectService = createCreativeAccessService({
      resolve: (signal) => {
        const gate = Promise.withResolvers<{ readonly employeeId: string } | null>()
        signal.addEventListener('abort', () => { gate.reject(Object.assign(new Error('aborted'), { code: 'workbench_unauthorized' })) })
        return gate.promise
      },
      onConnectorInvalidate: () => () => {},
    }, { resolveTimeoutMs: 5, retryDelays: [] })
    const rejectVerdict = rejectService.verify()
    t.mock.timers.tick(5)
    assert.equal(await rejectVerdict, null)
    const rejectState = rejectService.state.getSnapshot()
    assert.equal(rejectState.phase, 'unavailable')
    assert.equal(rejectState.reason, 'resolve_timeout', 'abort 引发的拒绝按超时结算')
    rejectService.dispose()
    assert.equal(ledger.liveCount(), 0)
  } finally {
    ledger.restore()
  }
})

test('失效回调内卸载：传输失效不排任何新定时器', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const ledger = installTimerLedger()
  const fake = createFakeDeps()
  const service = createCreativeAccessService(fake.deps, { retryDelays: [1000] })
  try {
    fake.pending[0]?.settle(employeeOf('emp-1'))
    await flush()
    assert.equal(ledger.liveCount(), 0, '授权落定后在册定时器清零')
    assert.equal(ledger.scheduledCount(), 1, '仅首跑解析的超时定时器')

    service.onInvalidate(() => { service.dispose() })
    fake.fireInvalidate('transport')
    const state = service.state.getSnapshot()
    assert.equal(state.phase, 'pending', '传输失效已作废授权代次')
    assert.equal(ledger.liveCount(), 0, '回调内卸载后不残留重试定时器')
    assert.equal(ledger.scheduledCount(), 1, '卸载后不排任何新定时器')

    t.mock.timers.tick(10_000)
    await flush()
    assert.equal(fake.pending.length, 1, '卸载后退避定时器不发起新解析')
    assert.equal(ledger.liveCount(), 0)
    assert.equal(ledger.scheduledCount(), 1)
    assert.equal(service.state.getSnapshot(), state, '卸载后快照引用稳定')
    assert.equal(service.current(), null)
  } finally {
    service.dispose()
    ledger.restore()
  }
})

test('失效回调内卸载：凭证换代不排任何新定时器', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const ledger = installTimerLedger()
  const fake = createFakeDeps()
  const service = createCreativeAccessService(fake.deps, { retryDelays: [1000] })
  try {
    fake.pending[0]?.settle(employeeOf('emp-1'))
    await flush()
    assert.equal(ledger.liveCount(), 0)
    assert.equal(ledger.scheduledCount(), 1, '仅首跑解析的超时定时器')

    service.onInvalidate(() => { service.dispose() })
    fake.fireInvalidate('credential')
    const state = service.state.getSnapshot()
    assert.equal(state.phase, 'pending', '凭证换代已作废授权代次')
    assert.equal(ledger.liveCount(), 0, '回调内卸载后不残留快速复核定时器')
    assert.equal(ledger.scheduledCount(), 1, '卸载后不排任何新定时器')

    t.mock.timers.tick(10_000)
    await flush()
    assert.equal(fake.pending.length, 1, '卸载后快速复核定时器不发起新解析')
    assert.equal(ledger.liveCount(), 0)
    assert.equal(ledger.scheduledCount(), 1)
    assert.equal(service.state.getSnapshot(), state, '卸载后快照引用稳定')
    assert.equal(service.current(), null)
  } finally {
    service.dispose()
    ledger.restore()
  }
})

test('失效回调内卸载：显式 verify 拒绝不排任何新定时器', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const ledger = installTimerLedger()
  const fake = createFakeDeps()
  const service = createCreativeAccessService(fake.deps, { retryDelays: [1000] })
  try {
    fake.pending[0]?.settle(employeeOf('emp-1'))
    await flush()
    service.onInvalidate(() => { service.dispose() })
    const rejected = service.verify()
    assert.equal(fake.pending.length, 2)
    fake.pending[1]?.fail(Object.assign(new Error('x'), { code: 'workbench_unauthorized' }))
    assert.equal(await rejected, null)
    const state = service.state.getSnapshot()
    assert.equal(state.phase, 'unavailable')
    assert.equal(state.reason, 'workbench_unauthorized')
    assert.equal(ledger.liveCount(), 0, '拒绝结算且回调内卸载后无在册定时器')
    assert.equal(ledger.scheduledCount(), 2, '两次解析各一个超时定时器，无自动重试排程')

    t.mock.timers.tick(10_000)
    await flush()
    assert.equal(fake.pending.length, 2, '卸载后退避定时器不发起新解析')
    assert.equal(ledger.liveCount(), 0)
    assert.equal(ledger.scheduledCount(), 2)
  } finally {
    service.dispose()
    ledger.restore()
  }
})

test('失效回调内的显式 verify 单飞：传输失效的旧续段退避不作废新解析', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const ledger = installTimerLedger()
  const fake = createFakeDeps()
  const service = createCreativeAccessService(fake.deps, { retryDelays: [1000] })
  try {
    fake.pending[0]?.settle(employeeOf('emp-1'))
    await flush()
    let probe: Promise<CreativeAccessTicket | null> | undefined
    let probeOutcome: 'pending' | CreativeAccessTicket | null = 'pending'
    const unsubscribe = service.onInvalidate(() => {
      unsubscribe()
      probe = service.verify()
      void probe.then((ticket) => { probeOutcome = ticket })
    })
    fake.fireInvalidate('transport')
    assert.notEqual(probe, undefined, '失效回调内已发起新显式复核')
    const probeAttempt = fake.pending[1]
    assert.notEqual(probeAttempt, undefined)
    const state = service.state.getSnapshot()
    assert.equal(state.phase, 'pending')
    assert.equal(ledger.scheduledCount(), 2, '旧续段未排退避：仅两次解析的超时定时器')
    assert.equal(ledger.liveCount(), 1, '仅新解析的超时定时器在册')

    t.mock.timers.tick(1001)
    await flush()
    assert.equal(probeOutcome, 'pending', '旧续段退避不作废新显式复核')
    assert.equal(fake.pending.length, 2, '旧续段未额外启动解析')
    assert.equal(probeAttempt?.signal.aborted, false, '新解析未被作废取消')
    assert.equal(service.state.getSnapshot(), state, '旧续段不覆写新状态')
    assert.equal(ledger.scheduledCount(), 2)
    assert.equal(ledger.liveCount(), 1, '新解析的超时定时器仍在册')

    probeAttempt?.settle(employeeOf('emp-2'))
    const ticket = await probe
    assert.equal(ticket?.employeeId, 'emp-2')
    assert.equal(ticket?.isCurrent(), true, '新显式复核完成并签发当前票据')
    assert.equal(service.state.getSnapshot().employeeId, 'emp-2')
    assert.equal(ledger.liveCount(), 0)
  } finally {
    service.dispose()
    ledger.restore()
  }
})

test('失效回调内的显式 verify 单飞：凭证快速复核不作废新解析', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const ledger = installTimerLedger()
  const fake = createFakeDeps()
  const service = createCreativeAccessService(fake.deps, { retryDelays: [1000] })
  try {
    fake.pending[0]?.settle(employeeOf('emp-1'))
    await flush()
    let probe: Promise<CreativeAccessTicket | null> | undefined
    let probeOutcome: 'pending' | CreativeAccessTicket | null = 'pending'
    const unsubscribe = service.onInvalidate(() => {
      unsubscribe()
      probe = service.verify()
      void probe.then((ticket) => { probeOutcome = ticket })
    })
    fake.fireInvalidate('credential')
    assert.notEqual(probe, undefined, '失效回调内已发起新显式复核')
    const probeAttempt = fake.pending[1]
    assert.notEqual(probeAttempt, undefined)
    const state = service.state.getSnapshot()
    assert.equal(state.phase, 'pending')
    assert.equal(state.generation, 2)
    assert.equal(ledger.scheduledCount(), 2, '旧续段未排快速复核：仅两次解析的超时定时器')
    assert.equal(ledger.liveCount(), 1)

    t.mock.timers.tick(1001)
    await flush()
    assert.equal(probeOutcome, 'pending', '旧续段快速复核不作废新显式复核')
    assert.equal(fake.pending.length, 2, '旧续段未额外启动解析')
    assert.equal(probeAttempt?.signal.aborted, false, '新解析未被作废取消')
    assert.equal(service.state.getSnapshot(), state, '旧续段不覆写新状态')
    assert.equal(ledger.scheduledCount(), 2)
    assert.equal(ledger.liveCount(), 1)

    probeAttempt?.settle(employeeOf('emp-2'))
    const ticket = await probe
    assert.equal(ticket?.employeeId, 'emp-2')
    assert.equal(ticket?.isCurrent(), true, '新显式复核完成并签发当前票据')
    assert.equal(service.state.getSnapshot().employeeId, 'emp-2')
    assert.equal(ledger.liveCount(), 0)
  } finally {
    service.dispose()
    ledger.restore()
  }
})

test('失效回调内的显式 verify 单飞：拒绝续段的退避不作废新解析', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const ledger = installTimerLedger()
  const fake = createFakeDeps()
  const service = createCreativeAccessService(fake.deps, { retryDelays: [1000] })
  try {
    fake.pending[0]?.settle(employeeOf('emp-1'))
    await flush()
    let probe: Promise<CreativeAccessTicket | null> | undefined
    let probeOutcome: 'pending' | CreativeAccessTicket | null = 'pending'
    const unsubscribe = service.onInvalidate(() => {
      unsubscribe()
      probe = service.verify()
      void probe.then((ticket) => { probeOutcome = ticket })
    })
    const trigger = service.verify()
    assert.equal(fake.pending.length, 2)
    fake.pending[1]?.fail(Object.assign(new Error('x'), { code: 'workbench_unauthorized' }))
    assert.equal(await trigger, null, '触发复核按失效以 null 结束')
    assert.notEqual(probe, undefined, '失效回调内已发起新显式复核')
    const probeAttempt = fake.pending[2]
    const state = service.state.getSnapshot()
    assert.equal(state.phase, 'unavailable')
    assert.equal(state.reason, 'workbench_unauthorized')
    assert.equal(ledger.scheduledCount(), 3, '旧续段退避未排程：仅三次解析的超时定时器')
    assert.equal(ledger.liveCount(), 1, '仅新解析的超时定时器在册')

    t.mock.timers.tick(1001)
    await flush()
    assert.equal(probeOutcome, 'pending', '旧续段退避不作废新显式复核')
    assert.equal(fake.pending.length, 3, '旧续段未额外启动解析')
    assert.equal(probeAttempt?.signal.aborted, false, '新解析未被作废取消')
    assert.equal(service.state.getSnapshot(), state, '旧续段不覆写新状态')
    assert.equal(ledger.scheduledCount(), 3)
    assert.equal(ledger.liveCount(), 1)

    probeAttempt?.settle(employeeOf('emp-2'))
    const ticket = await probe
    assert.equal(ticket?.employeeId, 'emp-2')
    assert.equal(ticket?.isCurrent(), true, '新显式复核完成并签发当前票据')
    assert.equal(service.state.getSnapshot().phase, 'authorized')
    assert.equal(ledger.liveCount(), 0)
  } finally {
    service.dispose()
    ledger.restore()
  }
})

test('settle 同结果：快照引用稳定且不重复通知', async () => {
  const fake = createFakeDeps()
  const service = createCreativeAccessService(fake.deps)
  fake.pending[0]?.settle(null)
  await tick()
  const snapshot = service.state.getSnapshot()
  assert.equal(snapshot.phase, 'unauthorized')
  let notifications = 0
  service.state.subscribe(() => { notifications += 1 })

  // 同一确定性答案再次复核：内容不变则复用同一快照引用，订阅者无通知。
  const verdict = service.verify()
  fake.pending[1]?.settle(null)
  assert.equal(await verdict, null)
  await tick()
  assert.equal(service.state.getSnapshot(), snapshot, '同结果复核复用同一快照引用')
  assert.equal(notifications, 0, '同结果不重复广播状态')
  assert.equal(service.state.getSnapshot().generation, snapshot.generation)

  // 连接器重复的确定性失效同口径：引用与代次不变。
  fake.fireInvalidate('dispose')
  const paused = service.state.getSnapshot()
  assert.equal(paused.phase, 'unavailable')
  fake.fireInvalidate('dispose')
  await tick()
  assert.equal(service.state.getSnapshot(), paused, '重复的确定性失效不换快照引用')
  assert.equal(notifications, 1, '仅首次失效通知状态订阅者')
  service.dispose()
})

test('授权结算回调内卸载：首次授权前的 verify 与同次等待者以 null 结束', async () => {
  let employeeId = 'alpha'
  const service = createCreativeAccessService({
    resolve: async () => ({ employeeId }),
    onConnectorInvalidate: () => () => {},
  })
  // 首次授权完成前订阅卸载：失效通知在授权落定的同步段内触发，卸载发生在
  // run 结算续段中，verify 不得再签发非空票据。
  service.onInvalidate(() => { service.dispose() })
  const solo = service.verify()
  const merged = service.verify()
  assert.equal(await solo, null, '结算续段内已卸载，verify 以 null 结束')
  assert.equal(await merged, null, '同次合并等待者共享同一次结算，同为 null')
  assert.equal(service.current(), null)
})

test('授权结算回调内卸载：换员工落定触发的卸载使新 verify 以 null 结束', async () => {
  let employeeId = 'alpha'
  const service = createCreativeAccessService({
    resolve: async () => ({ employeeId }),
    onConnectorInvalidate: () => () => {},
  })
  const first = await service.verify()
  assert.equal(first?.employeeId, 'alpha')
  assert.equal(first?.isCurrent(), true, '首次授权票据在卸载前有效')

  employeeId = 'beta'
  service.onInvalidate(() => { service.dispose() })
  const solo = service.verify()
  const merged = service.verify()
  assert.equal(await solo, null, '换员工落定的失效回调内卸载，verify 以 null 结束')
  assert.equal(await merged, null, '同次合并等待者共享同一次结算，同为 null')
  assert.equal(service.current(), null)
})
