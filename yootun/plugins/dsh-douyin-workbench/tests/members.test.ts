/**
 * 账号成员 Host 半测试（node --test）：employee.list 的调用参数与目录白名单
 * 投影、readMembersPayload / readEmployeeOptions 的合法与畸形矩阵、
 * account.member.set 的全量透传与别名解析、overview.get 的 memberEmployeeId
 * 透传、经 createRouteHandler 真实形态驱动的契约测试与错误响应码。不 mock
 * client api 层，不访问任何生产 endpoint。
 * 运行：`node --test tests/members.test.ts`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { WorkbenchMcpError } from '@yootun/dsh-workbench-mcp'
import { createRouteHandler, type RouteRequest, type RouteResponse } from '../src/route.ts'
import { buildRouteHandlers, createDouyinHostDeps } from '../src/index.ts'
import { safeCode } from '../src/errors.ts'
import { MEMBER_DEPARTMENT, readEmployeeOptions, readMembersPayload } from '../src/members.ts'
import { createFakeWorkbench, tempRoot, testDeps, type FakeWorkbenchCall } from './fakes.ts'
import { routeAction } from './route-actions.ts'

const ORIGIN = 'http://127.0.0.1:41111'
const HEX32 = '0f8f1c9e1a2b4c3d8e4f5a6b7c8d9e0f'

/** 结构化假请求体（与 route.test.ts 同款形态；默认带同源标记）。 */
function fakeReq(body: unknown): RouteRequest {
  return {
    method: 'POST',
    socket: { remoteAddress: '127.0.0.1' },
    headers: { 'content-type': 'application/json', origin: ORIGIN, 'sec-fetch-site': 'same-origin' },
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(JSON.stringify(body))
    },
  }
}

/** 结构化假响应（收集 JSON 载荷）。 */
function fakeRes(responded: Array<Record<string, unknown>>): RouteResponse {
  return {
    statusCode: 0,
    setHeader() { /* 头部断言由 route.test.ts 覆盖 */ },
    end(payload: string) {
      responded.push(JSON.parse(payload) as Record<string, unknown>)
    },
  }
}

/** 组装本文件共用的 deps（脚本化应答）。 */
async function memberDeps(script: { outcomes?: Array<{ structuredContent?: unknown; throwCode?: string }> } = {}): Promise<{
  handlers: ReturnType<typeof buildRouteHandlers>
  calls: FakeWorkbenchCall[]
  root: string
  cleanup: () => Promise<void>
}> {
  const { root, cleanup } = await tempRoot()
  const fake = createFakeWorkbench(script)
  const deps = createDouyinHostDeps({ root, workbenchFace: fake.face, logger: { warn: () => undefined } })
  return { handlers: buildRouteHandlers(deps), calls: fake.calls, root, cleanup }
}

test('MEMBER_DEPARTMENT 常量值冻结：新媒体部（1214 实施单 §6.4）', () => {
  assert.equal(MEMBER_DEPARTMENT, '新媒体部')
})

test('employee.list 恰以固定部门调用；响应只含四个键，角色/掩码/余额不进入响应', async () => {
  const { handlers, calls, cleanup } = await memberDeps({ outcomes: [{ structuredContent: { items: [
    { employeeId: 'e-dir-a', account: 'director.a', displayName: '导演甲', realName: '真名甲', department: '新媒体部', departmentPath: '/公司/新媒体部', roleId: 'member', llmKeyMasked: 'sk-***', availableHours: 8 },
    { employeeId: 'e-ops-a', account: 'ops.a', displayName: '运营甲', department: '新媒体部' },
  ] } }] })
  try {
    const payload = await routeAction(handlers, 'employee.list')({})
    assert.equal(payload.status, 'ready')
    assert.deepEqual(calls, [{ caller: 'douyin-workbench', domain: 'hr', name: 'workbench_hr_employee_list', args: { department: MEMBER_DEPARTMENT } }])
    const employees = payload.employees as Array<Record<string, unknown>>
    assert.deepEqual(employees, [
      { employeeId: 'e-dir-a', displayName: '导演甲', account: 'director.a', department: '新媒体部' },
      { employeeId: 'e-ops-a', displayName: '运营甲', account: 'ops.a', department: '新媒体部' },
    ])
    // 白名单四键之外一律不进入响应（契约测试 §6.13-8）。
    const serialized = JSON.stringify(payload)
    for (const banned of ['roleId', 'llmKeyMasked', 'availableHours', 'realName', 'departmentPath']) {
      assert.ok(serialized.indexOf(banned) === -1, `${banned} 不得进入响应`)
    }
  } finally {
    await cleanup()
  }
})

