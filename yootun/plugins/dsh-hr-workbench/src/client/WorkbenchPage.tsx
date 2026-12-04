/**
 * HR 工作台中央面板：PluginPageShell + PluginHeader + SegmentedTabs 两页签
 * （加班导入 / 调休台账）+ useReducer(workbenchReducer)。加班导入页签挂
 * {@linkcode ImportPage}（三步导入 + 导入记录）；台账页签挂 {@linkcode LedgerPage}
 * （余额概览 / 逐笔明细 / 使用记录），header 在台账页签追加「导出 ▾」菜单
 * （余额表 / 台账，按实施单 §2.12 带当前筛选）与「登记使用」主操作，刷新按钮
 * 两页签共用（导入页重拉导入记录，台账页重拉三类数据）。header 状态行与两处
 * 一次性通知（导入成功 / 台账操作与导出）的数据事实由子页面上报（onStatus /
 * onNotice），本组件持落态并渲染：状态行存在已导入周期呈「已导入至 {period}
 * 提交周期」，手动刷新完成后追加「更新于 {time}」直到下一次导入成功；Toast
 * 淡出完成由上报方落态清空。语言标签取 locale 座位的官方快照 active id（同
 * wx/xhs/douyin 口径）。
 * @module
 */
import { useReducer, useState, useSyncExternalStore, type ReactNode } from 'react'
import { Button, SegmentedTabs, StateDot, Toast } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { FilterMenu, KitLocaleProvider, PluginHeader, PluginPageShell, createKitTranslate } from '@yootun/dsh-client-ui-kit'
import { en as kitEn, zh as kitZh } from '@yootun/dsh-client-ui-kit'
import css from './workbench.module.css'
import { ImportPage } from './ImportPage.tsx'
import { LedgerPage } from './LedgerPage.tsx'
import { emptyRegisterForm } from './RegisterDialog.tsx'
import { failureOf, runExport, saveExportFile, type ExportArgs } from './flows.ts'
import { detailText, errorText, EMPTY } from './format.ts'
import type { Translate } from './locales.ts'
import type { LedgerStatus } from './schema.ts'
import { initialWorkbenchUi, tabItems, workbenchReducer, type NoticeState } from './workbench-ui.ts'

export type { ImportFileInput, ImportPreviewView, RegisterFormState, SummarySortState, TabItem, TabValue, WorkbenchUiAction, WorkbenchUiState } from './workbench-ui.ts'
export type { Translate } from './locales.ts'
export type { NoticeState } from './workbench-ui.ts'

/** locale 服务的订阅座位（官方 LocaleFace 的 subscribe/getSnapshot 投影）。 */
export interface WorkbenchLocale {
  /** 快照变化通知；返回退订函数。 */
  subscribe(fn: () => void): () => void
  /** 当前快照（两次变化之间引用稳定）。 */
  getSnapshot(): { active: string }
}

export interface WorkbenchPageProps { t: Translate; locale: WorkbenchLocale }

/** header 状态行上报补丁（子页面 → 本组件；未提的键保持原值）。 */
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

/** 当前筛选 → 导出参数（§2.12：余额表只带 search，台账带 search / 状态 / 到期区间）。 */
function exportArgsOf(kind: 'summary' | 'ledger', search: string, status: LedgerStatus | null, expiryFrom: string | null, expiryTo: string | null): ExportArgs {
  const trimmed = search.trim()
  if (kind === 'summary') return { kind, ...(trimmed !== '' ? { search: trimmed } : {}) }
  return {
    kind,
    ...(trimmed !== '' ? { search: trimmed } : {}),
    ...(status !== null ? { status } : {}),
    ...(expiryFrom !== null ? { expiryFrom } : {}),
    ...(expiryTo !== null ? { expiryTo } : {}),
  }
}

