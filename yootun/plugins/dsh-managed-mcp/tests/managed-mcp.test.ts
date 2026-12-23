/**
 * Agent 面 managed MCP 生命周期与 guard 测试（node --test，真实 Cordis 组合 +
 * 假 MCP server）：未激活零连接、激活后仅 Agent 面注册、key 更新/移除、
 * guard 读/写/未分类 ask、Workbench/Catalog 拒绝、卸载清理、状态路由随
 * webServer 的可用性注册；图片创建的数量化审批与非法张数拒绝另经真实
 * `ctx.tools.execute` + 脚本化人工审批替身 + 回环假 MCP server 覆盖（审批
 * 应答由测试脚本决定，不是真实用户或模型；假 server 的 zod 只模拟「原参数
 * 到达」层，不承诺与 tools.dofe.ai 的 FastMCP schema 完整一致）。受理 id
 * 状态按 fixture 实例隔离（同进程多实例互不污染），同批受理与查询投影共用
 * 同一受理时刻（created_at 不变）。
 * 运行：`pnpm --filter @yootun/dsh-managed-mcp test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import type { PreToolDecision, ToolExecution, ToolExecutionResult, ToolExecutionToken } from '@deepseek-ai/dsh-tools'
import { credentialRef, type CredentialRef } from '@deepseek-ai/dsh-credentials'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SettingsNamespace } from '@deepseek-ai/dsh-settings'
import { McpClientHost } from '@deepseek-ai/dsh-mcp-client'
import { VALIDATION_VERSION } from '@yootun/dsh-client-ui-access/src/access-constants.ts'
import * as ManagedMcp from '../src/index.ts'
import { createAgentStatusRouteHandler, permitted } from '../src/status-route.ts'
import { classifyAgentTool, AGENT_TOOL_NAMES } from '../src/guard.ts'
import { ACCESS_CREDENTIAL_REF, STATUS_PATH } from '../src/constants.ts'
import { startAgentFixture, type AgentFixture } from './fixture-agent-server.ts'

const ACTIVATED_SNAPSHOT = { setupComplete: true, validationVersion: Number(VALIDATION_VERSION) }

/** 审批问题到达测试替身的结构面：`serviceAsk` 只透传这些字段给 `approval.request`。 */
interface ApprovalAskPayload {
  readonly toolName: string
  readonly callId?: string
  readonly reason?: string
  readonly displayReason?: { readonly en: string; readonly [locale: string]: string }
}

/** 审批应答词汇（与官方 ApprovalOutcome 值集一致）。 */
type ApprovalAnswer = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'

/** 审批替身配置：按到达序号决定应答（脚本化人工环节，审批管线本身走真实代码）。 */
interface ApprovalOptions {
  decide: (ask: ApprovalAskPayload, index: number) => ApprovalAnswer
}

/** 已激活组合的默认测试环境变量快照。 */
interface BootOptions {
  /** `yootun-access` namespace 的 settings 值；缺省为已激活快照。 */
  access?: Record<string, unknown> | undefined
  /** MODELS_API_KEY 解析值；undefined 表示无凭证。 */
  keyValue?: string | undefined
  /** 是否提供 settings / credentials 服务（模拟未装服务的宿主）。 */
  omitServices?: boolean | undefined
  /** 外部 fixture（含已关闭的不可达端口）；提供时不改写环境变量。 */
  fixture?: AgentFixture | undefined
  /** fixture 受理快照的 created_at（本实例受理时刻，须与该批查询投影一致）；缺省为固定合成时刻。 */
  acceptedCreatedAt?: string | undefined
  /** 是否先在根作用域注册一个外部 `mcpClientHost`（模拟桌面 profile 的官方 mcp-manager）。 */
  foreignHost?: boolean | undefined
  /** 插件加载前已在根作用域就绪的 webServer；缺省不提供。 */
  webServer?: FakeWebServer | undefined
  /** 提供 approval 服务替身（脚本化人工应答）；缺省不提供（ask 按管线降级为拒绝）。 */
  approval?: ApprovalOptions | undefined
}

interface Booted {
  ctx: Context
  fixture: AgentFixture
  pluginFiber: Awaited<ReturnType<Context['plugin']>>
  /** 到达审批替身的全部问题，按到达顺序。 */
  approvalAsked: ApprovalAskPayload[]
  registeredNames(): string[]
  setAccess(value: Record<string, unknown>): void
  setKey(value: string | undefined): void
  emitCredentialUpdate(): void
  emitSettingsUpdate(): void
  restoreEnv(): void
}

/** Poll a predicate until it holds or the budget runs out. */
async function waitFor(check: () => boolean, what: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`condition not reached: ${what}`)
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

/**
 * Boot a real composition: fake settings/credentials services, official
 * SystemPrompt + ToolRuntime + NativeToolRegistry, and the managed-mcp
 * plugin pointing at the fixture via YOOTUN_AGENT_MCP_URL.
 */
async function boot(options: BootOptions = {}): Promise<Booted> {
  const fixture = options.fixture ?? await startAgentFixture({
    ...(options.acceptedCreatedAt !== undefined ? { acceptedCreatedAt: options.acceptedCreatedAt } : {}),
  })
  const previousUrl = process.env.YOOTUN_AGENT_MCP_URL
  if (options.fixture === undefined) process.env.YOOTUN_AGENT_MCP_URL = fixture.url
  const ctx = new Context()
  let accessValue: Record<string, unknown> = options.access ?? ACTIVATED_SNAPSHOT
  let keyValue: string | undefined = options.keyValue ?? 'test-model-key'
  if (options.omitServices !== true) {
    ctx.reflect.provide('settings', {
      describe: () => [{ ns: ManagedMcp.ACCESS_NAMESPACE, value: accessValue }],
    })
    ctx.reflect.provide('credentials', {
      resolve: async () => keyValue === undefined ? undefined : { source: 'test' as const, value: keyValue },
    })
  }
  if (options.webServer !== undefined) ctx.reflect.provide('webServer', options.webServer)
  const approvalAsked: ApprovalAskPayload[] = []
  if (options.approval !== undefined) {
    const decide = options.approval.decide
    // 'approval' 不在本组合的类型增强里（本包不依赖 user-approval），走 cordis
    // 非泛型 provide；管线 serviceAsk 经 ctx.get('approval') 读取该替身。
    ctx.reflect.provide('approval', {
      request: async (ask: ApprovalAskPayload) => {
        approvalAsked.push(ask)
        return decide(ask, approvalAsked.length - 1)
      },
    })
  }
  try {
    // 上游 0.3.0 起 SessionProjectionRegistry 硬依赖 ctx.sessionData（State Map 由
    // sessionData 持有）：先挂持久化 Session 数据服务，否则投影注册表构造失败并
    // 让后续每个服务连锁失败。
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolRegistry)
    if (options.foreignHost === true) new McpClientHost(ctx)
    const pluginFiber = await ctx.plugin(ManagedMcp)
    const registeredNames = (): string[] =>
      ctx.tools.getAll().map(definition => definition.name)
    return {
      ctx,
      fixture,
      pluginFiber,
      approvalAsked,
      registeredNames,
      setAccess(value) { accessValue = value },
      setKey(value) { keyValue = value },
      emitCredentialUpdate() { ctx.emit('credentials/reference-updated', credentialRef(ACCESS_CREDENTIAL_REF) as CredentialRef) },
      emitSettingsUpdate() { ctx.emit('settings/document-updated', brandString<SettingsNamespace>(ManagedMcp.ACCESS_NAMESPACE), 1) },
      restoreEnv() { process.env.YOOTUN_AGENT_MCP_URL = previousUrl },
    }
  } catch (error: unknown) {
    process.env.YOOTUN_AGENT_MCP_URL = previousUrl
    await fixture.close()
    await ctx.fiber.dispose()
    throw error
  }
}

async function shutdown(booted: Booted): Promise<void> {
  booted.restoreEnv()
  await booted.ctx.fiber.dispose()
  await booted.fixture.close().catch(() => undefined)
}

/** 自愈 / 快照用例的组合环境：真实服务 + 直接构造的监督器（注入测试缝）。 */
interface SupervisorBooted {
  ctx: Context
  fixture: AgentFixture
  supervisor: ManagedMcp.AgentSupervisor
  registeredNames(): string[]
  setKey(value: string | undefined): void
  emitCredentialUpdate(): void
  restoreEnv(): void
}

interface SupervisorBootOptions {
  /** 预建 fixture（可先 setMode 控制请求行为）；缺省新建 healthy fixture。 */
  fixture?: AgentFixture | undefined
  /** `yootun-access` namespace 的 settings 值；缺省为已激活快照。 */
  access?: Record<string, unknown> | undefined
  /** MODELS_API_KEY 解析值。 */
  keyValue?: string | undefined
  /** 自愈退避基值毫秒。 */
  rebuildBackoffMs: number
  /** 退避抖动随机源注入（定值 → 延迟无抖动）。 */
  random?: (() => number) | undefined
  /** 退避定时调度注入（受控时钟：记录申请的延迟，由用例显式触发）。 */
  delay?: ManagedMcp.DelayScheduler | undefined
  /** 官方重连策略覆盖（测试缝：小预算加速 `failed`）。 */
  reconnect?: ManagedMcp.SupervisorOptions['reconnect']
}

/**
 * Boot the services the supervisor's child needs, then create the supervisor
 * directly with the injected seams so tests hold its snapshot handle.
 */
async function bootSupervisor(options: SupervisorBootOptions): Promise<SupervisorBooted> {
  const fixture = options.fixture ?? await startAgentFixture()
  const previousUrl = process.env.YOOTUN_AGENT_MCP_URL
  process.env.YOOTUN_AGENT_MCP_URL = fixture.url
  const ctx = new Context()
  let accessValue: Record<string, unknown> = options.access ?? ACTIVATED_SNAPSHOT
  let keyValue: string | undefined = options.keyValue ?? 'test-model-key'
  ctx.reflect.provide('settings', {
    describe: () => [{ ns: ManagedMcp.ACCESS_NAMESPACE, value: accessValue }],
  })
  ctx.reflect.provide('credentials', {
    resolve: async () => keyValue === undefined ? undefined : { source: 'test' as const, value: keyValue },
  })
  try {
    // 同 boot：投影注册表硬依赖 ctx.sessionData，先挂持久化 Session 数据服务。
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolRegistry)
    const supervisor = ManagedMcp.createSupervisor(ctx, {
      rebuildBackoffMs: options.rebuildBackoffMs,
      ...(options.random !== undefined ? { random: options.random } : {}),
      ...(options.delay !== undefined ? { delay: options.delay } : {}),
      ...(options.reconnect !== undefined ? { reconnect: options.reconnect } : {}),
    })
    supervisor.reevaluate('test boot')
    const registeredNames = (): string[] =>
      ctx.tools.getAll().map(definition => definition.name)
    return {
      ctx,
      fixture,
      supervisor,
      registeredNames,
      setKey(value) { keyValue = value },
      emitCredentialUpdate() { ctx.emit('credentials/reference-updated', credentialRef(ACCESS_CREDENTIAL_REF) as CredentialRef) },
      restoreEnv() { process.env.YOOTUN_AGENT_MCP_URL = previousUrl },
    }
  } catch (error: unknown) {
    process.env.YOOTUN_AGENT_MCP_URL = previousUrl
    await fixture.close()
    await ctx.fiber.dispose()
    throw error
  }
}

async function shutdownSupervisor(booted: SupervisorBooted): Promise<void> {
  booted.restoreEnv()
  await booted.supervisor.dispose()
  await booted.ctx.fiber.dispose()
  await booted.fixture.close().catch(() => undefined)
}

/** 断言批次里恰有第一个已结算结果并返回它。 */
function firstResult(batch: { readonly results: readonly { readonly result: ToolExecutionResult }[] }): ToolExecutionResult {
  const outcome = batch.results[0]?.result
  assert.ok(outcome !== undefined, 'expected one settled result')
  return outcome
}

