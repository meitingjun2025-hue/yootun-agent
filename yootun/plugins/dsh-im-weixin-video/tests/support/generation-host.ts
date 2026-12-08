/**
 * Agent-loop generation fixture：scripted LLM、结构化 IM/Workbench/下载假件、
 * 工具响应投影与挂载辅助。仅测试使用。
 * @module
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ImChatKey, ImMediaFileItem, ImSendResult } from '@deepseek-ai/dsh-im'
import { LlmAdapter, createUserMessage, type GenerateOptions, type StreamChunk, type ToolCallId } from '@deepseek-ai/dsh-llm'
import type { PreToolDecision, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { FsTargetKey, FsVersion } from '@deepseek-ai/dsh-fs'
import { defineTool } from '@deepseek-ai/dsh-tools'
import {
  mountAgentLoopTestDependencies,
  mountAgentLoopTestHarness,
} from '@deepseek-ai/dsh-agent-loop-testkit'
import ApprovalService, { setApprovalPolicy } from '@deepseek-ai/dsh-user-approval'
import { registerAutoApproval } from '../../src/approval.ts'
import { registerWorkflowTools, type MediaToolHost } from '../../src/tools.ts'
import type { TosPutOptions } from '../../src/tos-shared.ts'
import type { Config } from '../../src/config.ts'

/** 结构化假件使用的聊天键。 */
export const chat = brandString<ImChatKey>('bot:chat|c')
/** 假视频创建工具的 MCP 公共名。 */
export const createToolName = 'mcp__yootun-agent__yootun_video_task_create'
/** 假视频查询工具的 MCP 公共名。 */
export const getToolName = 'mcp__yootun-agent__yootun_media_task_get'
/** 假产物公网 URL。 */
export const publicUrl = 'https://videos.example.test/final.mp4'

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

/** Structural fake runtime host shared by generation-flow tests. */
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
    bytes: 3,
    data: new Uint8Array([1, 2, 3]),
  }
  /** Private local staging directory. */
  readonly stagingDir: string
  /** Programmed status result; defaults to running until the configured poll count. */
  getResult?: (polls: number, args: unknown) => string

  /**
   * Create the fake host with a private staging root.
   * @param stagingDir - temporary directory.
   */
  constructor(stagingDir: string) {
    this.stagingDir = stagingDir
  }

  /**
   * Build the structural host passed to workflow tools.
   * @returns fake host.
   */
  host(): MediaToolHost {
    const host = this
    const upload: TosPutOptions = {
      retryDelayMs: 0,
      fetch: async (_url, init) => {
        const body = init?.body
        assert.ok(body instanceof Blob)
        host.putSizes.push(body.size)
        return new Response(null, { status: 201 })
      },
    }
    return {
      im: {
        send: async (_chat, content, options) => {
          host.sent.push({ content, options })
          return { status: 'confirmed' } satisfies ImSendResult
        },
        sessions: {
          of: () => ({
            sessionId: brandString<SessionId>('session-1'),
            key: 'conversation:chat',
            owner: 'test',
            composition: { agentPreset: 'yootun-weixin-video', provider: 'mock', model: 'mock', cwd: '/workspace' },
            bindings: [{ chat, writable: true, home: true }],
            generation: 1,
            createdAt: 1,
            lastActiveAt: 1,
          }),
        },
        media: { readFile: async () => host.media },
      },
      workbench: {
        callTool: async (_caller, _domain, _name, args) => {
          host.authorizeArgs.push(args)
          return {
            structuredContent: {
              method: 'PUT',
              url: 'https://tos.example.test/presigned-put?signature=secret',
              headers: { 'content-type': 'image/png' },
              publicUrl,
              expiresAt: new Date(Date.now() + 60_000).toISOString(),
              maxBytes: 1024 * 1024,
            },
            content: [],
          }
        },
      },
      upload,
      fs: {
        resolve: async path => ({ targetKey: FsTargetKey(path), displayPath: `/workspace/${path}` }),
        writeBytes: async (_target, data) => {
          if (data.byteLength > 25 * 1024 * 1024) throw new Error('adapter upload cap exceeded')
          return { operation: 'create', version: FsVersion('v1') }
        },
        fileUrl: target => `file://workspace${target.displayPath}`,
      },
      workspaceDirectory: async () => '/workspace',
      staging: { dir: host.stagingDir, maxBytes: 10 * 1024 * 1024, ttlMs: 1000 },
      wait: { minSeconds: 1, maxSeconds: 30 },
      send: { maxBytes: 10 * 1024 * 1024, timeoutMs: 1000, fetch: async (): Promise<Response> => new Response(new Uint8Array(8), { headers: { 'content-type': 'video/mp4' } }) },
    }
  }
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
    { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } },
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
}

/**
 * Mount real agent-loop dependencies, tools and approval, then create one
 *专用-preset production agent.
 * @param config - workflow plugin configuration.
 * @param host - structural fake dependencies.
 * @param id - stable agent/session identity.
 * @returns the mounted harness.
 */
export async function mountGenerationHarness(config: Config, host: GenerationHost, id = 'generation'): Promise<GenerationHarness> {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(ApprovalService)
  registerWorkflowTools(ctx, config, host.host())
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
  ctx.provide('agentPresets', { presetForSession: () => 'yootun-weixin-video' })
  registerAutoApproval(ctx, config.approval)
  const adapter = new ScriptedAdapter([])
  ctx.llm.registerAdapter(['mock'], adapter)
  const harness = await mountAgentLoopTestHarness(ctx)
  const agent = await harness.create(brandString<SessionId>(id), { provider: 'mock', model: 'mock' })
  setApprovalPolicy(agent.session, 'ask')
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec.name === createToolName) return { kind: 'ask', reason: 'video generation requires approval' } satisfies PreToolDecision
    return next()
  })
  const workflowOrder = recordWorkflowResults(ctx, host)
  return { ctx, agent, adapter, workflowOrder }
}

/**
 * Send one user text turn and wait until its next idle boundary.
 * @param harness - mounted generation harness.
 * @param text - user text.
 * @returns nothing.
 */
export async function runUserTurn(harness: GenerationHarness, text: string): Promise<void> {
  const idle = waitForIdle(harness.ctx, harness.agent)
  harness.agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
  await idle
}

/**
 * Create and clean one generation-flow harness.
 * @param config - workflow plugin configuration.
 * @param id - stable agent/session identity.
 * @returns host, harness and cleanup.
 */
export async function createGenerationFixture(config: Config, id = 'generation'): Promise<{
  host: GenerationHost
  harness: GenerationHarness
  cleanup: () => Promise<void>
}> {
  const root = await mkdtemp(join(tmpdir(), 'workflow-generation-'))
  const host = new GenerationHost(root)
  const harness = await mountGenerationHarness(config, host, id)
  return {
    host,
    harness,
    cleanup: async () => {
      await harness.ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    },
  }
}
