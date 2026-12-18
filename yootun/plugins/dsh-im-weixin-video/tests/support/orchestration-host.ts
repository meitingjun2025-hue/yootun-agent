/**
 * 宿主编排集成夹具：真实 preset scope、脚本模型、结构化假 T（受理快照、业务
 * 拒绝开关与任务查询序列）、真实 relay 投递面（官方 `deliveryMessageId` 映射
 * 与 `im/relay` source）、升级版 IM 会话面（get/trigger/agent）与微信网络替
 * 身。固定回复与文件交付经实际 `yootun-text` 渲染器重放断言；IM 发送回执按
 * `sendReceipts` 队列注入，供发送失败与回执不明场景使用。恢复回归可注入落盘
 * 操作域替身（同一目录即同一介质）与共享写主凭据目录，把两套独立完整宿主串
 * 在同一持久化根上。与 `generation-host.ts` 并存：旧 11 步对照与 wx-loop 定
 * 位继续走原夹具，本夹具只服务宿主编排回归。会话面按官方 IM 语义对齐：
 * `sessions.get` 只按会话 id 精确读取（不沿委派链回溯），`sessions.agent` 对
 * 可打开原会话返回 `Promise<Agent>`——记录缺失与换代一律拒绝，agent 未绑定
 * 时挂起在确定性就绪屏障上（bindAgent 放行，宿主清理收场）。仅测试使用。
 * @module
 */
