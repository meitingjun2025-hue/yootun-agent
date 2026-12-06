/**
 * setup 路由用例（node --test，工单 M3）：信任判定（非 loopback 403、跨站
 * Origin 403）、方法校验（405）、卸载旗标（503）、请求体违约（400：platform /
 * mode / label / code）、客户名称与配对码的服务端校验规则、input 在非
 * awaiting_input 状态的 409、体上限、快照投影与「响应永不携带凭据」。状态机
 * 用真机（真实 WeixinSetupMachine + 假 http），信任判定沿用
 * `dsh-workbench-host-kit` 的 `permitted`（与 dsh-im-bots 同一口径）。
 * 运行：`pnpm --filter @yootun/dsh-im-weixin-setup test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  IM_WEIXIN_SETUP_CANCEL_PATH, IM_WEIXIN_SETUP_INPUT_PATH, IM_WEIXIN_SETUP_PATH, IM_WEIXIN_SETUP_START_PATH,
  LABEL_MAX_CODEPOINTS, VERIFY_CODE_MAX_LENGTH, SETUP_PLATFORMS,
  createImSetupCancelRouteHandler, createImSetupInputRouteHandler, createImSetupRouteHandler,
  createImSetupStartRouteHandler,
} from '../src/routes.ts'
import { WeixinSetupMachine, type WeixinSetupMachineDeps } from '../src/state-machine.ts'
import type { SetupHttp } from '../src/protocol.ts'

/** The expected route path prefix (from the catalog entry's `setup.route`). */
assert.equal(IM_WEIXIN_SETUP_PATH, '/api/desktop/yootun/im/weixin/setup')

/** 假 http：本用例的机器只在 start 后按序应答（默认成功），由用例压入脚本。 */
function fakeHttp(): SetupHttp & { push(answer: { body: object; status?: number }): void } {
  const queue: { body: object; status?: number }[] = []
  const callable = (async (url, config) => {
    void url
    void config
    const answer = queue.shift()
    if (answer === undefined) throw new Error('routes test: no scripted answer queued')
    return new Response(JSON.stringify(answer.body), { status: answer.status ?? 200 })
  }) as SetupHttp & { push(answer: { body: object; status?: number }): void }
  callable.push = (answer) => { queue.push(answer) }
  return callable
}

/** The structured response the handlers write into. */
interface TestResponse {
  statusCode: number
  headers: Record<string, string>
  body: string
}

/**
 * One fake response collecting status, headers and the JSON body.
 * @returns the response face.
 */
function testResponse(): TestResponse & { setHeader(name: string, value: string): void; end(body?: string): void } {
  const headers: Record<string, string> = {}
  const chunks: string[] = []
  return {
    statusCode: 0,
    headers,
    setHeader: (name, value) => { headers[name] = value },
    end: (body?: string) => { if (body !== undefined) chunks.push(body) },
    get body() { return chunks.join('') },
  }
}

/**
 * Call one route handler with a JSON body (or none for GET).
 * @param handler - the handler under test.
 * @param method - the HTTP method.
 * @param body - the JSON body; omitted sends no bytes.
 * @param headers - extra request headers (the trust markers).
 * @param remoteAddress - the remote address (loopback by default).
 * @returns the collected response.
 */
async function callRoute(
  handler: (req: {
    method?: string
    socket: { remoteAddress?: string }
    headers: Record<string, unknown>
    [Symbol.asyncIterator](): AsyncIterator<string | Buffer>
  }, res: { statusCode: number; setHeader(name: string, value: string): void; end(body?: string): void }) => Promise<void>,
  method: 'GET' | 'POST',
  body?: unknown,
  headers: Record<string, unknown> = {},
  remoteAddress = '127.0.0.1',
): Promise<TestResponse> {
  const request = {
    method,
    socket: { remoteAddress },
    headers,
    ...(method === 'POST'
      ? { [Symbol.asyncIterator]: async function* () { yield Buffer.from(JSON.stringify(body ?? {})) } }
      : { [Symbol.asyncIterator]: async function* () {} }),
  }
  const res = testResponse()
  await handler(request, res)
  return res
}

