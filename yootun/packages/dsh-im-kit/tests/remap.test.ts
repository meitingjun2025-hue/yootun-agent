/**
 * remapChatKeys 测试（node --test，内存存储域 + DomainFacility 真实打开路径）：
 * 重写 bindings[].chat 与 meta 里的旧完整键、dryRun 不写、重复运行幂等、
 * 缺 storageDomain / from 方案缺解析器时以 RemapError（YOOTUN_IM_REMAP_INVALID）拒绝。
 * 运行：`pnpm --filter @yootun/dsh-im-kit test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import type { ImChatKey } from '@deepseek-ai/dsh-im'
import { wecomKeyScheme, type KeyScheme } from '../src/keys.ts'
import { RemapError } from '../src/error.ts'
import { imSessionsDomain, remapChatKeys, type StoredImSession } from '../src/remap.ts'
import { MemoryStorageBackend } from './support/memory-backend.ts'

/** A scheme the migration rewrites to: wecom bot ids, platform chat ids without a kind prefix. */
const officialStyleScheme: KeyScheme = {
  bot: (id) => `wecom:${id}`,
  chat: { group: (id) => id, direct: (id) => id },
}

/** Mount the storage hub with the in-memory backend and expose the domain facility as `storageDomain`. */
async function boot(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(Storage)
  ctx.storage.backend.register('memory', new MemoryStorageBackend())
  const facility = new DomainFacility(ctx, { backend: 'memory', routes: {} })
  ctx.storage.mount('domain', facility)
  ctx.provide('storageDomain', facility)
  return ctx
}

/** One stored session record over the given chat keys, optionally carrying meta. */
function record(key: string, chats: readonly string[], meta?: Record<string, unknown>): StoredImSession {
  const base: StoredImSession = {
    key, owner: 'yootun-im-router',
    sessionId: brandString<SessionId>(`im-${key}`), generation: 0,
    composition: { agentPreset: 'standard', cwd: '/tmp/w', provider: 'mock', model: 'm' },
    bindings: chats.map((chat) => ({ chat: brandString<ImChatKey>(chat), writable: true, home: true })),
    createdAt: 1000, lastActiveAt: 1000,
  }
  return meta === undefined ? base : { ...base, meta }
}

/**
 * Seed records into one context's `im_sessions` domain, run `action` on the same
 * context, then read the sessions table back through a fresh open.
 */
async function scenario(
  seeded: readonly StoredImSession[],
  action: (ctx: Context) => Promise<void>,
): Promise<Map<string, StoredImSession>> {
  const ctx = await boot()
  try {
    const domain = await ctx.storageDomain.open(imSessionsDomain)
    const table = domain.table('sessions')
    for (const entry of seeded) await table.put(entry.key, entry)
    await domain.close()
    await action(ctx)
    const read = await ctx.storageDomain.open(imSessionsDomain)
    const result = new Map(read.table('sessions').entries())
    await read.close()
    return result
  } finally {
    await ctx.fiber.dispose()
  }
}

test('rewrites bindings of the from scheme and leaves foreign bots untouched', async () => {
  const seeded = [
    record('conversation:a', ['wecom:botA|group:c1', 'lark:x|oc_9']),
    record('oneshot:b', ['wecom:botB|user:u1']),
    record('keep:c', ['lark:y|oc_7']),
  ]
  const stored = await scenario(seeded, async (ctx) => {
    const report = await remapChatKeys(ctx, { from: wecomKeyScheme, to: officialStyleScheme })
    assert.deepEqual([...report.sessions].sort(), ['conversation:a', 'oneshot:b'])
    assert.deepEqual([...report.remapped.entries()].sort(), [
      ['wecom:botA|group:c1', 'wecom:botA|c1'],
      ['wecom:botB|user:u1', 'wecom:botB|u1'],
    ])
    assert.deepEqual([...report.manualSources].sort((a, b) => a.from.localeCompare(b.from)), [
      { from: 'wecom:botA', to: 'wecom:botA' },
      { from: 'wecom:botB', to: 'wecom:botB' },
    ])
    assert.equal(report.dryRun, false)
  })
  const a = stored.get('conversation:a')
  assert.deepEqual(a?.bindings?.map(binding => binding.chat), ['wecom:botA|c1', 'lark:x|oc_9'])
  assert.equal(stored.get('oneshot:b')?.bindings?.[0]?.chat, 'wecom:botB|u1')
  assert.deepEqual(stored.get('keep:c')?.bindings?.map(binding => binding.chat), ['lark:y|oc_7'])
})

