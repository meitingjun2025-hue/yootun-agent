/**
 * 可见性状态机（§2.2）：unknown → unrestricted / restricted / unavailable。
 * `isAllowed` 的 fail-open 口径：unknown / unrestricted / unavailable（无快照）恒 true；
 * restricted 按 allowed 集合；unavailable 沿用上次 known 的 allowed。
 */
import type { AccessResolution, WorkbenchAccessState, WorkbenchId } from '../types.ts'

/** State before the first resolution settles. */
export const INITIAL_STATE: WorkbenchAccessState = Object.freeze({ status: 'unknown', allowed: null, reason: null })

/**
 * Reduce one Host resolution into client visibility state.
 * @param current - the previous state.
 * @param next - the Host payload.
 * @returns the next state.
 */
export function reduce(current: WorkbenchAccessState, next: AccessResolution): WorkbenchAccessState {
  if (next.mode === 'restricted') {
    return { status: 'restricted', allowed: Object.freeze([...next.workbenches ?? []]), reason: next.reason }
  }
  if (next.mode === 'unrestricted') return { status: 'unrestricted', allowed: null, reason: next.reason }
  // unavailable：沿用上次 known（restricted 的集合）；否则无快照 → null（client 视为全部可见）
  return { status: 'unavailable', allowed: current.status === 'restricted' ? current.allowed : current.status === 'unavailable' ? current.allowed : null, reason: next.reason }
}

/**
 * Determine whether one workbench may register under the current fail-open policy.
 * @param state - the visibility state.
 * @param id - the workbench id.
 * @returns `true` when registration is allowed.
 */
export function isAllowed(state: WorkbenchAccessState, id: WorkbenchId): boolean {
  if (state.status !== 'restricted' && !(state.status === 'unavailable' && state.allowed !== null)) return true
  return state.allowed?.includes(id) ?? true
}

/** HostObservable 形状（与官方 slots 的 HostObservable 结构兼容，不导入官方包）。 */
export interface AccessObservable { getSnapshot(): WorkbenchAccessState; subscribe(listener: () => void): () => void }

export interface WorkbenchAccessService {
  readonly state: AccessObservable
  refresh(): Promise<void>
  isAllowed(id: WorkbenchId): boolean
  whileAllowed(id: WorkbenchId, register: () => () => void): () => void
}

/**
 * 注册寿命绑定 `isAllowed(id)`（`whileServed` 同构）：允许且未注册 → register()；变禁止 → dispose；
 * 退订时 dispose 在途注册。首次同步执行：unknown 即注册，无闪烁。
 */
export function whileAllowed(state: AccessObservable, allowedOf: (id: WorkbenchId) => boolean, id: WorkbenchId, register: () => () => void): () => void {
  let dispose: (() => void) | undefined
  const sync = (): void => {
    if (allowedOf(id)) {
      if (dispose === undefined) dispose = register()
    } else if (dispose !== undefined) {
      dispose()
      dispose = undefined
    }
  }
  const unsubscribe = state.subscribe(sync)
  sync()
  return () => { unsubscribe(); dispose?.(); dispose = undefined }
}

/** 组装服务（client 半 apply 调用）：store + fetch + 四个方法。 */
export function createAccessService(fetchResolution: () => Promise<AccessResolution>, onUnavailable: (reason: string) => void): WorkbenchAccessService {
  let current: WorkbenchAccessState = INITIAL_STATE
  const listeners = new Set<() => void>()
  const emit = (): void => { for (const listener of listeners) listener() }
  const state: AccessObservable = {
    getSnapshot: () => current,
    subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
  }
  const allowedOf = (id: WorkbenchId): boolean => isAllowed(current, id)
  return {
    state,
    async refresh(): Promise<void> {
      let next: AccessResolution
      try { next = await fetchResolution() } catch (error: unknown) {
        onUnavailable((error as { code?: unknown }).code === 'host_unreachable' ? 'host_unreachable' : 'transport_error')
        next = { mode: 'unavailable', workbenches: null, reason: 'host_unreachable' }
      }
      const reduced = reduce(current, next)
      if (reduced.status === current.status && reduced.allowed === current.allowed && reduced.reason === current.reason) return
      current = reduced
      emit()
    },
    isAllowed: allowedOf,
    whileAllowed: (id, register) => whileAllowed(state, allowedOf, id, register),
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** 工作台可见性服务（本插件 client 半 provide）。 */
    yootunWorkbenchAccess: WorkbenchAccessService
  }
}
