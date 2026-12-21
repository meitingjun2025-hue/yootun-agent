/**
 * 创作台结果网格（画板 A/B 逐张结果；§1.3.5）：以 `runId:index` 为唯一槽位
 * 键渲染一次 run 的 1–4 个槽位——按 `index` 升序落位、不补空位、乱序返回不
 * 挪位（React key 即 index，本地作品键从不是 `outputIndex` 或到达顺序）。
 * 职责分界——
 *
 * - 展示列表只含现存槽位：已确认删除（`deleted`）的槽从展示列表移除，其余
 *   状态（生成中、失败、未知、保存失败）一律不折叠；列数声明（`data-count`）
 *   与焦点顺序同用展示列表，原始序号徽标与「第 N 张」保持 `index` 不变，原
 *   请求数由页面进度行承载（整改单 UX-06）。
 * - 进行态只读「生成中」：不显示耗时、倒计时、队列位置或百分比（§1.3.3）。
 * - 远端七态 × 本地保存七态经 {@linkcode slotDisplayOf} 派生为封闭显示联合；
 *   一张的错误不提升为整批失败，保存状态独立于远端终态可辨（§1.5）。
 * - 图片仅在本机可读（`saved` 且有 `assetId`）时经 {@linkcode useCreativeImage}
 *   读取缩略图；读取失败槽内可辨，不阻塞其他槽。
 * - 动作全部经回调交接线方执行，组件不创建任何 Host 意图：「重试保存」与
 *   「重新生成 1 张」是两种回调（后者按新意图、新键、新额度由接线方处理）；
 *   未知槽不提供任何重试或重新生成入口（U04：不自动重发、不诱导当作免费
 *   重试）；打开详情回调携带作品 ID。放大查看与单图操作由页面的内嵌画布
 *   承担（UX-01）：选中回调携带槽位引用，组件不弹预览层。
 * - `anchor` 是页面持有的定位作品（复用 / 继续创作的来源；单图画布的选择
 *   源）：序号与作品 ID 同时匹配且槽位仍现存才标注，作品删除或槽位内容
 *   变化后标注自然消失，绝不把它当作可操作对象。删除锚定作品后的承接
 *   由 {@linkcode anchorAfterDeleteOf} 判定（下一可见已保存作品，其次前一
 *   项，全无则清空），页面递增 `focusToken` 把焦点落到承接定位卡或空态
 *   容器——组件不自行转移定位、不自行抢焦点。已消费的 token 记在页面
 *   （`consumedToken`）：网格因切页签或重读卸载重挂载后，遗留 token 已在
 *   消费记录中，effect 不再重放聚焦动作（评审反例：切页签回来焦点被拉回
 *   承接卡）。
 * - 异步整批结论的礼貌播报由页面预览栏的进度行承担，本组件不重复播报。
 * @module
 */
