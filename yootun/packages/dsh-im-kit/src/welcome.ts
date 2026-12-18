/**
 * `/new` 重置欢迎平台目录：允许把 `/new` 官方回复改写为绑定人欢迎语的平台
 * 身份约定，住本库（同 `WORKING_REACTIONS` 口径）——`dsh-im-bots` 的欢迎
 * 改写路径按 bot 注册记录的平台 id 查表，哪些平台启用该路径不进业务插件
 * 源码。目录外的平台（含全部群聊）与官方 session-commands 行为完全一致。
 * @module @yootun/dsh-im-kit/src/welcome
 */

/**
 * Platform ids whose direct chats admit the `/new` reset-welcome rewrite. A
 * platform absent from the set keeps the official reply untouched.
 */
export const RESET_WELCOME_PLATFORMS: ReadonlySet<string> = new Set(['weixin'])
