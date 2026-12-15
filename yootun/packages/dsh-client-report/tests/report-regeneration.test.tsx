/**
 * 报表再生成受理与轮询行为测试（F03/F09；总验收单 RP01–RP12 的开发侧子集）：
 * 直接渲染 ReportPage 并注入受控的 request 假件（deferred + 可控时钟，不靠
 * sleep），驱动真实组件到实际页面行为。断言受理目标切换（confirm 后第一条
 * 详情请求就是目标 ID）、复用与版本标记、双击与导出竞争、待核对候选翻页与
 * 重复游标、写请求结果未知的保守分类（带 code 投影、平台兜底码、幂等处理中、
 * 非 Error 值）与明确拒绝保留、候选/版本分页的严格坏页读取（缺 items、损坏
 * 行、非字符串游标）、版本菜单同类型同周期本地复核（重复游标提示未读取完整，
 * 异周期/异类型/缺类型键/缺周期键的行不进菜单）、终态停轮与列表静默刷新、慢
 * 响应合并在途、失败容忍与查
 * 询暂停、关闭/切版竞争、坏包不可信载荷、关闭后重开恢复轮询。计数一律相对
 * confirmRegenerate 前的基线（打开源版详情本身有一次 report.get）。
 * @module
 */
// @vitest-environment jsdom
import { act } from 'react'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest'
import { ReportPage, type ReportPageProps, type ReportWorkLayout } from '../src/report-page.tsx'
import { zh, type ReportLocaleKey } from '../src/locales.ts'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

/** 报表页翻译（zh 词典直取；本文件默认 zh 口径）。 */
const t = (key: ReportLocaleKey, values?: Record<string, string | number>): string => {
  const text = zh[key]
  if (values === undefined) return text
  return text.replace(/\{(\w+)\}/gu, (_match, token: string) => String(values[token] ?? `{${token}}`))
}

/** 注入的 errorText 假件。 */
const errorText = vi.fn((code: string | null): string => code === null ? `默认:${t('report.error.default')}` : `错误:${code}`)

/** 注入的 onNotice 假件。 */
const onNotice = vi.fn()

/** 受控 promise（deferred）：测试里精确控制请求结算时机。 */
function deferred<T>(): { promise: Promise<T>; release: (value: T) => void; reject: (error: unknown) => void } {
  let release: (value: T) => void = () => undefined
  let reject: (error: unknown) => void = () => undefined
  const promise = new Promise<T>((resolve, fail) => { release = resolve; reject = fail })
  return { promise, release, reject }
}

/** 报表列表行（Host 投影形态）。 */
const listRow = (reportId: string, status: string, version: number, options: { coreAvailable?: boolean | null; isCurrent?: boolean; periodStart?: string } = {}) => ({
  reportId, reportType: 'daily', periodStart: options.periodStart ?? '2026-11-20', periodEnd: '2026-11-21',
  status, version, coreAvailable: options.coreAvailable ?? null,
  coverageSummary: { coveredAccounts: 1, totalAccounts: 2 },
  finishedAt: '2026-11-21T11:30:00Z', createdAt: null, summary: null,
  errorCode: status === 'failed' ? 'REPORT_MODEL_FAILED' : null, isCurrent: options.isCurrent ?? false,
})

/** 详情正文（succeeded 形态；marker 用于断言页面与导出对应同一目标）。 */
const detailBody = (marker: string) => ({
  generatedAt: '2026-11-21T11:30:00Z',
  coverage: { totalAccounts: 2, coveredAccounts: 1, lastCollectedAt: '2026-11-21T09:00:00Z', missingAccounts: [], signals: { dailyRows: 2, workSnapshotRows: 5, fansProfileRows: 1, periodWorks: 1 }, insufficientReason: null },
  coreMetrics: [{ key: 'plays', label: `播放增量${marker}`, value: 12000, available: true, changePct: null, prevValue: null, note: null }],
  trendSeries: { days: ['11-20'], bars: [100], line: [5] },
  accounts: [{ accountId: 'acc-1', nickname: '账号一', sessionStatus: 'ok', fanCount: 100, eachAvailable: true, marks: [], metrics: { plays: 100, netFans: 1, publishes: 1, likes: 2, comments: 0, shares: 0 } }],
  works: [], worksOmittedCount: 0, anomalies: [],
})

/** 详情载荷（Host report.get 投影形态；reportId/status/正文可覆盖）。 */
const detailPayload = (reportId: string, status: string, marker = ''): Record<string, unknown> => ({
  status: 'ready',
  data: {
    report: {
      reportId, reportType: 'daily', periodStart: '2026-11-20', periodEnd: '2026-11-21',
      status, outputSchemaVersion: 'daily-v1', errorCode: status === 'failed' ? 'REPORT_MODEL_FAILED' : null,
      finishedAt: status === 'succeeded' ? '2026-11-21T11:30:00Z' : null,
      resultJson: status === 'succeeded' ? { data: detailBody(marker), ai: null } : null,
    },
  },
})

/** regenerate 受理载荷（§2 既有映射字段）。 */
const ackPayload = (reportId: string | null, options: { version?: number | null; status?: string | null; reused?: boolean; pollIntervalSeconds?: number | unknown } = {}): Record<string, unknown> => ({
  status: 'ready',
  data: {
    ...(reportId !== null ? { reportId } : {}),
    version: options.version ?? null,
    status: options.status ?? null,
    reused: options.reused ?? false,
    pollIntervalSeconds: 'pollIntervalSeconds' in options ? options.pollIntervalSeconds : 5,
  },
})

/** 作品卡布局（最小注入）。 */
const work: ReportWorkLayout = {
  primary: [{ key: 'plays', label: zh['report.col.plays'] }],
  secondary: [{ key: 'likes', label: zh['report.col.likes'], kind: 'count' }],
}

/** 组装 ReportPage props。 */
function pageProps(request: Mock, overrides: Partial<ReportPageProps> = {}): ReportPageProps {
  return {
    request: request as ReportPageProps['request'],
    locale: 'zh',
    errorText,
    onNotice,
    filePrefix: '测试运营',
    regenerateKeyPrefix: 'test:report_regenerate',
    work,
    ...overrides,
  }
}

const getCalls = (request: Mock, action: string): number => request.mock.calls.filter(([name]) => name === action).length
const getArgs = (request: Mock, action: string, index = 0): Record<string, unknown> | undefined =>
  request.mock.calls.filter(([name]) => name === action)[index]?.[1] as Record<string, unknown> | undefined
const getAllVersionsCalls = (request: Mock): [string, Record<string, unknown>][] =>
  request.mock.calls.filter(([name, args]) => name === 'report.list' && (args as Record<string, unknown> | undefined)?.allVersions === true) as [string, Record<string, unknown>][]

/** 渲染并打开一个 succeeded 详情（列表 1 行 + 详情载荷）；返回 confirm 前的 get 基线。 */
async function openSucceeded(request: Mock, reportId = 'r-1', marker = 'A'): Promise<number> {
  // 先装默认实现再渲染：打开源版详情的首读与版本清单都走这里；调用者随后
  // 用 mockImplementation 整体替换接管后续请求。
  request.mockImplementation(async (action: string, args: Record<string, unknown> = {}) => {
    if (action === 'report.list') return { status: 'ready', data: { items: [listRow(reportId, 'succeeded', 1, { isCurrent: true })], nextCursor: null } }
    if (action === 'report.get' && args.reportId === reportId) return detailPayload(reportId, 'succeeded', marker)
    throw new Error(`unexpected action ${action} ${JSON.stringify(args)}`)
  })
  render(<ReportPage {...pageProps(request)} />)
  fireEvent.click(await screen.findByRole('button', { name: t('report.view') }))
  await screen.findByText(`播放增量${marker}`)
  return getCalls(request, 'report.get')
}

/** 打开「重新生成」确认框并勾选确认提交。 */
async function confirmRegenerate(): Promise<void> {
  fireEvent.click(screen.getByRole('button', { name: t('report.regenerate') }))
  const checkbox = await screen.findByRole('checkbox', { name: t('report.regenerateBody') }) as HTMLInputElement
  fireEvent.click(checkbox)
  await vi.waitFor(() => expect(checkbox.checked).toBe(true))
  fireEvent.click(screen.getByRole('button', { name: t('report.regenerateConfirm') }))
}