test('readMembersPayload 合法矩阵：全键结构通过，directors 空数组、单值 null、花名 null 均合法', () => {
  const full = { version: 3, directors: [{ employeeId: 'e-1', displayName: '导演甲' }, { employeeId: 'e-2', displayName: null }], operator: { employeeId: 'e-3', displayName: '运营甲' }, shooter: null, editor: null }
  assert.deepEqual(readMembersPayload(full), full)
  assert.deepEqual(readMembersPayload({ version: 0, directors: [], operator: null, shooter: null, editor: null }), { version: 0, directors: [], operator: null, shooter: null, editor: null })
  // directors 投影返回副本：修改返回值不影响深比较语义（新数组）。
  const projected = readMembersPayload(full)
  assert.notEqual(projected?.directors, (full as { directors: unknown[] }).directors)
})

test('readMembersPayload 畸形矩阵：非对象/缺键/类型错/version 负数与非安全整数/directors 非数组或项畸形/单值字符串或缺键 → null', () => {
  const valid = { version: 1, directors: [], operator: null, shooter: null, editor: null }
  // 非对象。
  for (const bad of [undefined, null, 'members', 42, []]) {
    assert.equal(readMembersPayload(bad), null, String(bad))
  }
  // version：缺键、类型错、负数、非安全整数。
  assert.equal(readMembersPayload({ directors: [], operator: null, shooter: null, editor: null }), null, 'version 缺键')
  assert.equal(readMembersPayload({ version: '1', directors: [], operator: null, shooter: null, editor: null }), null, 'version 字符串')
  assert.equal(readMembersPayload({ version: -1, directors: [], operator: null, shooter: null, editor: null }), null, 'version 负数')
  assert.equal(readMembersPayload({ version: 2 ** 53, directors: [], operator: null, shooter: null, editor: null }), null, 'version 非安全整数')
  // directors：缺键、非数组、项非对象、项缺 employeeId、项 displayName 数字。
  assert.equal(readMembersPayload({ version: 1, operator: null, shooter: null, editor: null }), null, 'directors 缺键')
  assert.equal(readMembersPayload({ ...valid, directors: 'x' }), null, 'directors 字符串')
  assert.equal(readMembersPayload({ ...valid, directors: ['e-1'] }), null, '项为字符串')
  assert.equal(readMembersPayload({ ...valid, directors: [{ displayName: '甲' }] }), null, '项缺 employeeId')
  assert.equal(readMembersPayload({ ...valid, directors: [{ employeeId: 'e-1', displayName: 42 }] }), null, 'displayName 数字')
  assert.equal(readMembersPayload({ ...valid, directors: [{ employeeId: '', displayName: '甲' }] }), null, 'employeeId 空串')
  // 单值角色：字符串、数字、缺键、displayName 数字 → null。
  assert.equal(readMembersPayload({ ...valid, operator: '运营甲' }), null, 'operator 字符串')
  assert.equal(readMembersPayload({ ...valid, shooter: 42 }), null, 'shooter 数字')
  assert.equal(readMembersPayload({ version: 1, directors: [], operator: null, shooter: null }), null, 'editor 缺键')
  assert.equal(readMembersPayload({ ...valid, editor: { displayName: '甲' } }), null, 'editor 项缺 employeeId')
  // 全 null 也合法（未设置成员的空结构）。
  assert.notEqual(readMembersPayload(valid), null)
})

test('readEmployeeOptions：丢弃缺 employeeId / displayName 非字符串的行并保持服务端顺序', () => {
  const options = readEmployeeOptions({ items: [
    { employeeId: 'e-1', displayName: '甲', account: 'a1', department: '新媒体部', roleId: 'member', llmKeyMasked: 'sk-***', availableHours: 8 },
    { displayName: '缺 ID' },
    { employeeId: 'e-2', displayName: '乙' },
    'not-an-object',
    { employeeId: '', displayName: '空 ID' },
    { employeeId: 'e-3', displayName: 42 },
    { employeeId: 'e-4', displayName: '丙', account: null, department: null },
  ] })
  assert.deepEqual(options, [
    { employeeId: 'e-1', displayName: '甲', account: 'a1', department: '新媒体部' },
    { employeeId: 'e-2', displayName: '乙', account: null, department: null },
    { employeeId: 'e-4', displayName: '丙', account: null, department: null },
  ])
  // 非 items 形态：数组与空响应返回空表。
  assert.deepEqual(readEmployeeOptions({}), [])
  assert.deepEqual(readEmployeeOptions(null), [])
  assert.deepEqual(readEmployeeOptions({ items: 'x' }), [])
})

