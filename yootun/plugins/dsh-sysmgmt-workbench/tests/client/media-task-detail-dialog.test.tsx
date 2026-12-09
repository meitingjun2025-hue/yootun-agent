/**
 * 媒体任务详情弹窗测试：分区、request/prompt 降级、产物过期、错误投影和
 * Escape / 关闭后的焦点归还。
 * 运行：`pnpm --filter @yootun/dsh-sysmgmt-workbench test`（vitest 段）。
 */
// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useCallback, useState, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MediaTaskDetailDialog } from '../../src/client/MediaTaskDetailDialog.tsx'
import { failureOf } from '../../src/client/flows.ts'
import { KitLocaleProvider, createKitTranslate } from '@yootun/dsh-client-ui-kit'
import { en as kitEn } from '@yootun/dsh-client-ui-kit'
import type { MediaTaskDetail } from '../../src/client/schema.ts'
import { initialWorkbenchUi, workbenchReducer, type MediaDetailDialogState, type WorkbenchUiAction } from '../../src/client/workbench-ui.ts'
import { apiMock, mediaTaskDetail, mediaTaskDetailWire, mediaTaskRows } from './support.ts'
import { testTranslate } from './support.ts'

const { hostAction } = apiMock

vi.mock('../../src/client/api.ts', () => ({
  hostAction: async (action: string, args?: Record<string, unknown>) => ({ status: 'ready', data: await apiMock.hostAction(action, args) }),
}))

afterEach(cleanup)

beforeEach(() => {
  hostAction.mockReset()
  hostAction.mockResolvedValue(mediaTaskDetailWire)
})

function dialogRow(): MediaDetailDialogState['row'] {
  const row = mediaTaskRows[0]
  if (row === undefined || row.id === null) throw new Error('media dialog fixture requires an id')
  return { ...row, id: row.id }
}

function dialogState(overrides: Partial<MediaDetailDialogState> = {}): MediaDetailDialogState {
  return { row: dialogRow(), detail: null, state: 'loading', error: null, attempt: 1, ...overrides }
}

function renderDialog(detailState: MediaDetailDialogState, dispatch: (action: WorkbenchUiAction) => void = vi.fn()): void {
  render(
    <KitLocaleProvider value={createKitTranslate(kitEn)}>
      <MediaTaskDetailDialog t={testTranslate} detail={detailState} dispatch={dispatch} />
    </KitLocaleProvider>,
  )
}

function detail(overrides: Partial<MediaTaskDetail> = {}): MediaTaskDetail {
  return { ...mediaTaskDetail, ...overrides }
}

function Harness(props: { detail: MediaDetailDialogState }): ReactNode {
  const [open, setOpen] = useState(false)
  const dispatch = vi.fn((action: WorkbenchUiAction) => {
    if (action.type === 'mediaDetail.close') setOpen(false)
  })
  return (
    <KitLocaleProvider value={createKitTranslate(kitEn)}>
      {open ? <MediaTaskDetailDialog t={testTranslate} detail={props.detail} dispatch={dispatch} /> : null}
      <button type='button' onClick={() => { setOpen(true) }}>Open details</button>
    </KitLocaleProvider>
  )
}

function ReducerHarness(props: { initial: MediaDetailDialogState }): ReactNode {
  const [detailState, setDetailState] = useState<MediaDetailDialogState | null>(props.initial)
  const dispatch = useCallback((action: WorkbenchUiAction) => {
    setDetailState(current => workbenchReducer({
      ...initialWorkbenchUi(),
      mediaDetail: current,
    }, action).mediaDetail)
  }, [])
  return (
    <KitLocaleProvider value={createKitTranslate(kitEn)}>
      {detailState !== null && <MediaTaskDetailDialog t={testTranslate} detail={detailState} dispatch={dispatch} />}
    </KitLocaleProvider>
  )
}

