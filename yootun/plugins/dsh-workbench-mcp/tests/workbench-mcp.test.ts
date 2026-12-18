/**
 * Workbench 私有 MCP 连接器测试（node --test，真实 Cordis 组合 + 假 server）：
 * caller×domain 域级放行（结构、domainOf 解析、同域放行、跨域拒绝、未广播
 * 可用性、多广播形态）、Catalog 拒绝、超时/取消/网络/协议/业务错误分开投影、
 * credential 缓存失效、卸载无泄漏；连接换代与卸载的确定性交错（1215 实施单
 * §4.1 初验场景：激活门禁与建连凭据解析挂起期间的卸载/换 Key、刷新中止或
 * 预算超时后晚到成功不写回、换代产物关闭次数经 scoped mock 监测 Client.close
 * 计数、调用预算耗尽投影）。等待一律用门闩与轮询，不用固定睡眠推断完成。
 * 运行：`pnpm --filter @yootun/dsh-workbench-mcp test`。
 */
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { after, mock, test } from 'node:test'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { Context } from '@deepseek-ai/cordis'
import { VALIDATION_VERSION } from '@yootun/dsh-client-ui-access/src/access-constants.ts'
import WorkbenchMcp, { WorkbenchMcpError, classifyTransportError, serverErrorCodeOf, CALLER_DOMAINS, CATALOG_TOOL_NAMES, domainOf, isAllowedFor, WORKBENCH_TOOL_PREFIX, type WorkbenchCaller, type WorkbenchDomain, type WorkbenchErrorCode } from '../src/index.ts'
import { ACCESS_CREDENTIAL_REF } from '../src/constants.ts'
import { describeTransportError } from '../src/errors.ts'
import { listToolNames, refreshToolNames, type ToolListingClient, type ToolListHolder } from '../src/client.ts'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { startWorkbenchFixture, type ObservedWorkbenchRequest, type WorkbenchFixture } from './fixture-workbench-server.ts'

const ACTIVATED_SNAPSHOT = { setupComplete: true, validationVersion: Number(VALIDATION_VERSION) }
/** 可控墙钟（K5 刷新窗口注入用）：初始为真实时刻，用例按需前拨。 */
let clockMs = Date.now()

/** 注入可控时钟的服务变体：其余行为与生产完全一致。 */
class ClockControlledWorkbenchMcp extends WorkbenchMcp {
  /**
   * @param ctx - the service context.
   * @param config - resolved configuration.
   */
  constructor(ctx: Context, config: ConstructorParameters<typeof WorkbenchMcp>[1]) {
    super(ctx, config, () => clockMs)
  }
}
/** 所有测试共享的环境恢复点。 */
const cleanups: Array<() => Promise<void>> = []
after(async () => {
  delete process.env.YOOTUN_WORKBENCH_MCP_URL
  for (const cleanup of cleanups.reverse()) await cleanup().catch(() => undefined)
})

interface Booted {
  service: InstanceType<typeof WorkbenchMcp>
  fixture: WorkbenchFixture
  ctx: Context
  setAccess(value: Record<string, unknown>): void
  setKey(value: string | undefined): void
  emitCredentialUpdate(): void
}

async function boot(options: { access?: Record<string, unknown>; keyValue?: string | undefined; fixture?: WorkbenchFixture; clock?: boolean; callTimeoutMs?: number } = {}): Promise<Booted> {
  const fixture = options.fixture ?? await startWorkbenchFixture()
  process.env.YOOTUN_WORKBENCH_MCP_URL = fixture.url
  const ctx = new Context()
  let accessValue: Record<string, unknown> = options.access ?? ACTIVATED_SNAPSHOT
  let keyValue: string | undefined = options.keyValue ?? 'test-model-key'
  ctx.reflect.provide('settings', {
    describe: () => [{ ns: 'yootun-access', value: accessValue }],
  })
  ctx.reflect.provide('credentials', {
    resolve: async () => keyValue === undefined ? undefined : { source: 'test' as const, value: keyValue },
  })
  await ctx.plugin(options.clock === true ? ClockControlledWorkbenchMcp : WorkbenchMcp, { callTimeoutMs: options.callTimeoutMs ?? 900 })
  cleanups.push(async () => {
    await ctx.fiber.dispose()
    await fixture.close()
  })
  return {
    service: ctx.yootunWorkbench,
    fixture,
    ctx,
    setAccess(value) { accessValue = value },
    setKey(value) { keyValue = value },
    emitCredentialUpdate() { ctx.emit('credentials/reference-updated', credentialRef(ACCESS_CREDENTIAL_REF)) },
  }
}

/** Assert one call throws the expected stable code. */
async function assertRejects(run: () => Promise<unknown>, code: string, what: string): Promise<WorkbenchMcpError> {
  try {
    await run()
    throw new Error(`expected rejection with ${code}: ${what}`)
  } catch (error: unknown) {
    if (error instanceof Error && error.message.startsWith('expected rejection')) throw error
    assert.ok(error instanceof WorkbenchMcpError, `${what}: expected WorkbenchMcpError, got ${String(error)}`)
    assert.equal(error.code, code, what)
    return error
  }
}

test('CALLER_DOMAINS 结构：caller 域值精确，viral 仅 douyin-workbench 可达，hr / im / media 按清单放行', () => {
  assert.deepEqual(Object.keys(CALLER_DOMAINS), ['wx-workbench', 'xhs-workbench', 'douyin-workbench', 'media-upload', 'hr-workbench', 'im-bots', 'sysmgmt-workbench', 'workbench-access', 'im-weixin-video', 'creative-workbench'])
  assert.deepEqual(CALLER_DOMAINS['wx-workbench'], ['wx'])
  assert.deepEqual(CALLER_DOMAINS['xhs-workbench'], ['xhs'])
  assert.deepEqual(CALLER_DOMAINS['douyin-workbench'], ['douyin', 'viral', 'hr'])
  assert.deepEqual(CALLER_DOMAINS['media-upload'], ['tos'])
  assert.deepEqual(CALLER_DOMAINS['hr-workbench'], ['hr'])
  assert.deepEqual(CALLER_DOMAINS['im-bots'], ['im'])
  assert.deepEqual(CALLER_DOMAINS['sysmgmt-workbench'], ['hr', 'im', 'media'])
  assert.deepEqual(CALLER_DOMAINS['workbench-access'], ['hr'])
  assert.deepEqual(CALLER_DOMAINS['im-weixin-video'], ['tos'])
  // 每个 caller 的域都是合法域（经 domainOf 解析验证）。
  for (const domains of Object.values(CALLER_DOMAINS)) {
    for (const domain of domains) {
      assert.equal(domainOf(`${WORKBENCH_TOOL_PREFIX}${domain}_probe`), domain, `${domain} 是合法域`)
    }
  }
  // viral 域仍仅 douyin-workbench 可达。
  assert.equal(isAllowedFor('douyin-workbench', 'workbench_viral_rewrite_rules_list'), true)
  for (const caller of ['wx-workbench', 'xhs-workbench', 'media-upload'] as const) {
    assert.equal(isAllowedFor(caller, 'workbench_viral_rewrite_rules_list'), false, `${caller} 不得触达 viral`)
  }
  // hr 域仅 hr-workbench 与 douyin-workbench 可达（域级放行结构，
  // hr-comptime-ledger 实施单 §3.4；douyin-workbench 的 hr 放行为 1214
  // 实施单 §6.4：域级放行意味着抖音 Host 在连接器层可调用全部 workbench_hr_*，
  // 但只有登记了 handler 的工具才可达——本单只登记 workbench_hr_employee_list
  // 一个 handler，员工读详情与写操作在服务端另有 sysmgmt 角色保护）。
  assert.equal(isAllowedFor('hr-workbench', 'workbench_hr_comptime_summary_list'), true)
  assert.equal(isAllowedFor('douyin-workbench', 'workbench_hr_employee_list'), true, '抖音 caller 可达员工目录（域级放行，非工具级）')
  assert.equal(isAllowedFor('douyin-workbench', 'workbench_wx_account_list'), false, '抖音 caller 不得触达 wx；hr 之外的域仍不可达')
  for (const caller of ['wx-workbench', 'xhs-workbench', 'media-upload'] as const) {
    assert.equal(isAllowedFor(caller, 'workbench_hr_comptime_summary_list'), false, `${caller} 不得触达 hr`)
  }
  // im 域仅 im-bots 可达：两个登记工具都过域门，其他 caller 一律拒绝。
  assert.equal(isAllowedFor('im-bots', 'workbench_im_bot_bind'), true)
  assert.equal(isAllowedFor('im-bots', 'workbench_im_bot_unbind'), true)
  assert.equal(isAllowedFor('im-bots', 'workbench_wx_account_list'), false, 'im-bots 不得触达 wx')
  assert.equal(isAllowedFor('im-bots', 'workbench_xhs_task_create'), false, 'im-bots 不得触达 xhs')
  assert.equal(isAllowedFor('im-bots', 'workbench_douyin_account_list'), false, 'im-bots 不得触达 douyin')
  assert.equal(isAllowedFor('im-bots', 'workbench_viral_rewrite_rules_list'), false, 'im-bots 不得触达 viral')
  assert.equal(isAllowedFor('im-bots', 'workbench_tos_upload_authorize'), false, 'im-bots 不得触达 tos')
  assert.equal(isAllowedFor('im-bots', 'workbench_hr_comptime_summary_list'), false, 'im-bots 不得触达 hr')
  for (const caller of ['wx-workbench', 'xhs-workbench', 'douyin-workbench', 'media-upload', 'hr-workbench'] as const) {
    assert.equal(isAllowedFor(caller, 'workbench_im_bot_bind'), false, `${caller} 不得触达 im`)
  }
})

test('im-weixin-video caller only reaches the tos domain', () => {
  assert.equal(isAllowedFor('im-weixin-video', 'workbench_tos_upload_authorize'), true)
  assert.equal(isAllowedFor('im-weixin-video', 'workbench_tos_object_get'), true)
  for (const name of [
    'workbench_wx_account_list',
    'workbench_xhs_task_create',
    'workbench_douyin_account_list',
    'workbench_viral_rewrite_rules_list',
    'workbench_hr_comptime_summary_list',
    'workbench_im_bot_bind',
  ]) {
    assert.equal(isAllowedFor('im-weixin-video', name), false, `${name} is outside the tos domain`)
  }
  assert.equal(isAllowedFor('media-upload', 'workbench_tos_upload_authorize'), true, 'the existing tos caller is unchanged')
  assert.equal(isAllowedFor('im-bots', 'workbench_tos_upload_authorize'), false, 'the existing im caller is unchanged')
})

test('domainOf 解析：全部域前缀与多段 rest 归属首段，非法名一律 undefined', () => {
  assert.equal(domainOf('workbench_wx_account_list'), 'wx')
  assert.equal(domainOf('workbench_xhs_task_create'), 'xhs')
  assert.equal(domainOf('workbench_douyin_publish_schedule_row_create'), 'douyin', '多段 rest 只按第一个下划线切分')
  assert.equal(domainOf('workbench_viral_rewrite_rules_list'), 'viral')
  assert.equal(domainOf('workbench_tos_upload_authorize'), 'tos')
  assert.equal(domainOf('workbench_hr_comptime_ledger_list'), 'hr', '多段 rest 归属首段 hr')
  assert.equal(domainOf('workbench_im_bot_bind'), 'im', '多段 rest 归属首段 im')
  assert.equal(domainOf('workbench_media_tasks_list'), 'media', '多段 rest 归属首段 media')
  assert.equal(domainOf('workbench_wx_'), undefined, '空 rest 段')
  assert.equal(domainOf('workbench_wx'), undefined, '无 rest 段')
  assert.equal(domainOf('workbench_foo_x'), undefined, '未知域')
  assert.equal(domainOf('yootun_wx_x'), undefined, '非 workbench 前缀')
  assert.equal(domainOf(''), undefined)
})

test('未激活时拒绝调用且零连接', async () => {
  const booted = await boot({ access: { setupComplete: false, validationVersion: Number(VALIDATION_VERSION) } })
  await assertRejects(
    () => booted.service.callTool('wx-workbench', 'wx', 'workbench_wx_account_list', {}),
    'workbench_not_activated',
    '未激活不得调用',
  )
  assert.equal(booted.fixture.authorization.length, 0)
})

test('同域放行：调用到达假 server 并返回投影', async () => {
  const booted = await boot()
  const outcome = await booted.service.callTool('wx-workbench', 'wx', 'workbench_wx_account_list', {})
  assert.deepEqual(outcome.structuredContent, { ok: true, tool: 'workbench_wx_account_list' })
  assert.equal(booted.fixture.authorization.length > 0, true)
  assert.deepEqual(booted.fixture.toolCalls, ['workbench_wx_account_list'])
})

test('跨域拒绝且假 server 未收到请求', async () => {
  const booted = await boot()
  await assertRejects(
    () => booted.service.callTool('xhs-workbench', 'xhs', 'workbench_douyin_account_list', {}),
    'workbench_tool_denied',
    'xhs 不可调 douyin',
  )
  await assertRejects(
    () => booted.service.callTool('wx-workbench', 'wx', 'workbench_xhs_task_create', {}),
    'workbench_tool_denied',
    'wx 不可调 xhs',
  )
  await assertRejects(
    () => booted.service.callTool('douyin-workbench', 'douyin', 'workbench_wx_account_list', {}),
    'workbench_tool_denied',
    'douyin 不可调 wx',
  )
  assert.equal(booted.fixture.toolCalls.length, 0, '域门外拒绝不发起任何调用')
})

test('viral 域只允许 douyin 调用方', async () => {
  const booted = await boot()
  const outcome = await booted.service.callTool('douyin-workbench', 'viral', 'workbench_viral_rewrite_rules_list', {})
  assert.deepEqual(outcome.structuredContent, { ok: true, tool: 'workbench_viral_rewrite_rules_list' })
  await assertRejects(
    () => booted.service.callTool('wx-workbench', 'viral', 'workbench_viral_rewrite_rules_list', {}),
    'workbench_tool_denied',
    'wx 不可调 viral',
  )
  await assertRejects(
    () => booted.service.callTool('xhs-workbench', 'viral', 'workbench_viral_rewrite_rules_list', {}),
    'workbench_tool_denied',
    'xhs 不可调 viral',
  )
})

test('发布排期工具经 douyin-workbench 域门可达，其他 caller 拒绝', async () => {
  const booted = await boot()
  const outcome = await booted.service.callTool('douyin-workbench', 'douyin', 'workbench_douyin_publish_schedule_list', {})
  assert.deepEqual(outcome.structuredContent, { ok: true, tool: 'workbench_douyin_publish_schedule_list' })
  await assertRejects(
    () => booted.service.callTool('xhs-workbench', 'xhs', 'workbench_douyin_publish_schedule_list', {}),
    'workbench_tool_denied',
    'xhs 不可调发布排期',
  )
  await assertRejects(
    () => booted.service.callTool('media-upload', 'tos', 'workbench_douyin_publish_schedule_list', {}),
    'workbench_tool_denied',
    'media-upload 不可调发布排期',
  )
})

test('tos authorize 只允许 media-upload', async () => {
  const booted = await boot()
  const outcome = await booted.service.callTool('media-upload', 'tos', 'workbench_tos_upload_authorize', { filename: 'a.png', contentType: 'image/png', size: 3 })
  assert.deepEqual(outcome.structuredContent, { ok: true, tool: 'workbench_tos_upload_authorize' })
  await assertRejects(
    () => booted.service.callTool('xhs-workbench', 'tos', 'workbench_tos_upload_authorize', {}),
    'workbench_tool_denied',
    'xhs 工作台不可直接调 authorize',
  )
  await assertRejects(
    () => booted.service.callTool('douyin-workbench', 'tos', 'workbench_tos_upload_authorize', {}),
    'workbench_tool_denied',
    'douyin 工作台不可调 authorize',
  )
})

