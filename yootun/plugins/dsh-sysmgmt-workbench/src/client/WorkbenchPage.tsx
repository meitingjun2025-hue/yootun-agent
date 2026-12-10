/**
 * 系统管理工作台中央面板：PluginPageShell + PluginHeader + 四个页签。首次挂载
 * 并行拉员工、角色与机器人绑定；员工失败由外层 DataState 呈现 Retry，角色与
 * 机器人绑定失败在对应页就地呈现。媒体页签有自己的加载状态，独立于三列表。
 * 保存 / 删除成功后重拉三列表，并调用
 * access.refresh() 让角色或系统管理授权变化立即反映到侧栏注册寿命。头部状态
 * 与一次性通知由 reducer 统一承载。
 * @module
 */
import { useCallback, useEffect, useReducer, useSyncExternalStore, type ReactNode } from 'react'
import { Button, SegmentedTabs, StateDot, Toast } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { DataState, KitLocaleProvider, PluginHeader, PluginPageShell, createKitTranslate } from '@yootun/dsh-client-ui-kit'
import { en as kitEn, zh as kitZh } from '@yootun/dsh-client-ui-kit'
import css from './workbench.module.css'
import type { WorkbenchAccessService } from '@yootun/dsh-workbench-access'
import { EmployeeDialog } from './EmployeeDialog.tsx'
import { DeleteRoleDialog } from './DeleteRoleDialog.tsx'
import { BotBindingsPage } from './BotBindingsPage.tsx'
import { EmployeesPage } from './EmployeesPage.tsx'
import { RoleDialog } from './RoleDialog.tsx'
import { RolesPage } from './RolesPage.tsx'
import { syncedTimeText } from './format.ts'
import { failureOf, fetchBotBindings, fetchEmployees, fetchMediaSummary, fetchMediaTasks, fetchRoles, type MediaTaskFilters } from './flows.ts'
import type { Translate } from './locales.ts'
import { initialWorkbenchUi, tabItems, workbenchReducer, type NoticeKind } from './workbench-ui.ts'
import { MediaTasksPage } from './MediaTasksPage.tsx'
import { MediaTaskDetailDialog } from './MediaTaskDetailDialog.tsx'

export type {
  DialogForm, EmployeeDialogState, LoadState, NoticeKind, NoticeState, RoleDialogState, RoleForm,
  TabItem, TabValue, WorkbenchUiAction, WorkbenchUiState,
} from './workbench-ui.ts'

/** locale 服务的订阅座位（官方 LocaleFace 的 subscribe/getSnapshot 投影）。 */
export interface WorkbenchLocale {
  /** 快照变化通知；返回退订函数。 */
  subscribe(fn: () => void): () => void
  /** 当前快照（两次变化之间引用稳定）。 */
  getSnapshot(): { active: string }
}

/** 实施单 §9.7 对本座位的历史别名；新代码使用 WorkbenchLocale。 */
export type SysmgmtLocale = WorkbenchLocale

export interface WorkbenchPageProps {
  t: Translate
  locale: WorkbenchLocale
  /** 可见性服务：保存 / 删除可能改变角色集合或当前人是否仍可见本页。 */
  access: WorkbenchAccessService
}

/** 由官方快照 active id 归一语言标签（未知值落 en）。 */
function localeTagOf(active: string): 'zh' | 'en' {
  return active.startsWith('zh') ? 'zh' : 'en'
}

/** reducer 通知语义 → 页面文案（Toast 组件需要已完成翻译的字符串）。 */
function noticeText(kind: NoticeKind, t: Translate): string {
  switch (kind) {
    case 'employee.saved': return t('dialog.employee.saved')
    case 'role.saved': return t('dialog.role.saved')
    case 'role.deleted': return t('dialog.delete.done')
    case 'quota.saved': return t('bots.quota.success')
    default: {
      const exhaustive: never = kind
      return exhaustive
    }
  }
}

/** tabpanel 的最近可滚祖先回顶；测试 / 无滚动态下静默不动作。 */
function scrollAncestorToTop(): void {
  const panel = document.getElementById('sysmgmt-panel-body')
  let parent = panel?.parentElement
  while (parent !== null && parent !== undefined) {
    if (parent.scrollHeight > parent.clientHeight) {
      parent.scrollTop = 0
      return
    }
    parent = parent.parentElement
  }
}

