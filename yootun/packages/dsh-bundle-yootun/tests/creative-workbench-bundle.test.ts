/**
 * 创作台 bundle 装配契约，两层验证：
 *
 * 文本层：插件在 patch 的 insert 块中恰好注册一次、位置在 access 与既有工作台
 * 之后（授权服务先装配、面板顺位接续）、workspace 包可解析、装配常量与面板顺
 * 位一致、client 注入面已声明。
 *
 * 组合层：以真实 patch 解析与 Loader 装配机制（`parseEntryYaml` + cordis
 * include/loader、真实 yootun patch 全行装配方）挂载真实 `@yootun/dsh-workbench-access`
 * 与 `@yootun/dsh-creative-workbench` 插件入口（源码入口），Workbench MCP 连接器用
 * 合成替身（脚本化员工与失效通知，无网络无密钥），其余 yootun 行惰性占位。断言
 * access 同源路由与创作台 Host 授权代次服务经组合就绪、解析恰好一次（入口唯一
 * 的行为面）、授权换人与撤权的代次语义、插件卸载的清理。
 * 运行：`node --test tests/creative-workbench-bundle.test.ts`。
 */
import { readFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { crc32, deflateSync } from 'node:zlib'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import Include, { parseEntryYaml, type PatchOptions } from '@deepseek-ai/cordis-plugin-include'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { NS, PANEL_ID, PANEL_ORDER, WORKBENCH_ID } from '@yootun/dsh-creative-workbench/src/constants.ts'
import { FILE_ROUTE_PATH, ROUTE_PATH } from '@yootun/dsh-creative-workbench/src/host/route.ts'
import * as AccessPlugin from '@yootun/dsh-workbench-access/src/index.ts'
import * as CreativePlugin from '@yootun/dsh-creative-workbench/src/index.ts'
import type { CreativeAccessService } from '@yootun/dsh-creative-workbench/src/index.ts'

const packageDir = join(dirname(fileURLToPath(import.meta.url)), '..')
const patchText = readFileSync(join(packageDir, 'cordis.patch.yml'), 'utf8')
const manifest = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')) as {
  dependencies?: Record<string, string>
}
const require = createRequire(import.meta.url)

