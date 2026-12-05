/**
 * 入站解码（设计规格 5.6）：一条 iLink 消息 → 0 或 1 个 `Session`。聊天只有
 * 私聊一种（`user:<ilink_user_id>`）；`referrer` 是适配器私有 JSON，带版本号
 * `{ v: 1, kind: 'message', … }`。本文件是工单 M0 的最小集（文本项）；语音转
 * 写、媒体项、引用与占位规则随工单 M1 / M2 落地。
 * @module @yootun/cordis-plugin-im-adapter-weixin/decode
 */
import { h, type Element } from '@deepseek-ai/satori-element'
import type { InboundMessage, Session } from '@deepseek-ai/cordis-plugin-im-core'
import type { WeixinBot } from './bot.ts'

/** A decoded JSON object of one wire message. */
type Dict = Record<string, unknown>

/** The adapter-private referrer an inbound session carries (outbound only trusts `v === 1`). */
export interface WeixinReferrer {
  /** Referrer vocabulary version. */
  v: 1
  /** Referrer kind: an inbound message the reply answers. */
  kind: 'message'
  /** Platform message id this session was decoded from. */
  messageId: string
  /** Sender's `ilink_user_id`. */
  userId: string
  /** The reply-context credential the platform gave with the message. */
  contextToken?: string
}

function dictOf(value: unknown): Dict {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Dict : {}
}

function arrayOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

/** The element content of one message: the `type: 1` text items, blank ones skipped (工单 M0 最小集）. */
function contentOf(message: Dict): Element[] | undefined {
  const elements: Element[] = []
  for (const entry of arrayOf(message.item_list)) {
    const item = dictOf(entry)
    if (item.type !== 1) continue
    const text = dictOf(item.text_item).text
    if (typeof text !== 'string' || text.trim() === '') continue
    elements.push(h.text(text))
  }
  return elements.length > 0 ? elements : undefined
}

/** The message time: `create_time_ms` (number or numeric string) or the decode time. */
function timeOf(message: Dict, fallback: number): number {
  const raw = message.create_time_ms
  const value = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : Number.NaN
  return Number.isFinite(value) && value > 0 ? value : fallback
}

/**
 * Decode one iLink message into the session to publish（工单 M0 最小集：文本
 * 消息）。`message_id` 缺失回落 `client_id`，两者皆缺丢弃并告警；`from_user_id`
 * 缺失丢弃并告警；没有任何文本项的消息不产出会话（占位规则随工单 M1 落地）。
 * @param bot - receiving bot.
 * @param message - one entry of a `getupdates` batch.
 * @param now - decode time (ms epoch); injectable for tests.
 * @returns the session of this message, or an empty array when it is dropped.
 */
export async function decodeEvent(bot: WeixinBot, message: Dict, now = Date.now()): Promise<Session[]> {
  const messageId = nonEmpty(message.message_id) ?? nonEmpty(message.client_id)
  if (messageId === undefined) {
    bot.ctx.logger.warn('weixin dropped a message without message_id and client_id')
    return []
  }
  const userId = nonEmpty(message.from_user_id)
  if (userId === undefined) {
    bot.ctx.logger.warn('weixin dropped the message %s without from_user_id', messageId)
    return []
  }
  const elements = contentOf(message)
  if (elements === undefined) {
    bot.ctx.logger.warn('weixin dropped the message %s without a text item', messageId)
    return []
  }
  const contextToken = nonEmpty(message.context_token)
  const time = timeOf(message, now)
  const referrer: WeixinReferrer = {
    v: 1,
    kind: 'message',
    messageId,
    userId,
    ...(contextToken !== undefined ? { contextToken } : {}),
  }
  const chat = { id: `user:${userId}`, type: 'direct' as const }
  const content = h('message', ...elements)
  const inbound: InboundMessage = {
    id: messageId,
    chat,
    sender: { id: userId },
    content,
    // 单聊消息不需要 @，恒 false；core 以 chat.type === 'direct' 得出 addressed。
    mentions: { self: false, all: false, users: [] },
    time,
    referrer,
    raw: message,
  }
  return [bot.session({ type: 'message', id: messageId, timestamp: time, message: inbound })]
}
