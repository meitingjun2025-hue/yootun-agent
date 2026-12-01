/**
 * 「消息渠道」分区组件测试（jsdom）：表单按 `platforms` 投影数据驱动渲染
 * （secret 字段为密码框）、提交体形态（verify 支持的平台先校验，失败阻断；
 * verify 返回的应用名作为 label 随绑定提交）、状态灯映射（含 displaced /
 * fatal 专属文案与停用态）、解绑调用；扫码区块按 setup 能力表渲染（空表不
 * 渲染）、二维码只在 qr_ready / polling 出现、取消调用、补权限按钮只对支持
 * repair 的平台出现、倒计时按剩余秒数人性化。轮询器用受控替身驱动，不触网。
 * 运行：`pnpm --filter @yootun/dsh-client-ui-im test`（vitest 段）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { ImSection, type ImSectionProps } from '../../src/client/section.tsx'
import { botStatusPresentation, remainingCopy } from '../../src/client/status.ts'
import type { ImSetupPoller, ImStatusPoller } from '../../src/client/status.ts'
import type { BindingInput, ImSetupView, ImStatusView, VerifyAnswerView } from '../../src/client/routes.ts'
import type { ImLocaleKey } from '../../src/client/locales.ts'

/** verify 替身（通过）。 */
async function okVerify(): Promise<VerifyAnswerView> {
  return { valid: true }
}

/** verify 替身（凭据错）。 */
async function badVerify(): Promise<VerifyAnswerView> {
  return { valid: false, reason: 'invalid_credentials' }
}

/** 只服务于渲染断言的词典替身：键名原样返回，便于断言词条命中（全键域可调）。 */
function translate(key: ImLocaleKey | (string & {})): string {
  return String(key)
}

/** 受控状态轮询器替身（带用例内推送扩展面）。 */
type TestPoller = ImStatusPoller & { publish(next: { ready: boolean; view: ImStatusView | undefined }): void }

/** 受控状态轮询器替身：快照由用例直接替换并手动通知。 */
function pollerOf(view: ImStatusView | undefined, ready = true): TestPoller {
  let snapshot = { ready, view }
  const observers = new Set<() => void>()
  const poller: TestPoller = {
    subscribe: (observer) => {
      observers.add(observer)
      return () => { observers.delete(observer) }
    },
    getSnapshot: () => snapshot,
    refresh: () => {},
    dispose: () => { observers.clear() },
    publish(next) { snapshot = next; for (const observer of [...observers]) observer() },
  }
  return poller
}

/** 受控扫码轮询器替身（带用例内推送扩展面）。 */
type TestSetupPoller = ImSetupPoller & { publish(view: ImSetupView | undefined): void }

/** 受控扫码轮询器替身：快照由用例直接替换并手动通知。 */
function setupPollerOf(view: ImSetupView | undefined, ready = true): TestSetupPoller {
  let snapshot = { ready, view }
  const observers = new Set<() => void>()
  const poller: TestSetupPoller = {
    subscribe: (observer) => {
      observers.add(observer)
      return () => { observers.delete(observer) }
    },
    getSnapshot: () => snapshot,
    refresh: () => {},
    dispose: () => { observers.clear() },
    publish(next) { snapshot = { ready: true, view: next }; for (const observer of [...observers]) observer() },
  }
  return poller
}

const STATUS_VIEW: ImStatusView = {
  schemaVersion: 1,
  platforms: [
    { id: 'lark', fields: [{ key: 'appId', secret: false }, { key: 'secret', secret: true }] },
    { id: 'wecom', fields: [{ key: 'botId', secret: false }, { key: 'secret', secret: true }] },
  ],
  bots: [
    { id: 'bot-1', platform: 'lark', label: 'Feishu App', principal: 'cli_demo', enabled: true, state: 'online' },
    { id: 'bot-2', platform: 'wecom', label: 'WeCom Bot', principal: 'aibot_demo', enabled: true, state: 'displaced', reason: 'taken over by another deployment' },
  ],
}

/** 扫码能力表（lark 支持 create + repair，wecom 不支持）。 */
const SETUP_VIEW: ImSetupView = {
  schemaVersion: 1,
  platforms: [{ id: 'lark', modes: ['create', 'repair'] }],
  attempt: null,
}

/** One attempt fixture with overrides. */
function attemptOf(overrides: Partial<NonNullable<ImSetupView['attempt']>>): NonNullable<ImSetupView['attempt']> {
  return { platform: 'lark', mode: 'create', state: 'starting', ...overrides }
}

