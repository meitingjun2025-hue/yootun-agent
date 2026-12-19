/**
 * Agent-loop generation fixture：真实 preset scope、scripted LLM、结构化 IM 与
 * Workbench 服务替身、真实文件系统及网络替身。仅测试使用。
 * @module
 */
import { SAMPLE_IMAGE } from './reference-image.ts'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { h } from '@deepseek-ai/cordis-plugin-im-core'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ImChat, ImResolveChatRequest, ImChatKey, ImDelivery, ImMediaFileItem, ImMessage, ImMessageKey, ImSendResult, ImSessionRecord, ImSourceId } from '@deepseek-ai/dsh-im'
import {
  LlmAdapter,
  createUserMessage,
  type ContentBlock,
  type GenerateOptions,
  type StreamChunk,
  type ToolCallId,
  type ToolResultMessage,
} from '@deepseek-ai/dsh-llm'
import type { PreToolDecision, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import AgentPresetRegistry, { type PresetDefinition } from '@deepseek-ai/dsh-agent-preset-registry'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import ApprovalService, { setApprovalPolicy } from '@deepseek-ai/dsh-user-approval'
import { apply as applyWeixinVideoPlugin } from '../../src/index.ts'
import type { Config, ToolsConfig } from '../../src/config.ts'
import type { OperationEnvelope } from '../../src/recovery.ts'
import { validPolicyRoleConfig } from './config.ts'

/** 结构化假件使用的聊天键。 */
export const chat = brandString<ImChatKey>('weixin:bot-1|chat-1')
/** 专用 preset 的部署 id。 */
export const presetId = 'yootun-weixin-video'
/** 反向探测用的普通 preset id。 */
export const probePresetId = 'probe-standard'

/** 测试传入挂载函数的可选装配参数。 */
export interface MountGenerationOptions {
  /** 覆盖根级 policy 角色配置；缺席时使用现有默认 policy 配置。 */
  readonly policyConfig?: Config
}

/** 测试读取的一次判定或注入投递记录。 */
export interface DeliveryRecord {
  /** 投递幂等键。 */
  readonly id: string
  /** 投递到 agent 的方式。 */
  readonly mode: ImDelivery['mode']
  /** 投递内容中的首个文本块。 */
  readonly text: string
}
/** 假视频创建工具的 MCP 公共名。 */
export const createToolName = 'mcp__yootun-agent__yootun_video_task_create'
/** 假视频查询工具的 MCP 公共名。 */
export const getToolName = 'mcp__yootun-agent__yootun_media_task_get'
/** 假产物公网 URL。 */
export const publicUrl = 'https://videos.example.test/final.mp4'
/** 假 TOS 预签名 PUT URL。 */
const tosUrl = 'https://tos.example.test/presigned-put?signature=secret'

/** Scripted LLM adapter that records every generated request. */
export class ScriptedAdapter extends LlmAdapter {
  /** Every assembled request, in model-call order. */
  readonly requests: GenerateOptions[] = []
  /** Remaining scripted responses; tests may append before waking the next round. */
  script: ScriptedResponse[]

  /**
   * Create a scripted stream sequence.
   * @param script - one chunk sequence per model call.
   */
  constructor(script: ScriptedResponse[]) {
    super()
    this.script = script
  }

  /**
   * Resolve the fake model metadata.
   * @param provider - registered provider.
   * @param model - requested model.
   * @returns fake model identity.
   */
  override async resolveModel(provider: string, model: string): Promise<{ provider: string; id: string; name: string }> {
    return { provider, id: model, name: model }
  }

  /**
   * Replay the next scripted model response.
   * @param options - assembled model request.
   * @returns scripted chunks.
   */
  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    const chunks = this.script.shift()
    assert.ok(chunks !== undefined, 'scripted model is exhausted')
    const resolved = typeof chunks === 'function' ? chunks(options) : chunks
    for (const chunk of resolved) yield chunk
  }
}

/** A scripted model response, or a response computed after the prior tool batch settles. */
export type ScriptedResponse = StreamChunk[] | ((options: GenerateOptions) => StreamChunk[])

/** One recorded fake MCP call. */
export interface McpCall {
  /** Tool public name. */
  name: string
  /** Parsed model arguments. */
  args: unknown
}

