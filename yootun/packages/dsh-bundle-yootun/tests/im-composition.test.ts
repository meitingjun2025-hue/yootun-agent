/**
 * 真实 Loader 组合测试（工单 M1）：官方 `@deepseek-ai/dsh-im-bundle` patch 与
 * yootun patch 按 `DESKTOP_BUNDLES` 顺序（官方在前、yootun 在后）经 include 依
 * 次加载，飞书适配器模块替换为 `FakeAdapter` fixture（官方 testing 构建产物），
 * 装配真实 `@deepseek-ai/dsh-im`、`im-session-commands` 与 agent 栈、假模型。
 * 断言：一条群聊 @ 消息经 `yootun-im-router` 进入每聊天会话、模型收到带
 * `<im-chat>` 头的用户消息、渲染器经 `FakeAdapter` 发出流式部件、`/stop` 由
 * `session-commands` 处理。装配模板：官方 im-bundle 的 loader-composition 用例。
 *
 * yootun patch 里面向 web-app 基座的覆盖行（ui-brand-official、llm-pi-ai、
 * agent-default-model）在本组合没有目标条目，`im` / `im-feishu` 覆盖行携带
 * `!!js` 表达式（disabled 与 env），本组合直接改写官方行的 config 并把飞书行
 * 换成 fixture——覆盖行的表达式节点因此整体剔除；其余 insert 行（后续工单的
 * yootun 行）以惰性占位模块挂载，占位不 import 任何包。
 * 运行：`pnpm --filter @yootun/dsh-bundle-yootun test`。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import Http from '@deepseek-ai/cordis-plugin-http'
import Include, { parseEntryYaml, type PatchOptions } from '@deepseek-ai/cordis-plugin-include'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { Satori, Status, h } from '@deepseek-ai/cordis-plugin-im-core'
import * as Markdown from '@deepseek-ai/cordis-plugin-im-markdown'
import { FakeAdapter, createTextMode } from '@deepseek-ai/cordis-plugin-im-core/testing'
import { brandString } from '@deepseek-ai/dsh-brand'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import LlmRuntime, { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import ImService from '@deepseek-ai/dsh-im'
import type { ImMessageKey } from '@deepseek-ai/dsh-im'
import * as SessionCommands from '@deepseek-ai/dsh-im-session-commands'
import SessionStore from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as Router from '@yootun/dsh-im-router'
import * as OutputCard from '@yootun/dsh-im-output-card'
import * as BotsPlugin from '@yootun/dsh-im-bots'
import * as SetupPlugin from '@yootun/dsh-im-feishu-setup'
import WecomAdapter, { WecomBot } from '@yootun/cordis-plugin-im-adapter-wecom'
// 假企微平台是适配器包的测试支撑（未发布面），经仓内相对路径复用一份事实。
import { FakeWecomPlatform } from '../../dsh-im-adapter-wecom/tests/support/fake-wecom-platform.ts'
import { MemoryStorageBackend } from './support/memory-backend.ts'

/** One row of a bundle patch, with the fields this test rewrites. */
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
}

/**
 * Install a stand-in for one service the composition only needs to see mounted. The typed `provide`
 * overload demands the real service class, so this widens the name to `string`, which selects the
 * Context API's untyped name overload.
 * @param ctx - context of the plugin that would own the service.
 * @param name - service name the stand-in registers.
 * @param value - the stand-in implementation.
 */
function installStandIn(ctx: Context, name: string, value: unknown): void {
  ctx.provide(name, value)
}

/**
 * One scripted JSON answer for the setup protocol's fetch hook.
 * @param status - HTTP status to answer with.
 * @param body - the JSON body.
 * @returns the response.
 */
function jsonResponse(status: number, body: object): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

/**
 * Poll until `probe` answers a truthy value other than `false`. node:test has no `vi.waitFor`;
 * this is the local replacement.
 * @param probe - the condition to poll.
 * @param timeoutMs - overall deadline in milliseconds.
 * @returns the first truthy answer of `probe`.
 */
async function waitFor<T>(probe: () => T | undefined | false, timeoutMs = 15000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = probe()
    if (value !== undefined && value !== false) return value
    if (Date.now() > deadline) throw new Error('waitFor: condition not met within the deadline')
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

/** The official bundle patch and the yootun patch, in `DESKTOP_BUNDLES` order (official first). */
function bundlePatches(): PatchOptions[] {
  const official = fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-im-bundle/cordis.patch.yml'))
  const yootun = fileURLToPath(new URL('../cordis.patch.yml', import.meta.url))
  return [
    ...parseEntryYaml(readFileSync(official, 'utf8')) as PatchOptions[],
    ...parseEntryYaml(readFileSync(yootun, 'utf8')) as PatchOptions[],
  ]
}

/**
 * Model adapter scripting every request with one visible answer, recording the requests. The
 * scripted latency keeps the turn running past the stream scheduler's first-publication delay, so
 * the placeholder card, one refresh tick and the terminal close all reach the platform.
 */
class BundleModel extends LlmAdapter {
  readonly requests: GenerateOptions[] = []

  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    // The placeholder opens at the scheduler's first-publication delay (800 ms for `edit`); the
    // first delta lands well after it and the turn stays open long enough for that delta's tick
    // to publish before the terminal close coalesces everything.
    await new Promise(resolve => setTimeout(resolve, 1400))
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'ack' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ack' } }
    await new Promise(resolve => setTimeout(resolve, 500))
    yield { type: 'finish', reason: { kind: 'stop' } }
  }

  /** Text of every request, joined per message block. */
  promptText(index: number): string {
    return (this.requests[index]?.messages ?? [])
      .flatMap(message => message.content)
      .flatMap(block => (block.type === 'text' ? [block.text] : []))
      .join('\n')
  }
}

