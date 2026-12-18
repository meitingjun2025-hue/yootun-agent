/**
 * 创作台的图片 MCP 适配（实施单 §3.5）：封闭 caller（`creative-workbench`）与
 * 工具（仅 `workbench_image_task_create` / `workbench_media_task_get`），只经
 * 连接器 face 调用并显式传递 AbortSignal；不读取浏览器身份，不实现模型目录、
 * 图片解码、跟踪或保存。消费已解析合法的请求（catalog 产物）、张数与幂等键，
 * 组装受确认的创建参数（N=1 省略外层 `count` 走旧形态）并解析受理快照；查询
 * 解析交给 {@link ./projection.ts!parseImageTaskView}。三类失败正交区分：
 * 连接器错误（调用前拒绝 vs 结果不明）、工具错误信封（稳定码结构化提取）、
 * 正常任务失败（投影内的槽位错误码）；另有协议异常（响应破坏契约，保全可信
 * 远端 id）。本模块绝不重发创建：调用一次，无论结果如何不再发起第二次
 * `tools/call`——写操作网络失败不自动重试，未知受理（超时、断连、结果不明
 * 信封、协议异常）只能人工核实或同键重放读取，补发余下张数与自动换键都是
 * 禁止项。临时输出 URL 只存在于内存视图，错误诊断只含字段路径，不含提示词、
 * URL、上游原文或路径。
 * @module
 */
import {
  WorkbenchMcpError,
  type ToolCallOutcome,
  type WorkbenchCaller,
  type WorkbenchDomain,
  type WorkbenchErrorCode,
} from '@yootun/dsh-workbench-mcp'
import { isRemoteTaskId, type RemoteTaskId } from './ids.ts'
import type { CreativeImageRequestJson } from './catalog.ts'
import {
  parseImageCreateAcceptance,
  parseImageTaskView,
  type NormalizedImageView,
  type SlotCount,
} from './projection.ts'

export type { ImageBatchAggregateStatus, ImageCreateAcceptance, NormalizedImageView, NormalizedOutputView, NormalizedSlotView, RemoteTaskStatus, SlotCount } from './projection.ts'
export { REMOTE_TASK_STATUSES } from './projection.ts'

/** Workbench 面图片创建工具名（封闭集合；创作台 caller 仅放行 image/media 两域）。 */
export const IMAGE_CREATE_TOOL_NAME = 'workbench_image_task_create'
/** Workbench 面媒体查询工具名。 */
export const MEDIA_GET_TOOL_NAME = 'workbench_media_task_get'

/** 固定 caller：创作台 Host 自身的连接器身份。 */
const CALLER: WorkbenchCaller = 'creative-workbench'
/** 图片创建工具的域（caller 域门内）。 */
const IMAGE_DOMAIN: WorkbenchDomain = 'image'
/** 媒体查询工具的域。 */
const MEDIA_DOMAIN: WorkbenchDomain = 'media'

/**
 * 连接器最小 face：生产传入 `ctx.yootunWorkbench`（结构满足），测试注入假
 * face。激活门禁、凭证解析、域门与广播可用性检查都发生在连接器内部，本模块
 * 不重复实现。
 */
export interface CreativeMediaConnector {
  callTool(caller: WorkbenchCaller, domain: WorkbenchDomain, name: string, args: unknown, signal?: AbortSignal): Promise<ToolCallOutcome>
}

/** 幂等键的品牌类型：一次意图一个随机键（1–128 字符），由意图管理层生成。 */
declare const idempotencyBrand: unique symbol
export type IdempotencyKey = string & { readonly [idempotencyBrand]: 'IdempotencyKey' }

/**
 * `value` 是否满足幂等键契约（Tools 侧 1–128 字符；禁止用提示词、图片或员工
 * 账号作键——本谓词只校验长度形状，语义约束由调用方保证）。
 */
export function isIdempotencyKey(value: string): value is IdempotencyKey {
  return value.length >= 1 && value.length <= 128
}

/**
 * 校验并返回幂等键；非法值抛出（键生成处的编程错误，不是运行时输入）。
 * @param value - the generated key.
 * @returns the branded key.
 */
export function asIdempotencyKey(value: string): IdempotencyKey {
  if (!isIdempotencyKey(value)) throw new Error('idempotency key must be 1-128 characters')
  return value
}

/**
 * 一次创建命令：请求、张数与幂等键都已由上游解析。`request` 复用 catalog 的
 * {@link ../catalog!CreativeImageRequestJson}（`buildImageRequest` 产物；字段名
 * 是协议约束、`watermark` 显式在场），本模块原样透传、不校验内容。
 */
