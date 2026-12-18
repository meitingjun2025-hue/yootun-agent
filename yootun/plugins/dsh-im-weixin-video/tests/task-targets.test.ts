/**
 * 任务目标选择回归：补发与取链接按会话身份门授权（不依赖草稿展示锁——取消草
 * 稿、另起新稿或重启后不误拦；双主或归属漂移期间到达的登记身份恢复后不放行）；
 * 任务短编号从意图 id 稳定派生，列表过滤与任务状态变化不改变编号，未知编号拒
 * 绝不猜测；目标按当前精确会话身份过滤，换绑后旧任务不显示、不回选、不泄露；
 * 无明示目标时未决提交优先于旧终态。付费确认仍走展示授权门，不因此放松。
 * 运行：`pnpm --filter @yootun/dsh-im-weixin-video test`。
 */
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { brandString } from '@deepseek-ai/dsh-brand'
import { FsTargetKey, FsVersion } from '@deepseek-ai/dsh-fs'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ImChatKey, ImMediaFileItem, ImMessage, ImMessageKey, ImSendResult, ImSessionRecord, ImSourceId } from '@deepseek-ai/dsh-im'
import { h } from '@deepseek-ai/cordis-plugin-im-core'
import { WeixinVideoOps } from '../src/generation.ts'
import { relayUserMessageIdOf, sessionIdentityOf } from '../src/intake.ts'
import { sessionOwnershipOf } from '../src/operation-store.ts'
import { SUBMISSION_UNCERTAIN_TEXT } from '../src/replies.ts'
import { runVideoGenerate, runVideoReply, SessionAngleMaps, SessionWorkflowSelections, taskRefOf, type MediaToolHost } from '../src/tools.ts'
import { resolveWorkflow } from '../src/workflow.ts'
import { validConfig } from './support/config.ts'

const chatKey = brandString<ImChatKey>('weixin:bot-1|user:alice')
const rebornChatKey = brandString<ImChatKey>('weixin:bot-1|user:bob')

/** 一个会话的宿主记录；身份与代次与生产装配同构。 */
function sessionRecord(sessionId: string, options: { readonly chat?: ImChatKey; readonly owner?: string } = {}): ImSessionRecord {
  const chat = options.chat ?? chatKey
  return {
    sessionId: brandString<SessionId>(sessionId),
    key: `conversation:${chat}`,
    owner: options.owner ?? 'test',
    composition: { agentPreset: 'yootun-weixin-video', cwd: '/tmp', provider: 'test', model: 'test' },
    bindings: [{ chat, writable: true, home: true }],
    generation: 1,
    createdAt: 1,
    lastActiveAt: 1,
  }
}

/** 一条平台用户文字消息；发送者与聊天键内原用户一致，键是确认资格的原始消息键。 */
function textMessage(key: string, chat: ImChatKey = chatKey): ImMessage {
  const user = chat.split('|user:')[1] ?? 'user'
  return {
    key: brandString<ImMessageKey>(key),
    seq: 1,
    chat: {
      key: chat,
      bot: 'bot-1',
      ref: { id: 'chat', type: 'direct' },
      source: brandString<ImSourceId>('weixin'),
    },
    sender: { id: user, name: user, self: false },
    content: h('message', h.text('补发')),
    text: '补发',
    mentions: { self: false, all: false, users: [] },
    addressed: true,
    time: 1,
    via: 'platform',
  }
}

/** 测试夹具：受控 IM 回执与记录了发送与结束调用次序的宿主；编排口为捕获目标的替身。 */
interface Fixture {
  readonly ops: WeixinVideoOps
  readonly host: MediaToolHost
  /** 按发生顺序记录的 `send` 与 `conclude` 调用。 */
  readonly calls: string[]
  /** 每次 IM 发送的完整载荷序列化。 */
  readonly sentTexts: string[]
  /** 编排口调用记录：动作名与显式目标。 */
  readonly orchestrationCalls: { readonly action: string; readonly target: string | undefined }[]
  setRecord(record: ImSessionRecord): void
  recordOf(): ImSessionRecord | undefined
  /** 以生产登记同口径登记并补全一条到达：身份从当前精确记录固化。 */
  admitArrival(message: ImMessage): void
  dispose(): Promise<void>
}