/** What one booted composition exposes to the assertions. */
interface Composition {
  ctx: Context
  model: BundleModel
  /** The Feishu FakeAdapter (present in every boot). */
  fake: FakeAdapter
  /** The WeCom bot and its fake platform, only for a `wecom` boot. */
  wecom?: { bot: WecomBot; platform: FakeWecomPlatform; savedImages: SavedImage[] }
  /** The setup boot handles: registered route handlers and the fake credential store. */
  setup?: SetupHandles
  root: string
  close(): Promise<void>
}

/** The route handler face the fake webServer registers（结构兼容 IncomingMessage / ServerResponse）。 */
type CompositionRouteHandler = (req: {
  method?: string
  socket: { remoteAddress?: string }
  headers: Record<string, unknown>
  [Symbol.asyncIterator](): AsyncIterator<string | Buffer>
}, res: { statusCode: number; setHeader(name: string, value: string): void; end(body?: string): void }) => Promise<void>

/** The setup boot handles the assertions drive. */
interface SetupHandles {
  /** Registered same-origin route handlers, keyed by path. */
  routes: Map<string, CompositionRouteHandler>
  /** The fake credential store the registry wrote into (resolve misses on purpose). */
  credentials: Map<string, string>
  /** The scripted protocol answers still queued, keyed by endpoint role. */
  script: { begins: { status: number; body: object }[]; polls: { status: number; body: object }[] }
}

/** One image the `attachments.saveImages` stand-in recorded. */
interface SavedImage {
  data: Uint8Array
  mediaType: string
  name?: string
}

/** The wecom boot options: a fake platform plus the bot identity the row gets. */
interface WecomBoot {
  botId: string
  platform: FakeWecomPlatform
  savedImages: SavedImage[]
}

/** The registry bots boot options: a seeded registry + fake credential store + fake platform. */
interface BotsBoot {
  /** Seed one wecom bot binding and deliver its fake platform; absent, the registry starts empty. */
  botId?: string
  platform?: FakeWecomPlatform
  /** The credential reference the seeded record carries (the stand-in store keys by it). */
  credential?: string
  secret?: string
}

/** The setup boot options: the scripted protocol answers plus the fake webServer. */
interface SetupBoot {
  /** The `begin` answers, consumed in order. */
  begins: { status: number; body: object }[]
  /** The `poll` answers, consumed in order. */
  polls: { status: number; body: object }[]
}

/**
 * Boot the two bundle patches on a real Loader, the Feishu module replaced by a `FakeAdapter`.
 * @param wecom - when given, the `im-wecom` row mounts the real `WecomBot`, wired to the fake
 *   platform through the `http/websocket` hook of the `im`-isolated HTTP instance.
 * @param bots - when given, the `yootun-im-bots` row mounts the real registry plugin: a seeded
 *   registry under a temporary `$DSH_HOME` (when `botId` is given), a fake credential service and
 *   the fake platform for the dynamic mount. The static `im-wecom` / `im-feishu` rows stay
 *   disabled (they are mutually exclusive with the dynamic mounts).
 * @param setup - when given, the `yootun-im-feishu-setup` row runs for real: a fake webServer
 *   captures its routes and the `im`-isolated HTTP answers the scripted protocol sequence.
 * @returns the live context, the fake platform and the scripted model.
 */
