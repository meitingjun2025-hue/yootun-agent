/**
 * 创作台页面（画板 A/B/C/D/E/F 的页面编排）：企业页面壳 + 头部（新建创作）+
 * 工作台 / 图库两页签。业务状态活在注册周期 store（{@linkcode CreativeWorkbenchStore}
 * 由插槽接线方传入，面板卸载重挂载不丢）；本组件只持有随面板生命周期的 UI
 * 态——页签、预览目标（当前批次 / 选中的历史）、详情与选择弹层、确认层、
 * 收藏镜像与页面级播报。接线职责——
 *
 * - 预览栏：active 目标渲染当前提交 run（状态行 + {@linkcode ResultGrid} 逐
 *   槽）；历史目标渲染选中 run 的只读投影，异步返回不抢走正在查看的历史
 *   （§1.3.4 / U07），并有「回到当前批次」入口。
 * - 近史：{@linkcode RecentRuns} 行选择只改预览目标，不覆盖草稿。
 * - 表单：{@linkcode CreationForm} 参考条受控接入；「从图库选择」打开
 *   {@linkcode GalleryPickerDialog}，确认后按选中顺序交给 store 入列。
 * - 图库页签：{@linkcode GalleryPage} 实装（浏览模式）；删除经失效源同步列
 *   表，联动近史刷新、草稿引用失败标记、run 删除登记（作品 ID 进 store 净
 *   化集合，任何批次投影落地前不复活）与预览 run 重读（§1.5 / U12；批次清
 *   理后的历史预览呈空态，不误报读取失败）。删除的是当前定位作品时按下一
 *   可见已保存作品、其次前一项承接定位，仅结果卡来源的删除聚焦承接对象。
 * - 详情：{@linkcode AssetDetail}（gallery / result 两个来源）；复用参数与
 *   继续创作经覆盖确认后回填草稿（数量 1、回到工作台、聚焦提示词、绝不自
 *   动生成，§1.3.6 / U10），来源批次与原序号保留到确认结束——应用后预览定
 *   位来源作品并锚定该张（UX-07）；详情层收藏走页面级镜像写，成功后图库列
 *   表刷新。
 * - 明确失败槽「重新生成 1 张」经确认层：新意图、新键、新额度（U04）；原批
 *   参考无法找回时回填草稿要求重新选择，不隐式切成文生图。
 * - 换员工 / 失联：store 代次轴清空业务状态，本组件同步关闭全部 UI 层。
 * @module
 */
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Button, IconCloseOutlineRegular, SegmentedTabs, StateDot, type SegmentedTab } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { DataState, KitLocaleProvider, PluginHeader, PluginPageShell, createKitTranslate } from '@yootun/dsh-client-ui-kit'
import { en as kitEn, zh as kitZh } from '@yootun/dsh-client-ui-kit'
import type { AccessEmployee } from '@yootun/dsh-workbench-access'
import { setCreativeFavorite, fetchCreativeRun } from './api.ts'
import { failureMessageOf, failureOf } from './flows.ts'
import type { CreativeLocaleKey } from './locales.ts'
import type { GalleryLocaleKey } from './gallery-locales.ts'
import type { DetailLocaleKey } from './detail-locales.ts'
import type { RefLocaleKey } from './reference-locales.ts'
import type { ResultLocaleKey } from './result-locales.ts'
import type { GalleryInvalidationSource } from './use-gallery.ts'
import type {
  CreativeAssetId,
  CreativeRatio,
  CreativeRun,
  CreativeRunId,
  CreativeRunSettings,
  CreativeRunSummary,
} from './schema.ts'
import { RATIOS } from './schema.ts'
import { CreationForm } from './CreationForm.tsx'
import { RecentRuns } from './RecentRuns.tsx'
import { ResultGrid, anchorAfterDeleteOf, type ResultAnchor, type ResultSlotRef } from './ResultGrid.tsx'
import { GalleryPage } from './GalleryPage.tsx'
import { AssetDetail } from './AssetDetail.tsx'
import { GalleryPickerDialog } from './GalleryPickerDialog.tsx'
import { PageConfirmDialog } from './PageConfirmDialog.tsx'
import { CreativeWorkbenchStore, sanitizeRun, useCreative } from './use-creative.ts'
import css from './workbench.module.css'

/** 页面合并键集（页面词典 + 四个单元词典；接线时注册合并词典）。 */
export type MergedLocaleKey =
  | CreativeLocaleKey
  | GalleryLocaleKey
  | DetailLocaleKey
  | RefLocaleKey
  | ResultLocaleKey

