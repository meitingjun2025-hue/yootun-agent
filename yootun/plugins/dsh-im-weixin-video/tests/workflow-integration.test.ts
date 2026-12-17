/**
 * 工具链集成：真实 tools registry 顺序驱动暂存/上传/发送，并验证专用 preset
 * 自动批准只收窄命中路径。外部 IM、Workbench、MCP 与下载传输均为结构化假件。
 * 运行：`pnpm --filter @yootun/dsh-im-weixin-video test`。
 */
import { SAMPLE_IMAGE } from './support/reference-image.ts'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { ImChatKey, ImMediaFileItem, ImSendResult } from '@deepseek-ai/dsh-im'
import { createUserMessage, type ToolCallId } from '@deepseek-ai/dsh-llm'
import { createLiveSession } from '@deepseek-ai/dsh-agent-loop-testkit'
import SessionStore from '@deepseek-ai/dsh-session-store'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import type { ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import * as NativeToolRegistry from '../../../../packages/core/tool-registry-native/src/index.ts'
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import { FsTargetKey, FsVersion } from '@deepseek-ai/dsh-fs'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { registerAutoApproval } from '../src/approval.ts'
import { validPolicyConfig, validConfig } from './support/config.ts'
import { registerWorkflowTools, SessionAngleMaps, SessionWorkflowSelections, type MediaToolHost } from '../src/tools.ts'
import type { TosPutOptions } from '../src/tos-shared.ts'

/** 路由器写入的微信会话键与主绑定聊天键。 */
const WEIXIN_SESSION_KEY = 'conversation:weixin:@im.bot|chat-1'
const WEIXIN_CHAT = brandString<ImChatKey>('weixin:@im.bot|chat-1')
const createToolName = 'mcp__yootun-agent__yootun_video_task_create'
const getToolName = 'mcp__yootun-agent__yootun_media_task_get'

/** One recorded Workbench authorize call. */
interface AuthorizeCall {
  name: string
  args: Record<string, unknown>
}

/** Recorded MCP call. */
interface McpCall {
  name: string
  args: unknown
}

/** Programmable W4 integration host. */
class IntegrationHost {
  readonly stagingDir: string
  sessionKey = WEIXIN_SESSION_KEY
  chatKey = WEIXIN_CHAT
  readonly authorizeCalls: AuthorizeCall[] = []
  readonly putCalls: Array<{ url: string; size: number }> = []
  readonly mcpCalls: McpCall[] = []
  readonly sent: Array<{ content: unknown; options: unknown }> = []
  readonly noticeBalance = new Map<string, number>()
  createResult: JsonValue = {
    content: [{ type: 'text', text: 'task-1' }],
    structuredContent: { id: 'task-1', robotQuota: { total: 60, used: 1, balance: 59 } },
  }
  /** 设定后，假的创建工具抛出它，模拟服务端拒绝。 */
  createError: Error | undefined
  readonly warns: string[] = []
  mediaOutcome: ImMediaFileItem | { error: unknown } = image()
  uploadFetch: typeof fetch = async (): Promise<Response> => new Response(null, { status: 201 })
  sendResult: ImSendResult = { status: 'confirmed' }
  send = {
    maxBytes: 10 * 1024 * 1024,
    timeoutMs: 1000,
    fetch: async (): Promise<Response> => new Response(new Uint8Array(8), { headers: { 'content-type': 'video/mp4' } }),
  }

  constructor(stagingDir: string) {
    this.stagingDir = stagingDir
  }

  /**
   * Build the host passed into the workflow tools.
   * @param tools - the real ToolRuntime batch face used by the wrapper.
   * @returns the structural fake host.
   */
  host(tools: NonNullable<MediaToolHost['tools']>): MediaToolHost {
    const host = this
    const upload: TosPutOptions = {
      retryDelayMs: 0,
      fetch: async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const body = init?.body
        assert.ok(body instanceof Blob)
        host.putCalls.push({ url: String(url), size: body.size })
        return host.uploadFetch(url, init)
      },
    }
    return {
      im: {
        send: async (_chat, content, options) => {
          host.sent.push({ content, options })
          return host.sendResult
        },
        sessions: { of: () => sessionRecord(host.sessionKey, host.chatKey) },
        media: {
          readFile: async () => {
            if ('error' in host.mediaOutcome) throw host.mediaOutcome.error
            return host.mediaOutcome
          },
        },
      },
      workbench: {
        callTool: async (_caller, _domain, name, args) => {
          host.authorizeCalls.push({ name, args: args as Record<string, unknown> })
          return {
            structuredContent: {
              method: 'PUT',
              url: 'https://tos.example.test/presigned-put?signature=secret',
              headers: { 'content-type': String(host.authorizeCalls.at(-1)?.args.contentType ?? 'image/png') },
              publicUrl: `https://public.example.test/image-${String(host.authorizeCalls.length)}.png`,
              expiresAt: new Date(Date.now() + 60_000).toISOString(),
              maxBytes: 1024 * 1024,
            },
            content: [],
          }
        },
      },
      upload,
      fs: {
        resolve: async path => ({ targetKey: FsTargetKey(path), displayPath: `/workspace${path.startsWith('/') ? '' : '/'}${path}` }),
        writeBytes: async (_target, data) => {
          if (data.byteLength > 25 * 1024 * 1024) throw new Error('weixin media is over the upload cap')
          return { operation: 'create', version: FsVersion('v1') }
        },
        fileUrl: target => `file://workspace${target.displayPath}`,
      },
      workspaceDirectory: async () => '/workspace/session-1',
      angles: new SessionAngleMaps(),
      selections: new SessionWorkflowSelections(),
      noticeBalance: host.noticeBalance,
      staging: { dir: host.stagingDir, maxBytes: 10 * 1024 * 1024, ttlMs: 1000, logger: { warn: (message: string) => { host.warns.push(message) } } },
      wait: { minSeconds: 1, maxSeconds: 30 },
      send: host.send,
      tools,
    }
  }
}

