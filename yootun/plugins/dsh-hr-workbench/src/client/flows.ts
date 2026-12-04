/**
 * 导入页数据流适配层（hr-comptime-ledger 实施单 §3.4）：Host action 调用与
 * schema 投影的薄编排。三步强顺序由 ImportPage 的 reducer + 组件编排承担
 * （§1.4「ImportPage 内 reducer，不抽象」），本模块不持有状态：预览与确认各
 * 一个调用、导入记录一个分页调用；`import.preview` 发起前的前端校验（扩展名
 * 大小写不敏感 `.xlsx` / `.csv` 与 16MB 文件体上限）也在此（错误码复用服务端
 * 稳定码，词典文案同一出处）。hostAction 返回 kit 响应信封（`status` 在顶层，业务
 * 载荷在 `data` 键下），本模块先经 {@linkcode payloadOf} 解包再把载荷交给
 * schema 读取器。失败以 {@linkcode HostActionError} 抛出（`code` 稳定、
 * `detail` 受控说明），页面就地呈现。
 * @module
 */
import { hostAction, type HostResponse } from './api.ts'
import type { HostActionError } from '@yootun/dsh-client-ui-kit'
import {
  importPreviewDataOf, readAuditData, readBatchesPage, readEmployeeRows, readExportData,
  readImportCommit, readLedgerData, readRegisterResult, readRevokeResult, readSummaryData, readUsageData,
  type AuditData, type BatchesPage, type EmployeeRow, type ExportData, type ImportCommitData,
  type ImportPreviewData, type LedgerData, type RegisterResultData, type RevokeResultData,
  type SummaryData, type UsageData,
} from './schema.ts'
import type { ImportFileInput, SummarySortBy, SummarySortOrder } from './workbench-ui.ts'

/** 服务端解码上限（§2.8 `[import] max_file_bytes`；发前校验用同值）。 */
export const MAX_IMPORT_FILE_BYTES = 16_777_216

/** 发前校验结论。 */
export type ImportFileCheck =
  | { kind: 'ok' }
  | { kind: 'rejected'; code: 'IMPORT_FILE_UNSUPPORTED' | 'PAYLOAD_TOO_LARGE' }

/**
 * `import.preview` 发前校验：扩展名必须为 `.xlsx` 或 `.csv`（大小写不敏感，
 * §2.6 步骤 1 同口径），文件体不得超过 {@linkcode MAX_IMPORT_FILE_BYTES}。
 * @param fileName - 浏览器提供的文件名。
 * @param sizeBytes - 文件字节数。
 * @returns ok 或拒绝码（词典 `error.*` 同码文案）。
 */
export function checkImportFile(fileName: string, sizeBytes: number): ImportFileCheck {
  const lowerName = fileName.toLowerCase()
  if (!lowerName.endsWith('.csv') && !lowerName.endsWith('.xlsx')) return { kind: 'rejected', code: 'IMPORT_FILE_UNSUPPORTED' }
  if (!Number.isFinite(sizeBytes) || sizeBytes < 0 || sizeBytes > MAX_IMPORT_FILE_BYTES) {
    return { kind: 'rejected', code: 'PAYLOAD_TOO_LARGE' }
  }
  return { kind: 'ok' }
}

/**
 * kit 响应信封 → 载荷 Record：hostAction 返回 kit 的 `HostResponse` 信封，
 * 业务载荷在 `data` 键下，而 schema 读取器按载荷字段在顶层读取，先在此解包。
 * `data` 缺失或非对象时落空对象，由读取器按既有「缺失为 null / 空集合」口径
 * 收敛，不抛错。
 * @param response - hostAction 返回的信封。
 * @returns the payload record.
 */
function payloadOf(response: HostResponse): Record<string, unknown> {
  const data: unknown = response.data
  return data !== null && typeof data === 'object' && !Array.isArray(data) ? data as Record<string, unknown> : {}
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
  return importPreviewDataOf(payloadOf(await hostAction('import.preview', payload)))
}