/**
 * 判断投递内容是否是未格式化的 IM 消息列表。
 * @param content - IM 投递契约允许的内容联合。
 * @returns 内容由完整消息组成时为 true。
 */
function isStoredMessages(content: ImDelivery['content']): content is readonly ImMessage[] {
  const first = content[0]
  return first !== undefined && 'content' in first
}

/** Structural service fakes shared by generation-flow tests. */
export class GenerationHost {
  /** Successful stage outputs in completion order. */
  readonly stagedIds: string[] = []
  /** Workbench authorize payloads. */
  readonly authorizeArgs: unknown[] = []
  /** PUT body sizes. */
  readonly putSizes: number[] = []
  /** Fake MCP create/get calls. */
  readonly mcpCalls: McpCall[] = []
  /** IM send calls. */
  readonly sent: Array<{ content: unknown; options: unknown }> = []
  /** Every tool result name/status, including staged results. */
  readonly toolResults: Array<{ name: string; isError: boolean; text: string }> = []
  /** Every workflow tool input, in execution order. */
  readonly toolInputs: Array<{ name: string; args: unknown }> = []
  /** Current IM admission outcome; tests may replace it per round. */
  media: ImMediaFileItem = {
    ref: { message: brandString<import('@deepseek-ai/dsh-im').ImMessageKey>('bot:chat|message-1'), chat, seq: 1, index: 1, kind: 'image', src: 'https://media.example.test/a.png', name: 'a.png' },
    mime: 'image/png',
    bytes: SAMPLE_IMAGE.byteLength,
    data: SAMPLE_IMAGE,
  }
  /** Private local staging directory. */
  readonly stagingDir: string
  /** Programmed status result; defaults to running until the configured poll count. */
  getResult?: (polls: number, args: unknown) => string
  /** 假 IM 服务按调用顺序记录的每次投递。 */
  readonly deliveries: DeliveryRecord[] = []
  /** 按媒体 id 指定的读取结果；未指定时回落到默认媒体项。 */
  readonly mediaResults = new Map<string, ImMediaFileItem | Error>()
  /** 按 IM 会话 id 保存的宿主记录。 */
  readonly sessionRecords = new Map<string, ImSessionRecord>()
  /** 按 IM 会话 id 保存的主绑定聊天键。 */
  readonly sessionChats = new Map<string, ImChatKey>()
  /** 按 IM 会话 id 绑定的投递目标。 */
  private readonly boundAgents = new Map<string, Agent>()

  /**
   * Create the fake host with a private staging root.
   * @param stagingDir - temporary directory.
   */
  constructor(stagingDir: string) {
    this.stagingDir = stagingDir
  }

  /**
   * 把生产 agent 绑定为其 IM 会话记录对应的投递目标。
   * @param agent - 本 harness 内挂载的生产 agent。
   * @param sessionId - 稳定 IM 会话标识；缺省使用 agent 会话 id。
   * @returns nothing。
   */
  bindAgent(agent: Agent, sessionId = String(agent.session.id)): void {
    const sessionChat = brandString<ImChatKey>(`weixin:bot-1|chat-${sessionId}`)
    this.sessionChats.set(sessionId, sessionChat)
    this.sessionRecords.set(sessionId, {
      sessionId: brandString<SessionId>(sessionId),
      key: `conversation:${sessionChat}`,
      owner: 'test',
      composition: { agentPreset: presetId, provider: 'mock', model: 'mock', cwd: '/workspace' },
      chat: sessionChat,
      generation: 1,
      createdAt: 1,
      lastActiveAt: 1,
    })
    this.boundAgents.set(sessionId, agent)
  }

  /**
   * 删除一个会话记录，但保留投递目标与暂存状态。
   * @param sessionId - 稳定 IM 会话标识。
   * @returns 该记录此前是否存在。
   */
  removeSessionRecord(sessionId: string): boolean {
    return this.sessionRecords.delete(sessionId)
  }

  /**
   * Configure one media id's admission result or read failure.
   * @param id - media id in the `seq.index` form.
   * @param result - returned media item, or the error to reject with.
   * @returns nothing.
   */
  programMedia(id: string, result: ImMediaFileItem | Error): void {
    this.mediaResults.set(id, result)
  }

