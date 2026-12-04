/**
 * 撤销弹窗测试（hr-comptime-ledger 实施单 §5.1；jsdom，整页底盘同
 * workbench-page.test.tsx，hostAction 以 vi.mock 替换）：原因为空禁用确认、
 * 键符合 §2.2 模板（hr:comptime:revoke:{usageId}:{32 位小写 hex}）、改原因换
 * 新键 / 同原因重试复用、成功后通知（notice.revoked）与三类数据刷新并关闭
 * 弹窗。载荷按实施单 §2.4 usage_revoke 出参形态构造。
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

/** 使用记录行（周明 · E004，2026-12-10 登记 4h，active）。 */
const usageRow = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  usageId: 'u1',
  employee: { employeeId: 'e4', account: 'E004', displayName: '周明' },
  usageDate: '2026-12-10',
  hours: 4,
  note: '下午调休',
  status: 'active',
  revokedAt: null,
  actorId: 'unknown',
  allocations: [{ creditId: 'c1', approvalNo: '202611020113', hours: 4, orphaned: false }],
  ...overrides,
})

/** 台账底盘 + 指定使用记录行；revoke 逐用例覆盖。 */
function mockChain(overrides: { usage?: unknown[]; revoke?: () => Promise<Record<string, unknown>> | Record<string, unknown> } = {}): void {
  const base: Record<string, unknown> = {
    'summary.list': { items: [], kpi: { availableHours: 33.5, expiring30dHours: 33.5, expiredUnusedHours: 0, monthNewHours: 0, monthNewCredits: 0, registeredHours: 4, registeredCount: 1, revokedCount: 0 }, asOf: '2026-12-04', expiryRules: { transitionCutoff: '2026-11-30', transitionFixedDate: '2026-12-31', rollingMonths: 3, expiringWindowDays: 30 } },
    'ledger.list': { items: [], total: 0, page: 1, pageSize: 50, asOf: '2026-12-04' },
  }
  apiMock.hostAction.mockImplementation(async (action: string) => {
    if (action === 'usage.list') return usagePayload(overrides.usage ?? [usageRow()])
    if (action === 'usage.revoke') {
      if (overrides.revoke === undefined) {
        return {
          usageId: 'u1',
          restored: [{ creditId: 'c1', approvalNo: '202611020113', hours: 4, remainingAfter: 16.5, skipped: false, reason: null }],
          balanceAfter: 37.5,
          idempotentReplay: false,
        }
      }
      return await overrides.revoke()
    }
    if (action in base) return base[action]
    throw new Error(`unexpected action ${action}`)
  })
}

const usagePayload = (items: unknown[], overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  items, total: items.length, page: 1, pageSize: 50, ...overrides,
})

/** 打开台账页签 → 等使用记录行 → 点行内「撤销」。 */
async function openRevoke(): Promise<void> {
  render(<WorkbenchPage {...props} />)
  const tabs = screen.getAllByRole('tab').filter(tab => tab.closest('[role="tablist"]')?.getAttribute('aria-label') === en.panel)
  fireEvent.click(tabs[1]!)
  await screen.findByPlaceholderText(en['filter.search'])
  await screen.findByRole('button', { name: en['action.revoke'] })
  fireEvent.click(screen.getByRole('button', { name: en['action.revoke'] }))
  await screen.findByRole('dialog', { name: en['revoke.title'] })
}

/** 最近一次 usage.revoke 的参数。 */
function lastRevokeArgs(): Record<string, unknown> {
  const calls = apiMock.hostAction.mock.calls.filter(([action]) => action === 'usage.revoke')
  return (calls[calls.length - 1]?.[1] ?? {}) as Record<string, unknown>
}

