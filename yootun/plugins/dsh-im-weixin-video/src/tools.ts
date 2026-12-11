/**
 * 微信视频工作流工具装配：W1/W2/W3 宿主工具负责收图、上传、轮询与发送；
 * `im_video_task_create` 包装内部 MCP 创建工具并自动附加当前微信机器人 ID。
 * @module
 */
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { Context } from '@deepseek-ai/cordis'
import { h } from '@deepseek-ai/cordis-plugin-im-core'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import { HarnessError, type ContentBlock, type ToolCallId } from '@deepseek-ai/dsh-llm'
import type { FileSystem } from '@deepseek-ai/dsh-fs'
import type { Session } from '@deepseek-ai/dsh-session'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ImApi, ImBinding, ImChatKey, ImMediaFileItem, ImSessionRecord } from '@deepseek-ai/dsh-im'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { ToolBatchInput, ToolBatchResult, ToolExecutionResult, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { ToolsConfig } from './config.ts'
import { MediaWorkflowError, messageOf, type MediaWorkflowErrorCode } from './errors.ts'
import type { ResolvedWorkflow, WorkflowVersionChoice } from './workflow.ts'
import { listWorkflowVersions, resolveWorkflow } from './workflow.ts'
import { removeStaged, stageMedia, StagingIndex, type StagingLimits } from './stage.ts'
import type { CollectRound } from './collect.ts'
import { uploadStaged } from './upload.ts'
import type { TosPutOptions, TosWorkbenchFace } from './tos-shared.ts'
import { sendVideoFromUrl, type SandboxExecutionPolicy, type SendVideoLimits } from './send-video.ts'
import { waitSeconds, type WaitLimits } from './wait.ts'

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
    const result = await host.im.send(chat, content, { signal: exec.signal })
    if (result.status === 'confirmed') return true
    host.staging.logger?.warn(`yootun-im-weixin-video: ${subject} was not delivered (${result.status}): ${result.error ?? 'no platform reason'}`)
    return false
  } catch (error: unknown) {
    host.staging.logger?.warn(`yootun-im-weixin-video: ${subject} was not delivered: ${error instanceof Error ? error.name : 'UnknownError'}`)
    return false
  }
}

/** `im_guide_image` 的成功输出；未配置示例图或送达失败也走这里，不阻断文字指引。 */
export interface GuideImageSuccess {
  /** 成功标记。 */
  ok: true
  /** 是否已送达。 */
  sent: boolean
  /** 所选版本是否配置了示例图。 */
  configured: boolean
}

/** 直发通知类工具（生成中提示、汇总确认）的成功输出；送达失败也走这里，不阻断主链路。 */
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
    readonly sessions: { of(sessionId: string): ImSessionRecord | undefined }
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
  return {
    im: scope.im,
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
    ...(policyService === undefined ? {} : { sandboxPolicyOf: (session: Session) => policyService.resolve({ session }) }),
  }
}

/** 微信机器人 ID 在聊天键 bot 段中的前缀。 */
const WEIXIN_BOT_PREFIX = 'weixin:'

/**
 * 宿主记录的主绑定：标记 `home` 的绑定，否则第一个绑定。
 * @param record - 按 Agent 会话查到的 IM 宿主记录。
 * @returns 主绑定；记录或绑定缺席时为 undefined。
 */
function homeBindingOf(record: ImSessionRecord | undefined): ImBinding | undefined {
  return record?.bindings.find(binding => binding.home === true) ?? record?.bindings[0]
}

/**
 * 从宿主记录的主绑定聊天键解析微信机器人 ID。
 * 宿主记录的 `key` 是路由器自定义的会话键（`conversation:` / `oneshot:` 前缀），不承载机器人身份；
 * 机器人身份只在绑定聊天键 `weixin:<botId>|<chatId>` 的 bot 段里。
 * @param record - 按 Agent 会话查到的 IM 宿主记录。
 * @returns `weixin:` 机器人 ID 去掉平台前缀后的值；非微信记录返回 undefined。
 */