  /**
   * 视频发送只能解析本代会话登记的可写默认聊天。
   * @param request - 宿主收到的聊天授权请求。
   * @returns 模拟平台接纳的微信私聊。
   */
  protected async resolveChat({ session, kind, requested }: ImResolveChatRequest): Promise<ImChat> {
    const current = this.sessionRecords.get(session.sessionId)
    const key = current?.chat
    assert.ok(current && key && current.generation === session.generation && session.chat === key, '会话或投递目标已变化')
    assert.ok(kind === 'write' && current.meta?.yootunWritable !== false, '需要可写会话')
    assert.ok(requested === undefined || requested === key, '不能发送到其他聊天')
    const at = key.indexOf('|')
    assert.ok(at > 0 && at < key.length - 1)
    return { key, bot: key.slice(0, at), ref: { id: key.slice(at + 1), type: 'direct' }, source: brandString<ImSourceId>('test') }
  }

  /**
   * Build the IM service fake consumed through `ctx.im`.
   * @returns structured IM facade.
   */
  imService(): unknown {
    const host = this
    return {
      resolveChat: this.resolveChat.bind(this),
      send: async (_chat: unknown, content: unknown, options: unknown): Promise<ImSendResult> => {
        host.sent.push({ content, options })
        return { status: 'confirmed' }
      },
      sessions: {
        of: (sessionId: string) => host.sessionRecords.get(sessionId),
        get: (keyOrId: string) => host.sessionRecords.get(String(keyOrId)),
        deliver: async (sessionId: unknown, delivery: ImDelivery): Promise<void> => {
          const target = host.boundAgents.get(String(sessionId))
          assert.ok(target !== undefined, 'delivery arrived before bindAgent')
          const first = delivery.content[0]
          const text = first !== undefined && !('content' in first) && first.type === 'text' ? first.text : ''
          host.deliveries.push({ id: delivery.id, mode: delivery.mode, text })
          assert.ok(!isStoredMessages(delivery.content))
          const message = createUserMessage({ content: delivery.content, source: { kind: 'user' } })
          if (delivery.mode === 'followup') target.followup(message)
          else if (delivery.mode === 'inject') target.inject(message)
          else assert.fail(`unsupported delivery mode: ${delivery.mode}`)
        },
      },
      media: {
        readFile: async (_chat: unknown, id: string): Promise<ImMediaFileItem> => {
          const programmed = host.mediaResults.get(id)
          if (programmed instanceof Error) throw programmed
          return programmed ?? host.media
        },
      },
    }
  }

  /**
   * Build the Workbench service fake consumed through `ctx.yootunWorkbench`.
   * @returns structured TOS authorize facade.
   */
  workbenchService(): unknown {
    const host = this
    return {
      callTool: async (_caller: unknown, _domain: unknown, _name: unknown, args: unknown) => {
        host.authorizeArgs.push(args)
        return {
          structuredContent: {
            method: 'PUT',
            url: tosUrl,
            headers: { 'content-type': 'image/png' },
            publicUrl,
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            maxBytes: 1024 * 1024,
          },
          content: [],
        }
      },
    }
  }
}

/**
 * Install a global fetch double for TOS PUT and generated-video download.
 * @param host - recorded fake dependencies.
 * @returns restore function.
 */
function installFetchDouble(host: GenerationHost): () => void {
  const original = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url === tosUrl) {
      const body = init?.body
      assert.ok(body instanceof Blob)
      host.putSizes.push(body.size)
      return new Response(null, { status: 201 })
    }
    if (url === publicUrl) return new Response(new Uint8Array(8), { headers: { 'content-type': 'video/mp4' } })
    throw new Error(`unexpected fetch: ${url}`)
  }) as typeof fetch
  return () => {
    globalThis.fetch = original
  }
}

/**
 * Resolve the source-side preset tools entry URL.
 * @returns absolute file URL accepted directly by the Cordis loader.
 */
function presetToolsEntryUrl(): string {
  const here = dirname(fileURLToPath(import.meta.url))
  return pathToFileURL(resolve(here, 'preset-tools-entry.ts')).href
}

/**
 * 合成的操作存储域：内存行、事件序列与可选写入门闩，只实现生产持久化面用到
 * 的 `entries`/`put`/`delete` 与 `close`。仅测试使用；跨实例与落盘语义由真实
 * JSON 后端的验收脚本覆盖。
 */
