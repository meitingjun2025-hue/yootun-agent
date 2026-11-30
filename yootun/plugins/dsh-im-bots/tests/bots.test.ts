/**
 * 注册表插件行为测试（node --test，真实 agent 栈 + 假企微平台 + 假 credentials
 * 服务 + 假 webServer）：动态挂载与卸载、重载换实例、注册表原子写失败的凭据
 * 回滚、状态路由的响应矩阵（405/403/400/500）与响应不含 secret、displaced /
 * fatal 的落盘与恢复、规则提供者只出启用 bot、飞书目录条目经 FakeAdapter 挂载。
 * 运行：`pnpm --filter @yootun/dsh-im-bots test`。
 */
import assert from 'node:assert/strict'
import { mkdir, readFile, rm } from 'node:fs/promises'
import { test } from 'node:test'
import { Status } from '@deepseek-ai/cordis-plugin-im-core'
import { FakeAdapter, createTextMode } from '@deepseek-ai/cordis-plugin-im-core/testing'
import { catalog } from '../src/catalog.ts'
import { registryPath, readState, secretRefOf } from '../src/registry.ts'
import { IM_BOTS_DELETE_PATH, IM_BOTS_PATH, IM_STATUS_PATH } from '../src/routes.ts'
import {
  RouteResponse, boot, latestPlatform, openLatest, routeRequest, waitFor,
} from './support/host.ts'

/** The principal → secret credential reference of the default test binding. */
const REF = String(secretRefOf('wecom', 'aibot_demo'))

/** Read the status route body (fresh GET each call). */
async function statusBody(harness: Awaited<ReturnType<typeof boot>>): Promise<string> {
  const handler = harness.routes.get(IM_STATUS_PATH)
  assert.ok(handler !== undefined, 'the status route is not registered')
  const res = new RouteResponse()
  await handler(routeRequest({ method: 'GET' }), res)
  assert.equal(res.code, 200)
  return res.body
}

/** Read one bot row out of the status route (fresh GET each call). */
async function statusRow(harness: Awaited<ReturnType<typeof boot>>, id: string): Promise<Record<string, unknown>> {
  const payload = JSON.parse(await statusBody(harness)) as { bots: Record<string, unknown>[] }
  return payload.bots.find(row => row.id === id) ?? {}
}

/** Call one POST route with a JSON body and answer its status code. */
async function callRoute(harness: Awaited<ReturnType<typeof boot>>, path: string, body: unknown): Promise<{ code: number; body: string }> {
  const handler = harness.routes.get(path)
  assert.ok(handler !== undefined, `the route ${path} is not registered`)
  const res = new RouteResponse()
  await handler(routeRequest({ body }), res)
  return { code: res.code, body: res.body }
}

test('an enabled wecom bot mounts on boot, reports online and the provider emits its rule', async () => {
  const harness = await boot({
    records: [{ botId: 'aibot_demo' }],
    secrets: { [REF]: 'wecom-secret-1' },
  })
  try {
    const bot = await waitFor(() => harness.ctx.bots.find(candidate => candidate.id === 'wecom:aibot_demo'))
    openLatest(harness)
    await waitFor(() => bot.status === Status.ONLINE)
    assert.equal(bot.selfId, 'aibot_demo')
    // 订阅帧携带 credentials 解析出的 secret。
    assert.deepEqual(latestPlatform(harness).sent('aibot_subscribe').at(-1)?.body, { bot_id: 'aibot_demo', secret: 'wecom-secret-1' })

    // 状态路由：响应恰为契约字段集合，online，不含 secret。
    const row = await statusRow(harness, 'bot-w1')
    assert.deepEqual(Object.keys(row).sort(), ['enabled', 'id', 'label', 'platform', 'state'])
    assert.equal(row.state, 'online')
    assert.equal(row.enabled, true)
    const body = await statusBody(harness)
    assert.ok(!body.includes('wecom-secret-1'), 'the status route never echoes the secret')
    const platforms = (JSON.parse(body) as { platforms: { id: string; fields: { key: string; secret: boolean }[] }[] }).platforms
    const wecom = platforms.find(entry => entry.id === 'wecom')
    assert.deepEqual(wecom?.fields, [{ key: 'botId', secret: false }, { key: 'secret', secret: true }])

    // 规则提供者：启用 bot 一条规则，字段恰为契约集合，composition 是可部署默认值。
    const provider = harness.ctx.get('yootunImRules')
    assert.ok(provider !== undefined)
    assert.deepEqual(provider.list(), [{
      id: 'bot:aibot_demo',
      sources: ['yootun-all'],
      chats: [],
      users: [],
      scope: 'both',
      groupPolicy: 'mention',
      composition: { agentPreset: 'standard', provider: 'yootun', model: 'deepseek-v4-flash', cwd: harness.root },
      output: 'yootun-card',
      delivery: 'steer',
      sessionKey: 'conversation',
    }])
  } finally {
    await harness.close()
  }
})