async function fixture(): Promise<Fixture> {
  const calls: string[] = []
  const sentTexts: string[] = []
  const orchestrationCalls: { action: string; target: string | undefined }[] = []
  const records = new Map<string, ImSessionRecord>()
  const im = {
    sessions: {
      of: (id: string) => records.get(String(id)),
      trigger: (_id: SessionId) => undefined,
    },
    media: {
      readFile: async (): Promise<ImMediaFileItem> => {
        throw new Error('media reads are unused in task target tests')
      },
    },
    send: async (_chat: unknown, content: unknown): Promise<ImSendResult> => {
      calls.push('send')
      sentTexts.push(JSON.stringify(content))
      return { status: 'confirmed' }
    },
  }
  let clock = 1_000_000
  const ops = new WeixinVideoOps({ im }, {
    recordTtlMs: 10_000,
    maxRecordsPerSession: 16,
    agentPreset: 'yootun-weixin-video',
    now: () => clock,
    wait: { minSeconds: 1, maxSeconds: 30, pollIntervalSeconds: 10, maxPolls: 36, continuationIntervalSeconds: 30, continuationMaxPolls: 6 },
  })
  await ops.load()
  ops.provideFaces({
    sessionRecordOf: (id: string) => records.get(String(id)),
    workflowOf: versionId => resolveWorkflow(validConfig(), versionId),
  })
  // 编排口替身：捕获显式目标，不触碰真实查询与发送面。
  ops.resendOriginal = async (sessionId: string, target?: string) => {
    orchestrationCalls.push({ action: 'resend', target })
    void sessionId
    return { sent: true, reply: '视频已补发。' }
  }
  ops.sendOriginalLink = async (sessionId: string, target?: string) => {
    orchestrationCalls.push({ action: 'link', target })
    void sessionId
    return { sent: true, reply: '链接已发送。' }
  }
  records.set('session-1', sessionRecord('session-1'))
  const host: MediaToolHost = {
    ops,
    im,
    workbench: { callTool: async () => ({ structuredContent: {}, content: [] }) },
    angles: new SessionAngleMaps(),
    selections: new SessionWorkflowSelections(),
    staging: { dir: await mkdtemp(join(tmpdir(), 'task-targets-')), maxBytes: 10, ttlMs: 1000, logger: { warn: () => undefined } },
    fs: {
      resolve: async (path, options) => ({ targetKey: FsTargetKey(path), displayPath: `${options?.cwd ?? ''}/${path}` }),
      writeBytes: async (_target, data) => ({ operation: 'create', version: FsVersion(`v-${data.byteLength}`) }),
      fileUrl: target => `file://${target.displayPath}`,
    },
    workspaceDirectory: async () => '/tmp/task-targets',
    wait: { minSeconds: 1, maxSeconds: 30 },
    send: { maxBytes: 10_485_760, timeoutMs: 120_000 },
  }
  return {
    ops,
    host,
    calls,
    sentTexts,
    orchestrationCalls,
    setRecord: record => { records.set(String(record.sessionId), record) },
    recordOf: () => records.get('session-1'),
    admitArrival: message => {
      const record = records.get('session-1')
      const identity = sessionIdentityOf(record)
      ops.arrivals.register('session-1', message, undefined, {
        generation: identity.generation,
        homeChat: identity.chat,
        botId: identity.botId,
        ownership: identity.ownership,
      }).complete()
    },
    dispose: async () => { await ops.dispose() },
  }
}

/**
 * 一个最小工具执行上下文；`relayId` 提供时本轮事件携带该登记的 relay 消费证据。
 */
