/**
 * Host 基础测试：14 action allowlist、字段与 stringList 校验、工具映射对账、
 * 幂等键模板、写 action confirm 透传、LLM Key 同给透传、MCP 错误收敛、
 * 64KB 体上限与同源信任判定。
 * 运行：`node --test tests/host.test.ts`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ACTION_SCHEMAS, ACTION_TOOL_MAP, MAX_BODY_BYTES, createRouteHandler, validateActionArgs, type ActionHandler, type RouteRequest, type RouteResponse } from '../src/route.ts'
import { SysmgmtError, safeCode } from '../src/errors.ts'
import { buildRouteHandlers, createSysmgmtHostDeps } from '../src/handlers.ts'
import { createWorkbenchCaller, type SysmgmtWorkbenchFace } from '../src/workbench.ts'

const ATTEMPT_A = 'a'.repeat(32)

interface FaceStep {
  structuredContent?: unknown
  throwCode?: string
  payloadCode?: string
  payloadMessage?: string
  payload?: unknown
}

function fakeFace(script: FaceStep[] = []) {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = []
  const face: SysmgmtWorkbenchFace = {
    async callTool(_caller, _domain, name, args) {
      calls.push({ name, args: args as Record<string, unknown> })
      const step = script.shift()
      if (step?.throwCode !== undefined) {
        const error = new Error(`fake ${step.throwCode}`)
        error.name = 'WorkbenchMcpError'
        const coded = error as Error & { code?: string }
        coded.code = step.throwCode
        if (step.payload !== undefined) {
          const withPayload = error as Error & { payload?: unknown }
          withPayload.payload = step.payload
        } else if (step.payloadCode !== undefined) {
          const withPayload = error as Error & { payload?: unknown }
          withPayload.payload = {
            error: {
              code: step.payloadCode,
              ...(step.payloadMessage !== undefined ? { message: step.payloadMessage } : {}),
              retryable: false,
              requestId: null,
            },
          }
        }
        throw error
      }
      return { structuredContent: step?.structuredContent ?? { ok: true, tool: name }, content: null }
    },
  }
  return { face, calls }
}

function fakeRes(responded: Array<{ status: number; payload: Record<string, unknown> }>): RouteResponse {
  let statusCode = 0
  return {
    get statusCode() { return statusCode },
    set statusCode(value: number) { statusCode = value },
    setHeader() {},
    end(payload: string) {
      responded.push({ status: statusCode, payload: JSON.parse(payload) as Record<string, unknown> })
    },
  }
}

function fakeReq(body: unknown, headers: Record<string, unknown> = {}, remote = '127.0.0.1'): RouteRequest {
  return {
    method: 'POST',
    socket: { remoteAddress: remote },
    headers: {
      origin: 'http://127.0.0.1:1',
      'sec-fetch-site': 'same-origin',
      'content-type': 'application/json',
      ...headers,
    },
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))
    },
  }
}

const VALID_ARGS: Readonly<Record<string, Record<string, unknown>>> = {
  'employee.list': { search: '周明' },
  'employee.get': { employeeId: 'employee-1' },
  'employee.create': {
    account: 'zhou.ming',
    displayName: '周明',
    realName: '周明',
    department: '平台组',
    departmentPath: '研发/平台组',
    roleId: 'role-1',
    llmKey: 'sk-test',
    idempotencyKey: `hr:admin:employee-create:${ATTEMPT_A}`,
  },
  'employee.update': {
    employeeId: 'employee-1',
    expectedVersion: 0,
    displayName: '周明明',
    realName: '周明',
    department: '平台组',
    departmentPath: '研发/平台组',
    roleId: 'role-1',
    llmKey: 'sk-test',
    clearLlmKey: false,
    idempotencyKey: `hr:admin:employee:employee-1:${ATTEMPT_A}`,
  },
  'role.list': {},
  'role.create': {
    code: 'ops_admin',
    name: '运营管理员',
    workbenches: ['wx', 'hr'],
    description: '运营域管理员',
    idempotencyKey: `hr:admin:role-create:${ATTEMPT_A}`,
  },
  'role.update': {
    roleId: 'role-1',
    expectedVersion: 0,
    name: '平台管理员',
    workbenches: ['hr', 'sysmgmt'],
    description: '平台域管理员',
    idempotencyKey: `hr:admin:role:role-1:${ATTEMPT_A}`,
  },
  'role.delete': {
    roleId: 'role-1',
    expectedVersion: 0,
    idempotencyKey: `hr:admin:role:role-1:${ATTEMPT_A}`,
  },
  'binding.list': {},
  'binding.quota.grant': {
    installId: '00000000-0000-4000-8000-000000000002',
    platform: 'weixin',
    appId: '@im.bot',
    amount: 5,
    idempotencyKey: `im:bot:quota-grant:00000000-0000-4000-8000-000000000002:weixin:@im.bot:${ATTEMPT_A}`,
  },
  'binding.quota.revoke': {
    installId: '00000000-0000-4000-8000-000000000002',
    platform: 'weixin',
    appId: '@im.bot',
    amount: 3,
    idempotencyKey: `im:bot:quota-revoke:00000000-0000-4000-8000-000000000002:weixin:@im.bot:${ATTEMPT_A}`,
  },
  'media.list': {},
  'media.summary': {},
  'media.get': { id: `ark_image_${ATTEMPT_A}` },
}

const ALL_ACTIONS = Object.keys(ACTION_SCHEMAS)

function validArgs(action: string): Record<string, unknown> {
  const args = VALID_ARGS[action]
  if (args === undefined) throw new Error(`测试前置失败：${action} 缺合法参数`)
  return args
}

function handlerOf(handlers: Record<string, ActionHandler>, action: string): ActionHandler {
  const handler = handlers[action]
  if (handler === undefined) throw new Error(`测试前置失败：${action} 缺 handler`)
  return handler
}

function sysmgmtFailure(error: unknown, code: string): boolean {
  return error instanceof SysmgmtError && error.code === code
}

test('14 个 action 全部放行：合法入参逐个通过校验', () => {
  assert.deepEqual([...ALL_ACTIONS].sort(), [
    'binding.list', 'binding.quota.grant', 'binding.quota.revoke', 'employee.create', 'employee.get', 'employee.list', 'employee.update',
    'media.get', 'media.list', 'media.summary',
    'role.create', 'role.delete', 'role.list', 'role.update',
  ])
  for (const action of ALL_ACTIONS) {
    const args = validateActionArgs(action, { action, ...validArgs(action) })
    assert.equal(args.action, undefined, action)
  }
})

test('未知 action、未知字段、缺必填均被路由校验拒绝', () => {
  assert.throws(() => validateActionArgs('nonexistent', {}), (error: unknown) =>
    sysmgmtFailure(error, 'SYSMGMT_ROUTE_UNKNOWN_ACTION'))
  assert.throws(() => validateActionArgs('binding.list', { platform: 'lark' }), (error: unknown) =>
    sysmgmtFailure(error, 'SYSMGMT_ROUTE_INVALID_REQUEST'))
  for (const action of ALL_ACTIONS) {
    assert.throws(() => validateActionArgs(action, { theme: 'x' }), (error: unknown) =>
      sysmgmtFailure(error, 'SYSMGMT_ROUTE_INVALID_REQUEST'), action)
  }
  const requiredCases: Array<[string, string]> = [
    ['employee.get', 'employeeId'],
    ['employee.create', 'account'],
    ['employee.create', 'displayName'],
    ['employee.create', 'idempotencyKey'],
    ['employee.update', 'employeeId'],
    ['employee.update', 'expectedVersion'],
    ['employee.update', 'displayName'],
    ['employee.update', 'idempotencyKey'],
    ['role.create', 'code'],
    ['role.create', 'name'],
    ['role.create', 'workbenches'],
    ['role.create', 'idempotencyKey'],
    ['role.update', 'roleId'],
    ['role.update', 'expectedVersion'],
    ['role.update', 'name'],
    ['role.update', 'workbenches'],
    ['role.update', 'idempotencyKey'],
    ['role.delete', 'roleId'],
    ['role.delete', 'expectedVersion'],
    ['role.delete', 'idempotencyKey'],
    ['media.get', 'id'],
  ]
  for (const [action, field] of requiredCases) {
    const body = { ...validArgs(action) }
    delete body[field]
    assert.throws(() => validateActionArgs(action, body), (error: unknown) =>
      sysmgmtFailure(error, 'SYSMGMT_ROUTE_INVALID_REQUEST'), `${action} 缺 ${field}`)
  }
  assert.throws(() => validateActionArgs('employee.create', { ...validArgs('employee.create'), displayName: '  ' }), (error: unknown) =>
    sysmgmtFailure(error, 'SYSMGMT_ROUTE_INVALID_REQUEST'), 'string 必填 trim 空串拒绝')
})

test('stringList：非数组与枚举外拒绝；去重、trim 空串跳过', () => {
  assert.throws(() => validateActionArgs('role.create', { ...validArgs('role.create'), workbenches: 'wx' }), (error: unknown) =>
    sysmgmtFailure(error, 'SYSMGMT_ROUTE_INVALID_REQUEST'), '非数组拒绝')
  assert.throws(() => validateActionArgs('role.create', { ...validArgs('role.create'), workbenches: ['wx', 'crm'] }), (error: unknown) =>
    sysmgmtFailure(error, 'SYSMGMT_ROUTE_INVALID_REQUEST'), '枚举外拒绝')
  assert.throws(() => validateActionArgs('role.create', { ...validArgs('role.create'), workbenches: [42] }), (error: unknown) =>
    sysmgmtFailure(error, 'SYSMGMT_ROUTE_INVALID_REQUEST'), '非字符串元素拒绝')
  const deduped = validateActionArgs('role.create', {
    ...validArgs('role.create'),
    workbenches: [' wx ', '', 'wx', 'hr', '  ', 'hr'],
  })
  assert.deepEqual(deduped.workbenches, ['wx', 'hr'])
  // 5 值封闭枚举在“先去重后计数”下无法构造去重后超过 5 项的输入；
  // 此处锁定重复项收敛后的稳定结果。
  const repeated = validateActionArgs('role.create', {
    ...validArgs('role.create'),
    workbenches: ['wx', 'xhs', 'douyin', 'hr', 'sysmgmt', 'wx'],
  })
  assert.deepEqual(repeated.workbenches, ['wx', 'xhs', 'douyin', 'hr', 'sysmgmt'])
})

test('code 正则校验：合法 snake_case 放行，非法形态与超长拒绝', () => {
  const maxCode = `a${'0'.repeat(63)}`
  const ok = validateActionArgs('role.create', { ...validArgs('role.create'), code: maxCode })
  assert.equal(ok.code, maxCode)
  for (const code of ['OpsAdmin', '1ops', 'ops-admin', `${'a'.repeat(65)}`]) {
    assert.throws(() => validateActionArgs('role.create', { ...validArgs('role.create'), code }), (error: unknown) =>
      sysmgmtFailure(error, 'SYSMGMT_ROUTE_INVALID_REQUEST'), code)
  }
})

test('expectedVersion：负数拒绝，0 允许', () => {
  assert.throws(() => validateActionArgs('employee.update', { ...validArgs('employee.update'), expectedVersion: -1 }), (error: unknown) =>
    sysmgmtFailure(error, 'SYSMGMT_ROUTE_INVALID_REQUEST'))
  assert.throws(() => validateActionArgs('role.delete', { ...validArgs('role.delete'), expectedVersion: -1 }), (error: unknown) =>
    sysmgmtFailure(error, 'SYSMGMT_ROUTE_INVALID_REQUEST'))
  assert.equal(validateActionArgs('employee.update', validArgs('employee.update')).expectedVersion, 0)
})

test('ACTION_TOOL_MAP 与 ACTION_SCHEMAS 键集相等，8 个 hr 工具加 3 个 im 工具和 3 个 media 工具且唯一', () => {
  assert.deepEqual(Object.keys(ACTION_TOOL_MAP).sort(), [...ALL_ACTIONS].sort())
  const domains = { hr: 0, im: 0, media: 0 } as Record<'hr' | 'im' | 'media', number>
  const tools: string[] = []
  for (const action of ALL_ACTIONS) {
    const binding = ACTION_TOOL_MAP[action]
    assert.ok(binding !== undefined && binding.kind === 'remote', action)
    if (binding === undefined) continue
    domains[binding.domain] += 1
    assert.match(binding.tools[0], new RegExp(`^workbench_${binding.domain}_`, 'u'), action)
    assert.equal(binding.tools.length, 1, `${action} 一 action 一门面工具`)
    const tool = binding.tools[0]
    tools.push(tool)
  }
  assert.equal(new Set(tools).size, tools.length)
  assert.equal(domains.hr, 8)
  assert.equal(domains.im, 3)
  assert.equal(domains.media, 3)
  assert.deepEqual([...tools].sort(), [
    'workbench_hr_employee_create',
    'workbench_hr_employee_get',
    'workbench_hr_employee_list',
    'workbench_hr_employee_update',
    'workbench_hr_role_create',
    'workbench_hr_role_delete',
    'workbench_hr_role_list',
    'workbench_hr_role_update',
    'workbench_im_bot_bindings_list',
    'workbench_im_bot_quota_grant',
    'workbench_im_bot_quota_revoke',
    'workbench_media_task_get',
    'workbench_media_tasks_list',
    'workbench_media_tasks_summary',
  ])
})

test('binding.list：透传空入参且不补 confirm', async () => {
  const { face, calls } = fakeFace([{ structuredContent: { items: [] } }])
  const handlers = buildRouteHandlers(createSysmgmtHostDeps({ face }))
  const payload = await handlerOf(handlers, 'binding.list')(validateActionArgs('binding.list', { action: 'binding.list' }))
  assert.equal(payload.status, 'ready')
  assert.deepEqual(payload.data, { items: [] })
  assert.deepEqual(calls, [{ name: 'workbench_im_bot_bindings_list', args: {} }])
})

test('media.list：空入参透传且不补 confirm', async () => {
  const { face, calls } = fakeFace([{ structuredContent: { items: [], total: 0 } }])
  const handlers = buildRouteHandlers(createSysmgmtHostDeps({ face }))
  const payload = await handlerOf(handlers, 'media.list')(validateActionArgs('media.list', { action: 'media.list' }))
  assert.equal(payload.status, 'ready')
  assert.deepEqual(payload.data, { items: [], total: 0 })
  assert.deepEqual(calls, [{ name: 'workbench_media_tasks_list', args: {} }])
})

test('media.list：筛选参数透传且 createdBy 映射为 created_by', async () => {
  const { face, calls } = fakeFace()
  const handlers = buildRouteHandlers(createSysmgmtHostDeps({ face }))
  await handlerOf(handlers, 'media.list')(validateActionArgs('media.list', {
    kind: 'image',
    status: 'failed',
    createdBy: 'u1',
    limit: 20,
    offset: 0,
  }))
  assert.deepEqual(calls, [{
    name: 'workbench_media_tasks_list',
    args: { kind: 'image', status: 'failed', created_by: 'u1', limit: 20, offset: 0 },
  }])
})

test('media.list：limit 与 offset 越界拒绝', () => {
  for (const body of [{ limit: 101 }, { offset: -1 }]) {
    assert.throws(() => validateActionArgs('media.list', body), (error: unknown) =>
      sysmgmtFailure(error, 'SYSMGMT_ROUTE_INVALID_REQUEST'), JSON.stringify(body))
  }
})

test('media.summary：createdBy 映射为 created_by', async () => {
  const { face, calls } = fakeFace()
  const handlers = buildRouteHandlers(createSysmgmtHostDeps({ face }))
  await handlerOf(handlers, 'media.summary')(validateActionArgs('media.summary', { createdBy: 'u1' }))
  assert.deepEqual(calls, [{ name: 'workbench_media_tasks_summary', args: { created_by: 'u1' } }])
})

test('media.get：缺 id 拒绝且不调工具', () => {
  const { face, calls } = fakeFace()
  const handlers = buildRouteHandlers(createSysmgmtHostDeps({ face }))
  assert.throws(
    () => handlerOf(handlers, 'media.get')(validateActionArgs('media.get', {})),
    (error: unknown) => sysmgmtFailure(error, 'SYSMGMT_ROUTE_INVALID_REQUEST'),
  )
  assert.equal(calls.length, 0)
})

test('media.get：任务级 error 是成功载荷并完整透传', async () => {
  const taskError = {
    code: 'MEDIA_REQUEST_REJECTED',
    message: 'The channel rejected the request.',
    retryable: false,
    channel_code: 'InputTextSensitiveContentDetected',
  }
  const task = {
    id: 'ark_image_e2e1208_0001',
    status: 'failed',
    error: taskError,
  }
  const { face } = fakeFace([{ structuredContent: task }])
  const handlers = buildRouteHandlers(createSysmgmtHostDeps({ face }))
  const payload = await handlerOf(handlers, 'media.get')(validateActionArgs('media.get', validArgs('media.get')))
  assert.equal(payload.status, 'ready')
  assert.deepEqual(payload.data, task)
  assert.equal(payload.data.error, taskError)
})

test('media.get：MEDIA_TASK_NOT_FOUND 收敛为稳定码且不泄漏上游原文', async () => {
  const rawMessage = 'raw database task missing'
  const { face } = fakeFace([{
    structuredContent: {
      error: { code: 'MEDIA_TASK_NOT_FOUND', message: rawMessage, requestId: 'mcp-request-1' },
    },
  }])
  const responded: Array<{ status: number; payload: Record<string, unknown> }> = []
  const handler = createRouteHandler(() => 'http://127.0.0.1:1', buildRouteHandlers(createSysmgmtHostDeps({ face })))
  await handler(fakeReq({ action: 'media.get', id: validArgs('media.get').id }), fakeRes(responded))
  assert.equal(responded[0]?.payload.reason, 'MEDIA_TASK_NOT_FOUND')
  assert.equal('detail' in (responded[0]?.payload ?? {}), false)
  assert.equal(JSON.stringify(responded[0]?.payload).includes(rawMessage), false)
})

test('createWorkbenchCaller：跨域工具拒绝且不调 face', async () => {
  const { face, calls } = fakeFace()
  const callTool = createWorkbenchCaller(face)
  await assert.rejects(
    () => callTool('workbench_hr_role_list', 'im', {}),
    (error: unknown) => sysmgmtFailure(error, 'SYSMGMT_TOOL_UNAVAILABLE'),
  )
  await assert.rejects(
    () => callTool('workbench_im_bot_bind', 'hr', {}),
    (error: unknown) => sysmgmtFailure(error, 'SYSMGMT_TOOL_UNAVAILABLE'),
  )
  assert.equal(calls.length, 0)
})

test('幂等键模板：前缀、目标标识、attempt 形态不符均拒绝且不调工具', async () => {
  const { face, calls } = fakeFace()
  const handlers = buildRouteHandlers(createSysmgmtHostDeps({ face }))
  const badCases: Array<[string, Record<string, unknown>]> = [
    ['employee.create', { ...validArgs('employee.create'), idempotencyKey: `hr:admin:employee:employee-1:${ATTEMPT_A}` }],
    ['employee.update', { ...validArgs('employee.update'), idempotencyKey: `hr:admin:employee:employee-2:${ATTEMPT_A}` }],
    ['employee.update', { ...validArgs('employee.update'), idempotencyKey: `hr:admin:employee:employee-1:${'A'.repeat(32)}` }],
    ['employee.update', { ...validArgs('employee.update'), idempotencyKey: `hr:admin:employee:employee-1:${'a'.repeat(31)}` }],
    ['role.create', { ...validArgs('role.create'), idempotencyKey: `hr:admin:role:role-1:${ATTEMPT_A}` }],
    ['role.update', { ...validArgs('role.update'), idempotencyKey: `hr:admin:role:role-2:${ATTEMPT_A}` }],
    ['role.update', { ...validArgs('role.update'), idempotencyKey: `hr:admin:role:role-1:zzz` }],
    ['role.delete', { ...validArgs('role.delete'), idempotencyKey: `hr:admin:role:role-1:${'g'.repeat(32)}` }],
    ['binding.quota.grant', { ...validArgs('binding.quota.grant'), idempotencyKey: `im:bot:quota-revoke:${ATTEMPT_A}` }],
    ['binding.quota.revoke', { ...validArgs('binding.quota.revoke'), idempotencyKey: `im:bot:quota-revoke:other-install:weixin:@im.bot:${ATTEMPT_A}` }],
  ]
  for (const [action, body] of badCases) {
    await assert.rejects(
      handlerOf(handlers, action)(validateActionArgs(action, body)),
      (error: unknown) => sysmgmtFailure(error, 'SYSMGMT_ROUTE_INVALID_REQUEST'),
      `${action}: ${String(body.idempotencyKey)}`,
    )
  }
  assert.equal(calls.length, 0)
})

test('7 个写 action：confirm=true 由 Host 补齐，合法幂等键与业务参数透传', async () => {
  const { face, calls } = fakeFace()
  const handlers = buildRouteHandlers(createSysmgmtHostDeps({ face }))
  const writeActions = ALL_ACTIONS.filter(action =>
    action.includes('create') || action.includes('update') || action === 'role.delete' || action.startsWith('binding.quota.'),
  )
  assert.equal(writeActions.length, 7)
  for (const action of writeActions) {
    const payload = await handlerOf(handlers, action)(validateActionArgs(action, validArgs(action)))
    assert.equal(payload.status, 'ready', action)
    const call = calls.at(-1)
    assert.ok(call !== undefined, action)
    assert.equal(call.name, ACTION_TOOL_MAP[action]?.tools[0], action)
    assert.equal(call.args.confirm, true, action)
    assert.equal(call.args.idempotencyKey, validArgs(action).idempotencyKey, action)
  }
})

test('employee.update：llmKey 与 clearLlmKey 同给时由 Host 透传', async () => {
  const { face, calls } = fakeFace()
  const handlers = buildRouteHandlers(createSysmgmtHostDeps({ face }))
  const body = { ...validArgs('employee.update'), llmKey: 'sk-new-key', clearLlmKey: true }
  await handlerOf(handlers, 'employee.update')(validateActionArgs('employee.update', body))
  const call = calls.at(-1)
  assert.ok(call !== undefined)
  assert.equal(call.name, 'workbench_hr_employee_update')
  assert.equal(call.args.llmKey, 'sk-new-key')
  assert.equal(call.args.clearLlmKey, true)
  assert.equal(call.args.confirm, true)
})

test('binding quota：im 域工具映射、confirm、幂等键与业务参数透传', async () => {
  const { face, calls } = fakeFace()
  const handlers = buildRouteHandlers(createSysmgmtHostDeps({ face }))
  for (const action of ['binding.quota.grant', 'binding.quota.revoke'] as const) {
    const payload = await handlerOf(handlers, action)(validateActionArgs(action, validArgs(action)))
    const call = calls.at(-1)
    assert.ok(call !== undefined, action)
    assert.equal(call.name, ACTION_TOOL_MAP[action]?.tools[0], action)
    assert.equal(call.args.confirm, true, action)
    assert.equal(call.args.amount, validArgs(action).amount, action)
    assert.equal(call.args.idempotencyKey, validArgs(action).idempotencyKey, action)
    assert.equal(payload.status, 'ready', action)
  }
})

test('binding quota：幂等键目标或 attempt 不符时拒绝且不调工具', async () => {
  const { face, calls } = fakeFace()
  const handlers = buildRouteHandlers(createSysmgmtHostDeps({ face }))
  const badCases: Array<[string, Record<string, unknown>]> = [
    ['binding.quota.grant', { ...validArgs('binding.quota.grant'), idempotencyKey: `im:bot:quota-revoke:install:weixin:@im.bot:${ATTEMPT_A}` }],
    ['binding.quota.revoke', { ...validArgs('binding.quota.revoke'), idempotencyKey: `im:bot:quota-revoke:install:weixin:@im.bot:${ATTEMPT_A}` }],
    ['binding.quota.revoke', { ...validArgs('binding.quota.revoke'), idempotencyKey: `im:bot:quota-revoke:${validArgs('binding.quota.revoke').installId}:weixin:@im.bot:${'G'.repeat(32)}` }],
  ]
  for (const [action, body] of badCases) {
    await assert.rejects(
      handlerOf(handlers, action)(validateActionArgs(action, body)),
      (error: unknown) => sysmgmtFailure(error, 'SYSMGMT_ROUTE_INVALID_REQUEST'),
      `${action}: ${String(body.idempotencyKey)}`,
    )
  }
  assert.equal(calls.length, 0)
})

test('binding quota：IM_BOT_QUOTA_BELOW_USED / IM_BOT_BINDING_NOT_FOUND 收敛为稳定码', async () => {
  const { face } = fakeFace([
    { throwCode: 'workbench_call_failed', payloadCode: 'IM_BOT_QUOTA_BELOW_USED' },
    { throwCode: 'workbench_call_failed', payloadCode: 'IM_BOT_BINDING_NOT_FOUND' },
  ])
  const handlers = buildRouteHandlers(createSysmgmtHostDeps({ face }))
  await assert.rejects(
    handlerOf(handlers, 'binding.quota.revoke')(validateActionArgs('binding.quota.revoke', validArgs('binding.quota.revoke'))),
    (error: unknown) => sysmgmtFailure(error, 'IM_BOT_QUOTA_BELOW_USED'),
  )
  await assert.rejects(
    handlerOf(handlers, 'binding.quota.grant')(validateActionArgs('binding.quota.grant', validArgs('binding.quota.grant'))),
    (error: unknown) => sysmgmtFailure(error, 'IM_BOT_BINDING_NOT_FOUND'),
  )
})

test('MCP 信封收敛：白名单码带 detail，白名单外收敛 INTERNAL_ERROR，超时收敛 TIMEOUT', async () => {
  const responded: Array<{ status: number; payload: Record<string, unknown> }> = []
  const { face } = fakeFace([
    { throwCode: 'workbench_call_failed', payloadCode: 'EMPLOYEE_ACCOUNT_CONFLICT', payloadMessage: '账号已被占用' },
    { throwCode: 'workbench_call_failed', payloadCode: 'TOTALLY_NEW_CODE', payloadMessage: 'internal server text' },
    { throwCode: 'workbench_call_timeout' },
  ])
  const handler = createRouteHandler(() => 'http://127.0.0.1:1', buildRouteHandlers(createSysmgmtHostDeps({ face })))
  await handler(fakeReq({ action: 'employee.list', search: '周明' }), fakeRes(responded))
  assert.equal(responded[0]?.payload.reason, 'EMPLOYEE_ACCOUNT_CONFLICT')
  assert.equal(responded[0]?.payload.detail, '账号已被占用')
  await handler(fakeReq({ action: 'employee.list', search: '周明' }), fakeRes(responded))
  assert.equal(responded[1]?.payload.reason, 'INTERNAL_ERROR')
  assert.equal('detail' in (responded[1]?.payload ?? {}), false)
  assert.equal(JSON.stringify(responded[1]?.payload).includes('internal server text'), false)
  await handler(fakeReq({ action: 'employee.list', search: '周明' }), fakeRes(responded))
  assert.equal(responded[2]?.payload.reason, 'TIMEOUT')
  assert.equal('detail' in (responded[2]?.payload ?? {}), false)
  assert.equal(safeCode(new Error('ordinary failure')), 'INTERNAL_ERROR')
})

test('请求体超过 64KB 返回 SYSMGMT_ROUTE_PAYLOAD_TOO_LARGE', async () => {
  const responded: Array<{ status: number; payload: Record<string, unknown> }> = []
  const handler = createRouteHandler(() => 'http://127.0.0.1:1', {})
  assert.equal(MAX_BODY_BYTES, 64 * 1024)
  const req: RouteRequest = {
    method: 'POST',
    socket: { remoteAddress: '127.0.0.1' },
    headers: { origin: 'http://127.0.0.1:1', 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
    async *[Symbol.asyncIterator]() {
      yield Buffer.alloc(MAX_BODY_BYTES + 1, 0x61)
    },
  }
  await handler(req, fakeRes(responded))
  assert.equal(responded[0]?.status, 413)
  assert.equal(responded[0]?.payload.reason, 'SYSMGMT_ROUTE_PAYLOAD_TOO_LARGE')
})

test('非 loopback 请求返回 forbidden', async () => {
  const responded: Array<{ status: number; payload: Record<string, unknown> }> = []
  const handler = createRouteHandler(() => 'http://127.0.0.1:1', {})
  await handler(fakeReq({ action: 'employee.list' }, {}, '192.168.1.2'), fakeRes(responded))
  assert.equal(responded[0]?.status, 403)
  assert.equal(responded[0]?.payload.reason, 'forbidden')
})
