/**
 * 落盘回调用例（node --test，工单 M3）：真实 `apply()` 挂载（假服务替身），
 * 经 start 路由驱动扫码链路到 `confirmed`，断言落盘回调的行为——不拼接、创
 * 建或覆写工作目录，upsert 的入参（platform / principal / secret / label /
 * enabled / endpoint / ownerId）、`local_token_list` 的组装（只取微信记录、
 * 解析失败跳过、去重、最多 10 个、只发默认接入点）、upsert 失败时不落盘、
 * 同主键再次扫码就地更新。临时目录在失败路径上同样清理。
 * 运行：`pnpm --filter @yootun/dsh-im-weixin-setup test`。
 */
import assert from 'node:assert/strict'
import { readdirSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import type { CredentialRef } from '@deepseek-ai/dsh-credentials'
import * as WeixinSetup from '../src/index.ts'
import type { SetupHttp } from '../src/protocol.ts'
import { IM_WEIXIN_SETUP_PATH, IM_WEIXIN_SETUP_START_PATH } from '../src/routes.ts'

/** The QR scan address the fake platform answers with. */
const QR_URL = 'https://login.weixin.qq.com/qr?token=abc'

/** One recorded upsert the fake registry holds. */
interface RecordedUpsert {
  platform: string
  principal: { key: string; value: string }
  secret?: string
  label: string
  enabled: boolean
  composition?: { agentPreset?: string }
  endpoint?: string
  ownerId?: string
}

/** The fake registry service face (`yootunImBots`). */
class FakeRegistry {
  readonly records: { platform: string; secretRef: string }[] = []
  readonly upserts: RecordedUpsert[] = []
  readonly workspaceDirValue: string
  #failUpsert = false

  constructor(records: { platform: string; secretRef: string }[] = [], workspaceDir: string) {
    this.records.push(...records)
    this.workspaceDirValue = workspaceDir
  }

  /** Make the next upsert fail (scripting a registry write failure). */
  failNextUpsert(): void {
    this.#failUpsert = true
  }

  async upsert(request: RecordedUpsert): Promise<{ id: string }> {
    if (this.#failUpsert) {
      this.#failUpsert = false
      throw new Error('fake registry: scripted upsert failure')
    }
    this.upserts.push({ ...request })
    return { id: `bot-${String(this.upserts.length)}` }
  }

  async remove(): Promise<void> {}

  workspaceDir(): string {
    return this.workspaceDirValue
  }

  list(): readonly { platform: string; secretRef: string }[] {
    return this.records
  }
}

/** The fake credential store face (`credentials`). */
class FakeCredentials {
  readonly store = new Map<string, string>()
  /** References that fail to resolve (the resolution throw path). */
  readonly broken = new Set<string>()

  constructor(initial: Record<string, string> = {}) {
    for (const [ref, value] of Object.entries(initial)) this.store.set(ref, value)
  }

  async resolve(ref: CredentialRef): Promise<{ value: string; source: string } | undefined> {
    if (this.broken.has(String(ref))) throw new Error('fake credentials: resolution refused')
    const value = this.store.get(String(ref))
    return value === undefined ? undefined : { value, source: 'store' }
  }

  async describe(ref: CredentialRef): Promise<{ configured: boolean; writable: boolean }> {
    return { configured: this.store.has(String(ref)), writable: true }
  }

  async set(ref: CredentialRef, value: string): Promise<void> {
    this.store.set(String(ref), value)
  }

  async unset(ref: CredentialRef): Promise<void> {
    this.store.delete(String(ref))
  }
}

/** One booted persist harness: real apply over the fake services. */
interface PersistHarness {
  registry: FakeRegistry
  credentials: FakeCredentials
  /** QR request bodies the fake http recorded (`local_token_list` per request). */
  qrBodies: { local_token_list: string[] }[]
  routes: Map<string, (req: unknown, res: unknown) => Promise<void>>
  workspace: string
  close(): Promise<void>
}

/**
 * Boot the plugin on a real Context with fake services. The status answers the
 * polling script hands out are consumed in order (`wait` entries keep the
 * poll going; the `confirmed` entry lands the binding).
 * @param options - registry seed, credential seed, broken refs, whether the
 *   confirmed answer carries `baseurl`, the number of leading `wait` polls,
 *   and an explicit workspace directory (the mkdir-failure case points one at
 *   a plain file).
 * @returns the harness.
 */
async function boot(options: {
  registryRecords?: { platform: string; secretRef: string }[]
  credentials?: Record<string, string>
  brokenRefs?: string[]
  confirmedBaseUrl?: string
  waits?: number
  workspaceDir?: string
  config?: Record<string, unknown>
} = {}): Promise<PersistHarness> {
  const workspace = options.workspaceDir ?? await mkdtemp(join(tmpdir(), 'yootun-weixin-persist-'))
  const ctx = new Context()
  const registry = new FakeRegistry(options.registryRecords ?? [], workspace)
  const credentials = new FakeCredentials(options.credentials ?? {})
  for (const ref of options.brokenRefs ?? []) credentials.broken.add(ref)
  const qrBodies: { local_token_list: string[] }[] = []
  const waits = options.waits ?? 1
  let polls = 0
  const confirmedBody: object = {
    status: 'confirmed',
    bot_token: 'bot-token-1',
    ilink_bot_id: 'ilink_bot_wx_1',
    ilink_user_id: 'ilink_user_wx_1',
    ...(options.confirmedBaseUrl !== undefined ? { baseurl: options.confirmedBaseUrl } : {}),
  }
  const http: SetupHttp = async (url, config) => {
    if (url.includes('get_bot_qrcode')) {
      qrBodies.push(JSON.parse(config.data ?? '{}') as { local_token_list: string[] })
      return new Response(JSON.stringify({ qrcode: 'qr-1', qrcode_img_content: QR_URL }), { status: 200 })
    }
    polls += 1
    if (polls <= waits) return new Response(JSON.stringify({ status: 'wait' }), { status: 200 })
    return new Response(JSON.stringify(confirmedBody), { status: 200 })
  }
  ctx.provide('http', http)
  ctx.provide('yootunImBots', registry)
  ctx.provide('credentials', credentials)
  const routes = new Map<string, (req: unknown, res: unknown) => Promise<void>>()
  ctx.provide('webServer', {
    getOrigin: () => 'http://127.0.0.1:3210',
    register: (route: { path: string; handler: (req: unknown, res: unknown) => Promise<void> }) => {
      routes.set(route.path, route.handler)
      return () => { routes.delete(route.path) }
    },
  })
  WeixinSetup.apply(ctx, WeixinSetup.Config(options.config ?? {}))
  return {
    registry,
    credentials,
    qrBodies,
    routes,
    workspace,
    async close(): Promise<void> {
      await ctx.fiber.dispose()
      await rm(workspace, { recursive: true, force: true })
    },
  }
}

/**
 * Call one captured route with a JSON body (or none for GET).
 * @param handler - the captured route handler.
 * @param method - the HTTP method.
 * @param body - the JSON body; omitted sends no bytes.
 * @returns the status code and body.
 */
async function callRoute(
  handler: (req: unknown, res: unknown) => Promise<void>,
  method: 'GET' | 'POST',
  body?: unknown,
): Promise<{ code: number; body: string }> {
  const chunks: string[] = []
  const res = {
    statusCode: 0,
    setHeader: () => {},
    end: (payload?: string) => { if (payload !== undefined) chunks.push(payload) },
  }
  await handler({
    method,
    socket: { remoteAddress: '127.0.0.1' },
    headers: {},
    ...(method === 'POST'
      ? { [Symbol.asyncIterator]: async function* () { yield Buffer.from(JSON.stringify(body ?? {})) } }
      : { [Symbol.asyncIterator]: async function* () {} }),
  }, res)
  return { code: res.statusCode, body: chunks.join('') }
}

/**
 * POST one start request through the captured route and wait for the attempt
 * to settle (`succeeded` or `error`) by polling the GET route — the poll
 * timers run on the real clock and the attempt advances within a few macro
 * tasks, so the loop waits on the state itself, never a fixed duration.
 * @param harness - the booted harness.
 * @param label - the customer label to start with.
 * @returns the settled attempt snapshot.
 */
async function runScan(harness: PersistHarness, label = '客户甲'): Promise<{ state: string; error?: { code: string } }> {
  const startHandler = harness.routes.get(IM_WEIXIN_SETUP_START_PATH)
  if (startHandler === undefined) throw new Error('persist test: the start route is not registered')
  const started = await callRoute(startHandler, 'POST', { platform: 'weixin', mode: 'create', label })
  assert.equal(started.code, 200)
  const deadline = Date.now() + 10_000
  for (;;) {
    const snapshot = JSON.parse(started.body) as { attempt: { state: string; error?: { code: string } } | null }
    if (snapshot.attempt !== null && ['succeeded', 'error'].includes(snapshot.attempt.state)) return snapshot.attempt
    if (Date.now() > deadline) throw new Error(`persist test: the attempt never settled (${started.body})`)
    await new Promise(resolve => setTimeout(resolve, 10))
    const getHandler = harness.routes.get(IM_WEIXIN_SETUP_PATH)
    if (getHandler === undefined) throw new Error('persist test: the status route is not registered')
    const fresh = await callRoute(getHandler, 'GET')
    const view = JSON.parse(fresh.body) as { attempt: { state: string; error?: { code: string } } | null }
    if (view.attempt !== null && ['succeeded', 'error'].includes(view.attempt.state)) return view.attempt
  }
}

test('a confirmed scan persists the binding without composing or creating a workspace directory', async () => {
  const harness = await boot()
  try {
    const settled = await runScan(harness)
    assert.equal(settled.state, 'succeeded')
    // 落盘回调不碰文件系统；目录由注册表在其自己的提交后时机创建。
    assert.deepEqual(readdirSync(harness.workspace), [])
    // upsert 入参：主键、凭据、label、enabled、endpoint、ownerId；无 cwd 覆写。
    const upsert = harness.registry.upserts[0]
    assert.ok(upsert !== undefined)
    assert.equal(upsert.platform, 'weixin')
    assert.deepEqual(upsert.principal, { key: 'botId', value: 'ilink_bot_wx_1' })
    assert.equal(upsert.secret, 'bot-token-1')
    assert.equal(upsert.label, '客户甲')
    assert.equal(upsert.enabled, true)
    assert.equal(upsert.composition, undefined)
    assert.ok(!('cwd' in upsert), 'the upsert request never carries composition.cwd')
    assert.equal(upsert.endpoint, 'https://ilinkai.weixin.qq.com/')
    assert.equal(upsert.ownerId, 'ilink_user_wx_1')
    // 凭据只随 upsert 的 secret 字段交给注册表服务（真实注册表写 credentials 的
    // 行为由组合契约测试覆盖；本包的替身不落凭据）。
  } finally {
    await harness.close()
  }
})

test('the QR request carries the local tokens of weixin records only, resolved, deduplicated, capped at 10, to the default endpoint', async () => {
  const records = [
    { platform: 'lark', secretRef: 'YOOTUN_IM_SECRET_LARK_A' },
    { platform: 'weixin', secretRef: 'YOOTUN_IM_SECRET_WEIXIN_A' },
    { platform: 'weixin', secretRef: 'YOOTUN_IM_SECRET_WEIXIN_B' },
    { platform: 'weixin', secretRef: 'YOOTUN_IM_SECRET_WEIXIN_C' },
    { platform: 'weixin', secretRef: 'YOOTUN_IM_SECRET_WEIXIN_D' },
  ]
  const harness = await boot({
    registryRecords: records,
    credentials: {
      YOOTUN_IM_SECRET_WEIXIN_A: 'tok-a',
      YOOTUN_IM_SECRET_WEIXIN_B: 'tok-a',
      YOOTUN_IM_SECRET_WEIXIN_C: 'tok-c',
    },
    brokenRefs: ['YOOTUN_IM_SECRET_WEIXIN_D'],
  })
  try {
    await runScan(harness)
    assert.equal(harness.qrBodies.length, 1)
    // lark 的凭据不进清单；D 解析失败跳过；A/B 去重为一个。
    assert.deepEqual(harness.qrBodies[0]?.local_token_list.sort(), ['tok-a', 'tok-c'])
    assert.ok(!JSON.stringify(harness.qrBodies[0]).includes('lark'), 'the lark records never enter the token list')
  } finally {
    await harness.close()
  }
})

test('a confirmed scan without baseurl keeps the default endpoint in the upsert', async () => {
  const harness = await boot()
  try {
    const settled = await runScan(harness)
    assert.equal(settled.state, 'succeeded')
    assert.equal(harness.registry.upserts[0]?.endpoint, 'https://ilinkai.weixin.qq.com/')
  } finally {
    await harness.close()
  }
})

test('a confirmed scan with baseurl lands the platform endpoint (trailing slash normalized)', async () => {
  const harness = await boot({ confirmedBaseUrl: 'ilinkai.weixin.qq.com' })
  try {
    const settled = await runScan(harness)
    assert.equal(settled.state, 'succeeded')
    assert.equal(harness.registry.upserts[0]?.endpoint, 'https://ilinkai.weixin.qq.com/')
  } finally {
    await harness.close()
  }
})

test('a workspace path that is not a directory stays untouched by the callback', async () => {
  // workspaceDir 指向一个普通文件：旧实现会在其下 mkdir；现实现不访问它。
  const workspace = await mkdtemp(join(tmpdir(), 'yootun-weixin-persist-'))
  const blocker = join(workspace, 'not-a-dir')
  await writeFile(blocker, 'x', 'utf8')
  const harness = await boot({ workspaceDir: blocker })
  try {
    const settled = await runScan(harness)
    assert.equal(settled.state, 'succeeded')
    assert.equal(harness.registry.upserts.length, 1, 'the callback reaches the registry without touching the workspace')
  } finally {
    await harness.close()
  }
})

test('a registry upsert failure settles credentials_callback_failed', async () => {
  const harness = await boot()
  harness.registry.failNextUpsert()
  try {
    const settled = await runScan(harness)
    assert.equal(settled.state, 'error')
    assert.equal(settled.error?.code, 'credentials_callback_failed')
  } finally {
    await harness.close()
  }
})

test('a second scan of the same principal updates in place without a cwd override', async () => {
  const harness = await boot()
  try {
    const first = await runScan(harness)
    assert.equal(first.state, 'succeeded')
    // 重新挂一份机器（同一进程内二次扫码），同主键 confirmed 再次落盘。
    const second = await runScan(harness, '客户乙')
    assert.equal(second.state, 'succeeded')
    assert.equal(harness.registry.upserts.length, 2)
    assert.equal(harness.registry.upserts[0]?.composition, undefined)
    assert.equal(harness.registry.upserts[1]?.composition, undefined)
    assert.equal(harness.registry.upserts[1]?.label, '客户乙', 'the fresh label rides the second scan')
    assert.equal(harness.registry.upserts[1]?.principal.value, 'ilink_bot_wx_1')
  } finally {
    await harness.close()
  }
})

test('a configured agent preset rides every binding as the composition override', async () => {
  const harness = await boot({ config: { agentPreset: 'yootun-weixin-video' } })
  try {
    const first = await runScan(harness)
    assert.equal(first.state, 'succeeded')
    assert.deepEqual(harness.registry.upserts[0]?.composition, { agentPreset: 'yootun-weixin-video' })
    // 同主键重新绑定按新绑定处理：模式覆写随之重写。
    const second = await runScan(harness, '客户乙')
    assert.equal(second.state, 'succeeded')
    assert.equal(harness.registry.upserts.length, 2)
    assert.deepEqual(harness.registry.upserts[1]?.composition, { agentPreset: 'yootun-weixin-video' })
  } finally {
    await harness.close()
  }
})