function execOf(
  calls: string[],
  relayId?: string,
): {
  agent: { session: { readonly id: string; readonly seq: number; readonly readEvents: () => Promise<readonly unknown[]> } }
  signal: AbortSignal
  callId: ToolCallId
  concludeTurn: () => void
} {
  const events: unknown[] = [{ type: 'turn/start', data: { turn: 1 }, seq: 1, surfaceOp: 'append' }]
  let seq = events.length
  // 真实 IM 独占轮必有已消费的入站消息：动作分件的归属键按它隔离，显式 relayId
  // 供认领类用例对准到达登记。
  const effectiveRelayId = relayId ?? relayUserMessageIdOf('session-1', 'user-turn-1')
  events.push({ type: 'user/message', data: { source: { kind: 'im', form: 'relay' }, id: effectiveRelayId, role: 'user', content: [{ type: 'text', text: '补发' }] }, seq: seq + 1, surfaceOp: 'append' })
  seq += 1
  events.push({ type: 'assistant/message', data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'tool-call', id: 'call-1', name: 'im_video_reply', arguments: '{}' }] }, stream: [] }, seq: seq + 1, surfaceOp: 'append' })
  return {
    agent: { session: { id: 'session-1', seq: events.length, readEvents: async () => events } },
    signal: new AbortController().signal,
    callId: brandString<ToolCallId>('call-1'),
    concludeTurn: () => { calls.push('conclude') },
  }
}

/** 登记一条已受理并带服务端任务 id 的记录；`succeeded` 时再写入成功终态。 */
async function seedTask(fixture: Fixture, taskId: string, options: { readonly succeeded?: boolean } = {}): Promise<string> {
  const record = fixture.recordOf()
  assert.ok(record !== undefined, 'seedTask 需要测试会话的宿主记录来固化归属材料')
  const opened = await fixture.ops.store.begin({
    sessionId: 'session-1',
    generation: 1,
    revision: fixture.ops.store.ofSession('session-1').length + 2,
    confirmationMessageKey: `msg-${taskId}`,
    botId: 'bot-1',
    homeChat: String(chatKey),
    ownership: sessionOwnershipOf(record),
    spec: {
      versionId: 'car-ad',
      prompt: 'PROMPT',
      defaults: { duration: 15, resolution: '720p', ratio: '9:16', generateAudio: true, watermark: false },
      orderedMedia: [],
    },
  })
  assert.ok(opened.ok)
  const id = opened.record.operationId
  for (const [expect, phase] of [['claimed', 'uploading'], ['uploading', 'prepared'], ['prepared', 'dispatching']] as const) {
    const moved = await fixture.ops.store.mutate(id, [expect], current => ({ ...current, phase }))
    assert.ok(moved.ok)
  }
  const accepted = await fixture.ops.store.mutate(id, ['dispatching'], current => ({ ...current, phase: 'accepted', taskId }))
  assert.ok(accepted.ok)
  if (options.succeeded === true) {
    const terminal = await fixture.ops.store.mutate(id, ['accepted'], current => ({
      ...current,
      wait: { ...current.wait, status: 'terminal', terminal: { status: 'succeeded' } },
    }))
    assert.ok(terminal.ok)
  }
  return id
}

/** 登记一条未决提交（结果不明、无任务 id）；可能已扣次的付费事实。 */
async function seedUncertain(fixture: Fixture, messageKey: string): Promise<string> {
  const record = fixture.recordOf()
  assert.ok(record !== undefined)
  const opened = await fixture.ops.store.begin({
    sessionId: 'session-1',
    generation: 1,
    revision: fixture.ops.store.ofSession('session-1').length + 2,
    confirmationMessageKey: messageKey,
    botId: 'bot-1',
    homeChat: String(chatKey),
    ownership: sessionOwnershipOf(record),
    spec: {
      versionId: 'car-ad',
      prompt: 'PROMPT',
      defaults: { duration: 15, resolution: '720p', ratio: '9:16', generateAudio: true, watermark: false },
      orderedMedia: [],
    },
  })
  assert.ok(opened.ok)
  const uncertain = await fixture.ops.store.mutate(opened.record.operationId, ['claimed'], current => ({ ...current, phase: 'uncertain' }))
  assert.ok(uncertain.ok)
  return opened.record.operationId
}