test('the status route refuses wrong methods, untrusted remotes and non-empty bodies', async () => {
  const harness = await boot({ records: [{ botId: 'aibot_demo' }], secrets: { [REF]: 'wecom-secret-1' } })
  try {
    const handler = harness.routes.get(IM_STATUS_PATH)
    assert.ok(handler !== undefined)
    const notGet = new RouteResponse()
    await handler(routeRequest({ method: 'POST' }), notGet)
    assert.equal(notGet.code, 405)
    const remote = new RouteResponse()
    await handler({ method: 'GET', socket: { remoteAddress: '10.0.0.8' }, headers: {}, [Symbol.asyncIterator]: async function* () {} }, remote)
    assert.equal(remote.code, 403)
    const withBody = new RouteResponse()
    await handler({
      method: 'GET',
      socket: { remoteAddress: '127.0.0.1' },
      headers: {},
      [Symbol.asyncIterator]: async function* () { yield Buffer.from('{"x":1}') },
    }, withBody)
    assert.equal(withBody.code, 400)
    // 写路由同样拒绝非 POST。
    const upsert = harness.routes.get(IM_BOTS_PATH)
    assert.ok(upsert !== undefined)
    const notPost = new RouteResponse()
    await upsert(routeRequest({ method: 'GET' }), notPost)
    assert.equal(notPost.code, 405)
  } finally {
    await harness.close()
  }
})

test('disabling a bot unmounts it and re-enabling mounts a fresh instance with the new secret', async () => {
  const harness = await boot({ records: [{ botId: 'aibot_demo' }], secrets: { [REF]: 'wecom-secret-1' } })
  try {
    const first = await waitFor(() => harness.ctx.bots.find(candidate => candidate.id === 'wecom:aibot_demo'))
    openLatest(harness)
    await waitFor(() => first.status === Status.ONLINE)

    // 禁用（体不带 secret）：旧挂载销毁，规则提供者不再出规则。
    const disabled = await callRoute(harness, IM_BOTS_PATH, { id: 'bot-w1', platform: 'wecom', botId: 'aibot_demo', enabled: false })
    assert.equal(disabled.code, 200)
    await waitFor(() => !harness.ctx.bots.some(candidate => candidate.id === 'wecom:aibot_demo'))
    const row = await statusRow(harness, 'bot-w1')
    assert.equal(row.enabled, false)
    assert.equal(row.state, 'offline')
    const provider = harness.ctx.get('yootunImRules')
    assert.ok(provider !== undefined)
    assert.deepEqual(provider.list(), [])
    assert.equal(harness.credentials.values.get(REF), 'wecom-secret-1', 'disabling keeps the stored credential')

    // 重新启用并换 secret：旧实例销毁，新实例以新 secret 订阅。
    const enabled = await callRoute(harness, IM_BOTS_PATH, { id: 'bot-w1', platform: 'wecom', botId: 'aibot_demo', secret: 'wecom-secret-2', enabled: true })
    assert.equal(enabled.code, 200)
    await waitFor(() => {
      const current = harness.ctx.bots.find(candidate => candidate.id === 'wecom:aibot_demo')
      return current !== undefined && current !== first
    })
    openLatest(harness)
    await waitFor(() => harness.ctx.bots.find(candidate => candidate.id === 'wecom:aibot_demo')?.status === Status.ONLINE)
    assert.deepEqual(latestPlatform(harness).sent('aibot_subscribe').at(-1)?.body, { bot_id: 'aibot_demo', secret: 'wecom-secret-2' })
    assert.equal(harness.credentials.values.get(REF), 'wecom-secret-2')
  } finally {
    await harness.close()
  }
})

test('an invalid upsert body is rejected with 400 and writes nothing', async () => {
  const harness = await boot({ records: [{ botId: 'aibot_demo' }], secrets: { [REF]: 'wecom-secret-1' } })
  try {
    for (const body of [
      { platform: 'unknown', botId: 'p', secret: 's' },
      { platform: 'wecom', secret: 's' },
      { platform: 'wecom', botId: '', secret: 's' },
      { platform: 'wecom', botId: 'p' },
      { id: 'missing-id', platform: 'wecom', botId: 'p', secret: 's' },
    ]) {
      const verdict = await callRoute(harness, IM_BOTS_PATH, body)
      assert.equal(verdict.code, 400, `body ${JSON.stringify(body)} should be rejected`)
      assert.deepEqual(JSON.parse(verdict.body), { status: 'error', reason: 'invalid_request' })
    }
    // 重绑同一主键（体不带 id）就地更新既有记录，不产生第二条绑定。
    const rebind = await callRoute(harness, IM_BOTS_PATH, { platform: 'wecom', botId: 'aibot_demo', secret: 'wecom-secret-1', label: 'Demo' })
    assert.equal(rebind.code, 200)
    assert.equal((JSON.parse(rebind.body) as { bot: { id: string } }).bot.id, 'bot-w1')
    const provider = harness.ctx.get('yootunImRules')
    assert.ok(provider !== undefined)
    assert.deepEqual(provider.list().map(rule => rule.id), ['bot:aibot_demo'])
  } finally {
    await harness.close()
  }
})

