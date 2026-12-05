/**
 * 操作记录弹窗测试（hr-comptime-ledger 实施单 §5.1；jsdom，整页底盘同
 * workbench-page.test.tsx，hostAction 以 vi.mock 替换）：列取自 `audit.list`
 * （时间 / 操作 / 对象）、登记 action 与实体类型的词典文案、未登记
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

  it('列取自数据：时间 / 操作（登记 action 出词典文案、未登记显示原文）/ 对象；操作人列不显示', async () => {
    mockChain([
      auditRow(),
      auditRow({ action: 'brand_new.action', entityType: 'export', entityId: 'export-f.xlsx' }),
    ])
    await openAudit()
    const table = await screen.findByRole('region', { name: en['audit.title'] })
    // createdAt 2026-12-04T02:20:00Z → 上海时区 12-04 10:20。
    expect(table.textContent).toContain('12-04 10:20')
    // 操作人（actorId）不在界面显示：fixture 载荷仍带 actorId: 'member-001'。
    expect(table.textContent).not.toContain('member-001')
    // 登记动作：audit.action.credit.voided → 词典文案；对象：实体类型 + 标识。
    expect(table.textContent).toContain(en['audit.action.credit.voided'])
    expect(table.textContent).toContain(en['audit.entity.credit'])
    expect(table.textContent).toContain('credit-9f2')
    // 未登记 action 显示原文；实体类型 export 出词典文案。
    expect(table.textContent).toContain('brand_new.action')
    expect(table.textContent).toContain(en['audit.entity.export'])
  })

  it('弹窗限高自滚类挂官方 Modal；时间 / 操作列不换行；标识 title 为完整 ID（§1.5 第十八批）', async () => {
    // 36 字符标识（真实审计 ID 量级）：完整值只出现在 title 上。
    const longId = 'credit-9f2a8b3c4d5e6f708192a3b4c5d6e'
    expect(longId.length).toBe(36)
    mockChain([auditRow({ entityId: longId })])
    await openAudit()
    const dialog = document.querySelector('[role="dialog"]')
    expect(dialog).not.toBeNull()
    // 弹窗类（720 宽 + max-height 100%）与内容区类（自滚）经 Modal 的
    // className / contentClassName 分别落到对话框元素与内容列。
    expect(dialog!.className).toContain(css.auditDialog)
    const content = [...dialog!.children].find(el => el.className.includes(css.auditDialogContent as string))
    expect(content).not.toBeNull()
    // 表格挂列宽模型类：三列表头（除对象列）收到内容宽、对象列占据剩余宽，
    // 对象列表头与对象列格均带 auditObjectCol。
    const table = dialog!.querySelector('table')
    expect(table).not.toBeNull()
    expect(table!.className).toContain(css.auditTable)
    expect(table!.querySelectorAll('thead th')[2]!.className).toContain(css.auditObjectCol)
    // 首行四格（时间 / 操作 / 对象 / 展开）：时间沿用 td.accountMono 的不换行，
    // 操作列带不换行类，对象列为实体类型（不换行）+ 标识（mono，title 为完整 ID）。
    const cells = dialog!.querySelectorAll('tbody tr:first-child td')
    expect(cells.length).toBe(4)
    expect(cells[0]!.className).toContain(css.accountMono)
    expect(cells[0]!.textContent).toBe('12-04 10:20')
    expect(cells[1]!.className).toContain(css.auditActionCell)
    expect(cells[1]!.textContent).toBe(en['audit.action.credit.voided'])
    // 对象列 td 自身不带 flex 类（td 保持 table-cell），flex 容器在内层 div 上。
    expect(cells[2]!.className).not.toContain(css.auditObjectCell)
    expect(cells[2]!.className).toContain(css.auditObjectCol)
    const objectInner = [...cells[2]!.children].find(el => el.className.includes(css.auditObjectCell as string))
    expect(objectInner).not.toBeNull()
    const typeSpan = [...cells[2]!.querySelectorAll('span')].find(span => span.className.includes(css.auditEntityName as string))
    expect(typeSpan?.textContent).toBe(en['audit.entity.credit'])
    const idSpan = [...cells[2]!.querySelectorAll('span')].find(span => span.getAttribute('title') === longId)
    expect(idSpan).not.toBeNull()
    expect(idSpan!.className).toContain(css.accountMono)
    expect(idSpan!.textContent).toBe(longId)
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