test('无展示锁的补发放行：取消草稿、另起新稿或重启后真实入站即可补发，目标显式传递且登记一次性消费', async () => {
  const f = await fixture()
  try {
    const operationId = await seedTask(f, 'task-1', { succeeded: true })
    // 本会话从未展示核对单（等价于重启后展示锁定丢失）：会话身份门只核对到达
    // 固化身份与当前身份全项一致，不要求展示授权。
    const message = textMessage('user-resend-1')
    f.admitArrival(message)
    const result = await runVideoReply(f.host, validConfig(), { action: 'resend', reply: 'direct' }, execOf(f.calls, relayUserMessageIdOf('session-1', 'user-resend-1')))
    assert.ok(result.ok)
    assert.equal(result.outcome, 'sent', '无展示锁的补发按会话身份门放行')
    assert.deepEqual(result.sent, ['video_file'])
    assert.deepEqual(f.orchestrationCalls, [{ action: 'resend', target: operationId }], '编排口必须显式收到过滤后的确切目标')
    assert.equal(f.calls.includes('conclude'), true, '文件已确认送达后收束回合')
    assert.equal(f.ops.arrivals.isConsumed('session-1', 'user-resend-1'), true, '授权一次性消费登记')
    // 同入站重投：同键第二次要求不得再次授权。
    const replay = await runVideoReply(f.host, validConfig(), { action: 'resend', reply: 'direct' }, execOf(f.calls, relayUserMessageIdOf('session-1', 'user-resend-1')))
    assert.ok(replay.ok)
    assert.equal(replay.outcome, 'refused', '同入站重投不得再次补发')
    assert.equal(f.orchestrationCalls.length, 1, '拒绝路径不再次调用编排口')
    const sent = f.sentTexts.at(-1) ?? ''
    assert.ok(sent.includes('已经处理过一次'), '重投得到一次性说明')
  } finally {
    await f.dispose()
  }
})

test('无展示锁的取链接放行：会话身份门授权且目标显式传递，付费确认仍被展示授权门拒绝', async () => {
  const f = await fixture()
  try {
    const operationId = await seedTask(f, 'task-link', { succeeded: true })
    const message = textMessage('user-link-1')
    f.admitArrival(message)
    const link = await runVideoReply(f.host, validConfig(), { action: 'link', reply: 'direct' }, execOf(f.calls, relayUserMessageIdOf('session-1', 'user-link-1')))
    assert.ok(link.ok)
    assert.equal(link.outcome, 'sent', '无展示锁的取链接按会话身份门放行')
    assert.deepEqual(f.orchestrationCalls, [{ action: 'link', target: operationId }], '取链接显式携带确切目标')
    // 对照：同一会话从未展示，付费确认仍被展示授权门拒绝，登记不消费——补发
    // 与取链接的放行不削弱确认资格。
    const confirmMessage = textMessage('user-confirm-1')
    f.admitArrival(confirmMessage)
    const confirm = await runVideoGenerate(f.host, validConfig(), { action: 'confirm', reply: 'direct' }, execOf(f.calls, relayUserMessageIdOf('session-1', 'user-confirm-1')))
    assert.ok(confirm.ok)
    assert.equal(confirm.outcome, 'refused', '无展示授权的确认仍拒绝')
    const confirmSent = f.sentTexts.at(-1) ?? ''
    assert.ok(confirmSent.includes('整理结果还没有发给您'), '拒绝说明来自展示授权门')
    assert.equal(f.ops.arrivals.isConsumed('session-1', 'user-confirm-1'), false, '确认拒绝不消费登记')
  } finally {
    await f.dispose()
  }
})

test('另起新稿后的补发不因现稿变化被误拦', async () => {
  const f = await fixture()
  try {
    await seedTask(f, 'task-old', { succeeded: true })
    // 另起一份新稿：现稿与旧任务无关，也没有任何展示锁定。
    const fresh = await runVideoReply(f.host, validConfig(), { action: 'new_draft', source: 'fresh', reply: 'direct' }, execOf(f.calls))
    assert.ok(fresh.ok)
    const message = textMessage('user-resend-after-fresh')
    f.admitArrival(message)
    const result = await runVideoReply(f.host, validConfig(), { action: 'resend', reply: 'direct' }, execOf(f.calls, relayUserMessageIdOf('session-1', 'user-resend-after-fresh')))
    assert.ok(result.ok)
    assert.equal(result.outcome, 'sent', '新稿之后补发原任务仍放行')
    assert.equal(f.orchestrationCalls.length, 1, '补发到达编排口')
  } finally {
    await f.dispose()
  }
})

