/**
 * 创作台媒体投影（实施单 §3.5）：受理快照与查询投影的严格解析。Host 不把
 * 服务端 schema 校验当作可信前提——两面图片 create/get 的结构化输出是
 * 「单任务 | 图片批次 | 错误信封」三支联合（tools.dofe.ai media_output.py），
 * 本模块逐字段收窄；旧单图规范成一个槽（实施单 §2.3），批次不变量（槽位
 * 1..N 升序、计数守恒、成功槽的 outputIndex 依次恰为 0,1,2…、每个输出恰被
 * 一个成功槽引用、聚合状态匹配、恒 null 键）全部机械校验。协议破坏以
 * `protocolInvalid` 结果返回：诊断只含字段路径与期望，不含远端原文；调用方
 * 停止覆盖本地状态并保留已验证结果，绝不以空结果代替协议错误。跨快照单调
 * 校验（{@linkcode checkSnapshotMonotonicity}）供 tracker 在按 revision 合并
 * 前使用：终态不回退不切换、同槽不换成图、受理身份与受理时刻不变、更新时间
 * 不减。本模块无副作用、无 I/O、不持有时钟。
 * @module
 */
import { isRemoteTaskId, type RemoteTaskId } from './ids.ts'

/** 单批张数：1（旧单图形态）或批次受理的 2–4。 */
export type SlotCount = 1 | 2 | 3 | 4

/** 远端槽位七态（不含本地受理前 `pending`；{@link ../model!REMOTE_SLOT_STATUSES} 的远端子集）。 */
export const REMOTE_TASK_STATUSES = ['queued', 'running', 'succeeded', 'failed', 'cancelled', 'expired', 'unknown'] as const
export type RemoteTaskStatus = (typeof REMOTE_TASK_STATUSES)[number]

/** 确定未成功的槽位状态（failed/cancelled/expired/unknown，恒携带稳定错误码）。 */
const FAILURE_STATUSES: readonly RemoteTaskStatus[] = ['failed', 'cancelled', 'expired', 'unknown']

/** 批次聚合六态（封闭集合，与子项七态不同）。 */
export type ImageBatchAggregateStatus = 'queued' | 'running' | 'unknown' | 'succeeded' | 'partial' | 'failed'

/** 一次成功产物：URL 仅供本次取回的临时地址，只存在于内存视图，不落盘、不进错误。 */
export interface NormalizedOutputView {
  readonly url: string
  /** 远端有效期（带时区 ISO）；未知为 null，不以 null 推定永久有效。 */
  readonly expiresAt: string | null
  readonly size: string | null
  readonly width: number | null
  readonly height: number | null
  readonly format: string | null
}

/** 一个规范化槽位：`index` 从 1 起升序；作品键是 `(runId,index)`，绝不用 `outputIndex` 寻址。 */
export interface NormalizedSlotView {
  readonly index: number
  readonly status: RemoteTaskStatus
  /** 成功槽引用的输出下标（`outputs` 的零基下标）；其余为 null。 */
  readonly outputIndex: number | null
  /** 确定未成功槽的稳定错误码；其余为 null。 */
  readonly errorCode: string | null
}

/** 规范化任务视图：单图是一个槽，批次是 N 个槽；提示词与请求视图不在此透传
 * （本机 run 已在创建时登记提示词，重复透传只扩大敏感面）。 */
export interface NormalizedImageView {
  readonly remoteId: RemoteTaskId
  readonly requestedCount: SlotCount
  readonly createdAt: string
  readonly updatedAt: string
  readonly slots: readonly NormalizedSlotView[]
  readonly outputs: readonly NormalizedOutputView[]
}

/** 一次创建受理：远端实际受理的张数可与请求不一致（旧端按单图受理），
 * `countMismatch` 为 true 时调用方保全 `remoteId`、绝不补发余下请求。 */
