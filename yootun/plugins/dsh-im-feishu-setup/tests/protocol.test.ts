/**
 * 协议层用例（node --test）：请求表单字段、验证链接参数、`addons` 编码回解与
 * 字符集、HTTP 400 轮询响应体解析、非 JSON / 缺字段违约、`assertLauncherUrl`
 * 正反例。传输用受控替身，不触网。
 * 运行：`pnpm --filter @yootun/dsh-im-feishu-setup test`。
 */
import assert from 'node:assert/strict'
import { gunzipSync } from 'node:zlib'
import { test } from 'node:test'
import {
  assertLauncherUrl, beginForm, beginRegistration, buildVerificationUrl, encodeAddons,
  normalizeAddons, pollForm, pollRegistration,
  type SetupHttp,
} from '../src/protocol.ts'
import { SetupError } from '../src/errors.ts'
import type { RegistrationAddons } from '../src/protocol.ts'

/** Widen one malformed payload past the parameter type (invalid-input fixtures). */
function malformed(value: object): RegistrationAddons {
  return value as RegistrationAddons
}

/** One scripted protocol answer. */
interface ScriptedAnswer {
  status: number
  body: string
}

/** A transport recording calls and answering from a per-action script. */
class ScriptedHttp {
  readonly calls: { url: string; form: string; timeout?: number | undefined }[] = []
  begin: ScriptedAnswer = { status: 200, body: '{}' }
  polls: ScriptedAnswer[] = []

  readonly transport: SetupHttp = (async (url, config) => {
    const form = config.data.toString()
    this.calls.push({ url, form, timeout: config.timeout })
    const answer = form.includes('action=begin')
      ? this.begin
      : (this.polls.shift() ?? { status: 500, body: '{}' })
    return new Response(answer.body, { status: answer.status, headers: { 'content-type': 'application/json' } })
  }) as SetupHttp
}

const BEGIN_OK: ScriptedAnswer = {
  status: 200,
  body: JSON.stringify({
    verification_uri_complete: 'https://open.feishu.cn/page/launcher?unit=begin',
    device_code: 'dev-1',
    expires_in: 600,
    interval: 5,
  }),
}

test('begin 请求表单字段与缺省值 golden', async () => {
  assert.deepEqual(Object.fromEntries(beginForm()), {
    action: 'begin',
    archetype: 'PersonalAgent',
    auth_method: 'client_secret',
    request_user_info: 'open_id',
  })
  const http = new ScriptedHttp()
  http.begin = { status: 200, body: JSON.stringify({ verification_uri_complete: 'https://open.feishu.cn/page/launcher', device_code: 'd1' }) }
  const answer = await beginRegistration(http.transport, { accountsDomain: 'accounts.feishu.cn', timeoutMs: 15_000 })
  assert.equal(answer.deviceCode, 'd1')
  assert.equal(answer.expiresInSeconds, 600, 'expires_in falls back to the protocol default')
  assert.equal(answer.intervalSeconds, 5, 'interval falls back to the protocol default')
  assert.equal(http.calls[0]?.url, 'https://accounts.feishu.cn/oauth/v1/app/registration')
  assert.equal(http.calls[0]?.timeout, 15_000, 'begin carries the timeout as the ctx.http config')
})

test('poll 请求按 device_code 组表单；HTTP 400 的响应体按动作解析', async () => {
  assert.deepEqual(Object.fromEntries(pollForm('dev-9')), { action: 'poll', device_code: 'dev-9' })
  const http = new ScriptedHttp()
  http.polls = [
    { status: 400, body: JSON.stringify({ error: 'authorization_pending' }) },
    { status: 400, body: JSON.stringify({ error: 'slow_down', error_description: 'slow down' }) },
    { status: 400, body: JSON.stringify({ error: 'access_denied' }) },
    { status: 400, body: JSON.stringify({ error: 'expired_token' }) },
  ]
  const options = { accountsDomain: 'accounts.feishu.cn', deviceCode: 'dev-9', timeoutMs: 15_000 }
  assert.deepEqual(await pollRegistration(http.transport, options), { kind: 'pending' })
  assert.deepEqual(await pollRegistration(http.transport, options), { kind: 'slow_down' })
  assert.deepEqual(await pollRegistration(http.transport, options), { kind: 'denied', code: 'access_denied' })
  assert.deepEqual(await pollRegistration(http.transport, options), { kind: 'denied', code: 'expired_token' })
  assert.equal(http.calls[0]?.form, 'action=poll&device_code=dev-9')
  assert.equal(http.calls[0]?.timeout, 15_000, 'poll carries the timeout as the ctx.http config')
})