/** A real machine over the fake http (the routes drive the same face as production). */
function liveMachine(http: SetupHttp): WeixinSetupMachine {
  const deps: WeixinSetupMachineDeps = {
    http,
    qrTtlMs: 300_000,
    requestTimeoutMs: 10_000,
    pollTimeoutMs: 35_000,
    maxPollFailures: 3,
    pollRetryDelaysMs: [1_000],
    localTokens: async () => [],
    onCredentials: async () => {},
    locale: 'zh',
  }
  return new WeixinSetupMachine(deps)
}

/** The handlers under test over one machine; `origin` mimics the local webServer. */
function handlers(machine: WeixinSetupMachine, disposing: () => boolean = () => false, origin = 'http://127.0.0.1:3210') {
  const source = { platforms: () => SETUP_PLATFORMS, attempt: () => machine.status() }
  return {
    get: createImSetupRouteHandler(() => origin, source, disposing),
    start: createImSetupStartRouteHandler(() => origin, machine, source, disposing, () => {}),
    input: createImSetupInputRouteHandler(() => origin, machine, source, disposing, () => {}),
    cancel: createImSetupCancelRouteHandler(() => origin, machine, source, disposing),
  }
}

test('the GET route answers the capability table and the attempt snapshot', async () => {
  const machine = liveMachine(fakeHttp())
  const route = handlers(machine)
  const res = await callRoute(route.get, 'GET')
  assert.equal(res.statusCode, 200)
  const view = JSON.parse(res.body) as { schemaVersion: number; platforms: { id: string; modes: string[] }[]; attempt: unknown }
  assert.equal(view.schemaVersion, 1)
  assert.deepEqual(view.platforms, [{ id: 'weixin', modes: ['create'] }])
  assert.equal(view.attempt, null)
  assert.equal(res.headers['cache-control'], 'no-store')
  machine.dispose()
})

test('non-GET on the status route answers 405; POST-only routes answer 405 to GET', async () => {
  const machine = liveMachine(fakeHttp())
  const route = handlers(machine)
  for (const [path, handler] of [
    [IM_WEIXIN_SETUP_START_PATH, route.start],
    [IM_WEIXIN_SETUP_INPUT_PATH, route.input],
    [IM_WEIXIN_SETUP_CANCEL_PATH, route.cancel],
  ] as const) {
    void path
    const res = await callRoute(handler, 'GET')
    assert.equal(res.statusCode, 405)
    assert.equal(JSON.parse(res.body).reason, 'invalid_request')
  }
  const statusPost = await callRoute(route.get, 'POST', {})
  assert.equal(statusPost.statusCode, 405)
  machine.dispose()
})

test('a non-loopback remote and a cross-site origin answer 403', async () => {
  const machine = liveMachine(fakeHttp())
  const route = handlers(machine)
  const remote = await callRoute(route.get, 'GET', undefined, {}, '203.0.113.9')
  assert.equal(remote.statusCode, 403)
  const origin = await callRoute(route.get, 'GET', undefined, { origin: 'https://evil.example.com' })
  assert.equal(origin.statusCode, 403)
  const startOrigin = await callRoute(route.start, 'POST', { platform: 'weixin', mode: 'create', label: 'L' }, { origin: 'https://evil.example.com' })
  assert.equal(startOrigin.statusCode, 403)
  machine.dispose()
})

test('the disposing flag answers 503 on every route', async () => {
  const machine = liveMachine(fakeHttp())
  const route = handlers(machine, () => true)
  assert.equal((await callRoute(route.get, 'GET')).statusCode, 503)
  assert.equal((await callRoute(route.start, 'POST', { platform: 'weixin', mode: 'create', label: 'L' })).statusCode, 503)
  assert.equal((await callRoute(route.input, 'POST', { platform: 'weixin', code: '1' })).statusCode, 503)
  assert.equal((await callRoute(route.cancel, 'POST', {})).statusCode, 503)
  machine.dispose()
})

