/**
 * 创作台 client 半组合（vitest 承载 JSX 转换链）：真实 Cordis Context 挂载真实
 * `@yootun/dsh-creative-workbench` client 入口（inject/apply 原样，插件名取
 * patch 行 id，与 client runner 的装配方式同构）；可见性服务是
 * `@yootun/dsh-workbench-access` 的真实 `createAccessService`，身份与授权投影
 * 用脚本化合成载荷（restricted + creative granted / 换人 / denied，无网络）；
 * slots 与 locale 用记录型隔离替身。断言授权后 main 与 sidebar.panellist 各恰
 * 好注册一条（key/id 与顺位 55）、同角色换人先注销再注册仍各唯一、撤权注销、
 * 卸载释放全部注册与词典。
 * 运行：`pnpm --filter @yootun/dsh-bundle-yootun test`（vitest 段）。
 */
import { Context } from '@deepseek-ai/cordis'
import type { AccessEmployee, AccessResolution } from '@yootun/dsh-workbench-access/src/types.ts'
import { createAccessService, type DisposableWorkbenchAccess } from '@yootun/dsh-workbench-access/src/client/service.ts'
import { describe, expect, it } from 'vitest'
import * as CreativeClient from '@yootun/dsh-creative-workbench/src/client/index.ts'
import { NS, PANEL_ID, PANEL_ORDER } from '@yootun/dsh-creative-workbench/src/constants.ts'

/** slots 替身记录的一条活跃注册。 */
interface RecordedEntry {
  readonly name: string
  readonly key: string | undefined
  readonly id: string | undefined
  readonly order: number | undefined
  readonly locale: string | undefined
}

/** 记录型 slots 替身：同步注入、同步注册、清理幂等；累计注册供注销再注册断言。 */
class RecordingSlots {
  private readonly active = new Map<string, Map<string, RecordedEntry>>()
  readonly registerLog: Array<{ slot: string; key: string | undefined; id: string | undefined }> = []

  inject(_slotName: string, callback: () => (() => void)): () => void {
    const withdraw = callback()
    return () => { withdraw() }
  }

  register(options: { name: string; key?: string; id?: string; order?: number; locale?: string }, _component: unknown): () => void {
    const byKey = options.key !== undefined ? options.key : (options.id ?? '')
    const slot = this.active.get(options.name) ?? new Map<string, RecordedEntry>()
    slot.set(byKey, { name: options.name, key: options.key, id: options.id, order: options.order, locale: options.locale })
    this.active.set(options.name, slot)
    this.registerLog.push({ slot: options.name, key: options.key, id: options.id })
    return () => { slot.delete(byKey) }
  }

  /** 一个槽位的活跃注册条目。 */
  entries(slotName: string): RecordedEntry[] {
    return [...(this.active.get(slotName)?.values() ?? [])]
  }
}

/** 记录型 locale 替身：词典注册计数与释放、active 语言快照。 */
class RecordingLocale {
  readonly registered = new Map<string, unknown>()
  private readonly listeners = new Set<() => void>()

  bind(_namespace: string): (key: string) => string {
    return (key) => `${NS}:${key}`
  }

