/**
 * 只读模型目录与图片规格解析（实施单 §1.4/§3.5；1218 实施单）：`ark` 的两份
 * Seedream 图片档案与 `openai` 的 GPT Image 档案是本机唯一事实来源（对齐 Tools
 * `services/media_generation/profiles.py` 与 `OpenAIImageCreateRequest`）。
 * `resolveImageSpec` 是默认值解析的唯一入口——外部值先收窄再构造冻结 spec，
 * 执行层不补默认值；拟用像素表与档案边界在派生固定尺寸时复验（GPT 档案另验
 * Tools 的 16 像素步长）。请求组装按 Tools 各通道分支的 Pydantic 字段声明序
 * 产出 snake_case JSON：ark 分支 `watermark:false` 显式在场；openai 分支不携带
 * Ark 专有键，自动比例省略 `size`、参考图恒为有序数组。意图摘要只吃规范化设
 * 置与有序内容摘要，绝不含 Base64、URL 或路径。字节预算按注入上限做实际
 * UTF-8 计量，超限唯一出路是整体拒绝，绝不拆单。
 * @module
 */
import { createHash } from 'node:crypto'
import type { RunSettings } from './model.ts'

// ---------------------------------------------------------------------------
// 稳定错误投影（本目录与 references 共用的输入域错误）。
// ---------------------------------------------------------------------------

/** Stable machine codes the input face projects; the route layer localizes from these. */
export type CreativeInputErrorCode =
  /** 值不在封闭集合、封闭组合违规、张数/码点越界或内容重复。 */
  | 'CREATIVE_INPUT_INVALID'
  /** 序列化字节、单张字节或解码像素超出注入预算。 */
  | 'CREATIVE_INPUT_TOO_LARGE'
  /** 字节不是声称或支持的位图：签名、多帧、MIME 不符、损坏或解码失败。 */
  | 'CREATIVE_INPUT_UNDECODABLE'
  /** 图库引用在本机不可用；不泄露存在性。 */
  | 'CREATIVE_INPUT_ASSET_UNAVAILABLE'
  /** 图库原图访问器暂时失败（IO/锁），可重试。 */
  | 'CREATIVE_INPUT_SOURCE_FAILED'

/** One per-reference failure: user order plus a stable English slug, no raw values. */
export interface CreativeInputFailure {
  /** 用户顺序，0 基。 */
  readonly index: number
  /** 稳定英文短码（如 `duplicate`、`too_many_pixels`），不含原始输入。 */
  readonly reason: string
}

/** Structured, non-sensitive fields a caller can act on without parsing the message. */
export interface CreativeInputErrorDetails {
  /** 逐项失败列表；整组拒绝时每项都有原因。 */
  readonly failures?: readonly CreativeInputFailure[]
  /** 触发 `CREATIVE_INPUT_TOO_LARGE` 的上限值（字节或像素）。 */
  readonly limit?: number
}

/**
 * One projected input failure: a stable code plus structured details.
 * `name` 固定为类名；message 是静态英文短句，绝不回显调用方原值
 * （模型 ID、Base64、提示词、路径一律不进 message 与 details）。
 */
export class CreativeInputError extends Error {
  /** Stable machine code; callers localize and branch from this, never from the message. */
  readonly code: CreativeInputErrorCode
  /** Structured, non-sensitive fields for callers and diagnostics. */
  readonly details: CreativeInputErrorDetails

  /**
   * @param code - stable projection code.
   * @param message - static diagnostic text without caller-provided values.
   * @param details - structured fields when applicable.
   */
  constructor(code: CreativeInputErrorCode, message: string, details: CreativeInputErrorDetails = {}) {
    super(message)
    this.name = 'CreativeInputError'
    this.code = code
    this.details = details
  }
}

/** 输入域的逐项失败聚合：messages 静态，细节全在 details.failures。 */
function invalidInput(message: string, details: CreativeInputErrorDetails = {}): CreativeInputError {
  return new CreativeInputError('CREATIVE_INPUT_INVALID', message, details)
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const entry of Object.values(value)) deepFreeze(entry)
    Object.freeze(value)
  }
  return value
}