/** 断言结果是成功并返回其首个文本块（MCP 工具的 JSON 载荷载体）。 */
function successText(result: ToolExecutionResult): string {
  assert.equal(result.isError, false, 'expected a successful result')
  const first = result.content[0]
  assert.ok(first !== undefined && first.type === 'text', 'expected a text content block')
  return first.text
}

/** 断言结果是失败并返回其错误文本与结构化错误码。 */
function failureOf(result: ToolExecutionResult): { text: string; code: string | undefined } {
  assert.equal(result.isError, true, 'expected a failed result')
  const first = result.content[0]
  assert.ok(first !== undefined && first.type === 'text', 'expected a text content block')
  return { text: first.text, code: result.error?.info === undefined ? undefined : String(result.error.info.code) }
}

/**
 * 审批管线路由用的最小 agent 结构面：`serviceAsk` 只把 agent 原样透传给
 * `approval.request`，不读其余运行时成员，故只给 `id` 与 `session.id`。
 */
function approvalAgent(): Agent {
  const id = brandString<SessionId>('approval-agent')
  return { id, session: { id } } as Agent
}

/** 正式契约的 Agent 面图片创建工具名（guard 分类表内的名称，测试直书以断言真实形态）。 */
const IMAGE_CREATE = 'yootun_image_task_create'

/**
 * 图片创建的合法入参夹具（两面同构；测试只走假通道，不携带任何真实凭证）。
 * 每个用户意图必须传独立的合成幂等键：改数量、重新发起都是新意图；键不派生
 * 自提示词、图片或账号。
 */
function imageCreateArgs(intentKey: string, count?: number): Record<string, unknown> {
  const base: Record<string, unknown> = {
    request: {
      channel: 'ark',
      model: 'doubao-seedream-5-5-261028',
      prompt: '高山湖泊与白帆，复古旅行海报',
      size: '1K',
      output_format: 'png',
      background: 'auto',
      optimize_prompt_options: { mode: 'standard' },
      watermark: false,
    },
    confirm: true,
    idempotencyKey: intentKey,
  }
  return count === undefined ? base : { ...base, count }
}

/**
 * 无密钥合成批次投影（正式契约 §2.3 批次读取规则的键集与优先级；域名
 * example.invalid 仅作结构示例，不得联网）。投影由受理 id 构造——查询必须
 * 使用受理返回的 id，测试不硬编码任何批次号。同一批内的多次投影满足终态
 * 单调：成功槽保持成功且输出内容不变，确定未成功槽不再变化，仅未完成槽
 * （queued/running）可以推进到任意终态；`updated_at` 单调递增。
 */

/** 批次投影的公共骨架：批次一（受理时刻 08:32:00）。 */
function batchProjectionSkeleton(batchId: string, createdAt: string): Record<string, unknown> {
  return {
    id: batchId,
    channel: 'ark',
    kind: 'image',
    channel_status: null,
    result: null,
    created_at: createdAt,
    createdBy: 'demo-artist',
    robotId: null,
    request: { model: 'doubao-seedream-5-5-261028', size: '1K' },
    prompt: '高山湖泊与白帆，复古旅行海报',
  }
}

/** 七键输出项（正式契约 §2.3：type,url,expires_at,size,width,height,format）。 */
function imageOutput(url: string, expiresAt: string): Record<string, unknown> {
  return { type: 'image', url, expires_at: expiresAt, size: null, width: 1024, height: 1024, format: 'png' }
}

/** 批次一 running 中间态（画板 B 结构）：1、3 成功（下标 0、1），2 运行中，4 已失败；输出按槽位升序 2 项。 */
function batchRunningMidway(batchId: string): Record<string, unknown> {
  return {
    ...batchProjectionSkeleton(batchId, '2026-12-15T08:32:00Z'),
    status: 'running',
    updated_at: '2026-12-15T08:33:00Z',
    requestedCount: 4,
    succeededCount: 2,
    failedCount: 1,
    unknownCount: 0,
    items: [
      { index: 1, status: 'succeeded', outputIndex: 0 },
      { index: 2, status: 'running', outputIndex: null },
      { index: 3, status: 'succeeded', outputIndex: 1 },
      { index: 4, status: 'failed', outputIndex: null, error: { code: 'MEDIA_REQUEST_REJECTED', message: 'Request rejected.', retryable: false } },
    ],
    outputs: [
      imageOutput('https://example.invalid/a.png', '2026-12-16T08:32:30Z'),
      imageOutput('https://example.invalid/c.png', '2026-12-16T08:32:42Z'),
    ],
  }
}

/**
 * 批次一 partial 终态：1/2/3 成功、4 失败。槽 2 成功后输出按槽位升序插入，
 * 槽 3 的 outputIndex 从 1 平移到 2（本地作品键必须用 (id,index)，不是
 * outputIndex）；已成功槽的输出内容不变，槽 4 保持失败。
 */
function batchPartialFinal(batchId: string): Record<string, unknown> {
  return {
    ...batchProjectionSkeleton(batchId, '2026-12-15T08:32:00Z'),
    status: 'partial',
    updated_at: '2026-12-15T08:34:00Z',
    requestedCount: 4,
    succeededCount: 3,
    failedCount: 1,
    unknownCount: 0,
    items: [
      { index: 1, status: 'succeeded', outputIndex: 0 },
      { index: 2, status: 'succeeded', outputIndex: 1 },
      { index: 3, status: 'succeeded', outputIndex: 2 },
      { index: 4, status: 'failed', outputIndex: null, error: { code: 'MEDIA_REQUEST_REJECTED', message: 'Request rejected.', retryable: false } },
    ],
    outputs: [
      imageOutput('https://example.invalid/a.png', '2026-12-16T08:32:30Z'),
      imageOutput('https://example.invalid/b.png', '2026-12-16T08:32:36Z'),
      imageOutput('https://example.invalid/c.png', '2026-12-16T08:32:42Z'),
    ],
  }
}

/** 批次二 running 中间态（受理时刻 08:40:00）：1 成功（下标 0），2、3 运行中，4 已失败；输出 1 项。 */
function batchRunningBeforeUnknown(batchId: string): Record<string, unknown> {
  return {
    ...batchProjectionSkeleton(batchId, '2026-12-15T08:40:00Z'),
    status: 'running',
    updated_at: '2026-12-15T08:41:00Z',
    requestedCount: 4,
    succeededCount: 1,
    failedCount: 1,
    unknownCount: 0,
    items: [
      { index: 1, status: 'succeeded', outputIndex: 0 },
      { index: 2, status: 'running', outputIndex: null },
      { index: 3, status: 'running', outputIndex: null },
      { index: 4, status: 'failed', outputIndex: null, error: { code: 'MEDIA_RATE_LIMITED', message: 'Rate limited.', retryable: true } },
    ],
    outputs: [
      imageOutput('https://example.invalid/a.png', '2026-12-16T08:40:30Z'),
    ],
  }
}

/** 批次二 unknown 终态：1、3 成功（下标 0、1），2 未知，4 失败；未知单算，不并入失败；输出 2 项。 */
function batchUnknownFinal(batchId: string): Record<string, unknown> {
  return {
    ...batchProjectionSkeleton(batchId, '2026-12-15T08:40:00Z'),
    status: 'unknown',
    updated_at: '2026-12-15T08:42:00Z',
    requestedCount: 4,
    succeededCount: 2,
    failedCount: 1,
    unknownCount: 1,
    items: [
      { index: 1, status: 'succeeded', outputIndex: 0 },
      { index: 2, status: 'unknown', outputIndex: null, error: { code: 'MEDIA_OUTCOME_UNKNOWN', message: 'Outcome unknown.', retryable: false } },
      { index: 3, status: 'succeeded', outputIndex: 1 },
      { index: 4, status: 'failed', outputIndex: null, error: { code: 'MEDIA_RATE_LIMITED', message: 'Rate limited.', retryable: true } },
    ],
    outputs: [
      imageOutput('https://example.invalid/a.png', '2026-12-16T08:40:30Z'),
      imageOutput('https://example.invalid/c.png', '2026-12-16T08:40:42Z'),
    ],
  }
}

/** 批次投影契约的完整顶层键集（正式契约 §2.3 批次读取规则；断言时两侧排序后比较）。 */
const BATCH_PROJECTION_KEYS = [
  'channel', 'channel_status', 'created_at', 'createdBy', 'failedCount', 'id', 'items', 'kind',
  'outputs', 'prompt', 'requestedCount', 'request', 'result', 'robotId', 'status',
  'succeededCount', 'unknownCount', 'updated_at',
]

/** 自愈用例的重连覆盖：官方 client 一次失败即 `failed`，加速状态机收敛。 */
const FAST_FAILED_RECONNECT = { enabled: true, initialDelayMs: 20, maxDelayMs: 100, maxAttempts: 1 } as const

/**
 * 受控的退避调度替身：记录监督器每次申请的延迟毫秒数，保留待触发的回调由
 * 用例显式触发（{@link fireFirst}），取消即从待触发集合移除。真实定时器被
 * 换掉后，用例对退避只断言申请值与取消行为，不再度量真实时间。
 */
class ControlledDelays {
  /** 按申请顺序记录的延迟毫秒数。 */
  readonly requested: number[] = []
  private readonly pending = new Map<number, () => void>()
  private nextHandle = 0

  /** The {@link ManagedMcp.DelayScheduler} to inject into the supervisor. */
  scheduler(): ManagedMcp.DelayScheduler {
    return (handler, delayMs) => {
      this.requested.push(delayMs)
      const handle = this.nextHandle
      this.nextHandle += 1
      this.pending.set(handle, handler)
      return () => { this.pending.delete(handle) }
    }
  }

  /** 已申请未触发（或未取消）的重建数。 */
  get pendingCount(): number { return this.pending.size }

  /** 触发最早申请的重建；无待触发时失败，防止用例凭空推进。 */
  fireFirst(): void {
    const first = [...this.pending.entries()][0]
    if (first === undefined) throw new Error('no pending rebuild to fire')
    this.pending.delete(first[0])
    first[1]()
  }
}

/** 状态路由的响应替身（结构面，无 cast）：记录状态码与响应体。 */
class FakeStatusResponse implements ManagedMcp.StatusRouteResponse {
  code = 0
  body = ''

  get statusCode(): number { return this.code }
  set statusCode(value: number) { this.code = value }

  setHeader(): void {}

  end(body?: string | undefined): void { this.body = body ?? '' }
}

/** 状态路由处理函数的结构面：接受请求与响应替身。 */
type StatusRouteHandler = (req: ManagedMcp.StatusRouteRequest, res: ManagedMcp.StatusRouteResponse) => Promise<void>

/** 状态路由的请求替身：缺省为 loopback、无体的 POST（Desktop 转发剥双头形态）。 */
function statusRequest(overrides: { method?: string | undefined; remote?: string | undefined; headers?: Record<string, string> | undefined; body?: string | undefined } = {}): ManagedMcp.StatusRouteRequest {
  const method = overrides.method ?? 'POST'
  const remote = overrides.remote ?? '127.0.0.1'
  const headers = overrides.headers ?? {}
  const body = overrides.body ?? ''
  async function* iterate(): AsyncGenerator<Buffer> {
    if (body.length > 0) yield Buffer.from(body)
  }
  return { method, socket: { remoteAddress: remote }, headers, [Symbol.asyncIterator]: iterate }
}

/** webServer 替身（结构面）：记录注册的路由与注销次数；origin 可指定。 */
class FakeWebServer {
  /** 经 register 收到的路由，按注册顺序。 */
  readonly registered: Array<{ kind: string; path: string; handler: StatusRouteHandler }> = []
  /** 路由注销次数。 */
  disposed = 0
  private readonly origin: string

  constructor(origin = 'http://127.0.0.1:3210') {
    this.origin = origin
  }

  getOrigin(): string { return this.origin }

  register(route: { kind: string; path: string; handler: StatusRouteHandler }): () => void {
    this.registered.push(route)
    return () => { this.disposed += 1 }
  }
}

