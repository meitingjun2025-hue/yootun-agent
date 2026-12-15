/**
 * 「IM机器人」分区组件测试（jsdom）：平台 tab 过滤（当前平台之外的机器人不
 * 显示）与在线计数；动作按平台能力表渲染（支持 create 的平台有扫码按钮；
 * 手动按钮按平台词条）、手动表单字段按状态目录投影（secret 字段密码框）、
 * 提交体形态（verify 支持的平台先校验，失败阻断；verify 返回的应用名作为
 * label 随绑定提交）、状态灯映射（含 displaced / fatal 专属文案与停用态）、
 * 卡片脱敏与原因行、补权限按钮只对支持 repair 的平台出现、解绑调用；扫码
 * 面板在 attempt 活动期替换动作条、二维码只在 qr_ready / polling 出现、取消
 * 调用、倒计时按剩余秒数人性化、终态文案。轮询器用受控替身驱动，不触网。
 * 「浅层渲染不依赖平台字面量」用目录外平台 id（alpha / beta）驱动同一组件。
 * 运行：`pnpm --filter @yootun/dsh-client-ui-im test`（vitest 段）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { ImSection, type ImSectionProps } from '../../src/client/section.tsx'
import { botStatusPresentation, maskPrincipal, remainingCopy } from '../../src/client/status.ts'
import type { ImSetupPoller, ImStatusPoller } from '../../src/client/status.ts'
import type { BindingInput, ImSetupView, ImStatusView, SetupSubmitOutcome, VerifyAnswerView } from '../../src/client/routes.ts'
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
  workspaceDir: '/tmp/default-workspace',
  platforms: [
    {
      id: 'lark',
      fields: [{ key: 'appId', secret: false }, { key: 'secret', secret: true }],
      setup: { route: '/api/desktop/yootun/im/setup', modes: ['create', 'repair'], label: 'optional' },
      manual: true,
    },
    { id: 'wecom', fields: [{ key: 'botId', secret: false }, { key: 'secret', secret: true }], manual: true },
  ],
  bots: [
    { id: 'bot-1', platform: 'lark', label: 'Feishu App', principal: 'cli_ab86dc14a1f0', enabled: true, state: 'online' },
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
    manualTitle: id => `manualTitle:${id}`,
    manualButton: id => `manualButton:${id}`,
    setupWord: (id, prefix) => `${prefix}:${id}`,
    fieldLabel: key => `label:${key}`,
    createStatus: () => pollerOf(STATUS_VIEW),
    createSetup: (route: string) => {
      const poller = setupPollerOf(SETUP_VIEW)
      pollersByRoute.set(route, poller)
      return poller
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

/** createSetup 工厂创建的受控 poller 按路由登记（断言 poller 随平台路由切换）。 */
const pollersByRoute = new Map<string, TestSetupPoller>()

