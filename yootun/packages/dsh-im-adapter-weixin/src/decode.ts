/**
 * 入站解码（设计规格 5.6）：一条 iLink 消息 → 0 或 1 个 `Session`。聊天只有
 * 私聊一种（`user:<ilink_user_id>`）；`referrer` 是适配器私有 JSON，带版本号
 * `{ v: 1, kind: 'message', … }`。文本与语音转写项进正文；图片 / 文件 / 视频
 * 项解析密钥（三种编码）与下载地址后登记到 bot 的媒体登记表（TTL
 * `media.inboundTtlMs`）并以 `satori:` 内部 URL 进正文——密钥或地址解析失败
 * 时该项替换为 `[媒体解密失败]` 占位并告警，不中断整条消息；带 `ref_msg` 的
 * 项产出 `message.quote`（预览取 `message_item.text_item.text`，没有则
 * `ref.title`）。没有任何可发送项的消息以 `<text>[空消息]</text>` 占位，
 * content 永不为空。时间戳回退：`create_time_ms` 缺失时从 16–20 位数字消息
 * id 的高位解码（`BigInt(id) >> 22n`，落在 `[2020-01-01, now + 24h]` 之外则
 * 弃用）。
 * @module @yootun/cordis-plugin-im-adapter-weixin/decode
 */
import { h, type Element } from '@deepseek-ai/satori-element'
import type { InboundMessage, Session, ResourceKind } from '@deepseek-ai/cordis-plugin-im-core'
import { resolveInboundMedia, type InboundMediaFailure } from './prepare.ts'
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

/** Bounds of the millisecond timestamp a message id may decode to (design spec §5.6). */
const ID_TIMESTAMP_MIN_MS = Date.UTC(2020, 0, 1)
const ID_TIMESTAMP_MAX_AHEAD_MS = 24 * 60 * 60 * 1000
/** The shift from an iLink 64-bit message id to its embedded millisecond timestamp. */
const ID_TIMESTAMP_SHIFT = 22n

function dictOf(value: unknown): Dict {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Dict : {}
}

function arrayOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

/**
 * The millisecond timestamp a 16–20 digit numeric message id embeds in its high
 * bits, or `undefined` outside the accepted window (dsh-im practice).
 * @param id - the platform message id.
 * @param now - decode time (ms epoch).
 * @returns the decoded timestamp, or `undefined`.
 */
function timestampFromId(id: string, now: number): number | undefined {
  if (!/^\d{16,20}$/u.test(id)) return undefined
  try {
    const ms = Number(BigInt(id) >> ID_TIMESTAMP_SHIFT)
    if (!Number.isSafeInteger(ms) || ms < ID_TIMESTAMP_MIN_MS || ms > now + ID_TIMESTAMP_MAX_AHEAD_MS) return undefined
    return ms
  } catch {
    return undefined
  }
}

/** The message time: `create_time_ms`, else the id-decoded timestamp, else the decode time. */
function timeOf(message: Dict, id: string, now: number): number {
  const raw = message.create_time_ms
  const value = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : Number.NaN
  if (Number.isFinite(value) && value > 0) return value
  return timestampFromId(id, now) ?? now
}

/** The quote frame of an item carrying `ref_msg` (design spec §5.6: preview from `text_item.text`, else `ref.title`). */
function quoteOf(message: Dict): { id: string; content: Element<'message'> } | undefined {
  for (const entry of arrayOf(message.item_list)) {
    const ref = dictOf(dictOf(entry).ref_msg)
    if (ref.message_item === undefined && ref.title === undefined) continue
    const item = dictOf(ref.message_item)
    const preview = nonEmpty(dictOf(item.text_item).text) ?? nonEmpty(ref.title) ?? ''
    const id = nonEmpty(item.msg_id) ?? ''
    return { id, content: h('message', h.text(preview)) }
  }
  return undefined
}

/** The section of one media item (`image_item` / `file_item` / `video_item`). */
function mediaItemOf(item: Dict): { section: Dict; kind: ResourceKind } | undefined {
  if (item.type === 2) {
    const section = dictOf(item.image_item)
    return typeof section.media === 'object' && section.media !== null ? { section, kind: 'image' } : undefined
  }
  if (item.type === 4) {
    const section = dictOf(item.file_item)
    return typeof section.media === 'object' && section.media !== null ? { section, kind: 'file' } : undefined
  }
  if (item.type === 5) {
    const section = dictOf(item.video_item)
    return typeof section.media === 'object' && section.media !== null ? { section, kind: 'video' } : undefined
  }
  return undefined
}

