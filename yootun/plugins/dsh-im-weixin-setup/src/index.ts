/**
 * `@yootun/dsh-im-weixin-setup` — 微信扫码接入插件（设计规格 7.5）：状态机、
 * 四条同源 setup 路由（独立路径前缀 `/api/desktop/yootun/im/weixin/setup*`）
 * 与落盘回调（客户名称、独立工作目录、接入点、绑定人）。所有平台请求经注入
 * 的 `http`（patch 行与其它 IM 行同口径取 im 隔离实例）发出；扫码成功经
 * `yootunImBots` 服务复用注册表的写序落盘（同主键再次扫码就地更新）。落盘回
 * 调的工作目录按主键摘要命名（目录名不含主键原文，摘要避免不同主键同名），
 * `mkdir` 失败或注册表提交失败都不落盘——状态机把它们收敛为各自的固定错误
 * 码。路由随 `webServer` 可用性注册，响应永不携带凭据。本插件是平台专属包
 * （与 `dsh-im-feishu-setup` 同类），不在平台中立扫描范围。
 * @module @yootun/dsh-im-weixin-setup
 */
import { createHash } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type {} from '@deepseek-ai/cordis-plugin-http'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import type {} from '@deepseek-ai/dsh-host-webserver'
import z from '@deepseek-ai/schemastery'
// 服务类型（含 `yootunImBots` 的 Context 增强）由被依赖包的声明携带。
import type {} from '@yootun/dsh-im-bots'
import { CredentialsIncompleteError, WeixinSetupMachine } from './state-machine.ts'
import {
  IM_WEIXIN_SETUP_CANCEL_PATH, IM_WEIXIN_SETUP_INPUT_PATH, IM_WEIXIN_SETUP_PATH, IM_WEIXIN_SETUP_START_PATH,
  SETUP_PLATFORMS,
  createImSetupCancelRouteHandler, createImSetupInputRouteHandler, createImSetupRouteHandler,
  createImSetupStartRouteHandler,
} from './routes.ts'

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
  /** Copy language of the snapshot's fixed error messages (design spec §10; default `zh`). */
  locale: 'zh' | 'en'
}

export const Config = z.object({
  qrTtlMs: z.natural().min(1).role('ms').default(300_000).description('二维码有效期兜底（毫秒）；服务端返回 expired 为准。'),
  requestTimeoutMs: z.natural().min(1).role('ms').default(10_000).description('申请二维码、校验接入点的单次请求超时。'),
  pollTimeoutMs: z.natural().min(1).role('ms').default(35_000).description('状态长轮询超时。'),
  maxPollFailures: z.natural().min(1).default(5).description('轮询阶段连续传输失败多少次后判失败。'),
  pollRetryDelaysMs: z.array(z.natural().min(1)).default([1_000, 2_000, 4_000, 8_000, 16_000]).description('轮询失败后的等待；超出按下标取最后一项。'),
  locale: z.union(['zh', 'en'] as const).default('zh').description('快照固定错误文案的语言（设置页按错误码本地化，此处文案是读不到词典时的兜底）。'),
}).description('微信扫码接入设置；凭据不进配置——扫码成功经 yootunImBots 写入注册表与 credentials。')

/** `local_token_list` 的上限（设计规格 4.2：最多 10 个本机已存的 bot_token）。 */
const LOCAL_TOKEN_LIMIT = 10

/**
 * Render one internal failure for the ops log: the error's name and message
 * (`SetupProtocolError` / callback errors carry fixed or violation-shaped
 * copy; transport errors never carry a response body or a credential), or the
 * value's type for non-errors.
 * @param error - the observed failure.
 * @returns the loggable summary.
 */
function loggable(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : typeof error
}

/**
 * Mount the setup plugin: build the state machine over the injected transport,
 * wire the credential callback through the registry service, and register the
 * four same-origin routes whenever the webServer is available.
 * @param ctx - host plugin context.
 * @param config - loader-validated config.
 */
