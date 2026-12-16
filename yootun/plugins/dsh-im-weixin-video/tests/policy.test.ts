/**
 * preset 策略与工具限制合并测试：命中时收紧到固定白名单，未命中零动作；
 * allow 交集、deny 并集与空结果语义与 dsh-im-bots 保持一致。
 * 运行：`pnpm --filter @yootun/dsh-im-weixin-video test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { h } from '@deepseek-ai/cordis-plugin-im-core'
import type { ImChat, ImChatKey, ImMessage, ImMessageKey, ImSourceId } from '@deepseek-ai/dsh-im'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { CollectLedger, type CollectClock, type TimerHandle } from '../src/collect.ts'
import { ArrivalLedger } from '../src/intake.ts'
import { LEGACY_TOOL_ALLOWLIST, mergeRestriction, PRESET_TOOL_ALLOWLIST, yootunImPresetPolicy } from '../src/policy.ts'
import { validPolicyConfig } from './support/config.ts'

const SESSION = brandString<SessionId>('policy-session')
const CHAT = brandString<ImChatKey>('bot|policy-chat')

/** 不启动真实定时器的时钟；收集面用例只登记或显式冲刷。 */
class NoTimeClock implements CollectClock {
  /**
   * 记录一个不会被推进的数字句柄。
   * @returns 数字句柄。
   */
  setTimer(): TimerHandle {
    return Date.now()
  }

  /**
   * 删除数字句柄。
   * @returns nothing。
   */
  clearTimer(): void {}
}

/**
 * 创建一条 IM 消息；策略用例可分别提供图片、文字或文本标签。
 * @param content - 消息内容树。
 * @param text - 平台摘要文本。
 * @returns 最小 IM 消息夹具。
 */
function messageOf(
  content: ImMessage['content'] = h('message', h('img', { src: 'https://example.invalid/policy.jpg' })),
  text = '[图片 #1.1]',
): ImMessage {
  const chat: ImChat = {
    key: CHAT,
    bot: 'bot',
    ref: { id: 'policy-chat', type: 'direct' },
    source: brandString<ImSourceId>('weixin'),
  }
  return {
    key: brandString<ImMessageKey>('bot|policy-message'),
    seq: 1,
    chat,
    sender: { id: 'user', self: false },
    content,
    text,
    mentions: { self: false, all: false, users: [] },
    addressed: true,
    time: 1,
    via: 'platform',
  }
}

/** 创建一条真实图片元素消息。 */
function imageMessage(): ImMessage {
  return messageOf()
}

/**
 * 创建一条纯文本消息。
 * @param text - 消息文本。
 * @returns 最小 IM 消息夹具。
 */
function textMessage(text: string): ImMessage {
  return messageOf(h('message', h.text(text)), text)
}

/**
 * 创建手动时钟下的记录型账本。
 * @returns 账本与其投递记录。
 */
function ledgerOf(): { ledger: CollectLedger; deliveries: string[] } {
  const deliveries: string[] = []
  const ledger = new CollectLedger({
    windowMs: 10,
    maxItems: 5,
    judgeTimeoutMs: 100,
    clock: new NoTimeClock(),
    deliver: async (_sessionId, round) => { deliveries.push(round.roundId) },
    send: async () => undefined,
  })
  return { ledger, deliveries }
}

test('the dedicated preset policy allows only workflow and media task tools', () => {
  const policy = yootunImPresetPolicy(validPolicyConfig(), () => undefined)
  assert.deepEqual(policy.restrictFor('yootun-weixin-video'), { allow: LEGACY_TOOL_ALLOWLIST })
  assert.equal(policy.approvalFor('yootun-weixin-video'), 'ask')
  assert.equal(policy.deliveryFor?.('yootun-weixin-video'), 'followup')
  assert.equal(policy.restrictFor('standard'), undefined)
  assert.equal(policy.approvalFor('standard'), undefined)
  assert.equal(policy.deliveryFor?.('standard'), undefined)
})

