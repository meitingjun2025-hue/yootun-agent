/**
 * `/new` 重置欢迎：绑定人微信私聊对配有欢迎语条目的视频预设机器人（当前部署
 * 即微信视频机器人）发 `/new` 时，鉴权、会话重置与持久回执仍由官方
 * `im-session-commands` 负责；本插件只包裹 `next()` 观察官方结果，在官方确认
 * 本次实际换代（`im/session/reset` 的 reason 为 `session-commands:/new`）时，把
 * 官方「已重置 N 个会话」回复（operationId `session-commands:reply:<消息键>`）
 * 经 `im/publish` 改写为一条图文消息——微信适配器把一条 message 内并列的
 * 文本与图片拆成两条平台发送，复用官方同一个回执，不二次补图。不复制鉴权、
 * 不绕过命令、不建第二套回执；`/clear`、非绑定人、非私聊、非微信平台、无欢
 * 迎语条目的机器人和未换代（如「没有可重置的会话」）的回复保持官方原样。
 * @module
 */
import { h, type Element } from '@deepseek-ai/cordis-plugin-im-core'
import type { ImSessionRecord } from '@deepseek-ai/dsh-im'
import { RESET_WELCOME_PLATFORMS } from '@yootun/dsh-im-kit'

/** 官方 `im-session-commands` 处理 `/new` 时传给会话重置的 reason（`BY:/name`）。 */
export const OFFICIAL_NEW_REASON = 'session-commands:/new'

/** 官方命令回复的 operationId 前缀；`session-commands:reply:<消息键>`。 */
export const OFFICIAL_REPLY_OPERATION_PREFIX = 'session-commands:reply:'

/**
 * 官方 session-commands 「没有可重置的会话」回复的 zh / en 原文（locale 表的
 * `nothingToReset`，逐字比对）。空会话特例只认这两句；官方改文案时精确比对
 * 失效，特例退化为官方原文照发（安全方向）。
 */
const OFFICIAL_NOTHING_TO_RESET: ReadonlySet<string> = new Set(['没有可重置的会话。', 'No session to reset.'])

/**
 * One `/new` command inside its wrap window: the chat and preset a confirming
 * reset must match, the welcome content the reply is rewritten to, whether the
 * chat had no session at all (the fresh-chat special case), and the
 * confirmation flag the reset event flips. The entry lives exactly as long as
 * the wrapped `next()` call; the im send layer dedupes replays by operation id,
 * so nothing survives the window.
 */
export interface NewResetWait {
  /** The chat the command arrived in (the home-binding match). */
  readonly chatKey: string
  /** Only a reset of a session with this composition preset confirms the wait. */
  readonly preset: string
  /** The welcome text the reply is rewritten to. */
  readonly text: string
  /** The sendable example-image address; absent rewrites to text only. */
  readonly imageSrc: string | undefined
  /** The chat carried no home session at all when the command arrived. */
  readonly freshChat: boolean
  /** Set by the confirming `im/session/reset`; an unconfirmed wait only rewrites via the fresh-chat case. */
  confirmed: boolean
  /** Set when the official reply was actually rewritten; the caller clears a pending binding welcome on it. */
  rewritten: boolean
}

/**
 * Whether one admitted message enters the reset-welcome path: a `/new` command,
 * addressed, from the binding owner of a bot on a reset-welcome platform (the
 * `RESET_WELCOME_PLATFORMS` table in `@yootun/dsh-im-kit`) whose preset has a
 * welcome entry, in a direct chat. The admission decision itself stays with the
 * official session-commands.
 * @param commandName - the parsed command name, or undefined.
 * @param addressed - whether the message addresses the bot.
 * @param chatType - the chat kind of the message.
 * @param platform - the catalog platform id of the bot's registry record.
 * @param senderId - the platform user id of the sender.
 * @param selfId - the bot's own platform id (its own echoes never qualify).
 * @param ownerId - the binding owner's platform user id, or undefined.
 * @returns true when the message may enter the path.
 */