export class SyntheticOperationDomain {
  /** 域表 `sessions` 的内存行。 */
  readonly rows = new Map<string, OperationEnvelope>()
  /** 按发生顺序记录的介质事件：`entries`/`write`/`written`/`close`。 */
  readonly events: string[] = []
  /** 测试注入的挂起点：`put` 进入后、落地前等待。 */
  putGate?: () => Promise<void>
  /** 域是否已关闭。 */
  closed = false

  /** 返回 `sessions` 表替身；句柄稳定，与生产域的表句柄语义一致。 */
  table(): {
    entries: () => IterableIterator<[string, OperationEnvelope]>
    get: (key: string) => OperationEnvelope | undefined
    put: (key: string, value: OperationEnvelope) => Promise<void>
    delete: (key: string) => Promise<boolean>
  } {
    return {
      entries: () => {
        this.events.push('entries')
        return this.rows.entries()
      },
      get: key => this.rows.get(key),
      put: async (key, value) => {
        this.events.push('write')
        if (this.putGate !== undefined) await this.putGate()
        this.rows.set(key, value)
        this.events.push('written')
      },
      delete: async key => {
        const existed = this.rows.delete(key)
        return existed
      },
    }
  }

  /** 关闭域；幂等，只记录一次 `close` 事件。 */
  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.events.push('close')
  }
}

/**
 * 以合成域提供 `storageDomain` 服务：`open` 直接返回预建域，供装配层与恢复面
 * 在无官方存储栈的测试环境运行。服务名经宽签名通道注入，值仍满足生产调用面
 * 的成员契约。
 * @param ctx - 测试持有的根上下文。
 * @param domain - 预建的合成域。
 * @returns nothing。
 */
export function provideSyntheticDomain(ctx: Context, domain: SyntheticOperationDomain): void {
  const facility = { open: async () => domain }
  // Cordis 为类型面之外的服务名保留宽签名通道；合成替身经它注入。
  const serviceName: string = 'storageDomain'
  ctx.provide(serviceName, facility)
}

/**
 * 在宿主编排装配期间把 `$DSH_HOME` 临时指向给定目录，使操作存储域的写主凭据
 * 落在测试专属目录；装配完成后恢复原值。
 * @param home - 临时主目录。
 * @param run - 在该主目录下执行的装配工作。
 * @returns 装配工作的结果。
 */
export async function withTestDshHome<T>(home: string, run: () => Promise<T>): Promise<T> {
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    return await run()
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
}

/**
 * Mount the real preset registry and register the special tools preset plus an
 * empty standard probe preset.
 * @param ctx - test-owned root context.
 * @param config - tools-role plugin configuration.
 * @returns preset disposer to await during cleanup.
 */
async function mountPresets(ctx: Context, config: ToolsConfig): Promise<() => Promise<void>> {
  const pluginDir = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
  await ctx.plugin(Loader, { baseUrl: pathToFileURL(pluginDir).href })
  await ctx.plugin(AgentPresetRegistry, { default: probePresetId })
  const toolsEntry: PresetDefinition['plugins'][number] = {
    id: 'yootun-im-weixin-video-tools',
    name: presetToolsEntryUrl(),
    config: structuredClone(config),
  }
  const disposer = await ctx.agentPresets.register({
    id: presetId,
    name: '微信多图生视频机器人',
    plugins: [toolsEntry],
  })
  const probeDisposer = await ctx.agentPresets.register({ id: probePresetId, plugins: [] })
  return async () => {
    await probeDisposer()
    await disposer()
  }
}

/**
 * Mount an agent with the same setup sequence as IM hosting.
 * @param ctx - mounted root context.
 * @param agentPreset - preset to mount in the agent scope.
 * @param id - stable agent/session identity.
 * @param workspace - fresh workspace directory.
 * @returns the production agent.
 */