test('the orchestrated preset policy allows the host tool set and gates inner calls by permit', () => {
  const permits = new Map<string, boolean>()
  const dedicated = new Context()
  const orchestration = {
    arrivalOf: () => undefined,
    hasInnerPermit: (callId: string | undefined, toolName: string) => permits.get(`${callId ?? ''}\0${toolName}`) === true,
  }
  const policy = yootunImPresetPolicy(validPolicyConfig(), () => ({
    presetForSession: () => 'yootun-weixin-video',
    composedPreset: (ctx) => (ctx === dedicated ? 'yootun-weixin-video' : 'standard'),
  }), undefined, orchestration)
  assert.deepEqual(policy.restrictFor('yootun-weixin-video'), { allow: PRESET_TOOL_ALLOWLIST })
  assert.ok(policy.intakeArrival !== undefined)
  assert.ok(policy.decideInnerTool !== undefined)
  const agent = { session: { id: 'session-1' } }
  assert.equal(policy.decideInnerTool?.({ toolName: 'mcp__yootun-agent__yootun_video_task_create', agent }), 'deny')
  permits.set('call-1\0mcp__yootun-agent__yootun_video_task_create', true)
  assert.equal(policy.decideInnerTool?.({ toolName: 'mcp__yootun-agent__yootun_video_task_create', callId: 'call-1', agent }), 'allow_once')
  assert.equal(policy.decideInnerTool?.({ toolName: 'mcp__yootun-agent__yootun_media_task_get', agent }), 'deny')
  assert.equal(policy.decideInnerTool?.({ toolName: 'im_media_stage_batch', agent }), undefined)
  assert.equal(
    policy.decideInnerTool?.({
      toolName: 'mcp__yootun-agent__yootun_video_task_create',
      callId: 'call-1',
      agent: { session: { id: 'session-1' }, ctx: dedicated },
    }),
    'allow_once',
  )
  assert.equal(policy.autoApprovesTool?.({ toolName: 'mcp__yootun-agent__yootun_video_task_create', callId: 'call-1', agent: { session: { id: 'session-1' }, ctx: dedicated } }), true)
  assert.equal(policy.autoApprovesTool?.({ toolName: 'mcp__yootun-agent__yootun_video_task_create', agent: { session: { id: 'session-1' }, ctx: dedicated } }), false)
})

test('the orchestrated policy defers inner calls of other presets', () => {
  const orchestration = {
    arrivalOf: () => undefined,
    hasInnerPermit: () => false,
  }
  const dedicated = new Context()
  const other = new Context()
  const policy = yootunImPresetPolicy(validPolicyConfig(), () => ({
    presetForSession: () => null,
    composedPreset: (ctx) => (ctx === dedicated ? 'yootun-weixin-video' : 'standard'),
  }), undefined, orchestration)
  const req = (toolName: string, callId: string, ctx: Context) => ({
    toolName,
    callId,
    agent: { session: { id: 'session-1' }, ctx },
  })
  assert.equal(policy.decideInnerTool?.(req('mcp__yootun-agent__yootun_video_task_create', 'call-1', dedicated)), 'deny')
  assert.equal(policy.decideInnerTool?.(req('mcp__yootun-agent__yootun_video_task_create', 'call-1', other)), undefined)
})

test('the policy auto-approves only the configured tool on an agent composed with the dedicated preset', () => {
  const dedicated = new Context()
  const other = new Context()
  const policy = yootunImPresetPolicy(validPolicyConfig(), () => ({
    presetForSession: () => null,
    composedPreset: (ctx) => (ctx === dedicated ? 'yootun-weixin-video' : 'standard'),
  }))
  const req = (toolName: string, ctx: Context) => ({ toolName, agent: { ctx } })
  assert.equal(policy.autoApprovesTool?.(req('mcp__yootun-agent__yootun_video_task_create', dedicated)), true)
  assert.equal(policy.autoApprovesTool?.(req('mcp__yootun-agent__yootun_video_task_create', other)), false)
  assert.equal(policy.autoApprovesTool?.(req('im_wait', dedicated)), false)
  assert.equal(policy.autoApprovesTool?.({ toolName: 'mcp__yootun-agent__yootun_video_task_create', agent: {} }), false)
  assert.equal(yootunImPresetPolicy(validPolicyConfig(), () => undefined).autoApprovesTool?.(req('mcp__yootun-agent__yootun_video_task_create', dedicated)), false)
})