test('双主期间到达的登记身份恢复后不放行补发', async () => {
  const f = await fixture()
  try {
    await seedTask(f, 'task-1', { succeeded: true })
    // 双主并存期间登记：身份轴不可考，到达身份不固化。
    const doubleHome = { ...sessionRecord('session-1'), bindings: [
      { chat: chatKey, writable: true, home: true },
      { chat: rebornChatKey, writable: true, home: true },
    ] }
    f.setRecord(doubleHome)
    const message = textMessage('user-resend-dual-home')
    f.admitArrival(message)
    // 身份恢复为单主后消费：登记没有固化身份，不得放行。
    f.setRecord(sessionRecord('session-1'))
    const result = await runVideoReply(f.host, validConfig(), { action: 'resend', reply: 'direct' }, execOf(f.calls, relayUserMessageIdOf('session-1', 'user-resend-dual-home')))
    assert.ok(result.ok)
    assert.equal(result.outcome, 'refused', '双主期间到达的登记身份恢复后不放行')
    assert.equal(f.orchestrationCalls.length, 0, '拒绝路径不调用编排口')
    const sent = f.sentTexts.at(-1) ?? ''
    assert.ok(sent.includes('会话身份无法核实'), '拒绝说明指向到达身份不可考')
  } finally {
    await f.dispose()
  }
})

test('归属漂移期间到达的登记按固化身份精确核对后拒绝', async () => {
  const f = await fixture()
  try {
    await seedTask(f, 'task-1', { succeeded: true })
    // 漂移期间（所有者已变）到达：到达身份固化为漂移后身份。
    const drifted = sessionRecord('session-1', { owner: 'other-owner' })
    f.setRecord(drifted)
    const message = textMessage('user-resend-drifted-owner')
    f.admitArrival(message)
    // 归属恢复后消费：固化身份与当前身份归属材料不符，拒绝。
    f.setRecord(sessionRecord('session-1'))
    const result = await runVideoReply(f.host, validConfig(), { action: 'resend', reply: 'direct' }, execOf(f.calls, relayUserMessageIdOf('session-1', 'user-resend-drifted-owner')))
    assert.ok(result.ok)
    assert.equal(result.outcome, 'refused', '漂移期间固化的到达身份恢复后不放行')
    assert.equal(f.orchestrationCalls.length, 0, '拒绝路径不调用编排口')
    assert.equal(f.ops.arrivals.isConsumed('session-1', 'user-resend-drifted-owner'), false, '拒绝不消费登记')
  } finally {
    await f.dispose()
  }
})

test('换绑后旧任务不显示、不回选、不泄露：旧编号拒绝，补发不再编排', async () => {
  const f = await fixture()
  try {
    const oldId = await seedTask(f, 'task-old', { succeeded: true })
    const oldRef = taskRefOf(oldId)
    // 换绑：同一托管会话移交给另一用户（主聊天、稳定键与所有者都变，代次不变）。
    f.setRecord(sessionRecord('session-1', { chat: rebornChatKey, owner: 'next-owner' }))
    // 进度不显示旧任务：旧模板与受理时间都不出现在投影里。
    const progress = await runVideoReply(f.host, validConfig(), { action: 'progress', reply: 'direct' }, execOf(f.calls))
    assert.ok(progress.ok)
    const progressSent = f.sentTexts.at(-1) ?? ''
    assert.ok(progressSent.includes('身份'), '换绑后进度按身份变化如实投影')
    assert.equal(progressSent.includes('car-ad'), false, '进度不得泄露旧模板')
    assert.equal(progressSent.includes('分钟前受理'), false, '进度不得泄露旧受理时间')
    // 旧短编号指认被拒绝且不猜测：澄清提示直发用户，空列表说明当前身份没有
    // 可选任务，编排口零调用。
    const staleRef = await runVideoReply(f.host, validConfig(), { action: 'resend', reply: 'direct', targetRef: oldRef }, execOf(f.calls))
    assert.ok(staleRef.ok)
    assert.equal(staleRef.outcome, 'sent', '旧编号的核对提示直发用户')
    const staleSent = f.sentTexts.at(-1) ?? ''
    assert.ok(staleSent.includes('不在当前任务里'), '旧编号得到核对提示')
    assert.equal(staleSent.includes('car-ad'), false, '拒绝说明不泄露旧任务')
    assert.equal(f.orchestrationCalls.length, 0, '旧编号不触发编排')
    // 未指明目标的补发：过滤后 0 条直接说明没有可补发任务，不调编排口回选，
    // 也不消费登记。
    const message = textMessage('user-resend-after-rebind', rebornChatKey)
    f.admitArrival(message)
    const resend = await runVideoReply(f.host, validConfig(), { action: 'resend', reply: 'direct' }, execOf(f.calls, relayUserMessageIdOf('session-1', 'user-resend-after-rebind')))
    assert.ok(resend.ok)
    assert.equal(resend.outcome, 'refused', '换绑后无可补发任务')
    assert.equal(f.orchestrationCalls.length, 0, '0 条目标不调编排口缺省回选')
    assert.equal(f.ops.arrivals.isConsumed('session-1', 'user-resend-after-rebind'), false, '0 条目标不消费登记')
    const resendSent = f.sentTexts.at(-1) ?? ''
    assert.ok(resendSent.includes('本次对话里还没有可补发的已生成视频'), '按无可补发如实说明，并明确本次对话局限')
    assert.equal(resendSent.includes('编号'), false, '说明不引导按编号跨会话查询')
    assert.equal(resendSent.includes('car-ad'), false, '说明不泄露旧任务')
  } finally {
    await f.dispose()
  }
})