// ---------------------------------------------------------------------------
// 只读模型目录（对齐 Tools profiles.py；默认背景取实施单 §1.4 基线）。
// ---------------------------------------------------------------------------

/** 本机支持的生成通道（Tools 侧两分支都要求显式或缺省 `channel` 键）。 */
export const ARK_CHANNEL = 'ark'
export const OPENAI_CHANNEL = 'openai'
export type CreativeChannel = typeof ARK_CHANNEL | typeof OPENAI_CHANNEL

/** 默认模型（Seedream 5.5）。 */
export const DEFAULT_MODEL_ID = 'doubao-seedream-5-5-261028'

/** 工作台可显示的输出分辨率档位（两档案共同范围）。 */
export const RESOLUTIONS = ['1K', '1.5K', '2K'] as const
export type ImageResolution = (typeof RESOLUTIONS)[number]

/** 输出格式与背景的封闭值域（与 Tools 的 ArkImageCreateRequest 一致）。 */
export type ImageOutputFormat = 'png' | 'jpeg'
export type ImageBackground = 'auto' | 'opaque' | 'transparent'
export type ImageOptimizeMode = 'standard' | 'fast'

/** 一份图片模型档案：边界值逐项登记，白名单外模型不得进入解析。 */
export interface ImageModelCatalogEntry {
  readonly modelId: string
  /** 客户端显示名（仅展示，不是协议值）。 */
  readonly displayName: string
  /** 通道分支（Tools 请求与查询投影的判别键）。 */
  readonly channel: CreativeChannel
  readonly sizeTiers: readonly ImageResolution[]
  /** 档案允许的总像素面积范围。 */
  readonly pixelMin: number
  readonly pixelMax: number
  /** 档案允许的宽高比范围。 */
  readonly ratioMin: number
  readonly ratioMax: number
  readonly outputFormats: readonly ImageOutputFormat[]
  readonly defaultOutputFormat: ImageOutputFormat
  readonly backgrounds: readonly ImageBackground[]
  readonly defaultBackground: ImageBackground
  /** 透明背景要求的参考图张数；`null` 表示无额外约束。 */
  readonly transparentBackgroundReferenceImages: number | null
  readonly optimizeModes: readonly ImageOptimizeMode[]
  readonly defaultOptimizeMode: ImageOptimizeMode
  /** 模型级参考图上限（两通道协议上限均为 10）。 */
  readonly maxReferences: 10
  /** 模型级单次受理张数上限（GPT 仅单张；Ark 档案受部署批量开关约束到 4）。 */
  readonly maxCount: 1 | 4
}

const SEEDREAM_5_5: ImageModelCatalogEntry = {
  modelId: 'doubao-seedream-5-5-261028',
  displayName: 'Seedream 5.5',
  channel: ARK_CHANNEL,
  sizeTiers: ['1K', '1.5K', '2K'],
  pixelMin: 921_600,
  pixelMax: 8_294_400,
  ratioMin: 1 / 16,
  ratioMax: 16,
  outputFormats: ['png', 'jpeg'],
  defaultOutputFormat: 'png',
  backgrounds: ['auto', 'transparent', 'opaque'],
  defaultBackground: 'auto',
  transparentBackgroundReferenceImages: null,
  optimizeModes: ['standard'],
  defaultOptimizeMode: 'standard',
  maxReferences: 10,
  maxCount: 4,
}

const SEEDREAM_5_0_PRO: ImageModelCatalogEntry = {
  modelId: 'doubao-seedream-5-0-pro-260628',
  displayName: 'Seedream 5.0 Pro',
  channel: ARK_CHANNEL,
  sizeTiers: ['1K', '1.5K', '2K'],
  pixelMin: 921_600,
  pixelMax: 4_624_220,
  ratioMin: 1 / 16,
  ratioMax: 16,
  outputFormats: ['png', 'jpeg'],
  defaultOutputFormat: 'jpeg',
  backgrounds: ['opaque', 'transparent'],
  defaultBackground: 'opaque',
  transparentBackgroundReferenceImages: 1,
  optimizeModes: ['standard', 'fast'],
  defaultOptimizeMode: 'standard',
  maxReferences: 10,
  maxCount: 4,
}