test('mergeRestriction returns either side when the other is absent', () => {
  const base = { allow: ['tool-a'], deny: ['tool-b'] }
  const extra = { allow: ['tool-a'] }
  assert.equal(mergeRestriction(undefined, undefined), undefined)
  assert.deepEqual(mergeRestriction(base, undefined), base)
  assert.deepEqual(mergeRestriction(undefined, extra), extra)
})

test('mergeRestriction intersects allow and joins deny', () => {
  const merged = mergeRestriction(
    { allow: ['tool-a', 'tool-b'], deny: ['tool-c'] },
    { allow: ['tool-b', 'tool-d'], deny: ['tool-e'] },
  )
  assert.deepEqual(merged, { allow: ['tool-b'], deny: ['tool-c', 'tool-e'] })
})

test('mergeRestriction preserves an absent allow list and materializes an empty intersection', () => {
  assert.deepEqual(mergeRestriction({ deny: ['tool-a'] }, { allow: ['tool-b'] }), { allow: ['tool-b'], deny: ['tool-a'] })
  assert.deepEqual(mergeRestriction({ allow: ['tool-a'] }, { deny: ['tool-b'] }), { allow: ['tool-a'], deny: ['tool-b'] })
  assert.deepEqual(mergeRestriction({ allow: ['tool-a'] }, { allow: ['tool-b'] }), { allow: [] })
})

test('a non-dedicated preset verdict delivers without changing the ledger', async () => {
  const { ledger } = ledgerOf()
  const policy = yootunImPresetPolicy(validPolicyConfig(), () => undefined, { ledger })
  const message = imageMessage()
  assert.equal(await policy.intakeModeFor?.({ sessionId: SESSION, agentPreset: 'standard' }, message), 'deliver')
  assert.equal(ledger.pendingCount(SESSION), 0)
  assert.equal(ledger.peekRound(SESSION), undefined)
  assert.equal(ledger.isRecent(SESSION, '1.1'), false)
})

test('a message with a real image element enters collect mode and registers its id', async () => {
  const { ledger } = ledgerOf()
  const policy = yootunImPresetPolicy(validPolicyConfig(), () => undefined, { ledger })
  const message = imageMessage()
  assert.equal(await policy.intakeModeFor?.({ sessionId: SESSION, agentPreset: 'yootun-weixin-video' }, message), 'collect')
  assert.deepEqual(ledger.pendingIds(SESSION), [])
  await policy.intakeCollected?.(SESSION, message)
  assert.deepEqual(ledger.pendingIds(SESSION), ['1.1'])
})

test('a text message waits for ledger flush before returning deliver', async () => {
  const deliveries: string[] = []
  let release: (() => void) | undefined
  const gate = new Promise<void>(resolve => { release = resolve })
  const ledger = new CollectLedger({
    windowMs: 10,
    maxItems: 5,
    judgeTimeoutMs: 100,
    clock: new NoTimeClock(),
    deliver: async (_sessionId, round) => {
      deliveries.push(round.roundId)
      await gate
    },
    send: async () => undefined,
  })
  const policy = yootunImPresetPolicy(validPolicyConfig(), () => undefined, { ledger })
  const pendingMessage = imageMessage()
  ledger.record(SESSION, pendingMessage.chat.key, ['7.1'], pendingMessage)
  const pendingVerdict = policy.intakeModeFor?.({ sessionId: SESSION, agentPreset: 'yootun-weixin-video' }, textMessage('普通文本'))
  assert.ok(pendingVerdict !== undefined)
  const verdict = pendingVerdict
  let settled = false
  void verdict.then(() => { settled = true })
  await new Promise<void>(resolve => { setImmediate(resolve) })
  assert.equal(settled, false)
  assert.equal(deliveries.length, 1)
  release?.()
  assert.equal(await verdict, 'deliver')
})

