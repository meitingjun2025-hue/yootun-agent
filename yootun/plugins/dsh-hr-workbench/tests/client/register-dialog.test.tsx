/**
 * 登记弹窗测试（hr-comptime-ledger 实施单 §5.1；jsdom，整页底盘同
 * workbench-page.test.tsx，hostAction 以 vi.mock 替换）：三态（precision /
 * insufficient / ready）；`dryRun=true` 请求不带 `idempotencyKey`；正式提交
 * 的键符合 §2.2 模板（hr:comptime:usage:{employeeId}:{32 位小写 hex}）；失败
 * 重试复用同一个键、载荷变化换新键；业务拒绝改回合法载荷后错误不残留；
 * 拒绝文案的可用时长锚定「可用余额」标签；成功后通知与三类数据刷新并关闭
 * 弹窗。载荷按实施单 §2.4 usage_register 出参形态构造。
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

/** 员工目录（周明 · E004 · 市场部，可用 37.5h）。 */
const employeesPayload = (): Record<string, unknown> => ({
  items: [
    { employeeId: 'e4', account: 'E004', displayName: '周明', realName: null, department: '市场部', availableHours: 37.5 },
    { employeeId: 'e2', account: 'E002', displayName: '李强', realName: null, department: '客户服务部', availableHours: 19 },
  ],
})

/** dryRun / 提交的登记结果（§2.4 usage_register 出参，含第十批的加班日）。 */
const registerPayload = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  usageId: 'u-new',
  dryRun: true,
  allocations: [
    { creditId: 'c1', approvalNo: '202611020113', overtimeDate: '2026-10-31', expiryDate: '2026-12-31', hours: 4, remainingAfter: 12.5 },
  ],
  balanceAfter: 33.5,
  idempotentReplay: false,
  ...overrides,
})

/** 台账三类空载荷（弹窗打开前的页面底盘）。 */
function chainBase(): Record<string, unknown> {
  return {
    'summary.list': { items: [], kpi: { availableHours: 37.5, expiring30dHours: 37.5, expiredUnusedHours: 0, monthNewHours: 0, monthNewCredits: 0, registeredHours: 0, registeredCount: 0, revokedCount: 0 }, asOf: '2026-12-04', expiryRules: { transitionCutoff: '2026-11-30', transitionFixedDate: '2026-12-31', rollingMonths: 3, expiringWindowDays: 30 } },
    'ledger.list': { items: [], total: 0, page: 1, pageSize: 50, asOf: '2026-12-04' },
    'usage.list': { items: [], total: 0, page: 1, pageSize: 50 },
  }
}

/** mock 基础链；dryRun / register / employees 逐用例覆盖。 */
function mockChain(overrides: { dryRun?: (args: Record<string, unknown>) => Promise<Record<string, unknown>> | Record<string, unknown>; register?: (args: Record<string, unknown>) => Promise<Record<string, unknown>> | Record<string, unknown>; employees?: Record<string, unknown> } = {}): void {
  const base = chainBase()
  apiMock.hostAction.mockImplementation(async (action: string, args: Record<string, unknown> = {}) => {
    if (action === 'employee.list') return overrides.employees ?? employeesPayload()
    if (action === 'usage.register') {
      if (args.dryRun === true) {
        if (overrides.dryRun === undefined) return registerPayload()
        return await overrides.dryRun(args)
      }
      if (overrides.register === undefined) return registerPayload({ dryRun: false })
      return await overrides.register(args)
    }
    if (action in base) return base[action]
    throw new Error(`unexpected action ${action}`)
  })
}

/** 打开台账页签 → header「登记使用」→ 等员工目录就绪 → 选员工 + 填日期。 */
async function openRegister(employeeLabel = '周明 · E004 · 市场部 · 37.5h available'): Promise<HTMLElement> {
  render(<WorkbenchPage {...props} />)
  const tabs = screen.getAllByRole('tab').filter(tab => tab.closest('[role="tablist"]')?.getAttribute('aria-label') === en.panel)
  fireEvent.click(tabs[1]!)
  await screen.findByPlaceholderText(en['filter.search'])
  fireEvent.click(screen.getByRole('button', { name: t('action.register') }))
  const dialog = await screen.findByRole('dialog', { name: en['register.title'] })
  // 员工下拉：触发按钮（aria-label = register.employee）→ 选周明。
  fireEvent.click(screen.getByRole('button', { name: en['register.employee'] }))
  fireEvent.click(await screen.findByRole('menuitem', { name: employeeLabel }))
  // 使用日期（type=date input）。
  const dateInput = dialog.querySelector('input[type="date"]')
  if (dateInput === null) throw new Error('date input 未渲染')
  fireEvent.change(dateInput, { target: { value: '2026-12-10' } })
  return dialog
}

