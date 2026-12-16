/**
 * client 半 apply 的凭证事件接线：启动期解析一次；`credentials/reference-updated`
 * 只在 ref 是激活 key 时触发重解析，其他 ref 不触发。
 * 运行：`node --test tests/client-apply.test.ts`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { ACCESS_CREDENTIAL_REF } from '@yootun/dsh-client-ui-access/src/access-constants.ts'
import { apply, inject, name } from '../src/client/index.ts'

/** 让 fiber 启动、effect 与在途解析跑完（setTimeout 被 mock 时 setImmediate 仍真实）。 */
async function flush(): Promise<void> {
  for (let index = 0; index < 8; index += 1) await new Promise<void>((resolve) => { setImmediate(resolve) })
}

test('apply：启动解析一次，仅激活 key 的 reference-updated 触发重解析', async () => {
  const originalFetch = globalThis.fetch
  let resolved = 0
  const fakeFetch: typeof fetch = async () => {
    resolved += 1
    return new Response(
      JSON.stringify({ status: 'ready', data: { mode: 'unrestricted', workbenches: null, reason: 'ok' } }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  }
  globalThis.fetch = fakeFetch
  const listeners: Array<(ref: string) => void> = []
  let unsubscribed = 0
  const ctx = new Context()
  ctx.provide('remote', {
    $on: (_event: string, listener: (ref: string) => void) => {
      listeners.push(listener)
      return () => { unsubscribed += 1 }
    },
  })
  const fiber = ctx.plugin({ name, inject, apply })
  try {
    await fiber
    await flush()
    assert.equal(resolved, 1, '启动期解析一次')
    assert.equal(listeners.length, 1, '订阅一次凭证事件')
    listeners[0]?.('DEEPSEEK_API_KEY')
    await flush()
    assert.equal(resolved, 1, '其他 ref 不触发重解析')
    listeners[0]?.(ACCESS_CREDENTIAL_REF)
    await flush()
    assert.equal(resolved, 2, '激活 key 变化后重解析')
  } finally {
    globalThis.fetch = originalFetch
    await fiber.dispose()
  }
  assert.equal(unsubscribed, 1, '插件卸载时释放凭证事件订阅')
  const settled = resolved
  listeners[0]?.(ACCESS_CREDENTIAL_REF)
  await flush()
  assert.equal(resolved, settled, '卸载后的迟到事件不再触发解析')
})

/** 同源响应信封：Host 路由恒以 `{ status: 'ready', data }` 应答；HTTP 状态可注入以覆盖矛盾响应。 */
function readyEnvelope(data: unknown, httpStatus = 200): Response {
  return new Response(JSON.stringify({ status: 'ready', data }), { status: httpStatus, headers: { 'content-type': 'application/json' } })
}

/** 业务 status 可注入的信封（HTTP 200）：覆盖 pending / unavailable 等非 ready 业务状态。 */
function envelopeWithStatus(status: string, data: unknown, httpStatus = 200): Response {
  return new Response(JSON.stringify({ status, data }), { status: httpStatus, headers: { 'content-type': 'application/json' } })
}

test('apply：同源响应在边界严格核验，坏证据撤销 creative、旧面板保持授权且不抛', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const originalFetch = globalThis.fetch
  const employee = { employeeId: 'alpha', account: 'a', displayName: 'A' }
  const granted = { mode: 'restricted', workbenches: ['creative', 'hr'], reason: 'ok', employee, creative: { kind: 'granted', employeeId: 'alpha' } }
  // 甲之后依次为：理由异常且缺投影、授权员工与身份不一致、集合混入非契约项、
  // 投影为 null、投影缺失载荷、mode 非法载荷、缺 data 信封；最后回到缺投影但
  // reason ok + 纯净集合 + 员工的兼容形态验证恢复。
  const script: unknown[] = [
    granted,
    { mode: 'restricted', workbenches: ['creative', 'hr'], reason: 'no_role', employee },
    { mode: 'restricted', workbenches: ['creative', 'hr'], reason: 'ok', employee, creative: { kind: 'granted', employeeId: 'beta' } },
    { mode: 'restricted', workbenches: ['creative', 'hr', null], reason: 'ok', employee, creative: { kind: 'granted', employeeId: 'alpha' } },
    { mode: 'restricted', workbenches: ['creative', 'hr'], reason: 'ok', employee, creative: null },
    { mode: 'restricted', workbenches: ['creative', 'hr'], reason: 'ok' },
    { mode: 'open', workbenches: null, reason: 'ok', employee, creative: { kind: 'granted', employeeId: 'alpha' } },
    undefined,
    { mode: 'restricted', workbenches: ['creative', 'hr'], reason: 'ok', employee },
  ]
  let served = 0
  globalThis.fetch = async () => {
    const data = script[served]
    served += 1
    return readyEnvelope(data)
  }
  const ctx = new Context()
  ctx.provide('remote', { $on: (_event: string, _listener: (ref: string) => void) => () => undefined })
  const fiber = ctx.plugin({ name, inject, apply })
  const creative: number[] = []
  const hr: number[] = []
  let stopCreative: () => void = () => undefined
  let stopHr: () => void = () => undefined
  try {
    await fiber
    await flush()
    const access = ctx.yootunWorkbenchAccess
    stopCreative = access.whileAllowed('creative', () => { creative.push(1); return () => { creative.push(-1) } })
    stopHr = access.whileAllowed('hr', () => { hr.push(1); return () => { hr.push(-1) } })
    assert.deepEqual(creative, [1], '甲：明确授权注册 creative')
    assert.deepEqual(hr, [1], '甲：旧面板注册')

    await access.refresh()
    assert.deepEqual(creative, [1, -1], '理由异常（no_role）且缺投影：缺少明确授权证据，撤销')
    assert.equal(access.isAllowed('creative'), false)
    assert.deepEqual(hr, [1], '旧面板不受影响')

    await access.refresh()
    assert.deepEqual(creative, [1, -1], '授权员工 beta 与 employee alpha 身份不一致：不注册')
    assert.equal(access.isAllowed('creative'), false)

    await access.refresh()
    assert.deepEqual(creative, [1, -1], '集合混入 null：不得过滤后洗白为合法 creative')
    assert.equal(access.isAllowed('creative'), false)
    assert.equal(access.isAllowed('hr'), true, '旧面板不受集合坏项影响')

    await access.refresh()
    assert.deepEqual(creative, [1, -1], 'creative 投影为 null：收敛不可判定，不抛异常')
    assert.equal(access.isAllowed('creative'), false)

    await access.refresh()
    assert.deepEqual(creative, [1, -1], '缺 employee 投影：无明确授权证据，撤销')

    await access.refresh()
    assert.deepEqual(creative, [1, -1], 'mode 非法载荷：不可判定')
    assert.equal(access.isAllowed('creative'), false)
    assert.equal(access.isAllowed('hr'), true, '坏载荷沿用旧授权：旧面板保持注册')
    assert.equal(access.state.getSnapshot().status, 'unavailable', '坏载荷按不可用投影并退避复核')

    await access.refresh()
    assert.deepEqual(creative, [1, -1], '缺 data 信封：不可判定，不抛异常')

    await access.refresh()
    assert.deepEqual(creative, [1, -1, 1], '缺投影但 reason ok + 纯净集合 + 可信员工：回退口径恢复注册')
    assert.equal(access.isAllowed('creative'), true)
    assert.deepEqual(hr, [1], '恢复后旧面板保持注册')
    assert.equal(access.state.getSnapshot().status, 'restricted')
  } finally {
    globalThis.fetch = originalFetch
    stopCreative()
    stopHr()
    await fiber.dispose()
  }
})

/** 激活后 Host 在门禁就绪前后的两种应答。 */
function accessEnvelope(answer: 'not_activated' | 'ok'): Response {
  const data = answer === 'ok'
    ? { mode: 'restricted', workbenches: ['hr'], reason: 'ok', employee: { employeeId: 'e1', account: 'a1', displayName: '员工一' } }
    : { mode: 'unrestricted', workbenches: null, reason: 'workbench_not_activated' }
  return new Response(JSON.stringify({ status: 'ready', data }), { status: 200, headers: { 'content-type': 'application/json' } })
}

test('apply：激活后门禁尚未就绪时，凭证事件触发的解析按退避复核到员工', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const originalFetch = globalThis.fetch
  let resolved = 0
  const fakeFetch: typeof fetch = async () => {
    resolved += 1
    return accessEnvelope(resolved <= 2 ? 'not_activated' : 'ok')
  }
  globalThis.fetch = fakeFetch
  const listeners: Array<(ref: string) => void> = []
  const ctx = new Context()
  ctx.provide('remote', {
    $on: (_event: string, listener: (ref: string) => void) => { listeners.push(listener); return () => undefined },
  })
  const fiber = ctx.plugin({ name, inject, apply })
  try {
    await fiber
    await flush()
    assert.equal(resolved, 1)
    assert.equal(ctx.yootunWorkbenchAccess.employee?.getSnapshot(), null)
    listeners[0]?.(ACCESS_CREDENTIAL_REF)
    await flush()
    assert.equal(resolved, 2, '凭证事件触发一次解析')
    assert.equal(ctx.yootunWorkbenchAccess.employee?.getSnapshot(), null, '门禁尚未就绪时没有员工')
    t.mock.timers.tick(1_000)
    await flush()
    assert.equal(resolved, 3, '1s 后自动复核')
    assert.deepEqual(ctx.yootunWorkbenchAccess.employee?.getSnapshot(), { employeeId: 'e1', account: 'a1', displayName: '员工一' })
  } finally {
    globalThis.fetch = originalFetch
    await fiber.dispose()
  }
})

