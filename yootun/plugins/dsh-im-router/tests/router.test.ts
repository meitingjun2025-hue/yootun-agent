/**
 * 路由行为测试（node --test，真实 @deepseek-ai/dsh-im + FakeAdapter）：规则命中
 * 与未命中按 `fallback` 处置（ignore 短路、default-dispatch 委托后置监听器）、
 * 每聊天会话键、oneshot、幂等重派不重复投递、composition 失效按 locale 回复
 * 可读错误并抛出、Config 加载期拒绝；托管会话在 `agent/created` 上被钉成
 * `never` 审批策略且落在 permission-presets 初始钉之后（真实 ApprovalService +
 * PermissionPresetService 装配，真机联调修复轮 4）：非托管 agent 与 `ask` 零动作，
 * 跨重启 resume 补钉一次且不重复。
 * 投递前钩子：会话 ensure 后先同步登记到达（先于询问的 await 冲刷），再询问
 * 记录型 `yootunImPresetPolicy` 替身，覆盖 collect 的 inject 静默投递与登记、
 * deliver 逐字基线、钩子内投递顺序、裁决或投递失败只撤销本次到达预占、
 * 钩子失败保持 pending 与未命中不调用。
 * 运行：`pnpm --filter @yootun/dsh-im-router test`。
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ImChatKey, ImMessage, ImMessageKey, ImOutcome } from '@deepseek-ai/dsh-im'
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

/** Session facts passed to the intake hook. */
type IntakeSession = {
  sessionId: SessionId
  agentPreset: string
}

/** Router's structural intake-policy face for recording stand-ins. */
type IntakePolicy = {
  intakeModeFor(session: IntakeSession, message: ImMessage): Promise<'collect' | 'deliver'>
  intakeCollected(sessionId: SessionId, message: ImMessage): Promise<void>
}

/** One `intakeModeFor` observation. */
type RecordedIntakeMode = {
  session: IntakeSession
  message: ImMessage
}

/** One successful `intakeCollected` callback. */
type RecordedIntakeCollection = {
  sessionId: SessionId
  message: ImMessage
}

// 安装策略替身时把服务名放宽为 string：Context 的类型化 provide 重载要求真实
// 服务类，而这是测试替身，应走非类型化名称重载。
function installIntakePolicy(ctx: Context, policy: IntakePolicy): void {
  const name: string = 'yootunImPresetPolicy'
  ctx.provide(name, policy)
}

/**
 * Text-compare an outcome after replacing its own harness's session id, which cannot be identical
 * across two isolated boots.
 * @param outcome - the recorded router outcome.
 * @param sessionId - the session id to normalize.
 * @returns stable comparison text.
 */
function outcomeText(outcome: ImOutcome, sessionId: SessionId): string {
  if (outcome.kind !== 'handled') return JSON.stringify(outcome)
  const sessions = outcome.sessions ?? []
  return JSON.stringify({ ...outcome, sessions: sessions.map(id => id === sessionId ? '<session>' : id) })
}

/**
 * Create a recording intake-policy stand-in.
 * @param verdict - a fixed verdict, or a verdict selected by zero-based call index.
 * @param beforeDeliver - optional work performed after recording and before returning the verdict.
 * @returns the recorded modes and collections plus the policy methods.
 */
function recordingIntakePolicy(
  verdict: 'collect' | 'deliver' | ((index: number) => 'collect' | 'deliver'),
  beforeDeliver?: (session: IntakeSession) => Promise<void>,
): {
  modes: RecordedIntakeMode[]
  collected: RecordedIntakeCollection[]
  intakeModeFor(session: IntakeSession, message: ImMessage): Promise<'collect' | 'deliver'>
  intakeCollected(sessionId: SessionId, message: ImMessage): Promise<void>
} {
  const modes: RecordedIntakeMode[] = []
  const collected: RecordedIntakeCollection[] = []
  return {
    modes,
    collected,
    async intakeModeFor(session, message) {
      modes.push({ session, message })
      await beforeDeliver?.(session)
      return typeof verdict === 'function' ? verdict(modes.length - 1) : verdict
    },
    async intakeCollected(sessionId, message) {
      collected.push({ sessionId, message })
    },
  }
}

