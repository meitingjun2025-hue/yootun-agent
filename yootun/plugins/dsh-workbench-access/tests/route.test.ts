/**
 * Access route contract: same-origin rejection, single-action validation, the
 * 64 KiB body cap, Workbench caller identity, and connector error projection;
 * the Host-side strict creative-employee resolver (1215 创作台实施单 §2.6/§3.4).
 * 运行：`node --test tests/route.test.ts`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { RouteRequest, RouteResponse } from '@yootun/dsh-workbench-host-kit'
import { ACTION, CreativeResolveError, ROUTE_PATH, TOOL, createAccessRouteHandler, resolveCreativeEmployee, type AccessFace } from '../src/route.ts'
import { CREATIVE_WORKBENCH_ID, WORKBENCH_IDS, type AccessResolution } from '../src/types.ts'
import { createAccessService } from '../src/client/service.ts'

const ORIGIN = 'http://127.0.0.1:1'

type FaceStep = {
  resolution?: unknown
  throwCode?: string
}

/** 应答型假 Workbench face：记录 caller / domain / tool / args（及 signal），按脚本应答或抛稳定码。 */
function fakeFace(steps: FaceStep[] = []): { face: AccessFace; calls: Array<{ caller: string; domain: string; name: string; args: unknown; signal?: AbortSignal }> } {
  const calls: Array<{ caller: string; domain: string; name: string; args: unknown; signal?: AbortSignal }> = []
  const face = {
    async callTool(caller, domain, name, args, signal) {
      calls.push(signal === undefined ? { caller, domain, name, args } : { caller, domain, name, args, signal })
      const step = steps.shift()
      if (step?.throwCode !== undefined) {
        const error = new Error(`fake ${step.throwCode}`)
        error.name = 'WorkbenchMcpError'
        const coded = error as Error & { code?: string }
        coded.code = step.throwCode
        throw error
      }
      return { structuredContent: step?.resolution ?? {}, content: null }
    },
  } satisfies AccessFace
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
function fakeReq(body: unknown, headers: Record<string, unknown> = {}, remote = '127.0.0.1', method = 'POST'): RouteRequest {
  return {
    method,
    socket: { remoteAddress: remote },
    headers: { origin: ORIGIN, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json', ...headers },
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))
    },
  }
}

/** Read the `data` field from the only recorded response. */
function dataOf(responded: Array<{ payload: Record<string, unknown> }>): unknown {
  const response = responded[0]
  assert.ok(response !== undefined, '路由应恰好写一次响应')
  return (response.payload as { data?: unknown }).data
}

test('WORKBENCH_IDS 与 tools 契约顺序一致（creative 末位追加）', () => {
  assert.deepEqual(WORKBENCH_IDS, ['wx', 'xhs', 'douyin', 'hr', 'sysmgmt', 'creative'])
  assert.equal(CREATIVE_WORKBENCH_ID, 'creative')
})

test('非 POST 拒绝为 405', async () => {
  const responded: Array<{ status: number; payload: Record<string, unknown> }> = []
  const { face } = fakeFace()
  await createAccessRouteHandler(() => ORIGIN, face)(fakeReq({}, {}, '127.0.0.1', 'GET'), fakeRes(responded))
  assert.deepEqual(responded, [{ status: 405, payload: { status: 'error', reason: 'method_not_allowed' } }])
})

test('非 loopback 与显式跨站均拒绝为 403', async () => {
  const responded: Array<{ status: number; payload: Record<string, unknown> }> = []
  const fake = fakeFace()
  const handler = createAccessRouteHandler(() => ORIGIN, fake.face)
  await handler(fakeReq({ action: ACTION }, {}, '10.0.0.2'), fakeRes(responded))
  await handler(fakeReq({ action: ACTION }, { 'sec-fetch-site': 'cross-site' }), fakeRes(responded))
  assert.deepEqual(responded.map((response) => response.status), [403, 403])
  assert.deepEqual(responded.map((response) => response.payload), [
    { status: 'error', reason: 'forbidden' },
    { status: 'error', reason: 'forbidden' },
  ])
  assert.equal(fake.calls.length, 0)
})

