/**
 * 操作记录弹窗测试（hr-comptime-ledger 实施单 §5.1；jsdom，整页底盘同
 * workbench-page.test.tsx，hostAction 以 vi.mock 替换）：列取自 `audit.list`
 * （时间 / 操作人 / 操作 / 对象）、登记 action 与实体类型的词典文案、未登记
 * action 显示原文、空态、行展开显示变更前 / 变更后（JSON 原样）。载荷按
 * 实施单 §2.4 audit_list 出参形态构造。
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

/** 审计行（§2.4 形态；§2.13 的 credit.voided 动作）。 */
const auditRow = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  entityType: 'credit',
  entityId: 'credit-9f2',
  action: 'credit.voided',
  actorId: 'member-001',
  before: { status: 'active', hoursUsed: 4 },
  after: { status: 'voided', hoursVoided: 12.5, hadUsage: true },
  createdAt: '2026-12-04T02:20:00Z',
  batchId: 'batch-1',
  ...overrides,
})

const auditPayload = (items: unknown[]): Record<string, unknown> => ({ items, total: items.length })

/** mock 台账三类空载荷 + audit 可覆盖。 */
function mockChain(audit: unknown[] = []): void {
  apiMock.hostAction.mockImplementation(async (action: string) => {
    if (action === 'audit.list') return auditPayload(audit)
    if (action === 'summary.list') return { items: [], kpi: { availableHours: 0, expiring30dHours: 0, expiredUnusedHours: 0, monthNewHours: 0, monthNewCredits: 0, registeredHours: 0, registeredCount: 0, revokedCount: 0 }, asOf: '2026-12-04', expiryRules: { transitionCutoff: '2026-11-30', transitionFixedDate: '2026-12-31', rollingMonths: 3, expiringWindowDays: 30 } }
    if (action === 'ledger.list') return { items: [], total: 0, page: 1, pageSize: 50, asOf: '2026-12-04' }
    if (action === 'usage.list') return { items: [], total: 0, page: 1, pageSize: 50 }
    throw new Error(`unexpected action ${action}`)
  })
}

/** 打开台账页签 → 底部「操作记录」→ 等弹窗。 */
async function openAudit(): Promise<void> {
  render(<WorkbenchPage {...props} />)
  const tabs = screen.getAllByRole('tab').filter(tab => tab.closest('[role="tablist"]')?.getAttribute('aria-label') === en.panel)
  fireEvent.click(tabs[1]!)
  await screen.findByPlaceholderText(en['filter.search'])
  fireEvent.click(screen.getByRole('button', { name: t('action.audit') }))
  await screen.findByRole('dialog', { name: en['audit.title'] })
}

describe('操作记录弹窗（单元 6b，实施单 §5.1 / §2.13）', () => {
  it('挂载拉 audit.list（pageSize 20）；空态文案', async () => {
    mockChain()
    await openAudit()
    await vi.waitFor(() => expect(apiMock.hostAction.mock.calls.filter(([action]) => action === 'audit.list').length).toBe(1))
    expect(apiMock.hostAction.mock.calls.find(([action]) => action === 'audit.list')?.[1]).toEqual({ page: 1, pageSize: 20 })
    expect(screen.getByText(en['audit.empty'])).not.toBeNull()
  })

  it('列取自数据：时间 / 操作人 / 操作（登记 action 出词典文案、未登记显示原文）/ 对象', async () => {
    mockChain([
      auditRow(),
      auditRow({ action: 'brand_new.action', entityType: 'export', entityId: 'export-f.xlsx' }),
    ])
    await openAudit()
    const table = await screen.findByRole('region', { name: en['audit.title'] })
    // createdAt 2026-12-04T02:20:00Z → 上海时区 12-04 10:20。
    expect(table.textContent).toContain('12-04 10:20')
    expect(table.textContent).toContain('member-001')
    // 登记动作：audit.action.credit.voided → 词典文案；对象：实体类型 + 标识。
    expect(table.textContent).toContain(en['audit.action.credit.voided'])
    expect(table.textContent).toContain(en['audit.entity.credit'])
    expect(table.textContent).toContain('credit-9f2')
    // 未登记 action 显示原文；实体类型 export 出词典文案。
    expect(table.textContent).toContain('brand_new.action')
    expect(table.textContent).toContain(en['audit.entity.export'])
  })

  it('行展开显示变更前 / 变更后（JSON 原样）；before 为 null 显示「—」；再次点击收起', async () => {
    mockChain([
      auditRow(),
      auditRow({ action: 'credit.created', before: null, after: { approvalNo: '202611020113' } }),
    ])
    await openAudit()
    const expandButtons = screen.getAllByRole('button', { name: t('audit.before') })
    expect(expandButtons.length).toBe(2)
    /** 展开 <pre> 的文本集合（避开 getByText 对祖先容器的嵌套匹配）。 */
    const preTexts = (): string[] => [...document.querySelectorAll('[role="dialog"] pre')].map(pre => pre.textContent ?? '')
    // 展开第一行：before / after 以 JSON 原样展示。
    fireEvent.click(expandButtons[0]!)
    expect(screen.getByText(t('audit.before'))).not.toBeNull()
    await vi.waitFor(() => expect(preTexts().some(text => text.includes('"hoursUsed": 4'))).toBe(true))
    expect(preTexts().some(text => text.includes('"hadUsage": true'))).toBe(true)
    expect(screen.getAllByRole('button', { name: t('audit.after') }).length).toBe(1)
    // 第二行（created）：before 为 null → 「—」占位。
    fireEvent.click(expandButtons[1]!)
    await vi.waitFor(() => expect(preTexts().some(text => text.includes('"approvalNo": "202611020113"'))).toBe(true))
    expect(preTexts().some(text => text === '—')).toBe(true)
    // 收起第一行：其 JSON 消失，第二行保持展开。
    fireEvent.click(screen.getAllByRole('button', { name: t('audit.after') })[0]!)
    await vi.waitFor(() => expect(preTexts().some(text => text.includes('"hoursUsed": 4'))).toBe(false))
    expect(preTexts().some(text => text.includes('"approvalNo": "202611020113"'))).toBe(true)
  })
})
