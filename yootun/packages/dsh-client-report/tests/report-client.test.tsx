/**
 * 报表页组件测试（jsdom，附录 B P1–P16 与 2.8「详情加载态」）：直接渲染 ReportPage 并注入
 * mock 的 request；mock 返回的服务端行字段参照抖音既有用例的 Host 投影形态。
 * 断言覆盖：空态与状态五态、详情各状态与轮询、缺采口径、作品卡 work 配置与
 * 扩展区、成员列随快照有无与悬浮卡、重新生成确认与幂等键、HTML 导出、语言切换、
 * 错误文案全部来自 errorText、导出失败走本包词典。
 * @module
 */
// @vitest-environment jsdom
import { act } from 'react'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest'
import { ReportPage, type ReportPageProps, type ReportWorkLayout } from '../src/report-page.tsx'
import { zh, en, type ReportLocaleKey } from '../src/locales.ts'
import { memberAnchorText, memberExportText, memberRowsOf } from '../src/report-detail.tsx'
import { readReportMembers, type ReportWork } from '../src/schema.ts'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

/** 报表页翻译（zh 词典直取；测试默认 zh 口径）。 */
const t = (key: ReportLocaleKey, values?: Record<string, string | number>): string => {
  const text = zh[key]
  if (values === undefined) return text
  return text.replace(/\{(\w+)\}/gu, (_match, token: string) => String(values[token] ?? `{${token}}`))
}

/** 注入的 errorText 假件（文案可区分空码/码入参）。 */
const errorText = vi.fn((code: string | null): string => code === null ? `默认:${t('report.error.default')}` : `错误:${code}`)

/** 报表列表行（Host 投影形态，与抖音既有用例同构）。 */
const listRow = (reportId: string, status: string, version: number, coreAvailable: boolean | null = null) => ({
  reportId, reportType: 'daily', periodStart: '2026-11-20', periodEnd: '2026-11-21',
  status, version, coreAvailable,
  coverageSummary: { coveredAccounts: 1, totalAccounts: 2 },
  finishedAt: '2026-11-21T11:30:00Z', createdAt: null, summary: null,
  errorCode: status === 'failed' ? 'REPORT_MODEL_FAILED' : null, isCurrent: true,
})

/** 详情正文（succeeded 形态；缺采账号与爆款作品卡供 P3/P4 复用）。 */
const detailBody = {
  generatedAt: '2026-11-21T11:30:00Z',
  coverage: {
    totalAccounts: 2, coveredAccounts: 1, lastCollectedAt: '2026-11-21T09:00:00Z',
    missingAccounts: [{ accountId: 'acc-2', nickname: '账号二', reason: 'session_expired' }],
    signals: { dailyRows: 2, workSnapshotRows: 5, fansProfileRows: 1, periodWorks: 1 },
    insufficientReason: null,
  },
  coreMetrics: [
    { key: 'plays', label: '播放增量', value: 12000, available: true, changePct: 8.5, prevValue: 11000, note: null },
    { key: 'publishes', label: '发布', value: null, available: false, changePct: null, prevValue: null, note: null },
  ],
  trendSeries: { days: ['11-19', '11-20'], bars: [100, null], line: [5, null] },
  accounts: [
    { accountId: 'acc-1', nickname: '账号一', ownerName: '张三', sessionStatus: 'expired', fanCount: 12000, eachAvailable: true, marks: ['3 天未发布'], metrics: { plays: 12000, netFans: 30, publishes: 1, likes: 10, comments: 2, shares: 3 } },
  ],
  works: [
    { workId: 'w-1', title: '新作品', nickname: '账号一', accountId: 'acc-1', isHot: true, metrics: { plays: 100, likes: 5, comments: 1, fansGain: 2, collects: 3, shares: 4, completion5s: 66.6, bounce2s: 20, avgWatchSeconds: 8 } },
  ],
  worksOmittedCount: 0,
  anomalies: [{ type: 'data_gap', message: '账号二缺采' }],
}

/** 详情载荷（覆盖指定字段）。 */
const detailPayload = (overrides: Record<string, unknown> = {}, body: Record<string, unknown> | null = detailBody): Record<string, unknown> => ({
  status: 'ready',
  data: {
    report: {
      reportId: 'r-1', reportType: 'daily', periodStart: '2026-11-20', periodEnd: '2026-11-21',
      status: 'succeeded', outputSchemaVersion: 'daily-v1', errorCode: null, finishedAt: '2026-11-21T11:30:00Z',
      resultJson: body === null ? null : { data: body, ai: { summary: '整体稳定', facts: [{ title: '事实一', detail: '细节', evidence: '依据' }], inferences: [{ title: '推断一', detail: null, evidence: null, confidence: 'high' }], recommendations: [], limitations: [] } },
      ...overrides,
    },
  },
})

/** 作品卡指标布局（与抖音侧传参同构：主行 4 计数、次要 5 项、5s 完播进度条）。 */
const douyinWork: ReportWorkLayout = {
  primary: [
    { key: 'plays', label: zh['report.col.plays'] },
    { key: 'likes', label: zh['report.col.likes'] },
    { key: 'comments', label: zh['report.col.comments'] },
    { key: 'fansGain', label: zh['report.col.netFans'] },
  ],
  secondary: [
    { key: 'collects', label: zh['report.work.collect'], kind: 'count' },
    { key: 'shares', label: zh['report.work.share'], kind: 'count' },
    { key: 'completion5s', label: zh['report.work.completion5s'], kind: 'percent' },
    { key: 'bounce2s', label: zh['report.work.bounce2s'], kind: 'percent' },
    { key: 'avgWatchSeconds', label: zh['report.work.avgWatch'], kind: 'seconds' },
  ],
  progress: { key: 'completion5s', kind: 'percent', label: zh['report.work.completion5s'] },
}

/** 组装 ReportPage props。 */
function pageProps(request: Mock, overrides: Partial<ReportPageProps> = {}, locale: 'zh' | 'en' = 'zh'): ReportPageProps {
  return {
    request: request as ReportPageProps['request'],
    locale,
    errorText,
    onNotice: vi.fn(),
    filePrefix: '测试运营',
    regenerateKeyPrefix: 'test:report_regenerate',
    work: douyinWork,
    ...overrides,
  }
}

/** 打开详情（列表 1 行 + 详情载荷），等待到指定的详情态锚点文本出现。 */
async function openDetail(request: Mock, detail: Record<string, unknown>, overrides: Partial<ReportPageProps> = {}, waitText: string = t('report.header.base')) {
  // 本函数整体替换 request 的实现；用例自带的特殊分支需在本函数返回后重新 mockImplementation。
  request.mockImplementation(async (action: string) => {
    if (action === 'report.list') return { status: 'ready', data: { items: [listRow('r-1', 'succeeded', 1)], nextCursor: null } }
    if (action === 'report.get') return detail
    throw new Error(`unexpected action ${action}`)
  })
  const view = render(<ReportPage {...pageProps(request, overrides)} />)
  fireEvent.click(await screen.findByRole('button', { name: t('report.view') }))
  await screen.findByText(waitText)
  return view
}

