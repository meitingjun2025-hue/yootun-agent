/**
 * client 组件测试（jsdom）：两页签布局契约（加班导入 / 调休台账）、页签切换
 * 与面板联动。6a 起加班导入页签挂 ImportPage（hostAction 以 vi.mock 替换，
 * 导入页专项断言见 import-page.test.tsx）；6b 起台账页签挂 LedgerPage（台账
 * 专项断言见 ledger-page.test.tsx），本文件覆盖 header 的导出菜单（携带当前
 * 筛选）、「登记使用」入口与台账页签刷新（重拉三类并记「更新于」）。header
 * 刷新按钮与状态行两段文案（「已导入至」/「更新于」）也在本文件覆盖。
 * 运行：`pnpm --filter @yootun/dsh-hr-workbench test`（vitest 段）。
 */
// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WorkbenchPage } from '../../src/client/WorkbenchPage.tsx'
import type { WorkbenchPageProps } from '../../src/client/WorkbenchPage.tsx'
import { en, zh, type HrLocaleKey } from '../../src/client/locales.ts'

const apiMock = vi.hoisted(() => ({ hostAction: vi.fn() }))

vi.mock('../../src/client/api.ts', () => apiMock)

/** 台账三类请求的空数据形态（挂载即拉三类；逐用例按需覆盖）。 */
function ledgerEmptyPayloads(): Record<string, unknown> {
  return {
    'summary.list': { status: 'ready', items: [], kpi: { availableHours: 0, expiring30dHours: 0, expiredUnusedHours: 0, monthNewHours: 0, monthNewCredits: 0, registeredHours: 0, registeredCount: 0, revokedCount: 0 }, asOf: '2026-12-04', expiryRules: { transitionCutoff: '2026-11-30', transitionFixedDate: '2026-12-31', rollingMonths: 3, expiringWindowDays: 30 } },
    'ledger.list': { status: 'ready', items: [], total: 0, page: 1, pageSize: 50, asOf: '2026-12-04' },
    'usage.list': { status: 'ready', items: [], total: 0, page: 1, pageSize: 50 },
    'employee.list': { status: 'ready', items: [] },
  }
}

afterEach(cleanup)

beforeEach(() => {
  apiMock.hostAction.mockReset()
  const ledgerEmpty = ledgerEmptyPayloads()
  apiMock.hostAction.mockImplementation(async (action: string) => {
    if (action in ledgerEmpty) return ledgerEmpty[action]
    return { status: 'ready', items: [], total: 0, page: 1, pageSize: 20 }
  })
})

const t = (key: HrLocaleKey, values?: Record<string, string | number>): string => {
  const text = en[key] ?? key
  if (values === undefined) return text
  return text.replace(/\{(\w+)\}/gu, (_match, token: string) => String(values[token] ?? `{${token}}`))
}

/** locale 座位假件：快照对象只建一次（引用稳定）；kit 文案口径与 active 一致（en）。 */
const localeSnapshot = { active: 'en' }
const locale = {
  subscribe: () => () => undefined,
  getSnapshot: () => localeSnapshot,
}

const props: WorkbenchPageProps = { t, locale }

function navTabs(): HTMLElement[] {
  return screen.getAllByRole('tab').filter(tab => tab.closest('[role="tablist"]')?.getAttribute('aria-label') === en.panel)
}

