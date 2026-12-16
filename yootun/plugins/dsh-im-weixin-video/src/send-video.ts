/**
 * 视频下载并发送：插件层先执行大小与类型契约，再写入托管会话工作区的
 * `.dsh/im` 目录；展示名绝不参与本地路径。
 * @module
 */
import { randomUUID } from 'node:crypto'
import { h, type Fragment } from '@deepseek-ai/cordis-plugin-im-core'
import { join } from 'node:path'
import type { FileSystem, FsTarget } from '@deepseek-ai/dsh-fs'
import type { ImApi, ImChatKey, ImSendResult, ImSessionRecord } from '@deepseek-ai/dsh-im'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { VideoSendContext } from './generation.ts'
import { MediaWorkflowError } from './errors.ts'

/** 一次写入的会话级沙箱策略；取 `fs.writeBytes` 的第 5 个参数类型，不新增依赖。 */
export type SandboxExecutionPolicy = Parameters<FileSystem['writeBytes']>[4]

/** 发送视频所需的宿主面；`workspaceDirectory` 复用托管会话的既有 working directory。 */
export interface SendVideoContext<AgentType = { readonly session: { readonly id: string } }> {
  /** IM 发送面。 */
  readonly im: Pick<ImApi, 'send'>
  /** 托管会话的文件系统。 */
  readonly fs: Pick<FileSystem, 'resolve' | 'writeBytes' | 'fileUrl'>
  /** 解析执行 Agent 的当前工作区根目录。 */
  workspaceDirectory(agent: AgentType, signal?: AbortSignal): Promise<string>
}

/** 下载与发送限制。 */
export interface SendVideoLimits {
  /** 插件层硬上限；实际适配器上限是第二层兜底。 */
  maxBytes: number
  /** 下载加发送总预算。 */
  timeoutMs: number
  /** 测试注入 fetch；生产用全局 fetch。 */
  fetch?: typeof fetch
  /** 测试注入时钟。 */
  now?: () => number
}

/** 成功发送结果。 */
export interface SendVideoConfirmed {
  status: 'confirmed'
}

/** 平台允许的视频类型；扩展名统一落 `.mp4`，由微信以文件卡片上传。 */
const VIDEO_CONTENT_TYPES: ReadonlySet<string> = new Set([
  'video/mp4',
  'video/quicktime',
  'video/webm',
])

/** 展示名最长保留的 Unicode code point 数。 */
const MAX_DISPLAY_NAME_LENGTH = 64

/** 已清洗名可保留的原视频扩展名；其他产物统一补 `.mp4`。 */
const VIDEO_EXTENSIONS = /\.(?:mp4|mov|webm)$/iu

/**
 * 清洗模型提供的展示名：只保留白名单字符、限制长度，且永远不进入本地路径。
 * @param name - 模型提供的展示名。
 * @returns 清洗后的展示名，或 undefined。
 */
export function safeDisplayName(name: string | undefined): string | undefined {
  if (name === undefined) return undefined
  const basename = name.split(/[\\/]/u).at(-1) ?? ''
  // 控制字符与其他符号统一转成下划线；空白、中文、数字和有限标点保留。
  let safe = basename.replace(/[^.\p{L}\p{N} _-]+/gu, '_').replace(/\s+/gu, ' ').trim()
  safe = safe.replace(/^\.+/u, '').replace(/^_+/u, '').replace(/_+$/u, '')
  if (safe === '' || safe === '.' || safe === '..') return undefined
  const extensionMatch = VIDEO_EXTENSIONS.exec(safe)
  const extension = extensionMatch?.[0] ?? '.mp4'
  const stemLength = MAX_DISPLAY_NAME_LENGTH - extension.length
  const fullStem = extensionMatch === null ? safe : safe.slice(0, -extension.length)
  const stem = [...fullStem].slice(0, stemLength).join('')
  return `${stem}${extension}`
}

/**
 * 解析响应声明的视频 MIME；忽略大小写与参数。
 * @param contentType - 响应 Content-Type。
 * @returns 规范化后的 MIME，或 undefined。
 */
function videoContentType(contentType: string | undefined): string | undefined {
  if (contentType === undefined) return undefined
  const mime = contentType.split(';', 1)[0]?.trim().toLowerCase()
  return mime === undefined || !VIDEO_CONTENT_TYPES.has(mime) ? undefined : mime
}

