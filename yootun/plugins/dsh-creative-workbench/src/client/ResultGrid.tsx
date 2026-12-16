/**
 * 创作台结果网格（画板 A/B 逐张结果；§1.3.5）：以 `runId:index` 为唯一槽位
 * 键渲染一次 run 的 1–4 个槽位——按 `index` 升序落位、不补空位、乱序返回不
 * 挪位（React key 即 index，本地作品键从不是 `outputIndex` 或到达顺序）。
 * 职责分界——
 *
 * - 进行态只读「生成中」：不显示耗时、倒计时、队列位置或百分比（§1.3.3）。
 * - 远端七态 × 本地保存七态经 {@linkcode slotDisplayOf} 派生为封闭显示联合；
 *   一张的错误不提升为整批失败，保存状态独立于远端终态可辨（§1.5）。
 * - 图片仅在本机可读（`saved` 且有 `assetId`）时经 {@linkcode useCreativeImage}
 *   读取缩略图；读取失败槽内可辨，不阻塞其他槽。
 * - 动作全部经回调交接线方执行，组件不创建任何 Host 意图：「重试保存」与
 *   「重新生成 1 张」是两种回调（后者按新意图、新键、新额度由接线方处理）；
 *   未知槽不提供任何重试或重新生成入口（U04：不自动重发、不诱导当作免费
 *   重试）；打开详情回调携带作品 ID。放大查看由本组件内的预览层承担。
 * - 异步整批结论的礼貌播报由页面预览栏的进度行承担，本组件不重复播报。
 * @module
 */
import { useState, type ReactNode } from 'react'
import { IconLoadingOutlineRegular, IconWarningTriangleOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/src/client/icons/index.tsx'
import type { CreativeAssetId, CreativeRun, CreativeRunSlot } from './schema.ts'
import { resultFailureKeyOf, type ResultLocaleKey, type ResultTranslate } from './result-locales.ts'
import { ImagePreview } from './ImagePreview.tsx'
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
function statusKeyOf(display: SlotDisplay): ResultLocaleKey {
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

export interface ResultGridProps {
  /** 结果单元 translate（键集为 `result-locales.ts` 的事实源）。 */
  t: ResultTranslate
  /** 当前展示的 run 投影（槽位按 index 升序；schema 已验证形状）。 */
  run: CreativeRun
  /** 重试保存（仅 `saveFailed` 槽渲染入口；Host retrySave 由接线方执行）。 */
  onRetrySave(slot: ResultSlotRef): void
  /** 明确失败重新生成一张（仅确定未成功槽渲染入口；新意图新额度，由接线方处理）。 */
  onRegenerate(slot: ResultSlotRef): void
  /** 打开已保存作品详情（携带作品 ID 与槽位引用；详情弹层归接线方）。 */
  onOpenAsset(assetId: CreativeAssetId, slot: ResultSlotRef): void
}

/**
 * Render the per-slot result grid for one run, plus its preview layer.
 * @param props.t - result translate helper.
 * @param props.run - the run projection to render.
 * @param props.onRetrySave - retry-saving callback for save-failed slots.
 * @param props.onRegenerate - regenerate-one callback for definitively failed slots.
 * @param props.onOpenAsset - asset-detail callback for saved slots.
 * @returns the grid region element.
 */
export function ResultGrid(props: ResultGridProps): ReactNode {
  const { t, run, onRetrySave, onRegenerate, onOpenAsset } = props
  // 预览层是结果区的从属交互（打开数据全在本组件内），状态不外泄。
  const [previewSlot, setPreviewSlot] = useState<ResultSlotRef | null>(null)
  return (
    <div className={css.resultsZone}>
      <ul className={css.slotGrid} role='list' aria-label={t('result.gridLabel')} data-count={run.slots.length}>
        {run.slots.map(slot => (
          <SlotCard
            key={slot.index}
            t={t}
            run={run}
            slot={slot}
            onPreview={setPreviewSlot}
            onRetrySave={onRetrySave}
            onRegenerate={onRegenerate}
            onOpenAsset={onOpenAsset}
          />
        ))}
      </ul>
      {previewSlot !== null && (
        <ImagePreview
          t={t}
          slot={previewSlot}
          prompt={run.prompt}
          onClose={() => { setPreviewSlot(null) }}
          onOpenDetail={assetId => {
            setPreviewSlot(null)
            onOpenAsset(assetId, previewSlot)
          }}
        />
      )}
    </div>
  )
}

/** 单槽位卡：序号徽标、状态体（图片或占位）、状态行与可选动作行。 */
function SlotCard(props: {
  t: ResultTranslate
  run: CreativeRun
  slot: CreativeRunSlot
  onPreview(slot: ResultSlotRef): void
  onRetrySave(slot: ResultSlotRef): void
  onRegenerate(slot: ResultSlotRef): void
  onOpenAsset(assetId: CreativeAssetId, slot: ResultSlotRef): void
}): ReactNode {
  const { t, run, slot, onPreview, onRetrySave, onRegenerate, onOpenAsset } = props
  const display = slotDisplayOf(slot)
  const ref = slotRefOf(run, slot)
  const body = bodyOf(display, slot, ref, t, onPreview)
  const action = actionOf(display, ref, t, onRetrySave, onRegenerate, onOpenAsset)
  return (
    <li className={css.slotCard} data-slot-kind={display.kind}>
      <span className={css.slotBadge} aria-hidden='true'>{slot.index}</span>
      {body}
      <p className={css.slotStatus}>
        <span className={css.slotIndexText}>{t('result.slotLabel', { index: slot.index })}</span>
        <span aria-hidden='true'> · </span>
        <span className={css.slotStatusText}>{t(statusKeyOf(display))}</span>
      </p>
      {action !== null && (
        <div className={css.slotActions}>
          <button type='button' className={css.slotAction} onClick={action.onClick}>{action.label}</button>
        </div>
      )}
    </li>
  )
}

/** 槽位状态体：saved 槽是可打开的缩略图按钮，其余是状态占位块。 */
function bodyOf(
  display: SlotDisplay,
  slot: CreativeRunSlot,
  ref: ResultSlotRef,
  t: ResultTranslate,
  onPreview: (slot: ResultSlotRef) => void,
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
      aria-label={t('result.openPreview', { index: slot.index })}
      onClick={() => { onPreview(ref) }}
    >
      <SlotThumb t={t} assetId={display.assetId} />
    </button>
  )
}

/** 缩略图（受控读取、仅本机可读时加载；失败文字可辨）。 */
function SlotThumb(props: { t: ResultTranslate; assetId: CreativeAssetId }): ReactNode {
  const state = useCreativeImage({ assetId: props.assetId, variant: 'thumb' })
  if (state.kind === 'ready') return <img className={css.slotThumb} src={state.url} alt='' decoding='async' />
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
  onRetrySave: (slot: ResultSlotRef) => void,
  onRegenerate: (slot: ResultSlotRef) => void,
  onOpenAsset: (assetId: CreativeAssetId, slot: ResultSlotRef) => void,
): { label: string; onClick: () => void } | null {
  switch (display.kind) {
    case 'saved':
      return { label: t('result.actionDetail'), onClick: () => { onOpenAsset(display.assetId, ref) } }
    case 'saveFailed':
      return { label: t('result.actionRetrySave'), onClick: () => { onRetrySave(ref) } }
    case 'failed':
      return { label: t('result.actionRegenerate'), onClick: () => { onRegenerate(ref) } }
    // 未知槽不给任何动作（不自动重发、不诱导当作免费重试）。
    default: return null
  }
}
