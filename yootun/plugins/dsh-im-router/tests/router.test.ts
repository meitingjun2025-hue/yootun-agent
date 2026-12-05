/**
 * 路由行为测试（node --test，真实 @deepseek-ai/dsh-im + FakeAdapter）：规则命中
 * 与未命中按 `fallback` 处置（ignore 短路、default-dispatch 委托后置监听器）、
 * 每聊天会话键、oneshot、幂等重派不重复投递、composition 失效按 locale 回复
 * 可读错误并抛出、Config 加载期拒绝；托管会话在 `agent/created` 上被钉成
 * `never` 审批策略且落在 permission-presets 初始钉之后（真实 ApprovalService +
 * PermissionPresetService 装配，真机联调修复轮 4）：非托管 agent 与 `ask` 零动作，
 * 跨重启 resume 补钉一次且不重复。
 * 运行：`pnpm --filter @yootun/dsh-im-router test`。
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ImChatKey, ImMessageKey } from '@deepseek-ai/dsh-im'
import type { Session, SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import type { RouterComposition, RouterRule, RouterScope } from '../src/index.ts'
import { Config, assertRules } from '../src/index.ts'
import { boot, chatKey, conversationKey, deliver, waitFor, type Harness } from './support/host.ts'
import { MemoryStorageBackend } from './support/memory-backend.ts'

/**
 * The one rule the default boot routes with: source `team`, every chat kind, groups on mention,
 * per-chat conversations, delivered as `steer`.
 * @param overrides - fields to replace on the base rule.
 * @returns the rule.
 */
function rule(overrides: Partial<RouterRule> = {}): RouterRule {
  return {
    id: 'default',
    sources: ['team'],
    chats: [],
    users: [],
    scope: 'both',
    groupPolicy: 'mention',
    composition: { agentPreset: 'im', provider: 'mock', model: 'mock', cwd: '/tmp/yootun-im-router' },
    output: 'none',
    delivery: 'steer',
    sessionKey: 'conversation',
    ...overrides,
  }
}

/** Boot the harness with the default rule set, or with one rule whose fields are overridden. */
async function bootRouter(overrides: Partial<RouterRule> = {}): Promise<Harness> {
  return await boot({ rules: [rule(overrides)] })
}

test('a matched message is delivered into a per-chat conversation session', async () => {
  const harness = await bootRouter()
  try {
    await deliver(harness, { eventId: 'evt-1', messageId: 'm-1', chatId: 'chat-1', chatType: 'group', text: ' 你好', self: true })
    const outcome = await waitFor(() => harness.ctx.im.store.state(brandString<ImMessageKey>('fake:bot|m-1'))?.outcome)
    const record = harness.ctx.im.sessions.get(conversationKey('chat-1'))
    assert.ok(record !== undefined)
    assert.deepEqual(outcome, { kind: 'handled', by: 'yootun-im-router', sessions: [record.sessionId] })
    assert.equal(record.owner, 'yootun-im-router')
    assert.deepEqual(record.meta, { ruleId: 'default' })
    assert.deepEqual(record.bindings, [{ chat: brandString<ImChatKey>(chatKey('chat-1')), writable: true, home: true }])
    // The model saw the message under its `<im-chat>` header.
    await waitFor(() => harness.model.requests.length > 0)
    assert.match(harness.model.promptText(0), /<im-chat key="fake:bot\|chat-1" source="team" type="group" user="user-1" \/>/u)
  } finally {
    await harness.close()
  }
})