/** 页面组件：两页签导航、header 动作与两页内容。 */
export function WorkbenchPage(props: WorkbenchPageProps): ReactNode {
  const { t, locale } = props
  const active = useSyncExternalStore(locale.subscribe, locale.getSnapshot, locale.getSnapshot).active
  const localeTag = localeTagOf(active)
  const kitTranslate = localeTag === 'zh' ? createKitTranslate(kitZh) : createKitTranslate(kitEn)
  const [ui, dispatch] = useReducer(workbenchReducer, undefined, initialWorkbenchUi)
  const [refreshSeq, setRefreshSeq] = useState(0)
  const [headerStatus, setHeaderStatus] = useState<HeaderStatusState>({ period: null, refreshedAt: null, refreshing: false })
  // 台账页一次性通知（登记 / 撤销 / 导出；导入页通知在 import.notice 通道）。
  const [ledgerNotice, setLedgerNotice] = useState<NoticeState | null>(null)
  const [exporting, setExporting] = useState(false)
  const tabs = tabItems(key => t(key))
  const notice = ui.import.notice
  const handleStatus = (patch: HeaderStatusPatch): void => {
    setHeaderStatus(previous => ({ ...previous, ...patch }))
  }
  const reportNotice = (text: string, tone?: 'success'): void => {
    setLedgerNotice(previous => ({ text, tone, seq: (previous?.seq ?? 0) + 1 }))
  }

  const handleExport = (kind: 'summary' | 'ledger'): void => {
    if (exporting) return
    const args = exportArgsOf(kind, ui.search, ui.detailFilters.status, ui.detailFilters.expiryFrom, ui.detailFilters.expiryTo)
    setExporting(true)
    void (async () => {
      try {
        const data = await runExport(args)
        saveExportFile(data)
        reportNotice(t('notice.exported', { fileName: data.fileName ?? EMPTY, rows: data.rowCount ?? 0 }), 'success')
      } catch (error) {
        // header 无就地错误区：失败经同通道 Toast 呈现词典文案 + 服务端说明。
        const failure = failureOf(error)
        const detail = detailText(failure.detail)
        reportNotice(detail !== null ? `${errorText(failure.code, t)} · ${detail}` : errorText(failure.code, t))
      } finally {
        setExporting(false)
      }
    })()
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
              <>
                <Button
                  variant='ghost'
                  size='sm'
                  disabled={headerStatus.refreshing || exporting}
                  aria-busy={headerStatus.refreshing || undefined}
                  onClick={() => { setRefreshSeq(seq => seq + 1) }}
                >
                  {t('action.refresh')}
                </Button>
                {ui.tab === 'ledger' && (
                  <>
                    <FilterMenu
                      label={t('action.export')}
                      currentLabel={`${t('action.export')} ▾`}
                      items={[
                        { id: 'summary', label: t('action.export.summary') },
                        { id: 'ledger', label: t('action.export.ledger') },
                      ]}
                      selectedId=''
                      disabled={exporting}
                      onSelect={id => { handleExport(id === 'ledger' ? 'ledger' : 'summary') }}
                    />
                    <Button
                      variant='primary'
                      size='sm'
                      onClick={() => { dispatch({ type: 'registerOpen', form: emptyRegisterForm() }) }}
                    >
                      {t('action.register')}
                    </Button>
                  </>
                )}
              </>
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
            <LedgerPage
              t={t}
              localeTag={localeTag}
              state={ui}
              dispatch={dispatch}
              refreshSeq={refreshSeq}
              exporting={exporting}
              onStatus={handleStatus}
              onNotice={reportNotice}
              onExport={handleExport}
            />
          )}
        </div>

        {notice !== null && (
          <Toast
            key={`import-${String(notice.seq)}`}
            {...(notice.tone === 'success' ? { tone: 'success' as const } : {})}
            text={notice.text}
            onDone={() => { dispatch({ type: 'importNoticeDone' }) }}
          />
        )}
        {ledgerNotice !== null && (
          <Toast
            key={`ledger-${String(ledgerNotice.seq)}`}
            {...(ledgerNotice.tone === 'success' ? { tone: 'success' as const } : {})}
            text={ledgerNotice.text}
            onDone={() => { setLedgerNotice(null) }}
          />
        )}
      </PluginPageShell>
    </KitLocaleProvider>
  )
}