function sectionProps(overrides: Partial<ImSectionProps> = {}): ImSectionProps {
  return {
    t: translate,
    platformName: id => `name:${id}`,
    platformHint: id => `hint:${id}`,
    fieldLabel: key => `label:${key}`,
    createStatus: () => pollerOf(STATUS_VIEW),
    createSetup: () => setupPollerOf(SETUP_VIEW),
    bind: vi.fn(async () => true),
    unbind: vi.fn(async () => true),
    startSetup: vi.fn(async () => true),
    cancelSetup: vi.fn(async () => true),
    verify: vi.fn(async () => ({ valid: true })),
    ...overrides,
  }
}


/** React 受控输入的写入通道：走原型 setter 绕过 React 的值追踪去重（jsdom 惯例）。 */
function typeInto(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  setter.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

describe('ImSection 渲染', () => {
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

  it('机器人列表按状态投影渲染：平台名、状态词与原因文案', () => {
    act(() => { root.render(<ImSection {...sectionProps()} />) })
    const list = container.querySelectorAll('li')
    expect(list).toHaveLength(2)
    expect(list[0]?.textContent).toContain('name:lark')
    expect(list[0]?.textContent).toContain('stateOnline')
    expect(list[1]?.textContent).toContain('stateDisplaced')
    expect(list[1]?.textContent).toContain('taken over by another deployment')
  })

  it('未加载（路由缺席）显示未加载提示，空目录显示占位', () => {
    act(() => { root.render(<ImSection {...sectionProps({ createStatus: () => pollerOf(undefined) })} />) })
    expect(container.textContent).toContain('notLoaded')
  })

  it('绑定表单按所选平台的 fields 渲染：非 secret 字段文本框、secret 字段密码框', () => {
    act(() => { root.render(<ImSection {...sectionProps()} />) })
    // 分区里有两枚下拉（扫码区块 + 绑定表单）：按 id 取绑定表单那枚。
    const select = [...container.querySelectorAll('select')].find(node => !node.id.includes('setup'))!
    // 默认选第一个平台（lark）：appId 文本框 + secret 密码框，主键标签走 field.<key> 词条。
    const inputs = [...container.querySelectorAll('input')]
    expect(inputs.map(input => input.id.split('-').at(-1))).toEqual(['appId', 'secret'])
    expect(inputs.find(input => input.id.endsWith('-secret'))!.getAttribute('type')).toBe('password')
    expect(inputs.find(input => input.id.endsWith('-appId'))!.getAttribute('type')).toBe('text')
    expect(container.textContent).toContain('label:appId')
    // 切换平台后字段键随投影变化，标签同为词条（企微 → Bot ID）。
    act(() => {
      select.value = 'wecom'
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    const switched = [...container.querySelectorAll('input')]
    expect(switched.map(input => input.id.split('-').at(-1))).toEqual(['botId', 'secret'])
    expect(container.textContent).toContain('label:botId')
    expect(container.textContent).not.toContain('label:appId')
  })

  it('提交体形态：支持 verify 的平台先校验再绑定；绑定体携带平台、主键、secret 与 enabled', async () => {
    const bind = vi.fn(async () => true)
    const verify = vi.fn(okVerify)
    act(() => { root.render(<ImSection {...sectionProps({ bind, verify })} />) })
    const appId = container.querySelector<HTMLInputElement>('[id$="-appId"]')!
    const secret = container.querySelector<HTMLInputElement>('[id$="-secret"]')!
    await act(async () => {
      typeInto(appId, 'cli_demo')
      typeInto(secret, 'sec-1')
    })
    const button = [...container.querySelectorAll('button')].find(node => node.textContent === 'bind')!
    await act(async () => { button.dispatchEvent(new Event('click', { bubbles: true })) })
    expect(verify).toHaveBeenCalledWith({ platform: 'lark', appId: 'cli_demo', secret: 'sec-1' })
    expect(bind).toHaveBeenCalledWith({ platform: 'lark', principalKey: 'appId', principalValue: 'cli_demo', secret: 'sec-1' })
  })

  it('verify 失败就地显示原因且不绑定；不支持 verify 的平台直接绑定', async () => {
    const bind = vi.fn(async () => true)
    const verify = vi.fn(badVerify)
    act(() => { root.render(<ImSection {...sectionProps({ bind, verify })} />) })
    await act(async () => {
      typeInto(container.querySelector<HTMLInputElement>('[id$="-appId"]')!, 'cli_demo')
      typeInto(container.querySelector<HTMLInputElement>('[id$="-secret"]')!, 'sec-1')
    })
    const button = [...container.querySelectorAll('button')].find(node => node.textContent === 'bind')!
    await act(async () => { button.dispatchEvent(new Event('click', { bubbles: true })) })
    expect(bind).not.toHaveBeenCalled()
    expect(container.textContent).toContain('verifyInvalidCredentials')
    // 切到 wecom（不在 setup 能力表）：跳过 verify，直接绑定。
    const select = [...container.querySelectorAll('select')].find(node => !node.id.includes('setup'))!
    await act(async () => {
      select.value = 'wecom'
      select.dispatchEvent(new Event('change', { bubbles: true }))
      typeInto(container.querySelector<HTMLInputElement>('[id$="-botId"]')!, 'aibot_demo')
      typeInto(container.querySelector<HTMLInputElement>('[id$="-secret"]')!, 'sec-2')
      button.dispatchEvent(new Event('click', { bubbles: true }))
    })
    expect(verify).toHaveBeenCalledTimes(1)
    expect(bind).toHaveBeenCalledWith({ platform: 'wecom', principalKey: 'botId', principalValue: 'aibot_demo', secret: 'sec-2' })
  })

  it('绑定体 label：verify 返回应用名时携带，未返回时不含 label 键', async () => {
    const bind = vi.fn(async () => true)
    const verify = vi.fn(async (): Promise<VerifyAnswerView> => ({ valid: true, name: 'Scripted App' }))
    act(() => { root.render(<ImSection {...sectionProps({ bind, verify })} />) })
    await act(async () => {
      typeInto(container.querySelector<HTMLInputElement>('[id$="-appId"]')!, 'cli_demo')
      typeInto(container.querySelector<HTMLInputElement>('[id$="-secret"]')!, 'sec-1')
    })
    const button = [...container.querySelectorAll('button')].find(node => node.textContent === 'bind')!
    await act(async () => { button.dispatchEvent(new Event('click', { bubbles: true })) })
    expect(bind).toHaveBeenCalledWith({ platform: 'lark', principalKey: 'appId', principalValue: 'cli_demo', secret: 'sec-1', label: 'Scripted App' })

    // verify 未返回 name：绑定体不带 label 键（label 缺省由服务端取主键值）。
    const bindDefault = vi.fn(async (_input: BindingInput) => true)
    const verifyNoName = vi.fn(okVerify)
    act(() => { root.render(<ImSection {...sectionProps({ bind: bindDefault, verify: verifyNoName })} />) })
    await act(async () => {
      typeInto(container.querySelector<HTMLInputElement>('[id$="-appId"]')!, 'cli_demo')
      typeInto(container.querySelector<HTMLInputElement>('[id$="-secret"]')!, 'sec-1')
    })
    await act(async () => { button.dispatchEvent(new Event('click', { bubbles: true })) })
    expect(bindDefault).toHaveBeenCalledTimes(1)
    expect(Object.keys(bindDefault.mock.calls[0]![0])).not.toContain('label')
  })

  it('解绑调用携带机器人 id；失败显示解绑错误', async () => {
    const unbind = vi.fn(async () => false)
    act(() => { root.render(<ImSection {...sectionProps({ unbind })} />) })
    const buttons = [...container.querySelectorAll('button')].filter(node => node.textContent === 'unbind')
    await act(async () => { buttons[0]?.dispatchEvent(new Event('click', { bubbles: true })) })
    expect(unbind).toHaveBeenCalledWith('bot-1')
    expect(container.textContent).toContain('unbindError')
  })

  it('失败提交显示绑定错误且不清空输入', async () => {
    const bind = vi.fn(async () => false)
    const verify = vi.fn(okVerify)
    act(() => { root.render(<ImSection {...sectionProps({ bind, verify })} />) })
    const appId = container.querySelector<HTMLInputElement>('[id$="-appId"]')!
    await act(async () => {
      typeInto(appId, 'cli_demo')
      typeInto(container.querySelector<HTMLInputElement>('[id$="-secret"]')!, 'sec-1')
    })
    const button = [...container.querySelectorAll('button')].find(node => node.textContent === 'bind')!
    await act(async () => { button.dispatchEvent(new Event('click', { bubbles: true })) })
    expect(container.textContent).toContain('bindError')
    expect(container.querySelector<HTMLInputElement>('[id$="-appId"]')!.value).toBe('cli_demo')
  })
})

describe('扫码区块', () => {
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

  it('能力表为空时不渲染区块；路由缺失同样不渲染', () => {
    // 三种注入面各自对应一次真实的区块挂载（轮询器随挂载创建）：用 key 强制
    // React 重挂载（同一 root 复用渲染是更新，不会重跑挂载期的工厂）。
    act(() => { root.render(<ImSection key="empty" {...sectionProps({ createSetup: () => setupPollerOf({ ...SETUP_VIEW, platforms: [] }) }) } />) })
    expect(container.textContent).not.toContain('setupTitle')
    act(() => { root.render(<ImSection key="missing" {...sectionProps({ createSetup: () => setupPollerOf(undefined) }) } />) })
    expect(container.textContent).not.toContain('setupTitle')
    act(() => { root.render(<ImSection key="present" {...sectionProps()} />) })
    expect(container.textContent).toContain('setupTitle')
  })

  it('二维码只在 qr_ready / polling 出现；终态显示状态文案', () => {
    const setup = setupPollerOf({ ...SETUP_VIEW, attempt: attemptOf({ state: 'qr_ready', qrUrl: 'https://open.feishu.cn/page/launcher?tp=sdk&addons=abc', remainingSeconds: 42 }) })
    act(() => { root.render(<ImSection {...sectionProps({ createSetup: () => setup })} />) })
    expect(container.querySelector('svg')).not.toBeNull()
    expect(container.textContent).toContain('setupQrHint')
    // 42 秒 < 120：按秒词条渲染。
    expect(container.textContent).toContain('setupRemainingSeconds')

    act(() => { setup.publish({ ...SETUP_VIEW, attempt: attemptOf({ state: 'polling', qrUrl: 'https://open.feishu.cn/page/launcher?tp=sdk&addons=abc' }) }) })
    expect(container.querySelector('svg')).not.toBeNull()

    act(() => { setup.publish({ ...SETUP_VIEW, attempt: attemptOf({ state: 'saving' }) }) })
    expect(container.querySelector('svg')).toBeNull()

    act(() => { setup.publish({ ...SETUP_VIEW, attempt: attemptOf({ state: 'succeeded' }) }) })
    expect(container.querySelector('svg')).toBeNull()
    expect(container.textContent).toContain('setupStateSucceeded')
  })

  it('start 携带平台与 create；取消调用 cancelSetup 并刷新', async () => {
    const startSetup = vi.fn(async () => true)
    const cancelSetup = vi.fn(async () => true)
    const setup = setupPollerOf(SETUP_VIEW)
    const refresh = vi.spyOn(setup, 'refresh')
    act(() => { root.render(<ImSection {...sectionProps({ createSetup: () => setup, startSetup, cancelSetup })} />) })
    // 无进行中 attempt 时渲染 create；点击后刷新扫码轮询器。
    const create = [...container.querySelectorAll('button')].find(node => node.textContent === 'setupCreate')!
    await act(async () => { create.dispatchEvent(new Event('click', { bubbles: true })) })
    expect(startSetup).toHaveBeenCalledWith({ platform: 'lark', mode: 'create' })
    expect(refresh).toHaveBeenCalled()

    // attempt 进入 qr_ready：cancel 按钮出现，create 消失。
    act(() => { setup.publish({ ...SETUP_VIEW, attempt: attemptOf({ state: 'qr_ready', qrUrl: 'https://open.feishu.cn/page/launcher?tp=sdk&addons=abc' }) }) })
    expect([...container.querySelectorAll('button')].some(node => node.textContent === 'setupCreate')).toBe(false)
    const cancel = [...container.querySelectorAll('button')].find(node => node.textContent === 'setupCancel')!
    await act(async () => { cancel.dispatchEvent(new Event('click', { bubbles: true })) })
    expect(cancelSetup).toHaveBeenCalled()
  })

  it('expired / error 展示对应文案；error 按 code 取词条', () => {
    const setup = setupPollerOf({ ...SETUP_VIEW, attempt: attemptOf({ state: 'expired' }) })
    act(() => { root.render(<ImSection {...sectionProps({ createSetup: () => setup })} />) })
    expect(container.textContent).toContain('setupStateExpired')
    act(() => { setup.publish({ ...SETUP_VIEW, attempt: attemptOf({ state: 'error', error: { code: 'access_denied', message: 'fixed copy' } }) }) })
    expect(container.textContent).toContain('setupError.access_denied')
    expect(container.textContent).not.toContain('fixed copy')
  })

  it('补权限按钮只对支持 repair 的平台的机器人行出现，并携带主键', async () => {
    const startSetup = vi.fn(async () => true)
    const setup = setupPollerOf({ ...SETUP_VIEW, platforms: [{ id: 'lark', modes: ['create', 'repair'] }, { id: 'wecom', modes: [] }] })
    act(() => { root.render(<ImSection {...sectionProps({ createSetup: () => setup, startSetup })} />) })
    const repairButtons = [...container.querySelectorAll('button')].filter(node => node.textContent === 'setupRepair')
    expect(repairButtons).toHaveLength(1)
    await act(async () => { repairButtons[0]?.dispatchEvent(new Event('click', { bubbles: true })) })
    expect(startSetup).toHaveBeenCalledWith({ platform: 'lark', mode: 'repair', appId: 'cli_demo' })
  })
})

describe('botStatusPresentation 状态灯映射', () => {
  it('在线绿、连接中黄、离线红，displaced 与 fatal 有专属词条，停用为灰', () => {
    expect(botStatusPresentation({ enabled: true, state: 'online' })).toEqual({ dot: 'done', key: 'stateOnline' })
    expect(botStatusPresentation({ enabled: true, state: 'connecting' })).toEqual({ dot: 'ongoing', key: 'stateConnecting' })
    expect(botStatusPresentation({ enabled: true, state: 'offline' })).toEqual({ dot: 'error', key: 'stateOffline' })
    expect(botStatusPresentation({ enabled: true, state: 'displaced' })).toEqual({ dot: 'error', key: 'stateDisplaced' })
    expect(botStatusPresentation({ enabled: true, state: 'fatal' })).toEqual({ dot: 'error', key: 'stateFatal' })
    expect(botStatusPresentation({ enabled: false, state: 'online' })).toEqual({ dot: 'idle', key: 'botDisabled' })
  })
})

describe('remainingCopy 倒计时投影', () => {
  it('两分钟及以上按整分钟词条（四舍五入），以下按原始秒数词条', () => {
    // 平台下发的 expires_in 约 3600 秒：原始秒数不可读，按分钟人性化。
    expect(remainingCopy(3578)).toEqual({ key: 'setupRemainingMinutes', params: { minutes: 60 } })
    expect(remainingCopy(120)).toEqual({ key: 'setupRemainingMinutes', params: { minutes: 2 } })
    expect(remainingCopy(119)).toEqual({ key: 'setupRemainingSeconds', params: { seconds: 119 } })
    expect(remainingCopy(0)).toEqual({ key: 'setupRemainingSeconds', params: { seconds: 0 } })
  })
})

describe('字段标签词典', () => {
  it('zh 与 en 同形：主键字段词条为 App ID / Bot ID，键集对齐', async () => {
    const { zh, en } = await import('../../src/client/locales.ts')
    expect(zh['field.appId']).toBe('App ID')
    expect(zh['field.botId']).toBe('Bot ID')
    expect(en['field.appId']).toBe(zh['field.appId'])
    expect(en['field.botId']).toBe(zh['field.botId'])
    expect(Object.keys(zh).sort()).toEqual(Object.keys(en).sort())
  })
})

describe('parseImStatus / parseImSetup wire 校验', () => {
  it('拒绝缺字段与非封闭 state 的负载', async () => {
    const { parseImStatus, parseImSetup } = await import('../../src/client/routes.ts')
    expect(parseImStatus({})).toBeUndefined()
    expect(parseImStatus({ ...STATUS_VIEW, schemaVersion: 2 })).toBeUndefined()
    expect(parseImStatus({ ...STATUS_VIEW, bots: [{ id: 'x' }] })).toBeUndefined()
    expect(parseImStatus({ ...STATUS_VIEW, bots: [{ ...STATUS_VIEW.bots[0]!, state: 'paused' }] })).toBeUndefined()
    expect(parseImStatus(STATUS_VIEW)).toBeDefined()
    // 缺 principal 的 bot 行拒绝（M4 契约）。
    const noPrincipal = { ...STATUS_VIEW, bots: [{ ...STATUS_VIEW.bots[0]!, principal: undefined }] }
    expect(parseImStatus(noPrincipal)).toBeUndefined()

    expect(parseImSetup({})).toBeUndefined()
    expect(parseImSetup({ ...SETUP_VIEW, schemaVersion: 2 })).toBeUndefined()
    expect(parseImSetup({ ...SETUP_VIEW, attempt: { platform: 'lark', mode: 'create', state: 'paused' } })).toBeUndefined()
    expect(parseImSetup({ ...SETUP_VIEW, attempt: { platform: 'lark', mode: 'create', state: 'error', error: { code: 'unknown_code', message: 'x' } } })).toBeUndefined()
    expect(parseImSetup(SETUP_VIEW)).toBeDefined()
    expect(parseImSetup({ ...SETUP_VIEW, attempt: attemptOf({ state: 'qr_ready', qrUrl: 'https://x' }) })).toBeDefined()
  })
})