test('with fallback ignore, an unmatched message settles as the router outcome and later listeners see nothing', async () => {
  const harness = await bootRouter()
  try {
    // A listener behind the router (registered after it, so deeper in the waterfall).
    let calls = 0
    harness.ctx.on('im/message', async (_event, next) => {
      calls += 1
      return await next()
    })
    // A group message that does not mention the bot under the default `mention` policy.
    await deliver(harness, { eventId: 'evt-1', messageId: 'm-1', chatId: 'chat-1', chatType: 'group', text: '随便聊聊', self: false })
    const outcome = await waitFor(() => harness.ctx.im.store.state(brandString<ImMessageKey>('fake:bot|m-1'))?.outcome)
    assert.deepEqual(outcome, { kind: 'ignored', reason: 'yootun-im-router: no rule matched' })
    assert.equal(calls, 0)
    assert.deepEqual(harness.ctx.im.sessions.list({ owner: 'yootun-im-router' }), [])
    assert.equal(harness.model.requests.length, 0)
  } finally {
    await harness.close()
  }
})

test('with fallback default-dispatch, an unmatched message reaches the listeners behind the router', async () => {
  const harness = await boot({ rules: [rule()], fallback: 'default-dispatch' })
  try {
    let calls = 0
    harness.ctx.on('im/message', async () => {
      calls += 1
      return { kind: 'handled', by: 'echo-listener' }
    })
    await deliver(harness, { eventId: 'evt-1', messageId: 'm-1', chatId: 'chat-1', chatType: 'group', text: '随便聊聊', self: false })
    const outcome = await waitFor(() => harness.ctx.im.store.state(brandString<ImMessageKey>('fake:bot|m-1'))?.outcome)
    assert.equal(calls, 1)
    assert.deepEqual(outcome, { kind: 'handled', by: 'echo-listener' })
  } finally {
    await harness.close()
  }
})

test('a rule narrowed to one sender leaves other senders unmatched', async () => {
  const harness = await boot({ rules: [rule({ users: ['user-1'] })] })
  try {
    await deliver(harness, { eventId: 'evt-1', messageId: 'm-1', chatId: 'chat-1', chatType: 'direct', text: '你好', senderId: 'user-2' })
    const outcome = await waitFor(() => harness.ctx.im.store.state(brandString<ImMessageKey>('fake:bot|m-1'))?.outcome)
    assert.equal(outcome?.kind, 'ignored')
    assert.deepEqual(harness.ctx.im.sessions.list({ owner: 'yootun-im-router' }), [])
  } finally {
    await harness.close()
  }
})

// ---------------------------------------------------------------------------------------------------------------
// 来源通配与 bot 过滤：`'*'` 表示任意已准入来源（准入本身仍由 im 宿主的 sources
// 规则把关）；`bots` 按完整 bot id 或平台主键（末个冒号后的远端 id）比对，空 =
// 任意 bot。假平台的 bot id 是 `fake:bot`。

test('a source wildcard matches any admitted source', async () => {
  const harness = await bootRouter({ id: 'wild', sources: ['*'] })
  try {
    await deliver(harness, { eventId: 'evt-1', messageId: 'm-1', chatId: 'chat-1', chatType: 'group', text: ' 你好', self: true })
    const outcome = await waitFor(() => harness.ctx.im.store.state(brandString<ImMessageKey>('fake:bot|m-1'))?.outcome)
    assert.equal(outcome?.kind, 'handled', 'the wildcard rule routed the team-source message')
  } finally {
    await harness.close()
  }
})

test('a bot filter admits its own bot and leaves other bots unmatched', async () => {
  const harness = await bootRouter({ bots: ['fake:bot'] })
  try {
    await deliver(harness, { eventId: 'evt-1', messageId: 'm-1', chatId: 'chat-1', chatType: 'group', text: ' 你好', self: true })
    const outcome = await waitFor(() => harness.ctx.im.store.state(brandString<ImMessageKey>('fake:bot|m-1'))?.outcome)
    assert.equal(outcome?.kind, 'handled', 'the full bot id matched')
  } finally {
    await harness.close()
  }
  const other = await bootRouter({ bots: ['wecom:aibot_other'] })
  try {
    await deliver(other, { eventId: 'evt-1', messageId: 'm-1', chatId: 'chat-1', chatType: 'group', text: ' 你好', self: true })
    const outcome = await waitFor(() => other.ctx.im.store.state(brandString<ImMessageKey>('fake:bot|m-1'))?.outcome)
    assert.equal(outcome?.kind, 'ignored', 'another bot id stays unmatched')
    assert.deepEqual(other.ctx.im.sessions.list({ owner: 'yootun-im-router' }), [])
  } finally {
    await other.close()
  }
})

