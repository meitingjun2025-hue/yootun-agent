/** 工作台与图库共用一份逐图选择。选图只读取预览，复用和继续创作才更新草稿。 */
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Button, IconCloseOutlineRegular, SegmentedTabs, StateDot, type SegmentedTab } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { DataState, KitLocaleProvider, PluginHeader, PluginPageShell, createKitTranslate } from '@yootun/dsh-client-ui-kit'
import { en as kitEn, zh as kitZh } from '@yootun/dsh-client-ui-kit'
import type { AccessEmployee } from '@yootun/dsh-workbench-access'
import { deleteCreativeAsset, setCreativeFavorite, fetchCreativeRun } from './api.ts'
import { failureMessageOf, failureOf } from './flows.ts'
import type { CreativeLocaleKey } from './locales.ts'
import type { GalleryLocaleKey } from './gallery-locales.ts'
import type { DetailLocaleKey } from './detail-locales.ts'
import type { RefLocaleKey } from './reference-locales.ts'
import type { ResultLocaleKey } from './result-locales.ts'
import type { CanvasLocaleKey } from './canvas-locales.ts'
import type { GalleryInvalidationSource } from './use-gallery.ts'
import type {
  CreativeAssetId,
  CreativeRatio,
  CreativeRun,
  CreativeRunId,
  CreativeRunSettings,
  CreativeRunSummary,
  CreativeRunSlot,
} from './schema.ts'
import { RATIOS } from './schema.ts'
import { CreationForm } from './CreationForm.tsx'
import { GenerationStage, type GenerationStageInfo } from './GenerationStage.tsx'
import { RecentRuns, type RecentRunsProps } from './RecentRuns.tsx'
import { slotDisplayOf, statusKeyOf } from './ResultGrid.tsx'
import { StudioCanvas, type StudioCanvasAsset } from './StudioCanvas.tsx'
import { useCanvasAsset, type CanvasSelection } from './use-canvas-asset.ts'
import { GalleryPage } from './GalleryPage.tsx'
import { GalleryPickerDialog } from './GalleryPickerDialog.tsx'
import { PageConfirmDialog } from './PageConfirmDialog.tsx'
import { CreativeWorkbenchStore, sanitizeRun, useCreative, type CreativeSubmitBlockReason } from './use-creative.ts'
import css from './workbench.module.css'

/** 页面合并键集（页面词典 + 五个单元词典；接线时注册合并词典）。 */
export type MergedLocaleKey =
  | CreativeLocaleKey
  | GalleryLocaleKey
  | DetailLocaleKey
  | RefLocaleKey
  | ResultLocaleKey
  | CanvasLocaleKey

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
 * 显式选择保留原序号；未指定时优先预览当前记录中已保存的第一张。
 * 只承载定位（runId + 原序号），作品 ID 由 {@linkcode useCanvasAsset} 从
 * run 投影解析核对，避免陈旧闭包指错作品。
 */
type CanvasSlotSelection = CanvasSelection | null

/**
 * 待确认的重新生成请求：失败槽入口（`slot`，正文按批次标题）与画布「再次
 * 生成」入口（`canvas`，正文按第 N 张与参考输入说明）共用确认层。run 在
 * 打开时冻结，确认执行按它新建意图。
 */
type RegenerateRequest =
  | { readonly kind: 'slot'; readonly run: CreativeRun }
  | { readonly kind: 'canvas'; readonly run: CreativeRun; readonly index: number }

