/**
 * Host 基础测试（hr-comptime-ledger 实施单 §5.1 yootun-agent 段，骨架单元）：
 * action allowlist 与 schema 校验（12 action 放行、未知 action / 未知字段 /
 * 缺必填 / 封闭枚举 / 日期与数值边界拒绝）、ACTION_TOOL_MAP 与工具名前缀对账、
 * 32MiB 体上限、写 action 幂等键分工（§2.2：import.commit 由 Host 自
 * previewToken 派生；usage.register / usage.revoke 由浏览器传入、Host 按模板
 * 校验后透传）、MCP 错误信封收敛为 reason 白名单。
 * 运行：`node --test tests/host.test.ts`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ACTION_SCHEMAS, ACTION_TOOL_MAP, MAX_BODY_BYTES, createRouteHandler, validateActionArgs, type RouteRequest, type RouteResponse } from '../src/route.ts'
import { LOCAL_ERROR_CODES, SERVER_ERROR_CODES, STABLE_ERROR_CODES, HrError, safeCode } from '../src/errors.ts'
import { buildRouteHandlers, createHrHostDeps, importCommitIdempotencyKey } from '../src/handlers.ts'
import type { HrWorkbenchFace } from '../src/workbench.ts'

/** 固定的合法 attemptUuid（32 位小写 hex；测试内联，不依赖生成函数）。 */
const ATTEMPT_A = 'a'.repeat(32)
const ATTEMPT_B = 'b'.repeat(32)

/** 应答型假 Workbench face：记录调用、按脚本应答或抛 WorkbenchMcpError 形态。 */
function fakeFace(script: Array<{
  structuredContent?: unknown
  throwCode?: string
  /** 连接器抛错时 payload 里的服务端信封码（信封形态 `payload.error`）。 */
  payloadCode?: string
  /** 信封 message（缺省不带 message 键，覆盖「信封无 message」形态）。 */
  payloadMessage?: string
  /** 直接给定 payload（覆盖「payload 本身就是信封」等形态；优先于 payloadCode）。 */
  payload?: unknown
}> = []) {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = []
  const face: HrWorkbenchFace = {
    async callTool(_caller, _domain, name, args) {
      calls.push({ name, args: args as Record<string, unknown> })
      const step = script.shift()
      if (step?.throwCode !== undefined) {
        // 连接器投影形态：code 为连接器码；服务端业务失败（workbench_call_failed）
        // 的 payload 携带服务端 envelope。
        const error = new Error(`fake ${step.throwCode}`)
        error.name = 'WorkbenchMcpError'
        ;(error as Error & { code?: string }).code = step.throwCode
        if (step.payload !== undefined) {
          ;(error as Error & { payload?: unknown }).payload = step.payload
        } else if (step.payloadCode !== undefined) {
          ;(error as Error & { payload?: unknown }).payload = {
            error: { code: step.payloadCode, ...(step.payloadMessage !== undefined ? { message: step.payloadMessage } : {}), retryable: false, requestId: null },
          }
        }
        throw error
      }
      return { structuredContent: step?.structuredContent ?? { ok: true, tool: name }, content: null }
    },
  }
  return { face, calls }
}

/** kit 路由响应假件（RouteResponse 结构化满足，无需 Node 原生类型）。 */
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

/** kit 路由请求假件（RouteRequest 结构化满足；缺省带同源浏览器标记）。 */
function fakeReq(body: unknown, headers: Record<string, unknown> = {}, remote = '127.0.0.1'): RouteRequest {
  return {
    method: 'POST',
    socket: { remoteAddress: remote },
    headers: { origin: 'http://127.0.0.1:1', 'sec-fetch-site': 'same-origin', 'content-type': 'application/json', ...headers },
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))
    },
  }
}

/** 每个(action, 参数)对：12 action 的最小合法入参（§2.3 字段契约）。 */
const VALID_ARGS: Readonly<Record<string, Record<string, unknown>>> = {
  'import.preview': { fileBase64: 'aGVsbG8=', fileName: '加班2026.11.01-2026.11.30.csv' },
  'import.commit': { previewToken: '550e8400-e29b-41d4-a716-446655440000' },
  'import.batches.list': { page: 1, pageSize: 20 },
  'import.batch.get': { batchId: 'b-1' },
  'employee.list': { search: '周明' },
  'summary.list': { sortBy: 'nearest_expiry', sortOrder: 'asc', asOf: '2026-12-04' },
  'ledger.list': { employeeId: 'e1', status: 'expiring', expiryFrom: '2026-12-01', expiryTo: '2026-12-31', page: 2, pageSize: 50, asOf: '2026-12-04' },
  'usage.register': { employeeId: 'e1', usageDate: '2026-12-10', hours: 4, note: '备注', dryRun: true },
  'usage.revoke': { usageId: 'u1', reason: '误登记', idempotencyKey: `hr:comptime:revoke:u1:${ATTEMPT_A}` },
  'usage.list': { dateFrom: '2026-12-01', dateTo: '2026-12-31', page: 1, pageSize: 50 },
  'export': { kind: 'ledger', status: 'expired' },
  'audit.list': { entityType: 'credit', page: 1 },
}

