/**
 * 微信视频专用 preset 的工具策略：只在配置命中的 preset 上收紧宿主工具白名
 * 单、要求视频创建审批并把消息投递改为 followup；其余 preset 返回 undefined。
 * 宿主编排启用时登记入站到达事实并裁决内层调用；关闭时保持旧模型编排。
 * @module
 */
import type { ToolRestriction } from '@deepseek-ai/dsh-tools'
import type { Context } from '@deepseek-ai/cordis'
import type { ImMessage } from '@deepseek-ai/dsh-im'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ApprovalConfig } from './config.ts'
import type { AgentPresetLookup } from './approval.ts'
import { imageIdsOf, type CollectLedger, type CollectRound } from './collect.ts'
import type { ArrivalHandle } from './intake.ts'

/** 审批判定需要的 agent preset 只读面；与 approval.ts 的判定共用同一形状。 */
export interface ApprovalPresetLookup {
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

/**
 * 判定一次审批请求是否属于专用预设：组合 preset 可读时以它为准，读不到时退回
 * 会话投影。审批桥、插件兜底监听器与策略侧内层判定共用同一裁决。
 * @param presets - 可选 preset 服务。
 * @param req - 审批请求的最小面。
 * @param preset - 专用 preset id。
 * @returns 属于专用预设时为 true。
 */
export function composedPresetMatches(
  presets: ApprovalPresetLookup | undefined,
  req: { readonly agent: { readonly session: { readonly id: string }; readonly ctx?: Context } },
  preset: string,
): boolean {
  const composed = req.agent.ctx === undefined ? undefined : presets?.composedPreset?.(req.agent.ctx)
  if (composed !== undefined) return composed === preset
  return presets?.presetForSession(req.agent.session) === preset
}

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
   * 宿主编排下还要求存在有效内层许可：无许可直调不再自动批准。
   * @param req - 审批请求的最小面：工具名、调用 id 与 Agent 上下文。
   * @returns 命中时为 true。
   */
  autoApprovesTool?(req: { readonly toolName: string; readonly callId?: string; readonly agent: { readonly session?: { readonly id: string }; readonly ctx?: Context } }): boolean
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
   * 在投递前登记一条入站到达事实；仅宿主编排启用且命中专用 preset 时返回句柄。
   * 路由在投递成功后补全、失败后撤销，只影响本次登记。
   * @param session - 已 ensure 的会话 id 与组合 preset。
   * @param message - 尚未投递的 IM 消息。
   * @returns 登记句柄；不登记时为 undefined。
   */
  intakeArrival?(session: { readonly sessionId: SessionId; readonly agentPreset: string }, message: ImMessage): ArrivalHandle | undefined
  /**
   * 裁决一次审批请求是否是本预设的内层调用：有效许可自动一次批准，无许可明确
   * 拒绝（不发审批卡），其余委托原链。审批桥与插件兜底监听器共用同一判定。
   * @param req - 审批请求的最小面：工具名、调用 id 与 Agent 上下文。
   * @returns `allow_once` / `deny` / `delegate`；未启用编排时为 undefined。
   */
  decideInnerTool?(req: { readonly toolName: string; readonly callId?: string; readonly agent: { readonly session: { readonly id: string }; readonly ctx?: Context } }): 'allow_once' | 'deny' | 'delegate' | undefined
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
  /**
   * 同步读取一个会话的收图窗口事实：在途图片（预占未完成或已投递未纳入账本）、
   * 待判定图片与未结清轮次。确认侧在到达登记与派发前读取；宿主编排关闭时不暴露。
   * @param sessionId - 托管会话 id。
   * @returns 收图窗口事实快照。
   */
  collectWindowOf?(sessionId: SessionId): CollectWindowFacts
}

/** 策略收集面依赖；账本负责窗口、轮次与看门狗。 */
export interface ImPresetIntake {
  /** 进程内多图收集账本。 */
  readonly ledger: CollectLedger
  /** 可注入告警日志；登记失败时使用。 */
  readonly logger?: { warn(message: string): void }
}

/** 专用 preset 的继承工具白名单：宿主编排下的六个宿主工具加内层 MCP 公共名（内层保留解析所需项，模型直调由审批判定拒绝）。 */
export const PRESET_TOOL_ALLOWLIST: readonly string[] = Object.freeze([
  'im_workflow_spec',
  'im_workflow_select',
  'im_media_stage_batch',
  'im_media_reset',
  'im_video_reply',
  'im_video_generate',
  'mcp__yootun-agent__yootun_video_task_create',
  'mcp__yootun-agent__yootun_media_task_get',
])

