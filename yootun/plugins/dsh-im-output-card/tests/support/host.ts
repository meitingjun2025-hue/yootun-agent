/**
 * 渲染器测试装配：真实 agent 栈 + 真实 `@deepseek-ai/dsh-im` + Satori +
 * `FakeAdapter`（官方 testing 构建产物，经包子路径导入）。官方 outputs-harness
 * 是 vitest 装配、官方 memory-backend 带参数属性，node --test 都加载不了，这里
 * 按其最小装配镜像；渲染轮次经真实输出注册表驱动（合成 `im/activity` 快照）。
 * 发布观测走本文件的观测模式（逐元素记录渲染器发的是 `markdown` 还是 `text`），
 * 真实平台管线的 markdown 渲染断言在 renderer.test.ts 的 Lark card 用例里。
 * @module
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { Satori, h } from '@deepseek-ai/cordis-plugin-im-core'
import type { Mode, ModeTypes } from '@deepseek-ai/cordis-plugin-im-core'
import { defineMode, ElementRegistry } from '@deepseek-ai/cordis-plugin-im-core'
import { FakeAdapter, type TextModeOptions } from '@deepseek-ai/cordis-plugin-im-core/testing'
import type { ChatRef } from '@deepseek-ai/cordis-plugin-im-core'
import { brandString } from '@deepseek-ai/dsh-brand'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import LlmRuntime, { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import ImService from '@deepseek-ai/dsh-im'
import type { ImActivity, ImActivityChange, ImChatKey, ImSessionRecord, ImSourceId } from '@deepseek-ai/dsh-im'
import SessionStore from '@deepseek-ai/dsh-session-store'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { MemoryStorageBackend } from './memory-backend.ts'

/** One booted harness: everything a router or renderer test drives. */
export interface Harness {
  ctx: Context
  /** The scripted model every routed turn answers with. */
  model: ScriptedModel
  /** The in-memory platform the intake received messages through. */
  fake: FakeAdapter
  root: string
  close(): Promise<void>
}

/** Boot options: replace `agentPresets.mount`, or override the router rule set. */
export interface BootOptions {
  /**
   * Replacement for the agent preset registry's `mount`. Tests that reject here simulate a
   * composition the host cannot resolve. Default: mount resolves.
   */
  mount?: (agentCtx: Context, preset: string) => Promise<void>
  /** Extra admission sources merged after the default `team` source. */
  sources?: { id: string; bot: string; writable: boolean }[]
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

// ---------------------------------------------------------------------------------------------------------------
// 观测模式

/** The payload's record of one rendered element: its kind and its text (`markdown` keeps the GFM source). */
export interface ObservedNode {
  type: 'text' | 'markdown'
  content: string
}

interface ObservedTypes extends ModeTypes {
  node: ObservedNode
  draft: ObservedNode[]
  payload: { mode: string; text: string; nodes: ObservedNode[] }
}

/**
 * The mode the renderer tests publish through: one payload node per rendered element instead of one
 * concatenated text, so assertions tell a `markdown` element (unexpanded GFM source) from a `text`
 * element (status copy). It registers `markdown` itself — a mode registration precedes plugin
 * contributions — which is exactly the observation these tests need; production modes receive the
 * contribution's expansion instead (covered against the real Lark card mode in renderer.test.ts).
 * @param options - mode id and limits overrides; the id stays `text` so the stream driver maps.
 * @returns the mode.
 */
export function createObservationMode(options: TextModeOptions = {}): Mode<ObservedTypes> {
  const id = options.id ?? 'text'
  const elements = new ElementRegistry<ObservedTypes>()
    .register('text', (el): ObservedNode => ({ type: 'text', content: el.attrs.content }))
    .register('markdown', (el): ObservedNode => ({ type: 'markdown', content: el.attrs.content }))
    .register('p', (el, ctx) => ctx.render(el.children))
    .register('br', (): ObservedNode => ({ type: 'text', content: '\n' }))
  return defineMode<ObservedTypes>()({
    id,
    elements,
    limits: options.limits ?? {},
    assemble: (nodes: ObservedNode[]) => [nodes],
    serialize: (msg, ctx) => ({
      mode: id,
      text: msg.draft.map(node => node.content).join(''),
      nodes: msg.draft,
      ...ctx.quote === undefined ? {} : { quote: ctx.quote },
    }),
  })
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
 * Poll until `probe` answers something other than `undefined`/`false`. node:test has no
 * `vi.waitFor`; this is the local replacement.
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
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

/**
 * Deliver one inbound platform message through the real intake.
 * @param harness - the booted harness.
 * @param spec - event id, message id, chat and text of the message.
 */
export async function deliver(
  harness: Harness,
  spec: { eventId: string; messageId: string; chatId: string; chatType: ChatRef['type']; text: string; self?: boolean },
): Promise<void> {
  const { fake } = harness
  await fake.receive(fake.session({
    type: 'message',
    id: spec.eventId,
    timestamp: 1000,
    message: {
      id: spec.messageId,
      chat: { id: spec.chatId, type: spec.chatType },
      sender: { id: 'user-1', name: 'User' },
      content: h('message', h.text(spec.text)),
      mentions: { self: spec.self ?? spec.chatType === 'direct', all: false, users: [] },
      time: 1000,
      referrer: undefined,
      raw: null,
    },
  }))
}

/**
 * Boot one harness: agent stack, storage domain, real IM host, Satori and the fake platform.
 * @param options - preset-mount replacement and extra admission sources.
 * @returns the harness, whose `close` disposes the whole context and removes the temp root.
 */
export async function boot(options: BootOptions = {}): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), 'yootun-im-router-'))
  const ctx = new Context()
  ctx.baseUrl = `${pathToFileURL(root).href}/`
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
  installStandIn(ctx, 'agentPresets', { mount: options.mount ?? (async () => {}) })
  installStandIn(ctx, 'attachments', { saveImages: async () => [] })
  installStandIn(ctx, 'fs', { resolve: async () => ({}), processPath: () => '', writeBytes: async () => ({}) })
  installStandIn(ctx, 'workingDirectory', { ensure: async () => root })
  const model = new ScriptedModel()
  ctx.llm.registerAdapter(['mock'], model)

  await ctx.plugin(Satori)
  await ctx.plugin(ImService, { retryIntervalMs: 60_000 })
  // 上游 0.3.0 起准入规则经 ctx.im.sources.provide 注册（不再经 im 行配置）。
  for (const source of [{ id: 'team', bot: 'fake:bot', writable: true, store: 'all' as const }, ...(options.sources ?? [])]) {
    ctx.im.sources.provide({ ...source, chats: [], users: [] })
  }
  await ctx.plugin(FakeAdapter, { modes: { text: createObservationMode() }, stream: { text: 'edit' } })
  const fake = ctx.bots.find((candidate): candidate is FakeAdapter => candidate instanceof FakeAdapter)
  if (fake === undefined) throw new Error('harness boot: the FakeAdapter bot is not mounted')
  return {
    ctx,
    model,
    fake,
    root,
    async close(): Promise<void> {
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    },
  }
}

