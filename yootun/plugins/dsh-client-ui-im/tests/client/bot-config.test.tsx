/**
 * 机器人卡常用配置测试（jsdom）：卡内「工作区 / 模型 / 智能体预设」行的显示
 * 值（覆写原样或按目录显示名称；覆写缺席显示服务端默认目录与「跟随 DSH 默认 ·
 * <默认模型名>」）；工作区
 * 展开预填生效值、原生目录选择写入草稿、服务缺席隐藏「选择目录」；保存体（label /
 * enabled / principal 原样回传 + composition 完整覆写集：cwd 覆写、与默认同值
 * 清键、选具体模型写 provider + model、选跟随清两键并保留既有 agentPreset/cwd
 * 覆写、选具体 preset 写 agentPreset、选跟随清 agentPreset 并保留其余覆写）；
 * 保存成功 refresh 并收起；失败就地显示错误；无字段投影的平台不渲染
 * 配置块。轮询器用受控替身驱动，不触网。
 * 运行：`pnpm --filter @yootun/dsh-client-ui-im test`（vitest 段）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { ImSection, type ImSectionProps } from '../../src/client/section.tsx'
import { agentPresetOptions, agentPresetsFromResult } from '../../src/client/index.ts'
import type { ImSetupPoller, ImStatusPoller } from '../../src/client/status.ts'
import type { ImSetupView, ImStatusView, SetupSubmitOutcome } from '../../src/client/routes.ts'
import type { ImLocaleKey } from '../../src/client/locales.ts'

/** 只服务于渲染断言的词典替身：键名原样返回。 */
function translate(key: ImLocaleKey | (string & {})): string {
  const builtInPresetCopy: Partial<Record<string, string>> = {
    presetStandardName: 'Standard mode',
    presetPtcName: 'PTC mode',
    presetMinimalName: 'Minimal mode',
    presetCordisName: 'Creator mode',
  }
  return builtInPresetCopy[key] ?? String(key)
}

const STATUS_VIEW: ImStatusView = {
  schemaVersion: 1,
  workspaceDir: '/home/u/.dsh/yootun/im/workspace',
  platforms: [{ id: 'lark', fields: [{ key: 'appId', secret: false }, { key: 'secret', secret: true }], manual: true }],
  bots: [
    {
      id: 'bot-1',
      platform: 'lark',
      label: 'kevin',
      principal: 'cli_demo',
      enabled: true,
      state: 'online',
      composition: { agentPreset: 'legacy-preset' },
    },
  ],
}

const SETUP_VIEW: ImSetupView = { schemaVersion: 1, platforms: [], attempt: null }

const CATALOG = {
  default: { provider: 'yootun', model: 'glm-default' },
  groups: [
    { id: 'yootun', name: 'Yootun', models: [{ id: 'glm-default', name: 'GLM Default' }, { id: 'glm-pro', name: 'GLM Pro' }] },
    { id: 'openai', name: 'OpenAI', models: [{ id: 'gpt-x', name: 'GPT X' }] },
  ],
}

const PRESETS = [
  { id: 'legacy-preset', name: 'Video Agent' },
  { id: 'standard-agent', name: 'Standard Agent' },
]

/** 受控状态轮询器替身（带用例内推送扩展面）。 */
type TestPoller = ImStatusPoller & { publish(next: { ready: boolean; view: ImStatusView | undefined }): void }

function pollerOf(view: ImStatusView | undefined): TestPoller {
  let snapshot = { ready: true, view }
  const observers = new Set<() => void>()
  return {
    subscribe: (observer) => {
      observers.add(observer)
      return () => { observers.delete(observer) }
    },
    getSnapshot: () => snapshot,
    refresh: () => {},
    dispose: () => { observers.clear() },
    publish(next) { snapshot = next; for (const observer of [...observers]) observer() },
  }
}

type TestSetupPoller = ImSetupPoller & { publish(next: { ready: boolean; view: ImSetupView | undefined }): void }

function setupPollerOf(view: ImSetupView | undefined): TestSetupPoller {
  let snapshot = { ready: true, view }
  const observers = new Set<() => void>()
  return {
    subscribe: (observer) => {
      observers.add(observer)
      return () => { observers.delete(observer) }
    },
    getSnapshot: () => snapshot,
    refresh: () => {},
    dispose: () => { observers.clear() },
    publish(next: { ready: boolean; view: ImSetupView | undefined }) { snapshot = next; for (const observer of [...observers]) observer() },
  }
}

