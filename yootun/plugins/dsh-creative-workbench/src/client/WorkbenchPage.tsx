/**
 * 创作台页面（画板 A/B/C/D/E/F 的页面编排）：企业页面壳 + 头部（标题、页签
 * 与新建创作同排，UX-04）+ 工作台 / 图库两页签。业务状态活在注册周期 store
 * （{@linkcode CreativeWorkbenchStore} 由插槽接线方传入，面板卸载重挂载不
 * 丢）；本组件只持有随面板生命周期的 UI 态——页签、预览目标（当前批次 /
 * 选中的历史）、总览 / 单图画布两视图、详情与选择弹层、确认层、收藏镜像与
 * 页面级播报。接线职责——
 *
 * - 预览栏：active 目标渲染当前提交 run（状态行 + {@linkcode ResultGrid} 逐
 *   槽）；历史目标渲染选中 run 的只读投影，异步返回不抢走正在查看的历史
 *   （§1.3.4 / U07），并有「回到当前批次」入口。
 * - 单图画布（UX-01）：网格点选已保存作品原位进入 {@linkcode StudioCanvas}
 *   ——有限画布等比居中本机原图、滚轮缩放、底部直接给出该张的参数与全部
 *   操作（继续创作、再次生成、收藏、复制提示词、下载、删除），无需先点
 *   「查看详情」；详情按钮保留为辅助入口。「返回总览」回到网格且保留选择
 *   （定位高亮不变，UX-02）。切预览批次退出画布；删除画布当前作品按承接
 *   自动切换到下一可见作品，全部删除回总览空态。
 * - 近史：{@linkcode RecentRuns} 行选择只改预览目标，不覆盖草稿；选中行与
 *   中央预览同一映射（预览 active 时高亮当前 run 的行，历史时高亮所选行，
 *   UX-04——首次进入、刷新、切历史、复用与返回高亮均与中央一致）。
 * - 表单：{@linkcode CreationForm} 参考条受控接入；「从图库选择」打开
 *   {@linkcode GalleryPickerDialog}，确认后按选中顺序交给 store 入列。
 * - 图库页签：{@linkcode GalleryPage} 实装（浏览模式）；删除经失效源同步列
 *   表，联动近史刷新、草稿引用失败标记、run 删除登记（作品 ID 进 store 净
 *   化集合，任何批次投影落地前不复活）与预览 run 重读（§1.5 / U12；批次清
 *   理后的历史预览呈空态，不误报读取失败）。删除的是当前定位作品时按下一
 *   可见已保存作品、其次前一项承接定位；仅总览网格可见时的结果卡删除递增
 *   网格焦点信号（消费记录活在页面，网格重挂载不重放聚焦；画布来源与图库
 *   来源的删除不递增，不抢焦点）。
 * - 详情：{@linkcode AssetDetail}（gallery / result 两个来源）；复用参数与
 *   继续创作经覆盖确认后回填草稿（数量 1、回到工作台、聚焦提示词、绝不自
 *   动生成，§1.3.6 / U10），来源批次与原序号保留到确认结束——应用后预览定
 *   位来源作品并锚定该张（UX-07）；详情层收藏走页面级镜像写，成功后图库列
 *   表刷新。详情层关闭后焦点落空（被删卡内的恢复目标已随卡移除）时补焦：
 *   active 批次投影已同步更新，本轮即聚焦仍存活的定位对象；历史批次的删除
 *   会触发预览强制重读并卸载网格，补焦挂起等读取落地后一次性聚焦到稳定
 *   DOM（承接定位卡、定位卡或空态容器），重读期间用户已转移焦点则不抢。
 * - 明确失败槽「重新生成 1 张」与画布「再次生成」经同一确认层：新意图、新
 *   键、新额度（U04），正文说明使用的输入（提示词、参数与参考图张数）；原
 *   批参考无法找回时回填草稿要求重新选择，不隐式切成文生图。入口按钮与确
 *   认层按 store 快照的同一状态源（`submitBlockReason`）禁用并就近提示原因
 *   ——进行中的 run、在途、未确认与参考未就绪时不再出现「确认后静默拒绝」；
 *   确认执行瞬间由 store 入口守卫按同一派生复核（渲染与点击之间状态变化不
 *   放行），确认通过才关层并只新建一次，取消零写。
 * - 画布底部删除经页面级确认层：单飞（在途不再发起）、失败关闭层并播报可
 *   重试，成功才走删除联动；切换 / 撤权 / 迟到响应不串对象。
 * - 换员工 / 失联：store 代次轴清空业务状态，本组件同步关闭全部 UI 层。
 * @module
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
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
} from './schema.ts'
import { RATIOS } from './schema.ts'
import { CreationForm } from './CreationForm.tsx'
import { RecentRuns } from './RecentRuns.tsx'
import { ResultGrid, anchorAfterDeleteOf, slotDisplayOf, type ResultAnchor, type ResultSlotRef } from './ResultGrid.tsx'
import { StudioCanvas, type StudioCanvasAsset } from './StudioCanvas.tsx'
import { useCanvasAsset, type CanvasSelection } from './use-canvas-asset.ts'
import { GalleryPage } from './GalleryPage.tsx'
import { AssetDetail } from './AssetDetail.tsx'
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
 * 单图画布的选中槽位（UX-02：批内选图原位进入画布；`null` 是总览网格）。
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
  /** 单图画布的选中槽位（`null` = 总览网格；UX-02 批内选图原位进画布）。
   * 与 `anchor` 同步写入：进入画布即定位该张，返回总览保留定位高亮。 */
  const [canvasSlot, setCanvasSlot] = useState<CanvasSlotSelection>(null)
  /** 预览定位作品（复用 / 继续创作的来源锚点；单图画布的选择源）。
   * 只承载定位标注与承接对象，槽位内容变化后高亮自然消失，绝不据此执行操作。 */
  const [anchor, setAnchor] = useState<ResultAnchor | null>(null)
  /** 网格焦点信号：删除承接定位、详情关闭焦点落空的补焦共用递增；预览网格
   * 把焦点落到定位卡（或空态容器）。图库来源、画布来源与跨批次删除不递增，
   * 不抢焦点。 */
  const [gridFocusToken, setGridFocusToken] = useState(0)
  /** 页面已消费的最新网格焦点 token（跨网格重挂载存活）：网格聚焦执行后记录，
   * 重挂载（切页签、历史重读）看到已消费 token 不再重放聚焦动作。 */
  const [gridFocusConsumed, setGridFocusConsumed] = useState(0)
  /** 历史批次删除后挂起的网格补焦意图（命令式，不影响渲染）：删除会触发历
   * 史预览强制重读并卸载网格，本轮的任何聚焦都随卸载丢失（真实浏览器反例：
   * 承接聚焦先于卸载执行，token 被消费后重挂不再重放）——挂起到读取落地
   * （{@linkcode HistoryPreview} onReadSettled）再递增 token，一次聚焦到稳定
   * DOM。ref 使 onReadSettled 回调引用恒定，不触发读取 effect 重跑。 */
  const pendingGridFocusRef = useRef(false)
  /** 画布底部删除的待确认载荷与在途标志（确认层 + 单飞）。 */
  const [pendingDelete, setPendingDelete] = useState<PendingDelete | null>(null)
  const [deleteInFlight, setDeleteInFlight] = useState(false)
  const [regenRun, setRegenRun] = useState<RegenerateRequest | null>(null)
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
    setCanvasSlot(null)
    setAnchor(null)
    setRegenRun(null)
    setPendingDelete(null)
    setDeleteInFlight(false)
    setHistoryOpen(false)
    setFavoriteMirror(new Map())
    setFavoritePendingIds(new Set())
    setGridFocusToken(0)
    setGridFocusConsumed(0)
    pendingGridFocusRef.current = false
    historyCache.clear()
  }, [employeeId, historyCache])

  // 切预览批次（含复用 / 继续创作定位来源批次）退出单图画布：画布只属于一
  // 个批次，回到该批的总览网格，定位高亮由 anchor 承载（UX-02）。挂起的补
  // 焦意图只属于删除当时的批次，切走即弃。
  useEffect(() => {
    setCanvasSlot(null)
    pendingGridFocusRef.current = false
  }, [previewTarget])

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
   * 通过才关层并只新建一次。失败槽入口回当前批次，画布入口保持当前预览。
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
    if (request.kind === 'slot') setPreviewTarget('active')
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
   * 保存作品，其次前一项，全无清空）。单图画布正显示被删作品时承接切换到
   * 下一可见作品，全无回总览。仅总览网格可见时的结果卡删除（`result`）递增
   * 网格焦点信号——图库来源、画布来源与其他批次的删除不抢焦点（画布内删
   * 除的焦点由确认层关闭自然回落到底栏）；函数式更新使换员工清空后迟到的
   * 删除回调不能复活旧定位。
   */
  const onAssetDeleted = (assetId: CreativeAssetId, source: 'gallery' | 'result' | 'canvas'): void => {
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
    setCanvasSlot(current => {
      if (current === null || previewRun === null || current.runId !== previewRun.runId) return current
      const slot = previewRun.slots.find(candidate => candidate.index === current.index)
      const display = slot !== undefined ? slotDisplayOf(slot) : null
      if (display?.kind !== 'saved' || display.assetId !== assetId) return current
      // 被删作品恰为画布当前张：承接存在切到承接张，全部已删回总览。
      const canvasSuccessor = anchorAfterDeleteOf(previewRun, assetId, { runId: current.runId, index: current.index, assetId: display.assetId })
      if (canvasSuccessor === null) return null
      return canvasSuccessor === undefined ? current : { runId: current.runId, index: canvasSuccessor.index }
    })
    invalidations.emit(assetId)
    actions.markGalleryReferenceDeleted(assetId)
    actions.noteAssetDeleted(assetId)
    actions.reloadRecent()
    actions.refreshActiveRun()
    if (previewTarget !== 'active') setHistoryReadKey(value => value + 1)
    // 网格聚焦只对工作台结果区来源：active 批次投影已同步更新，立即递增
    // （承接定位存在与否都聚焦——非定位删除的焦点也补到仍存活的定位对象，
    // 该路径由详情关闭联动承担）；历史批次的删除触发预览强制重读并卸载网
    // 格，挂起等读取落地后聚焦。
    if (source === 'result') {
      if (previewTarget === 'active') {
        if (successor !== undefined) setGridFocusToken(value => value + 1)
      } else {
        pendingGridFocusRef.current = true
      }
    }
    setFavoriteMirror(current => {
      const next = new Map(current)
      next.delete(assetId)
      return next
    })
  }

  // 当前预览 run（页面级投影）：active 取 store 快照，历史取页面缓存（History
  // Preview 首次渲染即写入）。单图画布的选中解析、操作对象绑定都按它核对。
  const previewRun = previewTarget === 'active'
    ? (state.submit.kind === 'run' ? state.submit.run : null)
    : (historyCache.get(previewTarget) ?? null)

  // 近史选中行（UX-04：高亮与中央一致——首次进入、刷新、切历史、复用与返回
  // 同一映射）：预览 active 时映射到当前 run 的行（该行已在近史中即高亮），
  // 显式历史时就是所选行；无进行中的 run（空预览）不高亮任何行。
  const recentActiveRunId = previewTarget === 'active'
    ? (state.submit.kind === 'run' ? state.submit.run.runId : null)
    : previewTarget

  // 新建生成的阻断文案（同一状态源映射）：入口按钮 title 与确认层提示共用。
  const regenerateBlockText = state.submitBlockReason === null
    ? undefined
    : t(submitBlockKeyOf(state.submitBlockReason))
  const readyRefCount = state.refs.items.filter(item => item.phase === 'ready').length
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

  // 单图画布的按需详情（核对 runId / index / assetId 与代次；缓存面板生命周期）。
  const canvasRead = useCanvasAsset(previewRun, canvasSlot, state.deletedAssets)

  /** 网格点选已保存作品：定位该张并原位进入单图画布（UX-02 选择即定位）。 */
  const handleCanvasSelect = useCallback((slotRef: ResultSlotRef): void => {
    if (slotRef.assetId === null) return
    setAnchor({ runId: slotRef.runId, index: slotRef.index, assetId: slotRef.assetId })
    setCanvasSlot({ runId: slotRef.runId, index: slotRef.index })
  }, [])

  /** 网格焦点信号消费回报：聚焦动作执行后记录 token，重挂载不再重放。 */
  const handleGridFocusConsumed = useCallback((token: number): void => {
    setGridFocusConsumed(current => current === token ? current : token)
  }, [])

  /**
   * 历史预览读取落地（{@linkcode HistoryPreview} onReadSettled）：消费挂起的
   * 补焦意图并递增网格焦点 token——本次渲染网格已挂载且投影是删除后的权威
   * 状态，聚焦一次到位（承接定位卡、定位卡或空态容器）。无意图的读取落地
   * （首次进入、复用定位来源批次）不递增，不抢提示词或用户焦点。重读期间
   * 用户已把焦点移到别处（切页签、点击其他控件）则只弃意图，不抢焦点；意
   * 图在切批次 / 换员工时已各自清除。
   */
  const handleHistoryReadSettled = useCallback((): void => {
    if (!pendingGridFocusRef.current) return
    pendingGridFocusRef.current = false
    if (document.activeElement !== document.body) return
    setGridFocusToken(value => value + 1)
  }, [])

  /** 画布「继续创作」：以本作品为唯一参考回填草稿（覆盖确认链路共用）。 */
  const handleCanvasContinue = (asset: StudioCanvasAsset): void => {
    // 画布只在详情已核对落地时渲染：载荷的作品 ID 与详情恒可用；防御分支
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

  /** 画布收藏：页面级镜像写（与详情层同一管线；失败回滚并播报）。 */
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
    void deleteCreativeAsset(target.assetId).then(
      result => {
        setDeleteInFlight(false)
        setPendingDelete(null)
        onAssetDeleted(result.assetId, 'canvas')
      },
      () => {
        setDeleteInFlight(false)
        setPendingDelete(null)
        noticeSeqRef.current += 1
        setNotice({ id: noticeSeqRef.current, text: t('action.deleteFailed') })
      },
    )
  }

  // 详情层关闭后的焦点补落：恢复目标随被删卡移除时焦点落空（body）——把
  // 焦点补到仍存活的定位对象（网格定位卡或空态容器）。仅工作台结果区来源
  // （`result`）补落：图库来源的详情关闭不抢工作台焦点（工作台面板当时未
  // 渲染，切回时也不聚焦，A 阶段行为）。active 批次投影已随删除同步更新，
  // 网格本轮即稳定，立即递增（删除定位项的承接聚焦已在 onAssetDeleted 递
  // 增，这里让位不重复）；历史批次的网格将因强制重读卸载，挂起等读取落地
  // （handleHistoryReadSettled）再聚焦。恢复目标仍存活（正常关闭，焦点未
  // 落 body）时不动焦点。
  const detailOpenRef = useRef(false)
  const detailSourceRef = useRef<'gallery' | 'result' | null>(null)
  useEffect(() => {
    if (detail !== null) {
      detailOpenRef.current = true
      detailSourceRef.current = detail.source
      return
    }
    if (!detailOpenRef.current) return
    detailOpenRef.current = false
    const source = detailSourceRef.current
    detailSourceRef.current = null
    if (source !== 'result') return
    if (gridFocusToken !== gridFocusConsumed) return
    if (document.activeElement !== document.body) return
    if (previewTarget === 'active') {
      if (state.submit.kind !== 'run') return
      setGridFocusToken(value => value + 1)
      return
    }
    pendingGridFocusRef.current = true
  }, [detail, gridFocusConsumed, gridFocusToken, previewTarget, state.submit])

  // 保存重试完成联动：active run 的重试结果由 store 合并进跟踪投影；历史批
  // 次的投影活在页面缓存——pending 中某槽出列即一次重试终局，当前预览正是
  // 该批次则强制重读权威状态，已切走则失效其缓存（再次进入时重读，不在途
  // 旧快照上停留）。近史一并刷新（保存成功后封面可出现）。失败同样触发：
  // 权威投影仍是保存失败，槽位与重试入口保持（失败可见可恢复）。换员工清
  // 空 pending 属于代次重置，不作重试终局处理。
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
      if (previewTarget === runId) setHistoryReadKey(value => value + 1)
      else historyCache.delete(runId)
    }
  }, [actions, employeeId, historyCache, previewTarget, state.retrySavePending, state.submit])

  // 单图画布渲染体（页面级构造，预览组件按选中态条件挂载）：ready 渲染画
  // 布；读取中与失败就地呈现，失败可重试；idle（选中槽不是已保存，瞬时）
  // 渲染总览网格。
  let canvasElement: ReactNode = null
  if (canvasSlot !== null && canvasRead.kind === 'ready' && canvasRead.detail !== null) {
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
        onContinue={handleCanvasContinue}
        onRegenerate={handleCanvasRegenerate}
        onToggleFavorite={handleCanvasFavorite}
        onDelete={handleCanvasDelete}
      />
    )
  } else if (canvasSlot !== null && canvasRead.kind === 'loading') {
    canvasElement = <p className={css.canvasPending} role='status'>{t('preview.assetLoading')}</p>
  } else if (canvasSlot !== null && canvasRead.kind === 'failed') {
    canvasElement = (
      <div className={css.historyFailed}>
        <p className={css.runNotice} role='alert'>{t('preview.assetLoadFailed')}</p>
        <Button variant='outline' size='sm' onClick={canvasRead.retry}>{t('action.retry')}</Button>
      </div>
    )
  }

  /** 新建创作：清空草稿与选中态并恢复默认；弹层全部关闭，预览回当前批次。 */
  const onNewCreation = (): void => {
    actions.resetDraft()
    setPreviewTarget('active')
    setDetail(null)
    setPickerOpen(false)
    setPickerSelected(new Set())
    setPendingApply(null)
    setCanvasSlot(null)
    setAnchor(null)
    setRegenRun(null)
    setPendingDelete(null)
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
                        <RecentRuns
                          t={t}
                          runs={state.recent}
                          activeRunId={recentActiveRunId}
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
                              {/* 单图画布视图的返回总览（UX-02：退出画布保留选择高亮）。 */}
                              {canvasSlot !== null && (
                                <button
                                  type='button'
                                  className={css.backToOverview}
                                  onClick={() => { setCanvasSlot(null) }}
                                >
                                  {t('action.backToOverview')}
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
                                    focusToken={gridFocusToken}
                                    consumedToken={gridFocusConsumed}
                                    onFocusConsumed={handleGridFocusConsumed}
                                    canvasElement={canvasElement}
                                    regenerateBlockedReason={previewRegenerateBlockText}
                                    onResume={() => { actions.resumeQuery() }}
                                    onRetrySave={slot => { actions.retrySave(slot.runId, slot.index) }}
                                    onRegenerate={openRegenerate}
                                    onOpenAsset={assetId => { setDetail({ assetId, source: 'result' }) }}
                                    onSelect={handleCanvasSelect}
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
                                    focusToken={gridFocusToken}
                                    consumedToken={gridFocusConsumed}
                                    onFocusConsumed={handleGridFocusConsumed}
                                    canvasElement={canvasElement}
                                    regenerateBlockedReason={previewRegenerateBlockText}
                                    onReadSettled={handleHistoryReadSettled}
                                    onRetry={reloadReadKey}
                                    onRetrySave={slot => { actions.retrySave(slot.runId, slot.index) }}
                                    onRegenerate={openRegenerate}
                                    onOpenAsset={assetId => { setDetail({ assetId, source: 'result' }) }}
                                    onSelect={handleCanvasSelect}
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
                          submitBlockReason={state.submitBlockReason}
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
          activeRunId={recentActiveRunId}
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
  }
}

/** 提示词首行安全截断（确认正文引用；与 Host 近史标题同法）。 */
function firstLineOf(prompt: string): string {
  const line = prompt.split('\n').find(candidate => candidate.trim() !== '') ?? ''
  const codepoints = Array.from(line.trim())
  return codepoints.length <= 40 ? line.trim() : `${codepoints.slice(0, 40).join('')}…`
}

/** 当前批次预览：run 态渲染状态行与逐槽网格（或页面构造的单图画布体）；
 * 其余呈空态或未决提示。 */
function ActivePreview(props: {
  t: WorkbenchTranslate
  submit: ReturnType<typeof useCreative>['state']['submit']
  /** 页面定位作品；仅其槽位在本批次现存时标注（复用 / 继续创作来源）。 */
  anchor: ResultAnchor | null
  /** 网格焦点信号（透传网格；定位卡或空态容器获焦）。 */
  focusToken: number
  /** 页面已消费的最新网格焦点 token（透传；重挂载不重放聚焦）。 */
  consumedToken: number
  /** token 消费回报（透传网格；页面记录后重挂载不再重放）。 */
  onFocusConsumed(token: number): void
  /** 页面构造的单图画布体（选中态渲染；`null` 渲染总览网格）。 */
  canvasElement: ReactNode
  /** 「重新生成 1 张」的阻断文案（同一状态源映射；缺省可发起）。 */
  regenerateBlockedReason?: string | undefined
  onResume(): void
  onRetrySave(slot: ResultSlotRef): void
  onRegenerate(run: CreativeRun): void
  onOpenAsset(assetId: CreativeAssetId): void
  /** 选中已保存作品进入单图画布（透传网格）。 */
  onSelect(slot: ResultSlotRef): void
}): ReactNode {
  const { t, submit, anchor, focusToken, consumedToken, onFocusConsumed, canvasElement, regenerateBlockedReason, onResume, onRetrySave, onRegenerate, onOpenAsset, onSelect } = props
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
      {canvasElement ?? (
        <ResultGrid
          t={t}
          run={run}
          anchor={anchor ?? undefined}
          focusToken={focusToken}
          consumedToken={consumedToken}
          onFocusConsumed={onFocusConsumed}
          onRetrySave={onRetrySave}
          onRegenerate={() => { onRegenerate(run) }}
          regenerateBlockedReason={regenerateBlockedReason}
          onOpenAsset={assetId => { onOpenAsset(assetId) }}
          onSelect={onSelect}
        />
      )}
    </div>
  )
}

