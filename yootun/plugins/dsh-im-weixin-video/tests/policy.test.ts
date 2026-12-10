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
import { mergeRestriction, PRESET_TOOL_ALLOWLIST, yootunImPresetPolicy } from '../src/policy.ts'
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
  assert.deepEqual(policy.restrictFor('yootun-weixin-video'), { allow: PRESET_TOOL_ALLOWLIST })
  assert.equal(policy.approvalFor('yootun-weixin-video'), 'ask')
  assert.equal(policy.deliveryFor?.('yootun-weixin-video'), 'followup')
  assert.equal(policy.restrictFor('standard'), undefined)
  assert.equal(policy.approvalFor('standard'), undefined)
  assert.equal(policy.deliveryFor?.('standard'), undefined)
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