async function bootComposition(wecom?: WecomBoot, bots?: BotsBoot, setup?: SetupBoot): Promise<Composition> {
  const root = await mkdtemp(join(tmpdir(), 'yootun-im-composition-'))
  const configPath = join(root, 'cordis.yml')
  await writeFile(configPath, '[]\n')
  if (bots !== undefined) {
    // bots / setup boot 的注册表都落在本组合的临时 $DSH_HOME，不触碰真实 home。
    process.env.DSH_HOME = root
  }
  if (bots !== undefined && bots.botId !== undefined) {
    // 注册表种子：启用 bot + 指向 mock 模型的 composition（默认值会指向 yootun
    // 真实路由，本组合没有该 provider）。
    await mkdir(join(root, 'yootun', 'im'), { recursive: true })
    await writeFile(join(root, 'yootun', 'im', 'bots.json'), `${JSON.stringify({
      schemaVersion: 1,
      bots: [{
        id: 'bot-1',
        platform: 'wecom',
        botId: bots.botId,
        secretRef: bots.credential,
        label: 'Registry Bot',
        enabled: true,
        createdAt: '2026-11-30T00:00:00.000Z',
        composition: { agentPreset: 'im', provider: 'mock', model: 'mock', cwd: root },
      }],
    }, null, 2)}\n`)
  }
  const ctx = new Context()
  ctx.baseUrl = `${pathToFileURL(root).href}/`
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include

  // The agent stack the hosted sessions run on (the second official loader-composition case).
  const model = new BundleModel()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(JsonlSessionPersistence, { root: join(root, 'sessions'), compression: 'none' })
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(CommandRuntime)
  await ctx.plugin(Storage)
  ctx.storage.backend.register('memory', new MemoryStorageBackend())
  const facility = new DomainFacility(ctx, { backend: 'memory', routes: {} })
  ctx.storage.mount('domain', facility)
  ctx.provide('storageDomain', facility)
  installStandIn(ctx, 'agentPresets', { mount: async () => {} })
  if (wecom) {
    // 企微用例把入站图片记录下来：解密后的字节经 `attachments.saveImages` 交付。
    installStandIn(ctx, 'attachments', {
      saveImages: async (images: SavedImage[]) => {
        wecom.savedImages.push(...images)
        return images.map((_, index) => ({ id: `att-${index}` }))
      },
      saveFile: async () => ({ id: 'att-file' }),
    })
  } else {
    installStandIn(ctx, 'attachments', { saveImages: async () => [] })
  }
  const setupHandles: SetupHandles | undefined = setup === undefined ? undefined : (() => {
    const routes = new Map<string, CompositionRouteHandler>()
    const credentials = new Map<string, string>()
    // 假 webServer：登记同源路由（status / bots / setup 四条），测试直接调 handler。
    installStandIn(ctx, 'webServer', {
      getOrigin: () => 'http://127.0.0.1:3210',
      register: (route: { path: string; handler: CompositionRouteHandler }) => {
        routes.set(route.path, route.handler)
        return () => { routes.delete(route.path) }
      },
    })
    // 假 credentials 服务：set / unset 记入内存；resolve 恒缺——飞书适配器的真实
    // 挂载不可测（工单 M4：断言到注册表与规则即可），挂载在解析凭据一步记录 fatal。
    installStandIn(ctx, 'credentials', {
      resolve: async () => undefined,
      describe: async (ref: string) => ({ configured: credentials.has(ref), writable: true }),
      set: async (ref: string, value: string) => { credentials.set(ref, value) },
      unset: async (ref: string) => { credentials.delete(ref) },
    })
    return { routes, credentials, script: { begins: setup.begins, polls: setup.polls } }
  })()
  if (bots?.credential !== undefined) {
    // 假 credentials 服务：引用名 → secret 的内存替身（registry 只存引用）。
    const credential = bots.credential
    const secret = bots.secret ?? ''
    installStandIn(ctx, 'credentials', {
      resolve: async (ref: string) => ref === credential ? { value: secret, source: 'store' } : undefined,
      describe: async (ref: string) => ({ configured: ref === credential, writable: true }),
      set: async () => {},
      unset: async () => {},
    })
  }
  installStandIn(ctx, 'fs', { resolve: async () => ({}), processPath: () => '', writeBytes: async () => ({}) })
  installStandIn(ctx, 'workingDirectory', { ensure: async () => root })
  ctx.llm.registerAdapter(['mock'], model)

  // The Feishu application module replaced by the in-memory fake platform, which delivers one
  // group @ message and one `/stop` command through the real intake.
  const fixture = {
    name: 'im-feishu',
    inject: ['satori'],
    apply: async (child: Context): Promise<void> => {
      await child.plugin(FakeAdapter, { modes: { text: createTextMode() }, stream: { text: 'edit' } })
      const bot = child.bots.find((candidate): candidate is FakeAdapter => candidate instanceof FakeAdapter)
      if (bot === undefined) throw new Error('composition fixture: the FakeAdapter bot is not mounted')
      await bot.receive(bot.session({
        type: 'message',
        id: 'evt-1',
        timestamp: 1000,
        message: {
          id: 'm-1',
          chat: { id: 'chat-1', type: 'group' },
          sender: { id: 'user-1', name: 'User' },
          content: h('message', h.text(' 你好')),
          mentions: { self: true, all: false, users: [] },
          time: 1000,
          referrer: undefined,
          raw: null,
        },
      }))
      await bot.receive(bot.session({
        type: 'message',
        id: 'evt-2',
        timestamp: 1001,
        message: {
          id: 'm-stop',
          // Another chat, so the command never cancels the turn the first message started.
          chat: { id: 'chat-2', type: 'group' },
          sender: { id: 'user-1', name: 'User' },
          content: h('message', h.text(' /stop')),
          mentions: { self: true, all: false, users: [] },
          time: 1001,
          referrer: undefined,
          raw: null,
        },
      }))
    },
  }

  const modules = new Map<string, unknown>([
    ['@deepseek-ai/cordis-plugin-http', Http],
    ['@deepseek-ai/cordis-plugin-im-core', Satori],
    ['@deepseek-ai/cordis-plugin-im-markdown', Markdown],
    ['fixture:fake-adapter', fixture],
    ['@deepseek-ai/cordis-plugin-im-adapter-qq', { name: 'im-qq', apply: () => {} }],
    ['@yootun/cordis-plugin-im-adapter-wecom', WecomAdapter],
    ['@yootun/dsh-im-feishu-setup', SetupPlugin],
    ['@deepseek-ai/dsh-im', ImService],
    ['@deepseek-ai/dsh-im-session-commands', SessionCommands],
    ['@yootun/dsh-im-router', Router],
    ['@yootun/dsh-im-output-card', OutputCard],
    ...(bots ? [['@yootun/dsh-im-bots', BotsPlugin] as const] : []),
  ])

  const list = bundlePatches()
    // Rows that override entries of the web-app base cannot apply in this composition, and the
    // `im` / `im-feishu` overrides carry `!!js` expressions (env-gated disabled and credentials)
    // that would disable the Feishu row here; the entry configs below replace them directly.
    .filter(patch => !['ui-brand-official', 'llm-pi-ai', 'agent-default-model', 'im', 'im-feishu'].includes(patch.id ?? ''))
  for (const patch of list as PatchList[]) {
    for (const row of patch.insert ?? []) {
      if (row.id === 'im-feishu') {
        row.name = 'fixture:fake-adapter'
        delete row.config
      }
      if (row.id === 'im') {
        if (bots) {
          // bots boot 走产品语义：通配来源 yootun-all + 空静态规则，准入与
          // composition 全部来自注册表派生的规则提供者。
          row.config = {
            sources: [{ id: 'yootun-all', bot: '*', writable: true, store: 'addressed' }],
            media: { source: { file: false, internal: false } },
            tools: { readOnly: false, fileDir: '.dsh/im' },
          }
        } else {
          // 企微 boot 需要接纳 wecom 来源，并放开 `satori:` 内部媒体（解密路由交付图片）。
          row.config = {
            sources: [
              { id: 'team', bot: 'fake:bot', writable: true, store: 'all' },
              ...(wecom ? [{ id: 'wecom', bot: `wecom:${wecom.botId}`, writable: true, store: 'all' }] : []),
            ],
            media: { source: { file: false, internal: wecom !== undefined } },
            tools: { readOnly: false, fileDir: '.dsh/im' },
          }
        }
      }
      if (row.id === 'yootun-im-router') {
        row.config = bots
          ? { rules: [] }
          : {
              rules: [{
                id: 'default',
                sources: wecom ? ['team', 'wecom'] : ['team'],
                scope: 'both',
                groupPolicy: 'mention',
                composition: { agentPreset: 'im', provider: 'mock', model: 'mock', cwd: root },
                output: 'yootun-card',
                delivery: 'steer',
                sessionKey: 'conversation',
              }],
            }
      }
      if (row.id === 'im-http' && (wecom !== undefined || bots !== undefined)) {
        // 钩子必须挂在 im 隔离 Http 自己的 fiber 上：cordis 瀑布从服务所在的 fiber
        // 收集监听器，根上下文的钩子收不到隔离实例的事件。官方 im-http 行被替换为
        // 先注册钩子、再按原配置挂载 Http 的 fixture。
        const hookPlatform = wecom?.platform ?? bots?.platform
        const script = setupHandles?.script
        row.name = 'fixture:wecom-http'
        const httpConfig = row.config
        delete row.config
        modules.set('fixture:wecom-http', {
          name: 'im-http',
          apply: async (child: Context): Promise<void> => {
            if (hookPlatform !== undefined) child.on('http/websocket', () => hookPlatform)
            child.on('http/fetch', (async (url: URL, init: { method?: string; body?: unknown }, _config: unknown, next: () => Promise<Response>) => {
              // 扫码协议脚本（工单 M4）：begin / poll 按队列应答，手动校验两个公开
              // API 按固定答复；其余 URL（`satori:` 内部路由）交还给瀑布流。
              const form = String(init.body ?? '')
              if (script !== undefined && url.host === 'accounts.feishu.cn' && form.includes('action=begin')) {
                const answer = script.begins.shift()
                if (answer !== undefined) return jsonResponse(answer.status, answer.body)
              }
              if (script !== undefined && url.host === 'accounts.feishu.cn' && form.includes('action=poll')) {
                const answer = script.polls.shift()
                if (answer !== undefined) return jsonResponse(answer.status, answer.body)
              }
              if (script !== undefined && url.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
                return jsonResponse(200, { code: 0, tenant_access_token: 't-scan', expire: 7200 })
              }
              if (script !== undefined && url.pathname === '/open-apis/bot/v3/info/') {
                return jsonResponse(200, { code: 0, bot: { app_name: 'Scripted App', activate_status: 1 } })
              }
              if (hookPlatform !== undefined && hookPlatform.ciphertexts.has(url.href)) return hookPlatform.respondFetch(url.href)
              return await next()
            }))
            await child.plugin(Http, httpConfig)
          },
        })
      }
      if (row.id === 'im-wecom') {
        if (wecom) {
          // 真实适配器按真实配置挂载；长连接由 im 隔离实例的 `http/websocket` 钩子
          // 交付假平台（见 im-http 行处理）。
          delete row.disabled
          row.config = {
            botId: wecom.botId,
            secret: 'wecom-secret-1',
            ws: { heartbeatMs: 10_000, retryTimes: 0, retryInterval: 10, retryLazy: 20, connectTimeoutMs: 1000, displacedBackoffMs: 60_000 },
            reply: { timeoutMs: 2000 },
            stream: { intervalMs: 5 },
          }
        } else {
          // 飞书用例保持该行停用（无 DSH_WECOM_BOT_ID 的产品默认）；bots boot 的
          // bot 由注册表动态挂载，静态行同样停用（两者互斥）。
          row.disabled = true
          delete row.config
        }
      }
      // yootun rows outside this work order mount as inert stubs; they contribute no module import.
      if (row.name !== undefined && !modules.has(row.name)) {
        modules.set(row.name, { name: row.id, apply: () => {} })
      }
    }
  }

  // The Loader's module map (`internal`) is Node's own surface; this fixture only needs its `import()`.
  Object.defineProperty(ctx.loader, 'internal', {
    configurable: true,
    value: {
      version: 'v2',
      async import(specifier: string) {
        if (!modules.has(specifier)) throw new Error(`unexpected Loader import: ${specifier}`)
        return modules.get(specifier)
      },
    },
  })

  // 企微 / bots boot：假平台在 fixture 行的钩子交付（见上方 im-http 行处理），
  // 这里只负责在适配器拿到 socket 后打开传输。
  const hookPlatform = wecom?.platform ?? bots?.platform
  if (hookPlatform !== undefined) {
    setTimeout(() => hookPlatform.open(), 20)
  }

  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(configPath).href, patches: list } })
  await ctx.loader.await()
  const fake = ctx.bots.find((candidate): candidate is FakeAdapter => candidate instanceof FakeAdapter)
  if (fake === undefined) throw new Error('composition boot: the FakeAdapter bot is not mounted')
  const wecomBot = wecom
    ? ctx.bots.find((candidate): candidate is WecomBot => candidate instanceof WecomBot)
    : undefined
  if (wecom && wecomBot === undefined) throw new Error('composition boot: the WecomBot is not mounted')
  const previousHome = process.env.DSH_HOME
  return {
    ctx,
    model,
    fake,
    ...(wecom && wecomBot ? { wecom: { bot: wecomBot, platform: wecom.platform, savedImages: wecom.savedImages } } : {}),
    ...(setupHandles !== undefined ? { setup: setupHandles } : {}),
    root,
    async close(): Promise<void> {
      if (bots !== undefined) process.env.DSH_HOME = previousHome
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    },
  }
}

