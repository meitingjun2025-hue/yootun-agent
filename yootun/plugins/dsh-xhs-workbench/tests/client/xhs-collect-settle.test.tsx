/**
 * 采集终态收敛 client 测试（jsdom；xhs-work-list review 修复行为锁定）：走真实
 * 轮询链路（collect.start 返回 running → collect.status 先 running 再终态），
 * 断言 machine 的 lastCollect 终态投影驱动 ① 右栏作品工具栏的终态提示行（入库
 * 作品数 / 失败文案；cancelled 不提示）与 ② 右栏作品缓存失效重载（仅
 * completed/partial；failed 不失效）。轮询用 fake timers 手动推进，不依赖真实
 * 时钟。
 */
// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WorkbenchPage } from '../../src/client/WorkbenchPage.tsx'
import { createRewriteStores } from '../../src/client/rewrite-stores.ts'
import { en, type XhsLocaleKey } from '../../src/client/locales.ts'

const apiMock = vi.hoisted(() => ({
  hostAction: vi.fn(),
  startUploadSession: vi.fn(),
  sendUploadBytes: vi.fn(),
  pollUploadStatus: vi.fn(),
}))
vi.mock('../../src/client/api.ts', () => apiMock)

const ACCOUNT_A = { accountId: 'acc-a', nickname: '甲', avatar: null, sessionStatus: 'ok', sessionCheckedAt: null, lastCollectedAt: null }

/** 完成终态的 result 投影（Host projectCollect.result 原样透传的形状）。 */
const COMPLETED_RESULT = { runStatus: 'succeeded', succeededWorkCount: 7, ingest: { succeededWorkIds: ['w1', 'w2'], failedWorkIds: [] }, dailyAccepted: null }

const t = (key: XhsLocaleKey, values?: Record<string, string | number>): string => {
  const text = en[key] ?? key
  if (values === undefined) return text
  return text.replace(/\{(\w+)\}/gu, (_match, token: string) => String(values[token] ?? `{${token}}`))
}

/** locale 座位假件：快照对象只建一次（引用稳定）；active 与用例文案口径一致（en）。 */
const localeSnapshot = { active: 'en' }
const locale = {
  subscribe: () => () => undefined,
  getSnapshot: () => localeSnapshot,
}

/** works.list 调用次数（右栏失效重载断言用）。 */
function worksListCalls(): number {
  return apiMock.hostAction.mock.calls.filter(([action]) => action === 'works.list').length
}

/**
 * 采集链路 mock：collect.start 直接进 running，随后每次 collect.status 轮询先
 * 返回一帧 running、再返回指定终态；按账号的挂载恢复查询恒返回无 run。
 */
function mockCollectFlow(collectId: string, terminal: { collectStatus: string; error?: string | null; result?: typeof COMPLETED_RESULT | null; detailDone?: number; detailTotal?: number; detailStopReason?: string }): void {
  let polls = 0
  apiMock.hostAction.mockImplementation(async (action: string, args?: Record<string, unknown>) => {
    if (action === 'browser.status') return { status: 'ready', chromeAvailable: true, driverAvailable: true, platform: 'linux' }
    if (action === 'accounts.list') return { status: 'ready', accounts: [ACCOUNT_A] }
    if (action === 'works.list') return { status: 'ready', accountId: 'acc-a', works: [], total: 0, limit: 10, offset: 0, summary: null }
    if (action === 'collect.start') {
      return { status: 'started', collectId, collect: { collectId, accountId: args?.accountId, collectStatus: 'running', pagesDone: 0, notesTotal: 0, truncated: false, error: null } }
    }
    if (action === 'collect.status' && args?.collectId === collectId) {
      polls += 1
      if (polls === 1) return { status: 'ready', collect: { collectId, accountId: 'acc-a', collectStatus: 'running', pagesDone: 1, notesTotal: 2, truncated: false, error: null } }
      return {
        status: 'ready',
        collect: {
          collectId, accountId: 'acc-a', collectStatus: terminal.collectStatus, pagesDone: 2, notesTotal: 2, truncated: false, error: terminal.error ?? null,
          ...(terminal.result !== undefined ? { result: terminal.result } : {}),
          ...(terminal.detailStopReason !== undefined ? { detailDone: terminal.detailDone ?? 0, detailTotal: terminal.detailTotal ?? 0, detailStopReason: terminal.detailStopReason } : {}),
        },
      }
    }
    // 挂载恢复查询（只有 accountId）：不恢复运行中的 run。
    if (action === 'collect.status') return { status: 'ready', collect: null }
    throw new Error(`unexpected action ${action}`)
  })
}

/** fake timers 下排空微任务链（初始加载 / 采集发起后的 promise 链）。 */
async function flush(): Promise<void> {
  await act(async () => { await vi.advanceTimersByTimeAsync(0) })
}

/** 手动推进一个 2s 轮询周期并排空其 promise 链。 */
async function advancePollCycle(): Promise<void> {
  await act(async () => { await vi.advanceTimersByTimeAsync(2100) })
}

let stores: ReturnType<typeof createRewriteStores>

