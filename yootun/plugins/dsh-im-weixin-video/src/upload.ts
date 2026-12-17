/**
 * 暂存图片批量上传：上传前对冻结所选全部图片做一次归属与完整性预检（会话
 * 摘要、聊天、原媒体引用、暂存标识、内容摘要与时效），按真实图像格式和尺寸准备
 * 上传内容。授权和直传共用内存中的处理结果，暂存原件不变。
 * @module
 */
import sharp from 'sharp'
import { MediaWorkflowError, type MediaWorkflowErrorCode } from './errors.ts'
import { authorizeAndPut, type TosWorkbenchFace } from './tos-shared.ts'
import type { TosPutOptions } from './tos-shared.ts'
import { readStaged, sessionDigest } from './stage.ts'

/** 一项已上传图片的模型可见结果。 */
export interface UploadedStagedItem {
  /** 输入的暂存标识。 */
  stagedId: string
  /** 公网下载 URL。 */
  url: string
  /** 字节数。 */
  size: number
  /** 图片 MIME。 */
  contentType: string
}

/** 批量上传的最小公开结果。 */
export interface UploadedStagedBatch {
  /** 与 stagedIds 顺序一致的完整结果。 */
  items: UploadedStagedItem[]
}

/** 上传前对一项冻结所选的核对输入：暂存标识与它必须满足的归属事实。 */
export interface StagedUploadExpectation {
  /** 冻结所选的暂存标识。 */
  stagedId: string
  /** 期望的所属聊天键字符串；与暂存元数据幂等键第一段核对。 */
  chat: string
  /** 期望的原媒体引用；与幂等键第二段核对。 */
  mediaId: string
  /** 期望的托管会话 id；其摘要必须等于暂存标识前 16 位。 */
  sessionId: string
}

/** 一项失效的冻结所选；code 沿用暂存读取的稳定错误码。 */
export interface InvalidStagedMedia {
  /** 失效的暂存标识。 */
  stagedId: string
  /** 失效原因：缺失、过期或内容与元数据不一致。 */
  code: Extract<MediaWorkflowErrorCode, 'staged_not_found' | 'staged_expired' | 'stage_failed'>
}

/** 已核对有效的暂存项；字节与核对时刻一致，直接用于授权直传。 */
export interface VerifiedStagedMedia {
  /** 通过核对的期望与暂存标识。 */
  expectation: StagedUploadExpectation
  /** 已核对内容的明文字节。 */
  bytes: Uint8Array
  /** 图片 MIME。 */
  contentType: string
}

/** 一次整批预检的产物：全有效项与失效项互斥完备。 */
export interface InspectedStagedSelection {
  /** 全部通过核对的项，顺序与输入一致。 */
  valid: VerifiedStagedMedia[]
  /** 全部失效项，顺序与输入一致。 */
  invalid: InvalidStagedMedia[]
}

/** 授权文件名允许的图片 MIME 后缀。 */
const MIME_EXTENSIONS: Readonly<Record<string, string>> = Object.freeze({
  'image/gif': '.gif',
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
})

const MIN_EDGE = 300
const MAX_EDGE = 6000
const MAX_RATIO = 2.5
const MAX_IMAGE_BYTES = 30 * 1024 * 1024

interface ReferenceImage {
  bytes: Uint8Array
  contentType: string
}

function validDimensions(width: number, height: number): boolean {
  const shorter = Math.min(width, height)
  const longer = Math.max(width, height)
  return shorter >= MIN_EDGE && longer <= MAX_EDGE && longer <= shorter * MAX_RATIO
}