test('非 resolve action 拒绝为 400', async () => {
  const responded: Array<{ status: number; payload: Record<string, unknown> }> = []
  const fake = fakeFace()
  await createAccessRouteHandler(() => ORIGIN, fake.face)(fakeReq({ action: 'other' }), fakeRes(responded))
  assert.deepEqual(responded, [{ status: 400, payload: { status: 'error', reason: 'unknown_action' } }])
  assert.equal(fake.calls.length, 0)
})

test('unrestricted / restricted / restricted 空集均透传并恒 200', async () => {
  // 路由透传兼容投影，并附创作台严格授权投影（original 无 creative：均为 denied）。
  const cases: ReadonlyArray<{ resolution: unknown; creative: unknown }> = [
    {
      resolution: { mode: 'unrestricted', workbenches: null, reason: 'bootstrap', employee: null, role: null },
      creative: { kind: 'denied' },
    },
    {
      resolution: { mode: 'restricted', workbenches: ['hr', 'sysmgmt'], reason: 'assigned', employee: { employeeId: 'e1', account: 'zhou', displayName: '周明' }, role: { code: 'admin', name: '系统管理员' } },
      creative: { kind: 'denied' },
    },
    {
      resolution: { mode: 'restricted', workbenches: [], reason: 'none', employee: null, role: null },
      creative: { kind: 'denied' },
    },
  ]
  for (const entry of cases) {
    const responded: Array<{ status: number; payload: Record<string, unknown> }> = []
    const fake = fakeFace([{ resolution: entry.resolution }])
    await createAccessRouteHandler(() => ORIGIN, fake.face)(fakeReq({ action: ACTION }), fakeRes(responded))
    assert.deepEqual(dataOf(responded), { ...(entry.resolution as Record<string, unknown>), creative: entry.creative })
    assert.deepEqual(fake.calls, [{ caller: 'workbench-access', domain: 'hr', name: TOOL, args: {} }])
  }
})

test('未广播 / 未激活 / 拒绝投影 unrestricted，其他错误与非对象载荷投影 unavailable', async () => {
  const expected: Array<{ data: unknown; reason: string }> = [
    { data: { mode: 'unrestricted', workbenches: null, reason: 'workbench_tool_unavailable' }, reason: 'workbench_tool_unavailable' },
    { data: { mode: 'unrestricted', workbenches: null, reason: 'workbench_not_activated' }, reason: 'workbench_not_activated' },
    { data: { mode: 'unrestricted', workbenches: null, reason: 'workbench_tool_denied' }, reason: 'workbench_tool_denied' },
    { data: { mode: 'unavailable', workbenches: null, reason: 'REQUEST_TIMEOUT' }, reason: 'REQUEST_TIMEOUT' },
    { data: { mode: 'unavailable', workbenches: null, reason: 'bad_payload' }, reason: 'bad_payload' },
  ]
  const steps: readonly FaceStep[] = [
    { throwCode: 'workbench_tool_unavailable' },
    { throwCode: 'workbench_not_activated' },
    { throwCode: 'workbench_tool_denied' },
    { throwCode: 'REQUEST_TIMEOUT' },
    { resolution: null },
  ]
  for (const [index, step] of steps.entries()) {
    const responded: Array<{ status: number; payload: Record<string, unknown> }> = []
    const fake = fakeFace([step])
    await createAccessRouteHandler(() => ORIGIN, fake.face)(fakeReq({ action: ACTION }), fakeRes(responded))
    assert.deepEqual(dataOf(responded), expected[index]?.data, `case ${String(index)}`)
  }
})

test('体超过 64KiB 拒绝为 400', async () => {
  const responded: Array<{ status: number; payload: Record<string, unknown> }> = []
  const fake = fakeFace()
  const body = JSON.stringify({ action: ACTION, padding: 'x'.repeat(64 * 1024) })
  await createAccessRouteHandler(() => ORIGIN, fake.face)(fakeReq(body), fakeRes(responded))
  assert.deepEqual(responded, [{ status: 400, payload: { status: 'error', reason: 'bad_request' } }])
  assert.equal(fake.calls.length, 0)
})

