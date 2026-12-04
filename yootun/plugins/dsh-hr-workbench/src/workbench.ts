/**
 * Workbench 面调用缝：本插件对 `ctx.yootunWorkbench` 的窄化接口（caller 固定
 * `hr-workbench`、domain 固定 `hr`，由连接器域门限制到 hr 域）。HR 全部 action
 * 均为一 action 一门面工具的纯转发（route.ts ACTION_TOOL_MAP 冻结并在 host
 * 测试对账）；WorkbenchMcpError 由 errors.ts `safeCode` 投影，服务端稳定
 * envelope 原样保留、原文不透传。测试以假 face 替换。
 * @module
 */
import { HrError } from './errors.ts'

/** `ctx.yootunWorkbench` 的结构子集（测试注入面；与 Workbench MCP Service 同形）。 */
export interface HrWorkbenchFace {
  /**
   * Call one whitelisted Workbench tool.
   * @param caller - the calling Host's identity.
   * @param domain - the tool's group.
   * @param name - exact tool name.
   * @param args - tool arguments.
   * @param signal - caller cancellation.
   * @returns the tool's output projection.
   */
  callTool(caller: 'hr-workbench', domain: 'hr', name: string, args: unknown, signal?: AbortSignal): Promise<{ structuredContent: unknown; content: unknown }>
}

/** HR 工作台的固定 caller 身份（workbench-mcp 域门按它限制到 hr 域）。 */
export const HR_CALLER = 'hr-workbench' as const

/**
 * Build one Workbench caller bound to this Host's identity（两参通道：工具名
 * 前缀校验后投到 `ctx.yootunWorkbench.callTool` 的 hr 域）。
 * @param face - the shared Workbench MCP connector (`ctx.yootunWorkbench`).
 * @returns a caller that projects one tool call onto the hr-workbench identity.
 * @throws {HrError} `HR_TOOL_UNAVAILABLE` for a tool outside the hr group.
 */
export function createWorkbenchCaller(face: HrWorkbenchFace): (tool: string, args: Record<string, unknown>) => Promise<{ structuredContent: unknown; content: unknown }> {
  return async (tool, args) => {
    if (!tool.startsWith('workbench_hr_')) {
      throw new HrError('HR_TOOL_UNAVAILABLE', `tool "${tool}" is outside the hr group`)
    }
    return face.callTool(HR_CALLER, 'hr', tool, args)
  }
}