test('hr 域工具允许 hr-workbench 与 douyin-workbench 调用方', async () => {
  const booted = await boot()
  const outcome = await booted.service.callTool('hr-workbench', 'hr', 'workbench_hr_comptime_summary_list', {})
  assert.deepEqual(outcome.structuredContent, { ok: true, tool: 'workbench_hr_comptime_summary_list' })
  await assertRejects(
    () => booted.service.callTool('hr-workbench', 'hr', 'workbench_xhs_task_create', {}),
    'workbench_tool_denied',
    'hr-workbench 不可调 xhs',
  )
  // 1214 实施单 §6.4：douyin-workbench 的 hr 放行是域级——域门对所有
  // workbench_hr_* 一致放行，但只有登记了 Host handler 的工具才可达
  // （本单只登记员工目录一个 handler）。
  const douyinOutcome = await booted.service.callTool('douyin-workbench', 'hr', 'workbench_hr_comptime_ledger_list', {})
  assert.deepEqual(douyinOutcome.structuredContent, { ok: true, tool: 'workbench_hr_comptime_ledger_list' })
  for (const [caller, domain] of [
    ['wx-workbench', 'wx'], ['xhs-workbench', 'xhs'], ['media-upload', 'tos'],
  ] as const) {
    await assertRejects(
      () => booted.service.callTool(caller, domain, 'workbench_hr_comptime_summary_list', {}),
      'workbench_tool_denied',
      `${caller} 不可调 hr`,
    )
  }
})

test('Catalog yootun_business_* 工具全部拒绝', async () => {
  const booted = await boot()
  const callers: Array<[WorkbenchCaller, WorkbenchDomain]> = [
    ['wx-workbench', 'wx'], ['xhs-workbench', 'xhs'], ['douyin-workbench', 'douyin'], ['media-upload', 'tos'],
    ['hr-workbench', 'hr'],
  ]
  for (const [caller, domain] of callers) {
    for (const catalogTool of CATALOG_TOOL_NAMES) {
      await assertRejects(
        () => booted.service.callTool(caller, domain, catalogTool, {}),
        'workbench_tool_denied',
        `${caller} 不可调 ${catalogTool}`,
      )
    }
  }
  assert.equal(booted.fixture.toolCalls.length, 0, 'Catalog 拒绝不发起任何调用')
})

test('未知 caller 拒绝且不发起请求；domain 实参不参与放行', async () => {
  const booted = await boot()
  await assertRejects(
    () => booted.service.callTool('bogus-caller' as WorkbenchCaller, 'wx', 'workbench_wx_account_list', {}),
    'workbench_tool_denied',
    '未知 caller',
  )
  assert.equal(booted.fixture.authorization.length, 0, '拒绝不发起任何网络请求')
  // 放行只看工具名：domain 实参即使不属于 caller 的域也不影响同名调用。
  const outcome = await booted.service.callTool('wx-workbench', 'douyin', 'workbench_wx_account_list', {})
  assert.deepEqual(outcome.structuredContent, { ok: true, tool: 'workbench_wx_account_list' })
})

test('域门通过但服务端未广播 → workbench_tool_unavailable 且不发请求', async () => {
  const booted = await boot()
  await assertRejects(
    () => booted.service.callTool('wx-workbench', 'wx', 'workbench_wx_not_deployed_yet', {}),
    'workbench_tool_unavailable',
    '未广播工具投影新稳定码',
  )
  assert.equal(booted.fixture.toolCalls.length, 0, '未广播不发业务调用')
})

test('服务端多广播工具：连接与其他调用不受影响，域门内多广播工具可达', async () => {
  const production = await startWorkbenchFixture({ extraTool: 'workbench_douyin_unknown_extra' })
  const booted = await boot({ fixture: production })
  const outcome = await booted.service.callTool('xhs-workbench', 'xhs', 'workbench_xhs_hotboard_overview', {})
  assert.deepEqual(outcome.structuredContent, { ok: true, tool: 'workbench_xhs_hotboard_overview' })
  // 多广播的工具名同样按域门放行：是否真正暴露由 Host handler 决定。
  const extra = await booted.service.callTool('douyin-workbench', 'douyin', 'workbench_douyin_unknown_extra', {})
  assert.deepEqual(extra.structuredContent, { ok: true, tool: 'workbench_douyin_unknown_extra' })
})

test('业务错误按稳定 envelope 原样投影（真实 Tools error.code 嵌套形态）', async () => {
  const booted = await boot()
  const error = await assertRejects(
    () => booted.service.callTool('xhs-workbench', 'xhs', 'workbench_xhs_task_cancel', { taskId: 't1' }),
    'workbench_call_failed',
    '业务错误投影',
  )
  assert.deepEqual(error.payload, {
    error: { code: 'TASK_ALREADY_CANCELLED', message: 'task already cancelled', retryable: false, requestId: null },
  })
  // serverErrorCodeOf 从嵌套 envelope 读出稳定码。
  assert.equal(serverErrorCodeOf(error.payload), 'TASK_ALREADY_CANCELLED')
})

test('credential resolve 异常稳定投影（gate fail-closed 与 open 映射）', async () => {
  // 场景 a：resolve 恒 reject —— 门禁 fail-closed，投影 not_activated 且无原文。
  const fixture = await startWorkbenchFixture()
  process.env.YOOTUN_WORKBENCH_MCP_URL = fixture.url
  const ctx = new Context()
  ctx.reflect.provide('settings', { describe: () => [{ ns: 'yootun-access', value: ACTIVATED_SNAPSHOT }] })
  ctx.reflect.provide('credentials', {
    resolve: async () => {
      throw new Error('vault backend exploded with sensitive detail')
    },
  })
  await ctx.plugin(WorkbenchMcp, { callTimeoutMs: 900 })
  try {
    const error = await assertRejects(
      () => (ctx.yootunWorkbench as InstanceType<typeof WorkbenchMcp>).callTool('wx-workbench', 'wx', 'workbench_wx_work_list', {}),
      'workbench_not_activated',
      'gate fail-closed',
    )
    assert.equal(error.message.includes('vault backend exploded'), false, '原始错误不进入 message')
    assert.equal(fixture.authorization.length, 0)
  } finally {
    await ctx.fiber.dispose()
    await fixture.close()
  }

  // 场景 b：门禁 resolve 成功、open 阶段 reject —— 新稳定码 credential_unavailable。
  const fixture2 = await startWorkbenchFixture()
  process.env.YOOTUN_WORKBENCH_MCP_URL = fixture2.url
  const ctx2 = new Context()
  let resolveCount = 0
  ctx2.reflect.provide('settings', { describe: () => [{ ns: 'yootun-access', value: ACTIVATED_SNAPSHOT }] })
  ctx2.reflect.provide('credentials', {
    resolve: async () => {
      resolveCount += 1
      if (resolveCount >= 2) throw new Error('hsm session dropped with secret residue')
      return { source: 'test' as const, value: 'test-model-key' }
    },
  })
  await ctx2.plugin(WorkbenchMcp, { callTimeoutMs: 900 })
  try {
    const error = await assertRejects(
      () => (ctx2.yootunWorkbench as InstanceType<typeof WorkbenchMcp>).callTool('wx-workbench', 'wx', 'workbench_wx_work_list', {}),
      'workbench_credential_unavailable',
      'open 阶段异常映射新稳定码',
    )
    assert.equal(error.message.includes('hsm session dropped'), false, '原始错误不进入 message')
    assert.equal(fixture2.toolCalls.length, 0)
  } finally {
    await ctx2.fiber.dispose()
    await fixture2.close()
  }
})

