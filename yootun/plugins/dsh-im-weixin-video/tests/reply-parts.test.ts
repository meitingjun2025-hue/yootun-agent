/**
 * 固定回复分件协议与结束回合判定：不同动作的分件互不去重，结算状态如实投影到
 * `outcome/sent`，`concludeTurn` 只在真实受控交付且批次形状允许时调用；确认触发
 * 键必须绑定真实到达登记，多任务目标不默选。
 * 运行：`pnpm --filter @yootun/dsh-im-weixin-video test`。
 */
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { h } from '@deepseek-ai/cordis-plugin-im-core'
import { brandString } from '@deepseek-ai/dsh-brand'
import { FsTargetKey, FsVersion } from '@deepseek-ai/dsh-fs'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ImChatKey, ImMediaFileItem, ImMessage, ImMessageKey, ImSendResult, ImSessionRecord, ImSourceId } from '@deepseek-ai/dsh-im'
import { INNER_GET_TOOL, WeixinVideoOps } from '../src/generation.ts'
import { relayUserMessageIdOf, sessionIdentityOf } from '../src/intake.ts'
import { sessionOwnershipOf, type FrozenRequest, type OperationPersister } from '../src/operation-store.ts'
import type { PollClock } from '../src/polling.ts'
import { LatencyScenes, type LatencySample, type LatencySink } from '../src/timing.ts'
import { resolveWorkflow } from '../src/workflow.ts'
import {
  runMediaReset,
  runVideoGenerate,
  runVideoReply,
  SessionAngleMaps,
  SessionWorkflowSelections,
  specFingerprintOf,
  taskRefOf,
  type MediaToolHost,
  type TurnEventWindow,
} from '../src/tools.ts'
import { validConfig } from './support/config.ts'

/** 共用的主绑定聊天键。 */
const chatKey = brandString<ImChatKey>('weixin:bot-1|chat-1')

/** 一个会话的宿主记录；身份与代次与生产装配同构。 */
function sessionRecord(sessionId: string): ImSessionRecord {
  return {
    sessionId: brandString<SessionId>(sessionId),
    key: `conversation:${chatKey}`,
    owner: 'test',
    composition: { agentPreset: 'yootun-weixin-video', cwd: '/tmp', provider: 'test', model: 'test' },
    bindings: [{ chat: chatKey, writable: true, home: true }],
    generation: 1,
    createdAt: 1,
    lastActiveAt: 1,
  }
}

/** 一条平台用户文字消息；`key` 是确认资格的原始消息键。 */
function textMessage(key: string): ImMessage {
  return {
    key: brandString<ImMessageKey>(key),
    seq: 1,
    chat: {
      key: chatKey,
      bot: 'bot-1',
      ref: { id: 'chat', type: 'direct' },
      source: brandString<ImSourceId>('weixin'),
    },
    sender: { id: 'user', name: 'user', self: false },
    content: h('message', h.text('确认')),
    text: '确认',
    mentions: { self: false, all: false, users: [] },
    addressed: true,
    time: 1,
    via: 'platform',
  }
}

/** 测试夹具：受控 IM 回执、固定时钟与记录了发送与结束调用次序的宿主。 */
interface Fixture {
  readonly ops: WeixinVideoOps
  readonly host: MediaToolHost
  /** 按发生顺序记录的 `send` 与 `conclude` 调用。 */
  readonly calls: string[]
  /** 每次 IM 发送的完整载荷序列化；用于核对宿主实际发出的文本。 */
  readonly sentTexts: string[]
  /** 设定下一次 IM 发送的平台回执。 */
  setReceipt(status: ImSendResult['status']): void
  /** 设定本轮触发消息；undefined 表示会话没有触发消息。 */
  setTrigger(message: ImMessage | undefined): void
  /** 替换测试会话的宿主记录；真实私聊键用例用它切换主绑定。 */
  setRecord(record: ImSessionRecord): void
  /** 读取测试会话的当前宿主记录；展示授权与登记事实按它派生。 */
  recordOf(): ImSessionRecord | undefined
  /** 在会话到达登记里登记并补全一条文字消息。 */
  admitArrival(message: ImMessage): void
  dispose(): Promise<void>
}

async function fixture(options: {
  /** 可注入的时延观测汇聚面；验证发送分段计时的场景提供。 */
  latencySink?: LatencySink
  /** 可注入的内存持久化面；需要核对操作记录落盘时序的场景提供。 */
  persister?: OperationPersister
  /** 可注入的轮询假时钟；验证后台轮询推进的场景提供，账本时刻随之对齐。 */
  pollClock?: PollClock & { readonly now: () => number }
} = {}): Promise<Fixture> {
  const calls: string[] = []
  const sentTexts: string[] = []
  const records = new Map<string, ImSessionRecord>()
  let receipt: ImSendResult = { status: 'confirmed' }
  let trigger: ImMessage | undefined
  const im = {
    sessions: {
      of: (id: string) => records.get(String(id)),
      trigger: (id: SessionId) => (records.has(String(id)) ? trigger : undefined),
    },
    media: {
      readFile: async (): Promise<ImMediaFileItem> => {
        throw new Error('media reads are unused in reply parts tests')
      },
    },
    send: async (_chat: unknown, content: unknown): Promise<ImSendResult> => {
      calls.push('send')
      sentTexts.push(JSON.stringify(content))
      return receipt
    },
  }
  let clock = 1_000_000
  const ops = new WeixinVideoOps({ im }, {
    recordTtlMs: 10_000,
    maxRecordsPerSession: 16,
    agentPreset: 'yootun-weixin-video',
    ...(options.pollClock === undefined ? { now: () => clock } : { now: options.pollClock.now }),
    wait: { minSeconds: 1, maxSeconds: 30, pollIntervalSeconds: 10, maxPolls: 36, continuationIntervalSeconds: 30, continuationMaxPolls: 6 },
    ...(options.persister === undefined ? {} : { persister: options.persister }),
    ...(options.pollClock === undefined ? {} : { pollClock: options.pollClock }),
    ...(options.latencySink === undefined ? {} : { latencySink: options.latencySink }),
  })
  await ops.load()
  ops.provideFaces({
    sessionRecordOf: (id: string) => records.get(String(id)),
    workflowOf: versionId => resolveWorkflow(validConfig(), versionId),
  })
  records.set('session-1', sessionRecord('session-1'))
  const host: MediaToolHost = {
    ops,
    im,
    workbench: { callTool: async () => ({ structuredContent: {}, content: [] }) },
    angles: new SessionAngleMaps(),
    selections: new SessionWorkflowSelections(),
    staging: { dir: await mkdtemp(join(tmpdir(), 'reply-parts-')), maxBytes: 10, ttlMs: 1000, logger: { warn: () => undefined } },
    fs: {
      resolve: async (path, options) => ({ targetKey: FsTargetKey(path), displayPath: `${options?.cwd ?? ''}/${path}` }),
      writeBytes: async (_target, data) => ({ operation: 'create', version: FsVersion(`v-${data.byteLength}`) }),
      fileUrl: target => `file://${target.displayPath}`,
    },
    workspaceDirectory: async () => '/tmp/reply-parts',
    wait: { minSeconds: 1, maxSeconds: 30 },
    send: { maxBytes: 10_485_760, timeoutMs: 120_000 },
  }
  return {
    ops,
    host,
    calls,
    sentTexts,
    setReceipt: status => { receipt = { status } },
    setTrigger: message => { trigger = message },
    setRecord: record => { records.set(String(record.sessionId), record) },
    recordOf: () => records.get('session-1'),
    admitArrival: message => {
      records.set('session-1', sessionRecord('session-1'))
      ops.arrivals.register('session-1', message, undefined).complete()
    },
    dispose: async () => { await ops.dispose() },
  }
}

/**
 * 一个最小工具执行上下文；`session` 缺省携带真实形状的独占批次事件（本轮
 * `turn/start` 边界加唯一声明 `call-1` 的 assistant 消息、无正文），供固定回复
 * 与批次裁决按公开 Session 事件读取。缺读取面的会话按证据不足处理，不再默认
 * 放行。
 */
function execOf(
  calls: string[],
  session: { readonly id: string } & Partial<Pick<TurnEventWindow, 'seq' | 'readEvents'>> = {
    id: 'session-1',
    seq: 2,
    readEvents: async () => exclusiveTurnEvents(),
  },
): {
  agent: { session: { readonly id: string } & Partial<Pick<TurnEventWindow, 'seq' | 'readEvents'>> }
  signal: AbortSignal
  callId: ToolCallId
  concludeTurn: () => void
} {
  return {
    agent: { session },
    signal: new AbortController().signal,
    callId: brandString<ToolCallId>('call-1'),
    concludeTurn: () => { calls.push('conclude') },
  }
}

/** 独占批次的真实事件形状：本轮边界、一条已消费的 relay 入站与唯一声明的工具调用，无正文。 */
function exclusiveTurnEvents(options: { readonly calls?: readonly string[]; readonly text?: string; readonly relayId?: string } = {}): readonly unknown[] {
  const calls = options.calls ?? ['call-1']
  const events: unknown[] = [
    { type: 'turn/start', data: { turn: 1 }, seq: 1, surfaceOp: 'append' },
  ]
  let seq = events.length
  // 真实 IM 独占轮必有已消费的入站消息；动作分件的归属键按它隔离，缺省夹具
  // 补同一形状，显式 relayId 供认领类用例对准到达登记。
  const relayId = options.relayId ?? relayUserMessageIdOf('session-1', 'user-turn-1')
  events.push({ type: 'user/message', data: { source: { kind: 'im', form: 'relay' }, id: relayId, role: 'user', content: [{ type: 'text', text: '确认' }] }, seq: seq + 1, surfaceOp: 'append' })
  seq += 1
  const blocks: Record<string, unknown>[] = calls.map(id => ({ type: 'tool-call', id, name: 'im_video_reply', arguments: '{}' }))
  if (options.text !== undefined) blocks.unshift({ type: 'text', text: options.text })
  events.push({ type: 'assistant/message', data: { turn: 1, step: 1, message: { role: 'assistant', content: blocks }, stream: [] }, seq: seq + 1, surfaceOp: 'append' })
  return events
}