describe('P1 列表空态与状态五态', () => {
  it('列表为空时显示空态文案', async () => {
    const request = vi.fn(async (action: string) => {
      if (action === 'report.list') return { status: 'ready', data: { items: [], nextCursor: null } }
      throw new Error(`unexpected action ${action}`)
    })
    render(<ReportPage {...pageProps(request)} />)
    expect(await screen.findByText(t('report.empty'))).not.toBeNull()
    expect(request).toHaveBeenCalledWith('report.list', { reportType: 'daily', limit: 20 })
  })

  it('状态为数据不足的条目显示「数据不足」；切周报后按 reportType=weekly 重查', async () => {
    const request = vi.fn(async (action: string) => {
      if (action === 'report.list') return { status: 'ready', data: { items: [listRow('r-ins', 'insufficient', 1)], nextCursor: null } }
      throw new Error(`unexpected action ${action}`)
    })
    render(<ReportPage {...pageProps(request)} />)
    expect(await screen.findByText(t('report.status.insufficient'))).not.toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: t('report.weekly') }))
    await vi.waitFor(() => expect(request).toHaveBeenCalledWith('report.list', { reportType: 'weekly', limit: 20 }))
  })
})

describe('P2 详情各状态', () => {
  it('已生成：渲染报表头与 KPI（1.2万 + ▲8.5% + 不可用指标 —）', async () => {
    const request = vi.fn()
    await openDetail(request, detailPayload())
    expect(screen.getAllByText('播放增量').length).toBeGreaterThan(0)
    expect(screen.getAllByText('1.2万').length).toBeGreaterThan(0)
    expect(screen.getByText(/▲8\.5%/u)).not.toBeNull()
    // 不可用指标显示「—」不造 0。
    expect(screen.getAllByText('—').length).toBeGreaterThan(0)
  })

  it('数据不足：指引文案 + 信号清单 + 重新生成按钮', async () => {
    const request = vi.fn()
    await openDetail(request, detailPayload({
      status: 'insufficient',
      errorCode: 'REPORT_INSUFFICIENT_DATA',
      resultJson: { data: null, ai: null },
    }), {}, t('report.insufficient.all'))
    expect(screen.getByText(new RegExp(t('report.insufficient.dailyRows'), 'u'))).not.toBeNull()
    // 指引按钮与详情工具栏的「重新生成」并存。
    expect(screen.getAllByRole('button', { name: t('report.regenerate') }).length).toBeGreaterThanOrEqual(2)
  })

  it('生成失败：错误码文案来自 errorText', async () => {
    errorText.mockClear()
    const request = vi.fn()
    await openDetail(request, detailPayload({ status: 'failed', errorCode: 'REPORT_TIMEOUT' }, null), {}, '错误:REPORT_TIMEOUT')
    expect(errorText).toHaveBeenCalledWith('REPORT_TIMEOUT')
  })

  it('生成中：等待文案 + 5s 轮询直至完成；卸载后停止', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      let status = 'running'
      const request = vi.fn(async (action: string) => {
        if (action === 'report.get') return status === 'succeeded' ? detailPayload({ status }) : detailPayload({ status }, null)
        if (action === 'report.list') return { status: 'ready', data: { items: [listRow('r-1', 'succeeded', 1)], nextCursor: null } }
        throw new Error(`unexpected action ${action}`)
      })
      const view = render(<ReportPage {...pageProps(request)} />)
      fireEvent.click(await screen.findByRole('button', { name: t('report.view') }))
      await vi.waitFor(() => expect(screen.getByText(t('report.waitingTitle'))).not.toBeNull())
      const getCalls = (): number => request.mock.calls.filter(([action]) => action === 'report.get').length
      await vi.waitFor(() => expect(getCalls()).toBe(1))
      await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
      expect(getCalls()).toBe(2)
      await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
      expect(getCalls()).toBe(3)
      status = 'succeeded'
      await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
      await vi.waitFor(() => expect(screen.getAllByText(t('report.header.base')).length).toBeGreaterThan(0))
      const settled = getCalls()
      await act(async () => { await vi.advanceTimersByTimeAsync(15000) })
      expect(getCalls()).toBe(settled)
      view.unmount()
      await act(async () => { await vi.advanceTimersByTimeAsync(15000) })
      expect(getCalls()).toBe(settled)
    } finally {
      vi.useRealTimers()
    }
  })

  it('连续 5 次轮询失败后进入「查询暂停」并保留正文；重试重建完整观察', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    errorText.mockClear()
    try {
      let getCalls = 0
      let failing = true
      const request = vi.fn(async (action: string) => {
        if (action === 'report.get') {
          getCalls += 1
          // 首次加载返回 running 进入轮询；之后的轮询 tick 连续失败。
          if (getCalls === 1) return detailPayload({ status: 'running' }, null)
          if (failing) throw new Error('workbench_unavailable')
          return detailPayload()
        }
        if (action === 'report.list') return { status: 'ready', data: { items: [listRow('r-1', 'running', 1)], nextCursor: null } }
        throw new Error(`unexpected action ${action}`)
      })
      render(<ReportPage {...pageProps(request)} />)
      fireEvent.click(await screen.findByRole('button', { name: t('report.view') }))
      await vi.waitFor(() => expect(request.mock.calls.filter(([action]) => action === 'report.get').length).toBe(1))
      // 前 4 次失败静默；第 5 次失败停止自动查询，显示「查询暂停」（不是生成
      // 失败，不经 errorText），正文保留最后成功结果。
      for (let round = 0; round < 5; round += 1) {
        await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
      }
      await vi.waitFor(() => expect(screen.getByText(new RegExp(t('report.pollPaused'), 'u'))).not.toBeNull())
      expect(errorText).not.toHaveBeenCalled()
      const settled = request.mock.calls.filter(([action]) => action === 'report.get').length
      await act(async () => { await vi.advanceTimersByTimeAsync(15000) })
      expect(request.mock.calls.filter(([action]) => action === 'report.get').length).toBe(settled)
      // 重试重建完整观察（首读 + 轮询），不发写请求；成功后横幅消失。
      failing = false
      fireEvent.click(screen.getByRole('button', { name: t('report.retry') }))
      await vi.waitFor(() => expect(request.mock.calls.filter(([action]) => action === 'report.get').length).toBe(settled + 1))
      expect(screen.queryByText(new RegExp(t('report.pollPaused'), 'u'))).toBeNull()
      const writes = request.mock.calls.filter(([action]) => action === 'report.regenerate')
      expect(writes).toHaveLength(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('首次详情读取失败（非轮询）时：DataState 错误态经 errorText 展示兜底码', async () => {
    errorText.mockClear()
    const request = vi.fn(async (action: string) => {
      if (action === 'report.list') return { status: 'ready', data: { items: [listRow('r-1', 'running', 1)], nextCursor: null } }
      if (action === 'report.get') throw 'boom'
      throw new Error(`unexpected action ${action}`)
    })
    render(<ReportPage {...pageProps(request, { requestFailedCode: 'douyin_operation_request_failed' })} />)
    fireEvent.click(await screen.findByRole('button', { name: t('report.view') }))
    await vi.waitFor(() => expect(errorText).toHaveBeenCalledWith('douyin_operation_request_failed'))
  })
})

describe('P3 缺采口径', () => {
  it('缺采账号显示「—*」，覆盖摘要列出缺采账号', async () => {
    const request = vi.fn()
    const body = {
      ...detailBody,
      accounts: [{ accountId: 'acc-1', nickname: '账号一', ownerName: null, sessionStatus: 'ok', fanCount: 12000, eachAvailable: false, marks: [], metrics: { plays: null, netFans: null, publishes: null, likes: null, comments: null, shares: null } }],
    }
    await openDetail(request, detailPayload({}, body))
    expect(screen.getAllByText(/—\*/u).length).toBeGreaterThan(0)
    expect(screen.getByText(new RegExp(`${t('report.quality.missing').replace('{list}', '')}`, 'u'))).not.toBeNull()
    expect(screen.getAllByText(/账号二/u).length).toBeGreaterThan(0)
    expect(screen.getAllByText(new RegExp(t('report.missing.session_expired'), 'u')).length).toBeGreaterThan(0)
  })
})

describe('P4 作品卡按 work 配置渲染', () => {
  it('主行、次要行与进度条按配置渲染；不传 renderWorkExtra 时不留空位', async () => {
    const request = vi.fn()
    await openDetail(request, detailPayload())
    // 主行（4 个计数指标：播放/点赞/评论/净增粉丝）。
    const card = screen.getByText('新作品').closest('article') as HTMLElement
    expect(card.querySelectorAll('dl dt')).toHaveLength(4)
    expect(card.textContent).toContain('播放增量')
    expect(card.textContent).toContain('净增粉丝')
    // 次要行：label + 空格 + 格式化值（与迁移前词典模板替换逐字一致）。
    expect(card.textContent).toContain('收藏 3')
    expect(card.textContent).toContain('分享 4')
    expect(card.textContent).toContain('5s 完播 66.6%')
    expect(card.textContent).toContain('2s 跳出 20%')
    expect(card.textContent).toContain('均观看 8s')
    // 进度条：aria 与宽度按 completion5s。
    const track = card.querySelector('[role="img"]') as HTMLElement
    expect(track.getAttribute('aria-label')).toBe('5s 完播 66.6%')
    const fill = track.firstElementChild as HTMLElement
    expect(fill.style.width).toBe('66.6%')
  })

  it('传入 renderWorkExtra 时渲染扩展内容，extra 承载数值之外的原键', async () => {
    const request = vi.fn()
    const body = {
      ...detailBody,
      works: [{
        workId: 'w-2', title: '视频号作品', nickname: '账号一', accountId: 'acc-1', isHot: false,
        metrics: { plays: 10, likes: 1, comments: 0, fansGain: 0, collects: 0, shares: 0, completionRate: 55, avgPlaySeconds: 12, trafficSource: [{ name: '推荐', plays: 6 }], retention: { durationSeconds: 30, maxLostSecond: 4, retentionAtMaxLostPct: 42 } },
      }],
    }
    const renderExtra = vi.fn((work: ReportWork) => <p>扩展:{Object.keys(work.extra).sort().join('/')}</p>)
    await openDetail(request, detailPayload({}, body), { renderWorkExtra: renderExtra })
    expect(await screen.findByText('扩展:retention/trafficSource')).not.toBeNull()
    expect(renderExtra).toHaveBeenCalled()
  })
})

describe('P5 成员列随快照有无渲染', () => {
  /** 覆盖成员快照的账号行（其余字段与缺省详情正文同构；ownerName 保留旧键）。 */
  const membersBody = (members: unknown) => ({
    ...detailBody,
    accounts: [{ accountId: 'acc-1', nickname: '账号一', ownerName: '张三', members, sessionStatus: 'ok', fanCount: 100, eachAvailable: true, marks: [], metrics: { plays: 10, netFans: 1, publishes: 1, likes: 2, comments: 0, shares: 0 } }],
  })

  it('账号行带 members：渲染成员列，单元格显示编导花名（多人「、」连接；旧 ownerName 键不再显示）', async () => {
    const request = vi.fn()
    await openDetail(request, detailPayload({}, membersBody({ directors: ['导演甲', '导演乙'], operator: '运营甲', shooter: null, editor: null })))
    const headers = [...accountTable().querySelectorAll('thead th')].map(th => th.textContent)
    expect(headers).toEqual([
      t('report.col.account'), t('report.col.member'), t('report.col.fans'),
      t('report.col.plays'), t('report.col.netFans'), t('report.col.publishes'),
      t('report.col.likes'), t('report.col.comments'), t('report.col.shares'),
    ])
    const cells = [...accountTable().querySelectorAll('tbody td')].map(td => td.textContent)
    expect(cells).toEqual(['账号一', '导演甲、导演乙', '100', '10', '+1', '1', '2', '0', '0'])
    // 旧版本负责人键的值「张三」不渲染。
    expect(accountTable().textContent).not.toContain('张三')
    expect(accountTable().textContent).not.toContain('账号负责人')
  })

  it('directors 为空数组：单元格显示「—」（运营仍挂悬浮卡）', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const request = vi.fn()
      await openDetail(request, detailPayload({}, membersBody({ directors: [], operator: '运营甲', shooter: null, editor: null })))
      const cells = [...accountTable().querySelectorAll('tbody td')].map(td => td.textContent)
      expect(cells[1]).toBe('—')
      // 编导空但运营已设置：悬停仍出现四行浮层（编导空与未设置角色都显示「未设置」）。
      const anchor = accountTable().querySelectorAll('tbody td')[1]?.querySelector('span') as HTMLElement
      fireEvent.pointerOver(anchor)
      await act(async () => { await vi.advanceTimersByTimeAsync(500) })
      const card = screen.getAllByText('未设置')[0]?.closest('div') as HTMLElement
      const spans = [...card.children] as HTMLElement[]
      expect(spans.map(span => span.textContent)).toEqual([
        '编导', '未设置',
        '运营', '运营甲',
        '拍摄', '未设置',
        '剪辑', '未设置',
      ])
    } finally {
      vi.useRealTimers()
    }
  })

  it('directors 含 null：该位置显示「未知成员」', async () => {
    const request = vi.fn()
    await openDetail(request, detailPayload({}, membersBody({ directors: ['导演甲', null], operator: null, shooter: null, editor: null })))
    const cells = [...accountTable().querySelectorAll('tbody td')].map(td => td.textContent)
    expect(cells[1]).toBe('导演甲、未知成员')
  })

  it('全部账号行都没有 members：不渲染成员列也不渲染「账号负责人」（旧版本报表带 ownerName 键也不显示）', async () => {
    const request = vi.fn()
    // 缺省 detailBody 的账号行只带旧 ownerName 键，没有 members。
    await openDetail(request, detailPayload())
    const headers = [...accountTable().querySelectorAll('thead th')].map(th => th.textContent)
    expect(headers).not.toContain(t('report.col.member'))
    expect(headers).not.toContain('账号负责人')
    // 数据里的「张三」仍不渲染。
    expect(accountTable().textContent).not.toContain('张三')
    expect(accountTable().querySelectorAll('tbody td')).toHaveLength(headers.length)
  })

  it('悬浮卡：悬停编导文本出现四行浮层（编导/运营/拍摄/剪辑），未设置显示「未设置」、null 花名显示「未知成员」', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const request = vi.fn()
      await openDetail(request, detailPayload({}, membersBody({ directors: ['导演甲', null], operator: '运营甲', shooter: null, editor: '剪辑甲' })))
      // 悬停前的页面不含浮层内容。
      expect(screen.queryByText('未设置')).toBeNull()
      fireEvent.pointerOver(screen.getByText('导演甲、未知成员', { selector: 'span' }))
      await act(async () => { await vi.advanceTimersByTimeAsync(500) })
      // 浮层固定四行、顺序编导/运营/拍摄/剪辑（grid 内 label 与 value 交替的 8 个 span）。
      const card = screen.getByText('未设置').closest('div') as HTMLElement
      expect(card.className).toMatch(/memberCard/u)
      const spans = [...card.children] as HTMLElement[]
      expect(spans.map(span => span.textContent)).toEqual([
        '编导', '导演甲、未知成员',
        '运营', '运营甲',
        '拍摄', '未设置',
        '剪辑', '剪辑甲',
      ])
    } finally {
      vi.useRealTimers()
    }
  })

  it('四个角色全部为空：单元格只显示「—」，不挂悬浮卡', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const request = vi.fn()
      await openDetail(request, detailPayload({}, membersBody({ directors: [], operator: null, shooter: null, editor: null })))
      const memberTd = accountTable().querySelectorAll('tbody td')[1] as HTMLElement
      expect(memberTd.textContent).toBe('—')
      fireEvent.pointerOver(memberTd)
      await act(async () => { await vi.advanceTimersByTimeAsync(500) })
      expect(screen.queryByText('编导')).toBeNull()
      expect(screen.queryByText('未设置')).toBeNull()
      expect(document.querySelector('[class*="memberCard"]')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('readReportMembers：合法与畸形矩阵（缺键、directors 非数组、项为数字、单值为数字）', () => {
    expect(readReportMembers({ directors: ['甲', null], operator: '乙', shooter: null, editor: '丙' })).toEqual({ directors: ['甲', null], operator: '乙', shooter: null, editor: '丙' })
    expect(readReportMembers({ directors: [], operator: null, shooter: null, editor: null })).toEqual({ directors: [], operator: null, shooter: null, editor: null })
    // 非对象与缺键整体 null。
    expect(readReportMembers(undefined)).toBeNull()
    expect(readReportMembers(null)).toBeNull()
    expect(readReportMembers('快照')).toBeNull()
    expect(readReportMembers({})).toBeNull()
    expect(readReportMembers({ directors: ['甲'] })).toBeNull()
    expect(readReportMembers({ directors: [], operator: '乙' })).toBeNull()
    // directors 非数组、项为数字、单值为数字均不符。
    expect(readReportMembers({ directors: '甲', operator: null, shooter: null, editor: null })).toBeNull()
    expect(readReportMembers({ directors: [1], operator: null, shooter: null, editor: null })).toBeNull()
    expect(readReportMembers({ directors: ['甲'], operator: 1, shooter: null, editor: null })).toBeNull()
    expect(readReportMembers({ directors: ['甲'], operator: null, shooter: null, editor: 2 })).toBeNull()
    // 未知键忽略。
    expect(readReportMembers({ directors: [], operator: null, shooter: null, editor: null, extra: 'x' })).toEqual({ directors: [], operator: null, shooter: null, editor: null })
  })

  it('成员文案纯函数：悬浮四行与导出文本按同一角色序构造', () => {
    const t2 = (key: ReportLocaleKey): string => zh[key]
    const members = { directors: ['导演甲', null], operator: '运营甲', shooter: null, editor: '剪辑甲' }
    expect(memberRowsOf(members, t2).map(row => [row.key, row.value])).toEqual([
      ['director', '导演甲、未知成员'],
      ['operator', '运营甲'],
      ['shooter', null],
      ['editor', '剪辑甲'],
    ])
    expect(memberAnchorText(members, t2)).toBe('导演甲、未知成员')
    expect(memberAnchorText({ directors: [], operator: '运营甲', shooter: null, editor: null }, t2)).toBe('—')
    expect(memberExportText(members, t2)).toBe('编导 导演甲、未知成员；运营 运营甲；拍摄 —；剪辑 剪辑甲')
    expect(memberExportText({ directors: [], operator: null, shooter: null, editor: null }, t2)).toBe('编导 —；运营 —；拍摄 —；剪辑 —')
  })
})

