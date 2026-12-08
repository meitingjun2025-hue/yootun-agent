/**
 * im-kit 冒烟测试（node --test，真实 Context + 最小假 im 服务）：probeIm 五种
 * 能力有无、ImCompatError 的 code、门面六个方法把调用转发到 ctx.im / ctx.on。
 * 运行：`pnpm --filter @yootun/dsh-im-kit test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { h } from '@deepseek-ai/cordis-plugin-im-core'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {
  ImChatKey, ImDelivery, ImMessageEvent, ImOutcome, ImOutputRenderer, ImSendResult, ImSessionRecord, ImSessionSpec,
} from '@deepseek-ai/dsh-im'
import * as ImKit from '../src/index.ts'

/** Minimal fake of the mounted IM host surface the facade touches, with call recording. */
function fakeIm() {
  const calls: string[] = []
  const record: ImSessionRecord = {
    key: 'conversation:c1', owner: 'test', sessionId: brandString<SessionId>('im-x'), generation: 0,
    composition: { agentPreset: 'a', cwd: '/tmp', provider: 'p', model: 'm' },
    bindings: [{ chat: brandString<ImChatKey>('b|c'), writable: true, home: true }],
    createdAt: 1, lastActiveAt: 1,
  }
  const im = {
    sessions: {
      ensure: async (spec: ImSessionSpec): Promise<ImSessionRecord> => {
        calls.push(`ensure:${spec.key}:${spec.owner}`)
        return record
      },
      deliver: async (target: string, delivery: ImDelivery): Promise<void> => {
        calls.push(`deliver:${String(target)}:${delivery.id}:${delivery.mode}`)
      },
    },
    outputs: {
      register: (renderer: ImOutputRenderer): (() => void) => {
        calls.push(`register:${renderer.id}`)
        return () => { calls.push(`unregister:${renderer.id}`) }
      },
    },
    send: async (chat: ImChatKey, content: unknown, options?: { operationId?: string }): Promise<ImSendResult> => {
      calls.push(`send:${chat}:${JSON.stringify(options ?? {})}`)
      return {
        status: 'confirmed',
        handle: { bot: String(chat), target: { chat: { id: 'c', type: 'group' } }, mode: 'markdown', parts: [], createdAt: 1, edits: 0, content: h('message', h.text(String(content))) },
      }
    },
    stream: async (chat: ImChatKey, options?: { signal?: AbortSignal }): Promise<unknown> => {
      calls.push(`stream:${chat}:${options?.signal === undefined ? 'no-signal' : 'signal'}`)
      return {
        done: Promise.resolve({
          handle: { bot: String(chat), target: { chat: { id: 'c', type: 'group' } }, mode: 'markdown', parts: [], createdAt: 1, edits: 0, content: h('message') },
        }),
      }
    },
  }
  return { im, calls }
}

/** Install a fake `im` service on the context (untyped provide overload, like the official composition fixtures). */
function mount(ctx: Context, im: unknown): void {
  ctx.provide('im', im)
}

test('probeIm answers every cap false without the im service', () => {
  const ctx = new Context()
  assert.deepEqual(ImKit.probeIm(ctx), { im: false, sessions: false, outputs: false, stream: false, buttons: false })
})

test('probeIm answers every cap true on a full fake host', () => {
  const ctx = new Context()
  const { im } = fakeIm()
  mount(ctx, im)
  assert.deepEqual(ImKit.probeIm(ctx), { im: true, sessions: true, outputs: true, stream: true, buttons: true })
})

test('probeIm reports the missing outputs registry and buttons ride on it', () => {
  const ctx = new Context()
  const { im } = fakeIm()
  const partial = { sessions: im.sessions, send: im.send, stream: im.stream }
  mount(ctx, partial)
  assert.deepEqual(ImKit.probeIm(ctx), { im: true, sessions: true, outputs: false, stream: true, buttons: false })
})

test('ImCompatError carries the stable cap-missing code over HarnessError', () => {
  const error = new ImKit.ImCompatError('no outputs here')
  assert.ok(error instanceof HarnessError)
  assert.equal(error.code, 'YOOTUN_IM_CAP_MISSING')
  assert.equal(error.name, 'ImCompatError')
  assert.equal(error.message, 'no outputs here')
})

test('ensureConversation and deliver forward into im.sessions', async () => {
  const ctx = new Context()
  const { im, calls } = fakeIm()
  mount(ctx, im)
  const record = await ImKit.imKit.ensureConversation(ctx, {
    key: 'conversation:c1', owner: 'yootun-im-router',
    composition: { agentPreset: 'a', cwd: '/tmp', provider: 'p', model: 'm' },
    bindings: [{ chat: brandString<ImChatKey>('b|c'), writable: true, home: true }],
  })
  assert.equal(record.key, 'conversation:c1')
  await ImKit.imKit.deliver(ctx, 'im-x', { id: 'evt-1', mode: 'steer', content: [] })
  assert.deepEqual(calls, ['ensure:conversation:c1:yootun-im-router', 'deliver:im-x:evt-1:steer'])
})