/** 画布底部删除的确认载荷（作品 ID + 来源批次 + 原序号；确认执行按它绑定）。 */
interface PendingDelete {
  readonly assetId: CreativeAssetId
  readonly runId: CreativeRunId
  readonly index: number
}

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
 * tabs, and the wired workbench / gallery panes plus the picker and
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
  const [pickerOpen, setPickerOpen] = useState(false)
  const [pickerSelected, setPickerSelected] = useState<ReadonlySet<CreativeAssetId>>(new Set())
  const [pendingApply, setPendingApply] = useState<PendingApply | null>(null)
  const [canvasSlot, setCanvasSlot] = useState<CanvasSlotSelection>(null)
  const [pendingDelete, setPendingDelete] = useState<PendingDelete | null>(null)
  const [deleteInFlight, setDeleteInFlight] = useState(false)
  /** 待本机移除的不可核查空记录 runId（unknown/rejected 舞台的移除入口）。 */
  const [pendingRunRemoval, setPendingRunRemoval] = useState<CreativeRunId | null>(null)
  const [lookupPendingRunId, setLookupPendingRunId] = useState<CreativeRunId | null>(null)
  const [regenRun, setRegenRun] = useState<RegenerateRequest | null>(null)
  const [focusToken, setFocusToken] = useState(0)
  const [favoriteMirror, setFavoriteMirror] = useState<ReadonlyMap<CreativeAssetId, boolean>>(new Map())
  const [favoritePendingIds, setFavoritePendingIds] = useState<ReadonlySet<CreativeAssetId>>(new Set())
  const [notice, setNotice] = useState<{ readonly id: number; readonly text: string } | null>(null)
  /** 紧凑历史浮层（≤1119 历史栏收起时的入口；≥1120 隐藏入口，浮层同样可用）。 */
  const [historyOpen, setHistoryOpen] = useState(false)
  /** 历史 run 强制重读代次（删除后刷新预览引用）。 */
  const [historyReadKey, setHistoryReadKey] = useState(0)
  const noticeSeqRef = useRef(0)
  /** 预览区标题（移除承接后焦点落点；tabIndex=-1 只作程序化聚焦）。 */
  const previewTitleRef = useRef<HTMLHeadingElement | null>(null)
  const invalidationsRef = useRef<GalleryInvalidationSource & { emit(assetId: CreativeAssetId): void } | null>(null)
  if (invalidationsRef.current === null) invalidationsRef.current = createInvalidationSource()
  const invalidations = invalidationsRef.current
  const [history, setHistory] = useState<{ id: CreativeRunId; key: number; value: CreativeRun | 'failed' | 'cleared' } | null>(null)
  const [blank, setBlank] = useState(false)
  const active = state.submit.kind === 'run' ? state.submit.run : null
  const generation = useRef(0)
  useEffect(() => {
    setPreviewTarget('active')
    setPickerOpen(false)
    setPickerSelected(new Set())
    setPendingApply(null)
    setCanvasSlot(null)
    setRegenRun(null)
    setPendingDelete(null)
    setDeleteInFlight(false)
    setPendingRunRemoval(null)
    setHistoryOpen(false)
    setFavoriteMirror(new Map())
    setFavoritePendingIds(new Set())
    setHistory(null)
    setBlank(false)
    setNotice(null)
    generation.current += 1
    return () => { generation.current += 1 }
  }, [employeeId])
  const liveSlots = (slots: readonly CreativeRunSlot[]): readonly CreativeRunSlot[] => slots.filter(slot =>
    slot.save !== 'deleted' && (slot.assetId === null || !state.deletedAssets.has(slot.assetId)))
  const recent: CreativeRunSummary[] = state.recent.filter(row => row.runId !== active?.runId)
  if (active !== null) recent.unshift({ ...active, title: firstLineOf(active.prompt), cover: null })
  const latest = recent.find(row => row.slots === undefined || liveSlots(row.slots).length > 0)
  // 本次提交在途（延迟受理/核查中）：提交时冻结的意图快照，本次生成态绑定
  // 它而非可变草稿。未主动选历史时不回退近史——从提交开始中央只呈现本次生
  // 成态，绝不短暂顶替显示上一张旧图；显式历史选择（previewTarget 非 active）
  // 仍照常呈现。
  const submissionSnapshot = state.submit.kind === 'pending' || state.submit.kind === 'verifying'
    ? state.submit.snapshot
    : null
  const submissionPending = submissionSnapshot !== null && previewTarget === 'active'
  const targetId = blank ? null : previewTarget === 'active'
    ? active?.runId ?? (submissionPending ? null : latest?.runId ?? null)
    : previewTarget
  const historyId = targetId === active?.runId ? null : targetId
  useEffect(() => {
    if (historyId === null) return
    let cancelled = false
    void fetchCreativeRun(historyId).then(run => {
      if (cancelled) return
      // 未落定的历史 run（重载后仍在生成、新建创作后从近史选回）纳入只读跟随：
      // 中央随后台推进到作品，一次性快照不再停在「生成中」。
      if (run.runId === historyId) actions.watchRun(run)
      setHistory({ id: historyId, key: historyReadKey, value: run.runId === historyId ? run : 'failed' })
    }, error => {
      if (!cancelled) setHistory({ id: historyId, key: historyReadKey, value: failureOf(error).code === 'CREATIVE_STORE_RUN_NOT_FOUND' ? 'cleared' : 'failed' })
    })
    return () => { cancelled = true }
  }, [actions, historyId, historyReadKey, employeeId])
  const loaded = history?.id === historyId && history.key === historyReadKey ? history.value : null
  // 已选历史的查回承接：watched 快照（store 跟踪落定的最新投影）优先于一次性
  // 读取缓存——查回后的 tracking/保存中到 saved、失败、暂停都自动刷新到中央。
  const watchedRun = historyId === null ? undefined : state.watched.get(historyId)
  const previewRun = historyId === null ? (blank ? null : active) : watchedRun !== undefined
    ? sanitizeRun(watchedRun, new Set<string>(), state.deletedAssets)
    : loaded !== null && typeof loaded !== 'string'
      ? sanitizeRun(loaded, new Set<string>(), state.deletedAssets) : null
  const visible = previewRun === null ? [] : liveSlots(previewRun.slots)
  const selected = visible.find(slot => canvasSlot?.runId === targetId && slot.index === canvasSlot.index)
    ?? visible.find(slot => slot.save === 'saved') ?? visible[0]
  const selectedIndex = selected?.index
  const selection = useMemo(() => targetId !== null && selectedIndex !== undefined
    ? { runId: targetId, index: selectedIndex } : null, [targetId, selectedIndex])
  // 本次生成态与终态舞台（预览目标的统一状态呈现；舞台存在期间中央无其他
  // 状态行，状态文本唯一）：进行态只对本次提交 run 呈现；unknown / rejected
  // 是终态，显式历史预览同一呈现，左右不互相矛盾。
  const previewRunStage = previewRun !== null ? generationStageOf(previewRun, visible) : null
  /** 可本机移除的空记录（终态 unknown/rejected、无远端 ID、无作品；Host 复核）。 */
  const removablePreviewRun = previewRun !== null && previewRunStage !== null
    && (previewRunStage === 'unknown' || previewRunStage === 'rejected')
    && isDisposableRunOf(previewRun)
  /** 画布视图的失败空批次（上游失败、无作品）同样可本机移除：入口放在失败状态块。 */
  const removableFailedRun = previewRun !== null && previewRunStage === null && isDisposableRunOf(previewRun)
  const selectImage = (runId: CreativeRunId, index: number): void => {
    setBlank(false)
    setPreviewTarget(runId === active?.runId ? 'active' : runId)
    setCanvasSlot({ runId, index })
    setHistoryOpen(false)
  }
  const bootstrap = state.bootstrap.kind === 'ready' ? state.bootstrap.data : null
  const ready = bootstrap !== null && state.draft !== null

  /** 提交动作包装：发起生成即把预览切回当前批次（用户刚发起的意图优先）。 */
  const wrappedActions = useMemo(() => ({
    ...actions,
    submit: (): void => {
      setBlank(false)
      setCanvasSlot(null)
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
    selectImage(pending.asset.runId, pending.asset.index)
    setFocusToken(value => value + 1)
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
    setRegenRun({ kind: 'slot', run })
  }

  /**
   * 打开画布「再次生成」确认（UX-01：明确输入与额度；新意图、新键、防重）。
   * run 来自当前预览目标，序号取画布选中张。
   */
  const openCanvasRegenerate = (run: CreativeRun, index: number): void => {
    setRegenRun({ kind: 'canvas', run, index })
  }

  /**
   * 重新生成确认接受：原批参考无法找回时回填草稿要求重选（不隐式切成文生
   * 图，不新建意图、不受提交阻断影响），否则按原参数新建一次 1 张生成
   * （`regenerateOne`：新意图、新键、新额度；参考带当前草稿的就绪参考）。
   * 提交路径在确认瞬间按同一状态源再核对（渲染与点击之间状态可能变化）：
   * 被阻断时不关层、不提交——层内禁用原因已就近呈现，store 入口守卫兜底；
   * 通过才关层并只新建一次。确认新建后预览跟随新提交。
   */
  const confirmRegenerate = (): void => {
    if (regenRun === null) return
    const request = regenRun
    const run = request.run
    const readyRefs = state.refs.items.filter(item => item.phase === 'ready').length
    if (run.referenceCount > 0 && readyRefs === 0) {
      setRegenRun(null)
      applyRunSettings(run.settings)
      actions.setPrompt(run.prompt)
      setFocusToken(value => value + 1)
      setTab('workbench')
      return
    }
    if (state.submitBlockReason !== null) return
    setRegenRun(null)
    setBlank(false)
    setCanvasSlot(null)
    setPreviewTarget('active')
    actions.regenerateOne(run)
  }

  /** 按作品标识同步收藏，失败时回滚并播报。 */
  const toggleFavorite = (assetId: CreativeAssetId, target: boolean): void => {
    if (favoritePendingIds.has(assetId)) return
    const epoch = generation.current
    const previous = favoriteMirror.get(assetId)
    const nextMirror = new Map(favoriteMirror)
    nextMirror.set(assetId, target)
    setFavoriteMirror(nextMirror)
    const nextPending = new Set(favoritePendingIds)
    nextPending.add(assetId)
    setFavoritePendingIds(nextPending)
    void setCreativeFavorite(assetId, target).then(
      result => {
        if (epoch !== generation.current) return
        setFavoriteMirror(current => new Map(current).set(assetId, result.favorite))
        setFavoritePendingIds(current => {
          const next = new Set(current)
          next.delete(assetId)
          return next
        })

      },
      () => {
        if (epoch !== generation.current) return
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

  const onAssetDeleted = (assetId: CreativeAssetId): void => {
    const remaining = visible.filter(slot => slot.assetId !== assetId)
    const next = remaining.find(slot => slot.index > (selected?.index ?? 0)) ?? remaining.at(-1)
    const other = recent.find(row => row.runId !== targetId && (row.slots === undefined || liveSlots(row.slots).length > 0))
    if (next && targetId) selectImage(targetId, next.index)
    else if (other) selectImage(other.runId, liveSlots(other.slots ?? [])[0]?.index ?? 1)
    else setBlank(true)
    invalidations.emit(assetId)
    actions.markGalleryReferenceDeleted(assetId)
    actions.noteAssetDeleted(assetId)
    actions.reloadRecent()
    actions.refreshActiveRun()
    setHistoryReadKey(value => value + 1)
    setFavoriteMirror(current => {
      const copy = new Map(current)
      copy.delete(assetId)
      return copy
    })
  }
  const regenerateBlockText = state.submitBlockReason === null
    ? undefined
    : t(submitBlockKeyOf(state.submitBlockReason))
  const readyRefCount = state.refs.items.filter(item => item.phase === 'ready').length
  /** 当前草稿模型的参考图上限（模型级与部署上限取小；bootstrap 未就绪回退部署值）。 */
  const pickerRefCap = bootstrap === null
    ? 0
    : Math.min(
        bootstrap.models.find(option => option.modelId === state.draft?.modelId)?.maxReferences ?? bootstrap.limits.maxReferences,
        bootstrap.limits.maxReferences,
      )
  // 确认层的禁用与提示：回填路径（原批带参考而草稿无就绪参考）不提交、不
  // 受阻断影响，按钮保持可用；提交路径按同一状态源禁用并就近提示。
  const regenBlockReason = regenRun === null || (regenRun.run.referenceCount > 0 && readyRefCount === 0)
    ? null
    : state.submitBlockReason
  // 预览批次入口（画布「再次生成」/ 失败槽「重新生成 1 张」）的禁用文案：
  // 正对当前预览批次——回填可用时不禁用（回填不占用额度），否则同一状态源。
  const previewRegenerateBlockText = previewRun !== null && previewRun.referenceCount > 0 && readyRefCount === 0
    ? undefined
    : regenerateBlockText

  const canvasRead = useCanvasAsset(previewRun, selection, state.deletedAssets)
  const handleCanvasContinue = (asset: StudioCanvasAsset): void => {
      // 只兜住类型窄化，不产生行为。
    if (asset.assetId === null || canvasRead.detail === null) return
    requestApply('continue', {
      assetId: asset.assetId,
      runId: asset.runId,
      index: asset.index,
      prompt: canvasRead.detail.prompt,
      settings: canvasRead.detail.settings,
    })
  }

  /** 画布「再次生成」：打开输入明确的确认层（新意图、新键、新额度）。 */
  const handleCanvasRegenerate = (asset: StudioCanvasAsset): void => {
    if (previewRun === null || previewRun.runId !== asset.runId) return
    openCanvasRegenerate(previewRun, asset.index)
  }

  /** 画布收藏只作用于当前作品。 */
  const handleCanvasFavorite = (asset: StudioCanvasAsset, favorite: boolean): void => {
    if (asset.assetId === null) return
    toggleFavorite(asset.assetId, favorite)
  }

  /** 画布「删除作品」：打开页面级确认层（删除不可撤销）。 */
  const handleCanvasDelete = (asset: StudioCanvasAsset): void => {
    if (asset.assetId === null) return
    setPendingDelete({ assetId: asset.assetId, runId: asset.runId, index: asset.index })
  }

  /**
   * 画布删除确认执行：单飞（在途不再发起）、成功才走删除联动（画布承接切
   * 换归 {@linkcode onAssetDeleted}）、失败关闭层并播报可重试（画布底栏删
   * 除按钮重新打开确认层）。取消零写。
   */
  const confirmCanvasDelete = (): void => {
    if (pendingDelete === null || deleteInFlight) return
    const target = pendingDelete
    setDeleteInFlight(true)
    const epoch = generation.current
    void deleteCreativeAsset(target.assetId).then(
      result => {
        if (epoch !== generation.current) return
        setDeleteInFlight(false)
        setPendingDelete(null)
        onAssetDeleted(result.assetId)
      },
      () => {
        if (epoch !== generation.current) return
        setDeleteInFlight(false)
        setPendingDelete(null)
        noticeSeqRef.current += 1
        setNotice({ id: noticeSeqRef.current, text: t('action.deleteFailed') })
      },
    )
  }

  /**
   * 空记录移除确认执行：Host 裁决并持久化（仅本机；不取消、不重发远端）。
   * 成功后清理中央与左侧——预览定位承接下一批现存槽位或回空态，焦点移入预
   * 览区标题（确认层关闭后原触发按钮已随舞台消失）；草稿与参考草稿不动。
   * 失败播报可重试（舞台入口仍在）。换员工代次失效后迟到结论不落地。
   */
  // 只读核实当前预览的 unknown run（「找回结果」入口）：命中后由 store 直接
  // 使用返回的 run 承接（active 立即接管、已选历史进 watched 快照并跟随落定
  // 自动刷新到 saved / 失败 / 暂停），页面无需再手动重读；不可确认/不可用播
  // 报同一条可再查提示（保持 unknown）。不把不确定当失败，也绝不重发请求。
  const recoverPreviewRun = (runId: CreativeRunId): void => {
    if (lookupPendingRunId !== null) return
    setLookupPendingRunId(runId)
    void actions.lookupRun(runId).then(result => {
      setLookupPendingRunId(null)
      if (result === 'confirmed') return
      noticeSeqRef.current += 1
      setNotice({ id: noticeSeqRef.current, text: t('result.lookupUnconfirmed') })
    })
  }

  const confirmRunRemoval = (): void => {
    if (pendingRunRemoval === null) return
    const runId = pendingRunRemoval
    setPendingRunRemoval(null)
    const epoch = generation.current
    void actions.removeRun(runId).then(removed => {
      if (epoch !== generation.current) return
      if (!removed) {
        noticeSeqRef.current += 1
        setNotice({ id: noticeSeqRef.current, text: t('action.removeFailed') })
        return
      }
      const remaining = recent.filter(row => row.runId !== runId && (row.slots === undefined || liveSlots(row.slots).length > 0))
      const next = remaining[0]
      if (next !== undefined) {
        const index = next.slots === undefined ? 1 : liveSlots(next.slots)[0]?.index ?? 1
        selectImage(next.runId, index)
      } else {
        setBlank(true)
      }
      previewTitleRef.current?.focus()
    })
  }

  // 历史图片重试保存结束后，重新读取近史和正在查看的记录。
  const prevRetryPendingRef = useRef(state.retrySavePending)
  const prevRetryEmployeeRef = useRef(employeeId)
  useEffect(() => {
    const prev = prevRetryPendingRef.current
    prevRetryPendingRef.current = state.retrySavePending
    const employeeChanged = prevRetryEmployeeRef.current !== employeeId
    prevRetryEmployeeRef.current = employeeId
    if (employeeChanged) return
    for (const slotKey of prev.keys()) {
      if (state.retrySavePending.has(slotKey)) continue
      const runId = slotKey.slice(0, slotKey.lastIndexOf(':')) as CreativeRunId
      if (state.submit.kind === 'run' && state.submit.run.runId === runId) continue
      actions.reloadRecent()
      if (historyId === runId) setHistoryReadKey(value => value + 1)
    }
  }, [actions, employeeId, historyId, state.retrySavePending, state.submit])

  // 单图画布渲染体（页面级构造，预览组件按选中态条件挂载）：ready 渲染画
  // 布；读取中与失败就地呈现，失败可重试；idle（选中槽不是已保存，瞬时）
  let canvasElement: ReactNode = null
  if (selection !== null && canvasRead.kind === 'ready' && canvasRead.detail !== null) {
    const canvasDetail = canvasRead.detail
    const slot = previewRun?.slots.find(candidate => candidate.index === canvasDetail.index)
    const canvasAsset: StudioCanvasAsset = {
      runId: canvasDetail.runId,
      index: canvasDetail.index,
      assetId: canvasDetail.assetId,
      width: canvasDetail.width,
      height: canvasDetail.height,
      createdAt: canvasDetail.createdAt,
      model: canvasDetail.settings.model,
      prompt: canvasDetail.prompt,
      save: slot?.save ?? 'saved',
      favorite: favoriteMirror.get(canvasDetail.assetId) ?? canvasDetail.favorite,
    }
    canvasElement = (
      <StudioCanvas
        t={t}
        asset={canvasAsset}
        models={bootstrap?.models}
        favoritePending={favoritePendingIds.has(canvasDetail.assetId)}
        regenerateBlockedReason={previewRegenerateBlockText}
        onReuse={() => { requestApply('reuse', canvasDetail) }}
        reuseLabel={t('detail.actionReuse')}
        onContinue={handleCanvasContinue}
        onRegenerate={handleCanvasRegenerate}
        onToggleFavorite={handleCanvasFavorite}
        onDelete={handleCanvasDelete}
      />
    )
  } else if (selection !== null && canvasRead.kind === 'loading') {
    canvasElement = <p className={css.canvasPending} role='status'>{t('preview.assetLoading')}</p>
  } else if (selection !== null && canvasRead.kind === 'failed') {
    canvasElement = (
      <div className={css.historyFailed}>
        <p className={css.runNotice} role='alert'>{t('preview.assetLoadFailed')}</p>
        <Button variant='outline' size='sm' onClick={canvasRead.retry}>{t('action.retry')}</Button>
      </div>
    )
  }

  /** 新建创作：清空草稿与选中态并恢复默认；关闭弹层并清空预览。 */
  const onNewCreation = (): void => {
    setBlank(true)
    setTab('workbench')
    actions.resetDraft()
    setPreviewTarget('active')
    setPickerOpen(false)
    setPickerSelected(new Set())
    setPendingApply(null)
    setCanvasSlot(null)
    setRegenRun(null)
    setPendingDelete(null)
    setPendingRunRemoval(null)
    setHistoryOpen(false)
  }

  /** 打开图库参考选择（容量已满时入口不可达；防御性再查；按当前模型上限）。 */
  const openPicker = (): void => {
    if (bootstrap === null || state.refs.items.length >= pickerRefCap) return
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
  const rail: RecentRunsProps = {
    t,
    runs: previewRun && !recent.some(row => row.runId === previewRun.runId)
      ? [...recent, { ...previewRun, title: firstLineOf(previewRun.prompt), cover: null }] : recent,
    deleted: state.deletedAssets,
    selected: selection,
    onSelect: selectImage,
  }
  const display = selected ? slotDisplayOf(selected) : null
  const recovering = historyId !== null && loaded === null
  const empty = <div className={css.previewEmpty}>
    <p className={css.previewEmptyTitle}>{t('preview.emptyTitle')}</p>
    <p className={css.previewEmptyDetail}>{t('preview.emptyDetail')}</p>
  </div>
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
            status={(
              <div className={css.headTabs}>
                {/* UX-04：顶部标题与页签同排（画板 C）。kit 头部没有导航槽位，
                  页签由标题行的 status 槽承载——紧随标题同排，窄容器随头部折行。 */}
                <SegmentedTabs items={tabs} value={tab} onChange={setTab} label={t('panel')} />
              </div>
            )}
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
                        <RecentRuns {...rail} />
                        <section className={css.previewPane} aria-label={t('preview.title')}>
                          <div className={css.previewHead}>
                            <h2 ref={previewTitleRef} tabIndex={-1} className={css.paneTitle}>{t('preview.title')}</h2>
                            <button type='button' className={css.historyButton} aria-expanded={historyOpen} onClick={() => { setHistoryOpen(true) }}>
                              {t('history.openPanel')}
                            </button>
                          </div>
                          <div className={css.previewCard}>
                            {recovering ? <p role='status'>{t('preview.loading')}</p>
                              : loaded === 'failed' && historyId !== null ? (
                                  <div className={css.historyFailed}>
                                    <p role='alert'>{t('preview.loadFailed')}</p>
                                    <Button onClick={() => { setHistoryReadKey(value => value + 1) }}>{t('action.retry')}</Button>
                                  </div>
                                ) : previewRun === null
                                  ? submissionPending && submissionSnapshot !== null
                                    ? (
                                        // 延迟受理：中央只呈现本次提交态（冻结快照），无近史回退。
                                        <GenerationStage
                                          t={t}
                                          models={bootstrap?.models}
                                          info={{ phase: 'submitting', ...snapshotStageInfoOf(submissionSnapshot) }}
                                        />
                                      )
                                    : empty
                                  : previewRunStage !== null
                                    ? (
                                        // 受理后生成/保存中与 unknown/rejected 终态：单一状态文
                                        // 本的棋盘格舞台，绑定 run 投影；终态附过滤后的稳定诊断
                                        // 码与（可移除空记录时的）本机移除入口。
                                        <GenerationStage
                                          t={t}
                                          models={bootstrap?.models}
                                          info={{
                                            phase: previewRunStage,
                                            ...runStageInfoOf(previewRun),
                                            diagnosticCode: diagnosticCodeOf(previewRun),
                                            ...(previewRunStage === 'rejected' ? { reasonText: rejectedReasonOf(t, previewRun) } : {}),
                                          }}
                                          actions={
                                            <>
                                              {previewRunStage === 'unknown' && (
                                                <Button
                                                  variant='outline'
                                                  size='sm'
                                                  disabled={lookupPendingRunId !== null}
                                                  onClick={() => { recoverPreviewRun(previewRun.runId) }}
                                                >
                                                  {t('action.recoverRun')}
                                                </Button>
                                              )}
                                              {removablePreviewRun && (
                                                <Button variant='outline' size='sm' onClick={() => { setPendingRunRemoval(previewRun.runId) }}>
                                                  {t('action.removeRun')}
                                                </Button>
                                              )}
                                            </>
                                          }
                                        />
                                      )
                                    : (
                                  <div className={css.activeRun}>
                                    <RunStatus t={t} run={previewRun} onResume={() => { actions.resumeQuery() }} />
                                    {canvasElement ?? (display && selected ? (
                                      <div className={css.previewEmpty} role='status'>
                                        <p>{t(statusKeyOf(display))}</p>
                                        {display.kind === 'saveFailed' && (
                                          <Button disabled={state.retrySavePending.has(`${previewRun.runId}:${String(selected.index)}`)} onClick={() => { actions.retrySave(previewRun.runId, selected.index) }}>
                                            {t('result.actionRetrySave')}
                                          </Button>
                                        )}
                                        {display.kind === 'failed' && (
                                          <>
                                            <Button disabled={previewRegenerateBlockText !== undefined} onClick={() => { openRegenerate(previewRun) }}>{t('result.actionRegenerate')}</Button>
                                            {previewRegenerateBlockText && <span>{previewRegenerateBlockText}</span>}
                                            {removableFailedRun && (
                                              <Button variant='outline' size='sm' onClick={() => { setPendingRunRemoval(previewRun.runId) }}>
                                                {t('action.removeRun')}
                                              </Button>
                                            )}
                                          </>
                                        )}
                                      </div>
                                    ) : empty)}
                                  </div>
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
                          submitBlockReason={state.submitBlockReason}
                          actions={wrappedActions}
                          onGalleryPick={openPicker}
                          focusToken={focusToken}
                        />
                      </div>
                    )
                  : (
                      <GalleryPage
                        t={t}
                        employee={props.employee}
                        invalidations={invalidations}
                        onOpenDetail={(assetId, item) => {
                          setFavoriteMirror(current => new Map(current).set(assetId, item.favorite))
                          selectImage(item.runId, item.index)
                          setTab('workbench')
                        }}
                      />
                    ))}
        {/* 页面级异步结论播报（收藏失败等；礼貌播报、只读一次）。 */}
        <p className={css.announce} role='status' aria-live='polite'>
          {notice === null ? '' : notice.text}
        </p>
      </PluginPageShell>
      {historyOpen && (
        <HistoryPopover {...rail} onClose={() => { setHistoryOpen(false) }} />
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
          body={regenerateBodyOf(t, regenRun, readyRefCount)}
          confirmLabel={t('confirm.regenerateAccept')}
          confirmDisabled={regenBlockReason !== null}
          confirmHint={regenBlockReason === null ? undefined : t(submitBlockKeyOf(regenBlockReason))}
          onConfirm={confirmRegenerate}
          onCancel={() => { setRegenRun(null) }}
        />
      )}
      {pickerOpen && bootstrap !== null && (
        <GalleryPickerDialog
          t={t}
          galleryT={t}
          employee={props.employee}
          maxSelectable={Math.max(0, pickerRefCap - state.refs.items.length)}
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
      {pendingDelete !== null && (
        <PageConfirmDialog
          t={t}
          title={t('confirm.deleteTitle')}
          body={t('confirm.deleteBody')}
          confirmLabel={t('confirm.deleteAccept')}
          onConfirm={confirmCanvasDelete}
          onCancel={() => {
            // 删除在途时取消无效（层保留）：请求已发出且不可撤回，放行取消
            // 会让「取消零写」失真；完成后层由执行路径关闭。
            if (deleteInFlight) return
            setPendingDelete(null)
          }}
        />
      )}
      {pendingRunRemoval !== null && (
        <PageConfirmDialog
          t={t}
          title={t('confirm.removeRunTitle')}
          body={t('confirm.removeRunBody')}
          confirmLabel={t('confirm.removeRunAccept')}
          onConfirm={confirmRunRemoval}
          onCancel={() => { setPendingRunRemoval(null) }}
        />
      )}
    </KitLocaleProvider>
  )
}

/**
 * 重新生成确认的正文（同一确认层，动作语义与输入在正文区分）：原批带参考而
 * 草稿无就绪参考时给回填说明（不隐式切成文生图）；画布「再次生成」按第 N
 * 张说明使用的提示词、参数与参考输入；失败槽入口按批次标题说明。
 * @param t - the page translate helper.
 * @param request - the pending regenerate request (slot or canvas source).
 * @param readyRefs - the count of ready references currently in the draft.
 * @returns the confirm body text.
 */
function regenerateBodyOf(
  t: WorkbenchTranslate,
  request: RegenerateRequest,
  readyRefs: number,
): string {
  const run = request.run
  if (run.referenceCount > 0 && readyRefs === 0) return t('confirm.regenerateRefsBody')
  if (request.kind === 'canvas') {
    if (readyRefs > 0) return t('confirm.regenerateCanvasBody', { index: request.index, count: readyRefs })
    return t('confirm.regenerateCanvasNoRefsBody', { index: request.index })
  }
  const title = firstLineOf(run.prompt)
  return t('confirm.regenerateBody', { title })
}

/**
 * 阻断原因的词典键（确认层提示与画布 / 失败槽入口 title 共用一套文案；键与
 * store 的 {@linkcode CreativeSubmitBlockReason} 派生一一对应，返回类型使
 * 联合扩展时遗漏分支成为编译错）。
 */
function submitBlockKeyOf(reason: CreativeSubmitBlockReason): CreativeLocaleKey {
  switch (reason) {
    case 'inFlight': return 'confirm.blockedInFlight'
    case 'unverified': return 'confirm.blockedUnverified'
    case 'tracking': return 'confirm.blockedTracking'
    case 'refsReading': return 'confirm.blockedRefsReading'
    case 'refsFailed': return 'confirm.blockedRefsFailed'
    case 'refsOverLimit': return 'confirm.blockedRefsOverLimit'
    case 'stalePromptRefs': return 'confirm.blockedStalePromptRefs'
  }
}

/**
 * 受理 run 的中央状态舞台派生（与 {@linkcode RunStatus} 同一状态源口径）：
 * `submitting`/`tracking` 为生成中；远端已成功且保存未落定为保存中；
 * `submissionUnknown`/`rejected` 是终态舞台（棋盘格 + 准确状态与过滤后的稳
 * 定诊断码），与左侧瓦片同一口径。批次内已有可显示的已保存作品（部分完成）
 * 返回 `null` 退回画布视图——画布视图的进度行承担部分完成呈现。paused 相位
 * 不属舞台，返回 `null` 由既有状态行与恢复入口呈现（错误恢复不进舞台）。
 * @param run - the accepted run projection.
 * @param visibleSlots - the live (non-deleted) slots of the previewed run.
 * @returns the stage phase, or `null` when the canvas view applies.
 */
function generationStageOf(
  run: CreativeRun,
  visibleSlots: readonly CreativeRunSlot[],
): 'generating' | 'saving' | 'unknown' | 'rejected' | null {
  const hasSaved = visibleSlots.some(slot => slotDisplayOf(slot).kind === 'saved')
  if (run.phase === 'submitting' || run.phase === 'tracking') return hasSaved ? null : 'generating'
  if (run.phase === 'submissionUnknown') return hasSaved ? null : 'unknown'
  if (run.phase === 'rejected') return hasSaved ? null : 'rejected'
  const saving = run.slots.some(slot => slot.remote === 'succeeded' && (slot.save === 'none' || slot.save === 'fetching'))
  return saving && !hasSaved ? 'saving' : null
}

/** 稳定诊断码的展示过滤：只放行固定形状（字母开头的字母/数字/下划线短码，
 * 如 `workbench_call_failed`、`CREATIVE_PROTOCOL_INVALID`）；任何上游自由文
 * 本或消息不显示。 */
const DIAGNOSTIC_CODE_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/u

/**
 * run 的首个可展示诊断码（槽位稳定错误码按固定形状过滤）；无可展示码为
 * `null`。
 * @param run - the run projection.
 * @returns the filtered diagnostic code, or `null`.
 */
function diagnosticCodeOf(run: CreativeRun): string | null {
  for (const slot of run.slots) {
    if (slot.errorCode !== null && DIAGNOSTIC_CODE_PATTERN.test(slot.errorCode)) return slot.errorCode
  }
  return null
}

/**
 * `rejected` 的未受理原因文案：首个槽的稳定码承载 Host 已知原因（未激活、
 * 未广播、权限丢失等），按码映射词典区分呈现，无码落通用未受理文案。
 * @param t - the page translate helper.
 * @param run - the rejected run projection.
 * @returns the localized reason text.
 */
function rejectedReasonOf(t: WorkbenchTranslate, run: CreativeRun): string {
  const code = run.slots[0]?.errorCode ?? null
  return code === null ? t('preview.rejected') : failureMessageOf({ code, detail: undefined }, t)
}

/** 槽位远端终态中「确定没有成品」的三态（与 Host `removeRunIfDisposable` 同一判据）。 */
const REMOTE_FAILURES: ReadonlySet<CreativeRunSlot['remote']> = new Set<CreativeRunSlot['remote']>(['failed', 'cancelled', 'expired'])

/**
 * 可本机移除的空记录（与 Host `removeRunIfDisposable` 同一判据的客户端预判）：
 * 确定终态且从未登记作品——不可核查的 unknown / rejected（无远端 ID），或上游
 * 已明确失败/取消/过期的 settled 批次（全部槽位失败、无作品）。入口据此渲染，
 * Host 落盘前再复核。
 * @param run - the run projection.
 * @returns whether the run qualifies for local removal.
 */
function isDisposableRunOf(run: CreativeRun): boolean {
  const blank = run.slots.every(slot => slot.assetId === null)
  const failedBlank = run.phase === 'settled' && run.slots.length > 0 && run.slots.every(slot => REMOTE_FAILURES.has(slot.remote))
  return blank && (failedBlank || ((run.phase === 'rejected' || run.phase === 'submissionUnknown') && run.remoteId === null))
}

/** 舞台信息（冻结快照来源；延迟受理相位绑定提交时意图，不读可变草稿）。 */
function snapshotStageInfoOf(snapshot: {
  readonly prompt: string
  readonly modelId: string
  readonly ratio: string | null
  readonly resolution: CreativeRunSettings['resolution']
  readonly count: number
  readonly format: CreativeRunSettings['outputFormat']
}): Omit<GenerationStageInfo, 'phase'> {
  return {
    prompt: snapshot.prompt,
    modelId: snapshot.modelId,
    ratio: snapshot.ratio,
    resolution: snapshot.resolution,
    count: snapshot.count,
    outputFormat: snapshot.format,
  }
}

/** 舞台信息（受理投影来源；字段为请求时值，与草稿无关）。 */
function runStageInfoOf(run: CreativeRun): Omit<GenerationStageInfo, 'phase'> {
  return {
    prompt: run.prompt,
    modelId: run.settings.model,
    ratio: run.settings.ratio,
    resolution: run.settings.resolution,
    count: run.requestedCount,
    outputFormat: run.settings.outputFormat,
  }
}

/** 提示词首行安全截断（确认正文引用；与 Host 近史标题同法）。 */
function firstLineOf(prompt: string): string {
  const line = prompt.split('\n').find(candidate => candidate.trim() !== '') ?? ''
  const codepoints = Array.from(line.trim())
  return codepoints.length <= 40 ? line.trim() : `${codepoints.slice(0, 40).join('')}…`
}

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
    <div className={css.historyVisuallyHidden} role='status'>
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
function HistoryPopover(props: RecentRunsProps & { onClose(): void }): ReactNode {
  const { t, onClose } = props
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
          <RecentRuns {...props} />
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