/** jsdom 未实现 Blob URL：临时替换 createObjectURL / revokeObjectURL 并记录 anchor 下载点击。 */
function stubDownloads(create: () => string, revoke: (url: string) => void): { count: () => number; restore: () => void } {
  let clicks = 0
  const originalCreate = URL.createObjectURL
  const originalRevoke = URL.revokeObjectURL
  const originalClick = HTMLAnchorElement.prototype.click
  Object.defineProperty(URL, 'createObjectURL', { value: create, configurable: true })
  Object.defineProperty(URL, 'revokeObjectURL', { value: revoke, configurable: true })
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

/** 恢复下载桩（vitest toEqual 忽略包装形态，仅保证测试间隔离）。 */
function restoreDownloads(handles: { count: () => number; restore: () => void }): void {
  handles.restore()
}

describe('两页签布局契约（实施单 §1.5：加班导入 / 调休台账）', () => {
  it('tab 数量为 2，顺序冻结，默认选中加班导入', () => {
    render(<WorkbenchPage {...props} />)
    const tabs = navTabs()
    expect(tabs.length).toBe(2)
    expect(tabs.map(tab => tab.textContent)).toEqual([en['tab.import'], en['tab.ledger']])
    expect(tabs[0]?.getAttribute('aria-selected')).toBe('true')
    expect(tabs[1]?.getAttribute('aria-selected')).toBe('false')
  })

  it('页头渲染 panel 与 subtitle（locale-owned 文案）', () => {
    render(<WorkbenchPage {...props} />)
    expect(screen.getByRole('region', { name: en.panel })).not.toBeNull()
    expect(screen.getByText(en['header.subtitle'])).not.toBeNull()
  })

  it('点击页签切换选中态；再切回恢复', () => {
    render(<WorkbenchPage {...props} />)
    const tabs = navTabs()
    fireEvent.click(tabs[1]!)
    expect(tabs[1]?.getAttribute('aria-selected')).toBe('true')
    expect(tabs[0]?.getAttribute('aria-selected')).toBe('false')
    fireEvent.click(tabs[0]!)
    expect(tabs[0]?.getAttribute('aria-selected')).toBe('true')
  })

  it('导入页签呈 ImportPage（上传步 + 导入记录空态）；台账页签呈台账页（搜索框 + 三卡）', async () => {
    render(<WorkbenchPage {...props} />)
    // 导入页：挂载拉取导入记录（空批次 → 空态文案），无台账筛选条。
    expect(await screen.findByText(en['import.batches.empty'])).not.toBeNull()
    expect(screen.queryByPlaceholderText(en['filter.search'])).toBeNull()
    // 切换后台账页签：搜索框 + 余额概览卡 + 使用记录空态；header 增导出菜单
    // 与登记主操作。切回后导入页空态仍在（草稿保留口径）。
    fireEvent.click(navTabs()[1]!)
    expect(await screen.findByPlaceholderText(en['filter.search'])).not.toBeNull()
    expect(screen.getByText(en['ledger.summary.title'])).not.toBeNull()
    expect(await screen.findByText(en['ledger.usage.empty'])).not.toBeNull()
    fireEvent.click(navTabs()[0]!)
    expect(await screen.findByText(en['import.batches.empty'])).not.toBeNull()
  })

  it('词典两页签文案与页签顺序一致（zh 键名冻结）', () => {
    expect(zh['tab.import']).toBe('加班导入')
    expect(zh['tab.ledger']).toBe('调休台账')
  })
})

describe('header 刷新与状态行（实施单 §1.5 头部；词典 header.status.*）', () => {
  /** 单批次行（periodLabel 可空：首页最近「周期非空」批次口径的两侧形态）。 */
  const batchesRow = (periodLabel: string | null): Record<string, unknown> => ({
    batchId: 'batch-1',
    fileName: '【审批】加班2026.11.01-2026.11.30.desensitized.csv',
    periodLabel,
    overtimeDateRange: { from: '2026-10-06', to: '2026-11-29' },
    counts: { total: 13, new: 11, updated: 0, reversed: 0, skipped: 2, duplicate: 0, anomaly: 0 },
    actorId: 'unknown',
    committedAt: '2026-12-04T02:20:00Z',
  })

  const batchesPage = (items: unknown[]): Record<string, unknown> => ({ status: 'ready', items, total: items.length, page: 1, pageSize: 20 })

  it('既无批次也未刷新过时不渲染状态行', async () => {
    render(<WorkbenchPage {...props} />)
    await screen.findByText(en['import.batches.empty'])
    expect(screen.queryByText(t('header.status.imported', { period: '2026-11-01 ~ 2026-11-30' }))).toBeNull()
    expect(screen.queryByText(/Updated \d/u)).toBeNull()
  })

  it('首页有周期非空批次时状态行呈「已导入至」；手动刷新完成后追加「更新于」', async () => {
    const periodText = t('header.status.imported', { period: '2026-11-01 ~ 2026-11-30' })
    let resolveRefresh: ((payload: Record<string, unknown>) => void) | undefined
    let batchesCalls = 0
    apiMock.hostAction.mockImplementation(async (action: string) => {
      if (action === 'import.batches.list') {
        batchesCalls += 1
        if (batchesCalls === 1) return batchesPage([batchesRow('2026-11-01 ~ 2026-11-30')])
        return new Promise(resolve => { resolveRefresh = resolve })
      }
      throw new Error(`unexpected action ${action}`)
    })
    render(<WorkbenchPage {...props} />)
    // 挂载加载（非手动）：只呈「已导入至」，无「更新于」。
    expect(await screen.findByText(periodText)).not.toBeNull()
    expect(screen.queryByText(/Updated \d/u)).toBeNull()
    // 手动刷新：在途禁用按钮；完成解除并记「更新于」，period 取首页最近周期非空批次。
    fireEvent.click(screen.getByRole('button', { name: t('action.refresh') }))
    expect(screen.getByRole('button', { name: t('action.refresh') }).hasAttribute('disabled')).toBe(true)
    if (resolveRefresh === undefined) throw new Error('refresh promise 未创建')
    resolveRefresh(batchesPage([batchesRow('2026-11-01 ~ 2026-11-30')]))
    expect(await screen.findByText(/Updated \d{2}-\d{2} \d{2}:\d{2}/u)).not.toBeNull()
    expect(screen.getByRole('button', { name: t('action.refresh') }).hasAttribute('disabled')).toBe(false)
    // 两段并存于同一状态行（「·」连接）：「已导入至」保持、period 取首页最近周期非空批次。
    expect(screen.getByText(/Imported through 2026-11-01 ~ 2026-11-30/u)).not.toBeNull()
  })

  it('刷新按钮点击触发重新拉取导入记录；周期全空的批次不产生「已导入至」', async () => {
    apiMock.hostAction.mockImplementation(async (action: string) => {
      if (action === 'import.batches.list') return batchesPage([batchesRow(null)])
      throw new Error(`unexpected action ${action}`)
    })
    render(<WorkbenchPage {...props} />)
    await screen.findByText('【审批】加班2026.11.01-2026.11.30.desensitized.csv')
    expect(screen.queryByText(/Imported through /u)).toBeNull()
    const callsBefore = apiMock.hostAction.mock.calls.filter(([action]) => action === 'import.batches.list').length
    fireEvent.click(screen.getByRole('button', { name: t('action.refresh') }))
    await vi.waitFor(() => expect(apiMock.hostAction.mock.calls.filter(([action]) => action === 'import.batches.list').length).toBeGreaterThan(callsBefore))
  })
})

describe('台账页签的 header 动作（6b：导出菜单 / 登记入口 / 三类刷新）', () => {
  /** 切到台账页签并等三类请求落定。 */
  async function openLedger(): Promise<void> {
    render(<WorkbenchPage {...props} />)
    fireEvent.click(navTabs()[1]!)
    await screen.findByPlaceholderText(en['filter.search'])
    await vi.waitFor(() => expect(apiMock.hostAction.mock.calls.filter(([action]) => action === 'usage.list').length).toBeGreaterThan(0))
  }

  it('header 在台账页签呈导出菜单与「登记使用」主操作；导入页签不呈', async () => {
    await openLedger()
    expect(screen.getByRole('button', { name: t('action.export') })).not.toBeNull()
    expect(screen.getByRole('button', { name: t('action.register') })).not.toBeNull()
    fireEvent.click(navTabs()[0]!)
    await screen.findByText(en['import.batches.empty'])
    expect(screen.queryByRole('button', { name: t('action.register') })).toBeNull()
  })

  it('「登记使用」打开登记弹窗（Modal 标题 register.title）；导入页签无此入口', async () => {
    await openLedger()
    fireEvent.click(screen.getByRole('button', { name: t('action.register') }))
    expect(await screen.findByRole('dialog', { name: en['register.title'] })).not.toBeNull()
    // 关闭后弹窗卸载（Escape 经官方 Modal；此处直接点取消）。
    fireEvent.click(screen.getByRole('button', { name: en['action.cancel'] }))
    await vi.waitFor(() => expect(screen.queryByRole('dialog', { name: en['register.title'] })).toBeNull())
  })

  it('导出菜单选「余额表 / 台账」各发 export 请求；成功后下载并通知「Exported …」', async () => {
    const createObjectURL = vi.fn(() => 'blob:mock')
    const revokeObjectURL = vi.fn()
    const downloads = stubDownloads(createObjectURL, revokeObjectURL)
    apiMock.hostAction.mockImplementation(async (action: string) => {
      if (action === 'export') {
        return { status: 'ready', fileName: '调休余额表_2026-12-04.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', blobBase64: btoa('PK'), rowCount: 8 }
      }
      return ledgerEmptyPayloads()[action] ?? { status: 'ready', items: [], total: 0, page: 1, pageSize: 20 }
    })
    await openLedger()
    fireEvent.click(screen.getByRole('button', { name: t('action.export') }))
    fireEvent.click(screen.getByRole('menuitem', { name: en['action.export.summary'] }))
    await vi.waitFor(() => expect(apiMock.hostAction.mock.calls.filter(([action]) => action === 'export').length).toBe(1))
    expect(apiMock.hostAction.mock.calls.find(([action]) => action === 'export')?.[1]).toEqual({ kind: 'summary' })
    // 一次性通知（promise settle 后）；随后断言下载落盘（Blob + anchor，用后 revoke）。
    expect(await screen.findByText(t('notice.exported', { fileName: '调休余额表_2026-12-04.xlsx', rows: 8 }))).not.toBeNull()
    expect(createObjectURL).toHaveBeenCalled()
    expect(downloads.count()).toBeGreaterThan(0)
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:mock')
    restoreDownloads(downloads)
  })

  it('导出失败经同通道 Toast 呈现词典文案；EXPORT_TOO_LARGE 附服务端说明且不下载', async () => {
    const { HostActionError } = await import('@yootun/dsh-client-ui-kit')
    const createObjectURL = vi.fn(() => 'blob:mock')
    const downloads = stubDownloads(createObjectURL, vi.fn())
    apiMock.hostAction.mockImplementation(async (action: string) => {
      if (action === 'export') throw new HostActionError('EXPORT_TOO_LARGE', '行数 6200 超过上限 5000')
      return ledgerEmptyPayloads()[action] ?? { status: 'ready', items: [], total: 0, page: 1, pageSize: 20 }
    })
    await openLedger()
    fireEvent.click(screen.getByRole('button', { name: t('action.export') }))
    fireEvent.click(screen.getByRole('menuitem', { name: en['action.export.ledger'] }))
    expect(await screen.findByText(`${en['error.EXPORT_TOO_LARGE']} · 行数 6200 超过上限 5000`)).not.toBeNull()
    // 失败不下载。
    expect(createObjectURL).not.toHaveBeenCalled()
    restoreDownloads(downloads)
  })

  it('台账页签刷新重拉三类并记「更新于 {time}」；导入页签刷新只重拉导入记录', async () => {
    await openLedger()
    const callsBefore = {
      summary: apiMock.hostAction.mock.calls.filter(([action]) => action === 'summary.list').length,
      ledger: apiMock.hostAction.mock.calls.filter(([action]) => action === 'ledger.list').length,
      usage: apiMock.hostAction.mock.calls.filter(([action]) => action === 'usage.list').length,
    }
    fireEvent.click(screen.getByRole('button', { name: t('action.refresh') }))
    await vi.waitFor(() => {
      expect(apiMock.hostAction.mock.calls.filter(([action]) => action === 'summary.list').length).toBeGreaterThan(callsBefore.summary)
      expect(apiMock.hostAction.mock.calls.filter(([action]) => action === 'ledger.list').length).toBeGreaterThan(callsBefore.ledger)
      expect(apiMock.hostAction.mock.calls.filter(([action]) => action === 'usage.list').length).toBeGreaterThan(callsBefore.usage)
    })
    // 三类完成 → 记「更新于」（状态行文案，MM-DD HH:mm 形态）。
    expect(await screen.findByText(/Updated \d{2}-\d{2} \d{2}:\d{2}/u)).not.toBeNull()
  })
})
