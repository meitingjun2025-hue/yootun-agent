/**
 * 机器人连接状态投影（设计规格 7.3 / §10）：core `Bot` 的 `status` / `error`
 * 投影为 `online | connecting | offline | displaced | fatal` 五态。被另一部署
 * 踢下线（displaced）由适配器留在 `bot.error` 里的接管措辞识别——该措辞是两个
 * 适配器的稳定标记；鉴权失败（fatal）按 core `PlatformError` 的 fatal 分类。
 * 平台细节不上浮：本模块只认 core 协议面。
 * @module
 */
import { PlatformError, Status } from '@deepseek-ai/cordis-plugin-im-core'
import type { Bot } from '@deepseek-ai/cordis-plugin-im-core'
import type { ImBotState } from '@yootun/dsh-im-kit'

/** The stable take-over wording an adapter leaves on `bot.error` after a displaced kick. */
const DISPLACED_MARKER = 'taken over by another deployment'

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
 * offline, an error naming a take-over reads displaced, and a core-fatal
 * `PlatformError` (refused credentials, and every other stop-the-bot fault)
 * reads fatal.
 * @param bot - the mounted adapter bot.
 * @returns the state and its reason.
 */
export function projectBotState(bot: Pick<Bot, 'status' | 'error'>): BotStateProjection {
  if (bot.status === Status.ONLINE) return { state: 'online' }
  if (bot.status === Status.CONNECT || bot.status === Status.RECONNECT) return { state: 'connecting' }
  if (bot.error === undefined || bot.error === null) return { state: 'offline' }
  const reason = messageOf(bot.error)
  if (reason.includes(DISPLACED_MARKER)) return { state: 'displaced', reason }
  if (PlatformError.is(bot.error) && bot.error.kind === 'fatal') return { state: 'fatal', reason }
  return { state: 'offline', reason }
}