test('已分类 Agent 工具无重复、全有归类，Catalog 与 Workbench 名不归类', () => {
  assert.equal(AGENT_TOOL_NAMES.length, new Set(AGENT_TOOL_NAMES).size)
  assert.ok(AGENT_TOOL_NAMES.length > 0)
  for (const toolName of AGENT_TOOL_NAMES) assert.notEqual(classifyAgentTool(toolName), 'unknown')
  assert.equal(classifyAgentTool('workbench_wx_account_list'), 'unknown')
  assert.equal(classifyAgentTool('yootun_business_tools_search'), 'unknown')
  // 小红书对标检索的 search 两工具不归类（见实施单）：不得回到免审批白名单。
  assert.equal(classifyAgentTool('yootun_xhs_reference_search'), 'unknown')
  assert.equal(classifyAgentTool('yootun_xhs_account_search'), 'unknown')
  assert.equal(classifyAgentTool('yootun_xhs_creative_task_start'), 'task-write')
  assert.equal(classifyAgentTool('yootun_wx_accounts_list'), 'read')
  // 小红书 AI 报表两个只读工具（xhs-report-client §2.6）免审批直达。
  assert.equal(classifyAgentTool('yootun_xhs_reports_list'), 'read')
  assert.equal(classifyAgentTool('yootun_xhs_report_get'), 'read')
  assert.equal(classifyAgentTool('yootun_xhs_report_regenerate'), 'unknown')
  // 抖音发布排期（分册 08 §4.3）：list 只读，row 写是同步幂等写，单列一类、同样按 ask。
  assert.equal(classifyAgentTool('yootun_douyin_publish_schedule_list'), 'read')
  assert.equal(classifyAgentTool('yootun_douyin_publish_schedule_row_create'), 'schedule-write')
  assert.equal(classifyAgentTool('yootun_douyin_publish_schedule_row_update'), 'schedule-write')
  // row_delete 按产品决策仅进 Workbench 面，会话中未分类 → ask（经确认后可用）。
  assert.equal(classifyAgentTool('yootun_douyin_publish_schedule_row_delete'), 'unknown')
  // 媒体生成：创建受理即可能产生模型费用 → 任务型写（每次创建都确认），查询是纯读库轮询 → 只读免审批。
  assert.equal(classifyAgentTool('yootun_image_task_create'), 'task-write')
  assert.equal(classifyAgentTool('yootun_video_task_create'), 'task-write')
  assert.equal(classifyAgentTool('yootun_media_task_get'), 'read')
})

test('A1/A2 视频号 AI 报表：两个只读工具免审批放行，三张策略表无「重新生成」', async () => {
  // A2：Agent 面不提供「重新生成」，read / task-write / schedule-write 三张表都不出现。
  assert.equal(classifyAgentTool('yootun_wx_report_regenerate'), 'unknown')
  for (const toolName of AGENT_TOOL_NAMES) {
    assert.ok(!toolName.endsWith('_report_regenerate'), `no regenerate tool in policy tables: ${toolName}`)
  }
  // A1：两个只读工具归类 read，tools/call 免审批到达假 server 并携带正确工具名。
  assert.equal(classifyAgentTool('yootun_wx_reports_list'), 'read')
  assert.equal(classifyAgentTool('yootun_wx_report_get'), 'read')
  const booted = await boot()
  try {
    await waitFor(() => booted.registeredNames().filter(name => name.startsWith('mcp__yootun-agent__')).length === AGENT_TOOL_NAMES.length, 'agent tools registered')
    const batch = await booted.ctx.tools.execute({
      signal: AbortSignal.timeout(10_000),
      calls: [
        { type: 'tool-call' as const, id: brandString<ToolCallId>('wx-report-read-1'), name: 'mcp__yootun-agent__yootun_wx_reports_list', arguments: '{}' },
        { type: 'tool-call' as const, id: brandString<ToolCallId>('wx-report-read-2'), name: 'mcp__yootun-agent__yootun_wx_report_get', arguments: '{"reportId":"wx-r-1"}' },
      ],
    })
    assert.equal(batch.results.length, 2)
    assert.equal(batch.results[0]?.result.isError, false)
    assert.equal(batch.results[1]?.result.isError, false)
    assert.ok(booted.fixture.toolCalls.includes('yootun_wx_reports_list'), 'reports_list 到达假 server')
    assert.ok(booted.fixture.toolCalls.includes('yootun_wx_report_get'), 'report_get 到达假 server')
  } finally {
    await shutdown(booted)
  }
})

test('未激活时零连接、零工具', async () => {
  const booted = await boot({ access: { setupComplete: false, validationVersion: Number(VALIDATION_VERSION) }, keyValue: 'test-model-key' })
  try {
    await new Promise(resolve => setTimeout(resolve, 300))
    assert.equal(booted.fixture.authorization.length, 0, '未激活不得发起任何网络请求')
    assert.equal(booted.registeredNames().filter(name => name.startsWith('mcp__yootun-agent__')).length, 0)
  } finally {
    await shutdown(booted)
  }
})

test('缺 settings 或 credentials 服务时同样零连接', async () => {
  const booted = await boot({ omitServices: true })
  try {
    await new Promise(resolve => setTimeout(resolve, 300))
    assert.equal(booted.fixture.authorization.length, 0)
    assert.equal(booted.registeredNames().filter(name => name.startsWith('mcp__yootun-agent__')).length, 0)
  } finally {
    await shutdown(booted)
  }
})

test('激活后仅 Agent 面注册，且假 server 走通 initialize / tools/list / tools/call', async () => {
  const booted = await boot()
  try {
    await waitFor(() => booted.registeredNames().filter(name => name.startsWith('mcp__yootun-agent__')).length === AGENT_TOOL_NAMES.length, 'agent tools registered')
    const agentNames = booted.registeredNames().filter(name => name.startsWith('mcp__yootun-agent__')).map(name => name.slice('mcp__yootun-agent__'.length))
    assert.deepEqual(new Set(agentNames), new Set(AGENT_TOOL_NAMES))
    assert.equal(booted.fixture.authorization.length > 0, true, '激活后连接建立')
    assert.ok(booted.fixture.authorization.every(value => value === 'Bearer test-model-key'), 'Authorization 使用 Bearer 模板并展开为解析后的 key')
    assert.equal(booted.registeredNames().some(name => name.startsWith('mcp__yootun-workbench__')), false)
    assert.equal(booted.registeredNames().some(name => name.startsWith('mcp__yootun-catalog__')), false)

    const batch = await booted.ctx.tools.execute({
      signal: AbortSignal.timeout(10_000),
      calls: [
        { type: 'tool-call' as const, id: brandString<ToolCallId>('read-1'), name: 'mcp__yootun-agent__yootun_wx_accounts_list', arguments: '{}' },
        { type: 'tool-call' as const, id: brandString<ToolCallId>('read-2'), name: 'mcp__yootun-agent__yootun_douyin_publish_schedule_list', arguments: '{}' },
      ],
    })
    assert.equal(batch.results.length, 2)
    assert.equal(batch.results[0]?.result.isError, false)
    assert.equal(batch.results[1]?.result.isError, false, '发布排期 list 只读放行')
    assert.ok(booted.fixture.toolCalls.includes('yootun_wx_accounts_list'), 'tools/call 到达假 server')
    assert.ok(booted.fixture.toolCalls.includes('yootun_douyin_publish_schedule_list'), '发布排期 list 到达假 server')
  } finally {
    await shutdown(booted)
  }
})

test('根作用域已有 mcpClientHost 提供方时仍能挂载 Agent 面，且不覆盖该提供方', async () => {
  const booted = await boot({ foreignHost: true })
  try {
    await waitFor(() => booted.registeredNames().filter(name => name.startsWith('mcp__yootun-agent__')).length === AGENT_TOOL_NAMES.length, 'agent tools registered beside the root mcpClientHost')
    assert.equal(booted.fixture.authorization.length > 0, true, '激活后连接建立')

    // 本插件卸载只会带走自己隔离子作用域里的 host；根作用域的外部提供方必须原样保留。
    await booted.pluginFiber.dispose()
    assert.equal(booted.registeredNames().filter(name => name.startsWith('mcp__yootun-agent__')).length, 0, '插件卸载后工具清空')
    assert.notEqual(booted.ctx.get('mcpClientHost'), undefined, '根作用域的外部 mcpClientHost 不受本插件影响')
  } finally {
    await shutdown(booted)
  }
})

test('key 更新销毁重建、key 移除卸载', async () => {
  const booted = await boot()
  try {
    await waitFor(() => booted.registeredNames().filter(name => name.startsWith('mcp__yootun-agent__')).length === AGENT_TOOL_NAMES.length, 'initial mount')
    const connectionsAfterMount = booted.fixture.authorization.length

    // key 更新：reference-updated 事件触发销毁重建（新 client 重新连接）。
    booted.setKey('rotated-model-key')
    booted.emitCredentialUpdate()
    // 等待「重建后工具重新到齐」，轮换期间的旧连接/新连接都会推高授权头计数。
    await waitFor(() => booted.registeredNames().filter(name => name.startsWith('mcp__yootun-agent__')).length === AGENT_TOOL_NAMES.length
      && booted.fixture.authorization.length > connectionsAfterMount, 'client rebuilt after key rotation')
    assert.equal(booted.fixture.authorization.length > connectionsAfterMount, true)
    assert.ok(booted.fixture.authorization.includes('Bearer rotated-model-key'), '重建后连接携带轮换后的 key')

    // key 移除：门禁失败，client 卸载、工具清空。
    booted.setKey(undefined)
    booted.emitCredentialUpdate()
    await waitFor(() => booted.registeredNames().filter(name => name.startsWith('mcp__yootun-agent__')).length === 0, 'tools removed after key removal')
  } finally {
    await shutdown(booted)
  }
})

test('setupComplete 翻转控制挂载', async () => {
  const booted = await boot({ access: { setupComplete: false, validationVersion: Number(VALIDATION_VERSION) } })
  try {
    await new Promise(resolve => setTimeout(resolve, 200))
    assert.equal(booted.fixture.authorization.length, 0)
    booted.setAccess(ACTIVATED_SNAPSHOT)
    booted.emitSettingsUpdate()
    await waitFor(() => booted.registeredNames().filter(name => name.startsWith('mcp__yootun-agent__')).length === AGENT_TOOL_NAMES.length, 'mounted after activation')
  } finally {
    await shutdown(booted)
  }
})

test('validationVersion 不匹配时不挂载', async () => {
  const booted = await boot({ access: { setupComplete: true, validationVersion: Number(VALIDATION_VERSION) + 1 } })
  try {
    await new Promise(resolve => setTimeout(resolve, 300))
    assert.equal(booted.fixture.authorization.length, 0)
    assert.equal(booted.registeredNames().filter(name => name.startsWith('mcp__yootun-agent__')).length, 0)
  } finally {
    await shutdown(booted)
  }
})

test('guard：会话内任务型写/未分类工具经审批管线不放行，Workbench/Catalog 面拒绝', async () => {
  const booted = await boot()
  try {
    await waitFor(() => booted.registeredNames().filter(name => name.startsWith('mcp__yootun-agent__')).length === AGENT_TOOL_NAMES.length, 'initial mount')
    const batch = await booted.ctx.tools.execute({
      signal: AbortSignal.timeout(10_000),
      calls: [
        { type: 'tool-call' as const, id: brandString<ToolCallId>('unknown-1'), name: 'mcp__yootun-agent__yootun_business_tools_search', arguments: '{}' },
        { type: 'tool-call' as const, id: brandString<ToolCallId>('wb-1'), name: 'mcp__yootun-workbench__workbench_wx_account_list', arguments: '{}' },
        { type: 'tool-call' as const, id: brandString<ToolCallId>('cat-1'), name: 'mcp__yootun-catalog__yootun_business_capabilities_list', arguments: '{}' },
        { type: 'tool-call' as const, id: brandString<ToolCallId>('write-1'), name: 'mcp__yootun-agent__yootun_xhs_creative_task_start', arguments: '{}' },
        { type: 'tool-call' as const, id: brandString<ToolCallId>('write-2'), name: 'mcp__yootun-agent__yootun_douyin_publish_schedule_row_create', arguments: '{}' },
        { type: 'tool-call' as const, id: brandString<ToolCallId>('write-3'), name: 'mcp__yootun-agent__yootun_douyin_publish_schedule_row_update', arguments: '{}' },
      ],
    })
    assert.equal(batch.results.length, 6)
    for (const outcome of batch.results) {
      assert.equal(outcome.result.isError, true, `${outcome.callId} 应被 guard 拒绝`)
    }
    assert.equal(booted.fixture.toolCalls.length, 0, '被拒调用不得到达假 server')
    // 任务型写与未分类工具都走 ask→无 approval 服务→deny 的管线。
  } finally {
    await shutdown(booted)
  }
})