test('群聊话题未提及机器人时不按私聊创建会话', async () => {
  const harness = await bootRouter()
  try {
    await deliver(harness, {
      eventId: 'evt-thread', messageId: 'm-thread', chatId: 'group-1#root', chatType: 'thread',
      parent: { id: 'group-1', type: 'group' }, text: '普通群聊', self: false,
    })
    const outcome = await waitFor(() => harness.ctx.im.store.state(brandString<ImMessageKey>('fake:bot|m-thread'))?.outcome)
    assert.equal(outcome.kind, 'ignored')
    assert.equal(harness.ctx.im.sessions.get(conversationKey('group-1#root')), undefined)
  } finally {
    await harness.close()
  }
})

test('a matched message is delivered into a per-chat conversation session', async () => {
  const harness = await bootRouter()
  try {
    await deliver(harness, { eventId: 'evt-1', messageId: 'm-1', chatId: 'chat-1', chatType: 'group', text: ' 你好', self: true })
    const outcome = await waitFor(() => harness.ctx.im.store.state(brandString<ImMessageKey>('fake:bot|m-1'))?.outcome)
    const record = harness.ctx.im.sessions.get(conversationKey('chat-1'))
    assert.ok(record !== undefined)
    assert.deepEqual(outcome, { kind: 'handled', by: 'yootun-im-router', sessions: [record.sessionId] })
    assert.equal(record.owner, 'yootun-im-router')
    assert.deepEqual(record.meta, { ruleId: 'default', yootunWritable: true })
    assert.equal(record.chat, brandString<ImChatKey>(chatKey('chat-1')))
    const restricted = { ...record, meta: { ...record.meta, yootunWritable: false } }
    for (const kind of ['write', 'output'] as const) {
      await assert.rejects(harness.ctx.im.resolveChat({ session: restricted, kind, purpose: 'im_send_file' }), /read-only/)
    }
    assert.equal((await harness.ctx.im.resolveChat({ session: restricted, kind: 'read', purpose: 'im_read' })).key, record.chat)
    // The model saw the message under its `<im-chat>` header.
    await waitFor(() => harness.model.requests.length > 0)
    assert.match(harness.model.promptText(0), /<im-chat key="fake:bot\|chat-1" source="team" type="group" user="user-1" \/>/u)
  } finally {
    await harness.close()
  }
})

// ---------------------------------------------------------------------------------------------------------------
// 投递前钩子：会话 ensure 之后、投递之前询问可选 intake 策略；钩子缺席时
// 路由保持既有投递行为。

test('a collect verdict silently injects the message and registers it after delivery', async () => {
  // followup 原文是显式唤醒；inject 收集文本只入队，不产生自己的模型请求。
  const harness = await bootRouter({ delivery: 'followup' })
  const hook = recordingIntakePolicy(index => index === 0 ? 'collect' : 'deliver')
  installIntakePolicy(harness.ctx, hook)
  try {
    // 夹具只能发文本；这里用官方渲染器会保留的图片标签文本驱动替身，只验证
    // router 的 collect 投递契约，不依赖真实图片准入。
    await deliver(harness, { eventId: 'evt-1', messageId: 'm-1', chatId: 'chat-1', chatType: 'group', text: '[图片 #12.1]', self: true })
    const collection = await waitFor(() => hook.collected[0])
    assert.equal(hook.modes.length, 1)
    assert.equal(hook.collected.length, 1)
    assert.equal(harness.model.requests.length, 0, 'inject collection did not wake the model')
    assert.equal(collection.sessionId, hook.modes[0]?.session.sessionId)
    assert.deepEqual(collection.message, hook.modes[0]?.message)

    await deliver(harness, { eventId: 'evt-2', messageId: 'm-2', chatId: 'chat-1', chatType: 'group', text: '后续文本', self: true })
    const outcome = await waitFor(() => harness.ctx.im.store.state(brandString<ImMessageKey>('fake:bot|m-2'))?.outcome)
    await waitFor(() => harness.model.requests.length > 0)
    const record = harness.ctx.im.sessions.get(conversationKey('chat-1'))
    assert.ok(record !== undefined)
    assert.equal(harness.model.requests.length, 1)
    const prompt = harness.model.promptText(0)
    assert.match(prompt, /<im-chat key="fake:bot\|chat-1" source="team" type="group" user="user-1" \/>/u)
    assert.ok(prompt.includes('[图片 #12.1]'))
    assert.ok(prompt.includes('后续文本'))
    assert.deepEqual(outcome, { kind: 'handled', by: 'yootun-im-router', sessions: [record.sessionId] })
  } finally {
    await harness.close()
  }
})