/**
 * GPT Image 2.5 Sunburst（Tools `channel=openai` 分支）：仅单张输出、参考图
 * 上限 10（2026-12-21 与 Tools 同步由 2 放宽至 5，2026-12-27 再同步放宽至
 * 10；契约 1.0：单张也用有序数组）。
 * `optimize_prompt_options` 与 `watermark` 是 Ark 专有键，openai 分支
 * 不携带，故优化模式只有单一封闭值（表单按单选项隐藏选择器）。`quality`/
 * `output_compression`/`moderation`/`mask` 本期不暴露（省略走 Tools 默认）。
 */
const GPT_IMAGE_SUNBURST: ImageModelCatalogEntry = {
  modelId: 'gpt-image-2.5-sunburst',
  displayName: 'GPT Image 2.5 Sunburst',
  channel: OPENAI_CHANNEL,
  sizeTiers: ['1K', '1.5K', '2K'],
  pixelMin: 655_360,
  pixelMax: 8_388_608,
  ratioMin: 1 / 3,
  ratioMax: 3,
  outputFormats: ['png', 'jpeg'],
  defaultOutputFormat: 'png',
  backgrounds: ['auto', 'transparent', 'opaque'],
  defaultBackground: 'auto',
  transparentBackgroundReferenceImages: null,
  optimizeModes: ['standard'],
  defaultOptimizeMode: 'standard',
  maxReferences: 10,
  maxCount: 1,
}

/** 本机可用模型目录（只读；无凭证、无通道端点字段）。 */
export const CREATIVE_IMAGE_MODELS: readonly ImageModelCatalogEntry[] = [SEEDREAM_5_5, SEEDREAM_5_0_PRO, GPT_IMAGE_SUNBURST]

/** 按模型 ID 查档案；保留通道与未知模型都返回 `undefined`。 */
export function findModelEntry(modelId: string): ImageModelCatalogEntry | undefined {
  return CREATIVE_IMAGE_MODELS.find((entry) => entry.modelId === modelId)
}

// ---------------------------------------------------------------------------
// 拟用像素表（实施单 §1.4 基线，两档案共同范围）。
// ---------------------------------------------------------------------------

/** 本机支持的固定比例（小写 `宽:高`）。 */
export const RATIOS = ['1:1', '3:2', '2:3', '4:3', '3:4', '16:9', '9:16'] as const
export type CreativeRatio = (typeof RATIOS)[number]

/** 一个比例在某一档位下的像素（宽×高）。 */
export interface RatioPixels {
  readonly width: number
  readonly height: number
}

function pixels(width: number, height: number): RatioPixels {
  return { width, height }
}

/** 拟用像素表：按目标总像素靠近档位；不是通道保证返回的精确尺寸。 */
export const RATIO_PIXELS: { readonly [R in CreativeRatio]: { readonly [T in ImageResolution]: RatioPixels } } = {
  '1:1': { '1K': pixels(1024, 1024), '1.5K': pixels(1536, 1536), '2K': pixels(2048, 2048) },
  '3:2': { '1K': pixels(1248, 832), '1.5K': pixels(1872, 1248), '2K': pixels(2496, 1664) },
  '2:3': { '1K': pixels(832, 1248), '1.5K': pixels(1248, 1872), '2K': pixels(1664, 2496) },
  '4:3': { '1K': pixels(1152, 864), '1.5K': pixels(1792, 1344), '2K': pixels(2368, 1776) },
  '3:4': { '1K': pixels(864, 1152), '1.5K': pixels(1344, 1792), '2K': pixels(1776, 2368) },
  '16:9': { '1K': pixels(1344, 756), '1.5K': pixels(2048, 1152), '2K': pixels(2688, 1512) },
  '9:16': { '1K': pixels(756, 1344), '1.5K': pixels(1152, 2048), '2K': pixels(1512, 2688) },
}

/**
 * GPT 档案的固定比例像素表：全部条目两档边长都是 16 的倍数（Tools openai 分支
 * 的尺寸校验拒绝非 16 步长），面积落在 655360–8388608 且最长边 ≤ 3× 最短边；
 * 9:16 的 1.5K 即用户已真机验证的 `1152x2048`。
 */
