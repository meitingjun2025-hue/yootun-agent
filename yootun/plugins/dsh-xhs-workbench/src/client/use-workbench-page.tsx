/**
 * 小红书工作台页面的组合 hook（xhs-work-list §2.6；对照抖音同名文件裁剪）：
 * UI 态 reducer（[workbench-ui.ts]）、账号 machine（accounts-machine，经
 * AccountSidebar 挂载）与作品查询 machine（[flows.ts]）的创建与订阅、作品
 * 切号 / 排序 / 翻页 / 采集完成失效副作用、详情弹层状态与浏览器状态派生值。
 * WorkbenchPage 只做 JSX 组合；数据流竞态守卫在 machine 里，本 hook 只做
 * 转发与镜像。
 * @module
 */
import { useCallback, useEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { StateDot } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { createKitTranslate } from '@yootun/dsh-client-ui-kit'
import { en as kitEn, zh as kitZh } from '@yootun/dsh-client-ui-kit'
import { hostAction } from './api.ts'
import css from './workbench.module.css'
import { localeTagOf, type WorkSortState } from './format.ts'
import { readWorkDetail, readWorkTrend, type XhsSnapshotRow, type XhsWorkRow } from './schema.ts'
import { createXhsFlows, type XhsFlows } from './flows.ts'
import { getAccountsMachine } from './AccountSidebar.tsx'
import { initialWorkbenchUi, tabItems, workbenchReducer, type TabItem, type TabValue } from './workbench-ui.ts'
import type { WorkbenchPageProps } from './WorkbenchPage.tsx'

type BrowserState = 'loading' | 'ready' | 'chrome_missing' | 'driver_missing' | 'api_error'
type DetailState = 'loading' | 'ready' | 'error'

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
  const flows: XhsFlows = useMemo(() => createXhsFlows(), [])
  const worksSnap = useSyncExternalStore(flows.works.subscribe, flows.works.get, flows.works.get)
  // 账号 machine 是单例（AccountSidebar 挂载/卸载驱动轮询）；页面只读投影。
  const accountsMachine = getAccountsMachine()
  const accountsSnap = useSyncExternalStore(accountsMachine.subscribe, accountsMachine.get, accountsMachine.get)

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

  // ---- 采集完成 → 作品缓存失效并重载当前账号（对照抖音 flows onSettled）----

  const lastCollectRef = useRef<{ collectId: string; status: string } | null>(null)
  useEffect(() => {
    const collect = accountsSnap.collect
    if (collect === null) {
      lastCollectRef.current = null
      return
    }
    const previous = lastCollectRef.current
    lastCollectRef.current = { collectId: collect.collectId, status: collect.collectStatus }
    // 运行中 → 终态的迁移帧：该账号作品缓存失效；仍是当前选中账号时重拉一页。
    if (previous !== null && previous.status === 'running' && collect.collectStatus !== 'running') {
      flows.works.invalidateCache(collect.accountId)
      if (selectedId !== null && flows.works.get().accountId === collect.accountId) void flows.works.load(selectedId)
    }
  }, [accountsSnap.collect, flows, selectedId])

  // ---- 详情弹层（行数据乐观展示；work.get / work.trend 并行，序号守卫）----

  const [detailTarget, setDetailTarget] = useState<{ accountId: string; row: XhsWorkRow } | null>(null)
  const [detail, setDetail] = useState<ReturnType<typeof readWorkDetail> | null>(null)
  const [detailState, setDetailState] = useState<DetailState>('loading')
  const [trendSnapshots, setTrendSnapshots] = useState<XhsSnapshotRow[]>([])
  const detailSeqRef = useRef(0)

  const openDetail = useCallback((accountId: string, row: XhsWorkRow): void => {
    const seq = ++detailSeqRef.current
    setDetailTarget({ accountId, row })
    setDetail(null)
    setTrendSnapshots([])
    setDetailState('loading')
    void hostAction('work.get', { accountId, workId: row.work_id }).then(res => {
      if (detailSeqRef.current !== seq) return
      setDetail(readWorkDetail(res))
      setDetailState('ready')
    }).catch(() => {
      if (detailSeqRef.current !== seq) return
      setDetail(null)
      setDetailState('error')
    })
    void hostAction('work.trend', { accountId, workId: row.work_id }).then(res => {
      if (detailSeqRef.current !== seq) return
      setTrendSnapshots(readWorkTrend(res).snapshots)
    }).catch(() => {
      if (detailSeqRef.current !== seq) return
      setTrendSnapshots([])
    })
  }, [])

  const closeDetail = useCallback((): void => {
    detailSeqRef.current += 1
    setDetailTarget(null)
    setDetail(null)
    setTrendSnapshots([])
    setDetailState('loading')
  }, [])

  // ---- 导航与页头派生值 ----

  const switchTab = (value: TabValue): void => { dispatch({ type: 'selectTab', value }) }
  const tabs: readonly [TabItem, ...TabItem[]] = tabItems(tabKey => t(tabKey))
  const disabledTabHints: Readonly<Record<TabValue, string>> = {
    works: '',
    overview: t('tab.overview.disabledHint'),
    rewrite: '',
    hotboard: '',
    report: t('tab.report.disabledHint'),
  }
  const browserBlocking = browser === 'chrome_missing' || browser === 'driver_missing'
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
    changeWorksSort, changeWorksPage, loadWorks,
    detailTarget, detail, detailState, trendSnapshots, openDetail, closeDetail,
    switchTab,
  }
}
