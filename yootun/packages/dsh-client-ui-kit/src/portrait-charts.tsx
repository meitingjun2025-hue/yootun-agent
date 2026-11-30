/**
 * 画像分布图表 marks（从视频号 charts.tsx 上移的三平台共有子集）：环形图
 * （中心总人数 + 图例即等价明细）、柱状分布（柱顶百分比）、Top-N 横向条形。
 * 绘图只消费集中 `--yt-chart-*` 语义变量（ChartFrame 根部下发）；图例行与
 * 分布行文本即键盘等价明细（§5.2），每行可聚焦并带完整 aria。多系列折线与
 * 单系列折线分别留在各插件与 [line-trend.tsx]。
 * @module
 */
import type { ReactNode } from 'react'
import type { YtChartColor } from './tokens.ts'
import css from './portrait-charts.module.css'

const INT_FORMATS = new Map<string, Intl.NumberFormat>()
function formatInt(value: number, localeTag: string): string {
  let formatter = INT_FORMATS.get(localeTag)
  if (formatter === undefined) {
    formatter = new Intl.NumberFormat(localeTag, { maximumFractionDigits: 0 })
    INT_FORMATS.set(localeTag, formatter)
  }
  return formatter.format(value)
}

/** 画像一个维度的一行分布（label 已由调用方映射为 locale 文案）。 */
export interface PortraitSlice {
  key: string
  label: string
  count: number
}

/** 语义类别色序列（环形按序取色）。 */
const SLICE_COLORS: readonly YtChartColor[] = ['--yt-chart-1', '--yt-chart-2', '--yt-chart-3', '--yt-chart-4', '--yt-chart-5', '--yt-chart-6']

/** 未知编码行固定中性档。 */
function isUnknownKey(key: string): boolean {
  return key === 'unknow' || key === 'unknown'
}

function sliceColor(index: number, key: string): YtChartColor {
  return isUnknownKey(key) ? '--yt-chart-6' : SLICE_COLORS[index % SLICE_COLORS.length] ?? '--yt-chart-6'
}

/**
 * 环形分布图：SVG 描边环 + 中心总人数；图例行本身可见「名 人数 · 占比」，
 * 即键盘等价明细（§5.2）。缺失维度由调用方呈现空态，不传空 slices。
 * @param props.slices - 分布行（调用方定序）。
 * @param props.localeTag - 数值格式化的 locale 标签。
 * @param props.totalLabel - 中心标签（总人数）。
 * @param props.title - 图表标题（aria 组装用）。
 * @param props.aria - localized「{title}：共 {count} 人」组装函数。
 * @returns 环形 + 图例。
 */
export function DonutChart(props: {
  slices: readonly PortraitSlice[]
  localeTag: string
  totalLabel: string
  title: string
  aria: (title: string, count: number) => string
}): ReactNode {
  const slices = props.slices
  const total = slices.reduce((sum, slice) => sum + slice.count, 0)
  const radius = 15.9155
  const circumference = 2 * Math.PI * radius
  let acc = 0
  const segments = slices.map((slice, index) => {
    const start = total > 0 ? (acc / total) * circumference : 0
    acc += slice.count
    const length = total > 0 ? (slice.count / total) * circumference : 0
    return {
      slice,
      dash: `${length.toFixed(3)} ${(circumference - length).toFixed(3)}`,
      offset: (circumference / 4 - start).toFixed(3),
      color: sliceColor(index, slice.key),
    }
  })
  return (
    <div className={css.donutRow} role="img" aria-label={props.aria(props.title, total)}>
      <svg className={css.donut} viewBox="0 0 40 40" aria-hidden="true">
        <circle cx="20" cy="20" r={radius} fill="none" className={css.donutTrack} />
        {segments.map(segment => (
          <circle
            key={segment.slice.key}
            cx="20" cy="20" r={radius}
            fill="none"
            className={css.donutSlice}
            stroke={`var(${segment.color})`}
            strokeDasharray={segment.dash}
            strokeDashoffset={segment.offset}
          />
        ))}
        <text x="20" y="19" textAnchor="middle" className={css.donutTotal}>{formatInt(total, props.localeTag)}</text>
        <text x="20" y="26" textAnchor="middle" className={css.donutTotalLabel}>{props.totalLabel}</text>
      </svg>
      <ul className={css.donutLegend}>
        {slices.map((slice, index) => {
          const share = total > 0 ? Math.round((slice.count / total) * 100) : null
          return (
            <li key={slice.key} className={css.donutLegendRow}>
              <span className={css.donutDot} style={{ background: `var(${sliceColor(index, slice.key)})` }} aria-hidden="true" />
              <span className={css.donutLegendText}>
                {share === null
                  ? `${slice.label} ${formatInt(slice.count, props.localeTag)}`
                  : `${slice.label} ${formatInt(slice.count, props.localeTag)} · ${share}%`}
              </span>
            </li>
          )
        })}
      </ul>
    </div>
  )
}

