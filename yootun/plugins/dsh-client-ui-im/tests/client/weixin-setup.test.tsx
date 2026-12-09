/**
 * 微信接入用例（工单 M3，jsdom）：客户名称校验与生成按钮禁用态、要求接入名
 * 的平台先展开接入表单、扫码轮询器按平台的 `setup.route` 创建（tab 切换重
 * 建）、扫码面板按平台取词与客户名称标题、`detail: 'scanned'` 的已扫码行、
 * `awaiting_input` 的配对码输入（预检失败就地 alert、提交调用 input 路由）、
 * `manual: false` 的平台不渲染手动入口、fatal 文案按平台、微信快照经
 * `parseImSetup` 的接受与拒绝（经真实渲染路径证明扫码区块不会落到「未加载」）。
 * 轮询器用受控替身驱动，不触网。
 * 运行：`pnpm --filter @yootun/dsh-client-ui-im test`（vitest 段）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { ImSection, type ImSectionProps } from '../../src/client/section.tsx'
import { botStatusPresentation, setupStatePresentation } from '../../src/client/status.ts'

import { parseImSetup, parseImStatus, type ImSetupView, type ImStatusView, type SetupSubmitOutcome } from '../../src/client/routes.ts'
import type { ImLocaleKey } from '../../src/client/locales.ts'
import type { ImSetupPoller, ImStatusPoller } from '../../src/client/status.ts'

/** 只服务于渲染断言的词典替身：键名原样返回（模板参数拼进键名便于断言）。 */
function translate(key: ImLocaleKey | (string & {}), params?: Record<string, unknown>): string {
  return params === undefined ? String(key) : `${String(key)}(${JSON.stringify(params)})`
}

const WEIXIN_SETUP_ROUTE = '/api/desktop/yootun/im/weixin/setup'

/** 状态目录：飞书（可选名、手动）+ 微信（必填名、无手动）。 */
const STATUS_VIEW: ImStatusView = {
  schemaVersion: 1,
  platforms: [
    {
      id: 'lark',
      fields: [{ key: 'appId', secret: false }, { key: 'secret', secret: true }],
      setup: { route: '/api/desktop/yootun/im/setup', modes: ['create', 'repair'], label: 'optional' },
      manual: true,
    },
    {
      id: 'weixin',
      fields: [{ key: 'botId', secret: false }],
      setup: { route: WEIXIN_SETUP_ROUTE, modes: ['create'], label: 'required' },
      manual: false,
    },
  ],
  bots: [],
}

const SETUP_VIEW: ImSetupView = { schemaVersion: 1, platforms: [{ id: 'weixin', modes: ['create'] }], attempt: null }

/** 受控状态轮询器替身（带用例内推送扩展面）。 */
type TestStatusPoller = ImStatusPoller & { publish(next: { ready: boolean; view: ImStatusView | undefined }): void }

