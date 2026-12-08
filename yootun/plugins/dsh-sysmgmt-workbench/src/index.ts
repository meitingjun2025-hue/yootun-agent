/**
 * 系统管理工作台插件 Host 半：`/api/desktop/yootun/sysmgmt-workbench` 同源路由 + 12 项 action
 * + 经 Workbench MCP 的按域放行调用（caller `sysmgmt-workbench`、domain `hr` / `im` / `media`）。
 * 不持有本地业务状态。Cookie / 本地路径 / LLM Key 不进日志。
 * @module @yootun/dsh-sysmgmt-workbench
 */
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@yootun/dsh-workbench-mcp'
import { buildRouteHandlers, createSysmgmtHostDeps } from './handlers.ts'
import { ROUTE_PATH, createRouteHandler, type RouteRequest, type RouteResponse } from './route.ts'
import type { SysmgmtWorkbenchFace } from './workbench.ts'

export const name = 'yootun-sysmgmt-workbench'
export const inject = ['webServer', 'yootunWorkbench']

export interface SysmgmtHostContext {
  webServer: { register(input: { kind: 'exact'; path: string; handler: (req: RouteRequest, res: RouteResponse) => Promise<void> }): { dispose(): void }; getOrigin(): string }
  yootunWorkbench: SysmgmtWorkbenchFace
  effect(fn: () => unknown, name?: string): unknown
}

export function apply(ctx: SysmgmtHostContext): void {
  const deps = createSysmgmtHostDeps({ face: ctx.yootunWorkbench })
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: ROUTE_PATH, handler: createRouteHandler(() => ctx.webServer.getOrigin(), buildRouteHandlers(deps)) }), 'yootun-sysmgmt-workbench: route')
}

export { ROUTE_PATH, ACTION_SCHEMAS, ACTION_TOOL_MAP, WORKBENCH_IDS, createRouteHandler, validateActionArgs, MAX_BODY_BYTES, type ActionSchema, type ActionArgs, type ActionHandler, type ActionToolBinding, type HandlerPayload, type FieldKind } from './route.ts'
export { SERVER_SYSMGMT_ERROR_CODES, LOCAL_ERROR_CODES, STABLE_ERROR_CODES, SysmgmtError, safeCode, isStableCode, stableOr, type StableErrorCode } from './errors.ts'
export { buildRouteHandlers, createSysmgmtHostDeps, ATTEMPT_PATTERN, employeeCreateKey, employeeUpdateKey, roleCreateKey, roleTargetKey, type SysmgmtHandlerDeps } from './handlers.ts'
export { SYSMGMT_CALLER, createWorkbenchCaller, type SysmgmtDomain, type SysmgmtWorkbenchFace } from './workbench.ts'