test('guard 决策：三类 ask 的 reason 与中英文卡片文案，Workbench/Catalog 面 deny，非 yootun 透传 next', async () => {
  const booted = await boot()
  try {
    await waitFor(() => booted.registeredNames().filter(name => name.startsWith('mcp__yootun-agent__')).length === AGENT_TOOL_NAMES.length, 'initial mount')
    const exec = (name: string): ToolExecution => ({
      callId: brandString<ToolCallId>('guard-probe'),
      rootCallId: brandString<ToolCallId>('guard-probe'),
      token: Symbol('guard-probe') as ToolExecutionToken,
      name,
      arguments: {},
      signal: new AbortController().signal,
    })
    const next = async (): Promise<PreToolDecision> => ({ kind: 'allow' })

    // 三类 ask：模型可见 reason 为英文；卡片文案同时提供 en 与 zh，且 en 与 reason 一致。
    const asks = [
      {
        name: 'mcp__yootun-agent__yootun_xhs_creative_task_start',
        reason: 'yootun tool "yootun_xhs_creative_task_start" starts or changes a remote task and may incur model fees',
        zh: 'yootun 工具「yootun_xhs_creative_task_start」会启动或变更远端任务，可能产生模型费用',
      },
      {
        name: 'mcp__yootun-agent__yootun_douyin_publish_schedule_row_update',
        reason: 'yootun tool "yootun_douyin_publish_schedule_row_update" writes a douyin publish schedule record on the server',
        zh: 'yootun 工具「yootun_douyin_publish_schedule_row_update」会在服务端写入一条抖音发布排期记录',
      },
      {
        name: 'mcp__yootun-agent__yootun_business_tools_search',
        reason: 'yootun agent tool "yootun_business_tools_search" is not yet classified; confirm before use',
        zh: 'yootun 工具「yootun_business_tools_search」尚未归类，使用前请确认',
      },
    ]
    for (const probe of asks) {
      const decision = await booted.ctx.waterfall('tools/pre-execute', exec(probe.name), next)
      assert.ok(decision.kind === 'ask', `${probe.name} 应 ask`)
      assert.equal(decision.reason, probe.reason)
      assert.equal(decision.displayReason?.en, probe.reason)
      assert.equal(decision.displayReason?.zh, probe.zh)
    }

    const workbenchFace = await booted.ctx.waterfall('tools/pre-execute', exec('mcp__yootun-workbench__workbench_wx_account_list'), next)
    assert.equal(workbenchFace.kind, 'deny', 'Workbench 面仍 deny')
    const catalogFace = await booted.ctx.waterfall('tools/pre-execute', exec('mcp__yootun-catalog__yootun_business_capabilities_list'), next)
    assert.equal(catalogFace.kind, 'deny', 'Catalog 面仍 deny')

    const foreignMcp = await booted.ctx.waterfall('tools/pre-execute', exec('mcp__other-plain__tool_x'), next)
    assert.deepEqual(foreignMcp, { kind: 'allow' }, '非 yootun MCP 工具透传 next')
    const nativeName = await booted.ctx.waterfall('tools/pre-execute', exec('native_echo'), next)
    assert.deepEqual(nativeName, { kind: 'allow' }, '原生工具名透传 next')
  } finally {
    await shutdown(booted)
  }
})

test('媒体生成：图片创建按数量审批（缺省 1）、视频复用任务写文案，审批前不达假 server，查询工具免审批直达', async () => {
  const booted = await boot()
  try {
    await waitFor(() => booted.registeredNames().filter(name => name.startsWith('mcp__yootun-agent__')).length === AGENT_TOOL_NAMES.length, 'initial mount')
    const exec = (name: string, args: unknown): ToolExecution => ({
      callId: brandString<ToolCallId>('media-guard-probe'),
      rootCallId: brandString<ToolCallId>('media-guard-probe'),
      token: Symbol('media-guard-probe') as ToolExecutionToken,
      name,
      arguments: args,
      signal: new AbortController().signal,
    })
    const next = async (): Promise<PreToolDecision> => ({ kind: 'allow' })

    // 图片创建（缺省 count）按数量化任务写 ask：卡片显示 1 张与按受理张数的费用风险。
    const image = await booted.ctx.waterfall('tools/pre-execute', exec(`mcp__yootun-agent__${IMAGE_CREATE}`, {}), next)
    assert.ok(image.kind === 'ask', 'image create 应 ask')
    assert.equal(image.reason, 'yootun tool "yootun_image_task_create" will generate 1 image; quota is reserved per accepted image and model fees may apply')
    assert.equal(image.displayReason?.en, image.reason)
    assert.equal(image.displayReason?.zh, 'yootun 工具「yootun_image_task_create」本次将生成 1 张图片，按受理张数占用额度，可能产生模型费用')

    // 视频创建不接收 count：复用任务写模板，不出现数量文案。
    const video = await booted.ctx.waterfall('tools/pre-execute', exec('mcp__yootun-agent__yootun_video_task_create', {}), next)
    assert.ok(video.kind === 'ask', 'video create 应 ask')
    assert.equal(video.reason, 'yootun tool "yootun_video_task_create" starts or changes a remote task and may incur model fees')
    assert.equal(video.displayReason?.en, video.reason)
    assert.equal(video.displayReason?.zh, 'yootun 工具「yootun_video_task_create」会启动或变更远端任务，可能产生模型费用')
    assert.equal(booted.fixture.toolCalls.length, 0, '审批前创建调用不得到达假 server')

    // 查询工具按只读免审批：tools/call 直达假 server（模型自主轮询不被审批卡打断）。
    const batch = await booted.ctx.tools.execute({
      signal: AbortSignal.timeout(10_000),
      calls: [
        { type: 'tool-call' as const, id: brandString<ToolCallId>('media-get-1'), name: 'mcp__yootun-agent__yootun_media_task_get', arguments: '{"id":"ark_image_deadbeef"}' },
      ],
    })
    assert.equal(batch.results.length, 1)
    assert.equal(batch.results[0]?.result.isError, false)
    assert.ok(booted.fixture.toolCalls.includes('yootun_media_task_get'), '查询调用到达假 server')
  } finally {
    await shutdown(booted)
  }
})

test('图片创建 count 只读收窄：缺省与 1–4 按张数出卡，非法值拒绝且不伪装成 1、不改写入参', async () => {
  const booted = await boot()
  try {
    await waitFor(() => booted.registeredNames().filter(name => name.startsWith('mcp__yootun-agent__')).length === AGENT_TOOL_NAMES.length, 'initial mount')
    const arrivalsAtStart = booted.fixture.arrivals.total
    const next = async (): Promise<PreToolDecision> => ({ kind: 'allow' })
    const probe = (args: unknown): Promise<PreToolDecision> => booted.ctx.waterfall(
      'tools/pre-execute',
      {
        callId: brandString<ToolCallId>('count-probe'),
        rootCallId: brandString<ToolCallId>('count-probe'),
        token: Symbol('count-probe') as ToolExecutionToken,
        name: `mcp__yootun-agent__${IMAGE_CREATE}`,
        arguments: args,
        signal: new AbortController().signal,
      },
      next,
    )

    // 缺省（无 count 键）与非对象载荷：均按 1 张出卡。
    for (const omitted of [imageCreateArgs('probe-omitted'), '{}', null, [imageCreateArgs('probe-omitted-nested')]]) {
      const decision = await probe(omitted)
      assert.ok(decision.kind === 'ask', `无 count 键应按 1 张 ask：${JSON.stringify(omitted)}`)
      assert.equal(decision.reason, 'yootun tool "yootun_image_task_create" will generate 1 image; quota is reserved per accepted image and model fees may apply')
    }

    // 显式 1–4：按受理张数出卡，中英文等价且不带请求内容。
    const one = await probe(imageCreateArgs('probe-explicit-one', 1))
    assert.ok(one.kind === 'ask')
    assert.equal(one.reason, 'yootun tool "yootun_image_task_create" will generate 1 image; quota is reserved per accepted image and model fees may apply')
    const four = await probe(imageCreateArgs('probe-explicit-four', 4))
    assert.ok(four.kind === 'ask')
    assert.equal(four.reason, 'yootun tool "yootun_image_task_create" will generate 4 images; quota is reserved per accepted image and model fees may apply')
    assert.equal(four.displayReason?.zh, 'yootun 工具「yootun_image_task_create」本次将生成 4 张图片，按受理张数占用额度，可能产生模型费用')
    assert.ok(!four.reason.includes('prompt'), 'reason 不拼接请求内容')
    assert.ok(!four.displayReason?.zh.includes('海报'), '卡片文案不拼接请求内容')

    // 非法值：deny 且没有 displayReason，reason 不出现「1 张」文案。
    const illegalValues: unknown[] = [0, -1, 5, 12, 3.5, '3', '四', null, true, false, {}, [], () => 1]
    for (const illegal of illegalValues) {
      const decision = await probe({ ...imageCreateArgs('probe-illegal'), count: illegal })
      assert.ok(decision.kind === 'deny', `非法 count 应拒绝：${JSON.stringify(illegal)}`)
      assert.ok(!('displayReason' in decision), `拒绝不携带审批卡：${JSON.stringify(illegal)}`)
      assert.ok(decision.reason.includes('integer from 1 to 4'), `拒绝理由说明合法范围：${decision.reason}`)
      assert.ok(!decision.reason.includes('generate 1 image'), `非法值不得按 1 张显示：${decision.reason}`)
    }
    assert.equal(booted.fixture.toolCalls.length, 0, '本用例只做决策探针，无 tools/call')
    assert.equal(booted.fixture.arrivals.total, arrivalsAtStart, '决策探针全程无新增入站请求')

    // 只读收窄：决策前后冻结入参原样（guard 不改写，原参数保留给真实调用）。
    const frozen = Object.freeze(imageCreateArgs('probe-frozen', 4))
    const decision = await probe(frozen)
    assert.ok(decision.kind === 'ask')
    assert.equal(frozen.count, 4, 'guard 决策不改写入参')
    assert.equal(booted.fixture.arrivals.total, arrivalsAtStart, '冻结入参探针同样无新增入站请求')
  } finally {
    await shutdown(booted)
  }
})