export interface ImageCreateAcceptance {
  readonly remoteId: RemoteTaskId
  readonly acceptedCount: SlotCount
  /** 本次请求的张数。 */
  readonly requestedCount: SlotCount
  readonly countMismatch: boolean
  readonly idempotentReplay: boolean
  readonly createdAt: string
}

/** 受理解析结果。`protocolInvalid` 携带已解析出的可信远端 id（格式合法即可信），
 * 供调用方登记待人工核实，绝不据此重发。 */
export type AcceptanceParseResult =
  | { readonly kind: 'accepted'; readonly acceptance: ImageCreateAcceptance }
  | { readonly kind: 'protocolInvalid'; readonly reason: string; readonly trustedRemoteId: RemoteTaskId | null }

/** 查询投影解析结果：响应 id 必须与请求 id 精确一致，否则协议破坏。 */
export type ViewParseResult =
  | { readonly kind: 'view'; readonly view: NormalizedImageView }
  | { readonly kind: 'protocolInvalid'; readonly reason: string }

/** 带时区 ISO 8601（`Z` 或显式偏移），与 model.ts 的索引时间同一口径。 */
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function asIsoTimestamp(value: unknown): string | undefined {
  if (typeof value !== 'string' || !ISO_TIMESTAMP.test(value) || !Number.isFinite(Date.parse(value))) return undefined
  return value
}

function asIsoOrNull(value: unknown): string | null | undefined {
  if (value === null) return null
  const parsed = asIsoTimestamp(value)
  return parsed === undefined ? undefined : parsed
}

function asStrictInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isInteger(value)) return undefined
  return value
}

/** 严格张数（1–4 的真子集判定，不做数值断言）。 */
function asSlotCount(value: unknown): SlotCount | undefined {
  if (value === 1 || value === 2 || value === 3 || value === 4) return value
  return undefined
}

function asRemoteStatus(value: unknown): RemoteTaskStatus | undefined {
  switch (value) {
    case 'queued':
    case 'running':
    case 'succeeded':
    case 'failed':
    case 'cancelled':
    case 'expired':
    case 'unknown':
      return value
    default:
      return undefined
  }
}

function asStringOrNull(value: unknown): string | null | undefined {
  if (value === null) return null
  return typeof value === 'string' ? value : undefined
}

function asIntOrNull(value: unknown): number | null | undefined {
  if (value === null) return null
  return asStrictInt(value)
}

/** 一个输出的七键校验：type 恒 image、url 非空白，其余键存在且可空。 */
function parseOutputView(value: unknown): NormalizedOutputView | undefined {
  const record = asRecord(value)
  if (record === undefined || record.type !== 'image') return undefined
  if (typeof record.url !== 'string' || record.url.trim() === '') return undefined
  const expiresAt = asIsoOrNull(record.expires_at)
  const size = asStringOrNull(record.size)
  const width = asIntOrNull(record.width)
  const height = asIntOrNull(record.height)
  const format = asStringOrNull(record.format)
  if (expiresAt === undefined || size === undefined || width === undefined || height === undefined || format === undefined) {
    return undefined
  }
  return { url: record.url, expiresAt, size, width, height, format }
}

/** 槽位错误对象的最小收窄：code 为非空 string；返回 undefined 表示形状破坏。 */
function errorCodeOf(value: unknown): string | undefined {
  const record = asRecord(value)
  if (record === undefined) return undefined
  const code = record.code
  return typeof code === 'string' && code !== '' ? code : undefined
}

/** 单图 error 配对：终态可选携带（取码），活动与成功态携带即协议破坏。 */
function parseSingleError(value: unknown, status: RemoteTaskStatus): string | null | undefined {
  if (value === undefined) return null
  if (!FAILURE_STATUSES.includes(status)) return undefined
  return errorCodeOf(value)
}

