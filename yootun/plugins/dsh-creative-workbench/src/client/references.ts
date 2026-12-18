/**
 * 创作台参考条单元的纯逻辑与类型（实施单 §1.4 输入处理、§3.7 组件层）：
 * 参考草稿项的投影、拒绝原因码、批量添加结果的聚合，以及默认图片解码 /
 * 内容摘要 / dataUri 编码助手。本模块不持有状态；顺序、预算与去重的裁决在
 * {@linkcode ./use-references.ts}，Host 在登记前做最终裁决——本层校验只是
 * 提交前的可见反馈（预读 `File.size`、MIME、可解码性与解码像素，§1.4）。
 * 图库引用只送本地 `assetId`，客户端不预读图库原图；缩略图由 hook 经同源
 * 文件路由按需读取。没有任何持久化或提前上传。
 * @module
 */
import { IMAGE_MIMES, type CreativeAssetId, type CreativeBootstrapLimits, type CreativeImageMime, type CreativeReferenceArg } from './schema.ts'
import type { RefLocaleKey, RefTranslate } from './reference-locales.ts'

/** 一条参考的来源：本机文件（内存 `File`，不持久化）或图库作品引用。 */
export type ReferenceSource =
  | { readonly kind: 'file'; readonly file: File }
  | { readonly kind: 'gallery'; readonly assetId: CreativeAssetId }

/** 参考项的提交就绪相位：本机文件解析中不允许提交（§1.3.2）。 */
export type ReferencePhase = 'reading' | 'ready' | 'failed'

/** 图库引用缩略图的独立加载态（只影响预览，不影响提交就绪）。 */
export type ReferenceThumbState = 'none' | 'loading' | 'loaded' | 'failed'

/** 参考草稿项的对外投影（不含 `File` 对象与内部摘要）。 */
export interface ReferenceItem {
  /** 稳定本地键：移动、移除与异步落地都以它定位，不因重排变化。 */
  readonly key: string
  readonly kind: 'file' | 'gallery'
  readonly phase: ReferencePhase
  /** 本机文件名；图库引用为空串（展示名走词典 `ref.itemGallery`）。 */
  readonly name: string
  /** 图库引用的作品 ID；本机文件为 `null`。 */
  readonly assetId: CreativeAssetId | null
  /** 预览对象 URL（本机文件原图或图库缩略图）；未就绪 / 失败为 `null`。 */
  readonly previewUrl: string | null
  readonly thumbState: ReferenceThumbState
  readonly width: number | null
  readonly height: number | null
  /** 是否检出透明像素（仅 PNG 扫描；JPEG 恒 false；未知为 `null`）。 */
  readonly hasAlpha: boolean | null
  /** 本机文件字节大小（图库引用未知为 `null`）。 */
  readonly bytes: number | null
  /**
   * `failed` 相位的唯一原因：引用的图库作品已被删除（§1.5 阻止草稿直接生
   * 成，要求用户确认新输入）。异步内容失败（解码、像素）不进入列表，聚合进
   * 批量添加结果的拒绝组。
   */
  readonly errorCode: 'gallery_missing' | null
}

/**
 * 拒绝原因的稳定码（词典 `ref.notice*` / `ref.error*` 按码映射；over_limit
 * 只出现在批量拒绝组，不会成为列表项相位）。
 */
export type RefErrorCode =
  | 'unsupported_format'
  | 'empty_file'
  | 'too_large'
  | 'too_many_pixels'
  | 'undecodable'
  | 'duplicate'
  | 'over_limit'

/** 一次批量添加中按原因聚合的拒绝组（逐项原因归并计数，保留已选项）。 */
export interface RejectedGroup {
  readonly code: RefErrorCode
  readonly count: number
}

/** 一次批量添加的结果（播报区只读一次）。 */
export interface ReferenceAddResult {
  readonly addedCount: number
  readonly rejected: readonly RejectedGroup[]
}

/** 默认解码器的产出（宽高为原始像素；PNG 扫描 alpha，其他格式恒 false）。 */
export interface DecodedImage {
  readonly width: number
  readonly height: number
  readonly hasAlpha: boolean
}

/**
 * 图片解码的可注入面：生产默认 {@linkcode decodeImageDefault}；测试注入受控
 * 替身（jsdom 无 `createImageBitmap`）。`abort` 后允许正常返回，但结果会被
 * hook 丢弃（迟到回调无权落地）。
 */
export type ReferenceImageDecoder = (blob: Blob) => Promise<DecodedImage>

/** 单张本机文件的同步预检：MIME、空文件与单张字节预算（§1.4 预读估算）。 */
export function classifyFileOf(file: File, limits: CreativeBootstrapLimits): RefErrorCode | null {
  const mime = file.type.toLowerCase()
  if (!IMAGE_MIMES.includes(mime as CreativeImageMime)) return 'unsupported_format'
  if (file.size === 0) return 'empty_file'
  if (file.size > limits.maxBytesPerImage) return 'too_large'
  return null
}

/**
 * 字节内容的 SHA-256 摘要（十六进制小写）：同内容异名在客户端判定重复
 * （§1.4 以内容摘要去重）；跨类（本地与图库）的重复由 Host 在展开时裁决。
 * @param bytes - the raw file bytes.
 * @returns the lowercase hex digest.
 */
export async function digestHexOf(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('')
}

/**
 * 默认图片解码：`createImageBitmap` 校验完整可解码性并读取像素，PNG 另经
 * canvas 扫描 alpha 通道（透明条件的可见提示；扫描失败按无透明兜底，Host
 * 在提交时最终裁决）。解码失败（含 SVG、多帧伪装、损坏字节）抛错，由调用
 * 方归并为 `undecodable`。
 * @param blob - the declared PNG/JPEG blob.
 * @returns the decoded dimensions and alpha detection.
 */