test('dispose 等待 in-flight settle 后才完成（teardown 顺序）', async () => {
  const booted = await boot()
  await booted.service.callTool('wx-workbench', 'wx', 'workbench_wx_work_list', {})
  const pending = booted.service.callTool('wx-workbench', 'wx', 'workbench_wx_collect_run_start', {})
  // 等 tools/call 在途（服务端已收到）再卸载。
  const deadline = Date.now() + 5_000
  while (!booted.fixture.toolCalls.includes('workbench_wx_collect_run_start')) {
    if (Date.now() > deadline) throw new Error('hang tool call never reached the fixture')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  const settleOrder: string[] = []
  void pending.then(() => { settleOrder.push('call-settled') }, () => { settleOrder.push('call-settled') })
  await booted.ctx.fiber.dispose()
  settleOrder.push('dispose-done')
  // dispose 返回时 in-flight 调用必须已稳定 settle（cancelled 投影）。
  await assertRejects(() => pending, 'workbench_call_cancelled', 'in-flight 调用被中止')
  assert.deepEqual(settleOrder, ['call-settled', 'dispose-done'], 'dispose 等 in-flight settle 后才完成')
  const callsAfterDispose = booted.fixture.toolCalls.length
  await new Promise(resolve => setTimeout(resolve, 200))
  assert.equal(booted.fixture.toolCalls.length, callsAfterDispose, '卸载收尾后无新业务调用')
})

test('空 key 门禁拒绝与不可达端口网络投影', async () => {
  // 空串 key：门禁按空值处理 → not_activated，且零连接。
  const booted = await boot({ keyValue: '' })
  await assertRejects(
    () => booted.service.callTool('wx-workbench', 'wx', 'workbench_wx_work_list', {}),
    'workbench_not_activated',
    '空 key 门禁拒绝',
  )
  assert.equal(booted.fixture.authorization.length, 0)
  // 网络错误：有 key、端口已关。
  const closed = await startWorkbenchFixture()
  await closed.close()
  const booted2 = await boot({ fixture: closed })
  await assertRejects(
    () => booted2.service.callTool('wx-workbench', 'wx', 'workbench_wx_work_list', {}),
    'workbench_network_error',
    '连接不可达',
  )
})

test('慢调用超时与悬挂调用取消', async () => {
  const booted = await boot()
  // callTimeoutMs=900，慢工具 1500ms → 超时投影。
  await assertRejects(
    () => booted.service.callTool('douyin-workbench', 'douyin', 'workbench_douyin_export', {}),
    'workbench_call_timeout',
    '显式超时',
  )
  // 悬挂工具 + 调用方取消 → 取消投影。
  const controller = new AbortController()
  const pending = booted.service.callTool('wx-workbench', 'wx', 'workbench_wx_collect_run_start', {}, controller.signal)
  setTimeout(() => { controller.abort() }, 150)
  await assertRejects(() => pending, 'workbench_call_cancelled', '调用方取消')
})

test('serverName 不匹配按协议错误投影', async () => {
  const wrongName = await startWorkbenchFixture({ serverName: 'imposter' })
  const booted = await boot({ fixture: wrongName })
  await assertRejects(
    () => booted.service.callTool('wx-workbench', 'wx', 'workbench_wx_account_list', {}),
    'workbench_protocol_error',
    'serverName 校验',
  )
  assert.equal(booted.fixture.toolCalls.length, 0, 'serverName 不匹配时不发起业务调用')
})

test('credential 更新使连接缓存失效并重连', async () => {
  const booted = await boot()
  await booted.service.callTool('wx-workbench', 'wx', 'workbench_wx_work_list', {})
  const requestsBefore = booted.fixture.authorization.length
  booted.setKey('rotated-model-key')
  booted.emitCredentialUpdate()
  // 新连接后再次成功调用，且携带轮换后的 key。
  await booted.service.callTool('wx-workbench', 'wx', 'workbench_wx_work_list', {})
  assert.equal(booted.fixture.authorization.length > requestsBefore, true)
  assert.ok(booted.fixture.authorization.includes('Bearer rotated-model-key'), '重连请求携带轮换后的 key')
  assert.ok(booted.fixture.authorization.every(value => value === 'Bearer test-model-key' || value === 'Bearer rotated-model-key'), 'Authorization 统一使用 Bearer 且无未知凭证值')
  // key 移除后门禁拒绝。
  booted.setKey(undefined)
  booted.emitCredentialUpdate()
  await assertRejects(
    () => booted.service.callTool('wx-workbench', 'wx', 'workbench_wx_work_list', {}),
    'workbench_not_activated',
    'key 移除后拒绝',
  )
})

test('并发窗口：连接建立期间凭证轮换，旧连接不进缓存', async () => {
  // resolve 捕获旧值、300ms 后返回：轮换事件落在 open 在途，旧 key 连接必须被弃用。
  const fixture = await startWorkbenchFixture()
  process.env.YOOTUN_WORKBENCH_MCP_URL = fixture.url
  const ctx = new Context()
  let keyValue = 'old-model-key'
  let resolveCount = 0
  ctx.reflect.provide('settings', { describe: () => [{ ns: 'yootun-access', value: ACTIVATED_SNAPSHOT }] })
  ctx.reflect.provide('credentials', {
    resolve: async () => {
      resolveCount += 1
      const captured = keyValue
      // 第一次 resolve 是门禁（快速）；第二次是 open（慢速），在途期注入轮换。
      if (resolveCount >= 2) await new Promise(resolve => setTimeout(resolve, 300))
      return captured === '' ? undefined : { source: 'test' as const, value: captured }
    },
  })
  await ctx.plugin(WorkbenchMcp, { callTimeoutMs: 900 })
  const cleanups: Array<() => Promise<void>> = []
  cleanups.push(async () => {
    await ctx.fiber.dispose()
    await fixture.close()
  })
  try {
    const stale = (ctx.yootunWorkbench as InstanceType<typeof WorkbenchMcp>).callTool('wx-workbench', 'wx', 'workbench_wx_work_list', {})
    const emitted = setTimeout(() => { keyValue = 'rotated-model-key'; ctx.emit('credentials/reference-updated', credentialRef(ACCESS_CREDENTIAL_REF)) }, 60)
    await assertRejects(() => stale, 'workbench_unavailable', '在途 open 被世代自检作废')
    clearTimeout(emitted)
    // 新世代连接：全部请求只携带 rotated key。
    const outcome = await (ctx.yootunWorkbench as InstanceType<typeof WorkbenchMcp>).callTool('wx-workbench', 'wx', 'workbench_wx_work_list', {})
    assert.deepEqual(outcome.structuredContent, { ok: true, tool: 'workbench_wx_work_list' })
    // 旧 key 至多出现在被弃用连接的握手阶段（open 早期已解析），且被弃用连接
    // 不产生任何业务调用；轮换后的请求全部携带 rotated key。
    assert.deepEqual(fixture.toolCalls, ['workbench_wx_work_list'])
    const firstRotated = fixture.authorization.indexOf('Bearer rotated-model-key')
    assert.ok(firstRotated > -1, '存在 rotated 请求')
    assert.ok(fixture.authorization.slice(firstRotated).every(value => value === 'Bearer rotated-model-key'), '首个 rotated 请求之后无旧 key')
    // 旧 key 只出现在被弃用连接的握手期（首个 rotated 请求之前）。
    assert.ok(fixture.authorization.slice(0, firstRotated).every(value => value === 'Bearer old-model-key'), '弃用握手期不含 rotated')
  } finally {
    for (const cleanup of cleanups.reverse()) await cleanup().catch(() => undefined)
  }
})

test('并发窗口：卸载落在连接建立期间，产物自关且无调用', async () => {
  const fixture = await startWorkbenchFixture()
  process.env.YOOTUN_WORKBENCH_MCP_URL = fixture.url
  const ctx = new Context()
  let resolveCount = 0
  ctx.reflect.provide('settings', { describe: () => [{ ns: 'yootun-access', value: ACTIVATED_SNAPSHOT }] })
  ctx.reflect.provide('credentials', {
    resolve: async () => {
      resolveCount += 1
      if (resolveCount >= 2) await new Promise(resolve => setTimeout(resolve, 300))
      return { source: 'test' as const, value: 'test-model-key' }
    },
  })
  await ctx.plugin(WorkbenchMcp, { callTimeoutMs: 900 })
  const cleanups: Array<() => Promise<void>> = []
  cleanups.push(async () => {
    await fixture.close()
  })
  try {
    const pending = (ctx.yootunWorkbench as InstanceType<typeof WorkbenchMcp>).callTool('wx-workbench', 'wx', 'workbench_wx_work_list', {})
    const disposeWait = setTimeout(async () => { await ctx.fiber.dispose() }, 60)
    await assertRejects(() => pending, 'workbench_unavailable', '卸载使在途 open 作废')
    clearTimeout(disposeWait)
    await new Promise(resolve => setTimeout(resolve, 200))
    assert.equal(fixture.toolCalls.length, 0, '卸载竞态不产生业务调用')
  } finally {
    for (const cleanup of cleanups.reverse()) await cleanup().catch(() => undefined)
  }
})

test('卸载中止 in-flight 且无后续连接', async () => {
  const booted = await boot()
  await booted.service.callTool('wx-workbench', 'wx', 'workbench_wx_work_list', {})
  const requestsBefore = booted.fixture.authorization.length
  const pending = booted.service.callTool('wx-workbench', 'wx', 'workbench_wx_collect_run_start', {})
  // reject 发生在 dispose 等待期间、断言注册之前：预挂消费者防未处理拒绝。
  pending.catch(() => undefined)
  // 等 tools/call 真正在途（服务端已收到）再卸载，避免启动竞态。
  const deadline = Date.now() + 5_000
  while (!booted.fixture.toolCalls.includes('workbench_wx_collect_run_start')) {
    if (Date.now() > deadline) throw new Error('hang tool call never reached the fixture')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  await booted.ctx.fiber.dispose()
  await assertRejects(() => pending, 'workbench_call_cancelled', '卸载中止悬挂调用')
  // transport 关闭会补发 DELETE 会话等收尾请求；等收尾完成后再断言稳定。
  await new Promise(resolve => setTimeout(resolve, 200))
  const afterTeardown = booted.fixture.authorization.length
  const callsBefore = booted.fixture.toolCalls.length
  await new Promise(resolve => setTimeout(resolve, 300))
  assert.equal(booted.fixture.authorization.length, afterTeardown, '卸载收尾后无新连接')
  assert.equal(booted.fixture.toolCalls.length, callsBefore, '卸载后无新业务调用')
  await assertRejects(
    () => booted.service.callTool('wx-workbench', 'wx', 'workbench_wx_work_list', {}),
    'workbench_unavailable',
    '卸载后拒绝新调用',
  )
  void requestsBefore
})

// --- 传输层状态分类（2026-11-26 稳定码拆分） ---

test('classifyTransportError：按错误类型与 status 分类，不解析消息文本', () => {
  const httpError = (status: number, message: string): Error => {
    const error: Error & { status?: number } = new Error(message)
    error.name = 'SdkHttpError'
    error.status = status
    return error
  }
  assert.equal(classifyTransportError(httpError(401, 'body 401')), 'workbench_unauthorized')
  assert.equal(classifyTransportError(httpError(403, 'body 403')), 'workbench_unauthorized')
  assert.equal(classifyTransportError(httpError(500, 'body 500')), 'workbench_server_error')
  assert.equal(classifyTransportError(httpError(503, 'body 503')), 'workbench_server_error')
  assert.equal(classifyTransportError(httpError(408, 'body 408')), 'workbench_server_error')
  assert.equal(classifyTransportError(httpError(429, 'body 429')), 'workbench_server_error')
  assert.equal(classifyTransportError(httpError(404, 'body 404')), 'workbench_protocol_error')
  assert.equal(classifyTransportError(httpError(410, 'body 410')), 'workbench_protocol_error')
  const unauthorized = new Error('Unauthorized')
  unauthorized.name = 'UnauthorizedError'
  assert.equal(classifyTransportError(unauthorized), 'workbench_unauthorized')
  // 非 Error、无名形态、无数字 status 的 SdkHttpError 形态一律 network_error。
  assert.equal(classifyTransportError(new Error('Error POSTing to endpoint (HTTP 500): body')), 'workbench_network_error')
  assert.equal(classifyTransportError({ name: 'SdkHttpError', status: '500' }), 'workbench_network_error')
  assert.equal(classifyTransportError(' boom '), 'workbench_network_error')
  assert.equal(classifyTransportError(undefined), 'workbench_network_error')
})

test('K1：401 / 403 → workbench_unauthorized，不带 payload，message 不含响应体', async () => {
  for (const status of [401, 403]) {
    const fixture = await startWorkbenchFixture()
    fixture.setFault(status)
    const booted = await boot({ fixture })
    const error = await assertRejects(
      () => booted.service.callTool('wx-workbench', 'wx', 'workbench_wx_account_list', {}),
      'workbench_unauthorized',
      `HTTP ${String(status)} 投影鉴权失败`,
    )
    assert.equal(error.payload, undefined, '传输层失败不带业务 envelope')
    assert.equal(error.message.includes('secret-upstream-body-must-not-leak'), false, '响应体不进入 message')
  }
})

test('K2：500 / 503 / 429 → workbench_server_error', async () => {
  for (const status of [500, 503, 429]) {
    const fixture = await startWorkbenchFixture()
    const booted = await boot({ fixture })
    await booted.service.callTool('wx-workbench', 'wx', 'workbench_wx_account_list', {})
    fixture.setFault(status)
    await assertRejects(
      () => booted.service.callTool('wx-workbench', 'wx', 'workbench_wx_work_list', {}),
      'workbench_server_error',
      `HTTP ${String(status)} 投影服务端故障`,
    )
    fixture.setFault(null)
    const outcome = await booted.service.callTool('wx-workbench', 'wx', 'workbench_wx_work_list', {})
    assert.deepEqual(outcome.structuredContent, { ok: true, tool: 'workbench_wx_work_list' })
  }
})

test('K3：404 → workbench_protocol_error，连接失效后下一次调用重新握手', async () => {
  const fixture = await startWorkbenchFixture()
  const booted = await boot({ fixture })
  await booted.service.callTool('wx-workbench', 'wx', 'workbench_wx_account_list', {})
  fixture.setFault(404)
  await assertRejects(
    () => booted.service.callTool('wx-workbench', 'wx', 'workbench_wx_work_list', {}),
    'workbench_protocol_error',
    '404 投影协议错误',
  )
  fixture.setFault(null)
  // 缓存连接上的单次调用只增加 1 个请求（tools/call）；重连则会重新 initialize。
  const requestsBefore = fixture.authorization.length
  await booted.service.callTool('wx-workbench', 'wx', 'workbench_wx_work_list', {})
  const growth = fixture.authorization.length - requestsBefore
  assert.ok(growth >= 2, `失效后重连应重新握手（实际新增 ${String(growth)} 个请求）`)
  assert.ok(fixture.authorization.slice(requestsBefore).every(value => value === 'Bearer test-model-key'), '重连仍携带同一 key')
})

test('K4：未广播先稳定投影；服务端新增工具后下一次调用先刷新广播再成功', async () => {
  const fixture = await startWorkbenchFixture()
  const booted = await boot({ fixture, clock: true })
  const toolName = 'workbench_wx_not_deployed_yet'
  await assertRejects(
    () => booted.service.callTool('wx-workbench', 'wx', toolName, {}),
    'workbench_tool_unavailable',
    '连接窗口内的未广播工具不发请求',
  )
  assert.equal(booted.fixture.toolCalls.length, 0, '未广播不发 tools/call')
  const requestsBefore = fixture.authorization.length
  fixture.addExtraTool(toolName)
  clockMs += 61_000
  const outcome = await booted.service.callTool('wx-workbench', 'wx', toolName, {})
  assert.deepEqual(outcome.structuredContent, { ok: true, tool: toolName })
  const growth = fixture.authorization.length - requestsBefore
  assert.ok(growth >= 2, `刷新路径应先发 tools/list 再发 tools/call（实际新增 ${String(growth)} 个请求）`)
  assert.deepEqual(fixture.toolCalls, [toolName])
})

test('K5：60 秒窗口内连续两次未广播只刷一次 tools/list（注入时钟）', async () => {
  const fixture = await startWorkbenchFixture()
  const booted = await boot({ fixture, clock: true })
  const missingA = 'workbench_wx_missing_a'
  const missingB = 'workbench_wx_missing_b'
  // 先建立连接（连接期 tools/list 计入刷新窗口起点），再前拨时钟到满窗。
  await booted.service.callTool('wx-workbench', 'wx', 'workbench_wx_account_list', {})
  clockMs += 61_000
  await assertRejects(
    () => booted.service.callTool('wx-workbench', 'wx', missingA, {}),
    'workbench_tool_unavailable',
    '满窗后第一次未广播触发刷新后仍投影',
  )
  const requestsAfterFirstRefresh = fixture.authorization.length
  // 刷新发生在第一次调用内完成，这里只验证窗口内不再刷。
  clockMs += 10_000
  await assertRejects(
    () => booted.service.callTool('wx-workbench', 'wx', missingB, {}),
    'workbench_tool_unavailable',
    '窗口内第二次未广播不刷新',
  )
  assert.equal(fixture.authorization.length, requestsAfterFirstRefresh, '窗口内的未广播调用不发任何请求')
})

test('K8：未广播触发的刷新遇 401 → workbench_unauthorized 且连接失效，下一次调用重新握手', async () => {
  const fixture = await startWorkbenchFixture()
  const booted = await boot({ fixture, clock: true })
  const toolName = 'workbench_wx_not_deployed_yet'
  await booted.service.callTool('wx-workbench', 'wx', 'workbench_wx_account_list', {})
  clockMs += 61_000
  fixture.setFault(401)
  await assertRejects(
    () => booted.service.callTool('wx-workbench', 'wx', toolName, {}),
    'workbench_unauthorized',
    '刷新阶段的鉴权失败同样投影鉴权码',
  )
  fixture.setFault(null)
  fixture.addExtraTool(toolName)
  const requestsBefore = fixture.authorization.length
  const outcome = await booted.service.callTool('wx-workbench', 'wx', toolName, {})
  assert.deepEqual(outcome.structuredContent, { ok: true, tool: toolName })
  const growth = fixture.authorization.length - requestsBefore
  assert.ok(growth >= 3, `刷新 401 后连接已失效，下一次调用应重新握手（initialize + tools/list + tools/call，实际新增 ${String(growth)} 个请求）`)
})

test('K9：并发未广播调用共享单飞刷新，只产生一次 tools/list 请求（注入时钟 + 请求延迟）', async () => {
  const fixture = await startWorkbenchFixture()
  const booted = await boot({ fixture, clock: true })
  await booted.service.callTool('wx-workbench', 'wx', 'workbench_wx_account_list', {})
  const baseline = fixture.authorization.length
  const missingA = 'workbench_wx_missing_a'
  const missingB = 'workbench_wx_missing_b'
  clockMs += 61_000
  fixture.setRequestDelay(150)
  const first = booted.service.callTool('wx-workbench', 'wx', missingA, {})
  const second = booted.service.callTool('wx-workbench', 'wx', missingB, {})
  await assertRejects(() => first, 'workbench_tool_unavailable', '并发未广播调用 a')
  await assertRejects(() => second, 'workbench_tool_unavailable', '并发未广播调用 b')
  fixture.setRequestDelay(null)
  assert.equal(fixture.authorization.length - baseline, 1, '两个并发未广播调用只产生一次刷新请求')
})

/** 等刷新请求真正到达假 server（authorization 计数超过基线），带超时上限。 */
async function waitForRefreshArrival(fixture: WorkbenchFixture, baseline: number): Promise<void> {
  const deadline = Date.now() + 5_000
  while (fixture.authorization.length <= baseline) {
    if (Date.now() > deadline) throw new Error('refresh request never reached the fixture')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

/** 等待观测请求中出现匹配的请求（fixture 端已收到，含被屏障挂起的），带超时上限。`fromIndex` 跳过基线之前的历史请求。 */
async function waitForRequest(fixture: WorkbenchFixture, match: (request: ObservedWorkbenchRequest) => boolean, what: string, fromIndex = 0): Promise<ObservedWorkbenchRequest> {
  const deadline = Date.now() + 5_000
  for (;;) {
    const found = fixture.requests.slice(fromIndex).find(match)
    if (found !== undefined) return found
    if (Date.now() > deadline) throw new Error(`fixture never received the request: ${what}`)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

/** 观测请求按形态过滤的辅助，测试断言用；`fromIndex` 只统计基线之后的窗口。 */
function countRequests(fixture: WorkbenchFixture, match: (request: ObservedWorkbenchRequest) => boolean, fromIndex = 0): number {
  return fixture.requests.slice(fromIndex).filter(match).length
}

test('K10：并发未广播调用——首发调用方取消刷新后，未取消的后到者以自己的结果收尾', async () => {
  const fixture = await startWorkbenchFixture()
  const booted = await boot({ fixture, clock: true })
  await booted.service.callTool('wx-workbench', 'wx', 'workbench_wx_account_list', {})
  clockMs += 61_000
  fixture.setRequestDelay(150)
  const baseline = fixture.authorization.length
  const toolCallsBaseline = fixture.toolCalls.length
  const controller = new AbortController()
  const first = booted.service.callTool('wx-workbench', 'wx', 'workbench_wx_missing_a', {}, controller.signal)
  const second = booted.service.callTool('wx-workbench', 'wx', 'workbench_wx_missing_b', {})
  // 等刷新请求真正到达服务端再取消，避免启动竞态（写法同「卸载中止 in-flight」用例）。
  await waitForRefreshArrival(fixture, baseline)
  controller.abort()
  await assertRejects(() => first, 'workbench_call_cancelled', '首发调用方取消刷新')
  await assertRejects(() => second, 'workbench_tool_unavailable', '未取消的后到者以自己的剩余预算重试后收尾')
  fixture.setRequestDelay(null)
  // 首发刷新 + 后到者重试共两次 tools/list；SDK 对被中止的在途请求按协议补发
  // 一条 notifications/cancelled POST，故总请求增量为 3。
  assert.equal(fixture.authorization.length - baseline, 3, '两次 tools/list + 一条协议取消通知')
  assert.equal(fixture.toolCalls.length, toolCallsBaseline, '全程零新增 tools/call')
})

test('K11：刷新在途时卸载 / 凭证更新，本次调用作废', async () => {
  // (a) 卸载：悬挂刷新在途时 dispose，本次调用以 workbench_unavailable 收尾且不发 tools/call。
  {
    const fixture = await startWorkbenchFixture()
    const booted = await boot({ fixture, clock: true })
    await booted.service.callTool('wx-workbench', 'wx', 'workbench_wx_account_list', {})
    clockMs += 61_000
    fixture.setRequestDelay(150)
    const baseline = fixture.authorization.length
    const toolCallsBaseline = fixture.toolCalls.length
    const pending = booted.service.callTool('wx-workbench', 'wx', 'workbench_wx_missing_a', {})
    // reject 发生在 dispose 等待期间、断言注册之前：预挂消费者防未处理拒绝。
    pending.catch(() => undefined)
    await waitForRefreshArrival(fixture, baseline)
    await booted.ctx.fiber.dispose()
    await assertRejects(() => pending, 'workbench_unavailable', '刷新在途卸载使本次调用作废')
    fixture.setRequestDelay(null)
    assert.equal(fixture.toolCalls.length, toolCallsBaseline, '作废的调用不发 tools/call')
  }
  // (b) 凭证更新：悬挂刷新在途时轮换 key，本次调用作废，下一次调用重新握手。
  {
    const fixture = await startWorkbenchFixture()
    const booted = await boot({ fixture, clock: true })
    await booted.service.callTool('wx-workbench', 'wx', 'workbench_wx_account_list', {})
    clockMs += 61_000
    fixture.setRequestDelay(150)
    const baseline = fixture.authorization.length
    const pending = booted.service.callTool('wx-workbench', 'wx', 'workbench_wx_missing_a', {})
    await waitForRefreshArrival(fixture, baseline)
    booted.emitCredentialUpdate()
    await assertRejects(() => pending, 'workbench_unavailable', '刷新在途凭证更新使本次调用作废')
    fixture.setRequestDelay(null)
    const requestsBefore = fixture.authorization.length
    const outcome = await booted.service.callTool('wx-workbench', 'wx', 'workbench_wx_account_list', {})
    assert.deepEqual(outcome.structuredContent, { ok: true, tool: 'workbench_wx_account_list' })
    const growth = fixture.authorization.length - requestsBefore
    assert.ok(growth >= 2, `失效后重连应重新握手（实际新增 ${String(growth)} 个请求）`)
  }
})

test('错误分类：SDK 结果校验失败 → workbench_protocol_error；诊断文本只含错误码与白名单 issue 路径', () => {
  // 2026-12-06 事故形态：SDK 把 zod issues 内嵌在 SdkError(INVALID_RESULT) 的 message 里。
  const invalidResult = Object.assign(
    new Error('Invalid result for tools/list: [{"code":"invalid_value","values":["object"],"path":["tools",133,"outputSchema","type"],"message":"Invalid input: expected \\"object\\""},{"code":"invalid_value","values":["object"],"path":["tools",134,"outputSchema","type"],"message":"Invalid input: expected \\"object\\""}]'),
    { name: 'SdkError', code: 'INVALID_RESULT' },
  )
  assert.equal(classifyTransportError(invalidResult), 'workbench_protocol_error', '结果校验失败不再是 network_error')
  const described = describeTransportError(invalidResult)
  assert.ok(described.includes('SdkError[INVALID_RESULT]'), `诊断文本含错误名与码：${described}`)
  assert.ok(described.includes('tools.133.outputSchema.type'), `诊断文本含 issue 路径：${described}`)
  assert.ok(described.includes('tools.134.outputSchema.type'), `诊断文本含全部 issue 路径：${described}`)
  // 绝不进入诊断文本：issue 的值与消息（更不会有响应体/头部）。
  assert.equal(described.includes('values'), false, 'issue 值不进入诊断文本')
  assert.equal(described.includes('Invalid input'), false, 'issue 消息不进入诊断文本')
  // 安全边界：非 INVALID_RESULT 的错误绝不解析 message——SdkHttpError 的 message 含上游响应体。
  const httpWithBody = Object.assign(
    new Error('Error POSTing to endpoint: {"path":["secret-token-from-upstream-body"]}'),
    { name: 'SdkHttpError', status: 502 },
  )
  assert.equal(classifyTransportError(httpWithBody), 'workbench_server_error')
  assert.equal(describeTransportError(httpWithBody).includes('secret-token'), false, '上游响应体不进入诊断文本')
  // 安全边界：路径段是服务端可控文本——换行/空白/冒号/超长段整条丢弃，防止日志伪造与泄漏。
  const forged = Object.assign(
    new Error('Invalid result for tools/list: [{"path":["a\\nFORGED LOG LINE"]},{"path":["Authorization: Bearer abc"]},{"path":["' + 'x'.repeat(200) + '"]},{"path":[]},{"path":["tools",7,"outputSchema","type"]}]'),
    { name: 'SdkError', code: 'INVALID_RESULT' },
  )
  const forgedDescribed = describeTransportError(forged)
  assert.equal(forgedDescribed.includes('\n'), false, '换行不进入诊断文本')
  assert.equal(forgedDescribed.includes('FORGED'), false, '含换行的路径段被丢弃')
  assert.equal(forgedDescribed.includes('Authorization'), false, '含空格/冒号的路径段被丢弃')
  assert.equal(forgedDescribed.includes('xxxx'), false, '超长路径段被丢弃')
  assert.equal(forgedDescribed.endsWith('at '), false, '空路径不产生悬挂的 at')
  assert.ok(forgedDescribed.includes('tools.7.outputSchema.type'), `合规路径仍保留：${forgedDescribed}`)
  // 全部路径都被总长上限丢弃时不产生悬挂的 "at "。
  const tooLong = Object.assign(
    new Error('Invalid result for tools/list: [{"path":["' + 'a'.repeat(200) + '"]}'),
    { name: 'SdkError', code: 'INVALID_RESULT' },
  )
  assert.equal(describeTransportError(tooLong), 'SdkError[INVALID_RESULT]')
  // 纵深防御：name / code 也只放行标识符样 token。
  assert.equal(describeTransportError(Object.assign(new Error('x'), { name: 'Bad\nName', code: 'ok' })), 'Error[ok]')
  assert.equal(describeTransportError(Object.assign(new Error('x'), { name: 'SdkError', code: 'INVALID RESULT' })), 'SdkError')
  // 直接挂 issues 数组的形态同样清洗。
  const withIssues = Object.assign(new Error('x'), {
    name: 'SdkError',
    code: 'INVALID_RESULT',
    issues: [{ path: ['tools', 1, 'ok'] }, { path: ['bad segment'] }, { path: 'not-an-array' }],
  })
  const issuesDescribed = describeTransportError(withIssues)
  assert.ok(issuesDescribed.includes('tools.1.ok'), issuesDescribed)
  assert.equal(issuesDescribed.includes('bad'), false, issuesDescribed)
  // SDK 其它码：请求超时 → 调用超时；连接/发送类 → 仍是网络错误；协议错误 → 协议错误。
  assert.equal(classifyTransportError(Object.assign(new Error('t'), { name: 'SdkError', code: 'REQUEST_TIMEOUT' })), 'workbench_call_timeout')
  assert.equal(classifyTransportError(Object.assign(new Error('c'), { name: 'SdkError', code: 'CONNECTION_CLOSED' })), 'workbench_network_error')
  assert.equal(classifyTransportError(Object.assign(new Error('s'), { name: 'SdkError', code: 'SEND_FAILED' })), 'workbench_network_error')
  assert.equal(classifyTransportError(Object.assign(new Error('p'), { name: 'ProtocolError' })), 'workbench_protocol_error')
  assert.equal(describeTransportError(Object.assign(new Error('p'), { name: 'ProtocolError', code: -32601 })), 'ProtocolError[-32601]', '数字 JSON-RPC 码不敏感，一并输出便于排查')
  // 带 HTTP status 的 SdkError 先按 status 投影（防御 SDK 未来把 SdkHttpError 的 name 改掉）。
  assert.equal(classifyTransportError(Object.assign(new Error('h'), { name: 'SdkError', code: 'CLIENT_HTTP_NOT_IMPLEMENTED', status: 401 })), 'workbench_unauthorized')
  // 未带码的普通异常沿用网络错误投影；非 Error 值有稳定描述。
  assert.equal(classifyTransportError(new Error('boom')), 'workbench_network_error')
  assert.equal(describeTransportError(new Error('plain')), 'Error')
  assert.equal(describeTransportError('oops'), 'non-error string')
  assert.equal(describeTransportError(Object.assign(new Error('x'), { name: 'SdkError' })), 'SdkError', '无码时只保留错误名')
})

/**
 * A fake SDK client typed by the connector's own `ToolListingClient` port (no casts):
 * strict `listTools` rejects with the given code; `request` serves scripted pages
 * keyed by cursor (`''` = first page) and parses them with the caller's schema.
 */
function fakeListClient(options: { strictCode?: string; pages: Record<string, { tools?: unknown; nextCursor?: unknown }> }): {
  client: ToolListingClient
  seenCursors: Array<string | undefined>
} {
  const seenCursors: Array<string | undefined> = []
  const client: ToolListingClient = {
    async listTools() {
      throw Object.assign(new Error('Invalid result for tools/list'), { name: 'SdkError', code: options.strictCode ?? 'INVALID_RESULT' })
    },
    async request(request, resultSchema) {
      // `request` 是 SDK 的 Request 联合类型，各成员 params 形态不同：这里只认 cursor 字符串。
      const params: unknown = 'params' in request ? request.params : undefined
      const cursor = typeof params === 'object' && params !== null && 'cursor' in params && typeof params.cursor === 'string'
        ? params.cursor
        : undefined
      seenCursors.push(cursor)
      const page = options.pages[cursor ?? '']
      if (page === undefined) throw new Error(`unexpected cursor ${String(cursor)}`)
      return resultSchema.parse(page)
    },
  }
  return { client, seenCursors }
}

test('listToolNames：严格 listTools 通过时原样使用；INVALID_RESULT 才回退宽松取名（翻页/畸形条目/上限）', async () => {
  // 合规服务端：严格路径成功，不发 request()。
  const compliant: ToolListingClient = {
    async listTools() { return { tools: [{ name: 'a' }, { name: 'b' }] } },
    async request() { assert.fail('合规服务端不应走宽松路径') },
  }
  assert.deepEqual([...await listToolNames(compliant, {})], ['a', 'b'])
  // 非 INVALID_RESULT 的失败原样抛出，不回退（网络/超时由调用方按既定规则投影）。
  const timeout = fakeListClient({ strictCode: 'REQUEST_TIMEOUT', pages: { '': { tools: [{ name: 'x' }] } } })
  await assert.rejects(
    () => listToolNames(timeout.client, {}),
    (error: unknown) => (error as { code?: unknown }).code === 'REQUEST_TIMEOUT',
  )
  // 回退路径：两页聚合、null / 无 name / 非对象 / undefined / 空 name 条目逐条跳过、tools 为 null 不致命。
  const paged = fakeListClient({
    pages: {
      '': { tools: [{ name: 'a' }, null, { description: 'no name' }, 'not-an-object', undefined, { name: '' }, { name: 'b' }], nextCursor: 'p2' },
      p2: { tools: null, nextCursor: null },
    },
  })
  assert.deepEqual([...await listToolNames(paged.client, {})], ['a', 'b'])
  assert.deepEqual(paged.seenCursors, [undefined, 'p2'])
  // 游标不前进（服务端反复返回同一游标）→ 终止，不死循环。
  const stuck = fakeListClient({ pages: { '': { tools: [{ name: 'a' }], nextCursor: 'same' }, same: { tools: [{ name: 'b' }], nextCursor: 'same' } } })
  assert.deepEqual([...await listToolNames(stuck.client, {})], ['a', 'b'])
  assert.equal(stuck.seenCursors.length, 2)
  // 翻页到顶（100 页）仍有时继续给游标 → 协议错误，而不是静默把后续工具判成未广播。
  const endlessPages: Record<string, { tools?: unknown; nextCursor?: unknown }> = {}
  for (let index = 0; index < 100; index += 1) {
    endlessPages[index === 0 ? '' : `c${String(index)}`] = { tools: [{ name: `t${String(index)}` }], nextCursor: `c${String(index + 1)}` }
  }
  const endless = fakeListClient({ pages: endlessPages })
  await assert.rejects(
    () => listToolNames(endless.client, {}),
    (error: unknown) => (error as { code?: unknown }).code === 'workbench_protocol_error',
    '翻页到顶仍有时继续给游标应以协议错误结束',
  )
  assert.equal(endless.seenCursors.length, 100, '到顶前恰好请求了 100 页')
})

test('refreshToolNames 集成路径：宽松取名翻页到顶的 workbench_protocol_error 不被重新投影为 network_error', async () => {
  const endlessPages: Record<string, { tools?: unknown; nextCursor?: unknown }> = {}
  for (let index = 0; index < 100; index += 1) {
    endlessPages[index === 0 ? '' : `c${String(index)}`] = { tools: [{ name: `t${String(index)}` }], nextCursor: `c${String(index + 1)}` }
  }
  const { client } = fakeListClient({ pages: endlessPages })
  const connection: ToolListHolder = { client, toolNames: new Set<string>(), refreshInFlight: undefined }
  await assert.rejects(
    () => refreshToolNames(connection, 5_000, undefined),
    (error: unknown) => error instanceof WorkbenchMcpError && error.code === 'workbench_protocol_error',
    '翻页到顶的错误经集成路径必须保持 workbench_protocol_error',
  )
})

test('K12：tools/list 含不合规 outputSchema 工具与畸形条目 → 严格路径被拒后回退宽松取名，连接与其它工具照常可用', async () => {
  const malformedTool = 'workbench_wx_malformed_output'
  const fixture = await startWorkbenchFixture({
    malformedOutputSchemaTool: malformedTool,
    malformedEntries: [null, { description: 'fixture: entry without a name' }],
  })
  // 前置：SDK 自带的严格 client.listTools() 以 INVALID_RESULT 拒绝这张列表，且 issue
  // 路径明确指向 outputSchema.type——证明夹具复现了线上形态（顶层缺 type:"object"）。
  {
    const strict = new Client({ name: 'strict-probe', version: '1.0.0' })
    await strict.connect(new StreamableHTTPClientTransport(new URL(fixture.url)))
    let observed: unknown
    try {
      await strict.listTools()
      assert.fail('严格 listTools 必须拒绝含不合规工具的列表')
    } catch (error) {
      observed = error
    }
    assert.equal((observed as { code?: unknown }).code, 'INVALID_RESULT')
    assert.ok(describeTransportError(observed).includes('outputSchema.type'), `issue 路径指向 outputSchema.type：${describeTransportError(observed)}`)
    await strict.close().catch(() => undefined)
  }
  const booted = await boot({ fixture })
  const before = fixture.authorization.length
  // 修复前：connect 阶段的 listTools 整表校验失败 → workbench_network_error，连接断开。
  // 修复后：严格路径被拒 → 回退宽松取名（多一次 tools/list），连接保持，好工具照常调用。
  const outcome = await booted.service.callTool('wx-workbench', 'wx', 'workbench_wx_account_list', {})
  assert.deepEqual(outcome.structuredContent, { ok: true, tool: 'workbench_wx_account_list' })
  assert.deepEqual(fixture.toolCalls, ['workbench_wx_account_list'], '好工具的 tools/call 到达服务端')
  const growthWithFallback = fixture.authorization.length - before
  // 对照：合规服务端走严格路径，比回退路径恰好少一次 tools/list。
  const compliantFixture = await startWorkbenchFixture()
  const compliant = await boot({ fixture: compliantFixture })
  const compliantBefore = compliantFixture.authorization.length
  await compliant.service.callTool('wx-workbench', 'wx', 'workbench_wx_account_list', {})
  const growthStrict = compliantFixture.authorization.length - compliantBefore
  assert.equal(growthWithFallback, growthStrict + 1, `回退路径应恰好多一次 tools/list（严格 ${String(growthStrict)} vs 回退 ${String(growthWithFallback)}）`)
  // 不合规工具也在广播集合里：按广播判定可用（不是 tool_unavailable），调用以服务端
  // 对未知工具的业务/协议错误收尾——绝不是"连接阶段网络错误"。
  let observed: WorkbenchMcpError | undefined
  try {
    await booted.service.callTool('wx-workbench', 'wx', malformedTool, {})
    assert.fail('合成工具不存在于服务端，调用应当失败')
  } catch (error) {
    assert.ok(error instanceof WorkbenchMcpError, `expected WorkbenchMcpError, got ${String(error)}`)
    observed = error
  }
  assert.notEqual(observed?.code, 'workbench_tool_unavailable', '不合规工具已广播，不得判为未广播')
  assert.notEqual(observed?.code, 'workbench_network_error', '不得投影为网络错误')
})

test('K13：open 失败后冷却期内复用稳定投影不重连，到期再试且退避翻倍；凭证更新清零冷却', async () => {
  const fixture = await startWorkbenchFixture()
  fixture.setFault(503)
  const booted = await boot({ fixture, clock: true })
  const call = (): Promise<unknown> => booted.service.callTool('wx-workbench', 'wx', 'workbench_wx_account_list', {})
  // 第 1 次失败：发起一次握手（attemptCost = 这次握手产生的请求数），记录冷却 1000ms。
  const first = await assertRejects(call, 'workbench_server_error', '首次 open 失败')
  const attemptCost = fixture.authorization.length
  assert.ok(attemptCost >= 1, '首次失败至少发出 1 个请求')
  const afterFirst = fixture.authorization.length
  // 冷却期内：复用同一个稳定投影实例，零新请求（修复前每次调用都重新握手）。
  const cachedA = await assertRejects(call, 'workbench_server_error', '冷却期内复用投影')
  const cachedB = await assertRejects(call, 'workbench_server_error', '冷却期内复用投影（第二次）')
  assert.strictEqual(cachedA, first, '冷却期内复用同一个错误实例')
  assert.strictEqual(cachedB, first, '冷却期内复用同一个错误实例')
  assert.equal(fixture.authorization.length, afterFirst, '冷却期内零新请求')
  // 冷却到期（1000ms）：放行一次新尝试（成本与首次相同），再失败 → 冷却翻倍到 2000ms。
  clockMs += 1_000
  await assertRejects(call, 'workbench_server_error', '冷却到期重试')
  assert.equal(fixture.authorization.length, afterFirst + attemptCost, '冷却到期恰好发起一次新握手')
  // 翻倍后的 2000ms 冷却未满：仍复用投影；满 2000ms 才再试（第三次冷却 4000ms）。
  clockMs += 1_500
  await assertRejects(call, 'workbench_server_error', '2000ms 冷却未满：复用投影')
  assert.equal(fixture.authorization.length, afterFirst + attemptCost, '2000ms 冷却未满：零新请求')
  clockMs += 500
  await assertRejects(call, 'workbench_server_error', '第二次冷却到期重试')
  assert.equal(fixture.authorization.length, afterFirst + 2 * attemptCost, '第二次冷却到期恰好发起一次新握手')
  // 凭证更新 → 连接失效并清零冷却：不等冷却到期，下一次调用立即重新握手。
  booted.emitCredentialUpdate()
  await assertRejects(call, 'workbench_server_error', '凭证更新后立即重试')
  assert.equal(fixture.authorization.length, afterFirst + 3 * attemptCost, '凭证更新清零冷却：立即发起新握手')
  // 服务恢复且冷却到期：重连成功，退避清零。
  fixture.setFault(null)
  clockMs += 1_000
  const outcome = await booted.service.callTool('wx-workbench', 'wx', 'workbench_wx_account_list', {})
  assert.deepEqual(outcome.structuredContent, { ok: true, tool: 'workbench_wx_account_list' })
})

// --- sysmgmt-workbench 实施单 §10.1：新增 caller 的域门契约 ---

test('sysmgmt-workbench caller 放行 hr / im / media 域工具', () => {
  assert.equal(isAllowedFor('sysmgmt-workbench', 'workbench_hr_role_list'), true)
  assert.equal(isAllowedFor('sysmgmt-workbench', 'workbench_im_bot_bindings_list'), true)
  assert.equal(isAllowedFor('sysmgmt-workbench', 'workbench_media_tasks_list'), true)
  assert.equal(isAllowedFor('sysmgmt-workbench', 'workbench_media_tasks_summary'), true)
  assert.equal(isAllowedFor('sysmgmt-workbench', 'workbench_media_task_get'), true)
  assert.equal(isAllowedFor('sysmgmt-workbench', 'workbench_wx_work_list'), false, 'sysmgmt-workbench 不得触达 wx')
  assert.equal(isAllowedFor('workbench-access', 'workbench_media_tasks_list'), false, 'workbench-access 不得触达 media')
  assert.equal(isAllowedFor('hr-workbench', 'workbench_im_bot_bindings_list'), false)
  assert.equal(isAllowedFor('workbench-access', 'workbench_im_bot_bindings_list'), false)
  assert.equal(isAllowedFor('im-bots', 'workbench_hr_role_list'), false)
})

test('workbench-access caller 放行 hr 域、拒绝跨域', () => {
  assert.equal(isAllowedFor('workbench-access', 'workbench_hr_comptime_summary_list'), true)
  assert.equal(isAllowedFor('workbench-access', 'workbench_douyin_accounts_list'), false)
})

// --- 连接换代与卸载（1215 实施单 WC/LC05）：可控交错回归 ---

/**
 * 刷新单飞的脚本化 `listTools`：首次调用挂起直到脚本放行（放行成功、注入稳定
 * 错误、或等待方 signal 中止），后续调用立即成功。`request` 断言不应被触达——
 * 刷新重试只走 `listTools`，脚本化的稳定错误不触发宽松取名。
 */
function scriptedRefreshClient(): {
  client: ToolListingClient
  started: () => number
  settleFirst(outcome: { names?: string[]; error?: WorkbenchMcpError }): void
} {
  let startedCount = 0
  const firstGate = Promise.withResolvers<{ names?: string[]; error?: WorkbenchMcpError }>()
  const client: ToolListingClient = {
    async listTools(_params, options) {
      startedCount += 1
      if (startedCount > 1) return { tools: [{ name: 'workbench_refresh_retry_ok' }] }
      const signal = options?.signal
      const abortGate = Promise.withResolvers<never>()
      const onAbort = (): void => {
        signal?.removeEventListener('abort', onAbort)
        abortGate.reject(new DOMException('The operation was aborted', 'AbortError'))
      }
      if (signal?.aborted === true) onAbort()
      else signal?.addEventListener('abort', onAbort, { once: true })
      try {
        const outcome = await Promise.race([firstGate.promise, abortGate.promise])
        if (outcome.error !== undefined) throw outcome.error
        return { tools: (outcome.names ?? []).map(name => ({ name })) }
      } finally {
        signal?.removeEventListener('abort', onAbort)
      }
    },
    async request() { assert.fail('刷新重试只走 listTools，不应进入宽松取名') },
  }
  return {
    client,
    started: () => startedCount,
    settleFirst: (outcome) => { firstGate.resolve(outcome) },
  }
}

test('WC06：刷新单飞——首发取消/超时后加入者按剩余预算至多补一次只读刷新；已取消、无预算、传输失败不重试', async () => {
  const newHolder = (client: ToolListingClient): ToolListHolder => ({ client, toolNames: new Set<string>(), refreshInFlight: undefined })
  const isCode = (code: WorkbenchErrorCode) => (error: unknown): boolean => error instanceof WorkbenchMcpError && error.code === code
  // (a) 首发取消：未取消的加入者补刷恰好一次并以补刷结果收尾。
  {
    const scripted = scriptedRefreshClient()
    const holder = newHolder(scripted.client)
    const starterController = new AbortController()
    const starter = refreshToolNames(holder, 5_000, starterController.signal)
    const joiner = refreshToolNames(holder, 5_000, undefined)
    await new Promise(resolve => setTimeout(resolve, 10))
    starterController.abort()
    scripted.settleFirst({ names: ['workbench_refresh_late'] })
    await assert.rejects(starter, isCode('workbench_call_cancelled'), '首发取消原样投影')
    await joiner
    assert.equal(scripted.started(), 2, '加入者恰好补刷一次')
    assert.deepEqual([...holder.toolNames], ['workbench_refresh_retry_ok'], '补刷结果写回所属连接')
  }
  // (b) 首发超时：加入者补刷恰好一次。
  {
    const scripted = scriptedRefreshClient()
    const holder = newHolder(scripted.client)
    const starter = refreshToolNames(holder, 60, undefined)
    // starter 在观察窗口（120ms 静置）内即 reject：预挂消费者防未处理拒绝。
    starter.catch(() => undefined)
    const joiner = refreshToolNames(holder, 5_000, undefined)
    await new Promise(resolve => setTimeout(resolve, 120))
    await assert.rejects(starter, isCode('workbench_call_timeout'), '首发超时原样投影')
    await joiner
    assert.equal(scripted.started(), 2, '加入者恰好补刷一次')
  }
  // (c) 已取消的加入者：共享失败原样抛出，不补刷。
  {
    const scripted = scriptedRefreshClient()
    const holder = newHolder(scripted.client)
    const joinerController = new AbortController()
    const starter = refreshToolNames(holder, 5_000, undefined)
    const joiner = refreshToolNames(holder, 5_000, joinerController.signal)
    await new Promise(resolve => setTimeout(resolve, 10))
    joinerController.abort()
    scripted.settleFirst({ error: new WorkbenchMcpError('workbench_call_timeout', 'scripted starter timeout') })
    await assert.rejects(starter, isCode('workbench_call_timeout'))
    await assert.rejects(joiner, isCode('workbench_call_timeout'), '已取消的加入者原样收尾')
    assert.equal(scripted.started(), 1, '已取消的加入者不触发补刷')
  }
  // (d) 无预算的加入者：剩余预算耗尽返回超时，不从满预算重跑。
  {
    const scripted = scriptedRefreshClient()
    const holder = newHolder(scripted.client)
    const starter = refreshToolNames(holder, 5_000, undefined)
    const joiner = refreshToolNames(holder, 40, undefined)
    await new Promise(resolve => setTimeout(resolve, 120))
    scripted.settleFirst({ error: new WorkbenchMcpError('workbench_call_timeout', 'scripted starter timeout') })
    await assert.rejects(joiner, isCode('workbench_call_timeout'), '剩余预算耗尽投影超时')
    await assert.rejects(starter, isCode('workbench_call_timeout'))
    assert.equal(scripted.started(), 1, '无预算不补刷')
  }
  // (e) 传输失败：所有等待者得到同一投影，不补刷。
  {
    const scripted = scriptedRefreshClient()
    const holder = newHolder(scripted.client)
    const starter = refreshToolNames(holder, 5_000, undefined)
    const joiner = refreshToolNames(holder, 5_000, undefined)
    await new Promise(resolve => setTimeout(resolve, 10))
    scripted.settleFirst({ error: new WorkbenchMcpError('workbench_server_error', 'scripted transport failure') })
    await assert.rejects(starter, isCode('workbench_server_error'))
    await assert.rejects(joiner, isCode('workbench_server_error'), '传输失败原样投影')
    assert.equal(scripted.started(), 1, '传输失败不补刷')
  }
})

test('WC01：握手一暂停期间换 Key，握手二先成功；放行后旧产物恰好关闭一次，第二连接复用，无第三次握手', async () => {
  const fixture = await startWorkbenchFixture()
  const booted = await boot({ fixture, callTimeoutMs: 30_000 })
  const service = booted.service
  fixture.holdRequests(request => request.rpcMethod === 'initialize')
  const stale = service.callTool('wx-workbench', 'wx', 'workbench_wx_account_list', {})
  await waitForRequest(fixture, r => r.rpcMethod === 'initialize' && r.authorization === 'Bearer test-model-key', 'stale handshake')
  booted.setKey('rotated-model-key')
  booted.emitCredentialUpdate()
  const fresh = service.callTool('wx-workbench', 'wx', 'workbench_wx_account_list', {})
  await waitForRequest(fixture, r => r.rpcMethod === 'initialize' && r.authorization === 'Bearer rotated-model-key', 'fresh handshake')
  // 握手二先成功：新连接完成握手并被本次调用复用。
  fixture.releaseHeldRequests(r => r.authorization === 'Bearer rotated-model-key')
  const freshOutcome = await fresh
  assert.deepEqual(freshOutcome.structuredContent, { ok: true, tool: 'workbench_wx_account_list' })
  // 放行握手一：旧 open 产物世代自检作废并自行关闭。
  fixture.releaseHeldRequests()
  await assertRejects(() => stale, 'workbench_unavailable', '过时握手产物被世代自检作废')
  // stateless transport 的 close 不产生网络信号（无会话 DELETE）：旧产物终止由
  // 「旧 key 请求序列不再增长」表达；误关第二连接会使后续调用重新握手，被
  // 下方复用断言捕获。
  const staleRequestCount = countRequests(fixture, r => r.authorization === 'Bearer test-model-key')
  await new Promise(resolve => setTimeout(resolve, 200))
  assert.equal(countRequests(fixture, r => r.rpcMethod === 'initialize'), 2, '恰好两次握手，无第三次')
  assert.equal(countRequests(fixture, r => r.authorization === 'Bearer test-model-key'), staleRequestCount, '旧产物自检终止后不再产生请求')
  assert.equal(countRequests(fixture, r => r.rpcMethod === 'tools/call' && r.authorization === 'Bearer test-model-key'), 0, '旧连接上零业务调用')
  // 再调用复用第二连接：无新握手，仅 tools/call。
  const replay = await service.callTool('wx-workbench', 'wx', 'workbench_wx_account_list', {})
  assert.deepEqual(replay.structuredContent, { ok: true, tool: 'workbench_wx_account_list' })
  assert.equal(countRequests(fixture, r => r.rpcMethod === 'initialize'), 2, '复用第二连接，无新握手')
})

test('WC02：握手一先结束，第三个调用加入仍在途的握手二，旧建连不清新状态，无第三次握手', async () => {
  const fixture = await startWorkbenchFixture()
  const booted = await boot({ fixture, callTimeoutMs: 30_000 })
  const service = booted.service
  fixture.holdRequests(request => request.rpcMethod === 'initialize')
  const stale = service.callTool('wx-workbench', 'wx', 'workbench_wx_account_list', {})
  await waitForRequest(fixture, r => r.rpcMethod === 'initialize' && r.authorization === 'Bearer test-model-key', 'stale handshake')
  booted.setKey('rotated-model-key')
  booted.emitCredentialUpdate()
  const fresh = service.callTool('wx-workbench', 'wx', 'workbench_wx_account_list', {})
  await waitForRequest(fixture, r => r.rpcMethod === 'initialize' && r.authorization === 'Bearer rotated-model-key', 'fresh handshake')
  // 反序放行：先让握手一结束（旧 open 产物自检作废），握手二仍挂起在途。
  fixture.releaseHeldRequests(r => r.authorization === 'Bearer test-model-key')
  await assertRejects(() => stale, 'workbench_unavailable', '旧 open 产物自检作废')
  // 第三个调用此刻发起：必须加入仍在途的握手二，而不是新建第三次握手。
  const third = service.callTool('wx-workbench', 'wx', 'workbench_wx_account_list', {})
  await new Promise(resolve => setTimeout(resolve, 200))
  assert.equal(countRequests(fixture, r => r.rpcMethod === 'initialize'), 2, '旧建连收尾不清新状态，无第三次握手')
  fixture.releaseHeldRequests()
  const freshOutcome = await fresh
  const thirdOutcome = await third
  assert.deepEqual(freshOutcome.structuredContent, { ok: true, tool: 'workbench_wx_account_list' })
  assert.deepEqual(thirdOutcome.structuredContent, { ok: true, tool: 'workbench_wx_account_list' })
  assert.equal(countRequests(fixture, r => r.rpcMethod === 'tools/call' && r.authorization === 'Bearer rotated-model-key'), 2, '两个调用都由第二连接发出')
})

test('WC03：连续两次换 Key，最新一代先成功；过时产物自闭、过时失败不写新一代冷却', async () => {
  const fixture = await startWorkbenchFixture()
  const booted = await boot({ fixture, callTimeoutMs: 30_000 })
  const service = booted.service
  fixture.holdRequests(request => request.rpcMethod === 'initialize')
  const first = service.callTool('wx-workbench', 'wx', 'workbench_wx_account_list', {})
  await waitForRequest(fixture, r => r.rpcMethod === 'initialize' && r.authorization === 'Bearer test-model-key', 'handshake one')
  booted.setKey('rotated-once')
  booted.emitCredentialUpdate()
  const second = service.callTool('wx-workbench', 'wx', 'workbench_wx_account_list', {})
  await waitForRequest(fixture, r => r.rpcMethod === 'initialize' && r.authorization === 'Bearer rotated-once', 'handshake two')
  booted.setKey('rotated-twice')
  booted.emitCredentialUpdate()
  const third = service.callTool('wx-workbench', 'wx', 'workbench_wx_account_list', {})
  await waitForRequest(fixture, r => r.rpcMethod === 'initialize' && r.authorization === 'Bearer rotated-twice', 'handshake three')
  // 最新一代（三）先成功。
  fixture.releaseHeldRequests(r => r.authorization === 'Bearer rotated-twice')
  assert.deepEqual((await third).structuredContent, { ok: true, tool: 'workbench_wx_account_list' })
  // 二放行时注入 503：过时握手的失败只属于过时代，不写新一代冷却。
  fixture.setFault(503)
  fixture.releaseHeldRequests(r => r.authorization === 'Bearer rotated-once')
  await assertRejects(() => second, 'workbench_server_error', '过时握手二以注入故障失败')
  fixture.setFault(null)
  // 一放行成功握手后仍被世代自检作废并自行关闭。
  fixture.releaseHeldRequests(r => r.authorization === 'Bearer test-model-key')
  await assertRejects(() => first, 'workbench_unavailable', '过时握手一产物自闭')
  // 过时失败未污染冷却：换 Key 后立即建连（若被污染会复用 server_error 投影且不发请求）。
  fixture.holdRequests(null)
  booted.setKey('rotated-thrice')
  booted.emitCredentialUpdate()
  const fourth = await service.callTool('wx-workbench', 'wx', 'workbench_wx_account_list', {})
  assert.deepEqual(fourth.structuredContent, { ok: true, tool: 'workbench_wx_account_list' })
  assert.equal(countRequests(fixture, r => r.rpcMethod === 'initialize' && r.authorization === 'Bearer rotated-thrice'), 1, '过时失败未污染冷却：立即新握手')
  // stateless close 无网络信号：过时产物终止由旧 key 请求序列不再增长表达。
  const staleKeyRequests = countRequests(fixture, r => r.authorization === 'Bearer test-model-key' || r.authorization === 'Bearer rotated-once')
  await new Promise(resolve => setTimeout(resolve, 200))
  assert.equal(countRequests(fixture, r => r.authorization === 'Bearer test-model-key' || r.authorization === 'Bearer rotated-once'), staleKeyRequests, '过时产物终止后不再产生请求')
  assert.equal(countRequests(fixture, r => r.rpcMethod === 'tools/call' && (r.authorization === 'Bearer test-model-key' || r.authorization === 'Bearer rotated-once')), 0, '过时连接零业务调用')
})

test('WC04：换 Key 后旧刷新被中止且不投影失效码，新一代连接不受影响；当前连接同类错误仅清当前代', async () => {
  const fixture = await startWorkbenchFixture()
  const booted = await boot({ fixture, clock: true, callTimeoutMs: 30_000 })
  const service = booted.service
  await service.callTool('wx-workbench', 'wx', 'workbench_wx_account_list', {})
  clockMs += 61_000
  fixture.holdRequests(r => r.rpcMethod === 'tools/list' && r.authorization === 'Bearer test-model-key')
  const requestsBaseline = fixture.requests.length
  const staleRefresh = service.callTool('wx-workbench', 'wx', 'workbench_wx_missing_a', {})
  // staleRefresh 在下方 await fresh 的窗口内 reject、断言注册在后：预挂消费者。
  staleRefresh.catch(() => undefined)
  await waitForRequest(fixture, r => r.rpcMethod === 'tools/list' && r.authorization === 'Bearer test-model-key', 'stale refresh', requestsBaseline)
  booted.setKey('rotated-model-key')
  booted.emitCredentialUpdate()
  const fresh = await service.callTool('wx-workbench', 'wx', 'workbench_wx_account_list', {})
  assert.deepEqual(fresh.structuredContent, { ok: true, tool: 'workbench_wx_account_list' })
  fixture.setFault(401)
  fixture.releaseHeldRequests()
  await assertRejects(() => staleRefresh, 'workbench_unavailable', '失效中的旧刷新作废，不投影失效码')
  fixture.setFault(null)
  fixture.holdRequests(null)
  const initializesBefore = countRequests(fixture, r => r.rpcMethod === 'initialize')
  assert.equal(initializesBefore, 2, '两条连接各握手一次')
  const after = await service.callTool('wx-workbench', 'wx', 'workbench_wx_account_list', {})
  assert.deepEqual(after.structuredContent, { ok: true, tool: 'workbench_wx_account_list' })
  assert.equal(countRequests(fixture, r => r.rpcMethod === 'initialize'), initializesBefore, '旧刷新失败未使新一代失效')
  // 当前连接同类错误：仅清当前代，下一次显式调用才重连。
  fixture.setFault(401)
  await assertRejects(
    () => service.callTool('wx-workbench', 'wx', 'workbench_wx_work_list', {}),
    'workbench_unauthorized',
    '当前连接 401 原样投影',
  )
  fixture.setFault(null)
  const reconnect = await service.callTool('wx-workbench', 'wx', 'workbench_wx_work_list', {})
  assert.deepEqual(reconnect.structuredContent, { ok: true, tool: 'workbench_wx_work_list' })
  assert.ok(countRequests(fixture, r => r.rpcMethod === 'initialize') > initializesBefore, '下一次显式调用重新握手')
})

test('WC05/LC05：两个服务实例并行刷新互不取消；卸载其一等待本代收尾且不影响另一实例', async () => {
  const fixture = await startWorkbenchFixture()
  process.env.YOOTUN_WORKBENCH_MCP_URL = fixture.url
  const makeCtx = async (): Promise<Context> => {
    const ctx = new Context()
    ctx.reflect.provide('settings', { describe: () => [{ ns: 'yootun-access', value: ACTIVATED_SNAPSHOT }] })
    ctx.reflect.provide('credentials', { resolve: async () => ({ source: 'test' as const, value: 'test-model-key' }) })
    await ctx.plugin(ClockControlledWorkbenchMcp, { callTimeoutMs: 30_000 })
    return ctx
  }
  const ctxA = await makeCtx()
  const ctxB = await makeCtx()
  const serviceA = ctxA.yootunWorkbench as InstanceType<typeof WorkbenchMcp>
  const serviceB = ctxB.yootunWorkbench as InstanceType<typeof WorkbenchMcp>
  try {
    await serviceA.callTool('wx-workbench', 'wx', 'workbench_wx_account_list', {})
    await serviceB.callTool('wx-workbench', 'wx', 'workbench_wx_account_list', {})
    clockMs += 61_000
    fixture.setRequestDelay(150)
    const refreshBaseline = fixture.requests.length
    const pendingA = serviceA.callTool('wx-workbench', 'wx', 'workbench_wx_missing_a', {})
    // pendingA 在 dispose 等待期间 reject、断言注册在后：预挂消费者防未处理拒绝。
    pendingA.catch(() => undefined)
    const pendingB = serviceB.callTool('wx-workbench', 'wx', 'workbench_wx_missing_b', {})
    // 等两条连接各自的刷新请求都到达（同连接单飞、异连接各一次；基线只数刷新）。
    const deadline = Date.now() + 5_000
    while (countRequests(fixture, r => r.rpcMethod === 'tools/list', refreshBaseline) < 2) {
      if (Date.now() > deadline) throw new Error('parallel refreshes never reached the fixture')
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    await ctxA.fiber.dispose()
    await assertRejects(() => pendingA, 'workbench_unavailable', '卸载使实例 A 的在途刷新调用作废且等待其收尾')
    fixture.setRequestDelay(null)
    // B 的刷新未被 A 的卸载取消：完整走完后工具仍缺失，投影未广播而非取消。
    await assertRejects(() => pendingB, 'workbench_tool_unavailable', '实例 B 的刷新正常完成')
    const initializesBefore = countRequests(fixture, r => r.rpcMethod === 'initialize')
    const outcome = await serviceB.callTool('wx-workbench', 'wx', 'workbench_wx_account_list', {})
    assert.deepEqual(outcome.structuredContent, { ok: true, tool: 'workbench_wx_account_list' })
    assert.equal(countRequests(fixture, r => r.rpcMethod === 'initialize'), initializesBefore, 'A 的卸载不影响 B 的连接')
  } finally {
    await ctxB.fiber.dispose().catch(() => undefined)
    await fixture.close().catch(() => undefined)
  }
})

test('WC07：握手挂起时卸载——在建握手被中止，dispose 不悬挂于挂起的握手', async () => {
  const fixture = await startWorkbenchFixture()
  const booted = await boot({ fixture, callTimeoutMs: 30_000 })
  fixture.holdRequests(request => request.rpcMethod === 'initialize')
  const pending = booted.service.callTool('wx-workbench', 'wx', 'workbench_wx_account_list', {})
  await waitForRequest(fixture, r => r.rpcMethod === 'initialize' && r.authorization === 'Bearer test-model-key', 'held handshake')
  const disposeStartedAt = Date.now()
  await booted.ctx.fiber.dispose()
  assert.ok(Date.now() - disposeStartedAt < 5_000, 'dispose 不悬挂于挂起的握手')
  await assert.rejects(() => pending, '在建握手被中止后调用以稳定投影收尾')
  await new Promise(resolve => setTimeout(resolve, 200))
  assert.equal(countRequests(fixture, r => r.rpcMethod === 'initialize'), 1, '卸载后无新握手')
  fixture.holdRequests(null)
})

test('WC07：失效收尾等待在建握手时卸载——中止握手后收尾完成，无重复关闭与未处理拒绝', async () => {
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown): void => { unhandled.push(reason) }
  process.on('unhandledRejection', onUnhandled)
  try {
    const fixture = await startWorkbenchFixture()
    const booted = await boot({ fixture, callTimeoutMs: 30_000 })
    await booted.service.callTool('wx-workbench', 'wx', 'workbench_wx_account_list', {})
    fixture.holdRequests(request => request.rpcMethod === 'initialize')
    // 第一次换 Key：摘掉缓存连接一；下一次调用开始在建握手二（被屏障挂起）。
    booted.emitCredentialUpdate()
    const pendingConnect = booted.service.callTool('wx-workbench', 'wx', 'workbench_wx_work_list', {})
    // pendingConnect 在 dispose 中止握手时 reject、断言注册在后：预挂消费者。
    pendingConnect.catch(() => undefined)
    const requestsBaseline = fixture.requests.length
    await waitForRequest(fixture, r => r.rpcMethod === 'initialize', 'held handshake two', requestsBaseline)
    // 第二次换 Key：失效收尾停在在建握手二上；换代不中止旧握手，pendingConnect 保持等待。
    booted.emitCredentialUpdate()
    await new Promise(resolve => setTimeout(resolve, 100))
    assert.equal(fixture.heldRequestCount(), 1, '失效收尾等待在建握手，握手二未被换 Key 中止')
    assert.equal(countRequests(fixture, r => r.rpcMethod === 'initialize'), 2, '换代不中止旧握手，无第三次握手')
    // 卸载中止全部在建握手促使其收尾：dispose 不悬挂于挂起的握手。
    const disposeStartedAt = Date.now()
    await booted.ctx.fiber.dispose()
    assert.ok(Date.now() - disposeStartedAt < 5_000, 'dispose 不悬挂于挂起的握手')
    await assert.rejects(() => pendingConnect, '在建握手被中止后调用以稳定投影收尾')
    await assertRejects(
      () => booted.service.callTool('wx-workbench', 'wx', 'workbench_wx_account_list', {}),
      'workbench_unavailable',
      '卸载后拒绝新调用',
    )
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
  assert.equal(unhandled.length, 0, `无未处理拒绝：${String(unhandled[0])}`)
})

test('WC08：在途写请求换 Key 后至多发出一次、不换新身份重发；恢复读取走新凭据', async () => {
  const fixture = await startWorkbenchFixture()
  const booted = await boot({ fixture })
  const service = booted.service
  await service.callTool('wx-workbench', 'wx', 'workbench_wx_account_list', {})
  fixture.holdRequests(r => r.rpcMethod === 'tools/call')
  const requestsBaseline = fixture.requests.length
  const pendingWrite = service.callTool('media-upload', 'tos', 'workbench_tos_upload_commit', { filename: 'a.mp4', contentType: 'video/mp4', size: 3 })
  await waitForRequest(fixture, r => r.rpcMethod === 'tools/call', 'in-flight write', requestsBaseline)
  booted.setKey('rotated-model-key')
  booted.emitCredentialUpdate()
  await assertRejects(() => pendingWrite, 'workbench_call_cancelled', '在途写随换代被中止并如实投影取消')
  assert.equal(countRequests(fixture, r => r.rpcMethod === 'tools/call', requestsBaseline), 1, '原写至多发出一次')
  assert.equal(fixture.toolCalls.includes('workbench_tos_upload_commit'), false, '中止的写未到达业务处理器')
  // 恢复读取：新凭据新建连接，不以新身份重发旧写。
  fixture.holdRequests(null)
  const outcome = await service.callTool('wx-workbench', 'wx', 'workbench_wx_account_list', {})
  assert.deepEqual(outcome.structuredContent, { ok: true, tool: 'workbench_wx_account_list' })
  assert.equal(countRequests(fixture, r => r.rpcMethod === 'tools/call' && r.authorization === 'Bearer rotated-model-key'), 1, '恢复读取恰好一次业务调用')
  // 恢复读取携带 rotated key；窗口内旧 key 的业务调用仍只有原写那一条。
  assert.equal(countRequests(fixture, r => r.rpcMethod === 'tools/call' && r.authorization === 'Bearer test-model-key', requestsBaseline), 1, '旧写不换身份重发')
})

test('WC08：在途写丢失响应后以超时收尾，连接保留，恢复读取不走重连', async () => {
  const fixture = await startWorkbenchFixture()
  const booted = await boot({ fixture })
  const service = booted.service
  await service.callTool('wx-workbench', 'wx', 'workbench_wx_account_list', {})
  const initializesAfterConnect = countRequests(fixture, r => r.rpcMethod === 'initialize')
  fixture.holdRequests(r => r.rpcMethod === 'tools/call')
  const requestsBaseline = fixture.requests.length
  const pendingWrite = service.callTool('media-upload', 'tos', 'workbench_tos_upload_commit', { filename: 'a.mp4', contentType: 'video/mp4', size: 3 })
  await waitForRequest(fixture, r => r.rpcMethod === 'tools/call', 'in-flight write', requestsBaseline)
  // 响应永远不来：调用以显式超时收尾，结果未知留给业务核对，不谎报成功或未提交。
  await assertRejects(() => pendingWrite, 'workbench_call_timeout', '丢响应按显式超时投影')
  assert.equal(countRequests(fixture, r => r.rpcMethod === 'tools/call', requestsBaseline), 1, '原写至多发出一次')
  fixture.holdRequests(null)
  const outcome = await service.callTool('wx-workbench', 'wx', 'workbench_wx_account_list', {})
  assert.deepEqual(outcome.structuredContent, { ok: true, tool: 'workbench_wx_account_list' })
  assert.equal(countRequests(fixture, r => r.rpcMethod === 'initialize'), initializesAfterConnect, '超时不失效连接：恢复读取无重连')
})

test('WC09：无关凭据引用通知不失效连接', async () => {
  const booted = await boot()
  await booted.service.callTool('wx-workbench', 'wx', 'workbench_wx_account_list', {})
  const initializesBefore = countRequests(booted.fixture, r => r.rpcMethod === 'initialize')
  booted.ctx.emit('credentials/reference-updated', credentialRef('unrelated_ref'))
  const outcome = await booted.service.callTool('wx-workbench', 'wx', 'workbench_wx_work_list', {})
  assert.deepEqual(outcome.structuredContent, { ok: true, tool: 'workbench_wx_work_list' })
  assert.equal(countRequests(booted.fixture, r => r.rpcMethod === 'initialize'), initializesBefore, '无关引用更新不触发重连')
})

// --- 1215 实施单 §4.1 主线程初验场景：门禁/解析挂起期间的卸载与换 Key ---

/** 推进数轮事件循环（宏任务与微任务混合）：供「未提前完成」类负向断言使用。 */
async function spinEventLoop(rounds = 10): Promise<void> {
  for (let round = 0; round < rounds; round += 1) await new Promise(resolve => setImmediate(resolve))
}

/** 轮询等待条件成立（带 5 秒上限），不用固定睡眠推断完成。 */
async function waitForCondition(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5_000
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`condition never held: ${what}`)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

/** 可控凭据提供方的启动件：第 `holdOnResolve` 次 resolve 挂起在门闩上，放行后按当前 key 返回。 */
interface GatedBoot {
  service: InstanceType<typeof WorkbenchMcp>
  fixture: WorkbenchFixture
  ctx: Context
  /** 第 `holdOnResolve` 次 resolve 到达时 resolve。 */
  entered: Promise<void>
  /** 放行挂起的 resolve。 */
  release(): void
  /** 轮换凭据值（下一次 resolve 起生效）。 */
  setKey(value: string): void
}

/**
 * Boot one service whose credential provider parks the `holdOnResolve`-th
 * resolve on a gate; the fixture starts empty-handed so every handshake is
 * observable.
 */
async function bootGatedResolve(holdOnResolve: number, keyValue: string): Promise<GatedBoot> {
  const fixture = await startWorkbenchFixture()
  process.env.YOOTUN_WORKBENCH_MCP_URL = fixture.url
  const ctx = new Context()
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let key = keyValue
  let resolveCount = 0
  ctx.reflect.provide('settings', { describe: () => [{ ns: 'yootun-access', value: ACTIVATED_SNAPSHOT }] })
  ctx.reflect.provide('credentials', {
    resolve: async () => {
      resolveCount += 1
      if (resolveCount === holdOnResolve) {
        entered.resolve()
        await release.promise
      }
      return key === '' ? undefined : { source: 'test' as const, value: key }
    },
  })
  await ctx.plugin(WorkbenchMcp, { callTimeoutMs: 30_000 })
  return {
    service: ctx.yootunWorkbench,
    fixture,
    ctx,
    entered: entered.promise,
    release: () => { release.resolve() },
    setKey(value) { key = value },
  }
}

test('WC07：激活门禁等待中卸载——dispose 等待调用收尾，放行后作废且零握手零调用', async () => {
  const gated = await bootGatedResolve(1, 'test-model-key')
  try {
    const pending = gated.service.callTool('wx-workbench', 'wx', 'workbench_wx_work_list', {})
    // reject 发生在 dispose 等待期间、断言注册之前：预挂消费者防未处理拒绝。
    pending.catch(() => undefined)
    await gated.entered
    let disposed = false
    const disposing = gated.ctx.fiber.dispose().then(() => { disposed = true }, () => { disposed = true })
    await spinEventLoop()
    assert.equal(disposed, false, 'dispose 等待在途调用收尾，不在放行前完成')
    gated.release()
    await disposing
    await assertRejects(() => pending, 'workbench_unavailable', '放行后旧调用作废')
    assert.equal(countRequests(gated.fixture, r => r.rpcMethod === 'initialize'), 0, '全程零握手')
    assert.equal(gated.fixture.toolCalls.length, 0, '全程零业务调用')
  } finally {
    gated.release()
    await gated.ctx.fiber.dispose().catch(() => undefined)
    await gated.fixture.close().catch(() => undefined)
  }
})

test('WC07：建连凭据解析中卸载——dispose 等待 open 收尾，放行后不新建握手', async () => {
  const gated = await bootGatedResolve(2, 'test-model-key')
  try {
    const pending = gated.service.callTool('wx-workbench', 'wx', 'workbench_wx_work_list', {})
    pending.catch(() => undefined)
    await gated.entered
    let disposed = false
    const disposing = gated.ctx.fiber.dispose().then(() => { disposed = true }, () => { disposed = true })
    await spinEventLoop()
    assert.equal(disposed, false, 'dispose 等待在建凭据解析与调用收尾，不在放行前完成')
    gated.release()
    await disposing
    await assertRejects(() => pending, 'workbench_unavailable', '放行后旧 open 作废')
    assert.equal(countRequests(gated.fixture, r => r.rpcMethod === 'initialize'), 0, '卸载后放行不新建握手')
    assert.equal(gated.fixture.toolCalls.length, 0, '全程零业务调用')
  } finally {
    gated.release()
    await gated.ctx.fiber.dispose().catch(() => undefined)
    await gated.fixture.close().catch(() => undefined)
  }
})

test('WC01/WC08：激活门禁等待中换 Key——放行后旧调用作废、零握手，新一代显式调用独立建连', async () => {
  const gated = await bootGatedResolve(1, 'test-model-key')
  try {
    const pending = gated.service.callTool('wx-workbench', 'wx', 'workbench_wx_work_list', {})
    pending.catch(() => undefined)
    await gated.entered
    gated.setKey('rotated-model-key')
    gated.ctx.emit('credentials/reference-updated', credentialRef(ACCESS_CREDENTIAL_REF))
    gated.release()
    await assertRejects(() => pending, 'workbench_unavailable', '换代放行的旧调用作废')
    assert.equal(countRequests(gated.fixture, r => r.rpcMethod === 'initialize'), 0, '旧代调用不发起握手')
    assert.equal(gated.fixture.toolCalls.length, 0, '旧代调用零业务调用')
    const outcome = await gated.service.callTool('wx-workbench', 'wx', 'workbench_wx_work_list', {})
    assert.deepEqual(outcome.structuredContent, { ok: true, tool: 'workbench_wx_work_list' })
    assert.equal(countRequests(gated.fixture, r => r.rpcMethod === 'initialize'), 1, '新一代显式调用恰好一次握手')
    assert.ok(gated.fixture.authorization.includes('Bearer rotated-model-key'), '新一代连接携带轮换后的 key')
  } finally {
    await gated.ctx.fiber.dispose().catch(() => undefined)
    await gated.fixture.close().catch(() => undefined)
  }
})

test('WC01/WC08：建连凭据解析中换 Key——放行后旧 open 作废、零握手，新一代显式调用独立建连', async () => {
  const gated = await bootGatedResolve(2, 'test-model-key')
  try {
    const pending = gated.service.callTool('wx-workbench', 'wx', 'workbench_wx_work_list', {})
    pending.catch(() => undefined)
    await gated.entered
    gated.setKey('rotated-model-key')
    gated.ctx.emit('credentials/reference-updated', credentialRef(ACCESS_CREDENTIAL_REF))
    gated.release()
    await assertRejects(() => pending, 'workbench_unavailable', '换代放行的旧 open 作废')
    assert.equal(countRequests(gated.fixture, r => r.rpcMethod === 'initialize'), 0, '旧 open 不发起握手')
    const outcome = await gated.service.callTool('wx-workbench', 'wx', 'workbench_wx_work_list', {})
    assert.deepEqual(outcome.structuredContent, { ok: true, tool: 'workbench_wx_work_list' })
    assert.equal(countRequests(gated.fixture, r => r.rpcMethod === 'initialize'), 1, '新一代显式调用恰好一次握手')
    assert.ok(gated.fixture.authorization.includes('Bearer rotated-model-key'), '新一代连接携带轮换后的 key')
  } finally {
    await gated.ctx.fiber.dispose().catch(() => undefined)
    await gated.fixture.close().catch(() => undefined)
  }
})

test('WC06/LC05：刷新被中止后晚到的成功不写回广播集合，投影取消', async () => {
  // 端口不理会中止：挂起直至放行，signal 状态不影响其返回。
  const blocked = Promise.withResolvers<{ tools: Array<{ name: string }> }>()
  const holder: ToolListHolder = {
    toolNames: new Set<string>(['workbench_prior']),
    client: {
      async listTools() { return await blocked.promise },
      async request() { assert.fail('中止后不应进入宽松取名') },
    },
    refreshInFlight: undefined,
  }
  const controller = new AbortController()
  const pending = refreshToolNames(holder, 1_000, controller.signal)
  // reject 发生在放行之前：预挂消费者防未处理拒绝。
  pending.catch(() => undefined)
  controller.abort()
  blocked.resolve({ tools: [{ name: 'workbench_after_abort' }] })
  await assert.rejects(
    () => pending,
    (error: unknown) => error instanceof WorkbenchMcpError && error.code === 'workbench_call_cancelled',
    '中止后晚到的成功投影取消',
  )
  assert.equal(holder.toolNames.has('workbench_after_abort'), false, '晚到的成功不写回广播集合')
  assert.deepEqual([...holder.toolNames], ['workbench_prior'], '广播集合保持原值')
})

test('WC06/LC05：首发中止遇不理会 signal 的端口——晚到成功不写回，未取消的加入者按剩余预算补刷一次', async () => {
  const lateFirst = Promise.withResolvers<{ tools: Array<{ name: string }> }>()
  let listCalls = 0
  const client: ToolListingClient = {
    listTools: async () => {
      listCalls += 1
      if (listCalls === 1) return await lateFirst.promise
      return { tools: [{ name: 'workbench_refresh_retry_ok' }] }
    },
    async request() { assert.fail('刷新重试只走 listTools，不应进入宽松取名') },
  }
  const holder: ToolListHolder = { client, toolNames: new Set<string>(), refreshInFlight: undefined }
  const starterController = new AbortController()
  const starter = refreshToolNames(holder, 5_000, starterController.signal)
  const joiner = refreshToolNames(holder, 5_000, undefined)
  // 等首发真正进入挂起的 listTools 再中止（轮询到达，不用固定睡眠推断）。
  await waitForCondition(() => listCalls >= 1, 'starter listTools held')
  starterController.abort()
  lateFirst.resolve({ tools: [{ name: 'workbench_late_success' }] })
  await assert.rejects(
    () => starter,
    (error: unknown) => error instanceof WorkbenchMcpError && error.code === 'workbench_call_cancelled',
    '首发中止投影取消，晚到的成功不写回',
  )
  assert.equal(holder.toolNames.has('workbench_late_success'), false, '晚到的成功不写回广播集合')
  await joiner
  assert.equal(listCalls, 2, '加入者恰好补刷一次')
  assert.deepEqual([...holder.toolNames], ['workbench_refresh_retry_ok'], '补刷结果写回所属连接')
})

test('WC06/LC05：刷新预算超时后端口才返回成功——迟到的成功不写回广播集合，首发投影超时', async () => {
  // 端口不理会超时中止：挂起直至收到中止事件才返回有效列表（不由调用方主动取消）。
  let listCalls = 0
  const holder: ToolListHolder = {
    toolNames: new Set<string>(['workbench_prior']),
    client: {
      async listTools(_params, options) {
        listCalls += 1
        const signal = options?.signal
        if (signal === undefined) throw new Error('刷新请求必须携带中止信号')
        await once(signal, 'abort')
        return { tools: [{ name: 'workbench_after_budget' }] }
      },
      async request() { assert.fail('超时后不应进入宽松取名') },
    },
    refreshInFlight: undefined,
  }
  const pending = refreshToolNames(holder, 25, undefined)
  await assert.rejects(
    () => pending,
    (error: unknown) => error instanceof WorkbenchMcpError && error.code === 'workbench_call_timeout',
    '预算超时后迟到的成功投影超时，不写回广播集合',
  )
  assert.equal(holder.toolNames.has('workbench_after_budget'), false, '迟到的成功不写回广播集合')
  assert.deepEqual([...holder.toolNames], ['workbench_prior'], '广播集合保持原值')
  assert.equal(listCalls, 1, '首发超时不自行补刷')
})

test('WC06/LC05：首发预算超时遇不理会中止的端口——迟到成功不写回，未取消的加入者按剩余预算补刷一次', async () => {
  let listCalls = 0
  const client: ToolListingClient = {
    listTools: async (_params, options) => {
      listCalls += 1
      const signal = options?.signal
      if (listCalls === 1) {
        if (signal === undefined) throw new Error('刷新请求必须携带中止信号')
        await once(signal, 'abort')
        return { tools: [{ name: 'workbench_after_budget' }] }
      }
      return { tools: [{ name: 'workbench_refresh_retry_ok' }] }
    },
    async request() { assert.fail('刷新重试只走 listTools，不应进入宽松取名') },
  }
  const holder: ToolListHolder = { client, toolNames: new Set<string>(), refreshInFlight: undefined }
  const starter = refreshToolNames(holder, 25, undefined)
  const joiner = refreshToolNames(holder, 1_500, undefined)
  await assert.rejects(
    () => starter,
    (error: unknown) => error instanceof WorkbenchMcpError && error.code === 'workbench_call_timeout',
    '首发预算超时投影超时，迟到成功不写回',
  )
  assert.equal(holder.toolNames.has('workbench_after_budget'), false, '迟到的成功不写回广播集合')
  await joiner
  assert.equal(listCalls, 2, '加入者恰好补刷一次')
  assert.deepEqual([...holder.toolNames], ['workbench_refresh_retry_ok'], '补刷结果写回所属连接')
})

test('WC01：换代产物恰好关闭一次、缓存连接由卸载关闭一次（scoped mock 监测 Client.close）', async () => {
  // scoped mock：记录每次 Client.close 的调用并保留原行为，用例结束恢复，
  // 关闭次数不靠 stateless DELETE 等网络信号推断。
  const original = Client.prototype.close
  const closeCalls: Client[] = []
  const mocked = mock.method(Client.prototype, 'close', async function (this: Client): Promise<void> {
    closeCalls.push(this)
    return await original.call(this)
  })
  const fixture = await startWorkbenchFixture()
  const booted = await boot({ fixture, callTimeoutMs: 30_000 })
  try {
    const service = booted.service
    fixture.holdRequests(request => request.rpcMethod === 'initialize')
    const stale = service.callTool('wx-workbench', 'wx', 'workbench_wx_account_list', {})
    await waitForRequest(fixture, r => r.rpcMethod === 'initialize' && r.authorization === 'Bearer test-model-key', 'stale handshake')
    booted.setKey('rotated-model-key')
    booted.emitCredentialUpdate()
    const fresh = service.callTool('wx-workbench', 'wx', 'workbench_wx_account_list', {})
    await waitForRequest(fixture, r => r.rpcMethod === 'initialize' && r.authorization === 'Bearer rotated-model-key', 'fresh handshake')
    // 握手二先成功；放行握手一后旧产物世代自检作废并恰好关闭一次。
    fixture.releaseHeldRequests(r => r.authorization === 'Bearer rotated-model-key')
    assert.deepEqual((await fresh).structuredContent, { ok: true, tool: 'workbench_wx_account_list' })
    fixture.releaseHeldRequests(r => r.authorization === 'Bearer test-model-key')
    await assertRejects(() => stale, 'workbench_unavailable', '过时产物被世代自检作废')
    assert.equal(closeCalls.length, 1, '旧产物恰好关闭一次')
    // 卸载关闭缓存连接：全程关闭次数恰为旧产物 + 缓存连接两次。
    await booted.ctx.fiber.dispose()
    assert.equal(closeCalls.length, 2, '卸载恰好关闭缓存连接一次，全程共两次关闭')
    assert.equal(countRequests(fixture, r => r.rpcMethod === 'initialize'), 2, '全程恰好两次握手，无第三次')
  } finally {
    mocked.mock.restore()
    await fixture.close().catch(() => undefined)
  }
})

test('预算耗尽：刷新吃满调用预算后不再派发业务调用，投影超时', async () => {
  const fixture = await startWorkbenchFixture()
  const booted = await boot({ fixture, clock: true, callTimeoutMs: 900 })
  const service = booted.service
  await service.callTool('wx-workbench', 'wx', 'workbench_wx_account_list', {})
  const toolName = 'workbench_tos_missing_commit'
  fixture.addExtraTool(toolName)
  clockMs += 61_000
  fixture.holdRequests(r => r.rpcMethod === 'tools/list')
  const requestsBaseline = fixture.requests.length
  const callsBaseline = fixture.toolCalls.length
  const pending = service.callTool('media-upload', 'tos', toolName, {})
  // reject 发生在放行后的收尾、断言注册之前：预挂消费者防未处理拒绝。
  pending.catch(() => undefined)
  await waitForRequest(fixture, r => r.rpcMethod === 'tools/list', 'held refresh', requestsBaseline)
  clockMs += 900
  fixture.releaseHeldRequests()
  await assertRejects(() => pending, 'workbench_call_timeout', '预算耗尽投影超时')
  assert.equal(fixture.toolCalls.length, callsBaseline, '无预算不派发业务调用（写不重放）')
})

// --- 1215 创作台实施单 §3.4：creative-workbench caller 与 image 域 ---

test('creative-workbench caller 仅放行 image 与 media 域，原 caller 不放宽', () => {
  assert.equal(isAllowedFor('creative-workbench', 'workbench_image_task_create'), true)
  assert.equal(isAllowedFor('creative-workbench', 'workbench_media_task_get'), true)
  assert.equal(isAllowedFor('creative-workbench', 'workbench_media_tasks_list'), true)
  assert.equal(isAllowedFor('creative-workbench', 'workbench_media_tasks_summary'), true)
  // 不给 hr / tos / video；其余域同样不可达。video 不在域枚举内，名字解析即拒绝。
  for (const name of [
    'workbench_wx_account_list',
    'workbench_xhs_task_create',
    'workbench_douyin_account_list',
    'workbench_viral_rewrite_rules_list',
    'workbench_tos_upload_authorize',
    'workbench_hr_comptime_summary_list',
    'workbench_hr_access_my_workbenches',
    'workbench_im_bot_bind',
    'workbench_video_task_create',
  ]) {
    assert.equal(isAllowedFor('creative-workbench', name), false, `${name} 不在 creative-workbench 域内`)
  }
  // 原 caller 不放宽：image 域仅 creative-workbench 可达。
  for (const caller of [
    'wx-workbench', 'xhs-workbench', 'douyin-workbench', 'media-upload', 'hr-workbench',
    'im-bots', 'sysmgmt-workbench', 'workbench-access', 'im-weixin-video',
  ] as const) {
    assert.equal(isAllowedFor(caller, 'workbench_image_task_create'), false, `${caller} 不得触达 image`)
  }
  // 既有 media 域放行保持不变：sysmgmt-workbench 仍可达 media，未因此新增 image。
  assert.equal(isAllowedFor('sysmgmt-workbench', 'workbench_media_tasks_list'), true)
  assert.equal(isAllowedFor('sysmgmt-workbench', 'workbench_media_tasks_summary'), true)
})

test('creative-workbench caller 经真实连接调用 image / media 域工具', async () => {
  const booted = await boot()
  const outcome = await booted.service.callTool('creative-workbench', 'image', 'workbench_image_task_create', {})
  assert.deepEqual(outcome.structuredContent, { ok: true, tool: 'workbench_image_task_create' })
  const media = await booted.service.callTool('creative-workbench', 'media', 'workbench_media_task_get', {})
  assert.deepEqual(media.structuredContent, { ok: true, tool: 'workbench_media_task_get' })
  // 跨域拒绝仍走域门：creative-workbench 不得触达 hr。
  await assertRejects(
    () => booted.service.callTool('creative-workbench', 'hr', 'workbench_hr_access_my_workbenches', {}),
    'workbench_tool_denied',
    'creative-workbench 不可调 hr',
  )
  assert.deepEqual(booted.fixture.toolCalls, ['workbench_image_task_create', 'workbench_media_task_get'])
})

// --- 连接失效订阅（1215 创作台实施单 §3.4.7：授权代次失效的通知轴） ---

test('onInvalidate：凭证换代与传输失效同步通知，退订后不再通知', async () => {
  const booted = await boot()
  const events: string[] = []
  const unsubscribe = booted.service.onInvalidate(() => { events.push('invalidate') })
  // 凭证换代：事件同步分发，监听者在 invalidate 的同步段被通知（撤销入口无需等待重连）。
  booted.emitCredentialUpdate()
  assert.deepEqual(events, ['invalidate'], '凭证换代同步通知')
  await booted.service.callTool('wx-workbench', 'wx', 'workbench_wx_account_list', {})
  assert.equal(events.length, 1, '普通调用不通知')
  // 缓存连接上的 404 失效：调用拒绝并失效连接 → 通知。
  booted.fixture.setFault(404)
  await assertRejects(
    () => booted.service.callTool('wx-workbench', 'wx', 'workbench_wx_work_list', {}),
    'workbench_protocol_error',
    '404 失效',
  )
  booted.fixture.setFault(null)
  assert.equal(events.length, 2, '404 失效通知')
  // 退订后：重连成功与凭证换代均不再通知。
  unsubscribe()
  await booted.service.callTool('wx-workbench', 'wx', 'workbench_wx_account_list', {})
  booted.setKey('rotated-model-key')
  booted.emitCredentialUpdate()
  assert.equal(events.length, 2, '退订后不再通知')
  unsubscribe()
})

test('onInvalidate：多个监听者全部收到通知，退订只影响自身', async () => {
  const booted = await boot()
  const first: number[] = []
  const second: number[] = []
  const unsubscribeFirst = booted.service.onInvalidate(() => { first.push(1) })
  booted.service.onInvalidate(() => { second.push(1) })
  unsubscribeFirst()
  booted.emitCredentialUpdate()
  assert.deepEqual(first, [], '已退订的监听者不收到')
  assert.deepEqual(second, [1], '未退订的监听者收到')
})

test('onInvalidate：卸载同步通知一次，卸载后不再通知', async () => {
  const booted = await boot()
  const events: string[] = []
  booted.service.onInvalidate(() => { events.push('dispose') })
  await booted.ctx.fiber.dispose()
  assert.deepEqual(events, ['dispose'], '卸载同步通知一次')
  await assertRejects(
    () => booted.service.callTool('wx-workbench', 'wx', 'workbench_wx_account_list', {}),
    'workbench_unavailable',
    '卸载后拒绝新调用',
  )
  assert.equal(events.length, 1, '卸载后拒绝路径不再通知')
})

test('onInvalidate：失效通知携带原因——凭证换代 credential、传输失效 transport、卸载 dispose', async () => {
  const booted = await boot()
  const reasons: string[] = []
  booted.service.onInvalidate((reason) => { reasons.push(reason) })
  // 凭证换代：订阅者收到 credential。
  booted.emitCredentialUpdate()
  assert.deepEqual(reasons, ['credential'], '凭证换代原因')
  // 先成功调用重建连接，再在缓存连接上触发 404：握手阶段的 404 走建连冷却，
  // 不属于传输失效。
  await booted.service.callTool('wx-workbench', 'wx', 'workbench_wx_account_list', {})
  booted.fixture.setFault(404)
  await assertRejects(
    () => booted.service.callTool('wx-workbench', 'wx', 'workbench_wx_work_list', {}),
    'workbench_protocol_error',
    '404 失效',
  )
  booted.fixture.setFault(null)
  assert.deepEqual(reasons, ['credential', 'transport'], '传输失效原因')
  // 卸载：订阅者收到 dispose，且此后不再通知。
  await booted.ctx.fiber.dispose()
  assert.deepEqual(reasons, ['credential', 'transport', 'dispose'], '卸载原因')
})

test('onInvalidate：凭证换代中止在途调用且不在新连接重发', async () => {
  const booted = await boot()
  let invalidations = 0
  booted.service.onInvalidate(() => { invalidations += 1 })
  await booted.service.callTool('wx-workbench', 'wx', 'workbench_wx_work_list', {})
  // hang 工具在途（服务端已收到）再轮换凭证。
  const pending = booted.service.callTool('wx-workbench', 'wx', 'workbench_wx_collect_run_start', {})
  const deadline = Date.now() + 5_000
  while (!booted.fixture.toolCalls.includes('workbench_wx_collect_run_start')) {
    if (Date.now() > deadline) throw new Error('hang tool call never reached the fixture')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  booted.setKey('rotated-model-key')
  booted.emitCredentialUpdate()
  assert.equal(invalidations, 1, '监听者在凭证换代时同步得知失效')
  await assertRejects(() => pending, 'workbench_call_cancelled', '在途调用被中止')
  // 新连接上的调用正常，被中止的在途调用恰好到达一次（不跨连接重发）。
  const outcome = await booted.service.callTool('wx-workbench', 'wx', 'workbench_wx_work_list', {})
  assert.deepEqual(outcome.structuredContent, { ok: true, tool: 'workbench_wx_work_list' })
  assert.equal(
    booted.fixture.toolCalls.filter(name => name === 'workbench_wx_collect_run_start').length,
    1,
    '被中止的在途调用不重发',
  )
  assert.ok(
    booted.fixture.authorization.includes('Bearer rotated-model-key'),
    '换代后的请求携带轮换后的 key',
  )
})

// --- 凭证换代与调用世代绑定：解析在途的旧调用不得进入新连接 ---

/** 建连组大小（initialize + 流 + initialized + tools/list）；复用连接的调用恰好 +1。 */
const CONNECT_GROUP_REQUESTS = 4

/** 带可控 credentials.resolve 的组合：指定序号的 resolve 调用挂起，按 Promise 屏障释放（无睡眠）。 */
async function bootWithDeferredResolve(): Promise<{
  service: InstanceType<typeof WorkbenchMcp>
  fixture: WorkbenchFixture
  ctx: Context
  setKey(value: string): void
  emitCredentialUpdate(): void
  /** 预先声明：第 occurrence 次 credentials.resolve 调用挂起。 */
  holdAt(occurrence: number): void
  /** 等待第 occurrence 次 resolve 已被调用（屏障；挂起发生在同步段，返回即确认在途）。 */
  waitResolve(occurrence: number): Promise<void>
  /** 释放第 occurrence 次挂起的 resolve，返回指定 key 值。 */
  release(occurrence: number, value: string): void
}> {
  const fixture = await startWorkbenchFixture()
  process.env.YOOTUN_WORKBENCH_MCP_URL = fixture.url
  const ctx = new Context()
  let keyValue = 'employee-a-key'
  let resolveCount = 0
  const holds = new Map<number, boolean>()
  const resolvers = new Map<number, (value: { source: 'test'; value: string }) => void>()
  const calledListeners = new Map<number, Array<() => void>>()
  const calledOccurrences = new Set<number>()
  ctx.reflect.provide('settings', { describe: () => [{ ns: 'yootun-access', value: ACTIVATED_SNAPSHOT }] })
  ctx.reflect.provide('credentials', {
    resolve: async () => {
      resolveCount += 1
      calledOccurrences.add(resolveCount)
      for (const notify of calledListeners.get(resolveCount) ?? []) notify()
      if (holds.get(resolveCount) === true) {
        return await new Promise(resolve => { resolvers.set(resolveCount, resolve) })
      }
      return { source: 'test' as const, value: keyValue }
    },
  })
  await ctx.plugin(WorkbenchMcp, { callTimeoutMs: 900 })
  return {
    service: ctx.yootunWorkbench as InstanceType<typeof WorkbenchMcp>,
    fixture,
    ctx,
    setKey(value) { keyValue = value },
    emitCredentialUpdate() { ctx.emit('credentials/reference-updated', credentialRef(ACCESS_CREDENTIAL_REF)) },
    holdAt(occurrence) { holds.set(occurrence, true) },
    waitResolve(occurrence) {
      if (calledOccurrences.has(occurrence)) return Promise.resolve()
      return new Promise(resolve => {
        const listeners = calledListeners.get(occurrence) ?? []
        listeners.push(resolve)
        calledListeners.set(occurrence, listeners)
      })
    },
    release(occurrence, value) { resolvers.get(occurrence)?.({ source: 'test', value }) },
  }
}

test('门禁解析在途发生凭证换代：旧调用作废且零发送，不进入乙的新连接', async () => {
  const booted = await bootWithDeferredResolve()
  const { service, fixture, ctx } = booted
  try {
    booted.holdAt(1)
    // 甲的创建调用（不传 signal）：挂起在 isActivated 的 credentials.resolve。
    const stale = service.callTool('creative-workbench', 'image', 'workbench_image_task_create', {})
    assert.equal(fixture.authorization.length, 0, '门禁在途不发任何请求')
    // 切换乙并触发失效（订阅失效轴同步撤销），再释放甲的门禁解析。
    booted.setKey('employee-b-key')
    booted.emitCredentialUpdate()
    booted.release(1, 'employee-a-key')
    await assertRejects(() => stale, 'workbench_unavailable', '门禁在途换代使旧调用作废')
    assert.equal(fixture.toolCalls.length, 0, '旧调用零业务发送')
    assert.equal(
      fixture.authorization.filter(value => value === 'Bearer employee-a-key').length,
      0,
      '旧身份零握手（不依赖调用方 signal）',
    )
    // 乙的新调用正常：以乙身份建连并成功。
    const outcome = await service.callTool('creative-workbench', 'image', 'workbench_image_task_create', {})
    assert.deepEqual(outcome.structuredContent, { ok: true, tool: 'workbench_image_task_create' })
    assert.ok(fixture.authorization.includes('Bearer employee-b-key'), '新连接携带乙身份')
  } finally {
    await ctx.fiber.dispose()
    await fixture.close()
  }
})

test('open 解析在途发生换代：过期解析不握手、旧清理不关闭乙连接、乙复用连接', async () => {
  const booted = await bootWithDeferredResolve()
  const { service, fixture, ctx } = booted
  try {
    booted.holdAt(2)
    // 甲#1：门禁（第 1 次 resolve）快速，open（第 2 次）挂起。
    const stale = service.callTool('wx-workbench', 'wx', 'workbench_wx_work_list', {})
    await booted.waitResolve(2)
    assert.equal(fixture.authorization.length, 0, 'open 解析在途不握手')
    booted.setKey('employee-b-key')
    booted.emitCredentialUpdate()
    // 乙#2：门禁与 open 解析快速返回乙值，乙连接建立并成功。
    const fresh = await service.callTool('wx-workbench', 'wx', 'workbench_wx_work_list', {})
    assert.deepEqual(fresh.structuredContent, { ok: true, tool: 'workbench_wx_work_list' })
    assert.equal(fixture.authorization.length, CONNECT_GROUP_REQUESTS + 1, '乙恰好一条连接的成本')
    // 释放甲的 open 解析：过期世代不得再以甲身份握手。
    booted.release(2, 'employee-a-key')
    await assertRejects(() => stale, 'workbench_unavailable', '过期 open 作废')
    // 排空微任务：等旧 invalidate 尾部（等在途 open 结束）跑完。
    await new Promise<void>(resolve => { setImmediate(resolve) })
    assert.equal(
      fixture.authorization.filter(value => value === 'Bearer employee-a-key').length,
      0,
      '旧身份零请求（过期解析的 open 不握手）',
    )
    // 旧清理不得关闭乙连接：第二次读复用（仅 +1 个 tools/call，无重新握手）。
    const before = fixture.authorization.length
    const outcome = await service.callTool('wx-workbench', 'wx', 'workbench_wx_work_list', {})
    assert.deepEqual(outcome.structuredContent, { ok: true, tool: 'workbench_wx_work_list' })
    assert.equal(fixture.authorization.length - before, 1, '乙第二次读复用连接（无重复连接）')
  } finally {
    await ctx.fiber.dispose()
    await fixture.close()
  }
})

test('open 解析在途换代且新 open 亦在途：旧 open 结束不清空新 pending、无重复连接', async () => {
  const booted = await bootWithDeferredResolve()
  const { service, fixture, ctx } = booted
  try {
    booted.holdAt(2)
    // 甲#1：open 解析挂起。
    const stale = service.callTool('wx-workbench', 'wx', 'workbench_wx_work_list', {})
    await booted.waitResolve(2)
    booted.setKey('employee-b-key')
    booted.emitCredentialUpdate()
    booted.holdAt(4)
    // 乙#2：open（第 4 次 resolve）也挂起，连接在途；用 hang 工具让它的 tools/call 保持发出但不完成。
    const fresh = service.callTool('wx-workbench', 'wx', 'workbench_wx_collect_run_start', {})
    // 提前挂 rejection 消费者，缺陷复现路径下断言失败中止时挂起调用的取消投影不会变成未处理拒绝。
    fresh.catch(() => undefined)
    await booted.waitResolve(4)
    // 释放甲：旧 open 自检作废（修复后不握手）；旧 connecting 的收尾不得清空乙 open 的 pending。
    booted.release(2, 'employee-a-key')
    await assertRejects(() => stale, 'workbench_unavailable', '过期 open 作废')
    await new Promise<void>(resolve => { setImmediate(resolve) })
    // 乙#3 在乙 open 仍在途时发起：必须搭上同一个 pending，而不是再开一条新连接。
    const third = service.callTool('wx-workbench', 'wx', 'workbench_wx_work_list', {})
    booted.release(4, 'employee-b-key')
    const thirdOutcome = await third
    assert.deepEqual(thirdOutcome.structuredContent, { ok: true, tool: 'workbench_wx_work_list' })
    assert.equal(
      fixture.authorization.filter(value => value === 'Bearer employee-a-key').length,
      0,
      '旧身份零请求',
    )
    // 乙身份请求恰好一条连接的成本：建连组 4 + 乙#2 hang 的 tools/call 1 + 乙#3 的 tools/call 1。
    assert.equal(fixture.authorization.length, CONNECT_GROUP_REQUESTS + 2, '乙连接恰好一条（无重复握手）')
    // 收尾：卸载中止乙#2 的挂起调用并等待其稳定 settle。
    const teardown = ctx.fiber.dispose()
    await assertRejects(() => fresh, 'workbench_call_cancelled', '挂起的乙#2 调用被卸载中止')
    await teardown
  } finally {
    await ctx.fiber.dispose().catch(() => undefined)
    await fixture.close().catch(() => undefined)
  }
})

test('缓存连接上 401 失效后恢复恰好一次重连，且后续调用复用新连接', async () => {
  const booted = await boot()
  await booted.service.callTool('wx-workbench', 'wx', 'workbench_wx_account_list', {})
  booted.fixture.setFault(401)
  await assertRejects(
    () => booted.service.callTool('wx-workbench', 'wx', 'workbench_wx_work_list', {}),
    'workbench_unauthorized',
    '401 失效缓存连接',
  )
  booted.fixture.setFault(null)
  const before = booted.fixture.authorization.length
  await booted.service.callTool('wx-workbench', 'wx', 'workbench_wx_work_list', {})
  assert.equal(
    booted.fixture.authorization.length - before,
    CONNECT_GROUP_REQUESTS + 1,
    '恢复后恰好一次重连',
  )
  const reused = booted.fixture.authorization.length
  await booted.service.callTool('wx-workbench', 'wx', 'workbench_wx_work_list', {})
  assert.equal(booted.fixture.authorization.length - reused, 1, '新连接被正常缓存复用')
})