/** Parse the id/name pairs inside this patch's single insert block. */
function insertedPlugins(): Array<{ id: string; name: string }> {
  const lines = patchText.split(/\r?\n/u)
  const startIndex = lines.findIndex((line) => line === '- insert:')
  assert.notEqual(startIndex, -1, 'patch 必须有 insert 块')
  const entries: Array<{ id: string; name: string }> = []
  let currentId: string | undefined
  for (const line of lines.slice(startIndex + 1)) {
    if (line.length > 0 && !line.startsWith('    ')) break
    const id = /^    - id: (.+)$/u.exec(line)?.[1]
    if (id !== undefined) currentId = id
    const name = /^      name: ['"](.+)['"]$/u.exec(line)?.[1]
    if (id !== undefined && name !== undefined) {
      entries.push({ id, name })
      currentId = undefined
    } else if (name !== undefined && currentId !== undefined) {
      entries.push({ id: currentId, name })
      currentId = undefined
    }
  }
  return entries
}

test('创作台插件在 insert 块中恰好注册一次（入口唯一）', () => {
  const entries = insertedPlugins()
  const matches = entries.filter((entry) => entry.id === 'yootun-creative-workbench')
  assert.equal(matches.length, 1, `yootun-creative-workbench 必须恰好出现一次，实际 ${String(matches.length)} 次`)
  assert.equal(matches[0]?.name, '@yootun/dsh-creative-workbench')
})

test('装配位置：access 与既有工作台之后、IM 准入区之前', () => {
  const ids = insertedPlugins().map((entry) => entry.id)
  const indexOf = (id: string): number => {
    const index = ids.indexOf(id)
    assert.notEqual(index, -1, `${id} 必须在 insert 块中`)
    return index
  }
  const creative = indexOf('yootun-creative-workbench')
  assert.ok(creative > indexOf('yootun-workbench-access'), '授权服务先于创作台装配')
  assert.ok(creative > indexOf('yootun-sysmgmt-workbench'), '顺位接续在既有工作台（最大 54）之后')
  assert.ok(creative < indexOf('yootun-im-admission'), '先于 IM 准入区')
})

test('workspace 依赖已声明且真实可解析', () => {
  assert.equal(manifest.dependencies?.['@yootun/dsh-creative-workbench'], 'workspace:*')
  const packageJson = JSON.parse(readFileSync(require.resolve('@yootun/dsh-creative-workbench/package.json'), 'utf8')) as { name?: unknown }
  assert.equal(packageJson.name, '@yootun/dsh-creative-workbench')
})

test('面板常量对齐：creative / 顺位 55 / 命名空间', () => {
  assert.equal(WORKBENCH_ID, 'creative')
  assert.equal(PANEL_ID, 'creative-workbench')
  assert.equal(PANEL_ORDER, 55)
  assert.equal(NS, 'yootun.creativeWorkbench')
})

test('新包声明 client 注入面', () => {
  const packageJson = JSON.parse(readFileSync(require.resolve('@yootun/dsh-creative-workbench/package.json'), 'utf8')) as {
    dsh?: { client?: { inject?: unknown } }
  }
  assert.equal(Array.isArray(packageJson.dsh?.client?.inject), true, 'dsh.client.inject 声明存在')
})

// ---------------------------------------------------------------------------------------------------------------
// 真实组合：parseEntryYaml 解析真实 yootun patch → 真实 Loader/include 装配全部行；
// access 与 creative 两行挂真实插件入口，连接器/同源路由用隔离替身，其余行惰性
// 占位。模板：tests/support/boot-composition.ts 的装配机制。

/** One row of a bundle patch, with the fields this boot rewrites. */
interface Row {
  id?: string
  name?: string
  disabled?: unknown
  config?: Record<string, unknown>
}

/** One patch of a bundle file. */
interface PatchList {
  id?: string
  insert?: Row[]
  config?: Record<string, unknown>
}

/** The route handler face the fake webServer registers. */
type RecordedRouteHandler = (req: unknown, res: unknown) => Promise<void>

/** What one booted creative composition exposes to the assertions. */
interface CreativeComposition {
  ctx: Context
  connector: SyntheticConnector
  service: CreativeAccessService
  /** Registered same-origin routes, keyed by path（access 插件经假 webServer 登记）。 */
  routes: Map<string, RecordedRouteHandler>
  close(): Promise<void>
}

/**
 * 合成 Workbench MCP 连接器替身：脚本化 `workbench_hr_access_my_workbenches` 的
 * structuredContent 载荷与失效订阅（无网络、无密钥、无真实 MCP）。记录调用供
 * 「解析恰好一次」与 caller/domain/工具名对账。
 */
class SyntheticConnector {
  readonly invalidateListeners = new Set<() => void>()
  readonly calls: Array<{ caller: string; domain: string; name: string; args: unknown }> = []
  /** 下一轮解析读取的载荷（readCreativeEmployee 的输入形状）。 */
  payload: unknown = null

  callTool(caller: 'workbench-access', domain: 'hr', name: string, args: unknown, _signal?: AbortSignal): Promise<{ structuredContent: unknown; content: unknown }> {
    this.calls.push({ caller, domain, name, args })
    return Promise.resolve({ structuredContent: this.payload, content: [] })
  }

  onInvalidate(listener: () => void): () => void {
    this.invalidateListeners.add(listener)
    return () => { this.invalidateListeners.delete(listener) }
  }

  fireInvalidate(): void {
    for (const listener of [...this.invalidateListeners]) listener()
  }
}

/** 放行一轮定时器与微任务，让失效触发的复核解析落到稳定点。 */
async function tick(): Promise<void> {
  await new Promise<void>((resolve) => { setTimeout(resolve, 0) })
  await new Promise<void>((resolve) => { setImmediate(resolve) })
}

/** Poll until `probe` answers a truthy value other than `false`（node:test 无 vi.waitFor 的本地替代）。 */
async function waitFor(probe: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (probe()) return
    if (Date.now() > deadline) throw new Error('waitFor: condition not met within the deadline')
    await new Promise((resolve) => { setTimeout(resolve, 25) })
  }
}

