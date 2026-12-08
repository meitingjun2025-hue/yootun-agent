/**
 * 确认后单轮 generation turn：真实 Agent loop、真实工具管线、真实审批服务与
 * 结构化假 IM/Workbench/下载依赖共同驱动 upload → create → poll → send。
 * 运行：`pnpm --filter @yootun/dsh-im-weixin-video test`。
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ImChatKey, ImMediaFileItem, ImSendResult } from '@deepseek-ai/dsh-im'
import { LlmAdapter, createUserMessage, type GenerateOptions, type StreamChunk, type ToolCallId } from '@deepseek-ai/dsh-llm'
import type { PreToolDecision } from '@deepseek-ai/dsh-tools'
import { FsTargetKey, FsVersion } from '@deepseek-ai/dsh-fs'
import type { ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import {
  mountAgentLoopTestDependencies,
  mountAgentLoopTestHarness,
} from '@deepseek-ai/dsh-agent-loop-testkit'
import ApprovalService, { setApprovalPolicy } from '@deepseek-ai/dsh-user-approval'
import { registerAutoApproval } from '../src/approval.ts'
import { registerWorkflowTools, type MediaToolHost } from '../src/tools.ts'
import type { TosPutOptions } from '../src/tos-shared.ts'
import { validConfig } from './support/config.ts'

const chat = brandString<ImChatKey>('bot:chat|c')
const createToolName = 'mcp__yootun-agent__yootun_video_task_create'
const getToolName = 'mcp__yootun-agent__yootun_media_task_get'
const publicUrl = 'https://videos.example.test/final.mp4'

/** Scripted LLM adapter that records every generated request. */
class ScriptedAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  script: StreamChunk[][]

  /**
   * Create a scripted stream sequence.
   * @param script - one chunk sequence per model call.
   */
  constructor(script: StreamChunk[][]) {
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
    for (const chunk of chunks) yield chunk
  }
}

