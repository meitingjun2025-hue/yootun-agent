/**
 * 创作台同源传输定义（实施单 §2.7）：`POST /api/desktop/yootun/creative-workbench`
 * 的显式 action 白名单与逐 action 输入 schema、封闭参数窄化（判别联合的
 * {@linkcode ValidatedActionArgs}）、后续业务 handlers 的强类型注入接口、
 * {@linkcode CreativeRouteAccess} 最小授权缝与稳定错误码白名单。本模块是
 * 纯校验与类型面：不做同源与体积检查（kit 承担）、不读盘、不发请求、不持
 * 任何可变状态。ID 一律先过品牌格式校验再进入 handlers；`references` 只校
 * 验有序数组形状、内容原样透传（伪项由业务解析逐项拒绝）；除 `query` 去两
 * 端空格外任何值都不改写——提示词原文直接进意图摘要，路由层绝不 trim。
 * @module
 */
import { RATIOS, RESOLUTIONS, type CreativeRatio, type ImageBackground, type ImageOptimizeMode, type ImageOutputFormat, type ImageResolution } from './catalog.ts'
import { GALLERY_FILE_VARIANTS, type GalleryFileVariant, type GalleryReadLease } from './gallery.ts'
import { isAssetId, isIntentId, isRunId, type AssetId, type IntentId, type RunId } from './ids.ts'
import type { SlotCount } from './projection.ts'
import type { CreativeAccessTicket } from '../identity.ts'

// ---------------------------------------------------------------------------
// 路由路径与协议固定上限。
// ---------------------------------------------------------------------------

/** 同源 action 路由路径。 */
export const ROUTE_PATH = '/api/desktop/yootun/creative-workbench'
/** 同源二进制读取路由路径（原图、缩略图与下载的受控读取）。 */
export const FILE_ROUTE_PATH = '/api/desktop/yootun/creative-workbench/file'
/**
 * 文件路由请求体上限：体是固定小 JSON（`{assetId,variant}`），协议形状决定
 * 的固定值，不是业务可调参数。
 */
export const FILE_BODY_LIMIT_BYTES = 4 * 1024

// ---------------------------------------------------------------------------
// 稳定错误码白名单（插件前缀 CREATIVE_；路由层结构性拒绝用 ROUTE_ 段）。
// ---------------------------------------------------------------------------

/** 路由层拒绝码前缀：命中前缀的错误按 HTTP 400 响应，其余白名单码 200。 */
export const ROUTE_CODE_PREFIX = 'CREATIVE_ROUTE_'

/**
 * 插件稳定错误码白名单（实施单 §2.7）：路由响应 `reason` 只允许出现本表码
 * 值。收录路由两码、授权、输入域（catalog/references）、存储域（store）与
 * 图库域（gallery/runs/files）的对外投影码，以及装配层付费动作前置检查的两
 * 码（部署未批准下载来源与批量受理默认关闭，均在登记与任何通道调用之前拒
 * 绝）；白名单外的原始异常一律收敛为 `CREATIVE_ROUTE_INVALID_REQUEST`，原始
 * 消息与内部细节不透传。
 */
export const STABLE_ERROR_CODES = Object.freeze([
  'CREATIVE_ROUTE_INVALID_REQUEST',
  'CREATIVE_ROUTE_PAYLOAD_TOO_LARGE',
  'CREATIVE_ACCESS_UNAVAILABLE',
  /** 部署未批准任何下载来源：产物无法按承诺保存本机，创建在付费调用前拒绝。 */
  'CREATIVE_CREATION_UNAVAILABLE',
  /** 部署批量受理关闭（默认）：多张意图在本地受理前拒绝，零登记零调用。 */
  'CREATIVE_BATCH_DISABLED',
  'CREATIVE_INPUT_INVALID',
  'CREATIVE_INPUT_TOO_LARGE',
  'CREATIVE_INPUT_UNDECODABLE',
  'CREATIVE_INPUT_ASSET_UNAVAILABLE',
  'CREATIVE_INPUT_SOURCE_FAILED',
  'CREATIVE_STORE_BUSY',
  'CREATIVE_STORE_INVALID',
  'CREATIVE_STORE_IO',
  'CREATIVE_STORE_INTENT_CONFLICT',
  'CREATIVE_STORE_RUN_NOT_FOUND',
  'CREATIVE_STORE_SLOT_NOT_FOUND',
  'CREATIVE_STORE_STATE_INVALID',
  'CREATIVE_ASSET_NOT_FOUND',
  'CREATIVE_DELETE_PENDING',
  'CREATIVE_ASSET_FILE_MISSING',
  'CREATIVE_DELETE_FAILED',
  'CREATIVE_GALLERY_INVALID',
  'CREATIVE_GALLERY_CLOSED',
  'CREATIVE_SUBMISSION_DISPOSED',
  'CREATIVE_FILE_DISPOSED',
] as const)