export const OPENAI_RATIO_PIXELS: { readonly [R in CreativeRatio]: { readonly [T in ImageResolution]: RatioPixels } } = {
  '1:1': { '1K': pixels(1024, 1024), '1.5K': pixels(1536, 1536), '2K': pixels(2048, 2048) },
  '3:2': { '1K': pixels(1248, 832), '1.5K': pixels(1872, 1248), '2K': pixels(2496, 1664) },
  '2:3': { '1K': pixels(832, 1248), '1.5K': pixels(1248, 1872), '2K': pixels(1664, 2496) },
  '4:3': { '1K': pixels(1152, 864), '1.5K': pixels(1792, 1344), '2K': pixels(2368, 1776) },
  '3:4': { '1K': pixels(864, 1152), '1.5K': pixels(1344, 1792), '2K': pixels(1776, 2368) },
  '16:9': { '1K': pixels(1280, 720), '1.5K': pixels(2048, 1152), '2K': pixels(2560, 1440) },
  '9:16': { '1K': pixels(720, 1280), '1.5K': pixels(1152, 2048), '2K': pixels(1440, 2560) },
}

// ---------------------------------------------------------------------------
// 提示词与张数收窄。
// ---------------------------------------------------------------------------

/** 受理层提示词码点上限（Tools 按 Unicode 码点计 1–4000）。 */
export const PROMPT_MAX_CODEPOINTS = 4000

/**
 * 规范化提示词：首尾去空白后按 Unicode 码点计数 1–4000；不截断、不改内部换行。
 * @param raw - the caller-provided prompt (untyped until narrowed here).
 * @returns the trimmed prompt.
 * @throws `CreativeInputError`（`CREATIVE_INPUT_INVALID`）当值不是字符串、为空或超码点上限。
 */
export function normalizePrompt(raw: unknown): string {
  if (typeof raw !== 'string') throw invalidInput('prompt must be a string')
  const trimmed = raw.trim()
  const codePoints = [...trimmed].length
  if (codePoints < 1 || codePoints > PROMPT_MAX_CODEPOINTS) {
    throw invalidInput(`prompt must be 1-${PROMPT_MAX_CODEPOINTS} code points after trimming`)
  }
  return trimmed
}

/**
 * 收窄批量张数：严格整数 1–4；不接受 `null`、布尔、数字字符串、小数、越界值。
 * @param raw - the caller-provided count (untyped until narrowed here).
 * @returns the accepted count.
 * @throws `CreativeInputError`（`CREATIVE_INPUT_INVALID`）当值不在封闭集合。
 */
export function parseImageCount(raw: unknown): 1 | 2 | 3 | 4 {
  if (raw !== 1 && raw !== 2 && raw !== 3 && raw !== 4) {
    throw invalidInput('count must be an integer in [1, 4]')
  }
  return raw
}

// ---------------------------------------------------------------------------
// 规格解析（唯一默认值入口）。
// ---------------------------------------------------------------------------

/** create action 的规格输入（route 层原样透传，先收窄再成 spec）。 */
export interface ImageSpecInput {
  readonly model: unknown
  /** `null` 表示自动（`request.size` 直接用档位），固定比例为小写 `宽:高`。 */
  readonly ratio: unknown
  readonly resolution: unknown
  /** 省略时取模型默认（唯一补默认值的位置）。 */
  readonly format?: unknown
  /** 省略时取模型默认。 */
  readonly background?: unknown
  /** 省略时取模型默认。 */
  readonly optimize?: unknown
}

/** 解析后的不可变规格：`settings` 供持久层，`size` 与像素供请求与展示。 */
export interface ResolvedImageSpec {
  readonly modelId: string
  /** 请求时的有效参数快照（不含原始参考）。 */
  readonly settings: RunSettings
  /**
   * 通道 `size` 字段值：ark 自动为档位字面量、openai 自动时本字段不进入请求
   * （按 {@linkcode buildImageRequest} 的通道分支省略），固定比例统一为小写
   * `x` 连接的像素串。
   */
  readonly size: string
  /** 固定比例的像素；自动为 `null`。 */
  readonly pixelWidth: number | null
  readonly pixelHeight: number | null
  /** 透明背景要求的参考图张数；`null` 表示无约束。 */
  readonly transparentBackgroundReferenceImages: number | null
  /** 模型级参考图上限（GPT 10、Ark 10；create 的前置裁决值）。 */
  readonly maxReferences: number
  /** 模型级单次受理张数上限（GPT 1、Ark 4）。 */
  readonly maxCount: number
}

