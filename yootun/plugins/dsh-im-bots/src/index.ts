/**
 * `@yootun/dsh-im-bots` — IM 机器人注册表插件。M0 为脚手架：插件身份与注入面
 * 定形；注册表（`$DSH_HOME/yootun/im/bots.json` 原子写）、credentials 解析、
 * 适配器动态挂载与状态路由随 M3 实现（design spec 7.3）。
 * @module @yootun/dsh-im-bots
 */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'

/** Cordis function-plugin name. */
export const name = 'yootun-im-bots'

/** Host services required before the registry mounts. */
export const inject = ['im']

/** Registry plugin configuration; every deployment-varying value lives in the registry file (M3). */
export interface Config {

}

export const Config = z.object({}).description('IM 机器人注册表设置；部署值一律在注册表文件里。')

/**
 * Mount the bot registry, resolve credentials and dynamically mount the
 * configured adapters. M0 scaffold: the behaviour lands in M3 (design spec 7.3).
 * @param _ctx - host plugin context.
 * @param _config - loader-provided config.
 */
export function apply(_ctx: Context, _config: Config): void {
  // M3 在这里装注册表、动态挂载适配器并随 webServer 注册状态路由。
}