test('a group mention routes into a per-chat conversation session with a streamed card', async () => {
  const composition = await bootComposition()
  const { ctx, model, fake } = composition
  try {
    // The router created the chat's conversation session with the chat binding.
    const record = await waitFor(() => ctx.im.sessions.get('conversation:fake:bot|chat-1'))
    assert.equal(record.owner, 'yootun-im-router')
    assert.deepEqual(record.meta, { ruleId: 'default' })
    assert.equal(record.bindings[0]?.chat, 'fake:bot|chat-1')
    assert.equal(record.bindings[0]?.writable, true)
    assert.equal(record.bindings[0]?.home, true)
    assert.equal(record.output, 'yootun-card')

    // The message settled as handled by the router.
    const outcome = await waitFor(() => ctx.im.store.state(brandString<ImMessageKey>('fake:bot|m-1'))?.outcome)
    assert.deepEqual(outcome, { kind: 'handled', by: 'yootun-im-router', sessions: [record.sessionId] })

    // The model read the message under its `<im-chat>` header.
    await waitFor(() => model.requests.length > 0)
    assert.match(model.promptText(0), /<im-chat key="fake:bot\|chat-1" source="team" type="group" user="user-1" \/>/u)

    // The renderer published through the per-turn stream: open, at least one refresh, terminal close.
    await waitFor(() => fake.last('stream.close') !== undefined)
    assert.ok(fake.last('stream.open') !== undefined)
    assert.ok(fake.calls('stream.tick').length > 0)
  } finally {
    await composition.close()
  }
})

