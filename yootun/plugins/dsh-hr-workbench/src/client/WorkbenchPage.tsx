/**
 * HR 工作台中央面板（骨架单元）：PluginPageShell + PluginHeader +
 * SegmentedTabs 两页签（加班导入 / 调休台账）+ useReducer(workbenchReducer)。
 * 页签下的页面内容（ImportPage / LedgerPage 与两个弹窗）随下一提交单元接入，
 * 当前以 DataCard + DataState 空态占位（不引入临时硬编码文案之外的页面骨架）。
 * UI 态与查询投影在 workbench-ui.ts；切页签保留筛选与导入草稿（reducer 只改
 * tab）。语言标签取 locale 座位的官方快照 active id（同 wx/xhs/douyin 口径）。
 * @module
 */
import { useReducer, useSyncExternalStore, type ReactNode } from 'react'
import { SegmentedTabs } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { DataCard, KitLocaleProvider, PluginHeader, PluginPageShell, createKitTranslate } from '@yootun/dsh-client-ui-kit'
import { en as kitEn, zh as kitZh } from '@yootun/dsh-client-ui-kit'
import css from './workbench.module.css'
import type { Translate } from './locales.ts'
import { initialWorkbenchUi, tabItems, workbenchReducer } from './workbench-ui.ts'

export type { ImportFileInput, ImportPreviewView, RegisterFormState, SummarySortState, TabItem, TabValue, WorkbenchUiAction, WorkbenchUiState } from './workbench-ui.ts'
export type { Translate } from './locales.ts'

/** locale 服务的订阅座位（官方 LocaleFace 的 subscribe/getSnapshot 投影）。 */
export interface WorkbenchLocale {
  /** 快照变化通知；返回退订函数。 */
  subscribe(fn: () => void): () => void
  /** 当前快照（两次变化之间引用稳定）。 */
  getSnapshot(): { active: string }
}

export interface WorkbenchPageProps { t: Translate; locale: WorkbenchLocale }

/** 由官方快照 active id 归一语言标签（未知值落 en）。 */
function localeTagOf(active: string): 'zh' | 'en' {
  return active === 'zh' ? 'zh' : 'en'
}

/** 页面组件：两页签导航与骨架占位（页面内容随下一提交单元接入）。 */
export function WorkbenchPage(props: WorkbenchPageProps): ReactNode {
  const { t, locale } = props
  const active = useSyncExternalStore(locale.subscribe, locale.getSnapshot, locale.getSnapshot).active
  const localeTag = localeTagOf(active)
  const kitTranslate = localeTag === 'zh' ? createKitTranslate(kitZh) : createKitTranslate(kitEn)
  const [ui, dispatch] = useReducer(workbenchReducer, undefined, initialWorkbenchUi)
  const tabs = tabItems(key => t(key))
  return (
    <KitLocaleProvider value={kitTranslate}>
      <PluginPageShell
        label={t('panel')}
        header={(
          <PluginHeader
            title={t('panel')}
            subtitle={t('header.subtitle')}
          />
        )}
      >
        <div className={css.tabsRow}>
          <SegmentedTabs items={tabs} value={ui.tab} onChange={value => { dispatch({ type: 'selectTab', value }) }} label={t('panel')} />
        </div>
        <div id='hr-panel-body' role='tabpanel' aria-label={t('panel')}>
          <div className={css.placeholderCard}>
            {ui.tab === 'import' && (
              <DataCard title={t('tab.import')} description={t('placeholder.pending')} state='empty' />
            )}
            {ui.tab === 'ledger' && (
              <DataCard title={t('tab.ledger')} description={t('placeholder.pending')} state='empty' />
            )}
          </div>
        </div>
      </PluginPageShell>
    </KitLocaleProvider>
  )
}
