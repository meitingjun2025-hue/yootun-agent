/**
 * 小红书工作台页面 UI 态（xhs-work-list §2.7 导航重组）：TabValue 五值（账号
 * 作品 / 账号总览 / 爆款仿写 / 车衣爆款看板 / 报表，默认账号作品）、tab 条目
 * 工厂与布局/提示 reducer。数据流（账号 machine、作品查询）在 accounts-machine
 * 与 flows.ts，经 useSyncExternalStore 订阅；本模块只持有布局与提示态。禁用
 * 占位 tab 的置灰呈现（title 提示）由页面层包装，本模块只提供判定与词典键。
 * @module
 */
import { DEFAULT_WORK_SORT, type WorkSortState } from './format.ts'

/** 页面值固定 5 个（账号作品/账号总览/爆款仿写/车衣爆款看板/报表）。 */
export type TabValue = 'works' | 'overview' | 'rewrite' | 'hotboard' | 'report'

/** 本单禁用占位的 tab（第 4、6 单接入；点击不切换、title 带提示）。 */
export const DISABLED_TABS: readonly TabValue[] = ['overview', 'report']

/** 禁用 tab 的提示词典键。 */
const DISABLED_HINT_KEYS: Readonly<Record<'overview' | 'report', 'tab.overview.disabledHint' | 'tab.report.disabledHint'>> = {
  overview: 'tab.overview.disabledHint',
  report: 'tab.report.disabledHint',
}

/**
 * 禁用占位 tab → title 提示词典键；非禁用值返回 null。
 * @param value - 页面值。
 * @returns 词典键或 null。
 */
export function disabledHintKeyOf(value: TabValue): 'tab.overview.disabledHint' | 'tab.report.disabledHint' | null {
  return (DISABLED_TABS as readonly string[]).includes(value)
    ? DISABLED_HINT_KEYS[value as keyof typeof DISABLED_HINT_KEYS]
    : null
}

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

/** 页面 UI 态（数据流 machine 之外的布局与提示态）。 */
export interface WorkbenchUiState {
  tab: TabValue
  /** 作品排序/翻页镜像（machine 持真值；WorksPanel 展示用）。 */
  worksSort: WorkSortState
  worksPage: number
}

/** 页面 UI 态动作。 */
export type WorkbenchUiAction =
  | { type: 'selectTab'; value: TabValue }
  | { type: 'worksSort'; sort: WorkSortState }
  | { type: 'worksPage'; page: number }

/** 页面 UI 态初值。应用启动默认落在「账号作品」（左栏账号管理栏与所选账号的
 * 作品列表是日常最常用的一屏）。 */
export function initialWorkbenchUi(): WorkbenchUiState {
  return {
    tab: 'works',
    worksSort: DEFAULT_WORK_SORT,
    worksPage: 1,
  }
}

/**
 * 页面 UI 态归约。禁用占位 tab（overview/report）的选择在入口已拒绝，此处对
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
    default: {
      const exhaustive: never = action
      void exhaustive
      return state
    }
  }
}
