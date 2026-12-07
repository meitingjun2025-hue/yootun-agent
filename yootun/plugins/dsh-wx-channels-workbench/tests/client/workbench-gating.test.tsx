/**
 * 视频号工作台可见性接入门禁：用真实 Cordis Context 驱动 `apply`，用结构化 slots /
 * locale / access 替身核对注册快照、授权撤回、恢复与完整清理。
 * 运行：`pnpm --filter @yootun/dsh-wx-channels-workbench test`（vitest 段）。
 */
// @vitest-environment jsdom
import { Context } from '@deepseek-ai/cordis'
import type { WorkbenchAccessService, WorkbenchId, WorkbenchAccessState } from '@yootun/dsh-workbench-access'
import { afterEach, describe, expect, it } from 'vitest'
import { apply, NS, PANEL_ID, PANEL_ORDER, WORKBENCH_ID, zh } from '../../src/client/index.ts'

/** fake slots 记录的一条注册（只保留 apply 实际设置的字段）。 */
interface FakeRegistrationOptions {
  name: string
  key?: string
  id?: string
  order?: number
  locale?: string
  label?: () => string
  inject?: () => unknown
}

/** fake slots 对外暴露的注册项。 */
interface FakeSlotEntry {
  readonly name: string
  readonly key: string | undefined
  readonly id: string | undefined
  readonly order: number | undefined
  readonly locale: string | undefined
  readonly label: (() => string) | undefined
}

/** fake slots 的一次 declaration injection（含当前 registration 清理函数）。 */
interface FakeInjection {
  readonly slotName: string
  dispose: () => void
}

/** 与 apply 消费面同构的 slots 替身：同步注入、同步注册、清理幂等。 */
class FakeSlots {
  readonly entries = new Map<string, FakeSlotEntry[]>()
  readonly injections: FakeInjection[] = []

  inject(slotName: string, callback: () => (() => void)): () => void {
    let live = false
    let registration: (() => void) | undefined
    const setup = (): void => {
      if (live) return
      registration = callback()
      live = true
    }
    setup()
    const injection: FakeInjection = {
      slotName,
      dispose: () => {
        if (!live) return
        live = false
        registration?.()
        registration = undefined
        const index = this.injections.indexOf(injection)
        if (index >= 0) this.injections.splice(index, 1)
      },
    }
    this.injections.push(injection)
    return injection.dispose
  }

  register(options: FakeRegistrationOptions, _component: unknown): () => void {
    const entry: FakeSlotEntry = {
      name: options.name,
      key: options.key,
      id: options.id,
      order: options.order,
      locale: options.locale,
      label: options.label,
    }
    const list = this.entries.get(options.name) ?? []
    list.push(entry)
    this.entries.set(options.name, list)
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      const next = this.entries.get(options.name)?.filter(item => item !== entry) ?? []
      this.entries.set(options.name, next)
    }
  }

  entriesOfSlot(slotName: string): readonly FakeSlotEntry[] {
    return this.entries.get(slotName) ?? []
  }
}

/** fake access 状态值直接取真实状态契约，避免 root 重复导出实现类型。 */
type FakeAccessStatus = WorkbenchAccessState['status']

/** 与 apply 消费面同构的 locale 替身；只实现页面挂载用到的 face。 */
class FakeLocale {
  readonly registered: Array<{ namespace: string }> = []
  private readonly listeners = new Set<() => void>()

  bind(namespace: string): (key: string, values?: Record<string, string | number>) => string {
    if (namespace !== NS) throw new Error(`unexpected locale namespace: ${namespace}`)
    return (key, values) => {
      const text = zh[key as keyof typeof zh]
      if (text === undefined) throw new Error(`unexpected locale key: ${key}`)
      if (values === undefined) return text
      return text.replace(/\{(\w+)\}/gu, (match, token: string) => {
        const value = values[token]
        return value === undefined ? match : String(value)
      })
    }
  }

  register(namespace: string): () => void {
    this.registered.push({ namespace })
    return () => { this.registered.length = 0 }
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  getSnapshot(): { active: string } {
    return { active: 'zh' }
  }
}

/** 真实 whileAllowed 语义替身；同时暴露 gating disposer 供最终清理断言。 */
class FakeAccess implements WorkbenchAccessService {
  private status: FakeAccessStatus = 'unrestricted'
  private allowed: readonly WorkbenchId[] | null = null
  private readonly listeners = new Set<() => void>()
  readonly gateDisposers: Array<() => void> = []
  readonly subscriptions = new Set<() => void>()