test('换绑后旧聊天重投的入站不能授权新身份的动作', async () => {
  const f = await fixture()
  try {
    await seedTask(f, 'task-1', { succeeded: true })
    // 换绑前登记：到达聊天是原用户聊天。
    const message = textMessage('user-resend-before-rebind')
    f.admitArrival(message)
    f.setRecord(sessionRecord('session-1', { chat: rebornChatKey, owner: 'next-owner' }))
    // 换绑后重放同一登记：到达聊天与当前主聊天不符，拒绝且不消费。
    const result = await runVideoReply(f.host, validConfig(), { action: 'resend', reply: 'direct' }, execOf(f.calls, relayUserMessageIdOf('session-1', 'user-resend-before-rebind')))
    assert.ok(result.ok)
    assert.equal(result.outcome, 'refused', '旧聊天的登记不能授权新身份')
    assert.equal(f.orchestrationCalls.length, 0, '拒绝路径不调用编排口')
    assert.equal(f.ops.arrivals.isConsumed('session-1', 'user-resend-before-rebind'), false, '拒绝不消费登记')
  } finally {
    await f.dispose()
  }
})

test('任务短编号跨列表与状态变化保持稳定，未知编号拒绝不猜测', async () => {
  const f = await fixture()
  try {
    const idA = await seedTask(f, 'task-a')
    const idB = await seedTask(f, 'task-b', { succeeded: true })
    const idC = await seedTask(f, 'task-c', { succeeded: true })
    const refA = taskRefOf(idA)
    const refB = taskRefOf(idB)
    const refC = taskRefOf(idC)
    assert.notEqual(refB, refA, '不同意图派生不同编号')
    // 运行中的 A 也出现在进度列表：三条各持派生编号。
    const before = await runVideoReply(f.host, validConfig(), { action: 'progress', reply: 'direct' }, execOf(f.calls))
    assert.ok(before.ok)
    const beforeSent = f.sentTexts.at(-1) ?? ''
    for (const ref of [refA, refB, refC]) {
      assert.ok(beforeSent.includes(ref), `进度列表列出稳定编号 ${ref}`)
    }
    // A 转为成功后列表组成变化：B 的编号不得漂移。
    const terminal = await f.ops.store.mutate(idA, ['accepted'], current => ({
      ...current,
      wait: { ...current.wait, status: 'terminal', terminal: { status: 'succeeded' } },
    }))
    assert.ok(terminal.ok)
    const after = await runVideoReply(f.host, validConfig(), { action: 'progress', reply: 'direct' }, execOf(f.calls))
    assert.ok(after.ok)
    const afterSent = f.sentTexts.at(-1) ?? ''
    assert.ok(afterSent.includes(refB), 'A 转成功后 B 的编号不漂移')
    assert.ok(afterSent.includes(refC), 'C 的编号不漂移')
    // 补发列表与另做一条列表使用同一编号。
    const resendList = await runVideoReply(f.host, validConfig(), { action: 'resend', reply: 'direct' }, execOf(f.calls))
    assert.ok(resendList.ok)
    const resendSent = f.sentTexts.at(-1) ?? ''
    assert.ok(resendSent.includes(refB), '补发列表使用同一稳定编号')
    const newList = await runVideoReply(f.host, validConfig(), { action: 'new_draft', source: 'previous', reply: 'direct' }, execOf(f.calls))
    assert.ok(newList.ok)
    const newListSent = f.sentTexts.at(-1) ?? ''
    assert.ok(newListSent.includes(refB), '另做一条列表使用同一稳定编号')
    // 按稳定编号指明目标确实命中该条：补发编排收到 B 的意图 id。
    const message = textMessage('user-resend-by-ref')
    f.admitArrival(message)
    const picked = await runVideoReply(f.host, validConfig(), { action: 'resend', reply: 'direct', targetRef: refB }, execOf(f.calls, relayUserMessageIdOf('session-1', 'user-resend-by-ref')))
    assert.ok(picked.ok)
    assert.equal(picked.outcome, 'sent', '按稳定编号选中目标')
    assert.deepEqual(f.orchestrationCalls, [{ action: 'resend', target: idB }], '稳定编号解析回原意图 id')
    // 未知编号拒绝不猜测：不被当作任何现有目标。
    const unknown = await runVideoReply(f.host, validConfig(), { action: 'resend', reply: 'direct', targetRef: 't99999999' }, execOf(f.calls))
    assert.ok(unknown.ok)
    const unknownSent = f.sentTexts.at(-1) ?? ''
    assert.ok(unknownSent.includes('t99999999 不在当前任务里'), '未知编号得到核对提示')
    assert.equal(f.orchestrationCalls.length, 1, '未知编号不触发编排')
  } finally {
    await f.dispose()
  }
})