import { mkdtemp, mkdir, readFile, readdir, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {
  ImActivity,
  ImDelivery,
  ImMediaFileItem,
  ImMessage,
  ImSegment,
  ImSendResult,
  ImSessionRecord,
} from '@deepseek-ai/dsh-im'
import { HarnessError, MessageId, createUserMessage, type ContentBlock, type StreamChunk, type ToolCallId, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { imageOffloadProjection } from '@deepseek-ai/dsh-compaction-image-offload/projection'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import AgentPresetRegistry, { type PresetDefinition } from '@deepseek-ai/dsh-agent-preset-registry'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import ApprovalService, { setApprovalPolicy } from '@deepseek-ai/dsh-user-approval'
import { createRenderer } from '../../../dsh-im-output-text/src/index.ts'
import { apply as applyWeixinVideoPlugin } from '../../src/index.ts'
import { relayUserMessageIdOf } from '../../src/intake.ts'
import type { OperationEnvelope } from '../../src/recovery.ts'
import type { ToolsConfig } from '../../src/config.ts'
import {
  GenerationHost,
  ScriptedAdapter,
  chat,
  createToolName,
  getToolName,
  presetId,
  probePresetId,
  publicUrl,
  provideSyntheticDomain,
  SyntheticOperationDomain,
  withTestDshHome,
  recordWorkflowResults,
  type GenerationHarness,
  type MountGenerationOptions,
} from './generation-host.ts'
import { validPolicyRoleConfig } from './config.ts'

/** 判定本夹具假 TOS 授权 URL 的前缀；授权载荷来自继承的 Workbench 替身。 */
const TOS_PUT_PREFIX = 'https://tos.example.test/presigned-put'

/**
 * 宿主编排夹具的结构化假依赖：继承旧夹具的暂存与记录面，覆写 IM 服务为真实
 * relay 投递与 trigger/agent 会话面，覆写发送记录补齐目标聊天，并持有后台交付
 * 的完成信号与假创建工具的故障开关。
 */
export class OrchestrationHost extends GenerationHost {
  /** 各会话的最新触发消息；确认授权的发送者参照从这里读取。 */
  readonly triggers = new Map<string, ImMessage>()
  /** 绑定的生产 Agent；升级 IM 会话面的 `agent` 成员从这里解析。 */
  readonly relayAgents = new Map<string, Agent>()
  /** `sessions.agent` 的按序调用记录；启动恢复与交付解析执行面的观察面。 */
  readonly agentRequests: string[] = []
  /** `sessions.agent` 首次被调用时 resolve；启动恢复接线的确定性观察点。 */
  readonly agentRequested = Promise.withResolvers<void>()
  /** 预置的宿主会话记录；bindAgent 以它为准登记，供换代等恢复对照固定身份。 */
  readonly seededRecords = new Map<string, ImSessionRecord>()
  /** 宿主发送满 {@link OrchestrationHost.sentCompleteAt} 条且回执 settle 后 resolve；等待后台交付完成。 */
  readonly completed = Promise.withResolvers<void>()
  /** 宿主发送记录：旧记录不含 chat 字段，这里补齐目标聊天便于归属断言。 */
  override readonly sent: Array<{ chat: unknown; content: unknown; options: Record<string, unknown> }> = []
  /** `sent` 达到该数量即 resolve completed；默认完整交付的五条。 */
  sentCompleteAt = 5
  /** 置位后假创建工具抛出传输错误；结果不明的错误场景用它注入。 */
  breakCreate = false
  /** 置位后假创建工具抛出该结构化业务码的拒绝；零副作用拒绝场景用它注入。 */
  createErrorCode?: string
  /** 按调用顺序弹出的 IM 发送回执；耗尽后回落 `confirmed`，供发送失败与回执不明场景注入。 */
  readonly sendReceipts: ImSendResult[] = []
  holdNextSend?: (() => Promise<void>) | undefined
  /**
   * 置位后假 get 工具的第 n 次读按它取任务状态；返回 undefined 或缺席时回落
   * 既有 queued→running→succeeded 序列。进度固化场景用它把单次查询推进到指
   * 定终态；主验脚本整行替换状态行后本钩子缺席，默认序列不变。
   */
  nextTaskStatus?: (reads: number) => 'queued' | 'running' | 'succeeded' | 'failed'
  /** 置位后首个 TOS PUT 在记录载荷后挂起，等待 {@link OrchestrationHost.releasePut}；供取消场景注入。 */
  holdFirstPut = false
  /** 首个挂起的 PUT 已进入并记录载荷时 resolve；测试在此等待后再取消 agent。 */
  readonly putStarted = Promise.withResolvers<void>()
  /** 释放挂起的 PUT；未中止时按原上传继续。 */
  readonly releasePut = Promise.withResolvers<void>()
  /** 挂起 PUT 携带的上传中止信号；尚未挂起或非挂起上传时为 undefined。 */
  putSignal: AbortSignal | undefined
  /** 置位后 `sessions.agent` 的解析挂起直到 releaseAgentResolution；在途换代用例的确定性介入点。 */
  #agentHold: PromiseWithResolvers<void> | undefined
  /** 会话已登记而 agent 未绑定时的就绪屏障，按会话 id 分组；bindAgent 逐组放行。 */
  readonly #agentWaiters = new Map<string, Set<PromiseWithResolvers<Agent>>>()

  /**
   * 把生产 agent 绑定为其 IM 会话记录对应的投递目标，并登记进 relay 投递面。
   * 预置记录（{@link OrchestrationHost.seededRecords}）或装配前已登记的会话记
   * 录在场时以它为准登记宿主记录与主绑定，装配期恢复面读到的就是持久化身份，
   * 不以 bindAgent 重新合成的同值记录替代；两者都缺席时按旧夹具语义合成。绑定
   * 完成即放行该会话的就绪屏障等待。
   * @param agent - 本 harness 内挂载的生产 agent。
   * @param sessionId - 稳定 IM 会话标识；缺省使用 agent 会话 id。
   * @returns nothing。
   */
  override bindAgent(agent: Agent, sessionId = String(agent.session.id)): void {
    const seeded = this.seededRecords.get(sessionId) ?? this.sessionRecords.get(sessionId)
    if (seeded !== undefined) {
      const home = seeded.bindings.find(binding => binding.home === true)?.chat
      assert.ok(home !== undefined, 'seeded session record carries a home binding')
      this.sessionChats.set(sessionId, home)
      this.sessionRecords.set(sessionId, seeded)
    } else {
      super.bindAgent(agent, sessionId)
    }
    this.relayAgents.set(sessionId, agent)
    const waiters = this.#agentWaiters.get(sessionId)
    if (waiters !== undefined) {
      this.#agentWaiters.delete(sessionId)
      for (const waiter of waiters) waiter.resolve(agent)
    }
  }

  /**
   * 置位 agent 解析屏障：此后 `sessions.agent` 的解析挂起，直到
   * {@link OrchestrationHost.releaseAgentResolution}。用于在 agent 获取在途
   * 期间确定性地注入换代等变化，不靠时序等待。
   * @returns nothing。
   */
  holdAgentResolution(): void {
    if (this.#agentHold !== undefined) return
    const hold = Promise.withResolvers<void>()
    // 置位时自附 noop 消费：cleanup 收场的拒绝不因尚无调用方而成为未处理拒绝；
    // 真实等待方（sessions.agent 内部）另行 await 同一 promise。
    hold.promise.catch(() => {})
    this.#agentHold = hold
  }

  /**
   * 放行 {@link OrchestrationHost.holdAgentResolution} 置位的屏障；幂等。
   * @returns nothing。
   */
  releaseAgentResolution(): void {
    this.#agentHold?.resolve()
    this.#agentHold = undefined
  }

  /**
   * 结算全部未决的 agent 屏障：屏障上的解析（含置位的解析屏障）以确定性错误
   * 拒绝，挂起方按各自口径回落或放弃，不跨宿主清理悬挂。宿主清理时调用。
   * @returns nothing。
   */
  settleAgentWaiters(): void {
    this.#agentHold?.reject(new Error('the orchestration host was disposed while an agent resolution was held'))
    this.#agentHold = undefined
    for (const waiters of this.#agentWaiters.values()) {
      for (const waiter of waiters) waiter.reject(new Error('the orchestration host was disposed while an agent was pending'))
    }
    this.#agentWaiters.clear()
  }

  /**
   * 会话已登记而 agent 未绑定时的就绪屏障；bindAgent 该会话时放行全部等待，
   * 返回绑定后的 agent。宿主清理经 {@link OrchestrationHost.settleAgentWaiters}
   * 拒绝未决等待。
   * @param sessionId - 稳定 IM 会话标识。
   * @returns 就绪后的 agent。
   */
  #agentReady(sessionId: string): Promise<Agent> {
    const waiter = Promise.withResolvers<Agent>()
    const waiters = this.#agentWaiters.get(sessionId) ?? new Set()
    waiters.add(waiter)
    this.#agentWaiters.set(sessionId, waiters)
    return waiter.promise
  }

  /**
   * Build the IM service fake consumed through `ctx.im`：投递按官方实现构造
   * relay 用户消息（`im-` 前缀映射 id），followup 记录 trigger，agent 成员供
   * 后台交付解析当前代执行者。
   * @returns structured IM facade。
   */
  override imService(): unknown {
    const host = this
    return {
      send: async (target: unknown, content: unknown, options: Record<string, unknown>) => {
        host.sent.push({ chat: target, content, options })
        const hold = host.holdNextSend
        host.holdNextSend = undefined
        if (hold) await hold()
        const threshold = host.sent.length >= host.sentCompleteAt
        const receipt = host.sendReceipts.shift()
        const finalReceipt = receipt ?? { status: 'confirmed' as const }
        if (threshold) {
          // completed 在本条回执 settle 之后放行：生产拿到回执的结算延续（分件
          // 落盘）由此排在 completed 放行之前或与之同段，等待方再经落盘域排空
          // 屏障等到真实结算，不在回执交付前提前通过。
          void Promise.resolve(finalReceipt).then(() => { host.completed.resolve() })
        }
        return finalReceipt
      },
      sessions: {
        of: (sessionId: string) => host.sessionRecords.get(sessionId),
        get: (keyOrId: string) => host.sessionRecords.get(String(keyOrId)),
        trigger: (sessionId: SessionId) => host.triggers.get(String(sessionId)),
        agent: async (sessionId: SessionId) => {
          const id = String(sessionId)
          host.agentRequests.push(id)
          host.agentRequested.resolve()
          const initial = host.sessionRecords.get(id)
          if (initial === undefined) throw new Error(`No IM session ${id} is hosted.`)
          const hold = host.#agentHold
          if (hold !== undefined) await hold.promise
          else if (host.relayAgents.get(id) === undefined) await host.#agentReady(id)
          // 屏障放行后按官方口径重读：会话在获取期间被换代替换时拒绝，不返回旧代执行者。
          if (host.sessionRecords.get(id) !== initial) throw new Error(`IM session ${id} was replaced by a reset.`)
          const agent = host.relayAgents.get(id)
          if (agent === undefined) throw new Error(`IM session ${id} is hosted but has no agent.`)
          return agent
        },
        deliver: async (sessionId: unknown, delivery: ImDelivery): Promise<void> => {
          const target = host.relayAgents.get(String(sessionId))
          assert.ok(target !== undefined, 'delivery arrived before bindAgent')
          const blocks = blocksOf(delivery.content)
          const first = blocks[0]
          const text = first !== undefined && first.type === 'text' ? first.text : ''
          host.deliveries.push({ id: delivery.id, mode: delivery.mode, text })
          const message: UserMessage = {
            id: MessageId(relayUserMessageIdOf(String(sessionId), delivery.id)),
            role: 'user',
            content: blocks,
            source: { kind: 'im', form: 'relay' },
          }
          if (delivery.mode !== 'inject' && delivery.trigger !== undefined) {
            host.triggers.set(String(sessionId), delivery.trigger)
          }
          if (delivery.mode === 'followup') target.followup(message)
          else if (delivery.mode === 'inject') target.inject(message)
          else assert.fail(`unsupported delivery mode: ${String(delivery.mode)}`)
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
}

/**
 * Install a global fetch double for TOS PUT and generated-video download.
 * @param host - recorded fake dependencies.
 * @returns restore function.
 */
function installOrchestrationFetchDouble(host: OrchestrationHost): () => void {
  const original = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url.startsWith(TOS_PUT_PREFIX)) {
      const body = init?.body
      assert.ok(body instanceof Blob)
      host.putSizes.push(body.size)
      if (host.holdFirstPut) {
        host.holdFirstPut = false
        host.putSignal = init?.signal ?? undefined
        host.putStarted.resolve()
        await host.releasePut.promise
        host.putSignal?.throwIfAborted()
      }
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
 * 结构化假 T 的受理快照：与真实创建出参同形（`structuredContent` 载荷），
 * `parseAcceptedCreation` 按生产校验读取。
 * @returns 受理快照对象。
 */
function acceptedSnapshotOf(): Record<string, JsonValue> {
  return {
    id: 'task-1',
    kind: 'video',
    status: 'queued',
    robotId: 'bot-1',
    channel: 'ark',
    created_at: '2026-12-15T00:00:00Z',
    idempotentReplay: false,
    robotQuota: { balance: 2 },
    outputs: [],
  }
}

/**
 * 判断投递内容是否是完整消息列表；本夹具的投递只携带预格式化文本块。
 * @param content - IM 投递契约允许的内容联合。
 * @returns 预格式化内容块；完整消息列表按夹具约定拒绝。
 */
function blocksOf(content: ImDelivery['content']): readonly ContentBlock[] {
  const first = content[0]
  assert.ok(first !== undefined && 'type' in first, 'orchestration deliveries carry preformatted blocks only')
  return content as readonly ContentBlock[]
}

/**
 * Build the structured fake create tool: records the call and returns the
 * accepted snapshot; `breakCreate` injects a transport failure and
 * `createErrorCode` a zero-side-effect business rejection.
 * @param host - recorded fake dependencies.
 * @returns registry-ready tool definition.
 */
function createStructuredTool(host: OrchestrationHost): ReturnType<typeof defineTool> {
  return defineTool({
    name: createToolName,
    description: 'Create a fake video task.',
    parameters: {},
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async args => {
      host.mcpCalls.push({ name: createToolName, args })
      if (host.breakCreate) throw new Error('simulated transport failure')
      if (host.createErrorCode !== undefined) throw new HarnessError('media generation was rejected by the fake service', host.createErrorCode)
      return { structuredContent: acceptedSnapshotOf(), content: [] }
    },
  })
}

/**
 * Build the structured fake get tool: the first three calls replay
 * queued → running → succeeded with the final call carrying the video output.
 * @param host - recorded fake dependencies.
 * @returns registry-ready tool definition.
 */
function getStructuredTool(host: OrchestrationHost): ReturnType<typeof defineTool> {
  return defineTool({
    name: getToolName,
    description: 'Read a fake video task.',
    parameters: {},
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async args => {
      host.mcpCalls.push({ name: getToolName, args })
      const reads = host.mcpCalls.filter(call => call.name === getToolName).length
      const status = reads >= 3 ? 'succeeded' : reads === 2 ? 'running' : 'queued'
      const injected = host.nextTaskStatus?.(reads)
      const effective = injected ?? status
      return {
        structuredContent: {
          ...acceptedSnapshotOf(),
          status: effective,
          ...(effective === 'succeeded' ? { outputs: [{ type: 'video', url: publicUrl, expires_at: null }] } : {}),
        },
        content: [],
      }
    },
  })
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
 * Mount the real preset registry and register the special tools preset plus an
 * empty standard probe preset.
 * @param ctx - test-owned root context.
 * @param config - tools-role plugin configuration.
 * @returns preset disposer to await during cleanup.
 */
async function mountOrchestrationPresets(ctx: Context, config: ToolsConfig): Promise<() => Promise<void>> {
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
async function openOrchestrationAgent(ctx: Context, agentPreset: string, id: string, workspace: string): Promise<Agent> {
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
              await new Promise(ready => setTimeout(ready, 5))
            }
          }
        }
      }
    },
    meta: { cwd: workspace, agentPreset },
  })
  return handle.agent
}

/** 宿主编排夹具的装配选项：旧夹具选项之外增加共享凭据目录与落盘操作域。 */
export interface OrchestrationMountOptions extends MountGenerationOptions {
  /**
   * 覆盖写主凭据目录；缺席时夹具自建临时目录并在 cleanup 删除。跨宿主恢复回归
   * 的每套宿主传独立目录，按受理顺序取得与释放凭据。
   */
  readonly leaseHome?: string
  /**
   * 覆盖操作存储域替身；缺席时用内存域。跨宿主恢复回归传落盘域：装配前从共享
   * 目录重读全部行，两套宿主指向同一目录即为同一介质。
   */
  readonly operationDomain?: PersistedOperationDomain
}

/**
 * Mount real loader, preset registry, policy, tool services and approval with
 * the structured fake T tools, then create one special-preset production agent.
 * @param config - tools-role plugin configuration.
 * @param host - orchestration fake dependencies.
 * @param id - stable agent/session identity.
 * @param options - mount options forwarded to the policy role; shared lease
 * home and persisted operation domain serve the resume fixtures.
 * @returns the mounted harness.
 */
export async function mountOrchestrationHarness(
  config: ToolsConfig,
  host: OrchestrationHost,
  id = 'orchestration',
  options: OrchestrationMountOptions = {},
): Promise<GenerationHarness> {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  if (!ctx.sessions.messageProjections.some(projection => projection.type === 'image/offload')) ctx.sessions.registerMessageProjection(imageOffloadProjection)
  await ctx.plugin(ApprovalService)
  ctx.provide('im', host.imService())
  ctx.provide('yootunWorkbench', host.workbenchService())
  const restoreFetch = installOrchestrationFetchDouble(host)
  // 合法域装配：操作账本持久化经测试域替身——默认内存域，恢复回归注入落盘域
  // （装配前从共享介质重读，验证新宿主不继承旧宿主内存对象）；写主凭据缺省落
  // 在夹具私有目录。
  if (options.operationDomain === undefined) {
    provideSyntheticDomain(ctx, new SyntheticOperationDomain())
  } else {
    await options.operationDomain.reload()
    providePersistedOperationDomain(ctx, options.operationDomain)
  }
  const leaseRoot = options.leaseHome ?? await mkdtemp(join(tmpdir(), 'weixin-video-writer-'))
  await withTestDshHome(leaseRoot, async () => {
    await applyWeixinVideoPlugin(ctx, options.policyConfig ?? validPolicyRoleConfig())
  })
  for (const tool of [createStructuredTool(host), getStructuredTool(host)]) ctx.tools.register(tool)
  const adapter = new ScriptedAdapter([])
  ctx.llm.registerAdapter(['mock'], adapter)
  const disposePresets = await mountOrchestrationPresets(ctx, config)
  await ctx.plugin(AgentLoop)
  const workspaces: string[] = []
  const openSessionAgent = async (sessionId: string): Promise<Agent> => {
    const workspace = await mkdtemp(join(tmpdir(), 'workflow-workspace-'))
    workspaces.push(workspace)
    const agent = await openOrchestrationAgent(ctx, presetId, sessionId, workspace)
    host.bindAgent(agent, sessionId)
    return agent
  }
  const agent = await openSessionAgent(id)
  setApprovalPolicy(agent.session, 'ask')
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec.name === createToolName) return { kind: 'ask', reason: 'video generation requires approval' }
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
      host.settleAgentWaiters()
      await ctx.fiber.dispose()
      await disposePresets()
      restoreFetch()
      await Promise.all(workspaces.map(workspace => rm(workspace, { recursive: true, force: true })))
      if (options.leaseHome === undefined) await rm(leaseRoot, { recursive: true, force: true })
    },
  }
}

