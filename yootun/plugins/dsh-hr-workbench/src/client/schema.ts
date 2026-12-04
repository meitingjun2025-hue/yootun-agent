/**
 * HR 工作台 Host action 载荷 → 页面视图模型的投影层（hr-comptime-ledger 实施单
 * §2.4 出参投影；字段名 camelCase 直通，小时一位小数、日期 YYYY-MM-DD）。缺失
 * 与非数值收敛为 null / 0：计数缺键按 0（服务端显式返回全部键，0 只兜旧信封），
 * 文本与数值型事实缺失为 null，不造事实。
 * @module
 */

/** record 读取：对象返回原值，否则 undefined。 */
function recordOf(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/** 数值读取：有限数字原样返回，其余 null（缺失不补 0）。 */
export function numberOf(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

/** 文本读取：非字符串或 trim 后空串为 null。 */
export function textOf(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim()
  return text === '' ? null : text
}

/** 布尔读取：仅字面 true 为 true，其余 false。 */
export function booleanOf(value: unknown): boolean {
  return value === true
}

/** 数组读取：非数组为空数组。 */
export function arrayOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

/** 计数读取：缺失按 0（服务端显式键；0 只兜旧信封）。 */
function countOf(value: unknown): number {
  return numberOf(value) ?? 0
}

// ---- import.preview（§2.4）----

/** 六分类计数（skipped = 非「已通过」不入额度；duplicate = 内容一致重导）。 */
export interface ImportCounts {
  total: number
  new: number
  updated: number
  reversed: number
  skipped: number
  duplicate: number
  anomaly: number
}

/** 跳过行（非「已通过」或额度已冲销；opinion 为末个驳回节点的意见原文）。 */
export interface ImportSkippedRow {
  rowNo: number | null
  approvalNo: string | null
  applicantAccount: string | null
  applicantName: string | null
  overtimeDate: string | null
  hoursRaw: string | null
  statusRaw: string | null
  opinion: string | null
}

/** 异常行（行内校验失败或覆盖冲突；reasonCode 为 §2.5 行级分类值原码）。 */
export interface ImportAnomalyRow {
  rowNo: number | null
  reasonCode: string | null
  approvalNo: string | null
  applicantAccount: string | null
  hoursRaw: string | null
  statusRaw: string | null
  detail: string | null
}

/** CSV 解码元信息（encoding / delimiter 为服务端嗅探结果，headerRow 1 起）。 */
export interface ImportFormatInfo {
  encoding: string | null
  delimiter: string | null
  headerRow: number | null
}

/** 加班日期范围（无候选行时整体 null）。 */
export interface ImportDateRange {
  from: string | null
  to: string | null
}

/** 有效期规则快照（取自服务端配置，前端不硬编码数值）。 */
export interface ExpiryRulesView {
  transitionCutoff: string
  transitionFixedDate: string
  rollingMonths: number
  expiringWindowDays: number
}

/** 加班明细求和软校验告警（不阻断导入）。 */
export interface ImportWarning {
  rowNo: number | null
  detailSum: number | null
  hours: number | null
}

/**
 * import_preview 预览投影。type alias（非 interface）：赋值兼容 reducer 的
 * `ImportPreviewView`（`Readonly<Record<string, unknown>>`）落态。
 */
export type ImportPreviewData = {
  previewToken: string | null
  format: ImportFormatInfo
  periodLabel: string | null
  overtimeDateRange: ImportDateRange | null
  counts: ImportCounts
  newHoursTotal: number | null
  updatedHoursDelta: number | null
  employees: { toCreate: number; toRename: number }
  ruleHits: { TRANSITION_2026: number; ROLLING_3M: number }
  expiryRules: ExpiryRulesView | null
  skippedRows: ImportSkippedRow[]
  anomalyRows: ImportAnomalyRow[]
  skippedTruncated: boolean
  anomalyTruncated: boolean
  warnings: ImportWarning[]
}

/** 跳过行投影（逐字段收敛，不造行）。 */
function skippedRowOf(entry: unknown): ImportSkippedRow | null {
  const record = recordOf(entry)
  if (record === undefined) return null
  return {
    rowNo: numberOf(record.rowNo),
    approvalNo: textOf(record.approvalNo),
    applicantAccount: textOf(record.applicantAccount),
    applicantName: textOf(record.applicantName),
    overtimeDate: textOf(record.overtimeDate),
    hoursRaw: textOf(record.hoursRaw),
    statusRaw: textOf(record.statusRaw),
    opinion: textOf(record.opinion),
  }
}

/** 异常行投影。 */
function anomalyRowOf(entry: unknown): ImportAnomalyRow | null {
  const record = recordOf(entry)
  if (record === undefined) return null
  return {
    rowNo: numberOf(record.rowNo),
    reasonCode: textOf(record.reasonCode),
    approvalNo: textOf(record.approvalNo),
    applicantAccount: textOf(record.applicantAccount),
    hoursRaw: textOf(record.hoursRaw),
    statusRaw: textOf(record.statusRaw),
    detail: textOf(record.detail),
  }
}

/** 行列表投影（非对象行丢弃）。 */
function rowsOf<T>(value: unknown, project: (entry: unknown) => T | null): T[] {
  const rows: T[] = []
  for (const entry of arrayOf(value)) {
    const row = project(entry)
    if (row !== null) rows.push(row)
  }
  return rows
}

/** 六分类计数投影。 */
function countsOf(record: Record<string, unknown> | undefined): ImportCounts {
  const field = (key: keyof ImportCounts): number => countOf(record?.[key])
  return {
    total: field('total'),
    new: field('new'),
    updated: field('updated'),
    reversed: field('reversed'),
    skipped: field('skipped'),
    duplicate: field('duplicate'),
    anomaly: field('anomaly'),
  }
}

/** 有效期规则投影（四键齐才可用，单值缺失整体 null——不造半份规则）。 */
function expiryRulesOf(record: Record<string, unknown> | undefined): ExpiryRulesView | null {
  if (record === undefined) return null
  const cutoff = textOf(record.transitionCutoff)
  const fixedDate = textOf(record.transitionFixedDate)
  const months = numberOf(record.rollingMonths)
  const days = numberOf(record.expiringWindowDays)
  return cutoff !== null && fixedDate !== null && months !== null && days !== null
    ? { transitionCutoff: cutoff, transitionFixedDate: fixedDate, rollingMonths: months, expiringWindowDays: days }
    : null
}

/** 日期范围投影（from / to 之一缺失仍保留另一侧）。 */
function dateRangeOf(value: unknown): ImportDateRange | null {
  const record = recordOf(value)
  if (record === undefined) return null
  const range: ImportDateRange = { from: textOf(record.from), to: textOf(record.to) }
  return range.from !== null || range.to !== null ? range : null
}

/**
 * 信封记录 → 预览投影（Host 响应顶层与 reducer 落态共用：handler 平铺透传
 * `data`，`status` 之外的字段即 §2.4 出参键）。
 * @param record - import.preview 响应或落态 Record。
 * @returns the preview projection.
 */
export function importPreviewDataOf(record: Record<string, unknown>): ImportPreviewData {
  const format = recordOf(record.format)
  const employees = recordOf(record.employees)
  const ruleHits = recordOf(record.ruleHits)
  return {
    previewToken: textOf(record.previewToken),
    format: {
      encoding: format === undefined ? null : textOf(format.encoding),
      delimiter: format === undefined ? null : textOf(format.delimiter),
      headerRow: format === undefined ? null : numberOf(format.headerRow),
    },
    periodLabel: textOf(record.periodLabel),
    overtimeDateRange: dateRangeOf(record.overtimeDateRange),
    counts: countsOf(recordOf(record.counts)),
    newHoursTotal: numberOf(record.newHoursTotal),
    updatedHoursDelta: numberOf(record.updatedHoursDelta),
    employees: { toCreate: countOf(employees?.toCreate), toRename: countOf(employees?.toRename) },
    ruleHits: { TRANSITION_2026: countOf(ruleHits?.TRANSITION_2026), ROLLING_3M: countOf(ruleHits?.ROLLING_3M) },
    expiryRules: expiryRulesOf(recordOf(record.expiryRules)),
    skippedRows: rowsOf(record.skippedRows, skippedRowOf),
    anomalyRows: rowsOf(record.anomalyRows, anomalyRowOf),
    skippedTruncated: booleanOf(record.skippedTruncated),
    anomalyTruncated: booleanOf(record.anomalyTruncated),
    warnings: rowsOf(record.warnings, entry => {
      const warning = recordOf(entry)
      return warning === undefined ? null : { rowNo: numberOf(warning.rowNo), detailSum: numberOf(warning.detailSum), hours: numberOf(warning.hours) }
    }),
  }
}

// ---- import.commit（§2.4）----

/** 冲销冲突（额度已作废但存在使用，usage 保留、allocation 孤儿化）。 */
export interface ImportConflictRow {
  creditId: string | null
  approvalNo: string | null
  employeeId: string | null
  hoursUsed: number | null
}

/**
 * import_commit 写入投影。type alias：与 reducer 落态类型同口径。
 */
export type ImportCommitData = {
  batchId: string | null
  committed: { creditsCreated: number; creditsUpdated: number; creditsVoided: number; employeesCreated: number; employeesRenamed: number }
  conflicts: ImportConflictRow[]
  idempotentReplay: boolean
}

/**
 * import.commit 响应 → 写入投影。
 * @param payload - import.commit Host 响应。
 * @returns the commit projection.
 */
export function readImportCommit(payload: Record<string, unknown>): ImportCommitData {
  const committed = recordOf(payload.committed)
  const conflicts = rowsOf(payload.conflicts, entry => {
    const record = recordOf(entry)
    return record === undefined ? null : {
      creditId: textOf(record.creditId),
      approvalNo: textOf(record.approvalNo),
      employeeId: textOf(record.employeeId),
      hoursUsed: numberOf(record.hoursUsed),
    }
  })
  return {
    batchId: textOf(payload.batchId),
    committed: {
      creditsCreated: countOf(committed?.creditsCreated),
      creditsUpdated: countOf(committed?.creditsUpdated),
      creditsVoided: countOf(committed?.creditsVoided),
      employeesCreated: countOf(committed?.employeesCreated),
      employeesRenamed: countOf(committed?.employeesRenamed),
    },
    conflicts,
    idempotentReplay: booleanOf(payload.idempotentReplay),
  }
}

// ---- import.batches.list（§2.4）----

/** 导入批次行（counts 为该批次预览计数；committedAt 为 ISO 时间）。 */
export interface ImportBatchRow {
  batchId: string | null
  fileName: string | null
  periodLabel: string | null
  overtimeDateRange: ImportDateRange | null
  counts: ImportCounts
  actorId: string | null
  committedAt: string | null
}

/** 导入记录分页投影。 */
export interface BatchesPage {
  items: ImportBatchRow[]
  total: number
  page: number
  pageSize: number
}

/** 批次行投影（缺 batchId 的行丢弃）。 */
function batchRowOf(entry: unknown): ImportBatchRow | null {
  const record = recordOf(entry)
  if (record === undefined) return null
  return {
    batchId: textOf(record.batchId),
    fileName: textOf(record.fileName),
    periodLabel: textOf(record.periodLabel),
    overtimeDateRange: dateRangeOf(record.overtimeDateRange),
    counts: countsOf(recordOf(record.counts)),
    actorId: textOf(record.actorId),
    committedAt: textOf(record.committedAt),
  }
}

/**
 * import.batches.list 响应 → 分页投影。
 * @param payload - Host 响应。
 * @returns the paged batch list.
 */
export function readBatchesPage(payload: Record<string, unknown>): BatchesPage {
  return {
    items: rowsOf(payload.items, batchRowOf),
    total: countOf(payload.total),
    page: countOf(payload.page) || 1,
    pageSize: countOf(payload.pageSize) || 20,
  }
}