test('an empty bot filter admits every bot and the principal segment matches a renamed scheme', async () => {
  // 空 bots（schema 缺省形状）= 任意 bot：来源通配规则的既有部署语义不变。
  const empty = await bootRouter({ bots: [] })
  try {
    await deliver(empty, { eventId: 'evt-1', messageId: 'm-1', chatId: 'chat-1', chatType: 'group', text: ' 你好', self: true })
    const outcome = await waitFor(() => empty.ctx.im.store.state(brandString<ImMessageKey>('fake:bot|m-1'))?.outcome)
    assert.equal(outcome?.kind, 'handled')
  } finally {
    await empty.close()
  }
  // 平台主键口径：规则登记的 id 方案与事件 bot 不同（`wecom:bot` vs `fake:bot`），
  // 主键段（末个冒号后）一致即命中——替换适配器（同主键、不同 id 方案）零改动迁移。
  const renamed = await bootRouter({ bots: ['wecom:bot'] })
  try {
    await deliver(renamed, { eventId: 'evt-1', messageId: 'm-1', chatId: 'chat-1', chatType: 'group', text: ' 你好', self: true })
    const outcome = await waitFor(() => renamed.ctx.im.store.state(brandString<ImMessageKey>('fake:bot|m-1'))?.outcome)
    assert.equal(outcome?.kind, 'handled', 'the same principal under a renamed scheme matched')
  } finally {
    await renamed.close()
  }
})

test('each chat gets its own conversation session', async () => {
  const harness = await bootRouter()
  try {
    await deliver(harness, { eventId: 'evt-1', messageId: 'm-1', chatId: 'chat-1', chatType: 'group', text: ' 你好', self: true })
    await deliver(harness, { eventId: 'evt-2', messageId: 'm-2', chatId: 'chat-2', chatType: 'group', text: ' 在吗', self: true })
    await waitFor(() => harness.ctx.im.sessions.get(conversationKey('chat-2')) !== undefined)
    const owned = harness.ctx.im.sessions.list({ owner: 'yootun-im-router' })
    assert.deepEqual(owned.map(record => record.key).sort(), [conversationKey('chat-1'), conversationKey('chat-2')])
    // The two sessions are distinct hosted records.
    assert.notEqual(harness.ctx.im.sessions.get(conversationKey('chat-1'))?.sessionId,
      harness.ctx.im.sessions.get(conversationKey('chat-2'))?.sessionId)
  } finally {
    await harness.close()
  }
})

test('oneshot opens an ephemeral session keyed by the message', async () => {
  const harness = await bootRouter({ sessionKey: 'oneshot' })
  try {
    await deliver(harness, { eventId: 'evt-1', messageId: 'm-1', chatId: 'chat-1', chatType: 'direct', text: '一句话' })
    const first = await waitFor(() => harness.ctx.im.sessions.get('oneshot:fake:bot|m-1'))
    assert.equal(first.ephemeral, true)
    await deliver(harness, { eventId: 'evt-2', messageId: 'm-2', chatId: 'chat-1', chatType: 'direct', text: '再来一句' })
    await waitFor(() => harness.ctx.im.sessions.get('oneshot:fake:bot|m-2') !== undefined)
    const owned = harness.ctx.im.sessions.list({ owner: 'yootun-im-router' })
    assert.deepEqual(owned.map(record => record.key).sort(), ['oneshot:fake:bot|m-1', 'oneshot:fake:bot|m-2'])
  } finally {
    await harness.close()
  }
})