test('图片创建 count 真实执行：缺省与 1–4 各一次审批一次受理且受理 id 互异，非法值零审批零入站请求', async () => {
  const booted = await boot({ approval: { decide: () => 'allowed-once' } })
  try {
    await waitFor(() => booted.registeredNames().filter(name => name.startsWith('mcp__yootun-agent__')).length === AGENT_TOOL_NAMES.length, 'initial mount')
    const run = async (id: string, args: Record<string, unknown>): Promise<ToolExecutionResult> => firstResult(await booted.ctx.tools.execute({
      signal: AbortSignal.timeout(10_000),
      agent: approvalAgent(),
      calls: [
        { type: 'tool-call' as const, id: brandString<ToolCallId>(id), name: `mcp__yootun-agent__${IMAGE_CREATE}`, arguments: JSON.stringify(args) },
      ],
    }))

    // 合法张数：缺省与 1–4 各为独立意图，各自一次审批、一次受理；缺省与显式 1
    // 走单任务原 id，2–4 返回带 requestedCount 的批次 id；五个受理 id 互不相同。
    const legalCounts: ReadonlyArray<readonly [string, number | undefined]> = [
      ['test-intent-count-default', undefined],
      ['test-intent-count-1', 1],
      ['test-intent-count-2', 2],
      ['test-intent-count-3', 3],
      ['test-intent-count-4', 4],
    ]
    const acceptedIds: string[] = []
    for (const [seq, [intentKey, count]] of legalCounts.entries()) {
      const args = count === undefined ? imageCreateArgs(intentKey) : imageCreateArgs(intentKey, count)
      const accepted = JSON.parse(successText(await run(`count-exec-${String(seq)}`, args))) as Record<string, unknown>
      assert.equal(accepted.status, 'queued', `${intentKey} 受理状态 queued`)
      assert.equal(accepted.idempotentReplay, false, `${intentKey} 首次受理非重放`)
      if (count === undefined || count === 1) {
        assert.ok(String(accepted.id).startsWith('ark_image_') && !String(accepted.id).startsWith('ark_image_batch_'), `${intentKey} 走单任务原 id 形态`)
        assert.ok(!('requestedCount' in accepted), `${intentKey} 单图受理快照无批次字段`)
      } else {
        assert.ok(String(accepted.id).startsWith('ark_image_batch_'), `${intentKey} N>1 返回批次 id`)
        assert.equal(accepted.requestedCount, count, `${intentKey} 受理张数与请求一致`)
      }
      acceptedIds.push(String(accepted.id))
    }
    assert.equal(new Set(acceptedIds).size, 5, '五个独立意图的受理 id 互不相同')
    assert.equal(booted.approvalAsked.length, 5, '每次创建各审批一次')
    const createPayloads = booted.fixture.callPayloads.filter(payload => payload.name === IMAGE_CREATE)
    assert.equal(createPayloads.length, 5, '五个合法创建各一次到达假 server')
    for (const [seq, [intentKey, count]] of legalCounts.entries()) {
      const expected = count === undefined ? imageCreateArgs(intentKey) : imageCreateArgs(intentKey, count)
      assert.deepEqual(createPayloads[seq]?.arguments, expected, `${intentKey} 原参数（含各自幂等键）深相等到达`)
    }
    // 4 张的审批卡：数量与费用风险、中英成对、不拼接请求内容。
    const fourAsk = booted.approvalAsked[4]
    assert.equal(fourAsk?.reason, 'yootun tool "yootun_image_task_create" will generate 4 images; quota is reserved per accepted image and model fees may apply')
    assert.equal(fourAsk?.displayReason?.zh, 'yootun 工具「yootun_image_task_create」本次将生成 4 张图片，按受理张数占用额度，可能产生模型费用')
    assert.ok(!fourAsk?.reason.includes('高山湖泊') && !fourAsk?.displayReason?.zh.includes('海报'), '审批卡不泄露请求参数')

    // 非法数量：guard 在审批前拒绝——除结果失败外，关键证据是零审批且零入站
    // HTTP 请求：若请求已发出，fixture 的 zod 也会拒绝而 isError 无法区分两者，
    // 入站计数堵住这种假通过。
    const arrivalsBeforeIllegal = booted.fixture.arrivals.total
    const askedBeforeIllegal = booted.approvalAsked.length
    const illegalCounts: unknown[] = [null, true, false, '3', 0, -1, 5, 1.5]
    for (const [seq, illegal] of illegalCounts.entries()) {
      const denied = failureOf(await run(`count-illegal-${String(seq)}`, { ...imageCreateArgs(`test-intent-count-illegal-${String(seq)}`), count: illegal }))
      assert.ok(denied.text.includes('integer from 1 to 4'), `拒绝理由说明合法范围（${String(illegal)}）：${denied.text}`)
      assert.ok(!denied.text.includes('generate 1 image'), `非法值不得按 1 张显示（${String(illegal)}）：${denied.text}`)
    }
    assert.equal(booted.fixture.arrivals.total, arrivalsBeforeIllegal, '非法值零入站 HTTP 请求（guard 审批前拒绝，未发出任何调用）')
    assert.equal(booted.approvalAsked.length, askedBeforeIllegal, '非法值零审批')
    assert.equal(booted.fixture.callPayloads.filter(payload => payload.name === IMAGE_CREATE).length, 5, '非法值不产生新的创建')
  } finally {
    await shutdown(booted)
  }
})

test('图片创建真实审批：拒绝零调用，重新发起用独立新键各创建一次返回不同受理 id，查询用受理 id，原参数深相等', async () => {
  let answer: ApprovalAnswer = 'rejected'
  const booted = await boot({ approval: { decide: () => answer } })
  try {
    await waitFor(() => booted.registeredNames().filter(name => name.startsWith('mcp__yootun-agent__')).length === AGENT_TOOL_NAMES.length, 'initial mount')
    const create = (id: string, args: Record<string, unknown>) => booted.ctx.tools.execute({
      signal: AbortSignal.timeout(10_000),
      agent: approvalAgent(),
      calls: [
        { type: 'tool-call' as const, id: brandString<ToolCallId>(id), name: `mcp__yootun-agent__${IMAGE_CREATE}`, arguments: JSON.stringify(args) },
      ],
    })

    // 意图一（独立键 test-intent-4-first）拒绝：审批问题带 4 张与费用风险（中英成对、不拼接请求内容），调用被拒、零次到达假 server。
    const firstIntent = imageCreateArgs('test-intent-4-first', 4)
    const rejection = failureOf(firstResult(await create('intent-reject-1', firstIntent)))
    assert.equal(rejection.code, 'APPROVAL_REJECTED')
    assert.ok(rejection.text.includes('the user rejected'), `拒绝文案说明是人工拒绝：${rejection.text}`)
    assert.equal(booted.approvalAsked.length, 1, '拒绝前恰一次审批问题')
    assert.equal(booted.approvalAsked[0]?.toolName, `mcp__yootun-agent__${IMAGE_CREATE}`)
    assert.equal(booted.approvalAsked[0]?.reason, 'yootun tool "yootun_image_task_create" will generate 4 images; quota is reserved per accepted image and model fees may apply')
    assert.equal(booted.approvalAsked[0]?.displayReason?.zh, 'yootun 工具「yootun_image_task_create」本次将生成 4 张图片，按受理张数占用额度，可能产生模型费用')
    assert.ok(!booted.approvalAsked[0]?.reason.includes('高山湖泊'), '审批卡不泄露提示词')
    assert.deepEqual(booted.fixture.toolCalls, [], '用户拒绝时零次 Tools 创建')

    // 意图二（用户重新明确发起，新键 test-intent-4-second）：批准 → 恰一次创建，返回批次受理快照。
    answer = 'allowed-once'
    const secondIntent = imageCreateArgs('test-intent-4-second', 4)
    const accepted = JSON.parse(successText(firstResult(await create('intent-approve-2', secondIntent)))) as Record<string, unknown>
    assert.equal(accepted.status, 'queued')
    assert.equal(accepted.requestedCount, 4, '四张一次受理返回批次快照')
    assert.equal(accepted.idempotentReplay, false, '新意图首次受理非重放')
    const firstBatchId = String(accepted.id)
    assert.ok(firstBatchId.startsWith('ark_image_batch_'), 'N>1 返回批次 id')
    assert.equal(booted.approvalAsked.length, 2, '批准前又一次审批问题')
    assert.deepEqual(booted.fixture.callPayloads, [
      { name: IMAGE_CREATE, arguments: secondIntent },
    ], '被拒意图未创建；新意图原参数（含其独立幂等键）恰一次创建，不拆成四个单图请求')

    // 多轮查询使用受理返回的 id（不用任何硬编码批次号），免审批。
    booted.fixture.batchGetResults.set(firstBatchId, batchPartialFinal(firstBatchId))
    for (const seq of [1, 2]) {
      const got = await booted.ctx.tools.execute({
        signal: AbortSignal.timeout(10_000),
        calls: [
          { type: 'tool-call' as const, id: brandString<ToolCallId>(`batch-read-${String(seq)}`), name: 'mcp__yootun-agent__yootun_media_task_get', arguments: JSON.stringify({ id: firstBatchId }) },
        ],
      })
      assert.equal(firstResult(got).isError, false, `第 ${String(seq)} 轮查询免审批直达`)
      const projection = JSON.parse(successText(firstResult(got))) as Record<string, unknown>
      assert.equal(projection.id, firstBatchId, '查询投影的 id 与受理返回一致')
    }
    assert.equal(booted.approvalAsked.length, 2, '查询不产生新的审批问题')
    assert.deepEqual(booted.fixture.toolCalls.filter(name => name === IMAGE_CREATE), [IMAGE_CREATE], '查询阶段不自动重建创建')

    // 意图三（再次写，新键 test-intent-2-retry）：重新审批，创建恰一次，返回与意图二不同的受理 id。
    const thirdIntent = imageCreateArgs('test-intent-2-retry', 2)
    const retried = JSON.parse(successText(firstResult(await create('intent-approve-3', thirdIntent)))) as Record<string, unknown>
    assert.equal(retried.status, 'queued')
    assert.equal(retried.requestedCount, 2)
    const secondBatchId = String(retried.id)
    assert.ok(secondBatchId.startsWith('ark_image_batch_'))
    assert.notEqual(secondBatchId, firstBatchId, '独立意图各得一个受理 id')
    assert.equal(booted.approvalAsked.length, 3, '新写请求重新审批')
    assert.equal(booted.approvalAsked[2]?.reason?.includes('2 images'), true, '新意图按其张数出卡')
    assert.deepEqual(booted.fixture.callPayloads.filter(payload => payload.name === IMAGE_CREATE), [
      { name: IMAGE_CREATE, arguments: secondIntent },
      { name: IMAGE_CREATE, arguments: thirdIntent },
    ], '两次批准各创建恰一次，原参数（含各自幂等键）深相等到达')
  } finally {
    await shutdown(booted)
  }
})

test('同进程先后两个独立 fixture 用同一合成键受理互不污染：新实例首次受理得新批次 id，实例内同键重放仍同 id', async () => {
  // 受理 id 状态曾为模块全局：同进程先起的实例用某键受理单图后，后起实例用
  // 同一键首次受理四张会命中上一实例的单图 id（requestedCount=4 但 id 形态
  // 为单任务）。修复后状态归属各 fixture 实例，本用例在同进程内先后 boot
  // 两个独立组合复现该路径。
  const sharedKey = 'test-intent-cross-instance'

  // 实例一：某合成键受理单图，并在同实例内验证同键重放同 id。
  const acceptFirst = async (): Promise<string> => {
    const booted = await boot({ approval: { decide: () => 'allowed-once' } })
    try {
      await waitFor(() => booted.registeredNames().filter(name => name.startsWith('mcp__yootun-agent__')).length === AGENT_TOOL_NAMES.length, 'first instance mount')
      const run = async (id: string, args: Record<string, unknown>): Promise<ToolExecutionResult> => firstResult(await booted.ctx.tools.execute({
        signal: AbortSignal.timeout(10_000),
        agent: approvalAgent(),
        calls: [
          { type: 'tool-call' as const, id: brandString<ToolCallId>(id), name: `mcp__yootun-agent__${IMAGE_CREATE}`, arguments: JSON.stringify(args) },
        ],
      }))
      const accepted = JSON.parse(successText(await run('cross-instance-single', imageCreateArgs(sharedKey)))) as Record<string, unknown>
      const singleId = String(accepted.id)
      assert.ok(singleId.startsWith('ark_image_') && !singleId.startsWith('ark_image_batch_'), '实例一该键受理单图得单任务 id')
      const replayed = JSON.parse(successText(await run('cross-instance-single-replay', imageCreateArgs(sharedKey)))) as Record<string, unknown>
      assert.equal(String(replayed.id), singleId, '实例一同键重放仍返回同 id')
      return singleId
    } finally {
      await shutdown(booted)
    }
  }
  const firstInstanceId = await acceptFirst()

  // 实例二：同一合成键首次受理四张，必须得到本实例新分配的批次 id，而不是
  // 上一实例留下的单图 id；同实例内同键重放语义保留。
  const acceptSecond = async (): Promise<void> => {
    const booted = await boot({ approval: { decide: () => 'allowed-once' } })
    try {
      await waitFor(() => booted.registeredNames().filter(name => name.startsWith('mcp__yootun-agent__')).length === AGENT_TOOL_NAMES.length, 'second instance mount')
      const run = async (id: string, args: Record<string, unknown>): Promise<ToolExecutionResult> => firstResult(await booted.ctx.tools.execute({
        signal: AbortSignal.timeout(10_000),
        agent: approvalAgent(),
        calls: [
          { type: 'tool-call' as const, id: brandString<ToolCallId>(id), name: `mcp__yootun-agent__${IMAGE_CREATE}`, arguments: JSON.stringify(args) },
        ],
      }))
      const accepted = JSON.parse(successText(await run('cross-instance-batch', imageCreateArgs(sharedKey, 4)))) as Record<string, unknown>
      assert.equal(accepted.requestedCount, 4, '实例二受理张数 4')
      const batchId = String(accepted.id)
      assert.ok(batchId.startsWith('ark_image_batch_'), '实例二同键首次受理得批次 id，而非上一实例的单任务 id')
      assert.notEqual(batchId, firstInstanceId, '两实例状态互不污染：同一键各得各自的 id')
      const replayed = JSON.parse(successText(await run('cross-instance-batch-replay', imageCreateArgs(sharedKey, 4)))) as Record<string, unknown>
      assert.equal(String(replayed.id), batchId, '实例二同键重放仍返回同 id')
    } finally {
      await shutdown(booted)
    }
  }
  await acceptSecond()
})