test('路由路径与 action 契约冻结', () => {
  assert.equal(ROUTE_PATH, '/api/desktop/yootun/workbench-access')
  assert.equal(ACTION, 'resolve')
  assert.equal(TOOL, 'workbench_hr_access_my_workbenches')
})

// --- Host 侧严格解析：resolveCreativeEmployee（1215 创作台实施单 §3.4.4） ---

const EMPLOYEE = { employeeId: 'e1', account: 'a1', displayName: '员工一' }

/** 服务端 `ok` 形态：restricted 集合 + 可信员工。 */
function okPayload(workbenches: string[], employee: unknown = EMPLOYEE): unknown {
  return { mode: 'restricted', workbenches, reason: 'ok', employee, role: { code: 'artist', name: '创作者' } }
}

test('resolveCreativeEmployee：明确授权返回员工，caller 与工具契约锁定', async () => {
  const fake = fakeFace([{ resolution: okPayload(['hr', 'creative']) }])
  const employee = await resolveCreativeEmployee(fake.face)
  assert.deepEqual(employee, { employeeId: 'e1' })
  assert.deepEqual(fake.calls, [{ caller: 'workbench-access', domain: 'hr', name: TOOL, args: {} }])
})

test('resolveCreativeEmployee：signal 透传给连接器调用', async () => {
  const controller = new AbortController()
  const fake = fakeFace([{ resolution: okPayload(['creative']) }])
  await resolveCreativeEmployee(fake.face, controller.signal)
  assert.equal(fake.calls[0]?.signal, controller.signal)
})

test('resolveCreativeEmployee：明确无权一律 null（无 creative、无员工、provisioning、无身份、无角色）', async () => {
  const cases: ReadonlyArray<{ label: string; payload: unknown }> = [
    { label: '有员工但角色无 creative', payload: okPayload(['hr', 'sysmgmt']) },
    { label: '角色集合为空', payload: okPayload([]) },
    { label: '旧服务无 employee 投影', payload: okPayload(['creative'], null) },
    { label: '无 employee 字段', payload: { mode: 'restricted', workbenches: ['creative'], reason: 'ok' } },
    { label: 'provisioning 兼容开放', payload: { mode: 'unrestricted', workbenches: null, reason: 'provisioning' } },
    { label: '无身份', payload: { mode: 'restricted', workbenches: [], reason: 'no_identity' } },
    { label: 'key 未命中', payload: { mode: 'restricted', workbenches: [], reason: 'key_not_found' } },
    { label: '员工无角色', payload: { mode: 'restricted', workbenches: [], reason: 'no_role', employee: EMPLOYEE } },
  ]
  for (const entry of cases) {
    const fake = fakeFace([{ resolution: entry.payload }])
    assert.equal(await resolveCreativeEmployee(fake.face), null, entry.label)
  }
})

test('resolveCreativeEmployee：不可判定拒绝——连接器错误原样传播，坏载荷稳定协议错误且不带服务端值', async () => {
  // 连接器投影错误（稳定码）原样传播；调用方按不可判定处理。
  const transport = fakeFace([{ throwCode: 'workbench_network_error' }])
  await assert.rejects(
    () => resolveCreativeEmployee(transport.face),
    (error: unknown) => (error as { code?: unknown }).code === 'workbench_network_error',
  )
  // 坏载荷：稳定协议错误，message 为固定诊断，不含服务端字段值。
  const badPayloads: ReadonlyArray<{ label: string; payload: unknown }> = [
    { label: 'null 载荷', payload: null },
    { label: '字符串载荷', payload: 'provisioning' },
    { label: '空对象', payload: {} },
    { label: '未知 mode', payload: { mode: 'open', workbenches: ['creative'], reason: 'ok', employee: EMPLOYEE } },
    { label: 'employeeId 非字符串', payload: okPayload(['creative'], { employeeId: 42, account: 'a1', displayName: '员工一' }) },
    { label: 'employeeId 为空串', payload: okPayload(['creative'], { employeeId: '', account: 'a1', displayName: '员工一' }) },
    { label: 'employee 形状畸形', payload: okPayload(['creative'], 'e1') },
    { label: 'workbenches 非数组', payload: { mode: 'restricted', workbenches: 'creative', reason: 'ok', employee: EMPLOYEE } },
  ]
  for (const entry of badPayloads) {
    const fake = fakeFace([{ resolution: entry.payload }])
    await assert.rejects(
      () => resolveCreativeEmployee(fake.face),
      (error: unknown) => error instanceof CreativeResolveError
        && error.code === 'workbench_protocol_error'
        && !error.message.includes('42'),
      entry.label,
    )
  }
})