/** 页面与单元组件共用的 translate 形态（键集为合并集合；单元的窄键集视图
 * 经参数逆变兼容，无需逐组件转换）。 */
export type WorkbenchTranslate = (key: MergedLocaleKey, values?: Record<string, string | number>) => string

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
  t: WorkbenchTranslate
  /** 员工读面；缺省（测试替身未提供）与未解析同样按「正在确认身份」呈现。 */
  employee?: EmployeeObservable | undefined
  /** 注册周期 store（插槽接线方创建并传入；必传，页面不自建业务状态）。 */
  store: CreativeWorkbenchStore
}

/** 页签值（画板 §1.1：只开放工作台与图库两个页签）。 */
type WorkbenchTab = 'workbench' | 'gallery'

/** 预览目标：`active` 跟随当前提交 run；否则是显式选中的历史 runId。 */
type PreviewTarget = 'active' | CreativeRunId

/**
 * 待应用的详情回填（复用参数 / 继续创作；覆盖确认后执行）。来源批次与原序
 * 号保留到确认结束：应用后预览定位来源作品，不切回当前批次（UX-07——参数
 * 正确但中央仍是最新图的反例）。
 */
interface PendingApply {
  readonly kind: 'reuse' | 'continue'
  readonly asset: {
    readonly assetId: CreativeAssetId
    /** 来源批次（详情数据的 runId；应用后历史高亮与预览定位到此）。 */
    readonly runId: CreativeRunId
    /** 来源在本批的原序号（详情数据的 index；预览内定位该张）。 */
    readonly index: number
    readonly prompt: string
    readonly settings: CreativeRunSettings
  }
}

/** locale 缺省时未订阅员工读面的常量退订。 */
function subscribeNone(): () => void {
  return () => undefined
}

/** 由官方快照 active id 归一语言标签（未知值落 en）。 */
function localeTagOf(active: string): 'zh' | 'en' {
  return active.startsWith('zh') ? 'zh' : 'en'
}

/** 页面持有的删除失效源（订阅面给 GalleryPage；emit 由删除完成路径调用）。 */
function createInvalidationSource(): GalleryInvalidationSource & { emit(assetId: CreativeAssetId): void } {
  const listeners = new Set<(assetId: CreativeAssetId) => void>()
  return {
    subscribe: listener => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    emit: assetId => {
      for (const listener of [...listeners]) listener(assetId)
    },
  }
}

