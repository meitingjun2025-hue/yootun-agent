/**
 * `@yootun/dsh-client-ui-im` 浏览器半：设置页「消息渠道」分区（机器人列表与
 * 状态灯、绑定表单、测试连接、准入来源只读列表）。M0 为席位占位；分区实现
 * 随 M3 落地，文案走类型化词典与 `t`，英文 sentence case（design spec 7.4）。
 * @module @yootun/dsh-client-ui-im/client
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'

/** Required services: added with the settings-section registration in M3. */
export const inject = []

/**
 * Mount the message-channels settings section. M0 scaffold: registers nothing yet.
 * @param _ctx - the browser plugin context.
 */
export function apply(_ctx: ClientContext): void {
  // M3 在这里随 configForms 的 whileServed 注册「消息渠道」分区。
}