async function openAgent(ctx: Context, agentPreset: string, id: string, workspace: string): Promise<Agent> {
  const presets = ctx.agentPresets
  const handle = await ctx.agents.create({
    sessionId: brandString<SessionId>(id),
    agentOptions: { provider: 'mock', model: 'mock' },
    setup: async (agentCtx) => {
      await presets.mount(agentCtx, agentPreset)
      // 与生产 dsh-im-bots 同口径：限制集来自策略服务当前命中的白名单。preset
      // 插件的 inject 回调注册工具是异步完成的；并发负载下它可能晚于本语句，
      // 因此对「继承集中尚缺白名单成员」的 restrict 做有界重试。
      if (agentPreset === presetId) {
        const restriction = agentCtx.get('yootunImPresetPolicy')?.restrictFor(agentPreset)
        if (restriction !== undefined) {
          for (let attempt = 0; ; attempt += 1) {
            try {
              agentCtx.tools.restrict(restriction)
              break
            } catch (error: unknown) {
              if (attempt >= 200 || !/unknown inherited tools/u.test(String(error))) throw error
              await new Promise(resolve => setTimeout(resolve, 5))
            }
          }
        }
      }
    },
    meta: { cwd: workspace, agentPreset },
  })
  return handle.agent
}

/**
 * Build one complete scripted tool-call response.
 * @param callId - stable model call id.
 * @param name - tool name.
 * @param args - JSON arguments.
 * @returns stream chunks.
 */
export function toolCall(callId: string, name: string, args: unknown): StreamChunk[] {
  const argumentsJson = JSON.stringify(args)
  const brandedId = brandString<ToolCallId>(callId)
  return [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 0, id: brandedId, name, argumentsDelta: argumentsJson.slice(0, 5) },
    { type: 'tool-call-delta', index: 0, id: brandedId, argumentsDelta: argumentsJson.slice(5) },
    { type: 'block-end', index: 0, block: { type: 'tool-call', id: brandedId, name, arguments: argumentsJson } },
    { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ]
}

/**
 * Build one model response containing several tool calls at distinct indexes.
 * @param calls - ordered calls in the same assistant response.
 * @returns stream chunks ending in tool-calls.
 */
