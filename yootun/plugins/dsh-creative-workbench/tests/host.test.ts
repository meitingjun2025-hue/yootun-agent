/**
 * Host 半装配测试（node --test）：真实 `resolveCreativeEmployee` 消费面经假连接
 * （caller/domain/工具名对账、restricted 授权、兼容开放不授予、不可判定与畸形载
 * 荷）、provide 唯一服务（`Context.yootunCreativeAccess` 由生产入口正式声明）、
 * 连接器失效接线、两个同源路由经 webServer 门面注册与卸载撤销、插件卸载释放。
 * 运行：`node --test tests/host.test.ts`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import type { ConnectorInvalidationReason } from '@yootun/dsh-workbench-mcp'
import { apply, inject, name, FILE_ROUTE_PATH, ROUTE_PATH, type CreativeAccessService, type CreativeHostContext } from '../src/index.ts'

/** AccessResolution 的 employee 形状（与 tools 网关解析投影同构）。 */
interface FakeEmployee {
  readonly employeeId: string
  readonly account: string
  readonly displayName: string
}

/** 假 Workbench MCP 连接器：记录调用、脚本化 structuredContent/拒绝、登记失效订阅。 */
class FakeConnector {
  readonly invalidateListeners = new Set<(reason: ConnectorInvalidationReason) => void>()
  readonly calls: Array<{ caller: string; domain: string; name: string; args: unknown }> = []
  payload: unknown = null
  rejection: unknown | undefined

  callTool(caller: 'workbench-access', domain: 'hr', name: string, args: unknown, _signal?: AbortSignal): Promise<{ structuredContent: unknown; content: unknown }> {
    this.calls.push({ caller, domain, name, args })
    if (this.rejection !== undefined) return Promise.reject(this.rejection)
    return Promise.resolve({ structuredContent: this.payload, content: [] })
  }

  onInvalidate(listener: (reason: ConnectorInvalidationReason) => void): () => void {
    this.invalidateListeners.add(listener)
    return () => { this.invalidateListeners.delete(listener) }
  }

  /** 以真实连接器的口径同步分发一次失效：原因原样到达全部订阅者。 */
  fireInvalidate(reason: ConnectorInvalidationReason): void {
    for (const listener of [...this.invalidateListeners]) listener(reason)
  }
}

/** 放行一轮定时器与微任务，让解析链落到稳定点。 */
async function tick(): Promise<void> {
  await new Promise<void>((resolve) => { setTimeout(resolve, 0) })
  await new Promise<void>((resolve) => { setImmediate(resolve) })
}

/** Boot 一个真实 Cordis Context：provide 假连接器并经结构化门面 apply 插件。 */
function bootConnector(payload: unknown, rejection?: unknown): {
  ctx: Context
  connector: FakeConnector
  service: CreativeAccessService
  /** 经 webServer 门面登记的 exact 路由（卸载后应清空）。 */
  routes: Map<string, unknown>
} {
  const ctx = new Context()
  const connector = new FakeConnector()
  connector.payload = payload
  connector.rejection = rejection
  ctx.provide('yootunWorkbench', connector)
  const routes = new Map<string, unknown>()
  const host: CreativeHostContext = {
    webServer: {
      getOrigin: () => 'http://127.0.0.1:0',
      register: (input) => {
        routes.set(input.path, input.handler)
        return () => { routes.delete(input.path) }
      },
    },
    yootunWorkbench: connector,
    logger: { warn: () => {} },
    provide: (service, value) => { ctx.provide(service, value) },
    effect: (fn, effectName) => ctx.effect(fn, effectName),
  }
  apply(host)
  const service: CreativeAccessService | undefined = ctx.get('yootunCreativeAccess')
  if (service === undefined) throw new Error('yootunCreativeAccess was not provided')
  return { ctx, connector, service, routes }
}

/** 真实 tools 授权投影形态：restricted + ok + 明确 creative。 */
const grantedPayload = (employeeId: string): unknown => ({
  mode: 'restricted',
  reason: 'ok',
  employee: { employeeId, account: 'E001', displayName: '甲' } satisfies FakeEmployee,
  role: { code: 'creator', name: 'Creator' },
  workbenches: ['wx', 'creative'],
})

test('插件名与注入面：webServer + 连接器，两个同源 exact 路由经门面登记', () => {
  assert.equal(name, 'yootun-creative-workbench')
  assert.deepEqual(inject, ['webServer', 'yootunWorkbench'])
  const boot = bootConnector(grantedPayload('emp-1'))
  try {
    assert.ok(boot.routes.has(ROUTE_PATH), 'action 路由已注册')
    assert.ok(boot.routes.has(FILE_ROUTE_PATH), '文件路由已注册')
    assert.equal(boot.routes.size, 2, '恰好两个同源地址')
  } finally {
    void boot.ctx.fiber.dispose()
  }
})

test('真实 resolveCreativeEmployee 接线：restricted + creative 落 authorized', async () => {
  const { ctx, connector, service } = bootConnector(grantedPayload('emp-1'))
  try {
    await tick()
    assert.equal(connector.calls.length, 1, '启动后恰好一次解析调用')
    const call = connector.calls[0]
    assert.equal(call?.caller, 'workbench-access')
    assert.equal(call?.domain, 'hr')
    assert.equal(call?.name, 'workbench_hr_access_my_workbenches')
    const state = service.state.getSnapshot()
    assert.equal(state.phase, 'authorized')
    assert.equal(state.employeeId, 'emp-1')
    assert.equal(service.current()?.employeeId, 'emp-1')
  } finally {
    await ctx.fiber.dispose()
  }
})