/**
 * 把会话草稿填成当前模板的五角度齐图：槽位、展示号与模板指纹都与批量归类后的
 * 草稿同构。发两件完整核对单的正例必须建立在这份真实完整资格上；未补图前草稿
 * 资格不完整，宿主只发一件缺口。
 * @param ops - 宿主编排根服务。
 * @param config - 已校验的工具配置；指纹按它的模板与冻结通道模型计算。
 */
function stageAllFiveAngles(ops: WeixinVideoOps, config: ReturnType<typeof validConfig>): void {
  const draft = ops.drafts.of('session-1')
  const workflow = resolveWorkflow(config)
  for (const [index, step] of workflow.steps.entries()) {
    const mediaId = `img-${index + 1}`
    draft.ordinals.set(mediaId, index + 1)
    draft.slots.set(step.key, { mediaId, ordinal: index + 1, stagedId: `staged-${index + 1}` })
  }
  draft.specDigest = specFingerprintOf(workflow, config.generation)
}

/** 冻结规格的最小形态；账本 begin 只做登记，不校验槽位。 */
function frozenSpec(): Parameters<WeixinVideoOps['store']['begin']>[0]['spec'] {
  return {
    versionId: 'car-ad',
    prompt: 'PROMPT',
    defaults: { duration: 15, resolution: '720p', ratio: '9:16', generateAudio: true, watermark: false },
    orderedMedia: [],
  }
}

/** 冻结创建请求的最小形态；补交资格只核对载荷存在与重放窗，不校验内容。 */
function frozenRequest(): FrozenRequest {
  return {
    channel: 'volcano',
    model: 'test-model',
    content: [{ type: 'text', text: 'PROMPT' }],
    duration: 15,
    resolution: '720p',
    ratio: '9:16',
    generate_audio: true,
    watermark: false,
  }
}

/** 登记一条已受理并带服务端任务 id 的记录；`succeeded` 时再写入成功终态。 */
async function seedTask(fixture: Fixture, taskId: string, options: { readonly succeeded?: boolean } = {}): Promise<void> {
  // 受理时的归属材料按生产同口径从宿主记录固化；缺席的记录无法固化归属，先断言
  // 再取值（缺席的记录按恢复裁决退役，手查与续查都不再读取旧任务）。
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
    spec: frozenSpec(),
  })
  assert.ok(opened.ok)
  assert.equal(opened.reused, false, '每条种子任务必须是新意图')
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
}

test('confirmed 回执下 guide、progress、再次 guide 各自实际发送且 conclude 都在发送之后', async () => {
  const f = await fixture()
  try {
    let turn = 0
    for (const action of ['guide', 'progress', 'guide'] as const) {
      turn += 1
      const before = f.calls.length
      // 每轮动作用户新发一条消息（新入站身份）：动作键随入站隔离，互不去重。
      const session = { id: 'session-1' as const, seq: 8, readEvents: async () => exclusiveTurnEvents({ relayId: relayUserMessageIdOf('session-1', `user-turn-${turn}`) }) }
      const exec = execOf(f.calls, session)
      const result = await runVideoReply(f.host, validConfig(), { action, reply: 'direct' }, exec)
      const actual = f.calls.slice(before)
      assert.ok(result.ok, `${action} 应成功`)
      assert.equal(result.outcome, 'sent', `${action} 在确认送达后应报告 sent`)
      assert.ok(actual.includes('send'), `${action} 必须实际发送，而不是被共享分件键去重吞掉`)
      assert.ok(actual.indexOf('conclude') > actual.indexOf('send'), `${action} 必须先发送后结束回合`)
    }
    assert.equal(f.calls.filter(call => call === 'send').length, 3)
  } finally {
    await f.dispose()
  }
})

for (const status of ['uncertain', 'partial', 'failed'] as const) {
  test(`${status} 回执不谎报 sent 且不结束回合`, async () => {
    const f = await fixture()
    try {
      f.setReceipt(status)
      const exec = execOf(f.calls)
      const result = await runVideoReply(f.host, validConfig(), { action: 'guide', reply: 'direct' }, exec)
      assert.ok(result.ok)
      assert.notEqual(result.outcome, 'sent', `${status} 回执不能声称已发送`)
      assert.deepEqual(result.sent, [], `${status} 回执不能列出已发送类别`)
      assert.equal(f.calls.includes('conclude'), false, `${status} 回执不能用已发结束回合`)
    } finally {
      await f.dispose()
    }
  })
}

test('current 重显每次递增分件尝试并实际发送', async () => {
  const f = await fixture()
  try {
    stageAllFiveAngles(f.ops, validConfig())
    for (let round = 0; round < 2; round += 1) {
      const before = f.calls.length
      const result = await runVideoReply(f.host, validConfig(), { action: 'current', reply: 'direct' }, execOf(f.calls))
      const actual = f.calls.slice(before)
      assert.ok(result.ok)
      assert.equal(result.outcome, 'sent')
      assert.equal(actual.filter(call => call === 'send').length, 2, `第 ${round + 1} 次重显必须实际发送正文与确认行两件`)
      const first = f.sentTexts.at(-(2))
      const second = f.sentTexts.at(-1)
      assert.ok(first !== undefined && !first.includes('回复【确认】'), '先发正文，确认行不在正文里')
      assert.ok(second !== undefined && second.includes('回复【确认】'), '确认行单独成件后发')
    }
    assert.equal(f.calls.filter(call => call === 'send').length, 4)
  } finally {
    await f.dispose()
  }
})

test('current 只由程序发两件：continue 时发送核对单但不结束回合', async () => {
  const f = await fixture()
  try {
    stageAllFiveAngles(f.ops, validConfig())
    const result = await runVideoReply(f.host, validConfig(), { action: 'current', reply: 'continue' }, execOf(f.calls))
    assert.ok(result.ok)
    assert.equal(f.calls.filter(call => call === 'send').length, 2, '正式核对单由程序发送正文与确认行两件')
    assert.equal(f.calls.includes('conclude'), false, 'continue 时轮次继续，不结束回合')
    assert.equal(f.sentTexts.at(-1)?.includes('回复【确认】'), true, '确认行仍由程序发送')
    assert.ok(result.note !== undefined && result.note.length > 0, '发送后把剩余问题交回模型，不吞答')
  } finally {
    await f.dispose()
  }
})

test('混批时 current 不发送也不把核对单交模型拼发', async () => {
  const f = await fixture()
  try {
    const events = exclusiveTurnEvents({ calls: ['call-1', 'another'] })
    const shared = { id: 'session-1', seq: events.length, readEvents: async () => events }
    const result = await runVideoReply(f.host, validConfig(), { action: 'current', reply: 'direct' }, execOf(f.calls, shared))
    assert.ok(result.ok)
    assert.equal(f.calls.filter(call => call === 'send').length, 0, '混批时不与批内其他调用并行发送')
    assert.equal(f.calls.includes('conclude'), false)
    assert.ok(result.note !== undefined && !result.note.includes('您发的第'), '降级说明不携带核对单正文，模型不得拼发正式汇总')
  } finally {
    await f.dispose()
  }
})

test('多个进行中任务时 progress 不默选并列出会话短标识', async () => {
  const f = await fixture()
  try {
    await seedTask(f, 'task-a')
    await seedTask(f, 'task-b')
    const [first, second] = f.ops.store.ofSession('session-1')
    assert.ok(first !== undefined && second !== undefined)
    const firstRef = taskRefOf(first.operationId)
    const secondRef = taskRefOf(second.operationId)
    const result = await runVideoReply(f.host, validConfig(), { action: 'progress', reply: 'direct' }, execOf(f.calls))
    assert.ok(result.ok)
    const sent = f.sentTexts.at(-1) ?? ''
    assert.ok(sent.includes(firstRef), `多目标任务必须列出第一条的稳定短编号 ${firstRef}`)
    assert.ok(sent.includes(secondRef), `多目标任务必须列出第二条的稳定短编号 ${secondRef}`)
    assert.equal(sent.includes('正在生成'), false, '不默选时不得发送任何目标的状态')
    assert.equal(sent.includes('排队中'), false)
  } finally {
    await f.dispose()
  }
})

test('progress 按 targetRef 查询对应任务而非最近一个', async () => {
  const f = await fixture()
  try {
    await seedTask(f, 'task-a')
    const seeded = f.ops.store.ofSession('session-1')[0]
    assert.ok(seeded !== undefined)
    const first = await runVideoReply(f.host, validConfig(), { action: 'progress', reply: 'direct', targetRef: taskRefOf(seeded.operationId) }, execOf(f.calls))
    assert.ok(first.ok)
    assert.equal(first.outcome, 'sent', '唯一目标任务按短标识应可查询')
    const unknown = await runVideoReply(f.host, validConfig(), { action: 'progress', reply: 'direct', targetRef: 't9' }, execOf(f.calls))
    assert.ok(unknown.ok)
    const sent = f.sentTexts.at(-1) ?? ''
    assert.ok(sent.includes('不在当前任务里'), '越界短标识得到核对提示而不是目标状态')
    assert.equal(sent.includes('正在生成'), false, '越界短标识不得触发任何目标的状态')
  } finally {
    await f.dispose()
  }
})

test('多个已完成任务时 resend 不默选任何目标', async () => {
  const f = await fixture()
  try {
    await seedTask(f, 'task-a', { succeeded: true })
    await seedTask(f, 'task-b', { succeeded: true })
    const [first, second] = f.ops.store.ofSession('session-1')
    assert.ok(first !== undefined && second !== undefined)
    const result = await runVideoReply(f.host, validConfig(), { action: 'resend', reply: 'direct' }, execOf(f.calls))
    assert.ok(result.ok)
    const sent = f.sentTexts.at(-1) ?? ''
    assert.ok(sent.includes(taskRefOf(first.operationId)), '多目标补发必须列出第一条的稳定短编号')
    assert.ok(sent.includes(taskRefOf(second.operationId)))
    assert.equal(f.calls.filter(call => call === 'send').length, 1, '只发送选择提示，不发送视频')
  } finally {
    await f.dispose()
  }
})

test('确认触发键没有真实到达登记时不进入确认', async () => {
  const f = await fixture()
  try {
    f.host.im.sessions
    f.setTrigger(textMessage('weixin-relay-collect:round-1'))
    const result = await runVideoGenerate(f.host, validConfig(), { action: 'confirm', reply: 'direct' }, execOf(f.calls))
    assert.ok(result.ok)
    assert.equal(result.outcome, 'refused', '判图投递键等无登记消息不能当确认')
    assert.equal(f.ops.store.ofSession('session-1').length, 0, '无资格确认不得创建意图')
  } finally {
    await f.dispose()
  }
})