test('a /stop command is handled by session-commands before the router sees it', async () => {
  const composition = await bootComposition()
  const { ctx, model } = composition
  try {
    const outcome = await waitFor(() => ctx.im.store.state(brandString<ImMessageKey>('fake:bot|m-stop'))?.outcome)
    assert.equal(outcome?.kind, 'handled')
    assert.equal(outcome?.by, 'session-commands')
    // Only the routed conversation turn reached the model; the command never became model input.
    await waitFor(() => model.requests.length > 0)
    assert.equal(model.requests.length, 1)
    assert.doesNotMatch(model.promptText(0), /\/stop/u)
  } finally {
    await composition.close()
  }
})

// ---------------------------------------------------------------------------------------------------------------
// 企微组合（工单 M2）：真实 WecomBot 经 http/websocket 钩子接到假平台。

/** The req_id of the pushed callback, so the passive replies must echo it. */
const WECOM_REQ_ID = 'evt-wecom-1'
/** A 1×1 PNG the fake platform serves encrypted; the intake saves it via `attachments.saveImages`. */
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
)

/** Boot the composition with the wecom row enabled on the fake platform. */
async function bootWecom(): Promise<Composition> {
  const platform = new FakeWecomPlatform()
  return await bootComposition({ botId: 'aibot_demo', platform, savedImages: [] })
}

