/**
 * 注册表插件测试装配：真实 agent 栈 + 真实 `@deepseek-ai/dsh-im` + Satori +
 * Http + 假企微平台（`http/websocket` 钩子每次连接交付新实例）+ 假 credentials
 * 服务（内存 secretRef → secret）+ 假 webServer（登记注册的路由）+ 临时
 * `DSH_HOME`。装配面与 `dsh-im-router` 的 support/host.ts 同源；内存存储后端
 * 复用其测试支撑（仓内相对路径，未发布面）。
 * @module
 */
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Http from '@deepseek-ai/cordis-plugin-http'
import { Satori } from '@deepseek-ai/cordis-plugin-im-core'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import type { CredentialInfo, CredentialKey, CredentialRecord, CredentialRecordEntry, CredentialRecordInfo, CredentialRef, ResolvedCredential } from '@deepseek-ai/dsh-credentials'
import { WorkbenchMcpError } from '@yootun/dsh-workbench-mcp'
import LlmRuntime, { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import ImService from '@deepseek-ai/dsh-im'
import SessionStore from '@deepseek-ai/dsh-session-store'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace'
import { FakeWecomPlatform } from '../../../../packages/dsh-im-adapter-wecom/tests/support/fake-wecom-platform.ts'
import { MemoryStorageBackend } from '../../../dsh-im-router/tests/support/memory-backend.ts'
import type { ImRouteRequest, ImRouteResponse } from '../../src/routes.ts'
import { imHomeDir, registryPath, secretRefOf } from '../../src/registry.ts'
import type { BotRecord } from '../../src/registry.ts'
import * as Admission from '../../src/admission.ts'
import * as Bots from '../../src/index.ts'
import type { ImBotBindReport, ImBotUnbindReport } from '../../src/binding-report.ts'

/** One booted harness: everything a registry test drives. */
export interface Harness {
  ctx: Context
  /** The scripted model every hosted turn answers with. */
  model: ScriptedModel
  /** In-memory credential store behind the stand-in `credentials` service. */
  credentials: FakeCredentialStore
  /** The fake webServer's registered routes, keyed by path. */
  routes: Map<string, RouteHandler>
  /** Every fake platform the adapter opened, in connection order. */
  platforms: FakeWecomPlatform[]
  /** The IM state directory the plugin resolved for this boot. */
  home: string
  /** The temporary harness root this boot used as `$DSH_HOME`. */
  root: string
  /** `args` of every error-level log record the boot produced, in order. */
  errors: unknown[][]
  /** `args` of every warn-level log record the boot produced, in order. */
  warns: unknown[][]
  /** The optional Workbench reporting stand-in installed before the plugin loaded. */
  workbench: FakeWorkbenchConnector | undefined
  close(): Promise<void>
}

/** The registered route handler face. */
export type RouteHandler = (req: ImRouteRequest, res: ImRouteResponse) => Promise<void>

/**
 * The registry plugin config a boot may override, in the `Bots.Config` schema's
 * input shape (each field optional, schema defaults fill the rest).
 */
type ConfigInput = Parameters<typeof Bots.Config>[0]

/** Harness options. */
export interface BootOptions {
  /** Registry records to seed before the plugin loads (missing fields default to one wecom binding). */
  records?: Partial<BotRecord>[]
  /** Admission-plugin config (the wildcard source's narrowing); omitted keeps the product default. */
  admission?: Record<string, unknown>
  /** Credential values behind the stand-in service (secretRef → secret). */
  secrets?: Record<string, string>
  /**
   * Plugin config for the registry plugin, in the schema's input shape
   * (`Bots.Config` validates it, so the schema defaults fill absent fields).
   */
  config?: ConfigInput
  /** Extra env values set for the boot and restored on close (fault and misconfiguration injection). */
  env?: Record<string, string>
  /** Artificial delay inside the credential store's `set` (concurrency interleaving). */
  slowSetMs?: number
  /** Workbench reporting stand-in; absent boots no `yootunWorkbench` service. */
  workbench?: FakeWorkbenchConnector
  /**
   * The DSH default-model selection behind a stand-in `agentDefaultModel`
   * service; absent boots no such service (the optional read falls back).
   */
  defaultModelSelection?: { provider: string; model: string }
  /**
   * Runs on the boot context after the IM host is up and before the registry
   * plugin applies; a returned promise is awaited.
   */
  beforeRegistry?: (ctx: Context) => void | Promise<void>
  /** Mount the real workspace registry before the registry plugin (the sidebar groups adopt into it). */
  workspaceRegistry?: boolean
}

/**
 * Model adapter scripting every request with one visible answer, recording the requests.
 */
export class ScriptedModel extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  readonly reply: string = 'ack'

  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: this.reply }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: this.reply } }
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

