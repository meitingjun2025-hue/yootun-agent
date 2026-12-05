/**
 * 使用记录卡测试（hr-comptime-ledger 实施单 §5.1；jsdom，整页底盘同
 * workbench-page.test.tsx，hostAction 以 vi.mock 替换）：使用记录行的列呈现
 * （员工 / 使用日 / 时长 / 备注 / 状态；操作人 actorId 列不在界面显示，
 * 载荷仍带该字段）、分页（pageSize 50 与 Pager 翻页、search 重置回第 1 页）。
 * 载荷按实施单 §2.4 usage_list 出参形态构造。
 * 运行：`pnpm --filter @yootun/dsh-hr-workbench test`（vitest 段）。
 */
// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WorkbenchPage } from '../../src/client/WorkbenchPage.tsx'
import type { WorkbenchPageProps } from '../../src/client/WorkbenchPage.tsx'
import { en } from '../../src/client/locales.ts'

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

/** 使用记录行（§2.4 形态）。 */
const usageRow = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  usageId: 'u1',
  employee: { employeeId: 'e4', account: 'E004', displayName: '周明' },
  usageDate: '2026-12-10',
  hours: 4,
  note: '下午调休',
  status: 'active',
  revokedAt: null,
  createdAt: '2026-12-10T03:20:00Z',
  actorId: 'member-001',
  allocations: [{ creditId: 'c1', approvalNo: '202611020113', hours: 4, orphaned: false }],
  ...overrides,
})

const usagePayload = (items: unknown[], overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  items, total: items.length, page: 1, pageSize: 50, ...overrides,
})

/** mock 台账三类；usage 可覆盖。 */
function mockChain(usage: unknown[] = [usageRow()], usageOverrides: Record<string, unknown> = {}): void {
  apiMock.hostAction.mockImplementation(async (action: string) => {
    if (action === 'usage.list') return usagePayload(usage, usageOverrides)
    if (action === 'summary.list') return { items: [], kpi: { availableHours: 0, expiring30dHours: 0, expiredUnusedHours: 0, monthNewHours: 0, monthNewCredits: 0, registeredHours: 4, registeredCount: 1, revokedCount: 0 }, asOf: '2026-12-04', expiryRules: { transitionCutoff: '2026-11-30', transitionFixedDate: '2026-12-31', rollingMonths: 3, expiringWindowDays: 30 } }
    if (action === 'ledger.list') return { items: [], total: 0, page: 1, pageSize: 50, asOf: '2026-12-04' }
    throw new Error(`unexpected action ${action}`)
  })
}

async function openLedger(): Promise<HTMLElement> {
  render(<WorkbenchPage {...props} />)
  const tabs = screen.getAllByRole('tab').filter(tab => tab.closest('[role="tablist"]')?.getAttribute('aria-label') === en.panel)
  fireEvent.click(tabs[1]!)
  const table = await screen.findByRole('region', { name: en['ledger.usage.title'] })
  return table as HTMLElement
}

/** 最近一次 usage.list 请求参数。 */
function lastUsageArgs(): Record<string, unknown> {
  const calls = apiMock.hostAction.mock.calls.filter(([action]) => action === 'usage.list')
  return (calls[calls.length - 1]?.[1] ?? {}) as Record<string, unknown>
}

describe('使用记录卡（单元 6b，实施单 §5.1）', () => {
  it('行呈现：员工（花名 + mono 账号）/ 使用日 / 时长 / 备注 / 状态与撤销入口；操作人列不显示', async () => {
    mockChain()
    const table = await openLedger()
    expect(table.textContent).toContain('周明')
    expect(table.textContent).toContain('E004')
    expect(table.textContent).toContain('2026-12-10')
    expect(table.textContent).toContain('下午调休')
    // 操作人（actorId）列不在界面显示：表头恰为 7 列且不含操作人（en「Actor」
    // 与 zh「操作人」都不出现），行内也不出现 member-001；
    // 登记时间列（createdAt → 上海时区 12-10 11:20）。
    const headers = [...table.querySelectorAll('thead th')].map(cell => cell.textContent ?? '')
    expect(headers).toEqual([
      en['column.employee'], en['column.usageDate'], en['column.hours'], en['column.note'],
      en['column.registeredAt'], en['column.status'], '',
    ])
    expect(headers).not.toContain('Actor')
    expect(headers).not.toContain('操作人')
    expect(table.textContent).not.toContain('member-001')
    expect(table.textContent).toContain('12-10 11:20')
    // 状态标签 + 行内撤销。
    expect(screen.getByText(en['tag.usageActive'])).not.toBeNull()
    expect(screen.getByRole('button', { name: en['action.revoke'] })).not.toBeNull()
    // pageSize 固定 50（工具缺省）。
    expect(lastUsageArgs().pageSize).toBe(50)
  })

  it('翻页与搜索重置：Next 发 page=2；输入搜索回到第 1 页并带 search', async () => {
    // total 51 → 2 页。
    mockChain([usageRow(), usageRow({ usageId: 'u2' })], { total: 51 })
    await openLedger()
    // 使用记录卡的 Next（区别于明细卡的 Next——明细 total=0 单页无 Next）。
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
    await vi.waitFor(() => expect(lastUsageArgs().page).toBe(2))
    fireEvent.change(screen.getByPlaceholderText(en['filter.search']), { target: { value: '周' } })
    await vi.waitFor(() => {
      const args = lastUsageArgs()
      expect(args.page).toBe(1)
      expect(args.search).toBe('周')
    })
  })

  it('备注缺失显示占位；撤销后行状态翻转为「已撤销」', async () => {
    mockChain([usageRow({ note: null })])
    await openLedger()
    const table = await screen.findByRole('region', { name: en['ledger.usage.title'] })
    expect(table.textContent).toContain('—')
    // 撤销成功 → reloadAll → 行 status=revoked（mock 翻转）。
    apiMock.hostAction.mockImplementation(async (action: string) => {
      if (action === 'usage.revoke') return { usageId: 'u1', restored: [], balanceAfter: 37.5, idempotentReplay: false }
      if (action === 'usage.list') return usagePayload([usageRow({ status: 'revoked', revokedAt: '2026-12-04T03:00:00Z' })])
      if (action === 'summary.list') return { items: [], kpi: { availableHours: 0, expiring30dHours: 0, expiredUnusedHours: 0, monthNewHours: 0, monthNewCredits: 0, registeredHours: 0, registeredCount: 0, revokedCount: 1 }, asOf: '2026-12-04', expiryRules: { transitionCutoff: '2026-11-30', transitionFixedDate: '2026-12-31', rollingMonths: 3, expiringWindowDays: 30 } }
      if (action === 'ledger.list') return { items: [], total: 0, page: 1, pageSize: 50, asOf: '2026-12-04' }
      throw new Error(`unexpected action ${action}`)
    })
    fireEvent.click(screen.getByRole('button', { name: en['action.revoke'] }))
    await screen.findByRole('dialog', { name: en['revoke.title'] })
    fireEvent.change(screen.getAllByRole('textbox').find(input => input.closest('[role="dialog"]') !== null)!, { target: { value: '误登记' } })
    fireEvent.click(screen.getByRole('button', { name: t('revoke.confirm') }))
    await vi.waitFor(() => expect(screen.getByText(en['tag.usageRevoked'])).not.toBeNull())
  })
})
