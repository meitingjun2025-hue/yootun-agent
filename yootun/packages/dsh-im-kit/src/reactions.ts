/**
 * 工作表情回应：平台 id → 工作表情 key 的目录，与 `ImMessageKey` 的逆解析。
 * 平台身份约定住本库（同 `wecomKeyScheme`）：业务插件只按 `bot.platform` 查表，
 * 表情 key 与平台名的对应关系不进任何业务插件的源码。适配器能力探测（
 * `createReaction` / `deleteReaction`）由消费插件自行做——本模块只回答「该平台
 * 用哪些表情」。
 * @module @yootun/dsh-im-kit/src/reactions
 */
import type { ImMessageKey } from '@deepseek-ai/dsh-im'

/** One platform's working-reaction emoji keys, named after the turn states they mark. */
export interface WorkingReactionSet {
  /** Added when a hosted turn starts (the message is being processed). */
  running: string
  /** Added when the turn settles as done. */
  done: string
  /** Added when the turn settles as error. */
  error: string
}

/**
 * Working-reaction emoji keys per platform id. A platform absent from the table
 * has no working-reaction vocabulary: consumers treat it like a platform without
 * the reaction capability and do nothing. Keys follow the platform catalog's
 * emoji identity (lark: the Feishu emoji directory keys).
 */
export const WORKING_REACTIONS: Readonly<Record<string, WorkingReactionSet>> = {
  // The Lark adapter reports `platform` as its configured API host (`feishu` by default, `lark` for the
  // international host) while its bot id stays `lark:<appId>`: one product behind two hosts, one emoji catalogue.
  feishu: { running: 'THINKING', done: 'DONE', error: 'ERROR' },
  lark: { running: 'THINKING', done: 'DONE', error: 'ERROR' },
}

/**
 * The working-reaction emoji keys of one platform.
 * @param platform - platform id (`bot.platform`).
 * @returns the emoji keys, or `undefined` when the platform has none.
 */
export function reactionsOf(platform: string): WorkingReactionSet | undefined {
  return WORKING_REACTIONS[platform]
}

/**
 * The platform message id inside one message key — the inverse of `ImMessageKey(bot, message)`.
 * The bot id never contains `|`, so the first `|` separates the two segments; a key without
 * `|` is returned as-is (the same rule the host's key splitter applies).
 * @param key - a key built by `ImMessageKey`.
 * @returns the platform message id the adapter understands.
 */
export function messageIdOf(key: ImMessageKey): string {
  const at = key.indexOf('|')
  return at < 0 ? key : key.slice(at + 1)
}
