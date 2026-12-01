/**
 * 手动绑定校验用例（node --test）：token 换取与机器人信息两步的成功形态、
 * 平台 code 的失败归类（invalid_credentials / bot_unavailable）、传输与非
 * JSON 故障的 verify_failed 收敛、token 不进错误消息。传输用受控替身。
 * 运行：`pnpm --filter @yootun/dsh-im-feishu-setup test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { verifyFeishuApp } from '../src/verify.ts'
import { SetupError } from '../src/errors.ts'

/** One scripted endpoint answer. */
interface ScriptedAnswer {
  status: number
  body: string
}

/** A transport recording calls and answering per URL path. */
class VerifyScript {
  readonly calls: { url: string; authorization?: string | undefined; timeout?: number | undefined }[] = []
  token: ScriptedAnswer = { status: 200, body: '{"code":0,"tenant_access_token":"t-secret","expire":7200}' }
  bot: ScriptedAnswer = { status: 200, body: '{"code":0,"bot":{"app_name":"Demo App","open_id":"ou_1","activate_status":1}}' }
  throwOnToken = false
  throwOnBot = false

  readonly transport = (async (url: string, config: { method: string; headers?: Record<string, string>; timeout?: number }): Promise<Response> => {
    this.calls.push({ url, authorization: config.headers?.Authorization, timeout: config.timeout })
    if (url.includes('tenant_access_token')) {
      if (this.throwOnToken) throw new Error('dns exploded')
      return new Response(this.token.body, { status: this.token.status })
    }
    if (this.throwOnBot) throw new Error('tls exploded')
    return new Response(this.bot.body, { status: this.bot.status })
  }) as (url: string, config: { method: string; data?: unknown; headers?: Record<string, string>; timeout?: number; signal?: AbortSignal }) => Promise<Response>
}

const OPTIONS = { appId: 'cli_manual', secret: 'sec-manual', domain: 'feishu' as const, timeoutMs: 15_000 }

test('成功形态：应用名、open_id 与 activate_status 投影，token 只出现在第二个请求头', async () => {
  const script = new VerifyScript()
  const answer = await verifyFeishuApp(script.transport, OPTIONS)
  assert.deepEqual(answer, { appId: 'cli_manual', name: 'Demo App', openId: 'ou_1', activated: true })
  assert.equal(script.calls.length, 2)
  assert.equal(script.calls[0]?.url, 'https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal')
  assert.equal(script.calls[1]?.url, 'https://open.feishu.cn/open-apis/bot/v3/info/')
  assert.equal(script.calls[1]?.authorization, 'Bearer t-secret')
  assert.equal(script.calls[0]?.timeout, 15_000, 'the token request carries the timeout as the ctx.http config')
  assert.equal(script.calls[1]?.timeout, 15_000, 'the bot request carries the timeout as the ctx.http config')
})

test('activate_status 2 投影为未启用；bot_name 兜底应用名', async () => {
  const script = new VerifyScript()
  script.bot = { status: 200, body: '{"code":0,"bot":{"bot_name":"Bot Name","activate_status":2}}' }
  const answer = await verifyFeishuApp(script.transport, OPTIONS)
  assert.deepEqual(answer, { appId: 'cli_manual', name: 'Bot Name', activated: false })
})

test('token 步的平台 code 归类 invalid_credentials 并携带平台 code', async () => {
  const script = new VerifyScript()
  script.token = { status: 200, body: '{"code":10003,"msg":"invalid app_id"}' }
  await assert.rejects(
    verifyFeishuApp(script.transport, OPTIONS),
    (error: unknown) => error instanceof SetupError && error.kind === 'verify'
      && error.reason === 'invalid_credentials' && error.platformCode === 10003,
  )
})

test('bot 步的平台 code 归类 bot_unavailable', async () => {
  const script = new VerifyScript()
  script.bot = { status: 200, body: '{"code":230001,"msg":"bot ability missing"}' }
  await assert.rejects(
    verifyFeishuApp(script.transport, OPTIONS),
    (error: unknown) => error instanceof SetupError && error.reason === 'bot_unavailable' && error.platformCode === 230001,
  )
})

test('传输故障与非 JSON 体收敛为 verify_failed，原文不进错误消息', async () => {
  const transport = new VerifyScript()
  transport.throwOnToken = true
  await assert.rejects(
    verifyFeishuApp(transport.transport, OPTIONS),
    (error: unknown) => error instanceof SetupError && error.reason === 'verify_failed' && !error.message.includes('dns'),
  )

  const nonJson = new VerifyScript()
  nonJson.token = { status: 200, body: '<gateway error>' }
  await assert.rejects(
    verifyFeishuApp(nonJson.transport, OPTIONS),
    (error: unknown) => error instanceof SetupError && error.reason === 'verify_failed' && !error.message.includes('gateway'),
  )

  const missing = new VerifyScript()
  missing.token = { status: 200, body: '{"code":0}' }
  await assert.rejects(
    verifyFeishuApp(missing.transport, OPTIONS),
    (error: unknown) => error instanceof SetupError && error.reason === 'verify_failed',
  )
})

test('超时故障（Http.Error 同形拒绝）收敛为 verify_failed，超时原文不进错误消息', async () => {
  const timingOut = (async () => {
    throw Object.assign(new Error('request timeout'), { name: 'HttpError', code: 'TIMEOUT' })
  }) as Parameters<typeof verifyFeishuApp>[0]
  await assert.rejects(
    verifyFeishuApp(timingOut, OPTIONS),
    (error: unknown) => error instanceof SetupError && error.reason === 'verify_failed' && !error.message.includes('request timeout'),
  )
})
