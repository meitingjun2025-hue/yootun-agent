/**
 * 创作台插件 Host 半：装配严格授权代次服务并 provide `ctx.yootunCreativeAccess`；
 * 解析消费 `@yootun/dsh-workbench-access` 根导出的 `resolveCreativeEmployee`
 * （身份只来自网关侧，不经浏览器、不走 Host HTTP 自调），失效消费连接器
 * `onInvalidate`（凭证换代、传输失效、卸载的同步通知）。本插件不注册同源
 * 路由，也不发起图片调用。Cookie / 本地路径 / Key 不进日志。
 * @module @yootun/dsh-creative-workbench
 */
import type { ConnectorInvalidationReason } from '@yootun/dsh-workbench-mcp'
import { resolveCreativeEmployee, type AccessFace } from '@yootun/dsh-workbench-access'
import { createCreativeAccessService, type CreativeAccessService } from './identity.ts'

/** Cordis function-plugin name. */
export const name = 'yootun-creative-workbench'

/** Host services required before the access service assembles. */
export const inject = ['yootunWorkbench']

/**
 * The connector face consumed by this plugin: strict access calls plus
 * invalidation subscriptions. Invalidation listeners receive the connector's
 * invalidation reason (`credential` / `transport` / `dispose`) unchanged.
 */
export type CreativeWorkbenchFace = AccessFace & { onInvalidate(listener: (reason: ConnectorInvalidationReason) => void): () => void }

/** Host context consumed by this plugin's `apply`. */
export interface CreativeHostContext {
  yootunWorkbench: CreativeWorkbenchFace
  provide(name: 'yootunCreativeAccess', value: CreativeAccessService): void
  effect(fn: () => unknown, name?: string): unknown
}

/**
 * Assemble the strict access-generation service and provide it for the later
 * Host phases; disposing the plugin releases the retry timer, aborts the
 * in-flight resolution and unsubscribes from connector invalidation.
 * @param ctx - the host plugin context.
 */
export function apply(ctx: CreativeHostContext): void {
  const service = createCreativeAccessService({
    resolve: (signal) => resolveCreativeEmployee(ctx.yootunWorkbench, signal),
    onConnectorInvalidate: (listener) => ctx.yootunWorkbench.onInvalidate(listener),
  })
  ctx.provide('yootunCreativeAccess', service)
  ctx.effect(() => () => service.dispose(), 'yootun-creative-workbench: dispose access generation on unload')
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** 创作台授权代次服务（本插件 Host 半 provide；敏感动作开工领票、按代次复核）。 */
    yootunCreativeAccess: CreativeAccessService
  }
}

export {
  createCreativeAccessService,
  RETRY_DELAYS_MS,
  type CreativeAccessDeps,
  type CreativeAccessObservable,
  type CreativeAccessOptions,
  type CreativeAccessPhase,
  type CreativeAccessService,
  type CreativeAccessState,
  type CreativeAccessTicket,
} from './identity.ts'
export { PANEL_ID, PANEL_ORDER, WORKBENCH_ID, NS } from './constants.ts'