test('poll 成功答复携带凭据与可选 user_info；未知字段忽略', async () => {
  const http = new ScriptedHttp()
  http.polls = [{
    status: 200,
    body: JSON.stringify({
      client_id: 'cli_ok', client_secret: 'sec-ok', user_info: { open_id: 'ou_1', tenant_brand: 'lark' }, extra: 'ignored',
    }),
  }]
  const answer = await pollRegistration(http.transport, { accountsDomain: 'accounts.feishu.cn', deviceCode: 'd', timeoutMs: 1_000 })
  assert.deepEqual(answer, { kind: 'success', clientId: 'cli_ok', clientSecret: 'sec-ok', openId: 'ou_1', tenantBrand: 'lark' })
})

test('非 JSON 体、缺字段与未知 error 都收敛为 protocol 违约，响应原文不进错误消息', async () => {
  const http = new ScriptedHttp()
  http.begin = { status: 200, body: '<html>not json</html>' }
  await assert.rejects(
    beginRegistration(http.transport, { accountsDomain: 'accounts.feishu.cn', timeoutMs: 1_000 }),
    (error: unknown) => error instanceof SetupError && error.kind === 'protocol' && !error.message.includes('html'),
  )

  http.begin = { status: 200, body: JSON.stringify({ device_code: 'd1' }) }
  await assert.rejects(
    beginRegistration(http.transport, { accountsDomain: 'accounts.feishu.cn', timeoutMs: 1_000 }),
    (error: unknown) => error instanceof SetupError && error.message.includes('verification_uri_complete'),
  )

  http.begin = { status: 503, body: '{}' }
  await assert.rejects(
    beginRegistration(http.transport, { accountsDomain: 'accounts.feishu.cn', timeoutMs: 1_000 }),
    (error: unknown) => error instanceof SetupError && error.message.includes('refused'),
  )

  http.begin = BEGIN_OK
  http.polls = [{ status: 400, body: JSON.stringify({ error: 'something_else' }) }]
  await assert.rejects(
    pollRegistration(http.transport, { accountsDomain: 'accounts.feishu.cn', deviceCode: 'd', timeoutMs: 1_000 }),
    (error: unknown) => error instanceof SetupError && error.kind === 'protocol',
  )

  // 传输故障（替身抛错）同样收敛。
  const failing: SetupHttp = (async () => { throw new Error('boom with secrets') }) as SetupHttp
  await assert.rejects(
    beginRegistration(failing, { accountsDomain: 'accounts.feishu.cn', timeoutMs: 1_000 }),
    (error: unknown) => error instanceof SetupError && !error.message.includes('boom'),
  )
})

test('超时故障（Http.Error 同形拒绝）收敛为 protocol 违约，超时原文不进错误消息', async () => {
  const timingOut: SetupHttp = (async () => {
    throw Object.assign(new Error('request timeout'), { name: 'HttpError', code: 'TIMEOUT' })
  }) as SetupHttp
  await assert.rejects(
    beginRegistration(timingOut, { accountsDomain: 'accounts.feishu.cn', timeoutMs: 15_000 }),
    (error: unknown) => error instanceof SetupError && error.kind === 'protocol' && !error.message.includes('request timeout'),
  )
  await assert.rejects(
    pollRegistration(timingOut, { accountsDomain: 'accounts.feishu.cn', deviceCode: 'd', timeoutMs: 15_000 }),
    (error: unknown) => error instanceof SetupError && error.kind === 'protocol' && !error.message.includes('request timeout'),
  )
})

test('addons 白名单校验：未知键、非布尔 preset、空载荷（preset 非 false）都拒绝', () => {
  assert.throws(() => normalizeAddons(malformed({ scopes: { tenant: ['a'] }, extra: 1 })), SetupError)
  assert.throws(() => normalizeAddons(malformed({ preset: 'false', scopes: { tenant: ['a'] } })), SetupError)
  assert.throws(() => normalizeAddons({}), SetupError)
  assert.throws(() => normalizeAddons({ preset: true }), SetupError)
  assert.throws(() => normalizeAddons(malformed({ scopes: { tenant: 'a' } })), SetupError)
  assert.throws(() => normalizeAddons({ callbacks: { items: ['ok', ''] } }), SetupError)
  // preset: false 豁免空载荷（修复模式之外不会出现，但形态合法）。
  assert.deepEqual(normalizeAddons({ preset: false }), { preset: false })
})

test('encodeAddons 回解与字符集：URL-safe base64，gzip 解压还原 JSON', () => {
  const encoded = encodeAddons({
    preset: false,
    scopes: { tenant: ['im:message:send_as_bot', 'im:resource'] },
    events: { items: { tenant: ['im.message.receive_v1'] } },
    callbacks: { items: ['card.action.trigger'] },
  })
  assert.ok(!/[+/=]/.test(encoded), 'the encoding is URL-safe')
  const json = gunzipSync(Buffer.from(encoded.replaceAll('-', '+').replaceAll('_', '/'), 'base64')).toString('utf8')
  assert.deepEqual(JSON.parse(json), {
    preset: false,
    scopes: { tenant: ['im:message:send_as_bot', 'im:resource'] },
    events: { items: { tenant: ['im.message.receive_v1'] } },
    callbacks: { items: ['card.action.trigger'] },
  })
})

