/**
 * 注册表插件行为测试（node --test，真实 agent 栈 + 假企微平台 + 假 credentials
 * 服务 + 假 webServer）：动态挂载与卸载、重载换实例、注册表原子写失败的凭据
 * 回滚、状态路由的响应矩阵（405/403/400/500）与响应不含 secret、displaced /
 * fatal 的落盘与恢复、规则提供者只出启用 bot、飞书目录条目经 FakeAdapter 挂载。
 * 运行：`pnpm --filter @yootun/dsh-im-bots test`。
 */
import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Status, h, type Bot } from '@deepseek-ai/cordis-plugin-im-core'
import { FakeAdapter, createTextMode } from '@deepseek-ai/cordis-plugin-im-core/testing'
import { getOrCreateAnonymousUserId } from '@deepseek-ai/dsh-anonymous-user-id'
import { catalog, catalogPlatforms, type CatalogEntry } from '../src/catalog.ts'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import type { ImChatKey, ImMessageEvent, ImMessageKey, ImOutcome, ImSourceId } from '@deepseek-ai/dsh-im'
import { readRegistry, registryPath, readState, secretRefOf, statePath } from '../src/registry.ts'
import { IM_BOTS_DELETE_PATH, IM_BOTS_PATH, IM_STATUS_PATH } from '../src/routes.ts'
import { WorkbenchMcpError } from '@yootun/dsh-workbench-mcp'
import {
  FakeWorkbenchConnector, RouteResponse, boot, latestPlatform, openLatest, routeRequest, waitFor,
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

    // 状态路由：响应恰为契约字段集合（principal 为 M4 增补的主键投影），online，不含 secret。
    const row = await statusRow(harness, 'bot-w1')
    assert.deepEqual(Object.keys(row).sort(), ['defaultCwd', 'enabled', 'id', 'label', 'platform', 'principal', 'state'])
    assert.equal(row.defaultCwd, join(harness.root, 'yootun', 'im', 'workspace', 'wecom', 'aibot_demo'))
    assert.equal(row.principal, 'aibot_demo')
    assert.equal(row.state, 'online')
    assert.equal(row.enabled, true)
    const body = await statusBody(harness)
    assert.ok(!body.includes('wecom-secret-1'), 'the status route never echoes the secret')
    const platforms = (JSON.parse(body) as { platforms: { id: string; fields: { key: string; secret: boolean }[] }[] }).platforms
    const wecom = platforms.find(entry => entry.id === 'wecom')
    assert.deepEqual(wecom?.fields, [{ key: 'botId', secret: false }, { key: 'secret', secret: true }])

    // 规则提供者：启用 bot 一条规则，字段恰为契约集合，composition 是可部署默认值
    // （cwd 缺省解析为 IM 工作区目录，不是 $DSH_HOME 根）。规则按 bot 匹配（目录表
    // 派生的平台 bot id）、来源通配，不依赖准入来源 id。
    const provider = harness.ctx.get('yootunImRules')
    assert.ok(provider !== undefined)
    assert.deepEqual(provider.list(), [{
      id: 'bot:aibot_demo',
      sources: ['*'],
      bots: ['wecom:aibot_demo'],
      chats: [],
      users: [],
      scope: 'both',
      groupPolicy: 'mention',
      composition: { agentPreset: 'standard', provider: 'yootun', model: 'deepseek-v4-flash', cwd: join(harness.root, 'yootun', 'im', 'workspace', 'wecom', 'aibot_demo'), restrict: { deny: ['ask_user_question'] } },
      output: 'yootun-card',
      approval: 'inherit',
      delivery: 'steer',
      sessionKey: 'conversation',
    }])
  } finally {
    await harness.close()
  }
})

