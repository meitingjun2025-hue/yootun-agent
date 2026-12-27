/**
 * 创作台 Host 响应的严格读取层（实施单 §2.7 同源接口、§3.7 读取器）：把真实
 * action 响应投影成 flows 可消费的强类型。对缺字段、坏日期、未知枚举、重复
 * 索引、非法 ID 显式抛 {@linkcode CreativeProtocolError}，绝不默认成空集合或
 * null——未知协议必须与真实空数据可区分。wire 形状与枚举全集的事实来源（本
 * 模块独立声明，不导入 Host 模块：client 编译面无 Node 依赖；漂移由
 * tests/client/creative-api.test.ts 的常量对齐用例守护）：
 *
 * - run/slot/summary/settings 视图：`src/host/handlers.ts` 的投影视图
 * - ID 格式（`cwi-`/`cwr-`/`cwa-` 前缀 + UUIDv4；远端 ID 安全字符集）：
 *   `src/host/ids.ts`
 * - 远端/保存/阶段与模型参数枚举：`src/host/model.ts`、`src/host/catalog.ts`
 * - 文件读取变体：`src/host/protocol.ts` 的 `FILE_VARIANTS`
 *
 * 请求侧输入类型（{@linkcode CreativeCreateInput} 等）只定义发送形状，不做
 * Host 的业务校验（码点、模型目录、规格组合、参考内容在 Host 登记前裁决，
 * 客户端重复实现会漂移）；缺省可选键不出现在发送体上。品牌 ID 的生成只用
 * 浏览器 Web Crypto（{@linkcode newCreativeIntentId}），无 Node 运行时。
 * @module
 */

// ---------------------------------------------------------------------------
// 协议错误（未知协议的本地收敛；与 HostActionError 的传输/信封失败可区分）。
// ---------------------------------------------------------------------------

/**
 * Host 成功载荷形状违规的本地错误：缺字段、坏日期、未知枚举、重复索引、
 * 非法 ID。`code` 固定为本地前缀值，flows 按 `instanceof` 与
 * `HostActionError`（传输失败与稳定业务码）分流；message 只含字段路径的静态
 * 诊断，不回显响应值（防注入）。
 */
export class CreativeProtocolError extends Error {
  /** Fixed local code; flows branch on `instanceof`, never on the message. */
  readonly code: 'creative_protocol_invalid'

  /** @param message - static diagnostic text naming the violated field path. */
  constructor(message: string) {
    super(message)
    this.name = 'CreativeProtocolError'
    this.code = 'creative_protocol_invalid'
  }
}

/** Shape-violation failure with a static field path; never echoes the value. */
function invalid(what: string): never {
  throw new CreativeProtocolError(`${what} fails the expected response shape`)
}

// ---------------------------------------------------------------------------
// 品牌 ID（事实来源 src/host/ids.ts；同前缀同 UUIDv4 形状）。
// ---------------------------------------------------------------------------

declare const brand: unique symbol

/** Mark a string as a validated creative-workbench identifier. */
type Brand<B extends string> = string & { readonly [brand]: B }

/** 一次生成意图的客户端随机 ID（`cwi-` + UUIDv4）。 */
export type CreativeIntentId = Brand<'CreativeIntentId'>
/** 本机一次受理记录的 ID（`cwr-` + UUIDv4）。 */
export type CreativeRunId = Brand<'CreativeRunId'>
/** Tools/通道侧的远端任务或批次 ID（安全字符集 1–128）。 */
export type CreativeRemoteTaskId = Brand<'CreativeRemoteTaskId'>
/** 一张已保存作品的本机 ID（`cwa-` + UUIDv4）。 */
export type CreativeAssetId = Brand<'CreativeAssetId'>

/** 本地 ID 的 UUIDv4 形状（小写、连字符分组、版本与变体位固定）。 */
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u

/** `value` 是否是 `prefix` 加 UUIDv4 的本地 ID 形状。 */
function hasIdShape(value: string, prefix: string): boolean {
  return value.startsWith(prefix) && UUID_V4.test(value.slice(prefix.length))
}

/** `value` 是否是合法 {@linkcode CreativeIntentId} 格式。 */
export function isCreativeIntentId(value: string): value is CreativeIntentId {
  return hasIdShape(value, 'cwi-')
}

/** `value` 是否是合法 {@linkcode CreativeRunId} 格式。 */
export function isCreativeRunId(value: string): value is CreativeRunId {
  return hasIdShape(value, 'cwr-')
}

/** `value` 是否是合法 {@linkcode CreativeAssetId} 格式。 */
export function isCreativeAssetId(value: string): value is CreativeAssetId {
  return hasIdShape(value, 'cwa-')
}

/** `value` 是否是合法 {@linkcode CreativeRemoteTaskId}：安全字符集、1–128 字符。 */
export function isCreativeRemoteTaskId(value: string): value is CreativeRemoteTaskId {
  return value.length >= 1 && value.length <= 128 && /^[A-Za-z0-9_-]+$/u.test(value)
}

/**
 * Generate a fresh intent id for one user creation intent（实施单 §3.5：一次
 * 意图一个随机键；浏览器 Web Crypto，无 Node 运行时）。生成值经
 * {@linkcode isCreativeIntentId} 自证格式。
 * @returns the validated intent id.
 */
export function newCreativeIntentId(): CreativeIntentId {
  const value = `cwi-${crypto.randomUUID()}`
  if (!isCreativeIntentId(value)) invalid('generated intent id')
  return value
}

