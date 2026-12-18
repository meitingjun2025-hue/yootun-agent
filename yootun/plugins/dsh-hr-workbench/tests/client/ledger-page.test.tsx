/**
 * 调休台账页测试（hr-comptime-ledger 实施单 §5.1；jsdom，整页底盘同
 * workbench-page.test.tsx，hostAction 以 vi.mock 替换）：KPI 五项取自
 * `summary.list` 的 `kpi`、余额概览合计 = KPI、逐笔明细含规则列（outline
 * Tag + title 全文）、使用记录空态与行内「撤销」、搜索进三类请求而状态 /
 * 到期 chip 只进 ledger 请求、筛选变化重置明细分页、导出携带当前筛选。
 * 载荷按实施单 §2.4 出参形态构造；搜索防抖 300ms 用真实定时器 + waitFor。
 * 运行：`pnpm --filter @yootun/dsh-hr-workbench test`（vitest 段）。
 */
// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WorkbenchPage } from '../../src/client/WorkbenchPage.tsx'
import type { WorkbenchPageProps } from '../../src/client/WorkbenchPage.tsx'
import { en } from '../../src/client/locales.ts'
import css from '../../src/client/workbench.module.css'

const apiMock = vi.hoisted(() => ({ hostAction: vi.fn() }))

vi.mock('../../src/client/api.ts', () => ({
  hostAction: async (action: string, args?: Record<string, unknown>) => ({ status: 'ready', data: await apiMock.hostAction(action, args) }),
}))

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

beforeEach(() => {
  apiMock.hostAction.mockReset()
})

const t = (key: keyof typeof en, values?: Record<string, string | number>): string => {
  const text = en[key] ?? key
  if (values === undefined) return text
  return text.replace(/\{(\w+)\}/gu, (_match, token: string) => String(values[token] ?? `{${token}}`))
}

/** locale 座位假件：快照对象只建一次（引用稳定）；en 口径。 */
const localeSnapshot = { active: 'en' }
const locale = {
  subscribe: () => () => undefined,
  getSnapshot: () => localeSnapshot,
}

const props: WorkbenchPageProps = { t, locale }

/** summary.list 载荷（两行余额概览 + kpi 与 items 合计同口径，§2.4 形态）。 */
const summaryPayload = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  items: [
    { employee: { employeeId: 'e4', account: 'E004', displayName: '周明', realName: null, department: '市场部' }, availableHours: 37.5, expiring30dHours: 37.5, expiredUnusedHours: 0, nearestExpiry: '2026-12-31', nearestDays: 27 },
    { employee: { employeeId: 'e2', account: 'E002', displayName: '李强', realName: null, department: '客户服务部' }, availableHours: 19, expiring30dHours: 19, expiredUnusedHours: 0, nearestExpiry: '2026-12-31', nearestDays: 27 },
  ],
  kpi: { availableHours: 56.5, expiring30dHours: 56.5, expiredUnusedHours: 0, monthNewHours: 120.5, monthNewCredits: 11, registeredHours: 4, registeredCount: 1, revokedCount: 0 },
  asOf: '2026-12-04',
  expiryRules: { transitionCutoff: '2026-11-30', transitionFixedDate: '2026-12-31', rollingMonths: 3, expiringWindowDays: 30 },
  ...overrides,
})

/** 逐笔明细行（§2.4 形态；字段可覆盖）。 */
const ledgerRow = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  creditId: 'c1',
  employee: { employeeId: 'e4', account: 'E004', displayName: '周明' },
  approvalNo: '202611020113',
  applicantNameSnapshot: '周明',
  reason: '阶段加班汇总',
  overtimeType: '工作日',
  overtimeDate: '2026-10-25',
  hoursGranted: 16.5,
  hoursUsed: 0,
  hoursVoided: 0,
  hoursRemaining: 16.5,
  expiryDate: '2026-12-31',
  daysRemaining: 27,
  status: 'expiring',
  ruleCode: 'TRANSITION_2026',
  conflict: false,
  ...overrides,
})

const ledgerPayload = (items: unknown[] = [], overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  items,
  total: items.length,
  page: 1,
  pageSize: 50,
  asOf: '2026-12-04',
  ...overrides,
})

const usagePayload = (items: unknown[] = [], overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  items,
  total: items.length,
  page: 1,
  pageSize: 50,
  ...overrides,
})

/** 使用记录行（§2.4 形态）。 */
const usageRow = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  usageId: 'u1',
  employee: { employeeId: 'e4', account: 'E004', displayName: '周明' },
  usageDate: '2026-12-10',
  hours: 4,
  note: '下午调休',
  status: 'active',
  revokedAt: null,
  actorId: 'unknown',
  allocations: [{ creditId: 'c1', approvalNo: '202611020113', hours: 4, orphaned: false }],
  ...overrides,
})