test('unloading waits for a boot mount held in credential resolution and removes the temporary root', async () => {
  const harness = await boot({
    records: [{ botId: 'aibot_demo' }],
    secrets: { [REF]: 'wecom-secret-1' },
  })
  let releaseMount: () => void = () => {}
  harness.credentials.resolveBarrier = new Promise<void>(resolve => { releaseMount = resolve })
  try {
    const workspaceDir = join(harness.root, 'yootun', 'im', 'workspace', 'wecom', 'aibot_demo')
    // 启动目录创建完成后，首装配同步进入挂载并停在凭据解析屏障内；
    // 此时关闭，卸载必须等启动收口。
    await waitFor(async () => {
      try {
        await stat(workspaceDir)
        return true
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        return false
      }
    })
    const closing = harness.close()
    const settledEarly = await Promise.race([
      closing.then(() => true, () => true),
      (async () => {
        for (let turn = 0; turn < 20; turn++) await new Promise(resolve => setTimeout(resolve, 0))
        return false
      })(),
    ])
    assert.equal(settledEarly, false, 'unload must not settle while the boot mount is still held')
    releaseMount()
    await closing
    await assert.rejects(stat(harness.root))
  } finally {
    releaseMount()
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

test('a failed registry write rolls the just-stored credential back and logs the internal failure', async () => {
  const harness = await boot({ records: [{ botId: 'aibot_demo' }], secrets: { [REF]: 'wecom-secret-1' } })
  try {
    // 让注册表目录只读（读仍可）：凭据已写、注册表提交失败 → 回滚 unset。
    await chmod(harness.home, 0o500)
    const verdict = await callRoute(harness, IM_BOTS_PATH, { platform: 'wecom', botId: 'aibot_new', secret: 'wecom-secret-9', label: 'New' })
    assert.equal(verdict.code, 500)
    assert.deepEqual(JSON.parse(verdict.body), { status: 'error', reason: 'internal_error' })
    assert.equal(harness.credentials.values.has(String(secretRefOf('wecom', 'aibot_new'))), false, 'the rolled-back credential is unset')
    assert.equal(harness.credentials.values.get(REF), 'wecom-secret-1', 'the untouched binding keeps its credential')
    // 内部故障有日志可排障（bot 身份入日志；凭据回滚失败只记错误名）。
    const logged = harness.errors.map(args => args.map(String).join(' '))
    assert.ok(logged.some(line => line.includes('the registry commit') && line.includes('aibot_new')), 'the commit failure is logged')
  } finally {
    await chmod(harness.home, 0o700)
    await harness.close()
  }
})

test('a failing precheck read answers 500 and logs the read failure', async () => {
  const harness = await boot({ records: [{ botId: 'aibot_demo' }], secrets: { [REF]: 'wecom-secret-1' } })
  try {
    // bots.json 变成目录：预检 readRegistry 读失败 → 500，凭据侧零写入，日志可排障。
    await rm(registryPath(harness.home))
    await mkdir(registryPath(harness.home))
    const verdict = await callRoute(harness, IM_BOTS_PATH, { platform: 'wecom', botId: 'aibot_new', secret: 'wecom-secret-9', label: 'New' })
    assert.equal(verdict.code, 500)
    assert.deepEqual(JSON.parse(verdict.body), { status: 'error', reason: 'internal_error' })
    assert.equal(harness.credentials.values.size, 1, 'no credential was written')
    const logged = harness.errors.map(args => args.map(String).join(' '))
    assert.ok(logged.some(line => line.includes('the upsert precheck read') && line.includes('aibot_new')), 'the read failure is logged')
  } finally {
    await harness.close()
  }
})

test('a delete whose credential unset fails answers 500, keeps the record and logs without the error text', async () => {
  const harness = await boot({ records: [{ botId: 'aibot_demo' }], secrets: { [REF]: 'wecom-secret-1' } })
  try {
    const bot = await waitFor(() => harness.ctx.bots.find(candidate => candidate.id === 'wecom:aibot_demo'))
    openLatest(harness)
    await waitFor(() => bot.status === Status.ONLINE)
    // 凭据 unset 故障：删除以 500 收敛，记录与挂载保留（可重试），日志只记错误名。
    harness.credentials.failUnset = new TypeError('credential store read-only')
    const verdict = await callRoute(harness, IM_BOTS_DELETE_PATH, { id: 'bot-w1' })
    assert.equal(verdict.code, 500)
    assert.deepEqual(JSON.parse(verdict.body), { status: 'error', reason: 'internal_error' })
    assert.equal((await statusRow(harness, 'bot-w1')).state, 'online', 'the bot stays mounted')
    assert.equal(harness.credentials.values.get(REF), 'wecom-secret-1', 'the credential stays stored')
    const logged = harness.errors.map(args => args.map(String).join(' '))
    assert.ok(logged.some(line => line.includes('unbinding the credential') && line.includes('TypeError')), 'the unset failure is logged by name')
    assert.ok(!logged.some(line => line.includes('credential store read-only')), 'the credential-service error text never enters the log')
  } finally {
    await harness.close()
  }
})

test('changing the principal of a record without a secret is rejected and changes nothing', async () => {
  const secondRef = String(secretRefOf('wecom', 'aibot_second'))
  const harness = await boot({
    records: [
      { botId: 'aibot_demo' },
      { id: 'bot-w2', platform: 'wecom', botId: 'aibot_second', secretRef: secretRefOf('wecom', 'aibot_second'), label: 'Second', enabled: false, composition: undefined },
    ],
    secrets: { [REF]: 'wecom-secret-1', [secondRef]: 'wecom-secret-2' },
  })
  try {
    // 换主键且不带 secret：提交会落一个解析不到的 secretRef，预检拒绝（400）。
    const verdict = await callRoute(harness, IM_BOTS_PATH, { id: 'bot-w2', platform: 'wecom', botId: 'aibot_demo' })
    assert.equal(verdict.code, 400)
    assert.deepEqual(JSON.parse(verdict.body), { status: 'error', reason: 'invalid_request' })
    const registry = JSON.parse(await readFile(registryPath(harness.home), 'utf8')) as { bots: { id: string; botId?: string }[] }
    assert.equal(registry.bots.find(record => record.id === 'bot-w2')?.botId, 'aibot_second', 'the record keeps its principal')
    assert.equal(harness.credentials.values.get(secondRef), 'wecom-secret-2', 'the credential stays in place')
  } finally {
    await harness.close()
  }
})

test('concurrent binds of one principal serialize into a single record with a paired credential', async () => {
  const harness = await boot({ slowSetMs: 25 })
  try {
    // 无种子记录：创建（set 延迟 25ms 强制交错）与重绑并发发出。预检在写串行链内，
    // 重绑读到创建已提交的记录并就地更新；链外预检会各自创建，落两条同主键记录。
    const create = callRoute(harness, IM_BOTS_PATH, { platform: 'wecom', botId: 'aibot_race', secret: 'wecom-secret-1', label: 'from-create' })
    const rebind = callRoute(harness, IM_BOTS_PATH, { platform: 'wecom', botId: 'aibot_race', secret: 'wecom-secret-2', label: 'from-rebind' })
    const [created, rebound] = await Promise.all([create, rebind])
    assert.equal(created.code, 200)
    assert.equal(rebound.code, 200)
    assert.equal(
      (JSON.parse(rebound.body) as { bot: { id: string } }).bot.id,
      (JSON.parse(created.body) as { bot: { id: string } }).bot.id,
      'the rebind updates the created record in place',
    )
    const registry = JSON.parse(await readFile(registryPath(harness.home), 'utf8')) as { bots: { botId?: string; label: string }[] }
    const bindings = registry.bots.filter(record => record.botId === 'aibot_race')
    assert.equal(bindings.length, 1, 'the principal carries exactly one record')
    // label 与凭据成对落盘（串行提交，不存在一半来自先到、一半来自后到）。
    const label = bindings[0]?.label
    const credential = harness.credentials.values.get(String(secretRefOf('wecom', 'aibot_race')))
    const paired = (label === 'from-create' && credential === 'wecom-secret-1')
      || (label === 'from-rebind' && credential === 'wecom-secret-2')
    assert.ok(paired, `the committed label ${JSON.stringify(label)} and credential pair together`)
  } finally {
    await harness.close()
  }
})

test('config defaults fill rule compositions and registry overrides still win', async () => {
  const overRef = String(secretRefOf('wecom', 'aibot_over'))
  const harness = await boot({
    records: [
      { botId: 'aibot_demo' },
      { id: 'bot-w3', platform: 'wecom', botId: 'aibot_over', secretRef: secretRefOf('wecom', 'aibot_over'), label: 'Over', enabled: true, composition: { model: 'registry-model', cwd: '/opt/over' } },
    ],
    secrets: { [REF]: 'wecom-secret-1', [overRef]: 'wecom-secret-over' },
    config: { defaultModel: 'mock-large', defaultAgentPreset: 'im' },
  })
  try {
    const provider = harness.ctx.get('yootunImRules')
    assert.ok(provider !== undefined)
    const rules = provider.list()
    assert.deepEqual(rules.map(rule => rule.id).sort(), ['bot:aibot_demo', 'bot:aibot_over'])
    // 无覆写的记录取 Config 默认值；有覆写的字段以注册表为准，其余取 Config 默认值。
    const demo = rules.find(rule => rule.id === 'bot:aibot_demo')
    assert.deepEqual(demo?.composition, {
      agentPreset: 'im', provider: 'yootun', model: 'mock-large',
      cwd: join(harness.root, 'yootun', 'im', 'workspace', 'wecom', 'aibot_demo'),
      // 默认撤走 ask_user_question：聊天里没有用户问答的应答者，轮次会卡在占位卡。
      restrict: { deny: ['ask_user_question'] },
    })
    const over = rules.find(rule => rule.id === 'bot:aibot_over')
    assert.deepEqual(over?.composition, { agentPreset: 'im', provider: 'yootun', model: 'registry-model', cwd: '/opt/over', restrict: { deny: ['ask_user_question'] } })
  } finally {
    await harness.close()
  }
})

test('rule compositions follow the agentDefaultModel selection when the record has no model override', async () => {
  const overRef = secretRefOf('wecom', 'aibot_over')
  const providerOnlyRef = secretRefOf('wecom', 'aibot_prov')
  const harness = await boot({
    records: [
      { botId: 'aibot_demo' },
      { id: 'bot-w3', platform: 'wecom', botId: 'aibot_over', secretRef: overRef, label: 'Over', enabled: true, composition: { model: 'registry-model' } },
      { id: 'bot-w4', platform: 'wecom', botId: 'aibot_prov', secretRef: providerOnlyRef, label: 'Prov', enabled: true, composition: { provider: 'only-provider' } },
    ],
    secrets: { [REF]: 'wecom-secret-1', [String(overRef)]: 'wecom-secret-over', [String(providerOnlyRef)]: 'wecom-secret-prov' },
    config: { defaultModel: 'mock-large', defaultProvider: 'config-provider' },
    defaultModelSelection: { provider: 'dsh-default', model: 'dsh-model' },
  })
  try {
    const provider = harness.ctx.get('yootunImRules')
    assert.ok(provider !== undefined)
    const rules = provider.list()
    // 无 model 覆写：provider/model 都跟随 DSH 默认选择。
    const demo = rules.find(rule => rule.id === 'bot:aibot_demo')
    assert.equal(demo?.composition.model, 'dsh-model')
    assert.equal(demo?.composition.provider, 'dsh-default')
    // 有 model 覆写：维持现状口径（provider 缺省用部署 Config，model 用覆写）。
    const over = rules.find(rule => rule.id === 'bot:aibot_over')
    assert.equal(over?.composition.model, 'registry-model')
    assert.equal(over?.composition.provider, 'config-provider')
    // 仅 provider 覆写：provider 保留覆写，model 跟随 DSH 默认。
    const prov = rules.find(rule => rule.id === 'bot:aibot_prov')
    assert.equal(prov?.composition.provider, 'only-provider')
    assert.equal(prov?.composition.model, 'dsh-model')
  } finally {
    await harness.close()
  }
})

test('the status route carries the overrides verbatim, the workspaceDir and omits empty overrides', async () => {
  const overRef = secretRefOf('wecom', 'aibot_over')
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'yootun-im-bots-root-'))
  const harness = await boot({
    records: [
      { botId: 'aibot_demo' },
      { id: 'bot-w3', platform: 'wecom', botId: 'aibot_over', secretRef: overRef, label: 'Over', enabled: true, composition: { provider: 'openai', model: 'gpt-x', cwd: '/opt/over' } },
    ],
    secrets: { [REF]: 'wecom-secret-1', [String(overRef)]: 'wecom-secret-over' },
    config: { defaultCwd: workspaceRoot },
  })
  try {
    const payload = JSON.parse(await statusBody(harness)) as {
      workspaceDir?: string
      bots: { id: string; defaultCwd?: string; composition?: Record<string, string> }[]
    }
    // workspaceDir：配置了 defaultCwd 的部署回传该目录。
    assert.equal(payload.workspaceDir, workspaceRoot)
    // defaultCwd 是派生默认目录，与记录覆写无关。
    assert.equal(payload.bots.find(row => row.id === 'bot-w1')?.defaultCwd, join(workspaceRoot, 'wecom', 'aibot_demo'))
    assert.equal(payload.bots.find(row => row.id === 'bot-w3')?.defaultCwd, join(workspaceRoot, 'wecom', 'aibot_over'))
    // 覆写原样回传；无覆写的行省略 composition 键。
    const demo = payload.bots.find(row => row.id === 'bot-w1')
    assert.equal(demo?.composition, undefined)
    const over = payload.bots.find(row => row.id === 'bot-w3')
    assert.deepEqual(over?.composition, { provider: 'openai', model: 'gpt-x', cwd: '/opt/over' })
  } finally {
    await harness.close()
    await rm(workspaceRoot, { recursive: true, force: true })
  }
})

test('updating the composition needs no secret and {} clears every override', async () => {
  const harness = await boot({ records: [{ botId: 'aibot_demo' }], secrets: { [REF]: 'wecom-secret-1' } })
  try {
    // 更新 composition：不带 secret（更新既有记录语义），label / enabled 原样回传。
    const updated = await callRoute(harness, IM_BOTS_PATH, {
      id: 'bot-w1', platform: 'wecom', botId: 'aibot_demo', label: 'Demo', enabled: true,
      composition: { provider: 'openai', model: 'gpt-x', cwd: '/opt/new' },
    })
    assert.equal(updated.code, 200)
    const row = await statusRow(harness, 'bot-w1')
    assert.deepEqual(row.composition, { provider: 'openai', model: 'gpt-x', cwd: '/opt/new' })
    // 存储凭据不受影响（更新不需 secret）。
    assert.equal(harness.credentials.values.get(REF), 'wecom-secret-1')

    // 空 composition：清空全部覆写（行回到无覆写，composition 键省略）。
    const cleared = await callRoute(harness, IM_BOTS_PATH, {
      id: 'bot-w1', platform: 'wecom', botId: 'aibot_demo', label: 'Demo', enabled: true,
      composition: {},
    })
    assert.equal(cleared.code, 200)
    const clearedRow = await statusRow(harness, 'bot-w1')
    assert.equal(clearedRow.composition, undefined)
    assert.equal(harness.credentials.values.get(REF), 'wecom-secret-1')
  } finally {
    await harness.close()
  }
})

test('a schemaVersion-1 registry record without composition loads, mounts and keeps the fallback defaults', async () => {
  // 旧注册表（飞书扫码绑定记录，无 composition）：加载、挂载、规则缺省回落、
  // 状态行不带 composition 键——新版本下旧行为全部保留。
  const larkRef = secretRefOf('lark', 'cli_legacy')
  const harness = await boot({
    records: [{
      id: 'bot-legacy',
      platform: 'lark',
      appId: 'cli_legacy',
      secretRef: secretRefOf('lark', 'cli_legacy'),
      label: 'Legacy App',
      enabled: false,
      createdAt: '2026-11-30T00:00:00.000Z',
    }],
    secrets: { [String(larkRef)]: 'legacy-secret' },
  })
  try {
    const registry = JSON.parse(await readFile(registryPath(harness.home), 'utf8')) as { schemaVersion: number; bots: { id: string; composition?: unknown }[] }
    assert.equal(registry.schemaVersion, 1)
    assert.equal(registry.bots[0]?.id, 'bot-legacy')
    assert.equal(registry.bots[0]?.composition, undefined)
    const payload = JSON.parse(await statusBody(harness)) as {
      workspaceDir?: string
      bots: { id: string; platform: string; enabled: boolean; state: string; composition?: unknown }[]
    }
    const row = payload.bots.find(entry => entry.id === 'bot-legacy')
    assert.equal(row?.platform, 'lark')
    assert.equal(row?.enabled, false)
    assert.equal(row?.state, 'offline')
    assert.equal(row?.composition, undefined)
    // 停用的旧记录不出规则；默认目录在响应顶层（客户端工作区行的默认显示值）。
    const provider = harness.ctx.get('yootunImRules')
    assert.ok(provider !== undefined)
    assert.deepEqual(provider.list(), [])
    assert.equal(payload.workspaceDir, join(harness.root, 'yootun', 'im', 'workspace'))
  } finally {
    await harness.close()
  }
})

test('the default workspace directory is created at load under the IM home with private mode', async () => {
  const harness = await boot({ records: [{ botId: 'aibot_demo' }], secrets: { [REF]: 'wecom-secret-1' } })
  try {
    await waitFor(() => harness.ctx.bots.find(candidate => candidate.id === 'wecom:aibot_demo'))
    const workspace = join(harness.root, 'yootun', 'im', 'workspace')
    const stats = await stat(workspace)
    assert.ok(stats.isDirectory())
    assert.equal(stats.mode & 0o777, 0o700)
  } finally {
    await harness.close()
  }
})

test('an explicit defaultCwd is the workspace root and disables the shared root creation', async () => {
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'yootun-im-bots-root-'))
  const harness = await boot({
    records: [{ botId: 'aibot_demo' }],
    secrets: { [REF]: 'wecom-secret-1' },
    config: { defaultCwd: workspaceRoot },
  })
  try {
    await waitFor(() => harness.ctx.bots.find(candidate => candidate.id === 'wecom:aibot_demo'))
    await assert.rejects(() => stat(join(harness.root, 'yootun', 'im', 'workspace')), /ENOENT/u)
    const provider = harness.ctx.get('yootunImRules')
    assert.ok(provider !== undefined)
    assert.equal(provider.list().at(0)?.composition.cwd, join(workspaceRoot, 'wecom', 'aibot_demo'))
    const derived = join(workspaceRoot, 'wecom', 'aibot_demo')
    await waitFor(async () => (await stat(derived).then(() => true, () => false)))
    const stats = await stat(derived)
    assert.ok(stats.isDirectory())
  } finally {
    await harness.close()
    await rm(workspaceRoot, { recursive: true, force: true })
  }
})

