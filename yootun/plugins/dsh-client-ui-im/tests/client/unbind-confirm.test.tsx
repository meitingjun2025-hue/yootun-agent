/**
 * Unbind-confirmation tests (jsdom): the card button opens before any request,
 * cancel preserves the row, confirmation carries the registry id and removes it
 * only on success, failure stays in place, Escape returns focus, and success
 * moves focus to the list container.
 * Run: `pnpm --filter @yootun/dsh-client-ui-im test`.
 * @module
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { ImSection, type ImSectionProps } from '../../src/client/section.tsx'
import { unbindBot } from '../../src/client/routes.ts'
import type { ImSetupPoller, ImStatusPoller } from '../../src/client/status.ts'
import type { ImSetupView, ImStatusView, SetupSubmitOutcome, VerifyAnswerView } from '../../src/client/routes.ts'
import type { ImLocaleKey } from '../../src/client/locales.ts'

/** The long path verifies that the dialog text carries the entire value. */
const LONG_PATH = `/tmp/${'long-directory/'.repeat(12)}application-workspace`

/** One enabled bot whose dialog path is deliberately long. */
const STATUS_VIEW: ImStatusView = {
  schemaVersion: 1,
  workspaceDir: '/tmp/default-workspace',
  platforms: [{ id: 'alpha', fields: [{ key: 'appId', secret: false }], manual: true }],
  bots: [{ id: 'bot-1', platform: 'alpha', label: '客户机器人', principal: 'principal-1', enabled: true, state: 'online', defaultCwd: LONG_PATH }],
}

/** Empty setup capability table. */
const SETUP_VIEW: ImSetupView = { schemaVersion: 1, platforms: [], attempt: null }

/** Translate fixture that returns keys verbatim so assertions identify copy. */
function translate(key: ImLocaleKey | (string & {}), params?: Record<string, unknown>): string {
  if (key === 'unbindDialogDescription') {
    return `unbindDialogDescription:${String(params?.label)}:${String(params?.platform)}`
  }
  return String(key)
}

/** Controlled status poller whose snapshot the test publishes directly. */
type TestStatusPoller = ImStatusPoller & { publish(next: { ready: boolean; view: ImStatusView | undefined }): void }

function statusPollerOf(view: ImStatusView | undefined = STATUS_VIEW): TestStatusPoller {
  let snapshot: { ready: boolean; view: ImStatusView | undefined } = { ready: true, view }
  const observers = new Set<() => void>()
  return {
    subscribe: (observer) => {
      observers.add(observer)
      return () => { observers.delete(observer) }
    },
    getSnapshot: () => snapshot,
    refresh: () => {},
    dispose: () => { observers.clear() },
    publish(next: { ready: boolean; view: ImStatusView | undefined }) {
      snapshot = next
      for (const observer of [...observers]) observer()
    },
  }
}

/** Controlled setup poller (the section always creates one on mount). */
type TestSetupPoller = ImSetupPoller & { publish(view: ImSetupView | undefined): void }

function setupPollerOf(view: ImSetupView | undefined = SETUP_VIEW): TestSetupPoller {
  let snapshot: { ready: boolean; view: ImSetupView | undefined } = { ready: true, view }
  const observers = new Set<() => void>()
  return {
    subscribe: (observer) => {
      observers.add(observer)
      return () => { observers.delete(observer) }
    },
    getSnapshot: () => snapshot,
    refresh: () => {},
    dispose: () => { observers.clear() },
    publish(view: ImSetupView | undefined) {
      snapshot = { ready: true, view }
      for (const observer of [...observers]) observer()
    },
  }
}

/** Build the section props with controllable action doubles. */
function sectionProps(overrides: Partial<ImSectionProps> = {}): ImSectionProps {
  return {
    t: translate,
    platformName: id => `platform:${id}`,
    platformHint: () => '',
    manualTitle: () => 'manualTitle',
    manualButton: () => 'manualButton',
    setupWord: (_id, prefix) => prefix,
    fieldLabel: key => `field:${key}`,
    createStatus: () => statusPollerOf(),
    createSetup: () => setupPollerOf(),
    bind: vi.fn(async () => true),
    unbind: vi.fn(async () => true),
    startSetup: vi.fn(async () => true),
    cancelSetup: vi.fn(async () => true),
    submitSetupCode: vi.fn(async (): Promise<SetupSubmitOutcome> => 'ok'),
    verify: vi.fn(async (): Promise<VerifyAnswerView> => ({ valid: true })),
    saveConfig: vi.fn(async () => true),
    modelCatalog: vi.fn(async () => undefined),
    agentPresets: vi.fn(async () => []),
    ...overrides,
  }
}

/** Find one visible-text button inside a root. */
function buttonIn(root: ParentNode, text: string): HTMLButtonElement {
  const button = [...root.querySelectorAll<HTMLButtonElement>('button')].find(node => node.textContent === text)
  expect(button, `button ${text} not found`).toBeDefined()
  return button!
}