/** mock 台账三类 + 员工目录 + 导出（逐 action 分发）。 */
function mockLedgerChain(overrides: { summary?: unknown; ledger?: unknown; usage?: unknown; employees?: unknown; export?: unknown } = {}): void {
  apiMock.hostAction.mockImplementation(async (action: string) => {
    if (action === 'summary.list') return overrides.summary ?? summaryPayload()
    if (action === 'ledger.list') return overrides.ledger ?? ledgerPayload()
    if (action === 'usage.list') return overrides.usage ?? usagePayload()
    if (action === 'employee.list') return overrides.employees ?? { items: [] }
    if (action === 'export') return overrides.export ?? { fileName: 'f.xlsx', mimeType: 'application/octet-stream', blobBase64: btoa('PK'), rowCount: 1 }
    throw new Error(`unexpected action ${action}`)
  })
}

/** 切到台账页签并等三类请求落定。 */
async function openLedger(): Promise<void> {
  render(<WorkbenchPage {...props} />)
  const tabs = screen.getAllByRole('tab').filter(tab => tab.closest('[role="tablist"]')?.getAttribute('aria-label') === en.panel)
  fireEvent.click(tabs[1]!)
  await screen.findByPlaceholderText(en['filter.search'])
  await vi.waitFor(() => expect(apiMock.hostAction.mock.calls.filter(([action]) => action === 'usage.list').length).toBeGreaterThan(0))
}

/** KPI 卡值断言（标签 → 当卡值；KPI 卡是 section，与 DataCard 区分）。 */
function kpiValue(label: string): string {
  const heading = screen.getAllByText(label).find(element => element.closest('section')?.querySelector('span[class*="value"]') !== null)
  if (heading === undefined) throw new Error(`KPI 卡缺失: ${label}`)
  const value = heading.closest('section')?.querySelector('span[class*="value"]')
  return value?.textContent ?? ''
}

/** 某类请求最近一次的参数。 */
function lastArgs(action: string): Record<string, unknown> {
  const calls = apiMock.hostAction.mock.calls.filter(([name]) => name === action)
  const last = calls[calls.length - 1]
  return (last?.[1] ?? {}) as Record<string, unknown>
}

