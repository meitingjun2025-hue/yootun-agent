/**
 * 反应用例装配：带表情能力的假适配器（官方 `FakeAdapter` 子类）与挂载插件
 * 的最小宿主（Satori + `im` 占位服务）。表情调用记入子类自有的 `reactions`
 * 序列（`FakeOperation.op` 是封闭联合，混入会破坏其类型，故不写入
 * `operations`）；既有平台操作不受影响。
 * @module
 */
import { Context } from '@deepseek-ai/cordis'
import { Satori, h, type ChatRef } from '@deepseek-ai/cordis-plugin-im-core'
import { FakeAdapter, createTextMode } from '@deepseek-ai/cordis-plugin-im-core/testing'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ImActivity, ImActivityChange, ImChatKey, ImMessageKey, ImSegment, ImSessionRecord, ImSourceId } from '@deepseek-ai/dsh-im'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { MessageRef } from '@deepseek-ai/cordis-plugin-im-core'
import type { Config } from '../../src/index.ts'
import * as Reactions from '../../src/index.ts'

/** One recorded reaction call (`react` = 添加，`unreact` = 撤除). */
export interface RecordedReaction {
  op: 'react' | 'unreact'
  /** Platform message id the reaction targeted. */
  message: string
  /** Platform chat id the message lives in. */
  chat: string
  emoji: string
}

/** One recorded input-status call (`start` = 开始输入，`stop` = 停止). */
export interface RecordedTyping {
  op: 'start' | 'stop'
  /** Platform chat id the status targeted. */
  chat: string
}

/** Fake platform with the two reaction methods; `failAll` scripts every call to reject once armed. */
export class ReactingFakeAdapter extends FakeAdapter {
  /** Reaction calls in platform order. */
  readonly reactions: RecordedReaction[] = []
  /** When set, every reaction call rejects instead of recording (scripted platform refusal). */
  failAll = false

  override async createReaction(message: MessageRef, emoji: string): Promise<void> {
    if (this.failAll) throw new Error('scripted reaction refusal')
    this.reactions.push({ op: 'react', message: message.id, chat: message.chat.id, emoji })
  }

  override async deleteReaction(message: MessageRef, emoji: string): Promise<void> {
    if (this.failAll) throw new Error('scripted reaction refusal')
    this.reactions.push({ op: 'unreact', message: message.id, chat: message.chat.id, emoji })
  }
}

/**
 * Fake platform with only the input-status method pair (the shape the weixin
 * adapter carries): `startTyping` / `stopTyping` take `{ chat }` and record
 * their calls; `failTyping` scripts every call to reject once armed.
 */
export class TypingFakeAdapter extends FakeAdapter {
  /** Input-status calls in platform order. */
  readonly typings: RecordedTyping[] = []
  /** When set, every typing call rejects instead of recording (scripted platform refusal). */
  failTyping = false

  startTyping(target: { chat: ChatRef }): Promise<boolean> {
    if (this.failTyping) return Promise.reject(new Error('scripted typing refusal'))
    this.typings.push({ op: 'start', chat: target.chat.id })
    return Promise.resolve(true)
  }

  stopTyping(target: { chat: ChatRef }): Promise<void> {
    if (this.failTyping) return Promise.reject(new Error('scripted typing refusal'))
    this.typings.push({ op: 'stop', chat: target.chat.id })
    return Promise.resolve()
  }
}

/** One booted reactions harness. */
export interface Harness {
  ctx: Context
  /** The fake platform (with reaction methods unless `reacting: false`). */
  fake: FakeAdapter
  /** Reaction records, in platform order; empty for a non-reacting adapter. */
  reactions: RecordedReaction[]
  /** Input-status records, in platform order; empty for a non-typing adapter. */
  typings: RecordedTyping[]
  /** Captured warn log lines (printf args joined). */
  warns: string[]
  close(): Promise<void>
}

/**
 * Boot the minimal host: Satori (the `ctx.bots` table), an `im` service stand-in
 * (the plugin only declares the injection), the fake platform and the plugin under
 * test. `reacting: false` mounts the plain `FakeAdapter` — a bot with no reaction
 * methods, the capability-absent path. `typing` mounts the typing-only adapter
 * (mutually exclusive with `reacting: false`); `typingDisabled` passes
 * `typing: false` to the plugin config.
 * @param options - adapter platform, capability mix, and the typing switch.
 * @returns the harness, whose `close` disposes the context.
 */