/**
 * 识别适配器上传失败；返回体或抛出错误中的稳定短语由适配器契约产生。
 * @param error - IM 返回的错误文本或抛出的异常。
 * @returns 属于媒体上传失败时为 true。
 */
function isUploadFailure(error: string | Error): boolean {
  const text = typeof error === 'string' ? error : error.message
  return /upload cap|upload failed|maxUploadBytes|media upload/iu.test(text)
}

/**
 * 将 IM 发送结果映射为工作流稳定错误。
 * @param result - IM 发送回执。
 * @returns nothing；confirmed 正常返回。
 * @throws {MediaWorkflowError} 适配器上传失败 `upload_failed`，其他拒绝或未知发送态 `send_refused`。
 */
function assertSendConfirmed(result: ImSendResult): void {
  if (result.status === 'confirmed') return
  const error = result.error
  if (error !== undefined && isUploadFailure(error)) throw new MediaWorkflowError('upload_failed')
  // uncertain / partial 表示没有可承诺的完整文件送达；本阶段契约不暴露 unknown，
  // 统一按拒绝发送处理，让模型向用户报告链接兜底。
  throw new MediaWorkflowError('send_refused')
}

/**
 * 下载远端视频到托管会话工作区。
 * @param ctx - 文件系统与工作区上下文。
 * @param agent - 当前工具执行 Agent。
 * @param url - 任务产物公网 URL。
 * @param name - 模型提供的可选展示名。
 * @param signal - 当前工具执行取消信号。
 * @param limits - 大小与总预算。
 * @returns 服务端生成的文件 id、写入目标、字节数与展示名。
 * @throws {MediaWorkflowError} 超限、类型不支持、下载或写入失败。
 */
export async function downloadVideo<AgentType = { readonly session: { readonly id: string } }>(
  ctx: Pick<SendVideoContext<AgentType>, 'fs' | 'workspaceDirectory'>,
  agent: AgentType,
  url: string,
  name: string | undefined,
  signal: AbortSignal,
  limits: SendVideoLimits,
  sandboxPolicy: SandboxExecutionPolicy | undefined,
): Promise<{ generatedId: string; target: FsTarget; size: number; displayName: string }> {
  // 调用方传入的 combined signal 已包含 send.timeoutMs 与调用方取消。
  const combined = signal
  const doFetch = limits.fetch ?? fetch
  let response: Response
  try {
    response = await doFetch(url, { redirect: 'error', signal: combined })
  } catch (error: unknown) {
    throw new MediaWorkflowError('download_failed')
  }
  if (!response.ok || videoContentType(response.headers.get('content-type') ?? undefined) === undefined) {
    // 只取消连接；失败正文可能包含内部细节，不读入内存。
    await response.body?.cancel().catch(() => undefined)
    throw new MediaWorkflowError('download_failed')
  }
  const chunks: Uint8Array[] = []
  let size = 0
  if (response.body === null) throw new MediaWorkflowError('download_failed')
  try {
    for await (const chunk of response.body as ReadableStream<Uint8Array>) {
      const bytes = new Uint8Array(chunk)
      size += bytes.byteLength
      if (size > limits.maxBytes) throw new MediaWorkflowError('video_too_large')
      chunks.push(bytes)
    }
  } catch (error: unknown) {
    if (error instanceof MediaWorkflowError) throw error
    throw new MediaWorkflowError('download_failed')
  }
  const generatedId = randomUUID()
  const workspace = await ctx.workspaceDirectory(agent, combined)
  const target = await ctx.fs.resolve(join('.dsh', 'im', `${generatedId}.mp4`), { cwd: workspace, signal: combined })
  const data = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    data.set(chunk, offset)
    offset += chunk.byteLength
  }
  await ctx.fs.writeBytes(target, data, undefined, combined, sandboxPolicy)
  const displayName = safeDisplayName(name) ?? `video-${generatedId}.mp4`
  return { generatedId, target, size, displayName }
}

/**
 * 从公网 URL 下载视频并发送 IM 文件卡片。
 * @param ctx - IM、文件系统与工作区上下文。
 * @param chat - 主绑定聊天。
 * @param url - 任务产物公网 URL。
 * @param name - 模型提供的可选展示名。
 * @param agent - 当前工具执行 Agent。
 * @param signal - 当前工具执行取消信号。
 * @param limits - 大小与总预算。
 * @returns confirmed。
 * @throws {MediaWorkflowError} 下载、大小、类型或发送失败按稳定码收敛。
 */
