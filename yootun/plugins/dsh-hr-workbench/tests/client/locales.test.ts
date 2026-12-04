/**
 * 词典测试（jsdom 无关，纯键集断言）：zh / en 键集完全一致、占位符集合一致；
 * 骨架外壳键组、6a 导入页用到的键组（导入页 / 列名导入页子集 / 规则 / 通知）
 * 与 `error.*` 全集（服务端 24 码 + 设备端 / kit 层 8 码）机械在位。与实施单
 * §3.4 全量键清单的对账断言随 6b 补齐台账页词典后启用。
 * 运行：`pnpm --filter @yootun/dsh-hr-workbench test`（vitest 段）。
 */
// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { NS, en, zh } from '../../src/client/locales.ts'

/** 抽取一个文案里的 {token} 占位符集合。 */
function placeholdersOf(text: string): string[] {
  return [...text.matchAll(/\{(\w+)\}/gu)].map(match => match[1] ?? '').sort()
}

/** §2.5 的 9 个行级 reasonCode（异常行主文案键，逐字展开）。 */
const ANOMALY_REASON_CODES = [
  'APPROVAL_NO_EMPTY', 'ACCOUNT_EMPTY', 'HOURS_UNPARSABLE', 'HOURS_PRECISION', 'DATETIME_UNPARSABLE',
  'STATUS_UNKNOWN', 'APPROVAL_NO_CONFLICT', 'HOURS_REDUCED_BELOW_USED', 'APPROVAL_NO_REVIVED',
] as const

/** 6a 导入页用到的键（§3.4「导入页」「列名」「规则」「通知」四组的本步子集）。 */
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
  ...ANOMALY_REASON_CODES.map(code => `import.anomaly.reason.${code}`),
  'import.anomaly.empty', 'import.anomaly.emptyHint',
  'import.commit.note', 'action.confirmImport',
  'import.batches.title', 'import.batches.desc', 'import.batches.empty',
  'column.employee', 'column.approvalNo', 'column.overtimeDate', 'column.hours', 'column.status', 'column.opinion',
  'column.batchTime', 'column.batchFile', 'column.batchPeriod', 'column.batchRange',
  'column.batchRead', 'column.batchWritten', 'column.batchSkipped', 'column.actor',
  'notice.imported',
] as const

/** `error.*` 全集（服务端 24 码 + 设备端 / kit 层 8 码，§3.4 清单逐字）。 */
const ERROR_CODES = [
  'IMPORT_FILE_UNSUPPORTED', 'PAYLOAD_TOO_LARGE', 'IMPORT_EMPTY', 'IMPORT_HEADER_MISSING',
  'IMPORT_PARSE_FAILED', 'PREVIEW_NOT_FOUND', 'PREVIEW_EXPIRED', 'EMPLOYEE_NOT_FOUND', 'BATCH_NOT_FOUND',
  'HOURS_PRECISION_INVALID', 'INSUFFICIENT_BALANCE', 'USAGE_NOT_FOUND', 'USAGE_ALREADY_REVOKED',
  'CONCURRENT_MODIFICATION', 'EXPORT_TOO_LARGE', 'INVALID_IDEMPOTENCY_KEY', 'IDEMPOTENCY_CONFLICT',
  'IDEMPOTENCY_IN_PROGRESS', 'IDEMPOTENCY_OUTCOME_UNKNOWN', 'CONFIRMATION_REQUIRED',
  'VALIDATION_ERROR', 'INTERNAL_ERROR', 'TIMEOUT', 'NETWORK',
  'HR_ROUTE_INVALID_REQUEST', 'HR_ROUTE_PAYLOAD_TOO_LARGE', 'HR_ROUTE_REFUSED', 'HR_TOOL_UNAVAILABLE',
  'method_not_allowed', 'forbidden', 'unknown_action', 'host_unreachable',
] as const

describe('词典键集（zh 为事实源，en 全量同步）', () => {
  it('NS 固定为 yootun.hrWorkbench', () => {
    expect(NS).toBe('yootun.hrWorkbench')
  })

  it('en 与 zh 键集完全一致', () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort())
  })

  it('en 与 zh 每键占位符一致', () => {
    for (const key of Object.keys(zh) as Array<keyof typeof zh>) {
      expect(placeholdersOf(en[key]), `占位符不一致: ${key}`).toEqual(placeholdersOf(zh[key]))
    }
  })

  it('文案非空（防止占位字符串漏填）', () => {
    for (const key of Object.keys(zh) as Array<keyof typeof zh>) {
      expect(zh[key].length).toBeGreaterThan(0)
      expect(en[key].length).toBeGreaterThan(0)
    }
  })

  it('骨架单元外壳键组在位（panel / 两页签 / subtitle / 状态行 / action 组）', () => {
    for (const key of [
      'panel', 'tab.import', 'tab.ledger', 'header.subtitle',
      'header.status.imported', 'header.status.updated', 'action.refresh',
      'action.export', 'action.export.summary', 'action.export.ledger',
      'action.register', 'action.cancel', 'action.revoke', 'action.audit',
    ] as const) {
      expect(key in zh, `缺外壳键 ${key}`).toBe(true)
    }
  })

  it('6a 导入页键组在位（步骤及描述 / 提醒 / 拖放 / 六计数及 foot / 跳过与异常 / 行级原因 / 确认 / 导入记录 / 列名 / 规则 / 通知）', () => {
    for (const key of IMPORT_PAGE_KEYS) {
      expect(key in zh, `缺导入页键 ${key}`).toBe(true)
      expect(key in en, `en 缺导入页键 ${key}`).toBe(true)
    }
  })

  it('error.* 全集在位（服务端 24 码 + 设备端 / kit 层 8 码，逐字键名）', () => {
    for (const code of ERROR_CODES) {
      expect(`error.${code}` in zh, `缺 error.${code}`).toBe(true)
      expect(`error.${code}` in en, `en 缺 error.${code}`).toBe(true)
    }
    // 设备端码 HR_ROUTE_UNKNOWN_ACTION 在完整链路被 kit 分发层先拦、不可达，不设键。
    expect('error.HR_ROUTE_UNKNOWN_ACTION' in zh).toBe(false)
    expect('error.HR_ROUTE_UNKNOWN_ACTION' in en).toBe(false)
  })

  it('规则全文与确认说明的占位符与契约值对齐（expiryRules 驱动，无前端硬编码配置值）', () => {
    expect(placeholdersOf(zh['rule.note'])).toEqual(['days'])
    expect(placeholdersOf(zh['rule.TRANSITION_2026.full'])).toEqual(['cutoff', 'fixedDate'])
    expect(placeholdersOf(zh['rule.ROLLING_3M.full'])).toEqual(['cutoff', 'months'])
    expect(placeholdersOf(zh['header.status.imported'])).toEqual(['period'])
    expect(placeholdersOf(zh['header.status.updated'])).toEqual(['time'])
    expect(placeholdersOf(zh['import.drop.meta'])).toEqual(['encoding', 'headerRow', 'period', 'range'])
    expect(placeholdersOf(zh['import.drop.rows'])).toEqual(['count'])
    expect(placeholdersOf(zh['import.skipped.truncated'])).toEqual(['count'])
    expect(placeholdersOf(zh['import.anomaly.truncated'])).toEqual(['count'])
    expect(placeholdersOf(zh['import.kpi.skipped.foot'])).toEqual(['cancelled', 'pending', 'rejected'])
    expect(placeholdersOf(zh['import.commit.note'])).toEqual(['count', 'created', 'renamed', 'rule'])
  })
})
