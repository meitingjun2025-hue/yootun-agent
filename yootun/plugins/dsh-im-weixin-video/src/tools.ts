/**
 * 微信视频工作流工具装配：W1/W2/W3 宿主工具负责收图、上传、轮询与发送；
 * `im_video_task_create` 包装内部 MCP 创建工具并自动附加当前微信机器人 ID。
 * @module
 */
import { publishToSession, writableChat } from './session-chat.ts'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { Context } from '@deepseek-ai/cordis'
import { h } from '@deepseek-ai/cordis-plugin-im-core'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ContentBlock, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { FileSystem } from '@deepseek-ai/dsh-fs'
import type { Session } from '@deepseek-ai/dsh-session'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ImApi, ImChatKey, ImMediaFileItem, ImMessage, ImSessionRecord } from '@deepseek-ai/dsh-im'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { ToolBatchInput, ToolBatchResult, ToolExecutionResult, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { ToolsConfig } from './config.ts'
import { MediaWorkflowError, messageOf, type MediaWorkflowErrorCode } from './errors.ts'
import { createFailureReply, failureCodeOf } from './failure-reasons.ts'
import type { ResolvedWorkflow, WorkflowVersionChoice } from './workflow.ts'
import { listWorkflowVersions, resolveWorkflow } from './workflow.ts'
import { readStaged, removeStaged, stageMedia, StagingIndex, type ReadStagedResult, type StagingLimits } from './stage.ts'
import type { CollectRound } from './collect.ts'
import { uploadStaged } from './upload.ts'
import type { TosPutOptions, TosWorkbenchFace } from './tos-shared.ts'
import { sendVideoFromUrl, sendVideoPublishChecked, type SandboxExecutionPolicy, type SendVideoLimits } from './send-video.ts'
import { waitSeconds, type WaitLimits } from './wait.ts'
import { WeixinVideoOps, draftOwnerKeyOf, type InnerExecutor } from './generation.ts'
import { deliveredOf, type DeliveryIdentity, type PartOutcome } from './delivery.ts'
import { LatencyScenes } from './timing.ts'
import { payloadDigestOf, sessionOwnershipOf, type DeliveryPartKind, type OperationOwnership, type OperationRecord } from './operation-store.ts'
import { isReadyForSummary, renderSummaryOf, type SessionDraft } from './draft.ts'
import type { DraftRecoveryPorts } from './draft-recovery.ts'
import { exclusiveBatchOf, readTurnEvidence, settleBatchOf, type TurnEvidence } from './turn-evidence.ts'
import { homeChatUserOf, relayUserMessageIdOf, sessionIdentityOf, soleWritableHomeChatOf, weixinBotIdOfChat, type ArrivalIdentity, type ArrivalRecord, type RelayClaimRejection, type SessionIdentity } from './intake.ts'
import type { CollectWindowFacts } from './policy.ts'
import {
  DISPATCH_NOT_CANCELLABLE_TEXT,
  DRAFT_CANCELLED_TEXT,
  GUIDE_TEXT,
  missingListText,
  ordinalizeMediaRefs,
  SUBMISSION_UNCERTAIN_TEXT,
  SUMMARY_CONFIRM_LINE,
} from './replies.ts'

/** 内部创建视频任务的 MCP 公共工具名。 */
export const MCP_VIDEO_TASK_CREATE_TOOL = 'mcp__yootun-agent__yootun_video_task_create'

/** W1/W2 工具当前可能返回的错误码。 */
type WorkflowToolErrorCode = Extract<
  MediaWorkflowErrorCode,
  'workflow_not_configured' | 'workflow_invalid' | 'prompt_empty' | 'im_bot_unresolved' | 'media_not_found' | 'media_expired' | 'media_too_large' | 'media_unsupported' | 'stage_failed' | 'staged_not_found' | 'staged_expired' | 'upload_failed' | 'uploader_not_configured' | 'wait_invalid' | 'wait_aborted' | 'video_too_large' | 'download_failed' | 'send_refused'
>

/** 按工具子面收窄的稳定错误投影。 */
export interface WorkflowToolError<C extends WorkflowToolErrorCode = WorkflowToolErrorCode> {
  /** 失败标记。 */
  ok: false
  /** 稳定错误体。 */
  error: { code: C; message: string }
}

/** W1 只读工具允许的错误码。 */
type ReadOnlyToolError = WorkflowToolError<Extract<WorkflowToolErrorCode, 'workflow_not_configured' | 'workflow_invalid' | 'prompt_empty'>>

/** W2 暂存与上传工具允许的错误码。 */
type MediaToolError = WorkflowToolError<Extract<WorkflowToolErrorCode, 'workflow_invalid' | 'media_not_found' | 'media_expired' | 'media_too_large' | 'media_unsupported' | 'stage_failed' | 'staged_not_found' | 'staged_expired' | 'upload_failed' | 'uploader_not_configured'>>

/** W3 等待工具允许的错误码。 */
type WaitToolError = WorkflowToolError<Extract<WorkflowToolErrorCode, 'wait_invalid' | 'wait_aborted'>>

/** `im_generating_notice` 的稳定错误；只覆盖输入非法与会话定位失败，送达失败不进错误码。 */
type NoticeDeliveryToolError = WorkflowToolError<Extract<WorkflowToolErrorCode, 'workflow_invalid'>>

/**
 * 把生成中提示的输入与定位异常收敛为它唯一的稳定码。
 * @param error - 入参或会话定位异常。
 * @returns `workflow_invalid` 稳定输出。
 */
function noticeDeliveryFailureOf(): NoticeDeliveryToolError {
  return { ok: false, error: { code: 'workflow_invalid', message: messageOf('workflow_invalid') } }
}

/** W3 发送工具允许的错误码。 */
type SendVideoToolError = WorkflowToolError<Extract<WorkflowToolErrorCode, 'video_too_large' | 'download_failed' | 'upload_failed' | 'send_refused'>>

/** `im_workflow_spec` 的成功输出。 */
export interface WorkflowSpecSuccess {
  /** 成功标记。 */
  ok: true
  /** 当前版本、步骤与默认参数。 */
  version: {
    id: string
    name: string
    steps: { index: number; key: string; label: string; hint: string }[]
    defaults: {
      duration: number
      resolution: string
      ratio: string
      generateAudio: boolean
      watermark: boolean
    }
  }
  /** 配置内全部可选版本，供模型向用户列出模板。 */
  versions: WorkflowVersionChoice[]
  /** 宿主编排下的精简草稿状态；旧装配缺席。 */
  snapshot?: DraftSnapshot
}

/** 草稿整份快照：候选、未用图、失败图与展示号都可回指，模型据此继续判图。 */
export interface DraftSnapshot {
  /** 草稿内容版本。 */
  revision: number
  /** 已完整展示的版本。 */
  shownRevision?: number
  /** 当前生效模板 id（未显式选择时为默认版本）。 */
  versionId: string
  /** 已整理角度到展示号的映射。 */
  staged: Record<string, number>
  /** 已选槽位，带可回指媒体 id 与展示号。 */
  slots: { angle: string; mediaId: string; ordinal: number }[]
  /** 尚缺角度。 */
  missing: string[]
  /** 分组模板当前接收的角度键；空数组表示所有组已收齐。 */
  collecting?: string[]
  /** 同角度多候选；候选未决时不可确认。 */
  candidates: { angle: string; ids: { id: string; ordinal: number }[] }[]
  /** 未使用图片与模型画面描述。 */
  unassigned: { id: string; ordinal: number; looksLike: string }[]
  /** 读取失败图片的展示号。 */
  failed: { ordinal: number }[]
  /** 车型/车色/徽标一致性提醒。 */
  notices: string[]
  /** 是否已有等待确认的展示版本。 */
  pendingConfirmation: boolean
  /** 能否进入汇总展示；false 时看 missing/candidates/unassigned/failed 找阻断原因。 */
  ready: boolean
}

/** `im_video_prompt` 的成功输出。 */
export interface WorkflowPromptSuccess {
  /** 成功标记。 */
  ok: true
  /** 提示词原文。 */
  prompt: string
}

/** `im_workflow_select` 的成功输出。 */
export interface WorkflowSelectSuccess {
  /** 成功标记。 */
  ok: true
  /** 选择后生效的版本、步骤与默认参数。 */
  version: WorkflowSpecSuccess['version']
  /** 配置内全部可选版本。 */
  versions: WorkflowVersionChoice[]
}

/** `im_workflow_select` 的稳定错误；只覆盖入参与版本定位失败。 */
export type WorkflowSelectError = WorkflowToolError<'workflow_invalid'>

/** `im_media_stage` 的成功输出。 */
export interface MediaStageSuccess {
  /** 成功标记。 */
  ok: true
  /** 服务端暂存标识。 */
  stagedId: string
  /** 字节数。 */
  size: number
  /** 图片 MIME。 */
  contentType: string
  /** 平台展示名。 */
  name?: string
}

/** 一个角度当前对应的暂存项。 */
export interface AngleSlot {
  /** 服务端生成的暂存标识。 */
  readonly stagedId: string
  /** 占据该角度的图片媒体 id。 */
  readonly mediaId: string
}

/** 按托管会话隔离的角度映射仓库。 */
export class SessionAngleMaps {
  readonly #maps = new Map<string, Map<string, AngleSlot>>()

  /**
   * 取用一个会话自己的角度映射；缺席时创建空映射。
   * @param sessionId - 托管会话 id。
   * @returns 该会话可读写的角度映射。
   */
  of(sessionId: string): Map<string, AngleSlot> {
    const existing = this.#maps.get(sessionId)
    if (existing !== undefined) return existing
    const angles = new Map<string, AngleSlot>()
    this.#maps.set(sessionId, angles)
    return angles
  }

  /**
   * 回收除当前会话外已经没有 IM 会话记录的映射；当前映射保留。
   * @param currentSessionId - 正在执行工具调用的托管会话 id。
   * @param hasRecord - 判断一个会话 id 是否仍有 IM 会话记录。
   * @returns nothing。
   */
  recycleAbsent(currentSessionId: string, hasRecord: (sessionId: string) => boolean): void {
    for (const [sessionId] of this.#maps) {
      if (sessionId !== currentSessionId && !hasRecord(sessionId)) this.#maps.delete(sessionId)
    }
  }
}

/** 按托管会话隔离的模板选择仓库；未选择的会话回落默认版本。 */
export class SessionWorkflowSelections {
  readonly #selections = new Map<string, string>()

  /**
   * 读取一个会话已选择的版本 id。
   * @param sessionId - 托管会话 id。
   * @returns 版本 id；未选择时为 undefined。
   */
  of(sessionId: string): string | undefined {
    return this.#selections.get(sessionId)
  }

  /**
   * 记录一个会话选择的版本 id。
   * @param sessionId - 托管会话 id。
   * @param versionId - 版本 id。
   * @returns nothing。
   */
  set(sessionId: string, versionId: string): void {
    this.#selections.set(sessionId, versionId)
  }

  /**
   * 回收除当前会话外已经没有 IM 会话记录的选择；当前选择保留。
   * @param currentSessionId - 正在执行工具调用的托管会话 id。
   * @param hasRecord - 判断一个会话 id 是否仍有 IM 会话记录。
   * @returns nothing。
   */
  recycleAbsent(currentSessionId: string, hasRecord: (sessionId: string) => boolean): void {
    for (const [sessionId] of this.#selections) {
      if (sessionId !== currentSessionId && !hasRecord(sessionId)) this.#selections.delete(sessionId)
    }
  }
}

/** 批量工具读取的收集面；成员与策略服务的收集面同名同签名。 */
export interface MediaCollectFace {
  /** 只读读取队首轮次。 */
  collectRoundOf?(sessionId: SessionId): CollectRound | undefined
  /** 消费队首轮次。 */
  settleCollectRound?(sessionId: SessionId, roundId: string): void
  /** 判断媒体 id 是否属于本轮新图。 */
  isRecentCollect?(sessionId: SessionId, mediaId: string): boolean
  /** 丢弃未判定轮次与新图记录。 */
  clearCollect?(sessionId: SessionId): void
  /** 同步读取一个会话的收图窗口事实；编排根服务未挂时缺席。 */
  collectWindowOf?(sessionId: SessionId): CollectWindowFacts
}

/** 批量暂存中的候选冲突。 */
export interface MediaStageBatchConflict {
  /** 冲突目标角度。 */
  readonly angle: string
  /** 冲突种类。 */
  readonly reason: 'batch' | 'occupied' | 'assigned'
  /** 本批提交的相关媒体 id，按提交顺序。 */
  readonly ids: string[]
  /** 目标角度当前占据者的媒体 id。 */
  readonly current?: string
}

/** 逐项暂存失败。 */
export interface MediaStageBatchFailure {
  /** 图片媒体 id。 */
  readonly id: string
  /** 目标角度。 */
  readonly angle: string
  /** 稳定失败码。 */
  readonly code: 'media_not_found' | 'media_expired' | 'media_too_large' | 'media_unsupported' | 'stage_failed'
}

/** `im_media_stage_batch` 的成功输出。 */
export interface MediaStageBatchSuccess {
  /** 成功标记。 */
  readonly ok: true
  /** 当前全部已暂存角度的投影。 */
  readonly staged: Record<string, string>
  /** 按步骤顺序尚无暂存的角度。 */
  readonly missing: string[]
  /** 本批未暂存的候选冲突。 */
  readonly conflicts: MediaStageBatchConflict[]
  /** 未归属角度的图片回显。 */
  readonly unassigned: { id: string; looksLike: string }[]
  /** 本轮清单中未被提交的图片 id。 */
  readonly unprocessed: string[]
  /** 逐项暂存失败。 */
  readonly failed: MediaStageBatchFailure[]
  /** 发送编排给模型的补答说明；核对单已发、未送达或混批未发时给出，缺席表示无编排事实。 */
  readonly note?: string
  /** 宿主编排下的整份草稿快照；旧装配缺席。 */
  readonly snapshot?: DraftSnapshot
}

/** `im_media_stage_batch` 的稳定错误；只有入参结构非法。 */
export type MediaStageBatchError = WorkflowToolError<'workflow_invalid'>

/** `im_media_reset` 的成功输出。 */
export interface MediaResetSuccess {
  /** 成功标记。 */
  readonly ok: true
  /** 被清空的角度映射项数。 */
  readonly cleared: number
}

/** `im_media_reset` 的稳定错误。 */
export type MediaResetError = WorkflowToolError<'workflow_invalid'>

/** `im_media_upload` 的成功输出。 */
export interface MediaUploadSuccess {
  /** 成功标记。 */
  ok: true
  /** 完整的公网 URL 列表。 */
  items: { stagedId: string; url: string; size: number; contentType: string }[]
}

/** `im_wait` 的成功输出。 */
export interface WaitSuccess {
  /** 成功标记。 */
  ok: true
  /** 实际等待毫秒数。 */
  waitedMs: number
}

/** 生成中提示的固定首句；时长按实测留余量，压住用户在等待期重复发送。完整文案由 `generatingNoticeText` 生成。 */
export const GENERATING_NOTICE_TEXT = '您的作品正在生成，预计 5–8 分钟，完成后会自动发送给您，期间请勿重复发送。'

/** 剩余次数为 0 时另起一行的文案。 */
export const GENERATING_NOTICE_LAST_QUOTA_TEXT = '本次是最后一次生成，额度已用完。'

/**
 * 生成中提示的实际文案：固定首句后另起一行附带最近一次创建视频任务成功时的机器人剩余次数。
 * @param balance - 机器人剩余次数；创建出参没有额度快照时为 undefined。
 * @returns 发送给用户的完整文本。
 */
export function generatingNoticeText(balance: number | undefined): string {
  if (balance === undefined) return GENERATING_NOTICE_TEXT
  const quota = balance === 0 ? GENERATING_NOTICE_LAST_QUOTA_TEXT : `您还可以生成 ${balance} 次。`
  return `${GENERATING_NOTICE_TEXT}\n${quota}`
}

/**
 * 从内部创建工具的成功值里取机器人剩余次数。
 * @param value - 内部 MCP 创建工具的 canonical 成功值。
 * @returns `structuredContent.robotQuota.balance` 是非负整数时为该值，其余情况为 undefined。
 */
export function quotaBalanceOf(value: JsonValue): number | undefined {
  if (!isJsonObject(value)) return undefined
  const structured = value.structuredContent
  if (!isJsonObject(structured)) return undefined
  const quota = structured.robotQuota
  if (!isJsonObject(quota)) return undefined
  const balance = quota.balance
  return typeof balance === 'number' && Number.isSafeInteger(balance) && balance >= 0 ? balance : undefined
}

/** 同一会话重复调用提示的去重窗口；「重新生成」的间隔远大于它。 */
const NOTICE_DEDUP_MS = 60_000

/** 汇总正文的长度上限；空正文与超长正文都按入参不合法处理，不发送。 */
const SUMMARY_TEXT_MAX_LENGTH = 4000

/** 随插件分发的内置示例图（包内 `assets/car-angles.png`）的内嵌数据；版本未配置覆盖地址时发送。文件缺失说明安装包不完整，加载即失败。 */
const BUILTIN_GUIDE_IMAGE_URL = `data:image/png;base64,${readFileSync(new URL('../assets/car-angles.png', import.meta.url)).toString('base64')}`

/**
 * 向会话的主聊天发一条辅助消息，只有平台确认才算送达。
 * 发送层在平台拒绝时不抛错，而是返回非 `confirmed` 的状态；状态与异常都按未送达处理并记日志。
 * @param host - 工具宿主面。
 * @param message - 主聊天、消息内容与发送选项。
 * @param exec - 工具执行上下文。
 * @param subject - 日志里这条消息的名称。
 * @returns 是否送达。
 */
async function deliverAuxiliary(
  host: MediaToolHost,
  message: Parameters<MediaToolHost['im']['send']>,
  exec: MediaExecutionContext,
  subject: string,
): Promise<boolean> {
  const [chat, content] = message
  try {
    if (exec.agent === undefined) return false
    const result = await host.im.send(chat, content, { session: brandString<SessionId>(exec.agent.session.id), signal: exec.signal })
    if (result.status === 'confirmed') return true
    host.staging.logger?.warn(`yootun-im-weixin-video: ${subject} was not delivered (${result.status}): ${result.error ?? 'no platform reason'}`)
    return false
  } catch (error: unknown) {
    host.staging.logger?.warn(`yootun-im-weixin-video: ${subject} was not delivered: ${error instanceof Error ? error.name : 'UnknownError'}`)
    return false
  }
}

/** 直发通知类工具（生成中提示、汇总确认、示例图）的成功输出；送达失败也走这里，不阻断主链路。 */
export interface NoticeDeliverySuccess {
  /** 成功标记。 */
  ok: true
  /** 是否已送达；false 表示去重跳过或发送失败，均不影响后续轮询。 */
  sent: boolean
}

/** `im_send_video_from_url` 的成功输出。 */
export interface SendVideoSuccess {
  /** 成功标记。 */
  ok: true
  /** IM 发送回执状态。 */
  status: 'confirmed'
}

/** 包装视频创建工具的模型入参。 */
export interface VideoTaskCreateArgs {
  /** 服务端创建请求载荷。 */
  readonly request: Record<string, unknown>
  /** 服务端要求的显式确认。 */
  readonly confirm: boolean
  /** 创建幂等键。 */
  readonly idempotencyKey: string
}

/** 工具宿主的 IM、Workbench 与暂存运行面。 */
export interface MediaToolHost {
  /** IM 会话与媒体读取面。 */
  readonly im: {
    readonly send: ImApi['send']
    readonly sessions: {
      of(sessionId: string): ImSessionRecord | undefined
      /** 按稳定键或会话 id 的精确读取；缺席时回退到 `of` 并复核返回记录。 */
      get?(sessionId: string): ImSessionRecord | undefined
      /** 本轮实际被认领的触发消息；确认资格按它的原始键核对。 */
      trigger?(sessionId: SessionId): ImMessage | undefined
    }
    readonly media: { readFile(chat: ImChatKey, id: string, signal?: AbortSignal): Promise<ImMediaFileItem> }
  }
  /** Workbench TOS 上传面。 */
  readonly workbench: TosWorkbenchFace
  /** 测试可注入的 TOS PUT 选项；生产装配省略。 */
  readonly upload?: TosPutOptions
  /** 托管会话文件系统。 */
  readonly fs: Pick<FileSystem, 'resolve' | 'writeBytes' | 'fileUrl'>
  /** 托管会话工作区根目录。 */
  workspaceDirectory(agent: Agent, signal?: AbortSignal): Promise<string>
  /** 已解析暂存配置。 */
  readonly staging: Omit<StagingLimits, 'sessionId'>
  /** 按托管会话隔离的角度映射仓库。 */
  readonly angles: SessionAngleMaps
  /** 按托管会话隔离的模板选择仓库。 */
  readonly selections: SessionWorkflowSelections
  /** 策略服务的收集面；根级策略缺席时为 undefined。 */
  readonly collect?: MediaCollectFace
  /** 已解析等待配置。 */
  readonly wait: WaitLimits
  /** 已解析视频发送配置。 */
  readonly send: SendVideoLimits
  /** 内部 MCP 批量调用面；生产装配来自 preset scope。 */
  readonly tools?: {
    execute(input: ToolBatchInput): Promise<ToolBatchResult>
  }
  /**
   * 解析一次写入的会话级沙箱策略；托管会话文件系统会按它围栏写入，缺省时沙箱后端
   * 以自己的默认策略拒绝工作区写入（`FS_SANDBOX_DENIED`）。
   */
  sandboxPolicyOf?(session: Session): SandboxExecutionPolicy | undefined
  /**
   * 按托管会话 id 解析当前代的执行 Agent；生产装配来自 `im.sessions.agent`。后台
   * 交付在发送时刻解析当前代，避免闭包持有最后一次工具调用的旧 Agent；缺席或
   * 解析失败时交付回退到接线当次的执行 Agent。
   */
  readonly agentOf?: (sessionId: string) => Promise<Agent | undefined>
  /**
   * 每个会话上一次送达生成中提示的时间戳；同一会话在去重窗口内重复调用不再重发。
   * 生产装配时创建，测试可注入以覆盖去重行为。
   */
  readonly noticeSentAt?: Map<string, number>
  /**
   * 每个会话最近一次创建视频任务成功后的机器人剩余次数，取自内部创建出参的 `robotQuota.balance`。
   * 出参没有额度快照的会话没有条目，生成中提示不附带剩余次数。生产装配时创建，测试可注入。
   */
  readonly noticeBalance?: Map<string, number>
  /**
   * 每个会话最近一次送达的汇总正文与时间戳；同一会话在去重窗口内重复发送相同正文不再重发。
   * 生产装配时创建，测试可注入以覆盖去重行为。
   */
  readonly summarySent?: Map<string, { at: number; text: string }>
  /**
   * 宿主编排根服务；生产装配经根级 policy 角色提供，旧基线装配缺席。缺席时本
   * preset 保持旧模型编排工具集，确认、上传与轮询仍由模型驱动。
   */
  readonly ops?: WeixinVideoOps
}

/** 已由插件装配的暂存宿主参数。 */
export interface MediaToolStagingHost {
  /** 绝对暂存根目录。 */
  readonly root: string
  /** 工具共享的幂等索引。 */
  readonly index: StagingIndex
  /** 收敛后的告警日志。 */
  readonly logger: { warn(message: string): void }
}

/**
 * 从 preset scope 的宿主服务与 tools 配置构造工具运行面。
 * @param scope - 已注入 IM、Workbench、文件系统与托管工作区服务的 preset scope。
 * @param config - 已校验的 tools 配置。
 * @param staging - 已解析的暂存根目录、幂等索引与告警日志。
 * @returns `registerWorkflowTools` 所需的工具宿主面。
 */
export function mediaToolHostOf(
  scope: Context,
  config: ToolsConfig,
  staging: MediaToolStagingHost,
): MediaToolHost {
  const policyService = scope.fs.sandboxMode === undefined ? undefined : scope.get('sandboxPolicy')
  if (scope.fs.sandboxMode !== undefined && policyService === undefined) {
    throw new Error('yootun-im-weixin-video: the mounted filesystem confines writes, so ctx.sandboxPolicy is required.')
  }
  const collect = scope.get('yootunImPresetPolicy')
  const ops = scope.get('yootunWeixinVideoOps')
  return {
    im: {
      // 剥离引用会把 IM 实现的 `this` 丢掉，发送静默脱离平台：宿主面固定经
      // 箭头函数转发，发送时刻按当时的 scope.im 解析。
      send: (...sendArgs: Parameters<ImApi['send']>): ReturnType<ImApi['send']> => publishToSession(scope.im, ...sendArgs),
      sessions: {
        of: (sessionId: string) => scope.im.sessions.of(brandString<SessionId>(sessionId)),
        get: (sessionId: string) => scope.im.sessions.get(brandString<SessionId>(sessionId)),
        trigger: (sessionId: SessionId) => scope.im.sessions.trigger?.(sessionId),
      },
      media: scope.im.media,
    },
    workbench: scope.yootunWorkbench,
    fs: scope.fs,
    workspaceDirectory: (agent, signal) => scope.workingDirectory.ensure(agent, signal),
    staging: {
      dir: staging.root,
      maxBytes: config.staging.maxBytes,
      ttlMs: config.staging.ttlMs,
      index: staging.index,
      logger: staging.logger,
    },
    angles: new SessionAngleMaps(),
    selections: new SessionWorkflowSelections(),
    ...(collect === undefined ? {} : { collect }),
    wait: config.wait,
    send: config.send,
    tools: scope.tools,
    noticeSentAt: new Map(),
    noticeBalance: new Map(),
    summarySent: new Map(),
    ...(ops === undefined ? {} : { ops }),
    agentOf: async (sessionId: string) => {
      try {
        return await scope.im.sessions.agent(brandString<SessionId>(sessionId))
      } catch {
        // 会话未打开或已被换代：交付回落接线当次的执行 Agent。
        return undefined
      }
    },
    ...(policyService === undefined ? {} : { sandboxPolicyOf: (session: Session) => policyService.resolve({ session }) }),
  }
}

/** 微信机器人 ID 在聊天键 bot 段中的前缀。 */
const WEIXIN_BOT_PREFIX = 'weixin:'

/**
 * 从宿主记录的主绑定聊天键解析微信机器人 ID。
 * 宿主记录的 `key` 是路由器自定义的会话键（`conversation:` / `oneshot:` 前缀），不承载机器人身份；
 * 机器人身份只在绑定聊天键 `weixin:<botId>|<chatId>` 的 bot 段里。
 * @param record - 按 Agent 会话查到的 IM 宿主记录。
 * @returns `weixin:` 机器人 ID 去掉平台前缀后的值；非微信记录返回 undefined。
 */
export function currentBotIdOf(record: ImSessionRecord | undefined): string | undefined {
  const chat = record?.chat
  if (chat === undefined) return undefined
  const bot = chat.split('|')[0] ?? ''
  return bot.startsWith(WEIXIN_BOT_PREFIX) ? bot.slice(WEIXIN_BOT_PREFIX.length) : undefined
}

/**
 * 精确读取原会话记录并复核返回的会话 id：优先精确读取面（`sessions.get`，不
 * 沿会话链遍历），回退到链式读取面（`sessions.of`）；返回记录的会话 id 必须与
 * 请求的原 id 一致，链式解析借到的父记录与其他会话的记录一律不采信。
 * @param host - 工具宿主面。
 * @param sessionId - 原托管会话 id。
 * @returns 复核通过的会话记录；没有可核实的原会话时为 undefined。
 */
function exactSessionRecordOf(host: MediaToolHost, sessionId: string): ImSessionRecord | undefined {
  const record = host.im.sessions.get?.(sessionId) ?? host.im.sessions.of(sessionId)
  return record !== undefined && String(record.sessionId) === sessionId ? record : undefined
}

/**
 * 从宿主会话记录固化一次编排入口的出站身份，口径与分件账本的现场锁定一致。
 * 说明与通知都以这份锁定身份投递：读取证据与查询结算的 await 不得重新选择
 * 投递目标，身份漂移后不向任何目标发送。
 * @param record - 入口读取的宿主会话记录；缺席时身份全空，任何发送都会被
 *   账本按无主聊天拒绝。
 * @returns 出站身份的值拷贝。
 */
function outboundIdentityOf(record: ImSessionRecord | undefined): DeliveryIdentity {
  if (record === undefined) return { sessionId: undefined, generation: undefined, chat: undefined, ownership: undefined }
  const composition = record.composition
  return {
    sessionId: String(record.sessionId),
    generation: record.generation,
    chat: writableChat(record),
    ownership: record.owner === undefined || record.key === undefined || composition?.cwd === undefined || composition?.agentPreset === undefined
      ? undefined
      : sessionOwnershipOf(record),
  }
}

/**
 * 内部批量调用一个已解析的 MCP 工具，并返回其唯一的执行结果。
 * @param tools - preset scope 继承的 ToolRuntime 批量执行面。
 * @param exec - 外层包装工具执行上下文。
 * @param name - 内部 MCP 公共工具名。
 * @param args - 已加入 `robotId` 的服务端参数。
 * @returns 内部工具的 canonical 执行结果。
 */
async function executeInnerTool(
  tools: NonNullable<MediaToolHost['tools']>,
  agent: Agent,
  signal: AbortSignal,
  callId: ToolCallId,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolExecutionResult> {
  return executeInnerToolWithId(tools, agent, signal, `${String(callId)}:video-create`, name, args)
}

/**
 * 通过内部 MCP 创建工具创建视频任务，自动附加当前微信机器人 ID。
 * @param host - 工具宿主面。
 * @param args - registry 校验后的包装工具入参。
 * @param exec - 工具执行上下文。
 * @param contentProjection - 接收内部原始 content 的投影出口。
 * 成功值带有合法的机器人剩余次数时，把它记入会话的 `noticeBalance`，供生成中提示读取。
 * 服务端拒绝时返回稳定错误，`error.message` 是直接给用户的中文整句；英文错误码与原始说明只记日志。
 * @returns 内部工具的 canonical 成功值，或提交失败时的稳定错误。
 */
export async function runVideoTaskCreate(
  host: MediaToolHost,
  args: VideoTaskCreateArgs,
  exec: ToolRunContext,
): Promise<JsonValue> {
  const { agent } = exec
  if (agent === undefined) return unresolvedBotError()
  const record = host.im.sessions.of(agent.session.id)
  const robotId = currentBotIdOf(record)
  if (robotId === undefined || robotId === '') {
    return unresolvedBotError()
  }
  if (host.tools === undefined) {
    throw new MediaWorkflowError('workflow_invalid', 'MCP tool execution service is unavailable')
  }
  const result = await executeInnerTool(host.tools, agent, exec.signal, exec.callId, MCP_VIDEO_TASK_CREATE_TOOL, { ...args, robotId })
  if (result.isError) {
    // 提交失败不抛错：用户读到的是按错误码给出的中文整句，英文错误码与原始说明只进日志。
    const code = failureCodeOf(result.error.info?.code, result.error.message)
    host.staging.logger?.warn(`yootun-im-weixin-video: video task create failed: ${code ?? 'unclassified'} ${result.error.message}`)
    return createFailureError(code)
  }
  const balance = quotaBalanceOf(result.value)
  if (balance !== undefined) host.noticeBalance?.set(agent.session.id, balance)
  return result.value
}

/**
 * 构造微信机器人 ID 解析失败的稳定 JSON 输出。
 * @returns 可直接进入包装工具 output schema 的错误投影。
 */
function unresolvedBotError(): JsonValue {
  return { ok: false, error: { code: 'im_bot_unresolved', message: '没有识别到当前微信机器人，暂时无法提交，请联系业务员。' } }
}

/**
 * 构造视频任务提交失败的稳定 JSON 输出：`error.message` 是给用户的中文整句，不带错误码与英文。
 * @param code - 服务端错误码，没有时为 undefined。
 * @returns 可直接进入包装工具 output schema 的错误投影。
 */
function createFailureError(code: string | undefined): JsonValue {
  return { ok: false, error: { code: 'task_create_failed', message: createFailureReply(code) } }
}

/**
 * 判断一个 JSON 值是否是普通 JSON 对象；也接受会话尾部窗口等来源的 unknown 值。
 * @param value - MCP canonical 载荷中的节点；读取可能缺席的成员时为 undefined。
 * @returns 该节点可作为键到 JSON 值的记录读取时为 true。
 */
function isJsonObject(value: JsonValue | unknown): value is Record<string, JsonValue> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 读取 MCP canonical 成功值中的文本协议 content。
 * @param value - 内部工具返回的 canonical 值。
 * @returns 可直接投影的 text blocks；出现非文本协议块或形状不符时 undefined。
 */
function passthroughContentOf(value: JsonValue): ContentBlock[] | undefined {
  if (!isJsonObject(value)) return undefined
  const content = value.content
  if (!Array.isArray(content)) return undefined
  const blocks: ContentBlock[] = []
  for (const candidate of content) {
    if (!isJsonObject(candidate)) return undefined
    const { type, text } = candidate
    if (type !== 'text' || typeof text !== 'string') return undefined
    blocks.push({ type: 'text', text })
  }
  return blocks
}


/** 工具执行里暂存所需的执行标识子集；完整 ToolRunContext 结构兼容。 */
export interface MediaExecutionContext<AgentType = { readonly session: { readonly id: string } }> {
  /** 托管 Agent；缺席时无法定位主绑定。 */
  readonly agent?: AgentType
  /** 当前调用取消信号。 */
  readonly signal: AbortSignal
}

/** 工作流步骤的输出 schema。 */
const workflowStepValue = {
  type: 'object',
  additionalProperties: false,
  properties: {
    index: { type: 'integer', required: true, description: 'One-based image number.' },
    key: { type: 'string', required: true, description: 'Stable step key.' },
    label: { type: 'string', required: true, description: 'Step label.' },
    hint: { type: 'string', required: true, description: 'Visual details to collect.' },
  },
} as const

/** 工作流默认参数的输出 schema。 */
const workflowDefaultsValue = {
  type: 'object',
  additionalProperties: false,
  properties: {
    duration: { type: 'integer', required: true, description: 'Configured video duration in seconds.' },
    resolution: { type: 'string', required: true, description: 'Configured resolution.' },
    ratio: { type: 'string', required: true, description: 'Configured aspect ratio.' },
    generateAudio: { type: 'boolean', required: true, description: 'Whether audio generation is enabled.' },
    watermark: { type: 'boolean', required: true, description: 'Whether a watermark is enabled.' },
  },
} as const

/** 工作流工具共用的稳定错误 schema。 */
const workflowErrorValue = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', const: false, required: true },
    error: {
      type: 'object',
      additionalProperties: false,
      required: true,
      properties: {
        code: {
          oneOf: [
            { type: 'string', const: 'workflow_not_configured' },
            { type: 'string', const: 'workflow_invalid' },
            { type: 'string', const: 'prompt_empty' },
          ],
          required: true,
        },
        message: { type: 'string', required: true },
      },
    },
  },
} as const