/** The chat key the fake platform produces for one chat id. */
export function chatKey(chatId: string): string {
  return `fake:bot|${chatId}`
}

/**
 * Host one real session whose output is the renderer under test, so the per-turn sink's grants
 * check passes against the live records. The chat is admitted into the store first: the per-turn
 * sink refuses publications into chats the message store has never admitted.
 * @param harness - the booted harness.
 * @param chatId - platform chat id of the home binding.
 * @returns the stored record (its `sessionId` anchors the synthetic activity snapshots).
 */
export async function ensureHostedSession(harness: Harness, chatId: string): Promise<ImSessionRecord> {
  const key = brandString<ImChatKey>(chatKey(chatId))
  await harness.ctx.im.store.touchChat({ key, bot: 'fake:bot', ref: { id: chatId, type: 'group' }, source: brandString<ImSourceId>('team') })
  return await harness.ctx.im.sessions.ensure({
    key: `conversation:${chatKey(chatId)}`,
    owner: 'yootun-im-output-card-tests',
    composition: { agentPreset: 'im', cwd: harness.root, provider: 'mock', model: 'mock' },
    bindings: [{ chat: key, writable: true, home: true }],
    output: 'yootun-card',
  })
}

/**
 * Build one activity snapshot of a synthetic turn over a hosted record. node:test drives the real
 * output registry by emitting these; the tracker that normally produces them is out of scope here.
 * @param record - the hosted session record the turn belongs to.
 * @param turn - the turn number (distinct per turn of one record).
 * @param status - how the turn has settled so far.
 * @param segments - the segments recorded so far.
 * @param error - the failure text of an errored turn.
 * @returns the snapshot to emit as `im/activity`.
 */
export function turnActivity(
  record: ImSessionRecord,
  turn: number,
  status: ImActivity['status'],
  segments: ImActivity['segments'],
  error?: string,
): ImActivity {
  return {
    session: record,
    turn,
    status,
    segments,
    startedAt: 1000,
    updatedAt: 1000,
    ...error === undefined ? {} : { error },
  }
}

/**
 * Emit one activity change at the real output registry (the tracker's emit path).
 * @param harness - the booted harness.
 * @param activity - the snapshot.
 * @param change - which part changed.
 */
export function emitActivity(harness: Harness, activity: ImActivity, change: ImActivityChange): void {
  harness.ctx.emit('im/activity', activity, change)
}