test('已登记的真实确认消息按展示授权核对后拒绝', async () => {
  const f = await fixture()
  try {
    const message = textMessage('user-confirm-1')
    // 登记记录到达时已展示的版本；确认核对以当前草稿展示版本为准。
    f.ops.arrivals.register('session-1', message, 1).complete()
    f.setTrigger(message)
    // 本轮事件携带该消息的 relay 消费证据：认领按事件载荷的 id 映射登记。
    const events = exclusiveTurnEvents({ relayId: relayUserMessageIdOf('session-1', 'user-confirm-1') })
    const shared = { id: 'session-1', seq: events.length, readEvents: async () => events }
    const result = await runVideoGenerate(f.host, validConfig(), { action: 'confirm', reply: 'direct' }, execOf(f.calls, shared))
    assert.ok(result.ok)
    // 登记没有携带展示授权（本会话没有真实展示），授权核对拒绝；关键事实是
    // 认领放行了真实登记消息（拒绝说明不是证据或发送者核对），且不消费登记。
    assert.equal(result.outcome, 'refused')
    assert.ok((f.sentTexts.at(-1) ?? '').includes('整理结果还没有发给您'), '拒绝说明应来自展示授权核对而不是证据预检')
    assert.equal(f.ops.arrivals.isConsumed('session-1', 'user-confirm-1'), false, '资格不成立时登记消息不被消费')
  } finally {
    await f.dispose()
  }
})

test('确认拒绝说明送达后才结束回合', async () => {
  const f = await fixture()
  try {
    const result = await runVideoGenerate(f.host, validConfig(), { action: 'confirm', reply: 'direct' }, execOf(f.calls))
    assert.ok(result.ok)
    assert.equal(result.outcome, 'refused')
    assert.equal(f.calls.includes('send'), true, '拒绝说明应由宿主发送')
    assert.ok(f.calls.indexOf('conclude') > f.calls.indexOf('send'), '结束回合必须在拒绝说明送达之后')
  } finally {
    await f.dispose()
  }
})

// ---------------------------------------------------------------------------------------------------------------
// 真实私聊的确认资格：真实私聊主键 `weixin:bot-1|user:user` 的原用户来自键内
// 段，认领发送者以所有权记录为准，不以最新触发消息或当前发送者自证；确认在冻
// 结占用之前核对同版异稿、代次、模板指纹、候选与未判完输入，任何一项漂移都在
// 上传前拒绝。

/** 真实私聊主键：`|user:` 段之后是原用户 id。 */
const privateChatKey = brandString<ImChatKey>('weixin:bot-1|user:user')

/** 主绑定指向真实私聊键的宿主记录；其余身份与合成键夹具同构。 */
function privateChatRecord(sessionId: string): ImSessionRecord {
  return {
    ...sessionRecord(sessionId),
    key: `conversation:${privateChatKey}`,
    bindings: [{ chat: privateChatKey, writable: true, home: true }],
  }
}

/** 发给真实私聊键的平台文字消息；发送者与键内原用户一致。 */
function privateTextMessage(key: string): ImMessage {
  const base = textMessage(key)
  return { ...base, chat: { ...base.chat, key: privateChatKey } }
}

/**
 * 以一条已登记、已补全并随本轮 relay 证据消费的确认消息直调确认工具。
 * @param f - 测试夹具。
 * @param messageKey - 已登记消息的原始键。
 * @returns 确认工具结果。
 */
function confirmViaRelay(f: Fixture, messageKey: string): ReturnType<typeof runVideoGenerate> {
  const events = exclusiveTurnEvents({ relayId: relayUserMessageIdOf('session-1', messageKey) })
  const shared = { id: 'session-1', seq: events.length, readEvents: async () => events }
  return runVideoGenerate(f.host, validConfig(), { action: 'confirm', reply: 'direct' }, execOf(f.calls, shared))
}

test('真实私聊原人消费的 relay 在触发消息缺席时仍通过认领', async () => {
  const f = await fixture()
  try {
    f.setRecord(privateChatRecord('session-1'))
    const message = privateTextMessage('user-confirm-private')
    f.ops.arrivals.register('session-1', message, 1).complete()
    // 触发消息缺席（判图重投或无 trigger 面）：发送者以真实私聊键内原用户为准。
    f.setTrigger(undefined)
    const result = await confirmViaRelay(f, 'user-confirm-private')
    assert.ok(result.ok)
    assert.equal(result.outcome, 'refused')
    assert.ok((f.sentTexts.at(-1) ?? '').includes('整理结果还没有发给您'), '认领放行（不依赖触发消息）后由展示授权核对拒绝')
    assert.equal(f.ops.arrivals.isConsumed('session-1', 'user-confirm-private'), false, '资格不成立时不消费登记')
  } finally {
    await f.dispose()
  }
})

test('触发消息被替换为其他发送者时不影响原人消费的 relay 认领', async () => {
  const f = await fixture()
  try {
    f.setRecord(privateChatRecord('session-1'))
    const message = privateTextMessage('user-confirm-private-replaced')
    f.ops.arrivals.register('session-1', message, 1).complete()
    // 触发消息被替换为其他发送者：认领不得以最新 trigger 的发送者自证。
    f.setTrigger({ ...privateTextMessage('user-confirm-imposter'), sender: { id: 'someone-else', name: 'someone-else', self: false } })
    const result = await confirmViaRelay(f, 'user-confirm-private-replaced')
    assert.ok(result.ok)
    assert.equal(result.outcome, 'refused')
    assert.ok((f.sentTexts.at(-1) ?? '').includes('整理结果还没有发给您'), '原人消费的登记仍应通过认领，再由展示授权核对拒绝')
    assert.equal(f.ops.arrivals.isConsumed('session-1', 'user-confirm-private-replaced'), false)
  } finally {
    await f.dispose()
  }
})

test('资格齐备的确认冻结占用一次原稿意图', async () => {
  const f = await fixture()
  try {
    const draft = f.ops.drafts.of('session-1')
    stageAllFiveAngles(f.ops, validConfig())
    draft.shownRevision = draft.revision
    // 展示授权按生产展示完成同口径记录：身份从当前精确记录派生。
    markDisplayedOf(f)
    const message = textMessage('user-confirm-clean')
    // 登记按生产同口径携带身份事实：与展示锁定相符的登记才取得授权。
    admitProductionArrivalOf(f, message)
    f.setTrigger(message)
    const result = await confirmViaRelay(f, 'user-confirm-clean')
    assert.ok(result.ok)
    assert.equal(f.ops.store.ofSession('session-1').length, 1, '资格齐备时冻结占用一次意图')
    assert.equal(f.ops.arrivals.isConsumed('session-1', 'user-confirm-clean'), true, '占用成立后确认登记一次性消费')
  } finally {
    await f.dispose()
  }
})

test('登记异稿到达的确认在上传前拒绝', async () => {
  const f = await fixture()
  try {
    const draft = f.ops.drafts.of('session-1')
    stageAllFiveAngles(f.ops, validConfig())
    draft.shownRevision = draft.revision
    const message = textMessage('user-confirm-foreign-draft')
    f.ops.arrivals.register('session-1', message, draft.revision, { draftId: 'foreign-draft', generation: 1 }).complete()
    f.setTrigger(message)
    const result = await confirmViaRelay(f, 'user-confirm-foreign-draft')
    assert.ok(result.ok)
    assert.equal(result.outcome, 'refused', '登记属于另一份草稿时不得确认')
    assert.equal(f.ops.store.ofSession('session-1').length, 0, '异稿确认不得冻结占用生成意图')
    assert.equal(f.ops.arrivals.isConsumed('session-1', 'user-confirm-foreign-draft'), false, '拒绝时确认登记不消费')
  } finally {
    await f.dispose()
  }
})

test('到达后代次前进的确认在上传前拒绝', async () => {
  const f = await fixture()
  try {
    const draft = f.ops.drafts.of('session-1')
    stageAllFiveAngles(f.ops, validConfig())
    draft.shownRevision = draft.revision
    const message = textMessage('user-confirm-stale-generation')
    f.ops.arrivals.register('session-1', message, draft.revision, { draftId: draft.draftId, generation: 2 }).complete()
    f.setTrigger(message)
    const result = await confirmViaRelay(f, 'user-confirm-stale-generation')
    assert.ok(result.ok)
    assert.equal(result.outcome, 'refused', '登记到达后会话已换代时不得确认')
    assert.equal(f.ops.store.ofSession('session-1').length, 0, '换代后的旧登记不得冻结占用生成意图')
    assert.equal(f.ops.arrivals.isConsumed('session-1', 'user-confirm-stale-generation'), false)
  } finally {
    await f.dispose()
  }
})

test('未决候选的确认在上传前拒绝', async () => {
  const f = await fixture()
  try {
    const draft = f.ops.drafts.of('session-1')
    stageAllFiveAngles(f.ops, validConfig())
    draft.shownRevision = draft.revision
    draft.candidates?.set('front', ['img-late'])
    const message = textMessage('user-confirm-candidates')
    f.ops.arrivals.register('session-1', message, draft.revision, { draftId: draft.draftId, generation: 1 }).complete()
    f.setTrigger(message)
    const result = await confirmViaRelay(f, 'user-confirm-candidates')
    assert.ok(result.ok)
    assert.equal(result.outcome, 'refused', '候选未决时素材仍在变化，不得确认')
    assert.equal(f.ops.store.ofSession('session-1').length, 0, '候选未决不得冻结占用生成意图')
    assert.equal(f.ops.arrivals.isConsumed('session-1', 'user-confirm-candidates'), false)
  } finally {
    await f.dispose()
  }
})

test('判图未判完的确认在上传前拒绝', async () => {
  const f = await fixture()
  try {
    const draft = f.ops.drafts.of('session-1')
    stageAllFiveAngles(f.ops, validConfig())
    draft.shownRevision = draft.revision
    draft.processedIds?.add('img-unjudged')
    const message = textMessage('user-confirm-unjudged')
    f.ops.arrivals.register('session-1', message, draft.revision, { draftId: draft.draftId, generation: 1 }).complete()
    f.setTrigger(message)
    const result = await confirmViaRelay(f, 'user-confirm-unjudged')
    assert.ok(result.ok)
    assert.equal(result.outcome, 'refused', '判图轮未结清时不得确认')
    assert.equal(f.ops.store.ofSession('session-1').length, 0, '未判完不得冻结占用生成意图')
    assert.equal(f.ops.arrivals.isConsumed('session-1', 'user-confirm-unjudged'), false)
  } finally {
    await f.dispose()
  }
})