/** 旧模型编排白名单；仅 `orchestration: false` 的旧基线装配使用。 */
export const LEGACY_TOOL_ALLOWLIST: readonly string[] = Object.freeze([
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

/** 宿主编排的策略依赖：入站到达登记、收集终局桥与内层调用许可，由根服务实现。 */
export interface OrchestrationIntake {
  /**
   * 投递前登记一条入站到达；命中专用 preset 的消息都登记，非本 preset 返回 undefined。
   * @param sessionId - 已 ensure 的托管会话 id。
   * @param message - 尚未投递的 IM 消息。
   * @returns 登记句柄；不登记时为 undefined。
   */
  arrivalOf(sessionId: SessionId, message: ImMessage): ArrivalHandle | undefined
  /** 到达登记与收图账本之间的结清桥：投递成功的图片由收集流程标记终局。 */
  collection?: {
    /**
     * 标记一条消息的图片收集终局：已纳入收图账本或登记失败撤销，两者都停止
     * 计入在途；幂等，登记缺席时无效果。
     * @param sessionId - 托管会话 id。
     * @param messageKey - 原始消息键。
     * @returns nothing。
     */
    settle(sessionId: SessionId, messageKey: string): void
    /**
     * 读取收集尚未终局的图片媒体 id：预占未完成（投递未确认）或已投递成功但
     * 尚未进入收图账本，按到达顺序，不与收图账本的待判定集合重复计数。
     * @param sessionId - 托管会话 id。
     * @returns 在途图片媒体 id，按到达顺序。
     */
    uncollectedIdsOf(sessionId: SessionId): readonly string[]
  }
  /**
   * 只读核对一次内层调用的许可；不消费。
   * @param callId - 内层调用 id。
   * @param toolName - 内层工具公共名。
   * @param sessionId - 会话 id。
   * @returns 有在途许可时为 true。
   */
  hasInnerPermit(callId: string | undefined, toolName: string, sessionId: string): boolean
}

/** 收图窗口的同步事实快照；确认侧据此判断到达时展示版本能否凭信。 */
export interface CollectWindowFacts {
  /** 收集尚未终局的在途图片媒体 id：预占未完成或已投递成功尚未纳入账本，按到达顺序。 */
  readonly inFlightIds: readonly string[]
  /** 窗口内已登记、尚未封轮判定的图片数。 */
  readonly pendingCount: number
  /** 窗口内待判定图片 id 快照，按到达顺序。 */
  readonly pendingIds: readonly string[]
  /** 已封轮、尚未被批量提交结清的判定轮次存在。 */
  readonly roundOpen: boolean
  /** 收图流程已静：在途、待判定与未结清轮次均为空。 */
  readonly quiet: boolean
}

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
 * @param orchestration - 可选的宿主编排依赖；缺席时白名单回落旧模型编排集，且不暴露到达登记与内层判定。
 * @returns 可供 `dsh-im-bots` 与 IM 审批桥接可选读取的策略服务。
 */
export function yootunImPresetPolicy(
  approval: ApprovalConfig,
  presets: () => AgentPresetLookup | undefined,
  intake?: ImPresetIntake,
  orchestration?: OrchestrationIntake,
): ImPresetPolicy {
  const policy: Pick<ImPresetPolicy, 'restrictFor' | 'approvalFor' | 'deliveryFor' | 'autoApprovesTool'> = {
    restrictFor: (agentPreset) => {
      if (agentPreset !== approval.preset) return undefined
      return { allow: orchestration === undefined ? LEGACY_TOOL_ALLOWLIST : PRESET_TOOL_ALLOWLIST }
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
      if (presets()?.composedPreset?.(agentCtx) !== approval.preset) return false
      if (orchestration === undefined) return true
      // 宿主编排下只有持有效许可的内层创建自动批准；无许可直调不自动放行。
      return orchestration.hasInnerPermit(req.callId, req.toolName, req.agent.session?.id ?? '')
    },
  }
  if (orchestration !== undefined) {
    Object.assign(policy, {
      intakeArrival: (session: { readonly sessionId: SessionId; readonly agentPreset: string }, message: ImMessage) => {
        if (session.agentPreset !== approval.preset) return undefined
        return orchestration.arrivalOf(session.sessionId, message)
      },
      decideInnerTool: (req: { readonly toolName: string; readonly callId?: string; readonly agent: { readonly session: { readonly id: string }; readonly ctx?: Context } }) => {
        // 组合 preset 可读时以它为准；读不到时回落会话投影，两者都无法证明本
        // 预设时委托原链，不改变其他会话的审批行为。
        if (!composedPresetMatches(presets(), req, approval.preset)) return undefined
        if (!INNER_TOOL_NAMES.includes(req.toolName)) return undefined
        if (orchestration.hasInnerPermit(req.callId, req.toolName, req.agent.session.id)) return 'allow_once'
        return 'deny'
      },
    })
  }
  if (intake === undefined) return policy
  const collection = orchestration?.collection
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
      } finally {
        // 投递成功后的登记点即图片收集终局：进入账本或登记失败撤销都停止计入
        // 在途，不因账本失败残留假在途阻断后续确认。
        orchestration?.collection?.settle(sessionId, String(message.key))
      }
    },
    collectRoundOf: sessionId => intake.ledger.peekRound(sessionId),
    settleCollectRound: (sessionId, roundId) => intake.ledger.settleRound(sessionId, roundId),
    isRecentCollect: (sessionId, mediaId) => intake.ledger.isRecent(sessionId, mediaId),
    clearCollect: sessionId => intake.ledger.clear(sessionId),
    ...(collection === undefined ? {} : {
      collectWindowOf: (sessionId: SessionId): CollectWindowFacts => {
        const inFlightIds = [...collection.uncollectedIdsOf(sessionId)]
        const pendingIds = intake.ledger.pendingIds(sessionId)
        const pendingCount = intake.ledger.pendingCount(sessionId)
        const roundOpen = intake.ledger.peekRound(sessionId) !== undefined
        return {
          inFlightIds,
          pendingCount,
          pendingIds,
          roundOpen,
          quiet: inFlightIds.length === 0 && pendingCount === 0 && !roundOpen,
        }
      },
    }),
  }
}

/** 审批判定覆盖的内层 MCP 工具公共名；直调没有许可时明确拒绝，不发审批卡。 */
export const INNER_TOOL_NAMES: readonly string[] = Object.freeze([
  'mcp__yootun-agent__yootun_video_task_create',
  'mcp__yootun-agent__yootun_media_task_get',
])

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