/**
 * Render the creative-workbench page: shell, header with New creation, the two
 * tabs, and the wired workbench / gallery panes plus the detail, picker and
 * confirm layers.
 * @param props.locale - the locale seat.
 * @param props.t - the merged-dictionary translate helper.
 * @param props.employee - the trusted employee read face, when provided.
 * @param props.store - the registration-lifetime workbench store.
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
  const { state, actions } = useCreative(props.store)
  const employeeId = employee?.employeeId ?? null

  // -- 面板级 UI 态（不跨面板重挂载存活） ---------------------------------------
  const [tab, setTab] = useState<WorkbenchTab>('workbench')
  const [previewTarget, setPreviewTarget] = useState<PreviewTarget>('active')
  const [detail, setDetail] = useState<{ assetId: CreativeAssetId; source: 'gallery' | 'result' } | null>(null)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [pickerSelected, setPickerSelected] = useState<ReadonlySet<CreativeAssetId>>(new Set())
  const [pendingApply, setPendingApply] = useState<PendingApply | null>(null)
  /** 预览定位作品（复用 / 继续创作的来源锚点；B 阶段底部操作的选择源）。
   * 只承载定位标注与承接对象，槽位内容变化后高亮自然消失，绝不据此执行操作。 */
  const [anchor, setAnchor] = useState<ResultAnchor | null>(null)
  /** 删除承接焦点信号：删除当前定位作品成功后递增，预览网格把焦点落到承接
   * 卡（或空态容器）。图库来源与跨批次删除不递增，不抢焦点。 */
  const [anchorFocusToken, setAnchorFocusToken] = useState(0)
  const [regenRun, setRegenRun] = useState<CreativeRun | null>(null)
  const [focusToken, setFocusToken] = useState(0)
  const [favoriteMirror, setFavoriteMirror] = useState<ReadonlyMap<CreativeAssetId, boolean>>(new Map())
  const [favoritePendingIds, setFavoritePendingIds] = useState<ReadonlySet<CreativeAssetId>>(new Set())
  /** 图库详情收藏成功后的列表刷新代次（key 重挂载 GalleryPage）。 */
  const [galleryEpoch, setGalleryEpoch] = useState(0)
  const [notice, setNotice] = useState<{ readonly id: number; readonly text: string } | null>(null)
  /** 紧凑历史浮层（≤1119 历史栏收起时的入口；≥1120 隐藏入口，浮层同样可用）。 */
  const [historyOpen, setHistoryOpen] = useState(false)
  /** 历史 run 强制重读代次（删除后刷新预览引用）。 */
  const [historyReadKey, setHistoryReadKey] = useState(0)
  const noticeSeqRef = useRef(0)
  const invalidationsRef = useRef<GalleryInvalidationSource & { emit(assetId: CreativeAssetId): void } | null>(null)
  if (invalidationsRef.current === null) invalidationsRef.current = createInvalidationSource()
  const invalidations = invalidationsRef.current
  const historyCacheRef = useRef(new Map<CreativeRunId, CreativeRun>())
  const historyCache = historyCacheRef.current

  // 换员工 / 失联：store 已按代次重置业务状态；页面同步关闭全部 UI 层并清缓存。
  useEffect(() => {
    setPreviewTarget('active')
    setDetail(null)
    setPickerOpen(false)
    setPickerSelected(new Set())
    setPendingApply(null)
    setAnchor(null)
    setRegenRun(null)
    setHistoryOpen(false)
    setFavoriteMirror(new Map())
    setFavoritePendingIds(new Set())
    historyCache.clear()
  }, [employeeId, historyCache])

  const bootstrap = state.bootstrap.kind === 'ready' ? state.bootstrap.data : null
  const ready = bootstrap !== null && state.draft !== null

  /** 提交动作包装：发起生成即把预览切回当前批次（用户刚发起的意图优先）。 */
  const wrappedActions = useMemo(() => ({
    ...actions,
    submit: (): void => {
      setPreviewTarget('active')
      actions.submit()
    },
  }), [actions])

  /**
   * 把一次既有 run 的参数回填进草稿（复用参数 / 继续创作 / 参考回填共用）：
   * 模型不在目录时保留当前模型（表单给不可用提示）；档位与高级值按模型档案
   * 校验，不兼容值保留当前值；透明与 JPEG 冲突按 store 同一规则回退格式。
   * 数量恒重置 1。
   */
  const applyRunSettings = (settings: CreativeRunSettings): void => {
    if (bootstrap === null || state.draft === null) return
    const model = bootstrap.models.find(option => option.modelId === settings.model)
    if (model !== undefined) actions.setModel(model.modelId)
    if (settings.ratio !== null && RATIOS.includes(settings.ratio as CreativeRatio)) {
      actions.setRatio(settings.ratio as CreativeRatio)
    } else {
      actions.setRatio(null)
    }
    if (model !== undefined && model.sizeTiers.includes(settings.resolution)) {
      actions.setResolution(settings.resolution)
    }
    // 背景不在当前模型档案时落模型默认；透明与 JPEG 不组合：回填 transparent
    // 时 store 已把 JPEG 回退为 PNG，此处按同一规则推演最终背景再回填格式。
    const backgroundAfter = model !== undefined && model.backgrounds.includes(settings.background)
      ? settings.background
      : model?.defaultBackground ?? settings.background
    actions.setBackground(backgroundAfter)
    const formatBefore = state.draft.format
    const formatFallback = backgroundAfter === 'transparent'
      && formatBefore === 'jpeg'
      && model?.outputFormats.includes('png') === true
    if (!formatFallback && model?.outputFormats.includes(settings.outputFormat) === true) {
      // 回填 jpeg 而背景最终为 transparent：跳过（保持 PNG，§1.4 不组合）。
      if (!(settings.outputFormat === 'jpeg' && backgroundAfter === 'transparent')) {
        actions.setFormat(settings.outputFormat)
      }
    }
    if (model?.optimizeModes.includes(settings.optimizeMode) === true) {
      actions.setOptimize(settings.optimizeMode)
    }
    actions.setCount(1)
  }

  /**
   * 执行待应用的详情回填（覆盖确认接受或草稿干净时直达）。回填后预览定位
   * 来源批次并锚定原序号那张（UX-07）：来源恰为当前 active run 时保持
   * active（实时轮询视图），否则显式选中来源 runId——近史行高亮与预览对象
   * 同步到来源作品，绝不切回当前批次。
   */
  const applyPending = (pending: PendingApply): void => {
    applyRunSettings(pending.asset.settings)
    actions.setPrompt(pending.asset.prompt)
    actions.resetReferences()
    if (pending.kind === 'continue') actions.addGalleryReferences([pending.asset.assetId])
    setTab('workbench')
    const sourceIsActive = state.submit.kind === 'run' && state.submit.run.runId === pending.asset.runId
    setPreviewTarget(sourceIsActive ? 'active' : pending.asset.runId)
    setAnchor({ runId: pending.asset.runId, index: pending.asset.index, assetId: pending.asset.assetId })
    setFocusToken(value => value + 1)
    setDetail(null)
  }

  /** 复用参数 / 继续创作入口：草稿有未保存编辑先确认覆盖，取消原样保留。 */
  const requestApply = (kind: 'reuse' | 'continue', asset: PendingApply['asset']): void => {
    if (actions.isDraftDirty()) {
      setPendingApply({ kind, asset })
      return
    }
    applyPending({ kind, asset })
  }

  /** 打开重新生成确认（确定失败槽；run 来自当前预览目标）。 */
  const openRegenerate = (run: CreativeRun): void => {
    setRegenRun(run)
  }

  /** 重新生成确认接受：原批参考无法找回时回填草稿要求重选，否则直接新建。 */
  const confirmRegenerate = (): void => {
    if (regenRun === null) return
    const run = regenRun
    setRegenRun(null)
    setPreviewTarget('active')
    const readyRefs = state.refs.items.filter(item => item.phase === 'ready').length
    if (run.referenceCount > 0 && readyRefs === 0) {
      applyRunSettings(run.settings)
      actions.setPrompt(run.prompt)
      setFocusToken(value => value + 1)
      setTab('workbench')
      return
    }
    actions.regenerateOne(run)
  }

  /** 详情层收藏（页面级镜像写；失败回滚并播报一次）。 */
  const toggleFavorite = (assetId: CreativeAssetId, target: boolean): void => {
    if (favoritePendingIds.has(assetId)) return
    const previous = favoriteMirror.get(assetId)
    const nextMirror = new Map(favoriteMirror)
    nextMirror.set(assetId, target)
    setFavoriteMirror(nextMirror)
    const nextPending = new Set(favoritePendingIds)
    nextPending.add(assetId)
    setFavoritePendingIds(nextPending)
    void setCreativeFavorite(assetId, target).then(
      result => {
        setFavoriteMirror(current => new Map(current).set(assetId, result.favorite))
        setFavoritePendingIds(current => {
          const next = new Set(current)
          next.delete(assetId)
          return next
        })
        // 图库打开的详情收藏成功后刷新图库列表（列表值与 Host 对齐）。
        if (detail?.source === 'gallery' && detail.assetId === assetId) setGalleryEpoch(value => value + 1)
      },
      () => {
        setFavoriteMirror(current => {
          const next = new Map(current)
          if (previous === undefined) next.delete(assetId)
          else next.set(assetId, previous)
          return next
        })
        setFavoritePendingIds(current => {
          const next = new Set(current)
          next.delete(assetId)
          return next
        })
        noticeSeqRef.current += 1
        setNotice({ id: noticeSeqRef.current, text: t('favorite.failed') })
      },
    )
  }

  /**
   * 删除完成联动：图库列表移除、草稿引用失败标记、run 删除登记（作品 ID 进
   * store 净化集合，任何批次投影落地前不复活），近史与预览 run 刷新；删除
   * 的是当前定位作品时按 {@linkcode anchorAfterDeleteOf} 承接（下一可见已
   * 保存作品，其次前一项，全无清空）。仅结果卡来源的删除递增承接焦点信号
   * ——图库来源与其他批次的删除不抢焦点；函数式更新使换员工清空后迟到的
   * 删除回调不能复活旧定位。
   */
  const onAssetDeleted = (assetId: CreativeAssetId, source: 'gallery' | 'result'): void => {
    // 删除前投影：active 取 store 快照，历史取页面缓存（HistoryPreview 渲染
    // 时必已写入）；承接按原始序号计算，与补位后的展示位置无关。
    const previewRun = previewTarget === 'active'
      ? (state.submit.kind === 'run' ? state.submit.run : null)
      : (historyCache.get(previewTarget) ?? null)
    const successor = anchorAfterDeleteOf(previewRun, assetId, anchor)
    setAnchor(current => {
      const next = anchorAfterDeleteOf(previewRun, assetId, current)
      return next === undefined ? current : next
    })
    invalidations.emit(assetId)
    actions.markGalleryReferenceDeleted(assetId)
    actions.noteAssetDeleted(assetId)
    actions.reloadRecent()
    actions.refreshActiveRun()
    if (previewTarget !== 'active') setHistoryReadKey(value => value + 1)
    if (source === 'result' && successor !== undefined) setAnchorFocusToken(value => value + 1)
    setFavoriteMirror(current => {
      const next = new Map(current)
      next.delete(assetId)
      return next
    })
  }

  /** 新建创作：清空草稿与选中态并恢复默认；弹层全部关闭，预览回当前批次。 */
  const onNewCreation = (): void => {
    actions.resetDraft()
    setPreviewTarget('active')
    setDetail(null)
    setPickerOpen(false)
    setPickerSelected(new Set())
    setPendingApply(null)
    setAnchor(null)
    setRegenRun(null)
    setHistoryOpen(false)
  }

  /** 打开图库参考选择（容量已满时入口不可达；防御性再查）。 */
  const openPicker = (): void => {
    if (bootstrap === null || state.refs.items.length >= bootstrap.limits.maxReferences) return
    setPickerSelected(new Set())
    setPickerOpen(true)
  }

  /** 选择确认：按选中顺序交给 store 入列（超限组由 store 逐项聚合拒绝）。 */
  const confirmPicker = (): void => {
    if (pickerSelected.size === 0) return
    actions.addGalleryReferences([...pickerSelected])
    setPickerOpen(false)
    setPickerSelected(new Set())
  }

  /** 删除后对历史预览的强制重读（忽略缓存；同一 runId 再次触发 effect）。 */
  const reloadReadKey = (): void => {
    setHistoryReadKey(value => value + 1)
  }

  const tabs: readonly [SegmentedTab<WorkbenchTab>, SegmentedTab<WorkbenchTab>] = [
    { value: 'workbench', label: t('tab.workbench'), id: 'creative-workbench-tab-workbench', panelId: 'creative-workbench-panel-workbench' },
    { value: 'gallery', label: t('tab.gallery'), id: 'creative-workbench-tab-gallery', panelId: 'creative-workbench-panel-gallery' },
  ]

  return (
    <KitLocaleProvider value={kitTranslate}>
      <PluginPageShell
        label={t('panel')}
        header={(
          <PluginHeader
            title={t('panel')}
            primaryAction={(
              <Button variant='outline' disabled={!ready} onClick={onNewCreation}>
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
                        <RecentRuns
                          t={t}
                          runs={state.recent}
                          activeRunId={previewTarget === 'active' ? null : previewTarget}
                          onSelect={runId => { setPreviewTarget(runId) }}
                        />
                        <section className={css.previewPane} aria-label={t('preview.title')}>
                          <div className={css.previewHead}>
                            <h2 className={css.paneTitle}>{t('preview.title')}</h2>
                            <div className={css.previewHeadActions}>
                              {previewTarget !== 'active' && (
                                <button
                                  type='button'
                                  className={css.backToActive}
                                  onClick={() => { setPreviewTarget('active') }}
                                >
                                  {t('action.backToActive')}
                                </button>
                              )}
                              {/* ≤1119（容器查询控制可见性）历史栏收起时的紧凑入口；≥1120 隐藏。 */}
                              <button
                                type='button'
                                className={css.historyButton}
                                aria-expanded={historyOpen}
                                onClick={() => { setHistoryOpen(value => !value) }}
                              >
                                {t('history.openPanel')}
                              </button>
                            </div>
                          </div>
                          <div className={css.previewCard}>
                            {previewTarget === 'active'
                              ? (
                                  <ActivePreview
                                    t={t}
                                    submit={state.submit}
                                    anchor={anchor}
                                    anchorFocusToken={anchorFocusToken}
                                    onResume={() => { actions.resumeQuery() }}
                                    onRetrySave={slot => { actions.retrySave(slot.runId, slot.index) }}
                                    onRegenerate={openRegenerate}
                                    onOpenAsset={assetId => { setDetail({ assetId, source: 'result' }) }}
                                  />
                                )
                              : (
                                  <HistoryPreview
                                    key={previewTarget}
                                    t={t}
                                    runId={previewTarget}
                                    cache={historyCache}
                                    readKey={historyReadKey}
                                    deletedAssets={state.deletedAssets}
                                    anchor={anchor}
                                    anchorFocusToken={anchorFocusToken}
                                    onRetry={reloadReadKey}
                                    onRetrySave={slot => { actions.retrySave(slot.runId, slot.index) }}
                                    onRegenerate={openRegenerate}
                                    onOpenAsset={assetId => { setDetail({ assetId, source: 'result' }) }}
                                  />
                                )}
                          </div>
                        </section>
                        <CreationForm
                          t={t}
                          refT={t}
                          bootstrap={state.bootstrap.data}
                          draft={state.draft}
                          submit={state.submit}
                          refs={state.refs}
                          actions={wrappedActions}
                          onGalleryPick={openPicker}
                          focusToken={focusToken}
                        />
                      </div>
                    )
                  : (
                      <GalleryPage
                        key={galleryEpoch}
                        t={t}
                        employee={props.employee}
                        invalidations={invalidations}
                        onOpenDetail={assetId => { setDetail({ assetId, source: 'gallery' }) }}
                      />
                    ))}
        {/* 页面级异步结论播报（收藏失败等；礼貌播报、只读一次）。 */}
        <p className={css.announce} role='status' aria-live='polite'>
          {notice === null ? '' : notice.text}
        </p>
      </PluginPageShell>
      {historyOpen && (
        <HistoryPopover
          t={t}
          runs={state.recent}
          activeRunId={previewTarget === 'active' ? null : previewTarget}
          onSelect={runId => {
            setPreviewTarget(runId)
            setHistoryOpen(false)
          }}
          onClose={() => { setHistoryOpen(false) }}
        />
      )}
      {detail !== null && bootstrap !== null && (
        <AssetDetail
          t={t}
          previewT={t}
          assetId={detail.assetId}
          models={bootstrap.models}
          favorite={favoriteMirror.get(detail.assetId)}
          favoritePending={favoritePendingIds.has(detail.assetId)}
          onToggleFavorite={toggleFavorite}
          onReuse={asset => {
            // 详情数据自带来源批次与原序号：保留到确认结束（UX-07）。
            requestApply('reuse', { assetId: asset.assetId, runId: asset.runId, index: asset.index, prompt: asset.prompt, settings: asset.settings })
          }}
          onContinue={asset => {
            requestApply('continue', { assetId: asset.assetId, runId: asset.runId, index: asset.index, prompt: asset.prompt, settings: asset.settings })
          }}
          onDeleted={assetId => { onAssetDeleted(assetId, detail.source) }}
          onClose={() => { setDetail(null) }}
        />
      )}
      {pendingApply !== null && (
        <PageConfirmDialog
          t={t}
          title={t('confirm.overwriteTitle')}
          body={t('confirm.overwriteBody')}
          confirmLabel={t('confirm.overwriteAccept')}
          onConfirm={() => {
            const pending = pendingApply
            setPendingApply(null)
            if (pending !== null) applyPending(pending)
          }}
          onCancel={() => { setPendingApply(null) }}
        />
      )}
      {regenRun !== null && (
        <PageConfirmDialog
          t={t}
          title={t('confirm.regenerateTitle')}
          body={regenBodyOf(t, regenRun, state.refs.items.some(item => item.phase === 'ready'))}
          confirmLabel={t('confirm.regenerateAccept')}
          onConfirm={confirmRegenerate}
          onCancel={() => { setRegenRun(null) }}
        />
      )}
      {pickerOpen && bootstrap !== null && (
        <GalleryPickerDialog
          t={t}
          galleryT={t}
          employee={props.employee}
          maxSelectable={Math.max(0, bootstrap.limits.maxReferences - state.refs.items.length)}
          selected={pickerSelected}
          onToggle={assetId => {
            setPickerSelected(current => {
              const next = new Set(current)
              if (next.has(assetId)) next.delete(assetId)
              else next.add(assetId)
              return next
            })
          }}
          onConfirm={confirmPicker}
          onCancel={() => { setPickerOpen(false) }}
        />
      )}
    </KitLocaleProvider>
  )
}

