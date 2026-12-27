/**
 * Host 入口装配测试（node --test，真实 apply + 真实 Cordis Context + 真实回环
 * HTTP + 真实生命周期 + 临时员工根）：真实入口经 `resolveCreativeConfig` 装配
 * 授权代次服务、员工代次生命周期与两个同源路由；按开工原票选取会话的全链路
 * （bootstrap 模型目录与预算投影；创建的部署面前置拦截默认禁止付费且零登记
 * 零通道调用；受理全链恰一次 MCP 创建与 run 投影；文件路由按票打开对应员工
 * 图库租约）；换人的跨员工隔离与在途失效（旧请求稳定 ACCESS_UNAVAILABLE，业
 * 务零调用）；卸载有界（路由撤销、票据清空、卡住的收尾不拖住总时长且写安全
 * 诊断、无 unhandled rejection）。全程合成连接器与临时根，不联网、无真实付费
 * 调用。
 * 运行：`node --test tests/creative-assembly.test.ts`。
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import type { ConnectorInvalidationReason, WorkbenchCaller, WorkbenchDomain } from '@yootun/dsh-workbench-mcp'
import { runInRootQueue } from '@yootun/dsh-workbench-host-kit'
import { DEFAULT_MODEL_ID } from '../src/host/catalog.ts'
import { openCreativeGallery, type CreativeGallery } from '../src/host/gallery.ts'
import { newIntentId, parseRemoteTaskId, type AssetId } from '../src/host/ids.ts'
import { IMAGE_CREATE_TOOL_NAME } from '../src/host/media.ts'
import type { RunSettings } from '../src/host/model.ts'
import { employeeRootLayout } from '../src/host/partition.ts'
import { FILE_ROUTE_PATH, ROUTE_PATH } from '../src/host/route.ts'
import { apply, FILE_ROUTE_PATH as ENTRY_FILE_ROUTE_PATH, ROUTE_PATH as ENTRY_ROUTE_PATH, type CreativeAccessService, type CreativeHostContext } from '../src/index.ts'

/** 入口与路由模块的同路径一致性（两处常量同一事实）。 */
assert.equal(ENTRY_ROUTE_PATH, ROUTE_PATH)
assert.equal(ENTRY_FILE_ROUTE_PATH, FILE_ROUTE_PATH)

// ---------------------------------------------------------------------------
// 合成连接器：脚本化授权载荷、创建受理与查询挂起；记录全部调用。
// ---------------------------------------------------------------------------

/** 合法请求设置（默认模型、自动比例、1K、PNG）。 */
const SETTINGS: RunSettings = {
  channel: 'ark',
  model: DEFAULT_MODEL_ID,
  ratio: null,
  resolution: '1K',
  outputFormat: 'png',
  background: 'auto',
  optimizeMode: 'standard',
}

/** 真实 tools 严格授权投影形态：restricted + ok + 明确 creative。 */
function grantedPayload(employeeId: string): unknown {
  return {
    mode: 'restricted',
    reason: 'ok',
    employee: { employeeId, account: 'E001', displayName: '甲' },
    role: { code: 'creator', name: 'Creator' },
    workbenches: ['wx', 'creative'],
  }
}

/** 批量受理快照（N=4 的批次形态：requestedCount 且无 items）。 */
function batchAcceptance(count: number): unknown {
  return {
    id: parseRemoteTaskId('ark_image_batch_00000000000000000000000000000001'),
    channel: 'ark',
    kind: 'image',
    status: 'queued',
    requestedCount: count,
    created_at: '2026-12-16T08:32:00Z',
    idempotentReplay: false,
  }
}

/** 挂起直到取消信号中止（受理后的跟踪停在这里；dispose 经 abort 收口）。 */
function hangUntilAborted(signal: AbortSignal | undefined): Promise<never> {
  if (signal === undefined) return new Promise<never>(() => {})
  if (signal.aborted) return Promise.reject(new Error('the scripted tool call was aborted'))
  return new Promise<never>((_, reject) => {
    signal.addEventListener('abort', () => { reject(new Error('the scripted tool call was aborted')) }, { once: true })
  })
}