test('模型或提示词热更后的确认在上传前拒绝', async () => {
  const f = await fixture()
  try {
    const draft = f.ops.drafts.of('session-1')
    stageAllFiveAngles(f.ops, validConfig())
    draft.shownRevision = draft.revision
    // 状态注入：展示资格未被撤销的旧指纹。确认入口自身复核指纹，不依赖展示入口撤销。
    draft.specDigest = 'stale-digest'
    const message = textMessage('user-confirm-hotswap')
    f.ops.arrivals.register('session-1', message, draft.revision, { draftId: draft.draftId, generation: 1 }).complete()
    f.setTrigger(message)
    const result = await confirmViaRelay(f, 'user-confirm-hotswap')
    assert.ok(result.ok)
    assert.equal(result.outcome, 'refused', '模板或冻结配置已热更时旧汇总失效，不得确认')
    assert.equal(f.ops.store.ofSession('session-1').length, 0, '热更后的旧指纹不得冻结占用生成意图')
    assert.equal(f.ops.arrivals.isConsumed('session-1', 'user-confirm-hotswap'), false)
  } finally {
    await f.dispose()
  }
})

test('混批或有正文时 direct 不发送也不结束回合', async () => {
  const f = await fixture()
  try {
    const shapes: Array<{ calls: string[]; text?: string }> = [
      { calls: ['call-1', 'another'] },
      { calls: ['call-1'], text: '我先帮您查看进度。' },
      { calls: ['another'] },
    ]
    for (const shape of shapes) {
      const events = exclusiveTurnEvents(shape)
      const shared = { id: 'session-1', seq: events.length, readEvents: async () => events }
      const exec = execOf(f.calls, shared)
      const result = await runVideoReply(f.host, validConfig(), { action: 'guide', reply: 'direct' }, exec)
      assert.ok(result.ok)
      assert.equal(f.calls.includes('send'), false, '混批、有正文或缺本轮调用声明时不得发送固定回复')
      assert.equal(f.calls.includes('conclude'), false, '本轮已有将发送的正文时不得直接收尾')
      assert.ok(result.note !== undefined && result.note.length > 0, '未发送的内容应交回模型继续回答')
    }
  } finally {
    await f.dispose()
  }
})

test('取消草稿的通知送达后才结束回合，且重复取消各自发送', async () => {
  const f = await fixture()
  try {
    for (let round = 0; round < 2; round += 1) {
      const before = f.calls.length
      // 重复取消来自用户新发的取消消息（新入站身份）：各轮通知互不去重。
      const session = { id: 'session-1' as const, seq: 8, readEvents: async () => exclusiveTurnEvents({ relayId: relayUserMessageIdOf('session-1', `user-cancel-${round + 1}`) }) }
      const result = await runMediaReset(f.host, validConfig(), { reply: 'direct' }, execOf(f.calls, session))
      const actual = f.calls.slice(before)
      assert.ok(result.ok)
      assert.ok(actual.includes('send'), `第 ${round + 1} 次取消必须发送确认`)
      assert.ok(actual.indexOf('conclude') > actual.indexOf('send'), '结束回合必须在取消通知送达之后')
    }
  } finally {
    await f.dispose()
  }
})

// ---------------------------------------------------------------------------------------------------------------
// 展示授权的登记与消费核对（§4.33）：真实展示完成时锁定原身份（代次、唯一可写
// 主聊天与机器人、归属材料摘要）同原稿原版本；展示后登记前、登记后消费前的归
// 属漂移，以及登记瞬间双主随后撤第二主，确认、补发与补交都只拒绝授权，不产生
// 上传或创建。

/**
 * 以生产展示完成同口径记录展示授权：身份从当前精确记录派生，版本取当前草稿。
 * @param f - 测试夹具。
 * @returns nothing。
 */
function markDisplayedOf(f: Fixture): void {
  const draft = f.ops.drafts.of('session-1')
  const identity = sessionIdentityOf(f.recordOf())
  if (identity.generation === undefined || identity.chat === undefined || identity.botId === undefined || identity.ownership === undefined) {
    throw new Error('fixture session record lacks complete identity')
  }
  f.ops.arrivals.markDisplayed('session-1', {
    draftId: draft.draftId,
    revision: draft.revision,
    generation: identity.generation,
    chat: identity.chat,
    botId: identity.botId,
    ownership: identity.ownership,
  })
}

/**
 * 以生产登记同口径登记并补全一条到达：登记事实从当前精确记录与草稿派生。
 * @param f - 测试夹具。
 * @param message - 待登记的平台文字消息。
 * @returns nothing。
 */
function admitProductionArrivalOf(f: Fixture, message: ImMessage): void {
  const draft = f.ops.drafts.of('session-1')
  const identity = sessionIdentityOf(f.recordOf())
  f.ops.arrivals.register('session-1', message, draft.shownRevision, {
    draftId: draft.draftId,
    generation: identity.generation,
    homeChat: identity.chat,
    botId: identity.botId,
    ownership: identity.ownership,
  }).complete()
}

/**
 * 复制并变更测试会话的宿主记录，模拟登记前后的归属漂移。
 * @param f - 测试夹具。
 * @param mutate - 对记录拷贝的变更。
 * @returns nothing。
 */
function withRecordMutation(f: Fixture, mutate: (record: ImSessionRecord) => void): void {
  const record = f.recordOf()
  if (record === undefined) throw new Error('fixture session record missing')
  const copy: ImSessionRecord = { ...record, composition: { ...record.composition } }
  mutate(copy)
  f.setRecord(copy)
}

/** 五个归属漂移轴：与外置真机探针的场景集一致。 */
const IDENTITY_DRIFTS = ['owner', 'cwd', 'key', 'preset', 'generation'] as const

/**
 * 齐图并通过真实 current 流程完成两件展示。
 * @param f - 测试夹具。
 * @returns 展示是否已完整送达并授予展示资格。
 */
async function showFiveAngles(f: Fixture): Promise<boolean> {
  stageAllFiveAngles(f.ops, validConfig())
  const shown = await runVideoReply(f.host, validConfig(), { action: 'current', reply: 'direct' }, execOf(f.calls))
  return shown.ok && shown.outcome === 'sent' && f.ops.drafts.of('session-1').shownRevision === f.ops.drafts.of('session-1').revision
}

test('真实展示后归属未变的确认占用一次原稿意图', async () => {
  const f = await fixture()
  try {
    assert.equal(await showFiveAngles(f), true, '齐图 current 完整展示并授予展示资格')
    const message = textMessage('user-confirm-displayed')
    admitProductionArrivalOf(f, message)
    f.setTrigger(message)
    const result = await confirmViaRelay(f, 'user-confirm-displayed')
    assert.ok(result.ok)
    assert.equal(f.ops.store.ofSession('session-1').length, 1, '展示授权相符的确认冻结占用意图')
    assert.equal(f.ops.arrivals.isConsumed('session-1', 'user-confirm-displayed'), true, '占用成立后确认登记一次性消费')
  } finally {
    await f.dispose()
  }
})

test('展示后登记前变更归属的确认拒绝', async () => {
  for (const axis of IDENTITY_DRIFTS) {
    const f = await fixture()
    try {
      assert.equal(await showFiveAngles(f), true)
      withRecordMutation(f, record => {
        if (axis === 'owner') record.owner = 'other-owner'
        if (axis === 'cwd') record.composition.cwd = '/other-workspace'
        if (axis === 'key') record.key = 'other-conversation'
        if (axis === 'preset') record.composition.agentPreset = 'other-preset'
        if (axis === 'generation') record.generation = 2
      })
      const message = textMessage(`user-confirm-before-${axis}`)
      admitProductionArrivalOf(f, message)
      const result = await confirmViaRelay(f, `user-confirm-before-${axis}`)
      assert.ok(result.ok)
      assert.equal(result.outcome, 'refused', `展示后登记前 ${axis} 漂移的确认拒绝`)
      assert.equal(f.ops.store.ofSession('session-1').length, 0, `${axis} 漂移期间到达的确认不冻结占用`)
      assert.equal(f.ops.arrivals.isConsumed('session-1', `user-confirm-before-${axis}`), false, '拒绝授权不消费登记')
    } finally {
      await f.dispose()
    }
  }
})

test('登记后确认前变更归属的确认拒绝', async () => {
  for (const axis of IDENTITY_DRIFTS) {
    const f = await fixture()
    try {
      assert.equal(await showFiveAngles(f), true)
      const message = textMessage(`user-confirm-after-${axis}`)
      admitProductionArrivalOf(f, message)
      withRecordMutation(f, record => {
        if (axis === 'owner') record.owner = 'other-owner'
        if (axis === 'cwd') record.composition.cwd = '/other-workspace'
        if (axis === 'key') record.key = 'other-conversation'
        if (axis === 'preset') record.composition.agentPreset = 'other-preset'
        if (axis === 'generation') record.generation = 2
      })
      const result = await confirmViaRelay(f, `user-confirm-after-${axis}`)
      assert.ok(result.ok)
      assert.equal(result.outcome, 'refused', `登记后确认前 ${axis} 漂移的确认拒绝`)
      assert.equal(f.ops.store.ofSession('session-1').length, 0, `${axis} 漂移后的登记不得冻结占用`)
      assert.equal(f.ops.arrivals.isConsumed('session-1', `user-confirm-after-${axis}`), false)
    } finally {
      await f.dispose()
    }
  }
})

test('登记瞬间双主随后撤第二主的确认拒绝', async () => {
  const f = await fixture()
  try {
    assert.equal(await showFiveAngles(f), true)
    // 登记瞬间存在第二个可写主绑定：唯一可写主聊天不可考，登记不携带授权。
    withRecordMutation(f, record => {
      record.bindings = [...record.bindings, { chat: brandString<ImChatKey>('weixin:bot-1|user:other'), writable: true, home: true }]
    })
    admitProductionArrivalOf(f, textMessage('user-confirm-dual'))
    // 随后撤掉第二主：恢复后的唯一主不能让歧义期间到达的文字取得授权。
    withRecordMutation(f, record => {
      record.bindings = record.bindings.slice(0, 1)
    })
    const result = await confirmViaRelay(f, 'user-confirm-dual')
    assert.ok(result.ok)
    assert.equal(result.outcome, 'refused', '歧义期间到达的文字不因恢复单主取得授权')
    assert.equal(f.ops.store.ofSession('session-1').length, 0, '临时双主期间的确认不冻结占用')
    assert.equal(f.ops.arrivals.isConsumed('session-1', 'user-confirm-dual'), false)
  } finally {
    await f.dispose()
  }
})