/**
 * 柱状分布（年龄维度）：柱顶百分比、柱下标签；每列可聚焦并带完整 aria
 * （人数 + 占比），可见文本即等价明细。
 * @param props.slices - 分布行（官方年龄桶固定顺序）。
 * @param props.localeTag - 数值格式化的 locale 标签。
 * @param props.aria - localized「{name}：{count} 人，占比 {share}%」组装函数。
 * @returns 柱状分布。
 */
export function ColumnChart(props: {
  slices: readonly PortraitSlice[]
  localeTag: string
  aria: (name: string, count: number, share: number) => string
}): ReactNode {
  const total = props.slices.reduce((sum, slice) => sum + slice.count, 0)
  const max = Math.max(1, ...props.slices.map(slice => slice.count))
  return (
    <ul className={css.columnChart}>
      {props.slices.map(slice => {
        const share = total > 0 ? Math.round((slice.count / total) * 100) : 0
        return (
          <li
            key={slice.key}
            className={css.columnItem}
            tabIndex={0}
            aria-label={props.aria(slice.label, slice.count, share)}
          >
            <span className={css.columnValue}>{total > 0 ? `${share}%` : '—'}</span>
            <span className={css.columnBarTrack}>
              <span className={css.columnBar} style={{ height: `${Math.max(8, Math.round((slice.count / max) * 100))}%` }} />
            </span>
            <span className={css.columnLabel}>{slice.label}</span>
            <span className={css.columnCount}>{formatInt(slice.count, props.localeTag)}</span>
          </li>
        )
      })}
    </ul>
  )
}

/**
 * Top-N 横向条形（省份 / 城市）：行即明细（名 + 计数可见，aria 带占比）；
 * 长尾由调用方截断（只传 Top 5），不渲染合并行。占比分母是调用方给的维度
 * 完整总数（`total`），不用 Top N 局部分母——截断后的 share 仍对全量成立。
 * @param props.slices - 已降序截断的分布行。
 * @param props.total - 该维度完整总数（含未展示的长尾）。
 * @param props.localeTag - 数值格式化的 locale 标签。
 * @param props.aria - localized「{name}：{count} 人，占比 {share}%」组装函数。
 * @returns 条形行列表。
 */
export function RankBars(props: {
  slices: readonly PortraitSlice[]
  total: number
  localeTag: string
  aria: (name: string, count: number, share: number) => string
}): ReactNode {
  const max = Math.max(1, ...props.slices.map(slice => slice.count))
  return (
    <ul className={css.barList}>
      {props.slices.map(slice => {
        const share = props.total > 0 ? Math.round((slice.count / props.total) * 100) : 0
        return (
          <li
            key={slice.key}
            className={css.barRow}
            tabIndex={0}
            aria-label={props.aria(slice.label, slice.count, share)}
          >
            <span className={css.barLabel}>{slice.label}</span>
            <span className={css.barTrack}>
              <span className={css.barFill} style={{ width: `${Math.max((slice.count / max) * 100, 2)}%`, background: 'var(--yt-chart-2)' }} />
            </span>
            <span className={css.barCount}>{formatInt(slice.count, props.localeTag)}</span>
          </li>
        )
      })}
    </ul>
  )
}
