/**
 * 机器人绑定页测试：归属 / 配额列、调整弹窗增减与幂等提交、搜索、空态与失败重试。
 * 运行：`pnpm --filter @yootun/dsh-sysmgmt-workbench test`（vitest 段）。
 */
// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { botBindingRows, apiMock, testTranslate } from './support.ts'
import { useEffect, useReducer, type ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { KitLocaleProvider, createKitTranslate } from '@yootun/dsh-client-ui-kit'
import { en as kitEn } from '@yootun/dsh-client-ui-kit'
import { BotBindingsPage } from '../../src/client/BotBindingsPage.tsx'
import { initialWorkbenchUi, workbenchReducer, type WorkbenchUiAction } from '../../src/client/workbench-ui.ts'

const { hostAction } = apiMock
vi.mock('../../src/client/api.ts', () => ({
  hostAction: async (action: string, args?: Record<string, unknown>) => ({
    status: 'ready',
    data: await apiMock.hostAction(action, args),
  }),
}))

afterEach(cleanup)

const t = testTranslate

/** 表格与卡片同时渲染；容器断点由 CSS 控制，测试按语义容器分别检查两种投影。 */
function tableScope() {
  return screen.getByRole('table')
}

function cardScope() {
  return screen.getByRole('list', { name: 'Bot bindings' })
}

/** 用真实 reducer 装载传入的机器人绑定状态序列。 */
function BotBindingsHarness(props: { actions: WorkbenchUiAction[]; onRefresh?: () => void; onQuotaSaved?: () => void }): ReactNode {
  const [ui, dispatch] = useReducer(workbenchReducer, undefined, initialWorkbenchUi)
  useEffect(() => {
    for (const action of props.actions) dispatch(action)
  }, [props.actions])
  return (
    <KitLocaleProvider value={createKitTranslate(kitEn)}>
      <BotBindingsPage
        t={t}
        ui={ui}
        dispatch={dispatch}
        onRefresh={props.onRefresh ?? (() => undefined)}
        onQuotaSaved={props.onQuotaSaved ?? (() => undefined)}
      />
    </KitLocaleProvider>
  )
}

function renderLoaded(actions: WorkbenchUiAction[] = [{ type: 'bots.loaded', rows: [...botBindingRows] }]) {
  return render(<BotBindingsHarness actions={actions} />)
}

describe('BotBindingsPage', () => {
  it('refreshes only the binding list from the in-filter refresh button', async () => {
    const onRefresh = vi.fn()
    render(<BotBindingsHarness actions={[{ type: 'bots.loaded', rows: [...botBindingRows] }]} onRefresh={onRefresh} />)
    await screen.findByText('3 bindings')
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    expect(onRefresh).toHaveBeenCalledTimes(1)
  })

  it('renders the expanded columns, owner, quota states, and binding title', async () => {
    renderLoaded()
    expect(await screen.findByRole('columnheader', { name: 'Platform' })).not.toBeNull()
    const headers = within(tableScope()).getAllByRole('columnheader')
    expect(headers.map(header => header.textContent)).toEqual([
      'Platform', 'Bot', 'App ID', 'Owner', 'Video quotaTotalUsedRemaining', 'Endpoint', 'Bound at', 'Last reported', 'Status', 'Adjust quota',
    ])
    expect(headers[4]!.textContent).toContain('TotalUsedRemaining')
    expect(within(tableScope()).getByText('Lark')).not.toBeNull()
    expect(within(tableScope()).getByText('WeCom')).not.toBeNull()
    expect(within(tableScope()).getByText('Weixin')).not.toBeNull()
    const larkRow = within(tableScope()).getByText('Lark Support Bot').closest('tr')
    expect(larkRow?.getAttribute('title')).toBe('binding-lark-1 · app-lark-001')
    expect(within(larkRow as HTMLElement).getByText('E001')).not.toBeNull()
    expect(within(larkRow as HTMLElement).queryByText('Zhao Fang')).toBeNull()
    const weixinRow = within(tableScope()).getByText('Weixin Assistant').closest('tr')
    expect(within(weixinRow as HTMLElement).getByText('Unassigned')).not.toBeNull()
    expect(within(tableScope()).queryByText('Exhausted')).toBeNull()
    expect(within(tableScope()).getByTitle('00000000-0000-4000-8000-000000000001')).not.toBeNull()
    expect(within(tableScope()).getByTitle('https://example.test/weixin/callback')).not.toBeNull()
    expect(within(cardScope()).getByTitle('00000000-0000-4000-8000-000000000001')).not.toBeNull()
    expect(within(tableScope()).getAllByText('Enabled')).toHaveLength(2)
    expect(within(tableScope()).getByText('Disabled')).not.toBeNull()
    expect(screen.getByText('3 bindings')).not.toBeNull()
  })

  it('renders each binding as a card with labeled fields and the row action', async () => {
    renderLoaded()
    const cards = await within(cardScope()).findAllByRole('listitem', { hidden: true })
    expect(cards).toHaveLength(3)
    expect(cards[0]!.textContent).toContain('Lark')
    expect(cards[0]!.textContent).toContain('Lark Support Bot')
    expect(cards[0]!.textContent).toContain('Install ID')
    expect(cards[0]!.textContent).toContain('00000000-0000-4000-8000-000000000001')
    expect(cards[0]!.textContent).toContain('App ID')
    expect(cards[0]!.textContent).toContain('app-lark-001')
    expect(cards[0]!.textContent).toContain('Owner')
    expect(cards[0]!.textContent).toContain('E001')
    expect(within(cards[0]!).getByText('—')).not.toBeNull()
    expect(cards[1]!.textContent).toContain('Total 0')
    expect(cards[1]!.textContent).toContain('Used 0')
    expect(cards[1]!.textContent).toContain('Remaining 0')
    expect(within(cards[1]!).queryByText('Exhausted')).toBeNull()
    expect(cards[0]!.textContent).toContain('Bound at')
    expect((within(cards[0]!).getByRole('button', { name: 'Adjust quota', hidden: true }) as HTMLButtonElement).disabled).toBe(true)
    expect((within(cards[1]!).getByRole('button', { name: 'Adjust quota', hidden: true }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('opens the quota dialog with the same fixed row from a card action', async () => {
    renderLoaded([{ type: 'bots.loaded', rows: [botBindingRows[1]!] }])
    const card = await within(cardScope()).findByRole('listitem', { hidden: true })
    fireEvent.click(within(card).getByRole('button', { name: 'Adjust quota', hidden: true }))
    expect(screen.getByRole('dialog', { name: 'Adjust video quota' }).textContent).toContain('app-weixin-001')
  })

  it('marks an assigned WeChat bot whose balance is zero as exhausted', async () => {
    renderLoaded([{
      type: 'bots.loaded',
      rows: [...botBindingRows, { ...botBindingRows[1]!, botLabel: 'Weixin Exhausted', videoQuotaTotal: 50, videoQuotaUsed: 50, videoQuotaBalance: 0 }],
    }])
    await within(tableScope()).findByText('Weixin Assistant')
    expect(within(tableScope()).getByText('Exhausted')).not.toBeNull()
    expect(within(cardScope()).getAllByText('Exhausted')).toHaveLength(1)
    expect(screen.getByText('4 bindings')).not.toBeNull()
  })

  it('keeps an unknown platform code as mono text without a tag', async () => {
    renderLoaded([{ type: 'bots.loaded', rows: [{ ...botBindingRows[0]!, platform: 'matrix' }] }])
    expect(await within(tableScope()).findByText('matrix')).not.toBeNull()
    expect(within(tableScope()).queryByText('Lark')).toBeNull()
  })

  it('filters case-insensitively by an app id fragment and updates the count', async () => {
    renderLoaded()
    await within(tableScope()).findByText('Weixin Assistant')
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search' }), { target: { value: 'APP-WEIXIN' } })
    expect(within(tableScope()).getByText('Weixin Assistant')).not.toBeNull()
    expect(within(tableScope()).queryByText('Lark Support Bot')).toBeNull()
    expect(screen.getByText('1 bindings')).not.toBeNull()
  })

  it('shows the empty state only after a successful empty load', async () => {
    renderLoaded([{ type: 'bots.loaded', rows: [] }])
    expect(await screen.findByText('No bot bindings yet')).not.toBeNull()
  })

  it('shows a retry action while the bindings load has failed', async () => {
    render(<BotBindingsHarness actions={[{ type: 'bots.failed', failure: { code: 'TIMEOUT', detail: undefined } }]} />)
    expect(await screen.findByRole('button', { name: 'Retry' })).not.toBeNull()
  })

  it('enables quota adjustment only for WeChat and opens with the fixed row', async () => {
    renderLoaded()
    const weixinRow = (await within(tableScope()).findByText('Weixin Assistant')).closest('tr') as HTMLElement
    const adjust = within(weixinRow).getByRole('button', { name: 'Adjust quota' })
    expect((adjust as HTMLButtonElement).disabled).toBe(false)
    const larkRow = within(tableScope()).getByText('Lark Support Bot').closest('tr') as HTMLElement
    expect((within(larkRow).getByRole('button', { name: 'Adjust quota' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(adjust)
    const dialog = screen.getByRole('dialog', { name: 'Adjust video quota' })
    expect(dialog.textContent).toContain('app-weixin-001')
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'Increase', selected: true }))
  })

  it('prevents decreasing below the used count and keeps the modal draft', async () => {
    renderLoaded([{ type: 'bots.loaded', rows: [{ ...botBindingRows[1]!, videoQuotaTotal: 10, videoQuotaUsed: 4, videoQuotaBalance: 6 }] }])
    fireEvent.click(within(tableScope()).getByRole('button', { name: 'Adjust quota' }))
    fireEvent.click(screen.getByRole('tab', { name: 'Decrease' }))
    const amount = screen.getByLabelText('Amount (requests)')
    fireEvent.change(amount, { target: { value: '50' } })
    expect(screen.getByText('The new total cannot be lower than the used count (4).')).not.toBeNull()
    expect((screen.getByRole('button', { name: 'Confirm adjustment' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(amount, { target: { value: '3' } })
    expect(screen.queryByText('The new total cannot be lower than the used count (4).')).toBeNull()
    expect((screen.getByRole('button', { name: 'Confirm adjustment' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('labels both quota summaries and explains the preview per adjustment mode', async () => {
    renderLoaded([{ type: 'bots.loaded', rows: [{ ...botBindingRows[1]!, videoQuotaTotal: 2, videoQuotaUsed: 0, videoQuotaBalance: 2 }] }])
    fireEvent.click(within(tableScope()).getByRole('button', { name: 'Adjust quota' }))
    expect(screen.getByRole('heading', { name: 'Current quota' })).not.toBeNull()
    expect(screen.getByRole('heading', { name: 'After adjustment' })).not.toBeNull()
    expect(screen.getByText('Total after adjustment = 2 + 1 = 3.')).not.toBeNull()

    const amount = screen.getByLabelText('Amount (requests)')
    fireEvent.change(amount, { target: { value: '' } })
    expect(screen.getByText('Enter a whole number from 1 to 1,000,000.')).not.toBeNull()

    fireEvent.change(amount, { target: { value: '1' } })
    fireEvent.click(screen.getByRole('tab', { name: 'Decrease' }))
    expect(screen.getByText('The reduced total cannot be lower than the used count (0).')).not.toBeNull()
  })

  it('submits a revoke with the target idempotency key and refreshes both lists', async () => {
    const onQuotaSaved = vi.fn()
    hostAction.mockResolvedValueOnce({
      bindingId: 'binding-weixin-2',
      videoQuota: { total: 7, used: 4, balance: 3 },
      idempotentReplay: false,
    })
    render(
      <BotBindingsHarness
        actions={[{ type: 'bots.loaded', rows: [{ ...botBindingRows[1]!, videoQuotaTotal: 10, videoQuotaUsed: 4, videoQuotaBalance: 6 }] }]}
        onQuotaSaved={onQuotaSaved}
      />,
    )
    fireEvent.click(within(tableScope()).getByRole('button', { name: 'Adjust quota' }))
    fireEvent.click(screen.getByRole('tab', { name: 'Decrease' }))
    fireEvent.change(screen.getByLabelText('Amount (requests)'), { target: { value: '3' } })
    fireEvent.click(screen.getByRole('button', { name: 'Confirm adjustment' }))
    await vi.waitFor(() => expect(onQuotaSaved).toHaveBeenCalledTimes(1))
    expect(hostAction).toHaveBeenCalledWith('binding.quota.revoke', {
      installId: '00000000-0000-4000-8000-000000000002',
      platform: 'weixin',
      appId: 'app-weixin-001',
      amount: 3,
      idempotencyKey: expect.stringMatching(/^im:bot:quota-revoke:00000000-0000-4000-8000-000000000002:weixin:app-weixin-001:[0-9a-f]{32}$/u),
    })
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})
