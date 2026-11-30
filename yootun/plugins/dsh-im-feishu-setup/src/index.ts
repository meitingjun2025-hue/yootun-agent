/**
 * `@yootun/dsh-im-feishu-setup` — 飞书扫码建应用 / 增量补权限与手动绑定校验
 * （工单 M4，设计规格 7.3 的接入体验扩展）。直连 RFC 8628 设备授权协议（不经
 * `@larksuiteoapi/node-sdk`，理由见工单「定案」节），所有平台请求经注入的
 * `http`（patch 行与其它 IM 行同口径取 im 隔离实例）发出；扫码成功经
 * `yootunImBots` 服务复用注册表的写序落盘（创建与修复都写：修复时平台可能
 * 轮换了 secret，同主键同引用就地更新），落盘前先取一次应用名作 label（校验
 * 失败不阻断：label 回落 appId 并记 warn）。四条同源路由随 `webServer` 可用性
 * 注册，响应永不携带 secret。
 * @module @yootun/dsh-im-feishu-setup
 */
import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type {} from '@deepseek-ai/cordis-plugin-http'
import type {} from '@deepseek-ai/dsh-host-webserver'
import z from '@deepseek-ai/schemastery'
// 服务类型（含 `yootunImBots` 的 Context 增强）由被依赖包的声明携带。
import type {} from '@yootun/dsh-im-bots'
import { buildAddons } from './scopes.ts'
import { RegistrationMachine } from './state-machine.ts'
import type { SetupDomain } from './protocol.ts'
import {
  IM_SETUP_CANCEL_PATH, IM_SETUP_PATH, IM_SETUP_START_PATH, IM_SETUP_VERIFY_PATH,
  SETUP_PLATFORMS,
  createImSetupCancelRouteHandler, createImSetupRouteHandler, createImSetupStartRouteHandler,
  createImSetupVerifyRouteHandler, wireVerifyAction,
} from './routes.ts'
import { verifyFeishuApp } from './verify.ts'

/** Cordis function-plugin name. */
export const name = 'yootun-im-feishu-setup'

/** Required services: the transport (the IM-isolated `http` per the patch row) and the registry write face. */
export const inject = ['http', 'yootunImBots']

/**
 * Setup plugin configuration. The hosts follow the Feishu / Lark brand pair;
 * everything the verification link presents is deployment-varying and lives
 * here.
 */
export interface Config {
  /** The Feishu accounts host the protocol begins and polls on. */
  accountsDomain: string
  /** The Lark accounts host a brand switch (`tenant_brand: 'lark'`) moves to. */
  larkAccountsDomain: string
  /** Per-request timeout in milliseconds. */
  requestTimeoutMs: number
  /** The `source` suffix of the verification link (`node-sdk/<source>`). */
  source: string
  /** Application name preset of a create link; `{user}` fills the scanning user's name. */
  appName: string
  /** Application description preset of a create link. */
  appDesc: string
  /** Additional tenant scopes the deployment appends to the shared list. */
  extraTenantScopes: string[]
}

export const Config = z.object({
  accountsDomain: z.string().default('accounts.feishu.cn').description('飞书品牌的 accounts 域（协议 begin / poll 主机）。'),
  larkAccountsDomain: z.string().default('accounts.larksuite.com').description('Lark 品牌的 accounts 域（poll 答复携带 lark 品牌时切换，只切一次）。'),
  requestTimeoutMs: z.natural().role('ms').default(15_000).description('每次协议 / 校验请求的超时。'),
  source: z.string().default('yootun-agent').description('验证链接 source 参数的后缀（node-sdk/<source>）。'),
  appName: z.string().default('{user} 的 yootun 助手').description('创建链接的应用名预设；{user} 占位由落地页替换为扫码人姓名。仅 create 模式携带。'),
  appDesc: z.string().default('在飞书聊天中直接对话的企业智能体。').description('创建链接的应用描述预设。仅 create 模式携带。'),
  extraTenantScopes: z.array(z.string()).default([]).description('在共用清单之后追加的 tenant scopes（运维按需追加，如群聊历史所需的敏感权限）。'),
}).description('飞书扫码接入设置；凭据不进配置——扫码成功经 yootunImBots 写入注册表与 credentials。')

/**
 * The brand pair a config resolves to: the accounts hosts are the only place a
 * deployment names a brand, so the launcher / open-API hosts derive from them.
 * @param config - the loader-validated config.
 * @returns the brand of the configured accounts pair.
 */
function domainOf(config: Config): SetupDomain {
  return config.accountsDomain === config.larkAccountsDomain ? 'lark' : 'feishu'
}