test('resolveCreativeEmployee：restricted 含 creative 的兼容投影不受影响（路由仍透传）', async () => {
  const responded: Array<{ status: number; payload: Record<string, unknown> }> = []
  const resolution = { mode: 'restricted', workbenches: ['hr', 'creative'], reason: 'ok', employee: EMPLOYEE, role: { code: 'artist', name: '创作者' } }
  const fake = fakeFace([{ resolution }])
  await createAccessRouteHandler(() => ORIGIN, fake.face)(fakeReq({ action: ACTION }), fakeRes(responded))
  // 兼容投影逐字段透传不变，仅新增创作台严格授权投影。
  assert.deepEqual(dataOf(responded), { ...resolution, creative: { kind: 'granted', employeeId: EMPLOYEE.employeeId } })
})

// --- 创作台两端同口径判定：原始载荷穿真实路由后接可见性服务 ---

/** 原始服务端载荷经真实路由（createAccessRouteHandler）后的 client 可见性服务输入。 */
async function resolveThroughRoute(payload: unknown): Promise<AccessResolution> {
  const responded: Array<{ status: number; payload: Record<string, unknown> }> = []
  const fake = fakeFace([{ resolution: payload }])
  await createAccessRouteHandler(() => ORIGIN, fake.face)(fakeReq({ action: ACTION }), fakeRes(responded))
  return dataOf(responded) as AccessResolution
}

/** 创作台员工读面的严格可读性：非空且非纯空白，不自行 trim 改写身份值。 */
function assertEmployeeReadable(employeeId: string): void {
  assert.notEqual(employeeId.trim(), '', '员工 id 非纯空白')
}

test('创作台两端只接收明确 restricted+ok+有效员工+合法集合（原始载荷穿真实路由）', async () => {
  const employee = { employeeId: 'alpha', account: 'A', displayName: '甲' }
  const baseline = { mode: 'restricted', workbenches: ['creative'], employee, reason: 'ok' }
  const cases: ReadonlyArray<{
    label: string
    payload: Record<string, unknown>
    /** Host 端 resolveCreativeEmployee 的预期：员工投影、明确无权（null）或不可判定（reject）。 */
    host: { employeeId: string } | null | 'undecidable'
    /** client 端 whileAllowed('creative') 的首次同步注册次数预期。 */
    client: boolean
  }> = [
    { label: '基线：restricted+ok+甲+creative', payload: baseline, host: { employeeId: 'alpha' }, client: true },
    { label: 'reason 改 no_role', payload: { ...baseline, reason: 'no_role' }, host: null, client: false },
    { label: '缺 reason', payload: { mode: 'restricted', workbenches: ['creative'], employee }, host: null, client: false },
    { label: 'employee 为空对象', payload: { ...baseline, employee: {} }, host: 'undecidable', client: false },
    { label: 'employeeId 空串', payload: { ...baseline, employee: { employeeId: '', account: 'A', displayName: '甲' } }, host: 'undecidable', client: false },
    { label: 'employeeId 纯空白（不自行 trim 合并身份）', payload: { ...baseline, employee: { employeeId: '  ', account: 'A', displayName: '甲' } }, host: 'undecidable', client: false },
    { label: '集合混入 null（不可先过滤再洗白为合法 creative）', payload: { ...baseline, workbenches: ['creative', null] }, host: 'undecidable', client: false },
    { label: '集合混入未知 id', payload: { ...baseline, workbenches: ['creative', 'foo'] }, host: 'undecidable', client: false },
  ]
  for (const entry of cases) {
    // Host 端：同一原始载荷交给 resolveCreativeEmployee。
    const host = fakeFace([{ resolution: entry.payload }])
    if (entry.host === 'undecidable') {
      await assert.rejects(
        () => resolveCreativeEmployee(host.face),
        (error: unknown) => error instanceof CreativeResolveError,
        `Host 端不可判定：${entry.label}`,
      )
    } else {
      const resolved = await resolveCreativeEmployee(host.face)
      assert.deepEqual(resolved, entry.host, `Host 端：${entry.label}`)
      if (resolved !== null) assertEmployeeReadable(resolved.employeeId)
    }
    // client 端：路由输出接真实可见性服务，注册寿命按同一判定收口。
    const service = createAccessService(async () => await resolveThroughRoute(entry.payload), () => undefined)
    const registrations: number[] = []
    const stop = service.whileAllowed('creative', () => { registrations.push(1); return () => undefined })
    await service.refresh()
    assert.equal(registrations.length, entry.client ? 1 : 0, `client 端注册：${entry.label}`)
    stop()
    service.dispose()
  }
})