/** 批次聚合（与 Tools 侧 aggregate_image_batch_status 同一判定顺序，Host 独立实现）。 */
function aggregateBatchStatus(statuses: readonly RemoteTaskStatus[]): ImageBatchAggregateStatus {
  if (statuses.every(status => status === 'queued')) return 'queued'
  if (statuses.some(status => status === 'queued' || status === 'running')) return 'running'
  if (statuses.some(status => status === 'unknown')) return 'unknown'
  if (statuses.every(status => status === 'succeeded')) return 'succeeded'
  if (statuses.some(status => status === 'succeeded')) return 'partial'
  return 'failed'
}

/**
 * 解析一次创建受理快照（成功投影；纯错误信封由 media 层先行分流）。
 * 单图形态省略 `requestedCount`（受理 1 张），批次形态 `requestedCount` 严格
 * 2–4 且不得携带槽位；远端受理张数与请求不一致返回 `countMismatch: true`。
 * 受理 `channel` 必须与请求通道一致（Tools 两面回显请求通道；不一致即协议破坏
 * ——先付费后失败通道的任务归属不可信）。
 * @param payload - the CallToolResult structuredContent（未知形状）。
 * @param requestedCount - 本次请求的张数。
 * @param expectedChannel - 本次请求的通道（请求 JSON 的 `channel` 值）。
 * @returns the parsed acceptance, or a protocol violation with the trusted id when available.
 */
export function parseImageCreateAcceptance(payload: unknown, requestedCount: SlotCount, expectedChannel: string): AcceptanceParseResult {
  const record = asRecord(payload)
  if (record === undefined) return { kind: 'protocolInvalid', reason: 'acceptance must be an object', trustedRemoteId: null }
  if (typeof record.id !== 'string' || !isRemoteTaskId(record.id)) {
    return { kind: 'protocolInvalid', reason: 'acceptance id fails the expected format', trustedRemoteId: null }
  }
  const trustedRemoteId: RemoteTaskId = record.id
  const invalid = (reason: string): AcceptanceParseResult => ({ kind: 'protocolInvalid', reason, trustedRemoteId })

  if (record.kind !== 'image') return invalid('acceptance kind must be "image"')
  if (typeof record.channel !== 'string' || !VIEW_CHANNELS.includes(record.channel)) {
    return invalid('acceptance channel must be "ark" or "openai"')
  }
  if (record.channel !== expectedChannel) return invalid('acceptance channel must equal the requested channel')
  if (record.status !== 'queued') return invalid('acceptance status must be "queued"')
  if (typeof record.idempotentReplay !== 'boolean') return invalid('acceptance idempotentReplay must be a boolean')
  const createdAt = asIsoTimestamp(record.created_at)
  if (createdAt === undefined) return invalid('acceptance created_at must be a timezone-aware ISO 8601 timestamp')

  if (!('requestedCount' in record)) {
    // 单图原形态：受理 1 张；批次识别键（items）不得出现。
    if ('items' in record) return invalid('a single-slot acceptance must not carry batch fields')
    return {
      kind: 'accepted',
      acceptance: {
        remoteId: trustedRemoteId,
        acceptedCount: 1,
        requestedCount,
        countMismatch: requestedCount !== 1,
        idempotentReplay: record.idempotentReplay,
        createdAt,
      },
    }
  }
  const reported = asSlotCount(record.requestedCount)
  if (reported === undefined || reported < 2) return invalid('batch requestedCount must be a strict integer in [2, 4]')
  if ('items' in record) return invalid('a batch acceptance must not carry slot items')
  return {
    kind: 'accepted',
    acceptance: {
      remoteId: trustedRemoteId,
      acceptedCount: reported,
      requestedCount,
      countMismatch: reported !== requestedCount,
      idempotentReplay: record.idempotentReplay,
      createdAt,
    },
  }
}