export interface ImageCreateCommand {
  readonly request: CreativeImageRequestJson
  readonly count: SlotCount
  readonly idempotencyKey: IdempotencyKey
}

/** 服务端稳定错误信封的结构化提取（message 不透传，文案由调用方按 code 本地化）。 */
export interface MediaToolEnvelope {
  readonly code: string
  readonly retryable: boolean
  readonly requestId: string | null
}

/**
 * 一次创建的结果。`accepted` 的 `countMismatch` 为 true 表示远端受理张数与
 * 请求不一致（如旧端把 4 张按单图受理）：保全可信 id、绝不补发。`notAttempted`
 * 表示请求确定未发出（调用前拒绝，含网关认证拒绝——请求不进入业务受理）；
 * `outcomeUnknown` 表示结果不明（已发或不可判定），绝不重发；`rejected` 是
 * 服务端确定零写入拒绝；`protocolInvalid` 是响应破坏契约。
 */
export type ImageCreateOutcome =
  | {
    readonly kind: 'accepted'
    readonly remoteId: RemoteTaskId
    readonly acceptedCount: SlotCount
    readonly requestedCount: SlotCount
    readonly countMismatch: boolean
    readonly idempotentReplay: boolean
    readonly createdAt: string
  }
  | { readonly kind: 'notAttempted'; readonly connectorCode: WorkbenchErrorCode }
  | { readonly kind: 'outcomeUnknown'; readonly source: 'connector' | 'envelope'; readonly code: string }
  | { readonly kind: 'rejected'; readonly envelope: MediaToolEnvelope }
  | { readonly kind: 'protocolInvalid'; readonly reason: string; readonly trustedRemoteId: RemoteTaskId | null }

/**
 * 一次查询的结果。`connector` 是传输层失败（查询断网只重试读，不影响已受理
 * 任务）；`taskNotFound` 是稳定码 `MEDIA_TASK_NOT_FOUND`（对本员工不可见或
 * 不存在，不区分二者）；`rejected` 是其余稳定信封；`protocolInvalid` 是响应
 * 破坏契约（调用方停止覆盖本地状态，保留已验证结果）。
 */
export type ImageTaskGetOutcome =
  | { readonly kind: 'view'; readonly view: NormalizedImageView }
  | { readonly kind: 'taskNotFound' }
  | { readonly kind: 'connector'; readonly code: WorkbenchErrorCode }
  | { readonly kind: 'rejected'; readonly envelope: MediaToolEnvelope }
  | { readonly kind: 'protocolInvalid'; readonly reason: string }

/**
 * 连接器稳定码中「请求确定未发出」的子集：激活门禁、域门、广播可用性与连接
 * 冷却在 `tools/call` 之前拒绝，网关认证拒绝（401/403）发生在业务受理之前。
 * 其余连接器错误一律结果不明——不推断失败，这是重发红线（验收单「不确定结果
 * 自动重发」阻断放量）的安全方向。
 */
const NOT_ATTEMPTED_CODES: ReadonlySet<WorkbenchErrorCode> = new Set([
  'workbench_not_activated',
  'workbench_credential_unavailable',
  'workbench_tool_denied',
  'workbench_tool_unavailable',
  'workbench_unavailable',
  'workbench_unauthorized',
])

/** 查询确定性失败的业务码（对本员工不可见或不存在；不区分二者）。 */
const TASK_NOT_FOUND_CODE = 'MEDIA_TASK_NOT_FOUND'
/** 结果不明的业务码：服务端明示受理结果不可判定，绝不重发。 */
const OUTCOME_UNKNOWN_CODE = 'IDEMPOTENCY_OUTCOME_UNKNOWN'

/**
 * 从结构化载荷提取纯错误信封（无受理 id 的 `{error:{code,message,retryable,…}}`）。
 * 带 `id` 的成功投影不是信封（契约：不能以含 error 就判为工具失败——成功投影
 * 的任务级错误走投影解析）。形状破坏返回 undefined（协议异常）。
 */
function envelopeOfStructured(structured: unknown): MediaToolEnvelope | undefined {
  if (typeof structured !== 'object' || structured === null) return undefined
  const record = structured as Record<string, unknown>
  if (typeof record.id === 'string') return undefined
  const envelope = envelopeOfPayload(record)
  return envelope
}

/**
 * 从信封载荷提取结构化字段：`{error:{code,retryable,requestId?}}`，兼容顶层
 * 裸 `code`（连接器 `serverErrorCodeOf` 的容差口径）。`requestId` 缺省按 null。
 */
