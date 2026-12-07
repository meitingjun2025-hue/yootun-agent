/**
 * HR 工作台 client 半：root `main` 中央面板 + `sidebar.panellist` 入口
 * （plugin-ui-ux §2.1：一个业务域一个面板、locale-aware 名称、order；与
 * wx/xhs/douyin 工作台面板相邻位）。词典 zh 为键集事实源；页面组件经
 * ctx.effect 注册并在卸载时释放。页面内容随下一提交单元接入，本骨架单元已
 * 固定 NS / PANEL_ID / PANEL_ORDER / inject 与词典、样式装载契约。
 * 面板注册寿命绑定 `ctx.yootunWorkbenchAccess.whileAllowed(WORKBENCH_ID, …)`：授权撤回时注销面板与侧栏入口，恢复后重新注册。
 * @module
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@yootun/dsh-workbench-access'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'
import { zh, en, NS, type HrLocaleKey } from './locales.ts'
import './kit-styles.ts'
import { WorkbenchIcon } from './WorkbenchIcon.tsx'
import { WorkbenchPage, type WorkbenchLocale, type WorkbenchPageProps } from './WorkbenchPage.tsx'

export { HOST_PATH, hostAction, type HostResponse } from './api.ts'
export { NS, zh, en, type HrLocaleKey, type Translate } from './locales.ts'
export { WorkbenchPage, type HeaderStatusPatch, type WorkbenchLocale, type WorkbenchPageProps } from './WorkbenchPage.tsx'
export { ImportPage, IMPORT_PAGE_SIZE, type ImportPageProps } from './ImportPage.tsx'
export { LedgerPage, SEARCH_DEBOUNCE_MS, type LedgerPageProps } from './LedgerPage.tsx'
export { RegisterDialog, employeeRegisterForm, emptyRegisterForm, type RegisterDialogProps } from './RegisterDialog.tsx'
export { RevokeDialog, type RevokeDialogProps } from './RevokeDialog.tsx'
export { AuditDialog, type AuditDialogProps } from './AuditDialog.tsx'
export { AllocationPlan, type AllocationPlanProps } from './AllocationPlan.tsx'
export { Dropzone, type ImportPick, type DropzoneProps } from './Dropzone.tsx'
export {
  checkImportFile, commitImport, failureOf, listBatches, previewImport,
  listEmployees, fetchSummary, fetchLedger, fetchUsage, registerUsage, registerUsageDryRun,
  revokeUsage, runExport, saveExportFile, fetchAudit,
  MAX_IMPORT_FILE_BYTES, LEDGER_PAGE_SIZE, USAGE_PAGE_SIZE, AUDIT_PAGE_SIZE,
  type ExportArgs, type FlowFailure, type ImportFileCheck, type LedgerQueryArgs,
  type RegisterUsageInput, type SummaryQueryArgs, type UsageQueryArgs,
} from './flows.ts'
export {
  importPreviewDataOf, numberOf, textOf, booleanOf, arrayOf, readBatchesPage, readImportCommit,
  readEmployeeRows, readSummaryData, readLedgerData, readUsageData, readRegisterResult,
  readRevokeResult, readExportData, readAuditData,
  type AuditData, type AuditRow, type BatchesPage, type EmployeeRow, type ExpiryRulesView,
  type ExportData, type ImportAnomalyRow, type ImportBatchRow, type ImportCommitData,
  type ImportConflictRow, type ImportCounts, type ImportDateRange, type ImportFormatInfo,
  type ImportPreviewData, type ImportSkippedRow, type ImportWarning, type LedgerData,
  type LedgerRow, type LedgerStatus, type RegisterAllocRow, type RegisterResultData,
  type RevokeResultData, type RevokeRestoredRow, type SummaryData, type SummaryItem,
  type SummaryKpi, type UsageAllocRow, type UsageData, type UsageRow,
} from './schema.ts'
export {
  anomalyReasonKey, auditActionKey, auditEntityKey, auditJsonText, availableHoursFromDetail,
  dateDayText, dateRangeText, detailText, encodingText, errorKey, errorText, formatBytes,
  formatStamp, hoursText, isUsageDate, percentText, periodText, registerHoursOf, ruleFull,
  ruleNoteLines, ruleShort, ruleSummaryText, skippedFootCounts, todayText, ledgerTagKey,
  ledgerTagTone, usageTagKey, EMPTY,
} from './format.ts'
export { createAttemptLedger, newAttemptId, usageRegisterKey, usageRevokeKey, USAGE_KEY_PREFIX, REVOKE_KEY_PREFIX, type AttemptLedger } from './idempotency.ts'
export {
  initialWorkbenchUi, ledgerQuery, summaryQuery, tabItems, usageQuery, workbenchReducer,
  type DetailFilters, type ImportFileInput, type ImportPreviewView, type ImportUiState,
  type NoticeState, type RegisterFormState, type RegisterUiState, type RevokeUiState,
  type SummarySortBy, type SummarySortOrder, type SummarySortState, type TabItem, type TabValue,
  type UsageFilters, type WorkbenchUiAction, type WorkbenchUiState,
} from './workbench-ui.ts'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** HR 工作台文案。 */
    'yootun.hrWorkbench': HrLocaleKey
  }
}