test('apply：创作台授权只信任 HTTP 200 且信封 status ready，矛盾响应撤销注册、旧面板兼容', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const originalFetch = globalThis.fetch
  const employee = { employeeId: 'alpha', account: 'a', displayName: 'A' }
  const granted = { mode: 'restricted', workbenches: ['creative', 'hr'], reason: 'ok', employee, creative: { kind: 'granted', employeeId: 'alpha' } }
  // 每组先恢复有效授权再喂矛盾响应：合法 data 搭配非 ready 信封（HTTP 200），或
  // ready 信封搭配非 200 HTTP 状态（401 / 503 / 201），都不得成为创作台授权依据。
  const script: Array<{ respond: () => Response; revoked: boolean; label: string }> = [
    { respond: () => readyEnvelope(granted), revoked: false, label: '甲：200 + ready 授权注册' },
    { respond: () => envelopeWithStatus('pending', granted), revoked: true, label: '200 + status pending：矛盾信封不授权' },
    { respond: () => readyEnvelope(granted), revoked: false, label: '恢复' },
    { respond: () => envelopeWithStatus('unavailable', granted), revoked: true, label: '200 + status unavailable：矛盾信封不授权' },
    { respond: () => readyEnvelope(granted), revoked: false, label: '恢复' },
    { respond: () => readyEnvelope(granted, 401), revoked: true, label: '401 + status ready：非 200 不授权' },
    { respond: () => readyEnvelope(granted), revoked: false, label: '恢复' },
    { respond: () => readyEnvelope(granted, 503), revoked: true, label: '503 + status ready：非 200 不授权' },
    { respond: () => readyEnvelope(granted), revoked: false, label: '恢复' },
    { respond: () => readyEnvelope(granted, 201), revoked: true, label: '201 + status ready：仅信任精确 200' },
    { respond: () => readyEnvelope(granted), revoked: false, label: '恢复后保持注册' },
  ]
  let served = 0
  globalThis.fetch = async () => {
    const step = script[served]
    served += 1
    if (step === undefined) throw new Error('脚本越界：解析次数超出计划项数')
    return step.respond()
  }
  const ctx = new Context()
  ctx.provide('remote', { $on: (_event: string, _listener: (ref: string) => void) => () => undefined })
  const fiber = ctx.plugin({ name, inject, apply })
  const creative: number[] = []
  const hr: number[] = []
  let stopCreative: () => void = () => undefined
  let stopHr: () => void = () => undefined
  try {
    await fiber
    await flush()
    const access = ctx.yootunWorkbenchAccess
    stopCreative = access.whileAllowed('creative', () => { creative.push(1); return () => { creative.push(-1) } })
    stopHr = access.whileAllowed('hr', () => { hr.push(1); return () => { hr.push(-1) } })
    assert.deepEqual(creative, [1], '初始有效授权注册 creative（启动解析已消费甲）')
    assert.deepEqual(hr, [1], '旧面板注册')
    for (const step of script.slice(1)) {
      await access.refresh()
      assert.equal(access.isAllowed('creative'), !step.revoked, `${step.label}：isAllowed ${step.revoked ? '撤销' : '允许'}`)
      assert.equal(creative.length % 2 === (step.revoked ? 0 : 1), true, `${step.label}：注册寿命${step.revoked ? '注销' : '在册'}`)
      assert.equal(access.isAllowed('hr'), true, `${step.label}：HR 旧面板兼容不受影响`)
      assert.equal(hr.length % 2 === 1, true, `${step.label}：HR 注册保持`)
    }
    assert.equal(served, script.length, '每组恰好消费一项脚本')
  } finally {
    globalThis.fetch = originalFetch
    stopCreative()
    stopHr()
    await fiber.dispose()
  }
})

