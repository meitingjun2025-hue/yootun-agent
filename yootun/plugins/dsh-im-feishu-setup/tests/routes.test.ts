/**
 * setup 路由用例（node --test，假 webServer 面 + 真实状态机）：GET 的能力表与
 * 快照（不含 secret）、未知平台 400、repair 的 appId 校验、体上限、同源信任
 * 判定与方法矩阵、verify 的成功 / 失败收敛、503、start / verify 内部故障 500
 * 且 onInternalError 上报。
 * 运行：`pnpm --filter @yootun/dsh-im-feishu-setup test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { RegistrationMachine } from '../src/state-machine.ts'
import {
  createImSetupCancelRouteHandler, createImSetupRouteHandler, createImSetupStartRouteHandler,
  createImSetupVerifyRouteHandler, wireVerifyAction,
  type SetupPlatformEntry,
  type SetupVerifyAction,
} from '../src/routes.ts'
import type { SetupRouteRequest, SetupRouteResponse } from '../src/routes.ts'
import type { SetupHttp } from '../src/protocol.ts'

/** A scripted registration transport: the begin answers once, polls stay pending. */
function idleTransport(beginBody: object): SetupHttp {
  return (async (_url: string, config: { method: string; data: URLSearchParams }) => {
    const form = config.data.toString()
    const body = form.includes('action=begin')
      ? beginBody
      : { error: 'authorization_pending' }
    return new Response(JSON.stringify(body), { status: form.includes('action=begin') ? 200 : 400 })
  }) as SetupHttp
}

const BEGIN_OK = {
  verification_uri_complete: 'https://open.feishu.cn/page/launcher?unit=routes',
  device_code: 'dev-routes',
  expires_in: 600,
  interval: 5,
}

/** One captured route set, the shape the fake webServer hands the plugin. */
interface RouteSet {
  get: (req: SetupRouteRequest, res: SetupRouteResponse) => Promise<void>
  start: (req: SetupRouteRequest, res: SetupRouteResponse) => Promise<void>
  cancel: (req: SetupRouteRequest, res: SetupRouteResponse) => Promise<void>
  verify: (req: SetupRouteRequest, res: SetupRouteResponse) => Promise<void>
  machine: RegistrationMachine
}

/** The capability table the route tests project (typed to the source face). */
const ROUTE_PLATFORMS: readonly SetupPlatformEntry[] = [{ id: 'lark', modes: ['create', 'repair'] }]

/** Build one route set over a real machine (begin scripted, polls pending forever). */
function routes(): RouteSet {
  const machine = new RegistrationMachine({
    http: idleTransport(BEGIN_OK),
    accountsDomain: 'accounts.feishu.cn',
    larkAccountsDomain: 'accounts.larksuite.com',
    requestTimeoutMs: 15_000,
    source: 'yootun-agent',
    addons: { preset: false, scopes: { tenant: ['im:resource'] } },
    domain: 'feishu',
    onCredentials: async () => {},
  })
  const source = { platforms: () => ROUTE_PLATFORMS, attempt: () => machine.status() }
  const verifyAction = wireVerifyAction((async (url: string) => {
    if (url.includes('tenant_access_token')) return new Response('{"code":0,"tenant_access_token":"t-1"}', { status: 200 })
    return new Response('{"code":0,"bot":{"app_name":"Routes App","activate_status":1}}', { status: 200 })
  }) as Parameters<typeof wireVerifyAction>[0], { domain: 'feishu', timeoutMs: 15_000 })
  return {
    get: createImSetupRouteHandler(() => 'http://127.0.0.1:3210', source, () => false),
    start: createImSetupStartRouteHandler(() => 'http://127.0.0.1:3210', machine, source, () => false),
    cancel: createImSetupCancelRouteHandler(() => 'http://127.0.0.1:3210', machine, source, () => false),
    verify: createImSetupVerifyRouteHandler(() => 'http://127.0.0.1:3210', verifyAction, () => false),
    machine,
  }
}

/** One fake request. */
function request(options: { method?: string; remote?: string; origin?: string; body?: unknown; oversized?: boolean }): SetupRouteRequest {
  const chunks = options.oversized === true
    ? [Buffer.alloc(65 * 1024, 0x61)]
    : options.body !== undefined ? [Buffer.from(JSON.stringify(options.body))] : []
  return {
    method: options.method,
    socket: { remoteAddress: options.remote ?? '127.0.0.1' },
    headers: options.origin === undefined ? {} : { origin: options.origin },
    [Symbol.asyncIterator]: async function* () { for (const chunk of chunks) yield chunk },
  }
}

