/**
 * 「IM机器人」分区的轮询器与显示投影：可见性驱动的 5 秒轮询（页面隐藏即停、
 * 恢复可见立即拉一次），路由快照到状态点与文案键的映射。轮询器的可见性与
 * 定时依赖可注入，测试用受控替身驱动（与 dsh-client-ui-access 的 agent-status
 * 同一机制口径）。
 * @module
 */
import type { StateDotState } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { ACTIVE_SETUP_STATES, fetchImSetup, fetchImStatus, IM_SETUP_ROUTE_PATH, type BindingVerificationNoticeView, type ImBotStateView, type ImSetupView, type ImStatusView } from './routes.ts'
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
  /** 立即拉一次（扫码绑定成功后刷新机器人列表）。 */
  refresh(): void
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
 * on the interval; a tick or `refresh()` arriving while the previous pull is still in flight is
 * skipped (a slow request is never aborted mid-cycle, so polling converges instead of restarting
 * forever); hiding stops the interval and aborts the in-flight request (late results are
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
  /** The in-flight pull's controller; present exactly while one pull runs. */
  let controller: AbortController | undefined
  /** Monotonic pull id; a stale result (a stop) never publishes. */
  let generation = 0

  const publish = (): void => {
    for (const observer of [...observers]) observer()
  }

  const pull = async (): Promise<void> => {
    if (controller !== undefined) return
    const next = new AbortController()
    controller = next
    const id = ++generation
    try {
      const view = await fetch(next.signal)
      if (id !== generation) return
      snapshot = { ready: true, view }
    } catch {
      if (id !== generation) return
      snapshot = { ready: true, view: undefined }
    } finally {
      if (controller === next) controller = undefined
    }
    publish()
  }

  /** Stop polling and drop the in-flight pull (its stale result never publishes). */
  const stop = (): void => {
    generation += 1
    controller?.abort()
    controller = undefined
    cancelInterval?.()
    cancelInterval = undefined
  }

  const setActive = (active: boolean): void => {
    if (active === (cancelInterval !== undefined)) return
    if (active) {
      void pull()
      cancelInterval = every(intervalMs, () => { void pull() })
      return
    }
    stop()
  }

  const unsubscribeVisibility = deps.visibility.onChange(() => { setActive(deps.visibility.visible()) })
  setActive(deps.visibility.visible())

  return {
    subscribe: (observer) => {
      observers.add(observer)
      return () => { observers.delete(observer) }
    },
    getSnapshot: () => snapshot,
    refresh: (): void => { void pull() },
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
 * the disabled copy regardless of its stale connection state. A fatal state
 * reads the generic `stateFatal` key; the caller takes the platform's own
 * `stateFatal.<platform>` entry when the dictionary carries one (the
 * platform-word seam renders it).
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

/** setup 轮询器的 useSyncExternalStore 快照（引用稳定）。 */
export interface ImSetupSnapshot {
  /** 首次拉取是否已落定；未落定时区块不渲染。 */
  ready: boolean
  /** 快照值；`ready` 后为 undefined 表示路由缺失或拉取失败（→ 不渲染区块）。 */
  view: ImSetupView | undefined
}

/** setup 轮询器的依赖注入面。 */
export interface ImSetupPollerDeps {
  /** 拉取一次快照；默认读飞书 setup 路由（平台专属路由由注入面传入）。 */
  fetch?: (signal: AbortSignal) => Promise<ImSetupView | undefined>
  /** 页面可见性（隐藏即停）。 */
  visibility: ImStatusVisibility
  /** 间隔调度（默认 `intervalEvery`）；测试注入受控时钟。 */
  every?: (intervalMs: number, handler: () => void) => () => void
  /** 轮询间隔毫秒（默认 {@link IM_SETUP_POLL_INTERVAL_MS}）。 */
  intervalMs?: number
}

/** setup 轮询器对外面：React 订阅 + 手动刷新 + 释放。 */
export interface ImSetupPoller {
  /** useSyncExternalStore 订阅面。 */
  subscribe(observer: () => void): () => void
  /** useSyncExternalStore 快照面（两次变化间引用稳定）。 */
  getSnapshot(): ImSetupSnapshot
  /** 立即拉一次（start / cancel 成功后刷新快照；attempt 活动则恢复定时）。 */
  refresh(): void
  /** 释放定时器、在途请求与可见性订阅。 */
  dispose(): void
}

/** setup 轮询间隔（毫秒）：attempt 活动期间每 1 秒。 */
export const IM_SETUP_POLL_INTERVAL_MS = 1_000

/**
 * Create the setup poller: unlike the status poller it idles when no attempt
 * is active — while the page is visible it pulls immediately (and on every
 * visibility change), keeps a 1-second interval only while the snapshot
 * carries an active attempt, and drops the interval on a terminal state.
 * A tick or `refresh()` arriving while the previous pull is still in flight
 * is skipped. `refresh()` re-arms after a start or cancel; hiding aborts the
 * in-flight request. Dispose releases everything.
 * @param deps - fetcher, visibility, and optional scheduling seams.
 * @returns the poller.
 */
export function createImSetupPoller(deps: ImSetupPollerDeps): ImSetupPoller {
  const fetch = deps.fetch ?? ((signal: AbortSignal) => fetchImSetup(signal, IM_SETUP_ROUTE_PATH))
  const every = deps.every ?? intervalEvery
  const intervalMs = deps.intervalMs ?? IM_SETUP_POLL_INTERVAL_MS
  let snapshot: ImSetupSnapshot = { ready: false, view: undefined }
  const observers = new Set<() => void>()
  let cancelInterval: (() => void) | undefined
  /** The in-flight pull's controller; present exactly while one pull runs. */
  let controller: AbortController | undefined
  /** Monotonic pull id; a stale result (a stop) never publishes. */
  let generation = 0

  const publish = (): void => {
    for (const observer of [...observers]) observer()
  }

  const activeInView = (): boolean => {
    const attempt = snapshot.view?.attempt
    return attempt !== null && attempt !== undefined && ACTIVE_SETUP_STATES.includes(attempt.state)
  }

  const syncInterval = (): void => {
    const needed = deps.visibility.visible() && activeInView()
    if (needed === (cancelInterval !== undefined)) return
    if (needed) {
      cancelInterval = every(intervalMs, () => { void pull() })
      return
    }
    cancelInterval?.()
    cancelInterval = undefined
  }

  const pull = async (): Promise<void> => {
    if (controller !== undefined) return
    const next = new AbortController()
    controller = next
    const id = ++generation
    try {
      const view = await fetch(next.signal)
      if (id !== generation) return
      snapshot = { ready: true, view }
    } catch {
      if (id !== generation) return
      snapshot = { ready: true, view: undefined }
    } finally {
      if (controller === next) controller = undefined
    }
    syncInterval()
    publish()
  }

  const unsubscribeVisibility = deps.visibility.onChange(() => {
    generation += 1
    controller?.abort()
    controller = undefined
    cancelInterval?.()
    cancelInterval = undefined
    void pull()
  })
  void pull()

  return {
    subscribe: (observer) => {
      observers.add(observer)
      return () => { observers.delete(observer) }
    },
    getSnapshot: () => snapshot,
    refresh: (): void => { void pull() },
    dispose: (): void => {
      generation += 1
      controller?.abort()
      controller = undefined
      cancelInterval?.()
      cancelInterval = undefined
      unsubscribeVisibility()
      observers.clear()
    },
  }
}

/**
 * Project one setup attempt onto its copy key. The error states map by their
 * fixed code — every code has its own dictionary entry, so the template
 * literal stays inside the dictionary's key set without a cast; the other
 * states map one-to-one.
 * @param attempt - the attempt of a setup view.
 * @returns the dictionary key of the copy to display.
 */
export function setupStatePresentation(attempt: NonNullable<ImSetupView['attempt']>): ImLocaleKey {
  if (attempt.state === 'error' && attempt.error !== undefined) {
    return `setupError.${attempt.error.code}`
  }
  switch (attempt.state) {
    case 'idle': return 'setupStateIdle'
    case 'starting': return 'setupStateStarting'
    case 'qr_ready': return 'setupStateQrReady'
    case 'polling': return 'setupStatePolling'
    case 'awaiting_input': return 'setupStateAwaitingInput'
    case 'saving': return 'setupStateSaving'
    case 'succeeded': return 'setupStateSucceeded'
    case 'expired': return 'setupStateExpired'
    case 'cancelled': return 'setupStateCancelled'
    case 'error': return 'setupError.registration_failed'
  }
}

/**
 * Mask one bot's platform principal for display: short values read as-is,
 * longer ones keep the first 7 and last 4 characters with a fixed mask
 * between (`cli_ab86••••dc14`).
 * @param principal - the platform principal of the binding.
 * @returns the masked display value.
 */
export function maskPrincipal(principal: string): string {
  if (principal.length <= 12) return principal
  return `${principal.slice(0, 7)}••••${principal.slice(-4)}`
}

/** 待核对提示的卡片内文案键（按操作区分）。 */
export type BotVerificationKey = 'verifyPendingBind' | 'verifyPendingUnbind'

/**
 * Project the pending-verification hints of one bot row onto their copy keys,
 * oldest first. A bot with no pending write reads as an empty list.
 * @param view - the status view carrying the pending rows.
 * @param botId - the registry id of the bot card.
 * @returns the copy keys in projection order.
 */
export function botVerificationKeys(view: Pick<ImStatusView, 'bindingVerifications'>, botId: string): BotVerificationKey[] {
  return (view.bindingVerifications ?? [])
    .filter(row => row.botId === botId)
    .map(row => row.action === 'bind' ? 'verifyPendingBind' as const : 'verifyPendingUnbind' as const)
}

/**
 * The pending-verification rows whose target record no longer exists: they
 * cannot attach to a bot card, so the section renders them above the list as
 * platform-addressed hints.
 * @param view - the status view carrying the pending rows.
 * @returns the orphan rows, oldest first.
 */
export function orphanVerifications(view: Pick<ImStatusView, 'bindingVerifications'>): BindingVerificationNoticeView[] {
  return (view.bindingVerifications ?? []).filter(row => row.botId === undefined)
}

/**
 * 孤儿待核对行的文案键：按操作区分顶层提示词条。
 * @param row - the orphan row.
 * @returns the copy key of the platform-addressed hint.
 */
export function orphanVerificationKey(row: BindingVerificationNoticeView): ImLocaleKey {
  return row.action === 'bind' ? 'verifyPendingOrphanBind' : 'verifyPendingOrphanUnbind'
}

/** 二维码倒计时的文案投影：词典键与词条参数（分钟或秒）。 */
export interface ImRemainingCopy {
  /** 词典键（`yootun.im` namespace）。 */
  key: ImLocaleKey
  /** 词条模板参数。 */
  params: Record<string, number>
}

/**
 * Humanize the QR countdown: two minutes and above reads in whole minutes
 * (platforms hand out hour-long codes, so raw seconds are unreadable), below
 * it reads the raw seconds.
 * @param seconds - the remaining seconds of the attempt.
 * @returns the dictionary key and template params to render.
 */
export function remainingCopy(seconds: number): ImRemainingCopy {
  if (seconds >= 120) return { key: 'setupRemainingMinutes', params: { minutes: Math.round(seconds / 60) } }
  return { key: 'setupRemainingSeconds', params: { seconds } }
}