// ---------------------------------------------------------------------------
// 枚举全集（事实来源 src/host/model.ts 与 src/host/catalog.ts）。
// ---------------------------------------------------------------------------

/** 槽位的远端七态加受理前 `pending`（宿主 model.ts 的 `REMOTE_SLOT_STATUSES`）。 */
export const REMOTE_SLOT_STATUSES = ['pending', 'queued', 'running', 'succeeded', 'failed', 'cancelled', 'expired', 'unknown'] as const
export type RemoteSlotStatus = (typeof REMOTE_SLOT_STATUSES)[number]

/** 本地保存七态（宿主 model.ts 的 `SAVE_STATUSES`）。 */
export const SAVE_STATUSES = ['none', 'fetching', 'saved', 'failed', 'expired', 'deleting', 'deleted'] as const
export type SaveStatus = (typeof SAVE_STATUSES)[number]

/** 本地 run 阶段（宿主 model.ts 的 `RUN_PHASES`）。 */
export const RUN_PHASES = ['submitting', 'tracking', 'paused', 'submissionUnknown', 'rejected', 'settled'] as const
export type RunPhase = (typeof RUN_PHASES)[number]

/** 本地比例枚举（宿主 catalog.ts 的 `RATIOS`）。 */
export const RATIOS = ['1:1', '3:2', '2:3', '4:3', '3:4', '16:9', '9:16'] as const
export type CreativeRatio = (typeof RATIOS)[number]

/** 分辨率档位（宿主 catalog.ts 的 `RESOLUTIONS`）。 */
export const RESOLUTIONS = ['1K', '1.5K', '2K'] as const
export type ImageResolution = (typeof RESOLUTIONS)[number]

/** 输出格式（宿主 protocol.ts 的传输值域）。 */
export const OUTPUT_FORMATS = ['png', 'jpeg'] as const
export type ImageOutputFormat = (typeof OUTPUT_FORMATS)[number]

/** 背景模式（宿主 protocol.ts 的传输值域）。 */
export const BACKGROUNDS = ['auto', 'opaque', 'transparent'] as const
export type ImageBackground = (typeof BACKGROUNDS)[number]

/** 提示词优化模式（宿主 protocol.ts 的传输值域）。 */
export const OPTIMIZE_MODES = ['standard', 'fast'] as const
export type ImageOptimizeMode = (typeof OPTIMIZE_MODES)[number]

/** 已保存作品的 MIME 全集（宿主 model.ts 的 `GalleryAsset['mime']`）。 */
export const IMAGE_MIMES = ['image/png', 'image/jpeg'] as const
export type CreativeImageMime = (typeof IMAGE_MIMES)[number]

/** 受控二进制读取变体（宿主 protocol.ts 的 `FILE_VARIANTS`）。 */
export const FILE_VARIANTS = ['thumb', 'original', 'download'] as const
export type CreativeFileVariant = (typeof FILE_VARIANTS)[number]

/** 单批张数的协议约束（1–4；协议固定，不可配置）。 */
export type CreativeSlotCount = 1 | 2 | 3 | 4

// ---------------------------------------------------------------------------
// 响应视图类型（字段名 camelCase 直通；事实来源 src/host/handlers.ts 投影）。
// ---------------------------------------------------------------------------

/** bootstrap 的一个可显示模型档案（表单约束面；档案内部像素边界不下发）。 */
export interface CreativeModelOption {
  readonly modelId: string
  readonly displayName: string
  /** 通道分支（`openai` 模型按档案约束参考张数与单次张数）。 */
  readonly channel: 'ark' | 'openai'
  readonly sizeTiers: readonly ImageResolution[]
  readonly outputFormats: readonly ImageOutputFormat[]
  readonly defaultOutputFormat: ImageOutputFormat
  readonly backgrounds: readonly ImageBackground[]
  readonly defaultBackground: ImageBackground
  /** 透明背景要求的参考图张数；`null` 表示无额外约束。 */
  readonly transparentBackgroundReferenceImages: number | null
  readonly optimizeModes: readonly ImageOptimizeMode[]
  readonly defaultOptimizeMode: ImageOptimizeMode
  /** 模型级参考图上限（GPT 10、Ark 10；1221 放宽至 5，2026-12-27 契约 1.0 放宽至 10）。 */
  readonly maxReferences: number
  /** 模型级单次受理张数上限（GPT 1、Ark 4）。 */
  readonly maxCount: number
}

/** 一个比例在某一档位下的像素（宽×高；拟用基线，不是通道保证值）。 */
export interface CreativeRatioPixelSize {
  readonly width: number
  readonly height: number
}

/** bootstrap 下发的公开比例像素表（宿主 catalog.ts 的 `RATIO_PIXELS` 形状）。 */
export type CreativeRatioPixels = {
  readonly [R in CreativeRatio]: { readonly [T in ImageResolution]: CreativeRatioPixelSize }
}

/** bootstrap 的默认表单值（协议基线：自动比例、1K、1 张）。 */
export interface CreativeBootstrapDefaults {
  readonly modelId: string
  /** 自动比例（`request.size` 直接用档位）；非 null 是协议偏差。 */
  readonly ratio: null
  readonly resolution: ImageResolution
  /** 默认张数恒为 1；其他值是协议偏差。 */
  readonly count: 1
  readonly ratios: readonly CreativeRatio[]
  readonly ratioPixels: CreativeRatioPixels
}