export function apply(ctx: Context, config: Config): void {
  const registry = ctx.yootunImBots
  if (registry === undefined) {
    // inject 已保证服务在场；缺席只可能是异常组合，加载期响亮失败。
    throw new Error('yootun-im-weixin-setup: the yootunImBots service is not mounted')
  }
  // 申请二维码的 local_token_list（设计规格 7.5.1）：注册表里微信 bot 的凭据
  // 引用逐个 resolve，解析失败的跳过，去重后取最后 10 个——清单只发往源码常
  // 量默认接入点，不经 scaned_but_redirect 改写后的 host。
  const localTokens = async (): Promise<string[]> => {
    const refs = registry.list().filter(record => record.platform === 'weixin').map(record => record.secretRef)
    const tokens: string[] = []
    for (const ref of refs) {
      try {
        const resolved = await ctx.credentials.resolve(credentialRef(ref))
        if (resolved !== undefined && resolved.value.length > 0) tokens.push(resolved.value)
      } catch (error: unknown) {
        ctx.logger.warn('yootun-im-weixin-setup: resolving the credential %s for the QR request failed and is skipped: %s',
          ref, error instanceof Error ? error.name : typeof error)
      }
    }
    return [...new Set(tokens)].slice(-LOCAL_TOKEN_LIMIT)
  }
  // 落盘回调（saving 态内执行，设计规格 7.5.2）：任一步失败抛给状态机收敛
  // （credentials_incomplete / credentials_callback_failed），注册表不落半份记录。
  const onCredentials = async (credentials: {
    botToken: string
    botId: string
    ownerUserId: string
    baseUrl: string
    label: string
  }): Promise<void> => {
    if (credentials.botToken === '' || credentials.botId === '' || credentials.ownerUserId === '') {
      throw new CredentialsIncompleteError()
    }
    // 目录名不含主键原文（主键形态未核实，设计规格 T14）：按摘要命名，避免不
    // 同主键经字符替换后同名、共用目录。
    const digest = createHash('sha256').update(credentials.botId, 'utf8').digest('hex').slice(0, 16)
    const cwd = join(registry.workspaceDir(), `weixin_${digest}`)
    try {
      await mkdir(cwd, { recursive: true, mode: 0o700 })
    } catch (error: unknown) {
      ctx.logger.error('yootun-im-weixin-setup: creating the workspace directory of bot %s failed: %s',
        credentials.botId, loggable(error))
      throw error
    }
    await registry.upsert({
      platform: 'weixin',
      principal: { key: 'botId', value: credentials.botId },
      secret: credentials.botToken,
      label: credentials.label,
      enabled: true,
      composition: { cwd },
      endpoint: credentials.baseUrl,
      ownerId: credentials.ownerUserId,
    })
  }
  const machine = new WeixinSetupMachine({
    http: ctx.http,
    qrTtlMs: config.qrTtlMs,
    requestTimeoutMs: config.requestTimeoutMs,
    pollTimeoutMs: config.pollTimeoutMs,
    maxPollFailures: config.maxPollFailures,
    pollRetryDelaysMs: config.pollRetryDelaysMs,
    locale: config.locale,
    localTokens,
    onCredentials,
    onError: (error, phase) => {
      ctx.logger.error('yootun-im-weixin-setup: the %s step failed: %s', phase, loggable(error))
    },
  })

  // 卸载旗标最后注册 → 最先执行：dispose 期间到达的路由请求得到 503，
  // 在途的协议轮询被中止并清定时器。
  let disposing = false
  ctx.effect(() => async () => {
    disposing = true
    machine.dispose()
  }, 'yootun-im-weixin-setup: disposing flag')

  // 状态路由随 webServer 的可用性注册（dsh-im-bots 口径）：服务就绪后注册，
  // 服务变化时先卸载再重跑，缺席的组合不注册也不报错。
  ctx.inject(['webServer'], (scope) => {
    const source = {
      platforms: () => SETUP_PLATFORMS,
      attempt: () => machine.status(),
    }
    const internalFailure = (action: string): ((error: unknown) => void) => (error) => {
      ctx.logger.error('yootun-im-weixin-setup: the %s action failed internally: %s', action, loggable(error))
    }
    const handlers: [string, (req: IncomingMessage, res: ServerResponse) => Promise<void>][] = [
      [IM_WEIXIN_SETUP_PATH, createImSetupRouteHandler(() => scope.webServer.getOrigin(), source, () => disposing)],
      [IM_WEIXIN_SETUP_START_PATH, createImSetupStartRouteHandler(() => scope.webServer.getOrigin(), machine, source, () => disposing, internalFailure('start'))],
      [IM_WEIXIN_SETUP_INPUT_PATH, createImSetupInputRouteHandler(() => scope.webServer.getOrigin(), machine, source, () => disposing, internalFailure('input'))],
      [IM_WEIXIN_SETUP_CANCEL_PATH, createImSetupCancelRouteHandler(() => scope.webServer.getOrigin(), machine, source, () => disposing)],
    ]
    for (const [path, handler] of handlers) {
      scope.effect(
        () => scope.webServer.register({
          kind: 'exact',
          path,
          handler: (req: IncomingMessage, res: ServerResponse): Promise<void> => handler(req, res),
        }),
        `yootun-im-weixin-setup: route ${path}`,
      )
    }
  })
}