test('policy without intake exposes no collect surface keys', () => {
  const policy = yootunImPresetPolicy(validPolicyConfig(), () => undefined)
  const collectKeys = [
    'intakeModeFor',
    'intakeCollected',
    'collectRoundOf',
    'settleCollectRound',
    'isRecentCollect',
    'clearCollect',
  ] as const
  for (const key of collectKeys) assert.equal(Object.hasOwn(policy, key), false)
})

test('collect window facts track in-flight, pending and round states through the intake lifecycle', async () => {
  const { ledger } = ledgerOf()
  const arrivals = new ArrivalLedger()
  const policy = yootunImPresetPolicy(validPolicyConfig(), () => undefined, { ledger }, {
    arrivalOf: (sessionId, message) => arrivals.register(sessionId, message, undefined),
    hasInnerPermit: () => false,
    collection: {
      settle: (sessionId, messageKey) => arrivals.markCollected(sessionId, messageKey),
      uncollectedIdsOf: sessionId => arrivals.uncollectedIdsOf(sessionId),
    },
  })
  const facts = (): { inFlight: readonly string[]; pending: readonly string[]; roundOpen: boolean; quiet: boolean } => {
    const snapshot = policy.collectWindowOf?.(SESSION)
    assert.ok(snapshot !== undefined, 'orchestration with a collection bridge exposes collect window facts')
    return { inFlight: snapshot.inFlightIds, pending: snapshot.pendingIds, roundOpen: snapshot.roundOpen, quiet: snapshot.quiet }
  }
  assert.deepEqual({ ...facts() }, { inFlight: [], pending: [], roundOpen: false, quiet: true }, '初始收图窗口已静')
  // 首次预占：图片已登记到达、投递未确认，计入在途。
  const first = imageMessage()
  const handle = arrivals.register(SESSION, first, undefined)
  assert.deepEqual(facts().inFlight, ['1.1'], '预占未完成的图片计入在途')
  assert.equal(facts().quiet, false)
  // 成功补全至 intakeCollected：从在途迁入收图账本，不重复计数。
  handle.complete()
  assert.deepEqual(facts().inFlight, ['1.1'], '已投递尚未纳入收图账本的图片仍计入在途')
  await policy.intakeCollected?.(SESSION, first)
  assert.deepEqual(facts().inFlight, [], '纳入账本后不再计入在途')
  assert.deepEqual(facts().pending, ['1.1'], '复用收图账本的待判定集合')
  assert.equal(facts().quiet, false, '有待判定图片时未静')
  // 封轮判图：轮次未结清前未静；批量提交结清后恢复已静。
  assert.equal(await ledger.flush(SESSION), true)
  assert.deepEqual(facts().pending, [], '封轮后图片进入轮次')
  assert.equal(facts().roundOpen, true, '已封轮未结清计入未静')
  const round = ledger.peekRound(SESSION)
  assert.ok(round !== undefined)
  ledger.settleRound(SESSION, round.roundId)
  assert.deepEqual({ ...facts() }, { inFlight: [], pending: [], roundOpen: false, quiet: true }, '轮次结清后恢复已静')
})

