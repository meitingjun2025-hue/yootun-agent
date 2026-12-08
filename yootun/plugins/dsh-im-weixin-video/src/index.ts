/**
 * `@yootun/dsh-im-weixin-video` — 微信多图生视频工作流骨架。W1 只装配版本化
 * 配置、两个只读工具与专用 preset 策略；暂存、上传、等待、发送与自动批准由
 * 后续阶段按实施单逐阶段启用。
 * @module @yootun/dsh-im-weixin-video
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-im'
import type {} from '@deepseek-ai/dsh-tools'
import { assertConfig, type Config } from './config.ts'
import { yootunImPresetPolicy, type ImPresetPolicy } from './policy.ts'
import { registerWorkflowTools } from './tools.ts'

/** Cordis function-plugin name. */
export const name = 'yootun-im-weixin-video'

/** W1 需要的宿主服务；Workbench 服务要到 W2 才声明。 */
export const inject = ['im', 'tools']

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Optional preset-tool policy mounted by `@yootun/dsh-im-weixin-video`. */
    yootunImPresetPolicy?: ImPresetPolicy
  }
}

/**
 * 装配工作流插件：先做交叉配置校验，提供可选策略服务，再在 tools 可用时
 * 注册只读工具。配置非法时插件加载失败，不注册部分能力。
 * @param ctx - host plugin context.
 * @param config - loader-validated config.
 */
export function apply(ctx: Context, config: Config): void {
  assertConfig(config)
  ctx.provide('yootunImPresetPolicy', yootunImPresetPolicy(config.approval))
  ctx.inject(['im', 'tools'], (scope) => {
    registerWorkflowTools(scope, config)
  })
}