/**
 * Build one admitted source image.
 * @returns an IM media admission item.
 */
function image(): ImMediaFileItem {
  return {
    ref: { message: brandString<import('@deepseek-ai/dsh-im').ImMessageKey>('weixin:@im.bot|message-1'), chat: WEIXIN_CHAT, seq: 1, index: 1, kind: 'image', src: 'https://media.example.test/a.png', name: 'a.png' },
    mime: 'image/png',
    bytes: SAMPLE_IMAGE.byteLength,
    data: SAMPLE_IMAGE,
  }
}

/**
 * Build a fake hosted-session record.
 * @returns a record with one home binding.
 */
function sessionRecord(key = WEIXIN_SESSION_KEY, chatKey = WEIXIN_CHAT): import('@deepseek-ai/dsh-im').ImSessionRecord {
  return {
    sessionId: brandString<SessionId>('session-1'),
    key,
    owner: 'test',
    composition: { agentPreset: 'yootun-weixin-video', provider: 'mock', model: 'mock', cwd: '/workspace/session-1' },
    bindings: [{ chat: chatKey, writable: true, home: true }],
    generation: 1,
    createdAt: 1,
    lastActiveAt: 1,
  }
}

/**
 * Parse the first text block of a tool fixture result.
 * @param result - fixture execution result.
 * @returns parsed canonical JSON value.
 */
function outputOf(result: ToolExecutionResult): unknown {
  const text = result.content.find(block => block.type === 'text')
  assert.ok(text?.type === 'text', '工具结果必须包含 text block')
  return JSON.parse(text.text)
}

/**
 * Assert a tool fixture returned a stable failure.
 * @param result - fixture execution result.
 * @param code - expected code.
 * @returns nothing.
 */
function assertFailure(result: ToolExecutionResult, code: string): void {
  const output = outputOf(result)
  assert.deepEqual(output, {
    ok: false,
    error: {
      code,
      message: code === 'media_expired' ? 'Media has expired.' : code === 'video_too_large' ? 'The video exceeds the configured size limit.' : 'Download failed.',
    },
  })
}

/**
 * Mount real tools and register the six workflow tools plus fake MCP tools.
 * @param host - structural fake dependencies.
 * @returns context and the fake MCP create/get calls.
 */
async function mountedTools(host: IntegrationHost): Promise<{ ctx: Context; mcpCalls: McpCall[] }> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  registerWorkflowTools(ctx, validConfig(), host.host(ctx.tools))
  const definitions: ToolDefinition[] = [
    defineTool({
      name: createToolName,
      description: 'Create a fake video task.',
      parameters: {},
      output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      execute: async args => {
        host.mcpCalls.push({ name: createToolName, args })
        if (host.createError !== undefined) throw host.createError
        return host.createResult
      },
    }),
    defineTool({
      name: getToolName,
      description: 'Read a fake video task.',
      parameters: {},
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      execute: async args => {
        host.mcpCalls.push({ name: getToolName, args })
        return 'running'
      },
    }),
  ]
  for (const definition of definitions) ctx.tools.register(definition)
  return { ctx, mcpCalls: host.mcpCalls }
}