/**
 * Render one internal failure for the ops log: the error's name and message
 * (`SetupError` messages are fixed copy; transport errors never carry a
 * response body or a credential), or the value's type for non-errors.
 * @param error - the observed failure.
 * @returns the loggable summary.
 */
function loggable(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : typeof error
}

/**
 * Mount the setup plugin: build the registration machine over the injected
 * transport, wire the credential callback through the registry service, and
 * register the four same-origin routes whenever the webServer is available.
 * @param ctx - host plugin context.
 * @param config - loader-validated config.
 */
export function apply(ctx: Context, config: Config): void {
  const registry = ctx.yootunImBots
  if (registry === undefined) {
    // inject 已保证服务在场；缺席只可能是异常组合，加载期响亮失败。
    throw new Error('yootun-im-feishu-setup: the yootunImBots service is not mounted')
  }
  const domain = domainOf(config)
  // 落盘回调（saving 态内执行）：先取应用名作 label（verify 失败不阻断），再经
  // 注册表服务写凭据与记录（写序、回滚与挂载重载都由 yootun-im-bots 持有）。
  const onCredentials = async (credentials: { clientId: string; clientSecret: string; openId?: string }): Promise<void> => {
    let label = credentials.clientId
    try {
      const answer = await verifyFeishuApp(ctx.http, {
        appId: credentials.clientId,
        secret: credentials.clientSecret,
        domain,
        timeoutMs: config.requestTimeoutMs,
      })
      if (answer.name !== undefined) label = answer.name
    } catch (error: unknown) {
      ctx.logger.warn('yootun-im-feishu-setup: naming bot %s after the scan failed; the label falls back to the application id (%s)',
        credentials.clientId, error instanceof Error ? error.name : typeof error)
    }
    await registry.upsert({
      platform: 'lark',
      principal: { key: 'appId', value: credentials.clientId },
      secret: credentials.clientSecret,
      label,
      enabled: true,
    })
  }
  const machine = new RegistrationMachine({
    http: ctx.http,
    accountsDomain: config.accountsDomain,
    larkAccountsDomain: config.larkAccountsDomain,
    requestTimeoutMs: config.requestTimeoutMs,
    source: config.source,
    appName: config.appName,
    appDesc: config.appDesc,
    addons: buildAddons(config.extraTenantScopes),
    domain,
    onCredentials,
    onError: (error, phase) => {
      ctx.logger.error('yootun-im-feishu-setup: the %s step failed: %s', phase, loggable(error))
    },
  })

  // 卸载旗标最后注册 → 最先执行：dispose 期间到达的路由请求得到 503，
  // 在途的协议轮询被中止并清定时器。
  let disposing = false
  ctx.effect(() => async () => {
    disposing = true
    machine.dispose()
  }, 'yootun-im-feishu-setup: disposing flag')

  // 状态路由随 webServer 的可用性注册（dsh-im-bots 口径）：服务就绪后注册，
  // 服务变化时先卸载再重跑，缺席的组合不注册也不报错。
  ctx.inject(['webServer'], (scope) => {
    const source = {
      platforms: () => SETUP_PLATFORMS,
      attempt: () => machine.status(),
    }
    const internalFailure = (action: string): ((error: unknown) => void) => (error) => {
      ctx.logger.error('yootun-im-feishu-setup: the %s action failed internally: %s', action, loggable(error))
    }
    const handlers: [string, (req: IncomingMessage, res: ServerResponse) => Promise<void>][] = [
      [IM_SETUP_PATH, createImSetupRouteHandler(() => scope.webServer.getOrigin(), source, () => disposing)],
      [IM_SETUP_START_PATH, createImSetupStartRouteHandler(() => scope.webServer.getOrigin(), machine, source, () => disposing, internalFailure('start'))],
      [IM_SETUP_CANCEL_PATH, createImSetupCancelRouteHandler(() => scope.webServer.getOrigin(), machine, source, () => disposing)],
      [IM_SETUP_VERIFY_PATH, createImSetupVerifyRouteHandler(() => scope.webServer.getOrigin(), wireVerifyAction(ctx.http, { domain, timeoutMs: config.requestTimeoutMs }), () => disposing, internalFailure('verify'))],
    ]
    for (const [path, handler] of handlers) {
      scope.effect(
        () => scope.webServer.register({
          kind: 'exact',
          path,
          handler: (req: IncomingMessage, res: ServerResponse): Promise<void> => handler(req, res),
        }),
        `yootun-im-feishu-setup: route ${path}`,
      )
    }
  })
}