test('collect window facts stay quiet after revocation, failure and reset', async () => {
  const warnings: string[] = []
  const clock = new NoTimeClock()
  class FailingLedger extends CollectLedger {
    /**
     * 覆写登记，模拟账本内部失败。
     * @param _sessionId - 未使用的托管会话 id。
     * @param _chat - 未使用的聊天键。
     * @param _ids - 未使用的媒体 id。
     * @param _message - 未使用的图片消息。
     * @returns nothing。
     */
    override record(
      _sessionId: SessionId,
      _chat: ImChatKey,
      _ids: readonly string[],
      _message: ImMessage,
    ): void {
      throw new Error('ledger rejected')
    }
  }
  const failing = new FailingLedger({
    windowMs: 10,
    maxItems: 5,
    judgeTimeoutMs: 100,
    clock,
    deliver: async () => undefined,
    send: async () => undefined,
  })
  const arrivals = new ArrivalLedger()
  const policy = yootunImPresetPolicy(validPolicyConfig(), () => undefined, {
    ledger: failing,
    logger: { warn: message => { warnings.push(message) } },
  }, {
    arrivalOf: (sessionId, message) => arrivals.register(sessionId, message, undefined),
    hasInnerPermit: () => false,
    collection: {
      settle: (sessionId, messageKey) => arrivals.markCollected(sessionId, messageKey),
      uncollectedIdsOf: sessionId => arrivals.uncollectedIdsOf(sessionId),
    },
  })
  // 登记失败撤销：收集终局仍被标记，不残留假在途阻断后续确认。
  const failedImage = imageMessage()
  const failedHandle = arrivals.register(SESSION, failedImage, undefined)
  failedHandle.complete()
  await policy.intakeCollected?.(SESSION, failedImage)
  assert.equal(warnings.length, 1, '账本失败仍可见')
  assert.deepEqual(policy.collectWindowOf?.(SESSION)?.inFlightIds, [], '登记失败后不残留假在途')
  assert.equal(policy.collectWindowOf?.(SESSION)?.quiet, true, '登记失败撤销后已静')
  // 同键并发投递：一方撤销、另一方完成收集，撤销份额不残留。
  const { ledger } = ledgerOf()
  const concurrent = yootunImPresetPolicy(validPolicyConfig(), () => undefined, { ledger }, {
    arrivalOf: (sessionId, message) => arrivals.register(sessionId, message, undefined),
    hasInnerPermit: () => false,
    collection: {
      settle: (sessionId, messageKey) => arrivals.markCollected(sessionId, messageKey),
      uncollectedIdsOf: sessionId => arrivals.uncollectedIdsOf(sessionId),
    },
  })
  const image = imageMessage()
  const first = arrivals.register(SESSION, image, undefined)
  const retry = arrivals.register(SESSION, image, undefined)
  first.revoke()
  retry.complete()
  await concurrent.intakeCollected?.(SESSION, image)
  assert.deepEqual(concurrent.collectWindowOf?.(SESSION)?.inFlightIds, [], '同键并发撤销不残留份额')
  assert.deepEqual(concurrent.collectWindowOf?.(SESSION)?.pendingIds, ['1.1'], '完成收集的份额正常进入窗口，不重复计图')
  // 重置清空收图窗口：已终局的旧图不因账本清空重新计入在途。
  ledger.record(SESSION, image.chat.key, ['9.1'], image)
  assert.equal(concurrent.collectWindowOf?.(SESSION)?.quiet, false, '新图进入窗口后未静')
  concurrent.clearCollect?.(SESSION)
  assert.deepEqual({ ...concurrent.collectWindowOf?.(SESSION) }, { inFlightIds: [], pendingCount: 0, pendingIds: [], roundOpen: false, quiet: true }, '重置后已静且旧图不复活为在途')
})