/** 受控状态轮询器替身：快照由用例直接替换并手动通知。 */
function pollerOf(view: ImStatusView | undefined, ready = true): TestStatusPoller {
  let snapshot = { ready, view }
  const observers = new Set<() => void>()
  const poller: TestStatusPoller = {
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

/** One attempt fixture with overrides (platform defaults to weixin). */
function attemptOf(overrides: Partial<NonNullable<ImSetupView['attempt']>>): NonNullable<ImSetupView['attempt']> {
  return { platform: 'weixin', mode: 'create', state: 'starting', ...overrides }
}

describe('微信接入', () => {
  let container: HTMLElement
  let root: Root
  /** createSetup 工厂按路由登记的受控 poller（断言轮询器随平台路由切换）。 */
  let pollersByRoute: Map<string, TestSetupPoller>

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    pollersByRoute = new Map()
  })

  afterEach(() => {
    act(() => { root.unmount() })
    container.remove()
  })

  /** sectionProps：微信扫码 poller 从空态起步（快照由用例推送）。 */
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

  /** 点击一个按可见文案定位的按钮。 */
  async function clickButton(text: string): Promise<void> {
    const button = [...container.querySelectorAll('button')].find(node => node.textContent === text)
    expect(button, `button ${text} not found`).toBeDefined()
    await act(async () => { button?.dispatchEvent(new Event('click', { bubbles: true })) })
  }

  /** React 受控输入的写入通道（jsdom 惯例）。 */
  function typeInto(input: HTMLInputElement, value: string): void {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    setter.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  }

  /** 切到微信 tab。 */
  async function openWeixinTab(): Promise<void> {
    const tab = [...container.querySelectorAll('[role="tab"]')].find(node => node.textContent?.includes('name:weixin'))
    act(() => { tab?.dispatchEvent(new Event('click', { bubbles: true })) })
  }

  it('微信 tab 的扫码轮询器按平台路由创建，扫码与手动入口按目录声明渲染', async () => {
    act(() => { root.render(<ImSection {...sectionProps()} />) })
    // 初始（飞书 tab）：飞书路由的 poller 已创建；手动按钮在。
    expect(pollersByRoute.has('/api/desktop/yootun/im/setup')).toBe(true)
    expect(container.textContent).toContain('manualButton:lark')
    // 切到微信 tab：微信路由的 poller 被创建（切换 = 旧释放新创建）；手动按钮
    // 不渲染（manual: false），扫码按钮在。
    await openWeixinTab()
    expect(pollersByRoute.has(WEIXIN_SETUP_ROUTE)).toBe(true)
    expect(container.textContent).toContain('noBots')
    expect(container.textContent).toContain('hint:weixin')
    expect([...container.querySelectorAll('button')].some(node => node.textContent === 'setupScanCreate')).toBe(true)
    expect([...container.querySelectorAll('button')].some(node => node.textContent === 'manualButton:weixin')).toBe(false)
  })

  it('要求接入名：扫码按钮展开接入表单；客户名称非法时生成按钮禁用', async () => {
    const startSetup = vi.fn(async () => true)
    act(() => { root.render(<ImSection {...sectionProps({ startSetup })} />) })
    await openWeixinTab()
    // 点扫码按钮：不直接 start，展开接入表单（空态卡随之隐藏）。
    await clickButton('setupScanCreate')
    expect(startSetup).not.toHaveBeenCalled()
    expect(container.textContent).toContain('setupFormTitle')
    expect(container.textContent).toContain('setupLabelHint')
    expect(container.textContent).not.toContain('noBots')
    const generate = [...container.querySelectorAll('button')].find(node => node.textContent === 'setupGenerateQr')
    expect(generate?.disabled).toBe(true)

    const input = container.querySelector<HTMLInputElement>('[id$="-setup-label"]')!
    // 只输入空格：禁用（trim 后为空）。
    await act(async () => { typeInto(input, '   ') })
    expect(generate?.disabled).toBe(true)
    // 合法名称：可用；提交体带 label 与平台路由。
    await act(async () => { typeInto(input, ' 星辰传媒 · 张三 ') })
    expect(generate?.disabled).toBe(false)
    await clickButton('setupGenerateQr')
    expect(startSetup).toHaveBeenCalledWith(WEIXIN_SETUP_ROUTE, { platform: 'weixin', mode: 'create', label: '星辰传媒 · 张三' })

    // 超长（65 码点）与控制字符：禁用。
    await clickButton('setupScanCreate')
    const reopened = [...container.querySelectorAll('button')].find(node => node.textContent === 'setupGenerateQr')
    await act(async () => { typeInto(container.querySelector<HTMLInputElement>('[id$="-setup-label"]')!, '长'.repeat(65)) })
    expect(reopened?.disabled).toBe(true)
    await act(async () => { typeInto(container.querySelector<HTMLInputElement>('[id$="-setup-label"]')!, '坏\u0007名') })
    expect(reopened?.disabled).toBe(true)
    // 64 个代理对字符与 33 个 emoji（码点数合法、UTF-16 单元超 64）：可用。
    // 重渲染替换 DOM 节点：每次键入前重新查询输入。
    const generateOf = (): HTMLButtonElement | undefined => [...container.querySelectorAll('button')].find(node => node.textContent === 'setupGenerateQr')
    await act(async () => { typeInto(container.querySelector<HTMLInputElement>('[id$="-setup-label"]')!, '𝄞'.repeat(64)) })
    expect(generateOf()?.disabled).toBe(false)
    await act(async () => { typeInto(container.querySelector<HTMLInputElement>('[id$="-setup-label"]')!, '🤖'.repeat(33)) })
    expect(generateOf()?.disabled).toBe(false)
  })

  it('扫码面板按平台取词、标题带客户名称；scanned 追加已扫码行', () => {
    const setup = setupPollerOf({
      ...SETUP_VIEW,
      attempt: attemptOf({ state: 'qr_ready', label: '星辰传媒 · 张三', qrUrl: 'https://login.weixin.qq.com/qr?token=abc', remainingSeconds: 42 }),
    })
    act(() => { root.render(<ImSection {...sectionProps({ createSetup: () => setup })} />) })
    // attempt 属于微信平台，但在飞书 tab 不渲染（attempt 只在所属平台显示）。
    expect(container.textContent).not.toContain('setupQrHeadingWithLabel')
    act(() => {
      const tab = [...container.querySelectorAll('[role="tab"]')].find(node => node.textContent?.includes('name:weixin'))
      tab?.dispatchEvent(new Event('click', { bubbles: true }))
    })
    expect(container.textContent).toContain('setupQrHeadingWithLabel({"label":"星辰传媒 · 张三"})')
    expect(container.textContent).toContain('setupStep1:weixin')
    expect(container.textContent).toContain('setupStep3:weixin')
    expect(container.textContent).toContain('setupRemainingSeconds')
    // 二维码由 qrcode.react 本地渲染（扫码地址不发第三方）。
    expect(container.querySelector('svg')?.querySelector('[shape-rendering], rect, path')).not.toBeNull()
    // scanned：追加「已扫码，等待确认」状态行。
    act(() => { setup.publish({ ...SETUP_VIEW, attempt: attemptOf({ state: 'polling', label: 'L', qrUrl: 'https://x', detail: 'scanned', remainingSeconds: 10 }) }) })
    expect(container.textContent).toContain('setupStateScanned')
  })

  it('awaiting_input 渲染配对码输入；非法码就地报错，合法码提交 input 路由', async () => {
    const submitSetupCode = vi.fn(async (): Promise<SetupSubmitOutcome> => 'ok')
    const setup = setupPollerOf({
      ...SETUP_VIEW,
      attempt: attemptOf({ state: 'awaiting_input', label: 'L', qrUrl: 'https://x', remainingSeconds: 30 }),
    })
    act(() => { root.render(<ImSection {...sectionProps({ createSetup: () => setup, submitSetupCode })} />) })
    await openWeixinTab()
    expect(container.textContent).toContain('setupVerifyCodeHint')
    const codeInput = container.querySelector<HTMLInputElement>('[id$="-verify-code"]')
    expect(codeInput?.getAttribute('inputmode')).toBe('numeric')
    // 非法码（带连字符）：就地 alert，不提交。
    await act(async () => { typeInto(codeInput!, '12-3') })
    await clickButton('setupVerifyCodeSubmit')
    expect(container.textContent).toContain('setupVerifyCodeInvalid')
    expect(submitSetupCode).not.toHaveBeenCalled()
    // 合法码（前后空白由预检 trim）：提交体带平台与路由。
    await act(async () => { typeInto(container.querySelector<HTMLInputElement>('[id$="-verify-code"]')!, '  4821  ') })
    await clickButton('setupVerifyCodeSubmit')
    expect(submitSetupCode).toHaveBeenCalledWith(WEIXIN_SETUP_ROUTE, { platform: 'weixin', code: '4821' })
    // 服务端 400（invalid）：格式错误文案。
    const rejecting = vi.fn(async (): Promise<SetupSubmitOutcome> => 'invalid')
    act(() => { root.render(<ImSection key="invalid" {...sectionProps({ createSetup: () => setup, submitSetupCode: rejecting })} />) })
    await openWeixinTab()
    await act(async () => { typeInto(container.querySelector<HTMLInputElement>('[id$="-verify-code"]')!, '4821') })
    await clickButton('setupVerifyCodeSubmit')
    expect(container.textContent).toContain('setupVerifyCodeInvalid')

    // 409（conflict，状态已变）与传输失败（unreachable）：通用失败文案。
    for (const outcome of ['conflict', 'unreachable'] as const) {
      const other = vi.fn(async (): Promise<SetupSubmitOutcome> => outcome)
      act(() => { root.render(<ImSection key={outcome} {...sectionProps({ createSetup: () => setup, submitSetupCode: other })} />) })
      await openWeixinTab()
      await act(async () => { typeInto(container.querySelector<HTMLInputElement>('[id$="-verify-code"]')!, '4821') })
      await clickButton('setupVerifyCodeSubmit')
      expect(container.textContent).toContain('setupFailed')
      expect(container.textContent).not.toContain('setupVerifyCodeInvalid')
    }
  })

  it('扫码面板与接入表单打开时，孤立的「已接入的机器人」标题不渲染（9.2 场景②③）', async () => {
    // 扫码面板场景：标题随空态卡一起隐藏。
    const setup = setupPollerOf({
      ...SETUP_VIEW,
      attempt: attemptOf({ state: 'qr_ready', label: '客户 A', qrUrl: 'https://x', remainingSeconds: 30 }),
    })
    act(() => { root.render(<ImSection {...sectionProps({ createSetup: () => setup })} />) })
    expect(container.textContent).toContain('listTitle')
    act(() => {
      const tab = [...container.querySelectorAll('[role="tab"]')].find(node => node.textContent?.includes('name:weixin'))
      tab?.dispatchEvent(new Event('click', { bubbles: true }))
    })
    expect(container.textContent).not.toContain('listTitle')
    expect(container.textContent).toContain('setupQrHeadingWithLabel')
    // 接入表单场景：标题同样隐藏（表单打开时空态卡不渲染）。
    const setup2 = setupPollerOf(SETUP_VIEW)
    act(() => { root.render(<ImSection key="form" {...sectionProps({ createSetup: () => setup2 })} />) })
    await openWeixinTab()
    expect(container.textContent).toContain('listTitle')
    await clickButton('setupScanCreate')
    expect(container.textContent).toContain('setupFormTitle')
    expect(container.textContent).not.toContain('listTitle')
  })

  it('attempt 进行中时空态卡与第二个扫码按钮不再渲染（9.2 场景③）', () => {
    const setup = setupPollerOf({
      ...SETUP_VIEW,
      attempt: attemptOf({ state: 'qr_ready', label: '客户 A', qrUrl: 'https://x', remainingSeconds: 30 }),
    })
    act(() => { root.render(<ImSection {...sectionProps({ createSetup: () => setup })} />) })
    expect(container.textContent).toContain('noBots')
    expect([...container.querySelectorAll('button')].filter(node => node.textContent === 'setupScanCreate')).toHaveLength(2)
    act(() => {
      const tab = [...container.querySelectorAll('[role="tab"]')].find(node => node.textContent?.includes('name:weixin'))
      tab?.dispatchEvent(new Event('click', { bubbles: true }))
    })
    expect(container.textContent).toContain('setupQrHeadingWithLabel')
    expect(container.textContent).not.toContain('noBots')
    expect([...container.querySelectorAll('button')].filter(node => node.textContent === 'setupScanCreate')).toHaveLength(0)
  })

  it('fatal 文案按平台取词（weixin 专属词条经渲染路径生效）', () => {
    // 投影仍读通用键；平台专属词条由 section 的平台词缝按词典动态取（无平台字面量）。
    expect(botStatusPresentation({ enabled: true, state: 'fatal' })).toEqual({ dot: 'error', key: 'stateFatal' })
    const view: ImStatusView = {
      schemaVersion: 1,
      platforms: [{ id: 'weixin', fields: [{ key: 'botId', secret: false }], setup: { route: WEIXIN_SETUP_ROUTE, modes: ['create'], label: 'required' }, manual: false }],
      bots: [{ id: 'b-wx', platform: 'weixin', label: '客户 A', principal: 'ilink_bot_1', enabled: true, state: 'fatal', reason: '微信登录凭据已失效' }],
    }
    const setup = setupPollerOf(SETUP_VIEW)
    act(() => { root.render(<ImSection {...sectionProps({ createStatus: () => pollerOf(view), createSetup: () => setup })} />) })
    expect(container.textContent).toContain('stateFatal:weixin')
  })

  it('setupStatePresentation 覆盖 awaiting_input', () => {
    expect(setupStatePresentation(attemptOf({ state: 'awaiting_input' }))).toBe('setupStateAwaitingInput')
    expect(setupStatePresentation(attemptOf({ state: 'error', error: { code: 'already_bound', message: 'x' } }))).toBe('setupError.already_bound')
    expect(setupStatePresentation(attemptOf({ state: 'error', error: { code: 'verify_code_blocked', message: 'x' } }))).toBe('setupError.verify_code_blocked')
  })

  it('微信快照经 parseImSetup 接受全部新词表值；非法值拒绝（扫码区块不落到未加载）', async () => {
    // 接受：awaiting_input、新错误码、label、detail。
    const weixinSnapshot: ImSetupView = {
      schemaVersion: 1,
      platforms: [{ id: 'weixin', modes: ['create'] }],
      attempt: attemptOf({ state: 'awaiting_input', label: '客户 A', qrUrl: 'https://x', remainingSeconds: 30 }),
    }
    expect(parseImSetup(weixinSnapshot)).toBeDefined()
    for (const code of ['qr_request_rejected', 'poll_failed', 'invalid_response', 'already_bound', 'verify_code_blocked', 'credentials_incomplete'] as const) {
      expect(parseImSetup({ ...SETUP_VIEW, attempt: attemptOf({ state: 'error', error: { code, message: 'fixed' } }) })).toBeDefined()
    }
    expect(parseImSetup({ ...SETUP_VIEW, attempt: attemptOf({ state: 'polling', detail: 'scanned' }) })?.attempt?.detail).toBe('scanned')
    // 拒绝：非法 state、非法错误码、非法 detail（裸字面量直接交给 wire 解析器）。
    const bare = { schemaVersion: 1, platforms: [{ id: 'weixin', modes: ['create'] }] }
    expect(parseImSetup({ ...bare, attempt: { platform: 'weixin', mode: 'create', state: 'paused' } })).toBeUndefined()
    expect(parseImSetup({ ...bare, attempt: { platform: 'weixin', mode: 'create', state: 'error', error: { code: 'unknown_code', message: 'x' } } })).toBeUndefined()
    expect(parseImSetup({ ...bare, attempt: { platform: 'weixin', mode: 'create', state: 'polling', detail: 'other' } })).toBeUndefined()
    // 经真实渲染路径：接受的微信快照推给组件，扫码面板渲染（不是未加载）。
    const setup = setupPollerOf(weixinSnapshot)
    act(() => { root.render(<ImSection {...sectionProps({ createSetup: () => setup })} />) })
    await openWeixinTab()
    expect(container.textContent).toContain('setupQrHeadingWithLabel')
    expect(container.textContent).not.toContain('setupFailed')
  })

  it('status 负载的 setup 存在但畸形时整体拒绝（与 manual 同口径响亮失败）', () => {
    const base = { schemaVersion: 1, fields: [{ key: 'botId', secret: false }], manual: false }
    expect(parseImStatus({ schemaVersion: 1, platforms: [{ id: 'weixin', ...base, setup: { route: '/x', modes: ['create'], label: 'required' } }], bots: [] })).toBeDefined()
    for (const bad of [
      { route: 42, modes: ['create'], label: 'required' },
      { route: '/x', modes: ['create', 'nope'], label: 'required' },
      { route: '/x', modes: ['create'], label: 'sometimes' },
      { modes: ['create'], label: 'required' },
      'garbage',
    ]) {
      expect(parseImStatus({ schemaVersion: 1, platforms: [{ id: 'weixin', ...base, setup: bad }], bots: [] })).toBeUndefined()
    }
  })

  it('词典 zh / en 键集一致，微信词条中英成对', async () => {
    const { zh, en } = await import('../../src/client/locales.ts')
    expect(Object.keys(zh).sort()).toEqual(Object.keys(en).sort())
    expect(zh['platform.weixin']).toBe('微信')
    expect(en['platform.weixin']).toBe('WeChat')
    expect(zh['setupError.already_bound']).toContain('已接入')
    expect(zh['stateFatal.weixin']).toContain('解绑')
    expect(en['stateFatal.weixin']).toContain('unbind')
    expect(zh.setupFormTitle).toContain('微信')
    expect(zh.setupLabel).toBe('客户名称')
    expect(zh.setupVerifyCodeSubmit).toBe('提交配对码')
  })
})