test('补交在没有展示授权时不进入补交入口', async () => {
  const f = await fixture()
  try {
    // 没有任何展示：登记即使补全也不携带展示授权。
    admitProductionArrivalOf(f, textMessage('user-retry-no-authority'))
    const events = exclusiveTurnEvents({ relayId: relayUserMessageIdOf('session-1', 'user-retry-no-authority') })
    const shared = { id: 'session-1', seq: events.length, readEvents: async () => events }
    const exec = execOf(f.calls, shared)
    const seen: string[] = []
    f.ops.retryOriginalSubmission = async () => {
      seen.push('called')
      return { ok: false, reason: 'no_target', reply: '没有可重试的原提交；请先核对任务状态，不要重复确认。' }
    }
    const result = await runVideoGenerate(f.host, validConfig(), { action: 'retry_original', reply: 'direct' }, exec)
    assert.ok(result.ok)
    assert.equal(result.outcome, 'refused', '没有展示授权的文字不触发补交')
    assert.equal(seen.length, 0, '无授权时不得进入补交入口')
    assert.equal(f.ops.arrivals.isConsumed('session-1', 'user-retry-no-authority'), false, '拒绝授权不消费登记')
  } finally {
    await f.dispose()
  }
})

test('补发在归属漂移后拒绝：漂移的旧任务不在当前身份的可补发集合里', async () => {
  const f = await fixture()
  try {
    await seedTask(f, 'task-resend-drift', { succeeded: true })
    assert.equal(await showFiveAngles(f), true)
    admitProductionArrivalOf(f, textMessage('user-resend-drifted'))
    withRecordMutation(f, record => { record.owner = 'other-owner' })
    const result = await runVideoReply(f.host, validConfig(), { action: 'resend', reply: 'direct' }, execOf(f.calls))
    assert.ok(result.ok)
    assert.equal(result.outcome, 'refused', '归属漂移后补发只拒绝，不补发原文件')
    assert.equal(f.ops.arrivals.isConsumed('session-1', 'user-resend-drifted'), false, '目标过滤拒绝发生在授权消费之前')
  } finally {
    await f.dispose()
  }
})

test('retry_original 把执行信号与本次认领的到达登记传给补交入口', async () => {
  const f = await fixture()
  try {
    // 展示授权成立：补交只在真实展示后的登记上认领，与确认共用同一资格门。
    assert.equal(await showFiveAngles(f), true, '齐图 current 完整展示')
    // 一条仍持有原请求载荷且在重放窗内的不确定提交：过滤后有确切目标才进入补交。
    const record = f.recordOf()
    assert.ok(record !== undefined)
    const opened = await f.ops.store.begin({
      sessionId: 'session-1',
      generation: 1,
      revision: 2,
      confirmationMessageKey: 'msg-retry-seed',
      botId: 'bot-1',
      homeChat: String(chatKey),
      ownership: sessionOwnershipOf(record),
      spec: frozenSpec(),
    })
    assert.ok(opened.ok)
    const seeded = await f.ops.store.mutate(opened.record.operationId, ['claimed'], current => ({
      ...current,
      phase: 'uncertain',
      replay: { request: frozenRequest(), until: Date.now() + 60_000 },
    }))
    assert.ok(seeded.ok)
    const message = textMessage('user-retry-1')
    admitProductionArrivalOf(f, message)
    f.setTrigger(message)
    const events = exclusiveTurnEvents({ relayId: relayUserMessageIdOf('session-1', 'user-retry-1') })
    const shared = { id: 'session-1', seq: events.length, readEvents: async () => events }
    const exec = execOf(f.calls, shared)
    const seen: Array<{ readonly target: unknown; readonly signal: unknown; readonly arrival: unknown }> = []
    f.ops.retryOriginalSubmission = async (_sessionId, options = {}) => {
      seen.push({ target: options.target, signal: options.signal, arrival: 'arrival' in options ? options.arrival : undefined })
      return { ok: false, reason: 'no_target', reply: '没有可重试的原提交；请先核对任务状态，不要重复确认。' }
    }
    const result = await runVideoGenerate(f.host, validConfig(), { action: 'retry_original', reply: 'direct' }, exec)
    assert.ok(result.ok)
    assert.equal(result.outcome, 'refused', '补交入口的资格结论如实投影')
    const observed = seen[0]
    assert.ok(observed !== undefined, '认领成功后必须调用补交入口')
    assert.equal(observed.target, opened.record.operationId, '补交必须显式携带过滤后解析出的确切目标')
    assert.equal(observed.signal, exec.signal, '补交必须携带本次工具执行的原取消信号')
    assert.ok(
      typeof observed.arrival === 'object' && observed.arrival !== null && 'messageKey' in observed.arrival
        && (observed.arrival as { messageKey?: unknown }).messageKey === 'user-retry-1',
      '补交必须携带本次认领的到达登记，供编排侧下一轮复核授权',
    )
  } finally {
    await f.dispose()
  }
})

// ---------------------------------------------------------------------------------------------------------------
// current 汇总两件的身份复核:两件绑定入口的会话代次与可写主聊天,发送途中换
// 绑或换代后确认行不再发送;最终回执后换代不把已发两件当展示授权,也不结束回合。

/** 身份可编程的 current 夹具:会话记录可变,发送回调可即时推进代次或移动主绑定。 */
interface IdentityFixture {
  readonly ops: WeixinVideoOps
  readonly host: MediaToolHost
  /** 按发生顺序记录的 `send` 与 `conclude` 调用。 */
  readonly calls: string[]
  /** 推进会话代次(模拟会话重置换代)。 */
  advanceGeneration(): void
  /** 移动可写主绑定(模拟换绑)。 */
  moveHome(): void
  /** 注册每次发送载荷落定后执行的钩子;用于在发送途中改变会话身份。 */
  setSendHook(hook: (() => void) | undefined): void
  dispose(): Promise<void>
}

async function identityFixture(): Promise<IdentityFixture> {
  const calls: string[] = []
  const sentTexts: string[] = []
  const record = sessionRecord('session-1')
  const records = new Map<string, ImSessionRecord>([['session-1', record]])
  let hook: (() => void) | undefined
  const im = {
    sessions: {
      of: (id: string) => records.get(String(id)),
      trigger: (_id: SessionId) => undefined,
    },
    media: {
      readFile: async (): Promise<ImMediaFileItem> => {
        throw new Error('media reads are unused in identity tests')
      },
    },
    send: async (_chat: unknown, content: unknown): Promise<ImSendResult> => {
      calls.push('send')
      sentTexts.push(JSON.stringify(content))
      hook?.()
      return { status: 'confirmed' }
    },
  }
  const ops = new WeixinVideoOps({ im }, { recordTtlMs: 10_000, maxRecordsPerSession: 16, agentPreset: 'yootun-weixin-video' })
  await ops.load()
  ops.provideFaces({ sessionRecordOf: (id: string) => records.get(String(id)) })
  const host: MediaToolHost = {
    ops,
    im,
    workbench: { callTool: async () => ({ structuredContent: {}, content: [] }) },
    angles: new SessionAngleMaps(),
    selections: new SessionWorkflowSelections(),
    staging: { dir: await mkdtemp(join(tmpdir(), 'reply-identity-')), maxBytes: 10, ttlMs: 1000, logger: { warn: () => undefined } },
    fs: {
      resolve: async (path, options) => ({ targetKey: FsTargetKey(path), displayPath: `${options?.cwd ?? ''}/${path}` }),
      writeBytes: async (_target, data) => ({ operation: 'create', version: FsVersion(`v-${data.byteLength}`) }),
      fileUrl: target => `file://${target.displayPath}`,
    },
    workspaceDirectory: async () => '/tmp/reply-identity',
    wait: { minSeconds: 1, maxSeconds: 30 },
    send: { maxBytes: 10_485_760, timeoutMs: 120_000 },
  }
  return {
    ops,
    host,
    calls,
    advanceGeneration: () => { record.generation = 2 },
    moveHome: () => { record.bindings = [{ chat: brandString<ImChatKey>('weixin:bot-1|moved'), writable: true, home: true }] },
    setSendHook: value => { hook = value },
    dispose: async () => { await ops.dispose() },
  }
}

/** current 两件的发送数。 */
function sendCountOf(calls: readonly string[]): number {
  return calls.filter(call => call === 'send').length
}

test('current 发送途中换代:确认行不再发送,不记展示,不结束回合', async () => {
  const f = await identityFixture()
  try {
    stageAllFiveAngles(f.ops, validConfig())
    f.setSendHook(() => { if (sendCountOf(f.calls) === 1) f.advanceGeneration() })
    const result = await runVideoReply(f.host, validConfig(), { action: 'current', reply: 'direct' }, execOf(f.calls))
    assert.ok(result.ok)
    assert.equal(result.outcome, 'none', '换代后的编排不得报已发送')
    assert.equal(sendCountOf(f.calls), 1, `换代后确认行不得再发送:${sendCountOf(f.calls)}`)
    assert.equal(f.calls.includes('conclude'), false, '不完整的汇总不得结束回合')
    assert.equal(f.ops.drafts.of('session-1').shownRevision, undefined, '不完整的汇总不记展示资格')
  } finally {
    await f.dispose()
  }
})

test('current 发送途中换绑:确认行不再发送,不记展示,不结束回合', async () => {
  const f = await identityFixture()
  try {
    stageAllFiveAngles(f.ops, validConfig())
    f.setSendHook(() => { if (sendCountOf(f.calls) === 1) f.moveHome() })
    const result = await runVideoReply(f.host, validConfig(), { action: 'current', reply: 'direct' }, execOf(f.calls))
    assert.ok(result.ok)
    assert.equal(result.outcome, 'none')
    assert.equal(sendCountOf(f.calls), 1, `换绑后确认行不得再发送:${sendCountOf(f.calls)}`)
    assert.equal(f.calls.includes('conclude'), false)
    assert.equal(f.ops.drafts.of('session-1').shownRevision, undefined)
  } finally {
    await f.dispose()
  }
})