export function toolCalls(calls: Array<{ id: string; name: string; args: unknown }>): StreamChunk[] {
  return [
    ...calls.flatMap(({ id, name, args }, index): StreamChunk[] => {
      const argumentsJson = JSON.stringify(args)
      const brandedId = brandString<ToolCallId>(id)
      return [
        { type: 'block-start', index, blockType: 'tool-call' },
        { type: 'tool-call-delta', index, id: brandedId, name, argumentsDelta: argumentsJson.slice(0, 5) },
        { type: 'tool-call-delta', index, id: brandedId, argumentsDelta: argumentsJson.slice(5) },
        { type: 'block-end', index, block: { type: 'tool-call', id: brandedId, name, arguments: argumentsJson } },
      ]
    }),
    { type: 'usage', usage: { inputTokens: 10, outputTokens: 10 } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ]
}

/**
 * Build one complete text response.
 * @param text - assistant text.
 * @returns stream chunks.
 */
export function textResponse(text: string): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'usage', usage: { inputTokens: 10, outputTokens: text.length } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

/**
 * Parse a tool fixture's text JSON output.
 * @param result - fixture result.
 * @returns parsed value.
 */
export function outputOf(result: ToolExecutionResult): unknown {
  const text = result.content.find(block => block.type === 'text')
  assert.ok(text?.type === 'text')
  return JSON.parse(text.text)
}

/**
 * Resolve when one Agent next reaches idle; each call installs a fresh listener.
 * @param ctx - context carrying the agent-status event.
 * @param agent - agent whose idle transition is awaited.
 * @returns a promise that settles at the next idle transition.
 */
export async function waitForIdle(ctx: Context, agent: Agent): Promise<void> {
  return new Promise<void>(resolve => {
    ctx.on('agent/status', event => {
      if (event.agent === agent && event.status === 'idle') resolve()
    })
  })
}

/**
 * Read the text block of the latest assistant message.
 * @param agent - agent whose session is read.
 * @returns latest assistant text, or undefined when no text was committed.
 */
export function lastAssistantText(agent: Agent): string | undefined {
  const message = agent.session.snapshotEvents().findLast(event => event.type === 'assistant/message')
  assert.ok(message?.type === 'assistant/message')
  const text = message.data.message.content.find(block => block.type === 'text')
  return text?.type === 'text' ? text.text : undefined
}

/**
 * Record every non-stage workflow result in execution order and successful
 * stage outputs in the host's id list.
 * @param ctx - context carrying the real tool pipeline.
 * @param host - fake host receiving successful stage IDs.
 * @returns workflow tool names after the pre-staging loop.
 */
export function recordWorkflowResults(ctx: Context, host: GenerationHost): string[] {
  const workflowOrder: string[] = []
  ctx.on('tools/result', (exec, result) => {
    const resultText = result.content.find(block => block.type === 'text')
    host.toolInputs.push({ name: exec.name, args: exec.arguments })
    host.toolResults.push({
      name: exec.name,
      isError: result.isError,
      text: resultText?.type === 'text' ? resultText.text : '',
    })
    if (exec.name !== 'im_media_stage') {
      workflowOrder.push(exec.name)
      return
    }
    const text = result.content.find(block => block.type === 'text')
    assert.ok(text?.type === 'text')
    const output: unknown = JSON.parse(text.text)
    assert.ok(typeof output === 'object' && output !== null && 'ok' in output && output.ok === true)
    assert.ok('stagedId' in output && typeof output.stagedId === 'string')
    host.stagedIds.push(output.stagedId)
  })
  return workflowOrder
}

/** A mounted generation-flow harness and its scripted adapter. */
export interface GenerationHarness {
  /** Test-owned context; dispose in the test finally block. */
  ctx: Context
  /** Production agent driven by followup/waitForIdle. */
  agent: Agent
  /** Scripted adapter consumed by the loop. */
  adapter: ScriptedAdapter
  /** Workflow tool names after setup, excluding pre-staging. */
  workflowOrder: string[]
  /** 在同一 harness 内再挂一个专用 preset agent 并绑定其 IM 记录；探测 harness 省略。 */
  openAgent?(sessionId: string): Promise<Agent>
  /** Dispose context, registered presets and network/workspace fixtures. */
  cleanup: () => Promise<void>
}

/**
 * Mount real loader, preset registry, policy, tool services and approval, then
 * create one special-preset production agent.
 * @param config - tools-role plugin configuration.
 * @param host - structural fake dependencies.
 * @param id - stable agent/session identity.
 * @returns the mounted harness.
 */
export async function mountGenerationHarness(
  config: ToolsConfig,
  host: GenerationHost,
  id = 'generation',
  options: MountGenerationOptions = {},
): Promise<GenerationHarness> {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(ApprovalService)
  ctx.provide('im', host.imService())
  ctx.provide('yootunWorkbench', host.workbenchService())
  const restoreFetch = installFetchDouble(host)
  // 合法域装配：操作账本持久化经合成域替身；写主凭据落在测试专属目录。
  provideSyntheticDomain(ctx, new SyntheticOperationDomain())
  const leaseRoot = await mkdtemp(join(tmpdir(), 'weixin-video-writer-'))
  await withTestDshHome(leaseRoot, async () => {
    await applyWeixinVideoPlugin(ctx, options.policyConfig ?? validPolicyRoleConfig())
  })
  const mcpTools = [
    defineTool({
      name: createToolName,
      description: 'Create a fake video task.',
      parameters: {},
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      execute: async args => {
        host.mcpCalls.push({ name: createToolName, args })
        return 'task-1'
      },
    }),
    defineTool({
      name: getToolName,
      description: 'Read a fake video task.',
      parameters: {},
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      execute: async args => {
        host.mcpCalls.push({ name: getToolName, args })
        return host.getResult?.(host.mcpCalls.filter(call => call.name === getToolName).length, args) ?? 'running'
      },
    }),
  ]
  for (const tool of mcpTools) ctx.tools.register(tool)
  const adapter = new ScriptedAdapter([])
  ctx.llm.registerAdapter(['mock'], adapter)
  const disposePresets = await mountPresets(ctx, config)
  await ctx.plugin(AgentLoop)
  const workspaces: string[] = []
  const openSessionAgent = async (sessionId: string): Promise<Agent> => {
    const workspace = await mkdtemp(join(tmpdir(), 'workflow-workspace-'))
    workspaces.push(workspace)
    const agent = await openAgent(ctx, presetId, sessionId, workspace)
    host.bindAgent(agent, sessionId)
    return agent
  }
  const agent = await openSessionAgent(id)
  setApprovalPolicy(agent.session, 'ask')
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec.name === createToolName) return { kind: 'ask', reason: 'video generation requires approval' } satisfies PreToolDecision
    return next()
  })
  const workflowOrder = recordWorkflowResults(ctx, host)
  return {
    ctx,
    agent,
    adapter,
    workflowOrder,
    openAgent: openSessionAgent,
    cleanup: async () => {
      await ctx.fiber.dispose()
      await disposePresets()
      restoreFetch()
      await Promise.all(workspaces.map(workspace => rm(workspace, { recursive: true, force: true })))
      await rm(leaseRoot, { recursive: true, force: true })
    },
  }
}