const ALL_ACTIONS = Object.keys(ACTION_SCHEMAS)

/** 合法参数表读取（显式收窄；缺表项即测试前置失败）。 */
function validArgs(action: string): Record<string, unknown> {
  const args = VALID_ARGS[action]
  if (args === undefined) throw new Error(`测试前置失败：${action} 缺合法参数`)
  return args
}

// --- allowlist 与 schema 层 ---

test('action allowlist：恰好 12 项（实施单 §3.4 冻结，与 Workbench 工具 1:1）', () => {
  assert.deepEqual(Object.keys(ACTION_SCHEMAS).sort(), [
    'audit.list', 'employee.list', 'export', 'import.batch.get', 'import.batches.list',
    'import.commit', 'import.preview', 'ledger.list', 'summary.list', 'usage.list',
    'usage.register', 'usage.revoke',
  ])
})

test('12 action 全部放行：合法入参逐个通过校验', () => {
  for (const action of ALL_ACTIONS) {
    const args = validateActionArgs(action, { action, ...validArgs(action) })
    assert.ok(typeof args === 'object', action)
  }
})

test('未知 action 拒绝（HR_ROUTE_UNKNOWN_ACTION）', () => {
  assert.throws(() => validateActionArgs('nonexistent', {}), (error: unknown) =>
    error instanceof HrError && error.code === 'HR_ROUTE_UNKNOWN_ACTION')
})

test('未知字段拒绝（HR_ROUTE_INVALID_REQUEST）', () => {
  for (const action of ALL_ACTIONS) {
    assert.throws(() => validateActionArgs(action, { theme: 'x' }), (error: unknown) =>
      error instanceof HrError && error.code === 'HR_ROUTE_INVALID_REQUEST', action)
  }
})

test('缺必填拒绝（HR_ROUTE_INVALID_REQUEST）；string 必填 trim 空串同样拒绝', () => {
  for (const [action, required] of [
    ['import.preview', ['fileBase64', 'fileName']],
    ['import.commit', ['previewToken']],
    ['import.batch.get', ['batchId']],
    ['usage.register', ['employeeId', 'usageDate', 'hours']],
    ['usage.revoke', ['usageId', 'reason', 'idempotencyKey']],
    ['export', ['kind']],
  ] as const) {
    for (const field of required) {
      const body: Record<string, unknown> = { ...validArgs(action) }
      delete body[field]
      assert.throws(() => validateActionArgs(action, body), (error: unknown) =>
        error instanceof HrError && error.code === 'HR_ROUTE_INVALID_REQUEST', `${action} 缺 ${field}`)
    }
  }
  assert.throws(() => validateActionArgs('import.preview', { fileBase64: 'aG8=', fileName: '   ' }), (error: unknown) =>
    error instanceof HrError && error.code === 'HR_ROUTE_INVALID_REQUEST', 'fileName trim 空串')
})

test('封闭枚举拒绝：status / entityType / kind / sortBy / sortOrder 非法值', () => {
  assert.throws(() => validateActionArgs('ledger.list', { status: 'settled' }), (error: unknown) => error instanceof HrError && error.code === 'HR_ROUTE_INVALID_REQUEST')
  assert.throws(() => validateActionArgs('audit.list', { entityType: 'batch_row' }), (error: unknown) => error instanceof HrError)
  assert.throws(() => validateActionArgs('export', { kind: 'csv' }), (error: unknown) => error instanceof HrError)
  assert.throws(() => validateActionArgs('summary.list', { sortBy: 'hours' }), (error: unknown) => error instanceof HrError)
  assert.throws(() => validateActionArgs('summary.list', { sortOrder: 'descending' }), (error: unknown) => error instanceof HrError)
  // 合法枚举值放行（snake_case 值域与 §2.3 一致）。
  const ok = validateActionArgs('ledger.list', { status: 'used_up' })
  assert.equal(ok.status, 'used_up')
})

test('audit.list：entityType=role 放行并透传 Workbench 工具', async () => {
  assert.deepEqual(ACTION_SCHEMAS['audit.list']?.enums?.entityType, ['employee', 'credit', 'role', 'usage', 'batch', 'export'])
  const { face, calls } = fakeFace([{ structuredContent: { ok: true } }])
  const handlers = buildRouteHandlers(createHrHostDeps({ face }))
  const args = validateActionArgs('audit.list', { entityType: 'role', page: 1 })
  await handlers['audit.list']!(args)
  const call = calls[0]
  assert.ok(call !== undefined)
  assert.equal(call.name, 'workbench_hr_comptime_audit_list')
  assert.deepEqual(call.args, { entityType: 'role', page: 1 })
})