/**
 * 解析一次查询投影并规范成 Host 内部视图。单图（无 `requestedCount` 键）规范
 * 成一个槽；批次按不变量逐项校验——缺行、重复序号、计数不守恒、未知状态、
 * 缺链接、同一成功槽换图、聚合状态不符一律协议破坏。响应 `id` 必须与请求 id
 * 精确一致；`channel` 必须与被查 run 的登记通道一致（产物信任域按通道分流，
 * 通道不符即任务归属不可信）。
 * @param payload - the CallToolResult structuredContent（未知形状）。
 * @param expectedId - the remote id this get was issued for.
 * @param expectedChannel - the tracked run's registered channel.
 * @returns the normalized view, or a protocol violation reason.
 */
export function parseImageTaskView(payload: unknown, expectedId: RemoteTaskId, expectedChannel: string): ViewParseResult {
  const record = asRecord(payload)
  if (record === undefined) return { kind: 'protocolInvalid', reason: 'task view must be an object' }
  if (typeof record.id !== 'string' || !isRemoteTaskId(record.id) || record.id !== expectedId) {
    return { kind: 'protocolInvalid', reason: 'task view id must equal the requested id' }
  }
  const remoteId: RemoteTaskId = record.id
  if (typeof record.channel !== 'string' || record.channel !== expectedChannel) {
    return invalidView('task view channel must equal the tracked run channel')
  }
  return 'requestedCount' in record ? parseBatchView(record, remoteId) : parseSingleView(record, remoteId)
}

function invalidView(reason: string): ViewParseResult {
  return { kind: 'protocolInvalid', reason }
}

/** 查询/受理投影接受的通道值（Tools 两面图片分支）。 */
const VIEW_CHANNELS: readonly string[] = ['ark', 'openai']

function parseViewHeader(record: Record<string, unknown>): { createdAt: string; updatedAt: string } | undefined {
  if (record.kind !== 'image') return undefined
  if (typeof record.channel !== 'string' || !VIEW_CHANNELS.includes(record.channel)) return undefined
  const createdAt = asIsoTimestamp(record.created_at)
  const updatedAt = asIsoTimestamp(record.updated_at)
  if (createdAt === undefined || updatedAt === undefined) return undefined
  if (Date.parse(updatedAt) < Date.parse(createdAt)) return undefined
  return { createdAt, updatedAt }
}

/** 旧单图规范成一个槽（实施单 §2.3：不改线上投影，Host 内规范化）。 */
function parseSingleView(record: Record<string, unknown>, remoteId: RemoteTaskId): ViewParseResult {
  const header = parseViewHeader(record)
  if (header === undefined) return invalidView('single task header must carry image/ark identity and timezone-aware times')
  const status = asRemoteStatus(record.status)
  if (status === undefined) return invalidView('single task status is not one of the known values')
  if (!Array.isArray(record.outputs)) return invalidView('single task outputs must be an array')
  const outputs: NormalizedOutputView[] = []
  for (const rawOutput of record.outputs) {
    const output = parseOutputView(rawOutput)
    if (output === undefined) return invalidView('single task outputs must be well-formed image outputs')
    outputs.push(output)
  }
  // 成功恰一个输出；其余状态（含 unknown）不得携带产物。
  if (status === 'succeeded' ? outputs.length !== 1 : outputs.length !== 0) {
    return invalidView('a succeeded single task carries exactly one output; other statuses carry none')
  }
  const errorCode = parseSingleError(record.error, status)
  if (errorCode === undefined) return invalidView('single task error pairing is invalid')
  return {
    kind: 'view',
    view: {
      remoteId,
      requestedCount: 1,
      createdAt: header.createdAt,
      updatedAt: header.updatedAt,
      slots: [{ index: 1, status, outputIndex: status === 'succeeded' ? 0 : null, errorCode }],
      outputs,
    },
  }
}

