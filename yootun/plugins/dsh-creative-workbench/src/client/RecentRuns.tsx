/** 最近生成按作品排列，未完成的图片保留各自的状态入口。 */
import type { ReactNode } from 'react'
import type { CreativeAssetId, CreativeRunId, CreativeRunSummary } from './schema.ts'
import type { WorkbenchTranslate } from './WorkbenchPage.tsx'
import type { CanvasSelection } from './use-canvas-asset.ts'
import { GalleryThumb } from './GalleryGrid.tsx'
import { slotDisplayOf, statusKeyOf } from './ResultGrid.tsx'
import css from './workbench.module.css'

/** 侧栏和紧凑浮层共用选择状态。 */
export interface RecentRunsProps {
  t: WorkbenchTranslate
  runs: readonly CreativeRunSummary[]
  selected: CanvasSelection | null
  deleted: ReadonlySet<CreativeAssetId>
  onSelect(runId: CreativeRunId, index: number): void
}

/**
 * 只有进入视口的缩略图才读取文件。
 * @param props - 近史摘要、当前选择和删除记录。
 * @returns 按生成时间排列的图片列表。
 */
export function RecentRuns(props: RecentRunsProps): ReactNode {
  const { t, runs, selected, deleted, onSelect } = props
  const images = runs.flatMap(run => (run.slots ?? [null]).flatMap(slot => {
    const display = slot ? slotDisplayOf(slot) : null
    const assetId = display === null ? run.cover?.assetId : display.kind === 'saved' ? display.assetId : null
    if (display?.kind === 'deleted' || (assetId && deleted.has(assetId))) return []
    const index = slot?.index ?? 1
    const active = selected?.runId === run.runId && selected.index === index
    // run 级终态优先于槽位投影：unknown / rejected 批次的未落定槽不再是
    // 「生成中」，与中央舞台同一口径，左右不互相矛盾（无作品批次无从辨认）。
    // 瓦片面积小，终态以短语呈现；完整状态进 aria-label 与 title。
    const status = run.phase === 'submissionUnknown'
      ? t('result.slotUnknown')
      : run.phase === 'rejected' ? t('result.slotRejected')
        : display ? t(statusKeyOf(display)) : run.title
    const tileStatus = run.phase === 'submissionUnknown'
      ? t('result.tileUnknown')
      : run.phase === 'rejected' ? t('result.tileRejected') : status
    const label = `${run.title} · ${t('result.slotLabel', { index })} · ${status}`
    return [
      <li key={`${run.runId}:${String(index)}`}>
        <button type='button' className={css.historyItem} aria-label={label} title={label}
          data-active={active || undefined} aria-current={active || undefined}
          onClick={() => { onSelect(run.runId, index) }}>
          {assetId ? <GalleryThumb t={t} assetId={assetId} dragAssetId={assetId} /> : <span aria-hidden='true'>{tileStatus}</span>}
        </button>
      </li>,
    ]
  }))
  return (
    <div className={css.historyPane}>
      <h2 className={css.paneTitle}>{t('history.title')} <span>{images.length}</span></h2>
      {images.length === 0 ? <p className={css.historyEmpty}>{t('history.empty')}</p> : <ul className={css.historyItems}>{images}</ul>}
    </div>
  )
}