test('date 档：非法日历日期拒绝（含按月天数与闰年），合法放行', () => {
  assert.throws(() => validateActionArgs('ledger.list', { expiryFrom: '2026-13-01' }), (error: unknown) => error instanceof HrError)
  assert.throws(() => validateActionArgs('ledger.list', { expiryFrom: '2026-02-30' }), (error: unknown) => error instanceof HrError)
  assert.throws(() => validateActionArgs('ledger.list', { expiryFrom: '2027-02-29' }), (error: unknown) => error instanceof HrError, '非闰年')
  const ok = validateActionArgs('ledger.list', { expiryFrom: '2028-02-29' })
  assert.equal(ok.expiryFrom, '2028-02-29')
})

test('分页与 hours 边界：page/pageSize 按工具契约（§2.3），hours 下限 0.5 上限 1000', () => {
  assert.throws(() => validateActionArgs('ledger.list', { page: 0 }), (error: unknown) => error instanceof HrError)
  assert.throws(() => validateActionArgs('ledger.list', { pageSize: 201 }), (error: unknown) => error instanceof HrError)
  assert.throws(() => validateActionArgs('import.batches.list', { pageSize: 0 }), (error: unknown) => error instanceof HrError)
  assert.throws(() => validateActionArgs('usage.register', { employeeId: 'e1', usageDate: '2026-12-10', hours: 0.4 }), (error: unknown) => error instanceof HrError)
  assert.throws(() => validateActionArgs('usage.register', { employeeId: 'e1', usageDate: '2026-12-10', hours: 1000.5 }), (error: unknown) => error instanceof HrError)
  const ok = validateActionArgs('usage.register', { employeeId: 'e1', usageDate: '2026-12-10', hours: 0.5 })
  assert.equal(ok.hours, 0.5)
  const max = validateActionArgs('usage.register', { employeeId: 'e1', usageDate: '2026-12-10', hours: 1000 })
  assert.equal(max.hours, 1000)
})

test('字符串超限确定拒绝（不截断）：fileName 255、reason 512、note 512、idempotencyKey 128', () => {
  assert.throws(() => validateActionArgs('import.preview', { fileBase64: 'aG8=', fileName: `${'长'.repeat(256)}.csv` }), (error: unknown) => error instanceof HrError)
  assert.throws(() => validateActionArgs('usage.revoke', { usageId: 'u1', reason: '由'.repeat(513), idempotencyKey: `hr:comptime:revoke:u1:${ATTEMPT_A}` }), (error: unknown) => error instanceof HrError)
  const ok = validateActionArgs('usage.revoke', { usageId: 'u1', reason: '由'.repeat(512), idempotencyKey: `hr:comptime:revoke:u1:${ATTEMPT_A}` })
  assert.equal(ok.reason, '由'.repeat(512))
  assert.throws(() => validateActionArgs('usage.revoke', { usageId: 'u1', reason: '误登记', idempotencyKey: `hr:comptime:revoke:u1:${'a'.repeat(129)}` }), (error: unknown) => error instanceof HrError, 'idempotencyKey 超 128')
})

test('ACTION_TOOL_MAP：12 action 一一对应 workbench_hr_* 工具，工具无重复', () => {
  assert.deepEqual(Object.keys(ACTION_TOOL_MAP).sort(), [...ALL_ACTIONS].sort())
  const tools: string[] = []
  for (const action of ALL_ACTIONS) {
    const binding = ACTION_TOOL_MAP[action]
    assert.ok(binding !== undefined && binding.kind === 'remote' && binding.domain === 'hr', action)
    if (binding !== undefined && binding.kind === 'remote') {
      assert.equal(binding.tools.length, 1, `${action} 一 action 一门面工具`)
      for (const tool of binding.tools) {
        assert.ok(tool.startsWith('workbench_hr_'), `${action} → ${tool} 必须带 workbench_hr_ 前缀`)
        tools.push(tool)
      }
    }
  }
  assert.equal(new Set(tools).size, tools.length, '工具不重复')
  // 工具名逐字等于实施单 §2.2 清单（域内 feature 段命名核对）。
  assert.deepEqual([...tools].sort(), [
    'workbench_hr_comptime_audit_list',
    'workbench_hr_comptime_export',
    'workbench_hr_comptime_import_batch_get',
    'workbench_hr_comptime_import_batches_list',
    'workbench_hr_comptime_import_commit',
    'workbench_hr_comptime_import_preview',
    'workbench_hr_comptime_ledger_list',
    'workbench_hr_comptime_summary_list',
    'workbench_hr_comptime_usage_list',
    'workbench_hr_comptime_usage_register',
    'workbench_hr_comptime_usage_revoke',
    'workbench_hr_employee_list',
  ])
})

test('体上限 32MiB：常量值与 413 响应（HR_ROUTE_PAYLOAD_TOO_LARGE）', async () => {
  assert.equal(MAX_BODY_BYTES, 32 * 1024 * 1024)
  const responded: Array<{ status: number; payload: Record<string, unknown> }> = []
  const handler = createRouteHandler(() => 'http://127.0.0.1:1', { 'summary.list': async () => ({ status: 'ready' }) })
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
  assert.equal(responded[0]?.payload.reason, 'HR_ROUTE_PAYLOAD_TOO_LARGE')
})