/** 真实 tools 严格授权投影形态：restricted + ok + 明确 creative。 */
const grantedPayload = (employeeId: string): unknown => ({
  mode: 'restricted',
  reason: 'ok',
  employee: { employeeId, account: 'E001', displayName: '甲' },
  role: { code: 'creator', name: 'Creator' },
  workbenches: ['wx', 'creative'],
})

/**
 * Install a stand-in for one service the composition provides itself. The typed `provide`
 * overload demands the real service class, so this widens the name to `string`, which selects the
 * Context API's untyped name overload.
 * @param ctx - context the stand-ins are visible from.
 * @param name - service name the stand-in registers.
 * @param value - the stand-in implementation.
 */
function installStandIn(ctx: Context, name: string, value: unknown): void {
  ctx.provide(name, value)
}

/**
 * Boot the yootun patch on a real Loader: the access and creative rows mount the
 * real plugin entries; every other row mounts as an inert stub; the connector and
 * webServer faces are isolated stand-ins. 适配器行显式停用（本组合不依赖环境变量
 * 求值的 `!!js` disabled 表达式）。
 */
async function bootCreativeComposition(payload: unknown, getOrigin = () => 'http://127.0.0.1:3210'): Promise<CreativeComposition> {
  const connector = new SyntheticConnector()
  connector.payload = payload
  const routes = new Map<string, RecordedRouteHandler>()
  const root = await mkdtemp(join(tmpdir(), 'yootun-creative-composition-'))
  const configPath = join(root, 'cordis.yml')
  await writeFile(configPath, '[]\n')

  const ctx = new Context()
  ctx.baseUrl = `${pathToFileURL(root).href}/`
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include

  // 合成连接器与假 webServer、im 占位服务：真实行 inject/消费的面在本组合的
  // 隔离替身。
  installStandIn(ctx, 'yootunWorkbench', connector)
  installStandIn(ctx, 'webServer', {
    getOrigin,
    // 与真实 webserver 同契约：register 返回可调用释放函数（cordis effect 只
    // 收集可调用释放值；对象形态的 {dispose} 会被判 Invalid effect）。
    register: (route: { kind: string; path: string; handler: RecordedRouteHandler }) => {
      routes.set(route.path, route.handler)
      return () => { routes.delete(route.path) }
    },
  })
  installStandIn(ctx, 'im', {})

  const list = parseEntryYaml(patchText) as PatchOptions[]
  const modules = new Map<string, unknown>([
    // patch 行的 name 即包说明符；两行业务行交出真实插件入口（源码），其余行
    // 在 import 兜底处惰性占位（与 boot-composition 同口径）。
    ['@yootun/dsh-workbench-access', AccessPlugin],
    ['@yootun/dsh-creative-workbench', CreativePlugin],
  ])
  for (const patch of list as PatchList[]) {
    for (const row of patch.insert ?? []) {
      // 仅隔离测试图库；下载和模型配置完全来自正式组合。
      if (row.id === 'yootun-creative-workbench') row.config = { ...row.config, stateDir: root }
      if (row.id === 'im-wecom' || row.id === 'im-feishu') {
        // 适配器行显式停用：不在本组合求值 `!!js` 环境表达式，也不挂任何平台。
        row.disabled = true
        delete row.config
      }
    }
  }

  Object.defineProperty(ctx.loader, 'internal', {
    configurable: true,
    value: {
      version: 'v2',
      async import(specifier: string) {
        if (!modules.has(specifier)) return { name: specifier, apply: () => {} }
        return modules.get(specifier)
      },
    },
  })

  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(configPath).href, patches: list } })
  await ctx.loader.await()

  const service = ctx.get('yootunCreativeAccess')
  if (service === undefined) throw new Error('creative composition: yootunCreativeAccess was not provided')
  return {
    ctx,
    connector,
    service,
    routes,
    async close(): Promise<void> {
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    },
  }
}

