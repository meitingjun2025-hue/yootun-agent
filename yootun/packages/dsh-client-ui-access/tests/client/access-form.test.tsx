/**
 * 激活表单真实组件回归（jsdom）：初次加载默认选中、二次验证所选模型消失时
 * 零写入并提示重选、变序仍存在时保留所选 ID、凭据失败文案不被目录错误遮
 * 住、凭据未核实引导重新验证、双击保存单次写入、迟到验证结果废弃。
 * 运行：`pnpm --filter @yootun/dsh-client-ui-access test`（vitest 段）。
 */
import { act } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { AccessForm, type Translate } from '../../src/client/form.tsx'
import type { AccessForms, CredentialsFace, ProviderModelsSection } from '../../src/client/logic.ts'
import { zh, type AccessLocaleKey } from '../../src/client/locales.ts'
import { ACCESS_CREDENTIAL_REF, ACCESS_MODELS_PATH, ACCESS_VALIDATE_PATH } from '../../src/access-constants.ts'
import { click, credentialsOf, defaultForms, fakeForm, flushUntil, mount, stubRoutes, typeInput } from './harness.tsx'

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

/** zh 词典最小插值（镜像官方 `t` 的 `{name}` 替换语义）。 */
const t: Translate = (key: AccessLocaleKey, values?: Record<string, string>) => {
  const text = zh[key]
  if (values === undefined) return text
  return text.replace(/\{(\w+)\}/g, (match, name: string) => (name in values ? String(values[name]) : match))
}

const input = (host: HTMLElement): HTMLInputElement => {
  const element = host.querySelector('#yu-access-key')
  if (!(element instanceof HTMLInputElement)) throw new Error('未找到 Key 输入框')
  return element
}

/** 按可见文案定位按钮。 */
const buttonWithText = (host: HTMLElement, text: string): HTMLButtonElement => {
  const element = [...host.querySelectorAll('button')].find(candidate => candidate.textContent === text)
  if (!(element instanceof HTMLButtonElement)) throw new Error(`未找到按钮: ${text}`)
  return element
}

/** 加载按钮（「获取可用模型」）。 */
const loadButton = (host: HTMLElement): HTMLButtonElement => buttonWithText(host, zh.load)

/** 装配表单：返回宿主与清理。 */
function setupForm(options: {
  forms?: AccessForms
  credentials?: CredentialsFace
  onConfigured?: () => void
}): { host: HTMLDivElement; dispose: () => void } {
  return mount(
    <AccessForm
      forms={options.forms ?? defaultForms()}
      credentials={options.credentials ?? credentialsOf()}
      t={t}
      onboarding
      {...(options.onConfigured !== undefined ? { onConfigured: options.onConfigured } : {})}
    />,
  )
}

/** 输入 Key 并完成一次模型加载（首轮 validate + models 计划已就位）。 */
async function loadFirstRound(host: HTMLDivElement, selectorText: string): Promise<void> {
  typeInput(input(host), 'sk-yootun-test')
  await act(async () => { click(loadButton(host)) })
  await flushUntil(() => host.querySelector('#yu-access-model-value')?.textContent === selectorText, '首次加载完成')
}

it('初次加载成功后默认选中第一项并显示可用模型数（保留正常流程）', async () => {
  stubRoutes({
    [ACCESS_VALIDATE_PATH]: [{ status: 200, body: { valid: true } }],
    [ACCESS_MODELS_PATH]: [{ status: 200, body: { models: [{ id: 'm-alpha', name: 'Alpha' }, { id: 'm-beta', name: 'Beta' }] } }],
  })
  const { host, dispose } = setupForm({})
  typeInput(input(host), 'sk-yootun-test')
  await act(async () => { click(loadButton(host)) })
  await flushUntil(() => host.textContent?.includes(t('modelsLoaded', { count: '2' })) === true, '模型加载完成')
  expect(host.querySelector('#yu-access-model-value')?.textContent).toBe('Alpha (m-alpha)')
  dispose()
})