test('current 最终回执后换代:两件已发送但不记展示不结束回合', async () => {
  const f = await identityFixture()
  try {
    stageAllFiveAngles(f.ops, validConfig())
    f.setSendHook(() => { if (sendCountOf(f.calls) === 2) f.advanceGeneration() })
    const result = await runVideoReply(f.host, validConfig(), { action: 'current', reply: 'direct' }, execOf(f.calls))
    assert.ok(result.ok)
    assert.equal(sendCountOf(f.calls), 2, '两件都在换代前发出,发送事实保持')
    assert.equal(result.outcome, 'none', '最终回执后身份已变,不得报已发送')
    assert.equal(f.calls.includes('conclude'), false, '身份漂移后不得用旧结果结束回合')
    assert.equal(f.ops.drafts.of('session-1').shownRevision, undefined, '旧结果不得当新身份的展示授权')
  } finally {
    await f.dispose()
  }
})

// ---------------------------------------------------------------------------------------------------------------
// current 的展示资格：资格不完整（空稿、候选、模板或冻结配置热更）时只发一件
// 准确缺口且不授展示；continue 只把缺口事实交回模型；混批时 continue 也不发送。

test('空稿 current direct 发一件准确缺口并收尾，不发确认行不授展示', async () => {
  const f = await fixture()
  try {
    const result = await runVideoReply(f.host, validConfig(), { action: 'current', reply: 'direct' }, execOf(f.calls))
    assert.ok(result.ok)
    assert.equal(f.calls.filter(call => call === 'send').length, 1, '资格不完整时只发一件缺口')
    const sent = f.sentTexts.at(-1) ?? ''
    assert.ok(sent.includes('目前的整理进度'), '缺口件列出当前整理进度')
    assert.ok(sent.includes('还缺「'), '缺口件准确列出缺失角度')
    assert.equal(sent.includes('回复【确认】'), false, '缺口件不带确认行')
    assert.equal(f.calls.filter(call => call === 'conclude').length, 1, 'direct 独占的缺口件在送达后收尾')
    const draft = f.ops.drafts.of('session-1')
    assert.equal(draft.shownRevision, undefined, '缺口件不授展示资格')
  } finally {
    await f.dispose()
  }
})

test('空稿 current continue 不发送，缺口事实交回模型补答', async () => {
  const f = await fixture()
  try {
    const result = await runVideoReply(f.host, validConfig(), { action: 'current', reply: 'continue' }, execOf(f.calls))
    assert.ok(result.ok)
    assert.equal(f.calls.filter(call => call === 'send').length, 0, 'continue 不发送缺口件')
    assert.equal(f.calls.includes('conclude'), false, 'continue 不结束回合')
    assert.ok(result.note !== undefined && result.note.includes('目前的整理进度'), '缺口事实作为 note 交回模型')
    assert.equal(f.ops.drafts.of('session-1').shownRevision, undefined, 'continue 不授展示资格')
  } finally {
    await f.dispose()
  }
})

test('未决候选时 current direct 发一件含候选展示号的缺口，不授展示', async () => {
  const f = await fixture()
  try {
    const config = validConfig()
    stageAllFiveAngles(f.ops, config)
    const draft = f.ops.drafts.of('session-1')
    // 侧视图两张候选（第 2、6 张）：候选未决时资格不完整，即使全槽已占。
    draft.ordinals.set('img-extra', 6)
    draft.candidates?.set('side', ['img-2', 'img-extra'])
    const result = await runVideoReply(f.host, config, { action: 'current', reply: 'direct' }, execOf(f.calls))
    assert.ok(result.ok)
    assert.equal(f.calls.filter(call => call === 'send').length, 1, '候选未决时只发一件缺口')
    const sent = f.sentTexts.at(-1) ?? ''
    assert.ok(sent.includes('候选'), '缺口件列出到手候选')
    assert.ok(sent.includes('第 2、6 张'), '候选行带全部候选的展示号')
    assert.equal(sent.includes('回复【确认】'), false, '缺口件不带确认行')
    assert.equal(draft.shownRevision, undefined, '候选未决不授展示资格')
  } finally {
    await f.dispose()
  }
})

test('混批时 current continue 也不发送也不收尾', async () => {
  const f = await fixture()
  try {
    const events = exclusiveTurnEvents({ calls: ['call-1', 'another'] })
    const shared = { id: 'session-1', seq: events.length, readEvents: async () => events }
    const result = await runVideoReply(f.host, validConfig(), { action: 'current', reply: 'continue' }, execOf(f.calls, shared))
    assert.ok(result.ok)
    assert.equal(f.calls.filter(call => call === 'send').length, 0, '混批时 continue 与 direct 一样不发送')
    assert.equal(f.calls.includes('conclude'), false)
    assert.ok(result.note !== undefined && !result.note.includes('您发的第'), '降级说明不携带任何正文')
  } finally {
    await f.dispose()
  }
})

test('模板或冻结配置热更后 current 失效旧汇总，重新核对后才接受确认', async () => {
  const f = await fixture()
  try {
    const config = validConfig()
    stageAllFiveAngles(f.ops, config)
    const draft = f.ops.drafts.of('session-1')
    const revisionBefore = draft.revision
    // 记录一次已展示的旧汇总，再把冻结配置换成另一个模型：指纹不一致即热更。
    draft.shownRevision = revisionBefore
    draft.specDigest = specFingerprintOf(resolveWorkflow(config), { ...config.generation, model: 'video-model-old' })
    const result = await runVideoReply(f.host, config, { action: 'current', reply: 'direct' }, execOf(f.calls))
    assert.ok(result.ok)
    assert.equal(f.calls.filter(call => call === 'send').length, 1, '热更后只发一件重新核对说明')
    assert.equal(f.sentTexts.at(-1)?.includes('回复【确认】'), false, '热更后不发确认行')
    assert.equal(draft.revision, revisionBefore + 1, '热更使旧汇总失效并递增版本')
    assert.equal(draft.shownRevision, undefined, '热更撤销旧版的展示资格')
    assert.equal(f.calls.filter(call => call === 'conclude').length, 1, 'direct 独占的失效说明在送达后收尾')
    // 失效后按当前配置重新建立指纹，下一次 current 仍不授展示（素材需重新核对），
    // 但不再重复递增版本。
    const resultAgain = await runVideoReply(f.host, config, { action: 'current', reply: 'direct' }, execOf(f.calls))
    assert.ok(resultAgain.ok)
    assert.equal(draft.revision, revisionBefore + 1, '指纹已同步后不重复递增版本')
  } finally {
    await f.dispose()
  }
})

// ---------------------------------------------------------------------------------------------------------------
// 说明与进度的原身份锁和单次查询：读取证据期间的 await 不得重新选择投递目标；
// 主动进度只等待一次实际查询并按最新事实投影一次，终态已由后台回执投递时不
// 再重复发送；编排报告取消时诚实收场，不发送、不结束回合。

test('读取证据期间会话身份变化后，固定回复与拒绝说明都不发送', async () => {
  const f = await identityFixture()
  try {
    const events = exclusiveTurnEvents()
    const shared = {
      id: 'session-1',
      seq: events.length,
      readEvents: async () => {
        f.advanceGeneration()
        return events
      },
    }
    const replyResult = await runVideoReply(f.host, validConfig(), { action: 'guide', reply: 'direct' }, execOf(f.calls, shared))
    assert.ok(replyResult.ok)
    assert.equal(sendCountOf(f.calls), 0, `身份漂移后固定回复不得投递任何目标:${sendCountOf(f.calls)}`)
    assert.equal(f.calls.includes('conclude'), false)
    const message = textMessage('user-confirm-await')
    f.ops.arrivals.register('session-1', message, 1).complete()
    // 第二次调用从已推进的身份出发：证据读取期间再移动主绑定，锁定身份与当前
    // 记录漂移，拒绝说明同样不得投递。
    const movedShared = {
      id: 'session-1',
      seq: events.length,
      readEvents: async () => {
        f.moveHome()
        return events
      },
    }
    const generateResult = await runVideoGenerate(f.host, validConfig(), { action: 'confirm', reply: 'direct' }, execOf(f.calls, movedShared))
    assert.ok(generateResult.ok)
    assert.equal(sendCountOf(f.calls), 0, '身份漂移后拒绝说明不得发往任何目标')
  } finally {
    await f.dispose()
  }
})

test('编排报告取消时诚实收场：不发送说明也不结束回合', async () => {
  const f = await fixture()
  try {
    // 授权与展示资格成立后进入编排：取消收场只考察编排对取消的诚实投影。
    const draft = f.ops.drafts.of('session-1')
    stageAllFiveAngles(f.ops, validConfig())
    draft.shownRevision = draft.revision
    markDisplayedOf(f)
    const message = textMessage('user-confirm-c')
    admitProductionArrivalOf(f, message)
    f.setTrigger(message)
    const events = exclusiveTurnEvents({ relayId: relayUserMessageIdOf('session-1', 'user-confirm-c') })
    const shared = { id: 'session-1', seq: events.length, readEvents: async () => events }
    f.ops.confirm = async () => ({ ok: false as const, reason: 'cancelled' as const, reply: '' })
    const result = await runVideoGenerate(f.host, validConfig(), { action: 'confirm', reply: 'direct' }, execOf(f.calls, shared))
    assert.ok(result.ok)
    assert.equal(result.outcome, 'refused')
    assert.equal(result.delivery, 'not_sent')
    assert.deepEqual(result.sent, [])
    assert.equal(f.calls.includes('send'), false, '中止轮次不得发送任何说明')
    assert.equal(f.calls.includes('conclude'), false, '中止轮次不得结束回合')
  } finally {
    await f.dispose()
  }
})