/**
 * 确认写入：幂等键与 `confirm` 由 Host 补齐（§2.2），浏览器只带 previewToken。
 * @param previewToken - 预览响应的 token。
 * @returns the commit projection.
 * @throws {HostActionError} 稳定 reason + 受控说明。
 */
export async function commitImport(previewToken: string): Promise<ImportCommitData> {
  return readImportCommit(payloadOf(await hostAction('import.commit', { previewToken })))
}

/**
 * 导入记录分页（pageSize 固定 20，与工具缺省一致；按 committedAt 降序）。
 * @param page - 1 起页码。
 * @returns the paged batch list.
 * @throws {HostActionError} 稳定 reason。
 */
export async function listBatches(page: number): Promise<BatchesPage> {
  return readBatchesPage(payloadOf(await hostAction('import.batches.list', { page, pageSize: 20 })))
}

// ---- 台账页（单元 6b）----

/**
 * 员工目录（登记弹窗选择器；按花名升序，服务端排序）。
 * @param search - 搜索词（null 不传字段）。
 * @returns the employee rows.
 * @throws {HostActionError} 稳定 reason。
 */
export async function listEmployees(search: string | null): Promise<EmployeeRow[]> {
  return readEmployeeRows(payloadOf(await hostAction('employee.list', search === null ? {} : { search })))
}

/** summary.list 请求参数（workbench-ui summaryQuery 投影的输出）。 */
export interface SummaryQueryArgs { search?: string; sortBy: SummarySortBy; sortOrder: SummarySortOrder }

/**
 * 台账汇总（KPI 与余额概览同源；只随 search 与排序变化）。
 * @param query - 搜索与排序参数。
 * @returns the summary projection.
 * @throws {HostActionError} 稳定 reason。
 */
export async function fetchSummary(query: SummaryQueryArgs): Promise<SummaryData> {
  return readSummaryData(payloadOf(await hostAction('summary.list', { ...query })))
}

/** ledger.list 请求参数（workbench-ui ledgerQuery 投影的输出；page 1 起）。 */
export interface LedgerQueryArgs {
  search?: string
  status?: 'active' | 'expiring' | 'expired' | 'used_up' | 'voided'
  expiryFrom?: string
  expiryTo?: string
  page: number
}

/** 逐笔明细分页大小（工具缺省 50；无页大小选择）。 */
export const LEDGER_PAGE_SIZE = 50

/**
 * 逐笔明细分页（卡内状态 / 到期筛选与页级搜索一并进入；pageSize 固定 50）。
 * @param query - 筛选与分页参数。
 * @returns the ledger projection.
 * @throws {HostActionError} 稳定 reason。
 */
export async function fetchLedger(query: LedgerQueryArgs): Promise<LedgerData> {
  return readLedgerData(payloadOf(await hostAction('ledger.list', { ...query, pageSize: LEDGER_PAGE_SIZE })))
}

/** usage.list 请求参数（workbench-ui usageQuery 投影的输出）。 */
export interface UsageQueryArgs { search?: string; page: number }

/** 使用记录分页大小（工具缺省 50；无页大小选择）。 */
export const USAGE_PAGE_SIZE = 50

/**
 * 使用记录分页（按登记时间降序；pageSize 固定 50）。
 * @param query - 搜索与分页参数。
 * @returns the usage projection.
 * @throws {HostActionError} 稳定 reason。
 */
export async function fetchUsage(query: UsageQueryArgs): Promise<UsageData> {
  return readUsageData(payloadOf(await hostAction('usage.list', { ...query, pageSize: USAGE_PAGE_SIZE })))
}

/** 登记表单的服务端载荷（dryRun 与正式提交共用；hours 为校验后的数值）。 */
export interface RegisterUsageInput {
  employeeId: string
  usageDate: string
  hours: number
  note: string | null
}

/**
 * 登记预演（`dryRun=true` 只读路径：不取锁、不写库、不带幂等键、不补
 * confirm，§2.2 / §2.10）。余额不足抛 `INSUFFICIENT_BALANCE`，`detail` 为
 * 服务端说明（含可用时长）。
 * @param input - 登记载荷。
 * @returns the deduction plan.
 * @throws {HostActionError} 稳定 reason + 受控说明。
 */