/**
 * bootstrap 的预算投影（协议固定值与部署 Config 值混合；前端据此做提交前
 * 可见校验与禁用）。`creationEnabled: false` 表示本部署不允许付费创建，
 * `maxCount: 1` 表示批量受理关闭——两者都是部署事实，不是表单默认值。
 */
export interface CreativeBootstrapLimits {
  readonly creationEnabled: boolean
  /** 批量开启才 4，否则 1；其他值是协议偏差。 */
  readonly maxCount: 1 | 4
  /** 工作台参考图上限（协议固定 10）。 */
  readonly maxReferences: 10
  /** 提示词码点上限（协议固定 4000）。 */
  readonly promptMaxCodepoints: 4000
  readonly maxBytesPerImage: number
  /**
   * 参考图原文件字节上限（1221 实施单）：本机选择/拖入/粘贴按它预检，超限
   * 即拒绝；限内的图在提交前由客户端安全预处理到 `targetBytesPerImage` 目标内。
   */
  readonly maxSourceBytesPerImage: number
  /** 提交目标字节（客户端预处理压缩目标；Host 独立校验 `maxBytesPerImage` 保留）。 */
  readonly targetBytesPerImage: number
  /** 预处理最长边像素上限。 */
  readonly maxEdgePixels: number
  readonly maxDecodedPixels: number
  /** 完整 MCP 创建请求的 UTF-8 字节上限（含包络开销）。 */
  readonly maxRequestBytes: number
}

/** 近史摘要的封面：首个已保存槽的作品元数据（无已保存槽为 `null`）。 */
export interface CreativeCover {
  readonly assetId: CreativeAssetId
  readonly mime: CreativeImageMime
  readonly width: number
  readonly height: number
}

/** 近史按原序号提供每张图的状态，完整提示词仅在选中后读取。 */
export interface CreativeRunSummary {
  readonly runId: CreativeRunId
  readonly createdAt: string
  readonly updatedAt: string
  readonly phase: RunPhase
  readonly requestedCount: number
  readonly title: string
  readonly slots?: readonly CreativeRunSlot[]
  readonly cover: CreativeCover | null
}

/** 请求时的有效参数快照（不含原始参考；`openai` 的 `optimizeMode` 恒 `standard`）。 */
export interface CreativeRunSettings {
  readonly channel: 'ark' | 'openai'
  readonly model: string
  /** 本地比例选择：`null` 为自动，固定比例为 `宽:高`。 */
  readonly ratio: string | null
  readonly resolution: ImageResolution
  readonly outputFormat: ImageOutputFormat
  readonly background: ImageBackground
  readonly optimizeMode: ImageOptimizeMode
}

/** 一个槽位的投影：远端七态与本地保存七态独立，错误码稳定。 */
export interface CreativeRunSlot {
  /** 批内序号，从 1 起且不可变；作品键是 `(runId,index)`，不是 `outputIndex`。 */
  readonly index: number
  readonly remote: RemoteSlotStatus
  readonly save: SaveStatus
  readonly assetId: CreativeAssetId | null
  /** 确定未成功或保存失败的稳定错误码；无则 null。 */
  readonly errorCode: string | null
}

/** 一次受理的完整本机投影（run 详情；完整提示词仅员工本人可见）。 */
export interface CreativeRun {
  readonly runId: CreativeRunId
  readonly kind: 'image'
  readonly createdAt: string
  readonly updatedAt: string
  readonly phase: RunPhase
  readonly requestedCount: number
  readonly prompt: string
  readonly settings: CreativeRunSettings
  readonly referenceCount: number
  /** 已验证受理的远端 ID；未受理或结果不明为 `null`（供人工核实展示）。 */
  readonly remoteId: CreativeRemoteTaskId | null
  readonly slots: readonly CreativeRunSlot[]
  readonly revision: number
}

/** 一张作品摘要（图库列表行；仅元数据，不含提示词正文、路径或远端地址）。 */
interface CreativeAssetInfo {
  readonly assetId: CreativeAssetId
  readonly runId: CreativeRunId
  readonly index: number
  readonly kind: 'image'
  readonly createdAt: string
  readonly mime: CreativeImageMime
  readonly width: number
  readonly height: number
  readonly bytes: number
  readonly favorite: boolean
}

/** 图库卡片从列表直接读取标题和模型显示名。 */
export interface CreativeGalleryItem extends CreativeAssetInfo {
  readonly title: string
  readonly modelLabel: string
}

/** 作品详情：文件信息之外附提示词与请求时的可复用参数。 */
export interface CreativeAssetDetail extends CreativeAssetInfo {
  readonly prompt: string
  readonly settings: CreativeRunSettings
}

/** bootstrap 响应数据（可显示模型、默认值、预算、本人近史与本机索引版本）。 */
export interface CreativeBootstrap {
  readonly models: readonly CreativeModelOption[]
  readonly defaults: CreativeBootstrapDefaults
  readonly limits: CreativeBootstrapLimits
  readonly recent: readonly CreativeRunSummary[]
  /** 本机索引版本（bootstrap 快照的读取时刻）。 */
  readonly revision: number
}

/** `recent` 响应数据：一页近史与下一页游标（无更多内容为 `null`）。 */
export interface CreativeRecentPage {
  readonly runs: readonly CreativeRunSummary[]
  readonly nextCursor: string | null
}

/** `gallery` 响应数据：一页作品摘要与下一页游标（无更多内容为 `null`）。 */
export interface CreativeGalleryPage {
  readonly items: readonly CreativeGalleryItem[]
  readonly nextCursor: string | null
}

