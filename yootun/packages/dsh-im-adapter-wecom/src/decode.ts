/**
 * 入站解码（设计规格 5.5）：回调帧 → `Session[]`。消息回调按 `msgtype` 产出
 * 元素词汇（text / voice / mixed / image / file / video，未知类型占位文本）；
 * 平台只在用户于群聊 @ 机器人时才推送群回调，群聊所有消息类型置
 * `mentions.self`（core 以 `chat.type === 'direct' || mentions.self` 得出
 * addressed），群聊 text 与 mixed 首个 text item 剥离前导 `@`，剥后正文空白
 * 占位 `[空消息]`，content 永不为空；`quote` 成为 `message.quote`；
 * `compat_info` 来源默认拒绝并告警。事件回调中 `template_card_event` 产出
 * `interaction/button` 会话（`button.id` = `event_key`，`referrer.kind` 为
 * `card`，5 秒内可 `editPayload` 更新卡片）、`feedback_event` 在开启时产出
 * reaction 会话、`enter_chat` 在配置欢迎语时直接回 `aibot_respond_welcome_msg`
 * （不入 intake）。`msgid` / `from.userid` 缺失的帧丢弃并告警——平台按
 * `msgid` 排重，宿主按键幂等，静默丢弃一条无名帧比抛入事件循环更安全。
 * @module @yootun/cordis-plugin-im-adapter-wecom/decode
 */
import { h, type Element } from '@deepseek-ai/satori-element'
import {
  type ButtonEvent, type ChatRef, type InboundMessage, type Session, type UserRef,
} from '@deepseek-ai/cordis-plugin-im-core'
import type { WecomBot } from './bot.ts'
import type { WecomCallbackFrame } from './api.ts'
import type { WecomReferrer } from './send.ts'
import { mediaUrlOf, type WecomMediaAsset } from './prepare.ts'

/** A decoded JSON object of a wire body. */
type Dict = Record<string, unknown>

/** 群聊只 @ 了机器人（剥 @ 后正文空白）时的正文占位。 */
const EMPTY_MESSAGE_TEXT = '[空消息]'

/** The identity fields a callback frame carries (`chatid` only on a group chat). */
interface FrameIdentity {
  chatType: 'single' | 'group'
  chatId: string
  userid: string
}

/**
 * Decode one callback frame into the sessions to publish.
 * @param bot - receiving bot.
 * @param frame - the parsed callback frame.
 * @param now - decode time (ms epoch); injectable for tests.
 * @returns the sessions of this frame, possibly empty. `ws.ts` awaits `bot.receive` for each.
 */
export async function decodeEvent(bot: WecomBot, frame: WecomCallbackFrame, now = Date.now()): Promise<Session[]> {
  const body = dictOf(frame.body)
  if (frame.cmd === 'aibot_msg_callback') return decodeMessage(bot, frame, body, now)
  if (frame.cmd === 'aibot_event_callback') return await decodeEventCallback(bot, frame, body, now)
  bot.ctx.logger.warn('wecom dropped a callback of an unknown command "%s"', frame.cmd)
  return []
}

// ---------------------------------------------------------------------------------------------------------------
// Message callbacks

function decodeMessage(bot: WecomBot, frame: WecomCallbackFrame, body: Dict, now: number): Session[] {
  const msgid = nonEmpty(body.msgid)
  const userid = nonEmpty(dictOf(body.from).userid)
  if (!msgid || !userid) {
    bot.ctx.logger.warn('wecom dropped a message callback without %s: %j', msgid ? 'from.userid' : 'msgid', body)
    return []
  }
  if (dictOf(body.compat_info).source !== undefined && !bot.config.admit.compatSources) {
    bot.ctx.logger.warn('wecom refused a %s-sourced message (admit.compatSources is off): msgid %s',
      String(dictOf(body.compat_info).source), msgid)
    return []
  }
  const identity = identityOf(body, userid)
  if (!identity) {
    bot.ctx.logger.warn('wecom dropped a group message callback without chatid: msgid %s', msgid)
    return []
  }
  const chat = chatOf(identity)
  const referrer: WecomReferrer = {
    v: 1,
    kind: 'message',
    reqId: frame.headers.req_id,
    chatType: identity.chatType,
    chatId: identity.chatId,
    userid,
    msgid,
    at: now,
  }
  const time = epochTime(body.create_time, now)
  const media: WecomMediaAsset[] = []
  const content = contentOf(bot, body, msgid, media, identity.chatType === 'group', now)
  if (!media.length) {
    // 媒体按 msgid 登记；纯文本消息清掉可能残留的旧登记。
    bot.media.forget(msgid)
  } else {
    bot.media.register(msgid, media)
  }
  // 平台只在用户于群聊 @ 机器人时才推送群回调（不限 msgtype），群聊一律视为
  // addressed；单聊消息不需要 @，恒为 false。
  const mentions = { self: identity.chatType === 'group', all: false, users: [] as UserRef[] }
  const quote = readQuote(body.quote)
  const message: InboundMessage = {
    id: msgid,
    chat,
    sender: { id: userid },
    content,
    mentions,
    time,
    referrer,
    raw: body,
  }
  if (quote) message.quote = quote
  return [bot.session({ type: 'message', id: msgid, timestamp: time, message })]
}

