/**
 * 媒体任务页测试：六卡口径、状态优先表格、筛选提交/清除、四态与服务端分页。
 * 运行：`pnpm --filter @yootun/dsh-sysmgmt-workbench test`（vitest 段）。
 */
// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { KitLocaleProvider, createKitTranslate } from '@yootun/dsh-client-ui-kit'
import { en as kitEn } from '@yootun/dsh-client-ui-kit'
import { MediaTasksPage } from '../../src/client/MediaTasksPage.tsx'
import { readMediaSummary, readMediaTasks } from '../../src/client/schema.ts'
import { initialWorkbenchUi, type WorkbenchUiAction, type WorkbenchUiState } from '../../src/client/workbench-ui.ts'
import { mediaSummary, mediaSummaryWire, mediaTaskRows, mediaTaskRowsWire } from './support.ts'
import { testTranslate } from './support.ts'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

function uiState(overrides: Partial<WorkbenchUiState> = {}): WorkbenchUiState {
  return { ...initialWorkbenchUi(), ...overrides }
}

function kpiCard(label: string): HTMLElement {
  const item = screen.getAllByText(label)[0]
  const card = item?.closest('section')
  if (card === undefined || card === null) throw new Error(`missing KPI card: ${label}`)
  return card
}

function renderPage(ui: WorkbenchUiState, dispatch: (action: WorkbenchUiAction) => void = vi.fn(), onReload: () => void = vi.fn()): void {
  render(
    <KitLocaleProvider value={createKitTranslate(kitEn)}>
      <MediaTasksPage t={testTranslate} ui={ui} dispatch={dispatch} onReload={onReload} />
    </KitLocaleProvider>,
  )
}