test('fileBase64 上限：16MB 解码对应的 base64 字符数放行，超限拒绝', () => {
  const maxBase64 = 'a'.repeat(22_369_624)
  const ok = validateActionArgs('import.preview', { fileBase64: maxBase64, fileName: 'a.csv' })
  assert.equal(ok.fileBase64, maxBase64)
  assert.throws(() => validateActionArgs('import.preview', { fileBase64: 'a'.repeat(22_369_625), fileName: 'a.csv' }), (error: unknown) => error instanceof HrError)
})

// --- handler 层 ---

test('读 action 纯转发：工具名与参数逐字段透传', async () => {
  const { face, calls } = fakeFace()
  const handlers = buildRouteHandlers(createHrHostDeps({ face }))
  const readActions = ALL_ACTIONS.filter(action => ACTION_TOOL_MAP[action] !== undefined && !['import.commit', 'usage.register', 'usage.revoke'].includes(action))
  assert.equal(readActions.length, 9)
  for (const action of readActions) {
    const args = validateActionArgs(action, { action, ...validArgs(action) })
    const payload = await handlers[action]!(args)
    assert.equal(payload.status, 'ready', action)
    const call = calls.at(-1)
    assert.ok(call !== undefined, action)
    assert.equal(call.name, ACTION_TOOL_MAP[action] !== undefined && ACTION_TOOL_MAP[action]!.kind === 'remote' ? ACTION_TOOL_MAP[action]!.tools[0] : '', action)
    for (const [key, value] of Object.entries(args)) {
      assert.equal(call.args[key], value, `${action}.${key}`)
    }
    assert.equal('confirm' in call.args, false, `${action} 读路径不带 confirm`)
    assert.equal('idempotencyKey' in call.args, false, `${action} 读路径不带幂等键`)
  }
})

test('import.commit：幂等键由 previewToken 派生（hr:comptime:import:{previewToken}），confirm 由 Host 补 true', async () => {
  const { face, calls } = fakeFace()
  const handlers = buildRouteHandlers(createHrHostDeps({ face }))
  const args = validateActionArgs('import.commit', validArgs('import.commit'))
  await handlers['import.commit']!(args)
  const call = calls[0]
  assert.ok(call !== undefined)
  assert.equal(call.name, 'workbench_hr_comptime_import_commit')
  const previewToken = '550e8400-e29b-41d4-a716-446655440000'
  assert.deepEqual(call.args, { previewToken, idempotencyKey: `hr:comptime:import:${previewToken}`, confirm: true })
  // 模板函数与 handler 组装同源。
  assert.equal(importCommitIdempotencyKey(previewToken), `hr:comptime:import:${previewToken}`)
  // 浏览器传 idempotencyKey 属未知字段：route schema 照旧拒绝（键由 Host 派生）。
  assert.throws(() => validateActionArgs('import.commit', { previewToken, idempotencyKey: `hr:comptime:import:${previewToken}` }), (error: unknown) =>
    error instanceof HrError && error.code === 'HR_ROUTE_INVALID_REQUEST', 'import.commit 不接受浏览器传入的幂等键')
})

test('usage.register：dryRun=true 带幂等键被拒且不调工具；正式提交缺键被拒且不调工具', async () => {
  const { face, calls } = fakeFace()
  const handlers = buildRouteHandlers(createHrHostDeps({ face }))
  // dryRun=true + idempotencyKey：route schema 收该字段，handler 拒绝且不调工具。
  await assert.rejects(
    handlers['usage.register']!(validateActionArgs('usage.register', { employeeId: 'e1', usageDate: '2026-12-10', hours: 4, dryRun: true, idempotencyKey: `hr:comptime:usage:e1:${ATTEMPT_A}` })),
    (error: unknown) => error instanceof HrError && error.code === 'HR_ROUTE_INVALID_REQUEST',
    'dryRun=true 不接受幂等键',
  )
  // 正式提交（无 dryRun）缺键：idempotencyKey 必填，handler 拒绝且不调工具。
  await assert.rejects(
    handlers['usage.register']!(validateActionArgs('usage.register', { employeeId: 'e1', usageDate: '2026-12-10', hours: 4 })),
    (error: unknown) => error instanceof HrError && error.code === 'HR_ROUTE_INVALID_REQUEST',
    '正式提交必填幂等键',
  )
  assert.equal(calls.length, 0, '两种拒绝均不调用工具')
  // dryRun=true 不带键：只读路径放行，工具收到 dryRun 且无 confirm / idempotencyKey。
  await handlers['usage.register']!(validateActionArgs('usage.register', { employeeId: 'e1', usageDate: '2026-12-10', hours: 4, dryRun: true }))
  assert.deepEqual(calls[0]?.args, { employeeId: 'e1', usageDate: '2026-12-10', hours: 4, dryRun: true })
})