/**
 * The element content of one message body: `text`（群聊剥离前导 @，剥后空白占位
 * `[空消息]`）、`voice`（转写加 `[语音]` 前缀）、`mixed`（顺序拼接文本与图片，
 * 群聊首个 text item 同样剥 @，剥后空白且无其余内容时整条占位）、`image` /
 * `file` / `video`（占位元素 + 媒体登记）；未知类型或缺内容字段时给占位文本。
 */
function contentOf(bot: WecomBot, body: Dict, msgid: string, media: WecomMediaAsset[], group: boolean, now: number): Element<'message'> {
  const register = (item: Dict, name?: string): string | undefined => {
    const url = nonEmpty(item.url)
    const aeskey = nonEmpty(item.aeskey)
    if (!url || !aeskey) return undefined
    media.push({ url, aeskey, ...(name !== undefined && name !== '' ? { name } : {}), expiresAt: now + 5 * 60 * 1000 })
    return url
  }
  let elements: Element[] = []
  switch (body.msgtype) {
    case 'text': {
      const raw = stringOf(dictOf(body.text).content)
      if (raw !== undefined) {
        const text = stripGroupAt(raw, group) ?? raw
        // 群聊只 @ 了机器人：剥 @ 后正文空白，占位保证 content 永不为空。
        elements = [h.text(group && text.trim() === '' ? EMPTY_MESSAGE_TEXT : text)]
      }
      break
    }
    case 'voice': {
      const transcript = stringOf(dictOf(body.voice).content)
      if (transcript !== undefined) elements = [h.text(`[语音] ${transcript}`)]
      break
    }
    case 'mixed': {
      const items = arrayOf(dictOf(body.mixed).msg_item)
      const parts: Element[] = []
      // 群聊首个 text item 承载 @ 机器人；剥后空白则丢弃该 item，其余 item 继续拼接。
      let mentionSlot = group
      let droppedBlank = false
      for (const item of items) {
        const dict = dictOf(item)
        if (dict.msgtype === 'text') {
          const raw = stringOf(dictOf(dict.text).content)
          if (raw !== undefined) {
            let text = raw
            if (mentionSlot) {
              mentionSlot = false
              text = stripGroupAt(raw, true) ?? raw
              if (text.trim() === '') {
                droppedBlank = true
                continue
              }
            }
            parts.push(h.text(text))
          }
          continue
        }
        if (dict.msgtype === 'image') {
          const url = register(dictOf(dict.image))
          if (url) parts.push(h('img', { src: mediaUrlOf(bot, msgid, media.length - 1) }))
        }
      }
      // 剥 @ 后无任何剩余内容：整条占位，保证 content 永不为空。
      elements = droppedBlank && !parts.length ? [h.text(EMPTY_MESSAGE_TEXT)] : parts
      break
    }
    case 'image': {
      if (register(dictOf(body.image))) elements = [h('img', { src: mediaUrlOf(bot, msgid, media.length - 1) })]
      break
    }
    case 'file': {
      const file = dictOf(body.file)
      const filename = stringOf(file.filename) ?? stringOf(file.file_name)
      if (register(file, filename)) {
        elements = [h('file', { src: mediaUrlOf(bot, msgid, media.length - 1), ...filename ? { name: filename } : {} })]
      }
      break
    }
    case 'video': {
      if (register(dictOf(body.video))) elements = [h('video', { src: mediaUrlOf(bot, msgid, media.length - 1) })]
      break
    }
    default:
      break
  }
  if (!elements.length) {
    elements = [h.text(`[不支持的消息类型 ${stringOf(body.msgtype) ?? 'unknown'}]`)]
  }
  return h('message', ...elements)
}

