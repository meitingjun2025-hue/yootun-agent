/**
 * 小红书工作台中央面板：顶级导航五 tab（账号作品（默认）/ 账号总览 / 爆款
 * 仿写 / 车衣爆款看板 / 报表（禁用占位），xhs-work-list §2.7 + 账号总览页
 * 实施单 §2.7）。账号作品页 = 左栏 AccountSidebar + 右栏 WorksPanel（行点击
 * 开 WorkDetailModal）；账号总览页 = OverviewPage（筛选 / 汇总 KPI / 合计
 * 趋势 / 账号表 / 单账号下钻）；报表面板后续单接入（禁用占位，点击拒绝
 * 切换）。`scrollAncestorToTop` 与页头浏览器状态保留。
 * @module
 */
import { useCallback, useRef, type ReactNode } from 'react'
import { SegmentedTabs, type SegmentedTab } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { DataState, KitLocaleProvider, PluginHeader, PluginPageShell } from '@yootun/dsh-client-ui-kit'
import css from './workbench.module.css'
import { AccountSidebar } from './AccountSidebar.tsx'
import { HotboardPage } from './HotboardPage.tsx'
import { OverviewPage } from './OverviewPage.tsx'
import { RewritePage } from './RewritePage.tsx'
import type { Translate } from './format.ts'
import { useXhsWorkbenchPage } from './use-workbench-page.tsx'
import { WorkDetailModal } from './WorkDetailModal.tsx'
import { WorksPanel } from './WorksPanel.tsx'
import type { TabItem, TabValue } from './workbench-ui.ts'

export type { Translate }
export type { TabItem, TabValue, WorkbenchUiAction, WorkbenchUiState } from './workbench-ui.ts'

/** locale 服务的订阅座位（官方 LocaleFace 的 subscribe/getSnapshot 投影）。 */
export interface WorkbenchLocale {
  /** 快照变化通知；返回退订函数。 */
  subscribe(fn: () => void): () => void
  /** 当前快照（两次变化之间引用稳定）。 */
  getSnapshot(): { active: string }
}

export interface WorkbenchPageProps { t: Translate; locale: WorkbenchLocale }

/**
 * 把元素最近的可滚动祖先滚回顶部：面板切换 = 新视图起点，避免上一面板
 * 遗留的滚动位置在新面板被钳制产生跳动。
 * @param el - 页内锚点元素（其祖先链含 shell 滚动容器）。
 */
function scrollAncestorToTop(el: HTMLElement | null): void {
  let node = el?.parentElement ?? null
  while (node !== null) {
    const overflowY = getComputedStyle(node).overflowY
    if (overflowY === 'auto' || overflowY === 'scroll') {
      node.scrollTop = 0
      return
    }
    node = node.parentElement
  }
}

/** 页面组件：五 tab 导航与账号作品页 / 爆款仿写页 / 看板页接线。 */
export function WorkbenchPage(props: WorkbenchPageProps): ReactNode {
  const {
    t, localeTag, kitTranslate,
    ui, accountsSnap, worksSnap, selectedId,
    tabs, disabledTabHints,
    headerStatus,
    changeWorksSort, changeWorksPage, loadWorks,
    detailTarget, detail, detailState, trendSnapshots, openDetail, closeDetail,
    switchTab, setOverviewFilters,
  } = useXhsWorkbenchPage(props)
  const tabsRef = useRef<HTMLDivElement | null>(null)

  const handleTabChange = useCallback((next: TabValue): void => {
    switchTab(next)
    scrollAncestorToTop(tabsRef.current)
  }, [switchTab])

  const activeAccountId = selectedId ?? ''

  // 禁用占位 tab（report）的置灰呈现：label 包 span 带 title 提示，切换请求
  // 由 reducer 拒绝（SegmentedTabs 无 disabled 项，见 xhs-work-list 偏差）。
  const tabLabel = (item: TabItem): ReactNode => {
    const hint = disabledTabHints[item.value]
    return hint === '' ? item.label : <span className={css.tabDisabled} title={hint}>{item.label}</span>
  }
  const [firstTab, ...restTabs] = tabs
  const tabNodes: readonly [SegmentedTab<TabValue>, ...SegmentedTab<TabValue>[]] = [
    { ...firstTab, label: tabLabel(firstTab) },
    ...restTabs.map(item => ({ ...item, label: tabLabel(item) })),
  ]

  return (
    <KitLocaleProvider value={kitTranslate}>
      <PluginPageShell
        label={t('panel')}
        header={(
          <PluginHeader
            title={t('panel')}
            subtitle={t('panel.subtitle')}
            status={headerStatus}
          />
        )}
      >
        <div className={css.tabsRow} ref={tabsRef}>
          <SegmentedTabs items={tabNodes} value={ui.tab} onChange={handleTabChange} label={t('panel')} />
        </div>
        <DataState state='ready' shape='rows'>
          <div id='xhs-panel-body' role='tabpanel' aria-label={t('panel')}>
            {ui.tab === 'works' && (
              <div className={css.worksLayout}>
                <AccountSidebar t={t} />
                <section className={css.worksPanel} aria-label={t('works.title')}>
                  <WorksPanel
                    t={t}
                    localeTag={localeTag}
                    accountId={activeAccountId}
                    works={worksSnap.rows}
                    worksState={worksSnap.loadState}
                    worksSort={ui.worksSort}
                    worksPage={ui.worksPage}
                    worksTotal={worksSnap.total}
                    worksSummary={worksSnap.summary}
                    worksBusy={worksSnap.busy}
                    onSortChange={changeWorksSort}
                    onPageChange={changeWorksPage}
                    onRetryWorks={() => { if (activeAccountId !== '') void loadWorks(activeAccountId) }}
                    onOpenWork={openDetail}
                  />
                </section>
              </div>
            )}
            {ui.tab === 'overview' && (
              <OverviewPage
                t={t}
                localeTag={localeTag}
                filters={ui.overviewFilters}
                onFiltersChange={setOverviewFilters}
                accountsKey={accountsSnap.accounts.map(row => row.accountId).join(',')}
              />
            )}
            {ui.tab === 'rewrite' && <RewritePage t={t} />}
            {ui.tab === 'hotboard' && <HotboardPage t={t} />}
          </div>
        </DataState>

        <WorkDetailModal
          t={t}
          localeTag={localeTag}
          target={detailTarget}
          detail={detail}
          detailState={detailState}
          trendSnapshots={trendSnapshots}
          onRetry={() => {
            const row = detailTarget?.row ?? null
            if (detailTarget !== null && row !== null) openDetail(detailTarget.accountId, row)
          }}
          onClose={closeDetail}
        />
      </PluginPageShell>
    </KitLocaleProvider>
  )
}