/** In-memory credential store implementing the four reference methods the plugin consumes. */
export class FakeCredentialStore {
  readonly values = new Map<string, string>()
  /** Every `set` invocation, including calls still held by a barrier. */
  readonly setCalls: CredentialRef[] = []
  /** When set, the next `unset` rejects with this error (fault injection for the delete path). */
  failUnset?: Error | undefined
  /** When set, `set` rejects after its call barrier (fault injection for binding). */
  failSet?: Error | undefined
  /** Artificial delay inside `set`, to force interleavings in concurrency cases. */
  setDelayMs = 0
  /** Awaited by `set` so a test can mutate the registry after the precheck. */
  setBarrier?: Promise<void> | undefined
  /** Awaited by every `resolve` before it answers (holds a mount reload mid-chain). */
  resolveBarrier?: Promise<void> | undefined

  /** Whether the store ever saw a `set` for one reference. */
  async resolve(ref: CredentialRef): Promise<ResolvedCredential | undefined> {
    if (this.resolveBarrier !== undefined) await this.resolveBarrier
    const value = this.values.get(String(ref))
    return value === undefined ? undefined : { value, source: 'store' }
  }

  /** Configured flag without the value. */
  async describe(ref: CredentialRef): Promise<CredentialInfo> {
    return { configured: this.values.has(String(ref)), writable: true, ...(this.values.has(String(ref)) ? { source: 'store' } : {}) }
  }

  /** Store one value. */
  async set(ref: CredentialRef, value: string): Promise<void> {
    this.setCalls.push(ref)
    if (this.setBarrier !== undefined) await this.setBarrier
    if (this.failSet !== undefined) throw this.failSet
    if (this.setDelayMs > 0) await new Promise(resolve => setTimeout(resolve, this.setDelayMs))
    this.values.set(String(ref), value)
  }

  /** Remove one value (absent is a no-op). */
  async unset(ref: CredentialRef): Promise<void> {
    if (this.failUnset !== undefined) throw this.failUnset
    this.values.delete(String(ref))
  }

  /** Record surface the plugin never touches; the abstract class demands the members. */
  async readRecord(_key: CredentialKey): Promise<CredentialRecord | undefined> {
    return undefined
  }

  /** Record surface the plugin never touches. */
  async describeRecord(_key: CredentialKey): Promise<CredentialRecordInfo> {
    return { configured: false, writable: true }
  }

  /** Record surface the plugin never touches. */
  async listRecords(): Promise<readonly CredentialRecordEntry[]> {
    return []
  }
}

/** One Workbench tool invocation captured from the reporting face. */
export interface WorkbenchReportCall {
  caller: 'im-bots'
  domain: 'im'
  name: string
  args: ImBotBindReport | ImBotUnbindReport
  signal: AbortSignal | undefined
}

/** Barrier-controlled Workbench reporting stand-in with explicit completion promises. */
export class FakeWorkbenchConnector {
  /** Every accepted call in order; tests clear it after asserting its values. */
  readonly calls: WorkbenchReportCall[] = []
  /** The settled reporter call, useful to await success or a scripted rejection. */
  readonly done: Promise<{ structuredContent: unknown; content: unknown }>[] = []
  /** Number of calls whose scripted promise has settled. */
  settledCalls = 0
  /** Scripted stable errors, consumed in call order (after the call is captured). */
  readonly failures: unknown[] = []
  /** Scripted structured outputs, consumed in call order; absent falls back to `{}`. */
  readonly replies: unknown[] = []
  /** Signals observed at the time each call accepted its script. */
  readonly signals: Array<AbortSignal | undefined> = []
  #settle: Array<() => void> = []

