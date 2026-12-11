/**
 * 微信视频专用 preset 的工具策略：只在配置命中的 preset 上收紧宿主工具白名
 * 单、要求视频创建审批并把消息投递改为 followup；其余 preset 返回 undefined。
 * @module
 */
import type { ToolRestriction } from '@deepseek-ai/dsh-tools'
import type { Context } from '@deepseek-ai/cordis'
import type { ImMessage } from '@deepseek-ai/dsh-im'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ApprovalConfig } from './config.ts'
import type { AgentPresetLookup } from './approval.ts'
import { imageIdsOf, type CollectLedger, type CollectRound } from './collect.ts'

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
  /**
   * 判断一次审批请求是否命中专用 preset 的自动批准。
   * IM 审批桥接在发卡前调用它；本服务是自动批准的唯一判定点，桥接与兜底监听器共用。
   * @param req - 审批请求的最小面：工具名与 Agent 上下文。
   * @returns 命中时为 true。
   */
  autoApprovesTool?(req: { readonly toolName: string; readonly agent: { readonly ctx?: Context } }): boolean
  /**
   * 决定一条待投递消息进入静默收集还是照常投递；非视频 preset 不产生副作用。
   * @param session - 已 ensure 的会话 id 与组合 preset。
   * @param message - 尚未投递的 IM 消息。
   * @returns collect 或 deliver。
   */
  intakeModeFor?(
    session: { readonly sessionId: SessionId; readonly agentPreset: string },
    message: ImMessage,
  ): Promise<'collect' | 'deliver'>
  /**
   * 在图片消息成功写入会话 inbox 后登记媒体 id；实现不得向调用方抛错。
   * @param sessionId - 托管会话 id。
   * @param message - 已投递的图片消息。
   * @returns nothing。
   */
  intakeCollected?(sessionId: SessionId, message: ImMessage): Promise<void>
  /**
   * 只读读取最早一个待模型批量提交的轮次。
   * @param sessionId - 托管会话 id。
   * @returns 队首轮次，或 undefined。
   */
  collectRoundOf?(sessionId: SessionId): CollectRound | undefined
  /**
   * 消费队首轮次；其他轮次 id 不产生变更。
   * @param sessionId - 托管会话 id。
   * @param roundId - 待消费轮次标识。
   * @returns nothing。
   */
  settleCollectRound?(sessionId: SessionId, roundId: string): void
  /**
   * 判断媒体 id 是否属于当前或最近一个未完全空闲的收集周期。
   * @param sessionId - 托管会话 id。
   * @param mediaId - 图片媒体 id。
   * @returns 是本轮新图时为 true。
   */
  isRecentCollect?(sessionId: SessionId, mediaId: string): boolean
  /**
   * 丢弃会话的窗口、轮次与新图记录。
   * @param sessionId - 托管会话 id。
   * @returns nothing。
   */
  clearCollect?(sessionId: SessionId): void
}

/** 策略收集面依赖；账本负责窗口、轮次与看门狗。 */
export interface ImPresetIntake {
  /** 进程内多图收集账本。 */
  readonly ledger: CollectLedger
  /** 可注入告警日志；登记失败时使用。 */
  readonly logger?: { warn(message: string): void }
}

/** 专用 preset 的继承工具白名单：工作流与包装宿主工具加内部 MCP 公共名。 */
export const PRESET_TOOL_ALLOWLIST: readonly string[] = Object.freeze([
  'im_workflow_spec',
  'im_workflow_select',
  'im_video_prompt',
  'im_media_stage',
  'im_media_stage_batch',
  'im_media_reset',
  'im_media_upload',
  'im_generating_notice',
  'im_summary_send',
  'im_guide_image',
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
 * @param presets - 读取 agent preset 服务的 thunk；自动批准按 Agent 当前组合判定。
 * @param intake - 可选的多图收集依赖；缺席时不暴露任何收集面成员。
 * @returns 可供 `dsh-im-bots` 与 IM 审批桥接可选读取的策略服务。
 */
export function yootunImPresetPolicy(
  approval: ApprovalConfig,
  presets: () => AgentPresetLookup | undefined,
  intake?: ImPresetIntake,
): ImPresetPolicy {
  const policy: Pick<ImPresetPolicy, 'restrictFor' | 'approvalFor' | 'deliveryFor' | 'autoApprovesTool'> = {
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
    autoApprovesTool: (req) => {
      if (req.toolName !== approval.toolName) return false
      const agentCtx = req.agent.ctx
      if (agentCtx === undefined) return false
      return presets()?.composedPreset?.(agentCtx) === approval.preset
    },
  }
  if (intake === undefined) return policy
  return {
    ...policy,
    intakeModeFor: async (session, message) => {
      if (session.agentPreset !== approval.preset) return 'deliver'
      const ids = imageIdsOf(message)
      if (ids.length === 0) await intake.ledger.flush(session.sessionId)
      return ids.length === 0 ? 'deliver' : 'collect'
    },
    intakeCollected: async (sessionId, message) => {
      try {
        await registerCollected(intake.ledger, sessionId, message)
      } catch (error: unknown) {
        intake.logger?.warn(`yootun-im-weixin-video: collect intake failed: ${error instanceof Error ? error.name : 'UnknownError'}`)
      }
    },
    collectRoundOf: sessionId => intake.ledger.peekRound(sessionId),
    settleCollectRound: (sessionId, roundId) => intake.ledger.settleRound(sessionId, roundId),
    isRecentCollect: (sessionId, mediaId) => intake.ledger.isRecent(sessionId, mediaId),
    clearCollect: sessionId => intake.ledger.clear(sessionId),
  }
}

/**
 * 把已写入 inbox 的图片登记进账本。
 * @param ledger - 进程内收集账本。
 * @param sessionId - 托管会话 id。
 * @param message - 已投递的图片消息。
 * @returns nothing。
 */
async function registerCollected(
  ledger: CollectLedger,
  sessionId: SessionId,
  message: ImMessage,
): Promise<void> {
  const ids = imageIdsOf(message)
  ledger.record(sessionId, message.chat.key, ids, message)
}
