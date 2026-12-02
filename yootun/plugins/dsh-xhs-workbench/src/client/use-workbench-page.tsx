/**
 * 小红书工作台页面的组合 hook（xhs-work-list §2.6；xhs-collect-all §2.7 追加
 * 批量轮询与恢复；对照抖音同名文件裁剪）：UI 态 reducer（[workbench-ui.ts]，
 * 含账号总览筛选态）、账号 machine（accounts-machine，经 AccountSidebar 挂载）
 * 与作品查询 / 批量 machine（[flows.ts]）的创建与订阅、作品切号 / 排序 / 翻页 /
 * 采集完成失效副作用、批量启动 / 取消 / 恢复 / 轮询、详情弹层状态与浏览器状态
 * 派生值、页面级轻通知（notify / dismissNotice，xhs-report-client §2.5）。
 * WorkbenchPage 只做 JSX 组合；数据流竞态守卫在 machine 与 OverviewPage 内部，
 * 本 hook 只做转发与镜像。
 * @module
 */
import { useCallback, useEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { StateDot } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { createKitTranslate } from '@yootun/dsh-client-ui-kit'
import { en as kitEn, zh as kitZh } from '@yootun/dsh-client-ui-kit'
import { hostAction } from './api.ts'
import css from './workbench.module.css'
import { localeTagOf, type WorkSortState } from './format.ts'
import type { OverviewFilters } from './OverviewPage.tsx'
import { readWorkDetailFresh, readWorkViewTrend, type XhsBatchView, type XhsWorkDetailFresh, type XhsWorkRow, type XhsWorkViewTrendPoint } from './schema.ts'
import { createXhsFlows, type XhsFlows } from './flows.ts'
import { getAccountsMachine } from './AccountSidebar.tsx'
import { initialWorkbenchUi, tabItems, workbenchReducer, type TabItem, type TabValue } from './workbench-ui.ts'
import type { WorkbenchPageProps } from './WorkbenchPage.tsx'

type BrowserState = 'loading' | 'ready' | 'chrome_missing' | 'driver_missing' | 'api_error'
type DetailState = 'loading' | 'ready' | 'error'

/** 批量采集轮询间隔（实施单 xhs-collect-all §2.7：运行中每 2 秒一次）。 */
const BATCH_POLL_MS = 2000

/**
 * 页面组合 hook：返回 JSX 组合层所需的全部状态与处理器（字段名与页面 JSX
 * 一致）。locale 座位经 props 注入，语言标签取官方快照的 active id。
 * @param props - 页面 props（t 与 locale 座位）。
 * @returns the page model.
 */
export function useXhsWorkbenchPage(props: WorkbenchPageProps) {
  const t = props.t
  const locale = props.locale
  const active = useSyncExternalStore(locale.subscribe, locale.getSnapshot, locale.getSnapshot).active
  const localeTag = localeTagOf(active)
  const kitTranslate = localeTag === 'zh' ? createKitTranslate(kitZh) : createKitTranslate(kitEn)
  const [ui, dispatch] = useReducer(workbenchReducer, undefined, initialWorkbenchUi)
  // 账号 machine 是单例（AccountSidebar 挂载/卸载驱动轮询）；页面只读投影。
  const accountsMachine = getAccountsMachine()
  const accountsSnap = useSyncExternalStore(accountsMachine.subscribe, accountsMachine.get, accountsMachine.get)
  /** 账号列表刷新（批量终态后经 machine 与轮询终态刷新同一路径）。 */
  const refreshAccounts = useCallback((): Promise<void> => accountsMachine.refreshList(), [accountsMachine])
  const flows: XhsFlows = useMemo(() => createXhsFlows({ refreshAccounts }), [refreshAccounts])
  const worksSnap = useSyncExternalStore(flows.works.subscribe, flows.works.get, flows.works.get)
  const batchSnap = useSyncExternalStore(flows.batch.subscribe, flows.batch.get, flows.batch.get)

  // ---- 浏览器状态（页头辅助信息位；登录/采集的可用性呈现）----

  const [browser, setBrowser] = useState<BrowserState>('loading')
  const checkBrowser = useCallback((): void => {
    setBrowser('loading')
    hostAction('browser.status').then(res => {
      const chromeAvailable = res.chromeAvailable === true
      const driverAvailable = res.driverAvailable === true
      setBrowser(chromeAvailable && driverAvailable ? 'ready' : chromeAvailable ? 'driver_missing' : 'chrome_missing')
    }).catch(() => { setBrowser('api_error') })
  }, [])
  useEffect(() => { checkBrowser() }, [checkBrowser])

  // ---- 作品查询（切号回第 1 页排序保留：machine 缓存键=账号|排序|方向|页）----

  const selectedId = accountsSnap.selectedId
  useEffect(() => {
    if (selectedId === null) return
    if (ui.tab !== 'works') return
    const switched = flows.works.get().accountId !== selectedId
    if (switched) {
      dispatch({ type: 'worksPage', page: 1 })
      void flows.works.load(selectedId, { page: 1 })
      return
    }
    void flows.works.load(selectedId)
  }, [flows, ui.tab, selectedId])

  /** 表头排序：回第 1 页并以新排序重拉（排序态保留到切号）。 */
  const changeWorksSort = (next: WorkSortState): void => {
    dispatch({ type: 'worksSort', sort: next })
    dispatch({ type: 'worksPage', page: 1 })
    if (selectedId !== null && selectedId !== '') void flows.works.load(selectedId, { page: 1, sort: next })
  }
  /** 翻页：只改 offset，排序不变。 */
  const changeWorksPage = (page: number): void => {
    dispatch({ type: 'worksPage', page })
    if (selectedId !== null && selectedId !== '') void flows.works.load(selectedId, { page })
  }
  const loadWorks = (accountId: string): Promise<boolean> => flows.works.load(accountId)

  // ---- 采集完成 → 作品缓存失效并重载当前账号（消费 machine 的 lastCollect 终态投影）----

  const lastCollectSeenRef = useRef<string | null>(null)
  useEffect(() => {
    const settled = accountsSnap.lastCollect
    // 仅入库新作品的终态（completed/partial）失效重载；failed/cancelled 未保存
    // 新作品，失效只会白白丢弃缓存。
    if (settled === null || (settled.collectStatus !== 'completed' && settled.collectStatus !== 'partial')) return
    // collectId 未 seen 过才失效：终态投影保留到下次采集开始，切页回来仍重拉一次。
    if (lastCollectSeenRef.current === settled.collectId) return
    lastCollectSeenRef.current = settled.collectId
    flows.works.invalidateCache(settled.accountId)
    if (selectedId !== null && flows.works.get().accountId === settled.accountId) void flows.works.load(selectedId)
  }, [accountsSnap.lastCollect, flows, selectedId])

  // ---- 批量采集（xhs-collect-all §2.7）：启动 / 取消 / 挂载恢复 / 轮询 ----
  // machine 无内置定时器，页面持 setInterval 表；每拍经 flows.pollBatch 读取
  // 一次并喂回 batch machine，终态由 tick 收敛停表；非单飞。

  // tick 收敛用的实时选中账号（flows 单例不重建，选中经引用读取）。
  const latestSelectedRef = useRef<string | null>(null)
  latestSelectedRef.current = selectedId

  const batchPollRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const stopBatchPolling = (): void => {
    if (batchPollRef.current !== null) { clearInterval(batchPollRef.current); batchPollRef.current = null }
  }
  /** 批量终态收敛（页面发起与挂载恢复共用）：completed/partial 条目的作品缓存
   * 各失效一次，当前选中账号在条目中则重拉；账号列表刷新；批量运行标记复位。 */
  const settleBatchFinished = useCallback((view: XhsBatchView): void => {
    for (const item of view.items) {
      if (item.status === 'completed' || item.status === 'partial') flows.works.invalidateCache(item.accountId)
    }
    const current = latestSelectedRef.current
    if (current !== null && view.items.some(item => (item.status === 'completed' || item.status === 'partial') && item.accountId === current)) {
      void flows.works.load(current)
    }
    accountsMachine.setBatchRunningHint(false)
    void refreshAccounts()
  }, [accountsMachine, flows, refreshAccounts])
  const beginBatchPolling = useCallback((): void => {
    stopBatchPolling()
    const tick = (): void => {
      void flows.pollBatch().then(view => {
        if (view === null) return
        flows.batch.beginPolling(view)
        if (view.status === null) {
          // Host 进程重启后 collectAll.status 返回空投影（status null）：批次已
          // 无从观察，停表并解除入口锁定；面板随空投影清空（与挂载恢复对非
          // running 批次的丢弃口径一致）。
          stopBatchPolling()
          accountsMachine.setBatchRunningHint(false)
          return
        }
        if (view.status !== 'running') {
          stopBatchPolling()
          settleBatchFinished(view)
        }
      }).catch(() => undefined)
    }
    void tick()
    batchPollRef.current = setInterval(tick, BATCH_POLL_MS)
  }, [accountsMachine, flows, settleBatchFinished])
  /** 点「采集全部」：machine 单飞 + 乐观运行态；启动失败（collect_busy /
   * no_eligible_account）走左栏通知条（与单账号采集启动失败同位）。 */
  const startBatch = (): void => {
    void flows.batch.start().then(() => { beginBatchPolling() }).catch((error: unknown) => {
      stopBatchPolling()
      accountsMachine.notifyFailure(error instanceof Error ? error.message : undefined, 'batch.startFailed')
    })
  }
  /** 批次取消：请求失败不打断运行中的批次，下一轮 collectAll.status 继续观察终态。 */
  const cancelBatch = (): void => {
    void flows.batch.cancel().catch((error: unknown) => {
      void error // 取消请求失败不打断：轮询继续观察终态。
    })
  }

  // 批量挂载恢复：accounts-machine 的 collect.running 恢复查询报 batchRunning=true
  // → markRecoveryPending + collectAll.status → running 视图则恢复投影并轮询；
  // 恢复确认非 running 或查询失败时解除入口锁定（面板维持空投影）。
  const batchRestoreAttemptedRef = useRef(false)
  useEffect(() => {
    if (accountsSnap.batchRunning !== true) {
      batchRestoreAttemptedRef.current = false
      return
    }
    if (batchRestoreAttemptedRef.current) return
    batchRestoreAttemptedRef.current = true
    flows.batch.markRecoveryPending()
    void flows.restoreBatch().then(view => {
      if (view !== null && view.status === 'running') {
        beginBatchPolling()
        return
      }
      accountsMachine.setBatchRunningHint(false)
    })
  }, [accountsMachine, accountsSnap.batchRunning, beginBatchPolling, flows])

  // 页面卸载：停批量轮询与批量 machine（批次后台继续，回到本页由挂载恢复接回）。
  useEffect(() => () => {
    stopBatchPolling()
    flows.batch.stop()
  }, [flows])

  // ---- 详情弹层（行数据乐观展示；work.detail / work.viewTrend 并行，序号守卫，
  // 两个分区族各自独立加载 / 失败与重试，互不重置）----

  const [detailTarget, setDetailTarget] = useState<{ accountId: string; row: XhsWorkRow } | null>(null)
  const [detail, setDetail] = useState<XhsWorkDetailFresh | null>(null)
  const [detailState, setDetailState] = useState<DetailState>('loading')
  const [viewTrend, setViewTrend] = useState<XhsWorkViewTrendPoint[]>([])
  const [viewTrendState, setViewTrendState] = useState<DetailState>('loading')
  // 两族请求各用各的序号：并行发出时后发的一族不得使先发一族的响应被当成过期。
  const detailSeqRef = useRef(0)
  const viewTrendSeqRef = useRef(0)
  /** 打开与分区重试共用的目标（row 由 state 持有，这里只存请求参数）。 */
  const detailTargetRef = useRef<{ accountId: string; workId: string } | null>(null)

  /** work.detail：核心数据 / 来源 / 画像三个分区的数据源（缺块 null 不造空壳）。 */
  const fetchDetail = useCallback((accountId: string, workId: string): void => {
    const seq = ++detailSeqRef.current
    setDetailState('loading')
    void hostAction('work.detail', { accountId, workId }).then(res => {
      if (detailSeqRef.current !== seq) return
      setDetail(readWorkDetailFresh(res))
      setDetailState('ready')
    }).catch(() => {
      if (detailSeqRef.current !== seq) return
      setDetail(null)
      setDetailState('error')
    })
  }, [])

  /** work.viewTrend（days: 7）：观看趋势分区的 7 天观看日增量。 */
  const fetchViewTrend = useCallback((accountId: string, workId: string): void => {
    const seq = ++viewTrendSeqRef.current
    setViewTrendState('loading')
    void hostAction('work.viewTrend', { accountId, workId, days: 7 }).then(res => {
      if (viewTrendSeqRef.current !== seq) return
      setViewTrend(readWorkViewTrend(res))
      setViewTrendState('ready')
    }).catch(() => {
      if (viewTrendSeqRef.current !== seq) return
      setViewTrend([])
      setViewTrendState('error')
    })
  }, [])

  const openDetail = useCallback((accountId: string, row: XhsWorkRow): void => {
    detailTargetRef.current = { accountId, workId: row.work_id }
    setDetailTarget({ accountId, row })
    setDetail(null)
    setViewTrend([])
    fetchDetail(accountId, row.work_id)
    fetchViewTrend(accountId, row.work_id)
  }, [fetchDetail, fetchViewTrend])

  const retryDetail = useCallback((): void => {
    const target = detailTargetRef.current
    if (target === null) return
    fetchDetail(target.accountId, target.workId)
  }, [fetchDetail])

  const retryViewTrend = useCallback((): void => {
    const target = detailTargetRef.current
    if (target === null) return
    fetchViewTrend(target.accountId, target.workId)
  }, [fetchViewTrend])

  const closeDetail = useCallback((): void => {
    detailSeqRef.current += 1
    viewTrendSeqRef.current += 1
    detailTargetRef.current = null
    setDetailTarget(null)
    setDetail(null)
    setViewTrend([])
    setDetailState('loading')
    setViewTrendState('loading')
  }, [])

  // ---- 页面级轻通知（一次性通知条；第 6 单起只被报表页调用）----

  const notify = useCallback((text: string, tone: 'success' | undefined = undefined): void => {
    dispatch({ type: 'notify', text, tone })
  }, [])
  const dismissNotice = useCallback((): void => {
    dispatch({ type: 'dismissNotice' })
  }, [])

  // ---- 导航与页头派生值 ----

  const switchTab = (value: TabValue): void => { dispatch({ type: 'selectTab', value }) }
  /** 账号总览筛选态更新（窗口 / 排序 / 选中账号；状态在 ui reducer，切 tab 保留）。 */
  const setOverviewFilters = (filters: OverviewFilters): void => { dispatch({ type: 'overviewFilters', filters }) }
  const tabs: readonly [TabItem, ...TabItem[]] = tabItems(tabKey => t(tabKey))
  const disabledTabHints: Readonly<Record<TabValue, string>> = {
    works: '',
    overview: '',
    rewrite: '',
    hotboard: '',
    report: '',
  }
  const browserBlocking = browser === 'chrome_missing' || browser === 'driver_missing'
  // 批量对采集入口的占用 = 运行中，或挂载恢复确认在途（batch machine 的
  // recoveryPending + accounts-machine 透出的 collect.running 恢复窗口标记）。
  const batch = batchSnap.batch
  const batchRunning = batch !== null && batch.status === 'running'
  const batchBusy = batchRunning || batchSnap.recoveryPending || accountsSnap.batchRunning
  const headerStatus: ReactNode = browser === 'loading'
    ? <span className={css.headerStatus}><StateDot state='ongoing' />{t('header.status.browserChecking')}</span>
    : browserBlocking
      ? <span className={css.headerStatus}><StateDot state='error' />{t('header.status.browserBlocked')}</span>
      : browser === 'api_error'
        ? <span className={css.headerStatus}><StateDot state='warning' />{t('header.status.serviceDegraded')}</span>
        : <span className={css.headerStatus}><StateDot state='done' />{t('header.status.browserReady')}</span>

  return {
    t, localeTag, kitTranslate,
    ui, accountsSnap, worksSnap, selectedId,
    tabs, disabledTabHints,
    browser, browserBlocking, headerStatus,
    batch, batchBusy,
    changeWorksSort, changeWorksPage, loadWorks,
    detailTarget, detail, detailState, viewTrend, viewTrendState,
    openDetail, retryDetail, retryViewTrend, closeDetail,
    switchTab, setOverviewFilters, notify, dismissNotice, notice: ui.notice,
    startBatch, cancelBatch,
  }
}