  readonly state = {
    getSnapshot: (): WorkbenchAccessState => ({ status: this.status, allowed: this.allowed, reason: null }),
    subscribe: (listener: () => void): (() => void) => {
      this.subscriptions.add(listener)
      this.listeners.add(listener)
      return () => {
        this.subscriptions.delete(listener)
        this.listeners.delete(listener)
      }
    },
  }

  constructor() {
    this.status = 'unrestricted'
    this.allowed = null
  }

  restrict(allowed: readonly WorkbenchId[]): void {
    this.status = 'restricted'
    this.allowed = [...allowed]
    for (const listener of [...this.listeners]) listener()
  }

  async refresh(): Promise<void> {}

  isAllowed(id: WorkbenchId): boolean {
    if (this.status !== 'restricted') return true
    return this.allowed?.includes(id) ?? true
  }

  whileAllowed(id: WorkbenchId, register: () => () => void): () => void {
    let registration: (() => void) | undefined
    const sync = (): void => {
      if (this.isAllowed(id)) {
        if (registration === undefined) registration = register()
        return
      }
      registration?.()
      registration = undefined
    }
    sync()
    const unsubscribe = (): void => {
      registration?.()
      registration = undefined
    }
    const unsubscribeState = this.state.subscribe(sync)
    const dispose = (): void => {
      unsubscribeState()
      unsubscribe()
      const index = this.gateDisposers.indexOf(dispose)
      if (index >= 0) this.gateDisposers.splice(index, 1)
    }
    this.gateDisposers.push(dispose)
    return dispose
  }
}

function setupContext(): { ctx: Context; slots: FakeSlots; locale: FakeLocale; access: FakeAccess } {
  const ctx = new Context()
  const slots = new FakeSlots()
  const locale = new FakeLocale()
  const access = new FakeAccess()
  ctx.provide('slots', slots)
  ctx.provide('locale', locale)
  ctx.provide('yootunWorkbenchAccess', access)
  return { ctx, slots, locale, access }
}

describe('视频号工作台可见性接入门禁', () => {
  afterEach(() => {
    document.body.textContent = ''
  })

  it('unrestricted 注册快照正确，且 WORKBENCH_ID 与 PANEL_ID 对齐', () => {
    const { ctx, slots, locale, access } = setupContext()
    apply(ctx)
    expect(slots.entriesOfSlot('main')).toHaveLength(1)
    const main = slots.entriesOfSlot('main')[0]
    expect(main?.name).toBe('main')
    expect(main?.key).toBe(PANEL_ID)
    expect(main?.locale).toBe(NS)
    expect(slots.entriesOfSlot('sidebar.panellist')).toHaveLength(1)
    const entry = slots.entriesOfSlot('sidebar.panellist')[0]
    expect(entry?.name).toBe('sidebar.panellist')
    expect(entry?.id).toBe(PANEL_ID)
    expect(entry?.order).toBe(PANEL_ORDER)
    expect(entry?.locale).toBe(NS)
    expect(entry?.label?.()).toBe(zh.panel)
    expect(locale.registered).toEqual([{ namespace: NS }])
    expect(access.subscriptions.size).toBe(1)
    expect(PANEL_ID.endsWith('-workbench')).toBe(true)
    expect(PANEL_ID.slice(0, -'-workbench'.length)).toBe(WORKBENCH_ID)
  })

  it('变为禁止时撤回两个注册，恢复允许后重新注册', () => {
    const { ctx, slots, access } = setupContext()
    apply(ctx)
    expect(slots.entriesOfSlot('main')).toHaveLength(1)
    expect(slots.entriesOfSlot('sidebar.panellist')).toHaveLength(1)

    access.restrict([])
    expect(slots.entriesOfSlot('main')).toHaveLength(0)
    expect(slots.entriesOfSlot('sidebar.panellist')).toHaveLength(0)

    access.restrict([WORKBENCH_ID])
    expect(slots.entriesOfSlot('main')).toHaveLength(1)
    expect(slots.entriesOfSlot('main')[0]?.key).toBe(PANEL_ID)
    expect(slots.entriesOfSlot('sidebar.panellist')).toHaveLength(1)
    expect(slots.entriesOfSlot('sidebar.panellist')[0]?.id).toBe(PANEL_ID)
  })

  it('gating disposer 清理注册并退订 access 订阅', () => {
    const { ctx, slots, access } = setupContext()
    apply(ctx)
    expect(access.gateDisposers).toHaveLength(1)
    expect(access.subscriptions.size).toBe(1)

    for (const dispose of [...access.gateDisposers].reverse()) dispose()

    expect(slots.entriesOfSlot('main')).toHaveLength(0)
    expect(slots.entriesOfSlot('sidebar.panellist')).toHaveLength(0)
    expect(access.subscriptions.size).toBe(0)
    expect(access.gateDisposers).toHaveLength(0)
  })
})