it('二次验证所选模型消失：零写入、刷新列表、清失效选择、显示重选原因', async () => {
  stubRoutes({
    [ACCESS_VALIDATE_PATH]: [{ status: 200, body: { valid: true } }, { status: 200, body: { valid: true } }],
    [ACCESS_MODELS_PATH]: [
      { status: 200, body: { models: [{ id: 'm-alpha', name: 'Alpha' }, { id: 'm-beta', name: 'Beta' }] } },
      { status: 200, body: { models: [{ id: 'm-beta', name: 'Beta' }] } },
    ],
  })
  const forms = defaultForms()
  const credentials = credentialsOf()
  const { host, dispose } = setupForm({ forms, credentials })
  await loadFirstRound(host, 'Alpha (m-alpha)')
  // 保存触发二次验证：alpha 消失 → 零写入。
  await act(async () => { click(buttonWithText(host, zh.submit)) })
  await flushUntil(() => host.textContent?.includes(zh.modelReselect) === true, '重选提示')
  expect(forms.access.mutations).toHaveLength(0)
  expect(forms.defaultModel.mutations).toHaveLength(0)
  expect(credentials.sets).toBe(0)
  expect(host.querySelector('#yu-access-model-value')?.textContent).toBe(zh.modelPlaceholder)
  dispose()
})

it('二次验证列表变序但所选仍在：保留所选 ID 并完成保存', async () => {
  stubRoutes({
    [ACCESS_VALIDATE_PATH]: [{ status: 200, body: { valid: true } }, { status: 200, body: { valid: true } }],
    [ACCESS_MODELS_PATH]: [
      { status: 200, body: { models: [{ id: 'm-alpha', name: 'Alpha' }, { id: 'm-beta', name: 'Beta' }] } },
      { status: 200, body: { models: [{ id: 'm-beta', name: 'Beta' }, { id: 'm-alpha', name: 'Alpha' }] } },
    ],
  })
  let configured = 0
  const { host, dispose } = setupForm({ onConfigured: () => { configured += 1 } })
  await loadFirstRound(host, 'Alpha (m-alpha)')
  // 保存触发二次验证：变序后 alpha 仍在 → 保留 alpha，不默选第一项（beta）。
  await act(async () => { click(buttonWithText(host, zh.submit)) })
  await flushUntil(() => configured === 1, '保存完成')
  expect(input(host).value).toBe('')
  // 模型分区缺省 → 目录步走兼容分支放行，成功时提示使用内置目录。
  expect(host.textContent?.includes(zh.catalogSyncFailed)).toBe(true)
  dispose()
})

it('凭据保存失败且目录亦未同步时，文案按凭据阶段呈现，不被目录错误遮住', async () => {
  stubRoutes({
    [ACCESS_VALIDATE_PATH]: [{ status: 200, body: { valid: true } }, { status: 200, body: { valid: true } }],
    [ACCESS_MODELS_PATH]: [
      { status: 200, body: { models: [{ id: 'm-gateway', name: 'Gateway' }] } },
      { status: 200, body: { models: [{ id: 'm-gateway', name: 'Gateway' }] } },
    ],
  })
  // provider 现有列表不含所选模型且目录写入被拒；凭据写入也被拒。
  const forms: AccessForms = {
    access: fakeForm({ setupComplete: false, validationVersion: 0, enabledPlugins: [], modelId: '' }),
    defaultModel: fakeForm<{ provider: string; model: string }>({ provider: '', model: '' }),
    models: fakeForm<ProviderModelsSection>({ providers: { yootun: { models: [{ id: 'built-in' }] } } }, false),
  }
  const { host, dispose } = setupForm({
    forms,
    credentials: {
      describe: async () => ({ ok: true, value: {} }),
      set: async () => ({ ok: false }),
      unset: async () => ({ ok: true }),
    },
  })
  await loadFirstRound(host, 'Gateway (m-gateway)')
  await act(async () => { click(buttonWithText(host, zh.submit)) })
  await flushUntil(() => host.textContent?.includes(zh.saveCredentialFailed) === true, '凭据失败文案')
  expect(host.textContent?.includes(zh.modelNotAvailable)).toBe(false)
  dispose()
})

