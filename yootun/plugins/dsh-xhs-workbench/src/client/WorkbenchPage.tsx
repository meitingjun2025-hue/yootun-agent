/**
 * 小红书工作台中央面板：顶级导航五 tab（账号作品（默认）/ 账号总览 / 爆款
 * 仿写 / 车衣爆款看板 / 报表，xhs-work-list §2.7 + 账号总览页实施单 §2.7 +
 * 12 册 §2 修订版）。账号作品页 = 左栏 AccountSidebar + 右栏 WorksPanel（行
 * 点击开 WorkDetailModal）；账号总览页 = OverviewPage（筛选 / 汇总 KPI /
 * 合计趋势 / 账号表 / 单账号下钻）；AI 报表 Tab 由共享包
 * `@yootun/dsh-client-report` 的 ReportPage 承载（请求、错误文案、文件名
 * 前缀、幂等键前缀、账号明细列与平台口径文案经本插件注入，xhs-report-client
 * §2.4/§2.5），不 keep-alive，切走即卸载。页面级一次性通知条照抖音的 Toast
 * 用法（body 顶部居中，成功 / 默认两种 tone）。`scrollAncestorToTop` 与页头
 * 浏览器状态保留。
 * @module
 */
import { useCallback, useRef, type ReactNode } from 'react'
import { SegmentedTabs, Toast, type SegmentedTab } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { ReportPage, en as reportEn, zh as reportZh, formatDate, type ReportAccountColumn, type ReportLocaleKey, type ReportWork, type ReportWorkLayout } from '@yootun/dsh-client-report'
import { DataState, KitLocaleProvider, PluginHeader, PluginPageShell } from '@yootun/dsh-client-ui-kit'
import css from './workbench.module.css'
import { hostAction } from './api.ts'
import { AccountSidebar } from './AccountSidebar.tsx'
import { HotboardPage } from './HotboardPage.tsx'
import { OverviewPage } from './OverviewPage.tsx'
import { RewritePage } from './RewritePage.tsx'
import { reportErrorText, type Translate } from './format.ts'
import type { RewriteStores } from './rewrite-stores.ts'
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

export interface WorkbenchPageProps {
  t: Translate
  locale: WorkbenchLocale
  /** 插件实例级仿写存储（注入 RewritePage；跨页面开关保留，不跨实例共享）。 */
  stores: RewriteStores
}

/**
 * 账号明细表的指标列（xhs-report-client 实施单 2.4，对应 result_json.data
 * `.accounts[].metrics` 的键；列序即注入序）。label 经插件词典构造（净增粉丝/
 * 发布等与共享包报表词典同词的取自共享包）；`netFans` 列由共享包带符号渲染。
 */
function reportAccountColumns(t: Translate, localeTag: 'zh' | 'en'): ReadonlyArray<ReportAccountColumn> {
  const r: Record<ReportLocaleKey, string> = localeTag === 'zh' ? reportZh : reportEn
  return [
    { key: 'imp', label: t('col.impDelta') },
    { key: 'view', label: t('col.viewDelta') },
    { key: 'netFans', label: r['report.col.netFans'] },
    { key: 'publishes', label: r['report.col.publishes'] },
    { key: 'likes', label: r['report.col.likes'] },
    { key: 'collects', label: t('col.collect') },
    { key: 'comments', label: r['report.col.comments'] },
    { key: 'shares', label: r['report.col.shares'] },
  ]
}

/**
 * 报表作品卡的指标布局（xhs-report-client 实施单 2.4，对应 result_json.data
 * `.works[].metrics` 的键）：主行曝光增量/观看增量/点赞/收藏，次要行评论/
 * 分享/涨粉/封面点击率/平均观看时长，无完播进度条（小红书无完播口径）。
 * 点赞/收藏/评论/分享/涨粉/封面点击率复用作品表列词条；曝光增量/观看增量/
 * 平均观看时长经插件词典；净增粉丝不在此布局。
 */