/** The `stream` bodies of every passive reply the fake platform recorded. */
function wecomStreamFrames(platform: FakeWecomPlatform): { reqId: string; stream: { id: string; finish: boolean; content: string } }[] {
  return platform.sent('aibot_respond_msg')
    .filter(entry => (entry.body as { msgtype?: string }).msgtype === 'stream')
    .map(entry => ({
      reqId: entry.reqId,
      stream: (entry.body as { stream: { id: string; finish: boolean; content: string } }).stream,
    }))
}

test('a wecom group mention streams a card through the real adapter onto the fake platform', { timeout: 30_000 }, async () => {
  const composition = await bootWecom()
  const { ctx, model, wecom } = composition
  assert.ok(wecom)
  try {
    // 订阅回执后 bot 在线；推送一条群聊 @ 文本回调。
    await waitFor(() => wecom.bot.selfId === 'aibot_demo', 15_000)
    assert.equal(wecom.bot.selfId, 'aibot_demo')
    wecom.platform.push({
      cmd: 'aibot_msg_callback',
      headers: { req_id: WECOM_REQ_ID },
      body: {
        msgid: 'msg_wecom_1', aibotid: 'aibot_demo', chattype: 'group', chatid: 'wrChat1',
        from: { userid: 'u1' }, msgtype: 'text', text: { content: '@Demo助手 你好' },
      },
    })

    // 路由建立每聊天会话（剥掉前导 @，mentions.self 置位）。
    const record = await waitFor(() => ctx.im.sessions.get('conversation:wecom:aibot_demo|group:wrChat1'))
    assert.equal(record.owner, 'yootun-im-router')
    assert.equal(record.bindings[0]?.chat, 'wecom:aibot_demo|group:wrChat1')
    // 飞书 fixture 的假消息也在同一 boot 里跑轮次；等包含企微聊天头的那个请求。
    const wecomHeader = /<im-chat key="wecom:aibot_demo\|group:wrChat1" source="wecom" type="group" user="u1" \/>/u
    await waitFor(() => model.requests.some((_, index) => wecomHeader.test(model.promptText(index))), 15_000)

    // 渲染器经被动命令流式回复：同一 req_id、msgtype stream、最后一帧 finish=true。
    await waitFor(() => wecomStreamFrames(wecom.platform).some(frame => frame.stream.finish === true), 15_000)
    const frames = wecomStreamFrames(wecom.platform)
    assert.ok(frames.length >= 2, `the stream published ${frames.length} frames`)
    assert.ok(frames.every(frame => frame.reqId === WECOM_REQ_ID), 'every stream frame echoes the callback req_id')
    assert.equal(frames[0]?.stream.finish, false)
    assert.equal(frames.at(-1)?.stream.finish, true)
    assert.equal(wecom.platform.sent('aibot_send_msg').length, 0, 'the reply stayed passive')
  } finally {
    await composition.close()
  }
})

test('a wecom single-chat image decrypts into the delivery pipeline', { timeout: 30_000 }, async () => {
  const composition = await bootWecom()
  const { ctx, wecom } = composition
  assert.ok(wecom)
  try {
    await waitFor(() => wecom.bot.selfId === 'aibot_demo', 15_000)
    // 平台产密文 + per-URL aeskey；回调携带它们，解码登记，intake 经内部路由解密。
    const media = wecom.platform.media(PNG_1X1)
    wecom.platform.push({
      cmd: 'aibot_msg_callback',
      headers: { req_id: 'evt-wecom-img' },
      body: {
        msgid: 'msg_wecom_img', aibotid: 'aibot_demo', chattype: 'single',
        from: { userid: 'u1' }, msgtype: 'image',
        image: { url: media.url, aeskey: media.aeskey },
      },
    })

    // 消息进入每聊天会话并被路由。
    const record = await waitFor(() => ctx.im.sessions.get('conversation:wecom:aibot_demo|user:u1'))
    assert.equal(record.owner, 'yootun-im-router')

    // intake 下载密文、解密、嗅探 PNG 并经 attachments.saveImages 交付。
    await waitFor(() => wecom.savedImages.length > 0, 15_000)
    const saved = wecom.savedImages[0]!
    assert.equal(saved.mediaType, 'image/png')
    assert.deepEqual(Buffer.from(saved.data), PNG_1X1)

    // 渲染器的被动流式回复同样走回调 req_id 并以 finish=true 收尾；等它落定，
    // dispose 才不会把在途帧变成未处理的回执超时。
    await waitFor(() => wecomStreamFrames(wecom.platform).some(frame => frame.reqId === 'evt-wecom-img' && frame.stream.finish === true), 15_000)
    assert.ok(wecomStreamFrames(wecom.platform).every(frame => frame.reqId === 'evt-wecom-img'))
  } finally {
    await composition.close()
  }
})

