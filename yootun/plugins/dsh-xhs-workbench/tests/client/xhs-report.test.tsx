/**
 * client 报表 tab 测试（xhs-report-client 附录 B T9；jsdom，底盘同
 * xhs-page.test.tsx）：报表 tab 可切换（DISABLED_TABS 解禁后 reducer 放行）、
 * ReportPage 收到实施单 2.4 的注入值（账号明细列 / 作品卡布局 / copy 覆盖 /
 * 文件名前缀 / 幂等键前缀 / 兜底码）、onNotice 触发页面通知条。载荷按
 * xhs-report-server §2.6 的 result_json.data 键构造（无本地真实报表数据）。
 */
// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WorkbenchPage } from '../../src/client/WorkbenchPage.tsx'
import { createRewriteStores } from '../../src/client/rewrite-stores.ts'
import { en as reportEn } from '@yootun/dsh-client-report'
import { en, zh } from '../../src/client/locales.ts'

const apiMock = vi.hoisted(() => ({
  hostAction: vi.fn(),
  startUploadSession: vi.fn(),
  sendUploadBytes: vi.fn(),
  pollUploadStatus: vi.fn(),
}))

vi.mock('../../src/client/api.ts', () => apiMock)

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

let stores: ReturnType<typeof createRewriteStores>

beforeEach(() => {
  stores = createRewriteStores()
  apiMock.hostAction.mockReset()
  apiMock.startUploadSession.mockReset()
  apiMock.sendUploadBytes.mockReset()
  apiMock.pollUploadStatus.mockReset()
  apiMock.hostAction.mockImplementation(async (action: string) => {
    if (action === 'browser.status') return { status: 'ready', chromeAvailable: true, driverAvailable: true, platform: 'linux' }
    throw new Error(`unexpected action ${action}`)
  })
})

const t = (key: keyof typeof en, values?: Record<string, string | number>): string => {
  const text = en[key] ?? key
  if (values === undefined) return text
  return text.replace(/\{(\w+)\}/gu, (_match, token: string) => String(values[token] ?? `{${token}}`))
}

/** locale 座位假件（快照对象只建一次；en 口径与底盘用例一致）。 */
const localeSnapshot = { active: 'en' }
const locale = {
  subscribe: () => () => undefined,
  getSnapshot: () => localeSnapshot,
}

/** 报表列表行（Host 投影形态，data.items 同共享包读取器键集）。 */
const listRow = (reportId: string) => ({
  reportId, reportType: 'daily', periodStart: '2026-11-24', periodEnd: '2026-11-25',
  status: 'succeeded', version: 1, coreAvailable: true,
  coverageSummary: { coveredAccounts: 1, totalAccounts: 1 },
  finishedAt: '2026-11-25T03:00:00Z', createdAt: null, summary: null, errorCode: null, isCurrent: true,
})

/** 详情正文（按 xhs-report-server §2.6 的 result_json.data 键构造）。 */
const xhsDetailBody = {
  generatedAt: '2026-11-25T03:00:00Z',
  coverage: {
    totalAccounts: 1, coveredAccounts: 1, lastCollectedAt: '2026-11-25T01:00:00Z',
    missingAccounts: [], signals: { dailyRows: 1, workSnapshotRows: 2, fansProfileRows: 1, periodWorks: 1 },
    insufficientReason: null,
  },
  coreMetrics: [
    { key: 'imp', label: '曝光增量', value: 5000, available: true, changePct: 3.2, prevValue: 4800, note: null },
  ],
  trendSeries: { days: ['11-24'], bars: [5000], line: [12] },
  accounts: [
    { accountId: 'acc-1', nickname: '账号一', ownerName: null, sessionStatus: 'ok', fanCount: 900, eachAvailable: true, marks: [], metrics: { imp: 5000, view: 3000, netFans: 12, publishes: 2, likes: 30, collects: 8, comments: 4, shares: 1 } },
  ],
  works: [
    {
      workId: 'w-1', title: '笔记一', nickname: '账号一', accountId: 'acc-1', isHot: false,
      metrics: { impDelta: 4000, viewDelta: 2600, likeDelta: 20, collectDelta: 6, commentDelta: 3, shareDelta: 1, fansGainDelta: 9, coverClickRatePct: 8.8, avgViewTimeS: 7.5 },
      noteType: 'video', publishTime: '2026-11-24T10:00:00Z', singleSnapshot: true,
    },
  ],
  worksOmittedCount: 0,
  anomalies: [],
}