function envelopeOfPayload(payload: unknown): MediaToolEnvelope | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined
  const record = payload as Record<string, unknown>
  const inner = typeof record.error === 'object' && record.error !== null ? (record.error as Record<string, unknown>) : record
  if (typeof inner.code !== 'string' || inner.code === '' || typeof inner.retryable !== 'boolean') return undefined
  const requestId = inner.requestId
  return {
    code: inner.code,
    retryable: inner.retryable,
    requestId: typeof requestId === 'string' ? requestId : null,
  }
}

/**
 * 创建一次图片受理（一次 `tools/call`，禁止重发）。N=1 省略外层 `count` 走
 * 单任务旧形态；N>1 携带 `count`。`confirm` 恒 true——到达本模块的命令已经过
 * 一次有效按钮动作与授权复核。
 * @param connector - the live connector face.
 * @param command - the parsed create command (request, count, idempotency key).
 * @param signal - explicit cancellation propagated into the connector call.
 * @returns the create outcome; never retries.
 */
export async function createImageTask(connector: CreativeMediaConnector, command: ImageCreateCommand, signal: AbortSignal): Promise<ImageCreateOutcome> {
  const args: Record<string, unknown> = {
    request: command.request,
    confirm: true,
    idempotencyKey: command.idempotencyKey,
  }
  if (command.count > 1) args.count = command.count
  let structured: unknown
  try {
    const outcome = await connector.callTool(CALLER, IMAGE_DOMAIN, IMAGE_CREATE_TOOL_NAME, args, signal)
    structured = outcome.structuredContent
  } catch (error: unknown) {
    if (!(error instanceof WorkbenchMcpError)) throw error
    if (error.code === 'workbench_call_failed') {
      const envelope = envelopeOfPayload(error.payload)
      if (envelope === undefined) {
        return { kind: 'protocolInvalid', reason: 'tool failure without a stable error envelope', trustedRemoteId: null }
      }
      if (envelope.code === OUTCOME_UNKNOWN_CODE) {
        return { kind: 'outcomeUnknown', source: 'envelope', code: envelope.code }
      }
      return { kind: 'rejected', envelope }
    }
    if (NOT_ATTEMPTED_CODES.has(error.code)) {
      return { kind: 'notAttempted', connectorCode: error.code }
    }
    return { kind: 'outcomeUnknown', source: 'connector', code: error.code }
  }
  const envelope = envelopeOfStructured(structured)
  if (envelope !== undefined) {
    if (envelope.code === OUTCOME_UNKNOWN_CODE) return { kind: 'outcomeUnknown', source: 'envelope', code: envelope.code }
    return { kind: 'rejected', envelope }
  }
  const parsed = parseImageCreateAcceptance(structured, command.count, command.request.channel)
  if (parsed.kind === 'protocolInvalid') {
    return { kind: 'protocolInvalid', reason: parsed.reason, trustedRemoteId: parsed.trustedRemoteId }
  }
  const acceptance = parsed.acceptance
  return {
    kind: 'accepted',
    remoteId: acceptance.remoteId,
    acceptedCount: acceptance.acceptedCount,
    requestedCount: acceptance.requestedCount,
    countMismatch: acceptance.countMismatch,
    idempotentReplay: acceptance.idempotentReplay,
    createdAt: acceptance.createdAt,
  }
}

/**
 * 查询一次图片任务（单图或批次）的当前快照。查询失败只重试读：连接器错误
 * 原样保留稳定码，由调用方做有界退避；不产生受理歧义。响应 `channel` 必须
 * 与 `expectedChannel`（被查 run 的登记通道）一致，否则协议破坏。
 * @param connector - the live connector face.
 * @param remoteId - the server-side task or batch id.
 * @param signal - explicit cancellation propagated into the connector call.
 * @param expectedChannel - the tracked run's registered channel.
 * @returns the get outcome.
 */
export async function getImageTask(connector: CreativeMediaConnector, remoteId: RemoteTaskId, signal: AbortSignal, expectedChannel: string): Promise<ImageTaskGetOutcome> {
  let structured: unknown
  try {
    const outcome = await connector.callTool(CALLER, MEDIA_DOMAIN, MEDIA_GET_TOOL_NAME, { id: remoteId }, signal)
    structured = outcome.structuredContent
  } catch (error: unknown) {
    if (!(error instanceof WorkbenchMcpError)) throw error
    if (error.code === 'workbench_call_failed') {
      const envelope = envelopeOfPayload(error.payload)
      if (envelope === undefined) return { kind: 'protocolInvalid', reason: 'tool failure without a stable error envelope' }
      if (envelope.code === TASK_NOT_FOUND_CODE) return { kind: 'taskNotFound' }
      return { kind: 'rejected', envelope }
    }
    return { kind: 'connector', code: error.code }
  }
  const envelope = envelopeOfStructured(structured)
  if (envelope !== undefined) {
    if (envelope.code === TASK_NOT_FOUND_CODE) return { kind: 'taskNotFound' }
    return { kind: 'rejected', envelope }
  }
  if (structured === undefined || structured === null) {
    return { kind: 'protocolInvalid', reason: 'get result carries no structured content' }
  }
  const parsed = parseImageTaskView(structured, remoteId, expectedChannel)
  return parsed.kind === 'view' ? { kind: 'view', view: parsed.view } : { kind: 'protocolInvalid', reason: parsed.reason }
}

