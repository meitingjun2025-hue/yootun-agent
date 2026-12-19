/**
 * 路由测试装配：真实 agent 栈 + 真实 `@deepseek-ai/dsh-im` + Satori + `FakeAdapter`
 * （官方 testing 构建产物，经包子路径导入）。官方 sessions-harness 是 vitest 装
 * 配、官方 memory-backend 带参数属性，node --test 都加载不了，这里按其最小装
 * 配镜像；模型与 agentPresets 可注入，供 composition 失效用例拒绝挂载。官方审
 * 批缝（user-approval + permission-presets，shell 用只读 `sandboxMode` 的替身）
 * 与产品宿主一致挂载：permission-presets 以 `{ prepend: true }` 钉初始审批策略，
 * 路由在 `agent/created` 上的钉策略监听在其后运行。
 * @module
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { Satori, h } from '@deepseek-ai/cordis-plugin-im-core'
import { FakeAdapter, createTextMode } from '@deepseek-ai/cordis-plugin-im-core/testing'
import type { ChatRef } from '@deepseek-ai/cordis-plugin-im-core'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import LlmRuntime, { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import ImService from '@deepseek-ai/dsh-im'
import PermissionPresetService from '@deepseek-ai/dsh-permission-presets'
import SessionStore from '@deepseek-ai/dsh-session-store'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import ApprovalService, { type ApprovalPolicy } from '@deepseek-ai/dsh-user-approval'
import { MemoryStorageBackend } from './memory-backend.ts'
import type { RouterFallback, RouterLocale, RouterRule } from '../../src/index.ts'
import * as Router from '../../src/index.ts'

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

/** Boot options: replace `agentPresets.mount`, add admission sources, or mount the router with rules. */
export interface BootOptions {
  /**
   * Replacement for the agent preset registry's `mount`. Tests that reject here simulate a
   * composition the host cannot resolve. Default: mount resolves.
   */
  mount?: (agentCtx: Context, preset: string) => Promise<void>
  /** Extra admission sources merged after the default `team` source. */
  sources?: { id: string; bot: string; writable: boolean }[]
  /** Router rule set; present, the router plugin mounts with it after the IM host. */
  rules?: RouterRule[]
  /** Router fallback for unmatched messages; absent, the schema default (`ignore`) applies. */
  fallback?: RouterFallback
  /** Router locale of the routing-failure reply; absent, the schema default (`zh`) applies. */
  locale?: RouterLocale
  /** Router approval policy for hosted sessions; absent, the schema default (`never`) applies. */
  approval?: ApprovalPolicy
  /**
   * Reuse an existing root (the multi-boot resume test boots the same persistence root
   * repeatedly); absent, a fresh temp root is created. The caller owns removal.
   */
  root?: string
  /**
   * Shared storage facility: when given, the boot mounts it instead of a fresh in-memory one,
   * so `im_sessions` records persist across boots (the resume test). The caller owns the
   * facility's lifetime and disposes it after the last boot closed.
   */
  storage?: DomainFacility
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
  spec: {
    eventId: string
    messageId: string
    chatId: string
    chatType: ChatRef['type']
    parent?: ChatRef
    text: string
    self?: boolean
    senderId?: string
  },
): Promise<void> {
  const { fake } = harness
  await fake.receive(fake.session({
    type: 'message',
    id: spec.eventId,
    timestamp: 1000,
    message: {
      id: spec.messageId,
      chat: { id: spec.chatId, type: spec.chatType, ...spec.parent ? { parent: spec.parent, rootMessageId: 'root' } : {} },
      sender: { id: spec.senderId ?? 'user-1', name: 'User' },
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
 * @param options - preset-mount replacement, extra admission sources, router config overrides, and an existing root to reuse.
 * @returns the harness, whose `close` disposes the whole context and removes the temp root (not one the caller supplied).
 */
export async function boot(options: BootOptions = {}): Promise<Harness> {
  const root = options.root ?? await mkdtemp(join(tmpdir(), 'yootun-im-router-'))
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
  const facility = options.storage ?? new DomainFacility(ctx, { backend: 'memory', routes: {} })
  ctx.storage.mount('domain', facility)
  ctx.provide('storageDomain', facility)
  installStandIn(ctx, 'agentPresets', { mount: options.mount ?? (async () => {}) })
  installStandIn(ctx, 'attachments', { saveImages: async () => [] })
  installStandIn(ctx, 'fs', { resolve: async () => ({}), processPath: () => '', writeBytes: async () => ({}) })
  installStandIn(ctx, 'workingDirectory', { ensure: async () => root })
  // 官方审批缝（approval + permission-presets，与产品宿主一致）：permission-presets
  // 在 `agent/created` 上以 `{ prepend: true }` 钉初始策略，路由的监听在其后运行。
  // shell 是 permission-presets 的必需注入，且它只读 `sandboxMode`——投递抛错的替
  // 身即可。
  installStandIn(ctx, 'shell', {
    sandboxMode: 'workspace-write',
    resolve: () => { throw new Error('router harness does not execute shell commands') },
    run: () => { throw new Error('router harness does not execute shell commands') },
    start: () => { throw new Error('router harness does not execute shell commands') },
  })
  const model = new ScriptedModel()
  ctx.llm.registerAdapter(['mock'], model)

  await ctx.plugin(ApprovalService)
  await ctx.plugin(PermissionPresetService)
  await ctx.plugin(Satori)
  await ctx.plugin(ImService, { retryIntervalMs: 60_000 })
  // 上游 0.3.0 起准入规则经 ctx.im.sources.provide 注册（不再经 im 行配置）。
  for (const source of [{ id: 'team', bot: 'fake:bot', writable: true, store: 'all' as const }, ...(options.sources ?? [])]) {
    ctx.im.sources.provide({ ...source, chats: [], users: [] })
  }
  await ctx.plugin(FakeAdapter, { modes: { text: createTextMode() }, stream: { text: 'edit' } })
  const fake = ctx.bots.find((candidate): candidate is FakeAdapter => candidate instanceof FakeAdapter)
  if (fake === undefined) throw new Error('harness boot: the FakeAdapter bot is not mounted')
  if (options.rules !== undefined) {
    await ctx.plugin(Router, {
      rules: options.rules,
      ...options.fallback === undefined ? {} : { fallback: options.fallback },
      ...options.locale === undefined ? {} : { locale: options.locale },
      ...options.approval === undefined ? {} : { approval: options.approval },
    })
  }
  return {
    ctx,
    model,
    fake,
    root,
    async close(): Promise<void> {
      await ctx.fiber.dispose()
      if (options.root === undefined) await rm(root, { recursive: true, force: true })
    },
  }
}

/** The chat key the fake platform produces for one chat id. */
export function chatKey(chatId: string): string {
  return `fake:bot|${chatId}`
}

/** The stable conversation-session key the router derives for one chat. */
export function conversationKey(chatId: string): string {
  return `conversation:${chatKey(chatId)}`
}