export function isNewResetWelcomeCandidate(
  commandName: string | undefined,
  addressed: boolean,
  chatType: string,
  platform: string,
  senderId: string,
  selfId: string,
  ownerId: string | undefined,
): boolean {
  if (commandName !== 'new' || !addressed) return false
  if (!RESET_WELCOME_PLATFORMS.has(platform) || chatType !== 'direct') return false
  if (senderId === selfId || ownerId === undefined || senderId !== ownerId) return false
  return true
}

/**
 * Match one session reset against a `/new` wait: the official reason names
 * `/new`, the replaced record still holds the chat as its home binding, and its
 * composition preset is the one the wait was opened for.
 * @param reason - the reason the im host emitted with the reset.
 * @param record - the replaced session record.
 * @param wait - the wait of the message being processed.
 * @returns true when this reset confirms the wait.
 */
export function confirmNewReset(reason: string, record: ImSessionRecord, wait: NewResetWait): boolean {
  if (reason !== OFFICIAL_NEW_REASON) return false
  if (record.chat !== wait.chatKey) return false
  return record.composition.agentPreset === wait.preset
}

/**
 * The reply one confirmed `/new` is rewritten to: the welcome text and the
 * example image as siblings of one message fragment. The bot's platform adapter
 * splits the fragment into a text send followed by an image send under the
 * official operation's single receipt.
 * @param text - the welcome text.
 * @param imageSrc - the sendable image address, or undefined for text only.
 * @returns the replacement fragment.
 */
export function resetWelcomeContent(text: string, imageSrc: string | undefined): Element<'message'> {
  return imageSrc === undefined
    ? h('message', h.text(text))
    : h('message', h.text(text), h('img', { src: imageSrc }))
}

/**
 * Whether one outgoing publication is the official reply of a confirmed `/new`
 * and should be rewritten: the wait is confirmed, the operation id matches this
 * message key exactly and the publication targets the same chat.
 * @param operationId - the caller's operation id of the publication.
 * @param chatKey - the chat the publication targets.
 * @param messageKey - the message key of the wrapped `/new`.
 * @param wait - the wait of that message key.
 * @returns true when the publication is the official reply to rewrite.
 */
export function isOfficialNewResetReply(
  operationId: string | undefined,
  chatKey: string,
  messageKey: string,
  wait: NewResetWait,
): boolean {
  if (!wait.confirmed) return false
  if (operationId !== `${OFFICIAL_REPLY_OPERATION_PREFIX}${messageKey}`) return false
  return chatKey === wait.chatKey
}

/**
 * Whether one outgoing publication is the official nothing-to-reset reply the
 * fresh-chat special case may rewrite: the operation id names this message
 * key, the publication targets the same chat, the chat had no session at all,
 * and the content is verbatim one of the official `nothingToReset` strings. A
 * denied reply (a different string on the same operation id) never matches, so
 * a refused command is never rewritten.
 * @param operationId - the caller's operation id of the publication.
 * @param chatKey - the chat the publication targets.
 * @param messageKey - the message key of the wrapped `/new`.
 * @param wait - the wait of that message key.
 * @param content - the outgoing content to compare verbatim.
 * @returns true when the publication is the official nothing-to-reset reply.
 */
export function isFreshChatNothingToResetReply(
  operationId: string | undefined,
  chatKey: string,
  messageKey: string,
  wait: NewResetWait,
  content: Element<'message'>,
): boolean {
  if (wait.confirmed || !wait.freshChat) return false
  if (operationId !== `${OFFICIAL_REPLY_OPERATION_PREFIX}${messageKey}`) return false
  if (chatKey !== wait.chatKey) return false
  const [first] = content.children
  if (content.children.length !== 1 || first === undefined) return false
  const node = first.type === 'p' && first.children.length === 1 ? first.children[0] : first
  return node?.type === 'text' && OFFICIAL_NOTHING_TO_RESET.has(node.attrs.content)
}