/** `create` 响应数据：受理投影与重放标记（同意图重放为 `true`）。 */
export interface CreativeCreateOutcome {
  readonly run: CreativeRun
  readonly replayed: boolean
}

/** `setFavorite` 响应数据（设置目标值，非翻转）。 */
export interface CreativeFavoriteResult {
  readonly assetId: CreativeAssetId
  readonly favorite: boolean
  readonly revision: number
}

/** `deleteAsset` 响应数据（删除完成后才返回；`deleted` 恒为 true）。 */
export interface CreativeDeleteResult {
  readonly assetId: CreativeAssetId
  readonly deleted: true
  readonly revision: number
}

/**
 * `removeRun` 响应数据（本机移除一条不可核查的终态空 run；`removed` 恒为
 * true，已不存在的 runId 幂等收敛为成功）。
 */
export interface CreativeRemoveRunResult {
  readonly runId: CreativeRunId
  readonly removed: true
}

// ---------------------------------------------------------------------------
// 请求侧输入类型（发送形状；业务校验在 Host）。
// ---------------------------------------------------------------------------

/** create 的一个有序参考输入（wire 判别联合；伪项由 Host 逐项拒绝）。 */
export type CreativeReferenceArg =
  | {
    readonly kind: 'inline'
    readonly dataUri: string
    /**
     * 客户端对原图实际执行了缩放/重编码时声明的原图内容摘要（sha256 小写
     * hex）。仅用于 Host 侧本次引用的辅助去重（浏览器与 Host 重编码字节不
     * 同，同一大图从图库与本机各选一次靠它归并）；内容不可信，不进幂等摘要。
     */
    readonly sourceDigest?: string
  }
  | { readonly kind: 'gallery'; readonly assetId: CreativeAssetId }

/** `create` 的发送输入（实施单 §2.7 的允许输入面）。 */
export interface CreativeCreateInput {
  readonly intentId: CreativeIntentId
  readonly prompt: string
  readonly model: string
  /** `null` = 自动比例。 */
  readonly ratio: CreativeRatio | null
  readonly resolution: ImageResolution
  readonly count: CreativeSlotCount
  readonly format?: ImageOutputFormat
  readonly background?: ImageBackground
  readonly optimize?: ImageOptimizeMode
  /** 有序参考：0 张省略语义由空数组表达，顺序即参考顺序。 */
  readonly references: readonly CreativeReferenceArg[]
}

/** `recent` 的分页参数；`cursor: null` 从头开始，`limit: null` 交给图库配置默认值。 */
export interface CreativePageQuery {
  readonly cursor?: string | null
  readonly limit?: number | null
}

/** `gallery` 的筛选与分页参数（筛选词的 trim 在 Host，客户端直传原文）。 */
export interface CreativeGalleryQuery extends CreativePageQuery {
  readonly query?: string
  readonly favoriteOnly?: boolean
}

// ---------------------------------------------------------------------------
// 逐字段校验辅助（失败一律 {@linkcode invalid}，静态字段路径，不回显值）。
// ---------------------------------------------------------------------------

/** One response field's static path inside the read error message. */
type FieldPath = string

/** record 读取：非对象（含数组与 null）报协议错误。 */
function recordOf(value: unknown, what: FieldPath): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) invalid(what)
  return value as Record<string, unknown>
}

/** array 读取：非数组报协议错误。 */
function arrayOf(value: unknown, what: FieldPath): readonly unknown[] {
  if (!Array.isArray(value)) invalid(what)
  return value
}

/** string 读取：非字符串报协议错误（空串合法性由调用点决定）。 */
function stringOf(value: unknown, what: FieldPath): string {
  if (typeof value !== 'string') invalid(what)
  return value
}

/** 非空 string 读取。 */
function nonEmptyStringOf(value: unknown, what: FieldPath): string {
  const text = stringOf(value, what)
  if (text === '') invalid(what)
  return text
}

/** 严格 boolean 读取（缺失、`'true'`、0 等一律协议错误）。 */
function booleanOf(value: unknown, what: FieldPath): boolean {
  if (typeof value !== 'boolean') invalid(what)
  return value
}

/** 严格整数读取。 */
function integerOf(value: unknown, what: FieldPath, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    invalid(what)
  }
  return value
}

/** 正整数读取（安全整数域内 ≥1）。 */
function positiveIntOf(value: unknown, what: FieldPath): number {
  return integerOf(value, what, 1, Number.MAX_SAFE_INTEGER)
}

/** 显式字面量读取（协议固定值；其他值是版本偏差）。 */
function literalOf<const L extends string | number | boolean | null>(value: unknown, expected: L, what: FieldPath): L {
  if (value !== expected) invalid(what)
  return expected
}

/** 封闭枚举 string 读取。 */
function enumOf<T extends string>(value: unknown, values: readonly string[], what: FieldPath): T {
  const text = stringOf(value, what)
  if (!values.includes(text)) invalid(what)
  return text as T
}

/** 封闭枚举数组读取（元素逐个收窄）。 */
function enumArrayOf<T extends string>(value: unknown, values: readonly string[], what: FieldPath): T[] {
  return arrayOf(value, what).map((entry, position) => enumOf<T>(entry, values, `${what}[${String(position)}]`))
}

/** `T | null` 读取（显式 null 合法，值经 read 收窄；供品牌 ID 等窄类型复用）。 */
function nullableStringOf<T>(value: unknown, what: FieldPath, read: (raw: string) => T): T | null {
  if (value === null) return null
  return read(stringOf(value, what))
}

