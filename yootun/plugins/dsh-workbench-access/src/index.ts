/**
 * yootun 工作台可见性基础设施 Host 半：注册 `POST /api/desktop/yootun/workbench-access`（单 action
 * `resolve`），经共享 Workbench MCP 连接器（caller `workbench-access`、domain `hr`）调
 * `workbench_hr_access_my_workbenches`。不持有业务状态；Cookie / 本地路径 / Key 不进日志。
 * 另导出创作台的 Host 侧严格解析 {@linkcode resolveCreativeEmployee}（同一原工具，
 * 不沿用兼容开放，身份只来自网关侧；1215 创作台实施单 §3.4）。
 * @module @yootun/dsh-workbench-access
 */
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@yootun/dsh-workbench-mcp'
import type { RouteRequest, RouteResponse } from '@yootun/dsh-workbench-host-kit'
import { createAccessRouteHandler, ROUTE_PATH, type AccessFace } from './route.ts'

/** Cordis function-plugin name. */
export const name = 'yootun-workbench-access'

/** Host services required before the route registers. */
export const inject = ['webServer', 'yootunWorkbench']

export interface AccessHostContext {
  webServer: {
    /** 与 webserver 服务同契约：返回移除该路由的可调用释放函数。 */
    register(input: { kind: 'exact'; path: string; handler: (req: RouteRequest, res: RouteResponse) => Promise<void> }): () => void
    getOrigin(): string
  }
  yootunWorkbench: AccessFace
  effect(fn: () => unknown, name?: string): unknown
}

/**
 * Register the same-origin route.
 * @param ctx - host plugin context.
 */
export function apply(ctx: AccessHostContext): void {
  ctx.effect(
    () => ctx.webServer.register({ kind: 'exact', path: ROUTE_PATH, handler: createAccessRouteHandler(() => ctx.webServer.getOrigin(), ctx.yootunWorkbench) }),
    'yootun-workbench-access: route',
  )
}

export { ACTION, ROUTE_PATH, TOOL, createAccessRouteHandler, readCreativeEmployee, resolveCreativeEmployee, CreativeResolveError, type AccessFace, type CreativeEmployee } from './route.ts'
export { CREATIVE_WORKBENCH_ID, WORKBENCH_IDS, NOT_ACTIVATED_REASON } from './types.ts'
export type { AccessEmployee, AccessResolution, CreativeGrantProjection, WorkbenchAccessState, WorkbenchId } from './types.ts'
export type { RefreshOptions, WorkbenchAccessService } from './client/service.ts'