test('a failed registry write rolls the just-stored credential back', async () => {
  const harness = await boot({ records: [{ botId: 'aibot_demo' }], secrets: { [REF]: 'wecom-secret-1' } })
  try {
    // 让注册表文件不可写（路径变成目录）：凭据已写、注册表提交失败 → 回滚 unset。
    await rm(registryPath(harness.home))
    await mkdir(registryPath(harness.home))
    const verdict = await callRoute(harness, IM_BOTS_PATH, { platform: 'wecom', botId: 'aibot_new', secret: 'wecom-secret-9', label: 'New' })
    assert.equal(verdict.code, 500)
    assert.deepEqual(JSON.parse(verdict.body), { status: 'error', reason: 'internal_error' })
    assert.equal(harness.credentials.values.has(String(secretRefOf('wecom', 'aibot_new'))), false, 'the rolled-back credential is unset')
    assert.equal(harness.credentials.values.get(REF), 'wecom-secret-1', 'the untouched binding keeps its credential')
  } finally {
    await harness.close()
  }
})

test('a displaced kick latches into the state file and a reload clears it', async () => {
  const harness = await boot({ records: [{ botId: 'aibot_demo' }], secrets: { [REF]: 'wecom-secret-1' } })
  try {
    const bot = await waitFor(() => harness.ctx.bots.find(candidate => candidate.id === 'wecom:aibot_demo'))
    openLatest(harness)
    await waitFor(() => bot.status === Status.ONLINE)

    // 被另一部署踢下线：路由五态 displaced，state.json 落盘。
    latestPlatform(harness).kick()
    await waitFor(async () => (await statusRow(harness, 'bot-w1')).state === 'displaced')
    const row = await statusRow(harness, 'bot-w1')
    assert.match(String(row.reason), /taken over by another deployment/u)
    assert.ok(typeof row.lastErrorAt === 'string')
    await waitFor(async () => (await readState(harness.home)).bots['bot-w1']?.state)
    const latched = await readState(harness.home)
    assert.equal(latched.bots['bot-w1']?.state, 'displaced')

    // 重载（重新启用）：新挂载上线即清除告警落盘。
    const verdict = await callRoute(harness, IM_BOTS_PATH, { id: 'bot-w1', platform: 'wecom', botId: 'aibot_demo', secret: 'wecom-secret-1', enabled: true })
    assert.equal(verdict.code, 200)
    openLatest(harness)
    await waitFor(() => harness.ctx.bots.find(candidate => candidate.id === 'wecom:aibot_demo')?.status === Status.ONLINE)
    await waitFor(async () => (await statusRow(harness, 'bot-w1')).state === 'online')
    await waitFor(async () => (await readState(harness.home)).bots['bot-w1'] === undefined)
    const cleared = await readState(harness.home)
    assert.equal(cleared.bots['bot-w1'], undefined)
  } finally {
    await harness.close()
  }
})

test('a refused credential latches fatal into the state file', async () => {
  const harness = await boot({ records: [{ botId: 'aibot_demo' }], secrets: { [REF]: 'bad-secret' } })
  try {
    // 平台实例随适配器连接创建；先等它出现，再挂订阅回执故障，然后才放行 open。
    await waitFor(() => harness.platforms.length > 0)
    const platform = harness.platforms.at(-1)
    assert.ok(platform !== undefined)
    platform.setSubscribeError(40014, 'invalid secret')
    openLatest(harness)
    await waitFor(async () => (await statusRow(harness, 'bot-w1')).state === 'fatal')
    const row = await statusRow(harness, 'bot-w1')
    assert.ok(!String(row.reason).includes('bad-secret'), 'the reason never carries the secret')
    const latched = await readState(harness.home)
    assert.equal(latched.bots['bot-w1']?.state, 'fatal')
  } finally {
    await harness.close()
  }
})

test('an enabled bot whose credential does not resolve mounts fatal', async () => {
  const harness = await boot({ records: [{ botId: 'aibot_demo' }] })
  try {
    await waitFor(async () => (await statusRow(harness, 'bot-w1')).state === 'fatal')
    assert.ok(harness.ctx.bots.every(candidate => candidate.id !== 'wecom:aibot_demo'))
    const latched = await readState(harness.home)
    assert.equal(latched.bots['bot-w1']?.state, 'fatal')
  } finally {
    await harness.close()
  }
})

