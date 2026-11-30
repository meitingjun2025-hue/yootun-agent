/**
 * 「消息渠道」分区的轮询器与显示投影：可见性驱动的 5 秒轮询（页面隐藏即停、
 * 恢复可见立即拉一次），路由快照到状态点与文案键的映射。轮询器的可见性与
 * 定时依赖可注入，测试用受控替身驱动（与 dsh-client-ui-access 的 agent-status
 * 同一机制口径）。
 * @module
 */
import type { StateDotState } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { fetchImStatus, type ImBotStateView, type ImStatusView } from './routes.ts'
import type { ImLocaleKey } from './locales.ts'

/** 轮询器的 useSyncExternalStore 快照（引用稳定）。 */
export interface ImStatusSnapshot {
  /** 首次拉取是否已落定；未落定时列表显示空态。 */
  ready: boolean
  /** 快照值；`ready` 后为 undefined 表示路由缺失或拉取失败（→ 未加载）。 */
  view: ImStatusView | undefined
}

/** 页面可见性面（浏览器 `document` 实现的注入缝）。 */
export interface ImStatusVisibility {
  /** 当前是否可见。 */
  visible(): boolean
  /** 订阅可见性变化；返回退订函数。 */
  onChange(listener: () => void): () => void
}

/** 轮询器的依赖注入面。 */
export interface ImStatusPollerDeps {
  /** 拉取一次快照；返回 undefined 表示路由缺失或拉取失败。 */
  fetch?: (signal: AbortSignal) => Promise<ImStatusView | undefined>
  /** 页面可见性（隐藏即停）。 */
  visibility: ImStatusVisibility
  /** 间隔调度（默认 `intervalEvery`）；测试注入受控时钟。 */
  every?: (intervalMs: number, handler: () => void) => () => void
  /** 轮询间隔毫秒（默认 {@link IM_STATUS_POLL_INTERVAL_MS}）。 */
  intervalMs?: number
}

/** 轮询器对外面：React 订阅 + 释放。 */
export interface ImStatusPoller {
  /** useSyncExternalStore 订阅面。 */
  subscribe(observer: () => void): () => void
  /** useSyncExternalStore 快照面（两次变化间引用稳定）。 */
  getSnapshot(): ImStatusSnapshot
  /** 释放定时器、在途请求与可见性订阅。 */
  dispose(): void
}

/** 轮询间隔（毫秒）：区块挂载且页面可见时每 5 秒。 */
export const IM_STATUS_POLL_INTERVAL_MS = 5_000

/** 浏览器真实的间隔调度（setInterval 适配）。 */
export function intervalEvery(intervalMs: number, handler: () => void): () => void {
  const timer = setInterval(handler, intervalMs)
  return () => { clearInterval(timer) }
}

/** 浏览器真实的页面可见性（document.visibilityState + visibilitychange）。 */
export function documentVisibility(): ImStatusVisibility {
  return {
    visible: () => document.visibilityState === 'visible',
    onChange: (listener) => {
      document.addEventListener('visibilitychange', listener)
      return () => { document.removeEventListener('visibilitychange', listener) }
    },
  }
}

/**
 * Create the visibility-driven poller: while the page is visible it pulls once immediately and then
 * on the interval; hiding stops the interval and aborts the in-flight request (late results are
 * discarded); returning to visibility pulls immediately again. Dispose releases everything.
 * @param deps - fetcher, visibility, and optional scheduling seams.
 * @returns the poller.
 */
export function createImStatusPoller(deps: ImStatusPollerDeps): ImStatusPoller {
  const fetch = deps.fetch ?? fetchImStatus
  const every = deps.every ?? intervalEvery
  const intervalMs = deps.intervalMs ?? IM_STATUS_POLL_INTERVAL_MS
  let snapshot: ImStatusSnapshot = { ready: false, view: undefined }
  const observers = new Set<() => void>()
  let cancelInterval: (() => void) | undefined
  let controller: AbortController | undefined
  /** Monotonic pull id; a stale result (superseded pull or a stop) never publishes. */
  let generation = 0

  const publish = (): void => {
    for (const observer of [...observers]) observer()
  }

  const pull = async (): Promise<void> => {
    const id = ++generation
    controller?.abort()
    const next = new AbortController()
    controller = next
    try {
      const view = await fetch(next.signal)
      if (id !== generation) return
      snapshot = { ready: true, view }
    } catch {
      if (id !== generation) return
      snapshot = { ready: true, view: undefined }
    }
    publish()
  }

  const setActive = (active: boolean): void => {
    if (active === (cancelInterval !== undefined)) return
    if (active) {
      void pull()
      cancelInterval = every(intervalMs, () => { void pull() })
      return
    }
    generation += 1
    controller?.abort()
    controller = undefined
    cancelInterval?.()
    cancelInterval = undefined
  }

  const unsubscribeVisibility = deps.visibility.onChange(() => { setActive(deps.visibility.visible()) })
  setActive(deps.visibility.visible())

  return {
    subscribe: (observer) => {
      observers.add(observer)
      return () => { observers.delete(observer) }
    },
    getSnapshot: () => snapshot,
    dispose: (): void => {
      setActive(false)
      unsubscribeVisibility()
      observers.clear()
    },
  }
}

/** 一行机器人的显示投影：状态点取值与词典键。 */
export interface BotStatusPresentation {
  /** 状态点（官方 StateDot 语义）。 */
  dot: StateDotState
  /** 词典键（`yootun.im` namespace）。 */
  key: ImLocaleKey
}

/**
 * Project one bot row onto its dot and copy. A disabled bot reads idle with
 * the disabled copy regardless of its stale connection state.
 * @param bot - the bot row of a status view.
 * @returns the presentation.
 */
export function botStatusPresentation(bot: { enabled: boolean; state: ImBotStateView }): BotStatusPresentation {
  if (!bot.enabled) return { dot: 'idle', key: 'botDisabled' }
  switch (bot.state) {
    case 'online': return { dot: 'done', key: 'stateOnline' }
    case 'connecting': return { dot: 'ongoing', key: 'stateConnecting' }
    case 'offline': return { dot: 'error', key: 'stateOffline' }
    case 'displaced': return { dot: 'error', key: 'stateDisplaced' }
    case 'fatal': return { dot: 'error', key: 'stateFatal' }
  }
}
