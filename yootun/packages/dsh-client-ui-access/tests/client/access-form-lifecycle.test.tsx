/**
 * 激活表单生命周期回归（jsdom + React act）：验证尚未完成就卸载时，在途结
 * 果不再驱动凭据/授权写入与宿主回调；设置区块换 Key 成功但目录未同步时，
 * 准确提示保留在区块仍可见的区域。
 * 运行：`pnpm --filter @yootun/dsh-client-ui-access test`（vitest 段）。
 */
import { act } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { AccessForm } from '../../src/client/form.tsx'
import { AccessSection } from '../../src/client/section.tsx'
import { zh, type AccessLocaleKey } from '../../src/client/locales.ts'
import { ACCESS_AGENT_STATUS_PATH, ACCESS_MODELS_PATH, ACCESS_VALIDATE_PATH } from '../../src/access-constants.ts'
import { click, credentialsOf, defaultForms, fakeForm, mount, typeInput } from './harness.tsx'
import type { ProviderModelsSection } from '../../src/client/logic.ts'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { SettingsPathOpView } from '@deepseek-ai/dsh-api-remotes/client'

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

/** zh 词典最小插值（镜像官方 `t` 的 `{name}` 替换语义）。 */
const t = (key: AccessLocaleKey, values?: Record<string, string>): string => {
  const text = zh[key]
  if (values === undefined) return text
  return text.replace(/\{(\w+)\}/g, (match, name: string) => (name in values ? String(values[name]) : match))
}

const keyInput = (host: HTMLElement): HTMLInputElement => {
  const element = host.querySelector('#yu-access-key')
  if (!(element instanceof HTMLInputElement)) throw new Error('未找到 Key 输入框')
  return element
}

/** 按可见文案定位按钮并原生点击（act 内冲刷状态更新）。 */
const press = async (host: HTMLElement, text: string): Promise<void> => {
  const button = [...host.querySelectorAll('button')].find(item => item.textContent === text)
  if (!(button instanceof HTMLButtonElement)) throw new Error(`未找到按钮: ${text}`)
  await act(async () => { click(button) })
}

/**
 * 同源路由替身：agent-status 与 validate 即答，models 第一次即答、第二次等
 * gate 放行（挂起二次验证，制造「验证尚未完成」窗口）。
 */
function stubSuspendedSecondRead(gate: Promise<void>): () => number {
  let reads = 0
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url === ACCESS_AGENT_STATUS_PATH) return Response.json({ status: 'ok', state: 'connected', attempt: 0, count: 3 })
    if (url === ACCESS_VALIDATE_PATH) return Response.json({ valid: true })
    if (url !== ACCESS_MODELS_PATH) throw new Error('意外路由')
    reads += 1
    if (reads === 2) await gate
    return Response.json({ models: [{ id: 'alpha', name: 'Alpha' }, { id: 'beta', name: 'Beta' }] })
  })
  return () => reads
}

/** 托管分区静态快照（含 alpha）、目录写入被拒的模型分区替身（保留写入录制）。 */
function refusedCatalogForm(): ConfigForm<ProviderModelsSection> & { mutations: SettingsPathOpView[][] } {
  return fakeForm<ProviderModelsSection>({ providers: { yootun: { models: [{ id: 'alpha' }] } } }, false)
}

it('验证尚未完成就卸载：在途结果不触发凭据/授权写入与宿主回调', async () => {
  let releaseReads: (() => void) | undefined
  const gate = new Promise<void>(resolve => { releaseReads = resolve })
  const readCount = stubSuspendedSecondRead(gate)
  const forms = { ...defaultForms(), models: refusedCatalogForm() }
  const credentials = credentialsOf()
  const configured = vi.fn()
  const settled = vi.fn()
  const { host, dispose } = mount(
    <AccessForm forms={forms} credentials={credentials} t={t} onboarding onConfigured={configured} onSettled={settled} />,
  )
  await act(async () => { typeInput(keyInput(host), 'synthetic') })
  await press(host, zh.load)
  await press(host, zh.submit)
  expect(readCount()).toBe(2)
  dispose()
  await act(async () => { releaseReads?.() })
  expect({
    credentials: credentials.sets,
    access: forms.access.mutations.length,
    configured: configured.mock.calls.length,
    settled: settled.mock.calls.length,
  }).toEqual({ credentials: 0, access: 0, configured: 0, settled: 0 })
})

it('换 Key 成功但目录未同步：表单收起后设置区块保留准确提示', async () => {
  let releaseReads: (() => void) | undefined
  const gate = new Promise<void>(resolve => { releaseReads = resolve })
  const readCount = stubSuspendedSecondRead(gate)
  const models = refusedCatalogForm()
  const forms = { ...defaultForms(), models }
  const { host, dispose } = mount(<AccessSection forms={forms} credentials={credentialsOf()} t={t} />)
  await press(host, zh.changeKey)
  await act(async () => { typeInput(keyInput(host), 'synthetic') })
  await press(host, zh.load)
  await press(host, zh.submit)
  expect(readCount()).toBe(2)
  await act(async () => { releaseReads?.() })
  const text = host.textContent ?? ''
  dispose()
  expect(models.mutations).toHaveLength(1)
  expect(forms.access.mutations).toHaveLength(1)
  expect(text).toContain(zh.catalogSyncFailed)
})
