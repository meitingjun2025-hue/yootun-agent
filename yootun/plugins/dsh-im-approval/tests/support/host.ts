/**
 * 审批桥接用例装配：真实 `@deepseek-ai/dsh-im` 宿主 + Satori + 假适配器（官方
 * testing 构建产物）+ 真实 `ApprovalService`（session store + projections +
 * systemPrompt），插件按真实 cordis 装配挂载。假平台用带按钮渲染的文本模式
 * （按钮渲染为 `[button id=… data=… theme=…]标签` 标记，标题条渲染为
 * `[title theme=…]文案`，负载文本可断言按钮数量与 id/data/theme）；点击经
 * `bot.dispatch(interaction/button)` 走真实 core 派发，由 im 宿主的 output 注
 * 册表重发为 `im/button`。托管会话记录经真实 `ctx.im.sessions.ensure` 建立，
 * agent 按官方 user-approval 用例的方式结构化构造（公开 Agent 面只有 `id`，
 * 运行时面补 `session`）。
 * @module
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { ElementRegistry, Satori, defineMode, h, variantTable, type ChatRef, type Element, type MembersPage, type Mode, type RenderContext, type UserRef } from '@deepseek-ai/cordis-plugin-im-core'
import { FakeAdapter, type TextModeOptions, type TextTypes } from '@deepseek-ai/cordis-plugin-im-core/testing'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ImChatKey, ImSessionRecord } from '@deepseek-ai/dsh-im'
import { createLiveSession } from '@deepseek-ai/dsh-agent-loop-testkit'
import SessionStore from '@deepseek-ai/dsh-session-store'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Storage from '@deepseek-ai/dsh-storage'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import ImService from '@deepseek-ai/dsh-im'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import type { ApprovalOutcome, ApprovalRequestEvent } from '@deepseek-ai/dsh-user-approval/types'
import { MemoryStorageBackend } from '../../../dsh-im-router/tests/support/memory-backend.ts'
import type { Approvers, Config, Locale } from '../../src/index.ts'
import * as Approval from '../../src/index.ts'

/** One button rendered as an assertion marker: `[button id=<id> data=<data> theme=<theme>]标签`. */
function buttonMarker(el: Element<'button'>, ctx: RenderContext<TextTypes>): string {
  // 联合属性按判别收窄：断言卡只发 action 变体；其它变体在这里只落标签文本。
  const attrs = el.attrs.type === 'action' || el.attrs.type === 'submit' ? el.attrs : undefined
  const data = attrs?.data === undefined ? '' : ` data=${attrs.data}`
  const theme = attrs?.theme === undefined ? '' : ` theme=${attrs.theme}`
  return `[button id=${attrs?.id ?? 'unknown'}${data}${theme}]${ctx.render(el.children).join('')}`
}

/**
 * 文本模式 + 按钮/按钮组渲染标记：按钮不再是黑盒，负载文本直接携带 id、data
 * 与 theme，标题条渲染为 `[title theme=…]文案`；流式 `edit` 策略的 diff 与
 * createTextMode 相同。
 * @param options - 模式 id 与 limits。
 * @returns the mode.
 */
export function createButtonMode(options: TextModeOptions = {}): Mode<TextTypes> {
  const id = options.id ?? 'text'
  const registry = new ElementRegistry<TextTypes>()
    .register('text', el => el.attrs.content)
    .register('p', (el, ctx) => ctx.render(el.children).join(''))
    .register('br', () => '\n')
    // 标题条不声明为 envelope（假模式不渲染信封），注册成普通标记：`[title theme=…]文案`。
    .register('title', (el, ctx) => `[title theme=${el.attrs.theme ?? 'default'}]${ctx.render(el.children).join('')}`)
    // button 的变体表（action/link/…/theme/inline）必须整表声明，否则元素不
    // 是 native，button-group 作为结构容器整体回退，标记断言就看不见 id/data。
    .register('button', buttonMarker, { variants: variantTable.button })
    .register('button-group', (el, ctx) => ctx.render(el.children).join(' '))
  const mode = defineMode<TextTypes>()({
    id,
    elements: registry,
    limits: options.limits ?? {},
    assemble: (nodes: string[]) => [nodes.join('')],
    serialize: (msg, ctx) => ({
      mode: id,
      text: msg.draft,
      ...ctx.quote === undefined ? {} : { quote: ctx.quote },
    }),
  })
  mode.diff = (prev, next) => {
    if (prev === next) return []
    if (next.startsWith(prev)) return [{ append: next.slice(prev.length) }]
    return 'replace'
  }
  return mode
}

