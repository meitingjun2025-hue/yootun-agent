/**
 * 词典测试（jsdom 无关，纯键集断言）：zh 键集与实施单 hr-comptime-ledger
 * §3.4 全清单逐字相等（清单以字面量写在测试里，随实施单修订同步，当前对应
 * 2026-12-04 第十一批）；en 与 zh 键集完全一致、每键占位符一致、文案非空。
 * `HR_ROUTE_UNKNOWN_ACTION` 在完整链路被 kit 分发层先拦、不可达，不设键。
 * 运行：`pnpm --filter @yootun/dsh-hr-workbench test`（vitest 段）。
 */
// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { NS, en, zh } from '../../src/client/locales.ts'

/** 抽取一个文案里的 {token} 占位符集合。 */
function placeholdersOf(text: string): string[] {
  return [...text.matchAll(/\{(\w+)\}/gu)].map(match => match[1] ?? '').sort()
}

// ---- §3.4 全清单（键名逐字；带 {token} 者为占位符标记，非键名的一部分）----

/** 外壳组。 */
const SHELL_KEYS = [
  'panel', 'tab.import', 'tab.ledger', 'header.subtitle',
  'header.status.imported', 'header.status.updated',
  'action.refresh', 'action.export', 'action.export.summary', 'action.export.ledger',
  'action.register', 'action.registerRow', 'action.cancel', 'action.revoke', 'action.audit',
  'action.close',
] as const

/** 导入页组（含步骤 / 提醒 / 拖放 / 六计数 / 跳过与异常 / 行级原因 / 确认 / 记录）。 */
const IMPORT_PAGE_KEYS = [
  'rule.note',
  'rule.TRANSITION_2026.short', 'rule.TRANSITION_2026.full',
  'rule.ROLLING_3M.short', 'rule.ROLLING_3M.full',
  'import.step.upload', 'import.step.preview', 'import.step.commit',
  'import.step.upload.desc', 'import.step.preview.desc',
  'import.hint.title', 'import.hint.approvedOnly', 'import.hint.precision', 'import.hint.accountKey',
  'import.drop.empty', 'import.drop.rows', 'import.drop.meta', 'import.drop.rechoose', 'import.drop.metaAuto',
  'import.kpi.new', 'import.kpi.new.foot',
  'import.kpi.updated', 'import.kpi.updated.foot',
  'import.kpi.reversed', 'import.kpi.reversed.foot',
  'import.kpi.skipped', 'import.kpi.skipped.foot',
  'import.kpi.duplicate', 'import.kpi.duplicate.foot',
  'import.kpi.anomaly', 'import.kpi.anomaly.foot',
  'import.skipped.title', 'import.skipped.truncated',
  'import.anomaly.title', 'import.anomaly.truncated',
  'import.anomaly.reason.APPROVAL_NO_EMPTY',
  'import.anomaly.reason.ACCOUNT_EMPTY',
  'import.anomaly.reason.HOURS_UNPARSABLE',
  'import.anomaly.reason.HOURS_PRECISION',
  'import.anomaly.reason.DATETIME_UNPARSABLE',
  'import.anomaly.reason.STATUS_UNKNOWN',
  'import.anomaly.reason.APPROVAL_NO_CONFLICT',
  'import.anomaly.reason.HOURS_REDUCED_BELOW_USED',
  'import.anomaly.reason.APPROVAL_NO_REVIVED',
  'import.anomaly.empty', 'import.anomaly.emptyHint',
  'import.rounded.title', 'import.rounded.note', 'import.rounded.hours', 'import.rounded.truncated',
  'import.commit.note', 'import.commit.rounded', 'action.confirmImport',
  'import.batches.title', 'import.batches.desc', 'import.batches.empty',
] as const

/** 台账页组（筛选 / 排序 / 五 KPI / 三卡 / 脚注与页级说明）。 */
const LEDGER_PAGE_KEYS = [
  'filter.search', 'filter.clear', 'filter.clearAll', 'filter.all', 'filter.status', 'filter.expiry',
  'sort.balance', 'sort.nearestExpiry',
  'kpi.available', 'kpi.available.foot',
  'kpi.expiring', 'kpi.expiring.foot',
  'kpi.expired', 'kpi.expired.foot',
  'kpi.monthNew', 'kpi.monthNew.foot',
  'kpi.used', 'kpi.used.foot',
  'ledger.summary.title', 'ledger.summary.desc',
  'ledger.detail.title', 'ledger.detail.desc',
  'ledger.usage.title', 'ledger.usage.desc', 'ledger.usage.empty',
  'ledger.auditNote', 'ledger.footerNote', 'ledger.totalRow', 'ledger.nearestDays', 'ledger.detail.days',
] as const