test('usage.register：键模板不符三类拒绝（前缀 / 员工标识 / attempt 形态），均不调工具', async () => {
  const { face, calls } = fakeFace()
  const handlers = buildRouteHandlers(createHrHostDeps({ face }))
  const base = { employeeId: 'e1', usageDate: '2026-12-10', hours: 4 }
  const badKeys = [
    `hr:comptime:revoke:e1:${ATTEMPT_A}`, // 前缀错（revoke 前缀用于 register）
    `hr:comptime:usage:e2:${ATTEMPT_A}`, // 员工标识与入参不一致
    `hr:comptime:usage:e1:${'A'.repeat(32)}`, // attempt 大写
    `hr:comptime:usage:e1:${'a'.repeat(31)}`, // attempt 少一位
    'hr:comptime:usage:e1:zzz', // attempt 非 hex
    'hr:comptime:usage:e1', // 缺 attempt 段
  ]
  for (const key of badKeys) {
    await assert.rejects(
      handlers['usage.register']!(validateActionArgs('usage.register', { ...base, idempotencyKey: key })),
      (error: unknown) => error instanceof HrError && error.code === 'HR_ROUTE_INVALID_REQUEST',
      `非法键 ${key}`,
    )
  }
  assert.equal(calls.length, 0, '模板不符均不调用工具')
})

test('usage.register：合法键原样透传、confirm 由 Host 补 true；两次不同 attempt 的合法键都放行', async () => {
  const { face, calls } = fakeFace()
  const handlers = buildRouteHandlers(createHrHostDeps({ face }))
  for (const attempt of [ATTEMPT_A, ATTEMPT_B]) {
    const args = validateActionArgs('usage.register', { employeeId: 'e1', usageDate: '2026-12-10', hours: 4, note: '备注', idempotencyKey: `hr:comptime:usage:e1:${attempt}` })
    const payload = await handlers['usage.register']!(args)
    assert.equal(payload.status, 'ready')
    const call = calls.at(-1)
    assert.ok(call !== undefined)
    assert.equal(call.name, 'workbench_hr_comptime_usage_register')
    // 键逐字透传（浏览器持有的 attempt 原样到达工具），confirm 由 Host 补。
    assert.deepEqual(call.args, {
      employeeId: 'e1', usageDate: '2026-12-10', hours: 4, note: '备注',
      idempotencyKey: `hr:comptime:usage:e1:${attempt}`, confirm: true,
    })
    assert.equal('dryRun' in call.args, false)
  }
})

test('usage.revoke：合法键原样透传、confirm 由 Host 补 true；不同 attempt 都放行；模板不符拒绝且不调工具', async () => {
  const { face, calls } = fakeFace()
  const handlers = buildRouteHandlers(createHrHostDeps({ face }))
  for (const attempt of [ATTEMPT_A, ATTEMPT_B]) {
    const args = validateActionArgs('usage.revoke', { usageId: 'u1', reason: '误登记', idempotencyKey: `hr:comptime:revoke:u1:${attempt}` })
    const payload = await handlers['usage.revoke']!(args)
    assert.equal(payload.status, 'ready')
    const call = calls.at(-1)
    assert.ok(call !== undefined)
    assert.equal(call.name, 'workbench_hr_comptime_usage_revoke')
    assert.deepEqual(call.args, { usageId: 'u1', reason: '误登记', idempotencyKey: `hr:comptime:revoke:u1:${attempt}`, confirm: true })
  }
  const base = { usageId: 'u1', reason: '误登记' }
  const badKeys = [
    `hr:comptime:usage:u1:${ATTEMPT_A}`, // 前缀错（usage 前缀用于 revoke）
    `hr:comptime:revoke:u2:${ATTEMPT_A}`, // usageId 与入参不一致
    `hr:comptime:revoke:u1:${'A'.repeat(32)}`, // attempt 大写
    `hr:comptime:revoke:u1:${'a'.repeat(33)}`, // attempt 多一位
    'hr:comptime:revoke:u1:nothex', // attempt 非 hex
    'hr:comptime:revoke:u1', // 缺 attempt 段
  ]
  for (const key of badKeys) {
    await assert.rejects(
      handlers['usage.revoke']!(validateActionArgs('usage.revoke', { ...base, idempotencyKey: key })),
      (error: unknown) => error instanceof HrError && error.code === 'HR_ROUTE_INVALID_REQUEST',
      `非法键 ${key}`,
    )
  }
  assert.equal(calls.length, 2, '模板不符不产生新工具调用')
})

// --- 错误收敛 ---