describe('解绑确认对话框', () => {
  let container: HTMLElement
  let root: Root

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => { root.unmount() })
    container.remove()
  })

  it('点击解绑先打开确认框，完整显示目标、平台和长路径，且不发请求', async () => {
    const unbind = vi.fn(async () => true)
    act(() => { root.render(<ImSection {...sectionProps({ unbind })} />) })
    await act(async () => {})
    await act(async () => { buttonIn(container, 'unbind').dispatchEvent(new Event('click', { bubbles: true })) })
    const dialog = document.querySelector('[role="dialog"]')
    expect(dialog).not.toBeNull()
    expect(dialog?.textContent).toContain('unbindDialogTitle')
    expect(dialog?.textContent).toContain('unbindDialogDescription:客户机器人:platform:alpha')
    expect(dialog?.textContent).toContain(LONG_PATH)
    expect(dialog?.querySelector('[class*="dialogPathValue"]')?.textContent).toBe(LONG_PATH)
    expect(unbind).not.toHaveBeenCalled()
  })

  it('取消不调用解绑，行保留并回到触发按钮', async () => {
    const unbind = vi.fn(async () => true)
    act(() => { root.render(<ImSection {...sectionProps({ unbind })} />) })
    await act(async () => {})
    const trigger = buttonIn(container, 'unbind')
    await act(async () => { trigger.dispatchEvent(new Event('click', { bubbles: true })) })
    expect(document.activeElement?.textContent).toBe('setupCancel')
    await act(async () => { buttonIn(document.querySelector('[role="dialog"]')!, 'setupCancel').dispatchEvent(new Event('click', { bubbles: true })) })
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(unbind).not.toHaveBeenCalled()
    expect(container.textContent).toContain('客户机器人')
    expect(document.activeElement).toBe(trigger)
  })

  it('Escape 关闭确认框并回到触发按钮', async () => {
    act(() => { root.render(<ImSection {...sectionProps()} />) })
    await act(async () => {})
    const trigger = buttonIn(container, 'unbind')
    await act(async () => { trigger.dispatchEvent(new Event('click', { bubbles: true })) })
    expect(document.querySelector('[role="dialog"]')).not.toBeNull()
    await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })

  it('确认后按注册表 id 发请求，成功关闭、移除行并把焦点放到列表容器', async () => {
    const unbind = vi.fn(async (id: string) => {
      expect(id).toBe('bot-1')
      return true
    })
    act(() => { root.render(<ImSection {...sectionProps({ unbind })} />) })
    await act(async () => {})
    const panel = container.querySelector<HTMLDivElement>('[role="tabpanel"]')
    await act(async () => { buttonIn(container, 'unbind').dispatchEvent(new Event('click', { bubbles: true })) })
    await act(async () => { buttonIn(document.querySelector('[role="dialog"]')!, 'unbind').dispatchEvent(new Event('click', { bubbles: true })) })
    expect(unbind).toHaveBeenCalledWith('bot-1')
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(container.textContent).not.toContain('客户机器人')
    expect(document.activeElement).toBe(panel)
  })

  it('提交中不可关闭；请求完成后关闭并移除行', async () => {
    let release: (() => void) | undefined
    const unbind = vi.fn(async (id: string) => {
      expect(id).toBe('bot-1')
      return new Promise<boolean>(resolve => { release = () => resolve(true) })
    })
    act(() => { root.render(<ImSection {...sectionProps({ unbind })} />) })
    await act(async () => {})
    await act(async () => { buttonIn(container, 'unbind').dispatchEvent(new Event('click', { bubbles: true })) })
    const dialog = document.querySelector('[role="dialog"]')
    expect(dialog).not.toBeNull()
    const dialogButtons = [...dialog!.querySelectorAll<HTMLButtonElement>('button')]
    expect(dialogButtons.map(node => node.textContent?.trim())).toEqual(['', 'setupCancel', 'unbind'])
    const confirmButton = dialogButtons.at(-1)!
    await act(async () => { confirmButton.dispatchEvent(new Event('click', { bubbles: true })) })
    const cancel = buttonIn(dialog!, 'setupCancel')
    const confirm = buttonIn(dialog!, 'unbinding')
    expect(cancel.disabled).toBe(true)
    expect(confirm.disabled).toBe(true)
    expect(confirm.textContent).toBe('unbinding')
    await act(async () => { cancel.dispatchEvent(new Event('click', { bubbles: true })) })
    await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(document.querySelector('[role="dialog"]')).toBe(dialog)
    await act(async () => { release?.() })
    expect(unbind).toHaveBeenCalledTimes(1)
    expect(unbind).toHaveBeenCalledWith('bot-1')
    unbind.mockClear()
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(container.textContent).not.toContain('客户机器人')
  })

  it('失败保持对话框打开、行保留并就地显示错误', async () => {
    const unbind = vi.fn(async () => false)
    act(() => { root.render(<ImSection {...sectionProps({ unbind })} />) })
    await act(async () => {})
    await act(async () => { buttonIn(container, 'unbind').dispatchEvent(new Event('click', { bubbles: true })) })
    await act(async () => { buttonIn(document.querySelector('[role="dialog"]')!, 'unbind').dispatchEvent(new Event('click', { bubbles: true })) })
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('unbindDialogDescription:客户机器人:platform:alpha')
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('unbindError')
    expect(container.textContent).toContain('客户机器人')
  })

  it('unbindBot 向 delete 路由提交 { id } 并按 ok 判定成功', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const requested = new URL(String(input), 'http://localhost')
      return new Response(JSON.stringify({ status: 'ok' }), {
        status: requested.pathname === '/api/desktop/yootun/im/bots/delete' ? 200 : 404,
        headers: new Headers(init?.headers),
      })
    })
    vi.stubGlobal('fetch', fetchMock)
    try {
      await expect(unbindBot('bot-1')).resolves.toBe(true)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/desktop/yootun/im/bots/delete')
      expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({ id: 'bot-1' })
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