/** `T | null` 读取。 */
function nullableOf<T>(value: unknown, what: FieldPath, read: (raw: Record<string, unknown>, path: FieldPath) => T): T | null {
  if (value === null) return null
  return read(recordOf(value, what), what)
}

/** 带时区 ISO 8601 读取（`Z` 或显式偏移，可结算；同宿主 model.ts 形状）。 */
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u

/** ISO 时间戳读取：坏日期（格式错或不可结算）显式报协议错误。 */
function isoTimestampOf(value: unknown, what: FieldPath): string {
  const text = stringOf(value, what)
  if (!ISO_TIMESTAMP.test(text) || !Number.isFinite(Date.parse(text))) invalid(what)
  return text
}

/** 本地固定比例（自动以 null 表示；`宽:高` 小写数字段）。 */
const RATIO_PATTERN = /^\d{1,3}:\d{1,3}$/u

/** 品牌 RunId 读取。 */
function runIdOf(value: unknown, what: FieldPath): CreativeRunId {
  const text = stringOf(value, what)
  if (!isCreativeRunId(text)) invalid(what)
  return text
}

/** 品牌 AssetId 读取。 */
function assetIdOf(value: unknown, what: FieldPath): CreativeAssetId {
  const text = stringOf(value, what)
  if (!isCreativeAssetId(text)) invalid(what)
  return text
}

/** `RemoteTaskId | null` 读取。 */
function remoteTaskIdOrNullOf(value: unknown, what: FieldPath): CreativeRemoteTaskId | null {
  return nullableStringOf(value, what, (text) => {
    if (!isCreativeRemoteTaskId(text)) invalid(what)
    return text
  })
}

/** 非空游标或 null 读取（Host 的 keyset 游标恒非空）。 */
function cursorOf(value: unknown, what: FieldPath): string | null {
  if (value === null) return null
  const text = stringOf(value, what)
  if (text === '') invalid(what)
  return text
}

// ---------------------------------------------------------------------------
// 复合视图校验（内部纯函数；顺序与数量不变量在此裁决）。
// ---------------------------------------------------------------------------

/** 像素尺寸读取。 */
function pixelSizeOf(value: unknown, what: FieldPath): CreativeRatioPixelSize {
  const record = recordOf(value, what)
  return {
    width: positiveIntOf(record['width'], `${what}.width`),
    height: positiveIntOf(record['height'], `${what}.height`),
  }
}

/** 一个档位行的像素表读取（三档显式构造，缺键报错，多余键忽略）。 */
function pixelRowOf(value: unknown, what: FieldPath): { readonly [T in ImageResolution]: CreativeRatioPixelSize } {
  const record = recordOf(value, what)
  return {
    '1K': pixelSizeOf(record['1K'], `${what}['1K']`),
    '1.5K': pixelSizeOf(record['1.5K'], `${what}['1.5K']`),
    '2K': pixelSizeOf(record['2K'], `${what}['2K']`),
  }
}

/** 公开比例像素表读取（七个比例键显式构造，缺键报错，多余键忽略）。 */
function ratioPixelsOf(value: unknown, what: FieldPath): CreativeRatioPixels {
  const record = recordOf(value, what)
  return {
    '1:1': pixelRowOf(record['1:1'], `${what}['1:1']`),
    '3:2': pixelRowOf(record['3:2'], `${what}['3:2']`),
    '2:3': pixelRowOf(record['2:3'], `${what}['2:3']`),
    '4:3': pixelRowOf(record['4:3'], `${what}['4:3']`),
    '3:4': pixelRowOf(record['3:4'], `${what}['3:4']`),
    '16:9': pixelRowOf(record['16:9'], `${what}['16:9']`),
    '9:16': pixelRowOf(record['9:16'], `${what}['9:16']`),
  }
}

/** bootstrap 模型档案读取（default 值必须落在对应集合内）。 */
function modelOptionOf(value: unknown, what: FieldPath): CreativeModelOption {
  const record = recordOf(value, what)
  const outputFormats = enumArrayOf<ImageOutputFormat>(record['outputFormats'], OUTPUT_FORMATS, `${what}.outputFormats`)
  const backgrounds = enumArrayOf<ImageBackground>(record['backgrounds'], BACKGROUNDS, `${what}.backgrounds`)
  const optimizeModes = enumArrayOf<ImageOptimizeMode>(record['optimizeModes'], OPTIMIZE_MODES, `${what}.optimizeModes`)
  const defaultOutputFormat = enumOf<ImageOutputFormat>(record['defaultOutputFormat'], OUTPUT_FORMATS, `${what}.defaultOutputFormat`)
  const defaultBackground = enumOf<ImageBackground>(record['defaultBackground'], BACKGROUNDS, `${what}.defaultBackground`)
  const defaultOptimizeMode = enumOf<ImageOptimizeMode>(record['defaultOptimizeMode'], OPTIMIZE_MODES, `${what}.defaultOptimizeMode`)
  const sizeTiers = enumArrayOf<ImageResolution>(record['sizeTiers'], RESOLUTIONS, `${what}.sizeTiers`)
  if (sizeTiers.length === 0) invalid(`${what}.sizeTiers`)
  if (!outputFormats.includes(defaultOutputFormat)) invalid(`${what}.defaultOutputFormat`)
  if (!backgrounds.includes(defaultBackground)) invalid(`${what}.defaultBackground`)
  if (!optimizeModes.includes(defaultOptimizeMode)) invalid(`${what}.defaultOptimizeMode`)
  return {
    modelId: nonEmptyStringOf(record['modelId'], `${what}.modelId`),
    displayName: nonEmptyStringOf(record['displayName'], `${what}.displayName`),
    channel: enumOf<'ark' | 'openai'>(record['channel'], ['ark', 'openai'], `${what}.channel`),
    sizeTiers,
    outputFormats,
    defaultOutputFormat,
    backgrounds,
    defaultBackground,
    transparentBackgroundReferenceImages: positiveIntOrNullOf(record['transparentBackgroundReferenceImages'], `${what}.transparentBackgroundReferenceImages`),
    optimizeModes,
    defaultOptimizeMode,
    maxReferences: integerOf(record['maxReferences'], `${what}.maxReferences`, 1, 10),
    maxCount: integerOf(record['maxCount'], `${what}.maxCount`, 1, 4),
  }
}

