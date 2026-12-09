/**
 * Effective-working-directory tests (jsdom): the card shows the explicit
 * override or the per-bot derived default, the editor seeds the same value, and
 * restoring the per-bot default clears only the `cwd` override.
 * Run: `pnpm --filter @yootun/dsh-client-ui-im test`.
 * @module
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { ImSection, type ImSectionProps } from '../../src/client/section.tsx'
import type { ImSetupPoller, ImStatusPoller } from '../../src/client/status.ts'
import type { ImSetupView, ImStatusView, SetupSubmitOutcome, VerifyAnswerView } from '../../src/client/routes.ts'
import type { ImLocaleKey } from '../../src/client/locales.ts'

/** The top-level root is the final fallback for an old server response. */
const WORKSPACE_ROOT = '/tmp/workspace-root'
/** The derived default is the comparison object for restoring the default. */
const DEFAULT_CWD = '/tmp/workspace-root/alpha/cli_a1b2c3d4e5f6g7h8'
/** A long explicit override also has to stay fully readable. */
const CUSTOM_CWD = `/tmp/${'customer-workspace/'.repeat(10)}custom`

/** One bot with a custom directory override and one without one. */
const STATUS_VIEW: ImStatusView = {
  schemaVersion: 1,
  workspaceDir: WORKSPACE_ROOT,
  platforms: [{ id: 'alpha', fields: [{ key: 'appId', secret: false }], manual: true }],
  bots: [
    { id: 'bot-custom', platform: 'alpha', label: 'Custom', principal: 'cli_custom', enabled: true, state: 'online', defaultCwd: DEFAULT_CWD, composition: { cwd: CUSTOM_CWD } },
    { id: 'bot-default', platform: 'alpha', label: 'Default', principal: 'cli_default', enabled: true, state: 'online', defaultCwd: DEFAULT_CWD },
    { id: 'bot-legacy', platform: 'alpha', label: 'Legacy', principal: 'cli_legacy', enabled: true, state: 'online' },
  ],
}

/** Empty setup capability table. */
const SETUP_VIEW: ImSetupView = { schemaVersion: 1, platforms: [], attempt: null }

/** Translate fixture that returns keys verbatim so assertions identify copy. */
function translate(key: ImLocaleKey | (string & {})): string {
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

/** Build the section props with a controllable save double. */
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
async function clickButton(container: HTMLElement, text: string): Promise<void> {
  const buttons = [...container.querySelectorAll<HTMLButtonElement>('button')]
  const button = buttons.find(node => node.textContent === text)
    ?? buttons.find(node => node.textContent?.startsWith(text) === true)
  expect(button, `button ${text} not found`).toBeDefined()
  await act(async () => { button!.dispatchEvent(new Event('click', { bubbles: true })) })
}

/** Write through React's controlled-input setter. */
function typeInto(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  setter.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

describe('机器人生效工作目录', () => {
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

  it('工作区行显示覆写或派生默认，长路径完整渲染且不出现顶层默认回落', async () => {
    act(() => { root.render(<ImSection {...sectionProps()} />) })
    await act(async () => {})
    const cards = [...container.querySelectorAll('li')]
    const nameOf = (card: HTMLLIElement): string => card.querySelector('[class*="cardName"]')?.textContent ?? ''
    expect(cards.find(card => nameOf(card) === 'Custom')?.textContent).toContain(CUSTOM_CWD)
    expect(cards.find(card => nameOf(card) === 'Default')?.textContent).toContain(DEFAULT_CWD)
    expect(cards.find(card => nameOf(card) === 'Legacy')?.textContent).toContain(WORKSPACE_ROOT)
    expect(container.textContent).toContain(CUSTOM_CWD)
  })

  it('编辑器初始草稿与保存清键比较都使用该机器人的派生默认目录', async () => {
    const saveConfig = vi.fn(async () => true)
    const view: ImStatusView = {
      ...STATUS_VIEW,
      bots: [STATUS_VIEW.bots[0]!],
    }
    act(() => { root.render(<ImSection {...sectionProps({ createStatus: () => statusPollerOf(view), saveConfig })} />) })
    await act(async () => {})
    await clickButton(container, 'configWorkspace')
    const input = container.querySelector<HTMLInputElement>('[id$="-cwd-bot-custom"]')
    expect(input?.value).toBe(CUSTOM_CWD)
    await act(async () => { typeInto(input!, DEFAULT_CWD) })
    await clickButton(container, 'configSave')
    expect(saveConfig).toHaveBeenCalledWith(expect.objectContaining({ composition: {} }))
  })
})
