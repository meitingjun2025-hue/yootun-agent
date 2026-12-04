/**
 * Host action 实现（实施单 §3.4 冻结的 12 项，与 route.ts allowlist 同数）：
 * 参数校验（route 层）→ Workbench caller → MCP 错误信封收敛为 reason 白名单。
 * 写 action 的 `confirm` 由 Host 固定补 `true`（不暴露给浏览器）。幂等键分工
 * （§2.2）：`import.commit` 的键由 Host 自 `previewToken` 派生（每次预览一个
 * 键）；`usage.register` / `usage.revoke` 的键由浏览器在每次用户提交时生成并
 * 随请求传入（网络重试复用同一个），Host 按模板校验（前缀逐字、目标标识与
 * 入参逐字一致、attemptUuid 为 32 位小写 hex）后原样透传，服务端再校验；
 * `usage.register` 的 `dryRun=true` 走只读路径（不接受幂等键、不补 confirm）。
 * 全部 action 为一 action 一门面工具的纯转发，本插件不持有业务状态。
 * @module
 */
import { randomBytes } from 'node:crypto'
import { HrError, SERVER_ERROR_CODES, stableOr, type StableErrorCode } from './errors.ts'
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

/** 生成 32 位小写 hex 的 attemptUuid（§2.2 幂等键模板的尾段形态；attempt 的生成方是浏览器，Host 主路径不逐请求生成）。 */
export function attemptUuid(): string {
  return randomBytes(16).toString('hex')
}

/** import.commit 幂等键：由 previewToken 派生（每次预览一个键，实施单 §2.2）。 */
export function importCommitIdempotencyKey(previewToken: string): string {
  return `hr:comptime:import:${previewToken}`
}

/** usage.register 幂等键模板（生成方是浏览器；Host 只按 {@linkcode idempotencyKeyMatches} 校验后透传）。 */
export function usageRegisterIdempotencyKey(employeeId: string, attempt: string): string {
  return `hr:comptime:usage:${employeeId}:${attempt}`
}

/** usage.revoke 幂等键模板（生成方是浏览器；Host 只按 {@linkcode idempotencyKeyMatches} 校验后透传）。 */
export function usageRevokeIdempotencyKey(usageId: string, attempt: string): string {
  return `hr:comptime:revoke:${usageId}:${attempt}`
}

/** usage.register / usage.revoke 幂等键前缀（§2.2 模板，逐字匹配）。 */
const USAGE_KEY_PREFIX = 'hr:comptime:usage:'
const REVOKE_KEY_PREFIX = 'hr:comptime:revoke:'

/** attemptUuid 段形态：32 位小写 hex。 */
const ATTEMPT_PATTERN = /^[0-9a-f]{32}$/u

/**
 * 幂等键模板校验（实施单 §2.2）：前缀逐字匹配；键按前缀截取后以最后一个
 * `:` 切分，目标段与入参标识逐字相等、attempt 段为 32 位小写 hex。按段比较
 * 而非拼接动态正则，目标标识含正则元字符时行为不变。
 */
function idempotencyKeyMatches(key: string, prefix: string, targetId: string): boolean {
  if (!key.startsWith(prefix)) return false
  const rest = key.slice(prefix.length)
  const split = rest.lastIndexOf(':')
  if (split === -1) return false
  return rest.slice(0, split) === targetId && ATTEMPT_PATTERN.test(rest.slice(split + 1))
}

/** string 参数读取（route 层校验后为 trim 过的 string 或 undefined）。 */
function asString(args: ActionArgs, key: string): string {
  return typeof args[key] === 'string' ? args[key] as string : ''
}

/**
 * 错误信封 → {@link HrError}（返回体与连接器抛错两条路径共用的投影）：原始
 * 服务端码（`code`）命中 {@link SERVER_ERROR_CODES} 白名单时 reason 原样投影、
 * `detail` = 信封 `message`（服务端路径 A 的面向用户说明文字，实施单 §2.5，
 * 如缺失列名、可用余额），交 route 层受控投影；白名单外（含收敛
 * INTERNAL_ERROR）不带 `detail`，信封原文与动态数值不透传。`message` 为空白
 * 字符串视为没有。
 */
function hrErrorOfEnvelope(envelope: Record<string, unknown>, tool: string): HrError {
  const code = typeof envelope.code === 'string' ? envelope.code : ''
  const reason = stableOr(code)
  const message = typeof envelope.message === 'string' && envelope.message.trim() !== '' ? envelope.message : undefined
  const detail = (SERVER_ERROR_CODES as readonly string[]).includes(code) ? message : undefined
  return new HrError(reason, `tool ${tool} failed with an error envelope (${reason})`, detail)
}