function reportWorkLayout(t: Translate): ReportWorkLayout {
  return {
    primary: [
      { key: 'impDelta', label: t('col.impDelta') },
      { key: 'viewDelta', label: t('col.viewDelta') },
      { key: 'likeDelta', label: t('col.like') },
      { key: 'collectDelta', label: t('col.collect') },
    ],
    secondary: [
      { key: 'commentDelta', label: t('col.comment'), kind: 'count' },
      { key: 'shareDelta', label: t('col.share'), kind: 'count' },
      { key: 'fansGainDelta', label: t('col.fansGain'), kind: 'count' },
      { key: 'coverClickRatePct', label: t('col.coverClick'), kind: 'percent' },
      { key: 'avgViewTimeS', label: t('col.avgViewDuration'), kind: 'seconds' },
    ],
  }
}

/**
 * 平台口径文案覆盖（xhs-report-client 实施单 2.4；键受共享包
 * ReportLocaleKey 约束，zh / en 同步给英文句）：小红书顶层流量是曝光与观看、
 * 互动含收藏、爆款按累计曝光判定；`report.empty`（调度时刻说明）不覆盖——
 * 小红书的日报 11:00、周报周一 12:00 与文案一致。
 */
const reportCopy: Readonly<Record<'zh' | 'en', Partial<Record<ReportLocaleKey, string>>>> = {
  zh: {
    'report.header.kpiDaily': '「KPI 与账号明细」各数值 = {day} 单日增量（曝光 / 观看 / 互动 / 涨粉为当日新增；发布 = 当日新发笔记数）',
    'report.header.interactionText': '互动总量 = 点赞 + 收藏 + 评论 + 分享',
    'report.header.worksText': '作品卡 / Top 作品 = 周期内快照差分增量（末日快照 − 首日快照；单快照 = 累计值 − 0）',
    'report.header.noteText': '「—*」= 该账号周期内无采集数据（不补零，未发布显示 0） · 爆款 = 报表独立口径（累计曝光 ≥ 阈值）',
    'report.trend.daily': '近 7 天曝光与净增粉丝如何变化',
    'report.trend.weekly': '近 4 周曝光与净增粉丝如何变化',
    'report.trend.barDaily': '曝光增量 = 当日矩阵内所有有效账号曝光增量之和',
    'report.trend.barWeekly': '曝光增量 = 当周矩阵内所有有效账号曝光增量之和',
    'report.trend.noBars': '无有效曝光数据',
    'report.col.plays': '曝光增量',
    'report.works.daily': '{day} 新发笔记（{count} 条）',
    'report.works.weekly': '本周 Top 笔记（{count} 条）',
    'report.works.omitted': '其余 {count} 条作品未展示（按曝光增量取前 {shown} 条，上限为服务端配置）',
    'report.works.empty': '周期内无新发笔记',
  },
  en: {
    'report.header.kpiDaily': 'Values in "KPI and account details" = single-day growth for {day} (impressions / views / interactions / fans are that day\'s increments; publishes = notes published that day)',
    'report.header.interactionText': 'Total interactions = likes + collects + comments + shares',
    'report.header.worksText': 'Work cards / top works = snapshot-diff growth over the period (last snapshot − first snapshot; a single snapshot = cumulative value − 0)',
    'report.header.noteText': '"—*" = no collected data for the account in this period (never zero-filled; unpublished shows 0) · hot = report-specific scope (cumulative impressions ≥ threshold)',
    'report.trend.daily': 'How do impressions and net fans change over the last 7 days',
    'report.trend.weekly': 'How do impressions and net fans change over the last 4 weeks',
    'report.trend.barDaily': 'Impression growth = sum of valid accounts\' daily impression growth',
    'report.trend.barWeekly': 'Impression growth = sum of valid accounts\' weekly impression growth',
    'report.trend.noBars': 'No valid impression data',
    'report.col.plays': 'Impression growth',
    'report.works.daily': 'Notes published on {day} ({count})',
    'report.works.weekly': 'Top notes this week ({count})',
    'report.works.omitted': '{count} more notes not shown (top {shown} by impression growth; cap set by the server)',
    'report.works.empty': 'No notes published in this period',
  },
}