test('真实装配：access 同源路由与创作台 Host 服务就绪，解析恰好一次', { timeout: 30_000 }, async () => {
  const composition = await bootCreativeComposition(grantedPayload('emp-1'))
  const { connector, service, routes } = composition
  try {
    // access 行先装配：同源 resolve 路由经假 webServer 登记（「连接器与 access
    // 就绪后的同级工作台区」的行为面）。
    assert.equal(routes.has('/api/desktop/yootun/workbench-access'), true, 'access 路由已注册')
    // 创作台两个同源 exact 路由（action 与受控二进制）随插件装配登记。
    assert.equal(routes.has(ROUTE_PATH), true, '创作台 action 路由已注册')
    assert.equal(routes.has(FILE_ROUTE_PATH), true, '创作台文件路由已注册')

    // 创作台 Host 服务授权就绪：严格解析走合成连接器的真实消费面。
    await waitFor(() => service.state.getSnapshot().phase === 'authorized')
    assert.equal(service.state.getSnapshot().employeeId, 'emp-1')
    const ticket = service.current()
    assert.ok(ticket !== null && ticket.isCurrent())

    // 入口唯一的行为面：插件只挂载一次——恰好一次解析、恰好一个失效订阅。
    assert.equal(connector.calls.length, 1, `启动后恰好一次解析，实际 ${String(connector.calls.length)}`)
    const call = connector.calls[0]
    assert.equal(call?.caller, 'workbench-access')
    assert.equal(call?.domain, 'hr')
    assert.equal(call?.name, 'workbench_hr_access_my_workbenches')
    assert.equal(connector.invalidateListeners.size, 1, '插件向连接器订阅失效恰一次')
  } finally {
    await composition.close()
  }
})

test('授权换人：连接器失效后代次前进，新凭证重新授权，旧票据作废', { timeout: 30_000 }, async () => {
  const composition = await bootCreativeComposition(grantedPayload('emp-1'))
  const { connector, service } = composition
  try {
    await waitFor(() => service.state.getSnapshot().phase === 'authorized')
    const before = service.state.getSnapshot()
    const oldTicket = service.current()
    assert.ok(oldTicket !== null)

    // 凭证换代（同一连接器上的失效通知）：同步作废在途与当前代次，回到解析中。
    connector.payload = grantedPayload('emp-2')
    connector.fireInvalidate()
    const after = service.state.getSnapshot()
    assert.equal(after.phase, 'pending')
    assert.equal(after.generation, before.generation + 1)
    assert.equal(service.current(), null)
    assert.equal(oldTicket.isCurrent(), false, '旧票据随代次失效')

    // 失效排定的复核解析读新凭证：新员工授权、代次继续前进。
    await waitFor(() => service.state.getSnapshot().phase === 'authorized' && service.state.getSnapshot().employeeId === 'emp-2')
    assert.equal(service.state.getSnapshot().generation, before.generation + 2)
    assert.ok(service.current()?.isCurrent())
    assert.equal(connector.calls.length, 2)
  } finally {
    await composition.close()
  }
})

test('撤权：明确无权落 unauthorized，票据清空且不再解析', { timeout: 30_000 }, async () => {
  const composition = await bootCreativeComposition(grantedPayload('emp-1'))
  const { connector, service } = composition
  try {
    await waitFor(() => service.state.getSnapshot().phase === 'authorized')
    const before = service.state.getSnapshot()

    // 授权集合不再含 creative：严格解析返回 null（确定性无权），不重试。
    connector.payload = { mode: 'restricted', reason: 'ok', employee: { employeeId: 'emp-1', account: 'E001', displayName: '甲' }, role: null, workbenches: ['wx'] }
    connector.fireInvalidate()
    await waitFor(() => service.state.getSnapshot().phase === 'unauthorized')
    assert.equal(service.state.getSnapshot().generation, before.generation + 2)
    assert.equal(service.current(), null)

    // 确定性无权不再复核：预算内多等一拍，解析计数保持不变。
    await tick()
    await tick()
    assert.equal(connector.calls.length, 2)
  } finally {
    await composition.close()
  }
})

