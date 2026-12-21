/**
 * 创作台参考条单元的纯逻辑与类型（实施单 §1.4 输入处理、§3.7 组件层；1221
 * 实施单安全预处理）：参考草稿项的投影、拒绝原因码、批量添加结果的聚合，
 * 以及默认图片解码 / 内容摘要 / dataUri 编码助手。本模块不持有状态；顺序、
 * 预算与去重的裁决在 {@linkcode ./use-references.ts} 与注册周期宿主，Host 在
 * 登记前做最终裁决——本层校验只是提交前的可见反馈（预读 `File.size`、MIME、
 * 可解码性与解码像素，§1.4）。本机文件在草稿落定前经 {@linkcode
 * ./image-preprocess.ts!prepareReferenceImage} 安全预处理（超原文件上限拒绝、
 * 按需等比缩小压缩到提交目标内），预处理产物与原图摘要挂在来源上，提交时才
 * 编码 dataUri——实际发生缩放/重编码的项声明 `sourceDigest`（原图内容摘要，
 * 仅作 Host 本次引用的辅助去重；浏览器与 Host 重编码字节不同，同一大图从图
 * 库与本机各选一次的去重靠它归并）。图库引用只送本地 `assetId`，客户端不预
 * 读图库原图（原件预处理在 Host 侧）；缩略图由 hook 经同源文件路由按需读取。
 * 没有任何持久化或提前上传。
 * @module
 */
import { IMAGE_MIMES, type CreativeAssetId, type CreativeBootstrapLimits, type CreativeImageMime, type CreativeReferenceArg } from './schema.ts'
import type { PreprocessLimits, PreprocessRejectCode, PreparedImage } from './image-preprocess.ts'
import type { RefLocaleKey, RefTranslate } from './reference-locales.ts'

/** 一条参考的来源：本机文件（内存 `File`，不持久化）或图库作品引用。 */
export type ReferenceSource =
  | {
    readonly kind: 'file'
    readonly file: File
    /**
     * 预处理产物（1221 实施单）：批处理落定时挂上；提交只编码
     * `prepared.blob`，实际缩放/重编码时声明 `prepared.sourceDigest`。
     */
    readonly prepared?: PreparedImage | undefined
  }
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
 * 只出现在批量拒绝组，不会成为列表项相位）。`multi_frame` 与
 * `still_too_large` 是 1221 实施单预处理管线的增量：多帧伪装在解码前拒绝，
 * 压缩到缩尺寸底线仍超提交目标的图明确拒绝并让用户换图，绝不静默丢图。
 */
export type RefErrorCode =
  | 'unsupported_format'
  | 'empty_file'
  | 'too_large'
  | 'too_many_pixels'
  | 'multi_frame'
  | 'still_too_large'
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

/** 单张本机文件的同步预检：MIME、空文件与原文件字节预算（§1.4 预读估算；1221 起按原文件上限）。 */
export function classifyFileOf(file: File, limits: CreativeBootstrapLimits): RefErrorCode | null {
  const mime = file.type.toLowerCase()
  if (!IMAGE_MIMES.includes(mime as CreativeImageMime)) return 'unsupported_format'
  if (file.size === 0) return 'empty_file'
  if (file.size > limits.maxSourceBytesPerImage) return 'too_large'
  return null
}

/** 预处理失败码 → 批量拒绝码的收敛（`still_too_large` 是独立码，其余同名）。 */
export function rejectCodeOfPreprocess(code: PreprocessRejectCode): RefErrorCode {
  return code
}

/**
 * 预处理的可注入面：生产默认 {@linkcode ./image-preprocess.ts!prepareReferenceImage}
 * （元数据前置 + 解码即缩放，见该模块文档）；测试注入受控替身（jsdom 无
 * `createImageBitmap` 与真实 canvas）。
 */
export type ReferenceImagePreparer = (file: File, limits: PreprocessLimits) => Promise<PreparedImage>