/** 笔记类型徽标文案（normal → 图文、video → 视频；其余不渲染）。 */
function noteTypeLabel(noteType: unknown, t: Translate): string | null {
  if (noteType === 'normal') return t('col.type.image')
  if (noteType === 'video') return t('col.type.video')
  return null
}

/**
 * 作品卡扩展区（小红书特有，xhs-report-client 实施单 2.4）：笔记类型徽标
 * （`extra.noteType`）+ 发布日期（`extra.publishTime`）+ 单快照标注
 * （`extra.singleSnapshot === true`）。数据在 `work.extra` 原样保留，由本插件
 * 自行校验；三项都不可渲染时不输出任何节点（不留空位）。
 */
function renderWorkExtra(work: ReportWork, t: Translate): ReactNode {
  const badge = noteTypeLabel(work.extra.noteType, t)
  // 发布日期按包口径格式化（UTC+8 YYYY-MM-DD，同 generatedAt 展示）再插值，
  // 不把 UTC ISO 原串直出到页面。
  const publishTime = typeof work.extra.publishTime === 'string' && work.extra.publishTime.trim() !== ''
    ? t('report.extra.publishTime', { date: formatDate(work.extra.publishTime) })
    : null
  const singleSnapshot = work.extra.singleSnapshot === true ? t('report.extra.singleSnapshot') : null
  const rows = [badge, publishTime, singleSnapshot].filter((text): text is string => text !== null)
  if (rows.length === 0) return null
  return <p className={css.reportExtra}>{rows.map(text => <span key={text}>{text}</span>)}</p>
}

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
    batch, batchBusy,
    changeWorksSort, changeWorksPage, loadWorks,
    detailTarget, detail, detailState, viewTrend, viewTrendState,
    openDetail, retryDetail, retryViewTrend, closeDetail,
    switchTab, setOverviewFilters, notify, dismissNotice, notice, startBatch, cancelBatch,
  } = useXhsWorkbenchPage(props)
  const tabsRef = useRef<HTMLDivElement | null>(null)

  const handleTabChange = useCallback((next: TabValue): void => {
    switchTab(next)
    scrollAncestorToTop(tabsRef.current)
  }, [switchTab])

  const activeAccountId = selectedId ?? ''

  // 禁用占位 tab 的置灰呈现：label 包 span 带 title 提示（现清单为空，总览与
  // 报表均已接入），切换请求由 reducer 拒绝（SegmentedTabs 无 disabled 项，
  // 见 xhs-work-list 偏差）。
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
                <AccountSidebar t={t} batch={batch} batchBusy={batchBusy} onCollectAll={startBatch} onCancelBatch={cancelBatch} />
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
                    batchBusy={batchBusy}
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
                accounts={accountsSnap.accounts}
              />
            )}
            {ui.tab === 'rewrite' && <RewritePage t={t} stores={props.stores} />}
            {ui.tab === 'hotboard' && <HotboardPage t={t} />}
            {ui.tab === 'report' && (
              <ReportPage
                request={hostAction}
                locale={localeTag}
                errorText={code => reportErrorText(code, t)}
                onNotice={notify}
                filePrefix={t('report.filePrefix')}
                regenerateKeyPrefix='xhs:report_regenerate'
                requestFailedCode='xhs_operation_request_failed'
                work={reportWorkLayout(t)}
                accountColumns={reportAccountColumns(t, localeTag)}
                copy={reportCopy[localeTag]}
                renderWorkExtra={work => renderWorkExtra(work, t)}
              />
            )}
          </div>
        </DataState>

        {notice !== null && (
          <Toast
            key={notice.seq}
            {...(notice.tone === 'success' ? { tone: 'success' as const } : {})}
            text={notice.text}
            onDone={dismissNotice}
          />
        )}

        <WorkDetailModal
          t={t}
          localeTag={localeTag}
          target={detailTarget}
          detail={detail}
          detailState={detailState}
          viewTrend={viewTrend}
          viewTrendState={viewTrendState}
          onRetryDetail={retryDetail}
          onRetryViewTrend={retryViewTrend}
          onClose={closeDetail}
        />
      </PluginPageShell>
    </KitLocaleProvider>
  )
}