/** One whitelisted stable error code. */
export type StableErrorCode = (typeof STABLE_ERROR_CODES)[number]

/** `value` 是否是本插件白名单内的稳定错误码。 */
export function isStableCode(value: string): value is StableErrorCode {
  return (STABLE_ERROR_CODES as readonly string[]).includes(value)
}

/**
 * 路由校验拒绝：schema 形状、封闭枚举、ID 格式与必填缺失的统一错误。原始
 * 输入值不进 message（防回显）；kit 按稳定码白名单投影为响应 `reason`。
 */
export class CreativeRouteError extends Error {
  /** Fixed stable code; the route layer maps it to HTTP 400. */
  readonly code: 'CREATIVE_ROUTE_INVALID_REQUEST'

  /** @param message - static diagnostic text without caller-provided values. */
  constructor(message: string) {
    super(message)
    this.name = 'CreativeRouteError'
    this.code = 'CREATIVE_ROUTE_INVALID_REQUEST'
  }
}

/**
 * 稳定码投影：带白名单 `code` 的错误按该码投影，其余（含无码系统异常）收敛
 * 为 `CREATIVE_ROUTE_INVALID_REQUEST`；不透传 message、stack 或路径。
 * @param error - the thrown value.
 * @returns the projected stable code.
 */
export function safeCode(error: unknown): StableErrorCode {
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' && isStableCode(code) ? code : 'CREATIVE_ROUTE_INVALID_REQUEST'
}

// ---------------------------------------------------------------------------
// 传输面值域（枚举全集在此封闭；模型级组合约束由业务解析裁决）。
// ---------------------------------------------------------------------------

/** 传输面输出格式全集（模型级允许集合由 `resolveImageSpec` 按目录校验）。 */
const OUTPUT_FORMATS: readonly string[] = ['png', 'jpeg']
/** 传输面背景全集。 */
const BACKGROUNDS: readonly string[] = ['auto', 'opaque', 'transparent']
/** 传输面提示词优化模式全集。 */
const OPTIMIZE_MODES: readonly string[] = ['standard', 'fast']

/** 提示词的 UTF-16 code units 上界（4000 码点的安全上界；精确码点校验在业务层）。 */
const PROMPT_MAX_CODE_UNITS = 8000
/** 模型 ID 的长度上界（目录键的宽松传输上限）。 */
const MODEL_MAX_CODE_UNITS = 128
/** 图库筛选词的 code units 上界（200 码点上界；精确码点校验在图库）。 */
const QUERY_MAX_CODE_UNITS = 400
/** 游标字符串的长度上界（keyset 游标的 base64url 载荷上界）。 */
const CURSOR_MAX_CODE_UNITS = 1024
/** `recent`/`gallery` 分页的传输上限（与图库页大小配置同口径；实施单仅冻结 gallery）。 */
const PAGE_LIMIT_MAX = 60
/** 批内槽位序号上界（协议固定 1–4，不可配置）。 */
const SLOT_INDEX_MAX = 4

// ---------------------------------------------------------------------------
// 逐字段窄化（封闭形状；不改写业务值，产出精确类型）。
// ---------------------------------------------------------------------------

function invalid(message: string): never {
  throw new CreativeRouteError(message)
}

/** 非空字符串窄化：只查类型与 code units 上界，不 trim、不拒绝空串（业务语义在下游）。 */
function narrowString(key: string, raw: unknown, maxCodeUnits: number): string {
  if (typeof raw !== 'string') invalid(`field "${key}" must be a string`)
  if (raw.length > maxCodeUnits) invalid(`field "${key}" exceeds ${String(maxCodeUnits)} code units`)
  return raw
}

