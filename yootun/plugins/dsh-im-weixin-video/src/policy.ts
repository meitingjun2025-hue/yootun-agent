/**
 * 微信视频专用 preset 的工具策略：只在配置命中的 preset 上收紧宿主工具白名
 * 单、要求视频创建审批并把消息投递改为 followup；其余 preset 返回 undefined。
 * @module
 */
import type { ToolRestriction } from '@deepseek-ai/dsh-tools'
import type { ApprovalConfig } from './config.ts'

/** dsh-im-bots 可选消费的策略服务契约。 */
export interface ImPresetPolicy {
  /**
   * 读取一个 preset 的继承工具限制。
   * @param agentPreset - 会话组合中的 preset id。
   * @returns 命中专用 preset 时返回白名单，否则 undefined。
   */
  restrictFor(agentPreset: string): ToolRestriction | undefined
  /**
   * 读取一个 preset 的路由审批策略。
   * @param agentPreset - 会话组合中的 preset id。
   * @returns 命中专用 preset 时返回 ask，否则 undefined。
   */
  approvalFor(agentPreset: string): 'inherit' | 'ask' | 'never' | undefined
  /**
   * 读取一个 preset 的消息投递方式。
   * @param agentPreset - 会话组合中的 preset id。
   * @returns 命中专用 preset 时返回 followup，否则 undefined。
   */
  deliveryFor?(agentPreset: string): 'steer' | 'followup' | 'inject' | undefined
}

/** 专用 preset 的继承工具白名单：工作流与包装宿主工具加内部 MCP 公共名。 */
export const PRESET_TOOL_ALLOWLIST: readonly string[] = Object.freeze([
  'im_workflow_spec',
  'im_video_prompt',
  'im_media_stage',
  'im_media_upload',
  'im_wait',
  'im_send_video_from_url',
  'im_video_task_create',
  'mcp__yootun-agent__yootun_video_task_create',
  'mcp__yootun-agent__yootun_media_task_get',
])

/**
 * 合并继承工具限制：allow 取交集，deny 取并集；两边都缺省时不产生空限制。
 * 与 `dsh-im-bots/src/registry.ts` 的导出保持同一语义，避免新包反向依赖该插件。
 * @param base - 会话组合已有的继承限制。
 * @param extra - 策略新增的继承限制。
 * @returns 合并后的限制；无任一限制时为 undefined。
 */
export function mergeRestriction(
  base: ToolRestriction | undefined,
  extra: ToolRestriction | undefined,
): ToolRestriction | undefined {
  if (base === undefined && extra === undefined) return undefined
  if (base === undefined) return extra
  if (extra === undefined) return base
  const allow = base.allow === undefined
    ? extra.allow
    : extra.allow === undefined
      ? base.allow
      : base.allow.filter(name => extra.allow?.includes(name) === true)
  const deny = [...new Set([...(base.deny ?? []), ...(extra.deny ?? [])])]
  return {
    ...(allow === undefined ? {} : { allow }),
    ...(deny.length === 0 ? {} : { deny }),
  }
}

/**
 * 创建专用 preset 策略服务。
 * @param approval - 插件配置中的 preset 与审批目标。
 * @returns 可供 `dsh-im-bots` 可选读取的策略服务。
 */
export function yootunImPresetPolicy(approval: ApprovalConfig): ImPresetPolicy {
  return {
    restrictFor: (agentPreset) => {
      if (agentPreset !== approval.preset) return undefined
      return { allow: PRESET_TOOL_ALLOWLIST }
    },
    approvalFor: (agentPreset) => {
      return agentPreset === approval.preset ? 'ask' : undefined
    },
    deliveryFor: (agentPreset) => {
      return agentPreset === approval.preset ? 'followup' : undefined
    },
  }
}
