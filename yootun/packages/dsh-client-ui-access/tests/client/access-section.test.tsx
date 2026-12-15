/**
 * 设置页激活管理区块真实组件回归（jsdom）：激活状态三态行、移除流程先撤授
 * 权后删凭据（撤授权被拒不触碰凭据）、移除成功收起确认区、更换 Key 展开表
 * 单、智能体工具行经同源路由取状态。
 * 运行：`pnpm --filter @yootun/dsh-client-ui-access test`（vitest 段）。
 */
import { act } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { AccessSection, type AccessSectionProps } from '../../src/client/section.tsx'
import type { Translate } from '../../src/client/form.tsx'
import { zh, type AccessLocaleKey } from '../../src/client/locales.ts'
import { ACCESS_AGENT_STATUS_PATH, ACCESS_CREDENTIAL_REF, VALIDATION_VERSION } from '../../src/access-constants.ts'
import { click, credentialsOf, fakeForm, flushUntil, mount, stubRoutes, typeInput } from './harness.tsx'
import type { AccessForms, AccessSettings } from '../../src/client/logic.ts'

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

/** 授权分区就绪替身的已激活值。 */
function accessValue(modelId = 'm-1'): AccessSettings {
  return { setupComplete: true, validationVersion: Number(VALIDATION_VERSION), enabledPlugins: [], modelId }
}

/** 按可见文案定位按钮。 */
const buttonWithText = (host: HTMLElement, text: string): HTMLButtonElement => {
  const element = [...host.querySelectorAll('button')].find(candidate => candidate.textContent === text)
  if (!(element instanceof HTMLButtonElement)) throw new Error(`未找到按钮: ${text}`)
  return element
}

/** 装配区块：智能体工具路由给一条 connected 应答（该行不是被测面）。 */
function setupSection(props: {
  forms: AccessForms
  credentials: AccessSectionProps['credentials']
}): { host: HTMLDivElement; dispose: () => void } {
  stubRoutes({ [ACCESS_AGENT_STATUS_PATH]: [{ status: 200, body: { status: 'ok', state: 'connected', attempt: 0, count: 3 } }] })
  return mount(<AccessSection forms={props.forms} credentials={props.credentials} t={t} />)
}

/** 等待状态行落定（凭据探测异步完成）。 */
async function waitForStatus(host: HTMLDivElement, text: string): Promise<void> {
  await flushUntil(() => host.textContent?.includes(text) === true, `状态行显示 ${text}`)
}

it('授权与凭据均就绪时显示「已激活」与当前模型', async () => {
  const { host, dispose } = setupSection({
    forms: {
      access: fakeForm<AccessSettings>(accessValue()),
      defaultModel: fakeForm<{ provider: string; model: string }>({ provider: '', model: '' }),
      models: undefined,
    },
    credentials: credentialsOf(),
  })
  await waitForStatus(host, t('statusActive', { model: 'm-1' }))
  expect(host.textContent?.includes(t('agent.connected', { count: '3' }))).toBe(true)
  dispose()
})

it('凭据未配置时显示「未激活」（已知输入 fail-closed）', async () => {
  const { host, dispose } = setupSection({
    forms: {
      access: fakeForm<AccessSettings>(accessValue()),
      defaultModel: fakeForm<{ provider: string; model: string }>({ provider: '', model: '' }),
      models: undefined,
    },
    credentials: {
      describe: async () => ({ ok: true, value: { [ACCESS_CREDENTIAL_REF]: { configured: false } } }),
      set: async () => ({ ok: true }),
      unset: async () => ({ ok: true }),
    },
  })
  await waitForStatus(host, zh.statusInactive)
  dispose()
})

