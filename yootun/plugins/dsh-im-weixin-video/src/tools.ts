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
import type { ImApi, ImBinding, ImChatKey, ImMediaFileItem, ImSessionRecord } from '@deepseek-ai/dsh-im'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { ToolBatchInput, ToolBatchResult, ToolExecutionResult, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { ToolsConfig } from './config.ts'
import { MediaWorkflowError, messageOf, type MediaWorkflowErrorCode } from './errors.ts'
import type { ResolvedWorkflow } from './workflow.ts'
import { resolveWorkflow } from './workflow.ts'
import { stageMedia, StagingIndex, type StagingLimits } from './stage.ts'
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
type GeneratingNoticeToolError = WorkflowToolError<Extract<WorkflowToolErrorCode, 'workflow_invalid'>>

/**
 * 把生成中提示的输入与定位异常收敛为它唯一的稳定码。
 * @param error - 入参或会话定位异常。
 * @returns `workflow_invalid` 稳定输出。
 */
function generatingNoticeFailureOf(): GeneratingNoticeToolError {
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
}

/** `im_video_prompt` 的成功输出。 */
export interface WorkflowPromptSuccess {
  /** 成功标记。 */
  ok: true
  /** 提示词原文。 */
  prompt: string
}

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

/** 生成中提示的固定文案；时按实测留余量，压住用户在等待期重复发送。 */
export const GENERATING_NOTICE_TEXT = '视频生成中，预计 5–8 分钟，完成后会自动发送文件给您，期间请勿重复发送。'

/** 同一会话重复调用提示的去重窗口；「重新生成」的间隔远大于它。 */
const NOTICE_DEDUP_MS = 60_000

/** `im_generating_notice` 的成功输出；送达失败也走这里，不阻断主链路。 */
export interface GeneratingNoticeSuccess {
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
    wait: config.wait,
    send: config.send,
    tools: scope.tools,
    noticeSentAt: new Map(),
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
 * @param value - MCP canonical 载荷中的节点。
 * @returns 该节点可作为键到 JSON 值的记录读取时为 true。
 */
function isJsonObject(value: JsonValue): value is Record<string, JsonValue> {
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

/** `im_workflow_spec` 的输出 schema。 */
const workflowSpecOutput = {
  oneOf: [
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        ok: { type: 'boolean', const: true, required: true },
        version: {
          type: 'object',
          additionalProperties: false,
          required: true,
          properties: {
            id: { type: 'string', required: true },
            name: { type: 'string', required: true },
            steps: { type: 'array', items: workflowStepValue, required: true },
            defaults: workflowDefaultsValue,
          },
        },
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

/** 生成中提示工具的输出 schema；`sent: false` 覆盖去重与送达失败。 */
const generatingNoticeOutput = {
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
 * 向会话的主聊天发送生成中提示。提示是辅助动作：送达失败只记日志并返回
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
): Promise<GeneratingNoticeSuccess | GeneratingNoticeToolError> {
  try {
    if (Object.keys(args).length > 0) throw new MediaWorkflowError('workflow_invalid', 'generating notice received unexpected input')
    if (exec.agent === undefined) throw new MediaWorkflowError('workflow_invalid')
    const chat = homeChatOf(host, exec, 'workflow_invalid')
    const sessionId = exec.agent.session.id
    const now = Date.now()
    const lastSentAt = host.noticeSentAt?.get(sessionId)
    if (lastSentAt !== undefined && now - lastSentAt < NOTICE_DEDUP_MS) return { ok: true, sent: false }
    try {
      await host.im.send(chat, h('message', h.text(GENERATING_NOTICE_TEXT)), { signal: exec.signal })
    } catch (error: unknown) {
      host.staging.logger?.warn(`yootun-im-weixin-video: generating notice was not delivered: ${error instanceof Error ? error.name : 'UnknownError'}`)
      return { ok: true, sent: false }
    }
    host.noticeSentAt?.set(sessionId, now)
    return { ok: true, sent: true }
  } catch (error: unknown) {
    return generatingNoticeFailureOf()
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
 * @returns 成功投影或稳定错误。
 */
export async function runWorkflowSpec(config: ToolsConfig, args: object = {}): Promise<WorkflowSpecSuccess | ReadOnlyToolError> {
  try {
    if (!isEmptyInput(args)) throw new MediaWorkflowError('workflow_invalid', 'workflow tool received input')
    const workflow: ResolvedWorkflow = resolveWorkflow(config)
    return { ok: true, version: { id: workflow.version.id, name: workflow.version.name, steps: workflow.steps, defaults: workflow.defaults } }
  } catch (error: unknown) {
    return readFailureOf(error)
  }
}

/**
 * 计算 `im_video_prompt` 的完整结果。
 * @param config - 已校验的工作流配置。
 * @returns 提示词原文或稳定错误。
 */
export async function runWorkflowPrompt(config: ToolsConfig, args: object = {}): Promise<WorkflowPromptSuccess | ReadOnlyToolError> {
  try {
    if (!isEmptyInput(args)) throw new MediaWorkflowError('workflow_invalid', 'workflow tool received input')
    const workflow = resolveWorkflow(config)
    return { ok: true, prompt: workflow.prompt }
  } catch (error: unknown) {
    return readFailureOf(error)
  }
}

/**
 * 创建 W1 的两个只读工具定义；注册交给插件 scope。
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
      execute: (args) => runWorkflowSpec(config, args),
    }),
    defineTool({
      name: 'im_video_prompt',
      description: 'Read the exact configured prompt text to copy into a video task.',
      parameters: emptyParameters,
      output: { schema: workflowPromptOutput, render },
      isConcurrencySafe: () => true,
      execute: (args) => runWorkflowPrompt(config, args),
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
      output: { schema: generatingNoticeOutput, render },
      isConcurrencySafe: () => true,
      execute: (args, exec) => runGeneratingNotice(host, args, exec),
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
