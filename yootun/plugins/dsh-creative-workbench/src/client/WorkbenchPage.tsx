/**
 * 创作台页面（画板 A/F 三栏首屏）：企业页面壳 + 头部（新建创作）+ 工作台 /
 * 图库两页签。bootstrap 加载、错误与重试由页面级状态呈现；工作台页签为近史、
 * 预览与表单三栏（容器查询断点：≤1119 收起近史栏，≤879 预览与表单堆叠），
 * 图库页签在画板 C 实现前只呈现如实说明（不渲染模拟作品）。状态与轮询来自
 * {@linkcode useCreative}：员工读面（与注册寿命共用同一通知轴）驱动代次隔离，
 * 换人 / 卸载由 hook 清理在途请求与轮询计时器。
 * @module
 */
import { useState, useSyncExternalStore, type ReactNode } from 'react'
import { Button, SegmentedTabs, StateDot, type SegmentedTab } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { DataState, KitLocaleProvider, PluginHeader, PluginPageShell, createKitTranslate } from '@yootun/dsh-client-ui-kit'
import { en as kitEn, zh as kitZh } from '@yootun/dsh-client-ui-kit'
import type { AccessEmployee } from '@yootun/dsh-workbench-access'
import { failureMessageOf } from './flows.ts'
import type { CreativeLocaleKey } from './locales.ts'
import type { CreativeRun } from './schema.ts'
import { CreationForm } from './CreationForm.tsx'
import { RecentRuns } from './RecentRuns.tsx'
import { useCreative } from './use-creative.ts'
import css from './workbench.module.css'

/** locale 服务的订阅座位（官方 LocaleFace 的 subscribe/getSnapshot 投影）。 */
export interface WorkbenchLocale {
  /** 快照变化通知；返回退订函数。 */
  subscribe(fn: () => void): () => void
  /** 当前快照（两次变化之间引用稳定）。 */
  getSnapshot(): { active: string }
}

/** employee observable 的结构面（与 `ctx.yootunWorkbenchAccess.employee` 同构）。 */
export interface EmployeeObservable {
  /** 员工读面变化通知；返回退订函数。 */
  subscribe(listener: () => void): () => void
  /** 当前员工投影；未解析为 null。 */
  getSnapshot(): AccessEmployee | null
}

export interface WorkbenchPageProps {
  locale: WorkbenchLocale
  t: (key: CreativeLocaleKey, values?: Record<string, string | number>) => string
  /** 员工读面；缺省（测试替身未提供）与未解析同样按「正在确认身份」呈现。 */
  employee?: EmployeeObservable | undefined
  /** run 短轮询间隔（毫秒）；测试注入，生产走 hook 缺省值。 */
  pollIntervalMs?: number | undefined
}

/** 页签值（画板 §1.1：只开放工作台与图库两个页签）。 */
type WorkbenchTab = 'workbench' | 'gallery'

/** locale 缺省时未订阅员工读面的常量退订。 */
function subscribeNone(): () => void {
  return () => undefined
}

/** 由官方快照 active id 归一语言标签（未知值落 en）。 */
function localeTagOf(active: string): 'zh' | 'en' {
  return active.startsWith('zh') ? 'zh' : 'en'
}

/**
 * Render the creative-workbench first screen: shell, header with New creation,
 * the two tabs, and the F three-pane workbench (recent, preview, form) or the
 * honest gallery notice.
 * @param props.locale - the locale seat.
 * @param props.t - the plugin translate helper.
 * @param props.employee - the trusted employee read face, when provided.
 * @param props.pollIntervalMs - run poll interval override for tests.
 * @returns the page region element.
 */