/** 严格布尔。 */
function narrowBoolean(key: string, raw: unknown): boolean {
  if (typeof raw !== 'boolean') invalid(`field "${key}" must be boolean`)
  return raw
}

/** 显式 `true`（删除确认；`false`、字符串 `"true"` 等一律拒绝）。 */
function narrowTrue(key: string, raw: unknown): true {
  if (raw !== true) invalid(`field "${key}" must be explicitly true`)
  return true
}

/** 严格整数：不接受数字字符串、布尔、null 与小数。 */
function narrowInteger(key: string, raw: unknown, min: number, max: number): number {
  if (typeof raw !== 'number' || !Number.isInteger(raw)) invalid(`field "${key}" must be an integer`)
  if (raw < min || raw > max) invalid(`field "${key}" out of range`)
  return raw
}

/** `integer | null`：null 合法（图库契约里的「用配置默认值」），其余同严格整数。 */
function narrowNullableInteger(key: string, raw: unknown, min: number, max: number): number | null {
  if (raw === null) return null
  return narrowInteger(key, raw, min, max)
}

/** 封闭枚举字符串；includes 后按传入字面量联合收窄。 */
function narrowEnumValue<T extends string>(key: string, raw: unknown, values: readonly string[]): T {
  if (typeof raw !== 'string' || !values.includes(raw)) invalid(`field "${key}" is not an allowed value`)
  return raw as T
}

/** `string | null`：null 合法（如游标显式从头）；其余同 {@linkcode narrowString}。 */
function narrowNullableString(key: string, raw: unknown, maxCodeUnits: number): string | null {
  if (raw === null) return null
  return narrowString(key, raw, maxCodeUnits)
}

/** 枚举或显式 null（自动比例）。 */
function narrowNullableEnum<T extends string>(key: string, raw: unknown, values: readonly string[]): T | null {
  if (raw === null) return null
  return narrowEnumValue<T>(key, raw, values)
}

/** 品牌 ID 窄化：格式校验失败按路由拒绝，产出带品牌的具体类型。 */
function narrowIntentId(key: string, raw: unknown): IntentId {
  if (typeof raw !== 'string' || !isIntentId(raw)) invalid(`field "${key}" fails the expected id format`)
  return raw
}

/** 品牌 RunId 窄化。 */
function narrowRunId(key: string, raw: unknown): RunId {
  if (typeof raw !== 'string' || !isRunId(raw)) invalid(`field "${key}" fails the expected id format`)
  return raw
}

/** 品牌 AssetId 窄化。 */
function narrowAssetId(key: string, raw: unknown): AssetId {
  if (typeof raw !== 'string' || !isAssetId(raw)) invalid(`field "${key}" fails the expected id format`)
  return raw
}

/** 有序数组形状窄化；项内容原样透传（业务解析逐项拒绝）。 */
function narrowUnknownArray(key: string, raw: unknown): readonly unknown[] {
  if (!Array.isArray(raw)) invalid(`field "${key}" must be an ordered array`)
  return raw
}

/** 可选字段：值缺席时键不出现在产物上（与显式 null 语义分开）。 */
function narrowOptional<T>(raw: unknown, narrow: (value: unknown) => T): T | undefined {
  return raw === undefined ? undefined : narrow(raw)
}

// ---------------------------------------------------------------------------
// 逐 action 输入 schema（封闭字段面；kits 之外不动）。
// ---------------------------------------------------------------------------

/** One action's closed input schema. */
export interface ActionSchema {
  /** 缺席即拒绝的字段（值仍须通过对应字段的形状校验）。 */
  readonly required?: readonly string[]
  readonly fields: Readonly<Record<string, unknown>>
}

const CREATE_FIELDS = {
  intentId: 'intentId',
  prompt: 'prompt',
  model: 'model',
  ratio: 'ratio',
  resolution: 'resolution',
  count: 'count',
  format: 'format',
  background: 'background',
  optimize: 'optimize',
  references: 'references',
} as const

