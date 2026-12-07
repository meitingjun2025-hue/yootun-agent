/**
 * flows × kit 响应信封契约测试（不 mock api.ts，走真实 `createHostAction`）：
 * `hostAction` 返回 kit 响应信封（`status` 顶层、业务载荷在 `data` 键下），
 * 本测试用 `vi.stubGlobal('fetch', …)` 伪造信封形态报文，对 12 个 flow 逐一
 * 断言读取器拿到 `data` 下的值、请求路径与 action 名正确——拦住「mock 返回
 * 裸载荷导致测试全绿、真实链路读到空投影」的回归（2026-12-04 本机 web 联调
 * 缺陷）。另覆盖错误信封（稳定 reason + 受控 `detail`）与响应无 `data` 键
 * （落空投影不抛错）。
 * 运行：`pnpm --filter @yootun/dsh-hr-workbench test`（vitest 段）。
 */
// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HostActionError } from '@yootun/dsh-client-ui-kit/src/host-action.ts'
import {
  checkImportFile, commitImport, fetchAudit, fetchLedger, fetchSummary, fetchUsage, listBatches, listEmployees,
  previewImport, registerUsage, registerUsageDryRun, revokeUsage, runExport,
} from '../../src/client/flows.ts'
import { auditEntityKey } from '../../src/client/format.ts'
import { en, zh } from '../../src/client/locales.ts'

/** 下一响应体（逐用例设置；信封形态）。 */
let nextBody: Record<string, unknown>

const fetchMock = vi.fn(async (...[_path, _init]: [string, RequestInit]) =>
  new Response(JSON.stringify(nextBody), { status: 200, headers: { 'content-type': 'application/json' } }))