test('a deliver verdict keeps the model request and outcome identical to routing without a hook', async () => {
  let plainPrompt = ''
  let plainOutcomeText = ''
  const plain = await bootRouter()
  try {
    await deliver(plain, { eventId: 'evt-1', messageId: 'm-1', chatId: 'chat-1', chatType: 'group', text: ' 你好', self: true })
    await waitFor(() => plain.model.requests.length > 0)
    const plainOutcome = await waitFor(() => plain.ctx.im.store.state(brandString<ImMessageKey>('fake:bot|m-1'))?.outcome)
    const plainRecord = plain.ctx.im.sessions.get(conversationKey('chat-1'))
    assert.ok(plainRecord !== undefined)
    assert.deepEqual(plainOutcome, { kind: 'handled', by: 'yootun-im-router', sessions: [plainRecord.sessionId] })
    plainOutcomeText = outcomeText(plainOutcome, plainRecord.sessionId)
    plainPrompt = plain.model.promptText(0)
  } finally {
    await plain.close()
  }
  const hooked = await bootRouter()
  const hook = recordingIntakePolicy('deliver')
  installIntakePolicy(hooked.ctx, hook)
  try {
    await deliver(hooked, { eventId: 'evt-1', messageId: 'm-1', chatId: 'chat-1', chatType: 'group', text: ' 你好', self: true })
    await waitFor(() => hooked.model.requests.length > 0)
    const hookedOutcome = await waitFor(() => hooked.ctx.im.store.state(brandString<ImMessageKey>('fake:bot|m-1'))?.outcome)
    const hookedRecord = hooked.ctx.im.sessions.get(conversationKey('chat-1'))
    assert.ok(hookedRecord !== undefined)
    assert.equal(hook.modes.length, 1)
    assert.equal(hook.collected.length, 0)
    assert.equal(hooked.model.promptText(0), plainPrompt)
    assert.deepEqual(hookedOutcome, { kind: 'handled', by: 'yootun-im-router', sessions: [hookedRecord.sessionId] })
    assert.equal(outcomeText(hookedOutcome, hookedRecord.sessionId), plainOutcomeText)
  } finally {
    await hooked.close()
  }
})

test('without an intake policy, routing keeps the pre-hook baseline', async () => {
  const harness = await bootRouter()
  try {
    await deliver(harness, { eventId: 'evt-1', messageId: 'm-1', chatId: 'chat-1', chatType: 'group', text: ' 你好', self: true })
    await waitFor(() => harness.model.requests.length > 0)
    const outcome = await waitFor(() => harness.ctx.im.store.state(brandString<ImMessageKey>('fake:bot|m-1'))?.outcome)
    const record = harness.ctx.im.sessions.get(conversationKey('chat-1'))
    assert.ok(record !== undefined)
    assert.match(harness.model.promptText(0), /<im-chat key="fake:bot\|chat-1" source="team" type="group" user="user-1" \/>/u)
    assert.ok(harness.model.promptText(0).includes(' 你好'))
    assert.deepEqual(outcome, { kind: 'handled', by: 'yootun-im-router', sessions: [record.sessionId] })
  } finally {
    await harness.close()
  }
})

test('the intake hook sees the ensured session and its configured preset', async () => {
  const harness = await bootRouter()
  try {
    const observations: { seen: NonNullable<ReturnType<Harness['ctx']['im']['sessions']['get']>>; session: IntakeSession }[] = []
    const hook: IntakePolicy = {
      async intakeModeFor(session, _message) {
        const seen = harness.ctx.im.sessions.get(conversationKey('chat-1'))
        if (seen === undefined) throw new Error('the session was not ensured before the intake hook')
        observations.push({ seen, session })
        return 'deliver'
      },
      async intakeCollected() {},
    }
    installIntakePolicy(harness.ctx, hook)
    await deliver(harness, { eventId: 'evt-1', messageId: 'm-1', chatId: 'chat-1', chatType: 'group', text: ' 你好', self: true })
    const observation = await waitFor(() => observations[0])
    const outcome = await waitFor(() => harness.ctx.im.store.state(brandString<ImMessageKey>('fake:bot|m-1'))?.outcome)
    assert.equal(outcome?.kind, 'handled')
    assert.equal(observation.seen.sessionId, observation.session.sessionId)
    assert.equal(observation.session.agentPreset, 'im')
  } finally {
    await harness.close()
  }
})