/** 显式 action 白名单：键集合即分发面，白名单外 action 由 kit 报 unknown_action。 */
export const ACTION_SCHEMAS: Readonly<Record<string, ActionSchema>> = Object.freeze({
  bootstrap: { fields: {} },
  create: {
    required: ['intentId', 'prompt', 'model', 'ratio', 'resolution', 'count', 'references'],
    fields: CREATE_FIELDS,
  },
  recent: { fields: { cursor: 'cursor', limit: 'limit' } },
  run: { required: ['runId'], fields: { runId: 'runId' } },
  resumeQuery: { required: ['runId'], fields: { runId: 'runId' } },
  retrySave: { required: ['runId', 'index'], fields: { runId: 'runId', index: 'index' } },
  gallery: { fields: { query: 'query', favoriteOnly: 'favoriteOnly', cursor: 'cursor', limit: 'limit' } },
  asset: { required: ['assetId'], fields: { assetId: 'assetId' } },
  setFavorite: { required: ['assetId', 'favorite'], fields: { assetId: 'assetId', favorite: 'favorite' } },
  deleteAsset: { required: ['assetId', 'confirm'], fields: { assetId: 'assetId', confirm: 'confirm' } },
  removeRun: { required: ['runId', 'confirm'], fields: { runId: 'runId', confirm: 'confirm' } },
  imageTaskLookup: { required: ['runId'], fields: { runId: 'runId' } },
})

// ---------------------------------------------------------------------------
// 窄化后的 action 参数（判别联合；handlers 按判别键收窄，无断言）。
// ---------------------------------------------------------------------------

/** `bootstrap` 的空参。 */
export interface BootstrapActionArgs {
  readonly [key: string]: unknown
  readonly action: 'bootstrap'
}

/** `create` 的封闭参数：业务校验（码点、模型目录、规格组合、参考内容）在 handlers。 */
export interface CreateActionArgs {
  readonly [key: string]: unknown
  readonly action: 'create'
  readonly intentId: IntentId
  readonly prompt: string
  readonly model: string
  /** `null` = 自动比例。 */
  readonly ratio: CreativeRatio | null
  readonly resolution: ImageResolution
  readonly count: SlotCount
  readonly format?: ImageOutputFormat
  readonly background?: ImageBackground
  readonly optimize?: ImageOptimizeMode
  /** 有序参考输入；项内容未在此收窄，由业务解析逐项拒绝。 */
  readonly references: readonly unknown[]
}

/** `recent` 的分页参数；`cursor: null` 从头开始，`limit: null` 交给图库配置默认值。 */
export interface RecentActionArgs {
  readonly [key: string]: unknown
  readonly action: 'recent'
  readonly cursor?: string | null
  readonly limit?: number | null
}

/** `run` 的单参数。 */
export interface RunActionArgs {
  readonly [key: string]: unknown
  readonly action: 'run'
  readonly runId: RunId
}

/** `resumeQuery` 的单参数：仅恢复有远端 ID 的只读跟踪。 */
export interface ResumeQueryActionArgs {
  readonly [key: string]: unknown
  readonly action: 'resumeQuery'
  readonly runId: RunId
}

/** `retrySave` 的参数：只对成功且保存失败的槽。 */
export interface RetrySaveActionArgs {
  readonly [key: string]: unknown
  readonly action: 'retrySave'
  readonly runId: RunId
  readonly index: number
}

/** `gallery` 的筛选与分页参数；`query` 已去两端空格、空串省略；`limit: null` 交给图库配置默认值。 */
export interface GalleryActionArgs {
  readonly [key: string]: unknown
  readonly action: 'gallery'
  readonly query?: string
  readonly favoriteOnly?: boolean
  readonly cursor?: string | null
  readonly limit?: number | null
}

/** `asset` 的单参数。 */
export interface AssetActionArgs {
  readonly [key: string]: unknown
  readonly action: 'asset'
  readonly assetId: AssetId
}

/** `setFavorite` 的参数：设置目标值（非翻转）。 */
export interface SetFavoriteActionArgs {
  readonly [key: string]: unknown
  readonly action: 'setFavorite'
  readonly assetId: AssetId
  readonly favorite: boolean
}

