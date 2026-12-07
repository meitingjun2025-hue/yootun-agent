/** Workbench 面调用缝：caller 固定 `sysmgmt-workbench`、domain 固定 `hr`。 */
import { SysmgmtError } from './errors.ts'
export interface SysmgmtWorkbenchFace {
  callTool(caller: 'sysmgmt-workbench', domain: 'hr', name: string, args: unknown, signal?: AbortSignal): Promise<{ structuredContent: unknown; content: unknown }>
}
export const SYSMGMT_CALLER = 'sysmgmt-workbench' as const
export function createWorkbenchCaller(face: SysmgmtWorkbenchFace): (tool: string, args: Record<string, unknown>) => Promise<{ structuredContent: unknown; content: unknown }> {
  return async (tool, args) => {
    if (!tool.startsWith('workbench_hr_')) throw new SysmgmtError('SYSMGMT_TOOL_UNAVAILABLE', `tool "${tool}" is outside the hr group`)
    return face.callTool(SYSMGMT_CALLER, 'hr', tool, args)
  }
}