/** React 受控输入的写入通道：走原型 setter 绕过 React 的值追踪去重（jsdom 惯例）。 */
function typeInto(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  setter.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

/** 点击一个按可见文案定位的按钮。 */
async function clickButton(container: HTMLElement, text: string): Promise<void> {
  const button = [...container.querySelectorAll('button')].find(node => node.textContent === text)
  expect(button, `button ${text} not found`).toBeDefined()
  await act(async () => { button?.dispatchEvent(new Event('click', { bubbles: true })) })
}

describe('平台 tab 与机器人卡', () => {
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

  it('机器人卡按当前平台过滤：logo 头像、label、脱敏 principal、状态词与原因行', () => {
    act(() => { root.render(<ImSection {...sectionProps()} />) })
    // 默认 tab（状态目录首平台）：只显示该平台的机器人。
    const cards = [...container.querySelectorAll('li')]
    expect(cards).toHaveLength(1)
    expect(cards[0]?.textContent).toContain('Feishu App')
    // 脱敏：长度 > 12 → 前 7 + •••• + 后 4。
    expect(cards[0]?.textContent).toContain('cli_ab8••••a1f0')
    expect(cards[0]?.textContent).not.toContain('cli_ab86dc14a1f0')
    expect(cards[0]?.textContent).toContain('stateOnline')
    // 当前平台之外的机器人不显示。
    expect(container.textContent).not.toContain('WeCom Bot')
    expect(container.textContent).toContain('name:lark')

    // 切到 wecom tab：显示 displaced 机器人的专属文案与原因行。
    const wecomTab = [...container.querySelectorAll('[role="tab"]')].find(node => node.getAttribute('aria-selected') === 'false')
    act(() => { wecomTab?.dispatchEvent(new Event('click', { bubbles: true })) })
    const switched = [...container.querySelectorAll('li')]
    expect(switched).toHaveLength(1)
    expect(switched[0]?.textContent).toContain('WeCom Bot')
    expect(switched[0]?.textContent).toContain('stateDisplaced')
    expect(switched[0]?.textContent).toContain('taken over by another deployment')
    // wecom 无 repair 能力：卡内无补权限按钮。
    expect([...switched[0]!.querySelectorAll('button')].some(node => node.textContent === 'setupRepair')).toBe(false)
  })

  it('在线计数随当前平台统计（n / m 在线）', () => {
    const view: ImStatusView = {
      ...STATUS_VIEW,
      bots: [
        { id: 'b1', platform: 'lark', label: 'A', principal: 'p1', enabled: true, state: 'online' },
        { id: 'b2', platform: 'lark', label: 'B', principal: 'p2', enabled: true, state: 'connecting' },
        { id: 'b3', platform: 'lark', label: 'C', principal: 'p3', enabled: false, state: 'offline' },
      ],
    }
    act(() => { root.render(<ImSection {...sectionProps({ createStatus: () => pollerOf(view) })} />) })
    expect(container.textContent).toContain('onlineCount')
  })

  it('待核对提示按 bot 关联渲染在卡片内，孤儿与降级提示渲染在列表上方', () => {
    const view: ImStatusView = {
      ...STATUS_VIEW,
      bindingVerifications: [
        { botId: 'bot-1', platform: 'lark', action: 'bind', recordedAt: '2026-12-15T00:00:00.000Z' },
        { botId: 'bot-1', platform: 'lark', action: 'unbind', recordedAt: '2026-12-15T00:01:00.000Z' },
        { platform: 'wecom', action: 'unbind', recordedAt: '2026-12-15T00:02:00.000Z' },
        { platform: 'lark', action: 'bind', recordedAt: '2026-12-15T00:03:00.000Z' },
      ],
      bindingVerificationsDegraded: true,
    }
    act(() => { root.render(<ImSection {...sectionProps({ createStatus: () => pollerOf(view) })} />) })
    // 当前 tab（lark）：卡片内提示（bind + unbind 各一条）与 lark 孤儿行。
    const cards = [...container.querySelectorAll('li')]
    expect(cards).toHaveLength(1)
    expect(cards[0]?.textContent).toContain('verifyPendingBind')
    expect(cards[0]?.textContent).toContain('verifyPendingUnbind')
    expect(container.textContent).toContain('verifyPendingOrphanBind')
    // 其他平台的孤儿行不跨 tab 渲染。
    expect(container.textContent).not.toContain('verifyPendingOrphanUnbind')
    // 降级提示全局可见。
    expect(container.textContent).toContain('verifyDegraded')

    // 切到 wecom tab：只剩 wecom 孤儿行与降级提示，lark 卡片提示不跨平台出现。
    const wecomTab = [...container.querySelectorAll('[role="tab"]')].find(node => node.getAttribute('aria-selected') === 'false')
    act(() => { wecomTab?.dispatchEvent(new Event('click', { bubbles: true })) })
    expect(container.textContent).toContain('verifyPendingOrphanUnbind')
    expect(container.textContent).not.toContain('verifyPendingOrphanBind')
    expect(container.textContent).toContain('verifyDegraded')
  })

  it('快照不带待核对字段时不渲染任何核对提示', () => {
    act(() => { root.render(<ImSection {...sectionProps()} />) })
    expect(container.textContent).not.toContain('verifyPendingBind')
    expect(container.textContent).not.toContain('verifyPendingUnbind')
    expect(container.textContent).not.toContain('verifyPendingOrphanBind')
    expect(container.textContent).not.toContain('verifyDegraded')
  })

  it('tab 计数徽标按平台统计机器人数量', () => {
    const view: ImStatusView = {
      ...STATUS_VIEW,
      bots: [
        { id: 'b1', platform: 'lark', label: 'A', principal: 'p1', enabled: true, state: 'online' },
        { id: 'b2', platform: 'lark', label: 'B', principal: 'p2', enabled: true, state: 'offline' },
        { id: 'b3', platform: 'wecom', label: 'C', principal: 'p3', enabled: true, state: 'online' },
      ],
    }
    act(() => { root.render(<ImSection {...sectionProps({ createStatus: () => pollerOf(view) })} />) })
    const tabs = [...container.querySelectorAll('[role="tab"]')]
    expect(tabs).toHaveLength(2)
    expect(tabs[0]?.textContent).toContain('name:lark')
    expect(tabs[0]?.textContent).toContain('2')
    expect(tabs[1]?.textContent).toContain('name:wecom')
    expect(tabs[1]?.textContent).toContain('1')
  })

  it('浅层渲染不依赖平台字面量：目录外平台（alpha / beta）驱动同一组件', () => {
    const view: ImStatusView = {
      schemaVersion: 1,
      platforms: [
        {
          id: 'alpha',
          fields: [{ key: 'token', secret: false }, { key: 'secret', secret: true }],
          setup: { route: '/api/desktop/yootun/im/alpha/setup', modes: ['create'], label: 'optional' },
          manual: true,
        },
        { id: 'beta', fields: [{ key: 'token', secret: false }, { key: 'secret', secret: true }], manual: true },
      ],
      bots: [{ id: 'bot-x', platform: 'beta', label: 'Beta Bot', principal: 'tok_demo', enabled: true, state: 'online' }],
    }
    const setup: ImSetupView = { schemaVersion: 1, platforms: [{ id: 'alpha', modes: ['create'] }], attempt: null }
    act(() => { root.render(<ImSection {...sectionProps({ createStatus: () => pollerOf(view), createSetup: () => setupPollerOf(setup) })} />) })
    // 默认 tab（alpha）：动作行有扫码（能力带 create）与手动按钮；列表空态。
    expect([...container.querySelectorAll('button')].some(node => node.textContent === 'setupScanCreate')).toBe(true)
    expect(container.textContent).toContain('manualButton:alpha')
    expect(container.textContent).toContain('noBots')
    expect(container.textContent).toContain('hint:alpha')
    // beta tab：无扫码按钮（能力缺席），机器人卡显示（logo 回落文字占位）。
    const betaTab = [...container.querySelectorAll('[role="tab"]')].find(node => node.textContent?.includes('name:beta'))
    act(() => { betaTab?.dispatchEvent(new Event('click', { bubbles: true })) })
    expect([...container.querySelectorAll('button')].some(node => node.textContent === 'setupScanCreate')).toBe(false)
    expect(container.textContent).toContain('Beta Bot')
  })
})

describe('接入动作与手动表单', () => {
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

  it('动作按平台：支持 create 的平台有扫码按钮；手动按钮文案按平台词条', () => {
    act(() => { root.render(<ImSection {...sectionProps()} />) })
    expect([...container.querySelectorAll('button')].some(node => node.textContent === 'setupScanCreate')).toBe(true)
    expect(container.textContent).toContain('manualButton:lark')
    // wecom tab：无扫码按钮（能力表无 create），手动按钮为平台词条。
    const wecomTab = [...container.querySelectorAll('[role="tab"]')].find(node => node.getAttribute('aria-selected') === 'false')
    act(() => { wecomTab?.dispatchEvent(new Event('click', { bubbles: true })) })
    expect([...container.querySelectorAll('button')].some(node => node.textContent === 'setupScanCreate')).toBe(false)
    expect(container.textContent).toContain('manualButton:wecom')
  })

  it('扫码按钮发起 create attempt；attempt 活动期动作条被扫码面板替换，取消调用 cancelSetup', async () => {
    const startSetup = vi.fn(async () => true)
    const cancelSetup = vi.fn(async () => true)
    const setup = setupPollerOf(SETUP_VIEW)
    const refresh = vi.spyOn(setup, 'refresh')
    act(() => { root.render(<ImSection {...sectionProps({ createSetup: () => setup, startSetup, cancelSetup })} />) })
    await clickButton(container, 'setupScanCreate')
    expect(startSetup).toHaveBeenCalledWith('/api/desktop/yootun/im/setup', { platform: 'lark', mode: 'create' })
    expect(refresh).toHaveBeenCalled()

    // attempt 进入 qr_ready：动作条消失，扫码面板出现（二维码 + 步骤 + 倒计时）。
    act(() => { setup.publish({ ...SETUP_VIEW, attempt: attemptOf({ state: 'qr_ready', qrUrl: 'https://open.feishu.cn/page/launcher?tp=sdk&addons=abc', remainingSeconds: 42 }) }) })
    expect([...container.querySelectorAll('button')].some(node => node.textContent === 'setupScanCreate')).toBe(false)
    expect(container.querySelector('svg')).not.toBeNull()
    expect(container.textContent).toContain('setupQrHeading:lark')
    expect(container.textContent).toContain('setupStep1:lark')
    expect(container.textContent).toContain('setupStep3:lark')
    expect(container.textContent).toContain('setupRemainingSeconds')
    // 打开链接入口 + 取消。
    const link = container.querySelector('a')
    expect(link?.getAttribute('href')).toBe('https://open.feishu.cn/page/launcher?tp=sdk&addons=abc')
    await clickButton(container, 'setupCancel')
    expect(cancelSetup).toHaveBeenCalledWith('/api/desktop/yootun/im/setup')
  })

  it('attempt 只在所属平台 tab 显示；终态面板收起并显示状态文案', () => {
    const setup = setupPollerOf({ ...SETUP_VIEW, attempt: attemptOf({ state: 'qr_ready', qrUrl: 'https://x' }) })
    act(() => { root.render(<ImSection {...sectionProps({ createSetup: () => setup })} />) })
    // lark（attempt 所属平台）：面板在。
    expect(container.textContent).toContain('setupQrHeading')
    // 切到 wecom：面板不跟随。
    const wecomTab = [...container.querySelectorAll('[role="tab"]')].find(node => node.getAttribute('aria-selected') === 'false')
    act(() => { wecomTab?.dispatchEvent(new Event('click', { bubbles: true })) })
    expect(container.textContent).not.toContain('setupQrHeading')
    // 切回 lark，attempt 进入终态：面板收起，动作条恢复，终态文案显示。
    const larkTab = [...container.querySelectorAll('[role="tab"]')].find(node => node.getAttribute('aria-selected') === 'false')
    act(() => { larkTab?.dispatchEvent(new Event('click', { bubbles: true })) })
    act(() => { setup.publish({ ...SETUP_VIEW, attempt: attemptOf({ state: 'succeeded' }) }) })
    expect(container.textContent).not.toContain('setupQrHeading')
    expect(container.textContent).toContain('setupStateSucceeded')
    expect([...container.querySelectorAll('button')].some(node => node.textContent === 'setupScanCreate')).toBe(true)
  })

  it('无二维码的 attempt 活动态（starting）：打开链接入口为禁用按钮', () => {
    const setup = setupPollerOf({ ...SETUP_VIEW, attempt: attemptOf({ state: 'starting' }) })
    act(() => { root.render(<ImSection {...sectionProps({ createSetup: () => setup })} />) })
    const disabled = [...container.querySelectorAll('button')].find(node => node.textContent === 'setupQrOpen')
    expect(disabled?.disabled).toBe(true)
  })

  it('手动表单内联展开：标题与指引按平台、字段按状态目录投影；取消收起且空态恢复', async () => {
    act(() => { root.render(<ImSection {...sectionProps()} />) })
    await clickButton(container, 'manualButton:lark')
    expect(container.textContent).toContain('manualTitle:lark')
    expect(container.textContent).toContain('hint:lark')
    const inputs = [...container.querySelectorAll('input')]
    expect(inputs.map(input => input.id.split('-').at(-1))).toEqual(['appId', 'secret'])
    expect(inputs.find(input => input.id.endsWith('-secret'))!.getAttribute('type')).toBe('password')
    expect(inputs.find(input => input.id.endsWith('-appId'))!.getAttribute('type')).toBe('text')
    expect(container.textContent).toContain('label:appId')
    // 切平台后重新展开：字段键随投影变化（企微 → Bot ID），标题按平台。
    const wecomTab = [...container.querySelectorAll('[role="tab"]')].find(node => node.getAttribute('aria-selected') === 'false')
    act(() => { wecomTab?.dispatchEvent(new Event('click', { bubbles: true })) })
    await clickButton(container, 'manualButton:wecom')
    expect(container.textContent).toContain('manualTitle:wecom')
    const switched = [...container.querySelectorAll('input')]
    expect(switched.map(input => input.id.split('-').at(-1))).toEqual(['botId', 'secret'])
    expect(container.textContent).toContain('label:botId')
    // 取消：表单收起。
    await clickButton(container, 'setupCancel')
    expect(container.textContent).not.toContain('manualTitle:wecom')
  })

  it('提交体形态：支持 verify 的平台先校验再绑定；verify 失败就地显示原因且不绑定', async () => {
    const bind = vi.fn(async () => true)
    const verify = vi.fn(okVerify)
    act(() => { root.render(<ImSection {...sectionProps({ bind, verify })} />) })
    await clickButton(container, 'manualButton:lark')
    await act(async () => {
      typeInto(container.querySelector<HTMLInputElement>('[id$="-appId"]')!, 'cli_demo')
      typeInto(container.querySelector<HTMLInputElement>('[id$="-secret"]')!, 'sec-1')
    })
    await clickButton(container, 'bind')
    expect(verify).toHaveBeenCalledWith({ platform: 'lark', appId: 'cli_demo', secret: 'sec-1' })
    expect(bind).toHaveBeenCalledWith({ platform: 'lark', principalKey: 'appId', principalValue: 'cli_demo', secret: 'sec-1' })

    // verify 失败：阻断绑定，原因就地显示，输入保留。
    const blocked = vi.fn(async () => false)
    const badVerifyFn = vi.fn(badVerify)
    act(() => { root.render(<ImSection key="blocked" {...sectionProps({ bind: blocked, verify: badVerifyFn })} />) })
    await clickButton(container, 'manualButton:lark')
    await act(async () => {
      typeInto(container.querySelector<HTMLInputElement>('[id$="-appId"]')!, 'cli_demo')
      typeInto(container.querySelector<HTMLInputElement>('[id$="-secret"]')!, 'sec-1')
    })
    await clickButton(container, 'bind')
    expect(blocked).not.toHaveBeenCalled()
    expect(container.textContent).toContain('verifyInvalidCredentials')

    // 不支持 verify 的平台直接绑定（wecom 不在能力表）。
    const bindDirect = vi.fn(async (): Promise<boolean> => true)
    act(() => { root.render(<ImSection key="direct" {...sectionProps({ bind: bindDirect })} />) })
    const wecomTab = [...container.querySelectorAll('[role="tab"]')].find(node => node.getAttribute('aria-selected') === 'false')
    act(() => { wecomTab?.dispatchEvent(new Event('click', { bubbles: true })) })
    await clickButton(container, 'manualButton:wecom')
    await act(async () => {
      typeInto(container.querySelector<HTMLInputElement>('[id$="-botId"]')!, 'aibot_demo')
      typeInto(container.querySelector<HTMLInputElement>('[id$="-secret"]')!, 'sec-2')
    })
    await clickButton(container, 'bind')
    expect(bindDirect).toHaveBeenCalledWith({ platform: 'wecom', principalKey: 'botId', principalValue: 'aibot_demo', secret: 'sec-2' })
  })

  it('绑定体 label：verify 返回应用名时携带，未返回时不含 label 键', async () => {
    const bind = vi.fn(async () => true)
    const verify = vi.fn(async (): Promise<VerifyAnswerView> => ({ valid: true, name: 'Scripted App' }))
    act(() => { root.render(<ImSection {...sectionProps({ bind, verify })} />) })
    await clickButton(container, 'manualButton:lark')
    await act(async () => {
      typeInto(container.querySelector<HTMLInputElement>('[id$="-appId"]')!, 'cli_demo')
      typeInto(container.querySelector<HTMLInputElement>('[id$="-secret"]')!, 'sec-1')
    })
    await clickButton(container, 'bind')
    expect(bind).toHaveBeenCalledWith({ platform: 'lark', principalKey: 'appId', principalValue: 'cli_demo', secret: 'sec-1', label: 'Scripted App' })

    // verify 未返回 name：绑定体不带 label 键（label 缺省由服务端取主键值）。
    const bindDefault = vi.fn(async (_input: BindingInput) => true)
    const verifyNoName = vi.fn(okVerify)
    act(() => { root.render(<ImSection key="default" {...sectionProps({ bind: bindDefault, verify: verifyNoName })} />) })
    await clickButton(container, 'manualButton:lark')
    await act(async () => {
      typeInto(container.querySelector<HTMLInputElement>('[id$="-appId"]')!, 'cli_demo')
      typeInto(container.querySelector<HTMLInputElement>('[id$="-secret"]')!, 'sec-1')
    })
    await clickButton(container, 'bind')
    expect(bindDefault).toHaveBeenCalledTimes(1)
    expect(Object.keys(bindDefault.mock.calls[0]![0])).not.toContain('label')
  })

  it('绑定成功收起表单并清空输入；失败显示绑定错误且保留输入', async () => {
    const bind = vi.fn(async () => true)
    act(() => { root.render(<ImSection {...sectionProps({ bind })} />) })
    await clickButton(container, 'manualButton:lark')
    await act(async () => {
      typeInto(container.querySelector<HTMLInputElement>('[id$="-appId"]')!, 'cli_demo')
      typeInto(container.querySelector<HTMLInputElement>('[id$="-secret"]')!, 'sec-1')
    })
    await clickButton(container, 'bind')
    expect(container.textContent).not.toContain('manualTitle:lark')

    const failing = vi.fn(async () => false)
    act(() => { root.render(<ImSection key="failing" {...sectionProps({ bind: failing })} />) })
    await clickButton(container, 'manualButton:lark')
    await act(async () => {
      typeInto(container.querySelector<HTMLInputElement>('[id$="-appId"]')!, 'cli_demo')
      typeInto(container.querySelector<HTMLInputElement>('[id$="-secret"]')!, 'sec-1')
    })
    await clickButton(container, 'bind')
    expect(container.textContent).toContain('bindError')
    expect(container.querySelector<HTMLInputElement>('[id$="-appId"]')!.value).toBe('cli_demo')
  })

  it('补权限按钮只对支持 repair 的平台的机器人卡出现，并携带主键；点击后面板按该平台显示', async () => {
    const startSetup = vi.fn(async () => true)
    const setup = setupPollerOf({ ...SETUP_VIEW, platforms: [{ id: 'lark', modes: ['create', 'repair'] }] })
    act(() => { root.render(<ImSection {...sectionProps({ createSetup: () => setup, startSetup })} />) })
    const repairButtons = [...container.querySelectorAll('button')].filter(node => node.textContent === 'setupRepair')
    expect(repairButtons).toHaveLength(1)
    await act(async () => { repairButtons[0]?.dispatchEvent(new Event('click', { bubbles: true })) })
    expect(startSetup).toHaveBeenCalledWith('/api/desktop/yootun/im/setup', { platform: 'lark', mode: 'repair', appId: 'cli_ab86dc14a1f0' })
  })

  it('空态卡：虚线卡 + logo + 尚未绑定 + 平台指引 + 该平台的接入按钮；手动表单打开时空态隐藏', async () => {
    // wecom 无机器人：切到 wecom tab 显示空态卡。
    const view: ImStatusView = { ...STATUS_VIEW, bots: [STATUS_VIEW.bots[0]!] }
    act(() => { root.render(<ImSection {...sectionProps({ createStatus: () => pollerOf(view) })} />) })
    const wecomTab = [...container.querySelectorAll('[role="tab"]')].find(node => node.getAttribute('aria-selected') === 'false')
    act(() => { wecomTab?.dispatchEvent(new Event('click', { bubbles: true })) })
    expect(container.textContent).toContain('noBots')
    expect(container.textContent).toContain('hint:wecom')
    expect(container.textContent).toContain('manualButton:wecom')
    // 打开手动表单：空态卡隐藏，表单出现。
    await clickButton(container, 'manualButton:wecom')
    expect(container.textContent).not.toContain('noBots')
    expect(container.textContent).toContain('manualTitle:wecom')
  })

  it('解绑确认后调用携带机器人 id；失败保持对话框并显示解绑错误', async () => {
    const unbind = vi.fn(async () => false)
    act(() => { root.render(<ImSection {...sectionProps({ unbind })} />) })
    const buttons = [...container.querySelectorAll('button')].filter(node => node.textContent === 'unbind')
    await act(async () => { buttons[0]?.dispatchEvent(new Event('click', { bubbles: true })) })
    const confirm = [...document.querySelectorAll('[role="dialog"] button')].find(node => node.textContent === 'unbind')
    await act(async () => { confirm?.dispatchEvent(new Event('click', { bubbles: true })) })
    expect(unbind).toHaveBeenCalledWith('bot-1')
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('unbindError')
  })

  it('未加载（路由缺席）显示未加载提示', () => {
    act(() => { root.render(<ImSection {...sectionProps({ createStatus: () => pollerOf(undefined) })} />) })
    expect(container.textContent).toContain('notLoaded')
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

describe('maskPrincipal 脱敏', () => {
  it('长度 ≤12 原样；更长取前 7 + 固定掩码 + 后 4', () => {
    expect(maskPrincipal('cli_demo')).toBe('cli_demo')
    expect(maskPrincipal('123456789012')).toBe('123456789012')
    expect(maskPrincipal('1234567890123')).toBe('1234567••••0123')
    expect(maskPrincipal('')).toBe('')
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
  it('zh 与 en 同形：主键字段词条为 App ID / Bot ID，键集对齐，manualTitle / manualButton 按平台成对', async () => {
    const { zh, en } = await import('../../src/client/locales.ts')
    expect(zh['field.appId']).toBe('App ID')
    expect(zh['field.botId']).toBe('Bot ID')
    expect(en['field.appId']).toBe(zh['field.appId'])
    expect(en['field.botId']).toBe(zh['field.botId'])
    expect(Object.keys(zh).sort()).toEqual(Object.keys(en).sort())
    expect(zh['manualTitle.lark']).toContain('飞书')
    expect(zh['manualTitle.wecom']).toContain('企业微信')
    expect(zh['manualButton.lark']).toBe('手动接入')
    expect(zh['manualButton.wecom']).toBe('手动接入机器人')
  })

  it('核对提示不断言机器人已删除、不保证聊天可用，说明上报不妨碍已可用的聊天并指引核对', async () => {
    const { zh, en } = await import('../../src/client/locales.ts')
    const keys = ['verifyPendingBind', 'verifyPendingUnbind', 'verifyPendingOrphanBind', 'verifyPendingOrphanUnbind'] as const
    for (const key of keys) {
      // 未决记录只证明某次登记或解绑未获确认：不推断机器人已删除（孤儿行也
      // 只是关联不上卡片），不推断一定可聊天或不可用。
      expect(zh[key]).not.toContain('已删除')
      expect(en[key]).not.toContain('deleted')
      // 说明的对象是上报本身：核对上报不妨碍本已可用的聊天。
      expect(zh[key]).toContain('核对上报不影响已可用的聊天')
      expect(en[key]).toContain('reporting does not interrupt chat that already works')
      // 指引管理人员核对最新状态。
      expect(zh[key]).toContain('按最新状态核对')
      expect(en[key]).toContain('check the latest state')
    }
    // 解绑待核对与「在线」徽章可并存：明确机器人可能仍在线。
    expect(zh.verifyPendingUnbind).toContain('可能仍在线')
    expect(en.verifyPendingUnbind).toContain('may still be online')
  })
})

describe('parseImStatus / parseImSetup wire 校验', () => {
  it('拒绝缺字段与非封闭 state 的负载；revision 为可选字段', async () => {
    const { parseImStatus, parseImSetup } = await import('../../src/client/routes.ts')
    expect(parseImStatus({})).toBeUndefined()
    expect(parseImStatus({ ...STATUS_VIEW, schemaVersion: 2 })).toBeUndefined()
    expect(parseImStatus({ ...STATUS_VIEW, bots: [{ id: 'x' }] })).toBeUndefined()
    expect(parseImStatus({ ...STATUS_VIEW, bots: [{ ...STATUS_VIEW.bots[0]!, state: 'paused' }] })).toBeUndefined()
    expect(parseImStatus(STATUS_VIEW)).toBeDefined()
    expect(parseImStatus({ ...STATUS_VIEW, revision: 7 })?.revision).toBe(7)
    expect(parseImStatus(STATUS_VIEW)?.revision).toBeUndefined()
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

  it('待核对行：合法行保留（botId 可选），畸形行丢弃而不拒绝负载（辅助信息降级）', async () => {
    const { parseImStatus } = await import('../../src/client/routes.ts')
    const ok = parseImStatus({
      ...STATUS_VIEW,
      bindingVerifications: [
        { botId: 'bot-1', platform: 'lark', action: 'bind', recordedAt: '2026-12-15T00:00:00.000Z' },
        { platform: 'wecom', action: 'unbind', recordedAt: '2026-12-15T01:00:00.000Z' },
      ],
    })
    expect(ok?.bindingVerifications).toHaveLength(2)
    expect(ok?.bindingVerifications?.[0]).toEqual({ botId: 'bot-1', platform: 'lark', action: 'bind', recordedAt: '2026-12-15T00:00:00.000Z' })
    expect(ok?.bindingVerifications?.[1]?.botId).toBeUndefined()
    // 畸形行（动作词表外、缺平台、空时间、坏 botId）逐行丢弃；可用行照常投影。
    const partial = parseImStatus({
      ...STATUS_VIEW,
      bindingVerifications: [
        { platform: 'lark', action: 'rebind', recordedAt: 'x' },
        { action: 'bind', recordedAt: 'x' },
        { platform: 'lark', action: 'bind', recordedAt: '' },
        { platform: 'lark', action: 'bind', recordedAt: 'x', botId: 7 },
        { platform: 'lark', action: 'bind', recordedAt: 'x' },
      ],
    })
    expect(partial?.bindingVerifications).toHaveLength(1)
    expect(partial).toBeDefined()
    // 字段整体缺失或形态畸形：不携带提示，主列表不受影响。
    expect(parseImStatus({ ...STATUS_VIEW, bindingVerifications: 'nope' })?.bindingVerifications).toBeUndefined()
    expect(parseImStatus(STATUS_VIEW)?.bindingVerifications).toBeUndefined()
    expect(parseImStatus({ ...STATUS_VIEW, bindingVerificationsDegraded: true })?.bindingVerificationsDegraded).toBe(true)
    expect(parseImStatus({ ...STATUS_VIEW, bindingVerificationsDegraded: 'yes' })?.bindingVerificationsDegraded).toBeUndefined()
  })
})