async function prepareReferenceImage(bytes: Uint8Array): Promise<ReferenceImage> {
  const image = sharp(bytes, { limitInputPixels: MAX_EDGE * MAX_EDGE, failOn: 'warning' })
  const metadata = await image.metadata()
  const { width, height } = metadata.autoOrient
  const contentType = 'image/' + metadata.format
  if (!Object.hasOwn(MIME_EXTENSIONS, contentType) || (metadata.pages ?? 1) !== 1) {
    throw new MediaWorkflowError('stage_failed')
  }
  if (validDimensions(width, height) && bytes.byteLength < MAX_IMAGE_BYTES) {
    await image.resize(1, 1, { fit: 'fill' }).raw().toBuffer()
    return { bytes, contentType }
  }
  const scale = Math.min(1, MAX_EDGE / Math.max(width, height))
  const scaledWidth = Math.max(1, Math.round(width * scale))
  const scaledHeight = Math.max(1, Math.round(height * scale))
  const extraWidth = Math.max(0, MIN_EDGE - scaledWidth, Math.ceil(scaledHeight / MAX_RATIO) - scaledWidth)
  const extraHeight = Math.max(0, MIN_EDGE - scaledHeight, Math.ceil(scaledWidth / MAX_RATIO) - scaledHeight)
  const left = Math.floor(extraWidth / 2)
  const top = Math.floor(extraHeight / 2)
  image.autoOrient()
  if (scale < 1) image.resize(scaledWidth, scaledHeight, { fit: 'fill' })
  image.extend({ left, right: extraWidth - left, top, bottom: extraHeight - top, extendWith: 'copy' })
  const encoded = metadata.format === 'jpeg' ? image.jpeg({ quality: 95, chromaSubsampling: '4:4:4' }) : image.png()
  const { data, info } = await encoded.toBuffer({ resolveWithObject: true })
  if (!validDimensions(info.width, info.height) || data.byteLength >= MAX_IMAGE_BYTES) {
    throw new MediaWorkflowError('stage_failed')
  }
  return { bytes: data, contentType: 'image/' + info.format }
}

async function uploadPrepared(
  stagedId: string,
  image: ReferenceImage,
  workbench: TosWorkbenchFace,
  signal: AbortSignal | undefined,
  opts: TosPutOptions,
): Promise<UploadedStagedItem> {
  if (signal?.aborted) throw new MediaWorkflowError('upload_failed')
  const { contentType, bytes } = image
  const extension = MIME_EXTENSIONS[contentType]
  if (extension === undefined) throw new MediaWorkflowError('upload_failed')
  const size = bytes.byteLength
  const uploaded = await authorizeAndPut(workbench, { filename: 'image-' + stagedId + extension, contentType, size }, bytes, signal, opts)
  return { stagedId, url: uploaded.publicUrl, size, contentType }
}

/**
 * 校验批量数量。
 * @param count - 待上传的暂存项数量。
 * @returns nothing。
 * @throws {MediaWorkflowError} 数量越界。
 */
function assertBatch(count: number): void {
  if (count < 1 || count > 9) throw new MediaWorkflowError('upload_failed')
}

/**
 * 上传一批已暂存图片：逐项读取后授权直传，任一项失败整批失败。模型面上传
 * 工具使用；只接受本会话工具发放的暂存标识，不承载创建付费意图的归属核对
 * ——编排确认路径必须走 {@link inspectStagedSelection} 与
 * {@link uploadVerifiedStaged} 的预检直传。
 * @param dir - 暂存根目录。
 * @param stagedIds - 一到九个暂存标识。
 * @param ttlMs - 暂存 TTL。
 * @param workbench - Workbench 连接器面。
 * @param signal - 工具执行取消信号。
 * @param opts - 测试注入的 PUT 行为；生产省略。
 * @returns 与输入同序的完整 URL 列表。
 * @throws {MediaWorkflowError} 任一项失败即整批失败。
 */
export async function uploadStaged(
  dir: string,
  stagedIds: readonly string[],
  ttlMs: number,
  workbench: TosWorkbenchFace,
  signal: AbortSignal | undefined,
  opts: TosPutOptions = {},
): Promise<UploadedStagedBatch> {
  assertBatch(stagedIds.length)
  if (stagedIds.some(id => typeof id !== 'string' || id.trim() === '')) throw new MediaWorkflowError('upload_failed')
  const items: UploadedStagedItem[] = []
  try {
    for (const stagedId of stagedIds) {
      const staged = await readStaged(dir, stagedId, ttlMs)
      const image = await prepareReferenceImage(staged.bytes)
      items.push(await uploadPrepared(stagedId, image, workbench, signal, opts))
    }
    return { items }
  } catch (error: unknown) {
    if (error instanceof MediaWorkflowError
      && (error.code === 'staged_not_found' || error.code === 'staged_expired' || error.code === 'upload_failed' || error.code === 'uploader_not_configured')) throw error
    throw new MediaWorkflowError('upload_failed')
  }
}