  register(namespace: string, dictionary: unknown): () => void {
    this.registered.set(namespace, dictionary)
    return () => { this.registered.delete(namespace) }
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  getSnapshot(): { active: string } {
    return { active: 'zh' }
  }
}

/**
 * Install a stand-in for one client service. The typed `provide` overload demands the real
 * service class, so this widens the name to `string`, which selects the Context API's untyped
 * name overload.
 */
function installStandIn(ctx: Context, name: string, value: unknown): void {
  ctx.provide(name, value)
}

/** 真实 tools 授权投影形态：restricted + ok + 明确 creative 的 granted 投影。 */
const grantedResolution = (employeeId: string): AccessResolution => ({
  mode: 'restricted',
  reason: 'ok',
  employee: { employeeId, account: 'E001', displayName: '甲' } satisfies AccessEmployee,
  role: { code: 'creator', name: 'Creator' },
  workbenches: ['wx', 'creative'],
  creative: { kind: 'granted', employeeId },
})

/** 撤权投影：授权集合不再含 creative，严格授权投影 denied。 */
const revokedResolution: AccessResolution = {
  mode: 'restricted',
  reason: 'ok',
  employee: null,
  role: null,
  workbenches: ['wx'],
  creative: { kind: 'denied' },
}

/** 一次 client 组合装配：真实入口 + 真实可见性服务（脚本化解析队列）。 */
async function bootClientComposition(script: AccessResolution[]): Promise<{
  ctx: Context
  slots: RecordingSlots
  locale: RecordingLocale
  service: DisposableWorkbenchAccess
  /** 已发生的解析次数（闭包读取，不受返回时快照影响）。 */
  fetches(): number
}> {
  let fetchCount = 0
  const queue = [...script]
  const service = createAccessService(async () => {
    fetchCount += 1
    const next = queue.shift()
    if (next === undefined) throw new Error('client composition: the scripted resolution queue is empty')
    return next
  }, () => {})
  const slots = new RecordingSlots()
  const locale = new RecordingLocale()
  const ctx = new Context()
  installStandIn(ctx, 'slots', slots)
  installStandIn(ctx, 'locale', locale)
  installStandIn(ctx, 'yootunWorkbenchAccess', service)
  ctx.effect(() => () => service.dispose(), 'creative client composition: dispose the access service on unload')
  // 生产里 client runner 以 patch 行 id 为插件名挂载 client 模块；此处同构。
  await ctx.plugin({ name: 'yootun-creative-workbench', inject: CreativeClient.inject, apply: CreativeClient.apply })
  return { ctx, slots, locale, service, fetches: () => fetchCount }
}

describe('创作台 client 半组合', () => {
  it('授权后 main 与 sidebar.panellist 各恰好注册一条，键与顺位对齐', async () => {
    const composition = await bootClientComposition([grantedResolution('emp-1')])
    const { slots, locale, service } = composition
    try {
      await service.refresh()

      const main = slots.entries('main')
      expect(main).toHaveLength(1)
      expect(main[0]?.key).toBe(PANEL_ID)
      expect(main[0]?.locale).toBe(NS)
      const panellist = slots.entries('sidebar.panellist')
      expect(panellist).toHaveLength(1)
      expect(panellist[0]?.id).toBe(PANEL_ID)
      expect(panellist[0]?.order).toBe(PANEL_ORDER)
      expect(panellist[0]?.locale).toBe(NS)
      expect(locale.registered.has(NS)).toBe(true)
    } finally {
      await composition.ctx.fiber.dispose()
    }
  })

  it('同角色换人先注销再注册，活跃注册仍各唯一', async () => {
    const composition = await bootClientComposition([grantedResolution('emp-1'), grantedResolution('emp-2')])
    const { slots, service } = composition
    try {
      await service.refresh()
      expect(slots.entries('main')).toHaveLength(1)
      const registrationsAfterFirst = slots.registerLog.length

      // 同角色换人（emp-1 → emp-2）：员工代次变化驱动注销再注册。
      await service.refresh()
      expect(slots.entries('main')).toHaveLength(1)
      expect(slots.entries('main')[0]?.key).toBe(PANEL_ID)
      expect(slots.entries('sidebar.panellist')).toHaveLength(1)
      expect(slots.entries('sidebar.panellist')[0]?.id).toBe(PANEL_ID)
      expect(slots.registerLog.length).toBe(registrationsAfterFirst + 2)
    } finally {
      await composition.ctx.fiber.dispose()
    }
  })

  it('撤权注销全部注册，恢复授权后重新注册', async () => {
    const composition = await bootClientComposition([grantedResolution('emp-1'), revokedResolution, grantedResolution('emp-1')])
    const { slots, service } = composition
    try {
      await service.refresh()
      expect(slots.entries('main')).toHaveLength(1)
      await service.refresh()
      expect(slots.entries('main')).toHaveLength(0)
      expect(slots.entries('sidebar.panellist')).toHaveLength(0)
      // 恢复授权（撤权复核出新 granted 投影）：重新注册，仍各唯一。
      await service.refresh()
      expect(slots.entries('main')).toHaveLength(1)
      expect(slots.entries('main')[0]?.key).toBe(PANEL_ID)
      expect(slots.entries('sidebar.panellist')).toHaveLength(1)
    } finally {
      await composition.ctx.fiber.dispose()
    }
  })

  it('卸载释放全部注册、词典与可见性服务', async () => {
    const composition = await bootClientComposition([grantedResolution('emp-1')])
    const { ctx, slots, locale, service, fetches } = composition
    await service.refresh()
    expect(slots.entries('main')).toHaveLength(1)

    await ctx.fiber.dispose()

    expect(slots.entries('main')).toHaveLength(0)
    expect(slots.entries('sidebar.panellist')).toHaveLength(0)
    expect(locale.registered.has(NS)).toBe(false)
    // 服务已随卸载停用：refresh 不再发起解析。
    await service.refresh()
    expect(fetches()).toBe(1)
  })
})