describe('P6 重新生成确认与幂等键', () => {
  it('需要确认；取消不发起请求；确认后幂等键符合模板；文案不承诺版本加一', async () => {
    const request = vi.fn()
    const view = await openDetail(request, detailPayload())
    fireEvent.click(screen.getByRole('button', { name: t('report.regenerate') }))
    // 确认文案说明「创建新版本或打开正在生成的版本」，不含版本号（不由前端猜）。
    const bodyText = t('report.regenerateBody')
    expect(bodyText.includes('v{')).toBe(false)
    expect((await screen.findAllByText(bodyText))).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: t('report.cancel') }))
    expect(request.mock.calls.filter(([action]) => action === 'report.regenerate')).toHaveLength(0)
    // 再次打开，勾选确认后提交；幂等键 = 前缀:reportId:32hex。
    fireEvent.click(screen.getByRole('button', { name: t('report.regenerate') }))
    const checkbox = await screen.findByRole('checkbox', { name: bodyText }) as HTMLInputElement
    fireEvent.click(checkbox)
    await vi.waitFor(() => expect((checkbox as HTMLInputElement).checked).toBe(true))
    fireEvent.click(screen.getByRole('button', { name: t('report.regenerateConfirm') }))
    await vi.waitFor(() => expect(request).toHaveBeenCalledWith('report.regenerate', {
      reportId: 'r-1',
      idempotencyKey: expect.stringMatching(/^test:report_regenerate:r-1:[0-9a-f]{32}$/u),
    }))
    view.unmount()
  })
})