test('apply：员工展示字段在同源边界安全投影，非法员工 ID 仍拒绝', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const originalFetch = globalThis.fetch
  /** 组装 granted 载荷；员工投影逐项注入坏值（creative 投影 id 缺省 alpha，坏 id 用例可指定与员工一致的原值）。 */
  const granted = (employee: unknown, creativeEmployeeId = 'alpha'): unknown => ({
    mode: 'restricted', workbenches: ['creative', 'hr'], reason: 'ok', employee, creative: { kind: 'granted', employeeId: creativeEmployeeId },
  })
  const script: Array<{ data: unknown; snapshot: unknown; revoked: boolean; label: string }> = [
    { data: granted({ employeeId: 'alpha', account: 'a', displayName: 'A' }), snapshot: { employeeId: 'alpha', account: 'a', displayName: 'A' }, revoked: false, label: '正常员工：三字段原样读取' },
    { data: granted({ employeeId: 'alpha', account: 'a', displayName: { render: 'X' } }), snapshot: { employeeId: 'alpha', account: 'a', displayName: '' }, revoked: false, label: 'displayName 对象：展示安全化为空串，授权保持' },
    { data: granted({ employeeId: 'alpha', account: 'a', displayName: 42 }), snapshot: { employeeId: 'alpha', account: 'a', displayName: '' }, revoked: false, label: 'displayName 数字：空串' },
    { data: granted({ employeeId: 'alpha', account: 'a', displayName: ['A'] }), snapshot: { employeeId: 'alpha', account: 'a', displayName: '' }, revoked: false, label: 'displayName 数组：空串' },
    { data: granted({ employeeId: 'alpha', account: 'a', displayName: null }), snapshot: { employeeId: 'alpha', account: 'a', displayName: '' }, revoked: false, label: 'displayName null：空串' },
    { data: granted({ employeeId: 'alpha', account: 'a' }), snapshot: { employeeId: 'alpha', account: 'a', displayName: '' }, revoked: false, label: 'displayName 缺失：空串' },
    { data: granted({ employeeId: 'alpha', account: { id: 'a' }, displayName: 'A' }), snapshot: { employeeId: 'alpha', account: '', displayName: 'A' }, revoked: false, label: 'account 对象：展示安全化，displayName 恢复' },
    { data: granted({ employeeId: 'alpha', displayName: 'A' }), snapshot: { employeeId: 'alpha', account: '', displayName: 'A' }, revoked: false, label: 'account 缺失：空串' },
    { data: granted({ employeeId: 'alpha', account: 'a', displayName: 'A' }), snapshot: { employeeId: 'alpha', account: 'a', displayName: 'A' }, revoked: false, label: '恢复正常值：读面恢复' },
    { data: granted({ employeeId: { raw: 'alpha' }, account: 'a', displayName: 'A' }), snapshot: null, revoked: true, label: 'employeeId 对象：非法 ID 撤销读面与授权' },
    { data: granted({ employeeId: 42, account: 'a', displayName: 'A' }), snapshot: null, revoked: true, label: 'employeeId 数字：同拒' },
    { data: granted({ employeeId: '', account: 'a', displayName: 'A' }), snapshot: null, revoked: true, label: 'employeeId 空串：同拒' },
    { data: granted({ employeeId: '   ', account: 'a', displayName: 'A' }), snapshot: null, revoked: true, label: 'employeeId 纯空白：同拒' },
    { data: granted({ account: 'a', displayName: 'A' }), snapshot: null, revoked: true, label: 'employeeId 缺失：同拒' },
    { data: granted({ employeeId: '  alpha  ', account: 'a', displayName: 'A' }, '  alpha  '), snapshot: { employeeId: '  alpha  ', account: 'a', displayName: 'A' }, revoked: false, label: 'employeeId 带前后空白：原样透传不 trim，授权保持' },
    { data: granted({ employeeId: 'alpha', account: 'a', displayName: 'A' }), snapshot: { employeeId: 'alpha', account: 'a', displayName: 'A' }, revoked: false, label: '恢复合法员工：重新注册' },
  ]
  let served = 0
  globalThis.fetch = async () => {
    const step = script[served]
    served += 1
    if (step === undefined) throw new Error('脚本越界：解析次数超出计划项数')
    return readyEnvelope(step.data)
  }
  const ctx = new Context()
  ctx.provide('remote', { $on: (_event: string, _listener: (ref: string) => void) => () => undefined })
  const fiber = ctx.plugin({ name, inject, apply })
  const creative: number[] = []
  const hr: number[] = []
  let stopCreative: () => void = () => undefined
  let stopHr: () => void = () => undefined
  try {
    await fiber
    await flush()
    const access = ctx.yootunWorkbenchAccess
    stopCreative = access.whileAllowed('creative', () => { creative.push(1); return () => { creative.push(-1) } })
    stopHr = access.whileAllowed('hr', () => { hr.push(1); return () => { hr.push(-1) } })
    assert.deepEqual(creative, [1], '正常员工：启动解析已消费首项并注册 creative')
    assert.deepEqual(access.employee?.getSnapshot(), script[0]?.snapshot, '正常员工：三字段原样读取')
    for (const step of script.slice(1)) {
      await access.refresh()
      assert.deepEqual(access.employee?.getSnapshot(), step.snapshot, `${step.label}：员工读面投影`)
      assert.equal(access.isAllowed('creative'), !step.revoked, `${step.label}：isAllowed ${step.revoked ? '撤销' : '允许'}`)
      assert.equal(creative.length % 2 === (step.revoked ? 0 : 1), true, `${step.label}：注册寿命${step.revoked ? '注销' : '在册'}`)
      assert.equal(access.isAllowed('hr'), true, `${step.label}：HR 旧面板兼容不受影响`)
      assert.equal(hr.length % 2 === 1, true, `${step.label}：HR 注册保持`)
    }
  } finally {
    globalThis.fetch = originalFetch
    stopCreative()
    stopHr()
    await fiber.dispose()
  }
})