describe('调休台账页（单元 6b，实施单 §5.1）', () => {
  it('KPI 五项全部取自 summary.list 的 kpi；foot 文案按契约插值', async () => {
    mockLedgerChain()
    await openLedger()
    expect(kpiValue(t('kpi.available'))).toBe('56.5h')
    expect(kpiValue(t('kpi.expiring'))).toBe('56.5h')
    expect(kpiValue(t('kpi.expired'))).toBe('0.0h')
    expect(kpiValue(t('kpi.monthNew'))).toBe('120.5h')
    expect(kpiValue(t('kpi.used'))).toBe('4.0h')
    expect(screen.getByText(t('kpi.available.foot', { headcount: 2, asOf: '12-04' }))).not.toBeNull()
    expect(screen.getByText(t('kpi.expiring.foot', { ratio: '100%' }))).not.toBeNull()
    expect(screen.getByText(t('kpi.monthNew.foot', { credits: 11 }))).not.toBeNull()
    expect(screen.getByText(t('kpi.used.foot', { count: 1, revoked: 0 }))).not.toBeNull()
  })

  it('余额概览合计 = KPI（合计行数值与 KPI 卡同值），行内「登记」预置该员工', async () => {
    mockLedgerChain({ employees: { items: [{ employeeId: 'e4', account: 'E004', displayName: '周明', realName: null, department: '市场部', availableHours: 37.5 }] } })
    await openLedger()
    const table = screen.getAllByRole('region', { name: en['ledger.summary.title'] })[0]!
    expect(table.textContent).toContain('56.5')
    expect(table.textContent).toContain(t('ledger.totalRow', { headcount: 2 }))
    // 最近到期日列：MM-DD · N 天（短日期 + 天数）。
    expect(table.textContent).toContain('12-31')
    // 行内「登记」打开登记弹窗并预置员工（周明 · E004）。
    fireEvent.click(screen.getAllByRole('button', { name: t('action.registerRow') }).find(button => button.closest('table') !== null)!)
    expect(await screen.findByRole('dialog', { name: en['register.title'] })).not.toBeNull()
    expect(screen.getAllByText('周明 · E004').length).toBeGreaterThan(0)
  })

  it('逐笔明细含规则列：outline Tag 短名 + title 全文（expiryRules 插值）；状态标签', async () => {
    mockLedgerChain({ ledger: ledgerPayload([ledgerRow(), ledgerRow({ creditId: 'c2', status: 'voided', conflict: true, ruleCode: 'ROLLING_3M' })]) })
    await openLedger()
    const table = screen.getAllByRole('region', { name: en['ledger.detail.title'] })[0]!
    expect(table.textContent).toContain(en['column.rule'])
    // 规则短名 Tag + title 全文（summary 响应的 expiryRules 插值）。
    expect(table.textContent).toContain('Rule A')
    expect(screen.getByTitle(t('rule.TRANSITION_2026.full', { cutoff: '2026-11-30', fixedDate: '2026-12-31' }))).not.toBeNull()
    // 状态标签：即将到期 warning；作废且有使用 →「已作废 · 有使用」。
    const expiringTag = screen.getAllByText('Expiring soon').find(element => element.getAttribute('data-tone') === 'warning')
    expect(expiringTag).not.toBeNull()
    expect(screen.getByText(en['tag.voidedWithUsage'])).not.toBeNull()
    // 卡内脚注（auditNote）与表头 aria-sort="none"。
    expect(screen.getByText(en['ledger.auditNote'])).not.toBeNull()
    const headerCells = table.querySelectorAll('th[aria-sort="none"]')
    expect(headerCells.length).toBe(table.querySelectorAll('th').length)
    // 逐笔明细表列宽模型类：表格挂 ledgerTable；事由列表头与事由格带
    // reasonCol（事由列占据剩余宽度、格内省略号截断）。
    const detailTable = table.querySelector('table')
    expect(detailTable).not.toBeNull()
    expect(detailTable!.className).toContain(css.ledgerTable)
    const detailHeaders = [...detailTable!.querySelectorAll('thead th')]
    expect(detailHeaders[3]!.className).toContain(css.reasonCol)
    // 首行格按列序：员工 / 审批编号 / 加班日 / 事由 / 类型 / 获得 / 已用 /
    // 剩余 / 失效日 / 规则 / 天数 / 状态；加班日 / 类型 / 失效日 / 状态四格
    // 带不换行类（nowrapCell），事由格叠加 reasonCol。
    const detailCells = detailTable!.querySelectorAll('tbody tr:first-child td')
    expect(detailCells.length).toBe(12)
    expect(detailCells[2]!.className).toContain(css.nowrapCell)
    expect(detailCells[3]!.className).toContain(css.reasonCol)
    expect(detailCells[4]!.className).toContain(css.nowrapCell)
    expect(detailCells[8]!.className).toContain(css.nowrapCell)
    expect(detailCells[11]!.className).toContain(css.nowrapCell)
  })

  it('使用记录：空态文案；有行时呈状态标签与行内「撤销」', async () => {
    mockLedgerChain({ usage: usagePayload([]) })
    await openLedger()
    expect(screen.getByText(en['ledger.usage.empty'])).not.toBeNull()
    // 换有行载荷：行内「撤销」可见。
    apiMock.hostAction.mockImplementation(async (action: string) => {
      if (action === 'usage.list') return usagePayload([usageRow()])
      if (action === 'summary.list') return summaryPayload()
      if (action === 'ledger.list') return ledgerPayload()
      throw new Error(`unexpected action ${action}`)
    })
    fireEvent.change(screen.getByPlaceholderText(en['filter.search']), { target: { value: '周' } })
    await vi.waitFor(() => expect(lastArgs('usage.list').search).toBe('周'))
    expect(await screen.findByRole('button', { name: en['action.revoke'] })).not.toBeNull()
    expect(screen.getByText(en['tag.usageActive'])).not.toBeNull()
  })

  it('搜索同时进入 summary / ledger / usage 请求；状态 chip 只进入 ledger 请求', async () => {
    mockLedgerChain()
    await openLedger()
    fireEvent.change(screen.getByPlaceholderText(en['filter.search']), { target: { value: '周' } })
    await vi.waitFor(() => {
      expect(lastArgs('summary.list').search).toBe('周')
      expect(lastArgs('ledger.list').search).toBe('周')
      expect(lastArgs('usage.list').search).toBe('周')
    })
    // 状态 chip：选「即将到期」→ 只进 ledger 请求。
    fireEvent.click(screen.getByRole('button', { name: en['filter.status'] }))
    fireEvent.click(screen.getByRole('menuitem', { name: en['tag.expiring'] }))
    await vi.waitFor(() => expect(lastArgs('ledger.list').status).toBe('expiring'))
    expect(lastArgs('summary.list').status).toBeUndefined()
    expect(lastArgs('usage.list').status).toBeUndefined()
    expect(lastArgs('summary.list').search).toBe('周')
    // 清除 chip：状态回到全部，ledger 请求不再带 status。
    fireEvent.click(screen.getByRole('button', { name: t('filter.clearAll') }))
    await vi.waitFor(() => expect(lastArgs('ledger.list').status).toBeUndefined())
  })

  it('到期区间 chip 只进 ledger 请求；筛选变化重置明细分页', async () => {
    mockLedgerChain({ ledger: ledgerPayload([ledgerRow()], { total: 120 }) })
    await openLedger()
    // 翻到第 2 页（Pager next）→ page=2。
    fireEvent.click(screen.getAllByRole('button', { name: 'Next page' }).find(button => button.closest('[aria-label="' + en['ledger.detail.title'] + '"]') === null)!)
    await vi.waitFor(() => expect(lastArgs('ledger.list').page).toBe(2))
    // 到期区间：起止各填一个 → ledger 请求带 expiryFrom / expiryTo 且 page 重置 1。
    const dateInputs = screen.getAllByLabelText(`${en['filter.expiry']} ≤`)
    fireEvent.change(dateInputs[0]!, { target: { value: '2026-12-31' } })
    await vi.waitFor(() => {
      const args = lastArgs('ledger.list')
      expect(args.expiryTo).toBe('2026-12-31')
      expect(args.page).toBe(1)
    })
    expect(lastArgs('summary.list').expiryTo).toBeUndefined()
    expect(lastArgs('usage.list').expiryTo).toBeUndefined()
    // chip 呈现：到期 chip 带计数（当前筛选命中 total）与清除钮。
    expect(screen.getAllByText(`${en['filter.expiry']}：… ~ 2026-12-31`).length).toBeGreaterThan(0)
  })

  it('导出携带当前筛选：余额表只带 search，台账带 search / 状态 / 到期区间', async () => {
    const downloads = stubDownloads()
    mockLedgerChain()
    await openLedger()
    fireEvent.change(screen.getByPlaceholderText(en['filter.search']), { target: { value: '周' } })
    await vi.waitFor(() => expect(lastArgs('usage.list').search).toBe('周'))
    // 卡内「导出余额表」：只带 search。
    fireEvent.click(screen.getByRole('button', { name: en['action.export.summary'] }))
    await vi.waitFor(() => expect(lastArgs('export').kind).toBe('summary'))
    expect(lastArgs('export').search).toBe('周')
    expect(lastArgs('export').status).toBeUndefined()
    // 第一次导出完成（通知已发）再继续，避免 exporting 忙略第二次点击。
    await screen.findByText(t('notice.exported', { fileName: 'f.xlsx', rows: 1 }))
    // 选状态 chip 后卡内「导出台账」：带 search + status。
    fireEvent.click(screen.getByRole('button', { name: en['filter.status'] }))
    fireEvent.click(screen.getByRole('menuitem', { name: en['tag.expiring'] }))
    await vi.waitFor(() => expect(lastArgs('ledger.list').status).toBe('expiring'))
    fireEvent.click(screen.getByRole('button', { name: en['action.export.ledger'] }))
    await vi.waitFor(() => expect(lastArgs('export').kind).toBe('ledger'))
    expect(lastArgs('export').search).toBe('周')
    expect(lastArgs('export').status).toBe('expiring')
    // 导出成功通知（Toast）与下载。
    expect(await screen.findByText(t('notice.exported', { fileName: 'f.xlsx', rows: 1 }))).not.toBeNull()
    expect(downloads.count()).toBeGreaterThan(0)
    downloads.restore()
  })
})

/** jsdom 未实现 Blob URL：临时替换下载相关全局并记录 anchor 点击数。 */
function stubDownloads(): { count: () => number; restore: () => void } {
  let clicks = 0
  const originalCreate = URL.createObjectURL
  const originalRevoke = URL.revokeObjectURL
  const originalClick = HTMLAnchorElement.prototype.click
  Object.defineProperty(URL, 'createObjectURL', { value: () => 'blob:mock', configurable: true })
  Object.defineProperty(URL, 'revokeObjectURL', { value: () => undefined, configurable: true })
  HTMLAnchorElement.prototype.click = function click(): void {
    clicks += 1
  }
  return {
    count: () => clicks,
    restore: () => {
      Object.defineProperty(URL, 'createObjectURL', { value: originalCreate, configurable: true })
      Object.defineProperty(URL, 'revokeObjectURL', { value: originalRevoke, configurable: true })
      HTMLAnchorElement.prototype.click = originalClick
    },
  }
}
