/**
 * `@yootun/dsh-im-weixin-video` — 微信多图生视频工作流。W1–W3 启用版本化
 * 工作流、图片暂存与 TOS 上传、轮询等待、视频文件发送以及专用 preset 的
 * 视频创建自动批准；W4 才做产品 patch 挂载与集成。
 * @module @yootun/dsh-im-weixin-video
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-im'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@yootun/dsh-workbench-mcp'
import type {} from '@deepseek-ai/cordis-plugin-im-core'
import type {} from '@deepseek-ai/dsh-fs'
import type {} from '@deepseek-ai/dsh-working-directory'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { assertConfig, type Config } from './config.ts'
import { yootunImPresetPolicy, type ImPresetPolicy } from './policy.ts'
import { registerWorkflowTools } from './tools.ts'
import { registerAutoApproval } from './approval.ts'
import { StagingIndex, sweepStaging } from './stage.ts'

// Plugin loaders discover configuration at the entry module's `Config` export.
export { Config } from './config.ts'

/** Cordis function-plugin name. */
export const name = 'yootun-im-weixin-video'

/** W3 需要的宿主服务：IM、工具、Workbench、文件系统与托管工作区。 */
export const inject = ['im', 'tools', 'yootunWorkbench', 'fs', 'workingDirectory']

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Optional preset-tool policy mounted by `@yootun/dsh-im-weixin-video`. */
    yootunImPresetPolicy?: ImPresetPolicy
  }
}

/** 写入后惰性清理的节流窗口。 */
const SWEEP_INTERVAL_MS = 60_000

/**
 * 解析插件私有暂存根目录；配置空串回落 `$DSH_HOME/yootun/im/staging`。
 * @param configured - 部署配置的目录。
 * @returns 绝对暂存根目录。
 */
function stagingRoot(configured: string): string {
  return configured === '' ? join(resolveDshHome(), 'yootun', 'im', 'staging') : resolve(configured)
}

/**
 * 装配工作流插件：先做交叉配置校验，提供可选策略服务，注册 W1/W2 工具，
 * 启动全量清理并在每次写入后按一分钟节流清理。配置非法时插件加载失败。
 * @param ctx - host plugin context.
 * @param config - loader-validated config.
 */
export function apply(ctx: Context, config: Config): void {
  assertConfig(config)
  ctx.provide('yootunImPresetPolicy', yootunImPresetPolicy(config.approval))

  const dir = stagingRoot(config.staging.dir)
  let sweepTimer: ReturnType<typeof setTimeout> | undefined
  let lastSweepAt = 0
  let sweeping = false
  const runSweep = async (): Promise<void> => {
    if (sweeping) return
    sweeping = true
    lastSweepAt = Date.now()
    try {
      await sweepStaging(dir, config.staging.ttlMs)
    } catch (error: unknown) {
      ctx.logger.warn('yootun-im-weixin-video: staging sweep failed: %s', error instanceof Error ? error.name : 'UnknownError')
    } finally {
      sweeping = false
    }
  }
  const scheduleSweep = (): void => {
    const remaining = Math.max(0, SWEEP_INTERVAL_MS - (Date.now() - lastSweepAt))
    if (remaining > 0) {
      sweepTimer ??= setTimeout(() => {
        sweepTimer = undefined
        void runSweep()
      }, remaining)
      return
    }
    void runSweep()
  }
  const stagingIndex = new StagingIndex({ onPut: scheduleSweep })
  void runSweep()
  ctx.effect(() => () => {
    if (sweepTimer !== undefined) clearTimeout(sweepTimer)
    void rm(dir, { recursive: true, force: true }).catch((error: unknown) => {
      ctx.logger.warn('yootun-im-weixin-video: staging removal on unload failed: %s', error instanceof Error ? error.name : 'UnknownError')
    })
  }, 'yootun-im-weixin-video: remove the plugin staging root on unload')

  ctx.inject(['im', 'tools', 'yootunWorkbench', 'fs', 'workingDirectory'], (scope) => {
    registerWorkflowTools(scope, config, {
      im: scope.im,
      workbench: scope.yootunWorkbench,
      fs: scope.fs,
      workspaceDirectory: (agent, signal) => scope.workingDirectory.ensure(agent, signal),
      staging: {
        dir,
        maxBytes: config.staging.maxBytes,
        ttlMs: config.staging.ttlMs,
        index: stagingIndex,
        logger: { warn: (message: string) => { ctx.logger.warn(message) } },
      },
      wait: config.wait,
      send: config.send,
    })
  })
  registerAutoApproval(ctx, config.approval)
}