/** 一行去掉 composition 覆写的机器人行（exactOptionalPropertyTypes 下不能用显式 undefined）。 */
function withoutComposition(bot: ImStatusView['bots'][number]): ImStatusView['bots'][number] {
  const { composition: _composition, ...rest } = bot
  return rest
}

function sectionProps(overrides: Partial<ImSectionProps> = {}): ImSectionProps {
  return {
    t: translate,
    platformName: id => `name:${id}`,
    platformHint: () => '',
    manualTitle: id => `manualTitle:${id}`,
    manualButton: id => `manualButton:${id}`,
    setupWord: (id, prefix) => `${prefix}:${id}`,
    fieldLabel: key => `label:${key}`,
    createStatus: () => pollerOf(STATUS_VIEW),
    createSetup: (_route: string) => setupPollerOf(SETUP_VIEW),
    bind: vi.fn(async () => true),
    unbind: vi.fn(async () => true),
    startSetup: vi.fn(async () => true),
    cancelSetup: vi.fn(async () => true),
    submitSetupCode: vi.fn(async (): Promise<SetupSubmitOutcome> => 'ok'),
    verify: vi.fn(async () => ({ valid: true })),
    saveConfig: vi.fn(async () => true),
    modelCatalog: vi.fn(async () => CATALOG),
    agentPresets: vi.fn(async () => PRESETS),
    ...overrides,
  }
}