/**
 * Create and clean one orchestration harness.
 * @param config - tools-role plugin configuration.
 * @param id - stable agent/session identity.
 * @param options - mount options forwarded to the harness.
 * @returns host, harness and cleanup.
 */
export async function createOrchestrationFixture(
  config: ToolsConfig,
  id = 'orchestration',
  options: OrchestrationMountOptions = {},
): Promise<{ host: OrchestrationHost; harness: GenerationHarness; cleanup: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), 'workflow-orchestration-'))
  const host = new OrchestrationHost(root)
  const harness = await mountOrchestrationHarness(config, host, id, options)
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
 * 行键的文件名安全形态：操作行的意图 id（UUID）、清扫防重摘要键与草稿行键
 * （`draft:` 前缀 + encodeURIComponent 会话 id + 代次，与操作行同表共存）都在
 * 内。字符集即 encodeURIComponent 的保留字母加 `%` 转义与 `:` 分隔符，不含路
 * 径分隔符，任何匹配键都拼不出根目录之外的路径；越界键按测试装配错误拒绝。
 */
const OPERATION_KEY_RE = /^[A-Za-z0-9_.~!*'():%-]+$/

/**
 * 落盘持久化的操作域替身：每行一个 JSON 文档落在共享目录，跨宿主实例共享同一
 * 介质。{@link PersistedOperationDomain.reload} 从磁盘重读全部行——重开宿主的
 * 替身不继承旧宿主的任何内存对象；`put`/`delete` 同步更新镜像并经临时文件原子
 * 落盘，读写面与内存域替身同形，供 `openOperationPersister` 按 `table`/`close`
 * 成员消费。仅测试使用；真实 JSON 后端的跨进程语义由主线程独立验收。
 */
export class PersistedOperationDomain {
  readonly #root: string
  readonly #rows = new Map<string, OperationEnvelope>()
  #closed = false
  /** 在途介质写计数；归零时放行 {@link PersistedOperationDomain.quiesce} 的等待。 */
  #pendingWrites = 0
  /** 在途写归零时 resolve 的换代信号；下次写从归零转入在途时重置。 */
  #writeIdle = Promise.withResolvers<void>()

  /**
   * @param root - 行文档目录；两套宿主实例传入同一目录即为同一介质。
   */
  constructor(root: string) {
    this.#root = root
  }

  /**
   * 从共享目录重读全部行，替换内存镜像；目录缺失按空表，`.json` 之外的文件
   * （如中断的 `.tmp` 残件）跳过，信封缺 `payload` 成员时按介质损坏拒绝。
   * @returns nothing。
   */
  async reload(): Promise<void> {
    this.#assertOpen()
    this.#rows.clear()
    const names = await readdir(this.#root).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [] as string[]
      throw error
    })
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      const raw = await readFile(join(this.#root, name), 'utf8')
      const parsed: unknown = JSON.parse(raw)
      if (typeof parsed !== 'object' || parsed === null || !('payload' in parsed)) {
        throw new Error(`persisted operation row '${name}' is not an operation envelope`)
      }
      this.#rows.set(name.slice(0, -'.json'.length), parsed as OperationEnvelope)
    }
  }

  /**
   * 返回 `sessions` 表替身；句柄稳定，行存取直落共享目录并以镜像服务同步读。
   * 成员面与官方 `KvTable` 的消费语义一致：`entries` 是快照迭代器，`update`
   * 是读改写（缺行拒绝），`put`/`delete` 原子落盘。
   * @returns 表成员面，与内存域替身同形。
   */
  table(): {
    entries: () => IterableIterator<[string, OperationEnvelope]>
    get: (key: string) => OperationEnvelope | undefined
    put: (key: string, value: OperationEnvelope) => Promise<void>
    delete: (key: string) => Promise<boolean>
    update: (key: string, fn: (current: OperationEnvelope) => OperationEnvelope) => Promise<OperationEnvelope>
  } {
    const domain = this
    return {
      entries: () => domain.#snapshotEntries(),
      get: key => {
        domain.#assertOpen()
        return domain.#rows.get(key)
      },
      put: async (key, value) => {
        domain.#assertOpen()
        domain.#beginWrite()
        try {
          await domain.#writeRow(key, value)
          domain.#rows.set(key, value)
        } finally {
          domain.#endWrite()
        }
      },
      delete: async key => {
        domain.#assertOpen()
        domain.#beginWrite()
        try {
          const existed = domain.#rows.delete(key)
          await unlink(domain.#fileOf(key)).catch((error: unknown) => {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
          })
          return existed
        } finally {
          domain.#endWrite()
        }
      },
      update: async (key, fn) => {
        domain.#assertOpen()
        const current = domain.#rows.get(key)
        if (current === undefined) throw new Error(`the persisted operation domain has no record '${key}' to update`)
        domain.#beginWrite()
        try {
          const next = fn(current)
          await domain.#writeRow(key, next)
          domain.#rows.set(key, next)
          return next
        } finally {
          domain.#endWrite()
        }
      },
    }
  }

  /** 关闭域：幂等，关闭后镜像清空、读写一律抛错。 */
  async close(): Promise<void> {
    this.#closed = true
    this.#rows.clear()
  }

  /** 记一次在途写；从归零转入在途时重置排空信号。 */
  #beginWrite(): void {
    if (this.#pendingWrites === 0) this.#writeIdle = Promise.withResolvers<void>()
    this.#pendingWrites += 1
  }

  /** 结束一次在途写；计数归零即放行排空等待。 */
  #endWrite(): void {
    this.#pendingWrites -= 1
    if (this.#pendingWrites === 0) this.#writeIdle.resolve()
  }

  /**
   * 排空屏障：等待全部在途介质写完成，且此后一轮宏任务内无新写才开始——同一
   * 结算链的下一笔写隔生产微任务边界，一轮让出足以让它进入在途。调用点必须
   * 放在业务屏障（如 completed）之后、且被等待的写链已经或必然启动；写链尚未
   * 启动时本屏障即时返回，不构成等待。事件等待，不轮询、不定时延。
   */
  async quiesce(): Promise<void> {
    for (;;) {
      await new Promise(resolve => setImmediate(resolve))
      if (this.#pendingWrites === 0) return
      const idle = this.#writeIdle
      if (this.#pendingWrites === 0) continue
      await idle.promise
    }
  }

  /** 行文档路径；目录名即行键加 `.json` 后缀。 */
  #fileOf(key: string): string {
    return join(this.#root, `${key}.json`)
  }

  /** 镜像的快照迭代器；迭代期间落地的新写不进入本次遍历。 */
  #snapshotEntries(): IterableIterator<[string, OperationEnvelope]> {
    this.#assertOpen()
    return ([...this.#rows.entries()] as [string, OperationEnvelope][])[Symbol.iterator]()
  }

  /** 经临时文件原子替换地写出一行；写盘成功后再进镜像由 `table().put` 负责。 */
  async #writeRow(key: string, value: OperationEnvelope): Promise<void> {
    assert.ok(OPERATION_KEY_RE.test(key), `operation row key is not a safe file name: ${key}`)
    await mkdir(this.#root, { recursive: true })
    const file = this.#fileOf(key)
    const temp = `${file}.tmp`
    await writeFile(temp, JSON.stringify(value), 'utf8')
    await rename(temp, file)
  }

  #assertOpen(): void {
    if (this.#closed) throw new Error('the persisted operation domain is closed')
  }
}

/**
 * 以落盘域替身提供 `storageDomain` 服务：装配层 `open` 直接返回已重读的替身。
 * 服务名经宽签名通道注入，值仍满足生产调用面的成员契约——与
 * `provideSyntheticDomain` 同一手法的落盘变体。
 * @param ctx - 测试持有的根上下文。
 * @param domain - 已从共享介质重读的落盘域。
 * @returns nothing。
 */
export function providePersistedOperationDomain(ctx: Context, domain: PersistedOperationDomain): void {
  const facility = { open: async () => domain }
  // Cordis 为类型面之外的服务名保留宽签名通道；合成替身经它注入。
  const serviceName: string = 'storageDomain'
  ctx.provide(serviceName, facility)
}

/**
 * 构造一条真实 relay 用户消息：id 按官方投递实现映射，source 标记 IM relay。
 * @param sessionId - 托管会话 id。
 * @param deliveryId - 投递幂等键（真实消息键）。
 * @param text - 消息正文。
 * @returns 可直接 followup/inject 的用户消息。
 */
export function relayUserMessage(sessionId: string, deliveryId: string, text: string): UserMessage {
  return {
    id: MessageId(relayUserMessageIdOf(sessionId, deliveryId)),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'im', form: 'relay' },
  }
}

/**
 * 模拟路由投递一张图片：策略裁决 collect、登记到达、relay 注入 inbox、补全
 * 登记并写入收集账本。
 * @param harness - 已挂载的 orchestration 夹具。
 * @param message - 模拟 router 已写入的图片消息。
 * @param agent - 接收渲染文本与登记该图片的 agent。
 * @returns nothing。
 */
export async function collectRelayImage(harness: GenerationHarness, message: ImMessage, agent: Agent = harness.agent): Promise<void> {
  const policy = harness.ctx.get('yootunImPresetPolicy')
  assert.ok(policy?.intakeModeFor !== undefined)
  assert.ok(policy.intakeArrival !== undefined)
  assert.ok(policy.intakeCollected !== undefined)
  const owned = { sessionId: agent.session.id, agentPreset: presetId }
  assert.equal(await policy.intakeModeFor(owned, message), 'collect')
  const admitted = policy.intakeArrival(owned, message)
  assert.ok(admitted !== undefined, 'orchestration intake must register image arrivals')
  agent.inject(relayUserMessage(String(agent.session.id), message.key, message.text ?? ''))
  admitted.complete()
  await policy.intakeCollected(agent.session.id, message)
}

/**
 * 模拟路由投递一条文字消息：策略裁决 deliver、登记到达、经假 IM 的真实投递
 * 链 followup（trigger 随投递登记）、补全登记。投递的 relay 消息 id 映射自
 * 消息键，与生产 `event.deliver` 的默认口径一致。
 * @param harness - 已挂载的 orchestration 夹具。
 * @param host - orchestration 假依赖。
 * @param message - 尚未投递的文字消息。
 * @param agent - 接收投递的 agent。
 * @returns nothing。
 */
export async function deliverRelayText(
  harness: GenerationHarness,
  host: OrchestrationHost,
  message: ImMessage,
  agent: Agent = harness.agent,
): Promise<void> {
  const policy = harness.ctx.get('yootunImPresetPolicy')
  assert.ok(policy?.intakeModeFor !== undefined)
  assert.ok(policy.intakeArrival !== undefined)
  const owned = { sessionId: agent.session.id, agentPreset: presetId }
  assert.equal(await policy.intakeModeFor(owned, message), 'deliver')
  const admitted = policy.intakeArrival(owned, message)
  assert.ok(admitted !== undefined, 'orchestration intake must register text arrivals')
  const sessionId = String(agent.session.id)
  const im = host.imService() as { sessions: { deliver(target: string, delivery: ImDelivery): Promise<void> } }
  await im.sessions.deliver(sessionId, {
    id: message.key,
    mode: 'followup',
    content: [{ type: 'text', text: message.text ?? '' }],
    trigger: message,
  })
  admitted.complete()
}

/**
 * 最后一轮的渲染投影：两态发送计数、全部正文，以及按官方事件推导的活动终态
 * 与工具段状态。终态映射与官方 `ImActivityTracker.settle` 同口径：`turn/end`
 * 的 `aborted` 投影 `cancelled`、`error` 投影 `error` 并携带错误文本、其余投影
 * `done`；工具段按同 `callId` 的 `tool/result` 回执 `isError` 投影，不把工具
 * 错误或取消轮无条件伪造为 `done`。
 */
export interface RenderedTurnProjection {
  /** showTools 关/开两态各自的发送次数。 */
  readonly sentCounts: [number, number]
  /** 两态发送的全部正文。 */
  readonly texts: string[]
  /** `turn/end` 原因推导的活动终态。 */
  readonly status: ImActivity['status']
  /** 终态为 `error` 时的错误文本；其余终态缺席。 */
  readonly error?: string
  /** 各工具调用段按回执投影的状态，按声明顺序。 */
  readonly toolStatuses: Array<Extract<ImSegment, { kind: 'tool' }>['status']>
}

/**
 * 从会话日志构造最后一轮的渲染活动快照，并用实际 `yootun-text` 渲染器重放两
 * 种 showTools 配置。
 * @param agent - 生产 agent。
 * @param sessionRecord - 会话宿主记录。
 * @returns showTools 关/开两态各自的发送次数、全部正文与官方口径的终态投影。
 */
export async function renderLastTurn(agent: Agent, sessionRecord: ImSessionRecord): Promise<RenderedTurnProjection> {
  const events = agent.session.snapshotEvents()
  const begin = events.findLastIndex(event => event.type === 'turn/start')
  assert.ok(begin >= 0, 'session log has no turn boundary')
  const receiptErrors = new Map<string, boolean>()
  let reason: { kind: string; message?: string } | undefined
  const turnEvents = events.slice(begin + 1)
  for (const event of turnEvents) {
    if (event.type === 'tool/result') {
      receiptErrors.set(String(event.data.message.toolCallId), event.data.message.isError === true)
    } else if (event.type === 'turn/end') {
      reason = event.data.reason.kind === 'error'
        ? { kind: 'error', message: event.data.reason.error.message }
        : { kind: event.data.reason.kind }
    }
  }
  const segments: ImSegment[] = []
  for (const event of turnEvents) {
    if (event.type !== 'assistant/message') continue
    for (const block of event.data.message.content) {
      if (block.type === 'tool-call') {
        segments.push({ kind: 'tool', callId: block.id, name: block.name, args: block.arguments, status: receiptErrors.get(String(block.id)) === true ? 'error' : 'done' })
      } else if (block.type === 'text' && block.text.trim() !== '') {
        segments.push({ kind: 'text', text: block.text })
      }
    }
  }
  const status: ImActivity['status'] = reason?.kind === 'aborted' ? 'cancelled' : reason?.kind === 'error' ? 'error' : 'done'
  const activity: ImActivity = {
    session: sessionRecord,
    turn: 0,
    status,
    segments,
    startedAt: 0,
    updatedAt: 0,
    ...(status === 'error' && reason?.message !== undefined ? { error: reason.message } : {}),
  }
  const sentCounts: [number, number] = [0, 0]
  const texts: string[] = []
  for (const showTools of [false, true] as const) {
    const output = createRenderer({ locale: 'zh', showTools, sanitizeErrorPresets: ['yootun-weixin-video'] }).begin(activity, {
      chat,
      stream: async () => { throw new Error('stream is not exercised by the text renderer') },
      send: async content => {
        texts.push(JSON.stringify(content))
        return { status: 'confirmed' }
      },
    })
    await output.end(activity)
    sentCounts[showTools ? 1 : 0] = texts.length
  }
  const [plainCount, withToolsCount] = sentCounts
  return {
    sentCounts: [plainCount, withToolsCount - plainCount],
    texts,
    status,
    ...(status === 'error' && reason?.message !== undefined ? { error: reason.message } : {}),
    toolStatuses: segments.filter((segment): segment is Extract<ImSegment, { kind: 'tool' }> => segment.kind === 'tool').map(segment => segment.status),
  }
}

/**
 * 构造一条经 `tools/post-execute` 附加的合成用户上下文消息；与官方注入面同构
 * （`source.kind === 'user'`）。
 * @param text - 上下文正文。
 * @returns 可附进 `additionalContexts` 的用户消息。
 */
export function additionalContextMessage(text: string): UserMessage {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

/**
 * 构造一个模型响应：先输出一段正文，再同批声明多个工具调用。
 * @param text - 先行正文。
 * @param calls - 同批工具调用，按声明顺序。
 * @returns stream chunks ending in tool-calls.
 */
export function textAndToolCalls(text: string, calls: Array<{ id: string; name: string; args: unknown }>): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    ...calls.flatMap(({ id, name, args }, position): StreamChunk[] => {
      const index = position + 1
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