interface ConnectorCall {
  readonly caller: WorkbenchCaller
  readonly domain: WorkbenchDomain
  readonly name: string
  readonly args: unknown
  readonly signal: AbortSignal | undefined
}

/** 合成 Workbench MCP 连接器：脚本化各工具响应；hr 解析可挂起制造在途窗口。 */
class AssemblyConnector {
  readonly calls: ConnectorCall[] = []
  readonly invalidateListeners = new Set<(reason: ConnectorInvalidationReason) => void>()
  /** 下一轮授权解析读取的载荷。 */
  payload: unknown = null
  /** 脚本化创建/查询响应；缺省挂起直到取消。 */
  readonly scripted = new Map<string, () => { structuredContent: unknown; content: unknown }>()
  /** 授权解析挂起点（在途换人窗口的确定性制造）。 */
  private holdResolution: Promise<void> | null = null
  private releaseHold: (() => void) | null = null

  async callTool(caller: WorkbenchCaller, domain: WorkbenchDomain, name: string, args: unknown, signal?: AbortSignal): Promise<{ structuredContent: unknown; content: unknown }> {
    this.calls.push({ caller, domain, name, args, signal })
    if (name === 'workbench_hr_access_my_workbenches') {
      if (this.holdResolution !== null) await this.holdResolution
      return { structuredContent: this.payload, content: [] }
    }
    const scripted = this.scripted.get(name)
    if (scripted !== undefined) return scripted()
    await hangUntilAborted(signal)
    throw new Error('unreachable: the hang resolves only via abort rejection')
  }

  onInvalidate(listener: (reason: ConnectorInvalidationReason) => void): () => void {
    this.invalidateListeners.add(listener)
    return () => { this.invalidateListeners.delete(listener) }
  }

  /** 以真实连接器的口径同步分发一次失效。 */
  fireInvalidate(reason: ConnectorInvalidationReason = 'credential'): void {
    for (const listener of [...this.invalidateListeners]) listener(reason)
  }

  /** 从下一次授权解析调用开始挂起（直到 {@linkcode releaseResolution}）。 */
  holdResolutionCalls(): void {
    let release!: () => void
    this.holdResolution = new Promise<void>((resolve) => { release = resolve })
    this.releaseHold = release
  }

  /** 释放挂起的授权解析调用（以当前载荷响应）。 */
  releaseResolutionCalls(): void {
    this.holdResolution = null
    this.releaseHold?.()
    this.releaseHold = null
  }

  createCalls(): ConnectorCall[] {
    return this.calls.filter((call) => call.name === IMAGE_CREATE_TOOL_NAME)
  }
}

// ---------------------------------------------------------------------------
// 装配启动：真实 apply + 结构化 webServer 门面 + 真实回环 HTTP 服务器。
// ---------------------------------------------------------------------------

interface BootedHost {
  url: string
  service: CreativeAccessService
  connector: AssemblyConnector
  routes: Map<string, (req: IncomingMessage, res: ServerResponse) => Promise<void>>
  /** 卸载诊断（预算耗尽、收尾卡住等安全事实；不含敏感值）。 */
  warnings: string[]
  root: string
  ctx: Context
  server: ReturnType<typeof createServer>
  close(): Promise<void>
}

/** 启动配置：临时根、快速轮询、小卸载预算；按需开启下载批准、批量与图库关闭预算。 */
function hostConfig(root: string, options: { readonly downloads?: boolean; readonly openai?: boolean; readonly batchEnabled?: boolean; readonly closeTimeoutMs?: number } = {}): Record<string, unknown> {
  return {
    stateDir: root,
    disposeBudgetMs: 500,
    polling: { baseDelayMs: 5, maxDelayMs: 10, maxBackoffAttempts: 2, jitterRatio: 0 },
    ...(options.closeTimeoutMs === undefined ? {} : { gallery: { closeTimeoutMs: options.closeTimeoutMs } }),
    ...(options.downloads === true || options.openai === true
      ? {
          downloads: {
            approvedHosts: [{ host: 'products.example.invalid', ports: [443] }],
            ...(options.openai === true ? { openaiHost: 'products.example.invalid' } : {}),
          },
        }
      : {}),
    ...(options.batchEnabled === true ? { batchEnabled: true } : {}),
  }
}