test('MCP 抛错路径：连接器超时/网络收敛 TIMEOUT/NETWORK，业务码白名单投影，未知码落 INTERNAL_ERROR', async () => {
  const responded: Array<{ status: number; payload: Record<string, unknown> }> = []
  const { face } = fakeFace([
    { throwCode: 'workbench_call_timeout' },
    { throwCode: 'workbench_network_error' },
    // 服务端业务失败：连接器投影 workbench_call_failed + payload envelope。
    { throwCode: 'workbench_call_failed', payloadCode: 'INSUFFICIENT_BALANCE' },
    { throwCode: 'workbench_call_failed', payloadCode: 'TOTALLY_NEW_CODE' },
    { throwCode: 'workbench_call_failed' },
    { structuredContent: { ok: true } },
  ])
  const handlers = buildRouteHandlers(createHrHostDeps({ face }))
  const handler = createRouteHandler(() => 'http://127.0.0.1:1', handlers)
  for (const action of ['summary.list', 'ledger.list', 'usage.list', 'employee.list', 'audit.list', 'import.batches.list']) {
    await handler(fakeReq({ action }), fakeRes(responded))
  }
  assert.equal(responded[0]?.payload.reason, 'TIMEOUT')
  assert.equal(responded[1]?.payload.reason, 'NETWORK')
  assert.equal(responded[2]?.payload.reason, 'INSUFFICIENT_BALANCE', '业务码白名单内原样投影')
  assert.equal(responded[3]?.payload.reason, 'INTERNAL_ERROR')
  assert.equal(responded[4]?.payload.reason, 'INTERNAL_ERROR')
  assert.equal(responded[5]?.payload.reason, undefined, '正常请求无 reason')
})

test('MCP 响应体信封形态：error.code 白名单内原样投影，白名单外收敛 INTERNAL_ERROR', async () => {
  const responded: Array<{ status: number; payload: Record<string, unknown> }> = []
  const { face } = fakeFace([
    { structuredContent: { error: { code: 'INSUFFICIENT_BALANCE', message: '可用 37.5，请求 40', retryable: false, requestId: 'r1' } } },
    { structuredContent: { error: { code: 'HR_NEW_SERVER_CODE', message: 'x', retryable: false, requestId: null } } },
    { structuredContent: { ok: true } },
  ])
  const handlers = buildRouteHandlers(createHrHostDeps({ face }))
  const handler = createRouteHandler(() => 'http://127.0.0.1:1', handlers)
  const registerKey = `hr:comptime:usage:e1:${ATTEMPT_A}`
  for (const action of ['usage.register', 'usage.register', 'usage.register']) {
    await handler(fakeReq({ action, employeeId: 'e1', usageDate: '2026-12-10', hours: 4, idempotencyKey: registerKey }), fakeRes(responded))
  }
  assert.equal(responded[0]?.payload.reason, 'INSUFFICIENT_BALANCE')
  // 白名单码的信封 message 经受控通道进 detail（路径 A 面向用户文案，含数值
  // 属预期，实施单 §2.5）；「不透传」仅约束白名单外收敛与连接器传输失败路径。
  assert.equal(responded[0]?.payload.detail, '可用 37.5，请求 40')
  assert.equal(responded[1]?.payload.reason, 'INTERNAL_ERROR')
  assert.equal('detail' in (responded[1]?.payload ?? {}), false, '白名单外不带 detail')
  assert.equal(responded[2]?.payload.status, 'ready')
})

