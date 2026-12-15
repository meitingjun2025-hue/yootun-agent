/**
 * client 组件回归的共享装配（jsdom + React 19 act）：宿主挂载/卸载、原生事件
 * 触发（React 19 无 react-dom/test-utils 的 fireEvent）、异步状态冲刷、快照
 * 静态的 ConfigForm 替身、凭证 seam 替身、同源路由队列替身。
 * @module
 */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { vi } from 'vitest'
import type { ConfigForm, ConfigFormSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { SettingsPathOpView } from '@deepseek-ai/dsh-api-remotes/client'
import type { AccessSettings, CredentialsFace, ProviderModelsSection } from '../../src/client/logic.ts'
import { ACCESS_CREDENTIAL_REF } from '../../src/access-constants.ts'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/** 挂载一个元素到 body 宿主；dispose 卸载并清理宿主。 */
export function mount(element: React.ReactNode): { host: HTMLDivElement; dispose: () => void } {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root: Root = createRoot(host)
  act(() => { root.render(element) })
  return { host, dispose: () => { act(() => { root.unmount() }) } }
}

/** React 受控输入的原生赋值 + input 事件（受控组件经原型 setter 赋值才识别变化）。 */
export function typeInput(element: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
  setter?.call(element, value)
  element.dispatchEvent(new Event('input', { bubbles: true }))
}

/** 原生 click（冒泡至 React root 的委托监听）。 */
export function click(element: HTMLElement): void {
  element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
}

/** 循环刷新微任务直至断言条件成立；超时按描述报错（异步状态更新都在 act 内冲刷）。 */
export async function flushUntil(predicate: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)) })
  }
  throw new Error(`等待超时: ${what}`)
}

/** 快照静态、录制 mutate 的 ConfigForm 测试替身（快照单引用——useSyncExternalStore 要求引用稳定）。 */
export function fakeForm<T>(
  value: T | undefined, mutateResult: boolean | 'reject' = true,
  status: ConfigFormSnapshot<T>['status'] = value === undefined ? 'unavailable' : 'ready',
): ConfigForm<T> & { mutations: SettingsPathOpView[][] } {
  const mutations: SettingsPathOpView[][] = []
  const snap: ConfigFormSnapshot<T> = { status, value, base: undefined, user: undefined, revision: 1, writable: true }
  return {
    mutations,
    getSnapshot: () => snap,
    subscribe: () => () => undefined,
    mutate: async ops => {
      mutations.push([...ops])
      if (mutateResult === 'reject') throw new Error('settings transport failed')
      return mutateResult
    },
    set: async () => mutateResult === true,
    unset: async () => mutateResult === true,
  }
}

/** 全成功的凭证 seam 替身（带调用计数）；失败形态由用例内联覆盖。 */
export function credentialsOf(): CredentialsFace & { sets: number; unsets: number } {
  const seam = {
    sets: 0,
    unsets: 0,
    describe: async (): Promise<{ ok: boolean; value?: Record<string, { configured: boolean }> }> =>
      ({ ok: true, value: { [ACCESS_CREDENTIAL_REF]: { configured: true } } }),
    set: async (): Promise<{ ok: boolean }> => { seam.sets += 1; return { ok: true } },
    unset: async (): Promise<{ ok: boolean }> => { seam.unsets += 1; return { ok: true } },
  }
  return seam
}

/** 同源路由队列替身：每条路径按序消费计划响应，未计划的请求直接抛错。 */
export function stubRoutes(plan: Record<string, Array<{ status: number; body: unknown }>>): void {
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const next = plan[url]?.shift()
    if (next === undefined) throw new Error(`unexpected fetch: ${url}`)
    return new Response(JSON.stringify(next.body), { status: next.status, headers: { 'content-type': 'application/json' } })
  })
}

/** 表单默认装配：access / defaultModel 可提交替身（保留调用计数），模型分区缺省（目录走兼容分支）。 */
export function defaultForms(): {
  access: ConfigForm<AccessSettings> & { mutations: SettingsPathOpView[][] }
  defaultModel: ConfigForm<{ provider: string; model: string }> & { mutations: SettingsPathOpView[][] }
  models: ConfigForm<ProviderModelsSection> | undefined
} {
  return {
    access: fakeForm<AccessSettings>({ setupComplete: false, validationVersion: 0, enabledPlugins: [], modelId: '' }),
    defaultModel: fakeForm<{ provider: string; model: string }>({ provider: '', model: '' }),
    models: undefined,
  }
}
