/**
 * `@yootun/dsh-im-weixin-video` — 微信多图生视频工作流。根级 policy 角色提供
 * 专用 preset 策略与自动批准；专用 preset 内 tools 角色装配版本化工作流、
 * 图片暂存、TOS 上传、轮询等待与视频文件发送。
 * @module @yootun/dsh-im-weixin-video
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ImApi, ImChatKey } from '@deepseek-ai/dsh-im'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@yootun/dsh-workbench-mcp'
import type {} from '@deepseek-ai/cordis-plugin-im-core'
import type {} from '@deepseek-ai/dsh-fs'
import type {} from '@deepseek-ai/dsh-working-directory'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { scopeOf } from '@deepseek-ai/dsh-scope'
import { rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import { CollectLedger, type CollectClock } from './collect.ts'
import { assertConfig, type Config, type ToolsConfig } from './config.ts'
import { yootunImPresetPolicy, type ImPresetPolicy } from './policy.ts'
import { mediaToolHostOf, registerWorkflowTools } from './tools.ts'
import { registerAutoApproval } from './approval.ts'
import { StagingIndex, sweepStaging } from './stage.ts'

// Plugin loaders discover configuration at the entry module's `Config` export.
export { Config } from './config.ts'

/** Cordis function-plugin name. */
export const name = 'yootun-im-weixin-video'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Optional preset-tool policy mounted by `@yootun/dsh-im-weixin-video`. */
    yootunImPresetPolicy?: ImPresetPolicy
  }
}

/** 写入后惰性清理的节流窗口。 */
const SWEEP_INTERVAL_MS = 60_000

/** 已解析的 tools 角色暂存装配参数。 */
interface ResolvedStaging {
  /** 绝对暂存根目录。 */
  root: string
  /** 工具共享的幂等索引。 */
  index: StagingIndex
  /** 收敛后的告警日志。 */
  logger: { warn(message: string): void }
}

/**
 * 解析插件私有暂存根目录；配置空串回落 `$DSH_HOME/yootun/im/staging`。
 * @param configured - 部署配置的目录。
 * @returns 绝对暂存根目录。
 */
function stagingRoot(configured: string): string {
  return configured === '' ? join(resolveDshHome(), 'yootun', 'im', 'staging') : resolve(configured)
}

/**
 * 创建绑定宿主定时器的生产时钟；Node 句柄显式解除进程退出引用。
 * @returns 收集账本使用的时钟与定时器面。
 */
function productionCollectClock(): CollectClock {
  return {
    setTimer(callback, ms) {
      const handle = setTimeout(callback, ms)
      handle.unref()
      return handle
    },
    clearTimer(handle) {
      clearTimeout(handle)
    },
  }
}

/**
 * 读取 policy 角色依赖的根级 IM 服务；加载时缺席属于装配错误。
 * @param ctx - host plugin context.
 * @returns IM 宿主 API。
 */
function imServiceOf(ctx: Context): ImApi {
  const im = ctx.get('im')
  if (im === undefined) {
    throw new Error('yootun-im-weixin-video: policy collect requires the root im service to be mounted')
  }
  return im
}

/**
 * 装配根级 policy 角色：提供策略服务与自动批准；创建只存内存的收集账本及其
 * 定时器，不触碰暂存，并在卸载时释放收集状态。
 * @param ctx - host plugin context.
 * @param config - 已校验 policy 配置。
 */
function applyPolicy(ctx: Context, config: Extract<Config, { role: 'policy' }>): void {
  const ledger = new CollectLedger({
    windowMs: config.collect.windowMs,
    maxItems: config.collect.maxItems,
    judgeTimeoutMs: config.collect.judgeTimeoutMs,
    clock: productionCollectClock(),
    deliver: async (sessionId, round, signalText, trigger, retry) => {
      const im = imServiceOf(ctx)
      await im.sessions.deliver(sessionId, {
        id: retry ? `collect:${round.roundId}:retry` : `collect:${round.roundId}`,
        mode: 'followup',
        content: [{ type: 'text', text: signalText }],
        ...(trigger === undefined ? {} : { trigger }),
      })
    },
    send: async (chat: ImChatKey, text: string, session: SessionId) => {
      await imServiceOf(ctx).send(chat, text, { session })
    },
    logger: { warn: (message: string) => { ctx.logger.warn(message) } },
  })
  ctx.provide('yootunImPresetPolicy', yootunImPresetPolicy(config.approval, () => ctx.get('agentPresets'), {
    ledger,
    logger: { warn: (message: string) => { ctx.logger.warn(message) } },
  }))
  ctx.effect(() => () => ledger.dispose(), 'yootun-im-weixin-video: dispose collect timers on unload')
  registerAutoApproval(ctx, config.approval)
}

/**
 * 装配专用 preset 内 tools 角色：动态注入宿主服务，注册工作流与包装工具并管理暂存生命周期。
 * @param ctx - preset scope context.
 * @param config - 已校验 tools 配置。
 */
function applyTools(ctx: Context, config: ToolsConfig): void {
  if (scopeOf(ctx) === undefined) {
    throw new Error('yootun-im-weixin-video: role tools requires an agent-preset scope')
  }
  const root = stagingRoot(config.staging.dir)
  let sweepTimer: ReturnType<typeof setTimeout> | undefined
  let lastSweepAt = 0
  let sweeping = false
  const runSweep = async (): Promise<void> => {
    if (sweeping) return
    sweeping = true
    lastSweepAt = Date.now()
    try {
      await sweepStaging(root, config.staging.ttlMs)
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
  const staging: ResolvedStaging = {
    root,
    index: new StagingIndex({ onPut: scheduleSweep }),
    logger: { warn: (message: string) => { ctx.logger.warn(message) } },
  }
  void runSweep()
  ctx.effect(() => () => {
    if (sweepTimer !== undefined) clearTimeout(sweepTimer)
    void rm(root, { recursive: true, force: true }).catch((error: unknown) => {
      ctx.logger.warn('yootun-im-weixin-video: staging removal on unload failed: %s', error instanceof Error ? error.name : 'UnknownError')
    })
  }, 'yootun-im-weixin-video: remove the plugin staging root on unload')

  ctx.inject(['im', 'tools', 'yootunWorkbench', 'fs', 'workingDirectory'], (scope) => {
    registerWorkflowTools(scope, config, mediaToolHostOf(scope, config, staging))
  })
}

/**
 * 按 Config 角色装配插件：策略留在根级，工作流宿主工具只在专用 preset scope 注册。
 * 配置非法时插件加载失败。
 * @param ctx - host plugin context.
 * @param config - loader-validated config.
 */
export function apply(ctx: Context, config: Config): void {
  assertConfig(config)
  switch (config.role) {
    case 'policy': {
      applyPolicy(ctx, config)
      return
    }
    case 'tools': {
      applyTools(ctx, config)
      return
    }
    default: assertNever(config)
  }
}