/**
 * 带成员名册的假平台扩展：`members` 按 50 人一页切片返回 `roster`，每次调用先
 * 累计 `count` 再触发 `onMember`（缓存与「先放行后查名」的断言钩子）。适配器
 * 类不收额外构造参数，名册由 boot 装在 bot 实例上。
 */
export interface MemberRoster {
  /** `members` 调用次数。 */
  count: number
}

/** One booted harness. */
export interface Harness {
  ctx: Context
  /** The fake platform (button-aware text mode, `edit` stream strategy). */
  fake: FakeAdapter
  /** Captured warn log lines (printf args joined). */
  warns: string[]
  /** Captured info log lines (printf args joined). */
  infos: string[]
  /** 每次工具注册表查询（展示名读取）记录的工具名，供缓存断言。 */
  toolLookups: string[]
  /** 假平台 `members` 调用计数；未装名册的 boot 恒为 0。 */
  memberCalls: MemberRoster
  close(): Promise<void>
}

/** Boot options; every absent field takes the plugin schema default. */
export interface BootOptions {
  enabled?: boolean
  approvers?: Approvers
  locale?: Locale
  timeoutMs?: number
  /** 工具注册表替身：工具名 → 描述（缺席的名字返回 `undefined`）；缺席本选项时不挂 `tools` 服务。 */
  tools?: Record<string, string | undefined>
  /** 假平台的成员名册支持；缺席时适配器没有 `members` 方法（读名册按不可用回退）。 */
  members?: {
    /** 按页切片返回的名册。 */
    roster?: readonly UserRef[]
    /** 每次 `members` 调用开始时的钩子（先于页切片）。 */
    onMember?: () => void
  }
  /**
   * Register a trailing `approval/request` answerer granting `'allowed-once'` before the plugin
   * loads: the bridge's prepended listener must run ahead of it for hosted agents and delegate
   * non-hosted agents to it with `next()`.
   */
  trailingAnswerer?: boolean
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
 * Boot one harness: session store, projections, system prompt (the approval service's injection),
 * storage domain, real IM host over the fake platform, real approval service, then the plugin
 * under test. The im host keeps no output renderer, so every stream publication on the fake
 * platform is an approval card.
 * @param options - plugin config overrides and the trailing answerer switch.
 * @returns the harness, whose `close` disposes the context and removes the temp root.
 */
export async function boot(options: BootOptions = {}): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), 'yootun-im-approval-'))
  const ctx = new Context()
  ctx.baseUrl = `${pathToFileURL(root).href}/`
  const warns: string[] = []
  const infos: string[] = []
  ctx.logger.exporter({
    export: message => {
      const line = message.args.map(String).join(' ')
      if (message.type === 'warn') warns.push(line)
      if (message.type === 'info') infos.push(line)
    },
  })
  const toolLookups: string[] = []
  if (options.tools !== undefined) {
    installStandIn(ctx, 'tools', {
      get: (name: string) => {
        toolLookups.push(name)
        const description = options.tools?.[name]
        return description === undefined ? undefined : { description }
      },
    })
  }
  installStandIn(ctx, 'attachments', { saveImages: async () => [] })
  installStandIn(ctx, 'fs', { resolve: async () => ({}), processPath: () => '', writeBytes: async () => ({}) })
  installStandIn(ctx, 'workingDirectory', { ensure: async () => root })
  await ctx.plugin(SessionStore)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  // im 宿主的注入面含 agents 与 sessionPersistence：两者在 ApprovalService 前挂载。
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(JsonlSessionPersistence, { root: join(root, 'sessions'), compression: 'none' })
  await ctx.plugin(Storage)
  ctx.storage.backend.register('memory', new MemoryStorageBackend())
  const facility = new DomainFacility(ctx, { backend: 'memory', routes: {} })
  ctx.storage.mount('domain', facility)
  ctx.provide('storageDomain', facility)
  await ctx.plugin(ApprovalService)
  await ctx.plugin(Satori)
  await ctx.plugin(ImService, { retryIntervalMs: 60_000 })
  // 上游 0.3.0 起准入规则经 ctx.im.sources.provide 注册（不再经 im 行配置）。
  ctx.im.sources.provide({ id: 'team', bot: 'fake:bot', chats: [], users: [], writable: true, store: 'all' })
  await ctx.plugin(FakeAdapter, { modes: { text: createButtonMode() }, stream: { text: 'edit' } })
  const fake = ctx.bots.find((candidate): candidate is FakeAdapter => candidate instanceof FakeAdapter)
  if (fake === undefined) throw new Error('approval harness: the FakeAdapter bot is not mounted')
  const memberCalls: MemberRoster = { count: 0 }
  if (options.members !== undefined) {
    const roster = options.members.roster ?? []
    const onMember = options.members.onMember ?? (() => {})
    fake.members = async (_chat: ChatRef, cursor?: string, limit?: number): Promise<MembersPage> => {
      // 真实名册调用有平台 I/O：挂起到下一个宏任务，调用方收场续行与待决
      // promise 的整条回调链（审批服务隔着一层 promise 适配）先行，钩子的
      // 先后次序因此可观测。
      await new Promise(resolve => setTimeout(resolve, 0))
      memberCalls.count += 1
      onMember()
      const start = cursor === undefined ? 0 : Number(cursor)
      const page = roster.slice(start, start + (limit ?? 50))
      const next = start + page.length < roster.length ? String(start + page.length) : undefined
      return { data: page, ...(next === undefined ? {} : { next }) }
    }
  }
  if (options.trailingAnswerer === true) {
    ctx.on('approval/request', async (): Promise<ApprovalOutcome> => 'allowed-once')
  }
  const config: Config = {
    enabled: options.enabled ?? true,
    approvers: options.approvers ?? 'sender',
    timeoutMs: options.timeoutMs ?? 300000,
    locale: options.locale ?? 'zh',
  }
  await ctx.plugin(Approval, config)
  return {
    ctx,
    fake,
    warns,
    infos,
    toolLookups,
    memberCalls,
    async close(): Promise<void> {
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    },
  }
}

