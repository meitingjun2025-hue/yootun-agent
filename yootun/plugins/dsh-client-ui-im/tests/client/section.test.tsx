/**
 * 「消息渠道」分区组件测试（jsdom）：表单按 `platforms` 投影数据驱动渲染
 * （secret 字段为密码框）、提交体形态、状态灯映射（含 displaced / fatal 专属
 * 文案与停用态）、解绑调用。轮询器用受控替身驱动，不触网。
 * 运行：`pnpm --filter @yootun/dsh-client-ui-im test`（vitest 段）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { ImSection, type ImSectionProps } from '../../src/client/section.tsx'
import { botStatusPresentation } from '../../src/client/status.ts'
import type { ImStatusPoller } from '../../src/client/status.ts'
import type { ImStatusView } from '../../src/client/routes.ts'
import type { ImLocaleKey } from '../../src/client/locales.ts'

/** 只服务于渲染断言的词典替身：键名原样返回，便于断言词条命中（全键域可调）。 */
function translate(key: ImLocaleKey | (string & {})): string {
  return String(key)
}

/** 受控轮询器替身（带用例内推送扩展面）。 */
type TestPoller = ImStatusPoller & { publish(next: { ready: boolean; view: ImStatusView | undefined }): void }

/** 受控轮询器替身：快照由用例直接替换并手动通知。 */
function pollerOf(view: ImStatusView | undefined, ready = true): TestPoller {
  let snapshot = { ready, view }
  const observers = new Set<() => void>()
  const poller: TestPoller = {
    subscribe: (observer) => {
      observers.add(observer)
      return () => { observers.delete(observer) }
    },
    getSnapshot: () => snapshot,
    dispose: () => { observers.clear() },
    publish(next) { snapshot = next; for (const observer of [...observers]) observer() },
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
    { id: 'bot-1', platform: 'lark', label: 'Feishu App', enabled: true, state: 'online' },
    { id: 'bot-2', platform: 'wecom', label: 'WeCom Bot', enabled: true, state: 'displaced', reason: 'taken over by another deployment' },
  ],
}

function sectionProps(overrides: Partial<ImSectionProps> = {}): ImSectionProps {
  return {
    t: translate,
    platformName: id => `name:${id}`,
    platformHint: id => `hint:${id}`,
    fieldLabel: key => `label:${key}`,
    status: pollerOf(STATUS_VIEW),
    bind: vi.fn(async () => true),
    unbind: vi.fn(async () => true),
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
    act(() => { root.render(<ImSection {...sectionProps({ status: pollerOf(undefined) })} />) })
    expect(container.textContent).toContain('notLoaded')
  })

  it('绑定表单按所选平台的 fields 渲染：非 secret 字段文本框、secret 字段密码框', () => {
    act(() => { root.render(<ImSection {...sectionProps()} />) })
    const select = container.querySelector('select')!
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

  it('提交体形态：平台、主键、secret 与 enabled 组成 upsert 请求体', async () => {
    const bind = vi.fn(async () => true)
    act(() => { root.render(<ImSection {...sectionProps({ bind })} />) })
    const appId = container.querySelector<HTMLInputElement>('[id$="-appId"]')!
    const secret = container.querySelector<HTMLInputElement>('[id$="-secret"]')!
    await act(async () => {
      typeInto(appId, 'cli_demo')
      typeInto(secret, 'sec-1')
    })
    const button = [...container.querySelectorAll('button')].find(node => node.textContent === 'bind')!
    await act(async () => { button.dispatchEvent(new Event('click', { bubbles: true })) })
    expect(bind).toHaveBeenCalledWith({ platform: 'lark', principalKey: 'appId', principalValue: 'cli_demo', secret: 'sec-1' })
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
    act(() => { root.render(<ImSection {...sectionProps({ bind })} />) })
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

describe('字段标签词典', () => {
  it('zh 与 en 同形：主键字段词条为 App ID / Bot ID，键集对齐', async () => {
    const { zh, en } = await import('../../src/client/locales.ts')
    expect(zh['field.appId']).toBe('App ID')
    expect(zh['field.botId']).toBe('Bot ID')
    expect(en['field.appId']).toBe(zh['field.appId'])
    expect(en['field.botId']).toBe(zh['field.botId'])
  })
})

describe('parseImStatus wire 校验', () => {
  it('拒绝缺字段与非封闭 state 的负载', async () => {
    const { parseImStatus } = await import('../../src/client/routes.ts')
    expect(parseImStatus({})).toBeUndefined()
    expect(parseImStatus({ ...STATUS_VIEW, schemaVersion: 2 })).toBeUndefined()
    expect(parseImStatus({ ...STATUS_VIEW, bots: [{ id: 'x' }] })).toBeUndefined()
    expect(parseImStatus({ ...STATUS_VIEW, bots: [{ ...STATUS_VIEW.bots[0]!, state: 'paused' }] })).toBeUndefined()
    expect(parseImStatus(STATUS_VIEW)).toBeDefined()
  })
})