describe('P7 HTML 导出', () => {
  it('自包含单文件；文件名由前缀、日报或周报、周期组成', async () => {
    const createObjectURL = vi.fn((blob: Blob) => `blob:mock-${blob.size}`)
    const revokeObjectURL = vi.fn()
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, writable: true, value: createObjectURL })
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, writable: true, value: revokeObjectURL })
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    const onNotice = vi.fn()
    const request = vi.fn()
    await openDetail(request, detailPayload(), { onNotice })
    fireEvent.click(screen.getByRole('button', { name: t('report.exportHtml') }))
    expect(onNotice).toHaveBeenCalledWith(t('report.htmlDone'))
    expect(createObjectURL).toHaveBeenCalledTimes(1)
    expect(clickSpy).toHaveBeenCalledTimes(1)
    expect(revokeObjectURL).toHaveBeenCalledWith(expect.stringMatching(/^blob:mock-\d+$/u))
    expect(createObjectURL.mock.calls[0]?.[0]?.size).toBeGreaterThan(0)
    const anchor = clickSpy.mock.contexts[0] as HTMLAnchorElement
    expect(anchor.download).toBe('测试运营日报_2026-11-20.html')
    clickSpy.mockRestore()
  })

  it('成员列导出：四个角色全写（多人「、」、未设置「—」、null 花名「未知成员」），全空账号不设特例', async () => {
    const createObjectURL = vi.fn((blob: Blob) => `blob:mock-${blob.size}`)
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, writable: true, value: createObjectURL })
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    const request = vi.fn()
    const body = {
      ...detailBody,
      accounts: [
        { accountId: 'acc-1', nickname: '账号一', ownerName: '张三', members: { directors: ['导演甲', '导演乙'], operator: '运营甲', shooter: null, editor: '剪辑甲' }, sessionStatus: 'ok', fanCount: 100, eachAvailable: true, marks: [], metrics: { plays: 10, netFans: 1, publishes: 1, likes: 2, comments: 0, shares: 0 } },
        { accountId: 'acc-2', nickname: '账号二', ownerName: null, members: { directors: ['导演丙', null], operator: null, shooter: '拍摄甲', editor: null }, sessionStatus: 'ok', fanCount: 80, eachAvailable: true, marks: [], metrics: { plays: 5, netFans: 0, publishes: 0, likes: 1, comments: 0, shares: 0 } },
        { accountId: 'acc-3', nickname: '账号三', ownerName: null, members: { directors: [], operator: null, shooter: null, editor: null }, sessionStatus: 'ok', fanCount: 60, eachAvailable: true, marks: [], metrics: { plays: 1, netFans: 0, publishes: 0, likes: 0, comments: 0, shares: 0 } },
      ],
    }
    await openDetail(request, detailPayload({}, body))
    fireEvent.click(screen.getByRole('button', { name: t('report.exportHtml') }))
    const html = await (createObjectURL.mock.calls[0]?.[0] as Blob).text()
    // 表头与三个账号的成员单元格文本。
    expect(html).toContain('<th>成员</th>')
    expect(html).toContain('<td>编导 导演甲、导演乙；运营 运营甲；拍摄 —；剪辑 剪辑甲</td>')
    expect(html).toContain('<td>编导 导演丙、未知成员；运营 —；拍摄 拍摄甲；剪辑 —</td>')
    expect(html).toContain('<td>编导 —；运营 —；拍摄 —；剪辑 —</td>')
    // 导出不再含负责人列。
    expect(html).not.toContain('账号负责人')
  })

  it('无 members 的旧版本报表导出：不含成员列也不含负责人列', async () => {
    const createObjectURL = vi.fn((blob: Blob) => `blob:mock-${blob.size}`)
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, writable: true, value: createObjectURL })
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    const request = vi.fn()
    await openDetail(request, detailPayload())
    fireEvent.click(screen.getByRole('button', { name: t('report.exportHtml') }))
    const html = await (createObjectURL.mock.calls[0]?.[0] as Blob).text()
    expect(html).not.toContain('<th>成员</th>')
    expect(html).not.toContain('账号负责人')
    // 数据里的 ownerName 值不导出。
    expect(html).not.toContain('张三')
  })
})