/** W2 暂存与上传错误 schema；只列当前阶段契约内可能出现的稳定码。 */
const mediaErrorValue = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', const: false, required: true },
    error: {
      type: 'object',
      additionalProperties: false,
      required: true,
      properties: {
        code: {
          oneOf: [
            { type: 'string', const: 'workflow_invalid' },
            { type: 'string', const: 'media_not_found' },
            { type: 'string', const: 'media_expired' },
            { type: 'string', const: 'media_too_large' },
            { type: 'string', const: 'media_unsupported' },
            { type: 'string', const: 'stage_failed' },
            { type: 'string', const: 'staged_not_found' },
            { type: 'string', const: 'staged_expired' },
            { type: 'string', const: 'upload_failed' },
            { type: 'string', const: 'uploader_not_configured' },
          ],
          required: true,
        },
        message: { type: 'string', required: true },
      },
    },
  },
} as const

/** 工作流版本与默认参数的输出 schema；`im_workflow_spec` 与 `im_workflow_select` 共用。 */
const workflowVersionValue = {
  type: 'object',
  additionalProperties: false,
  required: true,
  properties: {
    id: { type: 'string', required: true },
    name: { type: 'string', required: true },
    steps: { type: 'array', items: workflowStepValue, required: true },
    defaults: workflowDefaultsValue,
  },
} as const

/** 配置内全部可选版本的输出 schema。 */
const workflowVersionListValue = {
  type: 'array',
  required: true,
  items: {
    type: 'object',
    additionalProperties: false,
    properties: {
      id: { type: 'string', required: true, description: 'Version id.' },
      name: { type: 'string', required: true, description: 'Display name.' },
    },
  },
} as const

/** 草稿快照的输出 schema；`im_workflow_spec` 与批量工具结果共用。 */
const draftSnapshotOutput = {
  type: 'object',
  additionalProperties: false,
  properties: {
    revision: { type: 'integer', required: true },
    shownRevision: { type: 'integer' },
    versionId: { type: 'string', required: true, description: 'Currently effective template id.' },
    staged: { type: 'object', required: true, additionalProperties: true },
    slots: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          angle: { type: 'string', required: true },
          mediaId: { type: 'string', required: true },
          ordinal: { type: 'integer', required: true },
        },
      },
    },
    missing: { type: 'array', required: true, items: { type: 'string' } },
    collecting: { type: 'array', items: { type: 'string' }, description: 'Current group for new photos. Use override only for explicit corrections to other groups.' },
    candidates: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          angle: { type: 'string', required: true },
          ids: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string', required: true },
                ordinal: { type: 'integer', required: true },
              },
            },
          },
        },
      },
    },
    unassigned: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', required: true },
          ordinal: { type: 'integer', required: true },
          looksLike: { type: 'string', required: true },
        },
      },
    },
    failed: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ordinal: { type: 'integer', required: true },
        },
      },
    },
    notices: { type: 'array', required: true, items: { type: 'string' } },
    pendingConfirmation: { type: 'boolean', required: true },
    ready: { type: 'boolean', required: true, description: 'Whether the draft can enter the summary review right now.' },
  },
} as const

/** `im_workflow_spec` 的输出 schema。 */
const workflowSpecOutput = {
  oneOf: [
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        ok: { type: 'boolean', const: true, required: true },
        version: workflowVersionValue,
        versions: workflowVersionListValue,
        snapshot: draftSnapshotOutput,
      },
    },
    workflowErrorValue,
  ],
} as const

/** `im_video_reply` 的输出 schema。 */
const videoReplyOutput = {
  oneOf: [
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        ok: { type: 'boolean', const: true, required: true },
        action: {
          required: true,
          oneOf: [
            { type: 'string', const: 'guide' },
            { type: 'string', const: 'current' },
            { type: 'string', const: 'progress' },
            { type: 'string', const: 'resend' },
            { type: 'string', const: 'link' },
            { type: 'string', const: 'new_draft' },
          ],
        },
        outcome: {
          required: true,
          oneOf: [
            { type: 'string', const: 'sent' },
            { type: 'string', const: 'none' },
            { type: 'string', const: 'clarify' },
            { type: 'string', const: 'refused' },
          ],
        },
        sent: { type: 'array', required: true, items: { type: 'string' } },
        note: { type: 'string', description: 'Verified facts for you to answer from; empty when the host already replied.' },
      },
    },
    workflowErrorValue,
  ],
} as const

/** `im_video_generate` 的输出 schema。 */
const videoGenerateOutput = {
  oneOf: [
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        ok: { type: 'boolean', const: true, required: true },
        action: {
          required: true,
          oneOf: [
            { type: 'string', const: 'confirm' },
            { type: 'string', const: 'retry_original' },
          ],
        },
        outcome: {
          required: true,
          oneOf: [
            { type: 'string', const: 'accepted' },
            { type: 'string', const: 'reused' },
            { type: 'string', const: 'rejected' },
            { type: 'string', const: 'uncertain' },
            { type: 'string', const: 'refused' },
          ],
        },
        delivery: {
          required: true,
          oneOf: [
            { type: 'string', const: 'not_sent' },
            { type: 'string', const: 'confirmed' },
            { type: 'string', const: 'failed' },
            { type: 'string', const: 'uncertain' },
            { type: 'string', const: 'already_sent' },
          ],
        },
        sent: { type: 'array', required: true, items: { type: 'string' } },
        note: { type: 'string', description: 'Verified facts for you to answer from; empty when the host already replied.' },
      },
    },
    workflowErrorValue,
  ],
} as const

/** `im_video_prompt` 的输出 schema。 */
const workflowPromptOutput = {
  oneOf: [
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        ok: { type: 'boolean', const: true, required: true },
        prompt: { type: 'string', required: true },
      },
    },
    workflowErrorValue,
  ],
} as const

/** `im_workflow_select` 的输出 schema。 */
const workflowSelectOutput = {
  oneOf: [
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        ok: { type: 'boolean', const: true, required: true },
        version: workflowVersionValue,
        versions: workflowVersionListValue,
      },
    },
    workflowErrorValue,
  ],
} as const

/** `im_media_stage` 的输出 schema。 */
const mediaStageOutput = {
  oneOf: [
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        ok: { type: 'boolean', const: true, required: true },
        stagedId: { type: 'string', required: true },
        size: { type: 'integer', required: true },
        contentType: { type: 'string', required: true },
        name: { type: 'string' },
      },
    },
    mediaErrorValue,
  ],
} as const

/** `im_media_stage_batch` 的入参 schema；registry 之后的运行校验再收紧对象根。 */
const mediaStageBatchParameters = {
  items: {
    type: 'array',
    description: 'Images assigned to an angle.',
    items: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', required: true, description: 'Image media id such as 12.1.' },
        angle: { type: 'string', required: true, description: 'Target angle: one step key returned by im_workflow_spec.' },
      },
    },
  },
  unassigned: {
    type: 'array',
    description: 'Images that fit none of the angles.',
    items: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', required: true, description: 'Image media id such as 12.1.' },
        looksLike: { type: 'string', required: true, description: 'What the picture shows, written for the user.' },
      },
    },
  },
  override: {
    type: 'array',
    description: 'Items the user explicitly asked to use as a replacement or choice; each must also appear in items.',
    items: {
      type: 'object',
      additionalProperties: false,
      properties: {
        angle: { type: 'string', required: true, description: 'Angle to replace or to move the image to.' },
        id: { type: 'string', required: true, description: 'An id that also appears in items.' },
      },
    },
  },
  notices: {
    type: 'array',
    description: 'Visual reminders tied to specific images, such as a mismatching badge or color.',
    items: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ids: { type: 'array', required: true, items: { type: 'string' } },
        text: { type: 'string', required: true, description: 'What the user should double-check, written for the user.' },
      },
    },
  },
  reply: {
    type: 'string',
    description: 'direct asks the host to send the standard reply and finish the turn; continue keeps the turn open for your explanation.',
  },
} as const

/** `im_media_stage_batch` 的稳定错误 schema。 */
const mediaStageBatchErrorValue = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', const: false, required: true },
    error: {
      type: 'object',
      additionalProperties: false,
      required: true,
      properties: {
        code: { type: 'string', const: 'workflow_invalid', required: true },
        message: { type: 'string', required: true },
      },
    },
  },
} as const

/** `im_media_stage_batch` 的输出 schema。 */
const mediaStageBatchOutput = {
  oneOf: [
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        ok: { type: 'boolean', const: true, required: true },
        staged: {
          type: 'object',
          required: true,
          // 部署配置决定角度键；工具 schema 子集无法约束动态键的值类型。
          additionalProperties: true,
          description: 'Current staged id per angle key of this session.',
        },
        missing: { type: 'array', required: true, items: { type: 'string' } },
        conflicts: {
          type: 'array',
          required: true,
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              angle: { type: 'string', required: true },
              reason: {
                oneOf: [
                  { type: 'string', const: 'batch' },
                  { type: 'string', const: 'occupied' },
                  { type: 'string', const: 'assigned' },
                ],
                required: true,
              },
              ids: { type: 'array', required: true, items: { type: 'string' } },
              current: { type: 'string' },
            },
          },
        },
        unassigned: {
          type: 'array',
          required: true,
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              id: { type: 'string', required: true },
              looksLike: { type: 'string', required: true },
            },
          },
        },
        unprocessed: { type: 'array', required: true, items: { type: 'string' } },
        note: { type: 'string', description: 'Postlude fact for the model: the checklist was sent by the host, failed to confirm delivery, or was withheld in a mixed batch; absent when nothing was arranged.' },
        snapshot: { ...draftSnapshotOutput, description: 'Full draft snapshot after this batch; absent in legacy assemblies.' },
        failed: {
          type: 'array',
          required: true,
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              id: { type: 'string', required: true },
              angle: { type: 'string', required: true },
              code: {
                oneOf: [
                  { type: 'string', const: 'media_not_found' },
                  { type: 'string', const: 'media_expired' },
                  { type: 'string', const: 'media_too_large' },
                  { type: 'string', const: 'media_unsupported' },
                  { type: 'string', const: 'stage_failed' },
                ],
                required: true,
              },
            },
          },
        },
      },
    },
    mediaStageBatchErrorValue,
  ],
} as const

/** `im_media_reset` 的输出 schema。 */
const mediaResetOutput = {
  oneOf: [
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        ok: { type: 'boolean', const: true, required: true },
        cleared: { type: 'integer', required: true, description: 'Number of staged images removed.' },
      },
    },
    mediaStageBatchErrorValue,
  ],
} as const

/** `im_media_upload` 的输出 schema。 */
const mediaUploadOutput = {
  oneOf: [
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        ok: { type: 'boolean', const: true, required: true },
        items: {
          type: 'array',
          required: true,
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              stagedId: { type: 'string', required: true },
              url: { type: 'string', required: true },
              size: { type: 'integer', required: true },
              contentType: { type: 'string', required: true },
            },
          },
        },
      },
    },
    mediaErrorValue,
  ],
} as const

/** W3 等待工具的输出 schema；错误码仅限等待契约。 */
const waitOutput = {
  oneOf: [
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        ok: { type: 'boolean', const: true, required: true },
        waitedMs: { type: 'integer', required: true },
      },
    },
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        ok: { type: 'boolean', const: false, required: true },
        error: {
          type: 'object',
          additionalProperties: false,
          required: true,
          properties: {
            code: {
              oneOf: [
                { type: 'string', const: 'wait_invalid' },
                { type: 'string', const: 'wait_aborted' },
              ],
              required: true,
            },
            message: { type: 'string', required: true },
          },
        },
      },
    },
  ],
} as const

/** 直发通知类工具的输出 schema；`sent: false` 覆盖去重与送达失败。 */
const noticeDeliveryOutput = {
  oneOf: [
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        ok: { type: 'boolean', const: true, required: true },
        sent: { type: 'boolean', required: true },
      },
    },
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        ok: { type: 'boolean', const: false, required: true },
        error: {
          type: 'object',
          additionalProperties: false,
          required: true,
          properties: {
            code: { type: 'string', const: 'workflow_invalid' },
            message: { type: 'string', required: true },
          },
        },
      },
    },
  ],
} as const

/** W3 发送工具的输出 schema；错误码仅限下载与发送契约。 */
const sendVideoOutput = {
  oneOf: [
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        ok: { type: 'boolean', const: true, required: true },
        status: { type: 'string', const: 'confirmed', required: true },
      },
    },
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        ok: { type: 'boolean', const: false, required: true },
        error: {
          type: 'object',
          additionalProperties: false,
          required: true,
          properties: {
            code: {
              oneOf: [
                { type: 'string', const: 'video_too_large' },
                { type: 'string', const: 'download_failed' },
                { type: 'string', const: 'upload_failed' },
                { type: 'string', const: 'send_refused' },
              ],
              required: true,
            },
            message: { type: 'string', required: true },
          },
        },
      },
    },
  ],
} as const

/**
 * 判断无入参工具是否真的没有收到额外字段。
 * @param args - 工具入参对象。
 * @returns 无自有字段时为 true。
 */
function isEmptyInput(args: object): boolean {
  return Object.keys(args).length === 0
}

/**
 * 将当前阶段工具的内部失败投影为稳定错误；未知异常不回显内部消息。
 * @param error - 工作流、暂存或上传异常。
 * @returns `{ ok: false }` 稳定输出。
 */
function failureOf(error: unknown): MediaToolError {
  const projected: readonly Extract<WorkflowToolErrorCode, 'media_not_found' | 'media_expired' | 'media_too_large' | 'media_unsupported' | 'stage_failed' | 'staged_not_found' | 'staged_expired' | 'upload_failed' | 'uploader_not_configured'>[] = [
    'media_not_found',
    'media_expired',
    'media_too_large',
    'media_unsupported',
    'stage_failed',
    'staged_not_found',
    'staged_expired',
    'upload_failed',
    'uploader_not_configured',
  ]
  if (!(error instanceof MediaWorkflowError)) return { ok: false, error: { code: 'workflow_invalid', message: messageOf('workflow_invalid') } }
  const projectedCode = projected.find(candidate => candidate === error.code)
  if (projectedCode !== undefined) {
    return { ok: false, error: { code: projectedCode, message: messageOf(projectedCode) } }
  }
  return { ok: false, error: { code: 'workflow_invalid', message: messageOf('workflow_invalid') } }
}

/**
 * 将只读工作流失败收敛为 W1 工具稳定错误。
 * @param error - 工作流解析异常。
 * @returns `{ ok: false }` 稳定输出。
 */
function readFailureOf(error: unknown): ReadOnlyToolError {
  if (error instanceof MediaWorkflowError) {
    const { code } = error
    if (code === 'workflow_not_configured' || code === 'workflow_invalid' || code === 'prompt_empty') {
      return { ok: false, error: { code, message: messageOf(code) } }
    }
  }
  return { ok: false, error: { code: 'workflow_invalid', message: messageOf('workflow_invalid') } }
}

/**
 * 取工具执行会话的主绑定聊天。会话或绑定缺失属于当前工具执行环境不可用，
 * 因此归入 `stage_failed`；具体媒体 id 缺失才使用 `media_not_found`。
 * @param host - 工具宿主面。
 * @param exec - 当前工具执行上下文。
 * @returns 主绑定聊天键。
 * @throws {MediaWorkflowError} `stage_failed`。
 */
function homeChatOf(host: MediaToolHost, exec: MediaExecutionContext, unavailableCode: MediaWorkflowErrorCode = 'stage_failed'): ImChatKey {
  if (exec.agent === undefined) throw new MediaWorkflowError(unavailableCode)
  const home = writableChat(host.im.sessions.of(exec.agent.session.id))
  if (home === undefined) throw new MediaWorkflowError(unavailableCode)
  return home
}

/**
 * 将等待失败收敛为等待工具稳定错误；未知异常使用 `wait_invalid`。
 * @param error - 等待或输入异常。
 * @returns `{ ok: false }` 稳定输出。
 */
function waitFailureOf(error: unknown): WaitToolError {
  if (error instanceof MediaWorkflowError && (error.code === 'wait_invalid' || error.code === 'wait_aborted')) {
    return { ok: false, error: { code: error.code, message: messageOf(error.code) } }
  }
  // 额外字段和内部异常都进入等待输入契约，不把 workflow_invalid 混入 wait schema。
  return { ok: false, error: { code: 'wait_invalid', message: messageOf('wait_invalid') } }
}

/**
 * 将发送失败收敛为发送工具稳定错误；未知异常使用 `download_failed`。
 * @param error - 下载或发送异常。
 * @returns `{ ok: false }` 稳定输出。
 */
function sendFailureOf(error: unknown): SendVideoToolError {
  if (error instanceof MediaWorkflowError && (
    error.code === 'video_too_large'
    || error.code === 'download_failed'
    || error.code === 'upload_failed'
    || error.code === 'send_refused'
  )) {
    return { ok: false, error: { code: error.code, message: messageOf(error.code) } }
  }
  // 执行环境、URL 或额外字段失败都发生在建立下载之前，因此归入 download_failed。
  return { ok: false, error: { code: 'download_failed', message: messageOf('download_failed') } }
}

/**
 * 暂存一个模型指定的 IM 媒体。
 * @param host - 工具宿主面。
 * @param args - registry 校验后的入参。
 * @param exec - 工具执行上下文。
 * @returns 成功结果或稳定错误。
 */
export async function runMediaStage(
  host: MediaToolHost,
  args: { id?: unknown },
  exec: MediaExecutionContext,
): Promise<MediaStageSuccess | MediaToolError> {
  try {
    if (Object.keys(args).some(key => key !== 'id')) throw new MediaWorkflowError('workflow_invalid', 'media stage received unexpected input')
    if (typeof args.id !== 'string' || args.id.trim() === '') throw new MediaWorkflowError('media_not_found')
    if (exec.agent === undefined) throw new MediaWorkflowError('stage_failed')
    const staged = await stageMedia(host, homeChatOf(host, exec), args.id, exec.signal, {
      ...host.staging,
      sessionId: exec.agent.session.id,
    })
    return {
      ok: true,
      stagedId: staged.stagedId,
      size: staged.size,
      contentType: staged.contentType,
      ...(staged.name === undefined ? {} : { name: staged.name }),
    }
  } catch (error: unknown) {
    return failureOf(error)
  }
}

/** 批量提交中的一个角度候选。 */
interface MediaStageBatchItem {
  /** 去掉前导 `#` 后的媒体 id。 */
  readonly id: string
  /** 当前工作流版本的目标角度 key。 */
  readonly angle: string
  /** 用户明确要求覆盖或选择该候选。 */
  readonly overridden: boolean
}

/** 批量提交中未归属角度的候选。 */
interface MediaStageBatchUnassigned {
  /** 去掉前导 `#` 后的媒体 id。 */
  readonly id: string
  /** 模型给出的画面观察。 */
  readonly looksLike: string
}

/** 冲突输出在计算过程中的可变中间形态。 */
interface MutableMediaStageBatchConflict {
  angle: string
  reason: 'batch' | 'occupied' | 'assigned'
  ids: string[]
  current?: string
}

/** 入参里允许出现的批量工具字段。 */
const MEDIA_STAGE_BATCH_KEYS = new Set(['items', 'unassigned', 'override', 'notices', 'reply'])

/** `seq.index` 媒体 id 形态；前导 `#` 只允许一个。 */
const MEDIA_ID_PATTERN = /^#?(\d+\.\d+)$/

/**
 * 判断工具入参片段是否是普通对象。
 * @param value - 未校验的工具入参片段。
 * @returns 可按自有键读取的普通对象。
 */
function isUnknownObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 读取批量工具的可省略数组字段。
 * @param args - 未校验的批量工具入参。
 * @param key - 字段名。
 * @returns 缺省时的空数组。
 * @throws {MediaWorkflowError} 字段存在但不是数组时为 `workflow_invalid`。
 */
function batchArrayOf(args: Record<string, unknown>, key: 'items' | 'unassigned' | 'override' | 'notices'): readonly unknown[] {
  const value = args[key]
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new MediaWorkflowError('workflow_invalid', `batch ${key} is not an array`)
  return value
}

/** 本轮回复模式：`direct` 请求宿主发送并结束，`continue` 让模型继续回答。 */
export type ReplyMode = 'direct' | 'continue'

/**
 * 解析工具入参的回复模式；缺省 `continue`，历史只读调用不产生新副作用。
 * @param args - 工具入参。
 * @param allowed - 入参允许的全部字段；reply 是其中之一才读取。
 * @returns 解析出的回复模式。
 * @throws {MediaWorkflowError} 值不是 direct/continue 时为 `workflow_invalid`。
 */
function replyModeOf(args: Record<string, unknown>, allowed: readonly string[]): ReplyMode {
  if (!allowed.includes('reply') || args.reply === undefined) return 'continue'
  if (args.reply === 'direct') return 'direct'
  if (args.reply === 'continue') return 'continue'
  throw new MediaWorkflowError('workflow_invalid', 'reply must be direct or continue')
}