export async function boot(options: { platform?: string; reacting?: boolean; typing?: boolean; typingDisabled?: boolean } = {}): Promise<Harness> {
  const ctx = new Context()
  const warns: string[] = []
  ctx.logger.exporter({
    export: message => {
      if (message.type === 'warn') warns.push(message.args.map(String).join(' '))
    },
  })
  ctx.provide('im', {})
  await ctx.plugin(Satori)
  const reacting = options.reacting ?? true
  const adapterClass = options.typing === true
    ? TypingFakeAdapter
    : reacting ? ReactingFakeAdapter : FakeAdapter
  await ctx.plugin(adapterClass, {
    platform: options.platform ?? 'feishu',
    modes: { text: createTextMode() },
  })
  await ctx.plugin(Reactions, { enabled: true, typing: !options.typingDisabled } satisfies Config)
  const fake = ctx.bots.find((candidate): candidate is FakeAdapter => candidate instanceof FakeAdapter)
  if (fake === undefined) throw new Error('reactions harness: the fake adapter is not mounted')
  return {
    ctx,
    fake,
    reactions: fake instanceof ReactingFakeAdapter ? fake.reactions : [],
    typings: fake instanceof TypingFakeAdapter ? fake.typings : [],
    warns,
    async close(): Promise<void> {
      await ctx.fiber.dispose()
    },
  }
}

/** The stored session record the activity snapshots carry (fields the plugin never reads are stubs). */
const SESSION: ImSessionRecord = {
  key: 'conversation:fake:bot|chat-1',
  owner: 'test',
  sessionId: brandString<SessionId>('im-test'),
  generation: 0,
  composition: { agentPreset: 'a', cwd: '/tmp', provider: 'p', model: 'm' },
  bindings: [],
  createdAt: 0,
  lastActiveAt: 0,
}

/**
 * One activity snapshot for the plugin to react to.
 * @param spec - turn number, status, trigger message id and the change-independent fields.
 * @returns the activity.
 */
export function activity(spec: { turn?: number; status?: ImActivity['status']; messageId?: string; chat?: ChatRef; error?: string }): ImActivity {
  const chat: ChatRef = spec.chat ?? { id: 'chat-1', type: 'group' }
  const messageId = spec.messageId ?? 'm-1'
  const segments: ImSegment[] = []
  return {
    session: SESSION,
    turn: spec.turn ?? 0,
    status: spec.status ?? 'running',
    segments,
    trigger: {
      key: brandString<ImMessageKey>(`fake:bot|${messageId}`),
      seq: 1,
      chat: {
        key: brandString<ImChatKey>(`fake:bot|${chat.id}`),
        bot: 'fake:bot',
        ref: chat,
        source: brandString<ImSourceId>('team'),
      },
      sender: { id: 'user-1', name: 'User', self: false },
      content: h('message', h.text(' 你好')),
      text: ' 你好',
      mentions: { self: true, all: false, users: [] },
      addressed: true,
      time: 1000,
      via: 'platform',
    },
    ...(spec.error === undefined ? {} : { error: spec.error }),
    startedAt: 1000,
    updatedAt: 2000,
  }
}

/**
 * Emit one activity change through the real event bus.
 * @param harness - the booted harness.
 * @param act - the activity snapshot.
 * @param change - which part changed.
 */
export function emit(harness: Harness, act: ImActivity, change: ImActivityChange): void {
  harness.ctx.emit('im/activity', act, change)
}

/**
 * Poll until `probe` answers something other than `undefined`/`false`.
 * @param probe - the condition to poll.
 * @param timeoutMs - overall deadline in milliseconds.
 * @returns the first truthy answer of `probe`.
 */
export async function waitFor<T>(probe: () => T | undefined | false, timeoutMs = 4000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = probe()
    if (value !== undefined && value !== false) return value
    if (Date.now() > deadline) throw new Error('waitFor: condition not met within the deadline')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

/** The `op emoji` sequence of the recorded reactions, the assertion projection. */
export function sequence(reactions: RecordedReaction[]): string[] {
  return reactions.map(reaction => `${reaction.op} ${reaction.emoji}`)
}
