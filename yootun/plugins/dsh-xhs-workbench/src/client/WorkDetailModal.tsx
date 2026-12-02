/**
 * 作品详情 Modal（1201 单 B 重做；对齐抖音 / 视频号弹层区块顺序）：头部
 * （封面 + 类型徽标 + 发布时间 / 最近采集 / 详情采集时间 / 原文链接）→ 核心
 * 数据 8 卡（计数类，work.detail 的 kpi 块）→ 观看趋势（单系列近 7 天观看日
 * 增量，work.viewTrend）→ 观看来源（占比圆环 + 图例百分比，右侧并列 3 项
 * 比率 / 时长指标；不展示分来源明细）→ 观众画像（与账号总览下钻共用的
 * PortraitCards）。行数据乐
 * 观展示头部；work.detail 与 work.viewTrend 并行到达，四个分区各自独立加载
 * / 失败 + 重试 / 空态（DataState）。Escape / 焦点陷阱由官方 Modal 承担。
 * @module
 */
import { useMemo, type ReactNode } from 'react'
import { Modal, Tag } from '@deepseek-ai/dsh-client-ui-primitives/client'
import {
  DataState, LineTrendChart, workTrendRows, ytChartStyle,
  type DataStateKind, type LineRow,
} from '@yootun/dsh-client-ui-kit'
import {
  formatCount, formatDateTime, formatPercent, formatSeconds, type Translate,
} from './format.ts'
import css from './workbench.module.css'
import { PortraitCards } from './PortraitCards.tsx'
import { ShareDonut } from './share-charts.tsx'

/** 观看来源类型 → 小红书配色（取自账号级 audience/source/account 接口的 color；单篇接口不带颜色时兜底）。 */
const VIEW_SOURCE_COLORS: Readonly<Record<number, string>> = { 1: '#FF2442', 2: '#FF5068', 5: '#FF9EA9', 99: '#FF7C8E' }
import {
  type XhsWorkDetailFresh, type XhsWorkDetailKpi,
  type XhsWorkRow, type XhsWorkViewTrendPoint,
} from './schema.ts'
import { NoteTypeBadge, WorkCover } from './WorkCover.tsx'

/** 核心数据 8 卡（计数类）：labelKey + kpi 字段 + 展示格式。 */
const CORE_CARDS: readonly { labelKey: Parameters<Translate>[0]; field: keyof XhsWorkDetailKpi; format: 'count' | 'percent' | 'seconds' }[] = [
  { labelKey: 'col.imp', field: 'impCount', format: 'count' },
  { labelKey: 'col.view', field: 'viewCount', format: 'count' },
  { labelKey: 'col.like', field: 'likeCount', format: 'count' },
  { labelKey: 'col.comment', field: 'commentCount', format: 'count' },
  { labelKey: 'col.collect', field: 'collectCount', format: 'count' },
  { labelKey: 'col.share', field: 'shareCount', format: 'count' },
  { labelKey: 'col.fansGain', field: 'riseFansCount', format: 'count' },
  { labelKey: 'detail.kpi.interaction', field: 'interactionCount', format: 'count' },
]

/** 观看来源右侧 3 项（比率 / 时长类，与来源同属观看行为）：labelKey + kpi 字段 + 展示格式。 */
const SOURCE_SIDE_CARDS: readonly { labelKey: Parameters<Translate>[0]; field: keyof XhsWorkDetailKpi; format: 'count' | 'percent' | 'seconds' }[] = [
  { labelKey: 'kpi.avgViewTime', field: 'viewTimeAvgS', format: 'seconds' },
  { labelKey: 'col.coverClick', field: 'coverClickRatePct', format: 'percent' },
  { labelKey: 'kpi.videoFullView', field: 'fullViewRatePct', format: 'percent' },
]