test('a followup delivered inside the hook becomes its own turn before the routed text', async () => {
  const harness = await bootRouter()
  const hook = recordingIntakePolicy('deliver', async session => {
    await harness.ctx.im.sessions.deliver(session.sessionId, {
      id: 'hook-followup',
      mode: 'followup',
      content: [{ type: 'text', text: 'hook-followup' }],
    })
  })
  installIntakePolicy(harness.ctx, hook)
  try {
    await deliver(harness, { eventId: 'evt-1', messageId: 'm-1', chatId: 'chat-1', chatType: 'group', text: '用户文本', self: true })
    await waitFor(() => harness.model.requests.length >= 2)
    const record = harness.ctx.im.sessions.get(conversationKey('chat-1'))
    assert.ok(record !== undefined)
    const agent = await waitFor(() => harness.ctx.agents.get(record.sessionId))
    await agent.whenIdle()
    assert.equal(harness.model.requests.length, 2)
    const outcome = await waitFor(() => harness.ctx.im.store.state(brandString<ImMessageKey>('fake:bot|m-1'))?.outcome)
    assert.equal(outcome?.kind, 'handled')
    const followupPrompt = harness.model.promptText(0)
    assert.ok(followupPrompt.includes('hook-followup'))
    assert.ok(!followupPrompt.includes('用户文本'))
    assert.ok(harness.model.promptText(1).includes('用户文本'))
  } finally {
    await harness.close()
  }
})

test('an intake hook failure is answered and leaves the message pending', async () => {
  const harness = await bootRouter()
  const hook: IntakePolicy = {
    async intakeModeFor() {
      throw new Error('intake hook failed')
    },
    async intakeCollected() {},
  }
  installIntakePolicy(harness.ctx, hook)
  try {
    await deliver(harness, { eventId: 'evt-1', messageId: 'm-1', chatId: 'chat-1', chatType: 'direct', text: '你好' })
    const reply = await waitFor(() => harness.fake.calls('send').find(operation => !operation.error
      && JSON.stringify(operation.payload ?? {}).includes('消息未能进入会话')))
    assert.ok(reply !== undefined)
    assert.ok(JSON.stringify(reply.payload).includes('intake hook failed'))
    const state = harness.ctx.im.store.state(brandString<ImMessageKey>('fake:bot|m-1'))
    assert.equal(state?.outcome, undefined)
    assert.ok(harness.ctx.im.sessions.get(conversationKey('chat-1')) !== undefined)
  } finally {
    await harness.close()
  }
})

// ---------------------------------------------------------------------------------------------------------------
// 到达登记：与 intake 策略同一装配面；只有完整 intake 策略在场时才登记。登记在
// 会话 ensure 之后同步发生，先于裁决询问的 await 冲刷（并发入站不得抢先登记），
// 裁决或投递失败只撤销本次预占，钩子自身失败走既有路由失败路径。

/** Router's structural intake-policy face including the optional arrival hook. */
type IntakePolicyWithArrival = IntakePolicy & {
  intakeArrival?(session: IntakeSession, message: ImMessage): { complete(): void; revoke(): void }
}

test('到达登记与 intake 策略同一对象：登记先于裁决询问，成功后补全，不再撤销', async () => {
  const harness = await bootRouter()
  try {
    const order: string[] = []
    const hook: IntakePolicyWithArrival = {
      async intakeModeFor() {
        order.push('mode')
        return 'deliver'
      },
      async intakeCollected() {},
      intakeArrival() {
        order.push('arrive')
        return { complete: () => { order.push('complete') }, revoke: () => { order.push('revoke') } }
      },
    }
    installIntakePolicy(harness.ctx, hook)
    await deliver(harness, { eventId: 'evt-1', messageId: 'm-1', chatId: 'chat-1', chatType: 'group', text: '你好', self: true })
    await waitFor(() => harness.ctx.im.store.state(brandString<ImMessageKey>('fake:bot|m-1'))?.outcome !== undefined)
    await waitFor(() => order.includes('complete'))
    assert.deepEqual(order, ['arrive', 'mode', 'complete'], '登记在裁决询问之前完成（await 会冲刷事件循环），成功后只补全一次')
  } finally {
    await harness.close()
  }
})