/** Boot 真实插件：真实 Context、真实 apply、合成员工与临时根；路由挂真实回环服务器。 */
async function bootHost(options: { readonly employeeId?: string; readonly downloads?: boolean; readonly openai?: boolean; readonly batchEnabled?: boolean; readonly closeTimeoutMs?: number } = {}): Promise<BootedHost> {
  const root = await mkdtemp(join(tmpdir(), 'creative-assembly-'))
  const connector = new AssemblyConnector()
  connector.payload = grantedPayload(options.employeeId ?? 'employee-001')
  const routes = new Map<string, (req: IncomingMessage, res: ServerResponse) => Promise<void>>()
  const warnings: string[] = []

  const server = createServer((req, res) => {
    const handler = routes.get((req.url ?? '').split('?')[0] ?? '')
    if (handler === undefined) {
      res.statusCode = 404
      res.end()
      return
    }
    void handler(req, res)
  })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => resolve()) })
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  const origin = `http://127.0.0.1:${String(address.port)}`

  const ctx = new Context()
  ctx.provide('yootunWorkbench', connector)
  const host: CreativeHostContext = {
    webServer: {
      getOrigin: () => origin,
      register: (input) => {
        routes.set(input.path, input.handler)
        return () => { routes.delete(input.path) }
      },
    },
    yootunWorkbench: connector,
    logger: { warn: (message) => { warnings.push(message) } },
    provide: (name, value) => { ctx.provide(name, value) },
    effect: (fn, effectName) => ctx.effect(fn, effectName),
  }
  apply(host, hostConfig(root, options))

  const service: CreativeAccessService | undefined = ctx.get('yootunCreativeAccess')
  if (service === undefined) throw new Error('yootunCreativeAccess was not provided')

  let closed = false
  return {
    url: origin,
    service,
    connector,
    routes,
    warnings,
    root,
    ctx,
    server,
    async close(): Promise<void> {
      if (!closed) {
        closed = true
        await ctx.fiber.dispose()
      }
      // 关闭前断开活跃连接（含被测试暂停的流），让后台收尾随即落定。
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => { server.close((error) => { if (error === undefined) resolve(); else reject(error) }) })
      await rm(root, { recursive: true, force: true })
    },
  }
}