/** 重新生成确认的正文：原批带参考而草稿无就绪参考时给回填说明，否则给新建
 * 一张的额度说明（同一确认层，动作语义在正文区分）。 */
function regenBodyOf(
  t: WorkbenchTranslate,
  run: CreativeRun,
  hasReadyRefs: boolean,
): string {
  if (run.referenceCount > 0 && !hasReadyRefs) return t('confirm.regenerateRefsBody')
  const title = firstLineOf(run.prompt)
  return t('confirm.regenerateBody', { title })
}

/** 提示词首行安全截断（确认正文引用；与 Host 近史标题同法）。 */
function firstLineOf(prompt: string): string {
  const line = prompt.split('\n').find(candidate => candidate.trim() !== '') ?? ''
  const codepoints = Array.from(line.trim())
  return codepoints.length <= 40 ? line.trim() : `${codepoints.slice(0, 40).join('')}…`
}

/** 当前批次预览：run 态渲染状态行与逐槽网格；其余呈空态或未决提示。 */
function ActivePreview(props: {
  t: WorkbenchTranslate
  submit: ReturnType<typeof useCreative>['state']['submit']
  /** 页面定位作品；仅其槽位在本批次现存时标注（复用 / 继续创作来源）。 */
  anchor: ResultAnchor | null
  /** 删除承接焦点信号（透传网格；承接定位卡或空态容器获焦）。 */
  anchorFocusToken: number
  onResume(): void
  onRetrySave(slot: ResultSlotRef): void
  onRegenerate(run: CreativeRun): void
  onOpenAsset(assetId: CreativeAssetId): void
}): ReactNode {
  const { t, submit, anchor, anchorFocusToken, onResume, onRetrySave, onRegenerate, onOpenAsset } = props
  if (submit.kind !== 'run') {
    return (
      <div className={css.previewEmpty}>
        <p className={css.previewEmptyTitle}>{t('preview.emptyTitle')}</p>
        <p className={css.previewEmptyDetail}>{t('preview.emptyDetail')}</p>
      </div>
    )
  }
  const run = submit.run
  return (
    <div className={css.activeRun}>
      <RunStatus t={t} run={run} onResume={onResume} />
      <ResultGrid
        t={t}
        run={run}
        anchor={anchor ?? undefined}
        anchorFocusToken={anchorFocusToken}
        onRetrySave={onRetrySave}
        onRegenerate={() => { onRegenerate(run) }}
        onOpenAsset={assetId => { onOpenAsset(assetId) }}
      />
    </div>
  )
}