test('兼容开放不授予：unrestricted 投影落 unauthorized 且不重试', async () => {
  const { ctx, connector, service } = bootConnector({ mode: 'unrestricted', workbenches: null, reason: 'workbench_not_activated' })
  try {
    await tick()
    assert.equal(service.state.getSnapshot().phase, 'unauthorized')
    await tick()
    assert.equal(connector.calls.length, 1, '确定性无权不再解析')
  } finally {
    await ctx.fiber.dispose()
  }
})

test('明确无权形态：restricted 非 ok 原因落 unauthorized', async () => {
  const { ctx, service } = bootConnector({ mode: 'restricted', reason: 'no_identity', employee: null, workbenches: [] })
  try {
    await tick()
    assert.equal(service.state.getSnapshot().phase, 'unauthorized')
    assert.equal(service.current(), null)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('不可判定：连接器稳定码投影 unavailable 原因', async () => {
  const { ctx, connector, service } = bootConnector(null, Object.assign(new Error('gate'), { code: 'workbench_not_activated' }))
  try {
    await tick()
    const state = service.state.getSnapshot()
    assert.equal(state.phase, 'unavailable')
    assert.equal(state.reason, 'workbench_not_activated')
    assert.equal(connector.calls.length, 1)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('载荷畸形：CreativeResolveError 投影为协议不可判定', async () => {
  const { ctx, service } = bootConnector({ mode: 'weird' })
  try {
    await tick()
    const state = service.state.getSnapshot()
    assert.equal(state.phase, 'unavailable')
    assert.equal(state.reason, 'workbench_protocol_error')
  } finally {
    await ctx.fiber.dispose()
  }
})

test('连接器失效接线：失效订阅恰好一个，触发后代次失效回到 pending', async () => {
  const { ctx, connector, service } = bootConnector(grantedPayload('emp-1'))
  try {
    await tick()
    assert.equal(connector.invalidateListeners.size, 1, '插件向连接器订阅失效恰一次')
    const before = service.state.getSnapshot()
    assert.equal(before.phase, 'authorized')

    connector.fireInvalidate('credential')
    const after = service.state.getSnapshot()
    assert.equal(after.phase, 'pending')
    assert.equal(after.generation, before.generation + 1)
    assert.equal(service.current(), null)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('连接器失效原因原样转发：dispose 落显式暂停且不排解析', async () => {
  const { ctx, connector, service } = bootConnector(grantedPayload('emp-1'))
  try {
    await tick()
    assert.equal(service.state.getSnapshot().phase, 'authorized')
    connector.fireInvalidate('dispose')
    const after = service.state.getSnapshot()
    assert.equal(after.phase, 'unavailable')
    assert.equal(after.reason, 'connector_disposed')
    assert.equal(service.current(), null)
    await tick()
    assert.equal(connector.calls.length, 1, 'dispose 不触发新解析')
  } finally {
    await ctx.fiber.dispose()
  }
})

test('连接器失效原因原样转发：credential 同步作废并立即快速复核', async () => {
  const { ctx, connector, service } = bootConnector(grantedPayload('emp-1'))
  try {
    await tick()
    assert.equal(connector.calls.length, 1)
    connector.fireInvalidate('credential')
    assert.equal(service.state.getSnapshot().phase, 'pending', '失效同步作废当前授权')
    await tick()
    assert.equal(connector.calls.length, 2, '凭证换代后立即快速复核')
    assert.equal(service.state.getSnapshot().phase, 'authorized')
  } finally {
    await ctx.fiber.dispose()
  }
})

test('插件卸载：退订连接器失效，服务停用，两个同源路由撤销', async () => {
  const { ctx, connector, service, routes } = bootConnector(grantedPayload('emp-1'))
  await tick()
  assert.equal(connector.invalidateListeners.size, 1)
  assert.equal(routes.size, 2)
  await ctx.fiber.dispose()
  assert.equal(connector.invalidateListeners.size, 0, '卸载后失效订阅已退订')
  assert.equal(service.current(), null, '卸载后无票据')
  assert.equal(routes.size, 0, '卸载后两个同源路由均已撤销')
  connector.fireInvalidate('credential')
  await tick()
  assert.equal(connector.calls.length, 1, '卸载后失效事件不触发新解析')
})

test('卸载后重装：新实例在新连接器上重新解析并 provide', async () => {
  const first = bootConnector(grantedPayload('emp-1'))
  await tick()
  assert.equal(first.service.state.getSnapshot().employeeId, 'emp-1')
  await first.ctx.fiber.dispose()

  // 重装：全新 Context 与连接器，服务为新实例且立即恢复解析。
  const second = bootConnector(grantedPayload('emp-2'))
  try {
    await tick()
    assert.notEqual(second.service, first.service, '重装产生新的服务实例')
    assert.equal(second.connector.invalidateListeners.size, 1, '新实例重新订阅失效')
    assert.equal(second.service.state.getSnapshot().employeeId, 'emp-2')
    assert.equal(second.service.current()?.isCurrent(), true)
  } finally {
    await second.ctx.fiber.dispose()
  }
})