/** POST 合成 body 到同源路径；返回状态、JSON 与头。 */
async function post(serverUrl: string, path: string, body: unknown): Promise<{ status: number; payload: Record<string, unknown>; headers: Record<string, string> }> {
  const response = await fetch(`${serverUrl}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: serverUrl },
    body: JSON.stringify(body),
  })
  const text = await response.text()
  let payload: Record<string, unknown>
  try {
    payload = JSON.parse(text) as Record<string, unknown>
  } catch {
    payload = { unparsed: text }
  }
  const headerRecord: Record<string, string> = {}
  response.headers.forEach((value, name) => { headerRecord[name] = value })
  return { status: response.status, payload, headers: headerRecord }
}

/** 合法 create 请求体（count 与其余字段可覆写）。 */
function createBody(count: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    action: 'create',
    intentId: newIntentId(),
    prompt: '合成提示词：山湖与白帆',
    model: DEFAULT_MODEL_ID,
    ratio: null,
    resolution: '1K',
    count,
    references: [],
    ...overrides,
  }
}

/** openai 通道受理快照（单图形态；id 为完整 openai_image_32hex）。 */
function openaiAcceptance(): unknown {
  return {
    id: parseRemoteTaskId(`openai_image_${'c'.repeat(32)}`),
    channel: 'openai',
    kind: 'image',
    status: 'queued',
    created_at: '2026-12-18T08:32:00Z',
    idempotentReplay: false,
  }
}

/**
 * 在生命周期尚未打开该员工会话之前，直接打开同一员工根预置一份已保存作品
 * 并释放单写者锁（路由首次请求时生命周期自己打开的会话即可读到这份索引）。
 */
async function seedAsset(root: string, employeeId: string): Promise<AssetId> {
  const gallery: CreativeGallery = await openCreativeGallery(root, employeeId)
  try {
    const registration = await gallery.store.registerRun({
      intentId: newIntentId(),
      intentDigest: 'a'.repeat(64),
      prompt: `${employeeId} 的合成提示词`,
      settings: SETTINGS,
      requestedCount: 1,
      referenceCount: 0,
    })
    const runId = registration.run.runId
    await gallery.store.updateRun(runId, (draft) => ({ ...draft, phase: 'tracking', remoteId: parseRemoteTaskId('ark_image_single_00000000000000000000000000000001') }))
    const assetId = await gallery.store.reserveAsset(runId, 1)
    await writeFile(gallery.layout.originalPath(assetId, 'png'), Buffer.alloc(64, 0x3c), { mode: 0o600 })
    await writeFile(gallery.layout.thumbPath(assetId, 'png'), Buffer.alloc(32, 0x3e), { mode: 0o600 })
    await gallery.store.commitAsset(assetId, { mime: 'image/png', width: 8, height: 8, bytes: 64, sha256: 'b'.repeat(64) })
    return assetId
  } finally {
    await gallery.dispose()
  }
}

/** 轮询等待一个异步事实（授权落定等）；超时按断言失败结束。 */
async function waitFor(label: string, probe: () => boolean): Promise<void> {
  for (let waited = 0; waited < 3000; waited += 20) {
    if (probe()) return
    await new Promise<void>((resolve) => { setTimeout(resolve, 20) })
  }
  assert.fail(`timed out waiting for ${label}`)
}

// ---------------------------------------------------------------------------
// 用例。
// ---------------------------------------------------------------------------

test('真实入口装配：两个同源路由经真实 apply 登记，bootstrap 全链投出模型目录与预算', async () => {
  const host = await bootHost()
  try {
    await waitFor('authorization', () => host.service.state.getSnapshot().phase === 'authorized')
    assert.equal(host.routes.size, 2)
    assert.ok(host.routes.has(ROUTE_PATH))
    assert.ok(host.routes.has(FILE_ROUTE_PATH))

    const result = await post(host.url, ROUTE_PATH, { action: 'bootstrap' })
    assert.equal(result.status, 200)
    assert.equal(result.payload.status, 'ok')
    const models = result.payload['models']
    assert.ok(Array.isArray(models) && models.length > 0, '可显示模型目录非空')
    assert.equal((result.payload['defaults'] as Record<string, unknown> | undefined)?.['modelId'], DEFAULT_MODEL_ID)
    // 最小披露：不下发凭证、私有根目录或员工可写 ID。
    const text = JSON.stringify(result.payload)
    assert.equal(text.includes(host.root), false)
    assert.equal(text.includes('employee-001'), false)
    // bootstrap 的授权解析走真实服务：hr 工具调用发生过。
    assert.equal(host.connector.calls.some((call) => call.name === 'workbench_hr_access_my_workbenches'), true)
  } finally {
    await host.close()
  }
})

test('付费前置默认禁止：无批准域时创建不可用且零通道调用；批量默认关闭', async () => {
  const host = await bootHost()
  try {
    await waitFor('authorization', () => host.service.state.getSnapshot().phase === 'authorized')
    const denied = await post(host.url, ROUTE_PATH, createBody(1))
    assert.equal(denied.status, 200)
    assert.equal(denied.payload['reason'], 'CREATIVE_CREATION_UNAVAILABLE', '默认无批准域：创建在付费调用前拒绝')
    assert.equal(host.connector.createCalls().length, 0, '拒绝路径零 MCP 创建调用')
  } finally {
    await host.close()
  }
})

test('openai 前置：openaiHost 未配置时 GPT 创建在付费动作前拒绝且零登记零调用', async () => {
  const host = await bootHost({ employeeId: 'employee-001', downloads: true })
  try {
    await waitFor('authorization', () => host.service.state.getSnapshot().phase === 'authorized')
    // bootstrap 不暴露 GPT 档案（部署未配置 downloads.openaiHost）。
    const boot = await post(host.url, ROUTE_PATH, { action: 'bootstrap' })
    const models = boot.payload['models'] as Array<Record<string, unknown>>
    assert.ok(models.every((model) => model['channel'] !== 'openai'), '未配置 openaiHost 时 bootstrap 不暴露 GPT')

    // 直调同源路由的 GPT 创建也被唯一拦截点拒绝：零登记、零解码、零通道调用。
    const denied = await post(host.url, ROUTE_PATH, createBody(1, { model: 'gpt-image-2.5-sunburst' }))
    assert.equal(denied.status, 200)
    assert.equal(denied.payload['reason'], 'CREATIVE_CREATION_UNAVAILABLE', 'GPT 创建在付费动作前拒绝')
    assert.equal(denied.payload['detail'], 'the openai channel is not enabled in this deployment')
    assert.equal(host.connector.createCalls().length, 0, '拒绝路径零 MCP 创建调用')
    const runs = await post(host.url, ROUTE_PATH, { action: 'recent', limit: 60 })
    assert.deepEqual(runs.payload['runs'], [], '拒绝路径零意图登记')
  } finally {
    await host.close()
  }
})

test('openai 全链：配置 openaiHost 后 bootstrap 暴露 GPT 且创建受理投影 openai 通道', async () => {
  const host = await bootHost({ employeeId: 'employee-001', openai: true, batchEnabled: true })
  try {
    await waitFor('authorization', () => host.service.state.getSnapshot().phase === 'authorized')
    const boot = await post(host.url, ROUTE_PATH, { action: 'bootstrap' })
    const models = boot.payload['models'] as Array<Record<string, unknown>>
    const gpt = models.find((model) => model['modelId'] === 'gpt-image-2.5-sunburst')
    assert.ok(gpt !== undefined, '配置 openaiHost 后 bootstrap 暴露 GPT 档案')
    assert.equal(gpt['channel'], 'openai')
    assert.equal(gpt['maxReferences'], 10)
    assert.equal(gpt['maxCount'], 1)

    host.connector.scripted.set(IMAGE_CREATE_TOOL_NAME, () => ({ structuredContent: openaiAcceptance(), content: [] }))
    const body = createBody(1, { model: 'gpt-image-2.5-sunburst', count: 1 })
    const result = await post(host.url, ROUTE_PATH, body)
    assert.equal(result.status, 200)
    assert.equal(result.payload.status, 'ok')
    const run = result.payload['run'] as Record<string, unknown>
    assert.equal((run['settings'] as Record<string, unknown>)['channel'], 'openai')
    assert.equal(run['remoteId'], `openai_image_${'c'.repeat(32)}`)
    const create = host.connector.createCalls()[0]
    assert.ok(create !== undefined)
    const request = (create.args as Record<string, unknown>)['request'] as Record<string, unknown>
    assert.equal(request['channel'], 'openai')
    assert.equal(request['model'], 'gpt-image-2.5-sunburst')
  } finally {
    await host.close()
  }
})

test('批量前置：下载批准但批量默认关闭，多张意图零登记零调用', async () => {
  const host = await bootHost({ employeeId: 'employee-001', downloads: true })
  try {
    await waitFor('authorization', () => host.service.state.getSnapshot().phase === 'authorized')
    const rejected = await post(host.url, ROUTE_PATH, createBody(4))
    assert.equal(rejected.status, 200)
    assert.equal(rejected.payload['reason'], 'CREATIVE_BATCH_DISABLED', '批量受理默认关闭')
    assert.equal(host.connector.createCalls().length, 0, '拒绝路径零 MCP 创建调用')
  } finally {
    await host.close()
  }
})

test('受理全链：下载批准且批量开启，N=4 恰一次 MCP 创建且 run 投影四槽', async () => {
  const host = await bootHost({ employeeId: 'employee-001', downloads: true, batchEnabled: true })
  try {
    await waitFor('authorization', () => host.service.state.getSnapshot().phase === 'authorized')
    host.connector.scripted.set(IMAGE_CREATE_TOOL_NAME, () => ({ structuredContent: batchAcceptance(4), content: [] }))

    const body = createBody(4)
    const result = await post(host.url, ROUTE_PATH, body)
    assert.equal(result.status, 200)
    assert.equal(result.payload.status, 'ok')

    // 恰一次 MCP 创建：caller/domain/工具名封闭，count 外层透传，幂等键随机。
    const createCalls = host.connector.createCalls()
    assert.equal(createCalls.length, 1, '一次意图恰一次创建调用')
    const create = createCalls[0]
    assert.ok(create !== undefined)
    assert.equal(create.caller, 'creative-workbench')
    assert.equal(create.domain, 'image')
    const args = create.args as Record<string, unknown>
    assert.equal(args['confirm'], true)
    assert.equal(args['count'], 4)
    assert.equal((args['request'] as Record<string, unknown> | undefined)?.['model'], DEFAULT_MODEL_ID)
    assert.equal((args['request'] as Record<string, unknown> | undefined)?.['prompt'], body['prompt'])
    assert.equal(typeof args['idempotencyKey'], 'string')
    assert.notEqual(args['idempotencyKey'], body['prompt'], '幂等键不是提示词派生')

    // run 投影：受理快照落盘、四槽、阶段进入跟踪。
    const run = result.payload['run'] as Record<string, unknown>
    assert.equal(run['phase'], 'tracking')
    assert.equal(run['requestedCount'], 4)
    assert.equal(run['remoteId'], 'ark_image_batch_00000000000000000000000000000001')
    const slots = run['slots'] as Array<Record<string, unknown>>
    assert.equal(slots.length, 4)
    assert.deepEqual(slots.map((slot) => slot['index']), [1, 2, 3, 4])
    assert.equal(result.payload['replayed'], false)
  } finally {
    await host.close()
  }
})

test('按票选取与跨员工隔离：keep-alive 读图释放租约，换人后旧作品不可见、新会话独立可读', async () => {
  const host = await bootHost()
  try {
    await waitFor('authorization', () => host.service.state.getSnapshot().phase === 'authorized')
    // 生命周期尚未打开会话：先在员工甲根上预置作品并释放锁。
    const assetA = await seedAsset(host.root, 'employee-001')

    // keep-alive（fetch 默认复用连接）串行读图：响应正常结束，租约在 finally
    // 释放——后续切换或删除不等收尾预算即可推进。
    const served = await post(host.url, FILE_ROUTE_PATH, { assetId: assetA, variant: 'original' })
    assert.equal(served.status, 200)
    assert.equal(served.headers['content-type'], 'image/png')

    // 凭证换代到员工乙：授权代次前进；乙的预置作品在乙首次开根前写入。
    host.connector.payload = grantedPayload('employee-002')
    host.connector.fireInvalidate('credential')
    await waitFor('employee switch', () => host.service.state.getSnapshot().employeeId === 'employee-002')
    const assetB = await seedAsset(host.root, 'employee-002')

    const foreign = await post(host.url, FILE_ROUTE_PATH, { assetId: assetA, variant: 'original' })
    assert.equal(foreign.status, 200)
    assert.deepEqual(foreign.payload, { status: 'error', reason: 'CREATIVE_ASSET_NOT_FOUND' }, '员工乙读不到员工甲的作品')
    assert.equal(JSON.stringify(foreign.payload).includes('employee-001'), false, '不泄露存在性')

    const own = await post(host.url, FILE_ROUTE_PATH, { assetId: assetB, variant: 'original' })
    assert.equal(own.status, 200)
    assert.equal(own.headers['content-type'], 'image/png')
    assert.equal(own.payload['status'], undefined, '成功读取返回二进制而非 JSON 错误')
  } finally {
    await host.close()
  }
})

test('在途换人：授权解析等待期间失效，旧请求稳定 ACCESS_UNAVAILABLE 且业务零调用', async () => {
  const host = await bootHost()
  try {
    await waitFor('authorization', () => host.service.state.getSnapshot().phase === 'authorized')
    host.connector.holdResolutionCalls()
    const pending = post(host.url, ROUTE_PATH, { action: 'bootstrap' })
    // 等到这次 verify 的 hr 调用真正挂起，再制造凭证换代。
    await waitFor('verify in flight', () => host.connector.calls.filter((call) => call.name === 'workbench_hr_access_my_workbenches').length >= 2)
    host.connector.payload = grantedPayload('employee-002')
    host.connector.fireInvalidate('credential')
    const result = await pending
    assert.equal(result.status, 200)
    assert.deepEqual(result.payload, { status: 'error', reason: 'CREATIVE_ACCESS_UNAVAILABLE' })
    host.connector.releaseResolutionCalls()
    await waitFor('re-resolution', () => host.service.state.getSnapshot().employeeId === 'employee-002')
  } finally {
    await host.close()
  }
})

test('卸载有界：收尾卡住（根队列悬挂的恢复任务）不拖住卸载总时长并写安全诊断', async () => {
  const host = await bootHost({ closeTimeoutMs: 30_000 })
  try {
    await waitFor('authorization', () => host.service.state.getSnapshot().phase === 'authorized')
    // 一次良性请求打开员工代次会话（真实图库持有单写者锁）。
    const bootstrap = await post(host.url, ROUTE_PATH, { action: 'bootstrap' })
    assert.equal(bootstrap.payload['status'], 'ok')

    // 在同一员工根队列登记一个受控悬挂任务：store.dispose 等待队列排空 → 生
    // 命周期收尾卡住（模拟卡住的恢复路径），单写者锁保持占用。
    let releaseHold!: () => void
    const hold = new Promise<void>((resolve) => { releaseHold = resolve })
    const layoutRoot = employeeRootLayout(host.root, 'employee-001').root
    void runInRootQueue(layoutRoot, () => hold)

    // 卸载：排空与收尾共用 disposeBudgetMs（500ms）封顶，不等待 30s 的图库关
    // 闭预算；收尾卡住写安全诊断，卸载在秒级完成。
    const started = Date.now()
    await host.ctx.fiber.dispose()
    const elapsed = Date.now() - started
    assert.equal(host.routes.size, 0, '卸载后两个同源路由均已撤销')
    assert.equal(elapsed < 15_000, true, `卸载被卡住的收尾拖住（${String(elapsed)}ms）`)
    assert.equal(host.warnings.some((message) => message.includes('teardown continues detached')), true, '收尾卡住有安全诊断')

    // 释放悬挂任务：后台收尾随即落定（锁释放），无 unhandled rejection 泄漏。
    releaseHold()
    await new Promise<void>((resolve) => { setImmediate(() => { setImmediate(resolve) }) })
  } finally {
    await host.close()
  }
})

test('卸载：两个同源路由撤销、票据清空且无 unhandled rejection', async () => {
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown): void => { unhandled.push(reason) }
  process.on('unhandledRejection', onUnhandled)
  const host = await bootHost()
  try {
    await waitFor('authorization', () => host.service.state.getSnapshot().phase === 'authorized')
    assert.equal(host.routes.size, 2)
    await host.close()
    assert.equal(host.routes.size, 0, '卸载后两个同源路由均已撤销')
    assert.equal(host.service.current(), null, '卸载后无票据')
    await new Promise<void>((resolve) => { setImmediate(() => { setImmediate(resolve) }) })
    assert.equal(unhandled.length, 0)
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})