test('account.member.set 全量透传：占位 ID 别名解析、空 directors、省略的单值不出现在载荷', async () => {
  const { writeAccounts } = await import('../src/state.ts')
  const { handlers, calls, root, cleanup } = await memberDeps({ outcomes: [{ structuredContent: { accountId: 'real-1', members: { version: 1, directors: [{ employeeId: 'e-1', displayName: '导演甲' }], operator: null, shooter: null, editor: null } } }] })
  try {
    await writeAccounts({ version: 1, accounts: { 'real-1': { accountId: 'real-1', promotedFrom: 'placeholder-7' } } }, root)
    const payload = await routeAction(handlers, 'account.member.set')({
      accountId: 'placeholder-7',
      expectedVersion: 0,
      directors: ['e-1', 'e-2'],
      idempotencyKey: `douyin:account_member_set:${HEX32}`,
    })
    assert.equal(payload.status, 'ready')
    assert.equal(calls.length, 1)
    assert.equal(calls[0]?.name, 'workbench_douyin_account_member_set')
    const args = calls[0]?.args as Record<string, unknown>
    assert.equal(args.accountId, 'real-1', '占位 ID 经别名解析为真实 ID')
    assert.equal(args.expectedVersion, 0)
    assert.deepEqual(args.directors, ['e-1', 'e-2'])
    assert.equal(args.idempotencyKey, `douyin:account_member_set:${HEX32}`)
    for (const optional of ['operator', 'shooter', 'editor']) {
      assert.ok(!(optional in args), `被省略的单值 ${optional} 不得出现在载荷`)
    }
    assert.deepEqual(payload.data, { accountId: 'real-1', members: { version: 1, directors: [{ employeeId: 'e-1', displayName: '导演甲' }], operator: null, shooter: null, editor: null } })
  } finally {
    await cleanup()
  }
})

test('account.member.set：空 directors 透传为空数组（全量清空编导）', async () => {
  const { handlers, calls, cleanup } = await memberDeps({ outcomes: [{ structuredContent: { accountId: 'acc-1', members: { version: 1, directors: [], operator: null, shooter: null, editor: null } } }] })
  try {
    await routeAction(handlers, 'account.member.set')({
      accountId: 'acc-1',
      expectedVersion: 3,
      directors: [],
      idempotencyKey: `douyin:account_member_set:${HEX32}`,
    })
    const args = calls[0]?.args as Record<string, unknown>
    assert.deepEqual(args.directors, [], '空数组原样透传，不等价于省略')
  } finally {
    await cleanup()
  }
})

test('overview.get 透传 memberEmployeeId；不传时该键不出现', async () => {
  const { handlers, calls, cleanup } = await memberDeps({ outcomes: [{ structuredContent: { accounts: [], accountOptions: [] } }, { structuredContent: { accounts: [], accountOptions: [] } }] })
  try {
    await routeAction(handlers, 'overview.get')({ memberEmployeeId: 'e-dir-a', topN: 10 })
    assert.equal((calls[0]?.args as Record<string, unknown>).memberEmployeeId, 'e-dir-a')
    await routeAction(handlers, 'overview.get')({ topN: 10 })
    assert.ok(!('memberEmployeeId' in (calls[1]?.args as Record<string, unknown>)), '不传时该键不出现')
  } finally {
    await cleanup()
  }
})