test('卸载清理：失效退订、路由撤销、服务停用且失效事件不触发新解析', { timeout: 30_000 }, async () => {
  const composition = await bootCreativeComposition(grantedPayload('emp-1'))
  const { ctx, connector, service, routes } = composition
  await waitFor(() => service.state.getSnapshot().phase === 'authorized')
  const callsBefore = connector.calls.length
  const generationBefore = service.state.getSnapshot().generation

  await ctx.fiber.dispose()

  assert.equal(connector.invalidateListeners.size, 0, '卸载后失效订阅已退订')
  assert.equal(routes.has('/api/desktop/yootun/workbench-access'), false, 'access 路由已随装配撤销')
  assert.equal(routes.has(ROUTE_PATH), false, '创作台 action 路由已随装配撤销')
  assert.equal(routes.has(FILE_ROUTE_PATH), false, '创作台文件路由已随装配撤销')
  assert.equal(service.current(), null, '卸载后无票据')
  connector.fireInvalidate()
  await tick()
  await tick()
  assert.equal(connector.calls.length, callsBefore, '卸载后失效事件不触发新解析')
  assert.equal(service.state.getSnapshot().generation, generationBefore, '卸载后代次冻结')
})

test('正式组合下载信任域：授权后 bootstrap 允许生成且两 Ark 与 GPT 可见、GPT 5 参考 1 输出与预处理预算', { timeout: 30_000 }, async (t) => {
  let url = ''
  const composition = await bootCreativeComposition(grantedPayload('emp-1'), () => url)
  const { service, routes } = composition
  t.after(() => composition.close())
  const handler = routes.get(ROUTE_PATH)
  assert.ok(handler !== undefined)
  const server = createServer((req, res) => {
    void handler(req, res).catch((error: Error) => res.destroy(error))
  })
  t.after(async () => {
    if (!server.listening) return
    const closed = once(server, 'close')
    server.close()
    server.closeAllConnections()
    await closed
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  url = `http://127.0.0.1:${String(address.port)}`
  await waitFor(() => service.state.getSnapshot().phase === 'authorized')
  const response = await fetch(`${url}${ROUTE_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: url },
    body: JSON.stringify({ action: 'bootstrap' }),
  })
  assert.equal(response.status, 200)
  const payload = (await response.json()) as Record<string, unknown>
  assert.equal(payload['status'], 'ok')

  // 下载批准域就位 ⇒ 允许生成；批量未配置保持安全默认关闭。
  const limits = payload['limits'] as Record<string, unknown>
  assert.equal(limits['creationEnabled'], true, '批准域就位后 bootstrap 允许生成')
  assert.equal(limits['maxCount'], 1, '正式组合不开启批量：受理上限保持 1')
  // 参考图预处理预算（1221 实施单）：原文件 30 MiB 门、提交目标 3 MiB 与
  // 提交硬门（Host 独立校验）4 MiB、输出最长边 8192、像素 16_777_216。
  assert.equal(limits['maxSourceBytesPerImage'], 31_457_280, '参考图原文件上限 30 MiB 下发')
  assert.equal(limits['targetBytesPerImage'], 3_145_728, '提交目标 3 MiB 下发')
  assert.equal(limits['maxBytesPerImage'], 4_194_304, '提交硬门 4 MiB（Host 独立校验）下发')
  assert.equal(limits['maxEdgePixels'], 8192, '输出最长边 8192 下发')
  assert.equal(limits['maxDecodedPixels'], 16_777_216, '输出像素上限 16_777_216 下发')

  // 模型投影：两 Ark 档案 + GPT 档案都可见；两通道参考上限同为 10（契约 1.0）。
  const models = payload['models'] as Array<Record<string, unknown>>
  assert.equal(models.length, 3, '两 Ark 与 GPT 档案都进 bootstrap 投影')
  const arkModels = models.filter((model) => model['channel'] === 'ark')
  assert.equal(arkModels.length, 2, '两个 Ark 档案可见')
  for (const arkModel of arkModels) assert.equal(arkModel['maxReferences'], 10, 'Ark 档案参考上限 10')
  const gpt = models.find((model) => model['modelId'] === 'gpt-image-2.5-sunburst')
  assert.ok(gpt !== undefined, 'GPT 档案可见')
  assert.equal(gpt['channel'], 'openai')
  assert.equal(gpt['maxReferences'], 10, 'GPT 参考图上限 10（契约 1.0；2026-12-21 曾由 2 放宽至 5）')
  assert.equal(gpt['maxCount'], 1, 'GPT 单张输出')
})

test('正式组合 10 张参考创建正例：GPT 受理 10 张有序 references 且意图登记成功', { timeout: 30_000 }, async (t) => {
  let url = ''
  const composition = await bootCreativeComposition(grantedPayload('emp-1'), () => url)
  const { service, routes } = composition
  t.after(() => composition.close())
  const handler = routes.get(ROUTE_PATH)
  assert.ok(handler !== undefined)
  const server = createServer((req, res) => {
    void handler(req, res).catch((error: Error) => res.destroy(error))
  })
  t.after(async () => {
    if (!server.listening) return
    const closed = once(server, 'close')
    server.close()
    server.closeAllConnections()
    await closed
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  url = `http://127.0.0.1:${String(address.port)}`
  await waitFor(() => service.state.getSnapshot().phase === 'authorized')

  // 合成 10 张结构独立且真实可解码的小 PNG（CRC 完整 chunk + deflate IDAT；
  // 提交编码与 Host 的真实验证链路全部真实）。
  const pngChunk = (type: string, data: Buffer): Buffer => {
    const head = Buffer.alloc(4)
    head.writeUInt32BE(data.length)
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(body) >>> 0)
    return Buffer.concat([head, body, crc])
  }
  const pngOf = (seed: number): string => {
    const ihdr = Buffer.alloc(13)
    ihdr.writeUInt32BE(8, 0)
    ihdr.writeUInt32BE(8, 4)
    ihdr.writeUInt8(8, 8)
    ihdr.writeUInt8(2, 9)
    // 每行首字节是 PNG filter 类型（合法域 0–4，恒用 0=None）；像素字节由
    // seed 填充（内容互异）。seed 5–9 若直接填充整行会成非法 filter，libpng
    // 完整解码报错（原 5 张夹具恰好未触发）。
    const rowBytes = 1 + 8 * 3
    const raw = Buffer.alloc(8 * rowBytes, seed)
    for (let row = 0; row < 8; row += 1) raw[row * rowBytes] = 0
    const body = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      pngChunk('IHDR', ihdr),
      pngChunk('IDAT', deflateSync(raw)),
      pngChunk('IEND', Buffer.alloc(0)),
    ])
    return `data:image/png;base64,${body.toString('base64')}`
  }
  const response = await fetch(`${url}${ROUTE_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: url },
    body: JSON.stringify({
      action: 'create',
      intentId: `cwi-${'a'.repeat(8)}-${'1'.repeat(4)}-4000-8000-${'b'.repeat(12)}`,
      prompt: '正式组合十张参考正例',
      model: 'gpt-image-2.5-sunburst',
      ratio: null,
      resolution: '1K',
      count: 1,
      references: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((seed) => ({ kind: 'inline', dataUri: pngOf(seed) })),
    }),
  })
  assert.equal(response.status, 200)
  const payload = (await response.json()) as Record<string, unknown>
  assert.equal(payload['status'], 'ok', `create 受理成功：${JSON.stringify(payload).slice(0, 200)}`)
  const run = payload['run'] as Record<string, unknown>
  assert.equal(run['referenceCount'], 10, '意图登记携带 10 张参考')
  // 组合的合成连接器只脚本化 HR 授权投影，媒体创建的受理投影如实呈现「结果
  // 不明」（不假造远端 ID）——正例证明的是 10 张参考（含旧上限之外的第 6–10
  // 张）通过全部校验、意图已登记且创建恰好发出一次；受理投影与任务形态由
  // handlers/media 侧用例守护。
  assert.equal(run['phase'], 'submissionUnknown', '创建已发出，连接器替身不投影媒体受理')
  assert.equal(run['remoteId'], null, '结果不明不假造远端 ID')
})