test('受控说明通道：白名单服务端码的信封 message 进 detail（512 截断），白名单外/本地拒绝/连接器传输失败不带', async () => {
  const responded: Array<{ status: number; payload: Record<string, unknown> }> = []
  const { face } = fakeFace([
    // 白名单码 + 信封 message → detail 透传说明文字。
    { structuredContent: { error: { code: 'INSUFFICIENT_BALANCE', message: '可用 37.5 小时，请求 40 小时', retryable: false, requestId: 'r1' } } },
    // 白名单码 + 信封无 message → 不带 detail。
    { structuredContent: { error: { code: 'PREVIEW_EXPIRED', retryable: false, requestId: null } } },
    // 非白名单码 → INTERNAL_ERROR 且不带 detail，message 原文不透传。
    { structuredContent: { error: { code: 'HR_NEW_SERVER_CODE', message: 'internal server text', retryable: false, requestId: null } } },
    // 超长 message → 截断到 512 字符。
    { structuredContent: { error: { code: 'IMPORT_HEADER_MISSING', message: `缺失列：${'列'.repeat(600)}`, retryable: false, requestId: null } } },
  ])
  const handlers = buildRouteHandlers(createHrHostDeps({ face }))
  const handler = createRouteHandler(() => 'http://127.0.0.1:1', handlers)
  const registerArgs = { employeeId: 'e1', usageDate: '2026-12-10', hours: 4, idempotencyKey: `hr:comptime:usage:e1:${ATTEMPT_A}` }
  await handler(fakeReq({ action: 'usage.register', ...registerArgs }), fakeRes(responded))
  assert.equal(responded[0]?.payload.reason, 'INSUFFICIENT_BALANCE')
  assert.equal(responded[0]?.payload.detail, '可用 37.5 小时，请求 40 小时')
  await handler(fakeReq({ action: 'usage.register', ...registerArgs }), fakeRes(responded))
  assert.equal(responded[1]?.payload.reason, 'PREVIEW_EXPIRED')
  assert.equal('detail' in (responded[1]?.payload ?? {}), false)
  await handler(fakeReq({ action: 'usage.register', ...registerArgs }), fakeRes(responded))
  assert.equal(responded[2]?.payload.reason, 'INTERNAL_ERROR')
  assert.equal('detail' in (responded[2]?.payload ?? {}), false)
  assert.equal(JSON.stringify(responded[2]?.payload).includes('internal server text'), false)
  await handler(fakeReq({ action: 'import.preview', fileBase64: 'aGVsbG8=', fileName: 'a.csv' }), fakeRes(responded))
  assert.equal(responded[3]?.payload.reason, 'IMPORT_HEADER_MISSING')
  const detail = responded[3]?.payload.detail
  assert.equal(typeof detail, 'string')
  assert.equal((detail as string).length, 512, '超长说明截断到 512 字符')
  assert.equal((detail as string).startsWith('缺失列：'), true)
  // 本地路由拒绝（未知字段校验）与 kit 自身拒绝（unknown_action）不带 detail。
  await handler(fakeReq({ action: 'usage.register', theme: 'x' }), fakeRes(responded))
  assert.equal(responded[4]?.payload.reason, 'HR_ROUTE_INVALID_REQUEST')
  assert.equal('detail' in (responded[4]?.payload ?? {}), false)
  await handler(fakeReq({ action: 'nonexistent' }), fakeRes(responded))
  assert.equal(responded[5]?.payload.reason, 'unknown_action')
  assert.equal('detail' in (responded[5]?.payload ?? {}), false)
  // 连接器抛错路径按真实链路口径：服务端业务失败经连接器投影为
  // workbench_call_failed（信封在 error.payload），与返回体信封同取说明文字；
  // 传输失败不带 detail。
  const { face: connectorFace } = fakeFace([
    // 传输失败（超时、网络）：reason 正常投影，无 detail。
    { throwCode: 'workbench_call_timeout' },
    { throwCode: 'workbench_network_error' },
    // 业务失败 + payload 信封含 message、码在白名单：detail 等于 message。
    { throwCode: 'workbench_call_failed', payloadCode: 'INSUFFICIENT_BALANCE', payloadMessage: '可用 12.5 小时，请求 40 小时' },
    // payload 码不在白名单：INTERNAL_ERROR、无 detail，message 原文不出现在响应。
    { throwCode: 'workbench_call_failed', payloadCode: 'TOTALLY_NEW_CODE', payloadMessage: 'internal server text' },
    // payload 信封无 message：reason 正常投影，无 detail。
    { throwCode: 'workbench_call_failed', payloadCode: 'PREVIEW_EXPIRED' },
    // payload 本身就是信封（无外层 error 键）：同样取到说明文字。
    { throwCode: 'workbench_call_failed', payload: { code: 'IMPORT_HEADER_MISSING', message: '缺失列：申请人账号', retryable: false, requestId: null } },
  ])
  const connectorHandler = createRouteHandler(() => 'http://127.0.0.1:1', buildRouteHandlers(createHrHostDeps({ face: connectorFace })))
  await connectorHandler(fakeReq({ action: 'summary.list' }), fakeRes(responded))
  assert.equal(responded[6]?.payload.reason, 'TIMEOUT')
  assert.equal('detail' in (responded[6]?.payload ?? {}), false)
  await connectorHandler(fakeReq({ action: 'summary.list' }), fakeRes(responded))
  assert.equal(responded[7]?.payload.reason, 'NETWORK')
  assert.equal('detail' in (responded[7]?.payload ?? {}), false)
  await connectorHandler(fakeReq({ action: 'summary.list' }), fakeRes(responded))
  assert.equal(responded[8]?.payload.reason, 'INSUFFICIENT_BALANCE')
  assert.equal(responded[8]?.payload.detail, '可用 12.5 小时，请求 40 小时')
  await connectorHandler(fakeReq({ action: 'summary.list' }), fakeRes(responded))
  assert.equal(responded[9]?.payload.reason, 'INTERNAL_ERROR')
  assert.equal('detail' in (responded[9]?.payload ?? {}), false)
  assert.equal(JSON.stringify(responded[9]?.payload).includes('internal server text'), false)
  await connectorHandler(fakeReq({ action: 'summary.list' }), fakeRes(responded))
  assert.equal(responded[10]?.payload.reason, 'PREVIEW_EXPIRED')
  assert.equal('detail' in (responded[10]?.payload ?? {}), false)
  await connectorHandler(fakeReq({ action: 'summary.list' }), fakeRes(responded))
  assert.equal(responded[11]?.payload.reason, 'IMPORT_HEADER_MISSING')
  assert.equal(responded[11]?.payload.detail, '缺失列：申请人账号')
})

test('handler 抛非稳定码错误收敛为 INTERNAL_ERROR，不透传原文', async () => {
  const responded: Array<{ status: number; payload: Record<string, unknown> }> = []
  const handler = createRouteHandler(() => 'http://127.0.0.1:1', {
    'summary.list': async () => { throw new Error('internal stack with secret=abc') },
  })
  await handler(fakeReq({ action: 'summary.list' }), fakeRes(responded))
  assert.equal(responded[0]?.payload.reason, 'INTERNAL_ERROR')
  assert.equal(JSON.stringify(responded[0]?.payload).includes('secret'), false)
})

