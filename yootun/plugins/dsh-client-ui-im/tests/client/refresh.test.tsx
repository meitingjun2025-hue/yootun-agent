/**
 * 「IM机器人」分区刷新与轮询器生命周期测试（jsdom）：轮询器随区块挂载创建、
 * 卸载释放（挂载 → 卸载 → 服务端数据变化 → 再挂载：fetch 再次调用并渲染新
 * 数据——真机列表不刷新的回归）；解绑成功行立即消失（乐观移除）并 refresh；
 * 手动绑定成功 refresh；扫码 attempt succeeded refresh；GET 请求带
 * `cache: 'no-store'`；interval tick 在上一次 pull 在途时跳过（慢请求不被反复
 * abort 永不收敛）。轮询依赖全部受控替身，不触网。
 * 运行：`pnpm --filter @yootun/dsh-client-ui-im test`（vitest 段）。
 */
import { describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { ImSection, type ImSectionProps } from '../../src/client/section.tsx'
import { createImStatusPoller } from '../../src/client/status.ts'
import { fetchImSetup, fetchImStatus } from '../../src/client/routes.ts'
import type { ImSetupView, ImStatusView, SetupSubmitOutcome } from '../../src/client/routes.ts'
import type { ImLocaleKey } from '../../src/client/locales.ts'

const STATUS_VIEW: ImStatusView = {
  schemaVersion: 1,
  workspaceDir: '/tmp/default-workspace',
  platforms: [
    {
      id: 'lark',
      fields: [{ key: 'appId', secret: false }, { key: 'secret', secret: true }],
      setup: { route: '/api/desktop/yootun/im/setup', modes: ['create', 'repair'], label: 'optional' },
      manual: true,
    },
  ],
  bots: [
    { id: 'bot-1', platform: 'lark', label: 'kevin', principal: 'cli_demo', enabled: true, state: 'online' },
  ],
}

const SETUP_VIEW: ImSetupView = {
  schemaVersion: 1,
  platforms: [{ id: 'lark', modes: ['create', 'repair'] }],
  attempt: null,
}

/** 常开可见、不派发变化的可见性替身。 */
const alwaysVisible = { visible: () => true, onChange: () => () => {} }

/** 只服务于渲染断言的词典替身：键名原样返回。 */
function translate(key: ImLocaleKey | (string & {})): string {
  return String(key)
}

/** 独立挂载宿主（React 19 root 卸载后不可复用）。 */
function mountHost(): { container: HTMLElement; root: Root } {
  const container = document.createElement('div')
  document.body.appendChild(container)
  return { container, root: createRoot(container) }
}

/** 卸载并清宿主。 */
function unmountHost(host: { container: HTMLElement; root: Root }): void {
  act(() => { host.root.unmount() })
  host.container.remove()
}

/** section props：轮询器与动作全部由用例注入（getSnapshot 返回稳定引用）。 */
function propsOf(overrides: Partial<ImSectionProps> = {}): ImSectionProps {
  return {
    t: translate,
    platformName: id => `name:${id}`,
    platformHint: () => '',
    manualTitle: id => `manualTitle:${id}`,
    manualButton: id => `manualButton:${id}`,
    setupWord: (id, prefix) => `${prefix}:${id}`,
    fieldLabel: key => `label:${key}`,
    createStatus: () => {
      const snapshot: ImStatusPollerSnapshot = { ready: true, view: STATUS_VIEW }
      return {
        subscribe: () => () => {},
        getSnapshot: () => snapshot,
        refresh: () => {},
        dispose: () => {},
      }
    },
    createSetup: (_route: string) => {
      const snapshot: ImSetupPollerSnapshot = { ready: true, view: SETUP_VIEW }
      return {
        subscribe: () => () => {},
        getSnapshot: () => snapshot,
        refresh: () => {},
        dispose: () => {},
      }
    },
    bind: vi.fn(async () => true),
    unbind: vi.fn(async () => true),
    startSetup: vi.fn(async () => true),
    cancelSetup: vi.fn(async () => true),
    submitSetupCode: vi.fn(async (): Promise<SetupSubmitOutcome> => 'ok'),
    verify: vi.fn(async () => ({ valid: true })),
    saveConfig: vi.fn(async () => true),
    modelCatalog: vi.fn(async () => undefined),
    agentPresets: vi.fn(async () => []),
    ...overrides,
  }
}

type ImStatusPollerSnapshot = { ready: boolean; view: ImStatusView | undefined }
type ImSetupPollerSnapshot = { ready: boolean; view: ImSetupView | undefined }

/** React 受控输入的写入通道（jsdom 惯例）。 */
function typeInto(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  setter.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

describe('轮询器生命周期与主动刷新', () => {
  it('挂载 → 卸载 → 服务端数据变化 → 再挂载：fetch 再次调用且渲染新数据（真机列表不刷新回归）', async () => {
    const views: ImStatusView[] = [STATUS_VIEW]
    let fetchCount = 0
    const host = mountHost()
    act(() => {
      host.root.render(<ImSection {...propsOf({
        createStatus: () => createImStatusPoller({
          visibility: alwaysVisible,
          every: () => () => {},
          fetch: async () => { fetchCount += 1; return views.at(-1) },
        }),
      })} />)
    })
    await act(async () => {})
    expect(host.container.textContent).toContain('kevin')
    const firstCount = fetchCount
    expect(firstCount).toBe(1)
    unmountHost(host)

    // 服务端数据变化：kevin 已解绑，注册表只剩新机器人（真机现象的等价序列）。
    views.push({ ...STATUS_VIEW, bots: [{ id: 'bot-2', platform: 'lark', label: 'new-bot', principal: 'cli_new', enabled: true, state: 'online' }] })

    const second = mountHost()
    act(() => { second.root.render(<ImSection {...propsOf({
      createStatus: () => createImStatusPoller({
        visibility: alwaysVisible,
        every: () => () => {},
        fetch: async () => { fetchCount += 1; return views.at(-1) },
      }),
    })} />) })
    await act(async () => {})
    expect(fetchCount).toBeGreaterThan(firstCount)
    expect(second.container.textContent).toContain('new-bot')
    expect(second.container.textContent).not.toContain('kevin')
    unmountHost(second)
  })

  it('解绑成功：行立即消失（乐观移除）、status.refresh 被调用；失败不移除', async () => {
    const refresh = vi.fn()
    const unbind = vi.fn(async () => true)
    const host = mountHost()
    act(() => {
      host.root.render(<ImSection {...propsOf({
        createStatus: () => {
          const snapshot: ImStatusPollerSnapshot = { ready: true, view: STATUS_VIEW }
          return {
            subscribe: () => () => {},
            getSnapshot: () => snapshot,
            refresh,
            dispose: () => {},
          }
        },
        unbind,
      })} />)
    })
    const unbindButton = [...host.container.querySelectorAll('button')].find(node => node.textContent === 'unbind')!
    await act(async () => { unbindButton.dispatchEvent(new Event('click', { bubbles: true })) })
    const confirmButton = [...document.querySelectorAll('[role="dialog"] button')].find(node => node.textContent === 'unbind')!
    await act(async () => { confirmButton.dispatchEvent(new Event('click', { bubbles: true })) })
    expect(unbind).toHaveBeenCalledWith('bot-1')
    expect(refresh).toHaveBeenCalled()
    expect(host.container.textContent).not.toContain('kevin')

    // 失败：行保留并显示解绑错误。
    const failing = mountHost()
    act(() => {
      failing.root.render(<ImSection {...propsOf({ unbind: vi.fn(async () => false) })} />)
    })
    const failingButton = [...failing.container.querySelectorAll('button')].find(node => node.textContent === 'unbind')!
    await act(async () => { failingButton.dispatchEvent(new Event('click', { bubbles: true })) })
    const failingConfirm = [...document.querySelectorAll('[role="dialog"] button')].find(node => node.textContent === 'unbind')!
    await act(async () => { failingConfirm.dispatchEvent(new Event('click', { bubbles: true })) })
    expect(failing.container.textContent).toContain('kevin')
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('unbindError')
    unmountHost(failing)
    unmountHost(host)
  })

  it('手动绑定成功后 status.refresh 被调用', async () => {
    const refresh = vi.fn()
    const bind = vi.fn(async () => true)
    const host = mountHost()
    act(() => {
      host.root.render(<ImSection {...propsOf({
        createStatus: () => {
          const snapshot: ImStatusPollerSnapshot = { ready: true, view: STATUS_VIEW }
          return {
            subscribe: () => () => {},
            getSnapshot: () => snapshot,
            refresh,
            dispose: () => {},
          }
        },
        bind,
      })} />)
    })
    // 先展开手动接入表单，再填入凭据提交。
    const manualButton = [...host.container.querySelectorAll('button')].find(node => node.textContent === 'manualButton:lark')!
    await act(async () => { manualButton.dispatchEvent(new Event('click', { bubbles: true })) })
    await act(async () => {
      typeInto(host.container.querySelector<HTMLInputElement>('[id$="-appId"]')!, 'cli_demo')
      typeInto(host.container.querySelector<HTMLInputElement>('[id$="-secret"]')!, 'sec-1')
    })
    const bindButton = [...host.container.querySelectorAll('button')].find(node => node.textContent === 'bind')!
    await act(async () => { bindButton.dispatchEvent(new Event('click', { bubbles: true })) })
    expect(bind).toHaveBeenCalled()
    expect(refresh).toHaveBeenCalled()
    unmountHost(host)
  })

  it('扫码 attempt 进入 succeeded 后 status.refresh 被调用且只报一次', async () => {
    const refresh = vi.fn()
    let snapshot = { ready: true, view: SETUP_VIEW } as ImSetupPollerSnapshot
    const observers = new Set<() => void>()
    const setup = {
      subscribe: (observer: () => void) => {
        observers.add(observer)
        return () => { observers.delete(observer) }
      },
      getSnapshot: () => snapshot,
      refresh: () => {},
      dispose: () => { observers.clear() },
    }
    const host = mountHost()
    act(() => {
      host.root.render(<ImSection {...propsOf({
        createStatus: () => {
          const snapshot: ImStatusPollerSnapshot = { ready: true, view: STATUS_VIEW }
          return {
            subscribe: () => () => {},
            getSnapshot: () => snapshot,
            refresh,
            dispose: () => {},
          }
        },
        createSetup: () => setup,
      })} />)
    })
    await act(async () => {
      snapshot = { ready: true, view: { ...SETUP_VIEW, attempt: { platform: 'lark', mode: 'create', state: 'succeeded' } } }
      for (const observer of [...observers]) observer()
    })
    expect(refresh).toHaveBeenCalledTimes(1)
    // 快照停留在 succeeded 期间不重复 refresh。
    await act(async () => {
      snapshot = { ...snapshot }
      for (const observer of [...observers]) observer()
    })
    expect(refresh).toHaveBeenCalledTimes(1)
    unmountHost(host)
  })
})

describe('轮询器 in-flight 收敛', () => {
  it('interval tick 到来时上一次 pull 仍在途则跳过，慢请求不被反复 abort', async () => {
    const ticks: (() => void)[] = []
    let resolveFirst: ((view: ImStatusView) => void) | undefined
    let fetchCount = 0
    const status = createImStatusPoller({
      visibility: alwaysVisible,
      every: (_intervalMs, handler) => { ticks.push(handler); return () => {} },
      fetch: (signal) => {
        fetchCount += 1
        if (fetchCount === 1) {
          // 第一次 pull 挂起，直到用例放行；若 tick 会 abort 它，信号会终止。
          return new Promise<ImStatusView>((resolve, reject) => {
            resolveFirst = resolve
            signal.addEventListener('abort', () => { reject(new Error('aborted')) })
          })
        }
        return Promise.resolve(STATUS_VIEW)
      },
    })
    // 初始 pull 在途。interval tick 到来：应被跳过（不发第二次 fetch）。
    expect(fetchCount).toBe(1)
    ticks[0]?.()
    await act(async () => {})
    expect(fetchCount).toBe(1)
    // refresh 在在途时同样跳过；放行第一次 pull 后快照落地。
    status.refresh()
    await act(async () => {})
    expect(fetchCount).toBe(1)
    await act(async () => { resolveFirst?.(STATUS_VIEW) })
    expect(status.getSnapshot()).toEqual({ ready: true, view: STATUS_VIEW })
    // 落地后的下一次 tick 正常发起 pull。
    ticks[0]?.()
    await act(async () => {})
    expect(fetchCount).toBe(2)
    status.dispose()
  })
})

describe('同源 GET 禁用缓存', () => {
  it('fetchImStatus / fetchImSetup 以 cache: no-store 发起 GET', async () => {
    const calls: { input: string; init: RequestInit }[] = []
    const original = globalThis.fetch
    globalThis.fetch = (async (input: string, init: RequestInit) => {
      calls.push({ input, init })
      return new Response(JSON.stringify(STATUS_VIEW), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as typeof fetch
    try {
      const statusView = await fetchImStatus(new AbortController().signal)
      expect(statusView?.schemaVersion).toBe(1)
      await fetchImSetup(new AbortController().signal, '/api/desktop/yootun/im/setup')
      expect(calls).toHaveLength(2)
      for (const call of calls) {
        expect(call.init.method).toBe('GET')
        expect(call.init.cache).toBe('no-store')
      }
    } finally {
      globalThis.fetch = original
    }
  })
})