export function currentBotIdOf(record: ImSessionRecord | undefined): string | undefined {
  const chat = homeBindingOf(record)?.chat
  if (chat === undefined) return undefined
  const bot = chat.split('|')[0] ?? ''
  return bot.startsWith(WEIXIN_BOT_PREFIX) ? bot.slice(WEIXIN_BOT_PREFIX.length) : undefined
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
  const batch = await tools.execute({
    calls: [{
      type: 'tool-call',
      id: brandString<ToolCallId>(`${String(callId)}:video-create`),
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
 * 通过内部 MCP 创建工具创建视频任务，自动附加当前微信机器人 ID。
 * @param host - 工具宿主面。
 * @param args - registry 校验后的包装工具入参。
 * @param exec - 工具执行上下文。
 * @param contentProjection - 接收内部原始 content 的投影出口。
 * 成功值带有合法的机器人剩余次数时，把它记入会话的 `noticeBalance`，供生成中提示读取。
 * @returns 内部工具的 canonical 成功值，或机器人 ID 解析失败时的稳定错误。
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
    throw new HarnessError(result.error.message, result.error.info?.code ?? 'MCP_TOOL_ERROR')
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
  return { ok: false, error: { code: 'im_bot_unresolved', message: 'The WeChat bot identity could not be resolved.' } }
}

/**
 * 判断一个 JSON 值是否是普通 JSON 对象。
 * @param value - MCP canonical 载荷中的节点；读取可能缺席的成员时为 undefined。
 * @returns 该节点可作为键到 JSON 值的记录读取时为 true。
 */
function isJsonObject(value: JsonValue | undefined): value is Record<string, JsonValue> {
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

/** 示例图工具的输出 schema；`configured: false` 表示所选版本没有示例图。 */
const guideImageOutput = {
  oneOf: [
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        ok: { type: 'boolean', const: true, required: true },
        sent: { type: 'boolean', required: true },
        configured: { type: 'boolean', required: true },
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
  const home = homeBindingOf(host.im.sessions.of(exec.agent.session.id))
  if (home === undefined) throw new MediaWorkflowError(unavailableCode)
  return home.chat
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
const MEDIA_STAGE_BATCH_KEYS = new Set(['items', 'unassigned', 'override'])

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
function batchArrayOf(args: Record<string, unknown>, key: 'items' | 'unassigned' | 'override'): readonly unknown[] {
  const value = args[key]
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new MediaWorkflowError('workflow_invalid', `batch ${key} is not an array`)
  return value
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

/**
 * 校验并把批量工具入参归一化为服务端提交结构。
 * @param args - registry 校验后的入参；对象根开放性由这里收紧。
 * @param config - 已校验的工具配置。
 * @returns 角度候选与未归属候选。
 * @throws {MediaWorkflowError} 任一结构或语义不合法时为 `workflow_invalid`。
 */
function parseMediaStageBatchArgs(
  args: { items?: unknown; unassigned?: unknown; override?: unknown },
  stepKeys: ReadonlySet<string>,
): { items: MediaStageBatchItem[]; unassigned: MediaStageBatchUnassigned[] } {
  if (Object.keys(args).some(key => !MEDIA_STAGE_BATCH_KEYS.has(key))) {
    throw new MediaWorkflowError('workflow_invalid', 'media stage batch received unexpected input')
  }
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
  return { items, unassigned }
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
 * 删除整批映射更新后已无任何角度引用的旧暂存项。
 * 迁移中的 stagedId 仍被新角度引用，因此在这里被跳过。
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
    try {
      await removeStaged(host.staging.dir, stagedId)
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
  args: { items?: unknown; unassigned?: unknown; override?: unknown },
  exec: MediaExecutionContext,
): Promise<MediaStageBatchSuccess | MediaStageBatchError> {
  try {
    if (exec.agent === undefined) throw new MediaWorkflowError('workflow_invalid', 'media stage batch has no agent')
    const sessionId = exec.agent.session.id
    const collectSessionId = brandString<SessionId>(sessionId)
    const workflow = currentWorkflowOf(host, config, sessionId)
    const angles = sessionAnglesOf(host, sessionId)
    const chat = homeChatOf(host, exec, 'workflow_invalid')
    const submission = parseMediaStageBatchArgs(args, new Set(workflow.steps.map(step => step.key)))
    const round = host.collect?.collectRoundOf?.(collectSessionId)
    const isEmptySubmission = submission.items.length === 0 && submission.unassigned.length === 0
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
        if (candidates.length < 2) continue
        const uniqueIds = [...new Set(candidates.map(item => item.id))]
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
    await removeUnreferencedStaged(host, angles, pendingStagedRemovals)
    const processedIds = new Set([
      ...submission.items.map(item => item.id),
      ...submission.unassigned.map(item => item.id),
      ...conflicts.flatMap(conflict => [...conflict.ids]),
    ])
    const unprocessed = round === undefined || isEmptySubmission
      ? []
      : round.ids.filter(id => !processedIds.has(id))
    if (round !== undefined && !isEmptySubmission) host.collect?.settleCollectRound?.(collectSessionId, round.roundId)
    const projection = stageProjectionOf(workflow, angles)
    return {
      ok: true,
      staged: projection.staged,
      missing: projection.missing,
      conflicts,
      unassigned: submission.unassigned,
      unprocessed,
      failed,
    }
  } catch {
    return mediaStageBatchFailure()
  }
}

/**
 * 清空一个会话的角度映射与暂存文件；单个文件删除失败只记告警，不阻断其余清理。
 * @param host - 工具宿主面。
 * @param sessionId - 托管会话 id。
 * @returns 被清空的角度数。
 */
async function clearSessionAngles(host: MediaToolHost, sessionId: string): Promise<number> {
  const angles = sessionAnglesOf(host, sessionId)
  for (const slot of angles.values()) {
    try {
      await removeStaged(host.staging.dir, slot.stagedId)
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
 * 单个文件删除失败只记告警，不阻断其余清理。
 * @param host - 工具宿主面。
 * @param args - registry 校验后的入参；必须为空对象。
 * @param exec - 工具执行上下文。
 * @returns 成功清空的项数，或唯一的 `workflow_invalid` 稳定错误。
 */
export async function runMediaReset(
  host: MediaToolHost,
  args: Record<string, unknown>,
  exec: MediaExecutionContext,
): Promise<MediaResetSuccess | MediaResetError> {
  try {
    if (Object.keys(args).length > 0) throw new MediaWorkflowError('workflow_invalid', 'media reset received unexpected input')
    if (exec.agent === undefined) throw new MediaWorkflowError('workflow_invalid', 'media reset has no agent')
    const sessionId = brandString<SessionId>(exec.agent.session.id)
    recycleSessionState(host, exec.agent.session.id)
    homeChatOf(host, exec, 'workflow_invalid')
    const cleared = await clearSessionAngles(host, exec.agent.session.id)
    host.collect?.clearCollect?.(sessionId)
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
  args: { version?: unknown },
  exec: MediaExecutionContext,
): Promise<WorkflowSelectSuccess | WorkflowSelectError> {
  try {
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
    const current = host.selections.of(exec.agent.session.id) ?? config.defaultVersion
    if (current !== version.id) {
      await clearSessionAngles(host, exec.agent.session.id)
      host.collect?.clearCollect?.(sessionId)
    }
    host.selections.set(exec.agent.session.id, version.id)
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
    const batch = await uploadStaged(host.staging.dir, values, host.staging.ttlMs, host.workbench, exec.signal, {
      ...host.upload,
      onFailure: (stage, detail) => {
        host.staging.logger?.warn(`yootun-im-weixin-video: media upload failed at ${stage}: ${detail}`)
      },
    })
    return { ok: true, items: batch.items }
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
 * 向当前会话发送所选模板的示例图；所选版本未配置示例图时不发送。
 * 发送是辅助动作：平台未确认或发送异常都算未送达，只记日志并返回 `sent: false`，文字指引照常回复。
 * @param host - 工具宿主面。
 * @param config - 已校验的工具配置。
 * @param args - registry 校验后的入参；只接受空对象。
 * @param exec - 工具执行上下文。
 * @returns 是否送达以及所选版本是否配置了示例图。
 */
export async function runGuideImage(
  host: MediaToolHost,
  config: ToolsConfig,
  args: Record<string, unknown>,
  exec: MediaExecutionContext,
): Promise<GuideImageSuccess | NoticeDeliveryToolError> {
  try {
    if (Object.keys(args).length > 0) throw new MediaWorkflowError('workflow_invalid', 'guide image received unexpected input')
    if (exec.agent === undefined) throw new MediaWorkflowError('workflow_invalid')
    const workflow = currentWorkflowOf(host, config, exec.agent.session.id)
    const url = config.versions.find(version => version.id === workflow.version.id)?.exampleImageUrl
    if (url === undefined) return { ok: true, sent: false, configured: false }
    const chat = homeChatOf(host, exec, 'workflow_invalid')
    const sent = await deliverAuxiliary(host, [chat, h('message', h('img', { src: url }))], exec, 'guide image')
    return { ok: true, sent, configured: true }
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
    return {
      ok: true,
      version: { id: workflow.version.id, name: workflow.version.name, steps: workflow.steps, defaults: workflow.defaults },
      versions: listWorkflowVersions(config),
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
      execute: (args, exec) => runMediaReset(host, args, exec),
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
      description: 'Send the example image of the current template before the sending guide. Call once each time you reply with the sending guide; an unconfigured template sends nothing.',
      parameters: emptyParameters,
      output: { schema: guideImageOutput, render },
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
