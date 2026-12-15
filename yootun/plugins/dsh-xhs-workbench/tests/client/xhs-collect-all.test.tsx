/**
 * 批量采集 client 测试（jsdom；xhs-collect-all 附录 B T14–T17）：readBatchStatus
 * 全字段 / 缺字段兜底、batchReasonKey 全原因、批量面板（运行中进度 / 终态汇总
 * / 未完成清单 / 熔断提示 / 取消按钮）、挂载恢复（batchRunning →
 * collectAll.status → 轮询；恢复失败解除入口锁定）、批次运行中账号卡入口禁用
 * 与终态收敛（账号列表刷新 + 作品缓存失效重载）、Host 重启后的空投影停表与
 * 入口解锁。fake timers 手动推进轮询，不依赖真实时钟与执行顺序。
 */
// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WorkbenchPage } from '../../src/client/WorkbenchPage.tsx'
import { createRewriteStores } from '../../src/client/rewrite-stores.ts'
import { en, type XhsLocaleKey } from '../../src/client/locales.ts'
import { batchReasonKey } from '../../src/client/format.ts'
import { readBatchStatus } from '../../src/client/schema.ts'

const apiMock = vi.hoisted(() => ({
  hostAction: vi.fn(),
  startUploadSession: vi.fn(),
  sendUploadBytes: vi.fn(),
  pollUploadStatus: vi.fn(),
}))
vi.mock('../../src/client/api.ts', () => apiMock)

const ACCOUNT_A = { accountId: 'acc-a', nickname: '甲', avatar: null, sessionStatus: 'ok', sessionCheckedAt: null, lastCollectedAt: null }
const ACCOUNT_B = { accountId: 'acc-b', nickname: '乙', avatar: null, sessionStatus: 'ok', sessionCheckedAt: null, lastCollectedAt: null }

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

/** Host collectAll.status 的运行中投影（探测阶段）。 */
const RUNNING_BATCH = {
  batchId: 'batch-x-1', status: 'running', phase: 'probing', startedAt: '2026-11-30T00:00:00.000Z', finishedAt: null, error: null,
  currentAccountId: null, runningAccountIds: [], concurrency: 2, total: 2, runnableTotal: 2, runnableDone: 0,
  completedCount: 0, partialCount: 0, failedCount: 0, skippedCount: 0, probedCount: 0,
  items: [
    { accountId: 'acc-a', status: 'queued', reason: null },
    { accountId: 'acc-b', status: 'queued', reason: null },
  ],
}

/** Host collectAll.status 的熔断终态投影（一个完成 + 一个跳过）。 */
const RISK_PAUSED_BATCH = {
  batchId: 'batch-x-1', status: 'failed', phase: null, startedAt: '2026-11-30T00:00:00.000Z', finishedAt: '2026-11-30T00:05:00.000Z', error: 'risk_paused',
  currentAccountId: null, runningAccountIds: [], concurrency: 1, total: 2, runnableTotal: 2, runnableDone: 1,
  completedCount: 1, partialCount: 0, failedCount: 0, skippedCount: 1, probedCount: 2,
  items: [
    { accountId: 'acc-a', status: 'completed', reason: null, collect: { status: 'completed', error: null, result: {} } },
    { accountId: 'acc-b', status: 'skipped', reason: 'risk_paused' },
  ],
}

/** 未完成清单的终态投影（一个 expired 跳过 + 一个采集失败 + 一个部分完成）。 */
const UNFINISHED_BATCH = {
  batchId: 'batch-x-2', status: 'partial', phase: null, startedAt: '2026-11-30T00:00:00.000Z', finishedAt: '2026-11-30T00:05:00.000Z', error: null,
  currentAccountId: null, runningAccountIds: [], concurrency: 2, total: 3, runnableTotal: 3, runnableDone: 3,
  completedCount: 0, partialCount: 1, failedCount: 1, skippedCount: 1, probedCount: 3,
  items: [
    { accountId: 'acc-a', status: 'partial', reason: null, collect: { status: 'partial', error: null, result: {} } },
    { accountId: 'acc-b', status: 'failed', reason: 'COLLECT_FAILED', collect: { status: 'failed', error: 'COLLECT_FAILED', result: null } },
    { accountId: 'acc-c', status: 'skipped', reason: 'session_required' },
  ],
}

/** fake timers 下排空微任务链（挂载恢复的 promise 链）。 */
async function flush(): Promise<void> {
  await act(async () => { await vi.advanceTimersByTimeAsync(0) })
}

