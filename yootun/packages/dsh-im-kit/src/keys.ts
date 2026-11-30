/**
 * 聊天键方案：bot id 与聊天 id 的构造与解析。迁移（`remapChatKeys`）需要反向
 * 解析才能判定一条既有绑定属于哪个方案，因此 `KeyScheme` 在设计规格第 6 节的
 * 构造器之外还声明两个可选解析器；`wecomKeyScheme` 按设计规格第 3 节实现
 * （`wecom:<botId>`、`group:<chatid>`、`user:<userid>`，与官方 adapter-qq 的
 * `group:`/`user:` 前缀同构）。
 * @module @yootun/dsh-im-kit/src/keys
 */

/**
 * One naming scheme for bot ids and platform chat ids inside `ImChatKey`.
 * The constructors build the segments a bot id / chat id is composed from; the
 * parsers recover them, answering `undefined` for a segment the scheme does not
 * claim. A scheme without parsers cannot drive {@link remapChatKeys}.
 */
export interface KeyScheme {
  /** Bot id of one platform bot identity, e.g. `wecom:<botId>`. */
  bot(remoteId: string): string
  /** Platform chat ids of the two chat kinds this repo admits (`ChatRef.type`). */
  chat: {
    /** Group chat id, e.g. `group:<chatid>`. */
    group(id: string): string
    /** Direct (single) chat id, e.g. `user:<userid>`. */
    direct(id: string): string
  }
  /** Remote id a bot id carries; `undefined` when the bot id does not follow this scheme. */
  parseBot?(bot: string): string | undefined
  /** Remote chat id with its kind; `undefined` when the chat id does not follow this scheme. */
  parseChat?(chat: string): { kind: 'group' | 'direct'; id: string } | undefined
}

/** Prefix all wecom bot ids carry. */
const WECOM_BOT_PREFIX = 'wecom:'
/** Prefix a wecom group chat id carries. */
const GROUP_PREFIX = 'group:'
/** Prefix a wecom direct chat id carries. */
const USER_PREFIX = 'user:'

/** Key scheme of the yootun wecom adapter (design spec §3): `wecom:<botId>|group:<chatid>` / `…|user:<userid>`. */
export const wecomKeyScheme: KeyScheme = {
  bot: (remoteId) => `${WECOM_BOT_PREFIX}${remoteId}`,
  chat: {
    group: (id) => `${GROUP_PREFIX}${id}`,
    direct: (id) => `${USER_PREFIX}${id}`,
  },
  parseBot: (bot) => bot.startsWith(WECOM_BOT_PREFIX) ? bot.slice(WECOM_BOT_PREFIX.length) : undefined,
  parseChat: (chat) => {
    if (chat.startsWith(GROUP_PREFIX)) return { kind: 'group', id: chat.slice(GROUP_PREFIX.length) }
    if (chat.startsWith(USER_PREFIX)) return { kind: 'direct', id: chat.slice(USER_PREFIX.length) }
    return undefined
  },
}