test('收集裁决失败撤销本次到达预占并走既有路由失败路径', async () => {
  const harness = await bootRouter()
  try {
    const events: string[] = []
    const hook: IntakePolicyWithArrival = {
      async intakeModeFor() {
        throw new Error('offline flush')
      },
      async intakeCollected() {},
      intakeArrival() {
        events.push('arrive')
        return { complete: () => { events.push('complete') }, revoke: () => { events.push('revoke') } }
      },
    }
    installIntakePolicy(harness.ctx, hook)
    await deliver(harness, { eventId: 'evt-1', messageId: 'm-1', chatId: 'chat-1', chatType: 'group', text: '你好', self: true })
    const reply = await waitFor(() => harness.fake.calls('send').find(operation => !operation.error
      && JSON.stringify(operation.payload ?? {}).includes('消息未能进入会话')))
    assert.ok(JSON.stringify(reply.payload).includes('offline flush'))
    assert.deepEqual(events, ['arrive', 'revoke'], '裁决失败只撤销本次预占，无补全')
    const state = harness.ctx.im.store.state(brandString<ImMessageKey>('fake:bot|m-1'))
    assert.equal(state?.outcome, undefined)
  } finally {
    await harness.close()
  }
})

test('投递失败撤销本次到达预占：会话在询问期间被重置，deliver 抛出后走失败路径', async () => {
  const harness = await bootRouter()
  try {
    const events: string[] = []
    const hook: IntakePolicyWithArrival = {
      async intakeModeFor(_session, message) {
        // 在挂起的询问中重置会话：随后 deliver 的投递意图因旧代次已退役被拒绝，
        // 这条真实宿主路径让 event.deliver 本身抛错（reset 竞态语义）。
        await harness.ctx.im.sessions.reset(conversationKey('chat-1'), 'reset while asking')
        assert.ok(message.key.length > 0)
        return 'deliver'
      },
      async intakeCollected() {},
      intakeArrival() {
        events.push('arrive')
        return { complete: () => { events.push('complete') }, revoke: () => { events.push('revoke') } }
      },
    }
    installIntakePolicy(harness.ctx, hook)
    // deliver 的错误在 im 宿主的 dispatch 中被记录为 pending，不冒泡到平台接收；
    // 失败证据是失败回复、到达预占被撤销和未结算的消息。
    await deliver(harness, { eventId: 'evt-1', messageId: 'm-1', chatId: 'chat-1', chatType: 'group', text: '你好', self: true })
    await waitFor(() => events.includes('revoke'))
    assert.deepEqual(events, ['arrive', 'revoke'], '投递失败只撤销本次预占，无补全')
    const reply = await waitFor(() => harness.fake.calls('send').find(operation => !operation.error
      && JSON.stringify(operation.payload ?? {}).includes('消息未能进入会话')))
    assert.ok(reply !== undefined)
    const state = harness.ctx.im.store.state(brandString<ImMessageKey>('fake:bot|m-1'))
    assert.equal(state?.outcome, undefined, '失败投递的消息保持 pending，不结算结果')
  } finally {
    await harness.close()
  }
})

test('缺少完整 intake 策略时不发生到达登记', async () => {
  // 到达登记挂在完整 intake 装配面上；只有到达钩子的部分策略不触发登记，
  // 也不得绕过统一的策略装配面单独解析。
  const harness = await bootRouter()
  try {
    let arrivals = 0
    const partial = { intakeArrival: () => { arrivals += 1; return { complete: () => undefined, revoke: () => undefined } } }
    const name: string = 'yootunImPresetPolicy'
    harness.ctx.provide(name, partial)
    await deliver(harness, { eventId: 'evt-1', messageId: 'm-1', chatId: 'chat-1', chatType: 'group', text: '你好', self: true })
    await waitFor(() => harness.ctx.im.store.state(brandString<ImMessageKey>('fake:bot|m-1'))?.outcome !== undefined)
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.equal(arrivals, 0, '部分策略的到达钩子不被路由调用')
  } finally {
    await harness.close()
  }
})

test('collect 路径的到达预占在静默注入成功后补全，收图登记随后', async () => {
  const harness = await bootRouter({ delivery: 'followup' })
  try {
    const order: string[] = []
    const hook: IntakePolicyWithArrival = {
      async intakeModeFor() {
        order.push('mode')
        return 'collect'
      },
      async intakeCollected() {
        order.push('collected')
      },
      intakeArrival() {
        order.push('arrive')
        return { complete: () => { order.push('complete') }, revoke: () => { order.push('revoke') } }
      },
    }
    installIntakePolicy(harness.ctx, hook)
    await deliver(harness, { eventId: 'evt-1', messageId: 'm-1', chatId: 'chat-1', chatType: 'group', text: '[图片 #12.1]', self: true })
    await waitFor(() => order.includes('collected'))
    assert.deepEqual(order, ['arrive', 'mode', 'complete', 'collected'],
      '登记先于裁决；注入成功后先补全到达预占，收图登记随后（保留原顺序）')
    assert.equal(harness.model.requests.length, 0, 'inject collection did not wake the model')
  } finally {
    await harness.close()
  }
})