// ---------------------------------------------------------------------------------------------------------------
// bots 组合（工单 M3）：注册表行的动态挂载与规则提供者被路由消费。

test('the registry bots row mounts its bot dynamically and the provider rules route it', { timeout: 30_000 }, async () => {
  const platform = new FakeWecomPlatform()
  const composition = await bootComposition(undefined, {
    botId: 'aibot_demo',
    platform,
    credential: 'YOOTUN_IM_SECRET_WECOM_000000000000',
    secret: 'wecom-secret-1',
  })
  const { ctx, model } = composition
  try {
    // 注册表里的 bot 被动态挂载（静态 im-wecom 行已停用：wecom bot 只有一个）。
    const bot = await waitFor(() => ctx.bots.find(candidate => candidate.id === 'wecom:aibot_demo'), 15_000)
    assert.ok(bot instanceof WecomBot)
    assert.equal(ctx.bots.filter(candidate => candidate.id.startsWith('wecom:')).length, 1)
    await waitFor(() => bot.status === Status.ONLINE ? true : undefined)
    assert.equal(bot.selfId, 'aibot_demo')

    // 推送一条群聊 @ 回调：规则提供者的规则（sources yootun-all）接纳它。
    platform.push({
      cmd: 'aibot_msg_callback',
      headers: { req_id: 'evt-bots-1' },
      body: {
        msgid: 'msg_bots_1', aibotid: 'aibot_demo', chattype: 'group', chatid: 'wrChat1',
        from: { userid: 'u1' }, msgtype: 'text', text: { content: '@RegistryBot 你好' },
      },
    })

    // 路由建立每聊天会话：meta.ruleId 是提供者规则 id（bot:<botId>），
    // composition 来自注册表（mock 模型可解析，轮次能跑完）。
    const record = await waitFor(() => ctx.im.sessions.get('conversation:wecom:aibot_demo|group:wrChat1'), 15_000)
    assert.equal(record.owner, 'yootun-im-router')
    assert.equal(record.meta?.ruleId, 'bot:aibot_demo')
    assert.equal(record.bindings[0]?.writable, true, 'the yootun-all source is writable')
    const wecomHeader = /<im-chat key="wecom:aibot_demo\|group:wrChat1" source="yootun-all" type="group" user="u1" \/>/u
    await waitFor(() => model.requests.some((_, index) => wecomHeader.test(model.promptText(index))), 15_000)

    // 渲染器经被动流式回复到假平台（finish=true 终态），等它落定再收尾。
    await waitFor(() => wecomStreamFrames(platform).some(frame => frame.stream.finish === true), 15_000)
    assert.ok(wecomStreamFrames(platform).every(frame => frame.reqId === 'evt-bots-1'))
  } finally {
    await composition.close()
  }
})

// ---------------------------------------------------------------------------------------------------------------
// 扫码接入组合（工单 M4）：setup 路由 → 状态机 → 假 http 脚本 → yootunImBots 落盘。

/** The appId the scripted scan creates; the registry record and the provider rule carry it. */
const SCAN_APP_ID = 'cli_scan_demo'

/** The registry credential reference the scripted scan lands under. */
const SCAN_REF = `YOOTUN_IM_SECRET_LARK_${createHash('sha256').update(SCAN_APP_ID).digest('hex').slice(0, 12)}`

/** The structured response the route handlers write into. */
interface CompositionResponse {
  statusCode: number
  body: string
}

/**
 * One fake response collecting the JSON body the handler writes.
 * @returns the response face.
 */
function compositionResponse(): CompositionResponse & { setHeader(name: string, value: string): void; end(body?: string): void } {
  const chunks: string[] = []
  return {
    statusCode: 0,
    setHeader: () => {},
    end: (body?: string) => { if (body !== undefined) chunks.push(body) },
    get body() { return chunks.join('') },
  }
}

/**
 * Call one registered route with a JSON body (or none for GET).
 * @param handles - the setup boot handles.
 * @param path - the registered route path.
 * @param method - the HTTP method.
 * @param body - the JSON body; omitted for GET.
 * @returns the status code and body.
 */
async function callRoute(handles: SetupHandles, path: string, method: 'GET' | 'POST', body?: unknown): Promise<{ code: number; body: string }> {
  const handler = handles.routes.get(path)
  if (handler === undefined) throw new Error(`composition test: the route ${path} is not registered`)
  const request = {
    method,
    socket: { remoteAddress: '127.0.0.1' },
    headers: {} as Record<string, unknown>,
    ...(method === 'POST'
      ? { [Symbol.asyncIterator]: async function* () { yield JSON.stringify(body ?? {}) } }
      : { [Symbol.asyncIterator]: async function* () {} }),
  }
  const res = compositionResponse()
  await handler(request, res)
  return { code: res.statusCode, body: res.body }
}

