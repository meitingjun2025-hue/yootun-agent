/**
 * client 组件测试（jsdom）：两页签布局契约（加班导入 / 调休台账）、页签切换
 * 与面板联动、占位与真实页面呈现。6a 起加班导入页签挂 ImportPage（hostAction
 * 以 vi.mock 替换，导入页专项断言见 import-page.test.tsx）；台账页签保留占位
 * 卡（临时键 placeholder.pending，6b 落 LedgerPage 时删除）。header 刷新按钮
 * （点击重拉导入记录、在途 busy 禁用）与状态行两段文案（「已导入至」/
 * 「更新于」）在本文件覆盖。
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

afterEach(cleanup)

beforeEach(() => {
  apiMock.hostAction.mockReset()
  apiMock.hostAction.mockImplementation(async () => ({ status: 'ready', items: [], total: 0, page: 1, pageSize: 20 }))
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

  it('导入页签呈 ImportPage（上传步 + 导入记录空态）；台账页签保留占位卡（6b 移除）', async () => {
    render(<WorkbenchPage {...props} />)
    // 导入页：挂载拉取导入记录（空批次 → 空态文案），无占位键。
    expect(await screen.findByText(en['import.batches.empty'])).not.toBeNull()
    expect(screen.queryByText(en['placeholder.pending'])).toBeNull()
    // 切换后台账页签呈占位卡（页签按钮与占位卡描述各出现一次该文案之外，
    // 占位描述只出现在台账卡内）；切回后导入页空态仍在（草稿保留口径）。
    fireEvent.click(navTabs()[1]!)
    expect(await screen.findByText(en['placeholder.pending'])).not.toBeNull()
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