/**
 * 归一化媒体 id 并校验 `seq.index` 形态。
 * @param value - 未校验的媒体 id。
 * @returns 去掉前导 `#` 后的 id。
 * @throws {MediaWorkflowError} 形态不合法时为 `workflow_invalid`。
 */
function batchMediaIdOf(value: unknown): string {
  if (typeof value !== 'string') throw new MediaWorkflowError('workflow_invalid', 'batch media id is not a string')
  const match = MEDIA_ID_PATTERN.exec(value)
  const id = match?.[1]
  if (id === undefined) throw new MediaWorkflowError('workflow_invalid', 'batch media id is invalid')
  return id
}

/**
 * 读取批量工具对象元素的字符串字段。
 * @param value - 未校验的数组元素。
 * @param allowed - 元素允许的全部字段。
 * @param key - 要读取的字段。
 * @returns 字段字符串值。
 * @throws {MediaWorkflowError} 元素结构或字段类型不合法时为 `workflow_invalid`。
 */
function batchStringField(value: unknown, allowed: readonly string[], key: string): string {
  if (!isUnknownObject(value)) throw new MediaWorkflowError('workflow_invalid', 'batch entry is not an object')
  if (Object.keys(value).some(candidate => !allowed.includes(candidate))) {
    throw new MediaWorkflowError('workflow_invalid', 'batch entry received unexpected input')
  }
  const field = value[key]
  if (typeof field !== 'string') throw new MediaWorkflowError('workflow_invalid', `batch ${key} is not a string`)
  return field
}

/** 模型提交的一条视觉提醒：关联图片 id 与面向用户的说明。 */
export interface MediaStageBatchNotice {
  /** 关联图片媒体 id。 */
  readonly ids: readonly string[]
  /** 需要用户核对的说明。 */
  readonly text: string
}

/**
 * 校验并把批量工具入参归一化为服务端提交结构。
 * @param args - registry 校验后的入参；对象根开放性由这里收紧。
 * @param stepKeys - 当前版本的全部角度 key。
 * @returns 角度候选、未归属候选、视觉提醒与回复模式。
 * @throws {MediaWorkflowError} 任一结构或语义不合法时为 `workflow_invalid`。
 */
function parseMediaStageBatchArgs(
  args: { items?: unknown; unassigned?: unknown; override?: unknown; notices?: unknown; reply?: unknown },
  stepKeys: ReadonlySet<string>,
): { items: MediaStageBatchItem[]; unassigned: MediaStageBatchUnassigned[]; notices: MediaStageBatchNotice[]; reply: ReplyMode } {
  if (Object.keys(args).some(key => !MEDIA_STAGE_BATCH_KEYS.has(key))) {
    throw new MediaWorkflowError('workflow_invalid', 'media stage batch received unexpected input')
  }
  const reply = replyModeOf(args, [...MEDIA_STAGE_BATCH_KEYS])
  const rawItems = batchArrayOf(args, 'items')
  const rawUnassigned = batchArrayOf(args, 'unassigned')
  const rawOverride = batchArrayOf(args, 'override')
  const items: MediaStageBatchItem[] = []
  for (const raw of rawItems) {
    const id = batchMediaIdOf(batchStringField(raw, ['id', 'angle'], 'id'))
    const angle = batchStringField(raw, ['id', 'angle'], 'angle')
    if (!stepKeys.has(angle)) throw new MediaWorkflowError('workflow_invalid', 'batch angle is not in the current workflow')
    items.push({ id, angle, overridden: false })
  }
  const ids = new Set(items.map(item => item.id))
  if (ids.size !== items.length) throw new MediaWorkflowError('workflow_invalid', 'batch contains duplicate item ids')
  const unassigned: MediaStageBatchUnassigned[] = []
  for (const raw of rawUnassigned) {
    const id = batchMediaIdOf(batchStringField(raw, ['id', 'looksLike'], 'id'))
    const looksLike = batchStringField(raw, ['id', 'looksLike'], 'looksLike')
    if (ids.has(id)) throw new MediaWorkflowError('workflow_invalid', 'batch id appears in items and unassigned')
    ids.add(id)
    unassigned.push({ id, looksLike })
  }
  const overrideIndex = new Set(items.map(item => `${item.angle}\0${item.id}`))
  for (const raw of rawOverride) {
    const angle = batchStringField(raw, ['angle', 'id'], 'angle')
    const id = batchMediaIdOf(batchStringField(raw, ['angle', 'id'], 'id'))
    if (!stepKeys.has(angle)) throw new MediaWorkflowError('workflow_invalid', 'override angle is not in the current workflow')
    if (!overrideIndex.has(`${angle}\0${id}`)) {
      throw new MediaWorkflowError('workflow_invalid', 'override references a missing item')
    }
    for (const item of items) {
      if (item.angle === angle && item.id === id) {
        items[items.indexOf(item)] = { ...item, overridden: true }
      }
    }
  }
  const notices: MediaStageBatchNotice[] = []
  for (const raw of batchArrayOf(args, 'notices')) {
    if (!isUnknownObject(raw)) throw new MediaWorkflowError('workflow_invalid', 'batch notice is not an object')
    if (Object.keys(raw).some(candidate => candidate !== 'ids' && candidate !== 'text')) {
      throw new MediaWorkflowError('workflow_invalid', 'batch notice received unexpected input')
    }
    const rawIds = raw.ids
    if (!Array.isArray(rawIds) || rawIds.length === 0) throw new MediaWorkflowError('workflow_invalid', 'batch notice ids must be a non-empty array')
    const noticeIds = rawIds.map(id => batchMediaIdOf(id))
    const text = raw.text
    if (typeof text !== 'string' || text.trim() === '') throw new MediaWorkflowError('workflow_invalid', 'batch notice text is empty')
    notices.push({ ids: noticeIds, text })
  }
  return { items, unassigned, notices, reply }
}

/**
 * 记录替换旧暂存文件时的删除失败；映射照常更新，文件留给 TTL 或卸载清理。
 * @param host - 工具宿主面。
 * @param error - 暂存删除异常。
 * @returns nothing。
 */
function warnStagedRemoval(host: MediaToolHost, error: unknown): void {
  host.staging.logger?.warn(`yootun-im-weixin-video: staged removal failed: ${error instanceof Error ? error.name : 'UnknownError'}`)
}

/**
 * 删除整批映射更新后已无任何角度引用的旧暂存项；删除成功后同步失效进程内
 * 索引，避免后续命中返回已被删除的标识。本轮授权不受影响：同图重新提交按
 * 新文件重新落盘。
 * 迁移中的 stagedId 仍被新角度引用，因此在这里被跳过；活动占用中的 stagedId
 * 也跳过——读取或上传可能正在进行，删除会打断持有方，释放后由下一次过期
 * 清扫或卸载清理回收。
 * @param host - 工具宿主面。
 * @param angles - 当前会话的角度映射。
 * @param stagedIds - 本批替换或腾空过的候选 stagedId。
 * @returns 全部无引用项处理完成后的 Promise；单项删除失败只记告警。
 */
async function removeUnreferencedStaged(
  host: MediaToolHost,
  angles: ReadonlyMap<string, AngleSlot>,
  stagedIds: ReadonlySet<string>,
): Promise<void> {
  for (const stagedId of stagedIds) {
    const referenced = [...angles.values()].some(slot => slot.stagedId === stagedId)
    if (referenced) continue
    if (host.staging.index?.occupied(stagedId) === true) continue
    try {
      await removeStaged(host.staging.dir, stagedId)
      host.staging.index?.invalidate(stagedId)
    } catch (error: unknown) {
      warnStagedRemoval(host, error)
    }
  }
}

/**
 * 将批量工具的非结构失败收敛为它唯一的稳定错误。
 * @returns `{ ok: false }` 稳定输出。
 */
function mediaStageBatchFailure(): MediaStageBatchError {
  return { ok: false, error: { code: 'workflow_invalid', message: messageOf('workflow_invalid') } }
}

function isImageOnlyTurn(sessionId: string, round: CollectRound, evidence: TurnEvidence | undefined): boolean {
  if (!round.imageMessageKeys?.length || !evidence?.bounded) return false
  const signal = 'collect:' + round.roundId
  const signals = new Set([signal, signal + ':retry'].map(key => relayUserMessageIdOf(sessionId, key)))
  const images = new Set((round.imageDeliveryKeys ?? round.imageMessageKeys).map(key => relayUserMessageIdOf(sessionId, key)))
  return evidence.consumedMessages.some(message => signals.has(message.id))
    && evidence.consumedMessages.every(message => message.source.kind === 'runtime-context'
      || (message.source.kind === 'im' && message.source.form === 'relay' && (signals.has(message.id) || images.has(message.id))))
}

function currentGroupOf(draft: SessionDraft, workflow: ResolvedWorkflow) {
  if (draft.collectingRound !== undefined) return draft.collectingRound.group
  return workflow.collectionGroups?.find(group => group.keys.some(key =>
    !draft.slots.has(key) || draft.candidates?.has(key)))
}

function collectionProgressOf(draft: SessionDraft, workflow: ResolvedWorkflow) {
  const group = currentGroupOf(draft, workflow)
  if (group !== undefined && group.keys.every(key => !draft.slots.has(key) && !draft.candidates?.has(key))) {
    return { guide: group.guide, missing: [] }
  }
  const missing = workflow.steps.filter(step => !draft.slots.has(step.key)
    && (group === undefined || (group.keys.includes(step.key) && !draft.candidates?.has(step.key))))
  return { missing }
}

function guideOf(draft: SessionDraft, workflow: ResolvedWorkflow): string {
  if (workflow.collectionGroups === undefined) return GUIDE_TEXT
  const progress = collectionProgressOf(draft, workflow)
  if (progress.guide !== undefined) return progress.guide
  if (currentGroupOf(draft, workflow) === undefined) return '照片已收齐，请查看整理结果，核对后再确认生成。'
  return missingListText({
    slots: slotLinesOf(draft, workflow),
    missing: progress.missing,
    candidates: candidateNotesOf(draft, workflow),
    unused: [], failed: [], notices: [],
  })
}

/** 会话草稿与角度映射变更前的槽位快照；用于判断一次批量提交是否改变内容。 */
function slotFingerprintOf(angles: ReadonlyMap<string, AngleSlot>): string {
  return [...angles.entries()].map(([angle, slot]) => `${angle}:${slot.mediaId}`).sort().join('|')
}

/**
 * 把批量提交后的角度映射同步进会话草稿：分配展示号、镜像槽位、记录未用图、
 * 失败图与提醒；候选、失败说明与关联提醒随替换失效；内容或模板指纹有变化时
 * 递增版本并撤销展示资格（热更使未提交的旧汇总失效，已派发请求保留原样）。
 * @param ops - 宿主编排根服务。
 * @param sessionId - 托管会话 id。
 * @param workflow - 当前解析后的工作流。
 * @param generation - 参与指纹的冻结通道与模型配置。
 * @param angles - 批量提交后的角度映射。
 * @param slotsBefore - 提交前的角度映射快照。
 * @param parsed - 本批归一化入参。
 * @param result - 本批成功投影。
 * @param fingerprintBefore - 提交前的槽位快照。
 */
function syncDraftOf(
  ops: WeixinVideoOps,
  sessionId: string,
  workflow: ResolvedWorkflow,
  generation: ToolsConfig['generation'],
  angles: ReadonlyMap<string, AngleSlot>,
  slotsBefore: ReadonlyMap<string, AngleSlot>,
  parsed: { items: MediaStageBatchItem[]; unassigned: MediaStageBatchUnassigned[]; notices: MediaStageBatchNotice[] },
  result: MediaStageBatchSuccess,
  fingerprintBefore: string,
): void {
  const draft = ops.drafts.of(sessionId)
  draft.candidates ??= new Map()
  draft.noticeRefs ??= new Map()
  draft.failedByAngle ??= new Map()
  const changed = slotFingerprintOf(angles) !== fingerprintBefore
  for (const item of parsed.unassigned) {
    if (!draft.ordinals.has(item.id)) continue
    if (!isDraftSlotted(draft, item.id)) draft.unassigned.set(item.id, item.looksLike)
  }
  for (const step of workflow.steps) {
    const slot = angles.get(step.key)
    if (slot === undefined) {
      draft.slots.delete(step.key)
      continue
    }
    const before = slotsBefore.get(step.key)
    const ordinal = draft.ordinals.get(slot.mediaId)
    if (ordinal === undefined) continue
    draft.slots.set(step.key, { mediaId: slot.mediaId, ordinal, stagedId: slot.stagedId })
    if (before === undefined || before.mediaId === slot.mediaId) continue
    // 槽位被新图占据：旧占位者的提醒与失败说明随替换失效。
    ops.drafts.dropNoticeReferences(sessionId, before.mediaId)
    const beforeOrdinal = draft.ordinals.get(before.mediaId)
    if (beforeOrdinal !== undefined) draft.failed.delete(beforeOrdinal)
    draft.failedByAngle.delete(step.key)
  }
  // 角度被新图占据后，该角度此前失败图的展示号说明与关联提醒一并失效。
  for (const step of workflow.steps) {
    if (!draft.slots.has(step.key)) continue
    const failedOrdinal = draft.failedByAngle.get(step.key)
    if (failedOrdinal === undefined) continue
    draft.failed.delete(failedOrdinal)
    draft.failedByAngle.delete(step.key)
    for (const [mediaId, ordinal] of draft.ordinals) {
      if (ordinal === failedOrdinal) {
        ops.drafts.dropNoticeReferences(sessionId, mediaId)
        break
      }
    }
  }
  for (const failure of result.failed) {
    const ordinal = draft.ordinals.get(failure.id)
    if (ordinal === undefined) continue
    draft.failed.add(ordinal)
    draft.failedByAngle.set(failure.angle, ordinal)
  }
  // 成功暂存清掉该图自己的失败说明。
  for (const item of parsed.items) {
    if (result.failed.some(failure => failure.id === item.id)) continue
    const ordinal = draft.ordinals.get(item.id)
    if (ordinal === undefined) continue
    draft.failed.delete(ordinal)
    for (const [angle, value] of draft.failedByAngle) {
      if (value === ordinal) draft.failedByAngle.delete(angle)
    }
  }
  for (const notice of parsed.notices) {
    if (draft.notices.includes(notice.text)) continue
    draft.notices.push(notice.text)
    for (const id of notice.ids) {
      const existing = draft.noticeRefs.get(id) ?? []
      draft.noticeRefs.set(id, existing.includes(notice.text) ? existing : [...existing, notice.text])
    }
  }
  // 候选随本批冲突刷新；角度已有槽位或候选已入槽时候选解决。
  for (const conflict of result.conflicts.filter(item => item.reason === 'batch')) {
    draft.candidates.set(conflict.angle, [...conflict.ids])
  }
  for (const [angle, ids] of draft.candidates) {
    if (draft.slots.has(angle)) {
      draft.candidates.delete(angle)
      continue
    }
    const remaining = ids.filter(id => !isDraftSlotted(draft, id))
    if (remaining.length === 0) draft.candidates.delete(angle)
    else draft.candidates.set(angle, remaining)
  }
  // 模板与冻结配置热更（参数、角度、提示词、文案、通道与模型）使未提交的旧汇总失效。
  const digest = specFingerprintOf(workflow, generation)
  const templateChanged = draft.specDigest !== undefined && draft.specDigest !== digest
  draft.specDigest = digest
  if (changed || templateChanged) ops.drafts.bump(sessionId)
}

/** 判断一个媒体 id 是否被草稿槽位占用。 */
function isDraftSlotted(draft: { slots: ReadonlyMap<string, { mediaId: string }> }, mediaId: string): boolean {
  return [...draft.slots.values()].some(slot => slot.mediaId === mediaId)
}

/** 齐图后 `continue` 已由程序发送核对单时的模型补答说明。 */
const STAGE_SUMMARY_SENT_NOTE = '核对单已由程序发送；请回答用户的其余问题，不要重复核对单内容，也不要再调用 current 重新发送。'

/** 齐图后核对单未能确认送达时的模型补答说明；与 current 未送达口径一致。 */
const STAGE_SUMMARY_UNDELIVERED_NOTE = '核对单未能确认送达；请在下一轮单独调用 current（direct）重新发送。'

/** 齐图但混批、丢证或整轮已有正文时不发送核对单的模型补答说明；与 current 混批口径一致。 */
const STAGE_SUMMARY_WITHHELD_NOTE = '本轮混批或已有正文，正式核对单未发送；请等本轮结束后下一轮单独调用 current（direct）重发，并向用户说明稍后会补发整理结果，不要自行拼发正式汇总。'

/** 齐图但本轮没有可核实的真实入站时不发送核对单、不授展示的模型补答说明。 */
const STAGE_SUMMARY_NO_ARRIVAL_NOTE = '这一轮没有核实到您的消息，正式核对单未发送；请让我在下一轮单独调用 current（direct）重新发送。'

/** 编排后置的发送结果：发送类别与交给模型的补答说明。 */
interface StagePostludeOutcome {
  /** 发送的正文类别；`none` 表示本批没有发送。 */
  readonly sentKind: 'summary' | 'missing' | 'none'
  /** 交给模型的补答说明；缺席表示没有需要模型知道的编排事实。 */
  readonly note?: string
}

/**
 * 编排后置：按同步后的草稿决定发送缺口清单或汇总核对单；两条汇总分件由宿主
 * 按分件协议发送，正文与确认行都确认后才按发送时的版本记展示资格——发送途中
 * 的内容变更让迟到回执无法把新版本标成已展示。齐图后的标准完整核对单与回复
 * 模式无关：`direct` 与 `continue` 都由程序发送正文与独立确认行，回执正确才授
 * 展示与确认授权——模型转述代替不了核对单，缺确认行的齐图回答会让用户在无授
 * 权时确认。独立选图或纯图片核对完成即可收尾；复合问题由模型补答其余内容，不
 * 重复核对单；发送未确认时同样如实交回。混批、丢证、整轮已有正文或没有可核实
 * 的真实入站时仍不发送不授展示，note 指示稍后单独调用，防重复与混批误授权。
 * 缺口清单只由 `direct`
 * 独占发送：`continue` 与降级把缺口事实交回模型补答。空批量查询不发送、不授
 * 展示。完整资格与 snapshot.ready、current、确认共用统一结论：未决候选、失败
 * 图与未结清的判图输入都只发一件缺口清单，已说明的未用图随完整核对单一起展
 * 示；初发前按统一资格核定（含收图窗口 quiet），在途或待判定的图片让正文以缺
 * 口事实发出，不报已齐。正文回执后、确认行发送前与授展示之前各复核一次同草
 * 稿同版本与收图窗口，窗口不静时不再继续确认行或授予展示。
 * @param host - 工具宿主面。
 * @param config - 已校验的工具配置。
 * @param sessionId - 托管会话 id。
 * @param workflow - 当前解析后的工作流。
 * @param result - 本批成功投影。
 * @param isEmptySubmission - 本批是否为空查询。
 * @param reply - 本批回复模式。
 * @param exclusive - 本批是否为独占的末次工具批次。
 * @param inboundKey - 本轮入站请求身份；动作分件（缺口清单）的归属键成分，缺
 *   席时不发送任何动作分件。
 * @returns 发送类别与模型补答说明。
 */
async function orchestratedPostlude(
  host: MediaToolHost,
  config: ToolsConfig,
  sessionId: string,
  workflow: ResolvedWorkflow,
  result: MediaStageBatchSuccess,
  isEmptySubmission: boolean,
  reply: ReplyMode,
  exclusive: boolean,
  inboundKey: string | undefined,
): Promise<StagePostludeOutcome> {
  const ops = host.ops
  if (ops === undefined) return { sentKind: 'none' }
  const draft = ops.drafts.of(sessionId)
  // 发送前捕获草稿身份与版本：owner 与展示资格都绑定发送时的草稿。
  const revisionBefore = draft.revision
  const draftId = draft.draftId
  if (result.unprocessed.length > 0 || result.failed.length > 0) return { sentKind: 'none' }
  // 空查询只回传状态，不发送也不授予展示。
  if (isEmptySubmission) return { sentKind: 'none' }
  const blocked = result.conflicts.some(conflict => conflict.reason !== 'batch')
  // 展示资格与 snapshot.ready、current、确认共用统一结论：模板与冻结配置未热更、
  // 判图输入已结清（本批未结清的提交记在 processedIds）、没有失败图与未决候选、
  // 全槽已占。已说明的未用图不阻断，随完整核对单正文一起展示。
  const { ready, window } = summaryEligibilityOf(host, config, ops, sessionId, workflow)
  // 最后一项必要判断已得到：其后的归类、渲染、归属键构造与发送编排都计入分段，
  // 缺口与汇总两条从同一判断时刻起算（验收单 §4.1）。
  const readyAtMs = ops.delivery.observerNowMs()
  if (ready && !blocked && draft.shownRevision !== draft.revision) {
    // 混批、丢证、整轮已有正文或没有可核实的真实入站时不发送不授展示：与批内
    // 其他调用一起发送会重复或误授权，没有真实入站就没有本轮授权依据，note 指
    // 示稍后单独调用。
    if (!exclusive) return { sentKind: 'none', note: STAGE_SUMMARY_WITHHELD_NOTE }
    if (inboundKey === undefined) return { sentKind: 'none', note: STAGE_SUMMARY_NO_ARRIVAL_NOTE }
    const { body, confirmLine } = renderSummaryOf(draft, workflow)
    const owner = { ownerKey: summaryOwnerKeyOf(sessionId, revisionBefore, draftId), sessionId }
    const recheck = summaryRecheckOf(host, config, ops, sessionId, workflow, revisionBefore, draftId)
    const outcome = await ops.delivery.publishSummary(owner, body, confirmLine, { body: LatencyScenes.summaryBody, confirm: LatencyScenes.summaryConfirm }, undefined, recheck, readyAtMs)
    // 正文与确认行都确认送达（或已有确证的去重命中）、收场身份未漂移，且末件回
    // 执后复核仍通过（同草稿同版本、收图窗口已静、资格未变），才按发送时草稿记
    // 展示资格；换绑或换代后的迟到回执不把旧结果当新身份的展示授权。
    const delivered = outcome.identityStable && deliveredOf(outcome.body) && deliveredOf(outcome.confirm) && await recheck()
    if (delivered) {
      ops.drafts.markShown(sessionId, revisionBefore)
      // 授予展示资格的同一结算点锁定展示授权：登记与消费按这份锁定核对归属。
      markDisplayedAuthorityOf(ops, host, sessionId, draftId, revisionBefore)
    }
    if (reply !== 'direct') {
      return {
        sentKind: delivered ? 'summary' : 'none',
        note: delivered ? STAGE_SUMMARY_SENT_NOTE : STAGE_SUMMARY_UNDELIVERED_NOTE,
      }
    }
    // 只有正文与确认行都已确认送达（或已有确证）才把本批视为已交付汇总。
    return { sentKind: delivered ? 'summary' : 'none' }
  }
  // 缺口清单只由 direct 独占发送：continue、降级或无入站身份把缺口事实交回模型补答。
  if (reply !== 'direct' || !exclusive || inboundKey === undefined) return { sentKind: 'none' }
  const candidateNotes = candidateNotesOf(draft, workflow)
  const unassignedNotes = [...draft.unassigned.entries()]
    .filter(([id]) => !isDraftSlotted(draft, id))
    .map(([id, looksLike]): PictureNoteShape => ({ ordinal: draft.ordinals.get(id) ?? 0, looksLike: ordinalizeMediaRefs(looksLike, draft.ordinals) }))
  let body = missingListText({
    slots: slotLinesOf(draft, workflow),
    ...collectionProgressOf(draft, workflow),
    candidates: candidateNotes,
    unused: unassignedNotes,
    failed: [...draft.failed].map((ordinal): PictureNoteShape => ({ ordinal, looksLike: '读取失败' })),
    notices: draft.notices.map(text => ordinalizeMediaRefs(text, draft.ordinals)),
  })
  // 收图窗口未静（在途或待判定图片）时缺口正文如实说明，不冒充完整进度。
  const progress = collectWindowProgressLineOf(window)
  if (progress !== undefined) body = `${body}\n· ${progress}`
  const ownerKey = actionOwnerKeyOf(sessionId, inboundKey, 'missing', body)
  const outcome = await ops.delivery.publishTextPart(
    { ownerKey, sessionId },
    'summary_body',
    body,
    1,
    candidateNotes.length > 0 ? LatencyScenes.candidateList : LatencyScenes.missingList,
    undefined,
    readyAtMs,
  )
  return { sentKind: deliveredOf(outcome) ? 'missing' : 'none' }
}

/** 汇总与缺口文案共用的图片说明形状。 */
interface PictureNoteShape {
  /** 展示号。 */
  readonly ordinal: number
  /** 画面描述。 */
  readonly looksLike: string
}

/** 从草稿按 steps 顺序渲染已整理槽位行。 */
function slotLinesOf(draft: { slots: ReadonlyMap<string, { ordinal: number }> }, workflow: ResolvedWorkflow) {
  return workflow.steps
    .filter(step => draft.slots.has(step.key))
    .map((step, index) => ({
      index: index + 1,
      label: step.label,
      ordinal: draft.slots.get(step.key)?.ordinal ?? 0,
    }))
}

/**
 * 按当前草稿构造整份快照；`im_workflow_spec` 与批量工具结果共用。只读，
 * 不产生副作用；候选、未用图、失败图与已选槽位都带可回指的媒体 id 与展示号。
 * `ready` 是与批量后置、`current`、确认一致的统一展示资格结论。
 * @param ops - 宿主编排根服务。
 * @param sessionId - 托管会话 id。
 * @param workflow - 当前解析后的工作流。
 * @param eligibility - 统一资格结论；由调用方按当前宿主面与配置核对。
 * @returns 草稿快照。
 */
function draftSnapshotOf(
  ops: WeixinVideoOps,
  sessionId: string,
  workflow: ResolvedWorkflow,
  eligibility: { ready: boolean },
): DraftSnapshot {
  const draft = ops.drafts.of(sessionId)
  const staged: Record<string, number> = {}
  const slots: DraftSnapshot['slots'] = []
  for (const step of workflow.steps) {
    const slot = draft.slots.get(step.key)
    if (slot === undefined) continue
    staged[step.key] = slot.ordinal
    slots.push({ angle: step.key, mediaId: slot.mediaId, ordinal: slot.ordinal })
  }
  const candidates = [...(draft.candidates ?? new Map<string, readonly string[]>()).entries()]
    .filter(([, ids]) => ids.length > 0)
    .map(([angle, ids]) => ({
      angle,
      ids: ids.map(id => ({ id, ordinal: draft.ordinals.get(id) ?? 0 })),
    }))
    .sort((left, right) => workflow.steps.findIndex(step => step.key === left.angle) - workflow.steps.findIndex(step => step.key === right.angle))
  return {
    revision: draft.revision,
    ...(draft.shownRevision === undefined ? {} : { shownRevision: draft.shownRevision }),
    versionId: workflow.version.id,
    staged,
    slots,
    missing: workflow.steps.filter(step => !draft.slots.has(step.key)).map(step => step.key),
    ...(workflow.collectionGroups === undefined ? {} : { collecting: currentGroupOf(draft, workflow)?.keys ?? [] }),
    candidates,
    unassigned: [...draft.unassigned.entries()].map(([id, looksLike]) => ({
      id,
      ordinal: draft.ordinals.get(id) ?? 0,
      looksLike,
    })),
    failed: [...draft.failed].map(ordinal => ({ ordinal })),
    notices: [...draft.notices],
    pendingConfirmation: draft.shownRevision === draft.revision,
    ready: eligibility.ready,
  }
}