test('旧面板兼容投影、未知项过滤与开放行为保持；畸形与不可用只影响 creative 判定', async () => {
  const employee = { employeeId: 'alpha', account: 'A', displayName: '甲' }
  // 未知项过滤保持：透传给旧面板的集合不含未知项；集合含未知项时 creative 不可判定。
  const mixed = await resolveThroughRoute({ mode: 'restricted', workbenches: ['wx', 'hr', 'foo'], employee, reason: 'ok' })
  assert.deepEqual(mixed.workbenches, ['wx', 'hr'], '未知项过滤保持')
  assert.equal(mixed.creative?.kind, 'undecidable')
  const mixedService = createAccessService(async () => mixed, () => undefined)
  await mixedService.refresh()
  assert.equal(mixedService.isAllowed('hr'), true, '旧面板 restricted 集合判定不变')
  assert.equal(mixedService.isAllowed('wx'), true)
  assert.equal(mixedService.isAllowed('creative'), false, '含未知项的集合不授予 creative')
  mixedService.dispose()

  // 兼容开放（provisioning）：旧五项开放保持，creative 不授予。
  const provisioning = await resolveThroughRoute({ mode: 'unrestricted', workbenches: null, reason: 'provisioning', employee: null, role: null })
  assert.equal(provisioning.creative?.kind, 'denied')
  const provisioningService = createAccessService(async () => provisioning, () => undefined)
  const registrations: number[] = []
  const stop = provisioningService.whileAllowed('creative', () => { registrations.push(1); return () => undefined })
  await provisioningService.refresh()
  assert.equal(provisioningService.isAllowed('hr'), true, '兼容开放不改变旧面板')
  assert.equal(registrations.length, 0, '兼容开放不授予 creative')
  stop()
  provisioningService.dispose()

  // 权限查询失败（unavailable 投影）：client 沿用快照口径，creative 不授予。
  const unavailable = await resolveThroughRoute({ mode: 'restricted', workbenches: ['creative'], reason: 'ok', employee })
  assert.equal(unavailable.creative?.kind, 'granted')
  let fail = false
  const unavailableService = createAccessService(async () => {
    return fail ? { mode: 'unavailable', workbenches: null, reason: 'transport_error' } : unavailable
  }, () => undefined)
  const unavailableRegistrations: number[] = []
  const stopUnavailable = unavailableService.whileAllowed('creative', () => { unavailableRegistrations.push(1); return () => { unavailableRegistrations.push(-1) } })
  await unavailableService.refresh()
  assert.equal(unavailableRegistrations.length, 1, '明确授权时注册')
  fail = true
  await unavailableService.refresh()
  assert.deepEqual(unavailableRegistrations, [1, -1], 'unavailable 撤销 creative 注册（不沿用集合授权）')
  stopUnavailable()
  unavailableService.dispose()
})