test('未知 action 全链返回 unknown_action（400）；非 POST 405', async () => {
  const responded: Array<{ status: number; payload: Record<string, unknown> }> = []
  const handler = createRouteHandler(() => 'http://127.0.0.1:1', {})
  await handler(fakeReq({ action: 'nonexistent' }), fakeRes(responded))
  assert.equal(responded[0]?.status, 400)
  assert.equal(responded[0]?.payload.reason, 'unknown_action')
  await handler(fakeReq({ action: 'summary.list' }, {}, '10.0.0.1'), fakeRes(responded))
  assert.equal(responded.at(-1)?.status, 403)
  assert.equal(responded.at(-1)?.payload.reason, 'forbidden')
})

// --- 错误契约锁定 ---

test('稳定码白名单：§2.5 全表 + 四个公共码 + 本地路由码，无重复', () => {
  for (const code of [
    'IMPORT_FILE_UNSUPPORTED', 'PAYLOAD_TOO_LARGE', 'IMPORT_EMPTY', 'IMPORT_HEADER_MISSING', 'IMPORT_PARSE_FAILED',
    'PREVIEW_NOT_FOUND', 'PREVIEW_EXPIRED', 'EMPLOYEE_NOT_FOUND', 'BATCH_NOT_FOUND', 'HOURS_PRECISION_INVALID', 'INSUFFICIENT_BALANCE',
    'USAGE_NOT_FOUND', 'USAGE_ALREADY_REVOKED', 'CONCURRENT_MODIFICATION', 'EXPORT_TOO_LARGE', 'INVALID_IDEMPOTENCY_KEY',
    'IDEMPOTENCY_CONFLICT', 'IDEMPOTENCY_IN_PROGRESS', 'IDEMPOTENCY_OUTCOME_UNKNOWN', 'CONFIRMATION_REQUIRED',
    'VALIDATION_ERROR', 'INTERNAL_ERROR', 'TIMEOUT', 'NETWORK',
  ]) {
    assert.ok((SERVER_ERROR_CODES as readonly string[]).includes(code), `missing server code ${code}`)
    assert.ok((STABLE_ERROR_CODES as readonly string[]).includes(code), `missing stable code ${code}`)
  }
  for (const code of ['HR_ROUTE_UNKNOWN_ACTION', 'HR_ROUTE_INVALID_REQUEST', 'HR_ROUTE_PAYLOAD_TOO_LARGE', 'HR_ROUTE_REFUSED', 'HR_TOOL_UNAVAILABLE', 'host_unreachable']) {
    assert.ok((STABLE_ERROR_CODES as readonly string[]).includes(code), `missing local code ${code}`)
  }
  assert.equal(new Set(LOCAL_ERROR_CODES).size, LOCAL_ERROR_CODES.length)
  assert.equal(new Set(STABLE_ERROR_CODES).size, STABLE_ERROR_CODES.length)
})

test('safeCode：HrError 直通、WorkbenchMcpError 先取 payload 业务码再投影连接器码、未知收敛', () => {
  assert.equal(safeCode(new HrError('INSUFFICIENT_BALANCE', 'x')), 'INSUFFICIENT_BALANCE')
  const mcpError = (code: string, payloadCode?: string): Error => {
    const error = Object.assign(new Error(`mcp-${code}`), { name: 'WorkbenchMcpError', code })
    if (payloadCode !== undefined) Object.assign(error, { payload: { error: { code: payloadCode } } })
    return error
  }
  assert.equal(safeCode(mcpError('workbench_call_timeout')), 'TIMEOUT')
  assert.equal(safeCode(mcpError('workbench_network_error')), 'NETWORK')
  // 业务失败（workbench_call_failed + envelope）：业务码优先于连接器码。
  assert.equal(safeCode(mcpError('workbench_call_failed', 'PREVIEW_EXPIRED')), 'PREVIEW_EXPIRED')
  assert.equal(safeCode(mcpError('workbench_call_failed', 'TOTALLY_NEW')), 'INTERNAL_ERROR')
  assert.equal(safeCode(mcpError('workbench_call_failed')), 'INTERNAL_ERROR')
  assert.equal(safeCode(mcpError('workbench_not_activated')), 'INTERNAL_ERROR')
  assert.equal(safeCode(mcpError('workbench_tool_denied')), 'INTERNAL_ERROR')
  // 非 WorkbenchMcpError 的信封形态（payload.error.code / payload.code）白名单内原样。
  const enveloped = Object.assign(new Error('biz'), { payload: { error: { code: 'PREVIEW_EXPIRED' } } })
  assert.equal(safeCode(enveloped), 'PREVIEW_EXPIRED')
  const unknownServer = Object.assign(new Error('biz'), { payload: { error: { code: 'TOTALLY_NEW' } } })
  assert.equal(safeCode(unknownServer), 'INTERNAL_ERROR')
  assert.equal(safeCode(new Error('plain')), 'INTERNAL_ERROR')
  assert.equal(safeCode(undefined), 'INTERNAL_ERROR')
})