describe('P8 语言切换', () => {
  it('词典与数值格式随 locale 切换（zh 1.2万 / en 12K）', async () => {
    const request = vi.fn(async (action: string) => {
      if (action === 'report.list') return { status: 'ready', data: { items: [listRow('r-1', 'succeeded', 1)], nextCursor: null } }
      if (action === 'report.get') return detailPayload()
      throw new Error(`unexpected action ${action}`)
    })
    const zhView = render(<ReportPage {...pageProps(request, {}, 'zh')} />)
    fireEvent.click(await screen.findByRole('button', { name: t('report.view') }))
    await vi.waitFor(() => expect(screen.getAllByText('1.2万').length).toBeGreaterThan(0))
    expect(screen.getByText(/较昨日 ▲8\.5%/u)).not.toBeNull()
    zhView.unmount()
    const enView = render(<ReportPage {...pageProps(request, {}, 'en')} />)
    fireEvent.click(await screen.findByRole('button', { name: en['report.view'] }))
    await vi.waitFor(() => expect(screen.getAllByText('12K').length).toBeGreaterThan(0))
    expect(screen.getByText(/vs yesterday ▲8\.5%/u)).not.toBeNull()
    enView.unmount()
  })

  it('词典 zh 与 en 键集一致；负责人列键已删除，成员键齐备', () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort())
    // 负责人列键已删除（键名不落字面量，避免全仓键名检索残留）。
    expect(Object.keys(zh).filter(key => key.includes('col.owner'))).toEqual([])
    expect(zh['report.col.member']).toBe('成员')
    expect(en['report.col.member']).toBe('Member')
    expect(zh['report.member.unset']).toBe('未设置')
    expect(en['report.member.unset']).toBe('Not set')
    expect(zh['report.member.unknown']).toBe('未知成员')
    expect(en['report.member.unknown']).toBe('Unknown member')
    expect(zh['report.member.role.director']).toBe('编导')
    expect(en['report.member.role.shooter']).toBe('Videographer')
  })
})

describe('P9 错误文案全部来自 errorText', () => {
  it('报表码、连接失败码、空码各调用一次，传入的码正确', async () => {
    // 报表码：列表行 failed 的 errorCode。
    errorText.mockClear()
    const listRequest = vi.fn(async (action: string) => {
      if (action === 'report.list') return { status: 'ready', data: { items: [listRow('r-f', 'failed', 1)], nextCursor: null } }
      throw new Error(`unexpected action ${action}`)
    })
    render(<ReportPage {...pageProps(listRequest)} />)
    expect(await screen.findByText('错误:REPORT_MODEL_FAILED')).not.toBeNull()
    expect(errorText).toHaveBeenCalledWith('REPORT_MODEL_FAILED')
    cleanup()
    // 连接失败码：列表加载抛稳定码。
    errorText.mockClear()
    const failRequest = vi.fn(async () => { throw new Error('workbench_unavailable') })
    render(<ReportPage {...pageProps(failRequest)} />)
    expect(await screen.findByText('错误:workbench_unavailable')).not.toBeNull()
    expect(errorText).toHaveBeenCalledWith('workbench_unavailable')
    cleanup()
    // 空码：请求抛非 Error → errorText(null) → 域默认文案。
    errorText.mockClear()
    const nullRequest = vi.fn(async () => { throw 'boom' })
    render(<ReportPage {...pageProps(nullRequest)} />)
    expect(await screen.findByText(`默认:${t('report.error.default')}`)).not.toBeNull()
    expect(errorText).toHaveBeenCalledWith(null)
  })
})

