/**
 * 作品详情 Modal（xhs-work-list §2.6；对齐抖音弹层区块顺序，本单只有核心
 * 数据 + 趋势）：头部（标题 + 类型徽标 + 发布时间 / 最近采集 / 原文链接）→
 * 核心指标 8 卡 + 封面点击率 1 卡 → 趋势区（指标选择：曝光/观看/点赞/收藏/
 * 分享，默认曝光 + kit LineTrendChart，数据来自 work.trend 快照按日收盘投影；
 * 快照 ≤1 条时给「采集多天后生成趋势」提示）。行数据乐观展示基准，work.get
 * 到达后替换；Escape/焦点陷阱由官方 Modal 承担。
 * @module
 */
import { useMemo, useState, type ReactNode } from 'react'
import { Modal, SegmentedControl, Tag } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { DataState, LineTrendChart, workTrendRows, ytChartStyle, type LineRow } from '@yootun/dsh-client-ui-kit'
import {
  formatCount, formatDateTime, formatPercent, formatSeconds, type Translate,
} from './format.ts'
import css from './workbench.module.css'
import { snapshotTrendPoints, type XhsSnapshotRow, type XhsWorkDetail, type XhsWorkRow } from './schema.ts'
import { NoteTypeBadge, WorkCover } from './WorkCover.tsx'

/** 趋势可选指标（§2.6：曝光/观看/点赞/收藏/分享，默认曝光）。 */
const TREND_METRICS: readonly { key: 'imp_count' | 'view_count' | 'like_count' | 'collect_count' | 'share_count'; labelKey: Parameters<Translate>[0] }[] = [
  { key: 'imp_count', labelKey: 'col.imp' },
  { key: 'view_count', labelKey: 'col.view' },
  { key: 'like_count', labelKey: 'col.like' },
  { key: 'collect_count', labelKey: 'col.collect' },
  { key: 'share_count', labelKey: 'col.share' },
]

export interface WorkDetailModalProps {
  t: Translate
  localeTag: string
  /** 打开目标（行数据乐观展示基准）。 */
  target: { accountId: string; row: XhsWorkRow } | null
  detail: XhsWorkDetail | null
  detailState: 'loading' | 'ready' | 'error'
  /** work.trend 快照投影（多指标行；曲线按选中指标在前端重投影，不重发请求）。 */
  trendSnapshots: XhsSnapshotRow[]
  onRetry: () => void
  onClose: () => void
}

/** 作品详情 Modal 组件。 */
export function WorkDetailModal(props: WorkDetailModalProps): ReactNode {
  const t = props.t
  const target = props.target
  const arrived = props.detailState === 'ready' && props.detail !== null
  // 乐观基准：行数据始终可渲染；work.get 到达且携带有效 work 时替换。
  const work = arrived && props.detail?.work !== null && props.detail !== null
    ? props.detail.work
    : target?.row ?? null
  const [metric, setMetric] = useState<(typeof TREND_METRICS)[number]['key']>('imp_count')
  const trendRows: LineRow[] = useMemo(
    () => workTrendRows(snapshotTrendPoints(props.trendSnapshots, metric)),
    [props.trendSnapshots, metric],
  )
  if (target === null || work === null) return null

  const coreCards: { label: string; value: ReactNode }[] = [
    { label: t('col.imp'), value: formatCount(work.imp_count, props.localeTag) },
    { label: t('col.view'), value: formatCount(work.view_count, props.localeTag) },
    { label: t('col.like'), value: formatCount(work.like_count, props.localeTag) },
    { label: t('col.collect'), value: formatCount(work.collect_count, props.localeTag) },
    { label: t('col.comment'), value: formatCount(work.comment_count, props.localeTag) },
    { label: t('col.share'), value: formatCount(work.share_count, props.localeTag) },
    { label: t('col.fansGain'), value: formatCount(work.fans_gain_count, props.localeTag) },
    { label: t('col.avgViewTime'), value: formatSeconds(work.avg_view_time_s, t) },
    { label: t('col.coverClick'), value: formatPercent(work.cover_click_rate_pct) },
  ]
  const metricOptions = TREND_METRICS.map(item => ({ value: item.key, label: t(item.labelKey) }))
  const activeMetricLabel = t(TREND_METRICS.find(item => item.key === metric)?.labelKey ?? 'col.imp')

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
            {work.url !== null && (
              <p className={css.detailMetaLine}>
                <a className={css.workLink} href={work.url} target='_blank' rel='noreferrer noopener'>{t('detail.link')}</a>
              </p>
            )}
          </div>
        </div>
        <section className={css.detailSection} aria-label={t('detail.section.core')}>
          <h4 className={css.detailSectionTitle}>{t('detail.section.core')}</h4>
          <div className={css.metricGrid}>
            {coreCards.map(card => (
              <div key={card.label} className={css.metricCard}>
                <span className={css.metricLabel}>{card.label}</span>
                <strong className={css.metricValue}>{card.value}</strong>
              </div>
            ))}
          </div>
        </section>
        <section className={css.detailSection} aria-label={t('detail.section.trend')}>
          <h4 className={css.detailSectionTitle}>{t('detail.section.trend')}</h4>
          <div className={css.trendMetricRow}>
            <span className={css.metricLabel}>{t('detail.trend.metric')}</span>
            <SegmentedControl
              id='xhs-trend-metric'
              value={metric}
              options={metricOptions}
              onChange={setMetric}
              label={t('detail.trend.metric')}
            />
          </div>
          {arrived
            ? (
              <LineTrendChart
                rows={trendRows}
                seriesLabel={activeMetricLabel}
                localeTag={props.localeTag}
                emptyText={t('trend.empty')}
                singleHint={t('trend.singleHint')}
              />
            )
            : <DataState state={props.detailState} shape='chart' onRetry={props.onRetry} />}
        </section>
      </div>
    </Modal>
  )
}
