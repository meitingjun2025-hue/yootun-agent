/**
 * Workbench 面调用缝：本插件对 `ctx.yootunWorkbench` 的窄化接口（caller 固定
 * `xhs-workbench`、domain 固定 `xhs`，由连接器域门限制到 xhs 域）。测试以假 face
 * 替换。采集入库编排（runner/ingest）经 {@linkcode createWorkbenchCaller} 得到
 * 三参调用通道；某 action 可触达的工具全集由 route.ts 的 ACTION_TOOL_MAP 冻结
 * 并在 host 测试对账。
 * @module
 */
import { XhsError } from './errors.ts'
import type { ToolCallOutcome } from '@yootun/dsh-workbench-mcp'

/** xhs 工作台可用的 Workbench 调用面。 */
export interface XhsWorkbenchFace {
  /**
   * Call one whitelisted Workbench tool.
   * @param name - tool name (`workbench_xhs_*` whitelist enforced by the connector).
   * @param args - tool arguments (server contract).
   * @param signal - cancellation signal.
   * @returns the tool outcome with `structuredContent`.
   */
  callTool(caller: 'xhs-workbench', domain: 'xhs', name: string, args: unknown, signal?: AbortSignal): Promise<ToolCallOutcome>
}

/** xhs 工作台的固定 caller 身份（workbench-mcp 域门按它限制到 xhs 域）。 */
export const XHS_CALLER = 'xhs-workbench' as const

/**
 * Build one Workbench caller bound to this Host's identity（三参通道：工具名
 * 前缀校验后投到 `ctx.yootunWorkbench.callTool` 的 xhs 域）。
 * @param face - the shared Workbench MCP connector (`ctx.yootunWorkbench`).
 * @returns a caller that projects one tool call onto the xhs-workbench identity.
 * @throws {XhsError} `XHS_TOOL_UNAVAILABLE` for a tool outside the xhs group.
 */
export function createWorkbenchCaller(face: XhsWorkbenchFace): (tool: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<{ structuredContent: unknown; content: unknown }> {
  return async (tool, args, signal) => {
    if (!tool.startsWith('workbench_xhs_')) {
      throw new XhsError('XHS_TOOL_UNAVAILABLE', `tool "${tool}" is outside the xhs group`)
    }
    return face.callTool(XHS_CALLER, 'xhs', tool, args, signal)
  }
}