/** 时长输入（表单内唯一的 number input）。 */
function hoursInput(dialog: HTMLElement): HTMLInputElement {
  const input = dialog.querySelector('input[type="number"]')
  if (input === null) throw new Error('number input 未渲染')
  return input as HTMLInputElement
}

/** 最近一次 usage.register 的参数。 */
function lastRegisterArgs(): Record<string, unknown> {
  const calls = apiMock.hostAction.mock.calls.filter(([action]) => action === 'usage.register')
  return (calls[calls.length - 1]?.[1] ?? {}) as Record<string, unknown>
}

/** 全部正式提交（dryRun=false）的幂等键列表。 */
function submitKeys(): string[] {
  return apiMock.hostAction.mock.calls
    .filter(([action]) => action === 'usage.register')
    .map(([, args]) => (args as Record<string, unknown>).idempotencyKey)
    .filter((key): key is string => typeof key === 'string')
}

const REGISTER_KEY_PATTERN = /^hr:comptime:usage:e4:[0-9a-f]{32}$/u

describe('登记弹窗（单元 6b，实施单 §5.1 / §2.2）', () => {
  it('precision 态：时长非 0.5 整数倍显示前端文案、确认禁用、不发 dryRun', async () => {
    mockChain()
    const dialog = await openRegister()
    fireEvent.change(hoursInput(dialog), { target: { value: '4.3' } })
    expect(await screen.findByText(en['register.error.precision'])).not.toBeNull()
    const confirm = screen.getByRole('button', { name: t('action.confirmRegister') })
    expect(confirm.hasAttribute('disabled')).toBe(true)
    // 前端精度拒绝不发起 dryRun（服务端精度校验同口径，无须往返）。
    expect(apiMock.hostAction.mock.calls.filter(([action]) => action === 'usage.register').length).toBe(0)
    // 改为合法值后 precision 文案消失、dryRun 发起。
    fireEvent.change(hoursInput(dialog), { target: { value: '4' } })
    await vi.waitFor(() => expect(apiMock.hostAction.mock.calls.filter(([action]) => action === 'usage.register').length).toBe(1))
    expect(screen.queryByText(en['register.error.precision'])).toBeNull()
  })

  it('insufficient 态：dryRun 请求不带 idempotencyKey；服务端拒绝文案含可用时长、确认禁用', async () => {
    const { HostActionError } = await import('@yootun/dsh-client-ui-kit')
    mockChain({ dryRun: () => { throw new HostActionError('INSUFFICIENT_BALANCE', '可用余额 37.5 小时，不足本次申请的 40 小时。') } })
    const dialog = await openRegister()
    fireEvent.change(hoursInput(dialog), { target: { value: '40' } })
    const dryRunArgs = await vi.waitFor(() => {
      const calls = apiMock.hostAction.mock.calls.filter(([action]) => action === 'usage.register')
      expect(calls.length).toBe(1)
      return (calls[0]?.[1] ?? {}) as Record<string, unknown>
    })
    // dryRun 载荷：dryRun=true，不带 idempotencyKey 与 confirm（§2.2 / §2.3）。
    expect(dryRunArgs.dryRun).toBe(true)
    expect('idempotencyKey' in dryRunArgs).toBe(false)
    expect('confirm' in dryRunArgs).toBe(false)
    // 拒绝文案：可用时长锚定服务端说明的「可用余额」标签。
    expect(await screen.findByText(t('register.error.insufficient', { available: '37.5' }))).not.toBeNull()
    expect(screen.getByRole('button', { name: t('action.confirmRegister') }).hasAttribute('disabled')).toBe(true)
    void dialog
  })

  it('insufficient 文案措辞顺序颠倒（请求时长在前）仍锚定「可用余额」取数', async () => {
    const { HostActionError } = await import('@yootun/dsh-client-ui-kit')
    mockChain({ dryRun: () => { throw new HostActionError('INSUFFICIENT_BALANCE', '不足本次申请的 40 小时，可用余额 37.5 小时。') } })
    const dialog = await openRegister()
    fireEvent.change(hoursInput(dialog), { target: { value: '40' } })
    // 取到 37.5 而非文中首个数字 40；取错会渲染 available: '40' 或回退通用文案。
    expect(await screen.findByText(t('register.error.insufficient', { available: '37.5' }))).not.toBeNull()
    expect(screen.queryByText(t('register.error.insufficient', { available: '40' }))).toBeNull()
    void dialog
  })

  it('insufficient → 改为合法时长：错误行消失、计划呈现、确认恢复并可提交', async () => {
    const { HostActionError } = await import('@yootun/dsh-client-ui-kit')
    mockChain({
      dryRun: args => {
        if (Number(args.hours) >= 40) throw new HostActionError('INSUFFICIENT_BALANCE', '可用余额 37.5 小时，不足本次申请的 40 小时。')
        return registerPayload()
      },
      register: () => registerPayload({ dryRun: false, usageId: 'u8' }),
    })
    const dialog = await openRegister()
    fireEvent.change(hoursInput(dialog), { target: { value: '40' } })
    expect(await screen.findByText(t('register.error.insufficient', { available: '37.5' }))).not.toBeNull()
    expect(screen.getByRole('button', { name: t('action.confirmRegister') }).hasAttribute('disabled')).toBe(true)
    // 载荷改回 4：新载荷新判定——错误行消失、计划呈现、确认恢复可用。
    fireEvent.change(hoursInput(dialog), { target: { value: '4' } })
    expect(await screen.findByText(t('register.plan.deduct', { hours: '4.0', remaining: '12.5' }))).not.toBeNull()
    expect(screen.queryByText(t('register.error.insufficient', { available: '37.5' }))).toBeNull()
    expect(screen.queryByText(en['error.INSUFFICIENT_BALANCE'])).toBeNull()
    const confirm = screen.getByRole('button', { name: t('action.confirmRegister') })
    expect(confirm.hasAttribute('disabled')).toBe(false)
    // 恢复后可真正提交成功。
    fireEvent.click(confirm)
    expect(await screen.findByText(t('notice.registered', { hours: '4.0', balance: '33.5' }))).not.toBeNull()
    void dialog
  })

  it('insufficient → 精度非法 → 合法：错误行逐态替换、合法后不残留', async () => {
    const { HostActionError } = await import('@yootun/dsh-client-ui-kit')
    mockChain({
      dryRun: args => {
        if (Number(args.hours) >= 40) throw new HostActionError('INSUFFICIENT_BALANCE', '可用余额 37.5 小时，不足本次申请的 40 小时。')
        return registerPayload()
      },
    })
    const dialog = await openRegister()
    fireEvent.change(hoursInput(dialog), { target: { value: '40' } })
    expect(await screen.findByText(t('register.error.insufficient', { available: '37.5' }))).not.toBeNull()
    // 改成 7.3：insufficient 文案让位 precision 前端文案（旧错误不残留）。
    fireEvent.change(hoursInput(dialog), { target: { value: '7.3' } })
    expect(await screen.findByText(en['register.error.precision'])).not.toBeNull()
    expect(screen.queryByText(t('register.error.insufficient', { available: '37.5' }))).toBeNull()
    // 改回 4：precision 消失、计划呈现、确认恢复可用，两类错误都不残留。
    fireEvent.change(hoursInput(dialog), { target: { value: '4' } })
    expect(await screen.findByText(t('register.plan.deduct', { hours: '4.0', remaining: '12.5' }))).not.toBeNull()
    expect(screen.queryByText(en['register.error.precision'])).toBeNull()
    expect(screen.queryByText(t('register.error.insufficient', { available: '37.5' }))).toBeNull()
    expect(screen.getByRole('button', { name: t('action.confirmRegister') }).hasAttribute('disabled')).toBe(false)
    void dialog
  })

  it('ready 态：扣减计划逐笔呈现（扣减行 + 未触及行）+ 脚注；确认键符合模板，成功后通知、刷新并关闭', async () => {
    mockChain({
      dryRun: () => registerPayload(),
      register: () => registerPayload({ dryRun: false, usageId: 'u9', idempotentReplay: false }),
    })
    const dialog = await openRegister()
    fireEvent.change(hoursInput(dialog), { target: { value: '4' } })
    // 计划呈现：扣减行（审批编号 + 加班日 + 失效日；−4.0h → 12.5h）+ 未触及行。
    expect(await screen.findByText(t('register.plan.deduct', { hours: '4.0', remaining: '12.5' }))).not.toBeNull()
    expect(screen.getByText(`10-31 · ${t('register.plan.expiry', { date: '12-31' })}`)).not.toBeNull()
    expect(screen.getByText(t('register.footer', { balance: '33.5' }))).not.toBeNull()
    const confirm = screen.getByRole('button', { name: t('action.confirmRegister') })
    expect(confirm.hasAttribute('disabled')).toBe(false)
    fireEvent.click(confirm)
    const submitted = await vi.waitFor(() => {
      const keys = submitKeys()
      expect(keys.length).toBe(1)
      return keys[0]!
    })
    // 正式提交键符合 §2.2 模板；载荷不带 confirm（由 Host 补齐）。
    expect(submitted).toMatch(REGISTER_KEY_PATTERN)
    expect(lastRegisterArgs().employeeId).toBe('e4')
    expect(lastRegisterArgs().hours).toBe(4)
    expect('confirm' in lastRegisterArgs()).toBe(false)
    // 成功：一次性通知 + 三类数据重拉 + 弹窗关闭。
    expect(await screen.findByText(t('notice.registered', { hours: '4.0', balance: '33.5' }))).not.toBeNull()
    expect(screen.queryByRole('dialog', { name: en['register.title'] })).toBeNull()
    await vi.waitFor(() => {
      const usageCalls = apiMock.hostAction.mock.calls.filter(([action]) => action === 'usage.list').length
      const summaryCalls = apiMock.hostAction.mock.calls.filter(([action]) => action === 'summary.list').length
      expect(usageCalls).toBeGreaterThanOrEqual(2)
      expect(summaryCalls).toBeGreaterThanOrEqual(2)
    })
    void dialog
  })

  it('失败重试复用同一个键；载荷变化后换新键', async () => {
    const { HostActionError } = await import('@yootun/dsh-client-ui-kit')
    let registerCalls = 0
    mockChain({
      dryRun: args => registerPayload({
        allocations: [{ creditId: 'c1', approvalNo: '202611020113', overtimeDate: '2026-10-31', expiryDate: '2026-12-31', hours: Number(args.hours), remainingAfter: 16.5 - Number(args.hours) }],
        balanceAfter: 37.5 - Number(args.hours),
      }),
      register: args => {
        registerCalls += 1
        if (registerCalls <= 2) throw new HostActionError('TIMEOUT')
        return registerPayload({
          dryRun: false,
          allocations: [{ creditId: 'c1', approvalNo: '202611020113', overtimeDate: '2026-10-31', expiryDate: '2026-12-31', hours: Number(args.hours), remainingAfter: 16.5 - Number(args.hours) }],
          balanceAfter: 37.5 - Number(args.hours),
        })
      },
    })
    const dialog = await openRegister()
    fireEvent.change(hoursInput(dialog), { target: { value: '4' } })
    await screen.findByText(t('register.plan.deduct', { hours: '4.0', remaining: '12.5' }))
    const confirm = screen.getByRole('button', { name: t('action.confirmRegister') })
    // 第一次提交（载荷 4h）：失败（TIMEOUT）→ 错误就地呈现，同一载荷可重试。
    fireEvent.click(confirm)
    await vi.waitFor(() => expect(submitKeys().length).toBe(1))
    expect(await screen.findByText(en['error.TIMEOUT'])).not.toBeNull()
    expect(confirm.hasAttribute('disabled')).toBe(false)
    // 载荷变化（时长 4 → 6）：计划失效并按新载荷重取 → 下次提交换新键。
    fireEvent.change(hoursInput(dialog), { target: { value: '6' } })
    await screen.findByText(t('register.plan.deduct', { hours: '6.0', remaining: '10.5' }))
    // 第二次提交（载荷 6h）：换新键，同样失败（TIMEOUT）。
    fireEvent.click(confirm)
    await vi.waitFor(() => expect(submitKeys().length).toBe(2))
    expect(submitKeys()[1]).not.toBe(submitKeys()[0])
    expect(await screen.findByText(en['error.TIMEOUT'])).not.toBeNull()
    // 第三次提交（同一载荷 6h）：复用同一个键（命中同一幂等收据），成功。
    fireEvent.click(confirm)
    await vi.waitFor(() => expect(submitKeys().length).toBe(3))
    expect(submitKeys()[2]).toBe(submitKeys()[1])
    // 成功通知（成功路径；提交开始即清旧错误，不能以错误消失为完成标志）。
    expect(await screen.findByText(t('notice.registered', { hours: '6.0', balance: '31.5' }))).not.toBeNull()
    expect(submitKeys().every(key => key.match(REGISTER_KEY_PATTERN) !== null)).toBe(true)
    void dialog
  })
})