/** `positive int | null` 读取。 */
function positiveIntOrNullOf(value: unknown, what: FieldPath): number | null {
  if (value === null) return null
  return positiveIntOf(value, what)
}

/** bootstrap 默认值读取（协议基线字面量在此冻结）。 */
function bootstrapDefaultsOf(value: unknown, what: FieldPath): CreativeBootstrapDefaults {
  const record = recordOf(value, what)
  return {
    modelId: nonEmptyStringOf(record['modelId'], `${what}.modelId`),
    ratio: literalOf(record['ratio'], null, `${what}.ratio`),
    resolution: enumOf<ImageResolution>(record['resolution'], RESOLUTIONS, `${what}.resolution`),
    count: literalOf(record['count'], 1, `${what}.count`),
    ratios: enumArrayOf<CreativeRatio>(record['ratios'], RATIOS, `${what}.ratios`),
    ratioPixels: ratioPixelsOf(record['ratioPixels'], `${what}.ratioPixels`),
  }
}

/** bootstrap 预算读取（协议固定值与部署 Config 值在此分界）。 */
function bootstrapLimitsOf(value: unknown, what: FieldPath): CreativeBootstrapLimits {
  const record = recordOf(value, what)
  const maxCount = integerOf(record['maxCount'], `${what}.maxCount`, 1, 4)
  if (maxCount !== 1 && maxCount !== 4) invalid(`${what}.maxCount`)
  return {
    creationEnabled: booleanOf(record['creationEnabled'], `${what}.creationEnabled`),
    maxCount,
    maxReferences: literalOf(record['maxReferences'], 10, `${what}.maxReferences`),
    promptMaxCodepoints: literalOf(record['promptMaxCodepoints'], 4000, `${what}.promptMaxCodepoints`),
    maxBytesPerImage: positiveIntOf(record['maxBytesPerImage'], `${what}.maxBytesPerImage`),
    maxSourceBytesPerImage: positiveIntOf(record['maxSourceBytesPerImage'], `${what}.maxSourceBytesPerImage`),
    targetBytesPerImage: positiveIntOf(record['targetBytesPerImage'], `${what}.targetBytesPerImage`),
    maxEdgePixels: positiveIntOf(record['maxEdgePixels'], `${what}.maxEdgePixels`),
    maxDecodedPixels: positiveIntOf(record['maxDecodedPixels'], `${what}.maxDecodedPixels`),
    maxRequestBytes: positiveIntOf(record['maxRequestBytes'], `${what}.maxRequestBytes`),
  }
}

/** 封面读取。 */
function coverOf(value: unknown, what: FieldPath): CreativeCover | null {
  return nullableOf(value, what, (record, path) => ({
    assetId: assetIdOf(record['assetId'], `${path}.assetId`),
    mime: enumOf<CreativeImageMime>(record['mime'], IMAGE_MIMES, `${path}.mime`),
    width: positiveIntOf(record['width'], `${path}.width`),
    height: positiveIntOf(record['height'], `${path}.height`),
  }))
}

/** 近史摘要读取。 */
function runSummaryOf(value: unknown, what: FieldPath): CreativeRunSummary {
  const record = recordOf(value, what)
  return {
    runId: runIdOf(record['runId'], `${what}.runId`),
    createdAt: isoTimestampOf(record['createdAt'], `${what}.createdAt`),
    updatedAt: isoTimestampOf(record['updatedAt'], `${what}.updatedAt`),
    phase: enumOf<RunPhase>(record['phase'], RUN_PHASES, `${what}.phase`),
    requestedCount: integerOf(record['requestedCount'], `${what}.requestedCount`, 1, 4),
    title: nonEmptyStringOf(record['title'], `${what}.title`),
    ...(record['images'] === undefined ? {} : {
      slots: slotsOf(arrayOf(record['images'], `${what}.images`).map(image => ({
        ...recordOf(image, `${what}.image`), errorCode: null,
      })), `${what}.images`, integerOf(record['requestedCount'], `${what}.requestedCount`, 1, 4)),
    }),
    cover: coverOf(record['cover'], `${what}.cover`),
  }
}