test('replaces meta strings that equal a rewritten full key', async () => {
  const oldKey = 'wecom:botA|group:c1'
  const seeded = [record('conversation:a', [oldKey], { lastChat: oldKey, nested: { deep: [oldKey, 'untouched'] } })]
  const stored = await scenario(seeded, async (ctx) => {
    await remapChatKeys(ctx, { from: wecomKeyScheme, to: officialStyleScheme })
  })
  const meta = stored.get('conversation:a')?.meta
  assert.equal(meta?.lastChat, 'wecom:botA|c1')
  assert.deepEqual(meta?.nested, { deep: ['wecom:botA|c1', 'untouched'] })
})

test('dryRun reports the rewrite and leaves storage untouched', async () => {
  const seeded = [record('conversation:a', ['wecom:botA|group:c1'])]
  const stored = await scenario(seeded, async (ctx) => {
    const report = await remapChatKeys(ctx, { from: wecomKeyScheme, to: officialStyleScheme, dryRun: true })
    assert.deepEqual([...report.remapped.values()], ['wecom:botA|c1'])
    assert.deepEqual(report.sessions, ['conversation:a'])
    assert.equal(report.dryRun, true)
  })
  assert.deepEqual(stored.get('conversation:a')?.bindings?.map(binding => binding.chat), ['wecom:botA|group:c1'])
})

test('a second run over migrated data reports nothing (idempotent)', async () => {
  const seeded = [record('conversation:a', ['wecom:botA|group:c1'])]
  await scenario(seeded, async (ctx) => {
    await remapChatKeys(ctx, { from: wecomKeyScheme, to: officialStyleScheme })
    const second = await remapChatKeys(ctx, { from: wecomKeyScheme, to: officialStyleScheme })
    assert.deepEqual([...second.remapped.keys()], [])
    assert.deepEqual(second.sessions, [])
    assert.deepEqual(second.manualSources, [])
  })
})

test('refuses a from scheme without parsers and a missing storageDomain', async () => {
  const ctx = await boot()
  try {
    const noParsers: KeyScheme = { bot: (id) => `wecom:${id}`, chat: { group: (id) => `group:${id}`, direct: (id) => `user:${id}` } }
    await assert.rejects(remapChatKeys(ctx, { from: noParsers, to: officialStyleScheme }), (error: unknown) => {
      assert.ok(error instanceof RemapError)
      assert.equal(error.code, 'YOOTUN_IM_REMAP_INVALID')
      assert.match(error.message, /parseBot\/parseChat/u)
      return true
    })
  } finally {
    await ctx.fiber.dispose()
  }
  const bare = new Context()
  await assert.rejects(remapChatKeys(bare, { from: wecomKeyScheme, to: officialStyleScheme }), (error: unknown) => {
    assert.ok(error instanceof RemapError)
    assert.equal(error.code, 'YOOTUN_IM_REMAP_INVALID')
    assert.match(error.message, /storageDomain/u)
    return true
  })
  await bare.fiber.dispose()
})

test('旧会话换键前核对主聊天，重开后保留默认目标及只读限制', async () => {
  const chat = 'wecom:botA|group:c1'
  const key = `conversation:${chat}`
  const source = record(key, [chat])
  const binding = source.bindings?.[0]
  assert.ok(binding)
  binding.writable = false
  const stored = await scenario([source, record('conversation:wrong', [chat])], async ctx => {
    await remapChatKeys(ctx, { from: wecomKeyScheme, to: officialStyleScheme })
    const second = await remapChatKeys(ctx, { from: wecomKeyScheme, to: officialStyleScheme })
    assert.deepEqual(second.sessions, [])
  })
  assert.equal(stored.get(key)?.chat, 'wecom:botA|c1')
  assert.equal(stored.get(key)?.meta?.yootunWritable, false)
  assert.equal(stored.get('conversation:wrong')?.chat, undefined)
})