/**
 * Mount the same production composition with an empty standard probe preset.
 * @param config - tools-role plugin configuration.
 * @param host - structural fake dependencies.
 * @param id - stable agent/session identity.
 * @returns harness whose model requests expose root-only tools.
 */
export async function mountProbeHarness(
  config: ToolsConfig,
  host: GenerationHost,
  id = 'probe-standard-agent',
  options: MountGenerationOptions = {},
): Promise<GenerationHarness> {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(ApprovalService)
  ctx.provide('im', host.imService())
  ctx.provide('yootunWorkbench', host.workbenchService())
  const restoreFetch = installFetchDouble(host)
  provideSyntheticDomain(ctx, new SyntheticOperationDomain())
  const leaseRoot = await mkdtemp(join(tmpdir(), 'weixin-video-writer-'))
  await withTestDshHome(leaseRoot, async () => {
    await applyWeixinVideoPlugin(ctx, options.policyConfig ?? validPolicyRoleConfig())
  })
  for (const toolName of [createToolName, getToolName]) {
    ctx.tools.register(defineTool({
      name: toolName,
      description: 'Root-only fake MCP tool.',
      parameters: {},
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      execute: async args => {
        host.mcpCalls.push({ name: toolName, args })
        return 'ok'
      },
    }))
  }
  const adapter = new ScriptedAdapter([])
  ctx.llm.registerAdapter(['mock'], adapter)
  const workspace = await mkdtemp(join(tmpdir(), 'workflow-probe-'))
  const disposePresets = await mountPresets(ctx, config)
  await ctx.plugin(AgentLoop)
  const agent = await openAgent(ctx, probePresetId, id, workspace)
  host.bindAgent(agent)
  return { ctx, agent, adapter, workflowOrder: [], cleanup: async () => {
    await ctx.fiber.dispose()
    await disposePresets()
    restoreFetch()
    await rm(workspace, { recursive: true, force: true })
    await rm(leaseRoot, { recursive: true, force: true })
  } }
}

/**
 * Send one user text turn and wait until its next idle boundary.
 * @param harness - mounted generation harness.
 * @param text - user text.
 * @returns nothing.
 */
export async function runUserTurn(harness: GenerationHarness, text: string): Promise<void> {
  return runAgentTurn(harness, harness.agent, text)
}

/**
 * 向指定 agent 发送一轮用户文本，并等待它到达 idle。
 * @param harness - 已挂载的 generation 夹具。
 * @param agent - 接收用户文本的生产 agent。
 * @param text - 用户文本。
 * @returns nothing。
 */
export async function runAgentTurn(harness: GenerationHarness, agent: Agent, text: string): Promise<void> {
  const idle = waitForIdle(harness.ctx, agent)
  agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
  await idle
}

/**
 * Create and clean one generation-flow harness.
 * @param config - tools-role plugin configuration.
 * @param id - stable agent/session identity.
 * @param options - optional mount options forwarded to the harness.
 * @returns host, harness and cleanup.
 */
export async function createGenerationFixture(config: ToolsConfig, id = 'generation', options: MountGenerationOptions = {}): Promise<{
  host: GenerationHost
  harness: GenerationHarness
  cleanup: () => Promise<void>
}> {
  const root = await mkdtemp(join(tmpdir(), 'workflow-generation-'))
  const host = new GenerationHost(root)
  const harness = await mountGenerationHarness(config, host, id, options)
  return {
    host,
    harness,
    cleanup: async () => {
      await harness.cleanup()
      await rm(root, { recursive: true, force: true })
    },
  }
}

