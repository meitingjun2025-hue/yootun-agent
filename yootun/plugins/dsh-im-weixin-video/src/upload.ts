/**
 * 暂存图片批量上传：读取全部字节后逐项授权直传；任一项失败整批失败，
 * 绝不向模型返回部分 URL。
 * @module
 */
import { MediaWorkflowError, type MediaWorkflowErrorCode } from './errors.ts'
import { authorizeAndPut, type TosWorkbenchFace } from './tos-shared.ts'
import type { TosPutOptions } from './tos-shared.ts'
import { readStaged } from './stage.ts'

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

/** 授权文件名允许的图片 MIME 后缀。 */
const MIME_EXTENSIONS: Readonly<Record<string, string>> = Object.freeze({
  'image/gif': '.gif',
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
})

/**
 * 校验批量 stagedIds 数量。
 * @param stagedIds - 模型提供的暂存标识列表。
 * @returns nothing。
 * @throws {MediaWorkflowError} 数量越界或含非字符串值。
 */
function assertBatch(stagedIds: readonly unknown[]): void {
  if (stagedIds.length < 1 || stagedIds.length > 9) throw new MediaWorkflowError('upload_failed')
  if (stagedIds.some(id => typeof id !== 'string' || id.trim() === '')) throw new MediaWorkflowError('upload_failed')
}

/**
 * 从授权内部错误码投影为上传工具允许的错误码。
 * @param error - 读取或上传异常。
 * @returns 稳定上传错误。
 */
function uploadFailure(error: unknown): MediaWorkflowError {
  if (error instanceof MediaWorkflowError) {
    const allowed: readonly MediaWorkflowErrorCode[] = ['staged_not_found', 'staged_expired', 'upload_failed', 'uploader_not_configured']
    if (allowed.includes(error.code)) return error
  }
  return new MediaWorkflowError('upload_failed')
}

/**
 * 上传一批已暂存图片。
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
  assertBatch(stagedIds)
  const items: UploadedStagedItem[] = []
  try {
    for (const stagedId of stagedIds) {
      const staged = await readStaged(dir, stagedId, ttlMs)
      const extension = MIME_EXTENSIONS[staged.meta.contentType.toLowerCase()] ?? '.bin'
      const uploaded = await authorizeAndPut(workbench, {
        filename: `image-${stagedId}${extension}`,
        contentType: staged.meta.contentType,
        size: staged.bytes.byteLength,
      }, staged.bytes, signal, opts)
      items.push({
        stagedId,
        url: uploaded.publicUrl,
        size: staged.bytes.byteLength,
        contentType: staged.meta.contentType,
      })
    }
    return { items }
  } catch (error: unknown) {
    throw uploadFailure(error)
  }
}