describe('P16 导出失败', () => {
  it('提示本包词典 report.exportFailed，不调用 errorText', async () => {
    errorText.mockClear()
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn(() => { throw new Error('blob unavailable') }),
    })
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    const onNotice = vi.fn()
    const request = vi.fn()
    await openDetail(request, detailPayload(), { onNotice })
    fireEvent.click(screen.getByRole('button', { name: t('report.exportHtml') }))
    expect(onNotice).toHaveBeenCalledWith(t('report.exportFailed'))
    expect(errorText).not.toHaveBeenCalled()
  })
})

describe('P10 列表加载更多失败', () => {
  it('加载更多失败时保留已加载的行，按钮旁出现一处错误提示与重试；重试成功后并入新行', async () => {
    let moreCalls = 0
    const request = vi.fn(async (action: string, args: Record<string, unknown> = {}) => {
      if (action === 'report.list') {
        if (args.cursor !== undefined) {
          moreCalls += 1
          if (moreCalls === 1) throw new Error('INVALID_CURSOR')
          return { status: 'ready', data: { items: [listRow('r-2', 'succeeded', 1)], nextCursor: null } }
        }
        return { status: 'ready', data: { items: [listRow('r-1', 'succeeded', 1)], nextCursor: 'c1' } }
      }
      throw new Error(`unexpected action ${action}`)
    })
    render(<ReportPage {...pageProps(request)} />)
    expect(await screen.findByText(t('report.status.succeeded'))).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: t('report.loadMore') }))
    // 已加载的行保留；按钮旁一处错误提示与重试（§4.5：不整页替换成错误）。
    await vi.waitFor(() => expect(screen.getByRole('alert')).not.toBeNull())
    expect(screen.getByText('错误:INVALID_CURSOR')).not.toBeNull()
    expect(screen.getByRole('button', { name: t('report.retry') })).not.toBeNull()
    expect(screen.getAllByRole('button', { name: t('report.view') })).toHaveLength(1)
    // 重试成功：第二页并入，错误提示消失。
    fireEvent.click(screen.getByRole('button', { name: t('report.retry') }))
    await vi.waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(screen.queryByText('错误:INVALID_CURSOR')).toBeNull()
    expect(screen.getAllByRole('button', { name: t('report.view') })).toHaveLength(2)
  })

  it('首屏失败时整块错误（无表格行）', async () => {
    const request = vi.fn(async () => { throw new Error('workbench_unavailable') })
    render(<ReportPage {...pageProps(request)} />)
    expect(await screen.findByText('错误:workbench_unavailable')).not.toBeNull()
    // DataState 错误块（加载失败 + 重试）出现，列表没有任何行。
    expect(screen.getByText('加载失败')).not.toBeNull()
    expect(screen.queryByRole('table')).toBeNull()
    expect(screen.queryByRole('button', { name: t('report.view') })).toBeNull()
  })
})

describe('P11 重新生成提交中', () => {
  it('提交中按钮 disabled、aria-busy、busy 文案；状态文字保留', async () => {
    // regenerate 请求保持挂起，放行函数在 mock 实现的闭包里赋值，用确定赋值断言声明时机。
    let release!: () => void
    const request = vi.fn()
    const view = await openDetail(request, detailPayload())
    // openDetail 挂的默认实现不含 regenerate；提交路径换成本用例的挂起实现。
    request.mockImplementation(async (action: string) => {
      if (action === 'report.list') return { status: 'ready', data: { items: [listRow('r-1', 'succeeded', 1)], nextCursor: null } }
      if (action === 'report.get') return detailPayload()
      if (action === 'report.regenerate') {
        // 受理可信目标（r-1 自身）：放行后页面打开目标详情，提交态解除。
        return new Promise<Record<string, unknown>>(resolve => {
          release = () => resolve({ status: 'ready', data: { reportId: 'r-1', version: 2, status: 'succeeded', reused: false, pollIntervalSeconds: 5 } })
        })
      }
      throw new Error(`unexpected action ${action}`)
    })
    fireEvent.click(screen.getByRole('button', { name: t('report.regenerate') }))
    const checkbox = await screen.findByRole('checkbox', { name: t('report.regenerateBody', { version: 2 }) }) as HTMLInputElement
    fireEvent.click(checkbox)
    await vi.waitFor(() => expect(checkbox.checked).toBe(true))
    fireEvent.click(screen.getByRole('button', { name: t('report.regenerateConfirm') }))
    // §4.1：提交中 disabled + aria-busy + busy 文案（官方 Button 原生透传 disabled）。
    await vi.waitFor(() => {
      const busyButton = screen.getByRole('button', { name: t('report.submitting') }) as HTMLButtonElement
      expect(busyButton.disabled).toBe(true)
      expect(busyButton.getAttribute('aria-busy')).toBe('true')
    })
    // 状态文字保留：按钮 busy 文案与旁边的提交中状态文字并存。
    expect(screen.getAllByText(t('report.submitting')).length).toBeGreaterThanOrEqual(2)
    release()
    await vi.waitFor(() => expect(screen.getByRole('button', { name: t('report.regenerate') })).not.toBeNull())
    view.unmount()
  })
})

describe('P12 趋势图浮层', () => {
  it('聚焦某一列时浮层显示日期与柱、线两个系列的值；缺采列为「—」', async () => {
    const request = vi.fn()
    await openDetail(request, detailPayload())
    fireEvent.focus(screen.getByRole('button', { name: /^11-19 /u }))
    const tooltip = await screen.findByRole('status')
    expect(within(tooltip).getByText('11-19')).not.toBeNull()
    expect(within(tooltip).getByText(zh['report.col.plays'])).not.toBeNull()
    expect(within(tooltip).getByText('100')).not.toBeNull()
    expect(within(tooltip).getByText(zh['report.col.netFans'])).not.toBeNull()
    expect(within(tooltip).getByText('+5')).not.toBeNull()
    fireEvent.blur(screen.getByRole('button', { name: /^11-19 /u }))
    await vi.waitFor(() => expect(screen.queryByRole('status')).toBeNull())
    // 缺采列：柱、线两行都显示「—」不补零。
    fireEvent.focus(screen.getByRole('button', { name: /^11-20 /u }))
    const missing = await screen.findByRole('status')
    expect(within(missing).getAllByText('—')).toHaveLength(2)
  })

  it('浮层挂翻转侧标记 data-side（jsdom 容器零宽下确定性地落到左侧）', async () => {
    const request = vi.fn()
    await openDetail(request, detailPayload())
    fireEvent.focus(screen.getByRole('button', { name: /^11-19 /u }))
    const tooltip = await screen.findByRole('status')
    // kit ChartTooltip 的气泡带 data-side；靠边翻转的落位由 kit placeTooltip 决定
    // （真实布局目检待真机），本用例锁定翻转机制的挂载面。
    expect(['left', 'right']).toContain(tooltip.getAttribute('data-side'))
  })
})