test('验证链接参数：create 带 createOnly 与应用预设，repair 带 clientID 不带预设', () => {
  const begin = {
    verificationUriComplete: 'https://open.feishu.cn/page/launcher?unit=begin',
    deviceCode: 'd1',
    expiresInSeconds: 600,
    intervalSeconds: 5,
  }
  const createUrl = new URL(buildVerificationUrl(begin, {
    mode: 'create',
    source: 'yootun-agent',
    appName: '{user} 的助手',
    appDesc: '企业智能体',
    addons: { preset: false, scopes: { tenant: ['im:resource'] } },
  }))
  assert.equal(createUrl.host, 'open.feishu.cn')
  assert.equal(createUrl.searchParams.get('from'), 'sdk')
  assert.equal(createUrl.searchParams.get('source'), 'node-sdk/yootun-agent')
  assert.equal(createUrl.searchParams.get('tp'), 'sdk')
  assert.equal(createUrl.searchParams.get('createOnly'), 'true')
  assert.equal(createUrl.searchParams.get('name'), '{user} 的助手')
  assert.equal(createUrl.searchParams.get('desc'), '企业智能体')
  assert.ok(createUrl.searchParams.has('addons'))
  assert.equal(createUrl.searchParams.has('clientID'), false)

  const repairUrl = new URL(buildVerificationUrl(begin, {
    mode: 'repair',
    appId: 'cli_target',
    source: 'yootun-agent',
    appName: '不应出现',
    addons: { preset: false, scopes: { tenant: ['im:resource'] } },
  }))
  assert.equal(repairUrl.searchParams.get('clientID'), 'cli_target')
  assert.equal(repairUrl.searchParams.has('createOnly'), false)
  assert.equal(repairUrl.searchParams.has('name'), false)
  assert.equal(repairUrl.searchParams.has('desc'), false)
})

const SAFE_BASE = 'https://open.feishu.cn/page/launcher?from=sdk&source=node-sdk/yootun-agent&tp=sdk&addons=abc'

test('assertLauncherUrl 正反例', () => {
  // 正例：create（feishu 域）与 repair（lark 域、clientID 命中）。
  assertLauncherUrl(SAFE_BASE, { domain: 'feishu' })
  assertLauncherUrl('https://open.larksuite.com/page/launcher?tp=sdk&addons=abc&clientID=cli_ok', { domain: 'lark', appId: 'cli_ok' })

  // 反例：非 https、错主机、端口、凭据、tp 缺失 / 多值、addons 缺失 / 占位符。
  assert.throws(() => assertLauncherUrl('http://open.feishu.cn/page/launcher?tp=sdk&addons=abc', { domain: 'feishu' }), SetupError)
  assert.throws(() => assertLauncherUrl('https://evil.example/page/launcher?tp=sdk&addons=abc', { domain: 'feishu' }), SetupError)
  assert.throws(() => assertLauncherUrl('https://open.feishu.cn:8443/page/launcher?tp=sdk&addons=abc', { domain: 'feishu' }), SetupError)
  assert.throws(() => assertLauncherUrl('https://user:pass@open.feishu.cn/page/launcher?tp=sdk&addons=abc', { domain: 'feishu' }), SetupError)
  assert.throws(() => assertLauncherUrl('https://open.feishu.cn/page/launcher?addons=abc', { domain: 'feishu' }), SetupError)
  assert.throws(() => assertLauncherUrl('https://open.feishu.cn/page/launcher?tp=sdk&tp=web&addons=abc', { domain: 'feishu' }), SetupError)
  assert.throws(() => assertLauncherUrl('https://open.feishu.cn/page/launcher?tp=sdk', { domain: 'feishu' }), SetupError)
  assert.throws(() => assertLauncherUrl('https://open.feishu.cn/page/launcher?tp=sdk&addons={{payload}}', { domain: 'feishu' }), SetupError)
  assert.throws(() => assertLauncherUrl(`${SAFE_BASE}&clientID=cli_other`, { domain: 'feishu', appId: 'cli_ok' }), SetupError)
  assert.throws(() => assertLauncherUrl(`${SAFE_BASE}&clientID=cli_ok&clientID=cli_ok`, { domain: 'feishu', appId: 'cli_ok' }), SetupError)
  assert.throws(() => assertLauncherUrl(`${SAFE_BASE}&clientID=cli_ok&createOnly=true`, { domain: 'feishu', appId: 'cli_ok' }), SetupError)
})