test('a start body with a rejected platform, mode or label answers 400 and starts nothing', async () => {
  const machine = liveMachine(fakeHttp())
  const route = handlers(machine)
  const bodies: unknown[] = [
    { platform: 'lark', mode: 'create', label: 'L' },
    { platform: 'weixin', mode: 'repair', label: 'L' },
    { platform: 'weixin', mode: 'create' },
    { platform: 'weixin', mode: 'create', label: '   ' },
    { platform: 'weixin', mode: 'create', label: 'x'.repeat(LABEL_MAX_CODEPOINTS + 1) },
    { platform: 'weixin', mode: 'create', label: 'bad\u0007name' },
    { platform: 'weixin', mode: 'create', label: 42 },
    {},
  ]
  for (const body of bodies) {
    const res = await callRoute(route.start, 'POST', body)
    assert.equal(res.statusCode, 400, `body ${JSON.stringify(body)} must answer 400`)
    assert.equal(JSON.parse(res.body).reason, 'invalid_request')
  }
  assert.equal(machine.status(), undefined, 'no attempt was started')
  machine.dispose()
})

test('a valid start body answers the fresh snapshot and never carries credentials', async () => {
  const http = fakeHttp()
  const machine = liveMachine(http)
  const route = handlers(machine)
  http.push({ body: { qrcode: 'qr-1', qrcode_img_content: 'https://login.weixin.qq.com/qr?token=abc' } })
  const res = await callRoute(route.start, 'POST', { platform: 'weixin', mode: 'create', label: ' 客户 A ' })
  assert.equal(res.statusCode, 200)
  const view = JSON.parse(res.body) as { attempt: { state: string; label: string; qrUrl?: string } | null }
  assert.ok(['starting', 'qr_ready'].includes(view.attempt?.state ?? ''))
  await new Promise(resolve => setTimeout(resolve, 0))
  const settled = JSON.parse((await callRoute(route.get, 'GET')).body) as { attempt: { state: string; label: string } | null }
  assert.equal(settled.attempt?.state, 'qr_ready')
  assert.equal(settled.attempt?.label, '客户 A', 'the label is trimmed by the route')
  const raw = (await callRoute(route.get, 'GET')).body
  assert.ok(!raw.includes('qr-1'), 'the QR polling token never appears in a response')
  machine.dispose()
})

test('the input route validates the pairing code and answers 409 outside awaiting_input', async () => {
  const http = fakeHttp()
  const machine = liveMachine(http)
  const route = handlers(machine)
  // 未 start：409（无 awaiting_input attempt）。
  const before = await callRoute(route.input, 'POST', { platform: 'weixin', code: '123' })
  assert.equal(before.statusCode, 409)
  assert.equal(JSON.parse(before.body).reason, 'invalid_state')
  // 体违约：400（platform 错、code 缺失、code 超长、code 带非法字符）。
  for (const body of [
    { platform: 'lark', code: '123' },
    { platform: 'weixin', code: '' },
    { platform: 'weixin', code: 'a'.repeat(VERIFY_CODE_MAX_LENGTH + 1) },
    { platform: 'weixin', code: '12-3' },
    { platform: 'weixin' },
    {},
  ]) {
    const res = await callRoute(route.input, 'POST', body)
    assert.equal(res.statusCode, 400, `body ${JSON.stringify(body)} must answer 400`)
  }
  machine.dispose()
})

