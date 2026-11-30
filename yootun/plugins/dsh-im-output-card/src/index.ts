/**
 * `@yootun/dsh-im-output-card` — IM 输出渲染器（id `yootun-card`）。M0 为脚手架：
 * 插件身份、注入面与配置 schema 按 design spec 7.2 定形；渲染行为（占位流、
 * 工具行、文本增量、终态、close 失败补发）随 M1 经 `imKit.registerOutput` 实现。
 * @module @yootun/dsh-im-output-card
 */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'

/** Cordis function-plugin name. */
export const name = 'yootun-im-output-card'

/** Host services required before the renderer registers. */
export const inject = ['im']

/** Output renderer configuration (design spec 7.2). */
export interface Config {
  /** Append one line per tool call while the turn runs. */
  showTools: boolean
  /** Include reasoning segments in the card. */
  showReasoning: boolean
  /** Refresh the card after this much silence so watchers see progress (ms). */
  probeIntervalMs: number
  /** First frame text of the placeholder stream. */
  placeholder: string
  /** Card copy language. */
  locale: 'zh' | 'en'
}

export const Config = z.object({
  showTools: z.boolean().default(false).description('轮次运行中逐行追加工具调用。'),
  showReasoning: z.boolean().default(false).description('卡片中包含推理片段。'),
  probeIntervalMs: z.natural().min(1000).role('ms').default(2 * 60 * 1000).description('无增量超过该时长后发一次探测刷新。'),
  placeholder: z.string().default('正在处理…').description('流式首帧占位文本。'),
  locale: z.union(['zh', 'en'] as const).default('zh').description('卡片文案语言。'),
}).description('IM 流式卡片渲染设置')

/**
 * Register the `yootun-card` output renderer through `imKit.registerOutput`.
 * M0 scaffold: the renderer behaviour lands in M1 (design spec 7.2).
 * @param _ctx - host plugin context.
 * @param _config - loader-provided config.
 */
export function apply(_ctx: Context, _config: Config): void {
  // M1 在这里经 imKit.registerOutput 注册渲染器（注册即 effect，随插件释放）。
}
