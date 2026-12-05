/**
 * `@yootun/dsh-im-weixin-setup` — 微信扫码接入插件（设计规格 7.5）：状态机、
 * 四条同源 setup 路由（独立路径前缀 `/api/desktop/yootun/im/weixin/setup*`）
 * 与落盘回调（客户名称、独立工作目录、接入点、绑定人）。所有平台请求经注入
 * 的 `http`（patch 行与其它 IM 行同口径取 im 隔离实例）发出；扫码成功经
 * `yootunImBots` 服务复用注册表的写序落盘。本文件是工单 M0 骨架：插件身份与
 * Config schema 已定，状态机 / 路由 / 落盘回调随工单 M3 落地。本插件是平台专
 * 属包（与 `dsh-im-feishu-setup` 同类），不在平台中立扫描范围。
 * @module @yootun/dsh-im-weixin-setup
 */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'

/** Cordis function-plugin name. */
export const name = 'yootun-im-weixin-setup'

/** Required services: the transport (the IM-isolated `http` per the patch row), the registry write face and the credential store. */
export const inject = ['http', 'yootunImBots', 'credentials']

/** Setup plugin configuration (design spec 7.5); the timing fields are deployment-varying. */
export interface Config {
  /** QR validity floor in milliseconds (the client-side fallback; the platform's `expired` answer rules). */
  qrTtlMs: number
  /** Per-request timeout of the QR request and the endpoint validation, in milliseconds. */
  requestTimeoutMs: number
  /** Long-poll timeout of the status polling, in milliseconds. */
  pollTimeoutMs: number
  /** Consecutive transport failures of the polling phase before the attempt fails. */
  maxPollFailures: number
  /** Waits after a poll failure; beyond the last entry the last value applies. */
  pollRetryDelaysMs: number[]
}

export const Config = z.object({
  qrTtlMs: z.natural().min(1).role('ms').default(300_000).description('二维码有效期兜底（毫秒）；服务端返回 expired 为准。'),
  requestTimeoutMs: z.natural().min(1).role('ms').default(10_000).description('申请二维码、校验接入点的单次请求超时。'),
  pollTimeoutMs: z.natural().min(1).role('ms').default(35_000).description('状态长轮询超时。'),
  maxPollFailures: z.natural().min(1).default(5).description('轮询阶段连续传输失败多少次后判失败。'),
  pollRetryDelaysMs: z.array(z.natural().min(1)).default([1_000, 2_000, 4_000, 8_000, 16_000]).description('轮询失败后的等待；超出按下标取最后一项。'),
}).description('微信扫码接入设置；凭据不进配置——扫码成功经 yootunImBots 写入注册表与 credentials。')

/**
 * Mount the setup plugin: build the state machine over the injected transport,
 * wire the credential callback through the registry service, and register the
 * four same-origin routes whenever the webServer is available. The body lands
 * with 工单 M3; this build stage mounts the plugin without registering routes,
 * so the composition is valid and the setup surface stays absent.
 * @param _ctx - host plugin context.
 * @param _config - loader-provided config.
 */
export function apply(_ctx: Context, _config: Config): void {}