/** 列名组（§3.4 列名清单去掉操作人列后的 26 键逐字）。 */
const COLUMN_KEYS = [
  'column.employee', 'column.department', 'column.approvalNo', 'column.overtimeDate', 'column.reason',
  'column.overtimeType', 'column.granted', 'column.used', 'column.remaining', 'column.expiryDate',
  'column.rule', 'column.status', 'column.usageDate', 'column.hours', 'column.note',
  'column.action', 'column.opinion', 'column.total', 'column.batchTime',
  'column.batchFile', 'column.batchPeriod', 'column.batchRange', 'column.batchRead', 'column.batchWritten',
  'column.batchSkipped', 'column.registeredAt',
] as const

/** 状态标签组（§1.5 状态色板 + 使用记录 / 批次状态）。 */
const TAG_KEYS = [
  'tag.active', 'tag.expiring', 'tag.expired', 'tag.usedUp', 'tag.voided',
  'tag.voidedWithUsage', 'tag.usageActive', 'tag.usageRevoked', 'tag.batchCommitted',
] as const

/** 分页组。 */
const PAGER_KEYS = ['pager.info'] as const

/** 登记弹窗组（`register.note` 为备注键，脚注键为 `register.footer{balance}`）。 */
const REGISTER_DIALOG_KEYS = [
  'register.title', 'register.employee', 'register.date', 'register.hours', 'register.note',
  'register.plan.title', 'register.plan.deduct', 'register.plan.untouched',
  'register.available', 'register.plan.expiry', 'register.footer',
  'register.error.precision', 'register.error.insufficient',
  'action.confirmRegister',
] as const

/** 撤销弹窗组。 */
const REVOKE_DIALOG_KEYS = ['revoke.title', 'revoke.desc', 'revoke.reason', 'revoke.confirm'] as const

/** 通知组（导入之外的三键 + notice.imported）。 */
const NOTICE_KEYS = [
  'notice.imported', 'notice.registered', 'notice.revoked', 'notice.exported',
] as const

/** 操作记录组（实体类型 5 + §2.13 的 9 个 action 逐字为键 + 列与展开文案）。 */
const AUDIT_KEYS = [
  'audit.title',
  'audit.entity.employee', 'audit.entity.credit', 'audit.entity.role', 'audit.entity.usage', 'audit.entity.batch', 'audit.entity.export',
  'audit.action.batch.committed',
  'audit.action.credit.created',
  'audit.action.credit.updated',
  'audit.action.credit.voided',
  'audit.action.employee.created',
  'audit.action.employee.profile_updated',
  'audit.action.usage.registered',
  'audit.action.usage.revoked',
  'audit.action.export.generated',
  'audit.object', 'audit.before', 'audit.after', 'audit.empty',
] as const

/** `error.*` 全集（服务端 24 码 + 设备端 / kit 层 8 码，§3.4 清单逐字）。 */
const ERROR_KEYS = [
  'error.IMPORT_FILE_UNSUPPORTED', 'error.PAYLOAD_TOO_LARGE', 'error.IMPORT_EMPTY', 'error.IMPORT_HEADER_MISSING',
  'error.IMPORT_PARSE_FAILED', 'error.PREVIEW_NOT_FOUND', 'error.PREVIEW_EXPIRED', 'error.EMPLOYEE_NOT_FOUND',
  'error.BATCH_NOT_FOUND', 'error.HOURS_PRECISION_INVALID', 'error.INSUFFICIENT_BALANCE', 'error.USAGE_NOT_FOUND',
  'error.USAGE_ALREADY_REVOKED', 'error.CONCURRENT_MODIFICATION', 'error.EXPORT_TOO_LARGE',
  'error.INVALID_IDEMPOTENCY_KEY', 'error.IDEMPOTENCY_CONFLICT', 'error.IDEMPOTENCY_IN_PROGRESS',
  'error.IDEMPOTENCY_OUTCOME_UNKNOWN', 'error.CONFIRMATION_REQUIRED', 'error.VALIDATION_ERROR',
  'error.INTERNAL_ERROR', 'error.TIMEOUT', 'error.NETWORK',
  'error.HR_ROUTE_INVALID_REQUEST', 'error.HR_ROUTE_PAYLOAD_TOO_LARGE', 'error.HR_ROUTE_REFUSED',
  'error.HR_TOOL_UNAVAILABLE', 'error.method_not_allowed', 'error.forbidden', 'error.unknown_action',
  'error.host_unreachable',
] as const