test('到达登记钩子失败走既有路由失败路径', async () => {
  const harness = await bootRouter()
  const hook: IntakePolicyWithArrival = {
    async intakeModeFor() {
      return 'deliver'
    },
    async intakeCollected() {},
    intakeArrival() {
      throw new Error('arrival failed')
    },
  }
  installIntakePolicy(harness.ctx, hook)
  try {
    await deliver(harness, { eventId: 'evt-1', messageId: 'm-1', chatId: 'chat-1', chatType: 'direct', text: '你好' })
    const reply = await waitFor(() => harness.fake.calls('send').find(operation => !operation.error
      && JSON.stringify(operation.payload ?? {}).includes('消息未能进入会话')))
    assert.ok(reply !== undefined)
    assert.ok(JSON.stringify(reply.payload).includes('arrival failed'))
    const state = harness.ctx.im.store.state(brandString<ImMessageKey>('fake:bot|m-1'))
    assert.equal(state?.outcome, undefined)
  } finally {
    await harness.close()
  }
})

test('an unmatched message skips the hook and each matched message invokes it once', async () => {
  const harness = await bootRouter()
  const hook = recordingIntakePolicy('deliver')
  installIntakePolicy(harness.ctx, hook)
  try {
    await deliver(harness, { eventId: 'evt-1', messageId: 'm-1', chatId: 'chat-1', chatType: 'group', text: '随便聊聊', self: false })
    const ignored = await waitFor(() => harness.ctx.im.store.state(brandString<ImMessageKey>('fake:bot|m-1'))?.outcome)
    assert.deepEqual(ignored, { kind: 'ignored', reason: 'yootun-im-router: no rule matched' })
    assert.equal(hook.modes.length, 0)
    assert.equal(hook.collected.length, 0)

    await deliver(harness, { eventId: 'evt-2', messageId: 'm-2', chatId: 'chat-1', chatType: 'group', text: '第一条', self: true })
    await deliver(harness, { eventId: 'evt-3', messageId: 'm-3', chatId: 'chat-1', chatType: 'group', text: '第二条', self: true })
    await waitFor(() => hook.modes.length === 2)
    await waitFor(() => harness.ctx.im.store.state(brandString<ImMessageKey>('fake:bot|m-3'))?.outcome !== undefined)
    assert.deepEqual(hook.modes.map(mode => mode.message.key), [brandString<ImMessageKey>('fake:bot|m-2'), brandString<ImMessageKey>('fake:bot|m-3')])
    assert.equal(hook.collected.length, 0)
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

test('a routing failure on a sanitized preset answers one fixed line without the raw error', async () => {
  const harness = await boot({
    rules: [rule({ composition: { agentPreset: 'yootun-weixin-video', provider: 'mock', model: 'mock', cwd: '/tmp/yootun-im-router' } })],
    mount: async (_agentCtx, preset) => {
      throw new Error(`unknown agent preset ${preset} (secret=abc)`)
    },
  })
  try {
    await deliver(harness, { eventId: 'evt-1', messageId: 'm-1', chatId: 'chat-1', chatType: 'direct', text: '你好' })
    const reply = await waitFor(() => harness.fake.calls('send').find(operation => !operation.error
      && JSON.stringify(operation.payload ?? {}).includes('消息暂时未能进入会话')))
    assert.ok(reply !== undefined)
    const payload = JSON.stringify(reply.payload)
    assert.ok(!payload.includes('unknown agent preset'), '固定句不携带原始错误文本')
    assert.ok(!payload.includes('secret=abc'), '固定句不携带凭证样式的错误片段')
    // The message was NOT settled: the intake keeps it pending for a later, healthier pass.
    await new Promise(resolve => setTimeout(resolve, 100))
    assert.equal(harness.ctx.im.store.state(brandString<ImMessageKey>('fake:bot|m-1'))?.outcome, undefined)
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
