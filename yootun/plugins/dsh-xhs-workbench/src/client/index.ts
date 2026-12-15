/**
 * 小红书工作台 client 半：root `main` 中央面板 + `sidebar.panellist` 入口
 * （plugin-ui-ux §2.1：一个业务域一个面板、locale-aware 名称、order）。
 * 词典 zh 为键集事实源；页面组件经 ctx.effect 注册并在卸载时释放。
 * 面板注册寿命绑定 `ctx.yootunWorkbenchAccess.whileAllowed(WORKBENCH_ID, …)`：授权撤回时注销面板与侧栏入口，恢复后重新注册。
 * @module
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@yootun/dsh-workbench-access'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'
import { zh, en, NS, type XhsLocaleKey } from './locales.ts'
import './kit-styles.ts'
import { WorkbenchIcon } from './WorkbenchIcon.tsx'
import { WorkbenchPage, type WorkbenchLocale, type WorkbenchPageProps } from './WorkbenchPage.tsx'
import { createRewriteStores } from './rewrite-stores.ts'

export { HOST_PATH, UPLOAD_PICK_PATH, UPLOAD_START_PATH, UPLOAD_STATUS_PATH, hostAction, startUploadSession, sendUploadBytes, pollUploadStatus, type HostResponse } from './api.ts'
export { NS, zh, en, type XhsLocaleKey } from './locales.ts'
export { WorkbenchPage, type WorkbenchLocale, type WorkbenchPageProps, type Translate } from './WorkbenchPage.tsx'
export { OverviewPage, DEFAULT_OVERVIEW_FILTERS, type OverviewFilters, type OverviewPageProps, type OverviewSort, type TimeWindow } from './OverviewPage.tsx'
export { localeTagOf, batchReasonKey, formatCount, formatPercent, formatSeconds, formatDelta } from './format.ts'
export { AccountSidebar } from './AccountSidebar.tsx'
export { WorksPanel, WORKS_PAGE_SIZE, type WorksPanelProps } from './WorksPanel.tsx'
export { WorkDetailModal, type WorkDetailModalProps } from './WorkDetailModal.tsx'
export { WorkCover, type WorkCoverProps } from './WorkCover.tsx'
export { createXhsFlows, type XhsFlows, type XhsWorksQuery, type XhsBatchQuery, type XhsFlowDeps } from './flows.ts'
export { tabItems, workbenchReducer, initialWorkbenchUi, DISABLED_TABS, type TabValue, type TabItem, type WorkbenchUiState, type WorkbenchUiAction } from './workbench-ui.ts'
export {
  readWorkRows, readWorksPage, readWorkDetailFresh, readWorkViewTrend,
  readAccountsOverview, readFansProfile, readBatchStatus,
  type XhsWorkRow, type XhsWorksSummary, type XhsWorksPage,
  type XhsWorkDetailFresh, type XhsWorkDetailKpi, type XhsWorkDetailFans, type XhsWorkAudience,
  type XhsWorkViewTrendPoint,
  type XhsAccountsOverviewData, type XhsAccountsOverviewRow, type XhsAccountsOverviewSummary,
  type XhsAccountDetail, type XhsFansProfile, type XhsOverviewTotals, type XhsFansTotals,
  type XhsDayRange, type XhsWindowMeta,
  type XhsBatchView, type XhsBatchItemView,
} from './schema.ts'
export { PortraitCards, type PortraitDimensions } from './PortraitCards.tsx'
export { RewritePage, type RewritePageProps } from './RewritePage.tsx'
export { createRewriteStores, type RewriteStores } from './rewrite-stores.ts'
export { HotboardPage } from './HotboardPage.tsx'
export { createHotboardHub, type HotboardMachine, type HotboardSnapshot, type HotboardSub, type HotboardFilters, type HotboardOverview, type HotboardRun, type HotboardSettings, type HotboardNoteDetail, type HotboardWriteResult } from './hotboard-machine.ts'
export { EditableResult, type EditedCopy } from './EditableResult.tsx'
export { createTaskMachine, type TaskMachine, type TaskMachineSnapshot, type TaskCreateInput, type TaskVersion, type TaskFailure } from './task-machine.ts'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** 小红书工作台文案。 */
    'yootun.xhsWorkbench': XhsLocaleKey
  }
}

/** 本工作台在可见性枚举中的 id（与 PANEL_ID 去掉 `-workbench` 后缀一致）。 */
export const WORKBENCH_ID = 'xhs' as const
/** 中央面板 id（branded）。 */
export const PANEL_ID = 'xhs-workbench' as MainPanelId
/** sidebar 入口 order（与视频号工作台并列的自有面板位）。 */
export const PANEL_ORDER = 51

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
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'yootun-xhs-workbench: dictionaries')

  const locale = createWorkbenchLocaleSeat(ctx.locale)

  // 仿写页实例级存储：一个插件实例一份（跨页面开关保留，不跨实例共享）；
  // 插件最终卸载 dispose 同步拒绝新工作、停轮询并释放对象 URL，中止本实例在途
  // 本地传输后等待已接工作结算（卸载回调返回收尾 promise，框架卸载时等待）；
  // 不取消已受理远端任务；新实例不接管旧内存键。
  const rewrite = createRewriteStores()
  ctx.effect(() => () => rewrite.dispose(), 'yootun-xhs-workbench: rewrite stores')

  const injected = (): WorkbenchPageProps => ({
    locale,
    stores: rewrite,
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
  ctx.effect(() => ctx.yootunWorkbenchAccess.whileAllowed(WORKBENCH_ID, registerPanels), 'yootun-xhs-workbench: main + panellist')
}