/** 本工作台在可见性枚举中的 id（与 PANEL_ID 去掉 `-workbench` 后缀一致）。 */
export const WORKBENCH_ID = 'hr' as const
/** 中央面板 id（branded）。 */
export const PANEL_ID = 'hr-workbench' as MainPanelId
/** sidebar 入口 order（与 wx/xhs/douyin 工作台并列的自有面板位）。 */
export const PANEL_ORDER = 53

/** Required client services (cordis fiber inject). */
export const inject = ['slots', 'locale', 'yootunWorkbenchAccess']

/**
 * WorkbenchPage 的 locale 座位工厂：箭头包装 face 的 subscribe/getSnapshot
 * （ctx.locale 是类实例，解构后 this 丢失，箭头闭包保住接收者），getSnapshot
 * 返回官方冻结快照对象本身（两次变化之间引用稳定，uSES 要求）。`apply` 与
 * 测试共用本工厂；不要在 apply 内内联座位对象。
 * @param face - 官方 LocaleFace（ctx.locale）。
 * @returns the page locale seat.
 */
export function createWorkbenchLocaleSeat(face: { subscribe(fn: () => void): () => void; getSnapshot(): { active: string } }): WorkbenchLocale {
  return {
    subscribe: (fn) => face.subscribe(fn),
    getSnapshot: () => face.getSnapshot(),
  }
}

/**
 * Mount the central panel and the sidebar entry.
 * @param ctx - the browser plugin context.
 */
export function apply(ctx: ClientContext): void {
  const t = ctx.locale.bind(NS)
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'yootun-hr-workbench: dictionaries')

  const locale = createWorkbenchLocaleSeat(ctx.locale)

  const injected = (): WorkbenchPageProps => ({
    locale,
    t: (key, values) => {
      const text = t(key)
      if (values === undefined) return text
      return text.replace(/\{(\w+)\}/gu, (match, token: string) => {
        const value = values[token]
        return value === undefined ? match : String(value)
      })
    },
  })

  const registerPanels = (): (() => void) => {
    const withdrawMain = ctx.slots.inject('main', () => ctx.slots.register({
      name: 'main',
      key: PANEL_ID,
      locale: NS,
      inject: injected,
    }, WorkbenchPage))
    const withdrawEntry = ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
      name: 'sidebar.panellist',
      id: PANEL_ID,
      order: PANEL_ORDER,
      locale: NS,
      label: () => t('panel'),
    }, WorkbenchIcon))
    return () => {
      withdrawEntry()
      withdrawMain()
    }
  }
  ctx.effect(() => ctx.yootunWorkbenchAccess.whileAllowed(WORKBENCH_ID, registerPanels), 'yootun-hr-workbench: main + panellist')
}