test('collect window facts cover five images one by one without blocking the normal flow', async () => {
  const { ledger } = ledgerOf()
  const arrivals = new ArrivalLedger()
  const policy = yootunImPresetPolicy(validPolicyConfig(), () => undefined, { ledger }, {
    arrivalOf: (sessionId, message) => arrivals.register(sessionId, message, undefined),
    hasInnerPermit: () => false,
    collection: {
      settle: (sessionId, messageKey) => arrivals.markCollected(sessionId, messageKey),
      uncollectedIdsOf: sessionId => arrivals.uncollectedIdsOf(sessionId),
    },
  })
  for (let seq = 1; seq <= 5; seq++) {
    const image = imageMessage()
    const message: ImMessage = { ...image, seq }
    const handle = policy.intakeArrival?.({ sessionId: SESSION, agentPreset: 'yootun-weixin-video' }, message)
    assert.ok(handle !== undefined, '命中专用 preset 的图片消息登记到达')
    handle.complete()
    await policy.intakeCollected?.(SESSION, message)
    const snapshot = policy.collectWindowOf?.(SESSION)
    assert.ok(snapshot !== undefined)
    assert.deepEqual(snapshot.inFlightIds, [], '每张图完成收集后不在途')
    // 第五张达到上限立即封轮：前四张逐张递增，第五张后进入轮次。
    if (seq < 5) assert.equal(snapshot.pendingCount, seq, '待判定数逐张递增且不重复计图')
    else assert.equal(snapshot.pendingCount, 0, '满额封轮后待判定清空')
  }
  // 结清轮次后恢复已静，撤销的预占不阻断。
  const snapshot = policy.collectWindowOf?.(SESSION)
  assert.ok(snapshot !== undefined)
  assert.equal(snapshot.roundOpen, true, '五图满额自动封轮')
  const late = imageMessage()
  const lateHandle = arrivals.register(SESSION, late, undefined)
  lateHandle.revoke()
  const round = ledger.peekRound(SESSION)
  assert.ok(round !== undefined)
  ledger.settleRound(SESSION, round.roundId)
  const settled = policy.collectWindowOf?.(SESSION)
  assert.ok(settled !== undefined)
  assert.equal(settled.quiet, true, '结清与撤销后恢复已静')
})

test('collect window facts are absent without the collection bridge or the intake surface', () => {
  const orchestrationOnly = yootunImPresetPolicy(validPolicyConfig(), () => undefined, undefined, {
    arrivalOf: () => undefined,
    hasInnerPermit: () => false,
  })
  assert.equal(Object.hasOwn(orchestrationOnly, 'collectWindowOf'), false, '无收集面时不暴露窗口事实')
  const { ledger } = ledgerOf()
  const noBridge = yootunImPresetPolicy(validPolicyConfig(), () => undefined, { ledger }, {
    arrivalOf: () => undefined,
    hasInnerPermit: () => false,
  })
  assert.equal(Object.hasOwn(noBridge, 'collectWindowOf'), false, '编排无结清桥时不暴露窗口事实')
})

test('collect registration swallows ledger failures and reports them without throwing', async () => {
  const clock = new NoTimeClock()
  class FailingLedger extends CollectLedger {
    /**
     * 覆写登记，模拟账本内部失败。
     * @param _sessionId - 未使用的托管会话 id。
     * @param _chat - 未使用的聊天键。
     * @param _ids - 未使用的媒体 id。
     * @param _message - 未使用的图片消息。
     * @returns nothing。
     */
    override record(
      _sessionId: SessionId,
      _chat: ImChatKey,
      _ids: readonly string[],
      _message: ImMessage,
    ): void {
      throw new Error('ledger rejected')
    }
  }
  const warnings: string[] = []
  const ledger = new FailingLedger({
    windowMs: 10,
    maxItems: 5,
    judgeTimeoutMs: 100,
    clock,
    deliver: async () => undefined,
    send: async () => undefined,
  })
  const policy = yootunImPresetPolicy(validPolicyConfig(), () => undefined, {
    ledger,
    logger: { warn: message => { warnings.push(message) } },
  })
  const collected = policy.intakeCollected?.(SESSION, imageMessage())
  assert.ok(collected !== undefined)
  await assert.doesNotReject(collected)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0] ?? '', /collect intake failed/u)
})