export async function sendVideoFromUrl<AgentType = { readonly session: { readonly id: string } }>(
  ctx: SendVideoContext<AgentType>,
  chat: ImChatKey,
  url: string,
  name: string | undefined,
  agent: AgentType,
  signal: AbortSignal | undefined,
  limits: SendVideoLimits,
  sandboxPolicy: SandboxExecutionPolicy | undefined = undefined,
): Promise<SendVideoConfirmed> {
  if (!URL.canParse(url) || !['https:', 'http:'].includes(new URL(url).protocol)) {
    throw new MediaWorkflowError('download_failed')
  }
  // timeoutMs 是下载 + 写文件 + 发送的总预算；从进入函数时开始计时。
  const timeout = AbortSignal.timeout(limits.timeoutMs)
  const combined = AbortSignal.any([timeout, ...(signal === undefined ? [] : [signal])])
  const download = await downloadVideo(ctx, agent, url, name, combined, limits, sandboxPolicy)
  const content: Fragment = h('message', h('file', {
    src: ctx.fs.fileUrl(download.target),
    name: download.displayName,
    size: download.size,
  }))
  let result: ImSendResult
  try {
    result = await ctx.im.send(chat, content, { signal: combined })
  } catch (error: unknown) {
    // 总预算覆盖发送阶段；超时表示无法承诺文件已送达，按发送被拒收敛。
    if (combined.aborted) throw new MediaWorkflowError('send_refused')
    throw error
  }
  assertSendConfirmed(result)
  return { status: 'confirmed' }
}

/**
 * 从公网 URL 下载视频并返回完整 IM 回执；编排交付使用，不把非 confirmed 收敛成
 * 异常，分件账本按原始回执结算。下载失败仍抛稳定错误。
 * @param ctx - IM、文件系统与工作区上下文。
 * @param chat - 主绑定聊天。
 * @param url - 任务产物公网 URL。
 * @param name - 展示名；缺省由服务端生成。
 * @param agent - 发起交付的 Agent；后台交付可省略。
 * @param signal - 取消信号；卸载与超时共用。
 * @param limits - 大小与总预算。
 * @param sandboxPolicy - 会话级沙箱策略。
 * @returns 平台原始回执。
 * @throws {MediaWorkflowError} 下载、大小或写入失败按稳定码收敛。
 */
export async function sendVideoWithReceipt<AgentType = { readonly session: { readonly id: string } }>(
  ctx: SendVideoContext<AgentType>,
  chat: ImChatKey,
  url: string,
  name: string | undefined,
  agent: AgentType,
  signal: AbortSignal | undefined,
  limits: SendVideoLimits,
  sandboxPolicy: SandboxExecutionPolicy | undefined = undefined,
): Promise<ImSendResult> {
  if (!URL.canParse(url) || !['https:', 'http:'].includes(new URL(url).protocol)) {
    throw new MediaWorkflowError('download_failed')
  }
  const timeout = AbortSignal.timeout(limits.timeoutMs)
  const combined = AbortSignal.any([timeout, ...(signal === undefined ? [] : [signal])])
  const download = await downloadVideo(ctx, agent, url, name, combined, limits, sandboxPolicy)
  const content: Fragment = h('message', h('file', {
    src: ctx.fs.fileUrl(download.target),
    name: download.displayName,
    size: download.size,
  }))
  return ctx.im.send(chat, content, { signal: combined })
}

/**
 * 判断会话记录是否由本插件可发送；当前实现只要求存在任何绑定。
 * @param record - IM 托管会话记录。
 * @returns record 可用于定位 home chat 时为 true。
 */
export function canSendToRecord(record: ImSessionRecord): boolean {
  return record.bindings.length > 0
}

/** 发布前明确未发的稳定错误文本；文本类别与分件账本的原因归并对齐。 */
const PUBLISH_BLOCKED_ERRORS = {
  /** 产物地址非法或下载、写工作区失败：文件确定没有发布。 */
  download: 'video download failed before publish',
  /** 产物超出插件层大小上限：文件确定没有发布。 */
  tooLarge: 'video too large for direct send',
  /** 发布复核判定身份已变化：文件确定没有发布。 */
  identity: 'video publish rejected: session identity changed',
  /** 发布复核通过但会话已没有可写主绑定：文件确定没有发布。 */
  noHome: 'video publish rejected: no writable home binding',
  /** 发布复核时多条可写主绑定并存，不凭空选定发送目标：文件确定没有发布。 */
  ambiguousHome: 'video publish rejected: ambiguous writable home bindings',
} as const