beforeEach(() => {
  nextBody = { status: 'ready', data: {} }
  fetchMock.mockClear()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

/** 最近一次请求（路径 + 信封请求体 `{ action, ...args }`）。 */
function lastRequest(): { path: string; body: Record<string, unknown> } {
  const call = fetchMock.mock.calls[fetchMock.mock.calls.length - 1]
  if (call === undefined) throw new Error('fetch 应已被调用')
  const [path, init] = call
  return { path, body: JSON.parse(String(init?.body)) as Record<string, unknown> }
}

/**
 * 断言 `run` 抛出携带稳定 `code` 的 HostActionError；`detail` 传入时断言受控
 * 说明原样透传，未传时断言 `detail` 键不存在。
 */
async function expectEnvelopeError(run: () => Promise<unknown>, code: string, detail?: string): Promise<void> {
  const error: unknown = await run().then(
    () => { throw new Error('应抛 HostActionError') },
    (thrown: unknown) => thrown,
  )
  expect(error).toBeInstanceOf(HostActionError)
  const actionError = error as HostActionError
  expect(actionError.code).toBe(code)
  if (detail === undefined) expect('detail' in actionError).toBe(false)
  else expect(actionError.detail).toBe(detail)
}

describe('12 个 flow 读取信封 data 载荷（契约）', () => {
  it('previewImport：previewToken / 六计数 / periodLabel 取自 data；请求走同源路径', async () => {
    nextBody = { status: 'ready', data: {
      previewToken: 'tok-9',
      format: { encoding: 'utf-8', delimiter: ',', headerRow: 1 },
      periodLabel: '2026-11-01 ~ 2026-11-30',
      counts: { total: 13, new: 11, updated: 0, reversed: 0, skipped: 2, duplicate: 0, anomaly: 0, rounded: 1 },
      newHoursTotal: 120.5,
      skippedRows: [{ rowNo: 13, approvalNo: '202611210108', applicantName: '刘洋', opinion: '审批人B信息有误，请修改' }],
      roundedRows: [{ rowNo: 7, approvalNo: '202611180104', applicantAccount: 'E005', applicantName: '刘洋', overtimeDate: '2026-11-19', hoursOriginal: 0.6, hours: 0.5, classification: 'new' }],
      roundedTruncated: true,
      warnings: [],
    } }
    const preview = await previewImport({ fileName: '加班2026.11.csv', fileBase64: 'Q1NW', periodLabel: null })
    expect(preview.previewToken).toBe('tok-9')
    expect(preview.counts).toEqual({ total: 13, new: 11, updated: 0, reversed: 0, skipped: 2, duplicate: 0, anomaly: 0, rounded: 1 })
    expect(preview.periodLabel).toBe('2026-11-01 ~ 2026-11-30')
    expect(preview.skippedRows[0]?.approvalNo).toBe('202611210108')
    // 取整行投影：原值 / 导入值逐字段收敛，classification 保留枚举值。
    expect(preview.roundedRows).toEqual([
      { rowNo: 7, approvalNo: '202611180104', applicantAccount: 'E005', applicantName: '刘洋', overtimeDate: '2026-11-19', hoursOriginal: 0.6, hours: 0.5, classification: 'new' },
    ])
    expect(preview.roundedTruncated).toBe(true)
    // 请求契约：同源路径 + action 名 + 载荷在请求体顶层（periodLabel null 不传）。
    expect(fetchMock).toHaveBeenCalledOnce()
    const first = fetchMock.mock.calls[0]
    if (first === undefined) throw new Error('fetch 应已被调用一次')
    const [path, init] = first
    expect(path).toBe('/api/desktop/yootun/hr-workbench')
    expect(init.method).toBe('POST')
    expect(JSON.parse(String(init.body))).toEqual({ action: 'import.preview', fileBase64: 'Q1NW', fileName: '加班2026.11.csv' })
  })

  it('commitImport：batchId 与 committed 计数取自 data', async () => {
    nextBody = { status: 'ready', data: {
      batchId: 'batch-7',
      committed: { creditsCreated: 11, creditsUpdated: 0, creditsVoided: 0, employeesCreated: 8, employeesRenamed: 1 },
      conflicts: [],
      idempotentReplay: false,
    } }
    const commit = await commitImport('tok-9')
    expect(commit.batchId).toBe('batch-7')
    expect(commit.committed.creditsCreated).toBe(11)
    expect(lastRequest().body.action).toBe('import.commit')
  })

  it('listBatches：items 与 total 取自 data', async () => {
    nextBody = { status: 'ready', data: {
      items: [{ batchId: 'b1', fileName: '加班.csv', periodLabel: '2026-11', counts: { total: 13, new: 11 }, actorId: 'unknown', committedAt: '2026-12-04T02:20:00Z' }],
      total: 1, page: 1, pageSize: 20,
    } }
    const batches = await listBatches(1)
    expect(batches.total).toBe(1)
    expect(batches.items).toHaveLength(1)
    expect(batches.items[0]?.batchId).toBe('b1')
    expect(lastRequest().body.action).toBe('import.batches.list')
  })

  it('listEmployees：员工行取自 data', async () => {
    nextBody = { status: 'ready', data: { items: [
      { employeeId: 'e4', account: 'E004', displayName: '周明', realName: null, department: '市场部', availableHours: 37.5 },
    ] } }
    const employees = await listEmployees(null)
    expect(employees).toHaveLength(1)
    expect(employees[0]?.employeeId).toBe('e4')
    expect(employees[0]?.availableHours).toBe(37.5)
    expect(lastRequest().body.action).toBe('employee.list')
  })

  it('fetchSummary：KPI 五项取自 data.kpi', async () => {
    nextBody = { status: 'ready', data: {
      items: [],
      kpi: { availableHours: 56.5, expiring30dHours: 56.5, expiredUnusedHours: 0, monthNewHours: 120.5, monthNewCredits: 11, registeredHours: 4, registeredCount: 1, revokedCount: 0 },
      asOf: '2026-12-04',
    } }
    const summary = await fetchSummary({ sortBy: 'balance', sortOrder: 'desc' })
    expect(summary.kpi.availableHours).toBe(56.5)
    expect(summary.kpi.expiring30dHours).toBe(56.5)
    expect(summary.kpi.monthNewHours).toBe(120.5)
    expect(summary.kpi.monthNewCredits).toBe(11)
    expect(summary.kpi.registeredHours).toBe(4)
    expect(lastRequest().body.action).toBe('summary.list')
  })

  it('fetchLedger：逐笔行与 total 取自 data', async () => {
    nextBody = { status: 'ready', data: {
      items: [{ creditId: 'c1', employee: { employeeId: 'e4', account: 'E004', displayName: '周明' }, approvalNo: '202611020113', hoursGranted: 16.5, hoursUsed: 4, hoursRemaining: 12.5, expiryDate: '2026-12-31', status: 'active', ruleCode: 'TRANSITION_2026' }],
      total: 34, page: 2, pageSize: 50, asOf: '2026-12-04',
    } }
    const ledger = await fetchLedger({ page: 2 })
    expect(ledger.total).toBe(34)
    expect(ledger.items[0]?.creditId).toBe('c1')
    expect(ledger.items[0]?.status).toBe('active')
    expect(ledger.items[0]?.hoursRemaining).toBe(12.5)
    expect(lastRequest().body.action).toBe('ledger.list')
  })

  it('fetchUsage：使用行与 total 取自 data', async () => {
    nextBody = { status: 'ready', data: {
      items: [{ usageId: 'u1', employee: { employeeId: 'e4', account: 'E004', displayName: '周明' }, usageDate: '2026-12-10', hours: 4, status: 'active', allocations: [{ creditId: 'c1', hours: 4, orphaned: false }] }],
      total: 7, page: 1, pageSize: 50,
    } }
    const usage = await fetchUsage({ page: 1 })
    expect(usage.total).toBe(7)
    expect(usage.items[0]?.usageId).toBe('u1')
    expect(usage.items[0]?.hours).toBe(4)
    expect(lastRequest().body.action).toBe('usage.list')
  })

  it('registerUsageDryRun：allocations 的扣减与 remainingAfter 取自 data', async () => {
    nextBody = { status: 'ready', data: {
      usageId: null, dryRun: true,
      allocations: [{ creditId: 'c1', approvalNo: '202611020113', overtimeDate: '2026-10-31', expiryDate: '2026-12-31', hours: 4, remainingAfter: 8.5 }],
      balanceAfter: 8.5, idempotentReplay: false,
    } }
    const plan = await registerUsageDryRun({ employeeId: 'e4', usageDate: '2026-12-10', hours: 4, note: null })
    expect(plan.dryRun).toBe(true)
    expect(plan.allocations[0]?.hours).toBe(4)
    expect(plan.allocations[0]?.remainingAfter).toBe(8.5)
    expect(plan.balanceAfter).toBe(8.5)
    expect(lastRequest().body.action).toBe('usage.register')
  })

  it('registerUsage：usageId 与幂等重放标记取自 data', async () => {
    nextBody = { status: 'ready', data: { usageId: 'u9', dryRun: false, allocations: [], balanceAfter: 29.5, idempotentReplay: true } }
    const receipt = await registerUsage({ employeeId: 'e4', usageDate: '2026-12-10', hours: 4, note: null }, 'hr:comptime:usage:e4:abc')
    expect(receipt.usageId).toBe('u9')
    expect(receipt.idempotentReplay).toBe(true)
    expect(lastRequest().body.action).toBe('usage.register')
  })

  it('revokeUsage：restored 回加行取自 data', async () => {
    nextBody = { status: 'ready', data: {
      usageId: 'u1',
      restored: [{ creditId: 'c1', approvalNo: '202611020113', hours: 4, remainingAfter: 16.5, skipped: false, reason: null }],
      balanceAfter: 16.5, idempotentReplay: false,
    } }
    const revoke = await revokeUsage('u1', '误登记，撤销', 'hr:comptime:revoke:u1:abc')
    expect(revoke.usageId).toBe('u1')
    expect(revoke.restored[0]?.hours).toBe(4)
    expect(revoke.restored[0]?.remainingAfter).toBe(16.5)
    expect(revoke.balanceAfter).toBe(16.5)
    expect(lastRequest().body.action).toBe('usage.revoke')
  })

  it('runExport：fileName / blobBase64 / rowCount 取自 data', async () => {
    nextBody = { status: 'ready', data: {
      fileName: '调休余额表_2026-12-04.xlsx',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      blobBase64: 'UEsDBBQ', rowCount: 8,
    } }
    const exported = await runExport({ kind: 'summary' })
    expect(exported.fileName).toBe('调休余额表_2026-12-04.xlsx')
    expect(exported.blobBase64).toBe('UEsDBBQ')
    expect(exported.rowCount).toBe(8)
    expect(lastRequest().body.action).toBe('export')
  })

  it('fetchAudit：审计行与 total 取自 data', async () => {
    nextBody = { status: 'ready', data: {
      items: [{ entityType: 'credit', entityId: 'credit-9f2', action: 'credit.voided', actorId: 'member-001', before: { status: 'active' }, after: { status: 'voided' }, createdAt: '2026-12-04T02:20:00Z', batchId: 'batch-1' }],
      total: 3,
    } }
    const audit = await fetchAudit(1)
    expect(audit.total).toBe(3)
    expect(audit.items[0]?.entityType).toBe('credit')
    expect(audit.items[0]?.action).toBe('credit.voided')
    expect(lastRequest().body.action).toBe('audit.list')
  })

  it('fetchAudit 保留 role 实体，词典键与 zh / en 文案在位', async () => {
    nextBody = { status: 'ready', data: {
      items: [{ entityType: 'role', entityId: 'role-1', action: 'role.created', actorId: 'member-001', before: null, after: { code: 'admin' }, createdAt: '2026-12-07T10:00:00Z', batchId: null }],
      total: 1,
    } }
    const audit = await fetchAudit(1)
    expect(audit.items[0]?.entityType).toBe('role')
    expect(auditEntityKey('role')).toBe('audit.entity.role')
    expect(zh['audit.entity.role']).toBe('角色')
    expect(en['audit.entity.role']).toBe('Role')
  })
})

/** 每个 flow 一条错误信封用例：reason 语义取各 action 的真实稳定码。 */
interface ErrorCase { readonly name: string; readonly code: string; readonly detail?: string; readonly run: () => Promise<unknown> }

const errorCases: ErrorCase[] = [
  { name: 'previewImport', code: 'IMPORT_HEADER_MISSING', run: () => previewImport({ fileName: 'a.csv', fileBase64: 'Q1NW', periodLabel: null }) },
  { name: 'commitImport', code: 'PREVIEW_EXPIRED', run: () => commitImport('tok-9') },
  { name: 'listBatches', code: 'INTERNAL_ERROR', run: () => listBatches(1) },
  { name: 'listEmployees', code: 'INTERNAL_ERROR', run: () => listEmployees(null) },
  { name: 'fetchSummary', code: 'INTERNAL_ERROR', run: () => fetchSummary({ sortBy: 'balance', sortOrder: 'desc' }) },
  { name: 'fetchLedger', code: 'INTERNAL_ERROR', run: () => fetchLedger({ page: 1 }) },
  { name: 'fetchUsage', code: 'INTERNAL_ERROR', run: () => fetchUsage({ page: 1 }) },
  { name: 'registerUsageDryRun', code: 'INSUFFICIENT_BALANCE', detail: '可用余额 37.5 小时，不足以扣减 40 小时', run: () => registerUsageDryRun({ employeeId: 'e4', usageDate: '2026-12-10', hours: 40, note: null }) },
  { name: 'registerUsage', code: 'CONCURRENT_MODIFICATION', run: () => registerUsage({ employeeId: 'e4', usageDate: '2026-12-10', hours: 4, note: null }, 'hr:comptime:usage:e4:abc') },
  { name: 'revokeUsage', code: 'USAGE_ALREADY_REVOKED', run: () => revokeUsage('u1', '误登记', 'hr:comptime:revoke:u1:abc') },
  { name: 'runExport', code: 'EXPORT_TOO_LARGE', detail: '行数 6200 超过上限 5000', run: () => runExport({ kind: 'summary' }) },
  { name: 'fetchAudit', code: 'INTERNAL_ERROR', run: () => fetchAudit(1) },
]

describe('错误信封以稳定 reason 抛 HostActionError（契约）', () => {
  it.each(errorCases)('$name：$code 抛出且 detail 受控', async ({ code, detail, run }) => {
    nextBody = { status: 'error', reason: code, ...(detail === undefined ? {} : { detail }) }
    await expectEnvelopeError(run, code, detail)
  })
})

describe('响应无 data 键（契约）', () => {
  it('信封缺 data：previewImport 落空投影（null / 0 / 空集合）而不抛错', async () => {
    nextBody = { status: 'ready' }
    const preview = await previewImport({ fileName: 'a.csv', fileBase64: 'Q1NW', periodLabel: null })
    expect(preview.previewToken).toBeNull()
    expect(preview.periodLabel).toBeNull()
    expect(preview.counts).toEqual({ total: 0, new: 0, updated: 0, reversed: 0, skipped: 0, duplicate: 0, anomaly: 0, rounded: 0 })
    expect(preview.skippedRows).toEqual([])
    expect(preview.anomalyRows).toEqual([])
    expect(preview.roundedRows).toEqual([])
    expect(preview.roundedTruncated).toBe(false)
    expect(preview.warnings).toEqual([])
  })
})

describe('checkImportFile 发前校验（扩展名大小写不敏感 .xlsx / .csv，§2.6 同口径）', () => {
  it.each([
    ['加班2026.11.01-2026.11.30.xlsx'],
    ['加班2026.11.01-2026.11.30.XLSX'],
    ['加班2026.11.01-2026.11.30.csv'],
    ['加班2026.11.01-2026.11.30.CSV'],
  ])('%s 放行', fileName => {
    expect(checkImportFile(fileName, 6891)).toEqual({ kind: 'ok' })
  })

  it.each([
    ['加班2026.11.01-2026.11.30.xls'],
    ['导出记录.txt'],
    ['无扩展名'],
  ])('%s 拒绝 IMPORT_FILE_UNSUPPORTED', fileName => {
    expect(checkImportFile(fileName, 6891)).toEqual({ kind: 'rejected', code: 'IMPORT_FILE_UNSUPPORTED' })
  })
})