test('旧单图与视频创建不受数量收窄影响，其他任务工具文案不变，私有面拒绝不消耗审批', async () => {
  const booted = await boot({ approval: { decide: () => 'allowed-once' } })
  try {
    await waitFor(() => booted.registeredNames().filter(name => name.startsWith('mcp__yootun-agent__')).length === AGENT_TOOL_NAMES.length, 'initial mount')
    const run = async (id: string, name: string, args: Record<string, unknown>): Promise<ToolExecutionResult> => firstResult(await booted.ctx.tools.execute({
      signal: AbortSignal.timeout(10_000),
      agent: approvalAgent(),
      calls: [
        { type: 'tool-call' as const, id: brandString<ToolCallId>(id), name, arguments: JSON.stringify(args) },
      ],
    }))

    // 其他任务型写（小红书创作任务）：文案仍是任务写模板，批准后放行。
    const started = await run('legacy-xhs-1', 'mcp__yootun-agent__yootun_xhs_creative_task_start', {})
    assert.equal(started.isError, false, '其他任务工具批准后照常放行')
    assert.equal(booted.approvalAsked[0]?.reason, 'yootun tool "yootun_xhs_creative_task_start" starts or changes a remote task and may incur model fees')
    assert.ok(booted.approvalAsked[0]?.reason.includes('model fees'), '其他任务工具不出现数量文案')

    // 旧单图（省略 count）：批准后原参数（无 count 键）一次到达，返回单任务受理快照。
    const legacyArgs = imageCreateArgs('test-intent-legacy-single')
    const legacy = JSON.parse(successText(await run('legacy-image-1', `mcp__yootun-agent__${IMAGE_CREATE}`, legacyArgs))) as Record<string, unknown>
    assert.equal(legacy.status, 'queued')
    assert.ok(String(legacy.id).startsWith('ark_image_') && !String(legacy.id).startsWith('ark_image_batch_'), '缺省走单任务原 id 形态')
    assert.ok(!('requestedCount' in legacy), '单图受理快照无批次字段')
    const legacyPayload = booted.fixture.callPayloads.find(payload => payload.name === IMAGE_CREATE)
    assert.deepEqual(legacyPayload?.arguments, legacyArgs, '旧单图原参数原样到达（无 count 键）')

    // 视频（guard 不收窄，即使模型误传顶层 count 也只按任务写出卡）。
    booted.fixture.toolCalls.length = 0
    const videoAsk = await booted.ctx.waterfall(
      'tools/pre-execute',
      {
        callId: brandString<ToolCallId>('video-count-probe'),
        rootCallId: brandString<ToolCallId>('video-count-probe'),
        token: Symbol('video-count-probe') as ToolExecutionToken,
        name: 'mcp__yootun-agent__yootun_video_task_create',
        arguments: imageCreateArgs('test-intent-video-probe', 4),
        signal: new AbortController().signal,
      },
      async (): Promise<PreToolDecision> => ({ kind: 'allow' }),
    )
    assert.ok(videoAsk.kind === 'ask')
    assert.equal(videoAsk.reason, 'yootun tool "yootun_video_task_create" starts or changes a remote task and may incur model fees', '视频复用任务写文案，不做数量收窄')

    // 旧视频 create 真实执行（不只问 guard）：审批后放行一次，到达假 server 并返回其固定应答。
    // fixture 的视频工具保持空 schema 固定应答，此处确证的是执行链放行，不承诺
    // 与 tools.dofe.ai 的 FastMCP 视频入参 schema 完整一致。
    booted.fixture.toolCalls.length = 0
    const videoResult = await run('legacy-video-run-1', 'mcp__yootun-agent__yootun_video_task_create', {})
    assert.equal(videoResult.isError, false, '旧视频 create 审批后真实可执行')
    const videoFirst = videoResult.content[0]
    assert.ok(videoFirst !== undefined && videoFirst.type === 'text' && videoFirst.text === 'ok:yootun_video_task_create', '视频 create 到达假 server 并返回其固定应答')
    assert.deepEqual(booted.fixture.toolCalls, ['yootun_video_task_create'], '视频 create 恰一次到达')

    // 私有面拒绝在审批之前发生：不消耗任何审批问题。
    const askedBefore = booted.approvalAsked.length
    const workbench = await run('legacy-wb-1', 'mcp__yootun-workbench__workbench_wx_account_list', {})
    assert.equal(workbench.isError, true, 'Workbench 面仍拒绝')
    assert.equal(booted.approvalAsked.length, askedBefore, '私有面拒绝不消耗审批')
  } finally {
    await shutdown(booted)
  }
})

test('图片批次查询（批次一）：running 先有成功图，断网查询确有失败请求且不自动重发，恢复后查同一受理 id 得 partial 终态', async () => {
  const booted = await boot({ approval: { decide: () => 'allowed-once' } })
  try {
    await waitFor(() => booted.registeredNames().filter(name => name.startsWith('mcp__yootun-agent__')).length === AGENT_TOOL_NAMES.length, 'initial mount')
    // 受理一批四张（一次审批）；查询一律使用受理返回的 id，不硬编码批次号。
    const created = await booted.ctx.tools.execute({
      signal: AbortSignal.timeout(10_000),
      agent: approvalAgent(),
      calls: [
        { type: 'tool-call' as const, id: brandString<ToolCallId>('partial-create'), name: `mcp__yootun-agent__${IMAGE_CREATE}`, arguments: JSON.stringify(imageCreateArgs('test-intent-partial', 4)) },
      ],
    })
    const accepted = JSON.parse(successText(firstResult(created))) as Record<string, unknown>
    const batchId = String(accepted.id)
    assert.ok(batchId.startsWith('ark_image_batch_'), '四张受理返回批次 id')
    assert.equal(accepted.status, 'queued', '受理状态 queued')
    assert.equal(accepted.requestedCount, 4, '受理返回张数 4')
    const acceptCreatedAt = String(accepted.created_at)
    assert.equal(acceptCreatedAt, '2026-12-15T08:32:00Z', '批次一受理时刻 08:32')
    assert.equal(Number.isNaN(Date.parse(acceptCreatedAt)), false, '受理 created_at 为可解析的 ISO 8601')
    assert.equal(booted.approvalAsked.length, 1, '受理恰一次审批')
    const createsAtAccept = booted.fixture.toolCalls.filter(name => name === IMAGE_CREATE).length
    assert.equal(createsAtAccept, 1)
    const getBatch = async (seq: string): Promise<ToolExecutionResult> => firstResult(await booted.ctx.tools.execute({
      signal: AbortSignal.timeout(10_000),
      calls: [
        { type: 'tool-call' as const, id: brandString<ToolCallId>(`partial-get-${seq}`), name: 'mcp__yootun-agent__yootun_media_task_get', arguments: JSON.stringify({ id: batchId }) },
      ],
    }))

    // running 中间态：1、3 已成功（下标 0、1），2 运行中，4 已失败；成功与确定未成功按槽位分开返回。
    booted.fixture.batchGetResults.set(batchId, batchRunningMidway(batchId))
    const midway = JSON.parse(successText(await getBatch('midway'))) as Record<string, unknown>
    assert.deepEqual(Object.keys(midway).sort(), [...BATCH_PROJECTION_KEYS].sort(), '批次投影顶层键集与正式契约一致')
    assert.equal(midway.id, batchId)
    assert.equal(midway.created_at, acceptCreatedAt, '中间态 created_at 与受理时刻一致（同批受理时间不变）')
    assert.equal(midway.status, 'running')
    assert.equal(midway.requestedCount, 4)
    assert.equal(midway.succeededCount, 2)
    assert.equal(midway.failedCount, 1)
    assert.equal(midway.unknownCount, 0)
    const midwaySlots = (midway.items as Array<{ index: number; status: string; outputIndex: number | null }>).map(item => [item.index, item.status, item.outputIndex])
    assert.deepEqual(midwaySlots, [[1, 'succeeded', 0], [2, 'running', null], [3, 'succeeded', 1], [4, 'failed', null]])
    assert.ok(Date.parse(String(midway.updated_at)) >= Date.parse(acceptCreatedAt), '中间态 updated_at 不早于受理时刻')

    // 暂时断网：显式查询失败；断网期间确实有请求到达并被拒绝（在恢复之前取证，
    // 不依靠恢复后的授权头条数推断）；失败不解释成付费失败，不自动重发创建。
    booted.fixture.setMode('reject')
    const rejectedBefore = booted.fixture.arrivals.rejected
    let rejectedArrived = false
    let outageError: string | undefined
    const outageDeadline = Date.now() + 15_000
    while (!rejectedArrived && Date.now() <= outageDeadline) {
      const attempt = failureOf(await getBatch('outage'))
      outageError = attempt.text
      rejectedArrived = booted.fixture.arrivals.rejected > rejectedBefore
      if (!rejectedArrived) await new Promise(resolve => setTimeout(resolve, 100))
    }
    assert.ok(rejectedArrived, '断网期间确实发生了到达且被拒绝的失败请求')
    assert.ok(outageError !== undefined && outageError.length > 0, '断网查询得到明确失败')
    assert.equal(booted.fixture.toolCalls.filter(name => name === IMAGE_CREATE).length, createsAtAccept, '断网期间不自动重发创建')
    assert.equal(booted.approvalAsked.length, 1, '断网期间零审批')

    // 恢复：官方 client 的重连惰性启动（下一次调用触发），轮询查询同一受理 id 至 partial 终态。
    booted.fixture.setMode('healthy')
    booted.fixture.batchGetResults.set(batchId, batchPartialFinal(batchId))
    let finalProjection: Record<string, unknown> | undefined
    const recoveryDeadline = Date.now() + 15_000
    while (finalProjection === undefined) {
      if (Date.now() > recoveryDeadline) throw new Error('query did not recover after the outage')
      const retry = await getBatch('recovered')
      if (retry.isError === false) finalProjection = JSON.parse(successText(retry)) as Record<string, unknown>
      else await new Promise(resolve => setTimeout(resolve, 100))
    }
    assert.equal(finalProjection.status, 'partial', '恢复后得到 partial 终态而非回退 running')
    assert.equal(finalProjection.id, batchId, '终态 id 与受理返回一致')
    assert.equal(finalProjection.created_at, acceptCreatedAt, '终态 created_at 与受理时刻一致（同批受理时间不变）')
    assert.equal(finalProjection.succeededCount, 3)
    assert.equal(finalProjection.failedCount, 1)
    assert.equal(finalProjection.unknownCount, 0)
    // 槽位与下标只前进不回退：既有成功槽保持原下标，槽 2 成功后槽 3 的输出下标
    // 从 1 平移到 2（本地作品键必须用 (id,index)，不是 outputIndex）。
    const finalSlots = (finalProjection.items as Array<{ index: number; status: string; outputIndex: number | null }>).map(item => [item.index, item.status, item.outputIndex])
    assert.deepEqual(finalSlots, [[1, 'succeeded', 0], [2, 'succeeded', 1], [3, 'succeeded', 2], [4, 'failed', null]])
    assert.ok(Date.parse(String(finalProjection.updated_at)) >= Date.parse(String(midway.updated_at)), 'updated_at 从中间态到终态单调不减')
    const finalOutputs = finalProjection.outputs as Array<Record<string, unknown>>
    assert.equal(finalOutputs.length, 3)
    for (const output of finalOutputs) assert.deepEqual(Object.keys(output).sort(), ['expires_at', 'format', 'height', 'size', 'type', 'url', 'width'], '每个输出恰七键')

    // 终态之后：无自动重查、无自动重发，审批保持受理时的 1 次。
    const getsAfterFinal = booted.fixture.toolCalls.filter(name => name === 'yootun_media_task_get').length
    await new Promise(resolve => setTimeout(resolve, 300))
    assert.equal(booted.fixture.toolCalls.filter(name => name === 'yootun_media_task_get').length, getsAfterFinal, 'partial 终态后无自动重查')
    assert.equal(booted.fixture.toolCalls.filter(name => name === IMAGE_CREATE).length, createsAtAccept, 'partial 终态后无自动重发')
    assert.equal(booted.approvalAsked.length, 1, '查询全程零审批')
  } finally {
    await shutdown(booted)
  }
})