export async function registerUsageDryRun(input: RegisterUsageInput): Promise<RegisterResultData> {
  const payload: Record<string, unknown> = { employeeId: input.employeeId, usageDate: input.usageDate, hours: input.hours, dryRun: true }
  if (input.note !== null) payload.note = input.note
  return readRegisterResult(payloadOf(await hostAction('usage.register', payload)))
}

/**
 * 登记正式提交（幂等键由浏览器生成并随请求传入，Host 按模板校验后透传；
 * 一次用户提交一个键，网络重试复用同一个，§2.2）。
 * @param input - 登记载荷。
 * @param idempotencyKey - `hr:comptime:usage:{employeeId}:{attempt}` 完整键。
 * @returns the register projection（idempotentReplay 标记收据重放）。
 * @throws {HostActionError} 稳定 reason。
 */
export async function registerUsage(input: RegisterUsageInput, idempotencyKey: string): Promise<RegisterResultData> {
  const payload: Record<string, unknown> = { employeeId: input.employeeId, usageDate: input.usageDate, hours: input.hours, idempotencyKey }
  if (input.note !== null) payload.note = input.note
  return readRegisterResult(payloadOf(await hostAction('usage.register', payload)))
}

/**
 * 撤销登记（幂等键同上；不做日期限制，撤销后额度若已过期余额如实回到
 * 过期口径，§2.10）。
 * @param usageId - 目标使用记录。
 * @param reason - 撤销原因（1–512 字，弹窗必填校验后传入）。
 * @param idempotencyKey - `hr:comptime:revoke:{usageId}:{attempt}` 完整键。
 * @returns the revoke projection.
 * @throws {HostActionError} 稳定 reason。
 */
export async function revokeUsage(usageId: string, reason: string, idempotencyKey: string): Promise<RevokeResultData> {
  return readRevokeResult(payloadOf(await hostAction('usage.revoke', { usageId, reason, idempotencyKey })))
}

/** export 请求参数（§2.12：余额表只带 search，台账带 search / 状态 / 到期区间）。 */
export interface ExportArgs {
  kind: 'summary' | 'ledger'
  search?: string
  status?: 'active' | 'expiring' | 'expired' | 'used_up' | 'voided'
  expiryFrom?: string
  expiryTo?: string
}

/**
 * 导出 xlsx（服务端重动作，api.ts 已放宽预算；导出动作在服务端记入审计）。
 * @param args - 导出类型与当前筛选。
 * @returns the export projection.
 * @throws {HostActionError} 稳定 reason。
 */
export async function runExport(args: ExportArgs): Promise<ExportData> {
  return readExportData(payloadOf(await hostAction('export', { ...args })))
}

/**
 * base64 工作簿落盘下载（Blob + `<a download>`，用后 revoke；同 douyin
 * 工作台 downloadBase64 口径）。
 * @param data - export 投影（fileName / mimeType / blobBase64 齐备才下载）。
 */
export function saveExportFile(data: ExportData): void {
  if (data.fileName === null || data.mimeType === null || data.blobBase64 === null) return
  const binary = atob(data.blobBase64)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index)
  }
  const url = URL.createObjectURL(new Blob([bytes], { type: data.mimeType }))
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = data.fileName
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  URL.revokeObjectURL(url)
}

/** 操作记录分页大小（§1.5 操作记录弹窗：分页 20 条）。 */
export const AUDIT_PAGE_SIZE = 20

/**
 * 操作记录分页（审计 JSON before / after 原样透传，页面不做键名翻译）。
 * @param page - 1 起页码。
 * @returns the audit projection.
 * @throws {HostActionError} 稳定 reason。
 */
export async function fetchAudit(page: number): Promise<AuditData> {
  return readAuditData(payloadOf(await hostAction('audit.list', { page, pageSize: AUDIT_PAGE_SIZE })))
}
