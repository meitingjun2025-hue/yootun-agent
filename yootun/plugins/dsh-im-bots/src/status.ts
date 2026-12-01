/**
 * 机器人连接状态投影（设计规格 7.3 / §10）：core `Bot` 的 `status` / `error`
 * 投影为 `online | connecting | offline | displaced | fatal` 五态。被另一部署
 * 踢下线（displaced）按结构化标记识别——`bot.error` 是携带
 * `IM_DISPLACED_ERROR_CODE` 的 `PlatformError`（当前只有企微适配器会产生该
 * 标记；飞书是多客户端分流事件，没有被踢下线的概念）；鉴权失败（fatal）按
 * core `PlatformError` 的 fatal 分类。平台细节不上浮：本模块只认 core 协议面。
 * @module
 */
import { PlatformError, Status } from '@deepseek-ai/cordis-plugin-im-core'
import type { Bot } from '@deepseek-ai/cordis-plugin-im-core'
import { isDisplacedError } from '@yootun/dsh-im-kit'
import type { ImBotState } from '@yootun/dsh-im-kit'

/** One projected connection state with its readable reason. */
export interface BotStateProjection {
  /** The five-state vocabulary the status route publishes. */
  state: ImBotState
  /** Readable failure reason; present when the bot carries an error. */
  reason?: string
}

/**
 * The readable message of one unknown error value.
 * @param error - the value a bot left on `bot.error`.
 * @returns the message text.
 */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Project one mounted bot onto the status vocabulary. `ONLINE` reads online,
 * `CONNECT` / `RECONNECT` read connecting; an offline bot with no error reads
 * offline, an error carrying the displaced marker reads displaced, and a
 * core-fatal `PlatformError` (refused credentials, and every other
 * stop-the-bot fault) reads fatal.
 * @param bot - the mounted adapter bot.
 * @returns the state and its reason.
 */
export function projectBotState(bot: Pick<Bot, 'status' | 'error'>): BotStateProjection {
  if (bot.status === Status.ONLINE) return { state: 'online' }
  if (bot.status === Status.CONNECT || bot.status === Status.RECONNECT) return { state: 'connecting' }
  if (bot.error === undefined || bot.error === null) return { state: 'offline' }
  const reason = messageOf(bot.error)
  if (isDisplacedError(bot.error)) return { state: 'displaced', reason }
  if (PlatformError.is(bot.error) && bot.error.kind === 'fatal') return { state: 'fatal', reason }
  return { state: 'offline', reason }
}