/**
 * Deliver one inbound message through the real intake: admits the chat and populates the history
 * the sender fallback reads. No listener handles it, so it settles ignored.
 * @param harness - the booted harness.
 * @param spec - message id, chat id and sender id.
 */
export async function admit(harness: Harness, spec: { messageId: string; chatId?: string; senderId?: string }): Promise<void> {
  const { fake } = harness
  const chatId = spec.chatId ?? 'chat-1'
  await fake.receive(fake.session({
    type: 'message',
    id: `evt-${spec.messageId}`,
    timestamp: 1000,
    message: {
      id: spec.messageId,
      chat: { id: chatId, type: 'group' },
      sender: { id: spec.senderId ?? 'user-1', name: 'User' },
      content: h('message', h.text(' 你好')),
      mentions: { self: true, all: false, users: [] },
      time: 1000,
      referrer: undefined,
      raw: null,
    },
  }))
}

/**
 * Host one session record with a writable home binding on the chat.
 * @param ctx - the harness context.
 * @param chatId - the platform chat id.
 * @param options - `bot` overrides the bot id (an unmounted bot scripts a card-open failure).
 * @returns the stored record.
 */
export async function hostSession(ctx: Context, chatId: string, options: { bot?: string } = {}): Promise<ImSessionRecord> {
  // 属性代理是拓扑敏感的：装配根上下文用严格 `ctx.get` 读 im 服务。
  const im = ctx.get('im')
  if (im === undefined) throw new Error('approval harness: the im service is not mounted')
  const chat: ImChatKey = brandString<ImChatKey>(`${options.bot ?? 'fake:bot'}|${chatId}`)
  return await im.sessions.ensure({
    key: `conversation:${chat}`,
    owner: 'test',
    composition: { agentPreset: 'a', cwd: '/tmp', provider: 'p', model: 'm' },
    bindings: [{ chat, writable: true, home: true }],
  })
}

/**
 * Build a structured agent over a fresh session with an open turn (the approval service requires
 * the audit pair to be turn-enclosed). The public Agent face carries `id`; the runtime face adds
 * `session`, which is all the service and the plugin read.
 * @param ctx - the harness context.
 * @param record - the hosted record whose session id names the agent.
 * @returns the structured agent.
 */
