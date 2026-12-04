/**
 * HR 工作台中央面板：PluginPageShell + PluginHeader（刷新动作 + 状态行）+
 * SegmentedTabs 两页签（加班导入 / 调休台账）+ useReducer(workbenchReducer)。
 * 加班导入页签挂 {@linkcode ImportPage}（三步导入 + 导入记录，单元 6a）；
 * 台账页签保留占位卡（临时键 `placeholder.pending`，6b 落 LedgerPage 时删
 * 除）。header 状态行的数据事实由 ImportPage 上报（onStatus），本组件持落
 * 态并渲染：存在已导入周期呈「已导入至 {period} 提交周期」，手动刷新完成
 * 后追加「更新于 {time}」直到下一次导入成功；两者皆空不渲染状态行。导入
 * 成功的一次性通知经官方 Toast 呈现（淡出完成由 reducer `importNoticeDone`
 * 卸载）。UI 态与查询投影在 workbench-ui.ts；切页签保留筛选与导入草稿
 * （reducer 只改 tab）。语言标签取 locale 座位的官方快照 active id（同
 * wx/xhs/douyin 口径）。
 * @module
 */
import { useReducer, useState, useSyncExternalStore, type ReactNode } from 'react'
import { Button, SegmentedTabs, StateDot, Toast } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { DataCard, KitLocaleProvider, PluginHeader, PluginPageShell, createKitTranslate } from '@yootun/dsh-client-ui-kit'
import { en as kitEn, zh as kitZh } from '@yootun/dsh-client-ui-kit'
import css from './workbench.module.css'
import { ImportPage } from './ImportPage.tsx'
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

/** header 状态行上报补丁（ImportPage → 本组件；未提的键保持原值）。 */
export interface HeaderStatusPatch {
  /** 最近已导入提交周期（首页最近周期非空批次或本次导入结果；null 清除）。 */
  period?: string | null
  /** 手动刷新完成时刻（`MM-DD HH:mm`；null = 随导入成功清除）。 */
  refreshedAt?: string | null
  /** 手动刷新在途（刷新按钮 busy 禁用）。 */
  refreshing?: boolean
}

/** header 状态行落态（period 与 refreshedAt 可并存，两段「·」连接）。 */
interface HeaderStatusState {
  period: string | null
  refreshedAt: string | null
  refreshing: boolean
}

/** 由官方快照 active id 归一语言标签（未知值落 en）。 */
function localeTagOf(active: string): 'zh' | 'en' {
  return active === 'zh' ? 'zh' : 'en'
}

/** 页面组件：两页签导航与加班导入页（台账页签 6b 接入）。 */
export function WorkbenchPage(props: WorkbenchPageProps): ReactNode {
  const { t, locale } = props
  const active = useSyncExternalStore(locale.subscribe, locale.getSnapshot, locale.getSnapshot).active
  const localeTag = localeTagOf(active)
  const kitTranslate = localeTag === 'zh' ? createKitTranslate(kitZh) : createKitTranslate(kitEn)
  const [ui, dispatch] = useReducer(workbenchReducer, undefined, initialWorkbenchUi)
  const [refreshSeq, setRefreshSeq] = useState(0)
  const [headerStatus, setHeaderStatus] = useState<HeaderStatusState>({ period: null, refreshedAt: null, refreshing: false })
  const tabs = tabItems(key => t(key))
  const notice = ui.import.notice
  const handleStatus = (patch: HeaderStatusPatch): void => {
    setHeaderStatus(previous => ({ ...previous, ...patch }))
  }
  const statusParts = [
    headerStatus.period !== null ? t('header.status.imported', { period: headerStatus.period }) : null,
    headerStatus.refreshedAt !== null ? t('header.status.updated', { time: headerStatus.refreshedAt }) : null,
  ].filter(part => part !== null)
  return (
    <KitLocaleProvider value={kitTranslate}>
      <PluginPageShell
        label={t('panel')}
        header={(
          <PluginHeader
            title={t('panel')}
            subtitle={t('header.subtitle')}
            status={statusParts.length === 0 ? undefined : (
              <span className={css.headerStatus}>
                <StateDot state='done' />
                {statusParts.join(' · ')}
              </span>
            )}
            actions={(
              <Button
                variant='ghost'
                size='sm'
                disabled={headerStatus.refreshing}
                aria-busy={headerStatus.refreshing || undefined}
                onClick={() => { setRefreshSeq(seq => seq + 1) }}
              >
                {t('action.refresh')}
              </Button>
            )}
          />
        )}
      >
        <div className={css.tabsRow}>
          <SegmentedTabs items={tabs} value={ui.tab} onChange={value => { dispatch({ type: 'selectTab', value }) }} label={t('panel')} />
        </div>
        <div id='hr-panel-body' role='tabpanel' aria-label={t('panel')}>
          {ui.tab === 'import' && (
            <ImportPage
              t={t}
              localeTag={localeTag}
              state={ui.import}
              dispatch={dispatch}
              refreshSeq={refreshSeq}
              onStatus={handleStatus}
            />
          )}
          {ui.tab === 'ledger' && (
            <div className={css.placeholderCard}>
              <DataCard title={t('tab.ledger')} description={t('placeholder.pending')} state='empty' />
            </div>
          )}
        </div>

        {notice !== null && (
          <Toast
            key={notice.seq}
            {...(notice.tone === 'success' ? { tone: 'success' as const } : {})}
            text={notice.text}
            onDone={() => { dispatch({ type: 'importNoticeDone' }) }}
          />
        )}
      </PluginPageShell>
    </KitLocaleProvider>
  )
}
