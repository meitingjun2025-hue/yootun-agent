/**
 * `@yootun/dsh-client-ui-im` node 半：为 Loader 提供宿主侧席位。「消息渠道」
 * 分区由 `exports["./client"]` 的浏览器半承载（design spec 7.4）：状态消费走
 * `@yootun/dsh-im-bots` 的同源状态路由，本半不注册路由、不消费服务。
 * @module @yootun/dsh-client-ui-im
 */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'

/** Cordis function-plugin name. */
export const name = 'yootun-ui-im'

/** Host services: the node half seats the browser half only. */
export const inject = []

/** 消息渠道分区的宿主侧配置；部署值在 `@yootun/dsh-im-bots` 的注册表里。 */
export interface Config {

}

export const Config = z.object({}).description('消息渠道设置分区；部署值在机器人注册表里。')

/**
 * Seat the client half; the section itself mounts in the browser plugin.
 * @param _ctx - host plugin context.
 * @param _config - loader-provided config.
 */
export function apply(_ctx: Context, _config: Config): void {
  // 浏览器半承载分区挂载与同源状态消费，这里保持席位。
}