/**
 * 历史批次预览：只读投影（缓存 + 强制重读代次）；异步返回不抢走历史，投影
 * 落地前按本面板删除登记净化（迟到的删除前快照不复活已删卡，U12）。读取
 * 失败区分两种终局——批次被整体清理（全部作品删除后 Host 移除 run 记录，
 * `CREATIVE_STORE_RUN_NOT_FOUND`）呈「已全部删除」空态，不渲染注定失败的
 * 重试入口；其余失败保留重试。
 */
function HistoryPreview(props: {
  t: WorkbenchTranslate
  runId: CreativeRunId
  cache: Map<CreativeRunId, CreativeRun>
  readKey: number
  /** 本面板已确认删除的作品 ID（store 净化集合）：投影落地前净化，迟到的
   * 旧快照与其他批次来源（图库）的删除都不复活已删卡（与 store 同一防活）。 */
  deletedAssets: ReadonlySet<CreativeAssetId>
  /** 页面定位作品；仅其槽位在本批次现存时标注（复用 / 继续创作来源）。 */
  anchor: ResultAnchor | null
  /** 删除承接焦点信号（透传网格；承接定位卡或空态容器获焦）。 */
  anchorFocusToken: number
  onRetry(): void
  onRetrySave(slot: ResultSlotRef): void
  onRegenerate(run: CreativeRun): void
  onOpenAsset(assetId: CreativeAssetId): void
}): ReactNode {
  const { t, runId, cache, readKey, deletedAssets, anchor, anchorFocusToken, onRetry, onRetrySave, onRegenerate, onOpenAsset } = props
  const cached = readKey === 0 ? cache.get(runId) : undefined
  const [run, setRun] = useState<CreativeRun | null>(cached ?? null)
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed' | 'cleared'>(cached !== undefined ? 'ready' : 'loading')
  useEffect(() => {
    let cancelled = false
    const hit = readKey === 0 ? cache.get(runId) : undefined
    if (hit !== undefined) {
      setRun(hit)
      setStatus('ready')
      return undefined
    }
    setStatus('loading')
    void fetchCreativeRun(runId).then(
      next => {
        if (cancelled) return
        // 落地前按本面板删除登记净化：迟到的删除前快照不复活已删卡（U12）。
        const sanitized = sanitizeRun(next, new Set<string>(), deletedAssets)
        cache.set(runId, sanitized)
        setRun(sanitized)
        setStatus('ready')
      },
      error => {
        if (cancelled) return
        // 记录不存在（批次全部删除后被 Host 清理）不是读取失败：呈现空态。
        setStatus(failureOf(error).code === 'CREATIVE_STORE_RUN_NOT_FOUND' ? 'cleared' : 'failed')
      },
    )
    return () => { cancelled = true }
  }, [cache, deletedAssets, readKey, runId])
  if (status === 'loading') return <p className={css.runNotice} role='status'>{t('preview.loading')}</p>
  if (status === 'cleared') {
    return (
      <div className={css.historyFailed}>
        <p className={css.batchCleared} role='status'>{t('preview.batchCleared')}</p>
      </div>
    )
  }
  if (status === 'failed' || run === null) {
    return (
      <div className={css.historyFailed}>
        <p className={css.runNotice} role='alert'>{t('preview.loadFailed')}</p>
        <Button variant='outline' size='sm' onClick={onRetry}>{t('action.retry')}</Button>
      </div>
    )
  }
  return (
    <div className={css.activeRun}>
      <RunStatus t={t} run={run} onResume={() => undefined} />
      <ResultGrid
        t={t}
        run={run}
        anchor={anchor ?? undefined}
        anchorFocusToken={anchorFocusToken}
        onRetrySave={onRetrySave}
        onRegenerate={() => { onRegenerate(run) }}
        onOpenAsset={assetId => { onOpenAsset(assetId) }}
      />
    </div>
  )
}