test('进度只等待一次实际查询，结算后按最新事实投影一条', async () => {
  const f = await fixture()
  const release = Promise.withResolvers<void>()
  try {
    await seedTask(f, 'task-1')
    let queries = 0
    const started = Promise.withResolvers<void>()
    f.ops.attachExecutor('session-1', {
      execute: async (_callId, toolName) => {
        if (toolName !== INNER_GET_TOOL) throw new Error('unexpected inner call')
        queries += 1
        started.resolve()
        await release.promise
        return { isError: false, value: { structuredContent: { id: 'task-1', kind: 'video', robotId: 'bot-1', status: 'running' }, content: [] }, content: [] }
      },
    })
    const pending = runVideoReply(f.host, validConfig(), { action: 'progress', reply: 'direct' }, execOf(f.calls))
    await started.promise
    // 排空微任务：旧实现里不等查询就发送的路径在此窗口内已经发出。
    await new Promise(resolve => setImmediate(resolve))
    const early = sendCountOf(f.calls)
    release.resolve()
    const result = await pending
    assert.ok(result.ok)
    assert.equal(queries, 1, '一次主动进度只发起一次读请求')
    assert.equal(early, 0, `查询挂起期间不得先发旧进度:${early}`)
    assert.equal(sendCountOf(f.calls), 1, `查询结算后只发送一条进度:${sendCountOf(f.calls)}`)
    assert.ok((f.sentTexts.at(-1) ?? '').includes('正在生成'), '投影反映查询结算后的最新事实，不是旧快照')
  } finally {
    release.resolve()
    await f.dispose()
  }
})

test('进度查询把目标推进终态后不再重复发送主动进度', async () => {
  const f = await fixture()
  try {
    await seedTask(f, 'task-1')
    f.ops.attachExecutor('session-1', {
      execute: async (_callId, toolName) => {
        if (toolName !== INNER_GET_TOOL) throw new Error('unexpected inner call')
        return { isError: false, value: { structuredContent: { id: 'task-1', kind: 'video', robotId: 'bot-1', status: 'failed', error: { code: 'MEDIA_TASK_CANCELLED' } }, content: [] }, content: [] }
      },
    })
    const result = await runVideoReply(f.host, validConfig(), { action: 'progress', reply: 'direct' }, execOf(f.calls))
    assert.ok(result.ok)
    const sends = sendCountOf(f.calls)
    assert.equal(sends, 1, `终态回执之外不再发送主动进度:${sends}`)
    assert.ok((f.sentTexts.at(-1) ?? '').includes('视频生成失败'), '只保留后台按真实终态投递的回执')
    assert.equal(f.calls.includes('conclude'), true, '终态事实已投递后收束本轮')
    assert.equal(f.ops.store.ofSession('session-1').some(record => record.wait.terminal !== undefined), true)
  } finally {
    await f.dispose()
  }
})

/** 原快照登记的一条素材：模板角度、原展示号与占位媒体 id。 */
interface SnapshotMedia {
  readonly angle: string
  readonly ordinal: number
  readonly mediaId: string
}

/** 车头模板五角度的占位素材；展示号从 21 起模拟一份已消费过的编号域。 */
const SNAPSHOT_MEDIA: readonly SnapshotMedia[] = [
  { angle: 'front', ordinal: 21, mediaId: '21.1' },
  { angle: 'side', ordinal: 22, mediaId: '22.1' },
  { angle: 'rear', ordinal: 23, mediaId: '23.1' },
  { angle: 'interior', ordinal: 24, mediaId: '24.1' },
  { angle: 'detail', ordinal: 25, mediaId: '25.1' },
]

/**
 * 登记一条已受理且成功的原快照记录，并把每项素材落成真实暂存文件。
 * @param f - 测试夹具。
 * @param medias - 按模板步骤顺序排列的素材。
 * @param versionId - 原快照的模板版本 id。
 * @returns 每项素材的暂存标识，按入参顺序。
 */
async function seedCompletedSnapshotOf(
  f: Fixture,
  medias: readonly SnapshotMedia[],
  versionId = 'car-ad-10s',
): Promise<readonly string[]> {
  const { stageMedia, StagingIndex } = await import('../src/stage.ts')
  const index = new StagingIndex()
  const stagedIds: string[] = []
  for (const media of medias) {
    const staged = await stageMedia(
      {
        im: {
          media: {
            readFile: async () => ({
              ref: {
                message: brandString<ImMessageKey>(`bot|copy-${media.mediaId}`),
                chat: chatKey,
                seq: media.ordinal,
                index: 1,
                kind: 'image',
                src: `https://media.example.test/${media.mediaId}.png`,
                name: `${media.mediaId}.png`,
              },
              mime: 'image/png',
              data: Uint8Array.from([media.ordinal]),
              bytes: 1,
            }),
          },
        },
      },
      chatKey,
      media.mediaId,
      undefined,
      { sessionId: 'session-1', dir: f.host.staging.dir, ttlMs: 7_200_000, maxBytes: 10, index },
    )
    stagedIds.push(staged.stagedId)
  }
  const record = f.recordOf()
  assert.ok(record !== undefined, '原快照登记需要测试会话的宿主记录')
  const serial = f.ops.store.ofSession('session-1').length + 1
  const opened = await f.ops.store.begin({
    sessionId: 'session-1',
    generation: 1,
    revision: serial + 1,
    draftId: `original-${serial}`,
    confirmationMessageKey: `msg-copy-${serial}`,
    botId: 'bot-1',
    homeChat: String(chatKey),
    ownership: sessionOwnershipOf(record),
    spec: {
      ...frozenSpec(),
      versionId,
      orderedMedia: medias.map((media, position) => ({ angle: media.angle, ordinal: media.ordinal, stagedId: stagedIds[position] ?? '' })),
    },
  })
  assert.ok(opened.ok && !opened.reused, '每条原快照必须是新意图')
  const id = opened.record.operationId
  for (const [expect, phase] of [['claimed', 'uploading'], ['uploading', 'prepared'], ['prepared', 'dispatching']] as const) {
    const moved = await f.ops.store.mutate(id, [expect], current => ({ ...current, phase }))
    assert.ok(moved.ok)
  }
  const accepted = await f.ops.store.mutate(id, ['dispatching'], current => ({
    ...current,
    phase: 'accepted',
    taskId: `task-copy-${serial}`,
    wait: { ...current.wait, status: 'terminal', terminal: { status: 'succeeded' } },
  }))
  assert.ok(accepted.ok)
  return stagedIds
}

test('new_draft previous 复制已核实的原快照：原媒体 id、原展示号与角度投影全部保留', async () => {
  const { validMultiVersionConfig } = await import('./support/config.ts')
  const f = await fixture()
  try {
    const config = validMultiVersionConfig()
    const stagedIds = await seedCompletedSnapshotOf(f, SNAPSHOT_MEDIA)
    // 现稿有一个旧槽位：复制必须整体换稿，而不是把旧槽位混进新稿。
    const before = f.ops.drafts.of('session-1')
    before.slots.set('rear', { mediaId: '20.1', ordinal: 20, stagedId: 'original' })
    f.host.angles.of('session-1').set('rear', { stagedId: 'original', mediaId: '20.1' })
    const beforeId = before.draftId
    const result = await runVideoReply(f.host, config, { action: 'new_draft', source: 'previous', reply: 'direct' }, execOf(f.calls))
    assert.ok(result.ok)
    const next = f.ops.drafts.of('session-1')
    assert.notEqual(next.draftId, beforeId, '复制必须建立新草稿')
    assert.equal(next.slots.size, 5, `五个仍可读的素材都要复制:${next.slots.size}`)
    for (const [position, media] of SNAPSHOT_MEDIA.entries()) {
      const stagedId = stagedIds[position]
      assert.ok(stagedId !== undefined)
      const slot = next.slots.get(media.angle)
      assert.ok(slot !== undefined, `角度 ${media.angle} 的槽位必须复制`)
      assert.equal(slot.stagedId, stagedId, '槽位引用原暂存标识，不重新落盘')
      assert.equal(slot.mediaId, media.mediaId, '媒体 id 从已核实元数据取回，不用占位前缀')
      assert.equal(slot.ordinal, media.ordinal, '槽位保留原展示号')
      assert.equal(next.ordinals.get(media.mediaId), media.ordinal, '展示号按原媒体 id 保留')
    }
    assert.equal(next.nextOrdinal, 26, '下一展示号接续原编号域')
    assert.equal(next.versionId, 'car-ad-10s', '新稿沿用原快照模板')
    assert.equal(next.shownRevision, undefined, '复制的草稿不继承旧展示资格')
    assert.equal(f.host.angles.of('session-1').size, 5, '宿主角度映射按新稿重建')
    assert.equal(f.host.selections.of('session-1'), 'car-ad-10s', '模板选择切到原快照版本')
  } finally {
    await f.dispose()
  }
})

test('new_draft previous 按 targetRef 选中对象；越界短标识与身份漂移都不动现稿', async () => {
  const { validMultiVersionConfig } = await import('./support/config.ts')
  const f = await fixture()
  try {
    const config = validMultiVersionConfig()
    // 两条已完结记录：第一条是另一模板的两角度快照，第二条是目标五角度快照。
    await seedCompletedSnapshotOf(f, SNAPSHOT_MEDIA.slice(0, 2), 'car-ad')
    const targetStagedIds = await seedCompletedSnapshotOf(f, SNAPSHOT_MEDIA, 'car-ad-10s')
    const [, targetRecord] = f.ops.store.ofSession('session-1')
    assert.ok(targetRecord !== undefined)
    const targetRef = taskRefOf(targetRecord.operationId)
    const before = f.ops.drafts.of('session-1')
    before.slots.set('rear', { mediaId: '20.1', ordinal: 20, stagedId: 'original' })
    const beforeId = before.draftId
    const picked = await runVideoReply(f.host, config, { action: 'new_draft', source: 'previous', targetRef, reply: 'direct' }, execOf(f.calls))
    assert.ok(picked.ok)
    const copied = f.ops.drafts.of('session-1')
    assert.notEqual(copied.draftId, beforeId, '指定对象后应换稿')
    assert.equal(copied.slots.size, 5, `目标短编号复制的五个素材:${copied.slots.size}`)
    assert.equal(copied.versionId, 'car-ad-10s', '复制目标的模板')
    const copiedTarget = SNAPSHOT_MEDIA[2]
    assert.ok(copiedTarget !== undefined)
    const copiedSlot = copied.slots.get(copiedTarget.angle)
    assert.ok(copiedSlot !== undefined)
    assert.equal(copiedSlot.stagedId, targetStagedIds[2], '复制的是目标短编号的暂存引用')
    // 未知短编号：现稿槽位与草稿身份都保持原样。
    const staleDraft = f.ops.drafts.of('session-1')
    const staleId = staleDraft.draftId
    const outOfRange = await runVideoReply(f.host, config, { action: 'new_draft', source: 'previous', targetRef: 't9', reply: 'direct' }, execOf(f.calls))
    assert.ok(outOfRange.ok)
    assert.equal(f.ops.drafts.of('session-1').draftId, staleId, '越界短标识不得换稿')
    assert.equal(f.ops.drafts.of('session-1').slots.size, 5, '越界短标识不得覆盖现稿槽位')
    // 代次漂移：原记录固化的是第 1 代归属，当前会话已换代，不得读旧稿素材。
    f.setRecord({ ...sessionRecord('session-1'), generation: 2 })
    const generationCloned = await runVideoReply(f.host, config, { action: 'new_draft', source: 'previous', reply: 'direct' }, execOf(f.calls))
    assert.ok(generationCloned.ok)
    assert.equal(f.ops.drafts.of('session-1').draftId, staleId, '换代澄清不得换稿复制旧素材')
    // 所有权漂移：同一代次下换了所有者，归属材料不符。
    f.setRecord({ ...sessionRecord('session-1'), owner: 'other' })
    const ownerCloned = await runVideoReply(f.host, config, { action: 'new_draft', source: 'previous', reply: 'direct' }, execOf(f.calls))
    assert.ok(ownerCloned.ok)
    assert.equal(f.ops.drafts.of('session-1').draftId, staleId, '换所有者澄清不得换稿复制旧素材')
    assert.equal(f.ops.drafts.of('session-1').slots.size, 5, '身份不符时现稿槽位保持原样')
  } finally {
    await f.dispose()
  }
})