/** One fake response collecting the JSON body. */
function response(): SetupRouteResponse & { body: string } {
  const chunks: string[] = []
  const res: SetupRouteResponse & { body: string } = {
    statusCode: 0,
    setHeader: () => {},
    end: (body?: string) => { if (body !== undefined) chunks.push(body) },
    get body() { return chunks.join('') },
  }
  return res
}

/** Call one handler and return the outcome. */
async function call(handler: (req: SetupRouteRequest, res: SetupRouteResponse) => Promise<void>, req: SetupRouteRequest): Promise<{ code: number; body: string }> {
  const res = response()
  await handler(req, res)
  return { code: res.statusCode, body: res.body }
}

async function settle(): Promise<void> {
  for (let round = 0; round < 8; round += 1) await new Promise(resolve => setImmediate(resolve))
}

test('GET 返回能力表与快照，attempt 缺席为 null，永不携带 secret', async () => {
  const set = routes()
  const empty = await call(set.get, request({ method: 'GET' }))
  assert.equal(empty.code, 200)
  assert.deepEqual(JSON.parse(empty.body), {
    schemaVersion: 1,
    platforms: [{ id: 'lark', modes: ['create', 'repair'] }],
    attempt: null,
  })
  // 开启一次 attempt 后快照带 qrUrl；快照 JSON 不含任何 secret（脚本里也不存在）。
  await call(set.start, request({ method: 'POST', body: { platform: 'lark', mode: 'create' } }))
  await settle()
  const snapshot = await call(set.get, request({ method: 'GET' }))
  assert.equal(snapshot.code, 200)
  const view = JSON.parse(snapshot.body) as { attempt: { state: string; qrUrl?: string } | null }
  assert.equal(view.attempt?.state, 'qr_ready')
  assert.match(view.attempt?.qrUrl ?? '', /^https:\/\/open\.feishu\.cn\//u)
})

test('start：未知平台 400、不支持的模式 400、repair 的 appId 形态校验', async () => {
  const set = routes()
  assert.equal((await call(set.start, request({ method: 'POST', body: { platform: 'wecom', mode: 'create' } }))).code, 400)
  assert.equal((await call(set.start, request({ method: 'POST', body: { platform: 'lark', mode: 'other' } }))).code, 400)
  assert.equal((await call(set.start, request({ method: 'POST', body: { platform: 'lark', mode: 'repair', appId: 'not-cli' } }))).code, 400)
  assert.equal((await call(set.start, request({ method: 'POST', body: { platform: 'lark', mode: 'repair', appId: 'cli_OK!' } }))).code, 400)
  assert.equal((await call(set.start, request({ method: 'POST', body: { platform: 'lark', mode: 'repair' } }))).code, 400)
  // 合法 repair：路由 200，机器进入 qr_ready（快照带 appId 与 clientID 链接）。
  const repair = await call(set.start, request({ method: 'POST', body: { platform: 'lark', mode: 'repair', appId: 'cli_target1' } }))
  assert.equal(repair.code, 200)
  const view = JSON.parse(repair.body) as { attempt: { mode: string; appId?: string } }
  assert.equal(view.attempt?.mode, 'repair')
  assert.equal(view.attempt?.appId, 'cli_target1')
})

test('start：重复 start 取代前一次；体超限 400', async () => {
  const set = routes()
  const first = await call(set.start, request({ method: 'POST', body: { platform: 'lark', mode: 'create' } }))
  assert.equal(first.code, 200)
  const second = await call(set.start, request({ method: 'POST', body: { platform: 'lark', mode: 'create' } }))
  assert.equal(second.code, 200)
  await settle()
  assert.equal(set.machine.status()?.state, 'qr_ready')
  assert.equal((await call(set.start, request({ method: 'POST', oversized: true, body: {} }))).code, 400)
})

test('方法矩阵与同源信任判定：405 / 403；cancel 收敛为 GET 体', async () => {
  const set = routes()
  assert.equal((await call(set.get, request({ method: 'POST' }))).code, 405)
  assert.equal((await call(set.start, request({ method: 'GET' }))).code, 405)
  assert.equal((await call(set.get, request({ method: 'GET', remote: '10.0.0.8' }))).code, 403)
  assert.equal((await call(set.get, request({ method: 'GET', origin: 'https://evil.example' }))).code, 403)
  assert.equal((await call(set.get, request({ method: 'GET', origin: 'http://127.0.0.1:3210' }))).code, 200)
  // Desktop 转发形态（双头缺失）放行：headers 为空即上一例。
  // GET 携带非空体违反空体契约。
  assert.equal((await call(set.get, request({ method: 'GET', body: { x: 1 } }))).code, 400)

  await call(set.start, request({ method: 'POST', body: { platform: 'lark', mode: 'create' } }))
  const cancelled = await call(set.cancel, request({ method: 'POST', body: {} }))
  assert.equal(cancelled.code, 200)
  const view = JSON.parse(cancelled.body) as { attempt: { state: string } | null }
  assert.equal(view.attempt?.state, 'cancelled')
})

test('verify：成功形态、失败 reason 收敛、体校验 400', async () => {
  const set = routes()
  const ok = await call(set.verify, request({ method: 'POST', body: { platform: 'lark', appId: 'cli_manual1', secret: 'sec-1' } }))
  assert.equal(ok.code, 200)
  assert.deepEqual(JSON.parse(ok.body), { valid: true, name: 'Routes App', activated: true })
  assert.ok(!ok.body.includes('sec-1'))

  const failingTransport = wireVerifyAction((async (url: string) => {
    if (url.includes('tenant_access_token')) return new Response('{"code":10003}', { status: 200 })
    return new Response('{"code":0,"bot":{}}', { status: 200 })
  }) as Parameters<typeof wireVerifyAction>[0], { domain: 'feishu', timeoutMs: 15_000 })
  const failing = createImSetupVerifyRouteHandler(() => 'http://127.0.0.1:3210', failingTransport, () => false)
  const rejected = await call(failing, request({ method: 'POST', body: { platform: 'lark', appId: 'cli_manual1', secret: 'bad' } }))
  assert.equal(rejected.code, 200)
  assert.deepEqual(JSON.parse(rejected.body), { valid: false, reason: 'invalid_credentials' })

  assert.equal((await call(set.verify, request({ method: 'POST', body: { platform: 'wecom', appId: 'cli_manual1', secret: 's' } }))).code, 400)
  assert.equal((await call(set.verify, request({ method: 'POST', body: { platform: 'lark', appId: 'bad', secret: 's' } }))).code, 400)
  assert.equal((await call(set.verify, request({ method: 'POST', body: { platform: 'lark', appId: 'cli_manual1' } }))).code, 400)
})

test('卸载中 503', async () => {
  const machine = new RegistrationMachine({
    http: idleTransport(BEGIN_OK),
    accountsDomain: 'accounts.feishu.cn',
    larkAccountsDomain: 'accounts.larksuite.com',
    requestTimeoutMs: 15_000,
    source: 'yootun-agent',
    addons: { preset: false, scopes: { tenant: ['im:resource'] } },
    domain: 'feishu',
    onCredentials: async () => {},
  })
  const source = { platforms: () => ROUTE_PLATFORMS, attempt: () => machine.status() }
  const get = createImSetupRouteHandler(() => 'http://127.0.0.1:3210', source, () => true)
  assert.equal((await call(get, request({ method: 'GET' }))).code, 503)
})

test('verify action 抛非 SetupError：500 internal_error 且 onInternalError 恰一次', async () => {
  const internal: unknown[] = []
  const exploding: SetupVerifyAction = {
    verify: async () => { throw new Error('registry exploded') },
  }
  const handler = createImSetupVerifyRouteHandler(
    () => 'http://127.0.0.1:3210', exploding, () => false,
    (error) => { internal.push(error) },
  )
  const answer = await call(handler, request({ method: 'POST', body: { platform: 'lark', appId: 'cli_manual1', secret: 'sec-1' } }))
  assert.equal(answer.code, 500)
  assert.deepEqual(JSON.parse(answer.body), { status: 'error', reason: 'internal_error' })
  assert.ok(!answer.body.includes('registry exploded'), 'the error text never enters the response')
  assert.equal(internal.length, 1)
  assert.ok(internal[0] instanceof Error)
})

test('start 路由内部故障（disposed 机器）：500 internal_error 且 onInternalError 恰一次', async () => {
  const machine = new RegistrationMachine({
    http: idleTransport(BEGIN_OK),
    accountsDomain: 'accounts.feishu.cn',
    larkAccountsDomain: 'accounts.larksuite.com',
    requestTimeoutMs: 15_000,
    source: 'yootun-agent',
    addons: { preset: false, scopes: { tenant: ['im:resource'] } },
    domain: 'feishu',
    onCredentials: async () => {},
  })
  machine.dispose()
  const source = { platforms: () => ROUTE_PLATFORMS, attempt: () => machine.status() }
  const internal: unknown[] = []
  const start = createImSetupStartRouteHandler(
    () => 'http://127.0.0.1:3210', machine, source, () => false,
    (error) => { internal.push(error) },
  )
  const answer = await call(start, request({ method: 'POST', body: { platform: 'lark', mode: 'create' } }))
  assert.equal(answer.code, 500)
  assert.deepEqual(JSON.parse(answer.body), { status: 'error', reason: 'internal_error' })
  assert.equal(internal.length, 1)
  assert.ok(internal[0] instanceof Error)
})