import { useCallback, useEffect, useRef, type ReactNode } from 'react'
import { IconLoadingOutlineRegular, IconWarningTriangleOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { CreativeAssetId, CreativeRun, CreativeRunSlot } from './schema.ts'
import { setPromptDropPayload } from './drop-source.ts'
import { resultFailureKeyOf, type ResultLocaleKey, type ResultTranslate } from './result-locales.ts'
import { useCreativeImage } from './use-creative-image.ts'
import css from './results.module.css'

/** 一个槽位动作载荷：`runId:index` 加槽位原始状态（接线方按它执行 Host 动作）。 */
export interface ResultSlotRef {
  readonly runId: CreativeRun['runId']
  /** 批内序号（1 起且不可变）。 */
  readonly index: number
  /** 已保存作品的本机 ID；无可读作品为 `null`。 */
  readonly assetId: CreativeAssetId | null
  readonly remote: CreativeRunSlot['remote']
  readonly save: CreativeRunSlot['save']
  readonly errorCode: string | null
}

/** 槽位的可显示状态（remote 与 save 两轴派生的封闭联合）。 */
export type SlotDisplay =
  | { kind: 'generating' }
  | { kind: 'saving' }
  | { kind: 'saved'; assetId: CreativeAssetId }
  | { kind: 'saveFailed'; errorCode: string | null }
  | { kind: 'saveExpired' }
  | { kind: 'deleting' }
  | { kind: 'deleted' }
  | { kind: 'failed'; remote: 'failed' | 'cancelled' | 'expired'; errorCode: string | null }
  | { kind: 'unknown' }

/**
 * Derive one slot's display state from its remote and save axes. Remote
 * progress always outranks the save axis; `saved` without an asset id is a
 * defensive projection shown as a save failure, never as a saved work.
 * @param slot - the run slot projection.
 * @returns the closed display union.
 */
export function slotDisplayOf(slot: CreativeRunSlot): SlotDisplay {
  if (slot.remote === 'pending' || slot.remote === 'queued' || slot.remote === 'running') return { kind: 'generating' }
  if (slot.remote === 'unknown') return { kind: 'unknown' }
  if (slot.remote === 'failed' || slot.remote === 'cancelled' || slot.remote === 'expired') {
    return { kind: 'failed', remote: slot.remote, errorCode: slot.errorCode }
  }
  switch (slot.save) {
    case 'fetching': return { kind: 'saving' }
    case 'saved':
      return slot.assetId === null ? { kind: 'saveFailed', errorCode: null } : { kind: 'saved', assetId: slot.assetId }
    case 'failed': return { kind: 'saveFailed', errorCode: slot.errorCode }
    case 'expired': return { kind: 'saveExpired' }
    case 'deleting': return { kind: 'deleting' }
    case 'deleted': return { kind: 'deleted' }
    // 协议上 succeeded 槽立即进入保存轴；none 是受理前的取值，按保存中处理。
    case 'none': return { kind: 'saving' }
  }
}

/** 由 run 与槽位组装动作载荷（组件内部统一入口）。 */
function slotRefOf(run: CreativeRun, slot: CreativeRunSlot): ResultSlotRef {
  return {
    runId: run.runId,
    index: slot.index,
    assetId: slot.assetId,
    remote: slot.remote,
    save: slot.save,
    errorCode: slot.errorCode,
  }
}

/** 状态行的词典键（failed 按取消/过期与稳定错误码细分，未知码落通用文案）。 */
export function statusKeyOf(display: SlotDisplay): ResultLocaleKey {
  switch (display.kind) {
    case 'generating': return 'result.slotGenerating'
    case 'saving': return 'result.slotSaving'
    case 'saved': return 'result.slotSaved'
    case 'saveFailed': return 'result.slotSaveFailed'
    case 'saveExpired': return 'result.slotSaveExpired'
    case 'deleting': return 'result.slotDeleting'
    case 'deleted': return 'result.slotDeleted'
    case 'unknown': return 'result.slotUnknown'
    case 'failed':
      if (display.remote === 'cancelled') return 'result.slotFailedCancelled'
      if (display.remote === 'expired') return 'result.slotFailedExpiredTask'
      return resultFailureKeyOf(display.errorCode) ?? 'result.slotFailed'
  }
}

/** 页面持有的定位作品（`anchor`；序号与作品 ID 都匹配才标注）。 */
export interface ResultAnchor {
  /** 来源批次的本机 run ID。 */
  readonly runId: CreativeRun['runId']
  /** 批内原序号（1 起且不可变）。 */
  readonly index: number
  /** 锚定作品的本机 ID（槽位 `assetId` 变化后不再标注）。 */
  readonly assetId: CreativeAssetId
}

/**
 * 删除一件作品后的定位承接（整改单 UX-06）：被删作品恰为当前定位时，在本
 * run 的现存槽位中找承接定位——先取原序号之后最近的已保存作品（下一可见
 * 项），再取之前的最近已保存作品（前一项），承接保留原始序号（补位不改
 * `index`）。生成中、失败、未知、保存失败槽保留展示但不承接——它们不是作
 * 品，不承载后续操作对象。找不到任何已保存作品（全部删除或只剩无作品槽）
 * 返回 `null` 清空定位；被删作品不是当前定位（或无定位、批次不符）返回
 * `undefined` 保持原选择。
 * @param run - the run projection as it was before the deletion (deleted slot still present).
 * @param deletedAssetId - the asset whose deletion has completed.
 * @param anchor - the page's current focused asset.
 * @returns the successor anchor, `null` to clear it, or `undefined` to keep it.
 */
export function anchorAfterDeleteOf(
  run: CreativeRun | null,
  deletedAssetId: CreativeAssetId,
  anchor: ResultAnchor | null,
): ResultAnchor | null | undefined {
  if (run === null || anchor === null || run.runId !== anchor.runId || deletedAssetId !== anchor.assetId) {
    return undefined
  }
  const saved: { index: number; assetId: CreativeAssetId }[] = []
  for (const slot of run.slots) {
    const display = slotDisplayOf(slot)
    // 被删槽自身（index 与 assetId 同为定位值）由下面的严格比较排除。
    if (display.kind === 'saved') saved.push({ index: slot.index, assetId: display.assetId })
  }
  const after = saved.filter(candidate => candidate.index > anchor.index).sort((a, b) => a.index - b.index)[0]
  if (after !== undefined) return { runId: run.runId, index: after.index, assetId: after.assetId }
  const before = saved.filter(candidate => candidate.index < anchor.index).sort((a, b) => b.index - a.index)[0]
  if (before !== undefined) return { runId: run.runId, index: before.index, assetId: before.assetId }
  return null
}

export interface ResultGridProps {
  /** 结果单元 translate（键集为 `result-locales.ts` 的事实源）。 */
  t: ResultTranslate
  /** 当前展示的 run 投影（槽位按 index 升序；schema 已验证形状）。 */
  run: CreativeRun
  /** 页面定位的作品；仅其槽位在本 run 现存时标注（缺省无定位）。 */
  anchor?: ResultAnchor | undefined
  /** 网格焦点信号（删除承接定位、详情关闭焦点落空的补焦；由页面递增）：
   * 焦点落到定位卡，无定位卡（全部删除空态）时落到空态容器。缺省或 0 不
   * 聚焦；图库来源与其他批次的删除不递增，单图画布内的删除也不递增（网格
   * 隐藏，焦点由确认层关闭自然回落）。 */
  focusToken?: number | undefined
  /** 页面已消费的最新 token（跨网格重挂载存活）：等于当前 token 时跳过聚焦
   * ——重挂载（切页签、历史重读）后遗留 token 不再重放聚焦动作。 */
  consumedToken?: number | undefined
  /** token 消费回报（聚焦动作实际执行后由页面记录；缺省时 token 只消费一次
   * 的保证退化为组件内 ref，重挂载后会重放——接线方应总是提供）。 */
  onFocusConsumed?(token: number): void
  /** 重试保存（仅 `saveFailed` 槽渲染入口；Host retrySave 由接线方执行）。 */
  onRetrySave(slot: ResultSlotRef): void
  /** 明确失败重新生成一张（仅确定未成功槽渲染入口；新意图新额度，由接线方处理）。 */
  onRegenerate(slot: ResultSlotRef): void
  /** 「重新生成 1 张」的阻断原因（接线方按 store 快照的同一状态源映射；
   * 缺省可发起，确认层内另有同源复核）。非空时按钮禁用并以 title 提示。 */
  regenerateBlockedReason?: string | undefined
  /** 打开已保存作品详情（携带作品 ID 与槽位引用；详情弹层归接线方）。 */
  onOpenAsset(assetId: CreativeAssetId, slot: ResultSlotRef): void
  /** 选中已保存作品（UX-01：进入页面内嵌画布原位查看；携带槽位引用）。 */
  onSelect(slot: ResultSlotRef): void
}

/** 本 run 的现存展示列表：仅移除已确认删除的槽，其余状态一律保留（UX-06）。 */
function visibleSlotsOf(run: CreativeRun): readonly CreativeRunSlot[] {
  return run.slots.filter(slot => slotDisplayOf(slot).kind !== 'deleted')
}

/**
 * Render the per-slot result grid for one run.
 * @param props.t - result translate helper.
 * @param props.run - the run projection to render.
 * @param props.anchor - the page's focused asset, highlighted only while its slot survives.
 * @param props.focusToken - the grid focus signal; focuses the anchored card or the empty state.
 * @param props.consumedToken - the newest token the page has already consumed.
 * @param props.onFocusConsumed - consumption report so the page records the token.
 * @param props.onRetrySave - retry-saving callback for save-failed slots.
 * @param props.onRegenerate - regenerate-one callback for definitively failed slots.
 * @param props.regenerateBlockedReason - why "regenerate" is currently unavailable; the button stays enabled when omitted.
 * @param props.onOpenAsset - asset-detail callback for saved slots.
 * @param props.onSelect - canvas-selection callback for saved slots.
 * @returns the grid region element.
 */
export function ResultGrid(props: ResultGridProps): ReactNode {
  const { t, run, anchor, focusToken, consumedToken, onFocusConsumed, onRetrySave, onRegenerate, regenerateBlockedReason, onOpenAsset, onSelect } = props
  const visible = visibleSlotsOf(run)
  const deletedCount = run.slots.length - visible.length
  const anchorMatches = anchor !== undefined && anchor !== null && run.runId === anchor.runId
    ? (slot: CreativeRunSlot): boolean => slot.index === anchor.index && slot.assetId === anchor.assetId
    : null
  // 网格焦点信号：token 未消费时聚焦定位卡（缺位则空态容器或网格容器兜底），
  // 聚焦后回报页面记录。程序化聚焦不进 Tab 序（卡片 tabIndex=-1）；已消费
  // token 在重挂载后不再重放（消费记录活在页面，跨本组件卸载存活）。
  const anchorCardRef = useRef<HTMLLIElement | null>(null)
  const emptyRef = useRef<HTMLParagraphElement | null>(null)
  const gridRef = useRef<HTMLUListElement | null>(null)
  const setAnchorCardRef = useCallback((element: HTMLLIElement | null): void => {
    anchorCardRef.current = element
  }, [])
  useEffect(() => {
    if (focusToken === undefined || focusToken === 0) return
    if (focusToken === consumedToken) return
    // 焦点落点优先级：定位卡 → 空态容器 → 网格容器（无定位对象时兜底，焦点
    // 不落 body；容器可聚焦不进 Tab 序）。
    ;(anchorCardRef.current ?? emptyRef.current ?? gridRef.current)?.focus()
    onFocusConsumed?.(focusToken)
  }, [consumedToken, focusToken, onFocusConsumed])
  return (
    <div className={css.resultsZone}>
      {visible.length === 0
        ? (
            // 全部槽位已确认删除：空态表达，不渲染网格（原请求数由进度行承载）。
            // 空态容器可承接删除后的焦点（定位清空时无卡可落）。
            <p ref={emptyRef} tabIndex={-1} className={css.gridEmpty} data-testid='result-grid-empty'>{t('result.gridEmpty')}</p>
          )
        : (
            <>
              <ul ref={gridRef} tabIndex={-1} className={css.slotGrid} role='list' aria-label={t('result.gridLabel')} data-count={visible.length}>
                {visible.map(slot => {
                  const anchored = anchorMatches?.(slot) === true
                  return (
                    <SlotCard
                      key={slot.index}
                      t={t}
                      run={run}
                      slot={slot}
                      anchored={anchored}
                      cardRef={anchored ? setAnchorCardRef : undefined}
                      regenerateBlockedReason={regenerateBlockedReason}
                      onSelect={onSelect}
                      onRetrySave={onRetrySave}
                      onRegenerate={onRegenerate}
                      onOpenAsset={onOpenAsset}
                    />
                  )
                })}
              </ul>
              {deletedCount > 0 && (
                <p className={css.gridTrimmed} role='status'>
                  {t('result.gridTrimmed', { deleted: deletedCount, kept: visible.length })}
                </p>
              )}
            </>
          )}
    </div>
  )
}

/** 单槽位卡：序号徽标、状态体（图片或占位）、状态行与可选动作行。 */
function SlotCard(props: {
  t: ResultTranslate
  run: CreativeRun
  slot: CreativeRunSlot
  /** 页面定位落在本槽（序号与作品 ID 同时匹配）；渲染定位标注。 */
  anchored: boolean
  /** 定位承接焦点的挂载回调（仅定位卡由网格注入；承接时程序化获焦）。 */
  cardRef?: ((element: HTMLLIElement | null) => void) | undefined
  /** 「重新生成 1 张」的阻断原因（非空时该入口禁用）；saved 与 saveFailed 槽不适用。 */
  regenerateBlockedReason?: string | undefined
  onSelect(slot: ResultSlotRef): void
  onRetrySave(slot: ResultSlotRef): void
  onRegenerate(slot: ResultSlotRef): void
  onOpenAsset(assetId: CreativeAssetId, slot: ResultSlotRef): void
}): ReactNode {
  const { t, run, slot, anchored, cardRef, regenerateBlockedReason, onSelect, onRetrySave, onRegenerate, onOpenAsset } = props
  const display = slotDisplayOf(slot)
  const ref = slotRefOf(run, slot)
  const body = bodyOf(display, slot, ref, t, onSelect)
  const action = actionOf(display, ref, t, regenerateBlockedReason, onRetrySave, onRegenerate, onOpenAsset)
  return (
    // tabIndex=-1 不进 Tab 序，只作为删除承接焦点的程序化落点。
    <li ref={cardRef} tabIndex={-1} className={css.slotCard} data-slot-kind={display.kind} data-anchored={anchored || undefined}>
      <span className={css.slotBadge} aria-hidden='true'>{slot.index}</span>
      {body}
      <p className={css.slotStatus}>
        <span className={css.slotIndexText}>{t('result.slotLabel', { index: slot.index })}</span>
        <span aria-hidden='true'> · </span>
        <span className={css.slotStatusText}>{t(statusKeyOf(display))}</span>
        {anchored && (
          <>
            <span aria-hidden='true'> · </span>
            <span className={css.slotAnchoredText}>{t('result.slotAnchored')}</span>
          </>
        )}
      </p>
      {action !== null && (
        <div className={css.slotActions}>
          <button
            type='button'
            className={css.slotAction}
            disabled={action.disabled}
            title={action.title}
            onClick={action.onClick}
          >
            {action.label}
          </button>
        </div>
      )}
    </li>
  )
}

/** 槽位状态体：saved 槽是可点选的缩略图按钮（进入画布原位查看），其余是状态占位块。 */
function bodyOf(
  display: SlotDisplay,
  slot: CreativeRunSlot,
  ref: ResultSlotRef,
  t: ResultTranslate,
  onSelect: (slot: ResultSlotRef) => void,
): ReactNode {
  if (display.kind !== 'saved') {
    const busy = display.kind === 'generating' || display.kind === 'saving'
    const alert = display.kind === 'failed' || display.kind === 'unknown' || display.kind === 'saveFailed' || display.kind === 'saveExpired'
    return (
      <span className={css.slotPlaceholder} aria-hidden='true'>
        {busy ? <IconLoadingOutlineRegular size={16} /> : alert ? <IconWarningTriangleOutlineRegular size={16} /> : null}
      </span>
    )
  }
  return (
    <button
      type='button'
      className={css.slotImage}
      aria-label={t('result.openCanvas', { index: slot.index })}
      onClick={() => { onSelect(ref) }}
    >
      <SlotThumb t={t} assetId={display.assetId} />
    </button>
  )
}

/** 缩略图（受控读取、仅本机可读时加载；失败文字可辨；可拖入提示词：内部拖放载荷携带本作品 ID）。 */
function SlotThumb(props: { t: ResultTranslate; assetId: CreativeAssetId }): ReactNode {
  const state = useCreativeImage({ assetId: props.assetId, variant: 'thumb' })
  if (state.kind === 'ready') {
    return (
      <img
        className={css.slotThumb}
        src={state.url}
        alt=''
        decoding='async'
        onDragStart={event => {
          if (event.dataTransfer === null) return
          setPromptDropPayload(event.dataTransfer, [{ kind: 'gallery', assetId: props.assetId }])
        }}
      />
    )
  }
  if (state.kind === 'loading') {
    return <span className={css.slotThumbSpin} aria-hidden='true'><IconLoadingOutlineRegular size={16} /></span>
  }
  if (state.kind === 'failed') return <span className={css.slotThumbFailed}>{props.t('result.imageLoadFailed')}</span>
  return null
}

/** 槽位动作行：saved→详情、saveFailed→重试保存、failed→重新生成一张，其余无动作。 */
function actionOf(
  display: SlotDisplay,
  ref: ResultSlotRef,
  t: ResultTranslate,
  regenerateBlockedReason: string | undefined,
  onRetrySave: (slot: ResultSlotRef) => void,
  onRegenerate: (slot: ResultSlotRef) => void,
  onOpenAsset: (assetId: CreativeAssetId, slot: ResultSlotRef) => void,
): { label: string; onClick: () => void; disabled?: boolean | undefined; title?: string | undefined } | null {
  switch (display.kind) {
    case 'saved':
      return { label: t('result.actionDetail'), onClick: () => { onOpenAsset(display.assetId, ref) } }
    case 'saveFailed':
      return { label: t('result.actionRetrySave'), onClick: () => { onRetrySave(ref) } }
    case 'failed':
      return {
        label: t('result.actionRegenerate'),
        onClick: () => { onRegenerate(ref) },
        disabled: regenerateBlockedReason !== undefined,
        title: regenerateBlockedReason,
      }
    // 未知槽不给任何动作（不自动重发、不诱导当作免费重试）。
    default: return null
  }
}