test('补发目标按身份过滤：无归属材料的旧行不进列表、不回选', async () => {
  const f = await fixture()
  try {
    const operationId = await seedTask(f, 'task-1', { succeeded: true })
    // 把已成功行改成无归属材料的旧形态：身份不可核实就不显示、不可选。
    const stripped = await f.ops.store.mutate(operationId, ['accepted'], current => ({ ...current, ownership: undefined }))
    assert.ok(stripped.ok)
    const result = await runVideoReply(f.host, validConfig(), { action: 'resend', reply: 'direct' }, execOf(f.calls))
    assert.ok(result.ok)
    assert.equal(result.outcome, 'refused', '无归属材料的旧行不可补发')
    assert.equal(f.orchestrationCalls.length, 0, '不可核实目标不进编排')
    const sent = f.sentTexts.at(-1) ?? ''
    assert.ok(sent.includes('本次对话里还没有可补发的已生成视频'), '按无可补发如实说明，并明确本次对话局限')
  } finally {
    await f.dispose()
  }
})

test('无明示目标时未决提交优先于旧终态，不因唯一旧失败被遮挡', async () => {
  const f = await fixture()
  try {
    const failedId = await seedTask(f, 'task-failed', { succeeded: true })
    const failed = await f.ops.store.mutate(failedId, ['accepted'], current => ({
      ...current,
      wait: { ...current.wait, status: 'terminal', terminal: { status: 'failed', reason: 'server error' } },
    }))
    assert.ok(failed.ok)
    // 同身份追加一条无任务 id 的未决提交：可能已扣次的付费事实优先于旧失败。
    await seedUncertain(f, 'msg-uncertain')
    const result = await runVideoReply(f.host, validConfig(), { action: 'progress', reply: 'direct' }, execOf(f.calls))
    assert.ok(result.ok)
    const sent = f.sentTexts.at(-1) ?? ''
    assert.ok(sent.includes(SUBMISSION_UNCERTAIN_TEXT), '未决提交得到待核对提示，不重复提交')
    assert.equal(sent.includes('失败'), false, '旧失败结论不得遮挡未决提交')
    // 有明示目标时仍单独按该条查：旧失败目标按短编号可查。
    const ref = taskRefOf(failedId)
    const picked = await runVideoReply(f.host, validConfig(), { action: 'progress', reply: 'direct', targetRef: ref }, execOf(f.calls))
    assert.ok(picked.ok)
    const pickedSent = f.sentTexts.at(-1) ?? ''
    assert.ok(pickedSent.length > 0, '明示目标按该条投影')
  } finally {
    await f.dispose()
  }
})