export interface WorkDetailModalProps {
  t: Translate
  localeTag: string
  /** 打开目标（行数据乐观展示基准）。 */
  target: { accountId: string; row: XhsWorkRow } | null
  /** work.detail 投影（kpi / fans / audience 缺块 null；fans 本弹层不展示）。 */
  detail: XhsWorkDetailFresh | null
  /** work.detail 请求状态（核心数据 / 来源 / 画像三个分区共用）。 */
  detailState: 'loading' | 'ready' | 'error'
  /** work.viewTrend 的日点（观看趋势分区数据）。 */
  viewTrend: XhsWorkViewTrendPoint[]
  viewTrendState: 'loading' | 'ready' | 'error'
  onRetryDetail: () => void
  onRetryViewTrend: () => void
  onClose: () => void
}

/** 作品详情 Modal 组件。 */
export function WorkDetailModal(props: WorkDetailModalProps): ReactNode {
  const t = props.t
  const trendRows: LineRow[] = useMemo(
    () => workTrendRows(props.viewTrend.flatMap(point => point.day === null ? [] : [{ day: point.day, value: point.viewCount }])),
    [props.viewTrend],
  )
  const target = props.target
  if (target === null) return null
  const work = target.row
  const detail = props.detailState === 'ready' ? props.detail : null
  const kpi = detail?.kpi ?? null
  const audience = detail?.audience ?? null
  // 占比圆环只消费 valuePct 已下发的行；全缺行时分区落空态。
  const sourceSlices = (audience?.viewSource ?? []).flatMap(row => row.valuePct === null ? [] : [{
    key: String(row.sourceType ?? row.title ?? ''),
    label: row.title ?? '—',
    share: row.valuePct ?? 0,
    // 单篇来源接口不带颜色：按来源类型套用账号级接口同一套小红书配色（首页推荐 / 搜索 / 关注页面 / 其他来源）。
    color: row.color ?? (row.sourceType === null ? undefined : VIEW_SOURCE_COLORS[row.sourceType]) ?? null,
  }])

  // 三分区共享 work.detail 的请求态；缺块按空态口径落文案。
  const detailPhase: DataStateKind = props.detailState === 'loading' ? 'loading' : props.detailState === 'error' ? 'error' : 'ready'
  const coreState: DataStateKind = detailPhase !== 'ready' ? detailPhase : kpi === null ? 'empty' : 'ready'
  const sourceState: DataStateKind = detailPhase !== 'ready'
    ? detailPhase
    : audience === null || sourceSlices.length === 0 ? 'empty' : 'ready'
  // 来源行：左侧来源圆环、右侧 3 项指标。kpi 与来源都缺才落整行空态；
  // 只缺一侧时该侧显示自己的空态文案，另一侧照常。
  const sourceRowState: DataStateKind = detailPhase !== 'ready'
    ? detailPhase
    : kpi === null && sourceState === 'empty' ? 'empty' : 'ready'
  const sourceEmptyLabel = audience === null ? t('detail.emptyDetail') : t('detail.emptyViewSource')
  const audienceState: DataStateKind = detailPhase !== 'ready' ? detailPhase : audience === null ? 'empty' : 'ready'
  const trendState: DataStateKind = props.viewTrendState === 'loading'
    ? 'loading'
    : props.viewTrendState === 'error' ? 'error' : props.viewTrend.length === 0 ? 'empty' : 'ready'
  const formatValue = (value: number | null, format: 'count' | 'percent' | 'seconds'): string => {
    if (format === 'percent') return formatPercent(value)
    if (format === 'seconds') return formatSeconds(value, t)
    return formatCount(value, props.localeTag)
  }

  return (
    <Modal
      open={target !== null}
      onClose={props.onClose}
      title={work.title ?? work.work_id}
      closeLabel={t('detail.close')}
      className={css.detailDialog as string}
      contentClassName={css.detailContent as string}
    >
      <div className={css.detailBody} style={ytChartStyle}>
        <div className={css.detailGrid}>
          <WorkCover t={t} coverUrl={work.cover_url} size='large' />
          <div className={css.detailMeta}>
            <p className={css.detailMetaLine}>
              {t('detail.publishTime', { time: formatDateTime(work.publish_time) })}
              {work.note_type !== null && <NoteTypeBadge noteType={work.note_type} t={t} />}
              {work.visibility === 'not_in_list' && <Tag tone='warning'>{t('detail.private')}</Tag>}
            </p>
            <p className={css.detailMetaLine}>{t('detail.latestCollected', { time: formatDateTime(work.latest_collected_at) })}</p>
            {detail !== null && detail.capturedAt !== null && (
              <p className={css.detailMetaLine}>{t('detail.capturedAt', { time: formatDateTime(detail.capturedAt) })}</p>
            )}
            {work.url !== null && (
              <p className={css.detailMetaLine}>
                <a className={css.workLink} href={work.url} target='_blank' rel='noreferrer noopener'>{t('detail.link')}</a>
              </p>
            )}
          </div>
        </div>
        <section className={css.detailSection} aria-label={t('detail.section.core')}>
          <h4 className={css.detailSectionTitle}>{t('detail.section.core')}</h4>
          <DataState state={coreState} shape='block' emptyLabel={t('detail.emptyDetail')} onRetry={props.onRetryDetail}>
            {kpi !== null && (
              <div className={css.metricGrid}>
                {CORE_CARDS.map(card => (
                  <div key={card.labelKey} className={css.metricCard}>
                    <span className={css.metricLabel}>{t(card.labelKey)}</span>
                    <strong className={css.metricValue}>{formatValue(kpi[card.field], card.format)}</strong>
                  </div>
                ))}
              </div>
            )}
          </DataState>
        </section>
        <section className={css.detailSection} aria-label={t('detail.section.viewTrend')}>
          <h4 className={css.detailSectionTitle}>{t('detail.section.viewTrend')}</h4>
          <DataState state={trendState} shape='chart' emptyLabel={t('detail.emptyViewTrend')} onRetry={props.onRetryViewTrend}>
            {trendState === 'ready' && (
              <LineTrendChart
                rows={trendRows}
                seriesLabel={t('col.view')}
                localeTag={props.localeTag}
                emptyText={t('trend.empty')}
                singleHint={t('trend.singleHint')}
              />
            )}
          </DataState>
        </section>
        <section className={css.detailSection} aria-label={t('detail.section.sources')}>
          <h4 className={css.detailSectionTitle}>{t('detail.section.sources')}</h4>
          <DataState state={sourceRowState} shape='rows' emptyLabel={sourceEmptyLabel} onRetry={props.onRetryDetail}>
            <div className={css.detailSourceRow}>
              <div className={css.detailSources}>
                {sourceState === 'ready'
                  ? (
                    <ShareDonut
                      adjacent
                      slices={sourceSlices}
                      title={t('detail.section.sources')}
                      aria={(title, share) => t('detail.source.aria', { title, share })}
                    />
                  )
                  : <p className={css.chartEmpty}>{sourceEmptyLabel}</p>}
              </div>
              <div className={css.detailSourceStats}>
                {SOURCE_SIDE_CARDS.map(card => (
                  <div key={card.labelKey} className={css.metricCard}>
                    <span className={css.metricLabel}>{t(card.labelKey)}</span>
                    <strong className={css.metricValue}>{formatValue(kpi !== null ? kpi[card.field] : null, card.format)}</strong>
                  </div>
                ))}
              </div>
            </div>
          </DataState>
        </section>
        <section className={css.detailSection} aria-label={t('detail.section.audience')}>
          <h4 className={css.detailSectionTitle}>{t('detail.section.audience')}</h4>
          <DataState state={audienceState} shape='block' emptyLabel={t('detail.emptyDetail')} onRetry={props.onRetryDetail}>
            {audience !== null && (
              <div className={css.detailPortrait}>
                <PortraitCards t={t} profile={audience} />
              </div>
            )}
          </DataState>
        </section>
      </div>
    </Modal>
  )
}
