/**
 * 创作台页面订阅 hook：注册周期状态（{@linkcode CreativeWorkbenchStore}）的
 * React 薄壳。状态与全部业务编排（bootstrap、草稿、参考草稿、提交、轮询、
 * 保存重试）活在 store——面板卸载重挂载不丢（§1.3.7），本 hook 只把快照接进
 * useSyncExternalStore 并交付引用稳定的动作面。组件不持有业务状态。
 * @module
 */
import { useSyncExternalStore } from 'react'
import {
  CreativeWorkbenchStore,
  type CreativeBootstrapState,
  type CreativeDraft,
  type CreativeRefDraftState,
  type CreativeSubmitBlockReason,
  type CreativeSubmitState,
  type CreativeWorkbenchActions,
  type CreativeWorkbenchState,
  type StoreEmployee,
} from './creative-store.ts'

export type {
  CreativeBootstrapState,
  CreativeDraft,
  CreativeRefDraftState,
  CreativeSubmitBlockReason,
  CreativeSubmitState,
  CreativeWorkbenchActions,
  CreativeWorkbenchState,
  StoreEmployee,
}

/** hook 消费面：快照 + 动作（组件保持纯展示）。 */
export interface CreativeController {
  readonly state: CreativeWorkbenchState
  readonly actions: CreativeWorkbenchActions
}

/**
 * Subscribe the page to a workbench store（store 由插槽接线方在注册周期创建
 * 并传入；测试同一注入面模拟面板重挂载）。
 * @param store - the registration-lifetime store instance.
 * @returns the state controller.
 */
export function useCreative(store: CreativeWorkbenchStore): CreativeController {
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot)
  return { state, actions: store.actions }
}

export { CreativeWorkbenchStore, sanitizeRun, type CreativeWorkbenchStoreOptions } from './creative-store.ts'
export type { CreativeFailure } from './flows.ts'