/**
 * Strip a leading `@<名>` of a group text（用户 @ 机器人时平台附带的名牌）。
 * @param text - the raw text.
 * @param group - whether the message rides a group chat; a single chat keeps its text verbatim.
 * @returns the text without its leading mention, or `undefined` when there is none to strip.
 */
function stripGroupAt(text: string, group: boolean): string | undefined {
  if (!group) return undefined
  return /^\s*@\S+(?:\s+|$)/u.test(text) ? text.replace(/^\s*@\S+(?:\s+|$)/u, '') : undefined
}

/**
 * The quoted message of a body: its id and a plain-text preview (an unsupported
 * quote kind keeps a kind label; the preview is never parsed as markup).
 */
function readQuote(quote: unknown): InboundMessage['quote'] | undefined {
  if (typeof quote !== 'object' || quote === null) return undefined
  const dict = dictOf(quote)
  const preview = quotePreviewOf(dict)
  return { id: stringOf(dict.msgid) ?? '', ...(preview ? { content: h('message', h.text(preview)) } : {}) }
}

/** The plain-text preview of a quoted message body. */
function quotePreviewOf(dict: Dict): string {
  switch (dict.msgtype) {
    case 'text': return stringOf(dictOf(dict.text).content) ?? ''
    case 'voice': return `[语音] ${stringOf(dictOf(dict.voice).content) ?? ''}`.trim()
    case 'mixed': {
      const items = arrayOf(dictOf(dict.mixed).msg_item)
      return items.map(item => {
        const entry = dictOf(item)
        return entry.msgtype === 'text' ? stringOf(dictOf(entry.text).content) ?? '' : '[图片]'
      }).filter(Boolean).join(' ').trim()
    }
    case 'image': return '[图片]'
    case 'file': return `[文件] ${stringOf(dictOf(dict.file).filename) ?? ''}`.trim()
    case 'video': return '[视频]'
    default: return ''
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Event callbacks

async function decodeEventCallback(bot: WecomBot, frame: WecomCallbackFrame, body: Dict, now: number): Promise<Session[]> {
  const event = dictOf(body.event)
  switch (event.eventtype) {
    case 'template_card_event': return cardButtonSession(bot, frame, body, event, now)
    case 'feedback_event': return feedbackSession(bot, frame, event, now)
    case 'enter_chat': return await enterChatReply(bot, frame)
    case 'disconnected_event': return []
    default:
      bot.ctx.logger.warn('wecom ignored an unknown event "%s"', stringOf(event.eventtype) ?? '(none)')
      return []
  }
}

/**
 * One `template_card_event`: an `interaction/button` session whose `button.id`
 * is the `event_key` the platform returns, `data` names the `task_id` and the
 * selected items, and `message.id` is the clicked card's `task_id`. The
 * referrer is a card one: `send.ts` uses it for `aibot_respond_update_msg`
 * within the 5-second window. The session is never auto-answered; a listener
 * decides whether to update the card.
 */
function cardButtonSession(bot: WecomBot, frame: WecomCallbackFrame, body: Dict, event: Dict, now: number): Session[] {
  // 新示例把字段放在 body.event.template_card_event，旧示例平铺在 body.event。
  const card = dictOf(event.template_card_event ?? event)
  const eventKey = nonEmpty(card.event_key)
  const taskId = nonEmpty(card.task_id)
  const userid = nonEmpty(dictOf(body.from).userid)
  if (!eventKey || !taskId) {
    bot.ctx.logger.warn('wecom dropped a template_card_event without %s', eventKey ? 'task_id' : 'event_key')
    return []
  }
  if (!userid) {
    bot.ctx.logger.warn('wecom dropped a template_card_event without from.userid')
    return []
  }
  const identity = identityOf(body, userid)
  if (!identity) {
    bot.ctx.logger.warn('wecom dropped a template_card_event without chat identity')
    return []
  }
  const chat = chatOf(identity)
  const user: UserRef = { id: userid }
  const selectedItems = selectedItemsOf(card.selected_items)
  const referrer: WecomReferrer = {
    v: 1,
    kind: 'card',
    reqId: frame.headers.req_id,
    chatType: identity.chatType,
    chatId: identity.chatId,
    userid,
    msgid: taskId,
    at: now,
    taskId,
  }
  const button: ButtonEvent & { user: UserRef; chat: ChatRef } = {
    bot,
    id: eventKey,
    data: JSON.stringify({ taskId, selectedItems }),
    referrer,
    time: now,
    user,
    chat,
    message: { id: taskId, chat },
  }
  return [bot.session({ type: 'interaction/button', id: taskId, timestamp: now, button, referrer })]
}

/** The selected items of a card click, normalized to `question_key` + option ids. */
function selectedItemsOf(value: unknown): { questionKey: string; optionIds: string[] }[] {
  const dict = dictOf(value)
  const items = arrayOf(dict.selected_item ?? (Array.isArray(value) ? value : undefined))
  return items.map(item => {
    const entry = dictOf(item)
    const ids = dictOf(entry.option_ids)
    return {
      questionKey: stringOf(entry.question_key) ?? '',
      optionIds: (arrayOf(ids.option_id ?? (Array.isArray(entry.option_ids) ? entry.option_ids : undefined)))
        .map(id => stringOf(id) ?? '')
        .filter(Boolean),
    }
  })
}

/**
 * One `feedback_event`, decoded into a reaction session when
 * `admit.feedback` is on; the platform does not document the event shape
 * beyond `eventtype`, so the decoder reads the message id, the feedback kind
 * and the user from whatever fields the frame carries and ignores the rest.
 */
function feedbackSession(bot: WecomBot, frame: WecomCallbackFrame, event: Dict, now: number): Session[] {
  if (!bot.config.admit.feedback) return []
  const body = dictOf(frame.body)
  const feedback = dictOf(event.feedback_event ?? event)
  const msgid = nonEmpty(feedback.msgid)
  if (!msgid) {
    bot.ctx.logger.warn('wecom ignored a feedback_event without msgid')
    return []
  }
  const emoji = stringOf(feedback.type) ?? stringOf(dictOf(dictOf(feedback.feedback)).type) ?? 'feedback'
  const userid = nonEmpty(dictOf(body.from).userid)
  return [bot.session({
    type: 'reaction-added',
    id: msgid,
    timestamp: now,
    reaction: { message: { id: msgid }, emoji, ...userid ? { user: { id: userid } } : {} },
  })]
}

/**
 * One `enter_chat`: with `admit.welcome` configured the welcome text goes out
 * directly as `aibot_respond_welcome_msg` (echoing the event's `req_id`,
 * within the platform's 5-second window) and no session is published — the
 * event never enters the intake. A failed welcome is logged, never thrown:
 * the greeting must not fail the frame's admission.
 */
async function enterChatReply(bot: WecomBot, frame: WecomCallbackFrame): Promise<Session[]> {
  const welcome = bot.config.admit.welcome
  if (welcome === undefined || welcome === '') return []
  try {
    await bot.api.request('aibot_respond_welcome_msg', {
      msgtype: 'text',
      text: { content: welcome },
    }, bot.config.reply.timeoutMs, frame.headers.req_id)
  } catch (error: unknown) {
    bot.ctx.logger.warn('wecom could not send the enter_chat welcome: %s', error)
  }
  return []
}

// ---------------------------------------------------------------------------------------------------------------
// Frame helpers

function dictOf(value: unknown): Dict {
  return typeof value === 'object' && value !== null ? value as Dict : {}
}

function arrayOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function stringOf(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function nonEmpty(value: unknown): string | undefined {
  const text = stringOf(value)
  return text !== undefined && text.trim() ? text : undefined
}

/** The chat identity of a callback body: group chats need a `chatid`, single chats ride the sender. */
function identityOf(body: Dict, userid: string): FrameIdentity | undefined {
  if (body.chattype === 'group') {
    const chatid = nonEmpty(body.chatid)
    return chatid ? { chatType: 'group', chatId: chatid, userid } : undefined
  }
  return { chatType: 'single', chatId: userid, userid }
}

/** The chat ref the adapter publishes (`group:<chatid>` / `user:<userid>`, design spec §3). */
function chatOf(identity: FrameIdentity): ChatRef {
  return identity.chatType === 'group'
    ? { id: `group:${identity.chatId}`, type: 'group' }
    : { id: `user:${identity.chatId}`, type: 'direct' }
}

/** The message time: `create_time` (seconds or ms, number or numeric string) or the decode time. */
function epochTime(value: unknown, fallback: number): number {
  const raw = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN
  if (!Number.isFinite(raw) || raw <= 0) return fallback
  return raw < 1e12 ? raw * 1000 : raw
}