describe('P13 KPI 行', () => {
  it('渲染 6 个 KpiCard；不可用的指标显示「—」；没有对比基准时显示说明', async () => {
    const body = {
      ...detailBody,
      coreMetrics: [
        { key: 'plays', label: '播放增量', value: 12000, available: true, changePct: 8.5, prevValue: 11000, note: null },
        { key: 'likes', label: '点赞', value: 300, available: true, changePct: -2, prevValue: 310, note: null },
        { key: 'comments', label: '评论', value: 45, available: true, changePct: 0, prevValue: 45, note: '口径说明' },
        { key: 'shares', label: '分享', value: 12, available: true, changePct: null, prevValue: null, note: null },
        { key: 'fansGain', label: '净增粉丝', value: -40, available: true, changePct: -2.5, prevValue: 10, note: null },
        { key: 'publishes', label: '发布', value: null, available: false, changePct: null, prevValue: null, note: null },
      ],
    }
    const request = vi.fn()
    await openDetail(request, detailPayload({}, body))
    // KpiCard 渲染无标题、无 data-tone 的 section（DataCard/ChartFrame 带 h2，
    // 洞察列带 data-tone）→ 6 张 KPI 卡。
    const kpiCards = [...document.querySelectorAll('section')]
      .filter(card => card.querySelector('h2') === null && card.getAttribute('data-tone') === null)
    expect(kpiCards).toHaveLength(6)
    // 不可用的指标显示「—」不造 0。
    const unavailable = kpiCards.find(card => card.textContent.includes('发布')) as HTMLElement
    expect(unavailable.textContent).toContain('—')
    // 没有对比基准时显示说明。
    const noBase = kpiCards.find(card => card.textContent.includes('分享')) as HTMLElement
    expect(noBase.textContent).toContain(`${zh['report.change.daily']} ${zh['report.change.noBase']}`)
    // 指标备注进脚注。
    const noted = kpiCards.find(card => card.textContent.includes('评论')) as HTMLElement
    expect(noted.textContent).toContain('口径说明')
  })
})

describe('详情加载态（2.8「详情加载态」）', () => {
  /** 列表 1 行、详情请求挂起的 mock；返回释放函数，调用后详情才到达。 */
  function pendingDetail(): { request: Mock; release: (value: Record<string, unknown>) => void } {
    let release: (value: Record<string, unknown>) => void = () => undefined
    const pending = new Promise<Record<string, unknown>>((resolve) => { release = resolve })
    const request = vi.fn(async (action: string) => {
      if (action === 'report.list') return { status: 'ready', data: { items: [listRow('r-1', 'succeeded', 1)], nextCursor: null } }
      if (action === 'report.get') return pending
      throw new Error(`unexpected action ${action}`)
    })
    return { request, release }
  }

  /** 无标题、无 data-tone 的 section 即 KPI 卡（与 P13 同一判别）。 */
  function kpiCards(): HTMLElement[] {
    return [...document.querySelectorAll('section')]
      .filter(card => card.querySelector('h2') === null && card.getAttribute('data-tone') === null) as HTMLElement[]
  }

  it('加载中渲染与最终内容同形状的骨架：6 张 KPI 数值骨架、趋势图形骨架、账号表行骨架；加载完成后换成正文', async () => {
    const { request, release } = pendingDetail()
    render(<ReportPage {...pageProps(request)} />)
    fireEvent.click(await screen.findByRole('button', { name: t('report.view') }))
    await screen.findByText(t('report.trend.daily'))
    // 骨架形状对应最终内容：KPI 行 6 张卡、趋势卡、账号表卡；正文数据尚未出现。
    const cards = kpiCards()
    expect(cards).toHaveLength(6)
    const busyIn = (node: Element): boolean => node.querySelector('[role="status"][aria-busy="true"]') !== null
    expect(cards.filter(busyIn)).toHaveLength(6)
    expect(busyIn(screen.getByText(t('report.trend.daily')).closest('section') as HTMLElement)).toBe(true)
    expect(busyIn(screen.getByText(t('report.col.account')).closest('section') as HTMLElement)).toBe(true)
    expect(screen.queryByRole('table', { name: t('report.col.account') })).toBeNull()
    expect(screen.queryByText(t('report.header.base'))).toBeNull()
    // 加载完成后换成正文，骨架消失。
    await act(async () => { release(detailPayload()) })
    await screen.findByText(t('report.header.base'))
    expect(screen.getByRole('table', { name: t('report.col.account') })).not.toBeNull()
    expect(screen.queryAllByRole('status')).toHaveLength(0)
  })

  it('周报详情加载中，骨架标题用周报词条', async () => {
    const { request } = pendingDetail()
    render(<ReportPage {...pageProps(request)} />)
    fireEvent.click(await screen.findByRole('tab', { name: t('report.weekly') }))
    fireEvent.click(await screen.findByRole('button', { name: t('report.view') }))
    await screen.findByText(t('report.trend.weekly'))
    expect(screen.queryByText(t('report.trend.daily'))).toBeNull()
  })
})

// ---- 账号明细列与平台口径文案注入面（xhs-report-client 附录 B T1–T4）----

/** 账号明细表（详情正文里的第二张 role=table；按「现有粉丝」列文案判别）。 */
function accountTable(): HTMLElement {
  const table = screen.getAllByRole('table').find(element => element.textContent.includes(t('report.col.fans')))
  if (table === undefined) throw new Error('账号明细表未渲染')
  return table
}

describe('T1 缺省账号明细六列与表头不变（抖音 / 视频号路径）', () => {
  it('不传 accountColumns：无成员快照时表头为账号 + 现有粉丝 + 缺省六列（旧 ownerName 键不渲染）', async () => {
    const request = vi.fn()
    await openDetail(request, detailPayload())
    const headers = [...accountTable().querySelectorAll('thead th')].map(th => th.textContent)
    expect(headers).toEqual([
      t('report.col.account'), t('report.col.fans'),
      t('report.col.plays'), t('report.col.netFans'), t('report.col.publishes'),
      t('report.col.likes'), t('report.col.comments'), t('report.col.shares'),
    ])
    const cells = [...accountTable().querySelectorAll('tbody td')].map(td => td.textContent)
    // 现行口径：粉丝计数（≥1 万走 compact）、六指标数值、netFans 带符号。
    expect(cells).toEqual(['账号一会话过期3 天未发布', '1.2万', '1.2万', '+30', '1', '10', '2', '3'])
  })
})

