/**
 * `@yootun/dsh-client-ui-im` node 半：为 Loader 提供宿主侧席位，设置页
 * 「消息渠道」分区由 `exports["./client"]` 的浏览器半承载（design spec 7.4，
 * M3 实现）。宿主侧在 M3 随 `@yootun/dsh-im-bots` 的状态路由消费 bot 状态，
 * 本半不注册路由。
 * @module @yootun/dsh-client-ui-im
 */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'

/** Cordis function-plugin name. */
export const name = 'yootun-ui-im'

/** Host services: the node half seats the browser half only. */
export const inject = []

/** 消息渠道分区的宿主侧配置；部署值在 `@yootun/dsh-im-bots` 的注册表里（M3）。 */
export interface Config {

}

export const Config = z.object({}).description('消息渠道设置分区；部署值在机器人注册表里。')

/**
 * Seat the client half. M0 scaffold: the settings section lands in M3.
 * @param _ctx - host plugin context.
 * @param _config - loader-provided config.
 */
export function apply(_ctx: Context, _config: Config): void {
  // M3 的状态消费与同源路由都在浏览器半与 dsh-im-bots 承载，这里保持席位。
}