test('the input route accepts the code in awaiting_input and returns the snapshot', async () => {
  const http = fakeHttp()
  const machine = liveMachine(http)
  const route = handlers(machine)
  http.push({ body: { qrcode: 'qr-1', qrcode_img_content: 'https://login.weixin.qq.com/qr?token=abc' } })
  http.push({ body: { status: 'need_verifycode' } })
  http.push({ body: { status: 'confirmed', bot_token: 'tok', ilink_bot_id: 'bot', ilink_user_id: 'user' } })
  await callRoute(route.start, 'POST', { platform: 'weixin', mode: 'create', label: 'L' })
  await new Promise(resolve => setTimeout(resolve, 0))
  // 等首次轮询落进 awaiting_input（轮询定时器由真实 setTimeout 驱动）。
  for (let i = 0; i < 50 && machine.status()?.state !== 'awaiting_input'; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(machine.status()?.state, 'awaiting_input')
  // 前后空白由服务端 trim；中间空格不合法（校验在 400 用例覆盖）。
  const res = await callRoute(route.input, 'POST', { platform: 'weixin', code: '  99  ' })
  assert.equal(res.statusCode, 200)
  const view = JSON.parse(res.body) as { attempt: { state: string } | null }
  assert.equal(view.attempt?.state, 'polling')
  machine.dispose()
})

test('the cancel route answers the snapshot and tolerates no active attempt', async () => {
  const machine = liveMachine(fakeHttp())
  const route = handlers(machine)
  const res = await callRoute(route.cancel, 'POST', {})
  assert.equal(res.statusCode, 200)
  assert.equal(JSON.parse(res.body).attempt, null)
  machine.dispose()
})

test('a GET body carrying bytes violates the empty-body contract (400)', async () => {
  const machine = liveMachine(fakeHttp())
  const route = handlers(machine)
  const request = {
    method: 'GET',
    socket: { remoteAddress: '127.0.0.1' },
    headers: {},
    [Symbol.asyncIterator]: async function* () { yield Buffer.from('{"x":1}') },
  }
  const res = testResponse()
  await route.get(request, res)
  assert.equal(res.statusCode, 400)
  machine.dispose()
})

test('a body beyond the 64 KiB cap answers 400 (the read converges to an empty object)', async () => {
  const http = fakeHttp()
  const machine = liveMachine(http)
  const route = handlers(machine)
  const big = { platform: 'weixin', mode: 'create', label: 'L', filler: 'x'.repeat(64 * 1024 + 1) }
  const res = await callRoute(route.start, 'POST', big)
  assert.equal(res.statusCode, 400)
  machine.dispose()
})

test('the label length counts Unicode code points, not UTF-16 units', async () => {
  const http = fakeHttp()
  const machine = liveMachine(http)
  const route = handlers(machine)
  // 65 个 ASCII 码点：拒绝。
  const tooLong = await callRoute(route.start, 'POST', { platform: 'weixin', mode: 'create', label: 'a'.repeat(65) })
  assert.equal(tooLong.statusCode, 400)
  // 64 个 ASCII 码点：接受（压入 QR 应答，start 快照 200 即可）。
  http.push({ body: { qrcode: 'qr-cp', qrcode_img_content: 'https://login.weixin.qq.com/qr?token=abc' } })
  const okAscii = await callRoute(route.start, 'POST', { platform: 'weixin', mode: 'create', label: 'a'.repeat(64) })
  assert.equal(okAscii.statusCode, 200)
  // 64 个代理对字符（128 UTF-16 单元）：按码点计通过。
  const surrogateLabel = '𝄞'.repeat(64)
  assert.equal([...surrogateLabel].length, 64)
  assert.equal(surrogateLabel.length, 128)
  http.push({ body: { qrcode: 'qr-cp2', qrcode_img_content: 'https://login.weixin.qq.com/qr?token=abc' } })
  const okSurrogate = await callRoute(route.start, 'POST', { platform: 'weixin', mode: 'create', label: surrogateLabel })
  assert.equal(okSurrogate.statusCode, 200)
  // 33 个 emoji（66 UTF-16 单元）：按码点计通过、按 UTF-16 计会误拒。
  const emojiLabel = '🤖'.repeat(33)
  assert.equal([...emojiLabel].length, 33)
  assert.equal(emojiLabel.length, 66)
  http.push({ body: { qrcode: 'qr-cp3', qrcode_img_content: 'https://login.weixin.qq.com/qr?token=abc' } })
  const okEmoji = await callRoute(route.start, 'POST', { platform: 'weixin', mode: 'create', label: emojiLabel })
  assert.equal(okEmoji.statusCode, 200)
  machine.dispose()
})

test('the snapshot error copy follows the configured locale through the real route', async () => {
  const http = fakeHttp()
  const machine = liveMachine(http)
  const route = handlers(machine)
  http.push({ body: { errcode: -1 } })
  await callRoute(route.start, 'POST', { platform: 'weixin', mode: 'create', label: 'L' })
  // 等状态机收敛到 error（真实时钟，等待确定性状态信号）。
  type AttemptView = { state: string; error?: { code: string; message: string } }
  let settled: AttemptView | undefined
  for (let i = 0; i < 100 && settled === undefined; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 10))
    const view = JSON.parse((await callRoute(route.get, 'GET')).body) as { attempt: AttemptView | null }
    if (view.attempt?.state === 'error') settled = view.attempt
  }
  assert.equal(settled?.error?.code, 'qr_request_rejected')
  // zh 默认（liveMachine 固定 zh；en 的读取路径由 state-machine.test 的 locale 用例覆盖）。
  assert.match(settled?.error?.message ?? '', /微信拒绝了二维码申请/u)
  machine.dispose()
})
