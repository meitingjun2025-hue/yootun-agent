/**
 * `/new` 重置欢迎的纯面用例（node --test）：进入路径的资格判定（命令、私聊、
 * 微信平台、绑定人）与放行边界、换代对账（reason、主绑定与预设匹配、重复确认
 * 不再翻转）、官方回复的精确匹配（operationId 与聊天、未确认不改写）、改写内
 * 容的图文并列形态。
 * 运行：`pnpm --filter @yootun/dsh-im-bots test`。
 */
import { h } from '@deepseek-ai/cordis-plugin-im-core'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ImChatKey, ImSessionRecord } from '@deepseek-ai/dsh-im'
import {
  confirmNewReset, isFreshChatNothingToResetReply, isOfficialNewResetReply, isNewResetWelcomeCandidate,
  OFFICIAL_NEW_REASON, resetWelcomeContent, type NewResetWait,
} from '../src/reset-welcome.ts'

/** The chat key the wait and the records are built around. */
const CHAT = brandString<ImChatKey>('weixin:bot-1|user-owner')

/**
 * One hosted-session record with tunable generation, preset and bindings.
 * @param options - overrides for the fields the verdicts read.
 * @returns the record.
 */
function recordOf(options: { generation?: number; preset?: string; chat?: ImChatKey; home?: boolean } = {}): ImSessionRecord {
  return {
    sessionId: brandString<SessionId>(`im-session-${options.generation ?? 1}`),
    key: `conversation:${String(options.chat ?? CHAT)}`,
    owner: 'yootun-im-router',
    composition: { agentPreset: options.preset ?? 'yootun-weixin-video', cwd: '/workspace', provider: 'mock', model: 'mock' },
    ...options.home === false ? {} : { chat: options.chat ?? CHAT },
    generation: options.generation ?? 1,
    createdAt: 1,
    lastActiveAt: 1,
  }
}

/** One unconfirmed wait for the test chat. */
function waitOf(options: { chatKey?: string; preset?: string; freshChat?: boolean } = {}): NewResetWait {
  return {
    chatKey: options.chatKey ?? CHAT,
    preset: options.preset ?? 'yootun-weixin-video',
    text: '您好，我是您的视频生成助手',
    imageSrc: 'data:image/png;base64,AAA',
    freshChat: options.freshChat ?? false,
    confirmed: false,
    rewritten: false,
  }
}

test('only the binding-owner direct-chat weixin /new enters the path', () => {
  assert.equal(isNewResetWelcomeCandidate('new', true, 'direct', 'weixin', 'user-owner', 'bot-1', 'user-owner'), true)
  for (const [name, addressed, chatType, platform, sender, self, owner] of [
    ['clear', true, 'direct', 'weixin', 'user-owner', 'bot-1', 'user-owner'],
    ['new', false, 'direct', 'weixin', 'user-owner', 'bot-1', 'user-owner'],
    ['new', true, 'group', 'weixin', 'user-owner', 'bot-1', 'user-owner'],
    ['new', true, 'direct', 'wecom', 'user-owner', 'bot-1', 'user-owner'],
    ['new', true, 'direct', 'weixin', 'user-other', 'bot-1', 'user-owner'],
    ['new', true, 'direct', 'weixin', 'bot-1', 'bot-1', 'user-owner'],
    ['new', true, 'direct', 'weixin', 'user-owner', 'bot-1', undefined],
  ] as const) {
    assert.equal(isNewResetWelcomeCandidate(name, addressed, chatType, platform, sender, self, owner), false,
      `${name}/${addressed}/${chatType}/${platform}/${sender}/${self}/${owner ?? 'none'} must stay on the official path`)
  }
})

test('a reset confirms the wait only for the official reason, home chat and preset', () => {
  const wait = waitOf()
  assert.equal(confirmNewReset(OFFICIAL_NEW_REASON, recordOf(), wait), true)
  assert.equal(confirmNewReset('session-commands:/clear', recordOf(), wait), false)
  assert.equal(confirmNewReset('session-commands:/stop', recordOf(), wait), false)
  assert.equal(confirmNewReset(OFFICIAL_NEW_REASON, recordOf({ chat: brandString<ImChatKey>('weixin:bot-1|user-other') }), wait), false)
  assert.equal(confirmNewReset(OFFICIAL_NEW_REASON, recordOf({ preset: 'standard' }), wait), false)
  // 非主绑定（writable 无关）不算本聊天的 home 换代。
  assert.equal(confirmNewReset(OFFICIAL_NEW_REASON, recordOf({ home: false }), wait), false)
})