/**
 * 创建一条真实图片元素消息；其媒体 id 固定为 `seq.1`。
 * @param seq - 会话内消息序号，同时决定假媒体来源地址。
 * @returns 策略收集钩子接受的图片消息。
 */
export function imageMessage(seq: number): ImMessage {
  return imageMessageFor(chat, seq)
}

/**
 * 创建指定会话主绑定聊天的一条真实图片元素消息；其媒体 id 固定为 `seq.1`。
 * @param sessionChat - 该会话主绑定聊天键。
 * @param seq - 会话内消息序号，同时决定假媒体来源地址。
 * @returns 策略收集钩子接受的图片消息。
 */
export function imageMessageFor(sessionChat: ImChatKey, seq: number): ImMessage {
  const suffix = String(sessionChat).split('|')[1] ?? 'chat'
  return {
    key: brandString<ImMessageKey>(`bot|${suffix}-message-${seq}`),
    seq,
    chat: {
      key: sessionChat,
      bot: 'bot-1',
      ref: { id: suffix, type: 'direct' },
      source: brandString<ImSourceId>('weixin'),
    },
    sender: { id: 'user', name: 'user', self: false },
    content: h('message', h('img', { src: `https://media.example.test/${seq}.jpg` })),
    text: `[图片 #${seq}.1]`,
    mentions: { self: false, all: false, users: [] },
    addressed: true,
    time: seq,
    via: 'platform',
  }
}

/**
 * 用真实策略钩子裁决一张图片，把官方渲染文本注入模型 inbox，再登记进账本。
 * @param harness - 已挂载的 generation 夹具。
 * @param message - 模拟 router 已写入的图片消息。
 * @param agent - 接收渲染文本与登记该图片的 agent。
 * @returns nothing。
 */
export async function collectImage(harness: GenerationHarness, message: ImMessage, agent: Agent = harness.agent): Promise<void> {
  const policy = harness.ctx.get('yootunImPresetPolicy')
  assert.ok(policy?.intakeModeFor !== undefined)
  assert.ok(policy.intakeCollected !== undefined)
  const mode = await policy.intakeModeFor({
    sessionId: agent.session.id,
    agentPreset: presetId,
  }, message)
  assert.equal(mode, 'collect')
  agent.inject(createUserMessage({
    content: [{
      type: 'text',
      text: `<im-message seq="${message.seq}" from="user" time="00:00">[图片 #${message.seq}.1]</im-message>`,
    }],
    source: { kind: 'user' },
  }))
  await policy.intakeCollected(agent.session.id, message)
}

/**
 * 逐张收集图片；在最后一张登记前先登记判定 turn 的 idle 等待，并等其结束。
 * @param harness - 已挂载的 generation 夹具。
 * @param messages - 按到达顺序排列的图片消息。
 * @param agent - 接收本轮图片与判定 followup 的 agent。
 * @returns nothing。
 */
export async function collectImagesAndAwaitJudgement(
  harness: GenerationHarness,
  messages: readonly ImMessage[],
  agent: Agent = harness.agent,
): Promise<void> {
  assert.ok(messages.length > 0)
  for (const message of messages.slice(0, -1)) await collectImage(harness, message, agent)
  const judged = waitForIdle(harness.ctx, agent)
  const finalMessage = messages.at(-1)
  assert.ok(finalMessage !== undefined)
  await collectImage(harness, finalMessage, agent)
  await judged
}

/**
 * 从一次模型请求中解析指定工具最近一次可见结果。
 * @param request - 已组装的模型请求。
 * @param toolName - 通过 assistant 工具调用关联出的公共工具名。
 * @returns 工具渲染出的 JSON 值。
 */
export function latestToolResultOf(request: GenerateOptions, toolName: string): unknown {
  const callNames = new Map<ToolCallId, string>()
  for (const message of request.messages) {
    if (message.role !== 'assistant') continue
    for (const block of message.content) {
      if (block.type === 'tool-call') callNames.set(block.id, block.name)
    }
  }
  const results = request.messages.filter((message): message is ToolResultMessage => {
    return message.role === 'tool' && callNames.get(message.toolCallId) === toolName
  })
  const result = results.at(-1)
  assert.ok(result !== undefined, `model request has no ${toolName} result`)
  const text = result.content.find((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
  assert.ok(text !== undefined, 'tool result has no text block')
  return JSON.parse(text.text)
}