/** run 参数快照读取。 */
function settingsOf(value: unknown, what: FieldPath): CreativeRunSettings {
  const record = recordOf(value, what)
  return {
    channel: enumOf<'ark' | 'openai'>(record['channel'], ['ark', 'openai'], `${what}.channel`),
    model: nonEmptyStringOf(record['model'], `${what}.model`),
    ratio: record['ratio'] === null
      ? null
      : (typeof record['ratio'] === 'string' && RATIO_PATTERN.test(record['ratio'])
        ? record['ratio']
        : invalid(`${what}.ratio`)),
    resolution: enumOf<ImageResolution>(record['resolution'], RESOLUTIONS, `${what}.resolution`),
    outputFormat: enumOf<ImageOutputFormat>(record['outputFormat'], OUTPUT_FORMATS, `${what}.outputFormat`),
    background: enumOf<ImageBackground>(record['background'], BACKGROUNDS, `${what}.background`),
    optimizeMode: enumOf<ImageOptimizeMode>(record['optimizeMode'], OPTIMIZE_MODES, `${what}.optimizeMode`),
  }
}

/** 槽位读取。 */
function slotOf(value: unknown, what: FieldPath): CreativeRunSlot {
  const record = recordOf(value, what)
  return {
    index: integerOf(record['index'], `${what}.index`, 1, 4),
    remote: enumOf<RemoteSlotStatus>(record['remote'], REMOTE_SLOT_STATUSES, `${what}.remote`),
    save: enumOf<SaveStatus>(record['save'], SAVE_STATUSES, `${what}.save`),
    assetId: record['assetId'] === null ? null : assetIdOf(record['assetId'], `${what}.assetId`),
    errorCode: nullableStringOf(record['errorCode'], `${what}.errorCode`, (text) => {
      if (text === '') invalid(what)
      return text
    }),
  }
}

/**
 * 槽位数组读取：长度必须恰为 requestedCount，index 从 1 起严格升序（重复、
 * 跳号、乱序都是协议错误，不重排、不裁剪）。
 */
function slotsOf(value: unknown, what: FieldPath, requestedCount: number): readonly CreativeRunSlot[] {
  const entries = arrayOf(value, what)
  if (entries.length !== requestedCount) invalid(what)
  return entries.map((entry, position) => {
    const slot = slotOf(entry, `${what}[${String(position)}]`)
    if (slot.index !== position + 1) invalid(`${what} indexes`)
    return slot
  })
}

/** run 详情读取。 */
function runOf(value: unknown, what: FieldPath): CreativeRun {
  const record = recordOf(value, what)
  if (record['kind'] !== 'image') invalid(`${what}.kind`)
  const requestedCount = integerOf(record['requestedCount'], `${what}.requestedCount`, 1, 4)
  return {
    runId: runIdOf(record['runId'], `${what}.runId`),
    kind: 'image',
    createdAt: isoTimestampOf(record['createdAt'], `${what}.createdAt`),
    updatedAt: isoTimestampOf(record['updatedAt'], `${what}.updatedAt`),
    phase: enumOf<RunPhase>(record['phase'], RUN_PHASES, `${what}.phase`),
    requestedCount,
    prompt: nonEmptyStringOf(record['prompt'], `${what}.prompt`),
    settings: settingsOf(record['settings'], `${what}.settings`),
    referenceCount: integerOf(record['referenceCount'], `${what}.referenceCount`, 0, 10),
    remoteId: remoteTaskIdOrNullOf(record['remoteId'], `${what}.remoteId`),
    slots: slotsOf(record['slots'], `${what}.slots`, requestedCount),
    revision: integerOf(record['revision'], `${what}.revision`, 1, Number.MAX_SAFE_INTEGER),
  }
}

/** 图库作品摘要读取。 */
function assetInfoOf(record: Record<string, unknown>, what: FieldPath): CreativeAssetInfo {
  if (record['kind'] !== 'image') invalid(`${what}.kind`)
  return {
    assetId: assetIdOf(record['assetId'], `${what}.assetId`),
    runId: runIdOf(record['runId'], `${what}.runId`),
    index: integerOf(record['index'], `${what}.index`, 1, 4),
    kind: 'image',
    createdAt: isoTimestampOf(record['createdAt'], `${what}.createdAt`),
    mime: enumOf<CreativeImageMime>(record['mime'], IMAGE_MIMES, `${what}.mime`),
    width: positiveIntOf(record['width'], `${what}.width`),
    height: positiveIntOf(record['height'], `${what}.height`),
    bytes: positiveIntOf(record['bytes'], `${what}.bytes`),
    favorite: booleanOf(record['favorite'], `${what}.favorite`),
  }
}

/**
 * 图库作品数组读取：同一 `(runId,index)` 重复出现是协议错误（一张作品一条，
 * 不静默去重）。
 */
function galleryItemsOf(value: unknown, what: FieldPath): readonly CreativeGalleryItem[] {
  const entries = arrayOf(value, what)
  const seen = new Set<string>()
  return entries.map((entry, position) => {
    const path = `${what}[${String(position)}]`
    const record = recordOf(entry, path)
    const item = assetInfoOf(record, path)
    const key = `${item.runId}:${String(item.index)}`
    if (seen.has(key)) invalid(`${what} slot keys`)
    seen.add(key)
    return {
      ...item,
      title: nonEmptyStringOf(record['title'], `${path}.title`),
      modelLabel: nonEmptyStringOf(record['modelLabel'], `${path}.modelLabel`),
    }
  })
}

// ---------------------------------------------------------------------------
// 响应读取函数（api.ts 逐 action 消费；包装键缺失显式报错）。
// ---------------------------------------------------------------------------

/**
 * Read the `bootstrap` response payload.
 * @param payload - the validated Host response envelope body.
 * @returns the bootstrap projection.
 */