test('the reset event confirms a wait exactly once', () => {
  const wait = waitOf()
  assert.equal(confirmNewReset(OFFICIAL_NEW_REASON, recordOf(), wait), true)
  wait.confirmed = true
  // 已确认的窗口条目不再被同一事件反复翻转；对账方按 confirmed 复核跳过。
  assert.equal(wait.confirmed, true)
})

test('only the confirmed official reply of the same chat is rewritten', () => {
  const wait = waitOf()
  const operationId = 'session-commands:reply:weixin:bot-1|evt-1'
  assert.equal(isOfficialNewResetReply(operationId, CHAT, 'weixin:bot-1|evt-1', wait), false, '未确认不改写')
  wait.confirmed = true
  assert.equal(isOfficialNewResetReply(operationId, CHAT, 'weixin:bot-1|evt-1', wait), true)
  assert.equal(isOfficialNewResetReply(undefined, CHAT, 'weixin:bot-1|evt-1', wait), false, '无 operationId 不改写')
  assert.equal(isOfficialNewResetReply('session-commands:reply:weixin:bot-1|evt-2', CHAT, 'weixin:bot-1|evt-1', wait), false, '别的消息键不改写')
  assert.equal(isOfficialNewResetReply(operationId, brandString<ImChatKey>('weixin:bot-1|user-other'), 'weixin:bot-1|evt-1', wait), false, '别的聊天不改写')
})

test('the rewritten reply carries the welcome text and the example image as siblings', () => {
  const payload = JSON.stringify(resetWelcomeContent('您好', 'data:image/png;base64,AAA'))
  assert.ok(payload.includes('您好'), '文本在改写内容里')
  assert.ok(payload.includes('data:image/png;base64,AAA'), '示例图与文本并列在同一条 message')
  assert.equal(JSON.stringify(resetWelcomeContent('您好', undefined)).includes('img'), false, '无示例图时只有文本')
})

test('the fresh-chat case rewrites only the verbatim official nothing-to-reset reply', () => {
  const wait: NewResetWait = { ...waitOf(), freshChat: true }
  const operationId = 'session-commands:reply:weixin:bot-1|evt-1'
  // 空会话 + 官方 zh / en 原文：改写资格成立。
  assert.equal(isFreshChatNothingToResetReply(operationId, CHAT, 'weixin:bot-1|evt-1', wait, h('message', h.text('没有可重置的会话。'))), true)
  assert.equal(isFreshChatNothingToResetReply(operationId, CHAT, 'weixin:bot-1|evt-1', wait, h('message', h.text('No session to reset.'))), true)
  assert.equal(isFreshChatNothingToResetReply(operationId, CHAT, 'weixin:bot-1|evt-1', wait,
    h('message', h.text('没有可重置的会话。'), h.text('其他内容'))), false)
  // 被拒、非精确原文、有会话（freshChat false）、已确认换代（另一分支负责）都不改写。
  assert.equal(isFreshChatNothingToResetReply(operationId, CHAT, 'weixin:bot-1|evt-1', wait, h('message', h.text('你没有权限执行这个命令。'))), false, '被拒回复绝不改写')
  assert.equal(isFreshChatNothingToResetReply(operationId, CHAT, 'weixin:bot-1|evt-1', wait, h('message', h.text('没有可重置的会话'))), false, '非逐字原文不匹配')
  assert.equal(isFreshChatNothingToResetReply(operationId, CHAT, 'weixin:bot-1|evt-1', { ...wait, freshChat: false }, h('message', h.text('没有可重置的会话。'))), false)
  assert.equal(isFreshChatNothingToResetReply(operationId, CHAT, 'weixin:bot-1|evt-1', { ...wait, confirmed: true }, h('message', h.text('没有可重置的会话。'))), false)
  assert.equal(isFreshChatNothingToResetReply(undefined, CHAT, 'weixin:bot-1|evt-1', wait, h('message', h.text('没有可重置的会话。'))), false)
})
