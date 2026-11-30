/**
 * 小红书工作台页面 UI 态（xhs-work-list §2.7 导航重组）：TabValue 五值（账号
 * 作品 / 账号总览 / 爆款仿写 / 车衣爆款看板 / 报表，默认账号作品）、tab 条目
 * 工厂与布局/提示 reducer。数据流（账号 machine、作品查询）在 accounts-machine
 * 与 flows.ts，经 useSyncExternalStore 订阅；本模块持有布局、提示态与账号
 * 总览筛选态（窗口 / 排序 / 选中账号，切 tab 保留）。禁用占位 tab 的置灰
 * 呈现（title 提示）由页面层包装，本模块只提供判定与词典键。
 * @module
 */
import { DEFAULT_WORK_SORT, type WorkSortState } from './format.ts'
import { DEFAULT_OVERVIEW_FILTERS, type OverviewFilters } from './OverviewPage.tsx'

/** 页面值固定 5 个（账号作品/账号总览/爆款仿写/车衣爆款看板/报表）。 */
export type TabValue = 'works' | 'overview' | 'rewrite' | 'hotboard' | 'report'

/** 占位禁用 tab 清单（点击不切换、title 带提示）。总览（第 4 单）与报表（xhs-report-client）均已接入解禁，现为空；后续占位 tab 再启用时填入。 */
export const DISABLED_TABS: readonly TabValue[] = []

/** SegmentedTabs 条目（id/panelId 供 aria 关联）。 */
export interface TabItem { value: TabValue; label: string; id: string; panelId: string }

/**
 * 五个顶级 tab 条目（顺序冻结：账号作品/账号总览/爆款仿写/车衣爆款看板/报表）。
 * @param t - 页面翻译函数。
 * @returns the tab items in fixed order.
 */
export function tabItems(t: (key: 'tab.works' | 'tab.overview' | 'tab.rewrite' | 'tab.hotboard' | 'tab.report') => string): readonly [TabItem, ...TabItem[]] {
  return [
    { value: 'works', label: t('tab.works'), id: 'xhs-tab-works', panelId: 'xhs-panel-body' },
    { value: 'overview', label: t('tab.overview'), id: 'xhs-tab-overview', panelId: 'xhs-panel-body' },
    { value: 'rewrite', label: t('tab.rewrite'), id: 'xhs-tab-rewrite', panelId: 'xhs-panel-body' },
    { value: 'hotboard', label: t('tab.hotboard'), id: 'xhs-tab-hotboard', panelId: 'xhs-panel-body' },
    { value: 'report', label: t('tab.report'), id: 'xhs-tab-report', panelId: 'xhs-panel-body' },
  ]
}

/** 页面级轻通知（一次性通知条；第 6 单起只被报表页调用，xhs-report-client §2.5）。 */
export interface NoticeState { text: string; tone: 'success' | undefined; seq: number }

/** 页面 UI 态（数据流 machine 之外的布局与提示态）。 */
export interface WorkbenchUiState {
  tab: TabValue
  /** 作品排序/翻页镜像（machine 持真值；WorksPanel 展示用）。 */
  worksSort: WorkSortState
  worksPage: number
  /** 账号总览筛选态（窗口 / 排序 / 选中账号；切 tab 保留）。 */
  overviewFilters: OverviewFilters
  /** 一次性通知条（null = 无在途通知）。 */
  notice: NoticeState | null
  noticeSeq: number
}

/** 页面 UI 态动作。 */
export type WorkbenchUiAction =
  | { type: 'selectTab'; value: TabValue }
  | { type: 'worksSort'; sort: WorkSortState }
  | { type: 'worksPage'; page: number }
  | { type: 'overviewFilters'; filters: OverviewFilters }
  | { type: 'notify'; text: string; tone: 'success' | undefined }
  | { type: 'dismissNotice' }

/** 页面 UI 态初值。应用启动默认落在「账号作品」（左栏账号管理栏与所选账号的
 * 作品列表是日常最常用的一屏）。 */
export function initialWorkbenchUi(): WorkbenchUiState {
  return {
    tab: 'works',
    worksSort: DEFAULT_WORK_SORT,
    worksPage: 1,
    overviewFilters: DEFAULT_OVERVIEW_FILTERS,
    notice: null,
    noticeSeq: 0,
  }
}

/**
 * 页面 UI 态归约。禁用占位 tab（现清单为空）的选择在入口已拒绝，此处对
 * 越界值保持原状态（不做静默切换）。
 * @param state - 前一次状态。
 * @param action - 动作。
 * @returns the next state.
 */
export function workbenchReducer(state: WorkbenchUiState, action: WorkbenchUiAction): WorkbenchUiState {
  switch (action.type) {
    case 'selectTab':
      if (DISABLED_TABS.includes(action.value)) return state
      return { ...state, tab: action.value }
    case 'worksSort':
      return { ...state, worksSort: action.sort }
    case 'worksPage':
      return { ...state, worksPage: action.page }
    case 'overviewFilters':
      return { ...state, overviewFilters: action.filters }
    case 'notify': {
      const seq = state.noticeSeq + 1
      return { ...state, noticeSeq: seq, notice: { text: action.text, tone: action.tone, seq } }
    }
    case 'dismissNotice':
      return { ...state, notice: null }
    default: {
      const exhaustive: never = action
      void exhaustive
      return state
    }
  }
}