/** 并行拉取三列表；每条请求独立归约失败，员工错误仍保留已加载的其他列表。 */
async function reload(dispatch: (action: Parameters<typeof workbenchReducer>[1]) => void): Promise<void> {
  dispatch({ type: 'employees.load' })
  dispatch({ type: 'roles.load' })
  dispatch({ type: 'bots.load' })
  const employees = fetchEmployees().then(
    data => { dispatch({ type: 'employees.loaded', rows: data.items, at: new Date().toISOString() }) },
    error => { dispatch({ type: 'employees.failed', failure: failureOf(error) }) },
  )
  const roles = fetchRoles().then(
    data => { dispatch({ type: 'roles.loaded', rows: data.items }) },
    error => { dispatch({ type: 'roles.failed', failure: failureOf(error) }) },
  )
  const bots = fetchBotBindings().then(
    data => { dispatch({ type: 'bots.loaded', rows: data.items }) },
    error => { dispatch({ type: 'bots.failed', failure: failureOf(error) }) },
  )
  await Promise.allSettled([employees, roles, bots])
}

/** 只重拉机器人绑定列表：页面内刷新不触碰员工 / 角色，避免外层 DataState 卸载当前页签。 */
function reloadBots(dispatch: (action: Parameters<typeof workbenchReducer>[1]) => void): void {
  dispatch({ type: 'bots.load' })
  void fetchBotBindings().then(
    data => { dispatch({ type: 'bots.loaded', rows: data.items }) },
    error => { dispatch({ type: 'bots.failed', failure: failureOf(error) }) },
  )
}

/**
 * 并行拉媒体列表与摘要；列表失败保留旧 rows，摘要失败只置统计警示。
 * @param dispatch - page reducer dispatch.
 * @param filters - media list and summary filters.
 * @param page - 1-based server page.
 * @returns the settled request promise.
 */
async function loadMedia(
  dispatch: (action: Parameters<typeof workbenchReducer>[1]) => void,
  filters: MediaTaskFilters,
  page: number,
): Promise<void> {
  dispatch({ type: 'media.load' })
  const tasks = fetchMediaTasks(filters, page).then(
    data => { dispatch({ type: 'media.loaded', rows: data.items, total: data.total }) },
    error => { dispatch({ type: 'media.failed', failure: failureOf(error) }) },
  )
  const summary = fetchMediaSummary(filters).then(
    data => { dispatch({ type: 'media.summaryLoaded', summary: data }) },
    error => { dispatch({ type: 'media.summaryFailed', failure: failureOf(error) }) },
  )
  await Promise.allSettled([tasks, summary])
}

/** 首次挂载加载；StrictMode 双 effect 也不会改变 reducer 的最终 ready 载荷。 */
function useInitialLoad(dispatch: (action: Parameters<typeof workbenchReducer>[1]) => void): void {
  useEffect(() => {
    void reload(dispatch)
  }, [dispatch])
}

/**
 * Render the system-management workbench.
 * @param props.t - page translate function.
 * @param props.locale - locale subscription seat.
 * @param props.access - workbench visibility service.
 * @returns the page element.
 */