/** 发布阶段结果不明的稳定回执；请求可能已到平台，不得当未发处理。 */
const PUBLISH_UNCERTAIN: ImSendResult = { status: 'uncertain', error: 'video send interrupted' }

/**
 * 下载视频并发布文件卡片，发布以编排方提供的复核为准：真实下载完成后紧贴
 * 发布复核最新会话身份，未通过不发布。下载与超限失败发生在发布前，按明确
 * 未发返回 `failed`，编排方可凭产物链接兜底；发布端抛错或回执不明一律返回
 * `uncertain`，不当未发，也不向调用方悬空异常。文件发往复核会话当时的可写
 * 主绑定，不重新解析目标，避免把文件投递到换绑后的新聊天；`options` 携带
 * 复核会话 id 与分件去重 id，IM 层按同 id 同载荷读取原回执。
 * @param ctx - IM、文件系统与工作区上下文。
 * @param publish - 编排方的发布复核：发送时刻的会话记录、分件去重 id 与身份复核。
 * @param url - 任务产物公网 URL。
 * @param name - 展示名；缺省由服务端生成。
 * @param agent - 下载工作区所属的执行 Agent。
 * @param signal - 取消信号；卸载与超时共用。
 * @param limits - 大小与总预算。
 * @param sandboxPolicy - 会话级沙箱策略。
 * @returns 平台回执；发布前的失败按明确未发返回 `failed`，发布后异常按 `uncertain`。
 */
export async function sendVideoPublishChecked<AgentType = { readonly session: { readonly id: string } }>(
  ctx: SendVideoContext<AgentType>,
  publish: VideoSendContext,
  url: string,
  name: string | undefined,
  agent: AgentType,
  signal: AbortSignal | undefined,
  limits: SendVideoLimits,
  sandboxPolicy: SandboxExecutionPolicy | undefined = undefined,
): Promise<ImSendResult> {
  if (!URL.canParse(url) || !['https:', 'http:'].includes(new URL(url).protocol)) {
    return { status: 'failed', error: PUBLISH_BLOCKED_ERRORS.download }
  }
  // timeoutMs 是下载 + 写文件 + 发送的总预算；从进入函数时开始计时。
  const timeout = AbortSignal.timeout(limits.timeoutMs)
  const combined = AbortSignal.any([timeout, ...(signal === undefined ? [] : [signal])])
  let download: Awaited<ReturnType<typeof downloadVideo>>
  try {
    download = await downloadVideo(ctx, agent, url, name, combined, limits, sandboxPolicy)
  } catch (error: unknown) {
    // 下载与写工作区都发生在发布之前：这里的一切失败都是明确未发，编排方可
    // 凭仍有效的产物链接兜底；超限单独归因，便于给出对应文案。
    return {
      status: 'failed',
      error: error instanceof MediaWorkflowError && error.code === 'video_too_large'
        ? PUBLISH_BLOCKED_ERRORS.tooLarge
        : PUBLISH_BLOCKED_ERRORS.download,
    }
  }
  // 下载完成后紧贴发布复核：换代、换绑或卸载后不得发布已下载的文件。
  if (!publish.canSend()) return { status: 'failed', error: PUBLISH_BLOCKED_ERRORS.identity }
  // 目标只在唯一可写主绑定上解析：没有或多条并存都不凭空选定发送对象。
  const homes = publish.session.bindings.filter(binding => binding.home === true && binding.writable)
  if (homes.length > 1) return { status: 'failed', error: PUBLISH_BLOCKED_ERRORS.ambiguousHome }
  const home = homes[0]
  if (home === undefined) return { status: 'failed', error: PUBLISH_BLOCKED_ERRORS.noHome }
  const content: Fragment = h('message', h('file', {
    src: ctx.fs.fileUrl(download.target),
    name: download.displayName,
    size: download.size,
  }))
  try {
    return await ctx.im.send(home.chat, content, {
      operationId: publish.operationId,
      session: publish.session.sessionId as SessionId,
      signal: combined,
    })
  } catch {
    // 发布中的异常没有可信回执：请求可能已到平台，按结果不明结算，
    // 不当未发，也不向调用方悬空 rejection。
    return PUBLISH_UNCERTAIN
  }
}