/** 已受理 run 的状态卡（正常进行态只读「生成中」；§1.3.3）。确定未受理按
 * 槽位稳定码区分呈现（未激活 / 未广播 / 权限…），不统称未受理；`settled`
 * 只是远端结束——成功槽仍在保存（none/fetching）时呈现「生成成功，保存中」。 */
function RunStatus(props: { t: WorkbenchTranslate; run: CreativeRun; onResume: () => void }): ReactNode {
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

/**
 * 紧凑历史浮层（画板 G；§1.6：880–1119 历史由标题按钮打开）：portal 层承载
 * {@linkcode RecentRuns}，选择后由页面关闭浮层并切换预览。焦点：打开聚焦关
 * 闭按钮、关闭回触发器；Esc 与遮罩只关闭；Tab 层内循环（与各场景件的层内
 * 循环同法，场景件各自持有，暂不抽公共件）。
 */
function HistoryPopover(props: {
  t: WorkbenchTranslate
  runs: readonly CreativeRunSummary[]
  activeRunId: CreativeRunId | null
  onSelect(runId: CreativeRunId): void
  onClose(): void
}): ReactNode {
  const { t, runs, activeRunId, onSelect, onClose } = props
  const dialogRef = useRef<HTMLDivElement | null>(null)
  const closeRef = useRef<HTMLButtonElement | null>(null)

  // 焦点进出只随挂载执行一次：打开前元素（历史按钮）在关闭（含卸载）时恢复。
  useEffect(() => {
    const restore = document.activeElement instanceof HTMLElement ? document.activeElement : null
    closeRef.current?.focus()
    return () => { restore?.focus() }
  }, [])

  // 键盘：Esc 与 Tab 由本层独占消费。
  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.defaultPrevented) return
      if (event.key === 'Escape') {
        event.stopPropagation()
        onClose()
        return
      }
      if (event.key === 'Tab') cycleFocusWithin(dialogRef.current, event)
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => { window.removeEventListener('keydown', onKeyDown, true) }
  }, [onClose])

  return createPortal(
    <div
      ref={dialogRef}
      className={css.historyLayer}
      role='dialog'
      aria-modal='true'
      aria-label={t('history.openPanel')}
    >
      <div className={css.historyMask} aria-hidden='true' data-testid='history-mask' onMouseDown={onClose} />
      <div className={css.historyCard}>
        <div className={css.historyHead}>
          <h2 className={css.historyCardTitle}>{t('history.openPanel')}</h2>
          <button
            ref={closeRef}
            type='button'
            className={css.historyClose}
            aria-label={t('history.closePanel')}
            onClick={onClose}
          >
            <IconCloseOutlineRegular size={16} />
          </button>
        </div>
        <div className={css.historyCardBody}>
          <RecentRuns t={t} runs={runs} activeRunId={activeRunId} onSelect={onSelect} />
        </div>
      </div>
    </div>,
    document.body,
  )
}

/**
 * 在容器内循环移动 Tab 焦点（Shift 反向）；容器缺失或无可聚焦控件时放行默认
 * 行为。与各场景件的层内循环同法（场景件各自持有，暂不抽公共件）。
 * @param container - the dialog container element.
 * @param event - the Tab keydown to consume when cycling.
 */
function cycleFocusWithin(container: HTMLElement | null, event: globalThis.KeyboardEvent): void {
  const focusable = container === null
    ? []
    : Array.from(container.querySelectorAll<HTMLElement>('button:not([disabled])'))
  if (focusable.length === 0) return
  const current = document.activeElement instanceof HTMLElement ? focusable.indexOf(document.activeElement) : -1
  event.preventDefault()
  if (event.shiftKey) {
    const previous = current <= 0 ? focusable.length - 1 : current - 1
    focusable[previous]?.focus()
    return
  }
  const next = current === focusable.length - 1 || current < 0 ? 0 : current + 1
  focusable[next]?.focus()
}