describe('MediaTasksPage', () => {
  beforeEach(() => { vi.clearAllMocks() })

  it('renders six KPI cards using grouped summary counts', () => {
    const ui = uiState({
      media: mediaTaskRows, mediaState: 'ready', mediaTotal: mediaSummary.total,
      mediaSummary, mediaSummaryState: 'ready',
    })
    renderPage(ui)

    const labels = [
      'Total tasks', 'Requesting', 'Completed', 'Failed', 'Other ended', 'Charged today',
    ]
    expect(labels.map(label => kpiCard(label))).toHaveLength(6)
    expect(within(kpiCard('Total tasks')).getByText('42')).not.toBeNull()
    expect(within(kpiCard('Requesting')).getByText('5')).not.toBeNull()
    expect(within(kpiCard('Requesting')).getByText('Queued 3 · Running 2')).not.toBeNull()
    expect(within(kpiCard('Completed')).getByText('21')).not.toBeNull()
    expect(within(kpiCard('Failed')).getByText('9')).not.toBeNull()
    expect(within(kpiCard('Other ended')).getByText('7')).not.toBeNull()
    expect(within(kpiCard('Other ended')).getByText('Cancelled 4 · Expired 2 · Unknown 1')).not.toBeNull()
    expect(within(kpiCard('Charged today')).getByText('12')).not.toBeNull()
  })

  it('renders frozen column order, creator and robot IDs, and conditional detail actions', () => {
    const ui = uiState({ media: mediaTaskRows, mediaState: 'ready', mediaTotal: 3, mediaSummary, mediaSummaryState: 'ready' })
    renderPage(ui)

    expect(screen.getAllByRole('columnheader').map(cell => cell.textContent)).toEqual([
      'Output', 'Task ID', 'Type', 'Model', 'Status', 'Creator', 'Bot ID', 'Created at', 'Error code', 'Actions',
    ])
    const successRow = screen.getByText('task-image-1').closest('tr')
    expect(successRow).not.toBeNull()
    expect(within(successRow as HTMLElement).getByText('Succeeded')).not.toBeNull()
    expect(within(successRow as HTMLElement).getByText('Completed')).not.toBeNull()
    expect(within(successRow as HTMLElement).getByRole('button', { name: 'Details' })).not.toBeNull()

    const failedRow = screen.getByText('task-video-1').closest('tr')
    expect(failedRow).not.toBeNull()
    expect(within(failedRow as HTMLElement).getAllByText('Failed')).toHaveLength(2)
    expect(within(failedRow as HTMLElement).getByText('UPSTREAM_TIMEOUT')).not.toBeNull()
    expect(within(failedRow as HTMLElement).getByText('@im.bot')).not.toBeNull()

    const nullIdRow = screen.getByText('Queued').closest('tr')
    expect(nullIdRow).not.toBeNull()
    expect(within(nullIdRow as HTMLElement).getByText('Unknown')).not.toBeNull()
    expect(within(nullIdRow as HTMLElement).getAllByText('—').length).toBeGreaterThan(0)
    expect(within(nullIdRow as HTMLElement).queryByRole('button', { name: 'Details' })).toBeNull()
  })

  it('renders real snake_case tools payloads through the media readers', () => {
    const projectedList = readMediaTasks({ total: 42, items: mediaTaskRowsWire })
    const projectedSummary = readMediaSummary(mediaSummaryWire)
    const ui = uiState({
      media: projectedList.items, mediaState: 'ready', mediaTotal: projectedList.total,
      mediaSummary: projectedSummary, mediaSummaryState: 'ready',
    })
    renderPage(ui)

    expect(screen.getByText('creator-1')).not.toBeNull()
    expect(screen.getByText('@im.bot')).not.toBeNull()
    expect(screen.getByText('2026-12-07 14:00:00')).not.toBeNull()
    expect(screen.getByText('UPSTREAM_TIMEOUT')).not.toBeNull()
    expect(within(kpiCard('Charged today')).getByText('12')).not.toBeNull()
  })

  it('debounces creator input, shows chips, and clears one filter back to page one', async () => {
    vi.useFakeTimers()
    const dispatch = vi.fn<(action: WorkbenchUiAction) => void>()
    const ui = uiState({
      mediaState: 'ready', mediaKind: 'image', mediaStatus: 'failed',
      mediaCreatedBy: 'creator-1', mediaPage: 3, mediaSummaryState: 'ready',
    })
    renderPage(ui, dispatch)

    expect(screen.getByText('Type: Image')).not.toBeNull()
    expect(screen.getByText('Status: Failed · Failed')).not.toBeNull()
    expect(screen.getByText('Filter by creator (exact): creator-1')).not.toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Filter by status' }))
    const statusOption = screen.getByRole('menuitem', { name: 'All statuses' })
    fireEvent.click(statusOption)
    expect(dispatch).toHaveBeenCalledWith({ type: 'media.filter', patch: { status: '' } })

    const search = screen.getByPlaceholderText('Filter by creator (exact)')
    fireEvent.change(search, { target: { value: 'creator-9' } })
    vi.advanceTimersByTime(299)
    expect(dispatch).not.toHaveBeenCalledWith({ type: 'media.filter', patch: { createdBy: 'creator-9' } })
    vi.advanceTimersByTime(1)
    expect(dispatch).toHaveBeenCalledWith({ type: 'media.filter', patch: { createdBy: 'creator-9' } })
  })

  it('clears every filter and returns to the first page', () => {
    const dispatch = vi.fn<(action: WorkbenchUiAction) => void>()
    const ui = uiState({
      mediaState: 'ready', mediaKind: 'image', mediaStatus: 'failed', mediaCreatedBy: 'creator-1',
      mediaPage: 4, mediaSummaryState: 'ready',
    })
    renderPage(ui, dispatch)
    fireEvent.click(screen.getByRole('button', { name: 'Clear all' }))
    expect(dispatch).toHaveBeenCalledTimes(1)
  })

  it('renders the empty state after a ready server page', () => {
    const ui = uiState({ media: [], mediaState: 'ready', mediaTotal: 0, mediaSummary, mediaSummaryState: 'ready' })
    renderPage(ui)
    expect(screen.getByText('No generation tasks match the filters')).not.toBeNull()
  })

  it('renders a summary warning above a ready list when only the summary failed', () => {
    const ui = uiState({
      media: mediaTaskRows, mediaState: 'ready', mediaTotal: 3,
      mediaSummary: null, mediaSummaryState: 'error',
    })
    renderPage(ui)
    expect(screen.getByText('Summary failed; only the top statistics are affected')).not.toBeNull()
    expect(screen.getByText('task-image-1')).not.toBeNull()
  })

  it('retries through one reload orchestration when the list fails', () => {
    const onReload = vi.fn()
    const ui = uiState({ media: mediaTaskRows, mediaState: 'error', mediaSummaryState: 'ready' })
    renderPage(ui, undefined, onReload)
    const retry = screen.getByRole('button', { name: 'Retry' })
    fireEvent.click(retry)
    expect(onReload).toHaveBeenCalledTimes(1)
  })

  it('reloads through the refresh button placed after the result count', () => {
    const onReload = vi.fn()
    const ui = uiState({
      media: mediaTaskRows, mediaState: 'ready', mediaTotal: 3, mediaSummary, mediaSummaryState: 'ready',
    })
    renderPage(ui, undefined, onReload)
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    expect(onReload).toHaveBeenCalledTimes(1)
  })
})