test('new_draft previous 跳过已失效的暂存，只缺对应角度', async () => {
  const { validMultiVersionConfig } = await import('./support/config.ts')
  const { unlink } = await import('node:fs/promises')
  const f = await fixture()
  try {
    const config = validMultiVersionConfig()
    const stagedIds = await seedCompletedSnapshotOf(f, SNAPSHOT_MEDIA)
    const missing = stagedIds[1]
    assert.ok(missing !== undefined)
    await unlink(join(f.host.staging.dir, missing.slice(0, 16), `${missing}.json`))
    const result = await runVideoReply(f.host, config, { action: 'new_draft', source: 'previous', reply: 'direct' }, execOf(f.calls))
    assert.ok(result.ok)
    const next = f.ops.drafts.of('session-1')
    const missingAngle = SNAPSHOT_MEDIA[1]
    assert.ok(missingAngle !== undefined)
    assert.equal(next.slots.size, 4, `失效素材不进新稿:${next.slots.size}`)
    assert.equal(next.slots.has(missingAngle.angle), false, '只缺失效素材对应的角度')
    assert.equal(f.host.angles.of('session-1').size, 4, '宿主角度映射同样只含可读角度')
  } finally {
    await f.dispose()
  }
})

test('new_draft fresh 同步清空宿主角度映射', async () => {
  const f = await fixture()
  try {
    f.host.angles.of('session-1').set('rear', { stagedId: 'original', mediaId: '20.1' })
    const result = await runVideoReply(f.host, validConfig(), { action: 'new_draft', source: 'fresh', reply: 'direct' }, execOf(f.calls))
    assert.ok(result.ok)
    assert.equal(f.host.angles.of('session-1').size, 0, '新草稿从空开始，角度映射不得保留旧槽位')
    assert.equal(f.ops.drafts.of('session-1').slots.size, 0, '新草稿没有素材')
  } finally {
    await f.dispose()
  }
})

test('progress 终态说明未确认送达时不结束回合', async () => {
  const f = await fixture()
  try {
    await seedTask(f, 'task-1')
    f.setReceipt('uncertain')
    f.ops.attachExecutor('session-1', {
      execute: async (_callId, toolName) => {
        if (toolName !== INNER_GET_TOOL) throw new Error('unexpected inner call')
        return { isError: false, value: { structuredContent: { id: 'task-1', kind: 'video', robotId: 'bot-1', status: 'failed', error: { code: 'MEDIA_TASK_CANCELLED' } }, content: [] }, content: [] }
      },
    })
    const result = await runVideoReply(f.host, validConfig(), { action: 'progress', reply: 'direct' }, execOf(f.calls))
    assert.ok(result.ok)
    assert.equal(f.calls.includes('conclude'), false, '终态说明回执不明时不得按已交付结束回合')
    assert.ok(result.note !== undefined && result.note !== '', '终态事实未确认送达时把投影交回模型补答')
    assert.equal(f.calls.filter(call => call === 'send').length, 1, '终态回执之外不再增发进度')
  } finally {
    await f.dispose()
  }
})

test('progress 在 continue 模式下保留补答，不结束回合', async () => {
  const f = await fixture()
  try {
    await seedTask(f, 'task-1')
    f.setReceipt('confirmed')
    f.ops.attachExecutor('session-1', {
      execute: async (_callId, toolName) => {
        if (toolName !== INNER_GET_TOOL) throw new Error('unexpected inner call')
        return { isError: false, value: { structuredContent: { id: 'task-1', kind: 'video', robotId: 'bot-1', status: 'failed', error: { code: 'MEDIA_TASK_CANCELLED' } }, content: [] }, content: [] }
      },
    })
    const result = await runVideoReply(f.host, validConfig(), { action: 'progress', reply: 'continue' }, execOf(f.calls))
    assert.ok(result.ok)
    assert.equal(f.calls.includes('conclude'), false, 'continue 模式不收束本轮')
    assert.ok(result.note !== undefined && result.note !== '', 'continue 把终态事实交回模型补答')
  } finally {
    await f.dispose()
  }
})

// ---------------------------------------------------------------------------------------------------------------
// 终态失败说明的分段计时走真实后台轮询：挂载恢复排程自动查询，查询返回可判定
// 失败终态后先写回账本落盘，再由终态交付管线发出终态文字。验收单 §4.1 终态口径：
// `ready` 锁定在已取得可判定任务结果时，其后的终态写回落盘等待计入分段，不得移
// 到起点之前；发送不早于落盘完成。

/** 可手动推进的轮询假时钟；tick 把注入时刻推进到到期回调的延迟处。 */
class ManualPollClock implements PollClock {
  readonly pending = new Map<unknown, { at: number; callback: () => void }>()
  #seq = 0
  #nowMs = 1_700_000_000_000

  /** 注入轮询器的当前时刻；仅随 tick 前进，不随真实时间流动。 */
  readonly now = (): number => this.#nowMs

  setTimer(callback: () => void, ms: number): unknown {
    const handle = ++this.#seq
    this.pending.set(handle, { at: Math.max(0, ms), callback })
    return handle
  }

  clearTimer(handle: unknown): void {
    this.pending.delete(handle)
  }

  /** 触发一个到期回调，并把注入时刻推进相应的延迟；到点判断由此才能成立。 */
  tick(): boolean {
    const first = [...this.pending.entries()].at(0)
    if (first === undefined) return false
    this.pending.delete(first[0])
    this.#nowMs += first[1].at
    first[1].callback()
    return true
  }
}

/** 排空等待一次真实发送落地；步数上限防挂起。 */
async function waitForSendOf(f: Fixture): Promise<void> {
  for (let round = 0; round < 500 && f.calls.filter(call => call === 'send').length === 0; round += 1) {
    await new Promise(resolve => setImmediate(resolve))
  }
}

test('终态失败说明的分段覆盖终态落盘等待：ready 锁定在轮询可判定终态时刻', async () => {
  const samples: LatencySample[] = []
  const entered = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  let terminalPersistBeganAt = Number.NaN
  let terminalPersistEndedAt = Number.NaN
  let delayed = false
  const clock = new ManualPollClock()
  const f = await fixture({
    pollClock: clock,
    latencySink: { record: sample => samples.push(sample) },
    persister: {
      loadAll: async () => [],
      remove: async () => {},
      put: async record => {
        if (!delayed && record.wait.terminal?.status === 'failed') {
          delayed = true
          terminalPersistBeganAt = performance.now()
          entered.resolve()
          await gate.promise
          terminalPersistEndedAt = performance.now()
        }
      },
    },
  })
  try {
    await seedTask(f, 'task-1')
    // 挂载即恢复观察（生产 attachExecutor 同一路径）：按受理快照续排后台首查。
    f.ops.attachExecutor('session-1', {
      execute: async (_callId, toolName) => {
        if (toolName !== INNER_GET_TOOL) throw new Error('unexpected inner call')
        return { isError: false, value: { structuredContent: { id: 'task-1', kind: 'video', robotId: 'bot-1', status: 'failed', error: { code: 'MEDIA_TASK_CANCELLED' } }, content: [] }, content: [] }
      },
    })
    assert.equal(clock.tick(), true, '挂载恢复已排首查计时器')
    await entered.promise
    // 屏障挂起一段真实窗口：落盘等待有实质长度，时序证据不靠毫秒阈值判定。
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(f.calls.filter(call => call === 'send').length, 0, '终态写回落盘未完成时不得先发说明')
    gate.resolve()
    await waitForSendOf(f)
    assert.equal(f.calls.filter(call => call === 'send').length, 1, '终态说明由后台终态交付真实发出一条')
    assert.ok((f.sentTexts.at(-1) ?? '').includes('视频生成失败'), '终态说明携带真实失败原因')
    assert.equal(f.ops.store.ofSession('session-1').at(-1)?.wait.terminal?.status, 'failed')
    assert.equal(samples.length, 1)
    const sample = samples[0]
    assert.ok(sample !== undefined)
    assert.equal(sample.scene, LatencyScenes.terminalText)
    assert.equal(sample.receiptStatus, 'confirmed')
    // 红测判定：ready 锁定不晚于终态写回落盘开始——持久化等待计入分段，不得移到起点之前。
    assert.ok(sample.readyAt <= terminalPersistBeganAt, `锁定时刻不晚于终态写回落盘开始：${sample.readyAt.toFixed(2)} <= ${terminalPersistBeganAt.toFixed(2)}`)
    // 发送不早于落盘完成：落盘未结束前不发说明。
    assert.ok(sample.imSendAt !== undefined, '已确认发送的样本必须包含实际发送时点')
    assert.ok(sample.imSendAt >= terminalPersistEndedAt, `发送不早于落盘完成：${sample.imSendAt.toFixed(2)} >= ${terminalPersistEndedAt.toFixed(2)}`)
  } finally {
    gate.resolve()
    await f.dispose()
  }
})