describe('撤销弹窗（单元 6b，实施单 §5.1 / §2.2）', () => {
  it('打开呈目标记录说明；原因为空禁用「确认撤销」', async () => {
    mockChain()
    await openRevoke()
    // desc：{employee, date, hours} 取自目标使用记录行（周明 E004 / 12-10 / 4.0h）。
    expect(screen.getByText(t('revoke.desc', { employee: '周明 E004', date: '2026-12-10', hours: '4.0' }))).not.toBeNull()
    const confirm = screen.getByRole('button', { name: t('revoke.confirm') })
    expect(confirm.hasAttribute('disabled')).toBe(true)
    // 原因必填：填写后确认启用。
    fireEvent.change(screen.getAllByRole('textbox').find(input => input.closest('[role="dialog"]') !== null)!, { target: { value: '误登记，撤销' } })
    expect(confirm.hasAttribute('disabled')).toBe(false)
  })

  it('确认提交：键符合 §2.2 模板、reason 随载荷；成功后通知、刷新三类并关闭', async () => {
    mockChain()
    await openRevoke()
    fireEvent.change(screen.getAllByRole('textbox').find(input => input.closest('[role="dialog"]') !== null)!, { target: { value: '误登记，撤销' } })
    fireEvent.click(screen.getByRole('button', { name: t('revoke.confirm') }))
    await vi.waitFor(() => expect(apiMock.hostAction.mock.calls.filter(([action]) => action === 'usage.revoke').length).toBe(1))
    const args = lastRevokeArgs()
    // 键模板（§2.2）与载荷：usageId / reason 随请求，confirm 由 Host 补。
    expect(args.idempotencyKey).toMatch(/^hr:comptime:revoke:u1:[0-9a-f]{32}$/u)
    expect(args.usageId).toBe('u1')
    expect(args.reason).toBe('误登记，撤销')
    expect('confirm' in args).toBe(false)
    // 成功：通知（4.0h · 37.5h）+ 三类重拉 + 弹窗关闭。
    expect(await screen.findByText(t('notice.revoked', { hours: '4.0', balance: '37.5' }))).not.toBeNull()
    expect(screen.queryByRole('dialog', { name: en['revoke.title'] })).toBeNull()
    await vi.waitFor(() => {
      expect(apiMock.hostAction.mock.calls.filter(([action]) => action === 'summary.list').length).toBeGreaterThanOrEqual(2)
      expect(apiMock.hostAction.mock.calls.filter(([action]) => action === 'ledger.list').length).toBeGreaterThanOrEqual(2)
      expect(apiMock.hostAction.mock.calls.filter(([action]) => action === 'usage.list').length).toBeGreaterThanOrEqual(2)
    })
  })

  it('失败就地呈现稳定码文案；改原因后提交换新键、同原因重试复用', async () => {
    const { HostActionError } = await import('@yootun/dsh-client-ui-kit')
    let revokeCalls = 0
    mockChain({ revoke: () => {
      revokeCalls += 1
      if (revokeCalls <= 2) throw new HostActionError('CONCURRENT_MODIFICATION')
      return {
        usageId: 'u1',
        restored: [{ creditId: 'c1', approvalNo: '202611020113', hours: 4, remainingAfter: 16.5, skipped: false, reason: null }],
        balanceAfter: 37.5,
        idempotentReplay: false,
      }
    } })
    await openRevoke()
    const reasonInput = screen.getAllByRole('textbox').find(input => input.closest('[role="dialog"]') !== null)!
    const confirm = screen.getByRole('button', { name: t('revoke.confirm') })
    // 第一次提交（原因 A）：失败 → 错误就地呈现。
    fireEvent.change(reasonInput, { target: { value: '原因 A' } })
    fireEvent.click(confirm)
    await vi.waitFor(() => expect(apiMock.hostAction.mock.calls.filter(([action]) => action === 'usage.revoke').length).toBe(1))
    expect(await screen.findByText(en['error.CONCURRENT_MODIFICATION'])).not.toBeNull()
    // 改原因（原因 B）：载荷变化 → 换新键。
    fireEvent.change(reasonInput, { target: { value: '原因 B' } })
    fireEvent.click(confirm)
    await vi.waitFor(() => expect(apiMock.hostAction.mock.calls.filter(([action]) => action === 'usage.revoke').length).toBe(2))
    const keys = apiMock.hostAction.mock.calls
      .filter(([action]) => action === 'usage.revoke')
      .map(([, args]) => (args as Record<string, unknown>).idempotencyKey as string)
    expect(keys[1]).not.toBe(keys[0])
    expect(lastRevokeArgs().reason).toBe('原因 B')
    // 等第二次失败的错误行再现（此时 busy 已复位），再发起同载荷重试。
    expect(await screen.findByText(en['error.CONCURRENT_MODIFICATION'])).not.toBeNull()
    // 同原因（原因 B）第三次提交：复用同一个键（命中同一幂等收据），成功。
    fireEvent.click(confirm)
    await vi.waitFor(() => expect(apiMock.hostAction.mock.calls.filter(([action]) => action === 'usage.revoke').length).toBe(3))
    expect(await screen.findByText(t('notice.revoked', { hours: '4.0', balance: '37.5' }))).not.toBeNull()
    const finalKeys = apiMock.hostAction.mock.calls
      .filter(([action]) => action === 'usage.revoke')
      .map(([, args]) => (args as Record<string, unknown>).idempotencyKey as string)
    expect(finalKeys[2]).toBe(finalKeys[1])
    expect(screen.queryByRole('dialog', { name: en['revoke.title'] })).toBeNull()
  })

  it('失败就地呈现稳定码文案；已撤销行的状态标签为「已撤销」且无撤销按钮', async () => {
    const { HostActionError } = await import('@yootun/dsh-client-ui-kit')
    mockChain({ revoke: () => { throw new HostActionError('USAGE_ALREADY_REVOKED') } })
    await openRevoke()
    fireEvent.change(screen.getAllByRole('textbox').find(input => input.closest('[role="dialog"]') !== null)!, { target: { value: '重复撤销测试' } })
    fireEvent.click(screen.getByRole('button', { name: t('revoke.confirm') }))
    expect(await screen.findByText(en['error.USAGE_ALREADY_REVOKED'])).not.toBeNull()
    // 弹窗保留可改原因重试。
    expect(screen.getByRole('dialog', { name: en['revoke.title'] })).not.toBeNull()
    expect(screen.queryByText(t('notice.revoked', { hours: '4.0', balance: '37.5' }))).toBeNull()
    // 取消关闭弹窗再验证已撤销行形态。
    fireEvent.click(screen.getByRole('button', { name: en['action.cancel'] }))
    await vi.waitFor(() => expect(screen.queryByRole('dialog', { name: en['revoke.title'] })).toBeNull())

    // 已撤销行：状态标签 outline「Revoked」、行内无撤销按钮。
    apiMock.hostAction.mockImplementation(async (action: string) => {
      if (action === 'usage.list') return usagePayload([usageRow({ status: 'revoked', revokedAt: '2026-12-04T03:00:00Z' })])
      if (action === 'summary.list') return { items: [], kpi: { availableHours: 37.5, expiring30dHours: 37.5, expiredUnusedHours: 0, monthNewHours: 0, monthNewCredits: 0, registeredHours: 0, registeredCount: 0, revokedCount: 1 }, asOf: '2026-12-04', expiryRules: { transitionCutoff: '2026-11-30', transitionFixedDate: '2026-12-31', rollingMonths: 3, expiringWindowDays: 30 } }
      if (action === 'ledger.list') return { items: [], total: 0, page: 1, pageSize: 50, asOf: '2026-12-04' }
      throw new Error(`unexpected action ${action}`)
    })
    fireEvent.change(screen.getByPlaceholderText(en['filter.search']), { target: { value: '周' } })
    expect(await screen.findByText(en['tag.usageRevoked'])).not.toBeNull()
    expect(screen.queryByRole('button', { name: en['action.revoke'] })).toBeNull()
  })
})