/** Workbench 面图片创建收据只读核实工具名（image 域；1218 实施单）。 */
export const IMAGE_LOOKUP_TOOL_NAME = 'workbench_image_task_lookup'

/**
 * 一次只读核实的结论：`confirmed` 携带既有受理的最小投影（远端 ID 已过形状
 * 校验）；`notConfirmed` 是确定性「无可确认受理」（无收据 / 非成功收据 / 归属
 * 复核不过 / 不满足 run 匹配校验），保留 unknown 且可再查；`unavailable` 是
 * 工具未开放、旧服务或连接器不可达（附稳定码供诊断），同样保留 unknown 可
 * 再查。任何结论都不产生创建、补投或扣费。
 */
export type ImageTaskLookupOutcome =
  | { readonly kind: 'confirmed'; readonly remoteId: RemoteTaskId; readonly channel: string; readonly taskKind: string; readonly requestedCount: number | null }
  | { readonly kind: 'notConfirmed' }
  | { readonly kind: 'unavailable'; readonly code: string }

/**
 * 按原意图幂等键只读核实既有图片受理（tools 的 `workbench_image_task_lookup`）。
 * 服务端已做 creative 授权与本人归属复核；本函数只解析结论形状，不推断、不
 * 重试、不产生任何写操作。响应不是确认投影或已知稳定拒绝时按 `unavailable`
 * 处理（协议异常不假造「无可确认」）。
 * @param connector - the live connector face.
 * @param idempotencyKey - the original intent id used by `image_task_create`.
 * @param signal - optional cancellation propagated into the connector call.
 * @returns the lookup outcome.
 */
export async function lookupImageTask(connector: CreativeMediaConnector, idempotencyKey: string, signal?: AbortSignal): Promise<ImageTaskLookupOutcome> {
  let structured: unknown
  try {
    const outcome = await connector.callTool(CALLER, IMAGE_DOMAIN, IMAGE_LOOKUP_TOOL_NAME, { idempotencyKey }, signal)
    structured = outcome.structuredContent
  } catch (error: unknown) {
    if (!(error instanceof WorkbenchMcpError)) throw error
    if (error.code === 'workbench_call_failed') {
      const envelope = envelopeOfPayload(error.payload)
      if (envelope !== undefined && envelope.code === TASK_NOT_FOUND_CODE) return { kind: 'notConfirmed' }
      if (envelope !== undefined) return { kind: 'unavailable', code: envelope.code }
    }
    return { kind: 'unavailable', code: error.code }
  }
  const envelope = envelopeOfStructured(structured)
  if (envelope !== undefined) {
    if (envelope.code === TASK_NOT_FOUND_CODE) return { kind: 'notConfirmed' }
    return { kind: 'unavailable', code: envelope.code }
  }
  if (typeof structured !== 'object' || structured === null) return { kind: 'unavailable', code: 'CREATIVE_PROTOCOL_INVALID' }
  const record = structured as Record<string, unknown>
  if (record.confirmed !== true) return { kind: 'unavailable', code: 'CREATIVE_PROTOCOL_INVALID' }
  if (typeof record.id !== 'string' || !isRemoteTaskId(record.id)) return { kind: 'unavailable', code: 'CREATIVE_PROTOCOL_INVALID' }
  const remoteId = record.id as RemoteTaskId
  const channel = record.channel
  const kind = record.kind
  if (channel !== 'ark' && channel !== 'openai') return { kind: 'unavailable', code: 'CREATIVE_PROTOCOL_INVALID' }
  if (kind !== 'image') return { kind: 'unavailable', code: 'CREATIVE_PROTOCOL_INVALID' }
  const rawCount = record.requestedCount
  const requestedCount = rawCount === undefined || rawCount === null
    ? null
    : typeof rawCount === 'number' && Number.isInteger(rawCount) && rawCount >= 1 && rawCount <= 4 ? rawCount : NaN
  if (Number.isNaN(requestedCount)) return { kind: 'unavailable', code: 'CREATIVE_PROTOCOL_INVALID' }
  return { kind: 'confirmed', remoteId, channel, taskKind: kind, requestedCount }
}