test('redelivering the same platform frame does not duplicate the delivery', async () => {
  const harness = await bootRouter()
  try {
    await deliver(harness, { eventId: 'evt-1', messageId: 'm-1', chatId: 'chat-1', chatType: 'group', text: ' 你好', self: true })
    await waitFor(() => harness.model.requests.length > 0)
    // The platform redelivers the same event: the intake remembers the frame and the router sees nothing new.
    await deliver(harness, { eventId: 'evt-1', messageId: 'm-1', chatId: 'chat-1', chatType: 'group', text: ' 你好', self: true })
    await new Promise(resolve => setTimeout(resolve, 100))
    assert.equal(harness.model.requests.length, 1)
    assert.equal(harness.ctx.im.sessions.get(conversationKey('chat-1'))?.generation, 0)
    assert.equal(harness.ctx.im.store.state(brandString<ImMessageKey>('fake:bot|m-1'))?.outcome?.kind, 'handled')
  } finally {
    await harness.close()
  }
})

test('a composition the host cannot resolve is answered, then rethrown', async () => {
  const harness = await boot({
    rules: [rule()],
    mount: async (_agentCtx, preset) => {
      throw new Error(`unknown agent preset ${preset}`)
    },
  })
  try {
    await deliver(harness, { eventId: 'evt-1', messageId: 'm-1', chatId: 'chat-1', chatType: 'direct', text: '你好' })
    // The chat hears one readable failure line (a plain platform send, not a renderer stream).
    const reply = await waitFor(() => harness.fake.calls('send').find(operation => !operation.error
      && JSON.stringify(operation.payload ?? {}).includes('消息未能进入会话')))
    assert.ok(reply !== undefined)
    // The message was NOT settled: the intake keeps it pending for a later, healthier pass.
    await new Promise(resolve => setTimeout(resolve, 100))
    assert.equal(harness.ctx.im.store.state(brandString<ImMessageKey>('fake:bot|m-1'))?.outcome, undefined)
    // The session record itself exists: `ensure` committed before the delivery failed.
    assert.ok(harness.ctx.im.sessions.get(conversationKey('chat-1')) !== undefined)
  } finally {
    await harness.close()
  }
})

test('the routing-failure reply follows the configured locale', async () => {
  const harness = await boot({
    rules: [rule()],
    locale: 'en',
    mount: async (_agentCtx, preset) => {
      throw new Error(`unknown agent preset ${preset}`)
    },
  })
  try {
    await deliver(harness, { eventId: 'evt-1', messageId: 'm-1', chatId: 'chat-1', chatType: 'direct', text: '你好' })
    const reply = await waitFor(() => harness.fake.calls('send').find(operation => !operation.error
      && JSON.stringify(operation.payload ?? {}).includes('The message could not enter the session')))
    assert.ok(reply !== undefined)
    assert.ok(JSON.stringify(reply.payload).includes('unknown agent preset im'))
  } finally {
    await harness.close()
  }
})

test('config load rejects an out-of-enum scope, a missing composition field, empty sources and duplicate ids', () => {
  const base = rule()
  const bogusScope: string = 'bogus'
  assert.throws(() => Config({ rules: [{ ...base, scope: bogusScope as RouterScope }] }), /scope/u)
  const incomplete = { agentPreset: 'im', provider: 'mock', cwd: '/w' } as RouterComposition
  assert.throws(() => Config({ rules: [{ ...base, composition: incomplete }] }), /model/u)
  assert.throws(() => assertRules([{ ...base, sources: [] }]), /no admission source/u)
  assert.throws(() => assertRules([base, { ...base, id: 'default' }]), /more than once/u)
  assert.doesNotThrow(() => assertRules([base]))
  assert.doesNotThrow(() => assertRules([{ ...base, sources: ['*'] }]), 'the wildcard is a non-empty sources list')
})

// ---------------------------------------------------------------------------------------------------------------
// 规则提供者（M3）：yootunImRules 在服务时的动态规则合并。