beforeEach(() => {
  stores = createRewriteStores()
  vi.useFakeTimers()
  apiMock.hostAction.mockReset()
  apiMock.startUploadSession.mockReset()
  apiMock.sendUploadBytes.mockReset()
  apiMock.pollUploadStatus.mockReset()
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('采集终态收敛（lastCollect 投影 → 作品工具栏终态提示行与右栏失效）', () => {
  it('running → 轮询收敛 completed（带 result）：终态提示行显示入库作品数，works.list 失效重载', async () => {
    mockCollectFlow('col-done', { collectStatus: 'completed', error: null, result: COMPLETED_RESULT })
    render(<WorkbenchPage t={t} locale={locale} stores={stores} />)
    await flush()
    await flush()
    const beforeCollect = worksListCalls()
    expect(beforeCollect).toBeGreaterThan(0)
    // 无运行中采集时初始无终态提示行。
    expect(screen.queryByText(t('works.collectSummary.completed', { works: 7 }))).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: en['works.collect'] }))
    await flush()
    // running：取消按钮与进度行出现，终态提示行不显示。
    expect(screen.getByRole('button', { name: en['works.cancel'] })).not.toBeNull()
    // 进度文案只在右侧作品工具栏一处（左栏底部已无进度行）。
    expect(screen.getByText(/Collecting… \(\d+ pages \/ \d+ notes\)/)).not.toBeNull()
    expect(screen.queryByText(en['works.collectSummary.failed'])).toBeNull()
    const afterStart = worksListCalls()
    // 第一次轮询：running 帧更新进度。
    await advancePollCycle()
    expect(screen.getByText(/Collecting… \(1 pages \/ 2 notes\)/)).not.toBeNull()
    expect(worksListCalls()).toBe(afterStart)
    // 第二次轮询：completed 终态（带 result）→ 终态提示行 + 右栏失效重载。
    await advancePollCycle()
    expect(screen.getByText(t('works.collectSummary.completed', { works: 7 }))).not.toBeNull()
    expect(screen.queryByText(/Collecting… \(\d+ pages \/ \d+ notes\)/)).toBeNull()
    expect(screen.queryByRole('button', { name: en['works.cancel'] })).toBeNull()
    await flush()
    expect(worksListCalls()).toBeGreaterThan(afterStart)
  })

  it('collect.start 同步直返 partial：通知条与终态提示行同为部分完成口径（与轮询收敛一致），无运行中进度', async () => {
    // Host 真实实现恒先回 running（同步终态分支不可达）；本用例锁该分支的
    // 口径：partial 是部分成功，warning + 与轮询收敛同一词典键。
    apiMock.hostAction.mockImplementation(async (action: string, args?: Record<string, unknown>) => {
      if (action === 'browser.status') return { status: 'ready', chromeAvailable: true, driverAvailable: true, platform: 'linux' }
      if (action === 'accounts.list') return { status: 'ready', accounts: [ACCOUNT_A] }
      if (action === 'works.list') return { status: 'ready', accountId: 'acc-a', works: [], total: 0, limit: 10, offset: 0, summary: null }
      if (action === 'collect.start') {
        return { status: 'started', collectId: 'col-sync-partial', collect: { collectId: 'col-sync-partial', accountId: args?.accountId, collectStatus: 'partial', pagesDone: 2, notesTotal: 2, truncated: false, error: null, result: COMPLETED_RESULT } }
      }
      // 挂载恢复查询（只有 accountId）：不恢复运行中的 run。
      if (action === 'collect.status') return { status: 'ready', collect: null }
      throw new Error(`unexpected action ${action}`)
    })
    render(<WorkbenchPage t={t} locale={locale} stores={stores} />)
    await flush()
    await flush()
    fireEvent.click(screen.getByRole('button', { name: en['works.collect'] }))
    await flush()
    await flush()
    // 同步 partial：warning 通知条（非失败文案）+ 终态提示行同口径 + 无取消按钮/进度行。
    expect(screen.getByText(en['accounts.collectPartial'])).not.toBeNull()
    expect(screen.getByText(t('works.collectSummary.partial', { works: 7 }))).not.toBeNull()
    expect(screen.queryByRole('button', { name: en['works.cancel'] })).toBeNull()
  })

  it('collect.start 同步直返 cancelled：通知条为取消文案而非失败文案，终态提示行不出现', async () => {
    // 同步终态分支在真实 Host 不可达（恒先回 running）；本用例锁该分支与轮询
    // 收敛（settleCollectTerminal）的 cancelled 同口径：取消是终态而非失败。
    apiMock.hostAction.mockImplementation(async (action: string, args?: Record<string, unknown>) => {
      if (action === 'browser.status') return { status: 'ready', chromeAvailable: true, driverAvailable: true, platform: 'linux' }
      if (action === 'accounts.list') return { status: 'ready', accounts: [ACCOUNT_A] }
      if (action === 'works.list') return { status: 'ready', accountId: 'acc-a', works: [], total: 0, limit: 10, offset: 0, summary: null }
      if (action === 'collect.start') {
        return { status: 'started', collectId: 'col-sync-cancelled', collect: { collectId: 'col-sync-cancelled', accountId: args?.accountId, collectStatus: 'cancelled', pagesDone: 1, notesTotal: 2, truncated: false, error: null } }
      }
      // 挂载恢复查询（只有 accountId）：不恢复运行中的 run。
      if (action === 'collect.status') return { status: 'ready', collect: null }
      throw new Error(`unexpected action ${action}`)
    })
    render(<WorkbenchPage t={t} locale={locale} stores={stores} />)
    await flush()
    await flush()
    fireEvent.click(screen.getByRole('button', { name: en['works.collect'] }))
    await flush()
    await flush()
    // 同步 cancelled：warning 取消文案（非失败文案）；summaryOf 不认 cancelled，终态提示行不渲染。
    expect(screen.getByText(en['collect.cancelled'])).not.toBeNull()
    expect(screen.queryByText(en['accounts.collectFailed'])).toBeNull()
    expect(screen.queryByText(en['works.collectSummary.failed'])).toBeNull()
    expect(screen.queryByText(t('works.collectSummary.partial', { works: 7 }))).toBeNull()
    expect(screen.queryByText(t('works.collectSummary.completed', { works: 7 }))).toBeNull()
    expect(screen.queryByRole('button', { name: en['works.cancel'] })).toBeNull()
  })

  it('running → 轮询收敛 failed：失败终态提示行显示，works.list 不失效重载', async () => {
    mockCollectFlow('col-fail', { collectStatus: 'failed', error: 'COLLECT_FAILED', result: null })
    render(<WorkbenchPage t={t} locale={locale} stores={stores} />)
    await flush()
    await flush()
    // 前一用例遗留的 lastCollect 在本用例挂载时消耗一次失效；挂载稳定后取基线。
    const baseline = worksListCalls()
    fireEvent.click(screen.getByRole('button', { name: en['works.collect'] }))
    await flush()
    expect(screen.getByRole('button', { name: en['works.cancel'] })).not.toBeNull()
    await advancePollCycle()
    await advancePollCycle()
    // failed 终态：失败提示行（无入库作品数），进度行消失。
    expect(screen.getByText(en['works.collectSummary.failed'])).not.toBeNull()
    expect(screen.queryByText(/Collecting… \(\d+ pages \/ \d+ notes\)/)).toBeNull()
    await flush()
    // 无新作品入库：右栏不失效，不发新的 works.list。
    expect(worksListCalls()).toBe(baseline)
  })

  it('running → 轮询收敛 partial（带 result）：通知条为部分完成而非失败文案，终态提示行同口径，works.list 失效重载', async () => {
    mockCollectFlow('col-partial', { collectStatus: 'partial', error: null, result: COMPLETED_RESULT })
    render(<WorkbenchPage t={t} locale={locale} stores={stores} />)
    await flush()
    await flush()
    // 前一用例遗留的 failed lastCollect 在本用例挂载时不触发失效；挂载稳定后取基线。
    const baseline = worksListCalls()
    fireEvent.click(screen.getByRole('button', { name: en['works.collect'] }))
    await flush()
    expect(screen.getByRole('button', { name: en['works.cancel'] })).not.toBeNull()
    await advancePollCycle()
    // 第二次轮询：partial 终态（Host listComplete !== true 的成功）→ warning 通知条。
    await advancePollCycle()
    // 通知条不再是「采集失败」，而是部分完成文案（与终态提示行口径一致）。
    expect(screen.queryByText(en['accounts.collectFailed'])).toBeNull()
    expect(screen.getByText(en['accounts.collectPartial'])).not.toBeNull()
    // 终态提示行：部分完成 + 入库数（result.succeededWorkCount 7）。
    expect(screen.getByText(t('works.collectSummary.partial', { works: 7 }))).not.toBeNull()
    expect(screen.queryByText(/Collecting… \(\d+ pages \/ \d+ notes\)/)).toBeNull()
    await flush()
    // 有新作品入库（use-workbench-page 失效白名单含 partial）：works.list 重发。
    expect(worksListCalls()).toBeGreaterThan(baseline)
  })

  it('终态帧带 detailStopReason：终态提示行之外另起一行详情停止提示（缺口数 = total − done）', async () => {
    mockCollectFlow('col-stop', {
      collectStatus: 'partial',
      error: null,
      result: COMPLETED_RESULT,
      detailDone: 3,
      detailTotal: 5,
      detailStopReason: 'CAPTCHA_DETECTED',
    })
    render(<WorkbenchPage t={t} locale={locale} stores={stores} />)
    await flush()
    await flush()
    fireEvent.click(screen.getByRole('button', { name: en['works.collect'] }))
    await flush()
    await advancePollCycle()
    await advancePollCycle()
    // 部分完成提示行 + 验证码停止提示行（缺口 2 篇详情）。
    expect(screen.getByText(t('works.collectSummary.partial', { works: 7 }))).not.toBeNull()
    expect(screen.getByText(en['accounts.detailStoppedCaptcha'].replace('{count}', '2'))).not.toBeNull()
  })
})