/**
 * 解析并封闭校验图片规格：模型必须在目录内，各字段按档案封闭值域收窄，省略
 * 字段在此处取模型默认（执行层不补默认值）。跨字段约束（透明×JPEG、透明背景
 * 的参考张数）与派生固定尺寸的档案边界都在这里裁决。
 * @param input - the create action's raw spec fields.
 * @param referenceCount - the already-narrowed reference count (the ordered array length).
 * @returns the frozen spec.
 * @throws `CreativeInputError`（`CREATIVE_INPUT_INVALID`）当任一字段或组合非法。
 */
export function resolveImageSpec(input: ImageSpecInput, referenceCount: number): ResolvedImageSpec {
  const entry = typeof input.model === 'string' ? findModelEntry(input.model) : undefined
  if (entry === undefined) throw invalidInput('image model is not available in the local catalog')

  const ratio: CreativeRatio | null = input.ratio === null
    ? null
    : typeof input.ratio === 'string' && (RATIOS as readonly string[]).includes(input.ratio)
      ? input.ratio as CreativeRatio
      : throwInvalid('ratio must be null (automatic) or one of the supported fixed ratios')
  const resolution: ImageResolution = typeof input.resolution === 'string' &&
      (entry.sizeTiers as readonly string[]).includes(input.resolution)
    ? input.resolution as ImageResolution
    : throwInvalid('resolution is not supported by the selected model')
  const outputFormat: ImageOutputFormat = input.format === undefined
    ? entry.defaultOutputFormat
    : typeof input.format === 'string' && (entry.outputFormats as readonly string[]).includes(input.format)
      ? input.format as ImageOutputFormat
      : throwInvalid('output format is not supported by the selected model')
  const background: ImageBackground = input.background === undefined
    ? entry.defaultBackground
    : typeof input.background === 'string' && (entry.backgrounds as readonly string[]).includes(input.background)
      ? input.background as ImageBackground
      : throwInvalid('background is not supported by the selected model')
  const optimizeMode: ImageOptimizeMode = input.optimize === undefined
    ? entry.defaultOptimizeMode
    : typeof input.optimize === 'string' && (entry.optimizeModes as readonly string[]).includes(input.optimize)
      ? input.optimize as ImageOptimizeMode
      : throwInvalid('optimize prompt mode is not supported by the selected model')

  if (background === 'transparent' && outputFormat === 'jpeg') {
    throw invalidInput('transparent background cannot be combined with jpeg output')
  }
  const requiredRefs = entry.transparentBackgroundReferenceImages
  if (background === 'transparent' && requiredRefs !== null && referenceCount !== requiredRefs) {
    throw invalidInput(`transparent background requires exactly ${requiredRefs} reference image(s)`)
  }

  const fixed = ratio === null ? null : (entry.channel === OPENAI_CHANNEL ? OPENAI_RATIO_PIXELS : RATIO_PIXELS)[ratio][resolution]
  if (fixed !== null) {
    const area = fixed.width * fixed.height
    const ratioValue = fixed.width / fixed.height
    if (area < entry.pixelMin || area > entry.pixelMax) {
      throw invalidInput('derived size exceeds the model pixel budget')
    }
    if (ratioValue < entry.ratioMin || ratioValue > entry.ratioMax) {
      throw invalidInput('derived aspect ratio is outside the model range')
    }
    if (entry.channel === OPENAI_CHANNEL) {
      // Tools openai 分支的尺寸校验（档案表保证，派生时复验）：两档边长 16 的
      // 倍数、边长 256–4096、最长边 ≤ 3× 最短边。
      const min = Math.min(fixed.width, fixed.height)
      const max = Math.max(fixed.width, fixed.height)
      if (fixed.width % 16 !== 0 || fixed.height % 16 !== 0 || min < 256 || max > 4096 || max > 3 * min) {
        throw invalidInput('derived size violates the channel dimension constraints')
      }
    }
  }

  const settings: RunSettings = deepFreeze({
    channel: entry.channel,
    model: entry.modelId,
    ratio,
    resolution,
    outputFormat,
    background,
    optimizeMode,
  })
  return deepFreeze({
    modelId: entry.modelId,
    settings,
    size: fixed === null ? resolution : `${fixed.width}x${fixed.height}`,
    pixelWidth: fixed === null ? null : fixed.width,
    pixelHeight: fixed === null ? null : fixed.height,
    transparentBackgroundReferenceImages: requiredRefs,
    maxReferences: entry.maxReferences,
    maxCount: entry.maxCount,
  })
}