/**
 * Execute one registered model tool through the real pipeline fixture.
 * @param ctx - context owning tools.
 * @param agent - minimal execution agent.
 * @param name - tool name.
 * @param args - model arguments.
 * @returns fixture result.
 */
async function runTool(ctx: Context, agent: Agent, name: string, args: unknown): Promise<ToolExecutionResult> {
  return executeToolFixture(ctx, {
    callId: brandString<ToolCallId>(`${name}-${Math.random()}`),
    name,
    arguments: args,
    signal: new AbortController().signal,
    agent,
  })
}

let liveSessionSeq = 0
/** 一次集成用例的受管 Session：独立 id，经 sessionData + store 建立（上游 0.3.0 的构造路径）。 */
async function liveSession(ctx: Context): Promise<Session> {
  liveSessionSeq += 1
  return createLiveSession(ctx, { id: brandString<SessionId>(`integration-${String(liveSessionSeq)}`) })
}

test('five staged images upload as one complete batch without creating a video task', async () => {
  const root = await mkdtemp(join(tmpdir(), 'workflow-integration-'))
  const host = new IntegrationHost(root)
  const { ctx } = await mountedTools(host)
  const agent = { id: brandString<SessionId>('workflow'), session: await liveSession(ctx) } as Agent
  try {
    const stagedIds: string[] = []
    for (const mediaId of ['12.1', '12.2', '12.3', '12.4', '12.5']) {
      const result = await runTool(ctx, agent, 'im_media_stage', { id: mediaId })
      const output = outputOf(result)
      assert.ok(typeof output === 'object' && output !== null && 'ok' in output && output.ok === true)
      assert.ok('stagedId' in output && typeof output.stagedId === 'string')
      stagedIds.push(output.stagedId)
    }
    const upload = await runTool(ctx, agent, 'im_media_upload', { stagedIds })
    const output = outputOf(upload)
    assert.ok(typeof output === 'object' && output !== null && 'ok' in output && output.ok === true)
    assert.ok('items' in output && Array.isArray(output.items))
    assert.equal(output.items.length, 5)
    for (const item of output.items) {
      assert.ok(typeof item === 'object' && item !== null && 'url' in item)
      assert.ok(!JSON.stringify(output).includes('presigned-put'))
      assert.ok(!JSON.stringify(output).includes('secret'))
    }
    assert.equal(host.authorizeCalls.length, 5)
    assert.equal(host.putCalls.length, 5)
    assert.equal(host.mcpCalls.length, 0)
    assert.equal(host.sent.length, 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('video task creation resolves the WeChat bot and passes the MCP result through', async () => {
  const root = await mkdtemp(join(tmpdir(), 'workflow-integration-create-'))
  const host = new IntegrationHost(root)
  const { ctx } = await mountedTools(host)
  const agent = { id: brandString<SessionId>('create'), session: await liveSession(ctx) } as Agent
  const args = {
    request: { model: 'video-model', content: [] },
    confirm: true,
    idempotencyKey: crypto.randomUUID(),
  }
  try {
    const result = await runTool(ctx, agent, 'im_video_task_create', args)
    assert.equal(result.isError, false, JSON.stringify(result.error))
    assert.deepEqual(result.value, {
      content: [{ type: 'text', text: 'task-1' }],
      structuredContent: { id: 'task-1', robotQuota: { total: 60, used: 1, balance: 59 } },
    })
    assert.deepEqual(result.content, [{ type: 'text', text: 'task-1' }])
    assert.deepEqual(host.mcpCalls, [{
      name: createToolName,
      args: { ...args, robotId: '@im.bot' },
    }])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('video task creation fails stably when the hosted session is not a WeChat bot', async () => {
  const root = await mkdtemp(join(tmpdir(), 'workflow-integration-bot-'))
  const host = new IntegrationHost(root)
  host.sessionKey = 'conversation:lark:cli_x|oc_1'
  host.chatKey = brandString<ImChatKey>('lark:cli_x|oc_1')
  const { ctx } = await mountedTools(host)
  const agent = { id: brandString<SessionId>('unresolved'), session: await liveSession(ctx) } as Agent
  try {
    const result = await runTool(ctx, agent, 'im_video_task_create', {
      request: { model: 'video-model', content: [] },
      confirm: true,
      idempotencyKey: crypto.randomUUID(),
    })
    assert.equal(result.isError, false)
    assert.deepEqual(outputOf(result), {
      ok: false,
      error: { code: 'im_bot_unresolved', message: '没有识别到当前微信机器人，暂时无法提交，请联系业务员。' },
    })
    assert.deepEqual(host.mcpCalls, [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a refused video task creation answers with one Chinese sentence and keeps the error code in the log only', async () => {
  const root = await mkdtemp(join(tmpdir(), 'workflow-integration-refused-'))
  const host = new IntegrationHost(root)
  const cases: Array<{ error: string; reply: string }> = [
    {
      error: 'MEDIA_ROBOT_QUOTA_EXHAUSTED — This bot has used all video generation requests; contact an administrator.',
      reply: '您的生成次数已用完，请联系业务员增加额度。',
    },
    {
      error: 'Something unexpected happened.',
      reply: '视频任务提交失败，请稍后重试；仍不行请联系业务员。',
    },
  ]
  try {
    const { ctx } = await mountedTools(host)
    const agent = { id: brandString<SessionId>('refused'), session: await liveSession(ctx) } as Agent
    for (const item of cases) {
      host.createError = new Error(item.error)
      const result = await runTool(ctx, agent, 'im_video_task_create', {
        request: { model: 'video-model', content: [] },
        confirm: true,
        idempotencyKey: crypto.randomUUID(),
      })
      assert.equal(result.isError, false, 'a refused creation is a stable output, not a thrown tool error')
      assert.deepEqual(outputOf(result), { ok: false, error: { code: 'task_create_failed', message: item.reply } })
      assert.equal(JSON.stringify(result.content).includes('MEDIA_'), false, 'the error code never reaches the model-visible text')
    }
    assert.equal(host.warns.length, cases.length, 'every refusal is logged')
    assert.equal(host.warns[0]?.includes('MEDIA_ROBOT_QUOTA_EXHAUSTED'), true, 'the log keeps the error code and the raw message')
    assert.equal(host.noticeBalance.size, 0, 'a refused creation records no remaining quota')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the generating notice carries the remaining quota reported by task creation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'workflow-integration-quota-'))
  const host = new IntegrationHost(root)
  const { ctx } = await mountedTools(host)
  const agent = { id: brandString<SessionId>('quota'), session: await liveSession(ctx) } as Agent
  try {
    const created = await runTool(ctx, agent, 'im_video_task_create', {
      request: { model: 'video-model', content: [] },
      confirm: true,
      idempotencyKey: crypto.randomUUID(),
    })
    assert.equal(created.isError, false, JSON.stringify(created.error))
    assert.deepEqual([...host.noticeBalance.values()], [59])
    const notice = await runTool(ctx, agent, 'im_generating_notice', {})
    assert.equal(notice.isError, false, JSON.stringify(notice.error))
    assert.deepEqual(outputOf(notice), { ok: true, sent: true })
    assert.equal(host.sent.length, 1)
    assert.equal(JSON.stringify(host.sent[0]?.content).includes('您还可以生成 59 次。'), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a creation result without a quota snapshot leaves the notice without a remaining count', async () => {
  const root = await mkdtemp(join(tmpdir(), 'workflow-integration-noquota-'))
  const host = new IntegrationHost(root)
  host.createResult = { content: [{ type: 'text', text: 'task-1' }], structuredContent: { id: 'task-1' } }
  const { ctx } = await mountedTools(host)
  const agent = { id: brandString<SessionId>('noquota'), session: await liveSession(ctx) } as Agent
  try {
    const created = await runTool(ctx, agent, 'im_video_task_create', {
      request: { model: 'video-model', content: [] },
      confirm: true,
      idempotencyKey: crypto.randomUUID(),
    })
    assert.equal(created.isError, false, JSON.stringify(created.error))
    assert.equal(host.noticeBalance.size, 0)
    const notice = await runTool(ctx, agent, 'im_generating_notice', {})
    assert.equal(notice.isError, false, JSON.stringify(notice.error))
    const text = JSON.stringify(host.sent[0]?.content)
    assert.equal(text.includes('您的作品正在生成'), true)
    assert.equal(text.includes('剩余'), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a disabled media admission maps to media_expired without upload', async () => {
  const root = await mkdtemp(join(tmpdir(), 'workflow-integration-expired-'))
  const host = new IntegrationHost(root)
  const admitted = image()
  host.mediaOutcome = { ...admitted, skipped: 'disabled' }
  const { ctx } = await mountedTools(host)
  const agent = { id: brandString<SessionId>('workflow'), session: await liveSession(ctx) } as Agent
  try {
    const result = await runTool(ctx, agent, 'im_media_stage', { id: '12.1' })
    const output = outputOf(result)
    assert.ok(typeof output === 'object' && output !== null && 'ok' in output && output.ok === false)
    assert.ok('error' in output && typeof output.error === 'object' && output.error !== null && 'code' in output.error)
    assert.equal(output.error.code, 'media_expired')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('video size and successful downloads map before or through file send', async () => {
  const root = await mkdtemp(join(tmpdir(), 'workflow-integration-send-'))
  const oversized = new IntegrationHost(root)
  const confirmed = new IntegrationHost(root)
  oversized.send = {
    ...oversized.send,
    fetch: async (): Promise<Response> => new Response(new Uint8Array(15 * 1024 * 1024), { headers: { 'content-type': 'video/mp4' } }),
  }
  const { ctx: oversizedContext } = await mountedTools(oversized)
  const { ctx: confirmedContext } = await mountedTools(confirmed)
  const oversizedAgent = { id: brandString<SessionId>('oversized'), session: await createLiveSession(oversizedContext, { id: brandString<SessionId>('oversized') }) } as Agent
  const confirmedAgent = { id: brandString<SessionId>('confirmed'), session: await createLiveSession(confirmedContext, { id: brandString<SessionId>('confirmed') }) } as Agent
  try {
    const oversize = await runTool(oversizedContext, oversizedAgent, 'im_send_video_from_url', {
      url: 'https://videos.example.test/too-large',
    })
    assertFailure(oversize, 'video_too_large')
    assert.equal(oversized.sent.length, 0)

    const success = await runTool(confirmedContext, confirmedAgent, 'im_send_video_from_url', {
      url: 'https://videos.example.test/video',
      name: '../../etc/passwd',
    })
    assert.deepEqual(outputOf(success), { ok: true, status: 'confirmed' })
    assert.equal(confirmed.sent.length, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('real approval service audits one-shot approval only for the exact preset and tool', async () => {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(ApprovalService)
  const audit: Array<{ type: string; data: Record<string, unknown> }> = []
  ctx.on('session/event', (_session, event) => {
    if (event.type === 'approval/asked' || event.type === 'approval/decided') {
      audit.push({ type: event.type, data: { ...event.data } })
    }
  })
  const session = await createLiveSession(ctx, { id: brandString<SessionId>('session-1') })
  session.append('turn/start', { turn: 1 })
  session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'seed' }] }), { surfaceOp: 'append' })
  const agent = { session } as Agent
  let selectedPreset = 'yootun-weixin-video'
  ctx.provide('agentPresets', { presetForSession: (candidate: { id: string }) => candidate.id === 'session-1' ? selectedPreset : null })
  registerAutoApproval(ctx, validPolicyConfig())
  let fallbackCalls = 0
  ctx.on('approval/request', async () => {
    fallbackCalls += 1
    return 'rejected'
  })
  const outcome = await ctx.approval.request({
    agent,
    toolName: createToolName,
    callId: brandString<ToolCallId>('create-1'),
  })
  assert.equal(outcome, 'allowed-once')
  assert.deepEqual(audit.map(event => event.type), ['approval/asked', 'approval/decided'])
  assert.equal(audit.at(-1)?.data.outcome, 'allowed-once')

  const wrapperTool = await ctx.approval.request({ agent, toolName: 'im_video_task_create' })
  assert.equal(wrapperTool, 'rejected')
  assert.equal(fallbackCalls, 1)

  const otherTool = await ctx.approval.request({ agent, toolName: getToolName })
  assert.equal(otherTool, 'rejected')
  assert.equal(fallbackCalls, 2)

  selectedPreset = 'standard'
  const otherPreset = await ctx.approval.request({ agent, toolName: createToolName })
  assert.equal(otherPreset, 'rejected')
  assert.equal(fallbackCalls, 3)
})
