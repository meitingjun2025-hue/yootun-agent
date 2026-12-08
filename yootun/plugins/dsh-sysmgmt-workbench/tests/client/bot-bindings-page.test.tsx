/**
 * 机器人绑定页测试：只读八列、平台标签、空值占位、搜索、空态与失败重试。
 * 运行：`pnpm --filter @yootun/dsh-sysmgmt-workbench test`（vitest 段）。
 */
// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { botBindingRows, testTranslate } from './support.ts'
import { useEffect, useReducer, type ReactNode } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { KitLocaleProvider, createKitTranslate } from '@yootun/dsh-client-ui-kit'
import { en as kitEn } from '@yootun/dsh-client-ui-kit'
import { BotBindingsPage } from '../../src/client/BotBindingsPage.tsx'
import { initialWorkbenchUi, workbenchReducer, type WorkbenchUiAction } from '../../src/client/workbench-ui.ts'

afterEach(cleanup)

const t = testTranslate

/** 用真实 reducer 装载传入的机器人绑定状态序列。 */
function BotBindingsHarness(props: { actions: WorkbenchUiAction[] }): ReactNode {
  const [ui, dispatch] = useReducer(workbenchReducer, undefined, initialWorkbenchUi)
  useEffect(() => {
    for (const action of props.actions) dispatch(action)
  }, [props.actions])
  return (
    <KitLocaleProvider value={createKitTranslate(kitEn)}>
      <BotBindingsPage t={t} ui={ui} dispatch={dispatch} onReload={() => undefined} />
    </KitLocaleProvider>
  )
}

function renderLoaded(actions: WorkbenchUiAction[] = [{ type: 'bots.loaded', rows: [...botBindingRows] }]) {
  return render(<BotBindingsHarness actions={actions} />)
}

describe('BotBindingsPage', () => {
  it('renders the frozen eight columns and projected row values', async () => {
    renderLoaded()
    expect(await screen.findByRole('columnheader', { name: 'Platform' })).not.toBeNull()
    expect(screen.getAllByRole('columnheader').map(header => header.textContent)).toEqual([
      'Platform', 'Bot', 'App ID', 'Install id', 'Endpoint', 'Bound at', 'Last reported', 'Status',
    ])
    expect(screen.getByText('Lark')).not.toBeNull()
    expect(screen.getByText('WeCom')).not.toBeNull()
    expect(screen.getByText('Weixin')).not.toBeNull()
    expect(screen.getByText('Lark Support Bot')).not.toBeNull()
    expect(screen.getByTitle('00000000-0000-4000-8000-000000000001')).not.toBeNull()
    expect(screen.getByTitle('https://example.test/weixin/callback')).not.toBeNull()
    const larkRow = screen.getByText('Lark Support Bot').closest('tr')
    expect(larkRow).not.toBeNull()
    expect(within(larkRow as HTMLElement).getAllByText('—').length).toBeGreaterThan(0)
    expect(screen.getAllByText('Enabled')).toHaveLength(2)
    expect(screen.getByText('Disabled')).not.toBeNull()
    expect(screen.getByText('3 bindings')).not.toBeNull()
  })

  it('keeps an unknown platform code as mono text without a tag', async () => {
    renderLoaded([{ type: 'bots.loaded', rows: [{ ...botBindingRows[0]!, platform: 'matrix' }] }])
    expect(await screen.findByText('matrix')).not.toBeNull()
    expect(screen.queryByText('Lark')).toBeNull()
  })

  it('filters case-insensitively by an app id fragment and updates the count', async () => {
    renderLoaded()
    await screen.findByText('Weixin Assistant')
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search' }), { target: { value: 'APP-WEIXIN' } })
    expect(screen.getByText('Weixin Assistant')).not.toBeNull()
    expect(screen.queryByText('Lark Support Bot')).toBeNull()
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
})