describe('T2 自定义 accountColumns 渲染', () => {
  /** 小红书注入列（xhs-report-client 实施单 2.4 的 8 列）。 */
  const xhsColumns = [
    { key: 'imp', label: '曝光增量' },
    { key: 'view', label: '观看增量' },
    { key: 'netFans', label: '净增粉丝' },
    { key: 'publishes', label: '发布' },
    { key: 'likes', label: '点赞' },
    { key: 'collects', label: '收藏' },
    { key: 'comments', label: '评论' },
    { key: 'shares', label: '分享' },
  ]

  it('表头与单元格按注入列渲染；null → 「—*」；netFans 带符号', async () => {
    const request = vi.fn()
    const body = {
      ...detailBody,
      accounts: [{ accountId: 'acc-1', nickname: '账号一', ownerName: null, sessionStatus: 'ok', fanCount: 12000, eachAvailable: true, marks: [], metrics: { imp: 5000, view: 3000, netFans: -12, publishes: 2, likes: 30, collects: 8, comments: null, shares: 5 } }],
    }
    await openDetail(request, detailPayload({}, body), { accountColumns: xhsColumns })
    const headers = [...accountTable().querySelectorAll('thead th')].map(th => th.textContent)
    expect(headers).toEqual([t('report.col.account'), t('report.col.fans'), ...xhsColumns.map(column => column.label)])
    const cells = [...accountTable().querySelectorAll('tbody td')].map(td => td.textContent)
    // 无成员快照 → 成员列不渲染；comments 缺采 → 「—*」；
    // netFans 负数「−12」、点赞正数照常计数（不带 +）；计数 ≥1 万走 compact。
    expect(cells).toEqual(['账号一', '1.2万', '5,000', '3,000', '−12', '2', '30', '8', '—*', '5'])
  })

  it('缺采账号（eachAvailable=false）：注入列全部显示「—*」', async () => {
    const request = vi.fn()
    const body = {
      ...detailBody,
      accounts: [{ accountId: 'acc-1', nickname: '账号一', ownerName: null, sessionStatus: 'ok', fanCount: 100, eachAvailable: false, marks: [], metrics: { imp: 1, view: 1, netFans: 0, publishes: 0, likes: 0, collects: 0, comments: 0, shares: 0 } }],
    }
    await openDetail(request, detailPayload({}, body), { accountColumns: xhsColumns })
    const cells = [...accountTable().querySelectorAll('tbody td')].map(td => td.textContent)
    expect(cells.slice(-8)).toEqual(['—*', '—*', '—*', '—*', '—*', '—*', '—*', '—*'])
  })

  it('netFans 正数渲染带「+」（注入列与缺省列同符号口径）', async () => {
    const request = vi.fn()
    const body = {
      ...detailBody,
      accounts: [{ accountId: 'acc-1', nickname: '账号一', ownerName: null, sessionStatus: 'ok', fanCount: 100, eachAvailable: true, marks: [], metrics: { imp: 1, view: 1, netFans: 12, publishes: 1, likes: 1, collects: 1, comments: 1, shares: 1 } }],
    }
    await openDetail(request, detailPayload({}, body), { accountColumns: xhsColumns })
    const cells = [...accountTable().querySelectorAll('tbody td')].map(td => td.textContent)
    // 列序 = 账号 + 现有粉丝 + 注入 8 列；netFans 是第 3 个注入列（cells[4]）。
    expect(cells[4]).toBe('+12')
  })
})

describe('T3 copy 覆盖三处文案并贯穿导出 HTML', () => {
  const copy = {
    'report.header.interactionText': '互动总量 = 点赞 + 收藏 + 评论 + 分享',
    'report.trend.daily': '近 7 天曝光与净增粉丝如何变化',
    'report.works.omitted': '其余 {count} 条作品未展示（按曝光增量取前 {shown} 条，上限为服务端配置）',
  }

  it('页面头部口径、趋势标题与作品省略说明使用覆盖文案；导出 HTML 同文案', async () => {
    const createObjectURL = vi.fn((blob: Blob) => `blob:mock-${blob.size}`)
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, writable: true, value: createObjectURL })
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    const request = vi.fn()
    const body = { ...detailBody, worksOmittedCount: 6 }
    await openDetail(request, detailPayload({}, body), { copy })
    expect(screen.getAllByText('互动总量 = 点赞 + 收藏 + 评论 + 分享').length).toBeGreaterThanOrEqual(1)
    expect(screen.getAllByText('近 7 天曝光与净增粉丝如何变化').length).toBeGreaterThanOrEqual(1)
    expect(screen.getByText(new RegExp('按曝光增量取前 1 条', 'u'))).not.toBeNull()
    // 导出 HTML 与页面共用同一个 t：覆盖文案进入自包含文件。
    fireEvent.click(screen.getByRole('button', { name: t('report.exportHtml') }))
    const blob = createObjectURL.mock.calls[0]?.[0] as Blob
    expect(await blob.text()).toContain('互动总量 = 点赞 + 收藏 + 评论 + 分享')
  })

  it('copy 只覆盖命中的键，其余词条保持包内缺省', async () => {
    const request = vi.fn()
    await openDetail(request, detailPayload(), { copy: { 'report.header.interactionText': '自定义互动口径' } })
    expect(screen.getAllByText('自定义互动口径').length).toBeGreaterThanOrEqual(1)
    expect(screen.getAllByText(t('report.header.worksText')).length).toBeGreaterThanOrEqual(1)
  })
})

describe('T4 指标键动态读取与顶层非保留键进 extra', () => {
  it('账号行任意数值键均被读取（注入列渲染值）；非数值键不进 metrics', async () => {
    const request = vi.fn()
    const body = {
      ...detailBody,
      accounts: [{ accountId: 'acc-1', nickname: '账号一', ownerName: null, sessionStatus: 'ok', fanCount: 100, eachAvailable: true, marks: [], metrics: { imp: 100, view: 50, junk: 'oops' } }],
    }
    await openDetail(request, detailPayload({}, body), {
      accountColumns: [{ key: 'imp', label: '曝光增量' }, { key: 'view', label: '观看增量' }, { key: 'junk', label: '杂项' }],
    })
    const cells = [...accountTable().querySelectorAll('tbody td')].map(td => td.textContent)
    // 数值键读取渲染；非数值键值为 null → 「—*」（缺采口径，不伪装数值）。
    expect(cells.slice(-3)).toEqual(['100', '50', '—*'])
  })

  it('作品行顶层非保留键进入 extra（保留键不混入）', async () => {
    const request = vi.fn()
    const body = {
      ...detailBody,
      works: [{
        workId: 'w-3', title: '小红书笔记', nickname: '账号一', accountId: 'acc-1', isHot: false,
        metrics: { impDelta: 10, viewDelta: 6, likeDelta: 1, collectDelta: 2, commentDelta: 0, shareDelta: 0, fansGainDelta: 0, coverClickRatePct: 5.5, avgViewTimeS: 9 },
        noteType: 'video', publishTime: '2026-11-20T10:00:00Z', singleSnapshot: true,
      }],
    }
    const renderExtra = vi.fn((work: ReportWork) => <p>extra:{Object.keys(work.extra).sort().join('/')}</p>)
    await openDetail(request, detailPayload({}, body), { renderWorkExtra: renderExtra })
    expect(await screen.findByText('extra:noteType/publishTime/singleSnapshot')).not.toBeNull()
  })
})