/**
 * bootstrap 投影 → 预处理预算（1221 实施单）：两宿主批处理共用的映射，
 * 字段一一对应，不在此补默认值。`maxAdmissionBytes` 取 Host 独立校验的
 * 单张上限（提交硬门，第二轮放宽目标）。
 * @param limits - the bootstrap projection limits.
 * @returns the preprocess budgets.
 */
export function preprocessLimitsOf(limits: CreativeBootstrapLimits): PreprocessLimits {
  return {
    maxSourceBytes: limits.maxSourceBytesPerImage,
    targetBytesPerImage: limits.targetBytesPerImage,
    maxAdmissionBytes: limits.maxBytesPerImage,
    maxDecodedPixels: limits.maxDecodedPixels,
    maxEdge: limits.maxEdgePixels,
  }
}

/**
 * 有界并发的批处理辅助（1221 实施单）：把 `Promise.all` 全并行改为固定窗口
 * 串批——单张 6000×4000 级位图的解码像素约 96 MiB，两在途即可控；结果保持
 * 输入顺序，批间串行不改变用户顺序语义。每批启动前按 {@linkcode options.isActive}
 * 过滤（移除/清空后剩余原件不再启动无用处理），批间以 {@linkcode options.shouldContinue}
 * 判定是否继续（换代/清空即停）。启动时冻结各任务的原下标，完成后一律按冻
 * 结下标写回——失败项在 worker 内部已被移除（rejectEntry），装配期绝不再按
 * 在册与否二次过滤，否则失败结果被静默丢弃（2026-12-21 复验阻断：错误提示
 * 丢失且游标错位）。
 * @param items - the inputs to process.
 * @param limit - the in-flight window（正整数）。
 * @param worker - the per-item async task.
 * @param options - per-batch liveness controls（可选）。
 * @returns the results in input order（未启动的项落 `undefined`）。
 */
export async function mapBounded<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
  options: { readonly shouldContinue?: () => boolean; readonly isActive?: (item: T) => boolean } = {},
): Promise<Array<R | undefined>> {
  const results: Array<R | undefined> = new Array(items.length)
  const isActive = options.isActive
  for (let start = 0; start < items.length; start += limit) {
    if (options.shouldContinue !== undefined && !options.shouldContinue()) return results
    const slice = items.slice(start, start + limit)
    // 启动前冻结原下标：过滤只决定是否启动，不参与结果装配。
    const active: Array<{ offset: number; item: T }> = []
    slice.forEach((item, offset) => {
      if (isActive === undefined || isActive(item)) active.push({ offset, item })
    })
    if (active.length === 0) continue
    const settled = await Promise.all(active.map(entry => worker(entry.item)))
    active.forEach((entry, position) => {
      results[start + entry.offset] = settled[position]
    })
  }
  return results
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
 * 把本机图片内容编码为提交用 data URI（§1.4：提交才转
 * `data:image/png;base64,…`；`FileReader.readAsDataURL` 单趟完成，不构造
 * 中间字符串）。1221 起对预处理产物 `Blob` 同样适用——`File` 是 `Blob` 子类。
 * 结果前缀与本插件两 MIME 逐一核对，不符是协议偏差。
 * @param blob - the in-memory file or prepared blob.
 * @returns the data URI string.
 */
export function dataUriOf(blob: Blob): Promise<string> {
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
    reader.readAsDataURL(blob)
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
    case 'multi_frame': return 'ref.noticeMultiFrame'
    case 'still_too_large': return 'ref.noticeStillTooLarge'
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
 * 不提前上传）。1221 起本机文件提交预处理产物 `prepared.blob`（无产物时回退
 * 原文件），实际缩放/重编码过的项声明 `sourceDigest`（原图内容摘要，仅作
 * Host 本次引用的辅助去重；它内容不可信，不进幂等摘要）。存在 `reading` /
 * `failed` 项时拒绝组装（不隐式丢参考）。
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
    const prepared = source.prepared
    const dataUri = await dataUriOf(prepared === undefined ? source.file : prepared.blob)
    args.push(prepared !== undefined && prepared.processed
      ? { kind: 'inline', dataUri, sourceDigest: prepared.sourceDigest }
      : { kind: 'inline', dataUri })
  }
  return args
}