for (const phase of ['waiting', 'missing', 'refused', 'unreachable'] as const) {
  it(`凭据探测${phase === 'waiting' ? '挂起' : phase === 'missing' ? '缺目标' : phase === 'refused' ? '被拒' : '异常'}时显示「未核实」而非未激活`, async () => {
    const gate = Promise.withResolvers<void>()
    const { host, dispose } = setupSection({
      forms: {
        access: fakeForm<AccessSettings>(accessValue()),
        defaultModel: fakeForm<{ provider: string; model: string }>({ provider: '', model: '' }),
        models: undefined,
      },
      credentials: {
        describe: async () => {
          await gate.promise
          if (phase === 'unreachable') throw new Error('seam offline')
          if (phase === 'refused') return { ok: false, value: { [ACCESS_CREDENTIAL_REF]: { configured: true } } }
          if (phase === 'missing') return { ok: true, value: {} }
          return { ok: true, value: { [ACCESS_CREDENTIAL_REF]: { configured: true } } }
        },
        set: async () => ({ ok: true }),
        unset: async () => ({ ok: true }),
      },
    })
    // 挂起态在放行前断言；其余三态放行后由探测回包落定为「未核实」。
    if (phase === 'waiting') {
      expect(host.textContent?.includes(zh.statusUnknown)).toBe(true)
      expect(host.textContent?.includes(zh.statusInactive)).toBe(false)
    } else {
      await act(async () => { gate.resolve() })
      await waitForStatus(host, zh.statusUnknown)
    }
    dispose()
    gate.resolve()
  })
}

it('授权分区不再提供（unavailable）时显示「激活状态未核实」', async () => {
  const { host, dispose } = setupSection({
    forms: {
      access: fakeForm<AccessSettings>(accessValue(), true, 'unavailable'),
      defaultModel: fakeForm<{ provider: string; model: string }>({ provider: '', model: '' }),
      models: undefined,
    },
    credentials: credentialsOf(),
  })
  await waitForStatus(host, zh.statusUnknown)
  dispose()
})

it('移除撤授权被拒：显示移除失败、不删除凭据、确认区保留', async () => {
  const access = fakeForm<AccessSettings>(accessValue(), false)
  const credentials = credentialsOf()
  const { host, dispose } = setupSection({
    forms: {
      access,
      defaultModel: fakeForm<{ provider: string; model: string }>({ provider: '', model: '' }),
      models: undefined,
    },
    credentials,
  })
  await waitForStatus(host, t('statusActive', { model: 'm-1' }))
  await act(async () => { click(buttonWithText(host, zh.remove)) })
  await act(async () => { click(buttonWithText(host, zh.confirmRemove)) })
  await flushUntil(() => host.textContent?.includes(zh.removeError) === true, '移除失败文案')
  // 撤授权被拒不得进入删除凭据步；只有撤授权一次写入。
  expect(credentials.unsets).toBe(0)
  expect(access.mutations).toHaveLength(1)
  expect(buttonWithText(host, zh.confirmRemove).disabled).toBe(false)
  dispose()
})

it('移除成功：撤授权与删凭据都执行，确认区收起', async () => {
  const access = fakeForm<AccessSettings>(accessValue())
  const credentials = credentialsOf()
  const { host, dispose } = setupSection({
    forms: {
      access,
      defaultModel: fakeForm<{ provider: string; model: string }>({ provider: '', model: '' }),
      models: undefined,
    },
    credentials,
  })
  await waitForStatus(host, t('statusActive', { model: 'm-1' }))
  await act(async () => { click(buttonWithText(host, zh.remove)) })
  await act(async () => { click(buttonWithText(host, zh.confirmRemove)) })
  await flushUntil(() => [...host.querySelectorAll('button')].every(button => button.textContent !== zh.confirmRemove), '确认区收起')
  expect(credentials.unsets).toBe(1)
  expect(access.mutations[0]?.map(op => op.path)).toEqual([['setupComplete'], ['validationVersion'], ['modelId']])
  expect(buttonWithText(host, zh.remove).disabled).toBe(false)
  dispose()
})

it('「更换 Key」展开门禁同款表单', async () => {
  const { host, dispose } = setupSection({
    forms: {
      access: fakeForm<AccessSettings>(accessValue()),
      defaultModel: fakeForm<{ provider: string; model: string }>({ provider: '', model: '' }),
      models: undefined,
    },
    credentials: credentialsOf(),
  })
  await waitForStatus(host, t('statusActive', { model: 'm-1' }))
  await act(async () => { click(buttonWithText(host, zh.changeKey)) })
  expect(host.querySelector('#yu-access-key')).not.toBeNull()
  // 表单内输入 Key 不落盘（组件受控值只进内存，此处验证控件可用）。
  const keyInput = host.querySelector('#yu-access-key')
  if (!(keyInput instanceof HTMLInputElement)) throw new Error('未找到 Key 输入框')
  typeInput(keyInput, 'sk-retype')
  expect(keyInput.value).toBe('sk-retype')
  dispose()
})