/** `ratio` 收窄失败统一走此短路（保持主流程线性）。 */
function throwInvalid(message: string): never {
  throw invalidInput(message)
}

/**
 * 透明背景是否要求全部参考图带透明通道：仅当模型对透明背景有精确张数约束
 * （Seedream 5.0 Pro）时成立，此时唯一那张参考图必须带透明通道。
 * @param spec - the resolved spec.
 * @returns whether the decoder must confirm an alpha channel on every reference.
 */
export function transparentReferenceRequiresAlpha(spec: ResolvedImageSpec): boolean {
  return spec.settings.background === 'transparent' && spec.transparentBackgroundReferenceImages !== null
}

// ---------------------------------------------------------------------------
// 合规 Tools 请求组装。
// ---------------------------------------------------------------------------

/** 通道 image 字段值：0 张省略键，1 张单字符串，2–10 张有序数组。 */
export type ImageFieldValue = string | readonly string[] | null

/**
 * 合规的 Tools 图片请求 JSON：按规格通道分支，键名与顺序对齐 Tools 对应分支的
 * 字段声明序（幂等摘要稳定的前提）。ark 分支 `watermark` 显式 `false`（省略不
 * 等于关闭）、自动比例 `size` 用档位字面量；openai 分支不携带 Ark 专有键，
 * 自动比例省略 `size`、参考图恒为有序数组（Tools `image: list[str]`）。
 * @param spec - the resolved spec.
 * @param prompt - the normalized prompt（`normalizePrompt` 的产物）。
 * @param image - the ordered image field value (`null` 省略).
 * @returns the frozen request JSON.
 */
export function buildImageRequest(spec: ResolvedImageSpec, prompt: string, image: ImageFieldValue): CreativeImageRequestJson {
  const settings = spec.settings
  if (settings.channel === OPENAI_CHANNEL) {
    const items = image === null ? null : typeof image === 'string' ? [image] : [...image]
    return deepFreeze({
      channel: settings.channel,
      model: settings.model,
      prompt,
      ...(items === null ? {} : { image: items }),
      // 自动比例（pixelWidth 为 null）省略 size；固定比例用像素串。
      ...(spec.pixelWidth === null ? {} : { size: spec.size }),
      output_format: settings.outputFormat,
      background: settings.background,
    })
  }
  return deepFreeze({
    channel: settings.channel,
    model: settings.model,
    prompt,
    ...(image === null ? {} : { image }),
    size: spec.size,
    output_format: settings.outputFormat,
    background: settings.background,
    watermark: false,
    optimize_prompt_options: { mode: settings.optimizeMode },
  })
}

/** ark 分支请求 JSON 形态（snake_case；`image` 键按张数存在或省略）。 */
export interface ArkImageRequestJson {
  readonly channel: typeof ARK_CHANNEL
  readonly model: string
  readonly prompt: string
  readonly image?: string | readonly string[]
  readonly size: string
  readonly output_format: ImageOutputFormat
  readonly background: ImageBackground
  readonly watermark: false
  readonly optimize_prompt_options: { readonly mode: ImageOptimizeMode }
}

/** openai 分支请求 JSON 形态（`image` 恒数组；`size` 仅固定比例在场）。 */
export interface OpenAIImageRequestJson {
  readonly channel: typeof OPENAI_CHANNEL
  readonly model: string
  readonly prompt: string
  readonly image?: readonly string[]
  readonly size?: string
  readonly output_format: ImageOutputFormat
  readonly background: ImageBackground
}

/** 通道请求 JSON 判别联合（按 `channel` 收窄）。 */
export type CreativeImageRequestJson = ArkImageRequestJson | OpenAIImageRequestJson