/** `deleteAsset` 的参数：`confirm` 已在传输层确证为显式 `true`。 */
export interface DeleteAssetActionArgs {
  readonly [key: string]: unknown
  readonly action: 'deleteAsset'
  readonly assetId: AssetId
  readonly confirm: true
}

/**
 * `removeRun` 的参数：本机移除一条不可核查的终态空 run（仅本机；不取消、不
 * 重发远端）。`confirm` 已在传输层确证为显式 `true`。
 */
export interface RemoveRunActionArgs {
  readonly [key: string]: unknown
  readonly action: 'removeRun'
  readonly runId: RunId
  readonly confirm: true
}

/** `imageTaskLookup` 的参数：按原意图键对一条 unknown run 只读核实。 */
export interface ImageTaskLookupActionArgs {
  readonly [key: string]: unknown
  readonly action: 'imageTaskLookup'
  readonly runId: RunId
}

/** 全部 action 窄化参数的判别联合。 */
export type ValidatedActionArgs =
  | BootstrapActionArgs
  | ImageTaskLookupActionArgs
  | CreateActionArgs
  | RecentActionArgs
  | RunActionArgs
  | ResumeQueryActionArgs
  | RetrySaveActionArgs
  | GalleryActionArgs
  | AssetActionArgs
  | SetFavoriteActionArgs
  | DeleteAssetActionArgs
  | RemoveRunActionArgs

/** `query` 的搜索语义规范化：去两端空格，空串省略（空串取消搜索）。 */
function narrowQueryText(raw: unknown): string | undefined {
  if (raw === undefined) return undefined
  const trimmed = narrowString('query', raw, QUERY_MAX_CODE_UNITS).trim()
  return trimmed === '' ? undefined : trimmed
}

/** 必填在场判定：`undefined`（含键缺席）即拒绝；`null` 的合法性由字段形状裁决。 */
function requirePresent(body: Record<string, unknown>, key: string): void {
  if (body[key] === undefined) invalid(`missing required field "${key}"`)
}

/**
 * 按 schema 封闭校验并窄化一个 action 的输入：未知字段（含原型链键名）与
 * 白名单外 action 一律拒绝；产出判别联合的冻结对象供 handlers 按判别键
 * 直接收窄。除 `query` 去两端空格外不改写任何值。
 * @param action - the requested action name.
 * @param body - the parsed request body（`action` 键之外的顶层字段）。
 * @returns the narrowed discriminated args.
 */