/**
 * 连接器抛错 → 投影：真实链路上服务端业务失败由连接器投影为
 * WorkbenchMcpError(`workbench_call_failed`) 抛出、服务端稳定信封挂在
 * `payload`（tools 侧 isError + 安全错误信封）——`payload.error` 是信封、或
 * `payload` 本身就是信封（两种形态与 errors.ts `serverCodeOf` 同口径）时取
 * 信封交 {@linkcode hrErrorOfEnvelope} 转 HrError；连接器传输失败（超时 /
 * 网络 / 取消等）与其余错误原样返回，交 route 层 `safeCode` 投影，不带
 * `detail`。
 */
function businessFailureOr(error: unknown, tool: string): unknown {
  if (typeof error !== 'object' || error === null) return error
  const shape = error as { name?: unknown; code?: unknown; payload?: unknown }
  if (shape.name !== 'WorkbenchMcpError' || shape.code !== 'workbench_call_failed') return error
  const payload = shape.payload
  if (typeof payload !== 'object' || payload === null) return error
  const record = payload as Record<string, unknown>
  const nested = record.error
  const envelope = nested !== null && typeof nested === 'object'
    ? nested as Record<string, unknown>
    : typeof record.code === 'string' ? record : undefined
  return envelope === undefined ? error : hrErrorOfEnvelope(envelope, tool)
}

/**
 * 远端调用 → {status:'ready', data: payload} 直通投影；响应体里的稳定错误
 * envelope（`error.code`）与连接器抛错路径（服务端业务失败经连接器投影为
 * workbench_call_failed 抛出、信封在 `error.payload`）同口径收敛为 reason
 * 白名单（白名单外落 INTERNAL_ERROR），两条路径共用
 * {@linkcode hrErrorOfEnvelope} 的信封投影。
 */
async function passthrough(deps: HrHandlerDeps, action: string, args: Record<string, unknown>): Promise<HandlerPayload> {
  const tool = toolOf(action)
  let outcome: { structuredContent: unknown; content: unknown }
  try {
    outcome = await deps.callTool(tool, args)
  } catch (error: unknown) {
    throw businessFailureOr(error, tool)
  }
  const payload = outcome.structuredContent
  const data = payload !== null && typeof payload === 'object' ? payload as Record<string, unknown> : {}
  const envelope = data.error
  if (envelope !== null && typeof envelope === 'object') {
    throw hrErrorOfEnvelope(envelope as Record<string, unknown>, tool)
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

/** 全量 action 处理器表（12 项；写 action 在此补 confirm，幂等键按 §2.2 分工派生或校验透传）。 */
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
      const idempotencyKey = asString(args, 'idempotencyKey')
      if (args.dryRun === true) {
        // 只读路径：不接受幂等键、不补 confirm（实施单 §2.2/§2.3）。
        if (idempotencyKey !== '') {
          throw new HrError('HR_ROUTE_INVALID_REQUEST', 'usage.register with dryRun=true must not carry idempotencyKey')
        }
        toolPayload.dryRun = true
      } else {
        // 正式提交：键由浏览器生成传入（网络重试复用同一个），Host 校验模板后透传。
        if (!idempotencyKeyMatches(idempotencyKey, USAGE_KEY_PREFIX, employeeId)) {
          throw new HrError('HR_ROUTE_INVALID_REQUEST', `usage.register idempotencyKey must equal ${USAGE_KEY_PREFIX}{employeeId}:{attemptUuid}`)
        }
        toolPayload.idempotencyKey = idempotencyKey
        toolPayload.confirm = true
      }
      return passthrough(deps, 'usage.register', toolPayload)
    },
    'usage.revoke': async args => {
      const usageId = asString(args, 'usageId')
      const idempotencyKey = asString(args, 'idempotencyKey')
      if (!idempotencyKeyMatches(idempotencyKey, REVOKE_KEY_PREFIX, usageId)) {
        throw new HrError('HR_ROUTE_INVALID_REQUEST', `usage.revoke idempotencyKey must equal ${REVOKE_KEY_PREFIX}{usageId}:{attemptUuid}`)
      }
      return passthrough(deps, 'usage.revoke', {
        usageId,
        reason: asString(args, 'reason'),
        idempotencyKey,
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
