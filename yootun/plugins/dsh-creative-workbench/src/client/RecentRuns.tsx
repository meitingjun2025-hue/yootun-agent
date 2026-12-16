/**
 * 创作台近史栏（画板 A/F 左栏；§1.3.4）：按受理时间倒序分天，一批一行；标题
 * 取 Host 安全截断的摘要标题，附时间与张数；封面取首个已保存槽位，经受控
 * 二进制读取（`useCreativeImage` 的 `thumb` 变体；对象 URL 生命周期归 hook），
 * 无封面行不渲染图槽（进行态/失败本就没有封面）。行是选择入口——选历史只改
 * 预览，不覆盖当前草稿（§1.3.4 / U07）；当前预览的行以选中语义（`data-active`
 * + aria-current）表达。行内时间与状态是信息展示，不是按钮。
 * @module
 */
import { type ReactNode } from 'react'
import { IconLoadingOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { CreativeCover, CreativeRunId, CreativeRunSummary } from './schema.ts'
import type { Translate } from './locales.ts'
import { useCreativeImage } from './use-creative-image.ts'
import css from './workbench.module.css'

export interface RecentRunsProps {
  t: Translate
  runs: readonly CreativeRunSummary[]
  /** 当前预览的 run（选中语义）；`null` 为跟随当前批次。 */
  activeRunId: CreativeRunId | null
  /** 选择一条历史（只改预览；调用方负责读取 run 投影）。 */
  onSelect(runId: CreativeRunId): void
}

/**
 * Render the recent-runs pane: day-grouped selectable rows or the F empty state.
 * @param props.t - page translate helper.
 * @param props.runs - the local recent summaries, newest first.
 * @param props.activeRunId - the run currently shown in the preview pane.
 * @param props.onSelect - row selection callback (preview only, never overwrites the draft).
 * @returns the pane element.
 */
export function RecentRuns(props: RecentRunsProps): ReactNode {
  const { t, runs, activeRunId, onSelect } = props
  if (runs.length === 0) {
    return (
      <div className={css.historyPane}>
        <h2 className={css.paneTitle}>{t('history.title')}</h2>
        <p className={css.historyEmpty}>{t('history.empty')}</p>
      </div>
    )
  }
  const now = new Date()
  const groups = groupByDay(runs, now, t)
  return (
    <div className={css.historyPane}>
      <h2 className={css.paneTitle}>{t('history.title')}</h2>
      <div className={css.historyList}>
        {groups.map(group => (
          <div key={group.key} className={css.historyDay}>
            <p className={css.historyDayLabel}>{group.label}</p>
            <ul className={css.historyItems}>
              {group.runs.map(run => (
                <li key={run.runId} className={css.historyDayItem}>
                  <button
                    type='button'
                    className={css.historyItem}
                    data-active={run.runId === activeRunId || undefined}
                    aria-current={run.runId === activeRunId ? 'true' : undefined}
                    onClick={() => { onSelect(run.runId) }}
                  >
                    <RunCover t={t} cover={run.cover} />
                    <span className={css.historyBody}>
                      <span className={css.historyTitle} title={run.title}>{run.title}</span>
                      <span className={css.historyMeta}>
                        {formatTime(run.createdAt)}
                        <span aria-hidden='true'> · </span>
                        {t('history.countUnit', { count: run.requestedCount })}
                      </span>
                    </span>
                    <span className={css.historyVisuallyHidden}>
                      {t('history.open', { title: run.title, time: formatTime(run.createdAt), count: run.requestedCount })}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </div>
  )
}

/** 行内封面：有封面的行受控读取缩略图（失败文字可辨），无封面行无图槽。 */
function RunCover(props: { t: Translate; cover: CreativeCover | null }): ReactNode {
  const { t, cover } = props
  const state = useCreativeImage({ assetId: cover?.assetId ?? null, variant: 'thumb' })
  if (cover === null) return <span className={css.historyNoCover} aria-hidden='true' />
  if (state.kind === 'ready') return <img className={css.historyCover} src={state.url} alt='' decoding='async' />
  if (state.kind === 'loading') {
    return (
      <span className={css.historyCover} aria-hidden='true'>
        <span className={css.historyCoverSpin}><IconLoadingOutlineRegular size={12} /></span>
      </span>
    )
  }
  return <span className={css.historyCover} data-failed='true' title={t('history.coverFailed')} aria-hidden='true' />
}

interface DayGroup {
  /** 组键（本地日期 ISO 段，作 React key）。 */
  readonly key: string
  readonly label: string
  /** 组内行（构建期可变；渲染按序直出）。 */
  readonly runs: CreativeRunSummary[]
}

/** 本地日历日差（date − now，按日界取整；今天为 0，昨天为 1）。 */
function calendarDayGap(date: Date, now: Date): number {
  const startOfDate = new Date(date.getFullYear(), date.getMonth(), date.getDate())
  const startOfNow = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  return Math.round((startOfNow.getTime() - startOfDate.getTime()) / 86_400_000)
}

/** 按本地日历日分组；`runs` 已按受理时间倒序，组顺序即出现顺序。 */
function groupByDay(runs: readonly CreativeRunSummary[], now: Date, t: Translate): readonly DayGroup[] {
  const groups: DayGroup[] = []
  const indexByKey = new Map<string, number>()
  for (const run of runs) {
    const date = new Date(run.createdAt)
    const key = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
    const existing = indexByKey.get(key)
    if (existing !== undefined) {
      const group = groups[existing]
      if (group !== undefined) group.runs.push(run)
      continue
    }
    indexByKey.set(key, groups.length)
    groups.push({ key, label: dayLabelOf(date, now, t), runs: [run] })
  }
  return groups
}

/** 组标签：今天 / 昨天 / 其余按本地日期（词条模板承载语言差异）。 */
function dayLabelOf(date: Date, now: Date, t: Translate): string {
  const gap = calendarDayGap(date, now)
  if (gap === 0) return t('history.today')
  if (gap === 1) return t('history.yesterday')
  return t('history.date', { month: date.getMonth() + 1, day: date.getDate() })
}

/** 行内时间 HH:mm（24 小时制，语言无关）。 */
function formatTime(iso: string): string {
  const date = new Date(iso)
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}