export async function makeAgent(ctx: Context, record: ImSessionRecord): Promise<Agent> {
  // 经 sessionData + store 建立受管 Session：审批缝只需要可追加审计对的日志与打开
  // 的轮次。公开 Agent 面只有 `id`，运行时面补 `session`，服务与本插件只读这两
  // 个成员。同一 hosted record 的重复装配复用 store 里的活 Session（受管 Session
  // 不能按同 id 重建）；首轮打开的轮次保持打开，后续审批落同一轮次。
  const live = ctx.sessions.get(record.sessionId)
  if (live !== undefined) return { id: record.sessionId, session: live } as Agent
  const session = await createLiveSession(ctx, { id: record.sessionId })
  session.append('turn/start', { turn: 1 })
  return { id: record.sessionId, session } as Agent
}

/**
 * A structured agent whose id names no hosted record (the delegation probe).
 * @param id - an arbitrary session id outside the im host's records.
 * @returns the structured agent.
 */
export async function makeLooseAgent(ctx: Context, id: SessionId): Promise<Agent> {
  const session = await createLiveSession(ctx, { id })
  session.append('turn/start', { turn: 1 })
  return { id, session } as Agent
}

/**
 * Ask one approval through the real service (the audit pair lands on the agent's session log).
 * @param ctx - the harness context.
 * @param agent - the structured agent.
 * @param overrides - optional reason / signal / display reason.
 * @returns the pending outcome promise.
 */
export function ask(ctx: Context, agent: Agent, overrides: Partial<ApprovalRequestEvent> = {}): Promise<ApprovalOutcome> {
  return ctx.approval.request({
    agent,
    toolName: 'shell',
    reason: '需要删除会话工作目录里的一个文件',
    ...overrides,
  })
}

/**
 * Dispatch one button click through the real core path (`interaction/button`, re-emitted as
 * `im/button` by the im host's output registry).
 * @param fake - the fake platform.
 * @param spec - button id, data value, clicking user and chat; `userName: null` sends a
 * nameless user (the platform shape the roster lookup exists for), otherwise the name
 * defaults to `User`.
 */
export function click(fake: FakeAdapter, spec: { id: string; data: string; user: string; userName?: string | null; chatId?: string }): void {
  fake.dispatch(fake.session({
    type: 'interaction/button',
    id: `evt-click-${spec.id}`,
    timestamp: 2000,
    button: {
      bot: fake,
      id: spec.id,
      data: spec.data,
      referrer: {},
      time: 2000,
      user: spec.userName === null ? { id: spec.user } : { id: spec.user, name: spec.userName ?? 'User' },
      chat: { id: spec.chatId ?? 'chat-1', type: 'group' },
    },
  }))
}

/** The id stamped on the approving button of the first published card (`undefined` until then). */
export function approvalIdOf(fake: FakeAdapter): string | undefined {
  for (const operation of fake.calls('stream.open')) {
    const match = /\[button id=([0-9a-f-]{36}) data=allow theme=success\]/u.exec(fake.payloadText(operation.payload))
    if (match !== null) return match[1]
  }
  return undefined
}

/** Texts of the stream publications in platform order, with the operation kind. */
export function cardTexts(fake: FakeAdapter): { op: string; text: string }[] {
  return fake.operations
    .filter(operation => operation.op === 'stream.open' || operation.op === 'stream.tick' || operation.op === 'stream.close')
    .map(operation => ({ op: operation.op, text: fake.payloadText(operation.payload) }))
}

/** The payload text of the last `stream.close`, or `undefined` before any settle. */
export function settledText(fake: FakeAdapter): string | undefined {
  const close = fake.last('stream.close')
  return close === undefined ? undefined : fake.payloadText(close.payload)
}

/**
 * Poll until `probe` answers something other than `undefined`/`false`.
 * @param probe - the condition to poll.
 * @param timeoutMs - overall deadline in milliseconds.
 * @returns the first truthy answer of `probe`.
 */
export async function waitFor<T>(probe: () => T | undefined | false, timeoutMs = 8000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = probe()
    if (value !== undefined && value !== false) return value
    if (Date.now() > deadline) throw new Error('waitFor: condition not met within the deadline')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}