export function validateActionArgs(action: string, body: Record<string, unknown>): ValidatedActionArgs {
  const schema = ACTION_SCHEMAS[action]
  if (schema === undefined) invalid(`unknown action`)
  for (const key of Object.keys(body)) {
    if (key === 'action') continue
    // Object.hasOwn 而非 `in`：原型链上的键名（toString / __proto__ 等）不得命中白名单。
    if (!Object.hasOwn(schema.fields, key)) invalid(`unknown field for this action`)
  }
  for (const key of schema.required ?? []) requirePresent(body, key)

  switch (action) {
    case 'bootstrap':
      return Object.freeze({ action: 'bootstrap' })
    case 'create': {
      const format = narrowOptional(body['format'], (value) => narrowEnumValue<ImageOutputFormat>('format', value, OUTPUT_FORMATS))
      const background = narrowOptional(body['background'], (value) => narrowEnumValue<ImageBackground>('background', value, BACKGROUNDS))
      const optimize = narrowOptional(body['optimize'], (value) => narrowEnumValue<ImageOptimizeMode>('optimize', value, OPTIMIZE_MODES))
      return Object.freeze({
        action: 'create',
        intentId: narrowIntentId('intentId', body['intentId']),
        prompt: narrowString('prompt', body['prompt'], PROMPT_MAX_CODE_UNITS),
        model: narrowString('model', body['model'], MODEL_MAX_CODE_UNITS),
        ratio: narrowNullableEnum<CreativeRatio>('ratio', body['ratio'], RATIOS),
        resolution: narrowEnumValue<ImageResolution>('resolution', body['resolution'], RESOLUTIONS),
        count: narrowInteger('count', body['count'], 1, 4) as SlotCount,
        // 省略的可选键不得出现在产物上（exactOptionalPropertyTypes 语义）。
        ...(format === undefined ? {} : { format }),
        ...(background === undefined ? {} : { background }),
        ...(optimize === undefined ? {} : { optimize }),
        references: narrowUnknownArray('references', body['references']),
      })
    }
    case 'recent': {
      const cursor = narrowOptional(body['cursor'], (value) => narrowNullableString('cursor', value, CURSOR_MAX_CODE_UNITS))
      const limit = narrowOptional(body['limit'], (value) => narrowNullableInteger('limit', value, 1, PAGE_LIMIT_MAX))
      return Object.freeze({
        action: 'recent',
        ...(cursor === undefined ? {} : { cursor }),
        ...(limit === undefined ? {} : { limit }),
      })
    }
    case 'run':
      return Object.freeze({ action: 'run', runId: narrowRunId('runId', body['runId']) })
    case 'resumeQuery':
      return Object.freeze({ action: 'resumeQuery', runId: narrowRunId('runId', body['runId']) })
    case 'retrySave':
      return Object.freeze({
        action: 'retrySave',
        runId: narrowRunId('runId', body['runId']),
        index: narrowInteger('index', body['index'], 1, SLOT_INDEX_MAX),
      })
    case 'gallery': {
      const query = narrowQueryText(body['query'])
      const favoriteOnly = narrowOptional(body['favoriteOnly'], (value) => narrowBoolean('favoriteOnly', value))
      const cursor = narrowOptional(body['cursor'], (value) => narrowNullableString('cursor', value, CURSOR_MAX_CODE_UNITS))
      const limit = narrowOptional(body['limit'], (value) => narrowNullableInteger('limit', value, 1, PAGE_LIMIT_MAX))
      return Object.freeze({
        action: 'gallery',
        ...(query === undefined ? {} : { query }),
        ...(favoriteOnly === undefined ? {} : { favoriteOnly }),
        ...(cursor === undefined ? {} : { cursor }),
        ...(limit === undefined ? {} : { limit }),
      })
    }
    case 'asset':
      return Object.freeze({ action: 'asset', assetId: narrowAssetId('assetId', body['assetId']) })
    case 'setFavorite':
      return Object.freeze({
        action: 'setFavorite',
        assetId: narrowAssetId('assetId', body['assetId']),
        favorite: narrowBoolean('favorite', body['favorite']),
      })
    case 'deleteAsset':
      return Object.freeze({
        action: 'deleteAsset',
        assetId: narrowAssetId('assetId', body['assetId']),
        confirm: narrowTrue('confirm', body['confirm']),
      })
    case 'removeRun':
      return Object.freeze({
        action: 'removeRun',
        runId: narrowRunId('runId', body['runId']),
        confirm: narrowTrue('confirm', body['confirm']),
      })
    case 'imageTaskLookup':
      return Object.freeze({
        action: 'imageTaskLookup',
        runId: narrowRunId('runId', body['runId']),
      })
    default:
      return invalid(`unknown action`)
  }
}

// ---------------------------------------------------------------------------
// 注入接口：业务 handlers、授权缝与文件读取源（装配的最小类型化面）。
// ---------------------------------------------------------------------------

/**
 * 一个 action 成功响应的基础词：业务数据以附加键携带（`run`、`items` 等），
 * 远端阶段语义放在业务载荷内部，不用顶层 `status` 传远端状态。
 */
export type CreativeRouteSuccess = 'ok'

/** One action handler's JSON payload（kit HandlerPayload 的本插件实例化）. */
export type CreativeHandlerPayload =
  | { readonly status: CreativeRouteSuccess } & Record<string, unknown>
  | { readonly status: 'error'; readonly reason: StableErrorCode; readonly detail?: string } & Record<string, unknown>

/**
 * 后续业务 handlers 的强类型注入接口（实施单 §2.7 的 10 action）：参数全部
 * 是已过封闭校验的品牌 ID 与字面量联合；错误可抛（route 层按白名单投影）或
 * 返回 error payload（可携带结构化附加字段如逐项失败）。handlers 内部的敏
 * 感动作自行领票与复核；route 层在此基础上再做一次代次绑定。
 */