it('凭据写入未核实：显示重新验证引导并出现「继续设置」', async () => {
  stubRoutes({
    [ACCESS_VALIDATE_PATH]: [{ status: 200, body: { valid: true } }, { status: 200, body: { valid: true } }],
    [ACCESS_MODELS_PATH]: [
      { status: 200, body: { models: [{ id: 'm-alpha', name: 'Alpha' }] } },
      { status: 200, body: { models: [{ id: 'm-alpha', name: 'Alpha' }] } },
    ],
  })
  // 响应丢失形态：set 抛错、读回确认凭据存在（unverified——存在不证明是哪一把 Key）。
  const { host, dispose } = setupForm({
    credentials: {
      describe: async () => ({ ok: true, value: { [ACCESS_CREDENTIAL_REF]: { configured: true } } }),
      set: async () => { throw new Error('lost response') },
      unset: async () => ({ ok: true }),
    },
  })
  await loadFirstRound(host, 'Alpha (m-alpha)')
  await act(async () => { click(buttonWithText(host, zh.submit)) })
  await flushUntil(() => host.textContent?.includes(zh.credentialUnverified) === true, '未核实文案')
  // 凭据未核实不得同时声称「部分配置已保存」（无证据）：提示只说明继续时的行为。
  expect(host.textContent?.includes(zh.resumeHint)).toBe(false)
  expect(host.textContent?.includes(zh.resumeHintUnverified)).toBe(true)
  expect([...host.querySelectorAll('button')].some(button => button.textContent === zh.resume)).toBe(true)
  dispose()
})

it('凭据写入被明确拒绝：不显示「部分配置已保存」，引导保留', async () => {
  stubRoutes({
    [ACCESS_VALIDATE_PATH]: [{ status: 200, body: { valid: true } }, { status: 200, body: { valid: true } }],
    [ACCESS_MODELS_PATH]: [
      { status: 200, body: { models: [{ id: 'm-alpha', name: 'Alpha' }] } },
      { status: 200, body: { models: [{ id: 'm-alpha', name: 'Alpha' }] } },
    ],
  })
  // 明确拒绝形态：set 返回 ok:false（凭据未写入，后续步骤未执行）。
  const { host, dispose } = setupForm({
    credentials: {
      describe: async () => ({ ok: true, value: {} }),
      set: async () => ({ ok: false }),
      unset: async () => ({ ok: true }),
    },
  })
  await loadFirstRound(host, 'Alpha (m-alpha)')
  await act(async () => { click(buttonWithText(host, zh.submit)) })
  await flushUntil(() => host.textContent?.includes(zh.saveCredentialFailed) === true, '凭据失败文案')
  expect(host.textContent?.includes(zh.resumeHint)).toBe(false)
  expect(host.textContent?.includes(zh.resumeHintUnverified)).toBe(true)
  expect([...host.querySelectorAll('button')].some(button => button.textContent === zh.resume)).toBe(true)
  dispose()
})

