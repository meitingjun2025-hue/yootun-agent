/**
 * `@yootun/dsh-im-output-text` — IM 输出渲染器（id `yootun-text`，设计规格
 * 7.2）：托管会话的每个轮次在聊天里以纯文本终稿一次发送，不分段刷中间态（微
 * 信主动消息有服务端条数额度，渲染器只在轮次终态发送）。本文件是工单 M0 骨
 * 架：插件身份与 Config schema 已定（`locale` / `showTools`），渲染器本体（
 * `begin` 的 `ImTurnOutput`、终态发送与工具清单）经 `imKit.registerOutput` 随
 * 工单 M3 落地。本插件对任何平台都可选用（目录条目的 `output` 决定谁用它），
 * 源码不含平台字面量。
 * @module @yootun/dsh-im-output-text
 */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'

/** Cordis function-plugin name. */
export const name = 'yootun-im-output-text'

/** Host services required before the renderer registers. */
export const inject = ['im']

/** Output renderer configuration (design spec 7.2). */
export interface Config {
  /** Copy language of the status suffixes (error / cancelled). */
  locale: 'zh' | 'en'
  /** Append one deduplicated tool-name line to the final body. */
  showTools: boolean
}

export const Config = z.object({
  locale: z.union(['zh', 'en'] as const).default('zh').description('终稿状态后缀（出错 / 已停止）的文案语言。'),
  showTools: z.boolean().default(false).description('终稿在正文后附一行已调用工具清单（去重、按首次出现排序）。'),
}).description('IM 纯文本渲染设置（id yootun-text）')

/**
 * Mount the renderer: registration rides `imKit.registerOutput` (an effect, so
 * disposing the plugin releases the renderer id). The renderer body lands with
 * 工单 M3; this build stage mounts the plugin without contributing a renderer
 * id, so the composition is valid and the id stays unclaimed.
 * @param _ctx - host plugin context.
 * @param _config - loader-provided config.
 */
export function apply(_ctx: Context, _config: Config): void {}