export function WorkbenchPage(props: WorkbenchPageProps): ReactNode {
  const locale = useSyncExternalStore(props.locale.subscribe, props.locale.getSnapshot)
  const employee = useSyncExternalStore(
    props.employee?.subscribe ?? subscribeNone,
    props.employee?.getSnapshot ?? returnNullSnapshot,
  )
  const t = props.t
  const kitTranslate = localeTagOf(locale.active) === 'zh' ? createKitTranslate(kitZh) : createKitTranslate(kitEn)
  const { state, actions } = useCreative({ employee: props.employee ?? null, pollIntervalMs: props.pollIntervalMs })
  const [tab, setTab] = useState<WorkbenchTab>('workbench')
  const tabs: readonly [SegmentedTab<WorkbenchTab>, SegmentedTab<WorkbenchTab>] = [
    { value: 'workbench', label: t('tab.workbench'), id: 'creative-workbench-tab-workbench', panelId: 'creative-workbench-panel-workbench' },
    { value: 'gallery', label: t('tab.gallery'), id: 'creative-workbench-tab-gallery', panelId: 'creative-workbench-panel-gallery' },
  ]
  const ready = state.bootstrap.kind === 'ready' && state.draft !== null
  return (
    <KitLocaleProvider value={kitTranslate}>
      <PluginPageShell
        label={t('panel')}
        header={(
          <PluginHeader
            title={t('panel')}
            primaryAction={(
              <Button variant='outline' disabled={!ready} onClick={() => { actions.resetDraft() }}>
                <span className={css.newAction}>
                  <span aria-hidden='true'>+</span>
                  {t('action.new')}
                </span>
              </Button>
            )}
          />
        )}
      >
        <div className={css.tabsRow}>
          <SegmentedTabs items={tabs} value={tab} onChange={setTab} label={t('panel')} />
        </div>
        {employee === null
          ? <p className={css.noticeLine} role='status'>{t('state.identity')}</p>
          : state.bootstrap.kind === 'loading'
            ? <DataState state='loading' />
            : state.bootstrap.kind === 'failed'
              ? (
                  <div className={css.loadError} role='alert'>
                    <p className={css.loadErrorTitle}>{t('state.loadFailed')}</p>
                    <p className={css.loadErrorDetail}>{failureMessageOf(state.bootstrap.failure, t)}</p>
                    <Button variant='outline' onClick={() => { actions.reloadBootstrap() }}>{t('action.retry')}</Button>
                  </div>
                )
              : state.bootstrap.kind === 'ready' && state.draft !== null && (tab === 'workbench'
                  ? (
                      <div className={css.workbenchGrid}>
                        <RecentRuns t={t} runs={state.recent} />
                        <section className={css.previewPane} aria-label={t('preview.title')}>
                          <h2 className={css.paneTitle}>{t('preview.title')}</h2>
                          <div className={css.previewCard}>
                            {state.submit.kind === 'run'
                              ? <RunStatus t={t} run={state.submit.run} onResume={() => { actions.resumeQuery() }} />
                              : (
                                  <div className={css.previewEmpty}>
                                    <p className={css.previewEmptyTitle}>{t('preview.emptyTitle')}</p>
                                    <p className={css.previewEmptyDetail}>{t('preview.emptyDetail')}</p>
                                  </div>
                                )}
                          </div>
                        </section>
                        <CreationForm
                          t={t}
                          bootstrap={state.bootstrap.data}
                          draft={state.draft}
                          submit={state.submit}
                          actions={actions}
                        />
                      </div>
                    )
                  : (
                      <div className={css.galleryNotice}>
                        <p className={css.galleryNoticeTitle}>{t('gallery.unreleased')}</p>
                        <p className={css.galleryNoticeDetail}>{t('gallery.unreleasedDetail')}</p>
                      </div>
                    ))}
      </PluginPageShell>
    </KitLocaleProvider>
  )
}

/** 已受理 run 的状态卡（正常进行态只读「生成中」；§1.3.3）。确定未受理按
 * 槽位稳定码区分呈现（未激活 / 未广播 / 权限…），不统称未受理；`settled`
 * 只是远端结束——成功槽仍在保存（none/fetching）时呈现「生成成功，保存中」。 */
function RunStatus(props: { t: (key: CreativeLocaleKey, values?: Record<string, string | number>) => string; run: CreativeRun; onResume: () => void }): ReactNode {
  const { t, run, onResume } = props
  if (run.phase === 'submitting' || run.phase === 'tracking') {
    return (
      <div className={css.runState}>
        <StateDot state='ongoing' />
        <span>{t('preview.generating')}</span>
      </div>
    )
  }
  if (run.phase === 'submissionUnknown') {
    return <p className={css.runNotice} role='status'>{t('preview.unknown')}</p>
  }
  if (run.phase === 'rejected') {
    // 确定未受理：零写入零计费；首个槽的稳定码承载 Host 已知原因（未激活、
    // 未广播、权限丢失等），按码映射词典区分呈现，无码落通用未受理文案。
    const code = run.slots[0]?.errorCode ?? null
    return <p className={css.runNotice} role='status'>{code === null ? t('preview.rejected') : failureMessageOf({ code, detail: undefined }, t)}</p>
  }
  if (run.phase === 'paused') {
    return (
      <div className={css.runState}>
        <StateDot state='warning' />
        <span>{t('preview.paused')}</span>
        <Button variant='outline' size='sm' onClick={onResume}>{t('action.resumeQuery')}</Button>
      </div>
    )
  }
  const saving = run.slots.some(slot => slot.remote === 'succeeded' && (slot.save === 'none' || slot.save === 'fetching'))
  if (saving) {
    return (
      <div className={css.runState}>
        <StateDot state='ongoing' />
        <span>{t('preview.saving')}</span>
      </div>
    )
  }
  const done = run.slots.filter(slot => slot.remote === 'succeeded').length
  return (
    <div className={css.runState}>
      <StateDot state={done === run.requestedCount ? 'done' : 'warning'} />
      <span>{t('preview.progress', { done, total: run.requestedCount })}</span>
    </div>
  )
}

/** 未提供 employee 读面时的常量快照。 */
function returnNullSnapshot(): AccessEmployee | null {
  return null
}