export function readBootstrapResponse(payload: Record<string, unknown>): CreativeBootstrap {
  const models = arrayOf(payload['models'], 'bootstrap.models').map((entry, position) =>
    modelOptionOf(entry, `bootstrap.models[${String(position)}]`))
  const recent = arrayOf(payload['recent'], 'bootstrap.recent').map((entry, position) =>
    runSummaryOf(entry, `bootstrap.recent[${String(position)}]`))
  return {
    models,
    defaults: bootstrapDefaultsOf(payload['defaults'], 'bootstrap.defaults'),
    limits: bootstrapLimitsOf(payload['limits'], 'bootstrap.limits'),
    recent,
    revision: integerOf(payload['revision'], 'bootstrap.revision', 0, Number.MAX_SAFE_INTEGER),
  }
}

/**
 * Read the `create` response payload.
 * @param payload - the validated Host response envelope body.
 * @returns the accepted (or replayed) run projection.
 */
export function readCreateResponse(payload: Record<string, unknown>): CreativeCreateOutcome {
  return {
    run: runOf(payload['run'], 'create.run'),
    replayed: booleanOf(payload['replayed'], 'create.replayed'),
  }
}

/**
 * Read the `recent` response payload.
 * @param payload - the validated Host response envelope body.
 * @returns one summary page and the next cursor.
 */
export function readRecentResponse(payload: Record<string, unknown>): CreativeRecentPage {
  return {
    runs: arrayOf(payload['runs'], 'recent.runs').map((entry, position) =>
      runSummaryOf(entry, `recent.runs[${String(position)}]`)),
    nextCursor: cursorOf(payload['nextCursor'], 'recent.nextCursor'),
  }
}

/**
 * Read the `run` / `resumeQuery` response payload.
 * @param payload - the validated Host response envelope body.
 * @returns the run projection.
 */
export function readRunResponse(payload: Record<string, unknown>): CreativeRun {
  return runOf(payload['run'], 'run.run')
}

/**
 * Read the `retrySave` response payload.
 * @param payload - the validated Host response envelope body.
 * @returns the retried slot projection.
 */
export function readSlotResponse(payload: Record<string, unknown>): CreativeRunSlot {
  return slotOf(payload['slot'], 'retrySave.slot')
}

/**
 * Read the `gallery` response payload.
 * @param payload - the validated Host response envelope body.
 * @returns one asset-summary page and the next cursor.
 */
export function readGalleryResponse(payload: Record<string, unknown>): CreativeGalleryPage {
  return {
    items: galleryItemsOf(payload['items'], 'gallery.items'),
    nextCursor: cursorOf(payload['nextCursor'], 'gallery.nextCursor'),
  }
}

/**
 * Read the `asset` response payload.
 * @param payload - the validated Host response envelope body.
 * @returns the asset detail (prompt and reusable settings included).
 */
export function readAssetResponse(payload: Record<string, unknown>): CreativeAssetDetail {
  const record = recordOf(payload['asset'], 'asset.asset')
  const item = assetInfoOf(record, 'asset.asset')
  return {
    ...item,
    prompt: nonEmptyStringOf(record['prompt'], 'asset.asset.prompt'),
    settings: settingsOf(record['settings'], 'asset.asset.settings'),
  }
}

/**
 * Read the `setFavorite` response payload.
 * @param payload - the validated Host response envelope body.
 * @returns the applied target value.
 */
export function readFavoriteResponse(payload: Record<string, unknown>): CreativeFavoriteResult {
  return {
    assetId: assetIdOf(payload['assetId'], 'setFavorite.assetId'),
    favorite: booleanOf(payload['favorite'], 'setFavorite.favorite'),
    revision: positiveIntOf(payload['revision'], 'setFavorite.revision'),
  }
}

/**
 * Read the `deleteAsset` response payload（删除完成后才返回）。
 * @param payload - the validated Host response envelope body.
 * @returns the deletion confirmation.
 */
export function readDeleteResponse(payload: Record<string, unknown>): CreativeDeleteResult {
  return {
    assetId: assetIdOf(payload['assetId'], 'deleteAsset.assetId'),
    deleted: literalOf(payload['deleted'], true, 'deleteAsset.deleted'),
    revision: positiveIntOf(payload['revision'], 'deleteAsset.revision'),
  }
}

/** `removeRun` 响应读取：runId 品牌格式 + `removed` 恒真。 */
export function readRemoveRunResponse(payload: Record<string, unknown>): CreativeRemoveRunResult {
  return {
    runId: runIdOf(payload['runId'], 'removeRun.runId'),
    removed: literalOf(payload['removed'], true, 'removeRun.removed'),
  }
}

/** `imageTaskLookup` 的响应：不可确认（`found:false`）或找回后的 run 投影。 */
export type CreativeLookupRunResult = { readonly found: false } | { readonly found: true; readonly run: CreativeRun }

/**
 * `imageTaskLookup` 响应读取：`found:false` 无附加字段；`found:true` 必须携带
 * 合法 run 投影（Host 已写远端 ID 并迁移 tracking）。
 * @param payload - the ok payload.
 * @returns the lookup result.
 */
export function readLookupRunResponse(payload: Record<string, unknown>): CreativeLookupRunResult {
  if (payload['found'] !== true) {
    if (payload['found'] !== false) throw new Error('imageTaskLookup.found must be a boolean')
    return { found: false }
  }
  return { found: true, run: runOf(payload['run'], 'imageTaskLookup.run') }
}