/**
 * 计算一个已解析工作流的模板与冻结配置指纹；配置热更（参数、角度、提示词、
 * 文案、生成通道与模型）后指纹变化，未提交的旧汇总随之失效，随后的确认冻结
 * 与当前配置保持一致。导出供测试夹具构造与批量归类一致的草稿指纹。
 * @param workflow - 已解析工作流。
 * @param generation - 冻结进创建请求的通道与模型配置。
 * @returns 稳定指纹串。
 */
export function specFingerprintOf(workflow: ResolvedWorkflow, generation: ToolsConfig['generation']): string {
  return JSON.stringify([
    workflow.version.id,
    workflow.steps.map(step => [step.key, step.label, step.hint]),
    workflow.defaults,
    workflow.prompt,
    generation.channel,
    generation.model,
    ...(workflow.collectionGroups === undefined ? [] : [workflow.collectionGroups.map(group => group.keys)]),
  ])
}

/**
 * 读取会话未结清的判图输入：本判图轮次内已有提交但轮次未结清，或收图账本仍有
 * 已投递待判定的轮次。两种状态下素材还在变化，不授展示资格。
 * @param host - 工具宿主面。
 * @param ops - 宿主编排根服务。
 * @param sessionId - 托管会话 id。
 * @returns `pending` 为仍有待判定图片；`unjudgedCount` 是本轮尚无归类结论的张数，
 * 轮次已不可考时为 undefined。
 */
function pendingJudgementOf(
  host: MediaToolHost,
  ops: WeixinVideoOps,
  sessionId: string,
): { pending: boolean; unjudgedCount: number | undefined } {
  const draft = ops.drafts.of(sessionId)
  const round = host.collect?.collectRoundOf?.(brandString<SessionId>(sessionId))
  if (round === undefined) {
    return { pending: (draft.processedIds?.size ?? 0) > 0, unjudgedCount: undefined }
  }
  const settled = (id: string): boolean =>
    draft.processedIds?.has(id) === true
    || [...draft.slots.values()].some(slot => slot.mediaId === id)
    || draft.unassigned.has(id)
    || [...(draft.candidates?.values() ?? [])].some(ids => ids.includes(id))
  return { pending: true, unjudgedCount: round.ids.filter(id => !settled(id)).length }
}

/**
 * 汇总展示资格的统一核对：模板与冻结配置指纹一致、判图输入已结清、收图窗口已
 * 静、草稿满足 {@link isReadyForSummary}。在途、待判或未注入成功的图片都让窗
 * 口不静，正式核对单不授资格。批量后置、`snapshot.ready`、`current` 与确认共
 * 用同一份结论，避免各入口口径漂移。收图窗口面缺席时跳过窗口检查，保持无窗
 * 口面装配的既有行为。
 * @param host - 工具宿主面。
 * @param config - 已校验的工具配置。
 * @param ops - 宿主编排根服务。
 * @param sessionId - 托管会话 id。
 * @param workflow - 当前解析后的工作流。
 * @returns 资格结论与其不成立的独立原因。
 */
function summaryEligibilityOf(
  host: MediaToolHost,
  config: ToolsConfig,
  ops: WeixinVideoOps,
  sessionId: string,
  workflow: ResolvedWorkflow,
): { ready: boolean; pendingJudgement: boolean; unjudgedCount: number | undefined; specDigestChanged: boolean; window: CollectWindowFacts | undefined } {
  const draft = ops.drafts.of(sessionId)
  const specDigestChanged = draft.specDigest !== undefined && draft.specDigest !== specFingerprintOf(workflow, config.generation)
  const judgement = pendingJudgementOf(host, ops, sessionId)
  const window = host.collect?.collectWindowOf?.(brandString<SessionId>(sessionId))
  const windowQuiet = window === undefined || window.quiet
  return {
    ready: windowQuiet && !specDigestChanged && !judgement.pending && isReadyForSummary(draft, workflow),
    pendingJudgement: judgement.pending,
    unjudgedCount: judgement.unjudgedCount,
    specDigestChanged,
    window,
  }
}

/**
 * 构造一次汇总编排的中途复核：正文与确认行之间、授展示之前各自调用。核对草稿
 * 仍是发送时锁定的同一草稿同一版本、收图窗口已静、且与批量后置、`current`、
 * 确认共用的统一资格结论仍然成立；收图窗口面缺席时跳过窗口检查。任何一项漂移
 * 都不得继续确认行或授予展示。
 * @param host - 工具宿主面。
 * @param config - 已校验的工具配置。
 * @param ops - 宿主编排根服务。
 * @param sessionId - 托管会话 id。
 * @param workflow - 当前解析后的工作流。
 * @param revision - 编排入口锁定的草稿版本。
 * @param draftId - 编排入口锁定的草稿身份。
 * @returns 复核通过为 true 的异步判定。
 */
function summaryRecheckOf(
  host: MediaToolHost,
  config: ToolsConfig,
  ops: WeixinVideoOps,
  sessionId: string,
  workflow: ResolvedWorkflow,
  revision: number,
  draftId: string,
): () => Promise<boolean> {
  return async () => {
    const draft = ops.drafts.of(sessionId)
    if (draft.draftId !== draftId || draft.revision !== revision) return false
    const window = host.collect?.collectWindowOf?.(brandString<SessionId>(sessionId))
    if (window !== undefined && !window.quiet) return false
    return summaryEligibilityOf(host, config, ops, sessionId, workflow).ready
  }
}

/** 缺口清单里一个角度的候选行：模板标签与候选图的展示号。 */
interface CandidateNoteShape {
  /** 模板角度标签。 */
  readonly label: string
  /** 候选图的展示号，按提交顺序。 */
  readonly ordinals: number[]
}

/**
 * 从草稿候选构造缺口清单的候选行；展示号可回指「您发的第 k 张」。
 * @param draft - 会话草稿。
 * @param workflow - 当前解析后的工作流。
 * @returns 按 steps 顺序排列的候选行。
 */
function candidateNotesOf(draft: SessionDraft, workflow: ResolvedWorkflow): CandidateNoteShape[] {
  return [...(draft.candidates ?? new Map<string, readonly string[]>()).entries()]
    .filter(([, ids]) => ids.length > 0)
    .map(([angle, ids]) => ({
      label: workflow.steps.find(step => step.key === angle)?.label ?? angle,
      ordinals: ids.map(id => draft.ordinals.get(id) ?? 0).filter(ordinal => ordinal > 0),
    }))
    .filter(note => note.ordinals.length > 0)
    .sort((left, right) => {
      const leftKey = workflow.steps.find(step => step.label === left.label)?.index ?? Number.MAX_SAFE_INTEGER
      const rightKey = workflow.steps.find(step => step.label === right.label)?.index ?? Number.MAX_SAFE_INTEGER
      return leftKey - rightKey
    })
}

/**
 * 按收图窗口事实构造缺口正文的进度说明：在途与待判定图片各给准确张数。窗口已
 * 静或面缺席时为 undefined，缺口正文不附进度行。
 * @param window - 收图窗口事实快照。
 * @returns 一句进度说明；无需说明时为 undefined。
 */
function collectWindowProgressLineOf(window: CollectWindowFacts | undefined): string | undefined {
  if (window === undefined || window.quiet) return undefined
  if (window.inFlightIds.length > 0) return `还有 ${window.inFlightIds.length} 张图片在收取中，收齐后我会把完整清单发给您`
  if (window.pendingCount > 0) return `还有 ${window.pendingCount} 张图片等待判定，判定完成后我会把完整清单发给您`
  return '本轮收图还没有完成，稍后我会把完整清单发给您'
}

/**
 * 按当前草稿构造缺口或核对单正文；`im_video_reply` 的 `current` 动作使用。
 * `ready` 来自 {@link summaryEligibilityOf} 的统一资格：完整时渲染核对单正文
 * （已展示的版本也渲染同一正文，current 重显按新分件尝试重新发送当前版），
 * 不完整时渲染一件含候选展示号、未用图与失败图的准确缺口，判图未结清或收图
 * 窗口未静时如实说明仍在处理的图片，不冒充完整清单。
 * @param ops - 宿主编排根服务。
 * @param sessionId - 托管会话 id。
 * @param workflow - 当前解析后的工作流。
 * @param ready - 统一资格结论。
 * @param judgement - 判图事实：`pending` 为判图输入未结清；`unjudgedCount` 是
 *   尚无归类结论的张数，轮次已不可考时为 undefined。
 * @param window - 收图窗口事实；判图未结清时判图说明优先，窗口面缺席按已静处理。
 * @returns 正文。
 */
function currentTextOf(
  ops: WeixinVideoOps,
  sessionId: string,
  workflow: ResolvedWorkflow,
  ready: boolean,
  judgement: { pending: boolean; unjudgedCount: number | undefined },
  window: CollectWindowFacts | undefined,
): string {
  const draft = ops.drafts.of(sessionId)
  if (ready) {
    return renderSummaryOf(draft, workflow).body
  }
  const body = missingListText({
    slots: slotLinesOf(draft, workflow),
    ...collectionProgressOf(draft, workflow),
    candidates: candidateNotesOf(draft, workflow),
    unused: [...draft.unassigned.entries()]
      .filter(([id]) => !isDraftSlotted(draft, id))
      .map(([id, looksLike]): PictureNoteShape => ({ ordinal: draft.ordinals.get(id) ?? 0, looksLike: ordinalizeMediaRefs(looksLike, draft.ordinals) })),
    failed: [...draft.failed].map((ordinal): PictureNoteShape => ({ ordinal, looksLike: '读取失败' })),
    notices: draft.notices.map(text => ordinalizeMediaRefs(text, draft.ordinals)),
  })
  if (judgement.pending) {
    if (judgement.unjudgedCount === undefined) {
      // 判图轮次已不可考（如超时被收走）但仍有提交未结清：只说明判图未完成，
      // 不报具体张数，也不冒充完整清单。
      return `${body}\n· 本轮判图还没有完成，稍后我会把完整清单发给您`
    }
    if (judgement.unjudgedCount === 0) return body
    return `${body}\n· 本轮还有 ${judgement.unjudgedCount} 张图片在识别中，归类完成后我会把完整清单发给您`
  }
  const progress = collectWindowProgressLineOf(window)
  return progress === undefined ? body : `${body}\n· ${progress}`
}

/** 会话的内部执行面：把宿主批量执行面包装成协调器可调用的单调用入口。 */
function innerExecutorOf(host: MediaToolHost, agent: Agent): InnerExecutor {
  const tools = host.tools
  if (tools === undefined) throw new MediaWorkflowError('workflow_invalid', 'MCP tool execution service is unavailable')
  return {
    execute: (callId, toolName, args, signal) => executeInnerToolWithId(tools, agent, signal, callId, toolName, args),
  }
}

/**
 * 按调用 id 执行一个内部 MCP 工具；许可的绑定与消费都以同一个 id 进行。
 * @param tools - preset scope 继承的批量执行面。
 * @param agent - 当前托管 Agent。
 * @param signal - 取消信号。
 * @param callId - 完整内层调用 id。
 * @param name - 内部工具公共名。
 * @param args - 已含 robotId 的服务端参数。
 * @returns 内部工具的 canonical 执行结果。
 */
