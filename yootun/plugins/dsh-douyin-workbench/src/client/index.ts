/**
 * 抖音工作台 client 半：root `main` 中央面板 + `sidebar.panellist` 入口
 * （plugin-ui-ux §2.1：一个业务域一个面板、locale-aware 名称、order；与
 * wx/xhs 工作台面板相邻位）。词典 zh 为键集事实源；页面组件经 ctx.effect 注册
 * 并在卸载时释放。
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
import { zh, en, NS, type DouyinLocaleKey } from './locales.ts'
import './kit-styles.ts'
import { WorkbenchIcon } from './WorkbenchIcon.tsx'
import { WorkbenchPage, type WorkbenchLocale, type WorkbenchPageProps } from './WorkbenchPage.tsx'

export { HOST_PATH, hostAction, type HostResponse } from './api.ts'
export { NS, zh, en, type DouyinLocaleKey } from './locales.ts'
export { WorkbenchPage, type WorkbenchLocale, type WorkbenchPageProps, type Translate } from './WorkbenchPage.tsx'
export { validatePromotionForm, type PromotionInvalidKey } from './PromotionModal.tsx'
export { progressTextOf } from './WorksPanel.tsx'
export {
  batchReasonKey, deltaText, domainErrorText,
  fanDelta, formatAgeBucket, formatCount, formatDateTime, formatDuration, formatPercent, formatSeconds,
  genderLabel, gapFieldLabel, gapReasonText, hotLabelText, nextWorkSort, retentionStatus,
  retentionStatusKey, safeHttpUrl, safeWorkUrl, shiftDay, trafficSourceLabel,
  DEFAULT_WORK_SORT, localeTagOf, type WorkSortKey, type WorkSortState,
} from './format.ts'
export {
  comparePublishDate, compareRowId, buildServerSnapshot, readAccounts, readBatchStatus,
  readBrowserState, readCollectStatus, readLogin, readOverview, readAnalysis, readAccountTrend,
  readAiAnalysis, readScheduleRow, readScheduleRows,
  readWorkDetail, readWorkRows, readWorksPage, readWorkTrend, toScheduleUiRow, SCHEDULE_PLATFORMS,
  type AccountRow, type BatchView, type CollectView, type ScheduleUiRow, type WorkRow,
  type WorksPage, type WorksSummary,
} from './schema.ts'
export { accountTrendRows, workTrendRows } from '@yootun/dsh-client-ui-kit'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** 抖音工作台文案。 */
    'yootun.douyinWorkbench': DouyinLocaleKey
  }
}

/** 本工作台在可见性枚举中的 id（与 PANEL_ID 去掉 `-workbench` 后缀一致）。 */
export const WORKBENCH_ID = 'douyin' as const
/** 中央面板 id（branded）。 */
export const PANEL_ID = 'douyin-workbench' as MainPanelId
/** sidebar 入口 order（与 wx/xhs 工作台并列的自有面板位）。 */
export const PANEL_ORDER = 52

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
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'yootun-douyin-workbench: dictionaries')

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
  ctx.effect(() => ctx.yootunWorkbenchAccess.whileAllowed(WORKBENCH_ID, registerPanels), 'yootun-douyin-workbench: main + panellist')
}
