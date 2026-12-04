/**
 * HR 工作台插件（hr-comptime-ledger 实施单 §3.4 第 5 提交单元：Host 骨架）——
 * `/api/desktop/yootun/hr-workbench` 同源路由 + 12 项 action 契约（与
 * workbench_hr_* 工具 1:1）+ 经 Workbench MCP 的按域放行调用（caller
 * `hr-workbench`、domain `hr`）。本插件不持有本地业务状态（无浏览器/文件/登录
 * 编排），全部 action 为纯转发；写 action 的 confirm 与幂等键由 Host 补齐。
 * client 半（root `main` 中央面板与 `sidebar.panellist` 入口，加班导入 /
 * 调休台账两页）骨架已挂载，页面内容随下一提交单元接入。Cookie/本地路径不进
 * 响应、日志、tools 参数或审计。
 * @module @yootun/dsh-hr-workbench
 */
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@yootun/dsh-workbench-mcp'
import { buildRouteHandlers, createHrHostDeps } from './handlers.ts'
import { ROUTE_PATH, createRouteHandler, type RouteRequest, type RouteResponse } from './route.ts'
import type { HrWorkbenchFace } from './workbench.ts'

/** Cordis function-plugin name. */
export const name = 'yootun-hr-workbench'

/** Host services required before the route registers. */
export const inject = ['webServer', 'yootunWorkbench']

/** 结构化宿主上下文（本插件实际消费的 Context 子集；真实 Cordis Context 结构兼容）。 */
export interface HrHostContext {
  /** 同源 webServer（路由登记与 origin 读取）。 */
  webServer: {
    /** Register one exact-path route; returns its disposer. */
    register(input: { kind: 'exact'; path: string; handler: (req: RouteRequest, res: RouteResponse) => Promise<void> }): { dispose(): void }
    /** The exact origin the webServer bound. */
    getOrigin(): string
  }
  /** 共享 Workbench MCP 连接器（hr-workbench caller 通道）。 */
  yootunWorkbench: HrWorkbenchFace
  /** Register one effect; returns a disposer consumed on dispose. */
  effect(fn: () => unknown, name?: string): unknown
}

/**
 * Register the same-origin route (POST only) with the 12-action allowlist.
 * @param ctx - host plugin context.
 */
export function apply(ctx: HrHostContext): void {
  const deps = createHrHostDeps({ face: ctx.yootunWorkbench })
  ctx.effect(
    () => ctx.webServer.register({
      kind: 'exact',
      path: ROUTE_PATH,
      handler: createRouteHandler(() => ctx.webServer.getOrigin(), buildRouteHandlers(deps)),
    }),
    'yootun-hr-workbench: route',
  )
}

export { ROUTE_PATH, ACTION_SCHEMAS, ACTION_TOOL_MAP, createRouteHandler, validateActionArgs, permitted, MAX_BODY_BYTES, type ActionSchema, type ActionArgs, type ActionHandler, type ActionToolBinding, type HandlerPayload, type FieldKind } from './route.ts'
export { SERVER_HR_ERROR_CODES, SERVER_ERROR_CODES, LOCAL_ERROR_CODES, STABLE_ERROR_CODES, HrError, safeCode, isStableCode, serverCodeOf, stableOr, type StableErrorCode } from './errors.ts'
export { buildRouteHandlers, createHrHostDeps, attemptUuid, importCommitIdempotencyKey, usageRegisterIdempotencyKey, usageRevokeIdempotencyKey, type HrHandlerDeps } from './handlers.ts'
export { HR_CALLER, createWorkbenchCaller, type HrWorkbenchFace } from './workbench.ts'