test('a mounted rule provider contributes rules ahead of the static set', async () => {
  const harness = await boot({ rules: [] })
  try {
    const provided: RouterRule = rule({ id: 'bot:principal', sources: ['team'], output: 'none' })
    harness.ctx.provide('yootunImRules', { list: () => [provided] })
    await deliver(harness, { eventId: 'evt-1', messageId: 'm-1', chatId: 'chat-1', chatType: 'group', text: ' 你好', self: true })
    const outcome = await waitFor(() => harness.ctx.im.store.state(brandString<ImMessageKey>('fake:bot|m-1'))?.outcome)
    const record = harness.ctx.im.sessions.get(conversationKey('chat-1'))
    assert.ok(record !== undefined, 'the provider rule routed the message')
    assert.deepEqual(outcome, { kind: 'handled', by: 'yootun-im-router', sessions: [record.sessionId] })
    assert.equal(record.meta?.ruleId, 'bot:principal')
  } finally {
    await harness.close()
  }
})

test('without the provider, the static rules route as before', async () => {
  // The harness mounts no yootunImRules service: the router falls back to its static set alone.
  const harness = await bootRouter()
  try {
    assert.equal(harness.ctx.get('yootunImRules'), undefined)
    await deliver(harness, { eventId: 'evt-1', messageId: 'm-1', chatId: 'chat-1', chatType: 'group', text: ' 你好', self: true })
    const outcome = await waitFor(() => harness.ctx.im.store.state(brandString<ImMessageKey>('fake:bot|m-1'))?.outcome)
    const record = harness.ctx.im.sessions.get(conversationKey('chat-1'))
    assert.ok(record !== undefined)
    assert.equal(record.meta?.ruleId, 'default')
    assert.equal(outcome?.kind, 'handled')
  } finally {
    await harness.close()
  }
})

test('a provider rule change takes effect on the next message without a reload', async () => {
  const harness = await boot({ rules: [] })
  try {
    let provided: RouterRule[] = []
    harness.ctx.provide('yootunImRules', { list: () => provided })
    // Empty provider set: the message matches nothing and settles ignored.
    await deliver(harness, { eventId: 'evt-1', messageId: 'm-1', chatId: 'chat-1', chatType: 'group', text: ' 你好', self: true })
    const ignored = await waitFor(() => harness.ctx.im.store.state(brandString<ImMessageKey>('fake:bot|m-1'))?.outcome)
    assert.equal(ignored?.kind, 'ignored')
    // The provider now returns a rule admitting the chat: the next message routes.
    provided = [rule({ id: 'bot:principal', sources: ['team'] })]
    await deliver(harness, { eventId: 'evt-2', messageId: 'm-2', chatId: 'chat-2', chatType: 'group', text: ' 你好', self: true })
    const record = await waitFor(() => harness.ctx.im.sessions.get(conversationKey('chat-2')))
    assert.equal(record.owner, 'yootun-im-router')
    assert.equal(record.meta?.ruleId, 'bot:principal')
    await waitFor(() => harness.ctx.im.store.state(brandString<ImMessageKey>('fake:bot|m-2'))?.outcome !== undefined)
    assert.equal(harness.ctx.im.store.state(brandString<ImMessageKey>('fake:bot|m-2'))?.outcome?.kind, 'handled')
  } finally {
    await harness.close()
  }
})

// ---------------------------------------------------------------------------------------------------------------
// 托管会话审批钉策略（真机联调修复轮 4）：IM 聊天里没有审批人，`ask` 会把需审批
// 的工具调用挂在占位卡直到 /stop 或重启；路由默认在 `agent/created` 上把托管会话
// 钉成 `never`（官方 permission-presets 以 `{ prepend: true }` 先钉初始策略，路由
// 的监听在其后运行，本组用例由真实 ApprovalService + PermissionPresetService 装配
// 验证顺序与终态）。

/** The `approval/policy` values of one session, in log order (the assertion projection). */
function approvalPolicies(session: Session): string[] {
  return session.snapshotEvents()
    .filter((event): event is Extract<SessionEvent, { type: 'approval/policy' }> => event.type === 'approval/policy')
    .map(event => event.data.policy)
}