export function WorkbenchPage(props: WorkbenchPageProps): ReactNode {
  const { t, locale, access } = props
  const active = useSyncExternalStore(locale.subscribe, locale.getSnapshot, locale.getSnapshot).active
  const localeTag = localeTagOf(active)
  const kitTranslate = localeTag === 'zh' ? createKitTranslate(kitZh) : createKitTranslate(kitEn)
  const [ui, dispatch] = useReducer(workbenchReducer, undefined, initialWorkbenchUi)
  const tabs = tabItems(key => t(key))
  const reloadPage = useCallback(() => { void reload(dispatch) }, [dispatch])
  const refreshBots = useCallback(() => { reloadBots(dispatch) }, [dispatch])
  const reloadAfterQuota = useCallback(() => {
    void reload(dispatch)
    // 回调闭包仍持有保存前的媒体状态；首次打开由页签 effect 拉取，避免提前把 idle 变成旧 ready。
    if (ui.mediaState !== 'idle') {
      void loadMedia(dispatch, {
        kind: ui.mediaKind,
        status: ui.mediaStatus,
        createdBy: ui.mediaCreatedBy,
      }, ui.mediaPage)
    }
  }, [dispatch, ui.mediaCreatedBy, ui.mediaKind, ui.mediaPage, ui.mediaState, ui.mediaStatus])
  const reloadMedia = useCallback(() => {
    void loadMedia(dispatch, {
      kind: ui.mediaKind,
      status: ui.mediaStatus,
      createdBy: ui.mediaCreatedBy,
    }, ui.mediaPage)
  }, [dispatch, ui.mediaCreatedBy, ui.mediaKind, ui.mediaPage, ui.mediaStatus])

  useInitialLoad(dispatch)
  useEffect(() => {
    if (ui.tab !== 'media' || ui.mediaState !== 'idle') return
    void loadMedia(dispatch, {
      kind: ui.mediaKind,
      status: ui.mediaStatus,
      createdBy: ui.mediaCreatedBy,
    }, ui.mediaPage)
  }, [dispatch, ui.mediaCreatedBy, ui.mediaKind, ui.mediaPage, ui.mediaState, ui.mediaStatus, ui.tab])

  const openPrimary = (): void => {
    if (ui.tab === 'employees') dispatch({ type: 'employeeDialog.open', mode: 'create', roles: ui.roles })
    else if (ui.tab === 'roles') dispatch({ type: 'roleDialog.open', mode: 'create' })
  }
  const notice = ui.notice
  const currentTab = tabs.find(item => item.value === ui.tab)
  const status = ui.employeesState === 'loading'
    ? (
      <span className={css.headerStatus}>
        <StateDot state='ongoing' />
        {t('header.status.loading')}
      </span>
    )
    : ui.employeesState === 'error'
      ? (
        <span className={css.headerStatus}>
          <StateDot state='error' />
          {t('header.status.failed')}
        </span>
      )
      : ui.syncedAt === null ? null : (
        <span className={css.headerStatus}>
          <StateDot state='done' />
          {t('header.status.synced', { time: syncedTimeText(ui.syncedAt) })}
        </span>
      )

  return (
    <KitLocaleProvider value={kitTranslate}>
      <PluginPageShell
        label={t('panel')}
        header={(
          <PluginHeader
            title={t('panel')}
            subtitle={t('panel.subtitle')}
            status={status ?? undefined}
            primaryAction={ui.tab === 'bots' || ui.tab === 'media' ? undefined : (
              <Button variant='primary' onClick={() => { openPrimary() }}>
                {ui.tab === 'employees' ? t('action.addEmployee') : t('action.addRole')}
              </Button>
            )}
          />
        )}
      >
        <div className={css.tabsRow}>
          <SegmentedTabs
            items={tabs}
            value={ui.tab}
            onChange={tab => {
              dispatch({ type: 'tab.switch', tab })
              scrollAncestorToTop()
            }}
            label={t('panel')}
          />
        </div>
        {ui.tab === 'media' ? (
          <div id='sysmgmt-panel-body' role='tabpanel' aria-labelledby={currentTab?.id}>
            <MediaTasksPage t={t} ui={ui} dispatch={dispatch} onReload={reloadMedia} />
          </div>
        ) : (
          <DataState state={ui.employeesState === 'idle' ? 'loading' : ui.employeesState} shape='rows' onRetry={reloadPage}>
          <div id='sysmgmt-panel-body' role='tabpanel' aria-labelledby={currentTab?.id}>
            {ui.tab === 'employees'
              ? <EmployeesPage t={t} ui={ui} dispatch={dispatch} />
              : ui.tab === 'roles'
                ? <RolesPage t={t} ui={ui} dispatch={dispatch} onReload={reloadPage} />
                  : <BotBindingsPage t={t} ui={ui} dispatch={dispatch} onRefresh={refreshBots} onQuotaSaved={reloadAfterQuota} />}
          </div>
          </DataState>
        )}
        <EmployeeDialog
          t={t}
          ui={ui}
          dispatch={dispatch}
          onSaved={() => {
            reloadPage()
            void access.refresh()
          }}
        />
        <RoleDialog
          t={t}
          ui={ui}
          dispatch={dispatch}
          onSaved={() => {
            reloadPage()
            void access.refresh()
          }}
        />
        <DeleteRoleDialog
          t={t}
          ui={ui}
          dispatch={dispatch}
          onDeleted={() => {
            reloadPage()
            void access.refresh()
          }}
        />
        {ui.mediaDetail !== null && (
          <MediaTaskDetailDialog key={ui.mediaDetail.row.id} t={t} detail={ui.mediaDetail} dispatch={dispatch} />
        )}
        {notice !== null && (
          <Toast
            key={`sysmgmt-${String(notice.seq)}`}
            {...(notice.tone === 'success' ? { tone: 'success' as const } : {})}
            text={noticeText(notice.kind, t)}
            onDone={() => { dispatch({ type: 'notice.clear', seq: notice.seq }) }}
          />
        )}
      </PluginPageShell>
    </KitLocaleProvider>
  )
}