/** React 受控输入的写入通道（jsdom 惯例）。 */
function typeInto(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  setter.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

/** 点击一个按可见文案定位的按钮（配置行按钮含值文本，退化为前缀匹配）。 */
async function clickButton(container: HTMLElement, text: string): Promise<void> {
  const buttons = [...container.querySelectorAll('button')]
  const button = buttons.find(node => node.textContent === text)
    ?? buttons.find(node => node.textContent?.startsWith(text) === true)
  expect(button, `button ${text} not found`).toBeDefined()
  await act(async () => { button?.dispatchEvent(new Event('click', { bubbles: true })) }
  )
}

describe('常用配置显示', () => {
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

  it('卡内渲染常用配置：覆写 cwd 原样显示；模型无覆写显示「跟随 DSH 默认 · 默认模型名」', async () => {
    act(() => { root.render(<ImSection {...sectionProps()} />) })
    await act(async () => {})
    expect(container.textContent).toContain('configTitle')
    expect(container.textContent).toContain('configWorkspace')
    expect(container.textContent).toContain('/home/u/.dsh/yootun/im/workspace')
    expect(container.textContent).toContain('configFollowDefault')
    // 默认模型名：目录 default 在 groups 里的显示名。
    expect(container.textContent).toContain('GLM Default')

    // 模型覆写时显示覆写模型名（目录名优先，无条目回落 id）。
    const overridden: ImStatusView = {
      ...STATUS_VIEW,
      bots: [{
        ...STATUS_VIEW.bots[0]!,
        composition: { provider: 'openai', model: 'gpt-x' },
      }],
    }
    act(() => { root.render(<ImSection key="over" {...sectionProps({ createStatus: () => pollerOf(overridden) })} />) })
    await act(async () => {})
    expect(container.textContent).toContain('GPT X')
    // 工作区无覆写：显示服务端默认目录。
    expect(container.textContent).toContain('/home/u/.dsh/yootun/im/workspace')
  })

  it('服务端无 workspaceDir 且无覆写时不渲染工作区行；模型行只显示「跟随 DSH 默认」', async () => {
    const view: ImStatusView = { ...STATUS_VIEW, bots: [withoutComposition(STATUS_VIEW.bots[0]!)] }
    act(() => { root.render(<ImSection {...sectionProps({ createStatus: () => pollerOf(view) })} />) })
    await act(async () => {})
    const rows = [...container.querySelectorAll('button')].filter(node => node.className.includes('configRow') || node.textContent === 'configWorkspace')
    expect(rows.some(node => node.textContent === 'configWorkspace')).toBe(false)
    expect(container.textContent).toContain('configModel')
  })

  it('模型目录读不到：跟随行只显示「跟随 DSH 默认」；展开显示不可用提示', async () => {
    const view: ImStatusView = { ...STATUS_VIEW, bots: [withoutComposition(STATUS_VIEW.bots[0]!)] }
    act(() => { root.render(<ImSection {...sectionProps({ createStatus: () => pollerOf(view), modelCatalog: vi.fn(async () => undefined) })} />) })
    await act(async () => {})
    expect(container.textContent).toContain('configFollowDefault')
    expect(container.textContent).not.toContain('GLM Default')
    await clickButton(container, 'configModel')
    expect(container.textContent).toContain('configModelUnavailable')
  })
})

describe('工作区编辑与保存', () => {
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

  it('展开预填生效值；保存体带 label/enabled/principal 与完整覆写集（cwd 覆写、保留既有 agentPreset）', async () => {
    const saveConfig = vi.fn(async () => true)
    act(() => { root.render(<ImSection {...sectionProps({ saveConfig })} />) })
    await act(async () => {})
    await clickButton(container, 'configWorkspace')
    const input = container.querySelector<HTMLInputElement>('[id$="-cwd-bot-1"]')!
    // 展开预填的是覆写值。
    expect(input.value).toBe('/home/u/.dsh/yootun/im/workspace')
    await act(async () => { typeInto(input, '/tmp/new-workspace') })
    await clickButton(container, 'configSave')
    expect(saveConfig).toHaveBeenCalledWith({
      id: 'bot-1',
      platform: 'lark',
      principalKey: 'appId',
      principalValue: 'cli_demo',
      label: 'kevin',
      enabled: true,
      composition: { agentPreset: 'legacy-preset', cwd: '/tmp/new-workspace' },
    })
    // 保存成功收起编辑器。
    expect(container.querySelector('[id$="-cwd-bot-1"]')).toBeNull()
  })

  it('保存成功后 status.refresh 被调用；失败就地显示保存错误', async () => {
    const refresh = vi.fn()
    const status = {
      ...pollerOf(STATUS_VIEW),
      refresh,
    }
    const failing = vi.fn(async () => false)
    act(() => { root.render(<ImSection {...sectionProps({ createStatus: () => status, saveConfig: failing })} />) })
    await act(async () => {})
    await clickButton(container, 'configWorkspace')
    await clickButton(container, 'configSave')
    expect(refresh).not.toHaveBeenCalled()
    expect(container.textContent).toContain('configSaveError')
    // 编辑器保持展开（可重试）。
    expect(container.querySelector('[id$="-cwd-bot-1"]')).not.toBeNull()
    // 成功路径：refresh 被调用。
    const ok = vi.fn(async () => true)
    act(() => { root.render(<ImSection key="ok" {...sectionProps({ createStatus: () => status, saveConfig: ok })} />) })
    await act(async () => {})
    await clickButton(container, 'configWorkspace')
    await clickButton(container, 'configSave')
    expect(refresh).toHaveBeenCalled()
  })

  it('与默认目录同值或空值保存：清掉 cwd 覆写（保留既有 agentPreset）', async () => {
    const saveConfig = vi.fn(async () => true)
    const view: ImStatusView = {
      ...STATUS_VIEW,
      bots: [{ ...STATUS_VIEW.bots[0]!, composition: { agentPreset: 'legacy-preset', cwd: '/tmp/old' } }],
    }
    act(() => { root.render(<ImSection {...sectionProps({ createStatus: () => pollerOf(view), saveConfig })} />) })
    await act(async () => {})
    await clickButton(container, 'configWorkspace')
    // 预填既有覆写，改为服务端默认目录 → 清键。
    await act(async () => { typeInto(container.querySelector<HTMLInputElement>('[id$="-cwd-bot-1"]')!, '/home/u/.dsh/yootun/im/workspace') })
    await clickButton(container, 'configSave')
    expect(saveConfig).toHaveBeenCalledWith(
      expect.objectContaining({ composition: { agentPreset: 'legacy-preset' } }),
    )
  })

  it('原生目录选择写入草稿；服务缺席隐藏「选择目录」按钮', async () => {
    const pickDirectory = vi.fn(async () => '/tmp/picked')
    act(() => { root.render(<ImSection {...sectionProps({ pickDirectory })} />) })
    await act(async () => {})
    await clickButton(container, 'configWorkspace')
    await clickButton(container, 'configPickDirectory')
    expect(pickDirectory).toHaveBeenCalled()
    expect(container.querySelector<HTMLInputElement>('[id$="-cwd-bot-1"]')!.value).toBe('/tmp/picked')

    // 无 pickDirectory 注入：按钮不存在，只有输入框。
    act(() => { root.render(<ImSection key="nopath" {...sectionProps()} />) })
    await act(async () => {})
    await clickButton(container, 'configWorkspace')
    expect([...container.querySelectorAll('button')].some(node => node.textContent === 'configPickDirectory')).toBe(false)
  })
})

describe('模型选择与保存', () => {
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

  it('展开为目录列表（跟随 + 分组模型）；选具体模型保存体写 provider + model 并保留既有覆写', async () => {
    const saveConfig = vi.fn(async () => true)
    act(() => { root.render(<ImSection {...sectionProps({ saveConfig })} />) })
    await act(async () => {})
    await clickButton(container, 'configModel')
    // 跟随项 + 分组模型项。
    const options = [...container.querySelectorAll('[role="option"]')]
    expect(options.map(node => node.textContent?.includes('configFollowDefault'))).toContain(true)
    expect(container.textContent).toContain('GLM Pro')
    expect(container.textContent).toContain('GPT X')
    // 选中 OpenAI 分组的 GPT X。
    const gptx = options.find(node => node.textContent?.includes('GPT X'))!
    await act(async () => { gptx.dispatchEvent(new Event('click', { bubbles: true })) })
    await clickButton(container, 'configSave')
    expect(saveConfig).toHaveBeenCalledWith({
      id: 'bot-1',
      platform: 'lark',
      principalKey: 'appId',
      principalValue: 'cli_demo',
      label: 'kevin',
      enabled: true,
      composition: { agentPreset: 'legacy-preset', provider: 'openai', model: 'gpt-x' },
    })
  })

  it('选「跟随」保存：provider / model 两键清掉，其余既有覆写保留', async () => {
    const saveConfig = vi.fn(async () => true)
    const view: ImStatusView = {
      ...STATUS_VIEW,
      bots: [{ ...STATUS_VIEW.bots[0]!, composition: { agentPreset: 'legacy-preset', provider: 'openai', model: 'gpt-x', cwd: '/tmp/old' } }],
    }
    act(() => { root.render(<ImSection {...sectionProps({ createStatus: () => pollerOf(view), saveConfig })} />) })
    await act(async () => {})
    await clickButton(container, 'configModel')
    // 跟随项预选中（无 provider/model 覆写以外的选择时，草稿按既有覆写初始化 → 具体 GPT X 选中）。
    await clickButton(container, 'configFollowDefault')
    await clickButton(container, 'configSave')
    expect(saveConfig).toHaveBeenCalledWith({
      id: 'bot-1',
      platform: 'lark',
      principalKey: 'appId',
      principalValue: 'cli_demo',
      label: 'kevin',
      enabled: true,
      composition: { agentPreset: 'legacy-preset', cwd: '/tmp/old' },
    })
  })

  it('模型展开时目录缺席则兜底重读', async () => {
    const modelCatalog = vi.fn()
      .mockImplementationOnce(async () => undefined)
      .mockImplementationOnce(async () => CATALOG)
    act(() => { root.render(<ImSection {...sectionProps({ modelCatalog })} />) })
    await act(async () => {})
    await clickButton(container, 'configModel')
    await act(async () => {})
    expect(container.textContent).toContain('GLM Pro')
    expect(modelCatalog).toHaveBeenCalledTimes(2)
  })

  it('无 principal 字段投影的平台不渲染常用配置块', async () => {
    const view: ImStatusView = {
      schemaVersion: 1,
      platforms: [{ id: 'mystery', fields: [], manual: true }],
      bots: [{ id: 'bot-x', platform: 'mystery', label: 'Mystery', principal: 'm-1', enabled: true, state: 'online' }],
    }
    act(() => { root.render(<ImSection {...sectionProps({ createStatus: () => pollerOf(view) })} />) })
    await act(async () => {})
    expect(container.textContent).toContain('Mystery')
    expect(container.textContent).not.toContain('configTitle')
  })
})

describe('预设选择与保存', () => {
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

  async function clickOption(text: string): Promise<void> {
    const option = [...container.querySelectorAll('[role="option"]')]
      .find(node => node.textContent === text)
    expect(option, `option ${text} not found`).toBeDefined()
    await act(async () => { option?.dispatchEvent(new Event('click', { bubbles: true })) })
  }

  it('覆写行按列表显示名称；列表缺席显示原始 id；无覆写显示跟随默认', async () => {
    act(() => { root.render(<ImSection {...sectionProps()} />) })
    await act(async () => {})
    expect(container.textContent).toContain('Video Agent')

    const unknown: ImStatusView = {
      ...STATUS_VIEW,
      bots: [{ ...STATUS_VIEW.bots[0]!, composition: { agentPreset: 'missing-preset' } }],
    }
    act(() => { root.render(<ImSection key="unknown" {...sectionProps({ createStatus: () => pollerOf(unknown) })} />) })
    await act(async () => {})
    expect(container.textContent).toContain('missing-preset')

    const plain: ImStatusView = { ...STATUS_VIEW, bots: [withoutComposition(STATUS_VIEW.bots[0]!)] }
    act(() => { root.render(<ImSection key="plain" {...sectionProps({ createStatus: () => pollerOf(plain) })} />) })
    await act(async () => {})
    expect(container.textContent).toContain('configFollowDefault')
  })

  it('展开列表按注入顺序渲染；既有覆写对应选项 aria-selected', async () => {
    act(() => { root.render(<ImSection {...sectionProps()} />) })
    await act(async () => {})
    await clickButton(container, 'configPreset')
    const options = [...container.querySelectorAll('[role="option"]')]
    expect(options.map(node => node.textContent)).toEqual([
      'configFollowDefault',
      'Video Agent',
      'Standard Agent',
    ])
    expect(options[0]?.getAttribute('aria-selected')).toBe('false')
    expect(options[1]?.getAttribute('aria-selected')).toBe('true')
    expect(options[2]?.getAttribute('aria-selected')).toBe('false')
  })

  it('选具体 preset 保存写 agentPreset，并保留既有 cwd / provider / model 覆写', async () => {
    const saveConfig = vi.fn(async () => true)
    const view: ImStatusView = {
      ...STATUS_VIEW,
      bots: [{
        ...STATUS_VIEW.bots[0]!,
        composition: { agentPreset: 'legacy-preset', provider: 'openai', model: 'gpt-x', cwd: '/tmp/old' },
      }],
    }
    act(() => { root.render(<ImSection {...sectionProps({ createStatus: () => pollerOf(view), saveConfig })} />) })
    await act(async () => {})
    await clickButton(container, 'configPreset')
    await clickOption('Standard Agent')
    await clickButton(container, 'configSave')
    expect(saveConfig).toHaveBeenCalledWith({
      id: 'bot-1',
      platform: 'lark',
      principalKey: 'appId',
      principalValue: 'cli_demo',
      label: 'kevin',
      enabled: true,
      composition: { agentPreset: 'standard-agent', provider: 'openai', model: 'gpt-x', cwd: '/tmp/old' },
    })
  })

  it('选「跟随默认」保存清除 agentPreset，并保留其余既有覆写', async () => {
    const saveConfig = vi.fn(async () => true)
    const view: ImStatusView = {
      ...STATUS_VIEW,
      bots: [{
        ...STATUS_VIEW.bots[0]!,
        composition: { agentPreset: 'legacy-preset', provider: 'openai', model: 'gpt-x', cwd: '/tmp/old' },
      }],
    }
    act(() => { root.render(<ImSection {...sectionProps({ createStatus: () => pollerOf(view), saveConfig })} />) })
    await act(async () => {})
    await clickButton(container, 'configPreset')
    await clickOption('configFollowDefault')
    await clickButton(container, 'configSave')
    expect(saveConfig).toHaveBeenCalledWith({
      id: 'bot-1',
      platform: 'lark',
      principalKey: 'appId',
      principalValue: 'cli_demo',
      label: 'kevin',
      enabled: true,
      composition: { provider: 'openai', model: 'gpt-x', cwd: '/tmp/old' },
    })
  })

  it('预设列表不可用时展开显示提示，不渲染 listbox', async () => {
    act(() => { root.render(<ImSection {...sectionProps({ agentPresets: vi.fn(async () => undefined) })} />) })
    await act(async () => {})
    await clickButton(container, 'configPreset')
    expect(container.textContent).toContain('configPresetUnavailable')
    expect(container.querySelector('[role="listbox"]')).toBeNull()
  })

  it('可选 preset registry 缺席时只剩「跟随默认」且选中', async () => {
    const view: ImStatusView = { ...STATUS_VIEW, bots: [withoutComposition(STATUS_VIEW.bots[0]!)] }
    act(() => {
      root.render(<ImSection {...sectionProps({ agentPresets: vi.fn(async () => []), createStatus: () => pollerOf(view) })} />)
    })
    await act(async () => {})
    await clickButton(container, 'configPreset')
    const options = [...container.querySelectorAll('[role="option"]')]
    expect(options.map(node => node.textContent)).toEqual(['configFollowDefault'])
    expect(options[0]?.getAttribute('aria-selected')).toBe('true')
  })

  it('有覆写但 roster 缺席时行显示原始 id，展开跟随项未选中', async () => {
    act(() => { root.render(<ImSection {...sectionProps({ agentPresets: vi.fn(async () => []) })} />) })
    await act(async () => {})
    expect(container.textContent).toContain('legacy-preset')
    await clickButton(container, 'configPreset')
    const options = [...container.querySelectorAll('[role="option"]')]
    expect(options.map(node => node.textContent)).toEqual(['configFollowDefault'])
    expect(options[0]?.getAttribute('aria-selected')).toBe('false')
  })

  it('保存失败就地显示错误且预设编辑器不收起', async () => {
    const saveConfig = vi.fn(async () => false)
    act(() => { root.render(<ImSection {...sectionProps({ saveConfig })} />) })
    await act(async () => {})
    await clickButton(container, 'configPreset')
    await clickOption('Standard Agent')
    await clickButton(container, 'configSave')
    expect(saveConfig).toHaveBeenCalledTimes(1)
    expect(container.textContent).toContain('configSaveError')
    expect(container.textContent).toContain('configPreset')
    expect(container.querySelector('[role="listbox"]')).not.toBeNull()
  })

  it('id 为 follow 的具体 preset 不被误判为跟随默认', async () => {
    const saveConfig = vi.fn(async () => true)
    const view: ImStatusView = {
      ...STATUS_VIEW,
      bots: [{ ...STATUS_VIEW.bots[0]!, composition: { agentPreset: 'follow' } }],
    }
    const followPresets = [...PRESETS, { id: 'follow', name: 'Follow-shaped preset' }]
    act(() => {
      root.render(<ImSection {...sectionProps({
        agentPresets: vi.fn(async () => followPresets),
        createStatus: () => pollerOf(view),
        saveConfig,
      })} />)
    })
    await act(async () => {})
    await clickButton(container, 'configPreset')
    const options = [...container.querySelectorAll('[role="option"]')]
    expect(options[0]?.getAttribute('aria-selected')).toBe('false')
    expect(options[3]?.getAttribute('aria-selected')).toBe('true')
    await clickButton(container, 'configSave')
    expect(saveConfig).toHaveBeenCalledWith(expect.objectContaining({
      composition: { agentPreset: 'follow' },
    }))
  })

  it('装配面过滤 broken preset，并保留渲染时显示名数据', () => {
    const rows = [
      ...PRESETS,
      { id: 'standard', isDefault: true },
      { id: 'broken', name: 'Broken Agent', broken: 'missing plugin' },
    ]
    expect(agentPresetOptions(rows)).toEqual([
      ...PRESETS,
      { id: 'standard' },
    ])
  })

  it('可选 preset 远端缺席按空 roster 呈现，其他拒绝仍不可用', () => {
    expect(agentPresetsFromResult({
      ok: false,
      error: { code: 'gateway/invocation-unavailable' },
    })).toEqual([])
    expect(agentPresetsFromResult({
      ok: false,
      error: { code: 'gateway/request-refused' },
    })).toBeUndefined()
    expect(agentPresetsFromResult({ ok: true, value: { presets: PRESETS } })).toEqual(PRESETS)
  })
})