describe('RP01 受理独立新版本：confirm 后第一条详情请求就是目标 ID', () => {
  it('仅 v1 时再生成返回独立 v2：先查 v2 不回查 v1；完成后主列表静默刷新', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      let targetStatus = 'pending'
      const request = vi.fn()
      const baseline = await openSucceeded(request, 'r-1', 'A')
      request.mockImplementation(async (action: string, args: Record<string, unknown> = {}) => {
        if (action === 'report.regenerate') return ackPayload('r-2', { version: 2, status: 'pending', reused: false })
        if (action === 'report.get' && args.reportId === 'r-2') return targetStatus === 'pending' ? detailPayload('r-2', 'pending') : detailPayload('r-2', 'succeeded', 'B')
        if (action === 'report.list') return { status: 'ready', data: { items: [listRow('r-1', 'succeeded', 1, { isCurrent: true })], nextCursor: null } }
        throw new Error(`unexpected action ${action} ${JSON.stringify(args)}`)
      })
      await confirmRegenerate()
      // 受理目标 r-2：confirm 后第一条详情请求就是 r-2，且全程没有把源版 r-1 当结果回查。
      await vi.waitFor(() => expect(getCalls(request, 'report.get')).toBe(baseline + 1))
      expect(getArgs(request, 'report.get', baseline)?.reportId).toBe('r-2')
      expect(request.mock.calls.filter(([action, args]) => action === 'report.get' && (args as Record<string, unknown>).reportId === 'r-1')).toHaveLength(baseline)
      await vi.waitFor(() => expect(screen.getByText(t('report.generating'))).not.toBeNull())
      // 服务端建议 5 秒：结算前按间隔续查，succeeded 后展示 v2 正文。
      targetStatus = 'succeeded'
      await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
      await vi.waitFor(() => expect(screen.getByText('播放增量B')).not.toBeNull())
      expect(getCalls(request, 'report.get')).toBe(baseline + 2)
      // 终态后停止轮询。
      await act(async () => { await vi.advanceTimersByTimeAsync(15000) })
      expect(getCalls(request, 'report.get')).toBe(baseline + 2)
      // succeeded 才静默刷新主列表（confirm 前已有 3 次：useEffect + 版本清单 + 打开源版后的静默刷新）。
      expect(getCalls(request, 'report.list')).toBeGreaterThanOrEqual(4)
    } finally {
      vi.useRealTimers()
    }
  })

  it('服务端建议间隔换算：ack pollIntervalSeconds=1 按 1s 续查', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      let targetStatus = 'pending'
      const request = vi.fn()
      const baseline = await openSucceeded(request, 'r-1', 'A')
      request.mockImplementation(async (action: string, args: Record<string, unknown> = {}) => {
        if (action === 'report.regenerate') return ackPayload('r-2', { pollIntervalSeconds: 1 })
        if (action === 'report.get' && args.reportId === 'r-2') return targetStatus === 'pending' ? detailPayload('r-2', 'pending') : detailPayload('r-2', 'succeeded', 'B')
        if (action === 'report.list') return { status: 'ready', data: { items: [], nextCursor: null } }
        throw new Error(`unexpected action ${action} ${JSON.stringify(args)}`)
      })
      await confirmRegenerate()
      await vi.waitFor(() => expect(getCalls(request, 'report.get')).toBe(baseline + 1))
      await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
      // 1 秒间隔已触发下一次查询。
      expect(getCalls(request, 'report.get')).toBe(baseline + 2)
      targetStatus = 'succeeded'
      await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
      await vi.waitFor(() => expect(screen.getByText('播放增量B')).not.toBeNull())
    } finally {
      vi.useRealTimers()
    }
  })

  it('ack 间隔非法（0 / 负数 / 非有限 / 过小舍入为 0 / 溢出）时不自旋，回缺省 5s', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      for (const bad of [0, -3, Number.POSITIVE_INFINITY, 1e308, 1e-9]) {
        cleanup()
        const request = vi.fn()
        const baseline = await openSucceeded(request, 'r-1', 'A')
        request.mockImplementation(async (action: string, args: Record<string, unknown> = {}) => {
          if (action === 'report.regenerate') return ackPayload('r-2', { pollIntervalSeconds: bad })
          if (action === 'report.get' && args.reportId === 'r-2') return detailPayload('r-2', 'pending')
          if (action === 'report.list') return { status: 'ready', data: { items: [], nextCursor: null } }
          throw new Error(`unexpected action ${action} ${JSON.stringify(args)}`)
        })
        await confirmRegenerate()
        await vi.waitFor(() => expect(getCalls(request, 'report.get')).toBe(baseline + 1))
        await act(async () => { await vi.advanceTimersByTimeAsync(999) })
        // 缺省 5s：1 秒内不自旋。
        expect(getCalls(request, 'report.get')).toBe(baseline + 1)
        await act(async () => { await vi.advanceTimersByTimeAsync(4001) })
        expect(getCalls(request, 'report.get')).toBe(baseline + 2)
      }
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('RP02 复用在途目标与版本「当前」标记', () => {
  it('reused=true 打开在途目标，不新增第二次 regenerate；版本菜单只按 isCurrent 标当前', async () => {
    const request = vi.fn()
    await openSucceeded(request, 'r-1', 'A')
    request.mockImplementation(async (action: string, args: Record<string, unknown> = {}) => {
      if (action === 'report.regenerate') return ackPayload('r-4', { version: 4, status: 'running', reused: true })
      if (action === 'report.get' && args.reportId === 'r-4') return detailPayload('r-4', 'running')
      if (action === 'report.list' && args.allVersions === true) {
        return {
          status: 'ready',
          data: {
            items: [
              listRow('r-1', 'succeeded', 1),
              listRow('r-3', 'succeeded', 3, { isCurrent: true }),
              listRow('r-4', 'running', 4),
            ],
            nextCursor: null,
          },
        }
      }
      if (action === 'report.list') return { status: 'ready', data: { items: [listRow('r-1', 'succeeded', 1)], nextCursor: null } }
      throw new Error(`unexpected action ${action} ${JSON.stringify(args)}`)
    })
    await confirmRegenerate()
    // 目标是 r-4（在途）：源 r-1 正文被清空隔离，等待文案出现；写请求恰一次。
    await vi.waitFor(() => expect(screen.getByText(t('report.waitingTitle'))).not.toBeNull())
    expect(screen.queryByText('播放增量A')).toBeNull()
    expect(getCalls(request, 'report.regenerate')).toBe(1)
    // 版本菜单：anchor 显示选中（r-4 在途，不带「当前」）；r-3 是服务端当前版。
    fireEvent.click(await screen.findByRole('button', { name: t('report.version') }))
    const menu = await screen.findByRole('menu')
    const items = within(menu).getAllByRole('menuitem')
    expect(items.find(item => item.textContent?.includes('v4'))?.textContent).not.toContain(t('report.versionCurrent'))
    expect(items.find(item => item.textContent?.includes('v3'))?.textContent).toContain(t('report.versionCurrent'))
    // 在途目标不触发主列表静默刷新（只有 succeeded 才刷新）。
    expect(getAllVersionsCalls(request)).toHaveLength(2) // 打开 r-1 一次 + 打开 r-4 的版本清单一次
  })
})

describe('RP03 双击、导出与切回历史竞争', () => {
  it('连点确认只发一次再生成；目标加载中导出锁定；切回历史后导出对应旧版', async () => {
    const createObjectURL = vi.fn((blob: Blob) => `blob:mock-${blob.size}`)
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, writable: true, value: createObjectURL })
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    const request = vi.fn()
    await openSucceeded(request, 'r-1', 'A')
    request.mockImplementation(async (action: string, args: Record<string, unknown> = {}) => {
      if (action === 'report.regenerate') return ackPayload('r-2', { version: 2, status: 'pending' })
      if (action === 'report.list' && args.allVersions === true) return { status: 'ready', data: { items: [listRow('r-1', 'succeeded', 1, { isCurrent: true })], nextCursor: null } }
      if (action === 'report.get' && args.reportId === 'r-1') return detailPayload('r-1', 'succeeded', 'A')
      if (action === 'report.get' && args.reportId === 'r-2') return detailPayload('r-2', 'pending')
      throw new Error(`unexpected action ${action} ${JSON.stringify(args)}`)
    })
    fireEvent.click(screen.getByRole('button', { name: t('report.regenerate') }))
    const checkbox = await screen.findByRole('checkbox', { name: t('report.regenerateBody') }) as HTMLInputElement
    fireEvent.click(checkbox)
    await vi.waitFor(() => expect(checkbox.checked).toBe(true))
    const confirm = screen.getByRole('button', { name: t('report.regenerateConfirm') })
    fireEvent.click(confirm)
    fireEvent.click(confirm)
    expect(getCalls(request, 'report.regenerate')).toBe(1)
    // 目标详情加载中：正文清空、导出锁定，点击不产出文件（不导出旧正文）。
    await vi.waitFor(() => expect(getCalls(request, 'report.get')).toBe(2))
    const exportButton = screen.getByRole('button', { name: t('report.exportHtml') }) as HTMLButtonElement
    expect(exportButton.disabled).toBe(true)
    fireEvent.click(exportButton)
    expect(createObjectURL).not.toHaveBeenCalled()
    // 手动切回历史 v1：正文与导出对应旧版（合成标记 A）。
    fireEvent.click(await screen.findByRole('button', { name: t('report.version') }))
    const menu = await screen.findByRole('menu')
    fireEvent.click(within(menu).getByRole('menuitem', { name: /v1/u }))
    await vi.waitFor(() => expect(screen.getByText('播放增量A')).not.toBeNull())
    fireEvent.click(screen.getByRole('button', { name: t('report.exportHtml') }))
    await vi.waitFor(() => expect(createObjectURL).toHaveBeenCalledTimes(1))
    expect(await (createObjectURL.mock.calls[0]?.[0] as Blob).text()).toContain('播放增量A')
    clickSpy.mockRestore()
  })
})

describe('RP04 受理无可信目标：待核对候选', () => {
  it('丢响应进入待核对；候选翻到第二页；不自动重提也不武断认领', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const request = vi.fn()
      const baseline = await openSucceeded(request, 'r-1', 'A')
      request.mockImplementation(async (action: string, args: Record<string, unknown> = {}) => {
        if (action === 'report.regenerate') return { status: 'ready' }
        if (action === 'report.get' && args.reportId === 'r-9') return detailPayload('r-9', 'running')
        if (action === 'report.list' && args.allVersions === true) {
          if (args.cursor === undefined) return { status: 'ready', data: { items: [listRow('r-1', 'succeeded', 1)], nextCursor: 'c1' } }
          return { status: 'ready', data: { items: [listRow('r-9', 'running', 2), listRow('r-x', 'succeeded', 1, { periodStart: '2026-10-01' })], nextCursor: null } }
        }
        throw new Error(`unexpected action ${action} ${JSON.stringify(args)}`)
      })
      await confirmRegenerate()
      // 待核对标题出现；候选翻页带 cursor；无关周期候选被本地复核过滤。
      await vi.waitFor(() => expect(screen.getByText(t('report.verifyTitle'))).not.toBeNull())
      await vi.waitFor(() => expect(screen.getByText(/v2/u)).not.toBeNull())
      const verifyCalls = getAllVersionsCalls(request)
      // index 0 是打开源版时的版本清单；待核对翻页是 index 1（首页）与 index 2（cursor 页）。
      expect(verifyCalls[2]?.[1].cursor).toBe('c1')
      expect(screen.queryByText(/2026-10-01/u)).toBeNull()
      expect(getCalls(request, 'report.regenerate')).toBe(1)
      // 不武断认领：候选只提供查看入口，页面不自动打开任何候选。
      await act(async () => { await vi.advanceTimersByTimeAsync(20000) })
      expect(getCalls(request, 'report.regenerate')).toBe(1)
      expect(getCalls(request, 'report.get')).toBe(baseline)
      // 用户明确点开候选才读取该目标（定位 v2 候选行内的查看入口）。
      const row = screen.getByText(/v2/u).closest('tr') as HTMLElement
      fireEvent.click(within(row).getByRole('button', { name: t('report.view') }))
      await vi.waitFor(() => expect(screen.getByText(t('report.waitingTitle'))).not.toBeNull())
      expect(getArgs(request, 'report.get', baseline)?.reportId).toBe('r-9')
    } finally {
      vi.useRealTimers()
    }
  })

  it('候选为空与列表失败时保留待核对与刷新入口；全程不自动重提', async () => {
    const request = vi.fn()
    await openSucceeded(request, 'r-1', 'A')
    let failNext = false
    request.mockImplementation(async (action: string, args: Record<string, unknown> = {}) => {
      if (action === 'report.regenerate') return ackPayload(null)
      if (action === 'report.list' && args.allVersions === true) {
        if (failNext) throw new Error('workbench_unavailable')
        return { status: 'ready', data: { items: [], nextCursor: null } }
      }
      throw new Error(`unexpected action ${action} ${JSON.stringify(args)}`)
    })
    await confirmRegenerate()
    await vi.waitFor(() => expect(screen.getByText(t('report.verifyTitle'))).not.toBeNull())
    expect(screen.getByText(t('report.verifyEmpty'))).not.toBeNull()
    // 列表失败：保留待核对区 + 明确提示 + 刷新入口；失败不并入「查无候选」。
    fireEvent.click(screen.getByRole('button', { name: t('report.verifyRetry') }))
    failNext = true
    fireEvent.click(screen.getByRole('button', { name: t('report.verifyRetry') }))
    await vi.waitFor(() => expect(screen.getByText(t('report.verifyListFailed'))).not.toBeNull())
    expect(screen.queryByText(t('report.verifyEmpty'))).toBeNull()
    // 不自动重提。
    expect(getCalls(request, 'report.regenerate')).toBe(1)
  })
})

