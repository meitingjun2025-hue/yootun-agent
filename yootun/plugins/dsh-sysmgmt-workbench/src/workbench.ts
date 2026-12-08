/** Workbench 面调用缝：caller 固定 `sysmgmt-workbench`，domain 取自 action 的工具绑定（`hr` / `im` / `media`）。 */
import { SysmgmtError } from './errors.ts'

/** 本页可达的 Workbench 域（与 dsh-workbench-mcp `CALLER_DOMAINS['sysmgmt-workbench']` 一致）。 */
export type SysmgmtDomain = 'hr' | 'im' | 'media'

export interface SysmgmtWorkbenchFace {
  callTool(caller: 'sysmgmt-workbench', domain: SysmgmtDomain, name: string, args: unknown, signal?: AbortSignal): Promise<{ structuredContent: unknown; content: unknown }>
}
export const SYSMGMT_CALLER = 'sysmgmt-workbench' as const

/** 工具名必须以 `workbench_<domain>_` 开头；跨域工具在到达 MCP 前拒绝。 */
export function createWorkbenchCaller(face: SysmgmtWorkbenchFace): (tool: string, domain: SysmgmtDomain, args: Record<string, unknown>) => Promise<{ structuredContent: unknown; content: unknown }> {
  return async (tool, domain, args) => {
    if (!tool.startsWith(`workbench_${domain}_`)) throw new SysmgmtError('SYSMGMT_TOOL_UNAVAILABLE', `tool "${tool}" is outside the ${domain} group`)
    return face.callTool(SYSMGMT_CALLER, domain, tool, args)
  }
}