test('契约：真实工具出参形态驱动读取器——employee.list 与 accounts.list 载荷经路由层读得到', async () => {
  // structuredContent 按 tools.dofe.ai 契约形态构造（employee_list 含角色、
  // Key 掩码与当日余额；account_list 行含全键 members 投影与未升级行）。
  const { deps, cleanup } = await testDeps({ workbench: createFakeWorkbench({ outcomes: [
    { structuredContent: { items: [
      { employeeId: 'e-dir-a', account: 'director.a', displayName: '导演甲', realName: '真名甲', department: '新媒体部', departmentPath: '/公司', roleId: 'member', llmKeyMasked: 'sk-***', availableHours: 8 },
    ] } },
    { structuredContent: { accounts: [
      { account_id: 'acc-1', nickname: '账号一', members: { version: 2, directors: [{ employeeId: 'e-dir-a', displayName: '导演甲' }], operator: { employeeId: 'e-ops-a', displayName: '运营甲' }, shooter: null, editor: null } },
      { account_id: 'acc-old' },
    ] } },
  ] }) })
  try {
    const handlers = buildRouteHandlers(deps)
    const route = createRouteHandler(() => ORIGIN, handlers)
    const employees: Array<Record<string, unknown>> = []
    await route(fakeReq({ action: 'employee.list' }), fakeRes(employees))
    const employeePayload = employees[0]
    assert.equal(employeePayload?.status, 'ready')
    assert.deepEqual(employeePayload?.employees, readEmployeeOptions({ items: [
      { employeeId: 'e-dir-a', account: 'director.a', displayName: '导演甲', realName: '真名甲', department: '新媒体部', departmentPath: '/公司', roleId: 'member', llmKeyMasked: 'sk-***', availableHours: 8 },
    ] }), '响应载荷与读取器对同一契约出参读出一致结果')
    const listed: Array<Record<string, unknown>> = []
    await route(fakeReq({ action: 'accounts.list' }), fakeRes(listed))
    const accounts = listed[0]?.accounts as Array<Record<string, unknown>>
    const withMembers = readMembersPayload(accounts.find(row => row.accountId === 'acc-1')?.members)
    assert.deepEqual(withMembers, { version: 2, directors: [{ employeeId: 'e-dir-a', displayName: '导演甲' }], operator: { employeeId: 'e-ops-a', displayName: '运营甲' }, shooter: null, editor: null }, '契约形态的 members 经读取器读得到')
    assert.equal(readMembersPayload(accounts.find(row => row.accountId === 'acc-old')?.members), null, '未升级行的 members 读为 null（无成员数据）')
  } finally {
    await cleanup()
  }
})

test('契约：错误响应的码——工具不可用与成员冲突稳定透出', async () => {
  const { deps, cleanup } = await testDeps({ workbench: createFakeWorkbench({ outcomes: [
    { throwCode: 'workbench_tool_unavailable' },
    { throwCode: 'CONCURRENT_MODIFICATION' },
  ] }) })
  try {
    const handlers = buildRouteHandlers(deps)
    const route = createRouteHandler(() => ORIGIN, handlers)
    const employeeResponses: Array<Record<string, unknown>> = []
    await route(fakeReq({ action: 'employee.list' }), fakeRes(employeeResponses))
    assert.equal(employeeResponses[0]?.status, 'error')
    assert.equal(employeeResponses[0]?.reason, 'workbench_tool_unavailable')
    const memberResponses: Array<Record<string, unknown>> = []
    await route(fakeReq({
      action: 'account.member.set',
      accountId: 'acc-1',
      expectedVersion: 0,
      directors: [],
      idempotencyKey: `douyin:account_member_set:${HEX32}`,
    }), fakeRes(memberResponses))
    assert.equal(memberResponses[0]?.status, 'error')
    assert.equal(memberResponses[0]?.reason, 'CONCURRENT_MODIFICATION', '公共码 CONCURRENT_MODIFICATION 进白名单后稳定透出')
  } finally {
    await cleanup()
  }
})

test('契约：连接器真实 WorkbenchMcpError——业务码经 payload 投影、白名单外不泄露、传输类经自身 code', () => {
  // 连接器 client.ts 业务失败分支的真实形态：自身 code 是通用码
  // workbench_call_failed，服务端业务码在 payload.error.code（isError 结果的
  // structuredContent）。safeCode 必须先读 payload 再看自身码，否则业务码
  // 永远透不出（真机并发保存冲突显示通用「保存失败」的根因）。
  const conflict = new WorkbenchMcpError(
    'workbench_call_failed',
    'workbench tool "workbench_douyin_account_member_set" reported a business failure',
    { error: { code: 'CONCURRENT_MODIFICATION', message: 'account members modified concurrently', retryable: false, requestId: 'req-1' } },
  )
  assert.equal(safeCode(conflict), 'CONCURRENT_MODIFICATION', '服务端业务码经 payload 稳定透出')
  // 业务码不在稳定码白名单：内部码不泄露，落连接器自身码 workbench_call_failed。
  const internal = new WorkbenchMcpError('workbench_call_failed', 'business failure', {
    error: { code: 'SOME_INTERNAL_CODE', message: 'internal detail' },
  })
  assert.equal(safeCode(internal), 'workbench_call_failed', '白名单外的服务端内部码不透出')
  // 传输类抛点（工具未广播等门禁与超时/取消投影）：无 payload，自身 code 原样投影。
  const transport = new WorkbenchMcpError('workbench_tool_unavailable', 'workbench tool "x" is not advertised by the workbench server')
  assert.equal(safeCode(transport), 'workbench_tool_unavailable', '传输类码经自身 code 原样投影')
})