describe('RP05 重复游标有限停止与版本清单失败', () => {
  it('重复游标停止翻页并给出警示；候选仍可见', async () => {
    const request = vi.fn()
    await openSucceeded(request, 'r-1', 'A')
    request.mockImplementation(async (action: string, args: Record<string, unknown> = {}) => {
      if (action === 'report.regenerate') return ackPayload(null)
      if (action === 'report.list' && args.allVersions === true) {
        return { status: 'ready', data: { items: [listRow('r-1', 'succeeded', 1)], nextCursor: 'c1' } }
      }
      throw new Error(`unexpected action ${action} ${JSON.stringify(args)}`)
    })
    await confirmRegenerate()
    await vi.waitFor(() => expect(screen.getByText(t('report.verifyDuplicate'))).not.toBeNull())
    // 有限停止：同一游标不无限翻页（1 次打开源版清单 + 2 次待核对翻页）。
    expect(getAllVersionsCalls(request)).toHaveLength(3)
    expect(getCalls(request, 'report.regenerate')).toBe(1)
  })

  it('版本清单失败：详情正文保留并出现重试入口；重试成功后清单可用', async () => {
    let failVersions = true
    const request = vi.fn()
    request.mockImplementation(async (action: string, args: Record<string, unknown> = {}) => {
      if (action === 'report.get' && args.reportId === 'r-1') return detailPayload('r-1', 'succeeded', 'A')
      if (action === 'report.list' && args.allVersions === true) {
        if (failVersions) throw new Error('PERMISSION_DENIED')
        return { status: 'ready', data: { items: [listRow('r-1', 'succeeded', 1, { isCurrent: true })], nextCursor: null } }
      }
      if (action === 'report.list') return { status: 'ready', data: { items: [listRow('r-1', 'succeeded', 1, { isCurrent: true })], nextCursor: null } }
      throw new Error(`unexpected action ${action} ${JSON.stringify(args)}`)
    })
    render(<ReportPage {...pageProps(request)} />)
    fireEvent.click(await screen.findByRole('button', { name: t('report.view') }))
    await screen.findByText('播放增量A')
    // 版本清单失败不阻断可信详情：重试入口出现，正文仍在。
    await vi.waitFor(() => expect(screen.getByText(t('report.versionLoadFailed'))).not.toBeNull())
    failVersions = false
    fireEvent.click(screen.getByRole('button', { name: t('report.versionLoadFailed') }))
    await vi.waitFor(() => expect(screen.queryByText(t('report.versionLoadFailed'))).toBeNull())
    fireEvent.click(await screen.findByRole('button', { name: t('report.version') }))
    expect(await screen.findByRole('menu')).not.toBeNull()
  })

  it('版本清单页缺 items 键：清单按失败处理出现重试入口，不静默空菜单', async () => {
    const request = vi.fn()
    request.mockImplementation(async (action: string, args: Record<string, unknown> = {}) => {
      if (action === 'report.get') return detailPayload('r-1', 'succeeded', 'A')
      if (action === 'report.list' && args.allVersions === true) return { status: 'ready', data: { nextCursor: null } }
      if (action === 'report.list') return { status: 'ready', data: { items: [listRow('r-1', 'succeeded', 1, { isCurrent: true })], nextCursor: null } }
      throw new Error(`unexpected action ${action} ${JSON.stringify(args)}`)
    })
    render(<ReportPage {...pageProps(request)} />)
    fireEvent.click(await screen.findByRole('button', { name: t('report.view') }))
    await screen.findByText('播放增量A')
    // 严格页读取：缺 items 的成功包不是空清单，按读取失败给出重试入口；详情正文不受影响。
    await vi.waitFor(() => expect(screen.getByText(t('report.versionLoadFailed'))).not.toBeNull())
    expect(screen.getByText('播放增量A')).not.toBeNull()
  })

  it('版本清单分页重复游标：有限停止并提示清单未读取完整；详情正文与导出不受影响', async () => {
    const request = vi.fn()
    request.mockImplementation(async (action: string, args: Record<string, unknown> = {}) => {
      if (action === 'report.get') return detailPayload('r-1', 'succeeded', 'A')
      if (action === 'report.list' && args.allVersions === true) return { status: 'ready', data: { items: [listRow('r-1', 'succeeded', 1, { isCurrent: true })], nextCursor: 'again' } }
      if (action === 'report.list') return { status: 'ready', data: { items: [listRow('r-1', 'succeeded', 1, { isCurrent: true })], nextCursor: null } }
      throw new Error(`unexpected action ${action} ${JSON.stringify(args)}`)
    })
    render(<ReportPage {...pageProps(request)} />)
    fireEvent.click(await screen.findByRole('button', { name: t('report.view') }))
    await screen.findByText('播放增量A')
    // 有限停止：同一游标不无限翻页（首页 + 重复页，共 2 次读取）。
    await vi.waitFor(() => expect(getAllVersionsCalls(request)).toHaveLength(2))
    expect(getAllVersionsCalls(request)[1]?.[1].cursor).toBe('again')
    // 清单可能不止已读部分：给出「未读取完整」提示，不是静默停在已读部分。
    expect(screen.getByText(t('report.versionPartial'))).not.toBeNull()
    // 版本清单异常不丢可信详情：正文保留，导出仍可用。
    expect(screen.getByText('播放增量A')).not.toBeNull()
    expect(((screen.getByRole('button', { name: t('report.exportHtml') }) as HTMLButtonElement).disabled)).toBe(false)
  })

  it('版本菜单只收同类型同周期的版本：异周期与异类型行不进菜单且不打乱顺序', async () => {
    const request = vi.fn()
    request.mockImplementation(async (action: string, args: Record<string, unknown> = {}) => {
      if (action === 'report.get') return detailPayload('r-1', 'succeeded', 'A')
      if (action === 'report.list' && args.allVersions === true) {
        return {
          status: 'ready',
          data: {
            items: [
              listRow('r-1', 'succeeded', 1, { isCurrent: true }),
              listRow('r-2', 'succeeded', 2),
              { ...listRow('r-far', 'succeeded', 3), periodStart: '2025-01-01' },
              { ...listRow('r-weekly', 'succeeded', 4), reportType: 'weekly' },
            ],
            nextCursor: null,
          },
        }
      }
      if (action === 'report.list') return { status: 'ready', data: { items: [listRow('r-1', 'succeeded', 1, { isCurrent: true })], nextCursor: null } }
      throw new Error(`unexpected action ${action} ${JSON.stringify(args)}`)
    })
    render(<ReportPage {...pageProps(request)} />)
    fireEvent.click(await screen.findByRole('button', { name: t('report.view') }))
    await screen.findByText('播放增量A')
    fireEvent.click(await screen.findByRole('button', { name: t('report.version') }))
    const menu = await screen.findByRole('menu')
    const labels = within(menu).getAllByRole('menuitem').map(item => item.textContent ?? '')
    // 同类型同周期版本保留且保持服务端返回顺序；异周期（v3）与异类型（v4）不进菜单。
    expect(labels).toEqual([expect.stringContaining('v1'), expect.stringContaining('v2')])
    expect(labels.some(label => label.includes('v3'))).toBe(false)
    expect(labels.some(label => label.includes('v4'))).toBe(false)
  })

  it('版本行缺类型键或缺周期键：不当同类型同周期进菜单', async () => {
    const request = vi.fn()
    request.mockImplementation(async (action: string, args: Record<string, unknown> = {}) => {
      if (action === 'report.get') return detailPayload('r-1', 'succeeded', 'A')
      if (action === 'report.list' && args.allVersions === true) {
        return {
          status: 'ready',
          data: {
            items: [
              listRow('r-1', 'succeeded', 1, { isCurrent: true }),
              { ...listRow('r-noType', 'succeeded', 5), reportType: undefined },
              { ...listRow('r-noPeriod', 'succeeded', 6), periodStart: null, periodEnd: null },
            ],
            nextCursor: null,
          },
        }
      }
      if (action === 'report.list') return { status: 'ready', data: { items: [listRow('r-1', 'succeeded', 1, { isCurrent: true })], nextCursor: null } }
      throw new Error(`unexpected action ${action} ${JSON.stringify(args)}`)
    })
    render(<ReportPage {...pageProps(request)} />)
    fireEvent.click(await screen.findByRole('button', { name: t('report.view') }))
    await screen.findByText('播放增量A')
    fireEvent.click(await screen.findByRole('button', { name: t('report.version') }))
    const menu = await screen.findByRole('menu')
    const labels = within(menu).getAllByRole('menuitem').map(item => item.textContent ?? '')
    // 缺类型键与缺周期键的行不能证明同类型同周期：菜单只剩身份可信的 v1。
    expect(labels).toEqual([expect.stringContaining('v1')])
  })
})

