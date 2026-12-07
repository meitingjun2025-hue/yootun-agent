/**
 * Access route contract: same-origin rejection, single-action validation, the
 * 64 KiB body cap, Workbench caller identity, and connector error projection.
 * 运行：`node --test tests/route.test.ts`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { RouteRequest, RouteResponse } from '@yootun/dsh-workbench-host-kit'
import { ACTION, ROUTE_PATH, TOOL, createAccessRouteHandler, type AccessFace } from '../src/route.ts'
import { WORKBENCH_IDS } from '../src/types.ts'

const ORIGIN = 'http://127.0.0.1:1'

type FaceStep = {
  resolution?: unknown
  throwCode?: string
}

/** 应答型假 Workbench face：记录 caller / domain / tool / args，按脚本应答或抛稳定码。 */
function fakeFace(steps: FaceStep[] = []): { face: AccessFace; calls: Array<{ caller: string; domain: string; name: string; args: unknown }> } {
  const calls: Array<{ caller: string; domain: string; name: string; args: unknown }> = []
  const face = {
    async callTool(caller, domain, name, args) {
      calls.push({ caller, domain, name, args })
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

test('WORKBENCH_IDS 与 tools 契约顺序一致', () => {
  assert.deepEqual(WORKBENCH_IDS, ['wx', 'xhs', 'douyin', 'hr', 'sysmgmt'])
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
  const cases: readonly unknown[] = [
    { mode: 'unrestricted', workbenches: null, reason: 'bootstrap', employee: null, role: null },
    { mode: 'restricted', workbenches: ['hr', 'sysmgmt'], reason: 'assigned', employee: { employeeId: 'e1', account: 'zhou', displayName: '周明' }, role: { code: 'admin', name: '系统管理员' } },
    { mode: 'restricted', workbenches: [], reason: 'none', employee: null, role: null },
  ]
  for (const resolution of cases) {
    const responded: Array<{ status: number; payload: Record<string, unknown> }> = []
    const fake = fakeFace([{ resolution }])
    await createAccessRouteHandler(() => ORIGIN, fake.face)(fakeReq({ action: ACTION }), fakeRes(responded))
    assert.deepEqual(dataOf(responded), resolution)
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