/** Structural fake W4 runtime host. */
class GenerationHost {
  readonly stagedIds: string[] = []
  readonly authorizeArgs: unknown[] = []
  readonly putSizes: number[] = []
  readonly mcpCalls: Array<{ name: string; args: unknown }> = []
  readonly sent: Array<{ content: unknown; options: unknown }> = []
  media: ImMediaFileItem = {
    ref: { message: brandString<import('@deepseek-ai/dsh-im').ImMessageKey>('bot:chat|message-1'), chat, seq: 1, index: 1, kind: 'image', src: 'https://media.example.test/a.png', name: 'a.png' },
    mime: 'image/png',
    bytes: 3,
    data: new Uint8Array([1, 2, 3]),
  }
  readonly stagingDir: string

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
function toolCall(callId: string, name: string, args: unknown): StreamChunk[] {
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
 * Build one complete text response.
 * @param text - assistant text.
 * @returns stream chunks.
 */
function textResponse(text: string): StreamChunk[] {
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
function outputOf(result: ToolExecutionResult): unknown {
  const text = result.content.find(block => block.type === 'text')
  assert.ok(text?.type === 'text')
  return JSON.parse(text.text)
}

test('one confirmed generation turn uploads, creates, polls and sends the file', async () => {
  const root = await mkdtemp(join(tmpdir(), 'workflow-generation-'))
  const config = validConfig()
  config.wait = { ...config.wait, pollIntervalSeconds: 1 }
  const prompt = config.versions[0]?.promptTemplate ?? ''
  assert.ok(prompt !== '')
  const host = new GenerationHost(root)
  const ctx = new Context()
  try {
    await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
    await ctx.plugin(ApprovalService)
    registerWorkflowTools(ctx, config, host.host())
    let polls = 0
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
          polls += 1
          return polls < 3 ? 'running' : `succeeded ${publicUrl}`
        },
      }),
    ]
    for (const tool of mcpTools) ctx.tools.register(tool)

    const audit: Array<{ type: string; data: Record<string, unknown> }> = []
    ctx.on('session/event', (_session, event) => {
      if (event.type === 'approval/asked' || event.type === 'approval/decided') {
        audit.push({ type: event.type, data: { ...event.data } })
      }
    })
    let toolOrderStarted = false
    const toolOrder: string[] = []
    ctx.on('tools/result', exec => {
      if (exec.name === 'im_media_stage') return
      if (toolOrderStarted === false) toolOrderStarted = true
      toolOrder.push(exec.name)
    })
    ctx.provide('agentPresets', { presetForSession: () => 'yootun-weixin-video' })
    registerAutoApproval(ctx, config.approval)

    const adapter = new ScriptedAdapter([])
    ctx.llm.registerAdapter(['mock'], adapter)
    const harness = await mountAgentLoopTestHarness(ctx)
    const agent: Agent = await harness.create(brandString<SessionId>('generation'), { provider: 'mock', model: 'mock' })
    setApprovalPolicy(agent.session, 'ask')

    for (const mediaId of ['12.1', '12.2', '12.3', '12.4', '12.5']) {
      const staged = await executeToolFixture(ctx, {
        callId: brandString<ToolCallId>(`stage-${mediaId}`),
        name: 'im_media_stage',
        arguments: { id: mediaId },
        signal: new AbortController().signal,
        agent,
      })
      const output = outputOf(staged)
      assert.ok(typeof output === 'object' && output !== null && 'ok' in output && output.ok === true)
      assert.ok('stagedId' in output && typeof output.stagedId === 'string')
      host.stagedIds.push(output.stagedId)
    }

    type CreateContent = { type: 'image_url'; image_url: { url: string }; role: 'reference_image' } | { type: 'text'; text: string }
    const createContent: CreateContent[] = [
      ...host.stagedIds.map(url => ({ type: 'image_url' as const, image_url: { url }, role: 'reference_image' as const })),
      { type: 'text' as const, text: prompt },
    ]
    const createArgs = {
      model: 'video-model',
      content: createContent,
      duration: 15,
      resolution: '720p',
      generate_audio: true,
      ratio: '9:16',
      watermark: false,
      confirm: true,
      idempotencyKey: crypto.randomUUID(),
    }
    adapter.script = [
      toolCall('upload', 'im_media_upload', { stagedIds: host.stagedIds }),
      toolCall('prompt', 'im_video_prompt', {}),
      toolCall('create', createToolName, createArgs),
      toolCall('wait-1', 'im_wait', { seconds: 1 }),
      toolCall('get-1', getToolName, { id: 'task-1' }),
      toolCall('wait-2', 'im_wait', { seconds: 1 }),
      toolCall('get-2', getToolName, { id: 'task-1' }),
      toolCall('wait-3', 'im_wait', { seconds: 1 }),
      toolCall('get-3', getToolName, { id: 'task-1' }),
      toolCall('send', 'im_send_video_from_url', { url: publicUrl, name: '汽车广告.mp4' }),
      textResponse(`视频已生成：${publicUrl}`),
    ]

    ctx.on('tools/pre-execute', async (exec, next) => {
      if (exec.name === createToolName) return { kind: 'ask', reason: 'video generation requires approval' } satisfies PreToolDecision
      return next()
    })
    const idle = new Promise<void>(resolve => {
      ctx.on('agent/status', event => {
        if (event.agent === agent && event.status === 'idle') resolve()
      })
    })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: '确认生成' }], source: { kind: 'user' } }))
    await idle

    assert.deepEqual(toolOrder, [
      'im_media_upload',
      'im_video_prompt',
      createToolName,
      'im_wait',
      getToolName,
      'im_wait',
      getToolName,
      'im_wait',
      getToolName,
      'im_send_video_from_url',
    ])
    const createCall = host.mcpCalls.find(call => call.name === createToolName)
    assert.ok(createCall !== undefined)
    const args = createCall.args as typeof createArgs
    let promptText: string | undefined
    for (const item of args.content) {
      if (item.type === 'text') {
        promptText = item.text
        break
      }
    }
    assert.equal(promptText, prompt)
    assert.equal(args.content.filter(item => item.type === 'image_url').length, 5)
    assert.deepEqual(args.duration, 15)
    assert.equal(args.resolution, '720p')
    assert.equal(args.generate_audio, true)
    assert.equal(args.ratio, '9:16')
    assert.equal(args.watermark, false)
    assert.match(args.idempotencyKey, /^[0-9a-f-]{36}$/u)
    assert.equal(polls, 3)
    assert.deepEqual(audit.map(event => event.type), ['approval/asked', 'approval/decided'])
    assert.equal(audit.at(-1)?.data.outcome, 'allowed-once')
    assert.equal(host.sent.length, 1)
    assert.equal(adapter.script.length, 0, 'scripted model must be exhausted')
    assert.equal(adapter.requests.length, 11)
    const finalAssistant = agent.session.snapshotEvents().findLast(event => event.type === 'assistant/message')
    assert.ok(finalAssistant?.type === 'assistant/message')
    const finalTextBlock = finalAssistant.data.message.content.find(block => block.type === 'text')
    assert.ok(finalTextBlock?.type === 'text')
    assert.equal(finalTextBlock.text, `视频已生成：${publicUrl}`)
  } finally {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})