  /**
   * Capture one reporter call and hold it until the test releases or fails it.
   * @param caller - the registry's caller identity.
   * @param domain - the Workbench domain.
   * @param name - the exact tool name.
   * @param args - the reporting request body.
   * @param signal - the reporter's disposal signal.
   * @returns the connector's successful output projection.
   */
  async callTool(caller: 'im-bots', domain: 'im', name: string, args: ImBotBindReport | ImBotUnbindReport, signal?: AbortSignal): Promise<{ structuredContent: unknown; content: unknown }> {
    if (signal?.aborted === true) throw new WorkbenchMcpError('workbench_unavailable', 'the reporting call was aborted before it started')
    this.signals.push(signal)
    const { promise, resolve, reject } = Promise.withResolvers<{ structuredContent: unknown; content: unknown }>()
    this.calls.push({ caller, domain, name, args, signal })
    this.done.push(promise)
    const failure = this.failures.shift()
    const reply = this.replies.shift()
    const settle = (): void => {
      const index = this.#settle.indexOf(settle)
      if (index >= 0) this.#settle.splice(index, 1)
      this.settledCalls += 1
      if (failure === undefined) resolve({ structuredContent: reply ?? {}, content: [] })
      else reject(failure)
    }
    this.#settle.push(settle)
    if (failure !== undefined) settle()
    signal?.addEventListener('abort', () => {
      if (this.#settle.includes(settle)) settle()
    }, { once: true })
    return promise
  }

  /** Release every pending call successfully. */
  complete(): void {
    for (const settle of this.#settle.splice(0)) settle()
  }

  /** Script the next accepted call to reject with a stable Workbench error. */
  failNext(error: unknown): void {
    this.failures.push(error)
  }

  /** Script the structured output of the next accepted call (consumed in call order). */
  replyNext(payload: unknown): void {
    this.replies.push(payload)
  }

  /** Clear captured calls after a test has asserted their values. */
  clear(): void {
    this.calls.length = 0
    this.done.length = 0
    this.replies.length = 0
  }
}

/**
 * Install a stand-in for one service the harness only needs to see mounted. The typed `provide`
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
 * Poll until `probe` answers something other than `undefined`/`false`. The probe may be async
 * (a fresh route read per poll); node:test has no `vi.waitFor`, this is the local replacement.
 * @param probe - the condition to poll.
 * @param timeoutMs - overall deadline in milliseconds.
 * @returns the first truthy answer of `probe`.
 */
export async function waitFor<T>(probe: () => T | Promise<T> | undefined | false, timeoutMs = 8000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await probe()
    if (value !== undefined && value !== false) return value
    if (Date.now() > deadline) throw new Error('waitFor: condition not met within the deadline')
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

/**
 * Seed registry records into the registry file of a home directory.
 * @param home - the IM state directory.
 * @param records - the records to write; missing fields default to one enabled wecom binding.
 * @returns the records written.
 */
export async function seedRecord(home: string, records: Partial<BotRecord>[]): Promise<BotRecord[]> {
  const full = records.map(record => ({
    id: 'bot-w1',
    platform: 'wecom',
    botId: 'aibot_demo',
    secretRef: secretRefOf('wecom', 'aibot_demo'),
    label: 'Demo',
    enabled: true,
    createdAt: '2026-11-30T00:00:00.000Z',
    composition: undefined,
    ...record,
  }))
  await mkdir(home, { recursive: true })
  await writeFile(registryPath(home), `${JSON.stringify({ schemaVersion: 1, bots: full }, null, 2)}\n`)
  return full
}

/**
 * Boot one harness: agent stack, storage domain, HTTP with the fake-platform hook, the real IM
 * host, the fake credential store and webServer, and the registry plugin.
 * @param options - seeded records and credential values.
 * @returns the harness, whose `close` disposes the whole context and removes the temp root.
 */
export async function boot(options: BootOptions = {}): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), 'yootun-im-bots-'))
  const home = imHomeDir({ DSH_HOME: root })
  const previousHome = process.env.DSH_HOME
  const previousEnv = new Map<string, string | undefined>()
  process.env.DSH_HOME = root
  for (const [key, value] of Object.entries(options.env ?? {})) {
    previousEnv.set(key, process.env[key])
    process.env[key] = value
  }
  const errors: unknown[][] = []
  const warns: unknown[][] = []
  const ctx = new Context()
  ctx.baseUrl = `${pathToFileURL(root).href}/`
  // 日志捕获：error / warn 记录的 args 原样留存，供故障日志断言（脱敏契约在内）。
  ctx.logger.exporter({
    export: (message) => {
      if (message.type === 'error') errors.push(message.args)
      if (message.type === 'warn') warns.push(message.args)
    },
  })
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(JsonlSessionPersistence, { root: join(root, 'sessions'), compression: 'none' })
  await ctx.plugin(AgentLoop)
  await ctx.plugin(CommandRuntime)
  await ctx.plugin(Storage)
  ctx.storage.backend.register('memory', new MemoryStorageBackend())
  const facility = new DomainFacility(ctx, { backend: 'memory', routes: {} })
  ctx.storage.mount('domain', facility)
  ctx.provide('storageDomain', facility)
  if (options.workspaceRegistry === true) await ctx.plugin(WorkspaceRegistry)
  installStandIn(ctx, 'agentPresets', { mount: async () => {} })
  installStandIn(ctx, 'attachments', { saveImages: async () => [] })
  installStandIn(ctx, 'fs', { resolve: async () => ({}), processPath: () => '', writeBytes: async () => ({}) })
  installStandIn(ctx, 'workingDirectory', { ensure: async () => root })
  const model = new ScriptedModel()
  ctx.llm.registerAdapter(['mock'], model)

  // The fake platform is delivered per connection attempt through the websocket hook, so a
  // reload's fresh connect never talks to a closed EventTarget of a previous attempt.
  const platforms: FakeWecomPlatform[] = []
  ctx.on('http/websocket', () => {
    const platform = new FakeWecomPlatform()
    platforms.push(platform)
    return platform
  })
  await ctx.plugin(Http)

  await ctx.plugin(Satori)
  await ctx.plugin(ImService, { retryIntervalMs: 60_000 })
  // 产品组合里通配准入来源由只注入 im 的 admission 插件注册（不等 credentials）。
  await ctx.plugin(Admission, Admission.Config(options.admission ?? {}))

  const credentials = new FakeCredentialStore()
  credentials.setDelayMs = options.slowSetMs ?? 0
  for (const [ref, value] of Object.entries(options.secrets ?? {})) credentials.values.set(ref, value)
  installStandIn(ctx, 'credentials', credentials)
  const workbench = options.workbench
  if (workbench !== undefined) installStandIn(ctx, 'yootunWorkbench', workbench)
  // DSH 默认模型替身：插件经 ctx.get 可选读取；缺席 = 服务未挂载的回落路径。
  if (options.defaultModelSelection !== undefined) {
    const selection = options.defaultModelSelection
    installStandIn(ctx, 'agentDefaultModel', { currentSelection: () => ({ provider: selection.provider, model: selection.model }) })
  }

  const routes = new Map<string, RouteHandler>()
  installStandIn(ctx, 'webServer', {
    getOrigin: () => 'http://127.0.0.1:3210',
    register: (route: { path: string; handler: RouteHandler }) => {
      routes.set(route.path, route.handler)
      return () => { routes.delete(route.path) }
    },
  })

  if (options.records !== undefined && options.records.length > 0) await seedRecord(home, options.records)
  await options.beforeRegistry?.(ctx)
  await ctx.plugin(Bots, Bots.Config(options.config ?? {}))
  return {
    ctx,
    model,
    credentials,
    routes,
    platforms,
    home,
    root,
    errors,
    warns,
    workbench,
    async close(): Promise<void> {
      try {
        await ctx.fiber.dispose()
      } finally {
        if (previousHome === undefined) delete process.env.DSH_HOME
        else process.env.DSH_HOME = previousHome
        for (const [key, value] of previousEnv) {
          if (value === undefined) delete process.env[key]
          else process.env[key] = value
        }
        await rm(root, { recursive: true, force: true })
      }
    },
  }
}