/**
 * 历史批次预览：只读投影（缓存 + 强制重读代次）；异步返回不抢走历史，投影
 * 落地前按本面板删除登记净化（迟到的删除前快照不复活已删卡，U12）。读取
 * 失败区分两种终局——批次被整体清理（全部作品删除后 Host 移除 run 记录，
 * `CREATIVE_STORE_RUN_NOT_FOUND`）呈「已全部删除」空态，不渲染注定失败的
 * 重试入口；其余失败保留重试。成功落地与批次清空落地（空态 DOM 稳定）时
 * 回报 onReadSettled：页面挂起的删除补焦等这次回报才递增 token——网格在
 * 时聚焦承接定位卡，批次清空后网格不挂载，空态容器按同一 token 机制承接
 * 焦点（删除末张后焦点不落 body；无挂起补焦的常规查看不递增 token，容器
 * 只作为可聚焦落点，不抢用户主动焦点）。保存失败槽的重试入口在本批投影
 * 内核对（仅 `saveFailed` 槽、绑定本批 runId 与原序号）后交给页面，过期与
 * 待保存槽不开放。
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
  /** 网格焦点信号（透传网格与空态容器；定位卡、空态容器或批次清空空态获焦）。 */
  focusToken: number
  /** 页面已消费的最新网格焦点 token（透传；重挂载不重放聚焦）。 */
  consumedToken: number
  /** token 消费回报（透传网格与空态容器；页面记录后重挂载不再重放）。 */
  onFocusConsumed(token: number): void
  /** 页面构造的单图画布体（选中态渲染；`null` 渲染总览网格）。 */
  canvasElement: ReactNode
  /** 「重新生成 1 张」的阻断文案（同一状态源映射；缺省可发起）。 */
  regenerateBlockedReason?: string | undefined
  /** 投影落地（成功或批次清空）回调：页面在此消费挂起的补焦。 */
  onReadSettled?: (() => void) | undefined
  onRetry(): void
  onRetrySave(slot: ResultSlotRef): void
  onRegenerate(run: CreativeRun): void
  onOpenAsset(assetId: CreativeAssetId): void
  /** 选中已保存作品进入单图画布（透传网格）。 */
  onSelect(slot: ResultSlotRef): void
}): ReactNode {
  const { t, runId, cache, readKey, deletedAssets, anchor, focusToken, consumedToken, onFocusConsumed, canvasElement, regenerateBlockedReason, onReadSettled, onRetry, onRetrySave, onRegenerate, onOpenAsset, onSelect } = props
  const cached = readKey === 0 ? cache.get(runId) : undefined
  const [run, setRun] = useState<CreativeRun | null>(cached ?? null)
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed' | 'cleared'>(cached !== undefined ? 'ready' : 'loading')
  const clearedRef = useRef<HTMLDivElement | null>(null)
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
        // 与落地同批渲染：页面此刻递增的补焦 token 由本次挂载的网格消费，
        // 聚焦一次到位，不落在重读前后的中间 DOM 上。
        onReadSettled?.()
      },
      error => {
        if (cancelled) return
        // 记录不存在（批次全部删除后被 Host 清理）不是读取失败：呈现空态。
        // 空态落地与成功落地同法回报 onReadSettled——删除末张后的补焦意图
        // 在这里消费，token 由本组件的空态容器聚焦（网格不在）。
        const cleared = failureOf(error).code === 'CREATIVE_STORE_RUN_NOT_FOUND'
        setStatus(cleared ? 'cleared' : 'failed')
        if (cleared) onReadSettled?.()
      },
    )
    return () => { cancelled = true }
  }, [cache, deletedAssets, onReadSettled, readKey, runId])
  // 批次清空空态的补焦承接（与 ResultGrid 的 token 机制同法）：页面递增的
  // 未消费 token 由空态容器聚焦一次；已消费 token 在重挂载后不重放（消费
  // 记录活在页面）。无挂起补焦的常规查看（直接打开已清空批次）不递增
  // token，容器只作为可聚焦落点（tabIndex=-1 不进 Tab 序），不抢焦点。
  useEffect(() => {
    if (status !== 'cleared') return
    if (focusToken === 0 || focusToken === consumedToken) return
    clearedRef.current?.focus()
    onFocusConsumed?.(focusToken)
  }, [consumedToken, focusToken, onFocusConsumed, status])
  if (status === 'loading') return <p className={css.runNotice} role='status'>{t('preview.loading')}</p>
  if (status === 'cleared') {
    return (
      <div ref={clearedRef} tabIndex={-1} className={css.historyFailed}>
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
  // 重试保存入口只对本批现存的保存失败槽开放（槽位绑定本批 runId 与原序号
  // ——过期、待保存与其他批次的槽不重试），再交给页面的 store 动作。
  const handleRetrySave = (slot: ResultSlotRef): void => {
    if (run.runId !== slot.runId) return
    const slotState = run.slots.find(candidate => candidate.index === slot.index)
    if (slotState === undefined || slotState.remote !== 'succeeded' || slotState.save !== 'failed') return
    onRetrySave(slot)
  }
  return (
    <div className={css.activeRun}>
      <RunStatus t={t} run={run} onResume={() => undefined} />
      {canvasElement ?? (
        <ResultGrid
          t={t}
          run={run}
          anchor={anchor ?? undefined}
          focusToken={focusToken}
          consumedToken={consumedToken}
          onFocusConsumed={onFocusConsumed}
          onRetrySave={handleRetrySave}
          onRegenerate={() => { onRegenerate(run) }}
          regenerateBlockedReason={regenerateBlockedReason}
          onOpenAsset={assetId => { onOpenAsset(assetId) }}
          onSelect={onSelect}
        />
      )}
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