test('delete removes the record, unsets the credential and unmounts the bot', async () => {
  const harness = await boot({ records: [{ botId: 'aibot_demo' }], secrets: { [REF]: 'wecom-secret-1' } })
  try {
    const bot = await waitFor(() => harness.ctx.bots.find(candidate => candidate.id === 'wecom:aibot_demo'))
    openLatest(harness)
    await waitFor(() => bot.status === Status.ONLINE)
    const verdict = await callRoute(harness, IM_BOTS_DELETE_PATH, { id: 'bot-w1' })
    assert.equal(verdict.code, 200)
    await waitFor(() => !harness.ctx.bots.some(candidate => candidate.id === 'wecom:aibot_demo'))
    assert.equal(harness.credentials.values.size, 0)
    const payload = JSON.parse(await statusBody(harness)) as { bots: unknown[] }
    assert.deepEqual(payload.bots, [])
    const registry = JSON.parse(await readFile(registryPath(harness.home), 'utf8')) as { bots: unknown[] }
    assert.deepEqual(registry.bots, [])
    // 幂等：再删一次同 id 仍然 200。
    const again = await callRoute(harness, IM_BOTS_DELETE_PATH, { id: 'bot-w1' })
    assert.equal(again.code, 200)
  } finally {
    await harness.close()
  }
})

test('the lark catalog entry mounts the adapter for feishu bindings', async () => {
  const larkRef = secretRefOf('lark', 'cli_demo')
  const original = catalog.lark
  if (original === undefined) throw new Error('the lark catalog entry is missing')
  catalog.lark = { impl: FakeAdapter, config: () => ({ modes: { text: createTextMode() } }), fields: original.fields }
  try {
    const harness = await boot({
      records: [{ id: 'bot-f1', platform: 'lark', appId: 'cli_demo', secretRef: secretRefOf('lark', 'cli_demo'), label: 'Feishu', composition: undefined }],
      secrets: { [String(larkRef)]: 'lark-secret-1' },
    })
    try {
      const fake = await waitFor(() => harness.ctx.bots.find(candidate => candidate instanceof FakeAdapter))
      assert.equal(fake.id, 'fake:bot')
      await waitFor(() => fake.status === Status.ONLINE)
      const row = await statusRow(harness, 'bot-f1')
      assert.equal(row.platform, 'lark')
      assert.equal(row.state, 'online')
      const provider = harness.ctx.get('yootunImRules')
      assert.ok(provider !== undefined)
      assert.deepEqual(provider.list().map(rule => rule.id), ['bot:cli_demo'])
    } finally {
      await harness.close()
    }
  } finally {
    catalog.lark = original
  }
})

test('a registry seeded with enabled and disabled bots boots only the enabled one', async () => {
  const harness = await boot({
    records: [
      { botId: 'aibot_demo' },
      { id: 'bot-w2', platform: 'wecom', botId: 'aibot_off', secretRef: secretRefOf('wecom', 'aibot_off'), label: 'Off', enabled: false, composition: undefined },
    ],
    secrets: { [REF]: 'wecom-secret-1' },
  })
  try {
    const bot = await waitFor(() => harness.ctx.bots.find(candidate => candidate.id === 'wecom:aibot_demo'))
    openLatest(harness)
    await waitFor(() => bot.status === Status.ONLINE)
    assert.ok(harness.ctx.bots.every(candidate => candidate.id !== 'wecom:aibot_off'))
    const provider = harness.ctx.get('yootunImRules')
    assert.ok(provider !== undefined)
    assert.deepEqual(provider.list().map(rule => rule.id), ['bot:aibot_demo'])
    const off = await statusRow(harness, 'bot-w2')
    assert.equal(off.enabled, false)
    assert.equal(off.state, 'offline')
  } finally {
    await harness.close()
  }
})

test('the seeded registry file keeps its schema after a route-driven upsert', async () => {
  const harness = await boot({ records: [{ botId: 'aibot_demo' }], secrets: { [REF]: 'wecom-secret-1' } })
  try {
    const verdict = await callRoute(harness, IM_BOTS_PATH, { platform: 'wecom', botId: 'aibot_second', secret: 's2', label: 'Second', enabled: false })
    assert.equal(verdict.code, 200)
    const created = JSON.parse(verdict.body) as { bot: { id: string } }
    assert.match(created.bot.id, /^bot-/u)
    const registry = JSON.parse(await readFile(registryPath(harness.home), 'utf8')) as { schemaVersion: number; bots: { id: string }[] }
    assert.equal(registry.schemaVersion, 1)
    assert.deepEqual(registry.bots.map(record => record.id).sort(), ['bot-w1', created.bot.id].sort())
  } finally {
    await harness.close()
  }
})