/**
 * 核对一项暂存元数据的归属：幂等键必须正好是「聊天、原媒体引用、内容摘要」
 * 三段，且前两段与冻结所选一致。分段核对而不是拼接比较，避免值本身含分隔符
 * 时被拼出伪造的一致。
 * @param idempotencyKey - 暂存元数据记录的幂等键。
 * @param expectation - 冻结所选声明的归属事实。
 * @param sha256 - 已核对内容的摘要。
 * @returns 归属成立时为 true。
 */
function ownershipMatches(idempotencyKey: string, expectation: StagedUploadExpectation, sha256: string): boolean {
  const parts = idempotencyKey.split('\0')
  return parts.length === 3
    && parts[0] === expectation.chat
    && parts[1] === expectation.mediaId
    && parts[2] === sha256
}

/**
 * 上传前对冻结所选全部图片做整批预检：逐项读取暂存并核对会话摘要、聊天、
 * 原媒体引用、暂存标识、内容摘要与时效；失效项逐项收集，不中断其余项的
 * 判定，调用方得以一次性指出全部需重发的角度。按实际编码修正类型，超出比例时
 * 居中补边。后续直传只使用本次预检产物。
 * @param dir - 暂存根目录。
 * @param expectations - 冻结所选与其归属事实，一至九项。
 * @param ttlMs - 暂存 TTL。
 * @param signal - 取消信号；已中止时立即停止，不产生部分预检结果。
 * @returns 全有效项与失效项。
 * @throws {MediaWorkflowError} 数量越界或信号已中止时为 `upload_failed`。
 */
export async function inspectStagedSelection(
  dir: string,
  expectations: readonly StagedUploadExpectation[],
  ttlMs: number,
  signal?: AbortSignal | undefined,
): Promise<InspectedStagedSelection> {
  assertBatch(expectations.length)
  if (signal?.aborted) throw new MediaWorkflowError('upload_failed')
  const valid: VerifiedStagedMedia[] = []
  const invalid: InvalidStagedMedia[] = []
  for (const expectation of expectations) {
    if (signal?.aborted) throw new MediaWorkflowError('upload_failed')
    try {
      const staged = await readStaged(dir, expectation.stagedId, ttlMs)
      const owned = expectation.stagedId.slice(0, sessionDigest(expectation.sessionId).length) === sessionDigest(expectation.sessionId)
        && ownershipMatches(staged.meta.idempotencyKey, expectation, staged.meta.sha256)
      if (!owned) {
        invalid.push({ stagedId: expectation.stagedId, code: 'staged_not_found' })
        continue
      }
      const image = await prepareReferenceImage(staged.bytes)
      valid.push({ expectation, ...image })
    } catch (error: unknown) {
      const code = error instanceof MediaWorkflowError && (error.code === 'staged_not_found' || error.code === 'staged_expired' || error.code === 'stage_failed')
        ? error.code
        : 'stage_failed'
      invalid.push({ stagedId: expectation.stagedId, code })
    }
  }
  return { valid, invalid }
}

/**
 * 上传一批已核对有效的暂存图片：逐项授权直传，字节来自预检产物，不再读取
 * 暂存文件；任一项传输失败即整批失败。
 * @param verified - {@link inspectStagedSelection} 产出的全有效项。
 * @param workbench - Workbench 连接器面。
 * @param signal - 工具执行取消信号。
 * @param opts - 测试注入的 PUT 行为；生产省略。
 * @returns 与输入同序的完整 URL 列表。
 * @throws {MediaWorkflowError} 任一项失败即整批失败。
 */
export async function uploadVerifiedStaged(
  verified: readonly VerifiedStagedMedia[],
  workbench: TosWorkbenchFace,
  signal: AbortSignal | undefined,
  opts: TosPutOptions = {},
): Promise<UploadedStagedBatch> {
  assertBatch(verified.length)
  const items: UploadedStagedItem[] = []
  try {
    for (const staged of verified) {
      items.push(await uploadPrepared(staged.expectation.stagedId, staged, workbench, signal, opts))
    }
    return { items }
  } catch (error: unknown) {
    if (error instanceof MediaWorkflowError) throw error
    throw new MediaWorkflowError('upload_failed')
  }
}
