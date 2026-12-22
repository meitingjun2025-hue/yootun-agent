/**
 * 创作台可见性接入门禁（vitest，jsdom）：用真实 Cordis Context 驱动 `apply`，
 * slots / locale 用结构化替身；access 替身的 `creative` 判定委托
 * `@yootun/dsh-workbench-access` 的真实严格实现（`isCreativeAllowed` /
 * `whileCreativeAllowed`），核对无权不注册、注册快照与顺位 55、撤权与失联注销、
 * 同角色换人注销再注册、gating 清理，以及页面身份读面的渲染。
 * 运行：`pnpm --filter @yootun/dsh-creative-workbench test`（vitest 段）。
 */
// @vitest-environment jsdom
import { Context } from '@deepseek-ai/cordis'
import type { AccessEmployee, WorkbenchAccessState, WorkbenchId } from '@yootun/dsh-workbench-access/src/types.ts'
import {
  isCreativeAllowed,
  whileAllowed as whileLegacyAllowed,
  whileCreativeAllowed,
  type AccessEmployeeObservable,
  type AccessObservable,
  type WorkbenchAccessService,
} from '@yootun/dsh-workbench-access/src/client/service.ts'
import { render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { CreativeWorkbenchStore } from '../../src/client/creative-store.ts'
import { refZh } from '../../src/client/reference-locales.ts'
import { resultZh } from '../../src/client/result-locales.ts'
import { galleryZh } from '../../src/client/gallery-locales.ts'
import { detailZh } from '../../src/client/detail-locales.ts'
import { apply, createPromptRefLabel, NS, PANEL_ID, PANEL_ORDER, WORKBENCH_ID, zh } from '../../src/client/index.ts'
import { WorkbenchPage, type WorkbenchLocale, type WorkbenchTranslate } from '../../src/client/WorkbenchPage.tsx'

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
  readonly inject: (() => unknown) | undefined
}

/** 与 apply 消费面同构的 slots 替身：同步注入、同步注册、清理幂等。 */
class FakeSlots {
  readonly entries = new Map<string, FakeSlotEntry[]>()
  readonly injections: Array<{ slotName: string; dispose: () => void }> = []
  /** register 累计调用次数（跨重注册计数，用于「注销后重新注册」断言）。 */
  registerCalls = 0

