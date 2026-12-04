/**
 * 导入页数据流适配层（hr-comptime-ledger 实施单 §3.4）：Host action 调用与
 * schema 投影的薄编排。三步强顺序由 ImportPage 的 reducer + 组件编排承担
 * （§1.4「ImportPage 内 reducer，不抽象」），本模块不持有状态：预览与确认各
 * 一个调用、导入记录一个分页调用；`import.preview` 发起前的前端校验（扩展名
 * 大小写不敏感 `.csv` 与 16MB 文件体上限）也在此（错误码复用服务端稳定码，
 * 词典文案同一出处）。失败以 {@linkcode HostActionError} 抛出（`code` 稳定、
 * `detail` 受控说明），页面就地呈现。
 * @module
 */
import { hostAction } from './api.ts'
import type { HostActionError } from '@yootun/dsh-client-ui-kit'
import {
  importPreviewDataOf, readBatchesPage, readImportCommit,
  type BatchesPage, type ImportCommitData, type ImportPreviewData,
} from './schema.ts'
import type { ImportFileInput } from './workbench-ui.ts'

/** 服务端解码上限（§2.8 `[import] max_file_bytes`；发前校验用同值）。 */
export const MAX_IMPORT_FILE_BYTES = 16_777_216

/** 发前校验结论。 */
export type ImportFileCheck =
  | { kind: 'ok' }
  | { kind: 'rejected'; code: 'IMPORT_FILE_UNSUPPORTED' | 'PAYLOAD_TOO_LARGE' }

/**
 * `import.preview` 发前校验：扩展名必须为 `.csv`（大小写不敏感，§2.6 步骤 1
 * 同口径），文件体不得超过 {@linkcode MAX_IMPORT_FILE_BYTES}。
 * @param fileName - 浏览器提供的文件名。
 * @param sizeBytes - 文件字节数。
 * @returns ok 或拒绝码（词典 `error.*` 同码文案）。
 */
export function checkImportFile(fileName: string, sizeBytes: number): ImportFileCheck {
  if (!fileName.toLowerCase().endsWith('.csv')) return { kind: 'rejected', code: 'IMPORT_FILE_UNSUPPORTED' }
  if (!Number.isFinite(sizeBytes) || sizeBytes < 0 || sizeBytes > MAX_IMPORT_FILE_BYTES) {
    return { kind: 'rejected', code: 'PAYLOAD_TOO_LARGE' }
  }
  return { kind: 'ok' }
}

/** HostActionError 的落态（code + 可选受控说明）。 */
export interface FlowFailure {
  code: string
  detail: string | undefined
}

/**
 * HostActionError → 落态（detail 键存在才带；其余异常不该到达本层——hostAction
 * 只抛 HostActionError，兜底收敛为 `INTERNAL_ERROR` 通用文案）。
 * @param error - flows 调用抛出的失败。
 * @returns the normalized failure.
 */
export function failureOf(error: unknown): FlowFailure {
  const actionError: HostActionError | undefined = error instanceof Error && error.name === 'HostActionError'
    ? error as HostActionError
    : undefined
  if (actionError === undefined) return { code: 'INTERNAL_ERROR', detail: undefined }
  return { code: actionError.code, detail: actionError.detail }
}

/**
 * 上传预览：读取文件草稿并发 `import.preview`（periodLabel 未手填时不传字段，
 * 由服务端从文件名解析）。
 * @param file - 文件草稿（base64 载荷）。
 * @returns the preview projection.
 * @throws {HostActionError} 稳定 reason + 受控说明。
 */
export async function previewImport(file: ImportFileInput): Promise<ImportPreviewData> {
  const payload: Record<string, unknown> = { fileBase64: file.fileBase64, fileName: file.fileName }
  if (file.periodLabel !== null) payload.periodLabel = file.periodLabel
  return importPreviewDataOf(await hostAction('import.preview', payload))
}

/**
 * 确认写入：幂等键与 `confirm` 由 Host 补齐（§2.2），浏览器只带 previewToken。
 * @param previewToken - 预览响应的 token。
 * @returns the commit projection.
 * @throws {HostActionError} 稳定 reason + 受控说明。
 */
export async function commitImport(previewToken: string): Promise<ImportCommitData> {
  return readImportCommit(await hostAction('import.commit', { previewToken }))
}

/**
 * 导入记录分页（pageSize 固定 20，与工具缺省一致；按 committedAt 降序）。
 * @param page - 1 起页码。
 * @returns the paged batch list.
 * @throws {HostActionError} 稳定 reason。
 */
export async function listBatches(page: number): Promise<BatchesPage> {
  return readBatchesPage(await hostAction('import.batches.list', { page, pageSize: 20 }))
}