test('a hosted session is pinned to approval never behind the presets initial pin', async () => {
  const harness = await bootRouter()
  try {
    await deliver(harness, { eventId: 'evt-1', messageId: 'm-1', chatId: 'chat-1', chatType: 'group', text: ' 你好', self: true })
    const record = await waitFor(() => harness.ctx.im.sessions.get(conversationKey('chat-1')))
    const agent = await waitFor(() => harness.ctx.agents.get(record.sessionId))
    // permission-presets 先钉（prepend：preset + sandbox + ask），路由后钉 never，
    // never 是最后一个 approval/policy 事件，即生效策略。
    assert.deepEqual(approvalPolicies(agent.session), ['ask', 'never'])
    assert.equal(harness.ctx.approval.overrideOf(agent.session), 'never')
  } finally {
    await harness.close()
  }
})

test('an agent outside the hosted sessions stays at the presets initial policy', async () => {
  const harness = await bootRouter()
  try {
    const handle = await harness.ctx.agents.create({
      sessionId: brandString<SessionId>('yootun-router-plain'),
      meta: { cwd: harness.root },
    })
    const agent = handle.agent
    assert.deepEqual(approvalPolicies(agent.session), ['ask'])
    assert.equal(harness.ctx.approval.overrideOf(agent.session), 'ask')
  } finally {
    await harness.close()
  }
})

test('approval ask keeps hosted sessions at the presets initial policy', async () => {
  const harness = await boot({ rules: [rule()], approval: 'ask' })
  try {
    await deliver(harness, { eventId: 'evt-1', messageId: 'm-1', chatId: 'chat-1', chatType: 'group', text: ' 你好', self: true })
    const record = await waitFor(() => harness.ctx.im.sessions.get(conversationKey('chat-1')))
    const agent = await waitFor(() => harness.ctx.agents.get(record.sessionId))
    assert.deepEqual(approvalPolicies(agent.session), ['ask'])
    assert.equal(harness.ctx.approval.overrideOf(agent.session), 'ask')
  } finally {
    await harness.close()
  }
})

