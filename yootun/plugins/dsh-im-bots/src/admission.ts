/**
 * `@yootun/dsh-im-bots/admission` — 通配准入来源的独立注册插件。
 *
 * 只注入 `im`：上游 0.3.0 起 im 宿主的准入规则经 `ctx.im.sources.provide` 注册，
 * 而无匹配来源的入站帧会在 intake 的 `inspect` 阶段被直接丢弃（不进入
 * `sourceWaitMs` 等待队列），所以注册必须早于任何适配器收到首条消息。机器人
 * 注册表（`yootun-im-bots`）还注入 `credentials`，其 apply 会等凭据服务就绪；
 * 把注册放在这里，`im` 一 ACTIVE 就生效，不依赖凭据服务的就绪顺序。
 *
 * 收窄准入面用本插件的 `admitChats` / `admitUsers`（为空 = 全收，产品默认）。
 * 路由规则的 `chats` / `users` 只过滤路由，不影响准入与存储面。
 * @module @yootun/dsh-im-bots/admission
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-im'
import z from '@deepseek-ai/schemastery'

/** Cordis function-plugin name. */
export const name = 'yootun-im-admission'

/** 只依赖 im 宿主：im 一 ACTIVE 就注册，不等凭据服务。 */
export const inject = ['im']

/** The wildcard admission source id the product ships. */
export const WILDCARD_SOURCE_ID = 'yootun-all'

/** 通配准入来源的注册表配置：只承载准入收窄，机器人绑定值在注册表文件里。 */
export interface Config {
  /** Chat keys the wildcard admission stores and emits; empty admits every chat (the product default). */
  admitChats: string[]
  /** Sender ids the wildcard admission stores and emits; empty admits every sender (the product default). */
  admitUsers: string[]
}

/** 通配准入来源的注册表配置：只承载准入收窄，机器人绑定值在注册表文件里。 */
export const Config = z.object({
  admitChats: z.array(z.string()).default([]).description('通配准入来源接纳的聊天键（im 宿主的准入与存储面）；为空 = 接纳全部聊天（产品默认）。收窄准入只能用本字段——路由规则的 chats / users 只过滤路由，不影响准入。'),
  admitUsers: z.array(z.string()).default([]).description('通配准入来源接纳的发送者 id；为空 = 接纳全部发送者（产品默认）。与 admitChats 同时配置时两者都须命中。'),
}).description('通配准入来源设置；机器人绑定值在注册表文件里。')

/**
 * Register the wildcard admission source until the plugin unloads.
 * @param ctx - host plugin context.
 * @param config - loader-validated config.
 */
export function apply(ctx: Context, config: Config): void {
  ctx.effect(() => ctx.im.sources.provide({
    id: WILDCARD_SOURCE_ID,
    bot: '*',
    chats: config.admitChats,
    users: config.admitUsers,
    writable: true,
    store: 'addressed',
  }))
}