describe('MediaTaskDetailDialog', () => {
  it('dispatches the first detail response while its request sequence is active', async () => {
    const dispatch = vi.fn<(action: WorkbenchUiAction) => void>()
    renderDialog(dialogState(), dispatch)
    await waitFor(() => {
      expect(dispatch).toHaveBeenCalledWith({ type: 'mediaDetail.loaded', detail: detail() })
    })
  })

  it('renders basic, request, response, outputs, and no error sections', async () => {
    renderDialog(dialogState({ state: 'ready', detail: detail() }))
    const dialog = screen.getByRole('dialog', { name: 'Generation task detail' })
    expect(within(dialog).getByText('Basic information')).not.toBeNull()
    expect(within(dialog).getByText('task-image-1')).not.toBeNull()
    expect(within(dialog).getByText('image-model-1')).not.toBeNull()
    expect(within(dialog).getByText('Succeeded')).not.toBeNull()
    expect(within(dialog).getByText('Completed')).not.toBeNull()
    expect(within(dialog).getByText('creator-1')).not.toBeNull()
    expect(within(dialog).getByText('Bot ID')).not.toBeNull()
    expect(within(dialog).getByText('A sunset over the harbor')).not.toBeNull()
    expect(within(dialog).getByText('Size')).not.toBeNull()
    expect(within(dialog).getByText('1024x768')).not.toBeNull()
    expect(within(dialog).getByText('Generate audio')).not.toBeNull()
    expect(within(dialog).getAllByText('true')).toHaveLength(2)
    expect(within(dialog).getByText('Raw request')).not.toBeNull()
    expect(within(dialog).getByText('Raw response')).not.toBeNull()
    expect(within(dialog).getByText('Type: image')).not.toBeNull()
    const outputCard = within(dialog).getByRole('link', { name: 'Open' }).closest('div')
    expect(outputCard?.textContent).toContain('Format: png')
    expect(outputCard?.textContent).toContain('Size: 1.2 MB')
    expect(outputCard?.textContent).toContain('Dimensions: 1024×768')
    expect(within(dialog).getByRole('link', { name: 'Open' })).not.toBeNull()
    expect(within(dialog).queryByText('Error')).toBeNull()
    expect(hostAction).toHaveBeenCalledWith('media.get', { id: 'task-image-1' })
  })

  it('shows unknown creator and an em-dash for a missing robot id', () => {
    renderDialog(dialogState({
      state: 'ready',
      detail: detail({ createdBy: 'unknown', robotId: null }),
      row: { ...dialogRow(), createdBy: 'unknown', robotId: null },
    }))
    const dialog = screen.getByRole('dialog', { name: 'Generation task detail' })
    expect(within(dialog).getByText('Unknown')).not.toBeNull()
    expect(within(dialog).getAllByText('—').length).toBeGreaterThan(0)
  })

  it('shows the snake_case video generate_audio key in the structured summary', () => {
    const video = detail({
      kind: 'video',
      request: { ratio: '16:9', duration: 5, resolution: '1080p', generate_audio: true },
    })
    renderDialog(dialogState({ state: 'ready', detail: video }))
    const dialog = screen.getByRole('dialog', { name: 'Generation task detail' })
    expect(within(dialog).getByText('16:9')).not.toBeNull()
    expect(within(dialog).getAllByText('5')).toHaveLength(2)
    expect(within(dialog).getByText('1080p')).not.toBeNull()
    expect(within(dialog).getByText('Generate audio')).not.toBeNull()
    const audioItem = within(dialog).getByText('Generate audio').closest('div')
    expect(audioItem?.textContent).toBe('Generate audiotrue')
  })

  it('falls back when an older server response lacks request and prompt', () => {
    const legacy = detail()
    legacy.request = {}
    legacy.prompt = null
    renderDialog(dialogState({ state: 'ready', detail: legacy }))
    expect(screen.getByText('The server did not provide the full request parameters')).not.toBeNull()
    expect(screen.queryByText('Raw request')).toBeNull()
  })

  it('marks a known expired output without loading its URL', () => {
    const expired = detail({
      outputs: [{ type: 'image', url: 'https://example.test/expired.png', expiresAt: '2020-01-01T00:00:00Z', size: null, width: null, height: null, format: null }],
    })
    renderDialog(dialogState({ state: 'ready', detail: expired }))
    expect(screen.getByText('May have expired')).not.toBeNull()
    expect(document.querySelector('img')).toBeNull()
  })

  it('projects task error code, channel code, retryability, and message', () => {
    const failed = detail({
      status: 'failed', result: null, outputs: [],
      error: { code: 'UPSTREAM_TIMEOUT', message: 'Upstream failed', retryable: false, channelCode: 'CH-007' },
    })
    renderDialog(dialogState({ state: 'ready', detail: failed }))
    expect(screen.getByText('UPSTREAM_TIMEOUT')).not.toBeNull()
    expect(screen.getByText('CH-007')).not.toBeNull()
    expect(screen.getAllByText('Not retryable')).toHaveLength(2)
    expect(screen.getByText('Upstream failed')).not.toBeNull()
    expect(screen.getByText('Not returned yet')).not.toBeNull()
    expect(screen.getByText('No outputs yet')).not.toBeNull()
  })

  it('keeps detail loading and failure states inside the modal', () => {
    const actionError = new Error('not found')
    actionError.name = 'HostActionError'
    Object.defineProperty(actionError, 'code', { value: 'MEDIA_TASK_NOT_FOUND' })
    renderDialog(dialogState({ state: 'error', error: failureOf(actionError) }))
    expect(screen.getByRole('dialog', { name: 'Generation task detail' })).not.toBeNull()
    const retry = screen.getByRole('button', { name: 'Retry' })
    fireEvent.click(retry)
    expect(screen.getByRole('dialog', { name: 'Generation task detail' })).not.toBeNull()
  })

  it('fetches on open and retries with the fixed row id', async () => {
    const dispatch = vi.fn<(action: WorkbenchUiAction) => void>()
    renderDialog(dialogState({ state: 'error', error: { code: 'TIMEOUT', detail: undefined } }), dispatch)
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => {
      expect(dispatch).toHaveBeenCalledWith({ type: 'mediaDetail.open', row: dialogRow() })
    })
    expect(hostAction).toHaveBeenCalledWith('media.get', { id: 'task-image-1' })
  })

  it('requests again after Retry and renders the second successful response', async () => {
    const actionError = new Error('tool rejected')
    actionError.name = 'HostActionError'
    Object.defineProperty(actionError, 'code', { value: 'TIMEOUT' })
    hostAction.mockRejectedValueOnce(actionError).mockResolvedValueOnce(detail())
    render(<ReducerHarness initial={dialogState()} />)

    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('A sunset over the harbor')).not.toBeNull()
    expect(hostAction).toHaveBeenCalledTimes(2)
    expect(hostAction).toHaveBeenNthCalledWith(1, 'media.get', { id: 'task-image-1' })
    expect(hostAction).toHaveBeenNthCalledWith(2, 'media.get', { id: 'task-image-1' })
  })

  it('does not let an old response overwrite the dialog after close or row switch', async () => {
    let resolveOld: ((value: MediaTaskDetail) => void) | undefined
    const newRow = dialogRow()
    const oldRow = { ...dialogRow(), id: 'task-old' }
    const oldDetail = detail({ id: 'task-old', prompt: 'old response' })
    hostAction.mockImplementation(id => {
      if (id === 'task-old') {
        return new Promise<MediaTaskDetail>(resolve => { resolveOld = resolve })
      }
      return Promise.resolve(mediaTaskDetailWire)
    })
    const dispatch = vi.fn<(action: WorkbenchUiAction) => void>()
    renderDialog(dialogState({ row: oldRow }), dispatch)

    cleanup()
    resolveOld?.(oldDetail)
    await waitFor(() => {
      expect(dispatch).not.toHaveBeenCalled()
    })

    renderDialog(dialogState({ row: newRow }), dispatch)
    await waitFor(() => {
      expect(dispatch).toHaveBeenCalledWith({ type: 'mediaDetail.loaded', detail: detail() })
    })
    expect(dispatch).toHaveBeenCalledTimes(1)
  })

  it('closes on Escape and returns focus to the trigger', async () => {
    render(<Harness detail={dialogState({ state: 'ready', detail: detail() })} />)
    const openingTrigger = screen.getByRole('button', { name: 'Open details' })
    openingTrigger.focus()
    fireEvent.click(openingTrigger)
    const dialog = screen.getByRole('dialog', { name: 'Generation task detail' })
    fireEvent.keyDown(dialog, { key: 'Escape' })
    expect(await screen.findByRole('button', { name: 'Open details' })).not.toBeNull()
    expect(document.activeElement?.textContent).toBe('Open details')
  })

  it('closes from the footer and returns focus to the trigger', async () => {
    render(<Harness detail={dialogState({ state: 'ready', detail: detail() })} />)
    const trigger = screen.getByRole('button', { name: 'Open details' })
    trigger.focus()
    fireEvent.click(trigger)
    const dialog = screen.getByRole('dialog', { name: 'Generation task detail' })
    const closeButtons = within(dialog).getAllByRole('button', { name: 'Close' })
    fireEvent.click(closeButtons.at(-1) as HTMLButtonElement)
    const restoredTrigger = await screen.findByRole('button', { name: 'Open details' })
    expect(trigger).not.toBeNull()
    expect(document.activeElement).toBe(restoredTrigger)
  })
})