  inject(slotName: string, callback: () => (() => void)): () => void {
    let live = false
    let registration: (() => void) | undefined
    const setup = (): void => {
      if (live) return
      registration = callback()
      live = true
    }
    setup()
    const injection = {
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
    this.registerCalls += 1
    const entry: FakeSlotEntry = {
      name: options.name,
      key: options.key,
      id: options.id,
      order: options.order,
      locale: options.locale,
      label: options.label,
      inject: options.inject,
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

/** 与 apply 消费面同构的 locale 替身；只实现页面挂载用到的 face。词典合并页面与
 * 参考条两本（注册的合并词典含全部单元；本文件只有 store 的拍平文案会解析 `ref.` 键）。 */
class FakeLocale {
  readonly registered: Array<{ namespace: string }> = []
  private readonly listeners = new Set<() => void>()
  /** 快照常量：useSyncExternalStore 要求两次变化之间引用稳定。 */
  private static readonly SNAPSHOT = { active: 'zh' }

  bind(namespace: string): (key: string, values?: Record<string, string | number>) => string {
    if (namespace !== NS) throw new Error(`unexpected locale namespace: ${namespace}`)
    return (key, values) => {
      const text = zh[key as keyof typeof zh] ?? refZh[key as keyof typeof refZh]
      if (text === undefined) throw new Error(`unexpected locale key: ${String(key)}`)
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
    return FakeLocale.SNAPSHOT
  }
}

/** The employee projection fixture shape (tools 网关解析投影同构). */
const employeeOf = (employeeId: string, displayName: string): AccessEmployee => ({ employeeId, account: `E-${employeeId}`, displayName })

/**
 * access 替身：state/employee 两轴共用一条通知链（与真实 service 同构）；
 * `creative` 判定与注册寿命完全委托 dsh-workbench-access 的真实严格实现，不复制语义。
 */
class FakeAccess implements WorkbenchAccessService {
  private status: WorkbenchAccessState['status'] = 'unknown'
  private allowed: readonly WorkbenchId[] | null = null
  private reason: string | null = null
  private currentEmployee: AccessEmployee | null = null
  private readonly listeners = new Set<() => void>()
  readonly gateDisposers: Array<() => void> = []
  readonly subscriptions = new Set<() => void>()

  readonly state: AccessObservable = {
    getSnapshot: (): WorkbenchAccessState => ({ status: this.status, allowed: this.allowed, reason: this.reason }),
    subscribe: (listener: () => void): (() => void) => {
      this.subscriptions.add(listener)
      this.listeners.add(listener)
      return () => {
        this.subscriptions.delete(listener)
        this.listeners.delete(listener)
      }
    },
  }

  readonly employee: AccessEmployeeObservable = {
    getSnapshot: (): AccessEmployee | null => this.currentEmployee,
    subscribe: (listener: () => void): (() => void) => {
      // 与 state 共用通知轴，但退订面单独登记（gating 清理断言覆盖两轴）。
      this.subscriptions.add(listener)
      this.listeners.add(listener)
      return () => {
        this.subscriptions.delete(listener)
        this.listeners.delete(listener)
      }
    },
  }

  private emit(): void {
    for (const listener of [...this.listeners]) listener()
  }

  /** 管理员视角切换：restricted 集合 + 当前可信员工投影。 */
  setRestricted(allowed: readonly WorkbenchId[], employee: AccessEmployee | null): void {
    this.status = 'restricted'
    this.allowed = [...allowed]
    this.reason = 'ok'
    this.currentEmployee = employee
    this.emit()
  }

  setUnrestricted(employee: AccessEmployee | null): void {
    this.status = 'unrestricted'
    this.allowed = null
    this.reason = 'workbench_not_activated'
    this.currentEmployee = employee
    this.emit()
  }

  setUnavailable(): void {
    this.status = 'unavailable'
    this.reason = 'host_unreachable'
    // 与真实 service 同构：unavailable 沿用上次 known 的员工快照。
    this.emit()
  }

  isAllowed(id: WorkbenchId): boolean {
    return id === 'creative'
      ? isCreativeAllowed(this.state.getSnapshot(), this.currentEmployee)
      : this.status === 'restricted' ? this.allowed?.includes(id) ?? true : true
  }

  refresh(): Promise<void> {
    return Promise.resolve()
  }

  whileAllowed(id: WorkbenchId, register: () => () => void): () => void {
    const gate = id === 'creative'
      ? whileCreativeAllowed(this.state, this.employee, register)
      : whileLegacyAllowed(this.state, (candidate) => this.isAllowed(candidate), id, register)
    const dispose = (): void => {
      gate()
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

const ALICE = employeeOf('emp-1', '甲')
const BOB = employeeOf('emp-2', '乙')

describe('创作台可见性接入门禁', () => {
  afterEach(() => {
    document.body.textContent = ''
  })

  it('unknown / 兼容开放 / 无可信员工一律不注册', () => {
    const { ctx, slots, locale, access } = setupContext()
    apply(ctx)
    expect(slots.entriesOfSlot('main')).toHaveLength(0)
    expect(slots.entriesOfSlot('sidebar.panellist')).toHaveLength(0)
    expect(locale.registered, '词典注册不依赖授权').toEqual([{ namespace: NS }])

    access.setUnrestricted(ALICE)
    expect(slots.entriesOfSlot('main')).toHaveLength(0)
    expect(slots.entriesOfSlot('sidebar.panellist')).toHaveLength(0)

    access.setRestricted(['creative'], null)
    expect(slots.entriesOfSlot('main')).toHaveLength(0)

    access.setUnavailable()
    expect(slots.entriesOfSlot('main')).toHaveLength(0)
  })

  it('显式 creative 授权注册快照正确：恰好一组面板与侧栏入口', () => {
    const { ctx, slots, access } = setupContext()
    apply(ctx)
    access.setRestricted(['creative'], ALICE)
    expect(slots.entriesOfSlot('main')).toHaveLength(1)
    const main = slots.entriesOfSlot('main')[0]
    expect(main?.name).toBe('main')
    expect(main?.key).toBe(PANEL_ID)
    expect(main?.locale).toBe(NS)
    expect(main?.inject).toBeTypeOf('function')
    expect(slots.entriesOfSlot('sidebar.panellist')).toHaveLength(1)
    const entry = slots.entriesOfSlot('sidebar.panellist')[0]
    expect(entry?.name).toBe('sidebar.panellist')
    expect(entry?.id).toBe(PANEL_ID)
    expect(entry?.order).toBe(PANEL_ORDER)
    expect(entry?.order).toBe(55)
    expect(entry?.locale).toBe(NS)
    expect(entry?.label?.()).toBe(zh.panel)
    expect(WORKBENCH_ID).toBe('creative')
    expect(PANEL_ID).toBe('creative-workbench')
    expect(PANEL_ID.slice(0, -'-workbench'.length)).toBe(WORKBENCH_ID)
    expect(access.subscriptions.size, 'whileCreativeAllowed 一条 sync 订阅 + 注册周期 store 的员工订阅').toBe(2)
  })

  it('参考标签拍平文案经词典键 ref.promptTagLabel 注入：文本带方括号', () => {
    const { locale } = setupContext()
    const t = locale.bind(NS)
    const label = createPromptRefLabel(t)
    expect(label(1)).toBe('[图片1]')
    expect(label(3)).toBe('[图片3]')
    // 编辑器内标签的显示键是另一个词典键，不含方括号。
    expect(t('ref.tagLabel', { index: 1 })).toBe('图片1')
  })

  it('撤权与失联注销，恢复授权后重新注册', () => {
    const { ctx, slots, access } = setupContext()
    apply(ctx)
    access.setRestricted(['creative'], ALICE)
    expect(slots.entriesOfSlot('main')).toHaveLength(1)

    access.setRestricted(['wx'], ALICE)
    expect(slots.entriesOfSlot('main')).toHaveLength(0)
    expect(slots.entriesOfSlot('sidebar.panellist')).toHaveLength(0)

    access.setUnavailable()
    expect(slots.entriesOfSlot('main')).toHaveLength(0)

    access.setRestricted(['creative'], ALICE)
    expect(slots.entriesOfSlot('main')).toHaveLength(1)
    expect(slots.entriesOfSlot('main')[0]?.key).toBe(PANEL_ID)
    expect(slots.entriesOfSlot('sidebar.panellist')).toHaveLength(1)
    expect(slots.entriesOfSlot('sidebar.panellist')[0]?.id).toBe(PANEL_ID)
  })

  it('同角色换员工：先注销再注册（main 面板重新注册一次）', () => {
    const { ctx, slots, access } = setupContext()
    apply(ctx)
    access.setRestricted(['creative'], ALICE)
    expect(slots.registerCalls, '面板 + 侧栏各注册一次').toBe(2)

    // 同员工重复通知不重复注册（sync 幂等）。
    access.setRestricted(['creative'], ALICE)
    expect(slots.registerCalls).toBe(2)

    // 换人：先注销再重新注册，两个 slot 均产生第二次注册。
    access.setRestricted(['creative'], BOB)
    expect(slots.registerCalls, '换人触发注销后重新注册').toBe(4)
    expect(slots.entriesOfSlot('main')).toHaveLength(1)
    expect(slots.entriesOfSlot('main')[0]?.key).toBe(PANEL_ID)
    expect(slots.entriesOfSlot('sidebar.panellist')).toHaveLength(1)
  })

  it('gating disposer 清理注册与两轴订阅', () => {
    const { ctx, slots, access } = setupContext()
    apply(ctx)
    access.setRestricted(['creative'], ALICE)
    expect(access.gateDisposers).toHaveLength(1)
    expect(access.subscriptions.size, 'gating 一条 + 注册周期 store 一条').toBe(2)

    for (const dispose of [...access.gateDisposers].reverse()) dispose()

    expect(slots.entriesOfSlot('main')).toHaveLength(0)
    expect(slots.entriesOfSlot('sidebar.panellist')).toHaveLength(0)
    expect(access.subscriptions.size).toBe(0)
    expect(access.gateDisposers).toHaveLength(0)
  })

  it('页面身份读面：员工快照未解析时呈现确认提示且不加载业务数据', () => {
    const listeners = new Set<() => void>()
    const seatSnapshot: { active: string } = { active: 'zh' }
    const seat: WorkbenchLocale = {
      subscribe: (fn) => {
        listeners.add(fn)
        return () => { listeners.delete(fn) }
      },
      getSnapshot: () => seatSnapshot,
    }
    const mergedZh: Record<string, string> = { ...zh, ...refZh, ...resultZh, ...galleryZh, ...detailZh }
    const t: WorkbenchTranslate = (key, values) => {
      const text = mergedZh[key]
      if (text === undefined) throw new Error(`unexpected locale key: ${key}`)
      if (values === undefined) return text
      return text.replace(/\{(\w+)\}/gu, (match, token: string) => values[token] === undefined ? match : String(values[token]))
    }
    // 未解析（null 快照）与缺省读面同样按「正在确认身份」呈现；该状态不发起
    // bootstrap 请求（真实加载链路由首屏行为测试在 fetch 层拦截验证）。
    const empty: AccessEmployeeObservable = { getSnapshot: () => null, subscribe: () => () => undefined }
    const store = new CreativeWorkbenchStore({ employee: empty })
    const { unmount } = render(<WorkbenchPage locale={seat} t={t} employee={empty} store={store} />)
    expect(screen.getByText(zh['state.identity'])).toBeDefined()
    expect(screen.queryByText(zh['state.loading'])).toBeNull()
    unmount()
    store.dispose()

    const storeB = new CreativeWorkbenchStore({ employee: empty })
    render(<WorkbenchPage locale={seat} t={t} store={storeB} />)
    expect(screen.getByText(zh['state.identity'])).toBeDefined()
    storeB.dispose()
  })
})