async function executeInnerToolWithId(
  tools: NonNullable<MediaToolHost['tools']>,
  agent: Agent,
  signal: AbortSignal,
  callId: string,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolExecutionResult> {
  const batch = await tools.execute({
    calls: [{
      type: 'tool-call',
      id: brandString<ToolCallId>(callId),
      name,
      arguments: JSON.stringify(args),
    }],
    agent,
    signal,
  })
  const result = batch.results[0]?.result
  if (result === undefined) throw new MediaWorkflowError('workflow_invalid', 'MCP tool batch returned no result')
  return result
}

/**
 * 按当前工作流步骤顺序投影服务端角度映射。
 * @param workflow - 已解析工作流。
 * @param angles - 会话级角度映射。
 * @returns 已暂存角度、缺失角度与空冲突集合的返回骨架。
 */
function stageProjectionOf(
  workflow: ResolvedWorkflow,
  angles: ReadonlyMap<string, AngleSlot>,
): { staged: Record<string, string>; missing: string[] } {
  const staged: Record<string, string> = {}
  const missing: string[] = []
  for (const step of workflow.steps) {
    const slot = angles.get(step.key)
    if (slot === undefined) {
      missing.push(step.key)
      continue
    }
    staged[step.key] = slot.stagedId
  }
  return { staged, missing }
}

/**
 * 回收除当前会话外已经没有 IM 会话记录的角度映射与模板选择。
 * @param host - 工具宿主面。
 * @param sessionId - 正在执行工具调用的托管会话 id。
 * @returns nothing。
 */
function recycleSessionState(host: MediaToolHost, sessionId: string): void {
  const hasRecord = (id: string): boolean => host.im.sessions.of(id) !== undefined
  host.angles.recycleAbsent(sessionId, hasRecord)
  host.selections.recycleAbsent(sessionId, hasRecord)
}

/**
 * 回收后返回当前会话自己的角度映射。
 * @param host - 工具宿主面。
 * @param sessionId - 托管会话 id。
 * @returns 当前会话可读写的角度映射。
 */
function sessionAnglesOf(host: MediaToolHost, sessionId: string): Map<string, AngleSlot> {
  recycleSessionState(host, sessionId)
  return host.angles.of(sessionId)
}

/**
 * 解析会话当前使用的工作流版本；未选择或没有会话时取默认版本。
 * @param host - 工具宿主面。
 * @param config - 已校验的工具配置。
 * @param sessionId - 托管会话 id。
 * @returns 当前版本投影。
 */
function currentWorkflowOf(host: MediaToolHost, config: ToolsConfig, sessionId: string | undefined): ResolvedWorkflow {
  if (sessionId === undefined) return resolveWorkflow(config)
  recycleSessionState(host, sessionId)
  return resolveWorkflow(config, host.selections.of(sessionId))
}

/**
 * 批量把图片归入服务端角度映射；结构非法时整批零写入，媒体失败只影响单项。
 * 空提交只查询当前映射，不消费待判定轮次。
 * @param host - 工具宿主面。
 * @param config - 已校验的工具配置。
 * @param args - registry 校验后的入参；对象根开放性由运行校验收紧。
 * @param exec - 工具执行上下文。
 * @returns 成功状态投影，或唯一的 `workflow_invalid` 稳定错误。
 */
export async function runMediaStageBatch(
  host: MediaToolHost,
  config: ToolsConfig,
  args: { items?: unknown; unassigned?: unknown; override?: unknown; notices?: unknown; reply?: unknown },
  exec: MediaExecutionContext & { readonly concludeTurn?: () => void; readonly callId?: string },
): Promise<MediaStageBatchSuccess | MediaStageBatchError> {
  try {
    if (exec.agent === undefined) throw new MediaWorkflowError('workflow_invalid', 'media stage batch has no agent')
    const sessionId = exec.agent.session.id
    const collectSessionId = brandString<SessionId>(sessionId)
    // 首个工具访问先等草稿恢复结算：整理以恢复稿为起点，不在恢复在途时读写新稿。
    await ensureDraftReady(host, config, sessionId)
    const workflow = currentWorkflowOf(host, config, sessionId)
    const angles = sessionAnglesOf(host, sessionId)
    const chat = homeChatOf(host, exec, 'workflow_invalid')
    const submission = parseMediaStageBatchArgs(args, new Set(workflow.steps.map(step => step.key)))
    const round = host.collect?.collectRoundOf?.(collectSessionId)
    const groupedDraft = workflow.collectionGroups === undefined ? undefined : host.ops?.drafts.of(sessionId)
    if (groupedDraft?.collectingRound !== undefined && groupedDraft.collectingRound.roundId !== round?.roundId) {
      delete groupedDraft.collectingRound
    }
    const group = groupedDraft === undefined ? undefined : currentGroupOf(groupedDraft, workflow)
    if (groupedDraft !== undefined) {
      if (submission.items.some(item => !group?.keys.includes(item.angle) && !(item.overridden && angles.has(item.angle)))) {
        return { ok: false, error: { code: 'workflow_invalid', message: '请按当前收图组整理照片。请查看 im_workflow_spec 的 snapshot.collecting，跨组换图需用户明确指定。' } }
      }
    }
    const orchestrated = host.ops !== undefined
    const beforeDraft = host.ops?.drafts.of(sessionId)
    const choice = round === undefined && submission.items.length === 1 && !submission.unassigned.length && !submission.notices.length
      ? submission.items[0] : undefined
    const choiceOrdinal = choice?.overridden && beforeDraft?.candidates?.get(choice.angle)?.includes(choice.id)
      ? beforeDraft.ordinals.get(choice.id) : undefined
    const fingerprintBefore = orchestrated ? slotFingerprintOf(angles) : ''
    const slotsBefore = orchestrated ? new Map(angles) : new Map<string, AngleSlot>()
    if (orchestrated && round !== undefined) {
      // 展示号按真实入站顺序在本批对账前分配；跨批纠正复用原映射。
      host.ops?.drafts.assignOrdinals(sessionId, round.ids)
    }
    const isEmptySubmission = submission.items.length === 0 && submission.unassigned.length === 0
    if (round !== undefined && !isEmptySubmission) {
      // 判图轮次中的写入必须有来源：本轮清单、已入槽素材或最近周期的图；未登记
      // id 整批拒绝，零写入且轮次保留（实施单 §2.3 无来源媒体禁止）。
      const known = (id: string): boolean =>
        round.ids.includes(id)
        || [...angles.values()].some(slot => slot.mediaId === id)
        || host.collect?.isRecentCollect?.(collectSessionId, id) === true
      const unknownId = [...submission.items, ...submission.unassigned].find(item => !known(item.id))
      if (unknownId !== undefined) {
        throw new MediaWorkflowError('workflow_invalid', 'batch contains media ids outside the judged round')
      }
    }
    const conflicts: MutableMediaStageBatchConflict[] = []
    const conflicted = new Set<MediaStageBatchItem>()
    if (!isEmptySubmission) {
      const grouped = new Map<string, MediaStageBatchItem[]>()
      for (const item of submission.items) {
        const sameAngle = grouped.get(item.angle) ?? []
        sameAngle.push(item)
        grouped.set(item.angle, sameAngle)
      }
      for (const [angle, candidates] of grouped) {
        const previous = groupedDraft?.candidates?.get(angle) ?? []
        if (candidates.length < 2 && (previous.length === 0 || candidates[0]?.overridden)) continue
        const uniqueIds = [...new Set([...previous, ...candidates.map(item => item.id)])]
        conflicts.push({ angle, reason: 'batch', ids: uniqueIds })
        for (const candidate of candidates) conflicted.add(candidate)
      }
      for (const item of submission.items) {
        if (conflicted.has(item)) continue
        const assignedAngle = [...angles.entries()].find(([, slot]) => slot.mediaId === item.id)?.[0]
        if (assignedAngle !== undefined && assignedAngle !== item.angle && !item.overridden) {
          conflicts.push({ angle: item.angle, reason: 'assigned', ids: [item.id] })
          conflicted.add(item)
        }
        const occupied = angles.get(item.angle)
        const isNew = host.collect?.isRecentCollect?.(collectSessionId, item.id) ?? false
        if (occupied !== undefined && occupied.mediaId !== item.id && !item.overridden && !isNew) {
          conflicts.push({ angle: item.angle, reason: 'occupied', ids: [item.id], current: occupied.mediaId })
          conflicted.add(item)
        }
      }
    }
    const failed: MediaStageBatchFailure[] = []
    const pendingStagedRemovals = new Set<string>()
    for (const item of submission.items) {
      if (conflicted.has(item)) continue
      let stagedId: string
      try {
        const staged = await stageMedia(host, chat, item.id, exec.signal, {
          ...host.staging,
          sessionId,
        })
        stagedId = staged.stagedId
      } catch (error: unknown) {
        const code = error instanceof MediaWorkflowError
          && (
            error.code === 'media_not_found'
            || error.code === 'media_expired'
            || error.code === 'media_too_large'
            || error.code === 'media_unsupported'
            || error.code === 'stage_failed'
          )
          ? error.code
          : 'stage_failed'
        failed.push({ id: item.id, angle: item.angle, code })
        continue
      }
      const oldSlot = angles.get(item.angle)
      if (oldSlot !== undefined && oldSlot.stagedId !== stagedId) {
        pendingStagedRemovals.add(oldSlot.stagedId)
      }
      const sourceEntry = [...angles.entries()].find(([angle, slot]) => angle !== item.angle && slot.mediaId === item.id)
      if (sourceEntry !== undefined) {
        pendingStagedRemovals.add(sourceEntry[1].stagedId)
        angles.delete(sourceEntry[0])
      }
      angles.set(item.angle, { stagedId, mediaId: item.id })
    }
    // 同角度的多张新图都待选，旧图不能替用户消除歧义。
    if (round && beforeDraft && !workflow.collectionGroups) {
      for (const conflict of conflicts) {
        if (conflict.reason !== 'batch') continue
        const old = angles.get(conflict.angle)
        if (old === undefined || round.ids.includes(old.mediaId)) continue
        pendingStagedRemovals.add(old.stagedId)
        angles.delete(conflict.angle)
      }
    }
    const processedIds = new Set([
      ...submission.items.map(item => item.id),
      ...submission.unassigned.map(item => item.id),
      ...conflicts.flatMap(conflict => [...conflict.ids]),
    ])
    const draftBook = orchestrated ? host.ops?.drafts : undefined
    const draftForRound = draftBook === undefined ? undefined : draftBook.of(sessionId)
    if (draftForRound !== undefined && draftForRound.processedIds === undefined) draftForRound.processedIds = new Set()
    const settledIds = draftForRound?.processedIds
    // 本轮清单中此前批次的已提交项不再计入遗漏：已入槽素材两装配通用，候选、
    // 未归属与失败图的跨批记忆由编排草稿持有。
    const settledBySlots = (id: string): boolean => [...angles.values()].some(slot => slot.mediaId === id)
    const settledByDraft = (id: string): boolean =>
      settledIds?.has(id) === true
      || draftForRound?.unassigned.has(id) === true
      || [...draftForRound?.candidates?.values() ?? []].some(ids => ids.includes(id))
    const unprocessed = round === undefined || isEmptySubmission
      ? []
      : round.ids.filter(id => !processedIds.has(id) && !settledBySlots(id) && !settledByDraft(id))
    // 本轮清单全部结算才消费轮次；unprocessed 非空时继续判图，不提前结轮。
    if (round !== undefined && !isEmptySubmission) {
      for (const id of processedIds) settledIds?.add(id)
    }
    if (round !== undefined && !isEmptySubmission && unprocessed.length === 0) {
      settledIds?.clear()
      host.collect?.settleCollectRound?.(collectSessionId, round.roundId)
    }
    if (groupedDraft !== undefined && round !== undefined && !isEmptySubmission) {
      if (unprocessed.length > 0 && group !== undefined) groupedDraft.collectingRound = { roundId: round.roundId, group }
      else delete groupedDraft.collectingRound
    }
    // 同一轮可以分几次判图。已有槽和待选项都必须来自本轮，才可从头编号。
    if (round && beforeDraft && host.ops && !workflow.collectionGroups && !failed.length && !unprocessed.length
      && !isEmptySubmission && conflicts.every(conflict => conflict.reason === 'batch')
      && host.ops.drafts.of(sessionId) === beforeDraft) {
      const ids = new Set(round.ids)
      const candidates = new Map(beforeDraft.candidates)
      for (const conflict of conflicts) candidates.set(conflict.angle, conflict.ids)
      const covers = workflow.steps.every(({ key }) => {
        const candidateIds = candidates.get(key)
        if (candidateIds?.length && candidateIds.every(id => ids.has(id))) return true
        const slot = angles.get(key)
        return slot !== undefined && ids.has(slot.mediaId)
      })
      if (covers && [...beforeDraft.ordinals.keys()].some(id => !ids.has(id))
        && submission.items.every(item => ids.has(item.id)) && submission.unassigned.every(item => ids.has(item.id))
        && submission.notices.every(notice => notice.ids.every(id => ids.has(id)))
        && ![...beforeDraft.ordinals].some(([id, ordinal]) => ids.has(id) && beforeDraft.failed.has(ordinal))) {
        for (const id of [...beforeDraft.ordinals.keys()]) {
          if (ids.has(id)) continue
          host.ops.drafts.dropMediaReferences(sessionId, id)
          host.ops.drafts.dropNoticeReferences(sessionId, id)
        }
        beforeDraft.ordinals.clear()
        beforeDraft.nextOrdinal = 1
        beforeDraft.failedByAngle?.clear()
        host.ops.drafts.assignOrdinals(sessionId, round.ids)
      }
    }
    await removeUnreferencedStaged(host, angles, pendingStagedRemovals)
    const projection = stageProjectionOf(workflow, angles)
    const result: MediaStageBatchSuccess = {
      ok: true,
      staged: projection.staged,
      missing: projection.missing,
      conflicts,
      unassigned: submission.unassigned,
      unprocessed,
      failed,
    }
    if (orchestrated && host.ops !== undefined) {
      syncDraftOf(host.ops, sessionId, workflow, config.generation, angles, slotsBefore, submission, result, fingerprintBefore)
      // 内容变更、候选与待判刷新后衔接持久化：按同会话尾链落地，失败已由运行
      // 时脱敏告警，内存稿保留。
      queueDraftSave(host, sessionId)
      const evidence = await readTurnEvidence(exec.agent.session)
      const exclusive = exclusiveBatchOf(evidence, exec.callId === undefined ? undefined : String(exec.callId))
      const imageOnly = round !== undefined && isImageOnlyTurn(sessionId, round, evidence)
      const inputs = evidence?.consumedMessages.filter(message => message.source.kind !== 'runtime-context')
      const selectionOnly = choiceOrdinal !== undefined && inputs?.length === 1 && inputs[0]?.source.kind === 'im'
        && inputs[0].source.form === 'relay' && host.ops.arrivals.selectionFor(sessionId, inputs[0].id) === choiceOrdinal
      const reply = choiceOrdinal !== undefined && !selectionOnly && inputs?.some(input => host.ops?.arrivals.hasSupplement(sessionId, input.id))
        ? 'continue' : groupedDraft !== undefined && imageOnly ? 'direct' : submission.reply
      const postlude = await orchestratedPostlude(host, config, sessionId, workflow, result, isEmptySubmission, reply, exclusive, inboundRequestKeyOf(evidence))
      if (postlude.sentKind !== 'none' && (reply === 'direct' || ((imageOnly || selectionOnly) && postlude.sentKind === 'summary'))) {
        // 独立选图或纯图片的正式核对单已完整送达；复合问题仍需模型补答。
        await concludeAfterDelivered(exec, evidence, true)
      }
      return {
        ...result,
        ...(postlude.note === undefined ? {} : { note: postlude.note }),
        snapshot: draftSnapshotOf(host.ops, sessionId, workflow, summaryEligibilityOf(host, config, host.ops, sessionId, workflow)),
      }
    }
    return result
  } catch {
    return mediaStageBatchFailure()
  }
}

/**
 * 清空一个会话的角度映射与暂存文件；删除成功后同步失效进程内索引。单个文件
 * 删除失败只记告警，不阻断其余清理。活动占用中的暂存项不删除也不失效：释放
 * 后由下一次过期清扫或卸载清理回收。
 * @param host - 工具宿主面。
 * @param sessionId - 托管会话 id。
 * @returns 被清空的角度数。
 */
async function clearSessionAngles(host: MediaToolHost, sessionId: string): Promise<number> {
  const angles = sessionAnglesOf(host, sessionId)
  for (const slot of angles.values()) {
    if (host.staging.index?.occupied(slot.stagedId) === true) continue
    try {
      await removeStaged(host.staging.dir, slot.stagedId)
      host.staging.index?.invalidate(slot.stagedId)
    } catch (error: unknown) {
      warnStagedRemoval(host, error)
    }
  }
  const cleared = angles.size
  angles.clear()
  return cleared
}

/**
 * 清空一个会话的角度映射、暂存文件与未判定收集轮次。
 * 单个文件删除失败只记告警，不阻断其余清理。宿主编排下按取消意图处理可取消
 * 草稿；已派发的意图返回真实状态，不能撤销远端，也不清创建记录。
 * @param host - 工具宿主面。
 * @param config - 已校验的工具配置；清空前的草稿恢复结算按它核对暂存与模板。
 * @param args - registry 校验后的入参；只接受可选 `reply`。
 * @param exec - 工具执行上下文。
 * @returns 成功清空的项数，或唯一的 `workflow_invalid` 稳定错误。
 */
export async function runMediaReset(
  host: MediaToolHost,
  config: ToolsConfig,
  args: Record<string, unknown>,
  exec: MediaExecutionContext & { readonly concludeTurn?: () => void; readonly callId?: string },
): Promise<MediaResetSuccess | MediaResetError> {
  try {
    const reply = replyModeOf(args, ['reply'])
    if (Object.keys(args).some(key => key !== 'reply')) throw new MediaWorkflowError('workflow_invalid', 'media reset received unexpected input')
    if (exec.agent === undefined) throw new MediaWorkflowError('workflow_invalid', 'media reset has no agent')
    const sessionId = brandString<SessionId>(exec.agent.session.id)
    recycleSessionState(host, exec.agent.session.id)
    homeChatOf(host, exec, 'workflow_invalid')
    // 清空前先等草稿恢复就绪：恢复在途时清空会被采纳的恢复稿复活，先等结算
    // 再重置。
    await ensureDraftReady(host, config, exec.agent.session.id)
    const ops = host.ops
    let dispatched = false
    if (ops !== undefined) {
      const open = ops.store.openOf(sessionId)
      dispatched = open !== undefined && ['dispatching', 'accepted', 'uncertain'].includes(open.phase)
    }
    const cleared = await clearSessionAngles(host, exec.agent.session.id)
    host.collect?.clearCollect?.(sessionId)
    if (ops !== undefined) {
      // 作废恢复资格后重置：在途恢复在采纳前复核作废标记，已清空的稿不被复活；
      // 持久化草稿行按尾链清除，行缺席幂等成功。
      ops.draftRuntime?.invalidate(sessionId)
      ops.drafts.reset(sessionId)
      // 重置只清素材整理，不清模板选择：新稿延续当前生效的模板并记录指纹，确
      // 认的冻结规格与展示按同一模板解析，不回落默认版本。
      const resetWorkflow = currentWorkflowOf(host, config, sessionId)
      const resetDraft = ops.drafts.of(sessionId)
      resetDraft.versionId = resetWorkflow.version.id
      resetDraft.specDigest = specFingerprintOf(resetWorkflow, config.generation)
      queueDraftClear(host, sessionId)
      if (!dispatched) {
        // 只清可取消草稿；创建记录与受理任务不受重置影响。
        for (const record of ops.store.ofSession(sessionId)) {
          if (['claimed', 'uploading', 'prepared'].includes(record.phase)) {
            await ops.store.mutate(record.operationId, ['claimed', 'uploading', 'prepared'], current => ({ ...current, phase: 'rejected' }))
          }
        }
      }
      if (reply === 'direct') {
        // 取消确认只在独占批次以动作分件发送：混批、丢证、有正文或无入站身份时
        // 降级为 continue；确认送达才收尾，重复取消各自发送。
        const evidence = await readTurnEvidence(exec.agent.session)
        const inboundKey = inboundRequestKeyOf(evidence)
        if (exclusiveBatchOf(evidence, exec.callId === undefined ? undefined : String(exec.callId)) && inboundKey !== undefined) {
          const text = dispatched ? DISPATCH_NOT_CANCELLABLE_TEXT : DRAFT_CANCELLED_TEXT
          // 取消事实（在途不可取消或草稿已取消）已确定：观测分段从这里起算。
          const outcome = await publishActionText(ops, sessionId, inboundKey, 'reset_notice', text, LatencyScenes.cancel, undefined, ops.delivery.observerNowMs())
          await concludeAfterDelivered(exec, evidence, deliveredOf(outcome))
        }
      }
    }
    return { ok: true, cleared }
  } catch {
    return { ok: false, error: { code: 'workflow_invalid', message: messageOf('workflow_invalid') } }
  }
}

/**
 * 为当前会话选择一个工作流版本；换到不同版本时清空该会话的角度映射、暂存与
 * 未判定轮次（两个模板的角度集合不同，已整理图片不迁移），选择当前版本不清空。
 * @param host - 工具宿主面。
 * @param config - 已校验的工具配置。
 * @param args - registry 校验后的入参。
 * @param exec - 工具执行上下文。
 * @returns 选择后生效的版本投影与版本列表，或唯一的 `workflow_invalid` 稳定错误。
 */
export async function runWorkflowSelect(
  host: MediaToolHost,
  config: ToolsConfig,
  args: { version?: unknown; reply?: unknown },
  exec: MediaExecutionContext & { readonly concludeTurn?: () => void; readonly callId?: string },
): Promise<WorkflowSelectSuccess | WorkflowSelectError> {
  try {
    const reply = replyModeOf(args, ['version', 'reply'])
    if (exec.agent === undefined) throw new MediaWorkflowError('workflow_invalid', 'workflow select has no agent')
    const versionId = args.version
    if (typeof versionId !== 'string' || versionId.trim() === '') {
      throw new MediaWorkflowError('workflow_invalid', 'workflow select requires a version id')
    }
    const version = config.versions.find(candidate => candidate.id === versionId)
    if (version === undefined) throw new MediaWorkflowError('workflow_invalid', 'unknown workflow version')
    const workflow = resolveWorkflow(config, version.id)
    recycleSessionState(host, exec.agent.session.id)
    homeChatOf(host, exec, 'workflow_invalid')
    const sessionId = brandString<SessionId>(exec.agent.session.id)
    // 切换前先等草稿恢复就绪：恢复稿的模板选择参与换版裁决，不覆盖在途恢复。
    await ensureDraftReady(host, config, exec.agent.session.id)
    const current = host.selections.of(exec.agent.session.id) ?? config.defaultVersion
    const switched = current !== version.id
    if (switched) {
      await clearSessionAngles(host, exec.agent.session.id)
      host.collect?.clearCollect?.(sessionId)
      // 真正换版：清空当前草稿和未判定轮次，建立新草稿与新编号域；作废恢复资
      // 格并按尾链清除持久化草稿行，防在途恢复或重启复活旧模板的旧稿。
      host.ops?.draftRuntime?.invalidate(sessionId)
      host.ops?.drafts.reset(sessionId)
      queueDraftClear(host, sessionId)
    }
    host.selections.set(exec.agent.session.id, version.id)
    if (host.ops !== undefined) {
      // 草稿记录真实选择的模板：冻结规格与展示都按它解析，不再回落默认版本。
      const draft = host.ops.drafts.of(sessionId)
      draft.versionId = version.id
      draft.specDigest = specFingerprintOf(workflow, config.generation)
    }
    if (host.ops !== undefined && reply === 'direct') {
      // 换版指引只在独占批次以动作分件发送：混批、丢证或有正文时降级为
      // continue；确认送达才收尾，重复换版各自发送。
      const evidence = await readTurnEvidence(exec.agent.session)
      const inboundKey = inboundRequestKeyOf(evidence)
      if (exclusiveBatchOf(evidence, exec.callId === undefined ? undefined : String(exec.callId)) && inboundKey !== undefined) {
        const draft = host.ops.drafts.of(sessionId)
        const outcome = await publishActionText(host.ops, sessionId, inboundKey, 'guide', guideOf(draft, workflow), 'guide')
        await concludeAfterDelivered(exec, evidence, deliveredOf(outcome))
      }
    }
    return {
      ok: true,
      version: { id: workflow.version.id, name: workflow.version.name, steps: workflow.steps, defaults: workflow.defaults },
      versions: listWorkflowVersions(config),
    }
  } catch {
    return { ok: false, error: { code: 'workflow_invalid', message: messageOf('workflow_invalid') } }
  }
}

/**
 * 上传一批已暂存图片。
 * @param host - 工具宿主面。
 * @param args - registry 校验后的入参。
 * @returns 成功结果或稳定错误。
 */
export async function runMediaUpload(
  host: MediaToolHost,
  args: { stagedIds?: unknown },
  exec: MediaExecutionContext,
): Promise<MediaUploadSuccess | MediaToolError> {
  try {
    if (exec.agent !== undefined) sessionAnglesOf(host, exec.agent.session.id)
    if (Object.keys(args).some(key => key !== 'stagedIds')) throw new MediaWorkflowError('workflow_invalid', 'media upload received unexpected input')
    const values = args.stagedIds
    if (!Array.isArray(values) || values.length < 1 || values.length > 9) {
      throw new MediaWorkflowError('upload_failed')
    }
    if (values.some(id => typeof id !== 'string' || id.trim() === '')) throw new MediaWorkflowError('upload_failed')
    // 暂存读取加上传全程占用引用：与编排派发路径同一保护，读取或上传失败时
    // `finally` 对称释放，避免并发清扫删除正在读取的文件。
    const index = host.staging.index
    if (index !== undefined) {
      for (const id of values) index.occupy(id)
    }
    try {
      const batch = await uploadStaged(host.staging.dir, values, host.staging.ttlMs, host.workbench, exec.signal, {
        ...host.upload,
        onFailure: (stage, detail) => {
          host.staging.logger?.warn(`yootun-im-weixin-video: media upload failed at ${stage}: ${detail}`)
        },
      })
      return { ok: true, items: batch.items }
    } finally {
      if (index !== undefined) {
        for (const id of values) index.vacate(id)
      }
    }
  } catch (error: unknown) {
    return failureOf(error)
  }
}

/**
 * 等待一个轮询间隔。
 * @param host - 工具宿主面。
 * @param args - registry 校验后的入参。
 * @param exec - 工具执行上下文。
 * @returns 成功结果或稳定错误。
 */
export async function runWait(
  host: MediaToolHost,
  args: { seconds?: unknown },
  exec: MediaExecutionContext,
): Promise<WaitSuccess | WaitToolError> {
  try {
    // 额外字段属于模型输入错误，直接进入 wait 自身契约的 wait_invalid。
    if (Object.keys(args).some(key => key !== 'seconds')) throw new MediaWorkflowError('wait_invalid')
    const seconds = args.seconds
    if (typeof seconds !== 'number') throw new MediaWorkflowError('wait_invalid')
    const waited = await waitSeconds(seconds, exec.signal, host.wait)
    return { ok: true, waitedMs: waited.waitedMs }
  } catch (error: unknown) {
    return waitFailureOf(error)
  }
}

/**
 * 向会话的主聊天发送生成中提示；会话带有创建视频任务时记录的机器人剩余次数时一并附带。
 * 提示是辅助动作：平台未确认或发送异常都算未送达，只记日志并返回
 * `sent: false`，不进入错误码，避免模型把它当成任务失败而中断轮询。
 * @param host - 工具宿主面。
 * @param args - registry 校验后的入参；只接受空对象。
 * @param exec - 工具执行上下文。
 * @returns 是否送达。
 */
export async function runGeneratingNotice(
  host: MediaToolHost,
  args: Record<string, unknown>,
  exec: MediaExecutionContext,
): Promise<NoticeDeliverySuccess | NoticeDeliveryToolError> {
  try {
    if (Object.keys(args).length > 0) throw new MediaWorkflowError('workflow_invalid', 'generating notice received unexpected input')
    if (exec.agent === undefined) throw new MediaWorkflowError('workflow_invalid')
    const chat = homeChatOf(host, exec, 'workflow_invalid')
    const sessionId = exec.agent.session.id
    const now = Date.now()
    const lastSentAt = host.noticeSentAt?.get(sessionId)
    if (lastSentAt !== undefined && now - lastSentAt < NOTICE_DEDUP_MS) return { ok: true, sent: false }
    const notice = h('message', h.text(generatingNoticeText(host.noticeBalance?.get(sessionId))))
    if (!await deliverAuxiliary(host, [chat, notice], exec, 'generating notice')) return { ok: true, sent: false }
    host.noticeSentAt?.set(sessionId, now)
    return { ok: true, sent: true }
  } catch (error: unknown) {
    return noticeDeliveryFailureOf()
  }
}

/**
 * 把角度齐全时的汇总正文作为一条独立消息发给用户；确认提示由模型作为本轮最终回复另行发出。
 * 发送是辅助动作：平台未确认或发送异常都算未送达，只记日志并返回 `sent: false`，由模型回退为一条完整消息。
 * @param host - 工具宿主面。
 * @param args - registry 校验后的入参；只接受非空且不超长的 `text`。
 * @param exec - 工具执行上下文。
 * @returns 是否送达。
 */
export async function runSummarySend(
  host: MediaToolHost,
  args: Record<string, unknown>,
  exec: MediaExecutionContext,
): Promise<NoticeDeliverySuccess | NoticeDeliveryToolError> {
  try {
    const text = args.text
    if (Object.keys(args).length !== 1 || typeof text !== 'string' || text.trim() === '' || text.length > SUMMARY_TEXT_MAX_LENGTH) {
      throw new MediaWorkflowError('workflow_invalid', 'summary send received invalid input')
    }
    if (exec.agent === undefined) throw new MediaWorkflowError('workflow_invalid')
    const chat = homeChatOf(host, exec, 'workflow_invalid')
    const sessionId = exec.agent.session.id
    const now = Date.now()
    const last = host.summarySent?.get(sessionId)
    if (last !== undefined && last.text === text && now - last.at < NOTICE_DEDUP_MS) return { ok: true, sent: false }
    if (!await deliverAuxiliary(host, [chat, h('message', h.text(text))], exec, 'summary')) return { ok: true, sent: false }
    host.summarySent?.set(sessionId, { at: now, text })
    return { ok: true, sent: true }
  } catch (error: unknown) {
    return noticeDeliveryFailureOf()
  }
}

/**
 * 向当前会话发送所选模板的示例图：版本配置了地址就用它，否则用随插件分发的内置示例图。
 * 发送是辅助动作：平台未确认或发送异常都算未送达，只记日志并返回 `sent: false`，文字指引照常回复。
 * @param host - 工具宿主面。
 * @param config - 已校验的工具配置。
 * @param args - registry 校验后的入参；只接受空对象。
 * @param exec - 工具执行上下文。
 * @returns 是否送达。
 */
export async function runGuideImage(
  host: MediaToolHost,
  config: ToolsConfig,
  args: Record<string, unknown>,
  exec: MediaExecutionContext,
): Promise<NoticeDeliverySuccess | NoticeDeliveryToolError> {
  try {
    if (Object.keys(args).length > 0) throw new MediaWorkflowError('workflow_invalid', 'guide image received unexpected input')
    if (exec.agent === undefined) throw new MediaWorkflowError('workflow_invalid')
    const workflow = currentWorkflowOf(host, config, exec.agent.session.id)
    const url = config.versions.find(version => version.id === workflow.version.id)?.exampleImageUrl ?? BUILTIN_GUIDE_IMAGE_URL
    const chat = homeChatOf(host, exec, 'workflow_invalid')
    const sent = await deliverAuxiliary(host, [chat, h('message', h('img', { src: url }))], exec, 'guide image')
    return { ok: true, sent }
  } catch (error: unknown) {
    return noticeDeliveryFailureOf()
  }
}

/**
 * 下载并发送一个视频文件。
 * @param host - 工具宿主面。
 * @param args - registry 校验后的入参。
 * @param exec - 工具执行上下文。
 * @returns 成功结果或稳定错误。
 */
export async function runSendVideo(
  host: MediaToolHost,
  args: { url?: unknown; name?: unknown },
  exec: MediaExecutionContext<Agent>,
): Promise<SendVideoSuccess | SendVideoToolError> {
  try {
    // 额外字段或非法 URL 都在建立下载前失败，因此统一进入 download_failed。
    if (Object.keys(args).some(key => key !== 'url' && key !== 'name')) throw new MediaWorkflowError('download_failed')
    if (typeof args.url !== 'string' || args.url.trim() === '') throw new MediaWorkflowError('download_failed')
    if (args.name !== undefined && typeof args.name !== 'string') throw new MediaWorkflowError('download_failed')
    if (exec.agent === undefined) throw new MediaWorkflowError('download_failed')
    const chat = homeChatOf(host, exec, 'download_failed')
    const sandboxPolicy = host.sandboxPolicyOf?.(exec.agent.session)
    const result = await sendVideoFromUrl(host, chat, args.url, args.name, exec.agent, exec.signal, host.send, sandboxPolicy)
    return { ok: true, status: result.status }
  } catch (error: unknown) {
    return sendFailureOf(error)
  }
}

/**
 * 计算 `im_workflow_spec` 的完整结果。
 * @param config - 已校验的工作流配置。
 * @param host - 工具宿主面；只读工具独立注册时可省略。
 * @param exec - 工具执行上下文。
 * @param args - registry 校验后的入参。
 * @returns 成功投影或稳定错误。
 */
export async function runWorkflowSpec(
  config: ToolsConfig,
  host: MediaToolHost | undefined,
  exec: MediaExecutionContext,
  args: object = {},
): Promise<WorkflowSpecSuccess | ReadOnlyToolError> {
  try {
    if (!isEmptyInput(args)) throw new MediaWorkflowError('workflow_invalid', 'workflow tool received input')
    const workflow: ResolvedWorkflow = host === undefined
      ? resolveWorkflow(config)
      : currentWorkflowOf(host, config, exec.agent?.session.id)
    const ops = host?.ops
    return {
      ok: true,
      version: { id: workflow.version.id, name: workflow.version.name, steps: workflow.steps, defaults: workflow.defaults },
      versions: listWorkflowVersions(config),
      ...(ops !== undefined && exec.agent !== undefined && host !== undefined
        ? { snapshot: draftSnapshotOf(ops, exec.agent.session.id, workflow, summaryEligibilityOf(host, config, ops, exec.agent.session.id, workflow)) }
        : {}),
    }
  } catch (error: unknown) {
    return readFailureOf(error)
  }
}

/**
 * 计算 `im_video_prompt` 的完整结果。
 * @param config - 已校验的工作流配置。
 * @param host - 工具宿主面；只读工具独立注册时可省略。
 * @param exec - 工具执行上下文。
 * @param args - registry 校验后的入参。
 * @returns 提示词原文或稳定错误。
 */
export async function runWorkflowPrompt(
  config: ToolsConfig,
  host: MediaToolHost | undefined,
  exec: MediaExecutionContext,
  args: object = {},
): Promise<WorkflowPromptSuccess | ReadOnlyToolError> {
  try {
    if (!isEmptyInput(args)) throw new MediaWorkflowError('workflow_invalid', 'workflow tool received input')
    const workflow = host === undefined
      ? resolveWorkflow(config)
      : currentWorkflowOf(host, config, exec.agent?.session.id)
    return { ok: true, prompt: workflow.prompt }
  } catch (error: unknown) {
    return readFailureOf(error)
  }
}

/** `im_video_reply` 的稳定结果。 */
export interface VideoReplySuccess {
  /** 成功标记。 */
  readonly ok: true
  /** 执行的动作。 */
  readonly action: 'guide' | 'current' | 'progress' | 'resend' | 'link' | 'new_draft'
  /** 动作结果。 */
  readonly outcome: 'sent' | 'none' | 'clarify' | 'refused'
  /** 已由宿主发送的消息类别；未发送时为空数组。 */
  readonly sent: string[]
  /** 需要模型继续回答的事实；direct 收尾时为空。 */
  readonly note?: string
}

/** `im_video_generate` 的稳定结果。 */
export interface VideoGenerateSuccess {
  /** 成功标记。 */
  readonly ok: true
  /** 执行的动作。 */
  readonly action: 'confirm' | 'retry_original'
  /** 动作结果：受理、复用既有意图、业务拒绝、结果不明或资格不成立。 */
  readonly outcome: 'accepted' | 'reused' | 'rejected' | 'uncertain' | 'refused'
  /** 交付状态。 */
  readonly delivery: 'not_sent' | 'confirmed' | 'failed' | 'uncertain' | 'already_sent'
  /** 已由宿主发送的消息类别。 */
  readonly sent: string[]
  /** 需要模型继续回答的事实；direct 收尾时为空。 */
  readonly note?: string
}

/** 工具执行可见的会话读取面；生产 Session 提供，最小测试面只有 id。 */
export interface TurnEventWindow {
  /** 会话 id。 */
  readonly id: string
  /** 日志长度；尾部窗口从此倒退。 */
  readonly seq?: number
  /** 尾部事件读取；生产 Session 提供，缺席时证据不足，不发送固定回复也不收尾。 */
  readEvents?(fromSeq?: number, toSeqExclusive?: number): Promise<readonly unknown[]>
}

/** 动作分件尝试号的查询上限；实际序列远短于此。 */
const MAX_PART_ATTEMPT = 64

/**
 * 在真实受控交付后结束回合；收场裁决不允许时保持继续路径，把结果交给模型。
 * 裁决使用发送前读取的同一份本轮证据：发送不产生 assistant 事件，快照在发送
 * 后仍然成立。收场只认独占批次且整轮无未发正文——先前段的回答会在轮终态孤
 * 立发出、把旧事实误报成最新结论，正文未发完的批次只发送不收场。
 * @param exec - 工具执行上下文。
 * @param evidence - 发送前读取的本轮证据。
 * @param delivered - 本次的固定回复或文件是否确认送达。
 */
async function concludeAfterDelivered<AgentType extends { readonly session: TurnEventWindow }>(
  exec: MediaExecutionContext<AgentType> & { readonly concludeTurn?: () => void; readonly callId?: string },
  evidence: TurnEvidence | undefined,
  delivered: boolean,
): Promise<void> {
  if (!delivered || !settleBatchOf(evidence, exec.callId === undefined ? undefined : String(exec.callId))) return
  exec.concludeTurn?.()
}

/**
 * 授权认领被拒绝时给用户的可行动整句；direct 由宿主直发，continue 由模型转
 * 述。句子面向用户：不说内部登记与鉴权词汇，不要求用户输入工具名或动作名，
 * 只说明为什么不能继续和用户下一步怎么做；内部拒绝原因码保留在 `RelayClaim
 * Rejection`，不进文案。
 */
const AUTHORITY_REJECTION_TEXT: Record<RelayClaimRejection, string> = {
  empty_evidence: '这一轮没有核实到您的消息，暂时不能继续操作；请重新发送您的要求。',
  not_relay: '这条消息不是来自微信聊天，不能作为您的确认依据；请在聊天里直接重新发送。',
  unknown_message: '这条消息暂时无法核实来源，不能作为您的确认依据；请重新发送。',
  ambiguous: '这一轮有几条消息一起发来，我不能确定您要确认哪一条；请一条一条分开发送。',
  superseded: '您有更新的消息还没处理完；请等最新的消息处理完后再确认。',
  not_admitted: '您的上一条消息还在送达中；请稍等片刻再试一次。',
  non_textual: '图片等非文字消息不能作为确认依据；请用文字回复。',
  sender_mismatch: '这条消息不是您本人发送的，无法确认是您的授权；请由您本人重新发送。',
  chat_mismatch: '这条消息来自其他聊天窗口，不能在这里确认；请回到原来的聊天重新发送。',
  already_consumed: '这条消息已经处理过一次，不能重复使用；请重新发送新的要求。',
  authority_missing: '这条消息发送时，完整的整理结果还没有发给您，不能作为确认依据；请让我重新发送整理结果，您核对后再确认。',
  authority_drifted: '对话已发生变化，之前展示的整理结果已失效；请让我重新发送整理结果，您核对后再确认。',
  arrival_identity_missing: '这条消息发送时会话身份无法核实，不能作为本次操作的依据；请在原来的聊天里重新发送。',
  arrival_identity_drifted: '您发送这条消息后会话已更换身份，原来的操作不能再继续；请重新发送您的要求。',
}

/**
 * 独占裁决不成立时给用户的暂停说明：只有当前批次确实声明了多个工具调用才说
 * “和其他操作同时进行”，丢证或本段已有正文等其余原因统一说这次没有处理成功，
 * 不把非并行事实误称为并行操作。句子面向用户，不暴露内部原因码。
 * @param evidence - 发送前读取的本轮证据。
 * @param actionText - 动作名（确认 / 补发 / 重试），嵌入说明。
 * @returns 可行动的中文整句。
 */
function pausedNoticeOf(evidence: TurnEvidence | undefined, actionText: string): string {
  if (evidence !== undefined && evidence.bounded && evidence.declaredToolCalls > 1) {
    return `这次${actionText}和其他操作同时进行，为避免出错已暂时搁置；请稍后再发一次。`
  }
  return `这次${actionText}暂时没有处理成功；请稍后再发一次。`
}

/** 确认授权成立但草稿身份已漂移的拒绝说明：登记与当前草稿不再是同一份。 */
const CONFIRM_STALE_DRAFT_TEXT = '整理结果已经更新，请以最新一条核对单为准重新确认。'

/**
 * direct 固定回复回执不明或部分送达时交给模型的实际状态说明；不断言发送结果，
 * 只说无法确认是否送达。只交回事实，不交回原文——模型拼发会绕过分件协议，且
 * 原文面世会与稍后的重发重复。
 */
const DIRECT_SEND_UNCONFIRMED_NOTE = '固定回复暂时无法确认是否送达；请向用户说明这条可能还没有送到，稍后再发一次试试，不要自行拼发内容。'

/** direct 固定回复明确发送失败时交给模型的实际状态说明；只有明确失败才断言失败。 */
const DIRECT_SEND_FAILED_NOTE = '固定回复发送失败；请向用户说明这次没有发送成功，请稍后再发一次，不要自行拼发内容。'

/** 模板或冻结配置热更使旧汇总失效的拒绝说明。 */
const CONFIRM_HOTSWAP_TEXT = '模板或生成参数已更新，之前的整理结果已失效；请让我重新发送整理结果，您核对后再确认。'

/** 候选、未判完输入或在途图片等未决事实的拒绝说明。 */
const CONFIRM_UNSETTLED_TEXT = '还有图片没有整理完，请等最新清单核对完成后再确认。'

/**
 * 用当前轮已消费的 relay 用户消息认领一次动作授权：按精确会话记录核对原主
 * 聊天、发送者与更新入站，再按动作门核对到达登记与当前身份的一致性，返回
 * 本轮授权消息的原始键与认领的到达登记。借到的父记录、双主并存、门内任一成
 * 分不符都拒绝；认领失败时返回可行动说明，调用方不得进入任何写端口。
 * @param ops - 宿主编排根服务。
 * @param host - 工具宿主面。
 * @param sessionId - 托管会话 id。
 * @param evidence - 发送前读取的本轮证据。
 * @param gate - 授权门：`displayed` 要求登记携带与最近展示锁定相符的展示授权
 *   且当前身份与锁定一致（确认、补交）；`session` 要求登记固化了到达时的完整
 *   身份且与当前身份全项一致，不依赖草稿展示锁（补发、取链接）。
 * @returns 授权消息键与到达登记，或带说明的拒绝。
 */
async function claimActionAuthority(
  ops: WeixinVideoOps,
  host: MediaToolHost,
  sessionId: string,
  evidence: TurnEvidence | undefined,
  gate: 'displayed' | 'session',
): Promise<{ ok: true; messageKey: string; arrival: ArrivalRecord } | { ok: false; reply: string }> {
  // 消费按精确记录核对：`sessions.of` 沿委派链借到的父记录不承载本会话身份，
  // 不用于授权核对。唯一可写主聊天不可考（双主并存或没有主绑定）时同样拒绝。
  const record = exactSessionRecordOf(host, sessionId)
  const homeChat = soleWritableHomeChatOf(record)
  if (record === undefined || homeChat === undefined) {
    return { ok: false, reply: '暂时无法核实当前微信会话归属，请稍后在原聊天重试。' }
  }
  // 认领发送者以所有权记录的原聊天键为准：真实私聊键 `weixin:<bot>|user:<id>`
  // 的原用户来自键本身，与登记面、被消费的 relay 各自独立，触发消息缺席或被
  // 替换都不影响原人实际消费的登记的可用性；不读最新触发消息，也不以当前发
  // 送者自证。合成键解析不出原用户段时回落触发消息的发送者，仍缺席即没有可
  // 核实的发送者身份。
  const senderId = homeChatUserOf(homeChat) ?? host.im.sessions.trigger?.(brandString<SessionId>(sessionId))?.sender.id
  if (senderId === undefined) {
    return { ok: false, reply: AUTHORITY_REJECTION_TEXT.empty_evidence }
  }
  // 展示门核对登记携带的展示授权与当前身份；会话门核对登记固化的到达身份与
  // 当前身份全项一致（代次、唯一主聊天、机器人、归属材料）——双主或归属不全
  // 期间的到达没有固化身份，身份恢复后也不放行。当前身份成分不全时无可比较
  // 的门材料，先拒绝。取消草稿、另起新稿或重启后没有展示锁定，补发与取链接
  // 不因此被误拦；到达聊天与发送者仍在认领内按所有权记录核对。
  let gateInput: { authority: SessionIdentity } | { sessionGate: ArrivalIdentity }
  if (gate === 'displayed') {
    gateInput = { authority: sessionIdentityOf(record) }
  } else {
    const identity = sessionIdentityOf(record)
    if (identity.generation === undefined || identity.chat === undefined
      || identity.botId === undefined || identity.ownership === undefined) {
      return { ok: false, reply: '暂时无法核实当前微信会话归属，请稍后在原聊天重试。' }
    }
    gateInput = { sessionGate: { generation: identity.generation, chat: identity.chat, botId: identity.botId, ownership: identity.ownership } }
  }
  const claim = ops.arrivals.claimArrival(sessionId, {
    events: evidence?.consumedMessages ?? [],
    homeChat,
    senderId,
    ...gateInput,
  })
  if (claim.outcome === 'rejected') return { ok: false, reply: AUTHORITY_REJECTION_TEXT[claim.reason] }
  return { ok: true, messageKey: claim.record.messageKey, arrival: claim.record }
}

/**
 * 展示完成后锁定本次展示授权：按精确会话记录固化原身份（代次、唯一可写主聊天
 * 与机器人、归属材料摘要）同原稿原版本一起记录，供到达登记与动作消费按同一
 * 派生核对。借父、双主或归属不全时不产生授权——无精确记录不可赋权；锁定只存
 * 进程内，不落持久化。调用方须在展示资格成立与收场身份复核通过的同一结算点
 * 调用，不跨 await 重读身份。
 * @param ops - 宿主编排根服务。
 * @param host - 工具宿主面。
 * @param sessionId - 托管会话 id。
 * @param draftId - 展示时的草稿身份。
 * @param revision - 展示授予的版本。
 * @returns nothing。
 */
function markDisplayedAuthorityOf(
  ops: WeixinVideoOps,
  host: MediaToolHost,
  sessionId: string,
  draftId: string,
  revision: number,
): void {
  const identity = sessionIdentityOf(exactSessionRecordOf(host, sessionId))
  if (identity.generation === undefined || identity.chat === undefined || identity.botId === undefined || identity.ownership === undefined) return
  ops.arrivals.markDisplayed(sessionId, {
    draftId,
    revision,
    generation: identity.generation,
    chat: identity.chat,
    botId: identity.botId,
    ownership: identity.ownership,
  })
}

/**
 * 冻结占用前的确认资格复核：授权登记之后草稿或环境的变化让旧确认失去对象。
 * 同版异稿与到达后的会话换代按登记字段复核；模板指纹、候选、未判完输入、失败
 * 图按与汇总展示资格共用的统一结论复核；收图窗口不静按窗口事实复核，窗口面缺
 * 席时跳过。未决事实只在展示资格成立时才在此拒绝——未展示的草稿由确认端口的
 * 展示资格核对先拒绝，拒绝理由指向先完成核对而不是素材未定。任一项成立都在
 * 上传前拒绝。
 * @param eligibility - 统一资格结论。
 * @param window - 当前收图窗口事实；窗口面缺席时为 undefined。
 * @param arrival - 本轮认领的到达登记。
 * @param draft - 当前会话草稿。
 * @param record - 精确会话记录；缺席时跳过代次核对。
 * @returns 拒绝说明；资格成立时为 undefined。
 */
function confirmationBlockOf(
  eligibility: { ready: boolean; specDigestChanged: boolean; pendingJudgement: boolean },
  window: CollectWindowFacts | undefined,
  arrival: ArrivalRecord,
  draft: SessionDraft,
  record: ImSessionRecord | undefined,
): string | undefined {
  if (arrival.draftId !== undefined && arrival.draftId !== draft.draftId) return CONFIRM_STALE_DRAFT_TEXT
  if (arrival.generation !== undefined && record !== undefined && arrival.generation !== record.generation) return CONFIRM_STALE_DRAFT_TEXT
  if (draft.shownRevision !== draft.revision) return undefined
  if (eligibility.specDigestChanged) return CONFIRM_HOTSWAP_TEXT
  if (eligibility.pendingJudgement) return CONFIRM_UNSETTLED_TEXT
  if (window !== undefined && !window.quiet) return CONFIRM_UNSETTLED_TEXT
  if (!eligibility.ready) return CONFIRM_UNSETTLED_TEXT
  return undefined
}

/**
 * 一个草稿的汇总分件归属键：绑定会话、版本与草稿身份。同一草稿内的重入按回执
 * 去重；重置或恢复出的不同草稿即使落在同一版本号也各持独立键，不共用旧 IM 回
 * 执行。键只进本地分件账本与发送 id 摘要，草稿 id 不以明文到达平台。
 * @param sessionId - 托管会话 id。
 * @param revision - 发送时锁定的草稿版本。
 * @param draftId - 发送时锁定的草稿身份。
 * @returns 稳定归属键。
 */
function summaryOwnerKeyOf(sessionId: string, revision: number, draftId: string): string {
  return `${draftOwnerKeyOf(sessionId, revision)}|${draftId}`
}

/**
 * 一个动作分件的归属键：绑定会话、本轮唯一真实入站身份、动作分段与载荷摘要。
 * 键不携带草稿版本号——版本号与尝试号计数都活在进程内存，冷启动恢复出的同版
 * 本草稿若沿用它们，重启后从 1 重取的尝试号会与持久微信旧回执拼出同一个发送
 * id，新回复被持久回执去重吞掉；入站身份每条消息唯一且跨重启稳定。同一入站内
 * 的同动作同文本重放拼出同一键，按回执幂等不重发；载荷变化（如先后两份不同的
 * 缺口清单）派生新键各自发送。同一入站内不同动作分段互不去重。
 * @param sessionId - 托管会话 id。
 * @param inboundKey - 本轮入站请求身份（已消费 relay 消息 id）。
 * @param action - 动作分段名。
 * @param text - 分件完整文本；进键的是它的摘要。
 * @returns 稳定归属键。
 */
function actionOwnerKeyOf(sessionId: string, inboundKey: string, action: string, text: string): string {
  const digest = payloadDigestOf(text)
  return `action:${sessionId}:${inboundKey}:${action}:${digest.slice(0, 16)}`
}

/**
 * 读取本轮入站请求身份：当前入站段最后一条已消费 relay 消息的 id，与入站认领
 * 的触发消息同口径。段内多条消息同段保留，最后一条代表本轮请求边界；缺席（证
 * 据不足或无已消费消息）为 undefined，动作分件不得发送。
 * @param evidence - 发送前读取的本轮证据。
 * @returns 本轮入站请求身份；缺席时为 undefined。
 */
function inboundRequestKeyOf(evidence: TurnEvidence | undefined): string | undefined {
  return evidence?.consumedMessages[evidence.consumedMessages.length - 1]?.id
}

/**
 * 查询一个 owner 与分件种类的下一个可用尝试号；已结算尝试不重用，用户新一次
 * 主动动作总是新分件尝试，同尝试的在途与重入仍由分件账本合并。
 * @param ops - 宿主编排根服务。
 * @param ownerKey - 动作分件归属键。
 * @returns 最小的未登记尝试号。
 */
function nextAttemptOf(ops: WeixinVideoOps, ownerKey: string, kind: DeliveryPartKind = 'summary_body'): number {
  for (let attempt = 1; attempt <= MAX_PART_ATTEMPT; attempt += 1) {
    if (ops.delivery.partOf(ownerKey, kind, attempt) === undefined) return attempt
  }
  return MAX_PART_ATTEMPT
}

/**
 * 把一条固定回复作为动作分件发送；动作键绑定本轮唯一真实入站身份与动作分段，
 * 尝试号固定为 1——同一入站请求的重放（同运行时重入或重启后重放）拼出同一个
 * 发送 id，按分件账本与持久回执幂等，不再重复发送；用户发新消息即新入站身份，
 * 新键从同一尝试号起算，重试可用。提供入口锁定身份时按它投递，身份漂移后不再
 * 发送任何目标。
 * @param ops - 宿主编排根服务。
 * @param sessionId - 托管会话 id。
 * @param inboundKey - 本轮入站请求身份；调用方必须在独占批次内取得它，缺席时
 *   不得调用。
 * @param action - 动作分段名。
 * @param text - 完整文本。
 * @param scene - 时延观测场景名；缺省按分件种类记录。
 * @param identity - 编排入口锁定的出站身份；缺席时由分件账本现场锁定。
 * @param readyAtMs - 业务事实确定时刻预取的单调毫秒读数；传入时分段以它为起点。
 * @returns 分件结算。
 */
function publishActionText(
  ops: WeixinVideoOps,
  sessionId: string,
  inboundKey: string,
  action: string,
  text: string,
  scene?: string,
  identity?: DeliveryIdentity,
  readyAtMs?: number,
): Promise<PartOutcome> {
  const ownerKey = actionOwnerKeyOf(sessionId, inboundKey, action, text)
  return ops.delivery.publishTextPart({ ownerKey, sessionId, ...(identity === undefined ? {} : { identity }) }, 'summary_body', text, 1, scene, undefined, readyAtMs)
}

/**
 * 以递增尝试号编排汇总两件：派发顺序、补发规则与身份复核全部走分件账本的统一
 * 编排，不旁路。每次调用都取新的尝试号，用户主动重显不会命中原回执去重；载荷
 * 冲突不改号补发，合并版已确认重入按两件已发诚实投影。`recheck` 在正文回执后、
 * 确认行发送前调用，草稿或收图窗口漂移时确认行不再继续。
 * @param ops - 宿主编排根服务。
 * @param ownerKey - 草稿分件归属键。
 * @param sessionId - 托管会话 id。
 * @param body - 汇总正文（不含确认行）。
 * @param confirmLine - 确认行。
 * @param scenes - 正文与确认行的观测场景名。
 * @param recheck - 正文已发后的中途复核；缺席时不复核。
 * @param readyAtMs - `ReviewSpec` 确定时刻预取的单调毫秒读数；正文首件的分段以
 *   它为起点。
 * @returns 正文与确认行的最终状态与收场身份复核结论。
 */
function publishReviewSummary(
  ops: WeixinVideoOps,
  ownerKey: string,
  sessionId: string,
  body: string,
  confirmLine: string,
  scenes?: { body?: string; confirm?: string },
  recheck?: () => Promise<boolean> | boolean,
  readyAtMs?: number,
): Promise<{ body: PartOutcome; confirm: PartOutcome; identityStable: boolean }> {
  const nextOf = (kind: DeliveryPartKind): number => nextAttemptOf(ops, ownerKey, kind)
  return ops.delivery.publishSummary({ ownerKey, sessionId }, body, confirmLine, scenes, {
    body: () => nextOf('summary_body'),
    confirm: () => nextOf('summary_confirm'),
    retry: () => nextOf('summary_confirm'),
    merged: () => nextOf('merged_summary'),
  }, recheck, readyAtMs)
}

/** 任务短标识的形态：`t` 加不为 0 开头的十进制数字。 */
const TARGET_REF_PATTERN = /^t([1-9]\d*)$/u

/** 任务短编号的取值空间上界：八位十进制；单会话记录数远小于空间，撞号即拒绝不猜测。 */
const TASK_REF_SPACE = 100_000_000

/** 任务短编号的派生域标签：与本地意图 id 一起进摘要，编号域内稳定且不含原始 id。 */
const TASK_REF_DOMAIN = 'yootun-im-weixin-video/task-ref/1'

/**
 * 从本地意图 id 派生会话内稳定的任务短编号：纯摘要派生，目标列表的过滤组成、
 * 任务状态变化与进程重启都不改变编号，列表行号不随过滤漂移；编号不含原始
 * 服务端或本地 id 的任何明文段。
 * @param operationId - 本地意图 id。
 * @returns `t` 加一至八位十进制数字。
 */
export function taskRefOf(operationId: string): string {
  const digest = createHash('sha256').update(`${TASK_REF_DOMAIN}\n${operationId}`, 'utf8').digest()
  const value = 1 + digest.readUInt32BE(0) % (TASK_REF_SPACE - 1)
  return `t${value}`
}

/**
 * 读取入参中的任务短标识；缺席为 undefined，形态非法按模型输入错误拒绝。
 * @param args - 已校验字段集合内的工具入参。
 * @returns 短标识；未提供时为 undefined。
 * @throws {MediaWorkflowError} 形态不是字符串或不是 `t<N>` 时为 `workflow_invalid`。
 */
function targetRefValueOf(args: { readonly targetRef?: unknown }): string | undefined {
  const ref = args.targetRef
  if (ref === undefined) return undefined
  if (typeof ref !== 'string' || TARGET_REF_PATTERN.test(ref.trim()) === false) {
    throw new MediaWorkflowError('workflow_invalid', 'video reply targetRef must be a t-number from the task list')
  }
  return ref.trim()
}

/**
 * 在一份任务记录列表内把短标识解析回意图 id：按派生编号精确匹配，候选中恰好
 * 一条相符才放行；未知编号、旧列表序号与派生撞号都不猜对象，返回 undefined，
 * 映射天然验证归属。
 * @param records - 当前类别的任务记录，按受理先后。
 * @param ref - 模型提供的短标识。
 * @returns 意图 id；未知、越界或撞号歧义时为 undefined。
 */
function targetOperationIdOf(records: readonly OperationRecord[], ref: string): string | undefined {
  if (TARGET_REF_PATTERN.test(ref) === false) return undefined
  const matched = records.filter(record => taskRefOf(record.operationId) === ref)
  return matched.length === 1 ? matched[0]?.operationId : undefined
}

/**
 * 比较两份归属材料摘要是否逐项一致：任一成分不同即身份不符。
 * @param left - 操作记录受理时固化的归属材料。
 * @param right - 当前会话记录按同一派生重算的归属材料。
 * @returns 全部成分一致时为 true。
 */
function operationOwnershipEqualsOf(left: OperationOwnership, right: OperationOwnership): boolean {
  return left.ownerDigest === right.ownerDigest
    && left.cwdDigest === right.cwdDigest
    && left.keyDigest === right.keyDigest
    && left.agentPreset === right.agentPreset
}

/** 派生撞号导致短编号无法唯一指认时的列表拒绝说明。 */
const TASK_LIST_UNAVAILABLE_TEXT = '暂时无法列出可选任务，请稍后再试。'

/** 身份过滤后没有可补发任务的说明；只承诺当前对话的局限，不泄露其他身份下旧任务的存在，也不引导跨会话查询。 */
const RESEND_EMPTY_TEXT = '本次对话里还没有可补发的已生成视频；请先确认任务已完成。'

/** 身份过滤后没有可取链接任务的说明；只承诺当前对话的局限，不泄露其他身份下旧任务的存在，也不引导跨会话查询。 */
const LINK_EMPTY_TEXT = '本次对话里还没有已生成的视频；请先确认任务已完成。'

/**
 * 渲染多目标任务的选择列表：会话内稳定短编号、模板与受理时间，不含任何服务端
 * id 或本地 id。编号按 {@link taskRefOf} 从意图 id 派生，列表组成变化不改变已
 * 展示编号；候选内派生撞号时编号不再唯一指认，不给列表不出歧义行。
 * @param records - 当前类别的任务记录，按受理先后。
 * @param verb - 动作词（「查询」「补发」等）。
 * @returns 多行中文列表；候选为空或撞号时返回对应的不可选说明。
 */
function taskListTextOf(records: readonly OperationRecord[], verb: string): string {
  if (records.length === 0) return '本次对话里没有可选的任务。'
  const now = Date.now()
  const refs = records.map(record => taskRefOf(record.operationId))
  if (new Set(refs).size !== refs.length) return TASK_LIST_UNAVAILABLE_TEXT
  const lines = records.map((record, index) => {
    const minutes = Math.floor((now - record.wait.acceptedAt) / 60_000)
    const timing = minutes > 0 ? `，约 ${minutes} 分钟前受理` : ''
    const ref = refs[index] ?? ''
    return `· ${ref}：${record.spec.versionId}${timing}，回复「${verb} ${ref}」选择这一条`
  })
  return ['当前有多个任务，请先说明对象：', ...lines].join('\n')
}

/**
 * 按当前精确会话身份过滤任务目标：代次、唯一可写主聊天、机器人与归属材料全项
 * 一致的原任务才进入列表与可选集合。换绑、换代或借父会话后的旧任务不显示、不
 * 可选，也不给下游缺省目标留旧任务入口；当前精确记录缺席（借父或无记录）时返
 * 回空集——身份不可核实就不显示任何任务。记录缺归属材料的旧行同样排除，与下
 * 游编排侧的身份裁决同口径。
 * @param host - 工具宿主面。
 * @param sessionId - 托管会话 id。
 * @param records - 按状态筛过的候选记录。
 * @returns 属于当前会话身份的候选，保持受理先后。
 */
function identityTargetsOf(host: MediaToolHost, sessionId: string, records: readonly OperationRecord[]): OperationRecord[] {
  const record = exactSessionRecordOf(host, sessionId)
  if (record === undefined) return []
  const ownership = sessionOwnershipOf(record)
  const homeChat = soleWritableHomeChatOf(record)
  const botId = homeChat === undefined ? undefined : weixinBotIdOfChat(homeChat)
  return records.filter(item =>
    item.generation === record.generation
    && item.homeChat === homeChat
    && item.botId === botId
    && item.ownership !== undefined
    && operationOwnershipEqualsOf(item.ownership, ownership))
}

/**
 * 读取受理通知分件的确认事实；首条失败只认受限补发的结算，不把在途或不明的
 * 回执当成已送达。
 * @param ops - 宿主编排根服务。
 * @param operationId - 意图 id。
 * @returns 通知已确认送达时为 true。
 */
function noticeDeliveredOf(ops: WeixinVideoOps, operationId: string): boolean {
  const first = ops.delivery.partOf(operationId, 'generating_notice', 1)
  if (first === undefined) return false
  if (first.state === 'confirmed') return true
  if (first.state === 'failed') return ops.delivery.partOf(operationId, 'generating_notice', 2)?.state === 'confirmed'
  return false
}

/**
 * 读取一条已终态意图的终态通知确认事实：终态说明分件已确认送达，或发送明确
 * 失败后给的链接兜底已确认送达。文件送达不明的待核对说明按它自己的结算为准，
 * 在途或不明的回执不算已通知。
 * @param ops - 宿主编排根服务。
 * @param operationId - 意图 id。
 * @returns 终态通知已确认送达时为 true。
 */
function terminalReceiptDeliveredOf(ops: WeixinVideoOps, operationId: string): boolean {
  const receipt = ops.delivery.partOf(operationId, 'video_receipt', 1)
  if (receipt?.state === 'confirmed') return true
  return ops.delivery.partOf(operationId, 'video_link', 1)?.state === 'confirmed'
}

/**
 * 把一个托管 Agent 的内部执行面接线给根服务；后台创建与查询经该执行面受控调
 * 用。工具执行入口与启动恢复接线共用；执行上下文持有完整 Agent，因此无窄化。
 * @param host - 工具宿主面。
 * @param agent - 托管 Agent。
 * @returns nothing。
 */
export function attachInnerExecutor(host: MediaToolHost, agent: Agent): void {
  const ops = host.ops
  if (ops === undefined || host.tools === undefined) return
  ops.attachExecutor(String(agent.session.id), innerExecutorOf(host, agent))
}

/** 接线会话的宿主面：会话记录、工作流解析、上传与文件发送的注入面。 */
function ensureOpsFaces<AgentType extends { readonly session: TurnEventWindow }>(
  host: MediaToolHost,
  config: ToolsConfig,
  exec: MediaExecutionContext<AgentType>,
): void {
  if (exec.agent === undefined) return
  ensureOpsFacesForAgent(host, config, exec.agent)
}

/**
 * 提交当前内存草稿的保存；草稿运行时缺席（未接入持久化面）时零动作。同会话
 * 排队与卸载排空由草稿运行时统一执行，工具只负责提交并保持失败可见。
 * @param host - 工具宿主面。
 * @param sessionId - 托管会话 id。
 * @returns nothing。
 */
function queueDraftSave(host: MediaToolHost, sessionId: string): void {
  const runtime = host.ops?.draftRuntime
  if (runtime === undefined) return
  void runtime.save(sessionId).then(
    outcome => { if (!outcome.ok) host.staging.logger?.warn(`yootun-im-weixin-video: draft save failed: ${outcome.reason}`) },
    error => { host.staging.logger?.warn(`yootun-im-weixin-video: draft save failed: ${error instanceof Error ? error.name : 'UnknownError'}`) },
  )
}

/**
 * 提交当前代次持久化草稿行的清除；草稿运行时缺席（未接入持久化面）时零动作。
 * 同会话排队与卸载排空由草稿运行时统一执行，工具只负责提交并保持失败可见。
 * @param host - 工具宿主面。
 * @param sessionId - 托管会话 id。
 * @returns nothing。
 */
function queueDraftClear(host: MediaToolHost, sessionId: string): void {
  const runtime = host.ops?.draftRuntime
  if (runtime === undefined) return
  void runtime.clear(sessionId).then(
    outcome => { if (!outcome.ok) host.staging.logger?.warn(`yootun-im-weixin-video: draft clear failed: ${outcome.reason}`) },
    error => { host.staging.logger?.warn(`yootun-im-weixin-video: draft clear failed: ${error instanceof Error ? error.name : 'UnknownError'}`) },
  )
}

/**
 * 构造草稿恢复的暂存与模板核对端口：暂存按生产同口径读文件并核对幂等键的
 * 聊天键与媒体 id 段（行无主聊天证据时只按可读性核对），模板按 tools 配置
 * 解析当前步骤键，版本不在配置内时无法核对。
 * @param host - 工具宿主面。
 * @param config - 已校验的工具配置。
 * @returns 恢复核对端口。
 */
function draftRecoveryPortsOf(host: MediaToolHost, config: ToolsConfig): DraftRecoveryPorts {
  return {
    stagedReadable: async (stagedId, media) => {
      try {
        const staged = await readStaged(host.staging.dir, stagedId, host.staging.ttlMs)
        if (media === undefined || media.chat === undefined) return true
        const [chat, mediaId] = staged.meta.idempotencyKey.split('\0')
        return chat === media.chat && mediaId === media.mediaId
      } catch {
        return false
      }
    },
    versionSteps: versionId => {
      try {
        return resolveWorkflow(config, versionId).steps.map(step => step.key)
      } catch {
        return undefined
      }
    },
  }
}

/**
 * 把一份恢复采纳的草稿投影进宿主内存状态：角度映射按恢复稿的槽位重建，模板
 * 选择按恢复稿的版本重建。展示序号与下一展示号由草稿账本持有，不投影；展示
 * 资格已随采纳撤销，不恢复旧授权。
 * @param host - 工具宿主面。
 * @param sessionId - 托管会话 id。
 * @param draft - 恢复采纳的草稿。
 * @returns nothing。
 */
function adoptDraftIntoHost(host: MediaToolHost, sessionId: string, draft: SessionDraft): void {
  const angles = host.angles.of(sessionId)
  angles.clear()
  for (const [angle, slot] of draft.slots) angles.set(angle, { stagedId: slot.stagedId, mediaId: slot.mediaId })
  if (draft.versionId !== undefined) host.selections.set(sessionId, draft.versionId)
}

/**
 * 等一个会话的持久化草稿恢复结算并就绪：启动恢复与首次工具访问共享同一恢复
 * 结论，进程内成功至多一次。本进程内已有草稿活动的会话不触发恢复——恢复稿
 * 不得覆盖进程内新整理；恢复采纳换成持久化稿的原草稿身份时，把恢复稿投影进
 * 宿主内存状态（至多投影一次）。
 * @param host - 工具宿主面。
 * @param config - 已校验的工具配置。
 * @param sessionId - 托管会话 id。
 * @returns nothing；草稿运行时缺席（未接入持久化面）时零动作。
 */
export async function ensureDraftReady(host: MediaToolHost, config: ToolsConfig, sessionId: string): Promise<void> {
  const ops = host.ops
  const runtime = ops?.draftRuntime
  if (ops === undefined || runtime === undefined) return
  // 活跃 = 槽位、展示号、未用图、提醒、失败说明、失败角度、候选或待判任一非
  // 空；空稿不挡恢复（恢复失败留下的空稿允许重试）。
  const current = ops.drafts.of(sessionId)
  const active = current.slots.size > 0 || current.ordinals.size > 0 || current.unassigned.size > 0
    || current.notices.length > 0 || current.failed.size > 0
    || (current.candidates?.size ?? 0) > 0 || (current.processedIds?.size ?? 0) > 0
    || (current.noticeRefs?.size ?? 0) > 0 || (current.failedByAngle?.size ?? 0) > 0
  if (active) return
  // 恢复前记录内存稿身份：空稿的随机身份与恢复稿的持久化身份不同，恢复采纳
  // 后据此判断本次调用是否需要投影。
  const before = current.draftId
  const result = await runtime.restore(sessionId, draftRecoveryPortsOf(host, config))
  const draft = ops.drafts.of(sessionId)
  if (!result.ok || draft.draftId === before) return
  adoptDraftIntoHost(host, sessionId, draft)
}

/**
 * 确认移除失效图后同步旧角度表：按恢复核对端口逐槽复核暂存可读与归属，失效
 * 槽位从角度映射删除，防止后续批量整理以角度映射为权威把失效图镜像回草稿。
 * @param host - 工具宿主面。
 * @param config - 已校验的工具配置。
 * @param sessionId - 托管会话 id。
 * @returns nothing。
 */
async function dropInvalidatedAngles(host: MediaToolHost, config: ToolsConfig, sessionId: string): Promise<void> {
  const angles = host.angles.of(sessionId)
  if (angles.size === 0) return
  const chat = writableChat(exactSessionRecordOf(host, sessionId))
  const ports = draftRecoveryPortsOf(host, config)
  for (const [angle, slot] of [...angles.entries()]) {
    const readable = await ports.stagedReadable(slot.stagedId, {
      mediaId: slot.mediaId,
      ...(chat === undefined ? {} : { chat: String(chat) }),
    })
    if (!readable) angles.delete(angle)
  }
}

/**
 * 按一个托管 Agent 接线会话的宿主面：会话记录、工作流解析、上传与文件发送的
 * 注入面。工具执行入口与启动恢复接线共用同一构造，恢复路径没有执行上下文。
 * 接线只读取会话 id，参数只要求该窄面；完整 Agent 的执行面由 attachInnerExecutor
 * 单独接线。接线完成即触发该会话的草稿恢复：启动恢复不依赖新消息或工具，首
 * 个工具经同一恢复结算就绪。
 * @param host - 工具宿主面。
 * @param config - 已校验的工具配置。
 * @param agent - 托管 Agent；只要求携带会话 id 的窄面。
 * @returns nothing。
 */
export function ensureOpsFacesForAgent(host: MediaToolHost, config: ToolsConfig, agent: { readonly session: { readonly id: string } }): void {
  const ops = host.ops
  if (ops === undefined) return
  const sessionId = agent.session.id
  const chat = writableChat(exactSessionRecordOf(host, sessionId))
  ops.provideFaces({
    // 会话记录按原 id 精确读取并复核返回的会话 id：任何会话接入后该读取面对
    // 原会话仍然精确，不沿会话链借用父记录。
    sessionRecordOf: id => exactSessionRecordOf(host, id),
    workflowOf: versionId => {
      try {
        return resolveWorkflow(config, versionId)
      } catch {
        return undefined
      }
    },
    workbenchOf: () => host.workbench,
    ...(() => {
      const uploadOptions = host.upload
      return uploadOptions === undefined ? {} : { uploadOptionsOf: () => uploadOptions }
    })(),
    sendVideoOf: chat === undefined || host.agentOf === undefined
      ? () => undefined
      : (id) => {
        // 发送目标、会话归属与分件去重 id 都以编排方复核会话（VideoSendContext）
        // 为准，不重新解析目标，避免下载期间换代换绑后把文件投递到新聊天。
        return async (url, name, context) => {
          let current: Agent | undefined
          try { current = await host.agentOf?.(id) } catch { current = undefined }
          if (current === undefined) return { status: 'failed', error: 'video send has no current generation agent' }
          return sendVideoPublishChecked(host, context, url, name, current, ops.backgroundSignal, host.send, host.sandboxPolicyOf?.(current.session))
        }
      },
  })
  // 接线完成即触发草稿恢复：与操作续查并行，不互等；恢复在途时首个工具经
  // ensureDraftReady 共享同一结算后继续。
  void ensureDraftReady(host, config, sessionId)
}

export async function tryQuickReply(host: MediaToolHost, config: ToolsConfig, agent: Agent, id: string, signal: AbortSignal): Promise<boolean> {
  const ops = host.ops
  const sessionId = agent.session.id
  if (!ops?.ready || signal.aborted || host.collect?.collectWindowOf?.(sessionId)?.quiet === false) return false
  const action = ops.arrivals.quickReplyFor(sessionId, id)
  if (!action) return false
  const evidence: TurnEvidence = {
    bounded: true, consumedMessages: [{ id, source: { kind: 'im', form: 'relay' } }],
    declaredCallIds: [], declaredToolCalls: 0, hasText: false, hasUnsentText: false,
  }
  await ensureDraftReady(host, config, sessionId)
  const claim = await claimActionAuthority(ops, host, sessionId, evidence, 'session')
  if (!claim.ok || claim.arrival.quickReply !== action || signal.aborted) return false
  if (action === 'templates') {
    const text = listWorkflowVersions(config).map((version, index) => '模板' + (index + 1) + '：' + version.name).join('\n')
    const identity = outboundIdentityOf(exactSessionRecordOf(host, sessionId))
    if (!ops.arrivals.consume(sessionId, claim.messageKey)) return false
    const outcome = await publishActionText(ops, sessionId, id, 'templates', text, 'guide', identity, ops.delivery.observerNowMs())
    return deliveredOf(outcome)
  }
  attachInnerExecutor(host, agent)
  const result = await executeVideoReply(host, config, { action, reply: 'direct' }, { agent, signal }, evidence)
  if (result.ok && (result.sent.length > 0 || (action === 'progress' && result.outcome === 'none' && result.note === undefined))) {
    ops.arrivals.consume(sessionId, claim.messageKey)
    return true
  }
  return false
}

/**
 * 固定回复编排入口：指引、当前账本、进度、补发、原链接与另做一条。查询、补发
 * 与链接不创建远端任务；`new_draft` 另做一条建立待核对草稿，不继承旧确认。
 * @param host - 工具宿主面。
 * @param config - 已校验的工具配置。
 * @param args - registry 校验后的入参。
 * @param exec - 工具执行上下文。
 * @returns 稳定结果或唯一的 `workflow_invalid` 稳定错误。
 */
export async function runVideoReply<AgentType extends { readonly session: TurnEventWindow }>(
  host: MediaToolHost,
  config: ToolsConfig,
  args: { action?: unknown; reply?: unknown; source?: unknown; targetRef?: unknown },
  exec: MediaExecutionContext<AgentType> & { readonly concludeTurn?: () => void; readonly callId?: ToolCallId },
): Promise<VideoReplySuccess | WorkflowToolError<'workflow_invalid'>> {
  return executeVideoReply(host, config, args, exec)
}

async function executeVideoReply<AgentType extends { readonly session: TurnEventWindow }>(
  host: MediaToolHost,
  config: ToolsConfig,
  args: { action?: unknown; reply?: unknown; source?: unknown; targetRef?: unknown },
  exec: MediaExecutionContext<AgentType> & { readonly concludeTurn?: () => void; readonly callId?: ToolCallId },
  shortcut?: TurnEvidence,
): Promise<VideoReplySuccess | WorkflowToolError<'workflow_invalid'>> {
  try {
    const allowed = ['action', 'reply', 'source', 'targetRef']
    const reply = replyModeOf(args, allowed)
    if (Object.keys(args).some(key => !allowed.includes(key))) throw new MediaWorkflowError('workflow_invalid', 'video reply received unexpected input')
    const action = args.action
    if (action !== 'guide' && action !== 'current' && action !== 'progress' && action !== 'resend' && action !== 'link' && action !== 'new_draft') {
      throw new MediaWorkflowError('workflow_invalid', 'video reply action is unknown')
    }
    if (exec.agent === undefined) throw new MediaWorkflowError('workflow_invalid', 'video reply has no agent')
    const ops = host.ops
    if (ops === undefined) throw new MediaWorkflowError('workflow_invalid', 'orchestration is not mounted')
    const session = exec.agent.session
    const sessionId = session.id
    // 首个工具访问先等草稿恢复结算：current 投影与 new_draft 都以恢复稿为起点。
    await ensureDraftReady(host, config, sessionId)
    const workflow = currentWorkflowOf(host, config, sessionId)
    ensureOpsFaces(host, config, exec)
    // 入口锁定出站身份：读取证据与查询结算的 await 不得重新选择投递目标。
    const identity = outboundIdentityOf(exactSessionRecordOf(host, sessionId))
    // 发送前读取一次本轮证据：独占裁决与入站认领共用同一份快照。
    const evidence = shortcut ?? await readTurnEvidence(session)
    const exclusive = shortcut !== undefined || exclusiveBatchOf(evidence, exec.callId === undefined ? undefined : String(exec.callId))
    // 本轮入站请求身份：动作分件归属键的隔离成分。独占批次保证证据有界；已消
    // 费消息缺席（异常轮）时不发送任何动作分件，按降级把事实交回模型。
    const inboundKey = inboundRequestKeyOf(evidence)
    // direct 固定回复只在独占批次发送：混批、丢证、其他调用或有正文时降级为
    // continue，内容经 note 交回模型回答，不发送、不收尾。独占时以动作分件发送，
    // 确认送达（含已有确证的去重命中）且裁决允许才结束回合，不谎报未发生的发送。
    // 未确认送达时把回执类别带出：明确失败与不明/部分送达各有如实的说明。
    const sendDirect = async (actionSegment: string, text: string, sentKind: string, readyAtMs?: number): Promise<{ outcome: 'sent' | 'none' | 'degraded'; sent: string[]; failed?: boolean }> => {
      if (reply !== 'direct') return { outcome: 'none', sent: [] }
      if (!exclusive || inboundKey === undefined) return { outcome: 'degraded', sent: [] }
      const outcome = await publishActionText(ops, sessionId, inboundKey, actionSegment, text, actionSegment, identity, readyAtMs)
      const delivered = deliveredOf(outcome)
      await concludeAfterDelivered(exec, evidence, delivered)
      return { outcome: delivered ? 'sent' : 'none', sent: delivered ? [sentKind] : [], ...(delivered ? {} : { failed: outcome.status === 'failed' }) }
    }
    // 固定回复的统一投影：宿主已发送时报 sent；降级或 continue 时把原文交回模型；
    // direct 未确认送达时报实际状态——明确失败才说发送失败，不明与部分送达说无
    // 法确认是否送达；交回原文会诱导模型拼发，也不让模型把未送达误读成「没有记
    // 录」。
    const undeliveredNoteOf = (sent: { readonly outcome: 'sent' | 'none' | 'degraded'; readonly failed?: boolean }): string =>
      sent.failed === true ? DIRECT_SEND_FAILED_NOTE : DIRECT_SEND_UNCONFIRMED_NOTE
    const fixedReply = (sent: { outcome: 'sent' | 'none' | 'degraded'; sent: string[]; failed?: boolean }, text: string): { sent: string[]; note?: string } => {
      if (reply !== 'direct' || sent.outcome === 'degraded') return { sent: sent.sent, note: text }
      if (sent.outcome === 'none') return { sent: sent.sent, note: undeliveredNoteOf(sent) }
      return { sent: sent.sent }
    }
    const replyOutcomeOf = (sent: { readonly outcome: 'sent' | 'none' | 'degraded' }): 'sent' | 'none' => (sent.outcome === 'sent' ? 'sent' : 'none')
    // 多目标任务未指明对象时只列短标识，不默选任何目标；选择提示文本由调用方拼好。
    const targetListReply = async (sentKind: string, text: string): Promise<VideoReplySuccess> => {
      const sent = await sendDirect('target_list', text, sentKind)
      if (reply !== 'direct') return { ok: true, action, outcome: 'clarify', sent: [], note: text }
      return {
        ok: true,
        action,
        outcome: sent.outcome === 'sent' ? 'sent' : 'clarify',
        sent: sent.sent,
        ...(sent.outcome === 'degraded' ? { note: text } : sent.outcome === 'none' ? { note: undeliveredNoteOf(sent) } : {}),
      }
    }
    // new_draft 无法确定可复用快照时的澄清：不动现稿，direct 独占时发送说明，
    // 否则把澄清事实交回模型。
    const clarifyNewDraft = async (text: string): Promise<VideoReplySuccess> => {
      const sent = await sendDirect('new_draft', text, 'notice')
      if (reply !== 'direct') return { ok: true, action, outcome: 'clarify', sent: [], note: text }
      return {
        ok: true,
        action,
        outcome: sent.outcome === 'sent' ? 'sent' : 'clarify',
        sent: sent.sent,
        ...(sent.outcome === 'degraded' ? { note: text } : sent.outcome === 'none' ? { note: undeliveredNoteOf(sent) } : {}),
      }
    }
    switch (action) {
      case 'guide': {
        const guide = guideOf(ops.drafts.of(sessionId), workflow)
        const sent = await sendDirect('guide', guide, 'guide')
        return { ok: true, action, outcome: replyOutcomeOf(sent), ...fixedReply(sent, guide) }
      }
      case 'current': {
        const draft = ops.drafts.of(sessionId)
        const eligibility = summaryEligibilityOf(host, config, ops, sessionId, workflow)
        // 模板或冻结配置（含生成通道与模型）热更使未提交的旧汇总失效：撤销展示
        // 资格并递增版本，随后只发一件准确缺口，重新核对后才接受确认。
        if (eligibility.specDigestChanged) {
          ops.drafts.bump(sessionId)
          draft.specDigest = specFingerprintOf(workflow, config.generation)
        }
        // 统一资格结论已得到：缺口与汇总两条的观测分段都从这里起算，其后的文案
        // 投影、归属键构造与发送编排计入分段（验收单 §4.1）。
        const readyAtMs = ops.delivery.observerNowMs()
        const text = currentTextOf(ops, sessionId, workflow, eligibility.ready, { pending: eligibility.pendingJudgement, unjudgedCount: eligibility.unjudgedCount }, eligibility.window)
        // 发送一律要求独占批次：混批、丢证或有正文时 direct 与 continue 都不发送，
        // 也不把任何正文交给模型拼发；等本轮处理完成后单独调用。
        if (!exclusive) {
          return {
            ok: true,
            action,
            outcome: 'none',
            sent: [],
            note: '本轮混批或已有正文，正式核对单未发送；请等本轮结束后下一轮单独调用 current（direct）重发，并向用户说明稍后会补发整理结果，不要自行拼发正式汇总。',
          }
        }
        if (!eligibility.ready) {
          // 缺口只是一件事实：direct 独占时宿主发一件准确缺口并收尾（无确认行、
          // 不授展示）；continue 只把缺口事实交回模型补答，不发送。
          if (reply !== 'direct') {
            return { ok: true, action, outcome: 'none', sent: [], note: text }
          }
          const sent = await sendDirect('current', text, 'current', readyAtMs)
          return {
            ok: true,
            action,
            outcome: sent.outcome === 'sent' ? 'sent' : 'none',
            sent: sent.sent,
            ...(sent.outcome === 'sent' ? {} : { note: text }),
          }
        }
        // 正式核对单两件独立，只由程序发送；continue 也发送但轮次继续，模型只补
        // 剩余问题。齐图且独占时才发送；两件同版确证才授展示。
        const revisionBefore = draft.revision
        const ownerKey = summaryOwnerKeyOf(sessionId, revisionBefore, draft.draftId)
        const recheck = summaryRecheckOf(host, config, ops, sessionId, workflow, revisionBefore, draft.draftId)
        const outcome = await publishReviewSummary(ops, ownerKey, sessionId, text, SUMMARY_CONFIRM_LINE, { body: LatencyScenes.summaryBody, confirm: LatencyScenes.summaryConfirm }, recheck, readyAtMs)
        // 两件都确认送达（或已有确证）、收场身份未漂移，且末件回执后复核仍通过
        // （同草稿同版本、收图窗口已静、资格未变）才记展示资格；换绑或换代后的
        // 迟到回执不把旧结果当新身份的展示授权，也不结束回合。
        const delivered = outcome.identityStable && deliveredOf(outcome.body) && deliveredOf(outcome.confirm) && await recheck()
        if (delivered) {
          ops.drafts.markShown(sessionId, revisionBefore)
          // 授予展示资格的同一结算点锁定展示授权：登记与消费按这份锁定核对归属。
          markDisplayedAuthorityOf(ops, host, sessionId, draft.draftId, revisionBefore)
        }
        if (reply === 'direct') await concludeAfterDelivered(exec, evidence, delivered)
        const sentKinds = delivered ? ['current'] : []
        if (reply !== 'direct') {
          return {
            ok: true,
            action,
            outcome: delivered ? 'sent' : 'none',
            sent: sentKinds,
            note: delivered
              ? '核对单已由程序发送；请回答用户的其余问题，不要重复核对单内容。'
              : '核对单未能确认送达；请在下一轮单独调用 current（direct）重新发送。',
          }
        }
        return {
          ok: true,
          action,
          outcome: delivered ? 'sent' : 'none',
          sent: sentKinds,
          ...(delivered ? {} : { note: '核对单未能确认送达；请在下一轮单独调用 current（direct）重新发送。' }),
        }
      }
      case 'progress': {
        const ref = targetRefValueOf(args)
        // 目标列表含已终态的意图：多条终态询问对象后，targetRef 必须能选中其
        // 中一条，不能只列进行中任务造成指明后仍找不到目标的死循环。目标先按
        // 当前精确会话身份过滤：换绑或换代后的旧任务不进列表、不可指认。
        const targets = identityTargetsOf(host, sessionId, ops.store.ofSession(sessionId).filter(record => record.taskId !== undefined && record.archivedAt === undefined))
        // 一次实际查询并等待其结算后按最新事实投影：加不加 targetRef 都只
        // await progressAfterPoll 一次，查询挂起期间不先发旧进度；查询把目标
        // 推进终态时终态回执已由后台按分件协议投递，主动进度不再重复同一份
        // 事实，只收束本轮。
        const progressReply = async (target: string | undefined): Promise<VideoReplySuccess> => {
          const settledId = target ?? (targets.length === 1 ? targets[0]?.operationId : undefined)
          // 查询前锁定终态事实：只有原本进行中、本次推进终态且新通知已送达时才
          // 抑制重复回复；原本就终态的查询无新通知可依赖，必须正常回进度。
          const wasTerminal = settledId === undefined
            ? false
            : ops.store.of(settledId)?.wait.terminal !== undefined
          const text = target === undefined
            ? await ops.progressAfterPoll(sessionId, Date.now())
            : await ops.progressAfterPoll(sessionId, Date.now(), target)
          const settled = settledId === undefined ? undefined : ops.store.of(settledId)
          if (settled !== undefined && settled.wait.terminal !== undefined) {
            if (wasTerminal) {
              // 原本就终态：按当前快照正常回进度，direct 直发进度分件并收尾。
              const sent = await sendDirect('progress', text, 'progress', ops.delivery.observerNowMs())
              return { ok: true, action, outcome: replyOutcomeOf(sent), ...fixedReply(sent, text) }
            }
            // 查询把目标推进终态后，终态回执已由后台按分件协议投递，主动进度不
            // 再重复同一份事实，也不增发：direct 只在终态通知确认送达后收束本轮
            // （文件送达不明时以待核对说明的结算为准），否则把投影交回模型补答；
            // continue 总保留补答。
            if (reply === 'direct' && terminalReceiptDeliveredOf(ops, settled.operationId)) {
              await concludeAfterDelivered(exec, evidence, true)
              return { ok: true, action, outcome: 'none', sent: [] }
            }
            return { ok: true, action, outcome: 'none', sent: [], note: text }
          }
          // 可判定的在途进度已取得：进度分段的观测从这里起算，发送编排计入分段。
          const sent = await sendDirect('progress', text, 'progress', ops.delivery.observerNowMs())
          return { ok: true, action, outcome: replyOutcomeOf(sent), ...fixedReply(sent, text) }
        }
        if (ref !== undefined) {
          const target = targetOperationIdOf(targets, ref)
          if (target === undefined) {
            return await targetListReply('progress', `任务编号 ${ref} 不在当前任务里。${taskListTextOf(targets, '查进度')}`)
          }
          return await progressReply(target)
        }
        // 无明示目标时未决提交优先：当前身份下存在未核对的付费事实（可能已占用
        // 生成次数）时，如实提示待核对、不重复提交，不发起查询，也不因唯一或多
        // 条旧终态把它遮挡。有明示目标时仍单独按该条查。
        const pendingSubmission = identityTargetsOf(host, sessionId, ops.store.ofSession(sessionId).filter(record =>
          record.phase === 'uncertain' && record.archivedAt === undefined))[0]
        if (pendingSubmission !== undefined) {
          const sent = await sendDirect('progress', SUBMISSION_UNCERTAIN_TEXT, 'progress', ops.delivery.observerNowMs())
          return { ok: true, action, outcome: replyOutcomeOf(sent), ...fixedReply(sent, SUBMISSION_UNCERTAIN_TEXT) }
        }
        if (targets.length > 1) {
          return await targetListReply('progress', taskListTextOf(targets, '查进度'))
        }
        // 单条也显式传确切目标，查询不依赖编排口的缺省回选；0 条走会话级投影，
        // 不触碰任何具体任务事实。
        const sole = targets[0]
        return await progressReply(sole?.operationId)
      }
      case 'resend': {
        const ref = targetRefValueOf(args)
        // 目标先按当前精确会话身份过滤：换绑或换代后的旧任务不进列表、不可指
        // 认，也不给缺省目标留旧任务入口。
        const targets = identityTargetsOf(host, sessionId, ops.store.ofSession(sessionId).filter(record =>
          record.phase === 'accepted' && record.wait.terminal?.status === 'succeeded' && record.archivedAt === undefined))
        // 解析唯一确切目标：0 条（身份过滤后没有可补发任务）与多条未指明都不进
        // 授权、不调编排口——编排口的缺省回选会越过身份过滤；单条也显式传目
        // 标，指明未知编号都澄清。这些路径都不消费登记。
        let target: string | undefined
        if (ref !== undefined) {
          target = targetOperationIdOf(targets, ref)
          if (target === undefined) {
            return await targetListReply('resend', `任务编号 ${ref} 不在当前任务里。${taskListTextOf(targets, '补发视频')}`)
          }
        } else if (targets.length === 1) {
          target = targets[0]?.operationId
        } else if (targets.length > 1) {
          return await targetListReply('resend', taskListTextOf(targets, '补发视频'))
        } else {
          const sent = await sendDirect('resend_notice', RESEND_EMPTY_TEXT, 'notice')
          return { ok: true, action, outcome: 'refused', ...fixedReply(sent, RESEND_EMPTY_TEXT) }
        }
        if (target === undefined) {
          const sent = await sendDirect('resend_notice', RESEND_EMPTY_TEXT, 'notice')
          return { ok: true, action, outcome: 'refused', ...fixedReply(sent, RESEND_EMPTY_TEXT) }
        }
        // 混批、丢证或有正文时不补发：与批内其他调用一起执行可能重复投递。
        if (!exclusive) {
          const text = pausedNoticeOf(evidence, '补发')
          const sent = await sendDirect('resend_notice', text, 'notice')
          return { ok: true, action, outcome: 'refused', ...fixedReply(sent, text) }
        }
        // 进入补发端口前认领并一次性消费本轮授权：补发对象是已成功的原任务，
        // 授权走会话身份门——本轮真实入站、唯一最新、一次性，登记固化了到达时
        // 的完整身份且与当前身份全项一致，不依赖当前草稿的展示锁；取消草稿、
        // 另起新稿或重启后的补发不因此被误拦。原任务归属由目标过滤与编排侧身
        // 份裁决核对。没有本轮真实入站授权、授权已被消费、身份漂移或已被更新
        // 入站替换时，不触发任何补发。
        const authority = await claimActionAuthority(ops, host, sessionId, evidence, 'session')
        if (!authority.ok) {
          const sent = await sendDirect('resend_notice', authority.reply, 'notice')
          return { ok: true, action, outcome: 'refused', ...fixedReply(sent, authority.reply) }
        }
        if (ops.arrivals.consume(sessionId, authority.messageKey) === undefined) {
          const notice = AUTHORITY_REJECTION_TEXT.already_consumed
          const sent = await sendDirect('resend_notice', notice, 'notice')
          return { ok: true, action, outcome: 'refused', ...fixedReply(sent, notice) }
        }
        const result = await ops.resendOriginal(sessionId, target)
        if (result.sent) {
          // 文件分件已在补发内部按分件协议确认送达；此处只投影事实并收尾。
          if (reply === 'direct') await concludeAfterDelivered(exec, evidence, true)
          return { ok: true, action, outcome: 'sent', sent: ['video_file'], ...(reply === 'direct' ? {} : { note: result.reply }) }
        }
        if (result.linkSent === true) {
          // 补发失败后链接兜底已按分件协议确认送达：投影为已投递链接并收尾，
          // 不再另发一条矛盾的失败提醒。
          if (reply === 'direct') await concludeAfterDelivered(exec, evidence, true)
          return { ok: true, action, outcome: 'sent', sent: ['video_link'] }
        }
        const sent = await sendDirect('resend_notice', result.reply, 'notice')
        return { ok: true, action, outcome: 'refused', ...fixedReply(sent, result.reply) }
      }
      case 'link': {
        const ref = targetRefValueOf(args)
        // 目标先按当前精确会话身份过滤：换绑或换代后的旧任务不进列表、不可指
        // 认，也不给缺省目标留旧任务入口。
        const targets = identityTargetsOf(host, sessionId, ops.store.ofSession(sessionId).filter(record =>
          record.phase === 'accepted' && record.wait.terminal?.status === 'succeeded' && record.archivedAt === undefined))
        // 解析唯一确切目标：口径与补发相同——0 条与多条未指明都不进授权、不调
        // 编排口的缺省回选；单条显式传目标，指明未知编号都澄清。
        let target: string | undefined
        if (ref !== undefined) {
          target = targetOperationIdOf(targets, ref)
          if (target === undefined) {
            return await targetListReply('link', `任务编号 ${ref} 不在当前任务里。${taskListTextOf(targets, '要链接')}`)
          }
        } else if (targets.length === 1) {
          target = targets[0]?.operationId
        } else if (targets.length > 1) {
          return await targetListReply('link', taskListTextOf(targets, '要链接'))
        } else {
          const sent = await sendDirect('link_notice', LINK_EMPTY_TEXT, 'notice')
          return { ok: true, action, outcome: 'refused', ...fixedReply(sent, LINK_EMPTY_TEXT) }
        }
        if (target === undefined) {
          const sent = await sendDirect('link_notice', LINK_EMPTY_TEXT, 'notice')
          return { ok: true, action, outcome: 'refused', ...fixedReply(sent, LINK_EMPTY_TEXT) }
        }
        // 混批、丢证或有正文时不提供链接：与批内其他调用一起执行可能重复投递。
        if (!exclusive) {
          const text = pausedNoticeOf(evidence, '链接补发')
          const sent = await sendDirect('link_notice', text, 'notice')
          return { ok: true, action, outcome: 'refused', ...fixedReply(sent, text) }
        }
        // 链接指向用户数据：提供前认领并一次性消费本轮授权。授权走会话身份门
        // （与补发同口径）：不依赖当前草稿的展示锁，登记固化了到达时的完整身份
        // 且与当前身份全项一致；没有本轮真实入站授权、授权已被消费或身份漂移
        // 时不投递，每次授权至多一次。
        const authority = await claimActionAuthority(ops, host, sessionId, evidence, 'session')
        if (!authority.ok) {
          const sent = await sendDirect('link_notice', authority.reply, 'notice')
          return { ok: true, action, outcome: 'refused', ...fixedReply(sent, authority.reply) }
        }
        if (ops.arrivals.consume(sessionId, authority.messageKey) === undefined) {
          const notice = AUTHORITY_REJECTION_TEXT.already_consumed
          const sent = await sendDirect('link_notice', notice, 'notice')
          return { ok: true, action, outcome: 'refused', ...fixedReply(sent, notice) }
        }
        const result = await ops.sendOriginalLink(sessionId, target)
        if (result.sent) {
          // 链接只经分件账本直发给核实通过的对象，不进入工具返回内容。
          if (reply === 'direct') await concludeAfterDelivered(exec, evidence, true)
          return { ok: true, action, outcome: 'sent', sent: ['video_link'] }
        }
        const sent = await sendDirect('link_notice', result.reply, 'notice')
        return { ok: true, action, outcome: 'refused', ...fixedReply(sent, result.reply) }
      }
      case 'new_draft': {
        const source = args.source
        if (source !== 'fresh' && source !== 'previous') {
          throw new MediaWorkflowError('workflow_invalid', 'new_draft requires source fresh or previous')
        }
        if (source === 'fresh') {
          // 作废恢复资格后重置：新草稿从空开始，在途恢复与持久化行都不复活旧稿；
          // 宿主角度映射与新稿同步清空，不留旧槽位。
          ops.draftRuntime?.invalidate(sessionId)
          ops.drafts.reset(sessionId)
          // 新稿延续当前生效的模板并记录指纹：确认的冻结规格与展示按同一模板
          // 解析，不回落默认版本。
          const freshDraft = ops.drafts.of(sessionId)
          freshDraft.versionId = workflow.version.id
          freshDraft.specDigest = specFingerprintOf(workflow, config.generation)
          host.collect?.clearCollect?.(brandString<SessionId>(sessionId))
          host.angles.of(sessionId).clear()
          queueDraftClear(host, sessionId)
          const sent = await sendDirect('new_draft', guideOf(ops.drafts.of(sessionId), workflow), 'guide')
          return { ok: true, action, outcome: replyOutcomeOf(sent), ...fixedReply(sent, '已开始一份新草稿，等待用户发送图片。') }
        }
        // previous：按 targetRef 或唯一已完结记录确定原快照；无效、越界或多目标
        // 未指明都澄清，不动现稿。候选先按当前精确会话身份过滤：换绑或换代后
        // 的旧快照不进列表、不可复制。
        const ref = targetRefValueOf(args)
        const completed = identityTargetsOf(host, sessionId, ops.store.ofSession(sessionId)
          .filter(record => record.phase === 'accepted' && record.wait.terminal?.status === 'succeeded'))
        if (completed.length === 0) {
          return await clarifyNewDraft('还没有可以复用的原快照，先完成一次生成后再说「另做一条」。')
        }
        let previous: OperationRecord | undefined
        if (ref !== undefined) {
          const matched = targetOperationIdOf(completed, ref)
          if (matched === undefined) {
            return await clarifyNewDraft(`任务编号 ${ref} 不在可复用的原快照里。${taskListTextOf(completed, '另做一条')}`)
          }
          previous = ops.store.of(matched)
        } else if (completed.length > 1) {
          return await clarifyNewDraft(`可复用的原快照不唯一，请先说明沿用哪一次。${taskListTextOf(completed, '另做一条')}`)
        } else {
          previous = completed[0]
        }
        // 原快照必须属于当前会话身份：代次与归属材料摘要逐项一致才允许复制，
        // 旧记录没有归属材料时同样不复制。
        const record = exactSessionRecordOf(host, sessionId)
        const ownership = record === undefined ? undefined : sessionOwnershipOf(record)
        if (previous === undefined || record === undefined || ownership === undefined
          || previous.generation !== record.generation
          || previous.ownership === undefined
          || !operationOwnershipEqualsOf(previous.ownership, ownership)) {
          return await clarifyNewDraft('原快照的身份已无法核实，不能自动沿用它的素材；请重新发送图片。')
        }
        // 原模板必须仍是当前配置里的版本：模板已下线时素材整理口径不再成立。
        let snapshotWorkflow: ResolvedWorkflow
        try {
          snapshotWorkflow = resolveWorkflow(config, previous.spec.versionId)
        } catch {
          return await clarifyNewDraft('原快照的模板已不存在，不能自动沿用它的素材；请重新发送图片。')
        }
        // 逐项核实暂存归属与时效：仍可读且幂等键聊天段与原记录主聊天一致才复制，
        // 原媒体 id 从已核实元数据取回；失效项直接跳过，新稿只缺对应角度。
        const copied: { angle: string; ordinal: number; stagedId: string; mediaId: string }[] = []
        for (const media of previous.spec.orderedMedia) {
          let staged: ReadStagedResult
          try {
            staged = await readStaged(host.staging.dir, media.stagedId, host.staging.ttlMs)
          } catch (_stagedUnavailable: unknown) {
            // 失效素材不复制：新稿只缺对应角度，其余照常。
            continue
          }
          const [chat, mediaId] = staged.meta.idempotencyKey.split('\0')
          if (mediaId === undefined || mediaId === '') continue
          if (chat !== previous.homeChat) continue
          copied.push({ angle: media.angle, ordinal: media.ordinal, stagedId: media.stagedId, mediaId })
        }
        // 复制是新稿的首个内容版本：换新稿身份、接续原编号域、不继承展示资格、
        // 不创建任何远端任务；宿主角度映射与模板选择按新稿重建。
        ops.drafts.reset(sessionId)
        const draft = ops.drafts.of(sessionId)
        let maxOrdinal = 0
        for (const item of copied) {
          draft.ordinals.set(item.mediaId, item.ordinal)
          draft.slots.set(item.angle, { mediaId: item.mediaId, ordinal: item.ordinal, stagedId: item.stagedId })
          if (item.ordinal > maxOrdinal) maxOrdinal = item.ordinal
        }
        if (maxOrdinal > 0) draft.nextOrdinal = maxOrdinal + 1
        draft.versionId = snapshotWorkflow.version.id
        draft.specDigest = specFingerprintOf(snapshotWorkflow, config.generation)
        ops.drafts.bump(sessionId)
        const angles = host.angles.of(sessionId)
        angles.clear()
        for (const [angle, slot] of draft.slots) angles.set(angle, { stagedId: slot.stagedId, mediaId: slot.mediaId })
        host.selections.set(sessionId, snapshotWorkflow.version.id)
        queueDraftSave(host, sessionId)
        const sent = await sendDirect('new_draft', '已按上一次的图片建立新草稿；请核对新的整理结果后再确认。', 'notice')
        return { ok: true, action, outcome: replyOutcomeOf(sent), ...fixedReply(sent, '已按上一次的图片建立新草稿，等待重新核对。') }
      }
      default: throw new MediaWorkflowError('workflow_invalid', 'video reply action is unknown')
    }
  } catch (error: unknown) {
    if (error instanceof MediaWorkflowError && error.code === 'workflow_invalid') {
      return { ok: false, error: { code: 'workflow_invalid', message: messageOf('workflow_invalid') } }
    }
    return { ok: false, error: { code: 'workflow_invalid', message: messageOf('workflow_invalid') } }
  }
}

/**
 * 真实确认与原操作重试的唯一入口：消费当前真实入站消息，冻结已展示版本并
 * 受控创建。重复确认返回原意图；资格不成立时不付费。
 * @param host - 工具宿主面。
 * @param config - 已校验的工具配置。
 * @param args - registry 校验后的入参。
 * @param exec - 工具执行上下文。
 * @returns 稳定结果或唯一的 `workflow_invalid` 稳定错误。
 */
export async function runVideoGenerate<AgentType extends { readonly session: TurnEventWindow }>(
  host: MediaToolHost,
  config: ToolsConfig,
  args: { action?: unknown; reply?: unknown; targetRef?: unknown },
  exec: MediaExecutionContext<AgentType> & { readonly concludeTurn?: () => void; readonly callId?: ToolCallId },
): Promise<VideoGenerateSuccess | WorkflowToolError<'workflow_invalid'>> {
  try {
    const allowed = ['action', 'reply', 'targetRef']
    const reply = replyModeOf(args, allowed)
    if (Object.keys(args).some(key => !allowed.includes(key))) {
      throw new MediaWorkflowError('workflow_invalid', 'video generate received unexpected input')
    }
    const action = args.action
    if (action !== 'confirm' && action !== 'retry_original') {
      throw new MediaWorkflowError('workflow_invalid', 'video generate action is unknown')
    }
    if (exec.agent === undefined) throw new MediaWorkflowError('workflow_invalid', 'video generate has no agent')
    const ops = host.ops
    if (ops === undefined) throw new MediaWorkflowError('workflow_invalid', 'orchestration is not mounted')
    const session = exec.agent.session
    const sessionId = session.id
    // 确认资格按恢复后的草稿核对：先等恢复结算，不在恢复在途时冻结占用。
    await ensureDraftReady(host, config, sessionId)
    ensureOpsFaces(host, config, exec)
    // 入口锁定出站身份：读取证据与受控确认的 await 不得重新选择投递目标；身份
    // 漂移后拒绝说明、结果不明与失败兜底都不发往任何目标。
    const identity = outboundIdentityOf(exactSessionRecordOf(host, sessionId))
    // 发送前读取一次本轮证据：独占裁决与入站认领共用同一份快照。混批、丢证、
    // 其他调用或有正文时本调用降级为 continue，不发送、不付费、不收尾。
    const evidence = await readTurnEvidence(session)
    const exclusive = exclusiveBatchOf(evidence, exec.callId === undefined ? undefined : String(exec.callId))
    const inboundKey = inboundRequestKeyOf(evidence)
    // direct 说明文本以动作分件发送；只有独占批次且能核出本轮入站身份才发送，
    // 只有确认送达（或已有确证）才结束回合，发送失败或回执不明时不谎报已通知。
    const replyNotice = async (actionSegment: string, text: string, scene?: string, readyAtMs?: number): Promise<{ delivery: VideoGenerateSuccess['delivery']; sent: string[]; degraded: boolean }> => {
      if (reply !== 'direct') return { delivery: 'not_sent', sent: [], degraded: false }
      if (!exclusive || inboundKey === undefined) return { delivery: 'not_sent', sent: [], degraded: true }
      const outcome = await publishActionText(ops, sessionId, inboundKey, actionSegment, text, scene, identity, readyAtMs)
      const delivered = deliveredOf(outcome)
      await concludeAfterDelivered(exec, evidence, delivered)
      return { delivery: delivered ? 'confirmed' : outcome.status === 'failed' ? 'failed' : 'uncertain', sent: delivered ? ['notice'] : [], degraded: false }
    }
    // direct 已由宿主发送时不重复带 note；降级或 continue 时把原文交回模型。
    const noteOf = (text: string, degraded: boolean): { note?: string } => {
      return reply !== 'direct' || degraded ? { note: text } : {}
    }
    if (action === 'retry_original') {
      // 同键同参补交的可证条件由账本持有（结果不明、未归档、原请求载荷在保留窗
      // 内、身份未变、至多一次在途）；模型面只提供列表短标识，资格不成立不写入。
      // 混批、丢证或有正文时不执行补交：与批内其他调用一起写入可能重复付费。
      if (!exclusive) {
        const text = pausedNoticeOf(evidence, '重试')
        const notice = await replyNotice('retry_notice', text)
        return { ok: true, action, outcome: 'refused', delivery: notice.delivery, sent: notice.sent, ...noteOf(text, notice.degraded) }
      }
      const ref = targetRefValueOf(args)
      // 目标先按当前精确会话身份过滤：换绑或换代后的旧提交不进可选集合；资格
      // 判断（展示授权门）不因此放松。
      const targets = identityTargetsOf(host, sessionId, ops.store.ofSession(sessionId).filter(record =>
        record.phase === 'uncertain' && record.archivedAt === undefined && record.replay !== undefined && record.replay.until > Date.now()))
      // 解析唯一确切目标：0 条（身份过滤后没有可重试提交）与多条未指明都不进
      // 授权、不调编排口——编排口的缺省回选会越过身份过滤；单条也显式传目标。
      // 这些路径都不消费登记。
      let target: string | undefined
      if (ref !== undefined) {
        target = targetOperationIdOf(targets, ref)
        if (target === undefined) {
          const text = `任务编号 ${ref} 不在可重试的原提交里，请先核对任务状态。`
          const notice = await replyNotice('retry_notice', text)
          return { ok: true, action, outcome: 'refused', delivery: notice.delivery, sent: notice.sent, ...noteOf(text, notice.degraded) }
        }
      } else if (targets.length === 1) {
        target = targets[0]?.operationId
      } else if (targets.length > 1) {
        const text = '有多个未核对的原提交，请先说明要重试哪一次。'
        const notice = await replyNotice('retry_notice', text)
        return { ok: true, action, outcome: 'refused', delivery: notice.delivery, sent: notice.sent, ...noteOf(text, notice.degraded) }
      } else {
        const text = '没有可重试的原提交；请先核对任务状态，不要重复确认。'
        const notice = await replyNotice('retry_notice', text)
        return { ok: true, action, outcome: 'refused', delivery: notice.delivery, sent: notice.sent, ...noteOf(text, notice.degraded) }
      }
      if (target === undefined) {
        const text = '没有可重试的原提交；请先核对任务状态，不要重复确认。'
        const notice = await replyNotice('retry_notice', text)
        return { ok: true, action, outcome: 'refused', delivery: notice.delivery, sent: notice.sent, ...noteOf(text, notice.degraded) }
      }
      // 进入补交端口前认领并一次性消费本轮授权：没有本轮真实入站授权时用户对
      // 原提交的重试要求无法核实，不写入；每次授权至多一次补交。
      const authority = await claimActionAuthority(ops, host, sessionId, evidence, 'displayed')
      if (!authority.ok) {
        const notice = await replyNotice('retry_notice', authority.reply)
        return { ok: true, action, outcome: 'refused', delivery: notice.delivery, sent: notice.sent, ...noteOf(authority.reply, notice.degraded) }
      }
      if (ops.arrivals.consume(sessionId, authority.messageKey) === undefined) {
        const notice = await replyNotice('retry_notice', AUTHORITY_REJECTION_TEXT.already_consumed)
        return { ok: true, action, outcome: 'refused', delivery: notice.delivery, sent: notice.sent, ...noteOf(AUTHORITY_REJECTION_TEXT.already_consumed, notice.degraded) }
      }
      // 补交走本次工具执行的原取消信号与本次已认领的到达登记：登记以变量结构
      // 随 options 传入，编排侧在下一轮接收 arrival 后用它复核本次授权；当前
      // 签名按结构兼容接受，不在此重复补交资格判断。
      const replayOptions: { target: string; signal: AbortSignal; arrival: ArrivalRecord } =
        { target, signal: exec.signal, arrival: authority.arrival }
      const result = await ops.retryOriginalSubmission(sessionId, replayOptions)
      if (result.ok) {
        const delivered = noticeDeliveredOf(ops, result.record.operationId)
        if (reply === 'direct') await concludeAfterDelivered(exec, evidence, true)
        return { ok: true, action, outcome: 'accepted', delivery: delivered ? 'confirmed' : 'uncertain', sent: delivered ? ['generating_notice'] : [] }
      }
      const resultOutcome = result.reason === 'rejected'
        ? 'rejected'
        : ['uncertain', 'idempotency', 'storage'].includes(result.reason) ? 'uncertain' : 'refused'
      const notice = await replyNotice('retry_notice', result.reply)
      return { ok: true, action, outcome: resultOutcome, delivery: notice.delivery, sent: notice.sent, ...noteOf(result.reply, notice.degraded) }
    }
    // 混批、丢证或有正文时不确认：确认与批内其他调用并跑可能重复占用生成次数。
    if (!exclusive) {
      const noticeText = pausedNoticeOf(evidence, '确认')
      const sent = await replyNotice('confirm_refusal', noticeText)
      return { ok: true, action, outcome: 'refused', delivery: sent.delivery, sent: sent.sent, ...noteOf(noticeText, sent.degraded) }
    }
    // 确认授权来自本轮实际被消费的用户消息：认领核对原主聊天、发送者、更新入
    // 站与登记资格，不借最新触发消息猜确认对象；认领失败不进入确认端口。
    const authority = await claimActionAuthority(ops, host, sessionId, evidence, 'displayed')
    if (!authority.ok) {
      const sent = await replyNotice('confirm_refusal', authority.reply)
      return { ok: true, action, outcome: 'refused', delivery: sent.delivery, sent: sent.sent, ...noteOf(authority.reply, sent.degraded) }
    }
    // 授权成立后、冻结占用之前复核登记与草稿的一致性：同版异稿、到达后的会话
    // 换代、模板或冻结配置热更、未决候选、未判完输入、失败图与在途图片都在上传
    // 前拒绝；核对与汇总展示资格共用同一份统一结论，不凭登记之后的状态放行。
    const confirmDraft = ops.drafts.of(sessionId)
    const confirmWorkflow = currentWorkflowOf(host, config, sessionId)
    const confirmEligibility = summaryEligibilityOf(host, config, ops, sessionId, confirmWorkflow)
    const confirmWindow = host.collect?.collectWindowOf?.(brandString<SessionId>(sessionId))
    const blocker = confirmationBlockOf(confirmEligibility, confirmWindow, authority.arrival, confirmDraft, exactSessionRecordOf(host, sessionId))
    if (blocker !== undefined) {
      const sent = await replyNotice('confirm_refusal', blocker)
      return { ok: true, action, outcome: 'refused', delivery: sent.delivery, sent: sent.sent, ...noteOf(blocker, sent.degraded) }
    }
    const outcome = await ops.confirm(
      {
        sessionId,
        messageKey: authority.messageKey,
        revision: ops.drafts.of(sessionId).revision,
        config,
        staging: { dir: host.staging.dir, ttlMs: host.staging.ttlMs, ...(host.staging.index === undefined ? {} : { index: host.staging.index }) },
      },
      { callId: String(exec.callId), signal: exec.signal },
    )
    if (outcome.ok) {
      if (outcome.reused) {
        // 重复确认返回原意图的实际进度说明，不再发受理通知；direct 由宿主发送。
        const notice = await replyNotice('confirm_reply', outcome.reply)
        return { ok: true, action, outcome: 'reused', delivery: notice.delivery, sent: notice.sent, ...noteOf(outcome.reply, notice.degraded) }
      }
      // 新受理：受理通知已在受控确认内部发送；已持久化受理并交给后台才收尾。
      // 草稿随受理保存：重开后草稿槽位与展示号可恢复，重复确认由受理意图的
      // 确认键防护，不靠清稿。
      queueDraftSave(host, sessionId)
      const delivered = noticeDeliveredOf(ops, outcome.record.operationId)
      if (reply === 'direct') await concludeAfterDelivered(exec, evidence, true)
      return {
        ok: true,
        action,
        outcome: 'accepted',
        delivery: delivered ? 'confirmed' : 'uncertain',
        sent: delivered ? ['generating_notice'] : [],
        note: '已受理并进入后台等待',
      }
    }
    if (outcome.reason === 'cancelled') {
      // 执行信号已中止：创建请求未发出，轮次收场为中止——不发送任何说明文本，
      // 不结束回合，也不把中止冒充为上传失败或结果不明。
      return { ok: true, action, outcome: 'refused', delivery: 'not_sent', sent: [] }
    }
    if (outcome.reason === 'staged_invalid') {
      // 确认已移除失效图（草稿槽位随预检结论删除并推进版本）：同步旧角度表，
      // 防止后续批量整理以角度映射为权威把失效图镜像回草稿；按尾链持久化保存
      // 移除后的稿。
      await dropInvalidatedAngles(host, config, sessionId)
      queueDraftSave(host, sessionId)
    }
    const refusal = outcome.reason === 'rejected'
      ? 'rejected'
      : ['uncertain', 'idempotency', 'storage'].includes(outcome.reason) ? 'uncertain' : 'refused'
    // 可判定的拒绝或不明结果已返回：观测分段从创建编排结算起算，其后的说明
    // 文案发送计入分段（验收单 §4.1 受理/拒绝口径）。明确拒绝用编排侧在
    // rejected 写回之前锁定的读数，拒绝落盘等待计入分段；其余结果沿用本次
    // 结算返回的读数。
    const notice = await replyNotice('confirm_reply', outcome.reply, outcome.reason === 'rejected' ? LatencyScenes.rejection : undefined, outcome.readyAtMs ?? ops.delivery.observerNowMs())
    return { ok: true, action, outcome: refusal, delivery: notice.delivery, sent: notice.sent, ...noteOf(outcome.reply, notice.degraded) }
  } catch {
    return { ok: false, error: { code: 'workflow_invalid', message: messageOf('workflow_invalid') } }
  }
}

/**
 * 创建只读工作流工具定义；注册交给插件 scope。
 * @param config - 已校验的工作流配置。
 * @returns registry-ready 工具定义。
 */
export function workflowTools(config: ToolsConfig, host?: MediaToolHost): ToolDefinition[] {
  const render = (_args: object, value: unknown): [{ type: 'text'; text: string }] => {
    return [{ type: 'text', text: JSON.stringify(value) }]
  }
  const emptyParameters = {} as const
  const readOnlyTools = [
    defineTool({
      name: 'im_workflow_spec',
      description: 'Read the configured workflow steps and default video parameters.',
      parameters: emptyParameters,
      output: { schema: workflowSpecOutput, render },
      isConcurrencySafe: () => true,
      execute: (args, exec) => runWorkflowSpec(config, host, exec, args),
    }),
    defineTool({
      name: 'im_video_prompt',
      description: 'Read the exact configured prompt text to copy into a video task.',
      parameters: emptyParameters,
      output: { schema: workflowPromptOutput, render },
      isConcurrencySafe: () => true,
      execute: (args, exec) => runWorkflowPrompt(config, host, exec, args),
    }),
  ]
  if (host === undefined) return readOnlyTools
  if (host.ops !== undefined) {
    // 宿主编排：确认、上传、轮询与交付由插件持有；模型面只保留六个工作流工具，
    // 旧写入口不再注册。
    return [
      ...readOnlyTools,
      defineTool({
        name: 'im_media_stage_batch',
        description: 'Stage submitted images into server-owned angle slots and return gaps and conflicts; an empty call is a query. The host sends the checklist or gap list itself.',
        parameters: mediaStageBatchParameters,
        output: { schema: mediaStageBatchOutput, render },
        isConcurrencySafe: () => false,
        execute: (args, exec) => runMediaStageBatch(host, config, args, exec),
      }),
      defineTool({
        name: 'im_media_reset',
        description: 'Cancel a cancellable draft at the user request; a dispatched task cannot be cancelled and the result reports its real state.',
        parameters: {
          reply: { type: 'string', description: 'direct asks the host to send the standard reply and finish the turn.' },
        },
        output: { schema: mediaResetOutput, render },
        isConcurrencySafe: () => false,
        execute: (args, exec) => runMediaReset(host, config, args, exec),
      }),
      defineTool({
        name: 'im_workflow_select',
        description: 'Select one configured workflow version for this session; switching to a different version clears staged images and pending collect rounds first.',
        parameters: {
          version: { type: 'string', required: true, description: 'Version id from the versions list of im_workflow_spec.' },
          reply: { type: 'string', description: 'direct asks the host to send the text guide and finish the turn.' },
        },
        output: { schema: workflowSelectOutput, render },
        isConcurrencySafe: () => false,
        execute: (args, exec) => runWorkflowSelect(host, config, args, exec),
      }),
      defineTool({
        name: 'im_video_reply',
        description: 'Guide, current checklist, task progress, resend of the finished video, its original link, or a fresh draft. Read-only for progress, resend and link; new_draft starts another draft. Progress, resend and link only cover tasks in this conversation and cannot look up tasks from earlier conversations.',
        parameters: {
          action: {
            type: 'string',
            required: true,
            description: 'One of guide, current, progress, resend, link, new_draft.',
          },
          reply: { type: 'string', description: 'direct asks the host to send the standard reply and finish the turn.' },
          source: { type: 'string', description: 'For new_draft only: fresh starts from new photos, previous reuses the only finished snapshot.' },
          targetRef: { type: 'string', description: 'Optional in-session target from the task list when several finished tasks exist.' },
        },
        output: { schema: videoReplyOutput, render },
        isConcurrencySafe: () => false,
        execute: (args, exec) => {
          if (exec.agent !== undefined) attachInnerExecutor(host, exec.agent)
          return runVideoReply(host, config, args, exec)
        },
      }),
      defineTool({
        name: 'im_video_generate',
        description: 'Confirm the currently shown checklist to start one paid generation, or retry the original submission only when the user explicitly accepts the cost risk after an uncertain result. Retry only covers submissions from this conversation.',
        parameters: {
          action: { type: 'string', required: true, description: 'confirm or retry_original.' },
          reply: { type: 'string', description: 'direct asks the host to send the standard reply and finish the turn.' },
          targetRef: { type: 'string', description: 'For retry_original only: in-session t-number from the task list when several uncertain submissions exist.' },
        },
        output: { schema: videoGenerateOutput, render },
        isConcurrencySafe: () => false,
        execute: (args, exec) => {
          if (exec.agent !== undefined) attachInnerExecutor(host, exec.agent)
          return runVideoGenerate(host, config, args, exec)
        },
      }),
    ]
  }
  const tools = [
    ...readOnlyTools,
    defineTool({
      name: 'im_media_stage',
      description: 'Stage one image media item locally before the user confirms video generation.',
      parameters: { id: { type: 'string', required: true, description: 'Image media id such as 12.1.' } },
      output: { schema: mediaStageOutput, render },
      isConcurrencySafe: () => true,
      execute: (args, exec) => runMediaStage(host, args, exec),
    }),
    defineTool({
      name: 'im_media_stage_batch',
      description: 'Stage submitted images into server-owned angle slots and return gaps and conflicts; an empty call is a query.',
      parameters: mediaStageBatchParameters,
      output: { schema: mediaStageBatchOutput, render },
      isConcurrencySafe: () => false,
      execute: (args, exec) => runMediaStageBatch(host, config, args, exec),
    }),
    defineTool({
      name: 'im_media_reset',
      description: 'Clear this session staged angle slots and pending collect round.',
      parameters: emptyParameters,
      output: { schema: mediaResetOutput, render },
      isConcurrencySafe: () => false,
      execute: (args, exec) => runMediaReset(host, config, args, exec),
    }),
    defineTool({
      name: 'im_workflow_select',
      description: 'Select one configured workflow version for this session; switching to a different version clears staged images and pending collect rounds first.',
      parameters: {
        version: { type: 'string', required: true, description: 'Version id from the versions list of im_workflow_spec.' },
      },
      output: { schema: workflowSelectOutput, render },
      isConcurrencySafe: () => false,
      execute: (args, exec) => runWorkflowSelect(host, config, args, exec),
    }),
    defineTool({
      name: 'im_media_upload',
      description: 'Upload one confirmed batch of staged images to TOS and return public URLs.',
      parameters: { stagedIds: { type: 'array', items: { type: 'string' }, required: true, description: 'One to nine staged ids.' } },
      output: { schema: mediaUploadOutput, render },
      isConcurrencySafe: () => true,
      execute: (args, exec) => runMediaUpload(host, args, exec),
    }),
    defineTool({
      name: 'im_generating_notice',
      description: 'Tell the user the video is generating and will be delivered automatically. Call once right after the task is created, before polling.',
      parameters: emptyParameters,
      output: { schema: noticeDeliveryOutput, render },
      isConcurrencySafe: () => true,
      execute: (args, exec) => runGeneratingNotice(host, args, exec),
    }),
    defineTool({
      name: 'im_summary_send',
      description: 'Send the collection summary to the user as its own message before asking them to confirm. Call once when every angle has an image; the final reply then carries only the confirm-or-cancel line.',
      parameters: { text: { type: 'string', required: true, description: 'Summary body without the confirm-or-cancel line.' } },
      output: { schema: noticeDeliveryOutput, render },
      isConcurrencySafe: () => false,
      execute: (args, exec) => runSummarySend(host, args, exec),
    }),
    defineTool({
      name: 'im_guide_image',
      description: 'Send the example image of the current template. A refused send returns sent: false.',
      parameters: emptyParameters,
      output: { schema: noticeDeliveryOutput, render },
      isConcurrencySafe: () => true,
      execute: (args, exec) => runGuideImage(host, config, args, exec),
    }),
    defineTool({
      name: 'im_wait',
      description: 'Wait for the configured polling interval between video task status reads.',
      parameters: { seconds: { type: 'integer', required: true, description: 'Wait seconds within the operator-configured bounds.' } },
      output: { schema: waitOutput, render },
      isConcurrencySafe: () => true,
      timeoutMs: (host.wait.maxSeconds + 5) * 1000,
      execute: (args, exec) => runWait(host, args, exec),
    }),
    defineTool({
      name: 'im_send_video_from_url',
      description: 'Download one generated video within the configured size budget and publish it as a file card.',
      parameters: {
        url: { type: 'string', required: true, description: 'Public video URL returned by the completed media task.' },
        name: { type: 'string', description: 'Optional display filename; the server sanitizes it and never uses it as a path.' },
      },
      output: { schema: sendVideoOutput, render },
      execute: (args, exec) => runSendVideo(host, args, exec),
    }),
  ]
  if (host.tools === undefined) return tools
  return [
    ...tools,
    defineTool({
      name: 'im_video_task_create',
      description: 'Create one confirmed video task with the current WeChat bot identity attached automatically.',
      parameters: {
        request: {
          type: 'object',
          additionalProperties: true,
          required: true,
          description: 'The video task request payload required by the server.',
        },
        confirm: { type: 'boolean', required: true, description: 'The explicit server-side confirmation flag.' },
        idempotencyKey: { type: 'string', required: true, description: 'The UUID used for server-side idempotency.' },
      },
      output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      isConcurrencySafe: () => false,
      execute: (args, exec) => runVideoTaskCreate(host, args, exec),
      projectContent: (_exec, result) => result.value === undefined ? undefined : passthroughContentOf(result.value),
    }),
  ]
}

/**
 * 在持有工具依赖服务的插件 scope 上注册 W1–W3 工具。
 * @param ctx - 已注入 tools 的插件 scope。
 * @param config - 已校验的工作流配置。
 * @returns nothing；注册效果随 scope 卸载。
 */
export function registerWorkflowTools(ctx: Context, config: ToolsConfig, host: MediaToolHost): void {
  for (const tool of workflowTools(config, host)) ctx.tools.register(tool)
}