/** 手动推进一个 2s 轮询周期并排空其 promise 链。 */
async function advancePollCycle(): Promise<void> {
  await act(async () => { await vi.advanceTimersByTimeAsync(2100) })
}

/** 按名字统计 hostAction 调用次数。 */
function callsOf(action: string): number {
  return apiMock.hostAction.mock.calls.filter(([name]) => name === action).length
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

// --- T14：投影与原因映射（纯函数） ---

describe('readBatchStatus / batchReasonKey', () => {
  it('全字段投影：数值、列表与条目逐字段读取', () => {
    const view = readBatchStatus({ batch: RISK_PAUSED_BATCH })
    expect(view.status).toBe('failed')
    expect(view.phase).toBeNull()
    expect(view.total).toBe(2)
    expect(view.runnableTotal).toBe(2)
    expect(view.runnableDone).toBe(1)
    expect(view.completedCount).toBe(1)
    expect(view.skippedCount).toBe(1)
    expect(view.probedCount).toBe(2)
    expect(view.runningAccountIds).toEqual([])
    expect(view.concurrency).toBe(1)
    expect(view.error).toBe('risk_paused')
    expect(view.items).toEqual([
      { accountId: 'acc-a', status: 'completed', reason: null },
      { accountId: 'acc-b', status: 'skipped', reason: 'risk_paused' },
    ])
  })

  it('缺字段兜底：空载荷按 0 / null / 空数组投影，不抛错', () => {
    const view = readBatchStatus({})
    expect(view.status).toBeNull()
    expect(view.phase).toBeNull()
    expect(view.total).toBe(0)
    expect(view.runnableTotal).toBe(0)
    expect(view.runnableDone).toBe(0)
    expect(view.completedCount).toBe(0)
    expect(view.partialCount).toBe(0)
    expect(view.failedCount).toBe(0)
    expect(view.skippedCount).toBe(0)
    expect(view.probedCount).toBe(0)
    expect(view.currentAccountId).toBeNull()
    expect(view.runningAccountIds).toEqual([])
    expect(view.concurrency).toBe(0)
    expect(view.error).toBeNull()
    expect(view.items).toEqual([])
  })

  it('batchReasonKey：全原因映射与未知码兜底', () => {
    expect(batchReasonKey('session_required')).toBe('batch.reason.sessionExpired')
    expect(batchReasonKey('session_expired')).toBe('batch.reason.sessionExpired')
    expect(batchReasonKey('session_invalid')).toBe('batch.reason.sessionExpired')
    expect(batchReasonKey('storage_state_missing')).toBe('batch.reason.storageMissing')
    expect(batchReasonKey('probe_failed')).toBe('batch.reason.probeFailed')
    expect(batchReasonKey('ingest_failed')).toBe('batch.reason.ingestFailed')
    expect(batchReasonKey('risk_paused')).toBe('batch.reason.riskPaused')
    expect(batchReasonKey('collect_cancelled')).toBe('batch.reason.cancelled')
    expect(batchReasonKey('PROFILE_BUSY')).toBe('reason.PROFILE_BUSY')
    expect(batchReasonKey('SOMETHING_ELSE')).toBe('batch.reason.failed')
    expect(batchReasonKey(null)).toBe('batch.reason.failed')
    expect(batchReasonKey('')).toBe('batch.reason.failed')
  })
})

// --- T15–T17：面板、恢复、锁定与终态收敛 ---

describe('批量采集面板与挂载恢复', () => {
  it('挂载恢复：collect.running 报 batchRunning → collectAll.status 恢复运行中投影并轮询；入口禁用', async () => {
    apiMock.hostAction.mockImplementation(async (action: string) => {
      if (action === 'browser.status') return { status: 'ready', chromeAvailable: true, driverAvailable: true, platform: 'linux' }
      if (action === 'accounts.list') return { status: 'ready', accounts: [ACCOUNT_A, ACCOUNT_B] }
      if (action === 'works.list') return { status: 'ready', accountId: 'acc-a', works: [], total: 0, limit: 10, offset: 0, summary: null }
      if (action === 'collect.running') return { status: 'ready', runningAccountIds: [], batchRunning: true }
      if (action === 'collect.status') return { status: 'ready', collect: null }
      if (action === 'collectAll.status') return { status: 'ready', batch: RUNNING_BATCH }
      throw new Error(`unexpected action ${action}`)
    })
    render(<WorkbenchPage t={t} locale={locale} stores={stores} />)
    await flush()
    await flush()
    // 恢复后面板出现：探测进度行 + 并发数 + 计数行 + 取消按钮。
    expect(screen.getByText(t('batch.progress.checking', { index: 0, total: 2 }))).not.toBeNull()
    expect(screen.getByText(t('batch.concurrency', { count: 2 }))).not.toBeNull()
    expect(screen.getByText(t('batch.counts', { completed: 0, partial: 0, failed: 0, skipped: 0 }))).not.toBeNull()
    expect(screen.getByRole('button', { name: t('batch.cancel') })).not.toBeNull()
    // 批次运行中：采集全部按钮变「进行中」并禁用；右栏采集入口一并禁用。
    const collectAll = screen.getByRole('button', { name: t('accounts.collectAllRunning') }) as HTMLButtonElement
    expect(collectAll.disabled).toBe(true)
    const panelCollect = screen.getByRole('button', { name: t('works.collect') }) as HTMLButtonElement
    expect(panelCollect.disabled).toBe(true)
    // 轮询继续（collectAll.status 每 2s 一次）。
    const before = callsOf('collectAll.status')
    await advancePollCycle()
    expect(callsOf('collectAll.status')).toBeGreaterThan(before)
  })

  it('恢复查询失败：collectAll.status reject → 面板保持空投影并解除入口锁定', async () => {
    apiMock.hostAction.mockImplementation(async (action: string) => {
      if (action === 'browser.status') return { status: 'ready', chromeAvailable: true, driverAvailable: true, platform: 'linux' }
      if (action === 'accounts.list') return { status: 'ready', accounts: [ACCOUNT_A] }
      if (action === 'works.list') return { status: 'ready', accountId: 'acc-a', works: [], total: 0, limit: 10, offset: 0, summary: null }
      if (action === 'collect.running') return { status: 'ready', runningAccountIds: [], batchRunning: true }
      if (action === 'collect.status') return { status: 'ready', collect: null }
      if (action === 'collectAll.status') throw new Error('host_unreachable')
      throw new Error(`unexpected action ${action}`)
    })
    render(<WorkbenchPage t={t} locale={locale} stores={stores} />)
    await flush()
    await flush()
    // 面板无运行中投影；入口解锁（可采账号 + 浏览器可用 → 采集全部可点）。
    expect(screen.queryByText(t('batch.progress.checking', { index: 0, total: 2 }))).toBeNull()
    const collectAll = screen.getByRole('button', { name: t('accounts.collectAll') }) as HTMLButtonElement
    expect(collectAll.disabled).toBe(false)
    const panelCollect = screen.getByRole('button', { name: t('works.collect') }) as HTMLButtonElement
    expect(panelCollect.disabled).toBe(false)
  })

  it('批次运行中 Host 重启：collectAll.status 返回空投影 → 停表不再轮询并解除入口锁定', async () => {
    // 恢复查询与恢复后的立即 tick 都给运行中投影，setInterval 下一拍返回空投影
    // （status null，缺字段兜底）。
    const batchStatuses: Array<Record<string, unknown>> = [RUNNING_BATCH, RUNNING_BATCH, {}]
    apiMock.hostAction.mockImplementation(async (action: string) => {
      if (action === 'browser.status') return { status: 'ready', chromeAvailable: true, driverAvailable: true, platform: 'linux' }
      if (action === 'accounts.list') return { status: 'ready', accounts: [ACCOUNT_A, ACCOUNT_B] }
      if (action === 'works.list') return { status: 'ready', accountId: 'acc-a', works: [], total: 0, limit: 10, offset: 0, summary: null }
      if (action === 'collect.running') return { status: 'ready', runningAccountIds: [], batchRunning: true }
      if (action === 'collect.status') return { status: 'ready', collect: null }
      if (action === 'collectAll.status') return { status: 'ready', batch: batchStatuses.shift() ?? {} }
      throw new Error(`unexpected action ${action}`)
    })
    render(<WorkbenchPage t={t} locale={locale} stores={stores} />)
    await flush()
    await flush()
    // 运行中面板出现，入口禁用。
    expect(screen.getByText(t('batch.progress.checking', { index: 0, total: 2 }))).not.toBeNull()
    expect((screen.getByRole('button', { name: t('accounts.collectAllRunning') }) as HTMLButtonElement).disabled).toBe(true)
    // 下一拍返回空投影：面板清空（运行中进度行消失），停表（此后不再轮询），
    // 入口解锁（采集全部恢复可点）。
    const statusCallsAtEmpty = callsOf('collectAll.status')
    await advancePollCycle()
    await flush()
    expect(callsOf('collectAll.status')).toBe(statusCallsAtEmpty + 1)
    expect(screen.queryByText(t('batch.progress.checking', { index: 0, total: 2 }))).toBeNull()
    const collectAll = screen.getByRole('button', { name: t('accounts.collectAll') }) as HTMLButtonElement
    expect(collectAll.disabled).toBe(false)
    await advancePollCycle()
    await flush()
    expect(callsOf('collectAll.status')).toBe(statusCallsAtEmpty + 1)
  })

  it('点击取消：运行中面板的取消按钮调 collectAll.cancel', async () => {
    apiMock.hostAction.mockImplementation(async (action: string) => {
      if (action === 'browser.status') return { status: 'ready', chromeAvailable: true, driverAvailable: true, platform: 'linux' }
      if (action === 'accounts.list') return { status: 'ready', accounts: [ACCOUNT_A, ACCOUNT_B] }
      if (action === 'works.list') return { status: 'ready', accountId: 'acc-a', works: [], total: 0, limit: 10, offset: 0, summary: null }
      if (action === 'collect.running') return { status: 'ready', runningAccountIds: [], batchRunning: true }
      if (action === 'collect.status') return { status: 'ready', collect: null }
      if (action === 'collectAll.status') return { status: 'ready', batch: RUNNING_BATCH }
      if (action === 'collectAll.cancel') return { status: 'ready', batch: RUNNING_BATCH }
      throw new Error(`unexpected action ${action}`)
    })
    render(<WorkbenchPage t={t} locale={locale} stores={stores} />)
    await flush()
    await flush()
    fireEvent.click(screen.getByRole('button', { name: t('batch.cancel') }))
    await flush()
    expect(callsOf('collectAll.cancel')).toBe(1)
  })

  it('终态汇总：熔断提示 + 汇总行 + 未完成清单（原因文案）；无取消按钮', async () => {
    apiMock.hostAction.mockImplementation(async (action: string) => {
      if (action === 'browser.status') return { status: 'ready', chromeAvailable: true, driverAvailable: true, platform: 'linux' }
      if (action === 'accounts.list') return { status: 'ready', accounts: [ACCOUNT_A, ACCOUNT_B] }
      if (action === 'works.list') return { status: 'ready', accountId: 'acc-a', works: [], total: 0, limit: 10, offset: 0, summary: null }
      // 恢复链直接给出终态投影（batchRunning=true → collectAll.status → restore，不轮询）。
      if (action === 'collect.running') return { status: 'ready', runningAccountIds: [], batchRunning: true }
      if (action === 'collect.status') return { status: 'ready', collect: null }
      if (action === 'collectAll.status') return { status: 'ready', batch: RISK_PAUSED_BATCH }
      throw new Error(`unexpected action ${action}`)
    })
    render(<WorkbenchPage t={t} locale={locale} stores={stores} />)
    await flush()
    await flush()
    expect(screen.getByText(t('batch.paused', { remaining: 1 }))).not.toBeNull()
    expect(screen.getByText(t('batch.summary.failed', { completed: 1, partial: 0, failed: 0, skipped: 1 }))).not.toBeNull()
    expect(screen.getByText(t('batch.unfinishedTitle'))).not.toBeNull()
    expect(screen.getByText(t('batch.reason.riskPaused'))).not.toBeNull()
    expect(screen.queryByRole('button', { name: t('batch.cancel') })).toBeNull()
  })

  it('未完成清单：expired / 失败 / 部分完成三类原因各自文案', async () => {
    apiMock.hostAction.mockImplementation(async (action: string) => {
      if (action === 'browser.status') return { status: 'ready', chromeAvailable: true, driverAvailable: true, platform: 'linux' }
      if (action === 'accounts.list') {
        return { status: 'ready', accounts: [ACCOUNT_A, ACCOUNT_B, { ...ACCOUNT_A, accountId: 'acc-c', nickname: '丙' }] }
      }
      if (action === 'works.list') return { status: 'ready', accountId: 'acc-a', works: [], total: 0, limit: 10, offset: 0, summary: null }
      if (action === 'collect.running') return { status: 'ready', runningAccountIds: [], batchRunning: true }
      if (action === 'collect.status') return { status: 'ready', collect: null }
      if (action === 'collectAll.status') return { status: 'ready', batch: UNFINISHED_BATCH }
      throw new Error(`unexpected action ${action}`)
    })
    render(<WorkbenchPage t={t} locale={locale} stores={stores} />)
    await flush()
    await flush()
    expect(screen.getByText(t('batch.summary.partial', { completed: 0, partial: 1, failed: 1, skipped: 1 }))).not.toBeNull()
    expect(screen.getByText(t('batch.reason.sessionExpired'))).not.toBeNull()
    // COLLECT_FAILED 与 reason 为 null 的部分完成条目都收敛通用失败文案。
    expect(screen.getAllByText(t('batch.reason.failed')).length).toBe(2)
    // 未完成清单的昵称投影（nameOf 复用账号列表昵称）。
    expect(screen.getAllByText('甲').length).toBeGreaterThan(0)
  })

  it('批次终态收敛：账号列表刷新 + completed 条目触发作品缓存失效重载', async () => {
    // 恢复链第一次查询返回运行中，轮询下一拍到达终态。
    let batchStatuses = [RUNNING_BATCH, RISK_PAUSED_BATCH]
    apiMock.hostAction.mockImplementation(async (action: string) => {
      if (action === 'browser.status') return { status: 'ready', chromeAvailable: true, driverAvailable: true, platform: 'linux' }
      if (action === 'accounts.list') return { status: 'ready', accounts: [ACCOUNT_A, ACCOUNT_B] }
      if (action === 'works.list') return { status: 'ready', accountId: 'acc-a', works: [], total: 0, limit: 10, offset: 0, summary: null }
      if (action === 'collect.running') return { status: 'ready', runningAccountIds: [], batchRunning: true }
      if (action === 'collect.status') return { status: 'ready', collect: null }
      if (action === 'collectAll.status') {
        const batch = batchStatuses.shift() ?? RISK_PAUSED_BATCH
        return { status: 'ready', batch }
      }
      throw new Error(`unexpected action ${action}`)
    })
    render(<WorkbenchPage t={t} locale={locale} stores={stores} />)
    const accountsBefore = callsOf('accounts.list')
    const worksBefore = callsOf('works.list')
    await flush()
    await flush()
    // 恢复（第一次查询 = RUNNING）+ 轮询第一拍（= 终态）都发生在恢复链与首拍内。
    await advancePollCycle()
    await flush()
    expect(screen.queryByText(t('batch.progress.checking', { index: 0, total: 2 }))).toBeNull()
    expect(screen.getByText(t('batch.summary.failed', { completed: 1, partial: 0, failed: 0, skipped: 1 }))).not.toBeNull()
    // 终态收敛：completed 条目（acc-a）触发作品缓存失效重载；账号列表刷新。
    expect(callsOf('accounts.list')).toBeGreaterThan(accountsBefore)
    expect(callsOf('works.list')).toBeGreaterThan(worksBefore)
  })

  it('入口点击 → collectAll.start → 乐观运行面板；启动失败走通知条（稳定码文案）', async () => {
    let failNextStart = false
    apiMock.hostAction.mockImplementation(async (action: string) => {
      if (action === 'browser.status') return { status: 'ready', chromeAvailable: true, driverAvailable: true, platform: 'linux' }
      if (action === 'accounts.list') return { status: 'ready', accounts: [ACCOUNT_A] }
      if (action === 'works.list') return { status: 'ready', accountId: 'acc-a', works: [], total: 0, limit: 10, offset: 0, summary: null }
      if (action === 'collect.running') return { status: 'ready', runningAccountIds: [], batchRunning: false }
      if (action === 'collect.status') return { status: 'ready', collect: null }
      if (action === 'collectAll.start') {
        if (failNextStart) throw new Error('collect_busy')
        return { status: 'ready', batch: RUNNING_BATCH }
      }
      if (action === 'collectAll.status') return { status: 'ready', batch: RUNNING_BATCH }
      throw new Error(`unexpected action ${action}`)
    })
    render(<WorkbenchPage t={t} locale={locale} stores={stores} />)
    await flush()
    await flush()
    fireEvent.click(screen.getByRole('button', { name: t('accounts.collectAll') }) as HTMLButtonElement)
    await flush()
    expect(callsOf('collectAll.start')).toBe(1)
    expect(screen.getByText(t('batch.progress.checking', { index: 0, total: 2 }))).not.toBeNull()
    // 清理挂起的轮询后验证失败分支：重置页面，start 抛稳定 reason → 通知条展示
    // 稳定码可行动文案（reasonText 收敛；与单账号采集失败同位）。
    cleanup()
    failNextStart = true
    apiMock.hostAction.mockClear()
    render(<WorkbenchPage t={t} locale={locale} stores={stores} />)
    await flush()
    await flush()
    fireEvent.click(screen.getByRole('button', { name: t('accounts.collectAll') }) as HTMLButtonElement)
    await flush()
    expect(screen.getByText(`${t('reason.collect_busy')}（collect_busy）`)).not.toBeNull()
  })
})
