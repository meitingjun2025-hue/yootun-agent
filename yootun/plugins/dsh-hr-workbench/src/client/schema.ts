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

/** 六分类计数（skipped = 非「已通过」不入额度；duplicate = 内容一致重导）；rounded 为向下取整后写入的行数，旧信封缺键按 0。 */
export interface ImportCounts {
  total: number
  new: number
  updated: number
  reversed: number
  skipped: number
  duplicate: number
  anomaly: number
  rounded: number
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

/** 取整行（时长 ≥ 0.5 小时且非 0.5 整数倍，向下取整到 0.5 刻度后写入；hoursOriginal 为取整前原值）。 */
export interface ImportRoundedRow {
  rowNo: number | null
  approvalNo: string | null
  applicantAccount: string | null
  applicantName: string | null
  overtimeDate: string | null
  hoursOriginal: number | null
  hours: number | null
  classification: 'new' | 'updated' | null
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
  roundedRows: ImportRoundedRow[]
  skippedTruncated: boolean
  anomalyTruncated: boolean
  roundedTruncated: boolean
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

/** 取整行投影（classification 非 new / updated 收敛为 null）。 */
function roundedRowOf(entry: unknown): ImportRoundedRow | null {
  const record = recordOf(entry)
  if (record === undefined) return null
  const classification = textOf(record.classification)
  return {
    rowNo: numberOf(record.rowNo),
    approvalNo: textOf(record.approvalNo),
    applicantAccount: textOf(record.applicantAccount),
    applicantName: textOf(record.applicantName),
    overtimeDate: textOf(record.overtimeDate),
    hoursOriginal: numberOf(record.hoursOriginal),
    hours: numberOf(record.hours),
    classification: classification === 'new' || classification === 'updated' ? classification : null,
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

/** 六分类计数投影（rounded 键旧信封缺省 0）。 */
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
    rounded: field('rounded'),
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
    roundedRows: rowsOf(record.roundedRows, roundedRowOf),
    skippedTruncated: booleanOf(record.skippedTruncated),
    anomalyTruncated: booleanOf(record.anomalyTruncated),
    roundedTruncated: booleanOf(record.roundedTruncated),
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

// ---- employee.list / summary.list（§2.4）----

/** 员工行（account 为唯一主键；realName 审批单无括号时为 null）。 */
export interface EmployeeRow {
  employeeId: string | null
  account: string | null
  displayName: string | null
  realName: string | null
  department: string | null
  availableHours: number | null
}

/** 员工行投影（缺 employeeId 的行丢弃——选择器与登记都以它为目标键）。 */
function employeeRowOf(entry: unknown): EmployeeRow | null {
  const record = recordOf(entry)
  if (record === undefined) return null
  const employeeId = textOf(record.employeeId)
  if (employeeId === null) return null
  return {
    employeeId,
    account: textOf(record.account),
    displayName: textOf(record.displayName),
    realName: textOf(record.realName),
    department: textOf(record.department),
    availableHours: numberOf(record.availableHours),
  }
}

/**
 * employee.list 响应 → 员工列表（按 displayName 升序由服务端排序）。
 * @param payload - Host 响应。
 * @returns the employee rows.
 */
export function readEmployeeRows(payload: Record<string, unknown>): EmployeeRow[] {
  return rowsOf(payload.items, employeeRowOf)
}

/** summary.list 的 KPI 行（口径见实施单 §2.9；search 非空时只统计命中员工）。 */
export interface SummaryKpi {
  availableHours: number | null
  expiring30dHours: number | null
  expiredUnusedHours: number | null
  monthNewHours: number | null
  monthNewCredits: number | null
  registeredHours: number | null
  registeredCount: number | null
  revokedCount: number | null
}

/** 余额概览行（员工粒度，与 KPI 同口径；nearestExpiry 无可用额度时为 null）。 */
export interface SummaryItem {
  employee: { employeeId: string | null; account: string | null; displayName: string | null; realName: string | null; department: string | null }
  availableHours: number | null
  expiring30dHours: number | null
  expiredUnusedHours: number | null
  nearestExpiry: string | null
  nearestDays: number | null
}

/** summary.list 投影。type alias：与 reducer 落态类型同口径（Readonly Record）。 */
export type SummaryData = {
  items: SummaryItem[]
  kpi: SummaryKpi
  asOf: string | null
  expiryRules: ExpiryRulesView | null
}

/** summary 行投影（缺 employeeId 的行丢弃）。 */
function summaryItemOf(entry: unknown): SummaryItem | null {
  const record = recordOf(entry)
  if (record === undefined) return null
  const employee = recordOf(record.employee)
  const employeeId = textOf(employee?.employeeId)
  if (employeeId === null) return null
  return {
    employee: {
      employeeId,
      account: textOf(employee?.account),
      displayName: textOf(employee?.displayName),
      realName: textOf(employee?.realName),
      department: textOf(employee?.department),
    },
    availableHours: numberOf(record.availableHours),
    expiring30dHours: numberOf(record.expiring30dHours),
    expiredUnusedHours: numberOf(record.expiredUnusedHours),
    nearestExpiry: textOf(record.nearestExpiry),
    nearestDays: numberOf(record.nearestDays),
  }
}

/** KPI 投影（缺失按 null，不造事实）。 */
function summaryKpiOf(record: Record<string, unknown> | undefined): SummaryKpi {
  return {
    availableHours: numberOf(record?.availableHours),
    expiring30dHours: numberOf(record?.expiring30dHours),
    expiredUnusedHours: numberOf(record?.expiredUnusedHours),
    monthNewHours: numberOf(record?.monthNewHours),
    monthNewCredits: numberOf(record?.monthNewCredits),
    registeredHours: numberOf(record?.registeredHours),
    registeredCount: numberOf(record?.registeredCount),
    revokedCount: numberOf(record?.revokedCount),
  }
}

/**
 * summary.list 响应 → 台账汇总投影。
 * @param payload - Host 响应。
 * @returns the summary projection.
 */
export function readSummaryData(payload: Record<string, unknown>): SummaryData {
  return {
    items: rowsOf(payload.items, summaryItemOf),
    kpi: summaryKpiOf(recordOf(payload.kpi)),
    asOf: textOf(payload.asOf),
    expiryRules: expiryRulesOf(recordOf(payload.expiryRules)),
  }
}

// ---- ledger.list（§2.4）----

/** 额度读时派生状态（§2.9 五态；voided 为写入期冲销）。 */
export type LedgerStatus = 'active' | 'expiring' | 'expired' | 'used_up' | 'voided'

/** 逐笔额度行（status 为读时派生态 §2.9；conflict = 作废且有使用）。 */
export interface LedgerRow {
  creditId: string | null
  employee: { employeeId: string | null; account: string | null; displayName: string | null }
  approvalNo: string | null
  applicantNameSnapshot: string | null
  reason: string | null
  overtimeType: string | null
  overtimeDate: string | null
  hoursGranted: number | null
  hoursUsed: number | null
  hoursVoided: number | null
  hoursRemaining: number | null
  expiryDate: string | null
  daysRemaining: number | null
  status: LedgerStatus | null
  ruleCode: string | null
  conflict: boolean
}

/** ledger.list 投影。type alias：与 reducer 落态类型同口径。 */
export type LedgerData = {
  items: LedgerRow[]
  total: number
  page: number
  pageSize: number
  asOf: string | null
}

/** ledger 行投影（缺 creditId 的行丢弃）。 */
function ledgerRowOf(entry: unknown): LedgerRow | null {
  const record = recordOf(entry)
  if (record === undefined) return null
  const creditId = textOf(record.creditId)
  if (creditId === null) return null
  const employee = recordOf(record.employee)
  const status = textOf(record.status)
  const knownStatus: LedgerStatus | null = status === 'active' || status === 'expiring' || status === 'expired' || status === 'used_up' || status === 'voided'
    ? status
    : null
  return {
    creditId,
    employee: {
      employeeId: textOf(employee?.employeeId),
      account: textOf(employee?.account),
      displayName: textOf(employee?.displayName),
    },
    approvalNo: textOf(record.approvalNo),
    applicantNameSnapshot: textOf(record.applicantNameSnapshot),
    reason: textOf(record.reason),
    overtimeType: textOf(record.overtimeType),
    overtimeDate: textOf(record.overtimeDate),
    hoursGranted: numberOf(record.hoursGranted),
    hoursUsed: numberOf(record.hoursUsed),
    hoursVoided: numberOf(record.hoursVoided),
    hoursRemaining: numberOf(record.hoursRemaining),
    expiryDate: textOf(record.expiryDate),
    daysRemaining: numberOf(record.daysRemaining),
    status: knownStatus,
    ruleCode: textOf(record.ruleCode),
    conflict: booleanOf(record.conflict),
  }
}

/**
 * ledger.list 响应 → 逐笔明细投影。
 * @param payload - Host 响应。
 * @returns the ledger projection.
 */
export function readLedgerData(payload: Record<string, unknown>): LedgerData {
  return {
    items: rowsOf(payload.items, ledgerRowOf),
    total: countOf(payload.total),
    page: countOf(payload.page) || 1,
    pageSize: countOf(payload.pageSize) || 50,
    asOf: textOf(payload.asOf),
  }
}

// ---- usage.list（§2.4）----

/** 使用记录的分配行（orphaned = 所在额度已作废、撤销时不回加）。 */
export interface UsageAllocRow {
  creditId: string | null
  approvalNo: string | null
  hours: number | null
  orphaned: boolean
}

/** 使用记录行（status: active / revoked；createdAt 为登记时间）。 */
export interface UsageRow {
  usageId: string | null
  employee: { employeeId: string | null; account: string | null; displayName: string | null }
  usageDate: string | null
  hours: number | null
  note: string | null
  status: 'active' | 'revoked' | null
  revokedAt: string | null
  createdAt: string | null
  actorId: string | null
  allocations: UsageAllocRow[]
}

/** usage.list 投影。type alias：与 reducer 落态类型同口径。 */
export type UsageData = {
  items: UsageRow[]
  total: number
  page: number
  pageSize: number
}

/** 分配行投影。 */
function usageAllocRowOf(entry: unknown): UsageAllocRow | null {
  const record = recordOf(entry)
  if (record === undefined) return null
  return {
    creditId: textOf(record.creditId),
    approvalNo: textOf(record.approvalNo),
    hours: numberOf(record.hours),
    orphaned: booleanOf(record.orphaned),
  }
}

/** 使用行投影（缺 usageId 的行丢弃——撤销以它为目标键）。 */
function usageRowOf(entry: unknown): UsageRow | null {
  const record = recordOf(entry)
  if (record === undefined) return null
  const usageId = textOf(record.usageId)
  if (usageId === null) return null
  const employee = recordOf(record.employee)
  const status = textOf(record.status)
  return {
    usageId,
    employee: {
      employeeId: textOf(employee?.employeeId),
      account: textOf(employee?.account),
      displayName: textOf(employee?.displayName),
    },
    usageDate: textOf(record.usageDate),
    hours: numberOf(record.hours),
    note: textOf(record.note),
    status: status === 'active' || status === 'revoked' ? status : null,
    revokedAt: textOf(record.revokedAt),
    // 登记时间（§2.4 投影，`YYYY-MM-DD HH:mm:ss` Asia/Shanghai）。
    createdAt: textOf(record.createdAt),
    actorId: textOf(record.actorId),
    allocations: rowsOf(record.allocations, usageAllocRowOf),
  }
}

/**
 * usage.list 响应 → 使用记录投影。
 * @param payload - Host 响应。
 * @returns the usage projection.
 */
export function readUsageData(payload: Record<string, unknown>): UsageData {
  return {
    items: rowsOf(payload.items, usageRowOf),
    total: countOf(payload.total),
    page: countOf(payload.page) || 1,
    pageSize: countOf(payload.pageSize) || 50,
  }
}

// ---- usage.register / usage.revoke（§2.4）----

/** dryRun 扣减计划行（逐笔扣减；overtimeDate 为来源审批单的加班日，缺失 null）。 */
export interface RegisterAllocRow {
  creditId: string | null
  approvalNo: string | null
  overtimeDate: string | null
  expiryDate: string | null
  hours: number | null
  remainingAfter: number | null
}

/** usage_register 出参投影（dryRun 与正式提交同形）。 */
export type RegisterResultData = {
  usageId: string | null
  dryRun: boolean
  allocations: RegisterAllocRow[]
  balanceAfter: number | null
  idempotentReplay: boolean
}

/** 分配行投影（缺 creditId 的行丢弃）。 */
function registerAllocRowOf(entry: unknown): RegisterAllocRow | null {
  const record = recordOf(entry)
  if (record === undefined) return null
  const creditId = textOf(record.creditId)
  if (creditId === null) return null
  return {
    creditId,
    approvalNo: textOf(record.approvalNo),
    overtimeDate: textOf(record.overtimeDate),
    expiryDate: textOf(record.expiryDate),
    hours: numberOf(record.hours),
    remainingAfter: numberOf(record.remainingAfter),
  }
}

/**
 * usage.register 响应 → 登记结果投影（dryRun 计划与提交回执共用）。
 * @param payload - Host 响应。
 * @returns the register projection.
 */
export function readRegisterResult(payload: Record<string, unknown>): RegisterResultData {
  return {
    usageId: textOf(payload.usageId),
    dryRun: booleanOf(payload.dryRun),
    allocations: rowsOf(payload.allocations, registerAllocRowOf),
    balanceAfter: numberOf(payload.balanceAfter),
    idempotentReplay: booleanOf(payload.idempotentReplay),
  }
}

/** 撤销回加行（skipped=true：额度已作废未回加，hours=0、reason="credit_voided"）。 */
export interface RevokeRestoredRow {
  creditId: string | null
  approvalNo: string | null
  hours: number | null
  remainingAfter: number | null
  skipped: boolean
  reason: string | null
}

/** usage_revoke 出参投影。 */
export type RevokeResultData = {
  usageId: string | null
  restored: RevokeRestoredRow[]
  balanceAfter: number | null
  idempotentReplay: boolean
}

/** 回加行投影。 */
function revokeRestoredRowOf(entry: unknown): RevokeRestoredRow | null {
  const record = recordOf(entry)
  if (record === undefined) return null
  return {
    creditId: textOf(record.creditId),
    approvalNo: textOf(record.approvalNo),
    hours: numberOf(record.hours),
    remainingAfter: numberOf(record.remainingAfter),
    skipped: booleanOf(record.skipped),
    reason: textOf(record.reason),
  }
}

/**
 * usage.revoke 响应 → 撤销结果投影。
 * @param payload - Host 响应。
 * @returns the revoke projection.
 */
export function readRevokeResult(payload: Record<string, unknown>): RevokeResultData {
  return {
    usageId: textOf(payload.usageId),
    restored: rowsOf(payload.restored, revokeRestoredRowOf),
    balanceAfter: numberOf(payload.balanceAfter),
    idempotentReplay: booleanOf(payload.idempotentReplay),
  }
}

// ---- export（§2.4 / §2.12）----

/** export 出参投影（blobBase64 为 xlsx 工作簿）。 */
export type ExportData = {
  fileName: string | null
  mimeType: string | null
  blobBase64: string | null
  rowCount: number | null
}

/**
 * export 响应 → 下载投影（filters 回显不进页面）。
 * @param payload - Host 响应。
 * @returns the export projection.
 */
export function readExportData(payload: Record<string, unknown>): ExportData {
  return {
    fileName: textOf(payload.fileName),
    mimeType: textOf(payload.mimeType),
    blobBase64: textOf(payload.blobBase64),
    rowCount: numberOf(payload.rowCount),
  }
}

// ---- audit.list（§2.4 / §2.13）----

/** 审计行（before / after 为审计 JSON 原值，页面原样展示不翻译键名）。 */
export interface AuditRow {
  entityType: 'employee' | 'credit' | 'role' | 'usage' | 'batch' | 'export' | null
  entityId: string | null
  action: string | null
  actorId: string | null
  before: unknown
  after: unknown
  createdAt: string | null
  batchId: string | null
}

/** audit.list 投影。type alias：与 reducer 落态类型同口径。 */
export type AuditData = {
  items: AuditRow[]
  total: number
}

/** 审计行投影。 */
function auditRowOf(entry: unknown): AuditRow | null {
  const record = recordOf(entry)
  if (record === undefined) return null
  const entityType = textOf(record.entityType)
  return {
    entityType: entityType === 'employee' || entityType === 'credit' || entityType === 'role' || entityType === 'usage' || entityType === 'batch' || entityType === 'export' ? entityType : null,
    entityId: textOf(record.entityId),
    action: textOf(record.action),
    actorId: textOf(record.actorId),
    before: 'before' in record ? record.before : null,
    after: 'after' in record ? record.after : null,
    createdAt: textOf(record.createdAt),
    batchId: textOf(record.batchId),
  }
}

/**
 * audit.list 响应 → 操作记录投影。
 * @param payload - Host 响应。
 * @returns the audit projection.
 */
export function readAuditData(payload: Record<string, unknown>): AuditData {
  return {
    items: rowsOf(payload.items, auditRowOf),
    total: countOf(payload.total),
  }
}