/** 详情载荷（Host report.get 投影形态）。 */
const detailPayload = (): Record<string, unknown> => ({
  status: 'ready',
  data: {
    report: {
      reportId: 'r-1', reportType: 'daily', periodStart: '2026-11-24', periodEnd: '2026-11-25',
      status: 'succeeded', outputSchemaVersion: 'daily-v1', errorCode: null, finishedAt: '2026-11-25T03:00:00Z',
      resultJson: { data: xhsDetailBody, ai: null },
    },
  },
})

/** mock 报表链（列表 1 行 + 详情），其余 action 落 browser.status。 */
function mockReportChain(detail: Record<string, unknown> = detailPayload()): void {
  apiMock.hostAction.mockImplementation(async (action: string) => {
    if (action === 'browser.status') return { status: 'ready', chromeAvailable: true, driverAvailable: true, platform: 'linux' }
    if (action === 'report.list') return { status: 'ready', data: { items: [listRow('r-1')], nextCursor: null } }
    if (action === 'report.get') return detail
    throw new Error(`unexpected action ${action}`)
  })
}

/** 渲染工作台、进入报表 tab 并打开详情。 */
async function openReportDetail(detail?: Record<string, unknown>): Promise<void> {
  mockReportChain(detail)
  render(<WorkbenchPage t={t} locale={locale} stores={stores} />)
  fireEvent.click(screen.getByRole('tab', { name: en['tab.report'] }))
  fireEvent.click(await screen.findByRole('button', { name: reportEn['report.view'] }))
  await screen.findByText(reportEn['report.header.base'])
}

/** 账号明细表（详情正文里含「现有粉丝」列的那张表）。 */
function accountTable(): HTMLElement {
  const table = screen.getAllByRole('table').find(element => element.textContent.includes(reportEn['report.col.fans']))
  if (table === undefined) throw new Error('账号明细表未渲染')
  return table
}