/** §3.4 清单 = 词典全集。 */
const FULL_KEYSET = [
  ...SHELL_KEYS,
  ...IMPORT_PAGE_KEYS,
  ...LEDGER_PAGE_KEYS,
  ...COLUMN_KEYS,
  ...TAG_KEYS,
  ...PAGER_KEYS,
  ...REGISTER_DIALOG_KEYS,
  ...REVOKE_DIALOG_KEYS,
  ...NOTICE_KEYS,
  ...AUDIT_KEYS,
  ...ERROR_KEYS,
] as const

/** 期望的占位符集合（键 → tokens；只列带占位符的键，其余必须无占位符）。 */
const PLACEHOLDER_EXPECTATIONS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'header.status.imported': ['period'],
  'header.status.updated': ['time'],
  'rule.note': ['days'],
  'rule.TRANSITION_2026.full': ['cutoff', 'fixedDate'],
  'rule.ROLLING_3M.full': ['cutoff', 'months'],
  'import.drop.rows': ['count'],
  'import.drop.meta': ['encoding', 'headerRow', 'period', 'range'],
  'import.kpi.new.foot': ['hours', 'rule'],
  'import.kpi.skipped.foot': ['cancelled', 'pending', 'rejected'],
  'import.skipped.truncated': ['count'],
  'import.anomaly.truncated': ['count'],
  'import.rounded.truncated': ['count'],
  'import.commit.note': ['count', 'created', 'renamed', 'rule'],
  'import.commit.rounded': ['count'],
  'action.confirmImport': ['count'],
  'kpi.available.foot': ['asOf', 'headcount'],
  'kpi.expiring.foot': ['ratio'],
  'kpi.monthNew.foot': ['credits'],
  'kpi.used.foot': ['count', 'revoked'],
  'ledger.totalRow': ['headcount'],
  'ledger.nearestDays': ['days'],
  'pager.info': ['page', 'pages', 'total'],
  'register.available': ['hours'],
  'register.plan.deduct': ['hours', 'remaining'],
  'register.plan.untouched': ['remaining'],
  'register.plan.expiry': ['date'],
  'register.footer': ['balance'],
  'register.error.insufficient': ['available'],
  'revoke.desc': ['date', 'employee', 'hours'],
  'notice.imported': ['count'],
  'notice.registered': ['balance', 'hours'],
  'notice.revoked': ['balance', 'hours'],
  'notice.exported': ['fileName', 'rows'],
})

describe('词典键集（zh 为事实源，与 §3.4 清单逐字对账）', () => {
  it('NS 固定为 yootun.hrWorkbench', () => {
    expect(NS).toBe('yootun.hrWorkbench')
  })

  it('zh 键集与 §3.4 全清单 + 补键逐字相等（无缺漏、无冗余）', () => {
    expect(Object.keys(zh).sort()).toEqual([...FULL_KEYSET].sort())
  })

  it('en 与 zh 键集完全一致', () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort())
  })

  it('en 与 zh 每键占位符一致，且与期望清单一致', () => {
    for (const key of Object.keys(zh) as Array<keyof typeof zh>) {
      const zhPlaceholders = placeholdersOf(zh[key])
      expect(placeholdersOf(en[key]), `en 占位符不一致: ${key}`).toEqual(zhPlaceholders)
      const expected = PLACEHOLDER_EXPECTATIONS[key] ?? []
      expect(zhPlaceholders, `占位符与契约不一致: ${key}`).toEqual([...expected].sort())
    }
  })

  it('文案非空（防止占位字符串漏填）', () => {
    for (const key of Object.keys(zh) as Array<keyof typeof zh>) {
      expect(zh[key].length).toBeGreaterThan(0)
      expect(en[key].length).toBeGreaterThan(0)
    }
  })

  it('清单外的临时占位键 placeholder.pending 已删除（台账页落地）', () => {
    expect('placeholder.pending' in zh).toBe(false)
    expect('placeholder.pending' in en).toBe(false)
  })

  it('设备端码 HR_ROUTE_UNKNOWN_ACTION 不设键（kit 分发层先拦、不可达）', () => {
    expect('error.HR_ROUTE_UNKNOWN_ACTION' in zh).toBe(false)
    expect('error.HR_ROUTE_UNKNOWN_ACTION' in en).toBe(false)
  })
})