// ---------------------------------------------------------------------------
// 意图摘要（本机幂等核对的唯一规范化输入）。
// ---------------------------------------------------------------------------

/**
 * 由规范化提示词、有效设置、有序内容摘要与张数计算意图摘要（sha256 hex）。
 * 摘要只含上述规范化素材：Base64、URL 与路径从不进入，同输入恒同值，
 * 提示词、设置、参考顺序或张数任一变化都产生不同摘要。
 * @param input - the normalized intent ingredients.
 * @returns the sha256 hex digest.
 */
export function intentDigestOf(input: {
  readonly prompt: string
  readonly settings: RunSettings
  readonly referenceDigests: readonly string[]
  readonly count: number
}): string {
  const payload = JSON.stringify({
    version: 1,
    count: input.count,
    prompt: input.prompt,
    referenceDigests: [...input.referenceDigests],
    settings: input.settings,
  })
  return createHash('sha256').update(payload, 'utf8').digest('hex')
}

// ---------------------------------------------------------------------------
// 字节预算（注入上限 + 实际 UTF-8 计量；绝不拆单）。
// ---------------------------------------------------------------------------

/** 分层注入预算：通道 JSON 与完整 MCP 请求分别计量，另留协议开销余量。 */
export interface CreativeRequestBudget {
  /** 通道请求 JSON（不含 `channel` 键）的 UTF-8 字节上限。 */
  readonly maxChannelJsonBytes: number
  /** 完整 MCP `tools/call` 请求（含包络与 arguments）的 UTF-8 字节上限。 */
  readonly maxMcpRequestBytes: number
  /** JSON-RPC/MCP 包络之外按实测预留的协议开销字节。 */
  readonly mcpOverheadBytes: number
}

/** 一次预算断言的输入。 */
export interface AssertCreateRequestBudgetInput {
  readonly requestJson: CreativeImageRequestJson
  /** 已收窄张数（1–4）；1 省略外层 `count` 键。 */
  readonly count: number
  readonly idempotencyKey: string
  /** Workbench 面工具名（media 适配的封闭常量，不来自浏览器）。 */
  readonly toolName: string
  readonly budget: CreativeRequestBudget
}

/** 实际计量结果（UTF-8 字节）。 */
export interface CreateRequestByteMeasurements {
  readonly channelJsonBytes: number
  readonly mcpRequestBytes: number
}

/**
 * 按注入预算计量创建请求的实际 UTF-8 字节：通道 JSON 与完整 MCP 请求两层各自
 * 判定，超限（含超 1 字节）立即拒绝。没有部分接受或拆分路径——超预算的唯一
 * 出路是整组失败，绝不拆成多次付费请求。
 * @param input - the assembled request plus injected budget.
 * @returns the measured byte counts on success.
 * @throws `CreativeInputError`（`CREATIVE_INPUT_TOO_LARGE`，details.limit 指认上限）当任一层超限。
 */
export function assertCreateRequestWithinBudget(input: AssertCreateRequestBudgetInput): CreateRequestByteMeasurements {
  const { channel: _channel, ...channelBody } = input.requestJson
  const channelJsonBytes = Buffer.byteLength(JSON.stringify(channelBody), 'utf8')
  const mcpRequestBytes = Buffer.byteLength(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 0,
      method: 'tools/call',
      params: {
        name: input.toolName,
        arguments: {
          request: input.requestJson,
          confirm: true,
          idempotencyKey: input.idempotencyKey,
          ...(input.count > 1 ? { count: input.count } : {}),
        },
      },
    }),
    'utf8',
  ) + input.budget.mcpOverheadBytes

  if (channelJsonBytes > input.budget.maxChannelJsonBytes) {
    throw new CreativeInputError('CREATIVE_INPUT_TOO_LARGE', 'channel json exceeds the configured byte budget', { limit: input.budget.maxChannelJsonBytes })
  }
  if (mcpRequestBytes > input.budget.maxMcpRequestBytes) {
    throw new CreativeInputError('CREATIVE_INPUT_TOO_LARGE', 'mcp request exceeds the configured byte budget', { limit: input.budget.maxMcpRequestBytes })
  }
  return { channelJsonBytes, mcpRequestBytes }
}