test('the feishu setup scan persists the binding through yootunImBots and the provider emits its rule', { timeout: 30_000 }, async () => {
  const composition = await bootComposition(undefined, {}, {
    begins: [{
      status: 200,
      body: {
        verification_uri_complete: 'https://open.feishu.cn/page/launcher?device_code_hint=scan-demo',
        device_code: 'dev-scan-1',
        expires_in: 600,
        interval: 1,
      },
    }],
    polls: [
      { status: 400, body: { error: 'authorization_pending' } },
      { status: 200, body: { client_id: SCAN_APP_ID, client_secret: 'scan-secret-1', user_info: { open_id: 'ou_scan', tenant_brand: 'feishu' } } },
    ],
  })
  const { ctx, setup, root } = composition
  assert.ok(setup)
  try {
    // start 路由接受请求（快照从 starting 起步）；begin 完成后进入 qr_ready。
    const started = await callRoute(setup, '/api/desktop/yootun/im/setup/start', 'POST', { platform: 'lark', mode: 'create' })
    assert.equal(started.code, 200)
    const startView = JSON.parse(started.body) as { schemaVersion: number; platforms: { id: string; modes: string[] }[]; attempt: { state: string } }
    assert.equal(startView.schemaVersion, 1)
    assert.deepEqual(startView.platforms, [{ id: 'lark', modes: ['create', 'repair'] }])
    assert.ok(['starting', 'qr_ready'].includes(startView.attempt.state))
    let readyView: { state: string; qrUrl: string } | undefined
    const deadline = Date.now() + 10_000
    while (readyView === undefined && Date.now() < deadline) {
      const snapshot = await callRoute(setup, '/api/desktop/yootun/im/setup', 'GET')
      const parsed = JSON.parse(snapshot.body) as { attempt: { state: string; qrUrl: string } | null }
      if (parsed.attempt?.state === 'qr_ready') readyView = parsed.attempt
      else await new Promise(resolve => setTimeout(resolve, 25))
    }
    assert.ok(readyView !== undefined, 'the attempt never reached qr_ready')
    const qr = new URL(readyView.qrUrl)
    assert.equal(qr.host, 'open.feishu.cn')
    assert.equal(qr.searchParams.get('createOnly'), 'true')
    assert.equal(qr.searchParams.get('tp'), 'sdk')
    assert.ok((qr.searchParams.get('addons') ?? '').length > 0)
    assert.equal(qr.searchParams.has('clientID'), false, 'the create attempt carries no clientID')

    // 轮询脚本：400 authorization_pending 后成功；成功路径经 verify（假 http 应答）
    // 取应用名作 label，再经 yootunImBots.upsert 落盘（注册表出现 lark 记录）。
    const registryPath = join(root, 'yootun', 'im', 'bots.json')
    await waitFor(() => {
      try {
        const registry = JSON.parse(readFileSync(registryPath, 'utf8')) as { bots: { platform: string; appId?: string }[] }
        return registry.bots.some(bot => bot.platform === 'lark' && bot.appId === SCAN_APP_ID) ? true : undefined
      } catch {
        // 注册表尚未落盘（扫码流程进行中）：继续等。
        return undefined
      }
    }, 20_000)

    // 状态机终态：succeeded，快照不再携带二维码。
    const snapshot = await callRoute(setup, '/api/desktop/yootun/im/setup', 'GET')
    assert.equal(snapshot.code, 200)
    const view = JSON.parse(snapshot.body) as { attempt: { state: string; qrUrl?: string } | null }
    assert.equal(view.attempt?.state, 'succeeded')
    assert.equal(view.attempt?.qrUrl, undefined)

    // 凭据按引用名落在假 store；secret 不出现在注册表文件。
    assert.equal(setup.credentials.get(SCAN_REF), 'scan-secret-1')
    const registryRaw = readFileSync(registryPath, 'utf8')
    assert.ok(!registryRaw.includes('scan-secret-1'), 'the registry file never carries the secret')

    // 规则提供者多出该 bot 的规则（飞书适配器真实挂载不可测，断言到注册表与规则）。
    const provider = ctx.get('yootunImRules')
    assert.ok(provider !== undefined)
    const rule = provider.list().find(candidate => candidate.id === `bot:${SCAN_APP_ID}`)
    assert.ok(rule !== undefined)
    assert.deepEqual(rule.sources, ['yootun-all'])
    assert.equal(rule.output, 'yootun-card')

    // 状态路由出现 lark 行（真实挂载因凭据不可解析记 fatal，不影响注册表面）。
    const status = await callRoute(setup, '/api/desktop/yootun/im/status', 'GET')
    assert.equal(status.code, 200)
    const statusView = JSON.parse(status.body) as { bots: { platform: string; principal: string; label: string }[] }
    const larkRow = statusView.bots.find(bot => bot.platform === 'lark')
    assert.ok(larkRow !== undefined)
    assert.equal(larkRow.principal, SCAN_APP_ID)
    assert.equal(larkRow.label, 'Scripted App')
  } finally {
    await composition.close()
  }
})