/**
 * One media item as an element plus its registration, or the placeholder when
 * the key or the download address failed to parse (design spec §5.6: the
 * item degrades on its own; the rest of the message is untouched).
 * @param bot - the receiving bot (its logger, media TTL and internal URLs).
 * @param item - the `item_list` entry.
 * @param msgid - the message id the registration is keyed by.
 * @param mediaIndex - the registration index this item occupies.
 * @param now - the decode time (ms epoch): the one clock the expiry and the
 *   registry's sweep share.
 * @returns the element of this item, or `undefined` when it contributes nothing.
 */
function mediaElement(bot: WeixinBot, item: Dict, msgid: string, mediaIndex: number, now: number): Element | undefined {
  const media = mediaItemOf(item)
  if (media === undefined) return h.text(`[不支持的消息类型 ${String(item.type)}]`)
  const name = media.kind === 'file' && typeof media.section.file_name === 'string' && media.section.file_name.trim() !== ''
    ? media.section.file_name
    : undefined
  const resolved = resolveInboundMedia(media.section, media.kind, name, now + bot.config.media.inboundTtlMs)
  if ('failure' in resolved) {
    const reason: Record<InboundMediaFailure, string> = { key: 'the media key did not parse', url: 'the media download address is untrusted' }
    bot.ctx.logger.warn('weixin dropped the media item %d of message %s: %s', mediaIndex, msgid, reason[resolved.failure])
    return h.text('[媒体解密失败]')
  }
  const asset = resolved.asset
  bot.media.register(msgid, mediaIndex, asset, now)
  const url = bot.mediaUrl(msgid, mediaIndex)
  if (media.kind === 'image') return h('img', { src: url })
  if (media.kind === 'video') return h('video', { src: url })
  return h('file', { src: url, ...(asset.name !== undefined ? { name: asset.name } : {}) })
}

/** One rendered content item, or `undefined` when the item contributes nothing. */
function itemElement(bot: WeixinBot, item: Dict, msgid: string, mediaIndex: number, now: number): Element | undefined {
  const type = item.type
  if (type === 1) {
    const text = dictOf(item.text_item).text
    if (typeof text !== 'string' || text.trim() === '') return undefined
    return h.text(text)
  }
  if (type === 3) {
    const text = dictOf(item.voice_item).text
    if (typeof text !== 'string' || text.trim() === '') return undefined
    return h.text(`[语音] ${text}`)
  }
  return mediaElement(bot, item, msgid, mediaIndex, now)
}

/**
 * The element content of one message; empty input renders the `[空消息]`
 * placeholder. `mediaIndex` numbers the media registrations in item order —
 * the internal route resolves it against the same order.
 */
function contentOf(bot: WeixinBot, message: Dict, msgid: string, now: number): Element[] {
  const elements: Element[] = []
  let mediaIndex = 0
  for (const entry of arrayOf(message.item_list)) {
    const element = itemElement(bot, dictOf(entry), msgid, mediaIndex, now)
    if (dictOf(entry).type === 2 || dictOf(entry).type === 4 || dictOf(entry).type === 5) mediaIndex += 1
    if (element !== undefined) elements.push(element)
  }
  if (elements.length === 0) elements.push(h.text('[空消息]'))
  return elements
}

/**
 * Decode one iLink message into the session to publish. `message_id` falls back
 * to `client_id`; a message with neither is dropped with a warning, as is one
 * without `from_user_id`. The chat is always the direct chat of the sender;
 * `mentions` is all-false (core derives `addressed` from `chat.type === 'direct'`).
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
  const contextToken = nonEmpty(message.context_token)
  const time = timeOf(message, messageId, now)
  const referrer: WeixinReferrer = {
    v: 1,
    kind: 'message',
    messageId,
    userId,
    ...(contextToken !== undefined ? { contextToken } : {}),
  }
  const quote = quoteOf(message)
  const chat = { id: `user:${userId}`, type: 'direct' as const }
  // 同一 msgid 重放时覆盖旧登记（bot.media.register 按 index 就位）。
  bot.media.forget(messageId)
  const content = h('message', ...contentOf(bot, message, messageId, now))
  const inbound: InboundMessage = {
    id: messageId,
    chat,
    sender: { id: userId },
    content,
    // 单聊消息不需要 @，恒 false；core 以 chat.type === 'direct' 得出 addressed。
    mentions: { self: false, all: false, users: [] },
    time,
    ...(quote !== undefined ? { quote } : {}),
    referrer,
    raw: message,
  }
  return [bot.session({ type: 'message', id: messageId, timestamp: time, message: inbound })]
}