test('图片批次查询（批次二，经审批的新意图）：running→unknown 终态的计数、输出与错误结构按契约返回，终态后无自动重查重发', async () => {
  // 批次二的受理时刻为 08:40：fixture 实例受理时刻与该批查询投影同源，
  // 同批创建与查询快照的 created_at 一致（§2.3「创建时间为批次受理时刻」）。
  const booted = await boot({ approval: { decide: () => 'allowed-once' }, acceptedCreatedAt: '2026-12-15T08:40:00Z' })
  try {
    await waitFor(() => booted.registeredNames().filter(name => name.startsWith('mcp__yootun-agent__')).length === AGENT_TOOL_NAMES.length, 'initial mount')
    // 经审批受理一批四张（独立新意图，一次审批）；查询使用受理返回的 id。
    const created = await booted.ctx.tools.execute({
      signal: AbortSignal.timeout(10_000),
      agent: approvalAgent(),
      calls: [
        { type: 'tool-call' as const, id: brandString<ToolCallId>('unknown-create'), name: `mcp__yootun-agent__${IMAGE_CREATE}`, arguments: JSON.stringify(imageCreateArgs('test-intent-unknown', 4)) },
      ],
    })
    const accepted = JSON.parse(successText(firstResult(created))) as Record<string, unknown>
    const batchId = String(accepted.id)
    assert.ok(batchId.startsWith('ark_image_batch_'))
    assert.equal(accepted.status, 'queued', '受理状态 queued')
    assert.equal(accepted.requestedCount, 4, '受理返回张数 4')
    const acceptCreatedAt = String(accepted.created_at)
    assert.equal(acceptCreatedAt, '2026-12-15T08:40:00Z', '批次二受理时刻 08:40，与该批查询投影同源')
    assert.equal(Number.isNaN(Date.parse(acceptCreatedAt)), false, '受理 created_at 为可解析的 ISO 8601')
    assert.equal(booted.approvalAsked.length, 1, '受理恰一次审批')
    const getBatch = async (seq: string): Promise<ToolExecutionResult> => firstResult(await booted.ctx.tools.execute({
      signal: AbortSignal.timeout(10_000),
      calls: [
        { type: 'tool-call' as const, id: brandString<ToolCallId>(`unknown-get-${seq}`), name: 'mcp__yootun-agent__yootun_media_task_get', arguments: JSON.stringify({ id: batchId }) },
      ],
    }))

    // running 中间态：1 已成功（下标 0），2、3 运行中，4 已失败。
    booted.fixture.batchGetResults.set(batchId, batchRunningBeforeUnknown(batchId))
    const midway = JSON.parse(successText(await getBatch('midway'))) as Record<string, unknown>
    assert.equal(midway.id, batchId, '中间态 id 与受理返回一致')
    assert.equal(midway.created_at, acceptCreatedAt, '中间态 created_at 与受理时刻一致（同批受理时间不变）')
    assert.equal(midway.status, 'running')
    const midwaySlots = (midway.items as Array<{ index: number; status: string; outputIndex: number | null }>).map(item => [item.index, item.status, item.outputIndex])
    assert.deepEqual(midwaySlots, [[1, 'succeeded', 0], [2, 'running', null], [3, 'running', null], [4, 'failed', null]])
    assert.ok(Date.parse(String(midway.updated_at)) >= Date.parse(acceptCreatedAt), '中间态 updated_at 不早于受理时刻')

    // unknown 终态：1、3 成功（下标 0、1），2 未知，4 失败——未知单算，不并入失败。
    booted.fixture.batchGetResults.set(batchId, batchUnknownFinal(batchId))
    const finalProjection = JSON.parse(successText(await getBatch('final'))) as Record<string, unknown>
    assert.deepEqual(Object.keys(finalProjection).sort(), [...BATCH_PROJECTION_KEYS].sort(), '批次投影顶层键集与正式契约一致')
    assert.equal(finalProjection.id, batchId)
    assert.equal(finalProjection.created_at, acceptCreatedAt, '终态 created_at 与受理时刻一致（同批受理时间不变）')
    assert.equal(finalProjection.status, 'unknown')
    assert.equal(finalProjection.kind, 'image')
    assert.equal(finalProjection.robotId, null)
    assert.equal(finalProjection.channel_status, null)
    assert.equal(finalProjection.result, null)
    assert.equal(finalProjection.requestedCount, 4)
    assert.equal(finalProjection.succeededCount, 2)
    assert.equal(finalProjection.failedCount, 1)
    assert.equal(finalProjection.unknownCount, 1)
    // items 长度恒为 N、按 index 升序；成功项 outputIndex 指向 outputs 下标且无 error，
    // 失败/未知项 outputIndex 为 null 且含 MediaTaskError。
    const items = finalProjection.items as Array<Record<string, unknown>>
    assert.equal(items.length, 4)
    assert.deepEqual(items.map(item => item.index), [1, 2, 3, 4])
    assert.deepEqual(items[0], { index: 1, status: 'succeeded', outputIndex: 0 })
    assert.deepEqual(items[1], { index: 2, status: 'unknown', outputIndex: null, error: { code: 'MEDIA_OUTCOME_UNKNOWN', message: 'Outcome unknown.', retryable: false } })
    assert.deepEqual(items[2], { index: 3, status: 'succeeded', outputIndex: 1 })
    assert.deepEqual(items[3], { index: 4, status: 'failed', outputIndex: null, error: { code: 'MEDIA_RATE_LIMITED', message: 'Rate limited.', retryable: true } })
    // 输出只放成功图、按槽位升序、每项恰七键，成功槽与输出一一对应。
    const outputs = finalProjection.outputs as Array<Record<string, unknown>>
    assert.equal(outputs.length, 2)
    for (const output of outputs) assert.deepEqual(Object.keys(output).sort(), ['expires_at', 'format', 'height', 'size', 'type', 'url', 'width'])
    assert.equal(outputs[0]?.url, 'https://example.invalid/a.png')
    assert.equal(outputs[1]?.url, 'https://example.invalid/c.png')
    assert.ok(Date.parse(String(finalProjection.updated_at)) >= Date.parse(String(midway.updated_at)), 'updated_at 从中间态到终态单调不减')

    // unknown 是停止轮询的终态信号：无自动重查、无自动重发，审批保持受理时的 1 次。
    const getsAfterFinal = booted.fixture.toolCalls.filter(name => name === 'yootun_media_task_get').length
    const createsAfterAccept = booted.fixture.toolCalls.filter(name => name === IMAGE_CREATE).length
    assert.equal(createsAfterAccept, 1)
    await new Promise(resolve => setTimeout(resolve, 300))
    assert.equal(booted.fixture.toolCalls.filter(name => name === 'yootun_media_task_get').length, getsAfterFinal, 'unknown 终态后无自动重查')
    assert.equal(booted.fixture.toolCalls.filter(name => name === IMAGE_CREATE).length, createsAfterAccept, 'unknown 终态后无自动重发创建')
    assert.equal(booted.approvalAsked.length, 1, '查询全程零审批')
  } finally {
    await shutdown(booted)
  }
})

test('卸载后无残留工具、无新增连接', async () => {
  const booted = await boot()
  try {
    await waitFor(() => booted.registeredNames().filter(name => name.startsWith('mcp__yootun-agent__')).length === AGENT_TOOL_NAMES.length, 'initial mount')
    const connectionsBefore = booted.fixture.authorization.length
    await booted.pluginFiber.dispose()
    assert.equal(booted.registeredNames().filter(name => name.startsWith('mcp__yootun-agent__')).length, 0, '卸载后 ctx.tools 无 yootun 工具')
    await new Promise(resolve => setTimeout(resolve, 300))
    assert.equal(booted.fixture.authorization.length, connectionsBefore, '卸载后无重连尝试')
  } finally {
    await shutdown(booted)
  }
})

test('初始连接失败不阻塞插件加载，不伪造工具可用', async () => {
  // 先起 fixture 再关闭，得到一个确定不可达的端口。
  const dead = await startAgentFixture()
  await dead.close()
  process.env.YOOTUN_AGENT_MCP_URL = dead.url
  const booted = await boot({ fixture: dead })
  try {
    await new Promise(resolve => setTimeout(resolve, 400))
    assert.equal(booted.registeredNames().filter(name => name.startsWith('mcp__yootun-agent__')).length, 0, '连接失败时无 yootun 工具（不伪造可用）')
    assert.equal(booted.fixture.authorization.length, 0, '不可达端口零成功连接')
  } finally {
    await shutdown(booted)
  }
})

test('guard 对 serverName 大小写变体同样拒绝', async () => {
  const booted = await boot()
  try {
    await waitFor(() => booted.registeredNames().filter(name => name.startsWith('mcp__yootun-agent__')).length === AGENT_TOOL_NAMES.length, 'initial mount')
    const batch = await booted.ctx.tools.execute({
      signal: AbortSignal.timeout(10_000),
      calls: [
        { type: 'tool-call' as const, id: brandString<ToolCallId>('case-1'), name: 'mcp__Yootun-Workbench__workbench_wx_account_list', arguments: '{}' },
        { type: 'tool-call' as const, id: brandString<ToolCallId>('case-2'), name: 'mcp__YOOTUN-CATALOG__yootun_business_tools_search', arguments: '{}' },
      ],
    })
    assert.equal(batch.results.length, 2)
    for (const outcome of batch.results) assert.equal(outcome.result.isError, true, '大小写变体仍被拒绝')
    assert.equal(booted.fixture.toolCalls.length, 0, '变体调用不到达 Agent 面')
  } finally {
    await shutdown(booted)
  }
})

test('S1：门禁通过后挂载，快照 connecting → connected，count 为登记工具数', async () => {
  const fixture = await startAgentFixture()
  fixture.setMode('hold')
  const booted = await bootSupervisor({ fixture, rebuildBackoffMs: 1000 })
  try {
    await waitFor(() => booted.supervisor.snapshot().state === 'connecting', 'connecting while the fixture holds')
    assert.equal(booted.supervisor.snapshot().attempt, 0)
    fixture.setMode('healthy')
    fixture.release()
    await waitFor(() => booted.supervisor.snapshot().state === 'connected', 'connected after release')
    const snap = booted.supervisor.snapshot()
    assert.equal(snap.count, AGENT_TOOL_NAMES.length, 'count 取官方登记的工具数')
    assert.equal(snap.attempt, 0)
    assert.equal(Number.isNaN(Date.parse(snap.since)), false, 'since 为可解析的 ISO 8601')
    assert.equal(snap.retryAt, undefined, 'connected 无 retryAt')
  } finally {
    await shutdownSupervisor(booted)
  }
})