it('凭据已确认写入后默认模型失败：保留「部分配置已保存」引导', async () => {
  stubRoutes({
    [ACCESS_VALIDATE_PATH]: [{ status: 200, body: { valid: true } }, { status: 200, body: { valid: true } }],
    [ACCESS_MODELS_PATH]: [
      { status: 200, body: { models: [{ id: 'm-alpha', name: 'Alpha' }] } },
      { status: 200, body: { models: [{ id: 'm-alpha', name: 'Alpha' }] } },
    ],
  })
  // 凭据写入确认成功（written），默认模型写入被拒——部分保存有据。
  const forms: AccessForms = {
    access: fakeForm({ setupComplete: false, validationVersion: 0, enabledPlugins: [], modelId: '' }),
    defaultModel: fakeForm<{ provider: string; model: string }>({ provider: '', model: '' }, false),
    models: undefined,
  }
  const { host, dispose } = setupForm({ forms, credentials: credentialsOf() })
  await loadFirstRound(host, 'Alpha (m-alpha)')
  await act(async () => { click(buttonWithText(host, zh.submit)) })
  await flushUntil(() => host.textContent?.includes(zh.saveDefaultModelFailed) === true, '默认模型失败文案')
  expect(host.textContent?.includes(zh.resumeHint)).toBe(true)
  expect(host.textContent?.includes(zh.resumeHintUnverified)).toBe(false)
  expect([...host.querySelectorAll('button')].some(button => button.textContent === zh.resume)).toBe(true)
  dispose()
})

it('提交中双击保存只触发一次凭据写入', async () => {
  stubRoutes({
    [ACCESS_VALIDATE_PATH]: [{ status: 200, body: { valid: true } }, { status: 200, body: { valid: true } }],
    [ACCESS_MODELS_PATH]: [
      { status: 200, body: { models: [{ id: 'm-alpha', name: 'Alpha' }] } },
      { status: 200, body: { models: [{ id: 'm-alpha', name: 'Alpha' }] } },
    ],
  })
  let releaseSet: (() => void) | undefined
  const setGate = new Promise<{ ok: boolean }>(resolve => { releaseSet = () => { resolve({ ok: true }) } })
  let sets = 0
  const { host, dispose } = setupForm({
    credentials: {
      describe: async () => ({ ok: true, value: {} }),
      set: async () => { sets += 1; return setGate },
      unset: async () => ({ ok: true }),
    },
  })
  await loadFirstRound(host, 'Alpha (m-alpha)')
  const submit = buttonWithText(host, zh.submit)
  await act(async () => {
    click(submit)
    click(submit)
  })
  releaseSet?.()
  await flushUntil(() => host.textContent?.includes(zh.catalogSyncFailed) === true, '保存完成')
  expect(sets).toBe(1)
  dispose()
})

it('验证期间更改输入后，迟到的旧模型列表不覆盖界面', async () => {
  let releaseValidate: (() => void) | undefined
  const validateGate = new Promise<void>(resolve => { releaseValidate = resolve })
  const modelsSeen: Array<{ status: number; body: unknown }> = [{ status: 200, body: { models: [{ id: 'm-old', name: 'Old' }] } }]
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url === ACCESS_VALIDATE_PATH) {
      await validateGate
      return new Response(JSON.stringify({ valid: true }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (url === ACCESS_MODELS_PATH) {
      const next = modelsSeen.shift()
      if (next === undefined) throw new Error('unexpected models fetch')
      return new Response(JSON.stringify(next.body), { status: next.status, headers: { 'content-type': 'application/json' } })
    }
    throw new Error(`unexpected fetch: ${url}`)
  })
  const { host, dispose } = setupForm({})
  typeInput(input(host), 'sk-yootun-test')
  await act(async () => { click(loadButton(host)) })
  // 在途验证期间更改输入：验证代次推进，迟到结果必须废弃。
  typeInput(input(host), 'sk-yootun-changed')
  releaseValidate?.()
  await flushUntil(() => input(host).value === 'sk-yootun-changed', '输入保持新值')
  for (let i = 0; i < 20; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)) })
  expect(host.querySelector('#yu-access-model-value')?.textContent).toBe(zh.modelPlaceholder)
  expect(host.textContent?.includes(t('modelsLoaded', { count: '1' }))).toBe(false)
  expect(host.textContent?.includes(zh.modelError)).toBe(false)
  dispose()
})