/** The platform of the latest connection attempt (the one the mounted bot is using). */
export function latestPlatform(harness: Harness): FakeWecomPlatform {
  const platform = harness.platforms.at(-1)
  if (platform === undefined) throw new Error('harness: no fake platform was opened yet')
  return platform
}

/** Open the latest platform once, after the adapter attached its listeners (adapter-test 口径). */
export function openLatest(harness: Harness): void {
  setTimeout(() => latestPlatform(harness).open(), 5)
}

/** A route request stub: loopback remote, no trust markers, optional JSON body (POST by default). */
export function routeRequest(overrides: { method?: string | undefined; body?: unknown } = {}): ImRouteRequest {
  const method = overrides.method ?? 'POST'
  const body = overrides.body
  const text = body === undefined ? '' : JSON.stringify(body)
  async function* iterate(): AsyncGenerator<Buffer> {
    if (text.length > 0) yield Buffer.from(text)
  }
  return {
    method,
    socket: { remoteAddress: '127.0.0.1' },
    headers: {},
    [Symbol.asyncIterator]: iterate,
  }
}

/** A route response stub recording the status code and body. */
export class RouteResponse implements ImRouteResponse {
  code = 0
  body = ''

  get statusCode(): number { return this.code }
  set statusCode(value: number) { this.code = value }

  setHeader(): void {}

  end(payload?: string | undefined): void { this.body = payload ?? '' }
}