test('facade refuses a host that lacks the sessions capability', async () => {
  const ctx = new Context()
  const { im } = fakeIm()
  mount(ctx, { outputs: im.outputs, send: im.send, stream: im.stream })
  await assert.rejects(ImKit.imKit.ensureConversation(ctx, {
    key: 'k', owner: 'o', composition: { agentPreset: 'a', cwd: '/tmp', provider: 'p', model: 'm' }, bindings: [],
  }), (error: unknown) => error instanceof ImKit.ImCompatError && error.code === 'YOOTUN_IM_CAP_MISSING')
})

test('facade refuses when no im service is mounted', async () => {
  const ctx = new Context()
  await assert.rejects(ImKit.imKit.send(ctx, brandString<ImChatKey>('b|c'), 'hello'),
    (error: unknown) => error instanceof ImKit.ImCompatError)
})

test('send and stream forward chat key, content and options', async () => {
  const ctx = new Context()
  const { im, calls } = fakeIm()
  mount(ctx, im)
  const chat = brandString<ImChatKey>('wecom:b1|group:c1')
  const sent = await ImKit.imKit.send(ctx, chat, 'hello', { operationId: 'op-1' })
  assert.equal(sent.status, 'confirmed')
  const controller = new AbortController()
  await ImKit.imKit.stream(ctx, chat, { signal: controller.signal })
  assert.deepEqual(calls, [`send:${chat}:{"operationId":"op-1"}`, `stream:${chat}:signal`])
})

test('onMessage registers a waterfall listener and the disposer removes it', async () => {
  const ctx = new Context()
  const { im } = fakeIm()
  mount(ctx, im)
  const seen: string[] = []
  const disposer = ImKit.imKit.onMessage(ctx, async (_event: ImMessageEvent, next: () => Promise<ImOutcome>) => {
    seen.push('handled')
    return await next()
  })
  const outcome = await ctx.waterfall('im/message', { message: { key: 'b|m' } } as ImMessageEvent, async () => ({ kind: 'ignored' as const }))
  assert.equal(outcome.kind, 'ignored')
  assert.deepEqual(seen, ['handled'])
  disposer()
  const after = await ctx.waterfall('im/message', { message: { key: 'b|m2' } } as ImMessageEvent, async () => ({ kind: 'ignored' as const }))
  assert.equal(after.kind, 'ignored')
  assert.deepEqual(seen, ['handled'])
})

test('registerOutput registers through the outputs registry and its effect disposer unregisters', async () => {
  const ctx = new Context()
  const { im, calls } = fakeIm()
  mount(ctx, im)
  const disposer = ImKit.imKit.registerOutput(ctx, { id: 'yootun-card', begin: () => ({ update: () => {}, end: async () => {} }) })
  disposer()
  assert.deepEqual(calls, ['register:yootun-card', 'unregister:yootun-card'])
})

test('the status wire types expose the revision, workspaceDir and composition-override fields', () => {
  // wire 契约（status.ts）：状态响应的顶层增量与机器人行的覆写行结构在此钉形——
  // 消费方（dsh-client-ui-im 的 client 半）按可选字段解析，产出方按同一类型填。
  const overrides: ImKit.ImBotCompositionOverrides = { provider: 'openai', model: 'gpt-x', cwd: '/opt', agentPreset: 'im' }
  const response: ImKit.ImStatusResponse = {
    schemaVersion: 1,
    revision: 3,
    workspaceDir: '/home/u/.dsh/yootun/im/workspace',
    platforms: [{ id: 'p', fields: [{ key: 'appId', secret: false }], manual: true, setup: { route: '/setup', modes: ['create'], label: 'optional' } }],
    bots: [{ id: 'b', platform: 'p', label: 'L', principal: 'a', enabled: true, state: 'online', defaultCwd: '/home/u/.dsh/yootun/im/workspace/p/a', composition: overrides, endpoint: 'https://im.example.com/' }],
  }
  assert.equal(response.bots[0]?.composition?.model, 'gpt-x')
  assert.equal(response.revision, 3)
  assert.equal(response.platforms[0]?.manual, true)
  assert.equal(response.bots[0]?.endpoint, 'https://im.example.com/')
  assert.equal(response.bots[0]?.defaultCwd, '/home/u/.dsh/yootun/im/workspace/p/a')
  // 可选字段缺席的旧形态同样合法（schemaVersion 不变，读者不猜）。
  const legacy: ImKit.ImStatusResponse = { schemaVersion: 1, platforms: [{ id: 'p', fields: [], manual: false }], bots: [{ id: 'b', platform: 'p', label: 'L', principal: 'a', enabled: true, state: 'offline' }] }
  assert.equal(legacy.revision, undefined)
  assert.equal(legacy.workspaceDir, undefined)
  assert.equal(legacy.bots[0]?.composition, undefined)
  assert.equal(legacy.bots[0]?.defaultCwd, undefined)
  assert.equal(legacy.bots[0]?.endpoint, undefined)
  assert.equal(legacy.platforms[0]?.setup, undefined)
})