test('a static env row addressing a bound principal warns about mutual displacement', async () => {
  const harness = await boot({
    records: [{ botId: 'aibot_demo' }],
    secrets: { [REF]: 'wecom-secret-1' },
    env: { DSH_WECOM_BOT_ID: 'aibot_demo' },
  })
  try {
    const logged = harness.warns.map(args => args.map(String).join(' '))
    assert.ok(
      logged.some(line => line.includes('DSH_WECOM_BOT_ID') && line.includes('bot-w1') && line.includes('aibot_demo')),
      'the load-time warning names the env row, the bot and the principal',
    )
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
    // 落盘是 fire-and-forget：等 state 文件落到 fatal 再核对（内存态先于文件）。
    await waitFor(async () => (await readState(harness.home)).bots['bot-w1']?.state === 'fatal')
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
    await waitFor(async () => (await readState(harness.home)).bots['bot-w1']?.state === 'fatal')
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
  catalog.lark = { impl: FakeAdapter, config: () => ({ modes: { text: createTextMode() } }), botId: original.botId, fields: original.fields, rule: original.rule, groupLabel: original.groupLabel, ...(original.setup !== undefined ? { setup: original.setup } : {}), manual: original.manual }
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
      // 规则的 bot id 来自目录表派生（`lark:<appId>`），与挂载替身自己的 id 无关。
      assert.deepEqual(provider.list()[0]?.bots, ['lark:cli_demo'])
      // 飞书派生规则逐字段回归（微信接入 M0：scope / output / approval 改读目录
      // 条目；composition 由部署默认填充，单独断言）。与改动前的规则逐字段一致。
      const rule = provider.list()[0]
      assert.ok(rule !== undefined)
      const { composition, ...rest } = rule
      assert.deepEqual(rest, {
        id: 'bot:cli_demo',
        sources: ['*'],
        bots: ['lark:cli_demo'],
        chats: [],
        users: [],
        scope: 'both',
        groupPolicy: 'mention',
        output: 'yootun-card',
        approval: 'inherit',
        delivery: 'steer',
        sessionKey: 'conversation',
      })
      assert.equal(composition.agentPreset, 'standard')
    assert.equal(composition.cwd, join(harness.root, 'yootun', 'im', 'workspace', 'lark', 'cli_demo'))
      // 挂载 id（替身 `fake:bot`）与目录派生值漂移时有显式告警——规则的 bots 过滤
      // 按目录 id 登记，漂移会让消息静默不路由。
      const logged = harness.warns.map(args => args.map(String).join(' '))
      assert.ok(
        logged.some(line => line.includes('registered as') && line.includes('but the catalog derives')),
        'the mount id drift against the catalog derivation is warned',
      )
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

test('the status route revision bumps once per registry commit and survives failed writes unchanged', async () => {
  const harness = await boot({ records: [{ botId: 'aibot_demo' }], secrets: { [REF]: 'wecom-secret-1' } })
  try {
    // 初始快照携带 revision（进程内计数，从 0 起）。
    const first = JSON.parse(await statusBody(harness)) as { revision: number }
    assert.equal(first.revision, 0)
    // 每次 upsert 提交 +1。
    const upsert = await callRoute(harness, IM_BOTS_PATH, { platform: 'wecom', botId: 'aibot_second', secret: 's2', label: 'Second', enabled: false })
    assert.equal(upsert.code, 200)
    const afterUpsert = JSON.parse(await statusBody(harness)) as { revision: number }
    assert.equal(afterUpsert.revision, 1)
    // 被拒绝的写（400）不推进计数。
    const rejected = await callRoute(harness, IM_BOTS_PATH, { platform: 'wecom', botId: '', secret: 's3' })
    assert.equal(rejected.code, 400)
    assert.equal((JSON.parse(await statusBody(harness)) as { revision: number }).revision, 1)
    // 删除 +1。
    const created = JSON.parse(upsert.body) as { bot: { id: string } }
    const removed = await callRoute(harness, IM_BOTS_DELETE_PATH, { id: created.bot.id })
    assert.equal(removed.code, 200)
    assert.equal((JSON.parse(await statusBody(harness)) as { revision: number }).revision, 2)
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

test('the yootunImBots service shares the route implementation: a service upsert lands in the registry and the route sees it', async () => {
  const harness = await boot({})
  try {
    // 服务面（工单 M4）：与 upsert / delete 路由 action 同一实现。
    const registry = harness.ctx.get('yootunImBots')
    assert.ok(registry !== undefined)
    const answer = await registry.upsert({
      platform: 'wecom', principal: { key: 'botId', value: 'aibot_svc' }, secret: 'svc-secret-1', label: 'Svc Bot', enabled: true,
    })
    assert.match(answer.id, /^bot-/u)

    // 服务 upsert 落盘：注册表文件、凭据、状态路由与规则提供者同时可见。
    const row = await statusRow(harness, answer.id)
    assert.equal(row.platform, 'wecom')
    assert.equal(row.principal, 'aibot_svc')
    assert.equal(row.label, 'Svc Bot')
    const svcRef = String(secretRefOf('wecom', 'aibot_svc'))
    assert.equal(harness.credentials.values.get(svcRef), 'svc-secret-1')
    const provider = harness.ctx.get('yootunImRules')
    assert.ok(provider?.list().some(rule => rule.id === 'bot:aibot_svc'))

    // 路由复用同一写序：按服务返回的 id 更新（更新缺省保留已存凭据）。
    const verdict = await callRoute(harness, IM_BOTS_PATH, { id: answer.id, platform: 'wecom', botId: 'aibot_svc', enabled: false })
    assert.equal(verdict.code, 200)
    const updated = await statusRow(harness, answer.id)
    assert.equal(updated.enabled, false)
    assert.equal(harness.credentials.values.get(svcRef), 'svc-secret-1', 'updating without a secret keeps the stored credential')

    // 服务 remove 与 delete 路由同实现：凭据解绑、注册表移除、路由不再可见。
    await registry.remove(answer.id)
    assert.deepEqual(await statusRow(harness, answer.id), {})
    assert.equal(harness.credentials.values.has(svcRef), false)
    assert.ok(provider?.list().every(rule => rule.id !== 'bot:aibot_svc'))
  } finally {
    await harness.close()
  }
})

test('catalog bot ids follow each platform adapter scheme', () => {
  // 飞书与 adapter-lark 的 `id: \`lark:${config.appId}\`` 同构，企微复用
  // `wecomKeyScheme.bot`——目录表是派生路由规则 bot id 的唯一来源，格式钉死。
  assert.equal(catalog.lark?.botId('cli_demo'), 'lark:cli_demo')
  assert.equal(catalog.wecom?.botId('aibot_demo'), 'wecom:aibot_demo')
})

test('the admission plugin provides the wildcard source and narrows it through admitChats', async () => {
  // 上游 0.3.0 起准入规则经 ctx.im.sources.provide 注册：通配来源 yootun-all 由只注入
  // im 的 admission 插件注册（不等 credentials），不再经 im 行配置。
  const harness = await boot({
    records: [{ botId: 'aibot_demo' }],
    secrets: { [REF]: 'wecom-secret-1' },
  })
  try {
    const sources = harness.ctx.im.status().sources.map(source => source.id)
    assert.ok(sources.includes('yootun-all'), `the wildcard admission source is provided: ${JSON.stringify(sources)}`)
    const wildcard = harness.ctx.im.status().sources.find(source => source.id === 'yootun-all')
    assert.deepEqual(wildcard?.chats, [], 'the product default admits every chat')
    assert.deepEqual(wildcard?.users, [], 'the product default admits every sender')
    assert.equal(wildcard?.writable, true)
    assert.equal(wildcard?.store, 'addressed')
    const provider = harness.ctx.get('yootunImRules')
    assert.ok(provider !== undefined)
    provider.list()
    const logged = harness.warns.map(args => args.map(String).join(' '))
    assert.ok(logged.every(line => !line.includes('yootun-all')),
      'a provided wildcard source is never reported as missing')
  } finally {
    await harness.close()
  }
})

test('admitChats / admitUsers narrow the wildcard admission surface', async () => {
  const harness = await boot({
    records: [{ botId: 'aibot_demo' }],
    secrets: { [REF]: 'wecom-secret-1' },
    admission: { admitChats: ['wecom:aibot_demo|group:wrChat1'], admitUsers: ['ou_operator'] },
  })
  try {
    const wildcard = harness.ctx.im.status().sources.find(source => source.id === 'yootun-all')
    assert.deepEqual(wildcard?.chats, ['wecom:aibot_demo|group:wrChat1'], 'admitChats reaches the admission rule')
    assert.deepEqual(wildcard?.users, ['ou_operator'], 'admitUsers reaches the admission rule')
  } finally {
    await harness.close()
  }
})

test('a record whose platform is missing from the catalog mounts fatal and contributes no rule', async () => {
  const unknownRef = String(secretRefOf('unknown', 'lost_bot'))
  const harness = await boot({
    records: [
      { botId: 'aibot_demo' },
      { id: 'bot-x1', platform: 'unknown', appId: 'lost_bot', secretRef: secretRefOf('unknown', 'lost_bot'), label: 'Lost', enabled: true, composition: undefined },
    ],
    secrets: { [REF]: 'wecom-secret-1', [unknownRef]: 'lost-secret' },
  })
  try {
    // 目录缺条目：凭据可解析但挂载仍以 fatal 收场（状态路由可见，fails loud），
    // 规则提供者不出该记录的规则——空 bots 等于任意 bot，死记录的规则会抢走
    // 别的 bot 的消息。
    await waitFor(async () => (await statusRow(harness, 'bot-x1')).state === 'fatal')
    const provider = harness.ctx.get('yootunImRules')
    assert.ok(provider !== undefined)
    assert.deepEqual(provider.list().map(rule => rule.id), ['bot:aibot_demo'])
  } finally {
    await harness.close()
  }
})

// ---------------------------------------------------------------------------------------------------------------
// 微信接入（工单 M0）：目录条目的 rule / setup / manual 三成员、catalogPlatforms
// 投影、weixin 派生规则读目录条目、upsert 的绑定时间可选字段（endpoint / ownerId）
// 与缺省保留语义、服务的 workspaceDir / list 只读投影。

test('the catalog declares rule, setup and manual for every platform and projects them in table order', () => {
  // 规则取值：飞书、企微与改动前逐字段一致（both / yootun-card / inherit）；微信
  // p2p（本期无群聊）/ 文本渲染器 / never（微信没有按钮卡，ask 会挂死轮次）。
  assert.deepEqual(catalog.lark?.rule, { scope: 'both', output: 'yootun-card', approval: 'inherit' })
  assert.deepEqual(catalog.wecom?.rule, { scope: 'both', output: 'yootun-card', approval: 'inherit' })
  assert.deepEqual(catalog.weixin?.rule, { scope: 'p2p', output: 'yootun-text', approval: 'never' })
  // 扫码能力与手动表单旗标：微信只有扫码（create、label 必填）、无手动表单。
  assert.deepEqual(catalog.lark?.setup, { route: '/api/desktop/yootun/im/setup', modes: ['create', 'repair'], label: 'optional' })
  assert.equal(catalog.wecom?.setup, undefined)
  assert.deepEqual(catalog.weixin?.setup, { route: '/api/desktop/yootun/im/weixin/setup', modes: ['create'], label: 'required' })
  assert.equal(catalog.lark?.manual, true)
  assert.equal(catalog.wecom?.manual, true)
  assert.equal(catalog.weixin?.manual, false)
  // UI 投影：表键序；setup 缺席的平台省略键；fields 原样（微信只列主键字段）。
  assert.deepEqual(catalogPlatforms(), [
    {
      id: 'lark',
      fields: [{ key: 'appId', secret: false }, { key: 'secret', secret: true }],
      setup: { route: '/api/desktop/yootun/im/setup', modes: ['create', 'repair'], label: 'optional' },
      manual: true,
    },
    { id: 'wecom', fields: [{ key: 'botId', secret: false }, { key: 'secret', secret: true }], manual: true },
    {
      id: 'weixin',
      fields: [{ key: 'botId', secret: false }],
      setup: { route: '/api/desktop/yootun/im/weixin/setup', modes: ['create'], label: 'required' },
      manual: false,
    },
  ])
})

test('a weixin bot mounts via the catalog entry and derives its rule from it', async () => {
  const weixinRef = String(secretRefOf('weixin', 'ilink_bot_1'))
  const original = catalog.weixin
  if (original === undefined) throw new Error('the weixin catalog entry is missing')
  // 挂载替身：适配器的协议行为（握手 / 长轮询 / 假平台）归适配器包的冒烟用例；
  // 本包断言目录条目驱动的挂载、config 映射、规则投影与状态行。config 映射保留
  // 真实实现，替身挂载时捕获注入值。
  let mountedConfig: Record<string, unknown> | undefined
  catalog.weixin = {
    ...original,
    impl: FakeAdapter,
    config: (bot, secret) => {
      mountedConfig = original.config(bot, secret)
      // 替身需要 modes 才能构造；注入它不影响捕获的真实映射断言。
      return { ...mountedConfig, modes: { text: createTextMode() } }
    },
  }
  // boot 也在 try 内：装配抛错同样要恢复目录条目，不污染后续用例。
  let harness: Awaited<ReturnType<typeof boot>> | undefined
  try {
    harness = await boot({
      records: [{
        id: 'bot-x1',
        platform: 'weixin',
        botId: 'ilink_bot_1',
        secretRef: secretRefOf('weixin', 'ilink_bot_1'),
        label: 'Customer A',
        composition: undefined,
        endpoint: 'https://ilinkai.weixin.qq.com/',
        ownerId: 'user_u1',
      }],
      secrets: { [weixinRef]: 'token-1' },
    })
    const booted = harness
    assert.ok(booted !== undefined)
    // 动态挂载：替身 bot 上线（替身 connect 即 online，不依赖平台传输）；config
    // 映射把记录的 endpoint / ownerId 与解析出的凭据注入适配器配置（适配器协议
    // 行为在适配器包用例覆盖）。
    const bot = await waitFor(() => booted.ctx.bots.find(candidate => candidate instanceof FakeAdapter))
    await waitFor(() => bot.status === Status.ONLINE)
    assert.deepEqual(mountedConfig, {
      botId: 'ilink_bot_1',
      token: 'token-1',
      baseUrl: 'https://ilinkai.weixin.qq.com/',
      ownerId: 'user_u1',
    })
    // 派生规则逐字段：scope / output / approval 来自目录条目，bots 用键方案派生。
    const provider = harness.ctx.get('yootunImRules')
    assert.ok(provider !== undefined)
    const rule = provider.list()[0]
    assert.ok(rule !== undefined)
    assert.equal(rule.id, 'bot:ilink_bot_1')
    assert.deepEqual(rule.bots, ['weixin:ilink_bot_1'])
    assert.equal(rule.scope, 'p2p')
    assert.equal(rule.output, 'yootun-text')
    assert.equal(rule.approval, 'never')
    // 状态行透传 endpoint（排障用）；ownerId 不透传；响应不含凭据。
    const row = await statusRow(booted, 'bot-x1')
    assert.equal(row.endpoint, 'https://ilinkai.weixin.qq.com/')
    assert.equal('ownerId' in row, false)
    assert.ok(!(await statusBody(booted)).includes('token-1'), 'the status route never echoes the secret')
  } finally {
    if (harness !== undefined) await harness.close()
    catalog.weixin = original
  }
})

test('the weixin catalog entry maps a record onto the adapter config', () => {
  const entry = catalog.weixin
  assert.ok(entry !== undefined)
  const record = {
    id: 'bot-m1',
    platform: 'weixin',
    botId: 'ilink_bot_2',
    secretRef: credentialRef('YOOTUN_IM_SECRET_WEIXIN_000000000000'),
    label: 'L',
    enabled: true,
    createdAt: '2026-12-05T00:00:00.000Z',
    endpoint: 'https://ilinkai.weixin.qq.com/',
    ownerId: 'user_u2',
  }
  assert.deepEqual(entry.config(record, 'tok'), {
    botId: 'ilink_bot_2',
    token: 'tok',
    baseUrl: 'https://ilinkai.weixin.qq.com/',
    ownerId: 'user_u2',
  })
  // 缺省 endpoint / ownerId 映射为 undefined：适配器回落默认接入点、准入不收紧。
  const bare = { ...record, endpoint: undefined, ownerId: undefined }
  assert.deepEqual(entry.config(bare, 'tok'), {
    botId: 'ilink_bot_2',
    token: 'tok',
    baseUrl: undefined,
    ownerId: undefined,
  })
  // bot id 用键方案派生（目录条目与路由规则同一口径）。
  assert.equal(entry.botId('ilink_bot_2'), 'weixin:ilink_bot_2')
})

test('the upsert route validates the binding-time fields and keeps absent ones on update', async () => {
  const weixinRef = String(secretRefOf('weixin', 'ilink_p1'))
  const harness = await boot({ records: [], secrets: { [weixinRef]: 'token-1' } })
  try {
    // 校验拒绝：endpoint 不可解析、非 https、ownerId 空串、超长。
    for (const body of [
      { platform: 'weixin', botId: 'ilink_p1', secret: 's', endpoint: 'not-a-url' },
      { platform: 'weixin', botId: 'ilink_p1', secret: 's', endpoint: 'http://ilinkai.weixin.qq.com/' },
      { platform: 'weixin', botId: 'ilink_p1', secret: 's', ownerId: '' },
      { platform: 'weixin', botId: 'ilink_p1', secret: 's', ownerId: 'x'.repeat(257) },
    ]) {
      const verdict = await callRoute(harness, IM_BOTS_PATH, body)
      assert.equal(verdict.code, 400, `body ${JSON.stringify(body)} should be rejected`)
    }
    // 新建携带两个字段：记录与状态行都带上。
    const created = await callRoute(harness, IM_BOTS_PATH, {
      platform: 'weixin', botId: 'ilink_p1', secret: 'token-1', label: 'Customer A', enabled: true,
      endpoint: 'https://ilinkai.weixin.qq.com/', ownerId: 'user_u1',
    })
    assert.equal(created.code, 200)
    const id = (JSON.parse(created.body) as { bot: { id: string } }).bot.id
    const row = await statusRow(harness, id)
    assert.equal(row.endpoint, 'https://ilinkai.weixin.qq.com/')
    // 更新缺省两个字段（设置页保存工作目录的形态）：既有值保留，不被清空。
    const updated = await callRoute(harness, IM_BOTS_PATH, {
      id, platform: 'weixin', botId: 'ilink_p1', secret: 'token-1', label: 'Customer A', enabled: true,
    })
    assert.equal(updated.code, 200)
    const after = await statusRow(harness, id)
    assert.equal(after.endpoint, 'https://ilinkai.weixin.qq.com/')
    // 注册表文件里两个字段落盘（endpoint / ownerId 原样）。
    const file = JSON.parse(await readFile(registryPath(harness.home), 'utf8')) as { bots: { endpoint?: string; ownerId?: string }[] }
    assert.equal(file.bots[0]?.endpoint, 'https://ilinkai.weixin.qq.com/')
    assert.equal(file.bots[0]?.ownerId, 'user_u1')
  } finally {
    await harness.close()
  }
})

test('the registry service projects workspaceDir and the platform/secretRef list', async () => {
  const weixinRef = String(secretRefOf('weixin', 'ilink_off'))
  const harness = await boot({
    records: [
      { botId: 'aibot_demo' },
      { id: 'bot-x9', platform: 'weixin', botId: 'ilink_off', secretRef: secretRefOf('weixin', 'ilink_off'), label: 'Off', enabled: false, composition: undefined },
    ],
    secrets: { [REF]: 'wecom-secret-1', [weixinRef]: 'token-off' },
  })
  try {
    await waitFor(() => harness.ctx.bots.find(candidate => candidate.id === 'wecom:aibot_demo'))
    const registry = harness.ctx.yootunImBots
    assert.ok(registry !== undefined)
    // workspaceDir 是部署生效的默认工作目录（未配 defaultCwd → IM 工作区目录）。
    assert.equal(registry.workspaceDir(), join(harness.root, 'yootun', 'im', 'workspace'))
    // list 含禁用记录（注册表当前记录），只给平台与凭据引用，绝不含凭据明文。
    assert.deepEqual(registry.list(), [
      { platform: 'wecom', secretRef: REF },
      { platform: 'weixin', secretRef: weixinRef },
    ])
  } finally {
    await harness.close()
  }
})

/** The weixin catalog entry with its adapter replaced by the FakeAdapter; the caller restores it. */
function fakeWeixin(): { original: CatalogEntry } {
  const original = catalog.weixin
  if (original === undefined) throw new Error('the weixin catalog entry is missing')
  catalog.weixin = { ...original, impl: FakeAdapter, config: () => ({ modes: { text: createTextMode() } }) }
  return { original }
}

/** Wait a few macrotasks so a pending welcome delivery settles before it is counted. */
async function settle(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 60))
}

/** The fake bot mounted right now: the newest one that is online, else the only one. */
function liveBot(harness: Awaited<ReturnType<typeof boot>>): FakeAdapter {
  const bots = fakeBots(harness)
  const online = bots.filter(candidate => candidate.status === Status.ONLINE)
  return (online.at(-1) ?? bots.at(-1)) as FakeAdapter
}

/**
 * Wait until the status route reports the bot `id` online. The route state is projected one
 * microtask after the adapter status changes, so the adapter status alone runs ahead of it.
 * @param harness - A booted harness.
 * @param id - The registry id of the bot.
 */
async function waitOnline(harness: Awaited<ReturnType<typeof boot>>, id: string): Promise<void> {
  await waitFor(async () => (await statusRow(harness, id)).state === 'online')
}

let inboundSeq = 0

/**
 * Drive the `im/message` waterfall with one admitted inbound message of `bot` from `senderId`.
 * @param harness - A booted harness.
 * @param bot - The mounted fake bot the message reaches.
 * @param senderId - The platform user id of the sender.
 * @param withImage - Whether the message also carries one image element.
 * @returns The waterfall outcome of the dispatched message.
 */
async function inboundFrom(harness: Awaited<ReturnType<typeof boot>>, bot: Bot, senderId: string, withImage = false): Promise<ImOutcome> {
  inboundSeq += 1
  const event = {
    message: {
      key: `${bot.id}|m-${inboundSeq}` as ImMessageKey,
      seq: inboundSeq,
      chat: { key: `${bot.id}|user:${senderId}` as ImChatKey, bot: bot.id, ref: { id: senderId, type: 'direct' }, source: 'yootun-all' as ImSourceId },
      sender: { id: senderId, self: false },
      content: h('message', h.text('你好'), ...(withImage ? [h('img', { src: 'https://example.test/photo.png' })] : [])),
      text: '你好',
      mentions: { self: false, all: false, users: [] },
      addressed: true,
      time: Date.now(),
      via: 'platform',
    },
    source: { id: 'yootun-all', bot: bot.id, writable: true, store: 'all' },
    bot,
    reply: async () => ({ status: 'confirmed' as const }),
    send: async () => ({ status: 'confirmed' as const }),
    deliver: async () => {},
  } satisfies ImMessageEvent
  return await harness.ctx.waterfall('im/message', event, async () => ({ kind: 'ignored' as const }))
}

/** The FakeAdapter instances in mount order. */
function fakeBots(harness: Awaited<ReturnType<typeof boot>>): FakeAdapter[] {
  return harness.ctx.bots.filter((candidate): candidate is FakeAdapter => candidate instanceof FakeAdapter)
}

test('a binding answers the binding owner\'s first text message with its welcome, not on coming online, and never resends it', async () => {
  const { original } = fakeWeixin()
  try {
    const harness = await boot({
      config: { welcome: [{ preset: 'p-welcome', text: 'WELCOME-TEXT', imageUrl: 'https://example.test/guide.png' }] },
    })
    try {
      const bound = await callRoute(harness, IM_BOTS_PATH, {
        platform: 'weixin', botId: 'ilink_new', secret: 'tok-new', label: 'New', enabled: true,
        ownerId: 'owner-new', composition: { agentPreset: 'p-welcome' },
      })
      assert.equal(bound.code, 200, bound.body)
      await waitOnline(harness, (JSON.parse(bound.body) as { bot: { id: string } }).bot.id)
      await settle()
      // 上线本身不发：微信不投递用户还没发过消息的新机器人的主动消息，欢迎语等绑定人的第一条消息。
      assert.equal(liveBot(harness).sentPayloads().length, 0, 'coming online must not deliver the welcome')
      // 别人的消息不触发，也不消耗这次待发。
      const stranger = await inboundFrom(harness, liveBot(harness), 'someone-else')
      await settle()
      assert.equal(liveBot(harness).sentPayloads().length, 0, 'another sender must not deliver the welcome')
      assert.equal(stranger.kind, 'ignored', 'a stranger message reaches the later listeners untouched')
      // 绑定人的第一条消息：文本在前、示例图在后；这条消息由欢迎语作答，不再交给模型。
      const first = await inboundFrom(harness, liveBot(harness), 'owner-new')
      assert.deepEqual(first, { kind: 'handled', by: 'yootun-im-bots: welcome' })
      await waitFor(() => liveBot(harness).sentPayloads().length >= 2)
      const delivered = liveBot(harness)
      assert.deepEqual(delivered.sentPayloads().map(payload => delivered.payloadText(payload).includes('WELCOME-TEXT')), [true, false])
      assert.equal(JSON.stringify(delivered.sentPayloads()[1]).includes('guide.png'), true)
      // 同一绑定人的后续消息不重发，照常交给后面的监听方。
      const later = await inboundFrom(harness, liveBot(harness), 'owner-new')
      assert.equal(later.kind, 'ignored', 'later messages reach the later listeners')
      await settle()
      assert.equal(liveBot(harness).sentPayloads().length, 2, 'later messages never resend the welcome')
    } finally {
      await harness.close()
    }
  } finally {
    catalog.weixin = original
  }
})

test('a first message that carries an image delivers the welcome and still reaches the later listeners', async () => {
  const { original } = fakeWeixin()
  try {
    const harness = await boot({ config: { welcome: [{ preset: 'p-welcome', text: 'WELCOME-TEXT' }] } })
    try {
      const bound = await callRoute(harness, IM_BOTS_PATH, {
        platform: 'weixin', botId: 'ilink_new', secret: 'tok-new', label: 'New', enabled: true,
        ownerId: 'owner-new', composition: { agentPreset: 'p-welcome' },
      })
      assert.equal(bound.code, 200, bound.body)
      await waitOnline(harness, (JSON.parse(bound.body) as { bot: { id: string } }).bot.id)
      // 图片不丢：带图片的消息即使触发了欢迎语，也照常委托，图片进入后续的收集链路。
      const outcome = await inboundFrom(harness, liveBot(harness), 'owner-new', true)
      assert.equal(outcome.kind, 'ignored', 'a message with an image is never claimed by the welcome')
      await waitFor(() => liveBot(harness).sentPayloads().length >= 1)
      const delivered = liveBot(harness)
      assert.equal(delivered.sentPayloads().length, 1)
      assert.equal(delivered.payloadText(delivered.sentPayloads()[0] ?? {}).includes('WELCOME-TEXT'), true)
      // 待发标记已清：之后的消息不重发。
      await settle()
      await inboundFrom(harness, liveBot(harness), 'owner-new')
      assert.equal(liveBot(harness).sentPayloads().length, 1, 'later messages never resend the welcome')
    } finally {
      await harness.close()
    }
  } finally {
    catalog.weixin = original
  }
})

test('the welcome fires before a message listener registered earlier that claims messages without delegating', async () => {
  const { original } = fakeWeixin()
  try {
    let claimed = 0
    const harness = await boot({
      config: { welcome: [{ preset: 'p-welcome', text: 'WELCOME-TEXT' }] },
      // 模拟路由监听器：命中规则后认领消息、不委托。普通注册排在它之后收不到这条消息。
      beforeRegistry: (ctx) => {
        ctx.on('im/message', async () => {
          claimed += 1
          return { kind: 'handled' as const, by: 'test-router' }
        })
      },
    })
    try {
      const bound = await callRoute(harness, IM_BOTS_PATH, {
        platform: 'weixin', botId: 'ilink_new', secret: 'tok-new', label: 'New', enabled: true,
        ownerId: 'owner-new', composition: { agentPreset: 'p-welcome' },
      })
      assert.equal(bound.code, 200, bound.body)
      await waitOnline(harness, (JSON.parse(bound.body) as { bot: { id: string } }).bot.id)
      // 首条消息带图片：欢迎语照发，消息继续委托，到达前面注册的那个认领消息的监听器。
      const outcome = await inboundFrom(harness, liveBot(harness), 'owner-new', true)
      assert.deepEqual(outcome, { kind: 'handled', by: 'test-router' })
      assert.equal(claimed, 1, 'the earlier listener still receives the message')
      await waitFor(() => liveBot(harness).sentPayloads().length >= 1)
      assert.equal(liveBot(harness).payloadText(liveBot(harness).sentPayloads()[0] ?? {}).includes('WELCOME-TEXT'), true)
    } finally {
      await harness.close()
    }
  } finally {
    catalog.weixin = original
  }
})

test('a settings save neither delivers nor re-arms the welcome, and a rebinding delivers again on the next owner message', async () => {
  const { original } = fakeWeixin()
  try {
    const harness = await boot({ config: { welcome: [{ preset: 'p-welcome', text: 'WELCOME-TEXT' }] } })
    try {
      const bound = await callRoute(harness, IM_BOTS_PATH, {
        platform: 'weixin', botId: 'ilink_new', secret: 'tok-new', label: 'New', enabled: true,
        ownerId: 'owner-new', composition: { agentPreset: 'p-welcome' },
      })
      assert.equal(bound.code, 200, bound.body)
      const id = (JSON.parse(bound.body) as { bot: { id: string } }).bot.id
      await waitOnline(harness, id)
      // 首条消息发出欢迎语，这次绑定的待发标记随之清位。
      await inboundFrom(harness, liveBot(harness), 'owner-new')
      // 设置页保存（体不带 secret）重载挂载：既不触发，也不把已清位的标记重新置位。
      const beforeSave = liveBot(harness)
      const saved = await callRoute(harness, IM_BOTS_PATH, { id, platform: 'weixin', botId: 'ilink_new', label: 'Renamed', enabled: true })
      assert.equal(saved.code, 200, saved.body)
      await waitFor(async () => liveBot(harness) !== beforeSave && (await statusRow(harness, id)).state === 'online')
      await settle()
      assert.equal(liveBot(harness).sentPayloads().length, 0, 'a settings save must not deliver the welcome')
      await inboundFrom(harness, liveBot(harness), 'owner-new')
      await settle()
      assert.equal(liveBot(harness).sentPayloads().length, 0, 'a settings save is not a binding')
      // 重新绑定（带新 secret）：绑定人的下一条消息再发一次。
      const rebound = await callRoute(harness, IM_BOTS_PATH, {
        platform: 'weixin', botId: 'ilink_new', secret: 'tok-renew', label: 'New', enabled: true,
        ownerId: 'owner-new', composition: { agentPreset: 'p-welcome' },
      })
      assert.equal(rebound.code, 200, rebound.body)
      const beforeRebind = liveBot(harness)
      await waitFor(async () => liveBot(harness) !== beforeRebind && (await statusRow(harness, id)).state === 'online')
      await settle()
      assert.equal(liveBot(harness).sentPayloads().length, 0)
      await inboundFrom(harness, liveBot(harness), 'owner-new')
      await waitFor(() => liveBot(harness).sentPayloads().length >= 1)
      const redelivered = liveBot(harness)
      assert.equal(redelivered.payloadText(redelivered.sentPayloads()[0] ?? {}).includes('WELCOME-TEXT'), true)
      assert.equal((await statusRow(harness, id)).state, 'online')
    } finally {
      await harness.close()
    }
  } finally {
    catalog.weixin = original
  }
})
test('a record loaded from the registry at boot never receives a welcome, even after its owner messages', async () => {
  const { original } = fakeWeixin()
  try {
    const harness = await boot({
      records: [{
        id: 'bot-boot', platform: 'weixin', botId: 'ilink_boot', secretRef: secretRefOf('weixin', 'ilink_boot'),
        label: 'Boot', ownerId: 'owner-boot', composition: { agentPreset: 'p-welcome' },
      }],
      secrets: { [String(secretRefOf('weixin', 'ilink_boot'))]: 'tok-boot' },
      config: { welcome: [{ preset: 'p-welcome', text: 'WELCOME-TEXT' }] },
    })
    try {
      const bootBot = await waitFor(() => fakeBots(harness)[0])
      await waitFor(() => bootBot.status === Status.ONLINE)
      await settle()
      assert.equal(bootBot.sentPayloads().length, 0, 'a record loaded from the registry is not a fresh binding')
      const bootOutcome = await inboundFrom(harness, bootBot, 'owner-boot')
      assert.equal(bootOutcome.kind, 'ignored', 'a record loaded at boot never claims the message')
      await settle()
      assert.equal(bootBot.sentPayloads().length, 0, 'a record loaded from the registry never receives a welcome')
    } finally {
      await harness.close()
    }
  } finally {
    catalog.weixin = original
  }
})
test('a binding without an owner never receives a welcome, and a preset without a welcome sends nothing', async () => {
  const { original } = fakeWeixin()
  // 假适配器的机器人 id 固定，同一时刻只能有一个微信记录在线，所以两段各自启动一个实例。
  const welcome = { welcome: [{ preset: 'p-welcome', text: 'WELCOME-TEXT' }] }
  try {
    const noOwnerHarness = await boot({ config: welcome })
    try {
      const noOwner = await callRoute(noOwnerHarness, IM_BOTS_PATH, {
        platform: 'weixin', botId: 'ilink_no_owner', secret: 'tok-1', label: 'NoOwner', enabled: true,
        composition: { agentPreset: 'p-welcome' },
      })
      assert.equal(noOwner.code, 200, noOwner.body)
      const noOwnerBot = await waitFor(() => fakeBots(noOwnerHarness)[0])
      await waitFor(() => noOwnerBot.status === Status.ONLINE)
      await settle()
      assert.equal(noOwnerBot.sentPayloads().length, 0)
      // 没有绑定人就没有可触发的消息：任何人发消息都不发，也不告警。
      const strangerOutcome = await inboundFrom(noOwnerHarness, noOwnerBot, 'stranger')
      assert.equal(strangerOutcome.kind, 'ignored', 'a bot without a welcome to send never claims the message')
      await settle()
      assert.equal(noOwnerBot.sentPayloads().length, 0)
      assert.equal(noOwnerHarness.warns.some(args => String(args[0]).includes('the welcome of bot')), false)
    } finally {
      await noOwnerHarness.close()
    }
    const otherHarness = await boot({ config: welcome })
    try {
      const other = await callRoute(otherHarness, IM_BOTS_PATH, {
        platform: 'weixin', botId: 'ilink_other', secret: 'tok-2', label: 'Other', enabled: true,
        ownerId: 'owner-other', composition: { agentPreset: 'standard' },
      })
      assert.equal(other.code, 200, other.body)
      const otherBot = await waitFor(() => fakeBots(otherHarness)[0])
      await waitFor(() => otherBot.status === Status.ONLINE)
      await settle()
      const otherOutcome = await inboundFrom(otherHarness, otherBot, 'owner-other')
      assert.equal(otherOutcome.kind, 'ignored', 'a preset without a welcome entry never claims the message')
      await settle()
      assert.equal(otherBot.sentPayloads().length, 0)
      assert.equal(otherHarness.warns.some(args => String(args[0]).includes('the welcome of bot')), false)
    } finally {
      await otherHarness.close()
    }
  } finally {
    catalog.weixin = original
  }
})

test('an unbind committed before a re-bind of the same principal dispatches in commit order', async () => {
  const fake = new FakeWorkbenchConnector()
  const harness = await boot({
    records: [{ botId: 'aibot_order' }],
    secrets: { [REF]: 'stored-secret' },
    workbench: fake,
  })
  try {
    const removed = await callRoute(harness, IM_BOTS_DELETE_PATH, { id: 'bot-w1' })
    assert.equal(removed.code, 200)
    const unbindCall = await waitFor(() => fake.calls.at(0))
    assert.equal(unbindCall.name, 'workbench_im_bot_unbind')
    // 解绑在途（挂起）时同主键重新绑定：拆卸先具备派发条件，登记后提交。
    const created = await callRoute(harness, IM_BOTS_PATH, {
      platform: 'wecom', botId: 'aibot_order', secret: 'tok-2', label: 'Order', enabled: true,
    })
    assert.equal(created.code, 200)
    await settle()
    assert.equal(fake.calls.length, 1, 'the bind waits behind the unsettled unbind of the same triple')
    fake.complete()
    await waitFor(() => fake.calls.length === 2)
    assert.equal(fake.calls[1]?.name, 'workbench_im_bot_bind', 'the later-committed bind dispatches second, not on wall clock')
    fake.clear()
    await settle()
  } finally {
    await harness.close()
  }
})

test('a mount failure after the commit releases the queue and leaves no hint once the unbind confirms', async () => {
  const fake = new FakeWorkbenchConnector()
  const harness = await boot({ workbench: fake })
  // 解绑回执明确 removed:true：唯一能被派发的 unbind 确认后整键收敛。
  fake.replyNext({ removed: true })
  let releaseMount: () => void = () => {}
  harness.credentials.resolveBarrier = new Promise<void>(resolve => { releaseMount = resolve })
  try {
    // 登记挂在慢挂载（凭据解析屏障）上；解绑随写链提交并先完成拆卸。
    const created = callRoute(harness, IM_BOTS_PATH, {
      platform: 'wecom', botId: 'aibot_order', secret: 'tok', label: 'Order', enabled: true,
    })
    await settle()
    assert.equal(fake.calls.length, 0, 'the bind waits behind its mount reload')
    const botId = (JSON.parse(await statusBody(harness)) as { bots: { id: string }[] }).bots[0]?.id
    assert.ok(botId !== undefined)
    const route = callRoute(harness, IM_BOTS_DELETE_PATH, { id: botId })
    await settle()
    assert.equal(fake.calls.length, 0, 'nothing dispatches while the bind gate is closed')
    releaseMount()
    // 凭据已被解绑删除：登记的挂载以 fatal 收场（真实语义），上报按明确未受理
    // 结算、不上 wire；解绑不受阻并确认收敛。
    const [createdReply, removed] = await Promise.all([created, route])
    assert.equal(createdReply.code, 200)
    assert.equal(removed.code, 200)
    await waitFor(() => fake.calls.length >= 1)
    assert.equal(fake.calls[0]?.name, 'workbench_im_bot_unbind', 'the abandoned bind never reaches the wire; the unbind is not held hostage')
    fake.complete()
    await waitFor(async () => (JSON.parse(await statusBody(harness)) as { bindingVerifications?: unknown[] }).bindingVerifications === undefined)
    fake.clear()
    await settle()
  } finally {
    releaseMount()
    await harness.close()
  }
})

test('a definite bind refusal never blocks the unbind behind it', async () => {
  const fake = new FakeWorkbenchConnector()
  fake.failNext(new WorkbenchMcpError('workbench_tool_unavailable', 'the tool is not advertised'))
  const harness = await boot({ workbench: fake })
  try {
    const created = await callRoute(harness, IM_BOTS_PATH, {
      platform: 'wecom', botId: 'aibot_refused', secret: 'tok', label: 'Refused', enabled: false,
    })
    assert.equal(created.code, 200)
    const bindCall = await waitFor(() => fake.calls.at(0))
    assert.equal(bindCall.name, 'workbench_im_bot_bind')
    const done = fake.done.at(0)
    assert.ok(done !== undefined)
    await assert.rejects(() => done, (error: unknown) => error instanceof WorkbenchMcpError)
    const botId = (JSON.parse(await statusBody(harness)) as { bots: { id: string }[] }).bots[0]?.id
    assert.ok(botId !== undefined)
    const removed = await callRoute(harness, IM_BOTS_DELETE_PATH, { id: botId })
    assert.equal(removed.code, 200)
    const unbindCall = await waitFor(() => fake.calls.at(1))
    assert.equal(unbindCall.name, 'workbench_im_bot_unbind', 'the refused bind does not hold the queue')
    fake.complete()
    await waitFor(async () => {
      const payload = JSON.parse(await statusBody(harness)) as { bindingVerifications?: { action: string }[] }
      return payload.bindingVerifications?.some(row => row.action === 'bind')
    })
    fake.clear()
    await settle()
  } finally {
    await harness.close()
  }
})

test('an in-flight unbind report does not delay the delete response', async () => {
  const fake = new FakeWorkbenchConnector()
  const harness = await boot({
    records: [{ botId: 'aibot_demo' }],
    secrets: { [REF]: 'stored-secret' },
    workbench: fake,
  })
  try {
    const removed = await callRoute(harness, IM_BOTS_DELETE_PATH, { id: 'bot-w1' })
    assert.equal(removed.code, 200)
    const call = await waitFor(() => fake.calls.at(0))
    assert.equal(call.name, 'workbench_im_bot_unbind')
    assert.equal(fake.settledCalls, 0, 'the delete answered while the unbind report is still on the wire')
    fake.complete()
    await fake.done.at(0)
    fake.clear()
    await settle()
  } finally {
    await harness.close()
  }
})

test('an unreadable verification mirror projects the degraded flag on the status route', async () => {
  const harness = await boot({
    records: [{ botId: 'aibot_demo' }],
    secrets: { [REF]: 'stored-secret' },
    beforeRegistry: async () => {
      const { writeFile } = await import('node:fs/promises')
      const { imHomeDir } = await import('../src/registry.ts')
      const home = imHomeDir()
      await mkdir(home, { recursive: true })
      await writeFile(join(home, 'binding-verifications.json'), 'not json')
    },
  })
  try {
    // ledger.load() 的文件读取在插件加载后异步落定，轮询投影。
    await waitFor(async () => (JSON.parse(await statusBody(harness)) as { bindingVerificationsDegraded?: boolean }).bindingVerificationsDegraded === true)
  } finally {
    await harness.close()
  }
})

test('a later successful bind of one target keeps an earlier unknown bind pending', async () => {
  const fake = new FakeWorkbenchConnector()
  fake.failNext(new WorkbenchMcpError('workbench_call_timeout', 'no response'))
  const harness = await boot({ workbench: fake })
  try {
    const created = await callRoute(harness, IM_BOTS_PATH, {
      platform: 'wecom', botId: 'aibot_late', secret: 'tok-1', label: 'First', enabled: false,
    })
    assert.equal(created.code, 200)
    const createdId = (JSON.parse(created.body) as { bot: { id: string } }).bot.id
    const first = await waitFor(() => fake.calls.at(0))
    if (!('botLabel' in first.args)) assert.fail('the first report is not a bind body')
    assert.equal(first.args.botLabel, 'First')
    const firstDone = fake.done.at(0)
    assert.ok(firstDone !== undefined)
    await assert.rejects(() => firstDone, (error: unknown) => error instanceof WorkbenchMcpError)
    await settle()
    const before = JSON.parse(await statusBody(harness)) as { bindingVerifications?: { action: string }[] }
    assert.equal(before.bindingVerifications?.length, 1, 'the timed-out bind stays pending')
    // 同一安装身份同主键改名称与启用状态再绑定：T 端 upsert 覆盖名称、接入点、
    // 时间与启用状态，前一次可能更晚落库覆盖新值，后一次成功不能清前一次的未知。
    fake.replyNext({ binding: { installId: getOrCreateAnonymousUserId(), platform: 'wecom', appId: 'aibot_late' } })
    const updated = await callRoute(harness, IM_BOTS_PATH, {
      id: createdId, platform: 'wecom', botId: 'aibot_late', secret: 'tok-1', label: 'Renamed', enabled: true,
    })
    assert.equal(updated.code, 200)
    const second = await waitFor(() => fake.calls.at(1))
    if (!('botLabel' in second.args)) assert.fail('the second report is not a bind body')
    assert.equal(second.args.botLabel, 'Renamed')
    fake.complete()
    await fake.done.at(1)
    await settle()
    const after = JSON.parse(await statusBody(harness)) as { bindingVerifications?: { action: string }[] }
    assert.equal(after.bindingVerifications?.length, 1, 'the earlier unknown bind stays pending behind the later success')
    assert.equal(after.bindingVerifications?.[0]?.action, 'bind')
    fake.clear()
    await settle()
  } finally {
    await harness.close()
  }
})

test('a bind under a new installation identity never settles the previous unknown of the same principal', async () => {
  const fake = new FakeWorkbenchConnector()
  fake.failNext(new WorkbenchMcpError('workbench_call_timeout', 'no response'))
  const harness = await boot({ workbench: fake })
  try {
    const created = await callRoute(harness, IM_BOTS_PATH, {
      platform: 'wecom', botId: 'aibot_swap', secret: 'tok-1', label: 'First', enabled: false,
    })
    assert.equal(created.code, 200)
    const createdId = (JSON.parse(created.body) as { bot: { id: string } }).bot.id
    const first = await waitFor(() => fake.calls.at(0))
    if (!('installId' in first.args)) assert.fail('the first report is not a bind body')
    const firstInstallId = first.args.installId
    const firstDone = fake.done.at(0)
    assert.ok(firstDone !== undefined)
    await assert.rejects(() => firstDone, (error: unknown) => error instanceof WorkbenchMcpError)
    await settle()
    const before = JSON.parse(await statusBody(harness)) as { bindingVerifications?: { action: string }[] }
    assert.equal(before.bindingVerifications?.length, 1, 'the timed-out bind stays pending')
    // 更换安装身份（新匿名 id 主目录）后同平台同主键再绑定并确认：目标摘要含
    // 安装标识，新身份的回执不是旧身份的回执，旧身份的未知保持待核对，且不
    // 关联到当前记录（孤儿行按平台展示）。
    const swap = await mkdtemp(join(tmpdir(), 'yootun-im-install-swap-'))
    process.env.DSH_HOME = swap
    try {
      fake.replyNext({ binding: { installId: getOrCreateAnonymousUserId(), platform: 'wecom', appId: 'aibot_swap' } })
      const updated = await callRoute(harness, IM_BOTS_PATH, {
        id: createdId, platform: 'wecom', botId: 'aibot_swap', secret: 'tok-2', label: 'Renamed', enabled: false,
      })
      assert.equal(updated.code, 200)
      const second = await waitFor(() => fake.calls.at(1))
      if (!('installId' in second.args)) assert.fail('the second report is not a bind body')
      assert.notEqual(second.args.installId, firstInstallId, 'the swapped home mints another installation identity')
      fake.complete()
      await fake.done.at(1)
      await settle()
      const after = JSON.parse(await statusBody(harness)) as { bindingVerifications?: { action: string; botId?: string }[] }
      assert.equal(after.bindingVerifications?.length, 1, 'the previous identity stays pending on its own target')
      assert.equal(after.bindingVerifications?.[0]?.action, 'bind')
      assert.equal(after.bindingVerifications?.[0]?.botId, undefined, 'another identity\'s mark does not attach to the current record')
      fake.clear()
      await settle()
    } finally {
      await rm(swap, { recursive: true, force: true })
    }
  } finally {
    await harness.close()
  }
})

test('a delete whose latched-state clear fails after the registry removal keeps the unbind hint', async () => {
  const fake = new FakeWorkbenchConnector()
  const harness = await boot({
    records: [{ botId: 'aibot_demo', enabled: false }],
    secrets: { [REF]: 'stored-secret' },
    workbench: fake,
    // 注册表删除会成功，但紧随其后的告警文件清理读损坏的 state.json 抛错。
    beforeRegistry: async () => {
      const { writeFile } = await import('node:fs/promises')
      const { imHomeDir } = await import('../src/registry.ts')
      const home = imHomeDir()
      await mkdir(home, { recursive: true })
      await writeFile(statePath(home), '{')
    },
  })
  try {
    const removed = await callRoute(harness, IM_BOTS_DELETE_PATH, { id: 'bot-w1' })
    assert.equal(removed.code, 500, 'the post-commit failure keeps its original 500')
    const registry = await readRegistry(harness.home)
    assert.equal(registry.bots.length, 0, 'the registry removal stays committed')
    const status = JSON.parse(await statusBody(harness)) as { bindingVerifications?: { action: string }[] }
    assert.equal(status.bindingVerifications?.length, 1, 'the committed-but-unreported unbind keeps a pending hint')
    assert.equal(status.bindingVerifications?.[0]?.action, 'unbind')
    assert.equal(fake.calls.length, 0, 'the failed post-commit step never dispatches its report')
    await settle()
  } finally {
    await harness.close()
  }
})

test('a principal swap whose replaced-credential unset fails keeps the bind hint', async () => {
  const fake = new FakeWorkbenchConnector()
  const harness = await boot({
    records: [{ botId: 'aibot_demo', enabled: false }],
    secrets: { [REF]: 'synthetic' },
    workbench: fake,
  })
  try {
    // 新主体已持久提交，随后解绑旧引用凭据的步骤抛错。
    harness.credentials.failUnset = new Error('synthetic post-commit failure')
    const updated = await callRoute(harness, IM_BOTS_PATH, {
      id: 'bot-w1', platform: 'wecom', botId: 'aibot_next', secret: 'synthetic-next', label: 'After', enabled: false,
    })
    assert.equal(updated.code, 500, 'the post-commit failure keeps its original 500')
    const registry = await readRegistry(harness.home)
    assert.equal(registry.bots[0]?.botId, 'aibot_next', 'the swap stays committed')
    const status = JSON.parse(await statusBody(harness)) as { bindingVerifications?: { action: string }[] }
    assert.equal(status.bindingVerifications?.length, 1, 'the committed-but-unreported bind keeps a pending hint')
    assert.equal(status.bindingVerifications?.[0]?.action, 'bind')
    assert.equal(fake.calls.length, 0, 'the failed post-commit step never dispatches its report')
    await settle()
  } finally {
    await harness.close()
  }
})

test('a converged unknown unbind no longer blocks a later removed:false convergence', async () => {
  const fake = new FakeWorkbenchConnector()
  const harness = await boot({ workbench: fake })
  const confirmedBind = (): void => {
    fake.replyNext({ binding: { installId: getOrCreateAnonymousUserId(), platform: 'wecom', appId: 'aibot_conv' } })
  }
  try {
    // 第一轮：登记确认 → 解绑超时（结局未知，标记保留）。
    confirmedBind()
    const created1 = await callRoute(harness, IM_BOTS_PATH, {
      platform: 'wecom', botId: 'aibot_conv', secret: 'tok-1', label: 'One', enabled: false,
    })
    assert.equal(created1.code, 200)
    const id1 = (JSON.parse(created1.body) as { bot: { id: string } }).bot.id
    await waitFor(() => fake.calls.at(0))
    fake.complete()
    await fake.done.at(0)
    fake.failNext(new WorkbenchMcpError('workbench_call_timeout', 'no response'))
    const removed1 = await callRoute(harness, IM_BOTS_DELETE_PATH, { id: id1 })
    assert.equal(removed1.code, 200)
    await waitFor(() => fake.calls.length === 2)
    const unbindDone = fake.done.at(1)
    assert.ok(unbindDone !== undefined)
    await assert.rejects(() => unbindDone, (error: unknown) => error instanceof WorkbenchMcpError)
    await settle()
    const stuck = JSON.parse(await statusBody(harness)) as { bindingVerifications?: { action: string }[] }
    assert.equal(stuck.bindingVerifications?.length, 1, 'the timed-out unbind stays pending')
    assert.equal(stuck.bindingVerifications?.[0]?.action, 'unbind')
    // 第二轮：同主键重绑确认 → 解绑明确删除。present 的解绑随清更早 unbind——
    // 无论未知解绑何时落库，删除之后再删除结果都是不存在，它就此收敛。
    confirmedBind()
    const created2 = await callRoute(harness, IM_BOTS_PATH, {
      platform: 'wecom', botId: 'aibot_conv', secret: 'tok-2', label: 'Two', enabled: false,
    })
    assert.equal(created2.code, 200)
    const id2 = (JSON.parse(created2.body) as { bot: { id: string } }).bot.id
    await waitFor(() => fake.calls.length === 3)
    fake.complete()
    await fake.done.at(2)
    fake.replyNext({ removed: true })
    const removed2 = await callRoute(harness, IM_BOTS_DELETE_PATH, { id: id2 })
    assert.equal(removed2.code, 200)
    await waitFor(() => fake.calls.length === 4)
    fake.complete()
    await fake.done.at(3)
    await settle()
    const cleared = JSON.parse(await statusBody(harness)) as { bindingVerifications?: unknown[] }
    assert.equal(cleared.bindingVerifications, undefined, 'the settled unknown unbind leaves no hint behind')
    // 第三轮：再绑确认 → 解绑回执 removed:false。已收敛的未知解绑不再阻断整键收敛。
    confirmedBind()
    const created3 = await callRoute(harness, IM_BOTS_PATH, {
      platform: 'wecom', botId: 'aibot_conv', secret: 'tok-3', label: 'Three', enabled: false,
    })
    assert.equal(created3.code, 200)
    const id3 = (JSON.parse(created3.body) as { bot: { id: string } }).bot.id
    await waitFor(() => fake.calls.length === 5)
    fake.complete()
    await fake.done.at(4)
    fake.replyNext({ removed: false })
    const removed3 = await callRoute(harness, IM_BOTS_DELETE_PATH, { id: id3 })
    assert.equal(removed3.code, 200)
    await waitFor(() => fake.calls.length === 6)
    fake.complete()
    await fake.done.at(5)
    await settle()
    const after = JSON.parse(await statusBody(harness)) as { bindingVerifications?: unknown[] }
    assert.equal(after.bindingVerifications, undefined, 'the earlier unknown unbind is settled, so removed:false converges the target')
    fake.clear()
    await settle()
  } finally {
    await harness.close()
  }
})