export async function decodeImageDefault(blob: Blob): Promise<DecodedImage> {
  const bitmap = await createImageBitmap(blob)
  try {
    let hasAlpha = false
    if (blob.type.toLowerCase() === 'image/png') {
      const canvas = document.createElement('canvas')
      canvas.width = bitmap.width
      canvas.height = bitmap.height
      const context = canvas.getContext('2d', { willReadFrequently: true })
      if (context !== null) {
        context.drawImage(bitmap, 0, 0)
        const pixels = context.getImageData(0, 0, bitmap.width, bitmap.height).data
        for (let offset = 3; offset < pixels.length; offset += 4) {
          const alpha = pixels[offset]
          if (alpha !== undefined && alpha < 255) {
            hasAlpha = true
            break
          }
        }
      }
    }
    return { width: bitmap.width, height: bitmap.height, hasAlpha }
  } finally {
    bitmap.close()
  }
}

/**
 * 把本机 `File` 编码为提交用 data URI（§1.4：提交才转
 * `data:image/png;base64,…`；`FileReader.readAsDataURL` 单趟完成，不构造
 * 中间字符串）。结果前缀与本插件两 MIME 逐一核对，不符是协议偏差。
 * @param file - the in-memory file.
 * @returns the data URI string.
 */
export function dataUriOf(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : ''
      if (!/^data:image\/(?:png|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/u.test(result)) {
        reject(new Error('reference data uri shape'))
        return
      }
      resolve(result)
    }
    reader.onerror = () => { reject(reader.error ?? new Error('reference file read failed')) }
    reader.readAsDataURL(file)
  })
}

/** 拒绝码 → 播报词典键（`ref.notice*`；over_limit 归上限文案）。 */
function noticeKeyOf(code: RefErrorCode): RefLocaleKey {
  switch (code) {
    case 'over_limit': return 'ref.noticeOverLimit'
    case 'duplicate': return 'ref.noticeDuplicate'
    case 'unsupported_format': return 'ref.noticeFormat'
    case 'empty_file': return 'ref.noticeEmpty'
    case 'too_large': return 'ref.noticeTooLarge'
    case 'too_many_pixels': return 'ref.noticeTooManyPixels'
    case 'undecodable': return 'ref.noticeUndecodable'
  }
}

/**
 * 一次批量添加 → 拒绝原因播报文本：各拒绝组按原因聚合拼接（礼貌播报区只读
 * 一次）。成功数不进播报——当前列表计数（`ref.count`）才是数量的唯一表达，
 * 常驻「已添加 N 张」会把最近增量冒充当前状态（整改单 REF-01）。
 * @param result - the recorded add outcome.
 * @param t - the unit translate helper.
 * @returns the localized one-shot rejection notice; empty when nothing was rejected.
 */
export function referenceRejectionNoticeOf(result: ReferenceAddResult, t: RefTranslate): string {
  const parts: string[] = []
  for (const group of result.rejected) parts.push(t(noticeKeyOf(group.code), { count: group.count }))
  return parts.join('；')
}

/**
 * 列表中全部图库引用的 `assetId`（去重、保持顺序）：接线方在图库删除流程
 * 中据此阻止被引用作品的草稿直接生成（§1.5）。
 * @param items - the current draft items.
 * @returns the referenced gallery asset ids.
 */
export function galleryAssetIdsOf(items: readonly ReferenceItem[]): readonly CreativeAssetId[] {
  const seen = new Set<CreativeAssetId>()
  const ids: CreativeAssetId[] = []
  for (const item of items) {
    if (item.kind !== 'gallery' || item.assetId === null) continue
    if (!seen.has(item.assetId)) {
      seen.add(item.assetId)
      ids.push(item.assetId)
    }
  }
  return ids
}

/** 参考列表未就绪时组装提交输入的本地错误（调用方应先检查提交阻断）。 */
export class ReferenceAssemblyError extends Error {
  /** Fixed local code; callers branch on `instanceof`. */
  readonly code: 'reference_assembly_blocked'

  /** @param message - static diagnostic text. */
  constructor(message: string) {
    super(message)
    this.name = 'ReferenceAssemblyError'
    this.code = 'reference_assembly_blocked'
  }
}

/**
 * 就绪参考 → create 发送输入的有序 `references`（§1.4：0 张为空数组、1 张为
 * 单元素数组、多张按序；图库只送 `assetId`，本机文件此刻才编码 dataUri——
 * 不提前上传）。存在 `reading` / `failed` 项时拒绝组装（不隐式丢参考）。
 * @param items - the current draft items with their in-memory sources.
 * @param sources - the in-memory sources keyed by item key.
 * @returns the ordered wire references.
 */
export async function referenceArgsOf(
  items: readonly ReferenceItem[],
  sources: ReadonlyMap<string, ReferenceSource>,
): Promise<readonly CreativeReferenceArg[]> {
  const blocked = items.filter(item => item.phase !== 'ready')
  if (blocked.length > 0) throw new ReferenceAssemblyError(`${blocked.length} reference item(s) not ready`)
  const args: CreativeReferenceArg[] = []
  for (const item of items) {
    const source = sources.get(item.key)
    if (source === undefined) throw new ReferenceAssemblyError('reference source is missing')
    if (source.kind === 'gallery') {
      args.push({ kind: 'gallery', assetId: source.assetId })
      continue
    }
    args.push({ kind: 'inline', dataUri: await dataUriOf(source.file) })
  }
  return args
}