test('S2：failed 后无事件按退避自愈重建，第二次申请翻倍的延迟', async () => {
  const fixture = await startAgentFixture()
  fixture.setMode('reject')
  const delays = new ControlledDelays()
  const booted = await bootSupervisor({ fixture, rebuildBackoffMs: 1000, random: () => 0.5, reconnect: FAST_FAILED_RECONNECT, delay: delays.scheduler() })
  try {
    await waitFor(() => booted.supervisor.snapshot().state === 'failed', 'first failure exhausts the official attempt budget')
    assert.equal(Number.isNaN(Date.parse(booted.supervisor.snapshot().retryAt ?? 'invalid')), false, 'failed 期间快照带排定的 retryAt')
    assert.deepEqual(delays.requested, [1000], '第一次自愈申请退避基值')

    // 无任何门禁事件：显式触发排定的退避，监督器销毁重建并再次失败。
    const attemptsAfterFirstFailure = booted.fixture.authorization.length
    delays.fireFirst()
    await waitFor(() => booted.supervisor.snapshot().state === 'failed' && delays.requested.length === 2, 'second failure follows the first self-heal rebuild')
    assert.ok(booted.fixture.authorization.length > attemptsAfterFirstFailure, '自愈重建发起过新的连接尝试')
    assert.deepEqual(delays.requested, [1000, 2000], '第二次自愈申请翻倍的延迟（退避倍增）')
  } finally {
    await shutdownSupervisor(booted)
  }
})

test('S3：connected 后退避复位，下一次失败回到基值', async () => {
  const fixture = await startAgentFixture()
  fixture.setMode('reject')
  const delays = new ControlledDelays()
  const booted = await bootSupervisor({ fixture, rebuildBackoffMs: 1000, random: () => 0.5, reconnect: FAST_FAILED_RECONNECT, delay: delays.scheduler() })
  try {
    await waitFor(() => booted.supervisor.snapshot().state === 'failed', 'first failure (backoff at base)')
    assert.deepEqual(delays.requested, [1000], '失败时按退避基值申请')
    fixture.setMode('healthy')
    delays.fireFirst()
    await waitFor(() => booted.supervisor.snapshot().state === 'connected', 'self-heal rebuild connects')
    assert.deepEqual(delays.requested, [1000], 'connected 复位退避，无新申请')
    // 用凭证重建制造下一次失败：该既有路径不触碰退避，失败后的退避值只反映
    // connected 的复位。
    fixture.setMode('reject')
    booted.setKey('rotated-model-key')
    booted.emitCredentialUpdate()
    await waitFor(() => booted.supervisor.snapshot().state === 'failed' && delays.requested.length === 2, 'failure #2 after the credential rebuild')
    assert.deepEqual(delays.requested, [1000, 1000], '复位后下一次失败回到基值而非翻倍值')
  } finally {
    await shutdownSupervisor(booted)
  }
})

test('S4：dispose 清除待触发的重建，不再 mount', async () => {
  const fixture = await startAgentFixture()
  fixture.setMode('reject')
  const delays = new ControlledDelays()
  const booted = await bootSupervisor({ fixture, rebuildBackoffMs: 1000, random: () => 0.5, reconnect: FAST_FAILED_RECONNECT, delay: delays.scheduler() })
  try {
    await waitFor(() => booted.supervisor.snapshot().state === 'failed', 'failure schedules the rebuild')
    assert.equal(delays.pendingCount, 1, 'failed 排定了待触发的重建')
    const attemptsAtDispose = fixture.authorization.length
    await booted.supervisor.dispose()
    assert.equal(delays.pendingCount, 0, 'dispose 取消待触发的重建')
    assert.equal(fixture.authorization.length, attemptsAtDispose, 'dispose 后无新连接尝试')
    assert.equal(booted.registeredNames().filter(name => name.startsWith('mcp__yootun-agent__')).length, 0, 'dispose 后无 yootun 工具')
  } finally {
    await shutdownSupervisor(booted)
  }
})

test('S5：未激活时快照 disabled、attempt 0、零连接', async () => {
  const booted = await bootSupervisor({ access: { setupComplete: false, validationVersion: Number(VALIDATION_VERSION) }, rebuildBackoffMs: 1000 })
  try {
    await new Promise(resolve => setTimeout(resolve, 200))
    const snap = booted.supervisor.snapshot()
    assert.equal(snap.state, 'disabled')
    assert.equal(snap.attempt, 0)
    assert.equal(snap.count, 0)
    assert.equal(snap.retryAt, undefined)
    assert.equal(booted.fixture.authorization.length, 0, 'disabled 零网络')
    assert.equal(booted.registeredNames().filter(name => name.startsWith('mcp__yootun-agent__')).length, 0)
  } finally {
    await shutdownSupervisor(booted)
  }
})

test('S6：状态路由 POST 快照、405/403/503 与空体契约', async () => {
  let snapshot: ManagedMcp.AgentFaceSnapshot = { state: 'connected', attempt: 0, since: '2026-11-26T00:00:00.000Z', count: 3 }
  let disposing = false
  const handler = createAgentStatusRouteHandler(() => 'http://127.0.0.1:1', { snapshot: () => snapshot }, () => disposing)

  const request = statusRequest

  // POST 无体（Desktop 转发剥双头形态）→ 200 快照，字段恰为契约集合。
  const ok = new FakeStatusResponse()
  await handler(request(), ok)
  assert.equal(ok.code, 200)
  const payload = JSON.parse(ok.body) as Record<string, unknown>
  assert.deepEqual(Object.keys(payload).sort(), ['attempt', 'count', 'since', 'state', 'status'])
  assert.equal(payload.status, 'ok')
  assert.equal(payload.state, 'connected')
  assert.equal(payload.count, 3)

  // 显式空对象体同样 200；failed 快照带 retryAt。
  snapshot = { state: 'failed', attempt: 4, since: '2026-11-26T00:00:30.000Z', count: 0, retryAt: '2026-11-26T00:01:00.000Z' }
  const emptyBody = new FakeStatusResponse()
  await handler(request({ body: '{}' }), emptyBody)
  assert.equal(emptyBody.code, 200)
  const failedPayload = JSON.parse(emptyBody.body) as Record<string, unknown>
  assert.deepEqual(Object.keys(failedPayload).sort(), ['attempt', 'count', 'retryAt', 'since', 'state', 'status'])

  // 非 POST → 405。
  const notPost = new FakeStatusResponse()
  await handler(request({ method: 'GET' }), notPost)
  assert.equal(notPost.code, 405)

  // 信任判定：异源 Origin、显式 cross-site、非 loopback → 403（同源 Origin + loopback 已由上文覆盖）。
  for (const untrusted of [
    request({ headers: { origin: 'https://evil.example' } }),
    request({ headers: { origin: 'http://127.0.0.1:1', 'sec-fetch-site': 'cross-site' } }),
    request({ remote: '10.0.0.1' }),
  ]) {
    const denied = new FakeStatusResponse()
    await handler(untrusted, denied)
    assert.equal(denied.code, 403)
  }

  // 卸载中 → 503 plugin_disposing（先于体校验，理由固定）。
  disposing = true
  const disposingRes = new FakeStatusResponse()
  await handler(request({ body: '{"key":"x"}' }), disposingRes)
  assert.equal(disposingRes.code, 503)
  assert.equal((JSON.parse(disposingRes.body) as Record<string, unknown>).reason, 'plugin_disposing')
  disposing = false

  // 体契约：非空对象、非法 JSON、超限体 → 400。
  for (const invalid of [
    request({ body: '{"key":"x"}' }),
    request({ body: 'not-json' }),
    request({ body: `"${'a'.repeat(70 * 1024)}"` }),
  ]) {
    const rejected = new FakeStatusResponse()
    await handler(invalid, rejected)
    assert.equal(rejected.code, 400)
  }

  // permitted 直测：loopback 形态全放行，标记语义与视频号路由对齐。
  assert.equal(permitted(request(), 'http://127.0.0.1:1'), true)
  assert.equal(permitted(request({ headers: { origin: 'http://127.0.0.1:1', 'sec-fetch-site': 'same-origin' } }), 'http://127.0.0.1:1'), true)
  assert.equal(permitted(request({ headers: { origin: 'null' } }), 'http://127.0.0.1:1'), false)
  assert.equal(permitted(request({ remote: '::1' }), 'http://127.0.0.1:1'), true)
})

test('S6：无 webServer 时不注册状态路由且插件照常加载', async () => {
  const booted = await boot()
  try {
    assert.equal(booted.ctx.get('webServer'), undefined, '组合未提供 webServer')
    await waitFor(() => booted.registeredNames().filter(name => name.startsWith('mcp__yootun-agent__')).length === AGENT_TOOL_NAMES.length, 'agent tools registered without a webServer')
    assert.equal(booted.fixture.authorization.length > 0, true, '监督器挂载不受影响')
  } finally {
    await shutdown(booted)
  }
})

test('S7：webServer 晚于插件就绪时，状态路由在其就绪后注册并可响应', async () => {
  const booted = await boot()
  const webServer = new FakeWebServer()
  try {
    await waitFor(() => booted.registeredNames().filter(name => name.startsWith('mcp__yootun-agent__')).length === AGENT_TOOL_NAMES.length, 'agent tools registered before a webServer exists')
    assert.equal(webServer.registered.length, 0)
    booted.ctx.reflect.provide('webServer', webServer)
    await waitFor(() => webServer.registered.length === 1, 'status route registered once the webServer is available')
    const [route] = webServer.registered
    assert.equal(route?.kind, 'exact')
    assert.equal(route?.path, STATUS_PATH)
    const response = new FakeStatusResponse()
    await route?.handler(statusRequest(), response)
    assert.equal(response.code, 200)
    const payload = JSON.parse(response.body) as Record<string, unknown>
    assert.equal(payload.status, 'ok')
    assert.ok(['disabled', 'connecting', 'connected', 'failed', 'waiting-credentials'].includes(payload.state as string))
    assert.equal(webServer.disposed, 0)
  } finally {
    await shutdown(booted)
  }
  assert.equal(webServer.disposed, 1, '插件卸载时路由随之注销')
})

test('S8：webServer 先于插件就绪时，插件加载后随即注册状态路由，origin 取自该实例', async () => {
  const webServer = new FakeWebServer('http://127.0.0.1:4321')
  const booted = await boot({ webServer })
  try {
    await waitFor(() => webServer.registered.length === 1, 'status route registered on the boot-time webServer')
    const [route] = webServer.registered
    assert.equal(route?.path, STATUS_PATH)
    const sameOrigin = new FakeStatusResponse()
    await route?.handler(statusRequest({ headers: { origin: 'http://127.0.0.1:4321' } }), sameOrigin)
    assert.equal(sameOrigin.code, 200)
    const foreign = new FakeStatusResponse()
    await route?.handler(statusRequest({ headers: { origin: 'https://evil.example' } }), foreign)
    assert.equal(foreign.code, 403)
  } finally {
    await shutdown(booted)
  }
})

test('S9：webServer 被替换后，状态路由在旧实例上注销、在新实例上重新注册', async () => {
  const booted = await boot()
  const first = new FakeWebServer('http://127.0.0.1:4321')
  const second = new FakeWebServer('http://127.0.0.1:4322')
  const mount = (server: FakeWebServer) => booted.ctx.plugin({
    name: 'fake-web-server',
    apply: (scope: Context) => { scope.reflect.provide('webServer', server) },
  })
  try {
    const firstFiber = mount(first)
    await waitFor(() => first.registered.length === 1, 'status route registered on the first instance')
    await firstFiber.dispose()
    await waitFor(() => first.disposed === 1, 'status route removed from the first instance')
    assert.equal(second.registered.length, 0)
    mount(second)
    await waitFor(() => second.registered.length === 1, 'status route registered on the replacement instance')
    const [route] = second.registered
    const response = new FakeStatusResponse()
    await route?.handler(statusRequest({ headers: { origin: 'http://127.0.0.1:4322' } }), response)
    assert.equal(response.code, 200, 'origin 取自替换后的实例')
  } finally {
    await shutdown(booted)
  }
})