describe('T9 报表 tab 与注入值', () => {
  it('报表 tab 解禁可切换：reducer 放行、ReportPage 以 reportType=daily 拉列表', async () => {
    mockReportChain()
    render(<WorkbenchPage t={t} locale={locale} stores={stores} />)
    const reportTab = screen.getByRole('tab', { name: en['tab.report'] })
    // 解禁后不再是置灰占位（无 title 提示包装）。
    expect(reportTab.querySelector('span[title]')).toBeNull()
    fireEvent.click(reportTab)
    expect(reportTab.getAttribute('aria-selected')).toBe('true')
    await vi.waitFor(() => expect(apiMock.hostAction).toHaveBeenCalledWith('report.list', { reportType: 'daily', limit: 20 }))
    expect(await screen.findByText(reportEn['report.daily'])).not.toBeNull()
  })

  it('账号明细 8 列按注入值渲染（label 词典构造、数据按 §2.6 键读取）', async () => {
    await openReportDetail()
    const headers = [...accountTable().querySelectorAll('thead th')].map(th => th.textContent)
    // 账号 + 现有粉丝（账号行无成员快照 → 成员列不渲染）+ 注入 8 列。
    expect(headers).toEqual([
      reportEn['report.col.account'], reportEn['report.col.fans'],
      t('col.impDelta'), t('col.viewDelta'), reportEn['report.col.netFans'], reportEn['report.col.publishes'],
      reportEn['report.col.likes'], t('col.collect'), reportEn['report.col.comments'], reportEn['report.col.shares'],
    ])
    const cells = [...accountTable().querySelectorAll('tbody td')].map(td => td.textContent)
    expect(cells).toEqual(['账号一', '900', '5,000', '3,000', '+12', '2', '30', '8', '4', '1'])
  })

  it('作品卡按 4+5 布局渲染，扩展区给笔记类型徽标、发布日期与单快照标注', async () => {
    await openReportDetail()
    const card = screen.getByText('笔记一').closest('article') as HTMLElement
    expect(card.querySelectorAll('dl dt')).toHaveLength(4)
    expect(card.textContent).toContain(t('col.impDelta'))
    expect(card.textContent).toContain('7.5s')
    // 扩展区：徽标 + 发布日期 + 单快照标注（en 口径）。发布日期按 UTC+8
    // 格式化为 YYYY-MM-DD（2026-11-24T10:00:00Z → 11-24），ISO 原串不直出。
    expect(card.textContent).toContain(t('col.type.video'))
    expect(card.textContent).toContain('Published 2026-11-24')
    expect(card.textContent).not.toContain('T10:00:00Z')
    expect(card.textContent).toContain(en['report.extra.singleSnapshot'])
  })

  it('copy 覆盖生效：头部互动口径与趋势图为小红书措辞（en）', async () => {
    await openReportDetail()
    // 注入值的 en 句：互动含收藏；趋势柱 = 曝光增量（图例与脚注）。
    expect(screen.getAllByText('Total interactions = likes + collects + comments + shares').length).toBeGreaterThanOrEqual(1)
    expect(screen.getAllByText('How do impressions and net fans change over the last 7 days').length).toBeGreaterThanOrEqual(1)
  })

  it('重新生成以 xhs 幂等键前缀提交；失败时 onNotice 触发页面通知条', async () => {
    apiMock.hostAction.mockImplementation(async (action: string) => {
      if (action === 'browser.status') return { status: 'ready', chromeAvailable: true, driverAvailable: true, platform: 'linux' }
      if (action === 'report.list') return { status: 'ready', data: { items: [listRow('r-1')], nextCursor: null } }
      if (action === 'report.get') return detailPayload()
      if (action === 'report.regenerate') throw new Error('REPORT_TIMEOUT')
      throw new Error(`unexpected action ${action}`)
    })
    render(<WorkbenchPage t={t} locale={locale} stores={stores} />)
    fireEvent.click(screen.getByRole('tab', { name: en['tab.report'] }))
    fireEvent.click(await screen.findByRole('button', { name: reportEn['report.view'] }))
    await screen.findByText(reportEn['report.header.base'])
    fireEvent.click(screen.getByRole('button', { name: reportEn['report.regenerate'] }))
    const checkbox = await screen.findByRole('checkbox') as HTMLInputElement
    fireEvent.click(checkbox)
    fireEvent.click(screen.getByRole('button', { name: reportEn['report.regenerateConfirm'] }))
    await vi.waitFor(() => {
      const call = apiMock.hostAction.mock.calls.find(([action]) => action === 'report.regenerate') as [string, Record<string, unknown>] | undefined
      expect(call?.[1].reportId).toBe('r-1')
      expect(String(call?.[1].idempotencyKey)).toMatch(/^xhs:report_regenerate:r-1:[0-9a-f]{32}$/u)
    })
    // onNotice(reportErrorText('REPORT_TIMEOUT')) → 一次性通知条（Toast 顶部横幅）。
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain(en['report.error.REPORT_TIMEOUT'])
  })

  it('文件名以「小红书运营」平台词（en 句）开头', async () => {
    const createObjectURL = vi.fn((blob: Blob) => `blob:mock-${blob.size}`)
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, writable: true, value: createObjectURL })
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    await openReportDetail()
    fireEvent.click(screen.getByRole('button', { name: reportEn['report.exportHtml'] }))
    const anchor = clickSpy.mock.contexts[0] as HTMLAnchorElement
    expect(anchor.download.startsWith(en['report.filePrefix'])).toBe(true)
    clickSpy.mockRestore()
  })

  it('请求抛非 Error 值时经兜底码落 report.error.default（en：共享包展开句）', async () => {
    apiMock.hostAction.mockImplementation(async (action: string) => {
      if (action === 'browser.status') return { status: 'ready', chromeAvailable: true, driverAvailable: true, platform: 'linux' }
      throw 'boom'
    })
    render(<WorkbenchPage t={t} locale={locale} stores={stores} />)
    fireEvent.click(screen.getByRole('tab', { name: en['tab.report'] }))
    // requestFailedCode → reportErrorText 无域内文案 → reason.* 统一映射。
    expect(await screen.findByText(`${t('reason.xhs_operation_request_failed')}（xhs_operation_request_failed）`)).not.toBeNull()
  })

  it('zh 词典的注入值与实施单 2.4 逐字一致（en 走同键英文句，键集一致性由词典测试兜底）', () => {
    expect(zh['col.impDelta']).toBe('曝光增量')
    expect(zh['col.viewDelta']).toBe('观看增量')
    expect(zh['col.avgViewDuration']).toBe('平均观看时长')
    expect(zh['report.filePrefix']).toBe('小红书运营')
    expect(zh['report.extra.singleSnapshot']).toBe('增量 = 单快照累计值')
  })
})
