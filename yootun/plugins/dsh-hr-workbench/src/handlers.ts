/**
 * Host action 实现（实施单 §3.4 冻结的 12 项，与 route.ts allowlist 同数）：
 * 参数校验（route 层）→ Workbench caller → MCP 错误信封收敛为 reason 白名单。
 * 写 action 的 `confirm` 由 Host 固定补 `true`（不暴露给浏览器），`idempotencyKey`
 * 按 §2.2 模板在此生成：`import.commit` 键由 `previewToken` 派生（每次预览一个
 * 键），`usage.register` / `usage.revoke` 的 attemptUuid 每次用户提交新生成；
 * `usage.register` 的 `dryRun=true` 走只读路径（不补 confirm 与幂等键）。全部
 * action 为一 action 一门面工具的纯转发，本插件不持有业务状态。
 * @module
 */
import { randomBytes } from 'node:crypto'
import { HrError, stableOr, type StableErrorCode } from './errors.ts'
import type { ActionArgs, ActionHandler, HandlerPayload } from './route.ts'
import { ACTION_TOOL_MAP } from './route.ts'
import { createWorkbenchCaller, type HrWorkbenchFace } from './workbench.ts'

/** Host 依赖注入面（handlers；测试可整体替换）。 */
export interface HrHandlerDeps {
  callTool: (tool: string, args: Record<string, unknown>) => Promise<{ structuredContent: unknown; content: unknown }>
}

/**
 * Assemble the handler deps for one Workbench face.
 * @param options.face - the shared Workbench MCP connector (`ctx.yootunWorkbench`).
 * @returns the deps shared by handlers, route and dispose.
 */
export function createHrHostDeps(options: { face: HrWorkbenchFace }): HrHandlerDeps {
  return { callTool: createWorkbenchCaller(options.face) }
}

/** 生成 32 位小写 hex 的 attemptUuid（§2.2 幂等键模板的尾段）。 */
export function attemptUuid(): string {
  return randomBytes(16).toString('hex')
}

/** import.commit 幂等键：由 previewToken 派生（每次预览一个键，实施单 §2.2）。 */
export function importCommitIdempotencyKey(previewToken: string): string {
  return `hr:comptime:import:${previewToken}`
}

/** usage.register 幂等键：attemptUuid 每次用户提交新生成（网络重试复用同一个）。 */
export function usageRegisterIdempotencyKey(employeeId: string, attempt: string): string {
  return `hr:comptime:usage:${employeeId}:${attempt}`
}

/** usage.revoke 幂等键：attemptUuid 每次用户提交新生成。 */
export function usageRevokeIdempotencyKey(usageId: string, attempt: string): string {
  return `hr:comptime:revoke:${usageId}:${attempt}`
}

/** string 参数读取（route 层校验后为 trim 过的 string 或 undefined）。 */
function asString(args: ActionArgs, key: string): string {
  return typeof args[key] === 'string' ? args[key] as string : ''
}

/**
 * 远端调用 → {status:'ready', data: payload} 直通投影；响应体里的稳定错误
 * envelope（`error.code`）与抛错路径同口径收敛为 reason 白名单（白名单外落
 * INTERNAL_ERROR），原文与动态数值不透传。
 */
async function passthrough(deps: HrHandlerDeps, action: string, args: Record<string, unknown>): Promise<HandlerPayload> {
  const tool = toolOf(action)
  const outcome = await deps.callTool(tool, args)
  const payload = outcome.structuredContent
  const data = payload !== null && typeof payload === 'object' ? payload as Record<string, unknown> : {}
  const envelope = data.error
  if (envelope !== null && typeof envelope === 'object') {
    const code = (envelope as { code?: unknown }).code
    const reason = stableOr(typeof code === 'string' ? code : '')
    throw new HrError(reason, `tool ${tool} returned an error envelope (${reason})`)
  }
  return { status: 'ready', data }
}

/** action → 冻结的工具名（ACTION_TOOL_MAP 对账后的唯一门面工具）。 */
function toolOf(action: string): string {
  const binding = ACTION_TOOL_MAP[action]
  if (binding === undefined || binding.tools[0] === undefined) {
    throw new HrError('HR_ROUTE_UNKNOWN_ACTION', `no tool bound for ${action}`)
  }
  return binding.tools[0]
}

/** 组装读 action 的工具参数：只透传 schema 收窄后的显式字段。 */
function toolArgs(args: ActionArgs): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(args)) {
    if (value !== undefined) out[key] = value
  }
  return out
}

/** 全量 action 处理器表（12 项；写 action 在此补 confirm 与幂等键）。 */
export function buildRouteHandlers(deps: HrHandlerDeps): Record<string, ActionHandler> {
  const handlers: Record<string, ActionHandler> = {
    'import.preview': async args => passthrough(deps, 'import.preview', toolArgs(args)),
    'import.commit': async args => {
      const previewToken = asString(args, 'previewToken')
      return passthrough(deps, 'import.commit', {
        previewToken,
        // 键由 previewToken 派生（§2.2）；confirm 由 Host 固定补 true。
        idempotencyKey: importCommitIdempotencyKey(previewToken),
        confirm: true,
      })
    },
    'import.batches.list': async args => passthrough(deps, 'import.batches.list', toolArgs(args)),
    'import.batch.get': async args => passthrough(deps, 'import.batch.get', toolArgs(args)),
    'employee.list': async args => passthrough(deps, 'employee.list', toolArgs(args)),
    'summary.list': async args => passthrough(deps, 'summary.list', toolArgs(args)),
    'ledger.list': async args => passthrough(deps, 'ledger.list', toolArgs(args)),
    'usage.register': async args => {
      const employeeId = asString(args, 'employeeId')
      const toolPayload: Record<string, unknown> = {
        employeeId,
        usageDate: asString(args, 'usageDate'),
        hours: args.hours,
      }
      const note = args.note
      if (typeof note === 'string' && note !== '') toolPayload.note = note
      if (args.dryRun === true) {
        // 只读路径：不补 confirm 与幂等键（实施单 §2.3）。
        toolPayload.dryRun = true
      } else {
        toolPayload.idempotencyKey = usageRegisterIdempotencyKey(employeeId, attemptUuid())
        toolPayload.confirm = true
      }
      return passthrough(deps, 'usage.register', toolPayload)
    },
    'usage.revoke': async args => {
      const usageId = asString(args, 'usageId')
      return passthrough(deps, 'usage.revoke', {
        usageId,
        reason: asString(args, 'reason'),
        idempotencyKey: usageRevokeIdempotencyKey(usageId, attemptUuid()),
        confirm: true,
      })
    },
    'usage.list': async args => passthrough(deps, 'usage.list', toolArgs(args)),
    'export': async args => passthrough(deps, 'export', toolArgs(args)),
    'audit.list': async args => passthrough(deps, 'audit.list', toolArgs(args)),
  }
  return handlers
}

/** 稳定码类型再导出（handler reason 槽的类型引用入口）。 */
export type { StableErrorCode }