export interface CreativeRouteHandlers {
  /** 可显示模型、默认值、预算与本人近期摘要；不下发凭证或私有根目录。 */
  bootstrap(): Promise<CreativeHandlerPayload>
  /** 一次意图受理：Host 先持久登记随机意图，再调用一次 MCP；同意图返回既有记录。 */
  create(args: CreateActionArgs): Promise<CreativeHandlerPayload>
  /** 本人近期批次摘要（本机投影；浏览器刷新不新建远端轮询）。 */
  recent(args: RecentActionArgs): Promise<CreativeHandlerPayload>
  /** 按 runId 读取本机 run 投影。 */
  run(args: RunActionArgs): Promise<CreativeHandlerPayload>
  /** 恢复有远端 ID 的只读跟踪（单飞；不补发 create）。 */
  resumeQuery(args: ResumeQueryActionArgs): Promise<CreativeHandlerPayload>
  /** 只对本人成功、未删除且保存失败的槽取回同一产物。 */
  retrySave(args: RetrySaveActionArgs): Promise<CreativeHandlerPayload>
  /** 图库列表分页（keyset 游标；仅作品摘要）。 */
  gallery(args: GalleryActionArgs): Promise<CreativeHandlerPayload>
  /** 作品详情（含提示词与可复用参数；不含参考原件、签名 URL、密钥或磁盘路径）。 */
  asset(args: AssetActionArgs): Promise<CreativeHandlerPayload>
  /** 设置收藏目标值（同项串行；旧响应不得覆盖新值）。 */
  setFavorite(args: SetFavoriteActionArgs): Promise<CreativeHandlerPayload>
  /** 删除作品（删除完成后才返回；重复请求按已删收敛）。 */
  deleteAsset(args: DeleteAssetActionArgs): Promise<CreativeHandlerPayload>
  /**
   * 本机移除一条不可核查的终态空 run（`rejected`/`submissionUnknown`、无远端
   * ID、无作品）：只删本机索引记录，不取消、不重发远端；已不存在的 runId 幂
   * 等收敛为成功。不满足移除条件抛 `CREATIVE_STORE_STATE_INVALID`。
   */
  removeRun(args: RemoveRunActionArgs): Promise<CreativeHandlerPayload>
  /**
   * 按原意图键对一条 unknown run 只读核实既有受理（tools 的
   * `workbench_image_task_lookup`）：命中且匹配当前 run（通道 / kind / 张数）
   * 时受控找回（写远端 ID 并恢复跟踪），否则保持 unknown 可再查。只读工具
   * 调用之外唯一可能的写是确认命中后的 `recoverUnknownRun`；绝不重发或补投。
   */
  imageTaskLookup(args: ImageTaskLookupActionArgs): Promise<CreativeHandlerPayload>
}

/**
 * 授权缝的最小接口（实施单 §3.4.7）：route 层在每个敏感动作开工前领票、
 * 完成后按票据复核代次——等待期间换人（代次递增）的旧操作结果一律不交付。
 * 生产注入为 `CreativeAccessService`（结构兼容），测试注入假实现。
 */
export interface CreativeRouteAccess {
  /**
   * 即时严格复核：落 authorized 返回票据；明确无权、不可判定、失效与卸载
   * 一律 `null`（暂停访问）。实现不得读陈旧缓存，也不得返回跨代票据。
   */
  verify(): Promise<CreativeAccessTicket | null>
}

/**
 * 文件路由的受控读取源（实施单 §2.7 二进制读取）：装配绑定到当前员工的图
 * 库实例；route 层只消费租约接口，不构造路径、不知道员工根。
 */
export interface CreativeFileSource {
  /**
   * 打开一个受控读取租约：归属校验与删除标记检查在租约内完成；未知作品不
   * 泄露存在性。句柄由调用方经 {@linkcode GalleryReadLease.close} 释放。
   */
  openRead(assetId: AssetId, variant: GalleryFileVariant): Promise<GalleryReadLease>
}

/** `variant` 传输值域（与图库变体常量同一事实来源）。 */
export const FILE_VARIANTS: readonly string[] = GALLERY_FILE_VARIANTS