test('a hosted session resumed after a restart gains the never pin once', { timeout: 30_000 }, async () => {
  // 共享存储 facility（`im_sessions` 记录跨 boot 存续，宿主 dispose 在各 boot 之间
  // 关闭域）+ 同一持久化根（会话日志跨 boot 存续）：三次 boot 复演真实重启。
  const root = await mkdtemp(join(tmpdir(), 'yootun-im-router-resume-'))
  const backend = new MemoryStorageBackend()
  const storageCtx = new Context()
  await storageCtx.plugin(Storage)
  storageCtx.storage.backend.register('memory', backend)
  const facility = new DomainFacility(storageCtx, { backend: 'memory', routes: {} })
  storageCtx.provide('storageDomain', facility)
  try {
    // Boot 1（approval ask）：会话只带 permission-presets 的初始 ask 钉。
    const first = await boot({ rules: [rule()], approval: 'ask', root, storage: facility })
    await deliver(first, { eventId: 'evt-1', messageId: 'm-1', chatId: 'chat-1', chatType: 'group', text: ' 你好', self: true })
    const record = await waitFor(() => first.ctx.im.sessions.get(conversationKey('chat-1')))
    const agent = await waitFor(() => first.ctx.agents.get(record.sessionId))
    await agent.whenIdle()
    assert.deepEqual(approvalPolicies(agent.session), ['ask'])
    await first.close()

    // Boot 2（默认 never）：同一记录键走确定性 sessionId 的 resume，agent/created
    // 再发，路由在 ask 之后追加 never。
    const second = await boot({ rules: [rule()], root, storage: facility })
    await deliver(second, { eventId: 'evt-2', messageId: 'm-2', chatId: 'chat-1', chatType: 'group', text: ' 在吗', self: true })
    const resumed = await waitFor(() => second.ctx.agents.get(record.sessionId))
    assert.deepEqual(approvalPolicies(resumed.session), ['ask', 'never'])
    assert.equal(second.ctx.approval.overrideOf(resumed.session), 'never')
    await second.close()

    // Boot 3：override 已是 never，resume 不重复追加。
    const third = await boot({ rules: [rule()], root, storage: facility })
    await deliver(third, { eventId: 'evt-3', messageId: 'm-3', chatId: 'chat-1', chatType: 'group', text: ' 再见', self: true })
    const again = await waitFor(() => third.ctx.agents.get(record.sessionId))
    assert.deepEqual(approvalPolicies(again.session), ['ask', 'never'])
    await third.close()
  } finally {
    await storageCtx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('a hosted session pinned never by an earlier deployment regains ask on resume', { timeout: 30_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'yootun-im-router-regain-'))
  const backend = new MemoryStorageBackend()
  const storageCtx = new Context()
  await storageCtx.plugin(Storage)
  storageCtx.storage.backend.register('memory', backend)
  const facility = new DomainFacility(storageCtx, { backend: 'memory', routes: {} })
  storageCtx.provide('storageDomain', facility)
  try {
    // Boot 1（默认 never，桥接缺席时的止血部署）：会话带上 never 钉。
    const first = await boot({ rules: [rule()], root, storage: facility })
    await deliver(first, { eventId: 'evt-1', messageId: 'm-1', chatId: 'chat-1', chatType: 'group', text: ' 你好', self: true })
    const record = await waitFor(() => first.ctx.im.sessions.get(conversationKey('chat-1')))
    const agent = await waitFor(() => first.ctx.agents.get(record.sessionId))
    await agent.whenIdle()
    assert.deepEqual(approvalPolicies(agent.session), ['ask', 'never'])
    await first.close()

    // Boot 2（桥接挂载，配置 ask）：resume 时追加 ask，桥接才能收到审批请求。
    const second = await boot({ rules: [rule()], approval: 'ask', root, storage: facility })
    await deliver(second, { eventId: 'evt-2', messageId: 'm-2', chatId: 'chat-1', chatType: 'group', text: ' 在吗', self: true })
    const resumed = await waitFor(() => second.ctx.agents.get(record.sessionId))
    assert.deepEqual(approvalPolicies(resumed.session), ['ask', 'never', 'ask'])
    assert.equal(second.ctx.approval.overrideOf(resumed.session), 'ask')
    await second.close()
  } finally {
    await storageCtx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------------------------------------------
// 规则级审批策略（微信接入工单 M0）：RouterRule.approval 显式 ask / never 覆盖
// 全局配置，inherit（与缺省）沿用全局；规则按会话记录的 meta.ruleId 指回，在
// 与消息路由同一读取顺序的规则集里查找；规则已删除的旧会话按全局配置。

test('the static rule schema defaults approval to inherit', () => {
  const validated = Config({ rules: [rule()] })
  assert.equal(validated.rules[0]?.approval, 'inherit')
  assert.equal(Config({ rules: [rule({ approval: 'never' })] }).rules[0]?.approval, 'never')
})

test('a rule pinning never overrides a global ask', async () => {
  const harness = await boot({ rules: [rule({ id: 'bot:x', approval: 'never' })], approval: 'ask' })
  try {
    await deliver(harness, { eventId: 'evt-1', messageId: 'm-1', chatId: 'chat-1', chatType: 'group', text: ' 你好', self: true })
    const record = await waitFor(() => harness.ctx.im.sessions.get(conversationKey('chat-1')))
    const agent = await waitFor(() => harness.ctx.agents.get(record.sessionId))
    assert.equal(record.meta?.ruleId, 'bot:x')
    assert.deepEqual(approvalPolicies(agent.session), ['ask', 'never'])
    assert.equal(harness.ctx.approval.overrideOf(agent.session), 'never')
  } finally {
    await harness.close()
  }
})

test('a rule pinning ask overrides a global never', async () => {
  const harness = await boot({ rules: [rule({ id: 'bot:x', approval: 'ask' })] })
  try {
    await deliver(harness, { eventId: 'evt-1', messageId: 'm-1', chatId: 'chat-1', chatType: 'group', text: ' 你好', self: true })
    const record = await waitFor(() => harness.ctx.im.sessions.get(conversationKey('chat-1')))
    const agent = await waitFor(() => harness.ctx.agents.get(record.sessionId))
    assert.deepEqual(approvalPolicies(agent.session), ['ask'])
    assert.equal(harness.ctx.approval.overrideOf(agent.session), 'ask')
  } finally {
    await harness.close()
  }
})

test('a rule marked inherit keeps the global policy', async () => {
  const harness = await boot({ rules: [rule({ id: 'bot:x', approval: 'inherit' })], approval: 'ask' })
  try {
    await deliver(harness, { eventId: 'evt-1', messageId: 'm-1', chatId: 'chat-1', chatType: 'group', text: ' 你好', self: true })
    const record = await waitFor(() => harness.ctx.im.sessions.get(conversationKey('chat-1')))
    const agent = await waitFor(() => harness.ctx.agents.get(record.sessionId))
    assert.deepEqual(approvalPolicies(agent.session), ['ask'])
    assert.equal(harness.ctx.approval.overrideOf(agent.session), 'ask')
  } finally {
    await harness.close()
  }
})

test('a session whose rule is gone falls back to the global policy on resume', { timeout: 30_000 }, async () => {
  // 共享存储 facility 与持久化根：跨 boot 复演「规则已删除后的 resume」（同一
  // boot 内 agent 已存在，resume 不重新发 agent/created）。
  const root = await mkdtemp(join(tmpdir(), 'yootun-im-router-rule-gone-'))
  const backend = new MemoryStorageBackend()
  const storageCtx = new Context()
  await storageCtx.plugin(Storage)
  storageCtx.storage.backend.register('memory', backend)
  const facility = new DomainFacility(storageCtx, { backend: 'memory', routes: {} })
  storageCtx.provide('storageDomain', facility)
  try {
    // Boot 1：规则 temp 显式钉 ask，会话创建时钉 ask。
    const first = await boot({ rules: [], root, storage: facility })
    first.ctx.provide('yootunImRules', { list: () => [rule({ id: 'temp', sources: ['team'], approval: 'ask' })] })
    await deliver(first, { eventId: 'evt-1', messageId: 'm-1', chatId: 'chat-1', chatType: 'group', text: ' 你好', self: true })
    const record = await waitFor(() => first.ctx.im.sessions.get(conversationKey('chat-1')))
    const agent = await waitFor(() => first.ctx.agents.get(record.sessionId))
    await agent.whenIdle()
    assert.equal(record.meta?.ruleId, 'temp')
    assert.deepEqual(approvalPolicies(agent.session), ['ask'])
    await first.close()

    // Boot 2：规则 temp 被删除（现规则集只有 bot:other，无 approval 成员）。同
    // 聊天第二条消息恢复同一会话，meta.ruleId 指回的规则不在集内 → 按全局（schema
    // 缺省 never）补钉。
    const second = await boot({ rules: [], root, storage: facility })
    second.ctx.provide('yootunImRules', { list: () => [rule({ id: 'bot:other', sources: ['team'] })] })
    await deliver(second, { eventId: 'evt-2', messageId: 'm-2', chatId: 'chat-1', chatType: 'group', text: ' 在吗', self: true })
    const resumed = await waitFor(() => {
      const handle = second.ctx.agents.get(record.sessionId)
      if (handle === undefined) return undefined
      return approvalPolicies(handle.session).length === 2 ? handle : undefined
    })
    assert.equal(second.ctx.approval.overrideOf(resumed.session), 'never')
    await second.close()
  } finally {
    await storageCtx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})