/** 批次视图：items 槽位、计数守恒、outputIndex 依次 0,1,2…、输出恰被引用一次。 */
function parseBatchView(record: Record<string, unknown>, remoteId: RemoteTaskId): ViewParseResult {
  const header = parseViewHeader(record)
  if (header === undefined) return invalidView('batch header must carry image/ark identity and timezone-aware times')
  // 批次恒 null 键必须存在且为 null（契约键保留，缺键即拒）。
  if (record.channel_status !== null || record.result !== null || record.robotId !== null) {
    return invalidView('batch channel_status, result and robotId must be present and null')
  }
  const requestedCount = asSlotCount(record.requestedCount)
  if (requestedCount === undefined || requestedCount < 2) return invalidView('batch requestedCount must be a strict integer in [2, 4]')
  const succeeded = asStrictInt(record.succeededCount)
  const failed = asStrictInt(record.failedCount)
  const unknown = asStrictInt(record.unknownCount)
  if (succeeded === undefined || failed === undefined || unknown === undefined || succeeded < 0 || failed < 0 || unknown < 0) {
    return invalidView('batch counts must be strict non-negative integers')
  }
  if (succeeded + failed + unknown > requestedCount) return invalidView('batch counts must not exceed requestedCount')

  if (!Array.isArray(record.outputs) || record.outputs.length !== succeeded) {
    return invalidView('batch outputs length must equal succeededCount')
  }
  if (!Array.isArray(record.items) || record.items.length !== requestedCount) {
    return invalidView('batch items must cover exactly requestedCount slots')
  }
  const slots: NormalizedSlotView[] = []
  const outputs: NormalizedOutputView[] = []
  let nextOutput = 0
  let failureTally = 0
  let unknownTally = 0
  for (const [position, rawItem] of record.items.entries()) {
    const item = asRecord(rawItem)
    if (item === undefined) return invalidView('batch items must be objects')
    if (item.index !== position + 1) return invalidView('batch item indexes must ascend strictly from 1')
    const status = asRemoteStatus(item.status)
    if (status === undefined) return invalidView('batch item status is not one of the known values')
    if (status === 'succeeded') {
      // 第 k 个成功槽（按槽位顺序）的 outputIndex 恰为 k 的零基序号：交换、复用、
      // 跳跃一律拒绝（产物按槽位升序排布的必然结果）。输出下标同时就是取用
      // 位置，槽与输出一一对应，无悬空、无复用。
      if (item.outputIndex !== nextOutput) return invalidView('succeeded slots must reference outputs in slot order')
      const output = parseOutputView(record.outputs[nextOutput])
      if (output === undefined) return invalidView(`output referenced by slot ${String(position + 1)} must be a well-formed image output`)
      if (item.error !== undefined) return invalidView('succeeded slots must not carry an error')
      outputs.push(output)
      slots.push({ index: position + 1, status, outputIndex: nextOutput, errorCode: null })
      nextOutput += 1
    } else if (FAILURE_STATUSES.includes(status)) {
      if (item.outputIndex !== null) return invalidView('non-succeeded slots must not carry an outputIndex')
      const code = errorCodeOf(item.error)
      if (code === undefined) return invalidView('failed and unknown slots require a stable error code')
      if (status === 'unknown') unknownTally += 1
      else failureTally += 1
      slots.push({ index: position + 1, status, outputIndex: null, errorCode: code })
    } else {
      if (item.outputIndex !== null) return invalidView('non-succeeded slots must not carry an outputIndex')
      if (item.error !== undefined) return invalidView('queued and running slots must not carry an error')
      slots.push({ index: position + 1, status, outputIndex: null, errorCode: null })
    }
  }
  // 计数与槽位状态逐一相符（不只是守恒上界）。
  if (nextOutput !== succeeded) return invalidView('batch succeededCount must match the succeeded slots')
  if (failureTally !== failed) return invalidView('batch failedCount must match the failed, cancelled and expired slots')
  if (unknownTally !== unknown) return invalidView('batch unknownCount must match the unknown slots')
  if (aggregateBatchStatus(slots.map(slot => slot.status)) !== record.status) {
    return invalidView('aggregate status must match the items')
  }
  return {
    kind: 'view',
    view: {
      remoteId,
      requestedCount,
      createdAt: header.createdAt,
      updatedAt: header.updatedAt,
      slots,
      outputs,
    },
  }
}