describe('RP06 终态停轮与列表静默刷新', () => {
  it('轮询遇 failed 停轮并展示真实原因；不触发主列表刷新', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    errorText.mockClear()
    try {
      let targetStatus = 'running'
      const request = vi.fn()
      const baseline = await openSucceeded(request, 'r-1', 'A')
      request.mockImplementation(async (action: string, args: Record<string, unknown> = {}) => {
        if (action === 'report.regenerate') return ackPayload('r-2')
        if (action === 'report.get' && args.reportId === 'r-2') return detailPayload('r-2', targetStatus)
        if (action === 'report.list') return { status: 'ready', data: { items: [], nextCursor: null } }
        throw new Error(`unexpected action ${action} ${JSON.stringify(args)}`)
      })
      await confirmRegenerate()
      await vi.waitFor(() => expect(getCalls(request, 'report.get')).toBe(baseline + 1))
      targetStatus = 'failed'
      await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
      await vi.waitFor(() => expect(screen.getByText('错误:REPORT_MODEL_FAILED')).not.toBeNull())
      await act(async () => { await vi.advanceTimersByTimeAsync(15000) })
      expect(getCalls(request, 'report.get')).toBe(baseline + 2)
      // failed 不触发主列表静默刷新：主列表请求（非 allVersions）在 confirm 前后不变。
      const mainListCalls = request.mock.calls.filter(([action, args]) => action === 'report.list' && (args as Record<string, unknown>).allVersions !== true)
      expect(mainListCalls).toHaveLength(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('succeeded 后列表静默刷新失败：详情保留成功正文与导出，列表提示待刷新', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const createObjectURL = vi.fn((blob: Blob) => `blob:mock-${blob.size}`)
      Object.defineProperty(URL, 'createObjectURL', { configurable: true, writable: true, value: createObjectURL })
      const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
      let targetStatus = 'running'
      let failList = false
      const request = vi.fn()
      const baseline = await openSucceeded(request, 'r-1', 'A')
      request.mockImplementation(async (action: string, args: Record<string, unknown> = {}) => {
        if (action === 'report.regenerate') return ackPayload('r-2')
        if (action === 'report.get' && args.reportId === 'r-2') return targetStatus === 'running' ? detailPayload('r-2', 'running') : detailPayload('r-2', 'succeeded', 'B')
        if (action === 'report.list') {
          if (failList) throw new Error('workbench_unavailable')
          return { status: 'ready', data: { items: [], nextCursor: null } }
        }
        throw new Error(`unexpected action ${action} ${JSON.stringify(args)}`)
      })
      await confirmRegenerate()
      await vi.waitFor(() => expect(getCalls(request, 'report.get')).toBe(baseline + 1))
      targetStatus = 'succeeded'
      failList = true
      await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
      await vi.waitFor(() => expect(screen.getByText('播放增量B')).not.toBeNull())
      // 详情正文与导出不受列表刷新失败影响。
      const exportButton = screen.getByRole('button', { name: t('report.exportHtml') }) as HTMLButtonElement
      expect(exportButton.disabled).toBe(false)
      fireEvent.click(exportButton)
      expect(await (createObjectURL.mock.calls[0]?.[0] as Blob).text()).toContain('播放增量B')
      // 返回列表：列表保留打开前的行，只提示待刷新（不整块错误）。
      fireEvent.click(screen.getByRole('button', { name: t('report.back') }))
      await vi.waitFor(() => expect(screen.getByText(t('report.listStale'))).not.toBeNull())
      expect(screen.getByRole('button', { name: t('report.view') })).not.toBeNull()
      clickSpy.mockRestore()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('RP07 慢响应与在途合并', () => {
  it('慢于轮询间隔的在途读：合并不并发，结算后按间隔续查；连续慢成功不报错', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const request = vi.fn()
      const baseline = await openSucceeded(request, 'r-1', 'A')
      const gate = deferred<Record<string, unknown>>()
      let slow = true
      request.mockImplementation(async (action: string, args: Record<string, unknown> = {}) => {
        if (action === 'report.get' && args.reportId === 'r-2') {
          if (slow) return gate.promise
          return detailPayload('r-2', 'succeeded', 'B')
        }
        if (action === 'report.regenerate') return ackPayload('r-2', { pollIntervalSeconds: 1 })
        if (action === 'report.list') return { status: 'ready', data: { items: [], nextCursor: null } }
        throw new Error(`unexpected action ${action} ${JSON.stringify(args)}`)
      })
      await confirmRegenerate()
      await vi.waitFor(() => expect(getCalls(request, 'report.get')).toBe(baseline + 1))
      // 在途挂起跨越多个间隔：tick 合并在途读，不另发请求。
      await act(async () => { await vi.advanceTimersByTimeAsync(3000) })
      expect(getCalls(request, 'report.get')).toBe(baseline + 1)
      gate.release(detailPayload('r-2', 'running'))
      await act(async () => { await Promise.resolve() })
      await vi.waitFor(() => expect(screen.getByText(t('report.generating'))).not.toBeNull())
      // 结算后按 1s 间隔续查。
      await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
      expect(getCalls(request, 'report.get')).toBe(baseline + 2)
      slow = false
      await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
      await vi.waitFor(() => expect(screen.getByText('播放增量B')).not.toBeNull())
      expect(screen.queryByText(new RegExp(t('report.pollPaused'), 'u'))).toBeNull()
      onNotice.mockClear()
      expect(onNotice).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('RP08 失败容忍与查询暂停', () => {
  it('四次失败后成功清零；再五连败进入查询暂停；重试重建观察不发写请求', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      let failing = true
      let successNext = false
      let firstTargetRead = true
      const request = vi.fn()
      const baseline = await openSucceeded(request, 'r-1', 'A')
      request.mockImplementation(async (action: string, args: Record<string, unknown> = {}) => {
        if (action === 'report.get' && args.reportId === 'r-2') {
          if (firstTargetRead) { firstTargetRead = false; return detailPayload('r-2', 'running') }
          if (successNext) {
            successNext = false
            return detailPayload('r-2', 'running')
          }
          if (failing) throw new Error('workbench_unavailable')
          return detailPayload('r-2', 'succeeded', 'B')
        }
        if (action === 'report.regenerate') return ackPayload('r-2', { pollIntervalSeconds: 1 })
        if (action === 'report.list') return { status: 'ready', data: { items: [], nextCursor: null } }
        throw new Error(`unexpected action ${action} ${JSON.stringify(args)}`)
      })
      await confirmRegenerate()
      await vi.waitFor(() => expect(getCalls(request, 'report.get')).toBe(baseline + 1))
      // 失败 1–4：仍按间隔续查（未达 5 不暂停）。
      for (let round = 0; round < 4; round += 1) {
        await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
        await vi.waitFor(() => expect(getCalls(request, 'report.get')).toBe(baseline + round + 2))
      }
      expect(screen.queryByText(new RegExp(t('report.pollPaused'), 'u'))).toBeNull()
      // 第 5 次结算成功：失败计数清零，继续轮询。
      successNext = true
      await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
      await vi.waitFor(() => expect(getCalls(request, 'report.get')).toBe(baseline + 6))
      // 再连续 5 次失败：查询暂停。
      await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
      await vi.waitFor(() => expect(screen.getByText(new RegExp(t('report.pollPaused'), 'u'))).not.toBeNull())
      const settled = getCalls(request, 'report.get')
      await act(async () => { await vi.advanceTimersByTimeAsync(10000) })
      expect(getCalls(request, 'report.get')).toBe(settled)
      // 重试重建完整观察：重新首读并继续轮询；全程零写请求。
      failing = false
      fireEvent.click(screen.getByRole('button', { name: t('report.retry') }))
      await vi.waitFor(() => expect(getCalls(request, 'report.get')).toBe(settled + 1))
      expect(getCalls(request, 'report.regenerate')).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('RP09 关闭与切版竞争', () => {
  it('首次详情未返回时关闭：旧结果不抢页面、无新请求、无旧错误', async () => {
    onNotice.mockClear()
    const request = vi.fn()
    const baseline = await openSucceeded(request, 'r-1', 'A')
    const gate = deferred<Record<string, unknown>>()
    request.mockImplementation(async (action: string, args: Record<string, unknown> = {}) => {
      if (action === 'report.get' && args.reportId === 'r-2') return gate.promise
      if (action === 'report.regenerate') return ackPayload('r-2')
      if (action === 'report.list') return { status: 'ready', data: { items: [listRow('r-1', 'succeeded', 1, { isCurrent: true })], nextCursor: null } }
      throw new Error(`unexpected action ${action} ${JSON.stringify(args)}`)
    })
    await confirmRegenerate()
    await vi.waitFor(() => expect(getCalls(request, 'report.get')).toBe(baseline + 1))
    const listBefore = getCalls(request, 'report.list')
    // 关闭后放行旧详情：列表视图不被抢焦点，无旧错误通知，无后续请求。
    fireEvent.click(screen.getByRole('button', { name: t('report.back') }))
    expect(screen.getByRole('button', { name: t('report.view') })).not.toBeNull()
    gate.release(detailPayload('r-2', 'succeeded', 'B'))
    await act(async () => { await Promise.resolve() })
    expect(onNotice).not.toHaveBeenCalled()
    expect(getCalls(request, 'report.get')).toBe(baseline + 1)
    expect(getCalls(request, 'report.list')).toBe(listBefore)
    expect(screen.queryByText('播放增量B')).toBeNull()
  })

  it('回执在途时切版：放行后旧回执不打开目标，新视图版本清单正常写入', async () => {
    onNotice.mockClear()
    const request = vi.fn()
    await openSucceeded(request, 'r-1', 'A')
    const versionsGate = deferred<Record<string, unknown>>()
    const ackGate = deferred<Record<string, unknown>>()
    request.mockImplementation(async (action: string, args: Record<string, unknown> = {}) => {
      if (action === 'report.get') return detailPayload(String(args.reportId), 'succeeded', String(args.reportId) === 'r-2' ? 'B' : 'A')
      if (action === 'report.regenerate') return ackGate.promise
      if (action === 'report.list' && args.allVersions === true) return versionsGate.promise
      throw new Error(`unexpected action ${action} ${JSON.stringify(args)}`)
    })
    await confirmRegenerate()
    await vi.waitFor(() => expect(getCalls(request, 'report.regenerate')).toBe(1))
    // 回执挂起中手动切回历史 r-1（打开详情 + 版本清单挂起）。
    fireEvent.click(screen.getByRole('button', { name: t('report.version') }))
    const menu = await screen.findByRole('menu')
    fireEvent.click(within(menu).getByRole('menuitem', { name: /v1/u }))
    await vi.waitFor(() => expect(screen.getByText('播放增量A')).not.toBeNull())
    const getBefore = getCalls(request, 'report.get')
    // 放行旧回执（r-2 目标）：不抢走用户正在看的 r-1，也不再发详情请求。
    ackGate.release(ackPayload('r-2'))
    await act(async () => { await Promise.resolve() })
    await act(async () => { await Promise.resolve() })
    expect(getCalls(request, 'report.get')).toBe(getBefore)
    expect(screen.getByText('播放增量A')).not.toBeNull()
    // 放行新视图自己的版本清单：按服务端事实写入（v1 是当前版）。
    versionsGate.release({ status: 'ready', data: { items: [listRow('r-1', 'succeeded', 1, { isCurrent: true })], nextCursor: null } })
    await act(async () => { await Promise.resolve() })
    fireEvent.click(screen.getByRole('button', { name: t('report.version') }))
    const opened = await screen.findByRole('menu')
    expect(within(opened).getAllByRole('menuitem').map(item => item.textContent)).toEqual(['v1 · 已生成（当前）'])
    expect(onNotice).not.toHaveBeenCalled()
  })
})

describe('RP10 坏包与其他 ID：不可信载荷', () => {
  it('详情返回其他 ID：不展示错误内容、不解锁导出、不进入轮询', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    errorText.mockClear()
    try {
      const request = vi.fn()
      request.mockImplementation(async (action: string, args: Record<string, unknown> = {}) => {
        if (action === 'report.list') return { status: 'ready', data: { items: [listRow('r-1', 'succeeded', 1)], nextCursor: null } }
        if (action === 'report.get') return detailPayload('r-other', 'succeeded', '其他版本正文')
        throw new Error(`unexpected action ${action} ${JSON.stringify(args)}`)
      })
      render(<ReportPage {...pageProps(request, { requestFailedCode: 'douyin_operation_request_failed' })} />)
      fireEvent.click(await screen.findByRole('button', { name: t('report.view') }))
      // 不可信载荷：不渲染坏包正文；DataState 错误块出现，兜底码经 errorText 上报
      // （DataState 错误态不渲染 children，文案断言走 errorText 调用）。
      await vi.waitFor(() => expect(screen.getByText('加载失败')).not.toBeNull())
      expect(screen.queryByText(/其他版本正文/u)).toBeNull()
      expect(errorText).toHaveBeenCalledWith('douyin_operation_request_failed')
      const exportButton = screen.getByRole('button', { name: t('report.exportHtml') }) as HTMLButtonElement
      expect(exportButton.disabled).toBe(true)
      // 不按缺省 pending 无限轮询。
      await act(async () => { await vi.advanceTimersByTimeAsync(30000) })
      expect(getCalls(request, 'report.get')).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('目标不含有效状态（缺 status 或未知值）：同样不可信且不无限轮询', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      for (const brokenStatus of [undefined, 'queued']) {
        cleanup()
        const request = vi.fn()
        request.mockImplementation(async (action: string, args: Record<string, unknown> = {}) => {
          if (action === 'report.list') return { status: 'ready', data: { items: [listRow('r-1', 'succeeded', 1)], nextCursor: null } }
          if (action === 'report.get') {
            const payload = detailPayload('r-1', 'running')
            const report = (payload as { data: { report: Record<string, unknown> } }).data.report
            if (brokenStatus === undefined) delete report.status
            else report.status = brokenStatus
            return payload
          }
          throw new Error(`unexpected action ${action} ${JSON.stringify(args)}`)
        })
        render(<ReportPage {...pageProps(request)} />)
        fireEvent.click(await screen.findByRole('button', { name: t('report.view') }))
        // 坏包不渲染内容：加载失败块出现（未注入兜底码时不渲染错误详情段）。
        await vi.waitFor(() => expect(screen.getByText('加载失败')).not.toBeNull())
        expect(screen.queryByText(t('report.waitingTitle'))).toBeNull()
        await act(async () => { await vi.advanceTimersByTimeAsync(30000) })
        expect(getCalls(request, 'report.get')).toBe(1)
      }
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('RP04 写请求结果未知与不可恢复拒绝', () => {
  it('regenerate 传输失败（host_unreachable）：进入只读核对，不弹拒绝通知、不重提', async () => {
    onNotice.mockClear()
    const request = vi.fn()
    await openSucceeded(request, 'r-1', 'A')
    request.mockImplementation(async (action: string, args: Record<string, unknown> = {}) => {
      if (action === 'report.regenerate') throw new Error('host_unreachable')
      if (action === 'report.list' && args.allVersions === true) {
        return { status: 'ready', data: { items: [listRow('r-1', 'succeeded', 1)], nextCursor: null } }
      }
      throw new Error(`unexpected action ${action} ${JSON.stringify(args)}`)
    })
    await confirmRegenerate()
    // 待核对视图出现且候选读取已发起（只读核对，不重提）。
    await vi.waitFor(() => expect(screen.getByText(t('report.verifyTitle'))).not.toBeNull())
    await vi.waitFor(() => expect(getAllVersionsCalls(request).length).toBeGreaterThan(1))
    expect(onNotice).not.toHaveBeenCalled()
    expect(getCalls(request, 'report.regenerate')).toBe(1)
  })

  it('regenerate 幂等结果未知（IDEMPOTENCY_OUTCOME_UNKNOWN）：同样进入只读核对', async () => {
    onNotice.mockClear()
    const request = vi.fn()
    await openSucceeded(request, 'r-1', 'A')
    request.mockImplementation(async (action: string, args: Record<string, unknown> = {}) => {
      if (action === 'report.regenerate') throw new Error('IDEMPOTENCY_OUTCOME_UNKNOWN')
      if (action === 'report.list' && args.allVersions === true) {
        return { status: 'ready', data: { items: [], nextCursor: null } }
      }
      throw new Error(`unexpected action ${action} ${JSON.stringify(args)}`)
    })
    await confirmRegenerate()
    await vi.waitFor(() => expect(screen.getByText(t('report.verifyTitle'))).not.toBeNull())
    expect(screen.getByText(t('report.verifyEmpty'))).not.toBeNull()
    expect(onNotice).not.toHaveBeenCalled()
    expect(getCalls(request, 'report.regenerate')).toBe(1)
  })

  // 连接器发出后超时/取消与平台兜底码：写请求可能已被受理，即使未经
  // requestFailedCode 注入（兜底码缺失或未注入的平台）也保守归入结果未知。
  it.each(['workbench_call_timeout', 'workbench_call_cancelled', 'xhs_operation_request_failed'])('regenerate 带 code 投影的结果未知错误（%s）：进入只读核对，不弹拒绝通知、不重提', async (code) => {
    onNotice.mockClear()
    const request = vi.fn()
    await openSucceeded(request, 'r-1', 'A')
    request.mockImplementation(async (action: string, args: Record<string, unknown> = {}) => {
      if (action === 'report.regenerate') throw Object.assign(new Error(code), { code })
      if (action === 'report.list' && args.allVersions === true) {
        return { status: 'ready', data: { items: [], nextCursor: null } }
      }
      throw new Error(`unexpected action ${action} ${JSON.stringify(args)}`)
    })
    await confirmRegenerate()
    await vi.waitFor(() => expect(screen.getByText(t('report.verifyTitle'))).not.toBeNull())
    expect(onNotice).not.toHaveBeenCalled()
    expect(getCalls(request, 'report.regenerate')).toBe(1)
  })

  // 各平台路由把传输失败收敛进自己的兜底码并经 requestFailedCode 注入（xhs /
  // douyin 注入形态）；带 code 投影与消息同值，不得按拒绝处理。
  it.each(['xhs_operation_request_failed', 'douyin_operation_request_failed'])('平台兜底码经 requestFailedCode 注入形态（%s）：进入只读核对', async (code) => {
    onNotice.mockClear()
    const request = vi.fn()
    request.mockImplementation(async (action: string, args: Record<string, unknown> = {}) => {
      if (action === 'report.list' && args.allVersions === true) {
        return { status: 'ready', data: { items: [], nextCursor: null } }
      }
      if (action === 'report.list') return { status: 'ready', data: { items: [listRow('r-1', 'succeeded', 1, { isCurrent: true })], nextCursor: null } }
      if (action === 'report.get' && args.reportId === 'r-1') return detailPayload('r-1', 'succeeded', 'A')
      if (action === 'report.regenerate') throw Object.assign(new Error(code), { code })
      throw new Error(`unexpected action ${action} ${JSON.stringify(args)}`)
    })
    render(<ReportPage {...pageProps(request, { requestFailedCode: code })} />)
    fireEvent.click(await screen.findByRole('button', { name: t('report.view') }))
    await screen.findByText('播放增量A')
    await confirmRegenerate()
    await vi.waitFor(() => expect(screen.getByText(t('report.verifyTitle'))).not.toBeNull())
    expect(onNotice).not.toHaveBeenCalled()
    expect(getCalls(request, 'report.regenerate')).toBe(1)
  })

  it('幂等处理中（IDEMPOTENCY_IN_PROGRESS）：结果未定，进入只读核对而非拒绝', async () => {
    onNotice.mockClear()
    const request = vi.fn()
    await openSucceeded(request, 'r-1', 'A')
    request.mockImplementation(async (action: string, args: Record<string, unknown> = {}) => {
      if (action === 'report.regenerate') throw new Error('IDEMPOTENCY_IN_PROGRESS')
      if (action === 'report.list' && args.allVersions === true) {
        return { status: 'ready', data: { items: [], nextCursor: null } }
      }
      throw new Error(`unexpected action ${action} ${JSON.stringify(args)}`)
    })
    await confirmRegenerate()
    await vi.waitFor(() => expect(screen.getByText(t('report.verifyTitle'))).not.toBeNull())
    expect(screen.getByText(t('report.verifyEmpty'))).not.toBeNull()
    expect(onNotice).not.toHaveBeenCalled()
    expect(getCalls(request, 'report.regenerate')).toBe(1)
  })

  it('请求函数抛非 Error 值：按注入兜底码保守归入结果未知，进入只读核对', async () => {
    onNotice.mockClear()
    const request = vi.fn()
    request.mockImplementation(async (action: string, args: Record<string, unknown> = {}) => {
      if (action === 'report.list' && args.allVersions === true) {
        return { status: 'ready', data: { items: [], nextCursor: null } }
      }
      if (action === 'report.list') return { status: 'ready', data: { items: [listRow('r-1', 'succeeded', 1, { isCurrent: true })], nextCursor: null } }
      if (action === 'report.get' && args.reportId === 'r-1') return detailPayload('r-1', 'succeeded', 'A')
      if (action === 'report.regenerate') return Promise.reject('non-error-cause')
      throw new Error(`unexpected action ${action} ${JSON.stringify(args)}`)
    })
    render(<ReportPage {...pageProps(request, { requestFailedCode: 'xhs_operation_request_failed' })} />)
    fireEvent.click(await screen.findByRole('button', { name: t('report.view') }))
    await screen.findByText('播放增量A')
    await confirmRegenerate()
    await vi.waitFor(() => expect(screen.getByText(t('report.verifyTitle'))).not.toBeNull())
    expect(onNotice).not.toHaveBeenCalled()
    expect(getCalls(request, 'report.regenerate')).toBe(1)
  })

  // 服务端报表业务码是权威业务答复（超时/失败可查看历史核对）：保留原因通知，
  // 不进入待核对，也不产生第二次写入。
  it.each(['REPORT_NOT_FOUND', 'REPORT_TIMEOUT'])('明确业务拒绝（%s）：保留原因通知，不进入待核对', async (code) => {
    onNotice.mockClear()
    const request = vi.fn()
    await openSucceeded(request, 'r-1', 'A')
    const listBefore = getAllVersionsCalls(request).length
    request.mockImplementation(async (action: string) => {
      if (action === 'report.regenerate') throw new Error(code)
      throw new Error(`unexpected action ${action}`)
    })
    await confirmRegenerate()
    await vi.waitFor(() => expect(onNotice).toHaveBeenCalledWith(`错误:${code}`))
    expect(screen.queryByText(t('report.verifyTitle'))).toBeNull()
    expect(getAllVersionsCalls(request).length).toBe(listBefore)
    expect(getCalls(request, 'report.regenerate')).toBe(1)
  })

  it('明确权限拒绝（UNAUTHORIZED，带 code 投影）：保留原因通知，不进入待核对', async () => {
    onNotice.mockClear()
    const request = vi.fn()
    await openSucceeded(request, 'r-1', 'A')
    const listBefore = getAllVersionsCalls(request).length
    request.mockImplementation(async (action: string) => {
      if (action === 'report.regenerate') throw Object.assign(new Error('UNAUTHORIZED'), { code: 'UNAUTHORIZED' })
      throw new Error(`unexpected action ${action}`)
    })
    await confirmRegenerate()
    await vi.waitFor(() => expect(onNotice).toHaveBeenCalledWith('错误:UNAUTHORIZED'))
    expect(screen.queryByText(t('report.verifyTitle'))).toBeNull()
    expect(getAllVersionsCalls(request).length).toBe(listBefore)
    expect(getCalls(request, 'report.regenerate')).toBe(1)
  })

  it('轮询遇权限拒绝（forbidden）：立即暂停查询并给出对应原因，不重试 5 次', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    errorText.mockClear()
    try {
      let firstRead = true
      const request = vi.fn()
      const baseline = await openSucceeded(request, 'r-1', 'A')
      request.mockImplementation(async (action: string, args: Record<string, unknown> = {}) => {
        if (action === 'report.regenerate') return ackPayload('r-2')
        if (action === 'report.get' && args.reportId === 'r-2') {
          if (firstRead) {
            firstRead = false
            return detailPayload('r-2', 'running')
          }
          throw new Error('forbidden')
        }
        if (action === 'report.list') return { status: 'ready', data: { items: [], nextCursor: null } }
        throw new Error(`unexpected action ${action} ${JSON.stringify(args)}`)
      })
      await confirmRegenerate()
      await vi.waitFor(() => expect(getCalls(request, 'report.get')).toBe(baseline + 1))
      await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
      // 第一次权限失败即暂停：不再按连续失败容忍重试。
      await vi.waitFor(() => expect(screen.getByText(new RegExp(t('report.pollPaused'), 'u'))).not.toBeNull())
      expect(getCalls(request, 'report.get')).toBe(baseline + 2)
      await act(async () => { await vi.advanceTimersByTimeAsync(30000) })
      expect(getCalls(request, 'report.get')).toBe(baseline + 2)
      // 暂停提示直接给出权限拒绝的原因（errorText('forbidden')）。
      expect(errorText).toHaveBeenCalledWith('forbidden')
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('RP09 关闭/重开与在途读竞争', () => {
  it('首读未返回时关闭再立刻重开同一目标：新视图发出自己的读取，旧回执不毒化', async () => {
    const request = vi.fn()
    const baseline = await openSucceeded(request, 'r-1', 'A')
    const gate1 = deferred<Record<string, unknown>>()
    const gate2 = deferred<Record<string, unknown>>()
    let targetReads = 0
    request.mockImplementation(async (action: string, args: Record<string, unknown> = {}) => {
      if (action === 'report.get' && args.reportId === 'r-1') {
        targetReads += 1
        return targetReads === 1 ? gate1.promise : gate2.promise
      }
      if (action === 'report.list') return { status: 'ready', data: { items: [listRow('r-1', 'succeeded', 1, { isCurrent: true })], nextCursor: null } }
      throw new Error(`unexpected action ${action} ${JSON.stringify(args)}`)
    })
    // 打开（读挂起）→ 关闭 → 立刻重开：新视图必须发出自己的读取。
    fireEvent.click(screen.getByRole('button', { name: t('report.back') }))
    fireEvent.click(screen.getByRole('button', { name: t('report.view') }))
    await vi.waitFor(() => expect(getCalls(request, 'report.get')).toBe(baseline + 1))
    fireEvent.click(screen.getByRole('button', { name: t('report.back') }))
    fireEvent.click(screen.getByRole('button', { name: t('report.view') }))
    await vi.waitFor(() => expect(getCalls(request, 'report.get')).toBe(baseline + 2))
    // 旧回执先到：不写入新视图。
    gate1.release(detailPayload('r-1', 'succeeded', 'OLD'))
    await act(async () => { await Promise.resolve() })
    expect(screen.queryByText('播放增量OLD')).toBeNull()
    // 新视图自己的回执到达：正文就绪（不永久加载）。
    gate2.release(detailPayload('r-1', 'succeeded', 'NEW'))
    await vi.waitFor(() => expect(screen.getByText('播放增量NEW')).not.toBeNull())
  })

  it('在途未返回时经列表切换 A→B→A：每次打开都发出自己的读取，迟到回执不串版', async () => {
    const gates = [deferred<Record<string, unknown>>(), deferred<Record<string, unknown>>(), deferred<Record<string, unknown>>()]
    let reads = 0
    const request = vi.fn(async (action: string, args: Record<string, unknown> = {}) => {
      if (action === 'report.get') {
        reads += 1
        return gates[reads - 1]?.promise ?? detailPayload(String(args.reportId), 'succeeded')
      }
      if (action === 'report.list' && args.allVersions === true) {
        return { status: 'ready', data: { items: [listRow('r-1', 'succeeded', 1, { isCurrent: true })], nextCursor: null } }
      }
      if (action === 'report.list') {
        return { status: 'ready', data: { items: [listRow('r-1', 'succeeded', 1, { isCurrent: true }), listRow('r-2', 'succeeded', 1)], nextCursor: null } }
      }
      throw new Error(`unexpected action ${action} ${JSON.stringify(args)}`)
    })
    render(<ReportPage {...pageProps(request)} />)
    // 打开 A（读挂起）→ 返回列表 → 打开 B（读挂起）→ 返回 → 打开 A。
    const viewButtons = await screen.findAllByRole('button', { name: t('report.view') })
    fireEvent.click(viewButtons[0] as HTMLElement)
    await vi.waitFor(() => expect(getCalls(request, 'report.get')).toBe(1))
    fireEvent.click(screen.getByRole('button', { name: t('report.back') }))
    fireEvent.click(within(screen.getByRole('table')).getAllByRole('button', { name: t('report.view') })[1] as HTMLElement)
    await vi.waitFor(() => expect(getCalls(request, 'report.get')).toBe(2))
    fireEvent.click(screen.getByRole('button', { name: t('report.back') }))
    fireEvent.click(within(screen.getByRole('table')).getAllByRole('button', { name: t('report.view') })[0] as HTMLElement)
    // 回到 A：发新读取（不合并 B 期间的旧在途），共 3 次。
    await vi.waitFor(() => expect(getCalls(request, 'report.get')).toBe(3))
    gates[2]?.release(detailPayload('r-1', 'succeeded', 'A2'))
    await vi.waitFor(() => expect(screen.getByText('播放增量A2')).not.toBeNull())
    // 更早的迟到回执不串版：旧 A 与 B 的回执都不写入当前视图。
    gates[0]?.release(detailPayload('r-1', 'succeeded', 'OLD-A'))
    gates[1]?.release(detailPayload('r-2', 'succeeded', 'OLD-B'))
    await act(async () => { await Promise.resolve() })
    expect(screen.queryByText('播放增量OLD-A')).toBeNull()
    expect(screen.queryByText('播放增量OLD-B')).toBeNull()
    expect(screen.getByText('播放增量A2')).not.toBeNull()
  })

  it('提交中关闭再重开：新视图忙碌与确认状态清零，迟到受理不抢页面', async () => {
    onNotice.mockClear()
    const request = vi.fn()
    await openSucceeded(request, 'r-1', 'A')
    const regenGate = deferred<Record<string, unknown>>()
    request.mockImplementation(async (action: string, args: Record<string, unknown> = {}) => {
      if (action === 'report.regenerate') return regenGate.promise
      if (action === 'report.get') return detailPayload(String(args.reportId), 'succeeded', String(args.reportId) === 'r-1' ? 'A' : 'B')
      if (action === 'report.list' && args.allVersions === true) {
        return { status: 'ready', data: { items: [listRow('r-1', 'succeeded', 1, { isCurrent: true })], nextCursor: null } }
      }
      if (action === 'report.list') return { status: 'ready', data: { items: [listRow('r-1', 'succeeded', 1, { isCurrent: true })], nextCursor: null } }
      throw new Error(`unexpected action ${action} ${JSON.stringify(args)}`)
    })
    await confirmRegenerate()
    await vi.waitFor(() => expect(getCalls(request, 'report.regenerate')).toBe(1))
    expect((screen.getByRole('button', { name: t('report.submitting') }) as HTMLButtonElement).disabled).toBe(true)
    // 提交中关闭 → 重开同一目标：新视图不残留提交中忙态。
    fireEvent.click(screen.getByRole('button', { name: t('report.back') }))
    fireEvent.click(await screen.findByRole('button', { name: t('report.view') }))
    await vi.waitFor(() => expect(screen.getByText('播放增量A')).not.toBeNull())
    const regenButton = screen.getByRole('button', { name: t('report.regenerate') }) as HTMLButtonElement
    expect(regenButton.disabled).toBe(false)
    expect(screen.queryByText(t('report.submitting'))).toBeNull()
    // 迟到的受理回执不抢新页面（不打开 r-2）。
    regenGate.release(ackPayload('r-2'))
    await act(async () => { await Promise.resolve() })
    await act(async () => { await Promise.resolve() })
    expect(screen.queryByText('播放增量B')).toBeNull()
    expect(screen.getByText('播放增量A')).not.toBeNull()
  })
})

describe('RP04/RP05 待核对候选的坏页、周期与有界分页', () => {
  it('候选页 items 为字符串（坏页）：显示数据异常提示而不是空候选', async () => {
    const request = vi.fn()
    await openSucceeded(request, 'r-1', 'A')
    request.mockImplementation(async (action: string, args: Record<string, unknown> = {}) => {
      if (action === 'report.regenerate') return ackPayload(null)
      if (action === 'report.list' && args.allVersions === true) {
        return { status: 'ready', data: { items: 'not-an-array', nextCursor: null } }
      }
      throw new Error(`unexpected action ${action} ${JSON.stringify(args)}`)
    })
    await confirmRegenerate()
    await vi.waitFor(() => expect(screen.getByText(t('report.verifyTitle'))).not.toBeNull())
    // 坏页与无结果分开：给出数据异常提示，不误报「未查询到候选」。
    await vi.waitFor(() => expect(screen.getByText(t('report.verifyBadPage'))).not.toBeNull())
    expect(screen.queryByText(t('report.verifyEmpty'))).toBeNull()
    expect(getCalls(request, 'report.regenerate')).toBe(1)
  })

  it('候选页缺 items 键（成功包）：坏页提示而不是空候选', async () => {
    const request = vi.fn()
    await openSucceeded(request, 'r-1', 'A')
    request.mockImplementation(async (action: string, args: Record<string, unknown> = {}) => {
      if (action === 'report.regenerate') return ackPayload(null)
      if (action === 'report.list' && args.allVersions === true) return { status: 'ready', data: { nextCursor: null } }
      throw new Error(`unexpected action ${action} ${JSON.stringify(args)}`)
    })
    await confirmRegenerate()
    await vi.waitFor(() => expect(screen.getByText(t('report.verifyTitle'))).not.toBeNull())
    // 缺 items 的成功包不是空列表：按坏页提示并提供刷新入口，不并入无结果。
    await vi.waitFor(() => expect(screen.getByText(t('report.verifyBadPage'))).not.toBeNull())
    expect(screen.queryByText(t('report.verifyEmpty'))).toBeNull()
    expect(getCalls(request, 'report.regenerate')).toBe(1)
  })

  it('候选行损坏（非对象行 / 行缺 reportId）：整页算坏页，不静默剔除伪装成更短清单', async () => {
    const brokenPages: unknown[][] = [['garbage'], [{ ...listRow('r-broken', 'running', 2), reportId: null }]]
    for (const rows of brokenPages) {
      cleanup()
      const request = vi.fn()
      await openSucceeded(request, 'r-1', 'A')
      request.mockImplementation(async (action: string, args: Record<string, unknown> = {}) => {
        if (action === 'report.regenerate') return ackPayload(null)
        if (action === 'report.list' && args.allVersions === true) return { status: 'ready', data: { items: rows, nextCursor: null } }
        throw new Error(`unexpected action ${action} ${JSON.stringify(args)}`)
      })
      await confirmRegenerate()
      await vi.waitFor(() => expect(screen.getByText(t('report.verifyBadPage'))).not.toBeNull())
      expect(screen.queryByText(t('report.verifyEmpty'))).toBeNull()
      expect(getCalls(request, 'report.regenerate')).toBe(1)
    }
  })

  it('候选页游标非字符串（如数字）：坏页而不是伪装成「无下一页」', async () => {
    const request = vi.fn()
    await openSucceeded(request, 'r-1', 'A')
    request.mockImplementation(async (action: string, args: Record<string, unknown> = {}) => {
      if (action === 'report.regenerate') return ackPayload(null)
      if (action === 'report.list' && args.allVersions === true) return { status: 'ready', data: { items: [listRow('r-1', 'succeeded', 1)], nextCursor: 42 } }
      throw new Error(`unexpected action ${action} ${JSON.stringify(args)}`)
    })
    await confirmRegenerate()
    await vi.waitFor(() => expect(screen.getByText(t('report.verifyBadPage'))).not.toBeNull())
    expect(screen.queryByText(t('report.verifyEmpty'))).toBeNull()
    expect(getCalls(request, 'report.regenerate')).toBe(1)
  })

  it('候选行缺周期键：不当同周期匹配显示', async () => {
    const request = vi.fn()
    await openSucceeded(request, 'r-1', 'A')
    const noPeriodRow = { ...listRow('r-np', 'running', 3), periodStart: null, periodEnd: null }
    request.mockImplementation(async (action: string, args: Record<string, unknown> = {}) => {
      if (action === 'report.regenerate') return ackPayload(null)
      if (action === 'report.list' && args.allVersions === true) {
        return { status: 'ready', data: { items: [listRow('r-9', 'running', 2), noPeriodRow], nextCursor: null } }
      }
      throw new Error(`unexpected action ${action} ${JSON.stringify(args)}`)
    })
    await confirmRegenerate()
    await vi.waitFor(() => expect(screen.getByText(/v2/u)).not.toBeNull())
    // 源周期 2026-11-20：r-9 匹配显示；r-np 缺周期键，不当同周期匹配。
    expect(screen.queryByText(/v3/u)).toBeNull()
  })

  it('候选翻页有界：无限新游标时有限停止并显示继续入口；显式继续读下一批', async () => {
    const request = vi.fn()
    await openSucceeded(request, 'r-1', 'A')
    let pageSeq = 0
    request.mockImplementation(async (action: string, args: Record<string, unknown> = {}) => {
      if (action === 'report.regenerate') return ackPayload(null)
      if (action === 'report.list' && args.allVersions === true) {
        pageSeq += 1
        // 护栏：病态服务端无限发新游标时防止测试挂死；正常实现远达不到。
        if (pageSeq > 30) throw new Error('guard: unbounded paging')
        return { status: 'ready', data: { items: [listRow(`r-${pageSeq}`, 'running', pageSeq)], nextCursor: `c-${pageSeq}` } }
      }
      throw new Error(`unexpected action ${action} ${JSON.stringify(args)}`)
    })
    await confirmRegenerate()
    await vi.waitFor(() => expect(screen.getByText(t('report.verifyTitle'))).not.toBeNull())
    // 有界停止：单次读取页数有限，出现继续读取入口（候选可见）。
    await vi.waitFor(() => expect(screen.getByRole('button', { name: t('report.verifyMore') })).not.toBeNull())
    expect(pageSeq).toBeLessThanOrEqual(6)
    expect(screen.getAllByText(/^v1$/u).length).toBeGreaterThan(0)
    // 显式继续：从已读位置续读下一批（每批仍有界），不是从头重读。
    const afterFirstBatch = pageSeq
    fireEvent.click(screen.getByRole('button', { name: t('report.verifyMore') }))
    await vi.waitFor(() => expect(pageSeq).toBeGreaterThan(afterFirstBatch))
    expect(pageSeq).toBeLessThanOrEqual(afterFirstBatch + 5)
    // 继续后的候选并入同一列表（不丢前一批）。
    expect(screen.getAllByText(/^v1$/u).length).toBeGreaterThan(0)
  })

  it('待核对读取中再次刷新：读取提示可见，旧读取的迟到响应被丢弃，只应用最新读取', async () => {
    const request = vi.fn()
    await openSucceeded(request, 'r-1', 'A')
    const stalePage = deferred<Record<string, unknown>>()
    const freshPage = deferred<Record<string, unknown>>()
    let verifyLoads = 0
    request.mockImplementation(async (action: string, args: Record<string, unknown> = {}) => {
      if (action === 'report.regenerate') return ackPayload(null)
      if (action === 'report.list' && args.allVersions === true) {
        verifyLoads += 1
        // 计数自替换实现起：打开源版时的清单读取发生在替换前，不经过本实现；
        // 1 是首次待核对读取，2 是刷新后的读取。
        if (verifyLoads === 1) return stalePage.promise
        if (verifyLoads === 2) return freshPage.promise
        return { status: 'ready', data: { items: [listRow('r-1', 'succeeded', 1)], nextCursor: null } }
      }
      throw new Error(`unexpected action ${action} ${JSON.stringify(args)}`)
    })
    await confirmRegenerate()
    await vi.waitFor(() => expect(verifyLoads).toBe(1))
    // 读取中：待核对区显示读取提示，刷新入口可用。
    await vi.waitFor(() => expect(screen.getByText(t('report.refreshing'))).not.toBeNull())
    fireEvent.click(screen.getByRole('button', { name: t('report.verifyRetry') }))
    await vi.waitFor(() => expect(verifyLoads).toBe(2))
    // 旧读取先迟到返回：请求身份已作废，结果不写入页面。
    stalePage.release({ status: 'ready', data: { items: [listRow('r-stale', 'running', 9)], nextCursor: null } })
    await act(async () => {})
    freshPage.release({ status: 'ready', data: { items: [listRow('r-new', 'running', 2)], nextCursor: null } })
    await vi.waitFor(() => expect(screen.getByText(/v2/u)).not.toBeNull())
    expect(screen.queryByText(/v9/u)).toBeNull()
    expect(getCalls(request, 'report.regenerate')).toBe(1)
  })

  it('版本清单翻页读完（不只第一页）：第二页版本出现在菜单', async () => {
    const request = vi.fn()
    request.mockImplementation(async (action: string, args: Record<string, unknown> = {}) => {
      if (action === 'report.get') return detailPayload('r-1', 'succeeded', 'A')
      if (action === 'report.list' && args.allVersions === true) {
        if (args.cursor === undefined) return { status: 'ready', data: { items: [listRow('r-1', 'succeeded', 1, { isCurrent: true })], nextCursor: 'c1' } }
        return { status: 'ready', data: { items: [listRow('r-2', 'succeeded', 2)], nextCursor: null } }
      }
      if (action === 'report.list') return { status: 'ready', data: { items: [listRow('r-1', 'succeeded', 1)], nextCursor: null } }
      throw new Error(`unexpected action ${action} ${JSON.stringify(args)}`)
    })
    render(<ReportPage {...pageProps(request)} />)
    fireEvent.click(await screen.findByRole('button', { name: t('report.view') }))
    await screen.findByText('播放增量A')
    await vi.waitFor(() => expect(getAllVersionsCalls(request).length).toBe(2))
    fireEvent.click(screen.getByRole('button', { name: t('report.version') }))
    const menu = await screen.findByRole('menu')
    const items = within(menu).getAllByRole('menuitem')
    expect(items.find(item => item.textContent?.includes('v1'))).not.toBeUndefined()
    expect(items.find(item => item.textContent?.includes('v2'))).not.toBeUndefined()
  })

  it('ack 间隔超过 setTimeout 可表达上限（1e7 秒）：回退缺省 5s，不自旋也不丢轮询', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      let targetStatus = 'pending'
      const request = vi.fn()
      const baseline = await openSucceeded(request, 'r-1', 'A')
      request.mockImplementation(async (action: string, args: Record<string, unknown> = {}) => {
        if (action === 'report.regenerate') return ackPayload('r-2', { pollIntervalSeconds: 1e7 })
        if (action === 'report.get' && args.reportId === 'r-2') return targetStatus === 'pending' ? detailPayload('r-2', 'pending') : detailPayload('r-2', 'succeeded', 'B')
        if (action === 'report.list') return { status: 'ready', data: { items: [], nextCursor: null } }
        throw new Error(`unexpected action ${action} ${JSON.stringify(args)}`)
      })
      await confirmRegenerate()
      await vi.waitFor(() => expect(getCalls(request, 'report.get')).toBe(baseline + 1))
      // 荒谬的超大间隔不是有效建议：按缺省 5s 续查（真实运行时会把超上限 delay
      // 压成 1ms 造成热循环，因此必须在读取处回退）。
      await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
      expect(getCalls(request, 'report.get')).toBe(baseline + 1)
      await act(async () => { await vi.advanceTimersByTimeAsync(4000) })
      expect(getCalls(request, 'report.get')).toBe(baseline + 2)
      targetStatus = 'succeeded'
      await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
      await vi.waitFor(() => expect(screen.getByText('播放增量B')).not.toBeNull())
    } finally {
      vi.useRealTimers()
    }
  })

  it('详情未就绪（加载中）时重新生成按钮禁用；详情就绪后恢复', async () => {
    const request = vi.fn()
    const gate = deferred<Record<string, unknown>>()
    request.mockImplementation(async (action: string, args: Record<string, unknown> = {}) => {
      if (action === 'report.list') return { status: 'ready', data: { items: [listRow('r-1', 'succeeded', 1)], nextCursor: null } }
      if (action === 'report.get' && args.reportId === 'r-1') return gate.promise
      throw new Error(`unexpected action ${action} ${JSON.stringify(args)}`)
    })
    render(<ReportPage {...pageProps(request)} />)
    fireEvent.click(await screen.findByRole('button', { name: t('report.view') }))
    // 详情首读挂起：工具栏重新生成按钮禁用（不出现可点开的确认入口）。
    const regenButton = await screen.findByRole('button', { name: t('report.regenerate') }) as HTMLButtonElement
    expect(regenButton.disabled).toBe(true)
    gate.release(detailPayload('r-1', 'succeeded', 'A'))
    await vi.waitFor(() => expect(screen.getByText('播放增量A')).not.toBeNull())
    expect(((screen.getByRole('button', { name: t('report.regenerate') }) as HTMLButtonElement).disabled)).toBe(false)
  })
})

describe('RP11/RP12 渲染一致性与离开后恢复', () => {
  it('导出文件与页面同源：同一目标、同一合成标记、周期与报告类型一致', async () => {
    const createObjectURL = vi.fn((blob: Blob) => `blob:mock-${blob.size}`)
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, writable: true, value: createObjectURL })
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    const request = vi.fn()
    await openSucceeded(request, 'r-1', 'A')
    fireEvent.click(screen.getByRole('button', { name: t('report.exportHtml') }))
    const anchor = clickSpy.mock.contexts[0] as HTMLAnchorElement
    expect(anchor.download).toBe('测试运营日报_2026-11-20.html')
    expect(await (createObjectURL.mock.calls[0]?.[0] as Blob).text()).toContain('播放增量A')
    clickSpy.mockRestore()
  })

  it('关闭后从历史入口重开在途目标：恢复读取与轮询，主列表筛选保持', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      let runStatus = 'running'
      const request = vi.fn()
      request.mockImplementation(async (action: string, args: Record<string, unknown> = {}) => {
        if (action === 'report.get' && args.reportId === 'r-run') return runStatus === 'running' ? detailPayload('r-run', 'running') : detailPayload('r-run', 'succeeded', 'RUN')
        if (action === 'report.list' && args.allVersions === true) return { status: 'ready', data: { items: [listRow('r-run', runStatus, 2)], nextCursor: null } }
        if (action === 'report.list') {
          // 主列表筛选保持 daily（切版/重开不串过滤条件）。
          expect(args.reportType).toBe('daily')
          return { status: 'ready', data: { items: [listRow('r-run', runStatus, 2)], nextCursor: null } }
        }
        throw new Error(`unexpected action ${action} ${JSON.stringify(args)}`)
      })
      render(<ReportPage {...pageProps(request)} />)
      fireEvent.click(await screen.findByRole('button', { name: t('report.view') }))
      await vi.waitFor(() => expect(screen.getByText(t('report.waitingTitle'))).not.toBeNull())
      // 离开：关闭详情（停本地观察），列表保留。
      fireEvent.click(screen.getByRole('button', { name: t('report.back') }))
      await vi.waitFor(() => expect(screen.getByRole('button', { name: t('report.view') })).not.toBeNull())
      // 重开：只恢复读取（无写请求），继续查原目标直至 succeeded。
      runStatus = 'succeeded'
      fireEvent.click(screen.getByRole('button', { name: t('report.view') }))
      await vi.waitFor(() => expect(screen.getByText('播放增量RUN')).not.toBeNull())
      expect(getCalls(request, 'report.regenerate')).toBe(0)
      await act(async () => { await vi.advanceTimersByTimeAsync(15000) })
      expect(screen.getByText('播放增量RUN')).not.toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('版本清单按服务端事实标记当前版：列表未标当前时不猜', async () => {
    const request = vi.fn()
    request.mockImplementation(async (action: string, args: Record<string, unknown> = {}) => {
      if (action === 'report.get') return detailPayload('r-1', 'succeeded', 'A')
      if (action === 'report.list' && args.allVersions === true) return { status: 'ready', data: { items: [listRow('r-1', 'succeeded', 1, { isCurrent: false })], nextCursor: null } }
      if (action === 'report.list') return { status: 'ready', data: { items: [listRow('r-1', 'succeeded', 1)], nextCursor: null } }
      throw new Error(`unexpected action ${action} ${JSON.stringify(args)}`)
    })
    render(<ReportPage {...pageProps(request)} />)
    fireEvent.click(await screen.findByRole('button', { name: t('report.view') }))
    await vi.waitFor(() => expect(screen.getByText('播放增量A')).not.toBeNull())
    // 服务端未标当前（isCurrent=false）：正在看的版本也不得标「当前」。
    fireEvent.click(screen.getByRole('button', { name: t('report.version') }))
    const menu = await screen.findByRole('menu')
    expect(within(menu).getByRole('menuitem').textContent).not.toContain(t('report.versionCurrent'))
  })
})

describe('待核对候选的失败与未穷尽提示、重开后的提交锁', () => {
  it('候选读取网络失败：只提示读取失败，不再同时显示查无候选', async () => {
    const request = vi.fn()
    await openSucceeded(request, 'r-1', 'A')
    let failNext = false
    request.mockImplementation(async (action: string, args: Record<string, unknown> = {}) => {
      if (action === 'report.regenerate') return ackPayload(null)
      if (action === 'report.list' && args.allVersions === true) {
        if (failNext) throw new Error('host_unreachable')
        return { status: 'ready', data: { items: [], nextCursor: null } }
      }
      throw new Error(`unexpected action ${action} ${JSON.stringify(args)}`)
    })
    await confirmRegenerate()
    // 对照：已穷尽（nextCursor 为空）的空候选仍如实显示「查无候选」。
    await vi.waitFor(() => expect(screen.getByText(t('report.verifyEmpty'))).not.toBeNull())
    failNext = true
    fireEvent.click(screen.getByRole('button', { name: t('report.verifyRetry') }))
    await vi.waitFor(() => expect(screen.getByText(t('report.verifyListFailed'))).not.toBeNull())
    // 读取失败是数据问题不是结论：失败态下不再显示「查无候选」。
    expect(screen.queryByText(t('report.verifyEmpty'))).toBeNull()
    expect(getCalls(request, 'report.regenerate')).toBe(1)
  })

  it('重复游标停止且尚无候选：提示重复并保留刷新，不显示查无候选', async () => {
    const request = vi.fn()
    await openSucceeded(request, 'r-1', 'A')
    request.mockImplementation(async (action: string, args: Record<string, unknown> = {}) => {
      if (action === 'report.regenerate') return ackPayload(null)
      if (action === 'report.list' && args.allVersions === true) return { status: 'ready', data: { items: [], nextCursor: 'same' } }
      throw new Error(`unexpected action ${action} ${JSON.stringify(args)}`)
    })
    await confirmRegenerate()
    await vi.waitFor(() => expect(screen.getByText(t('report.verifyDuplicate'))).not.toBeNull())
    // 未读到重复数据之外的页（未穷尽）：不把「已读部分为空」说成「查无候选」。
    expect(screen.queryByText(t('report.verifyEmpty'))).toBeNull()
    // 有限停止：同一游标不无限翻页（1 次打开源版清单 + 2 次待核对翻页）。
    expect(getAllVersionsCalls(request)).toHaveLength(3)
  })

  it('前五页无同周期候选但未穷尽：保留继续读取入口，第六页候选可见', async () => {
    const request = vi.fn()
    await openSucceeded(request, 'r-1', 'A')
    let pages = 0
    request.mockImplementation(async (action: string, args: Record<string, unknown> = {}) => {
      if (action === 'report.regenerate') return ackPayload(null)
      if (action === 'report.list' && args.allVersions === true) {
        pages += 1
        return pages < 6
          ? { status: 'ready', data: { items: [listRow(`far-${pages}`, 'succeeded', pages, { periodStart: '2025-01-01' })], nextCursor: `c${pages}` } }
          : { status: 'ready', data: { items: [listRow('r-6', 'running', 6)], nextCursor: null } }
      }
      throw new Error(`unexpected action ${action} ${JSON.stringify(args)}`)
    })
    await confirmRegenerate()
    await vi.waitFor(() => expect(screen.getByText(t('report.verifyTitle'))).not.toBeNull())
    // 第一批有界停止（打开源版清单 1 次 + 待核对 5 页）；没有候选也有继续入口。
    expect(getAllVersionsCalls(request)).toHaveLength(6)
    expect(screen.queryByText(t('report.verifyEmpty'))).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: t('report.verifyMore') }))
    await vi.waitFor(() => expect(screen.getByText(/v6/u)).not.toBeNull())
    expect(getAllVersionsCalls(request)).toHaveLength(7)
    expect(getCalls(request, 'report.regenerate')).toBe(1)
  })

  it('提交在途关闭重开同一 ID：新视图确认发出第二次提交（新键），旧回执不抢页面也不解锁新提交', async () => {
    const request = vi.fn()
    const first = deferred<Record<string, unknown>>()
    const second = deferred<Record<string, unknown>>()
    const keys: (string | undefined)[] = []
    await openSucceeded(request, 'r-1', 'A')
    request.mockImplementation(async (action: string, args: Record<string, unknown> = {}) => {
      if (action === 'report.regenerate') {
        keys.push(typeof args.idempotencyKey === 'string' ? args.idempotencyKey : undefined)
        return keys.length === 1 ? first.promise : second.promise
      }
      if (action === 'report.get') return detailPayload(String(args.reportId), 'succeeded', 'B')
      if (action === 'report.list' && args.allVersions === true) return { status: 'ready', data: { items: [listRow('r-1', 'succeeded', 1)], nextCursor: null } }
      return { status: 'ready', data: { items: [listRow('r-1', 'succeeded', 1, { isCurrent: true })], nextCursor: null } }
    })
    await confirmRegenerate()
    await act(async () => {})
    expect(getCalls(request, 'report.regenerate')).toBe(1)
    // 挂起中关闭，重开同一 ID：新视图不继承旧提交忙态，按钮可用。
    fireEvent.click(screen.getByRole('button', { name: t('report.back') }))
    fireEvent.click(await screen.findByRole('button', { name: t('report.view') }))
    await screen.findByText('播放增量B')
    expect(getCalls(request, 'report.regenerate')).toBe(1)
    expect(((screen.getByRole('button', { name: t('report.regenerate') }) as HTMLButtonElement).disabled)).toBe(false)
    // 用户明确另起：第二次确认发出新提交，键不同于第一次（不是自动重提）。
    await confirmRegenerate()
    await act(async () => {})
    expect(getCalls(request, 'report.regenerate')).toBe(2)
    expect(keys[1]).not.toBe(keys[0])
    // 旧回执迟到结算：视图已换代，不打开受理目标、不换正文；新提交仍在途。
    await act(async () => { first.release(ackPayload('r-9', { status: 'pending' })) })
    await act(async () => {})
    expect(screen.getByText('播放增量B')).not.toBeNull()
    expect(((screen.getByRole('button', { name: t('report.submitting') }) as HTMLButtonElement).disabled)).toBe(true)
    // 新提交结算（无可信目标）：正常进入待核对。
    await act(async () => { second.release(ackPayload(null)) })
    await vi.waitFor(() => expect(screen.getByText(t('report.verifyTitle'))).not.toBeNull())
  })

  it('提交在途关闭后打开另一版本：新目标确认同样发出新提交', async () => {
    const request = vi.fn()
    const first = deferred<Record<string, unknown>>()
    const second = deferred<Record<string, unknown>>()
    const keys: (string | undefined)[] = []
    request.mockImplementation(async (action: string, args: Record<string, unknown> = {}) => {
      if (action === 'report.regenerate') {
        keys.push(typeof args.idempotencyKey === 'string' ? args.idempotencyKey : undefined)
        return keys.length === 1 ? first.promise : second.promise
      }
      if (action === 'report.get') return detailPayload(String(args.reportId), 'succeeded', String(args.reportId))
      if (action === 'report.list' && args.allVersions === true) return { status: 'ready', data: { items: [listRow('r-1', 'succeeded', 1), listRow('r-2', 'succeeded', 2)], nextCursor: null } }
      return { status: 'ready', data: { items: [listRow('r-1', 'succeeded', 1, { isCurrent: true }), listRow('r-2', 'succeeded', 2)], nextCursor: null } }
    })
    render(<ReportPage {...pageProps(request)} />)
    fireEvent.click((await screen.findAllByRole('button', { name: t('report.view') }))[0]!)
    await screen.findByText('播放增量r-1')
    await confirmRegenerate()
    await act(async () => {})
    expect(getCalls(request, 'report.regenerate')).toBe(1)
    fireEvent.click(screen.getByRole('button', { name: t('report.back') }))
    // 从列表打开另一版本 r-2：提交按钮同样可用（旧提交不吞新目标的操作）。
    const views = screen.getAllByRole('button', { name: t('report.view') })
    fireEvent.click(views[views.length - 1]!)
    await screen.findByText('播放增量r-2')
    expect(getCalls(request, 'report.regenerate')).toBe(1)
    await confirmRegenerate()
    await act(async () => {})
    expect(getCalls(request, 'report.regenerate')).toBe(2)
    expect(keys[1]).not.toBe(keys[0])
    await act(async () => {
      first.release(ackPayload(null))
      second.release(ackPayload(null))
    })
  })
})
