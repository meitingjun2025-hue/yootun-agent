/**
 * 专用 preset 的视频任务自动批准：只匹配配置中的公共工具名与会话 preset，
 * 其他审批请求一律 next() 委托，不扩大放行面。
 * @module
 */
import type { ApprovalOutcome, ApprovalRequestEvent } from '@deepseek-ai/dsh-user-approval/types'
import { Context } from '@deepseek-ai/cordis'
import type { ApprovalConfig } from './config.ts'

/** 自动批准需要的 agent preset 只读面。 */
export interface AgentPresetLookup {
  /**
   * 读取会话已记录的 preset。
   * @param session - 审批请求所属会话。
   * @returns preset id，或 null。
   */
  presetForSession(session: { readonly id: string }): string | null
  /**
   * 读取 Agent 当前组合的 preset。托管会话经 `presets.mount` 挂载，不写
   * `agent-preset/selected` 投影，`presetForSession` 对它恒为 null。
   * @param ctx - Agent 上下文。
   * @returns 组合中的 preset id，或 undefined。
   */
  composedPreset?(ctx: Context): string | undefined
}

/** 自动批准监听器需要的宿主上下文子集。 */
export interface AutoApprovalContext {
  /** 可选读取 agent preset 服务。 */
  get(name: 'agentPresets'): AgentPresetLookup | undefined
  /** 注册审批瀑布监听器，返回 scope 卸载时执行的 disposer。 */
  on(
    event: 'approval/request',
    listener: (req: ApprovalRequestEvent, next: () => Promise<ApprovalOutcome>) => Promise<ApprovalOutcome>,
    options?: { prepend?: boolean; global?: boolean },
  ): () => void
  /** 可选诊断日志。 */
  logger?: { info(message: string, ...values: unknown[]): void; warn(message: string, ...values: unknown[]): void }
  /** [DIAG-TEMP] 派发侧探针读取事件表；定位完成后移除。 */
  events?: { _hooks: Record<string, { global?: boolean; ctx?: unknown }[]> }
}

/** 自动批准判定只需工具名与会话身份；真实审批事件结构兼容该最小面。 */
export interface AutoApprovalRequest {
  /** ToolRuntime 公共工具名。 */
  readonly toolName: string
  /** 审批请求所属会话。 */
  readonly agent: { readonly session: { readonly id: string }; readonly ctx?: Context }
}

/**
 * 判断一次审批请求是否命中专用 preset 和视频创建工具；preset 以 Agent 当前组合为准，
 * 组合不可读时才退回 session 投影。
 * @param presets - 可选 preset 服务。
 * @param req - 审批请求。
 * @param config - preset 与工具目标。
 * @returns 命中自动批准条件时为 true。
 */
function matches(
  presets: AgentPresetLookup | undefined,
  req: AutoApprovalRequest,
  config: ApprovalConfig,
): boolean {
  if (req.toolName !== config.toolName) return false
  const composed = req.agent.ctx === undefined ? undefined : presets?.composedPreset?.(req.agent.ctx)
  if (composed !== undefined) return composed === config.preset
  return presets?.presetForSession(req.agent.session) === config.preset
}

/**
 * 判定一次审批请求的结果；未命中专用 preset 时调用方必须继续 `next()`。
 * @param presets - 可选 preset 服务。
 * @param req - 审批请求最小面。
 * @param config - preset 与工具目标。
 * @param next - 官方审批链的剩余应答者。
 * @returns `allowed-once` 或委托结果。
 */
export async function decideAutoApproval(
  presets: AgentPresetLookup | undefined,
  req: AutoApprovalRequest,
  config: ApprovalConfig,
  next: () => Promise<ApprovalOutcome>,
): Promise<ApprovalOutcome> {
  if (!matches(presets, req, config)) return next()
  return 'allowed-once'
}

/**
 * 注册自动批准瀑布监听器，作为 IM 审批桥接缺席时的兜底。`approval/request` 以
 * `scopeTarget(agent, agent)` 派发，根级监听器必须以 `global` 绕过其 filter。
 * 不使用 `prepend`：桥接在场时它先认领请求并在发卡前咨询
 * `yootunImPresetPolicy.autoApprovesTool`，本监听器排在它之后不会被执行；桥接缺席时
 * 本监听器先于官方应答者注册，仍是第一个被咨询的 answerer。
 * @param ctx - 宿主插件上下文。
 * @param config - 专用 preset 与 MCP 公共工具名。
 * @returns 监听器 disposer；真实 Cordis scope 还会自动清理本次 effect。
 */
export function registerAutoApproval(ctx: AutoApprovalContext, config: ApprovalConfig): () => void {
  return ctx.on('approval/request', async (req, next) => {
    const presets: AgentPresetLookup | undefined = ctx.get('agentPresets')
    const outcome = await decideAutoApproval(presets, req, config, next)
    if (outcome !== 'allowed-once') return outcome
    ctx.logger?.info(
      'yootun-im-weixin-video: auto-approved video task; preset=%s, tool=%s, sessionId=%s',
      config.preset,
      config.toolName,
      String(req.agent.session.id),
    )
    return 'allowed-once'
  }, { global: true })
}