// ---------------------------------------------------------------------------
// 跨快照单调校验
// ---------------------------------------------------------------------------

/** 单调违例原因。 */
export type MonotonicViolationReason =
  /** 受理身份（远端 id 或受理时刻）改变。 */
  | 'identity-changed'
  /** 批次张数改变。 */
  | 'count-changed'
  /** 更新时间早于前照。 */
  | 'time-regressed'
  /** 槽位回退到更早态（终态→活动态，或运行→排队）。 */
  | 'terminal-regression'
  /** 终态间切换（如成功↔失败）。 */
  | 'terminal-switch'
  /** 已成功槽位对应的产物改变（不同成图）。 */
  | 'output-changed'

/** 一次单调违例：`slot` 为槽号（1..N），0 表示整批级违例。 */
export interface MonotonicViolation {
  readonly slot: number
  readonly reason: MonotonicViolationReason
}

/** 允许的槽位状态前向表：终态封闭，活动态只前进。 */
const FORWARD_TRANSITIONS: Readonly<Record<RemoteTaskStatus, readonly RemoteTaskStatus[]>> = {
  queued: ['queued', 'running', 'succeeded', 'failed', 'cancelled', 'expired', 'unknown'],
  running: ['running', 'succeeded', 'failed', 'cancelled', 'expired', 'unknown'],
  succeeded: ['succeeded'],
  failed: ['failed'],
  cancelled: ['cancelled'],
  expired: ['expired'],
  unknown: ['unknown'],
}

/**
 * 校验 `next` 相对 `previous` 的单调性（tracker 按 revision 合并前调用）：
 * 身份与张数不变、更新时间不减、槽位沿前向表推进、已成功槽对应的产物 URL
 * 不变（outputs 下标可因新成功槽插入而重排，产物身份不变才算同一成图）。
 * 违例不抛出——调用方停止覆盖本地状态并保留已验证结果。
 * @param previous - the last accepted snapshot, or null on first sight.
 * @param next - the freshly parsed snapshot.
 * @returns the violations, empty when monotonic.
 */
export function checkSnapshotMonotonicity(previous: NormalizedImageView | null, next: NormalizedImageView): readonly MonotonicViolation[] {
  if (previous === null) return []
  const violations: MonotonicViolation[] = []
  if (next.remoteId !== previous.remoteId || next.createdAt !== previous.createdAt) {
    violations.push({ slot: 0, reason: 'identity-changed' })
  }
  if (next.requestedCount !== previous.requestedCount) violations.push({ slot: 0, reason: 'count-changed' })
  if (Date.parse(next.updatedAt) < Date.parse(previous.updatedAt)) violations.push({ slot: 0, reason: 'time-regressed' })
  if (next.requestedCount !== previous.requestedCount || next.slots.length !== previous.slots.length) return violations
  for (const [position, prevSlot] of previous.slots.entries()) {
    const nextSlot = next.slots[position]
    if (nextSlot === undefined) break
    if (!FORWARD_TRANSITIONS[prevSlot.status].includes(nextSlot.status)) {
      const regression = prevSlot.status === 'running'
        || (prevSlot.status !== 'queued' && (nextSlot.status === 'queued' || nextSlot.status === 'running'))
      violations.push({ slot: prevSlot.index, reason: regression ? 'terminal-regression' : 'terminal-switch' })
    }
    if (prevSlot.status === 'succeeded' && nextSlot.status === 'succeeded') {
      const prevUrl = previous.outputs[prevSlot.outputIndex ?? -1]?.url
      const nextUrl = next.outputs[nextSlot.outputIndex ?? -1]?.url
      if (prevUrl === undefined || nextUrl === undefined || prevUrl !== nextUrl) {
        violations.push({ slot: prevSlot.index, reason: 'output-changed' })
      }
    }
  }
  return violations
}
