/**
 * 小红书百分比图表 marks（1201 单 B 修正）：小红书接口的分布数据本身是百分
 * 比（观看来源 `valuePct`、粉丝画像 `value` 均为 0..100），与 kit 图表的
 * 「人数」语义（中心总人数、图例「名 人数 · 占比」）不匹配，故按百分比独立
 * 建模，kit 组件保持服务抖音 / 视频号。绘图只消费集中 `--yt-chart-*` 语义
 * 变量（容器根部下发）；接口色仅在合法 #RRGGBB 时使用，否则按序取语义类别
 * 色。圆环图例、柱顶与条尾百分比即可见明细。
 * @module
 */
import type { ReactNode } from 'react'
import css from './workbench.module.css'

/** 百分比分布一行（`share` 为 0..100 的百分点；`color` 为接口色，可缺失）。 */
export interface ShareSlice {
  key: string
  label: string
  share: number
  color?: string | null
}

/** 语义类别色序列（无接口色时按序取色）。 */
const SHARE_COLORS: readonly string[] = [
  'var(--yt-chart-1)', 'var(--yt-chart-2)', 'var(--yt-chart-3)',
  'var(--yt-chart-4)', 'var(--yt-chart-5)', 'var(--yt-chart-6)',
]

const HEX_COLOR = /^#[0-9a-f]{6}$/iu

/** 接口色仅合法 #RRGGBB 时使用；否则按序取语义类别色。 */
function sliceColor(slice: ShareSlice, index: number): string {
  return slice.color !== undefined && slice.color !== null && HEX_COLOR.test(slice.color)
    ? slice.color
    : SHARE_COLORS[index % SHARE_COLORS.length] ?? SHARE_COLORS[0]!
}

/** 百分比文案：>0 但四舍五入为 0 显示「<1%」，其余四舍五入取整。 */
export function formatSharePercent(share: number): string {
  const rounded = Math.round(share)
  return share > 0 && rounded === 0 ? '<1%' : `${rounded}%`
}

/**
 * 占比圆环：SVG 描边环 + 图例「色点 + 名称 + 百分比」（图例在左、环在右，
 * ≤879 视口堆叠为环上图例下）；中心不放总数。share ≤ 0 的行不渲染（环段与
 * 图例一致）；调用方保证至少一行 share > 0，全空分布由上层空态呈现。
 * @param props.slices - 分布行（调用方定序）。
 * @param props.title - 图表标题（aria 组装用）。
 * @param props.aria - localized「{title}：占比合计 {share}」组装函数（share
 *   为可见份额合计的百分比文案）。
 * @param props.adjacent - 图例按内容宽、圆环紧随其后整体靠左；缺省为图例撑满
 *   整行、圆环在行尾。
 * @returns 图例 + 圆环；无可见行时为 null。
 */
export function ShareDonut(props: {
  slices: readonly ShareSlice[]
  title: string
  aria: (title: string, totalShare: string) => string
  adjacent?: boolean
}): ReactNode {
  const visible = props.slices.filter(slice => slice.share > 0)
  if (visible.length === 0) return null
  const totalShare = visible.reduce((sum, slice) => sum + slice.share, 0)
  const radius = 15.9155
  const circumference = 2 * Math.PI * radius
  let acc = 0
  const segments = visible.map((slice, index) => {
    const start = (acc / totalShare) * circumference
    acc += slice.share
    const length = (slice.share / totalShare) * circumference
    return {
      slice,
      dash: `${length.toFixed(3)} ${(circumference - length).toFixed(3)}`,
      offset: (circumference / 4 - start).toFixed(3),
      color: sliceColor(slice, index),
    }
  })
  return (
    <div
      className={props.adjacent === true ? `${css.shareDonutRow} ${css.shareDonutRowAdjacent}` : css.shareDonutRow}
      role="img"
      aria-label={props.aria(props.title, formatSharePercent(totalShare))}
    >
      <ul className={css.shareLegend}>
        {visible.map((slice, index) => (
          <li key={slice.key} className={css.shareLegendRow}>
            <span className={css.shareDot} style={{ background: sliceColor(slice, index) }} aria-hidden="true" />
            <span className={css.shareLegendText}>{slice.label} {formatSharePercent(slice.share)}</span>
          </li>
        ))}
      </ul>
      <svg className={css.shareDonut} viewBox="0 0 40 40" aria-hidden="true">
        <circle cx="20" cy="20" r={radius} fill="none" className={css.shareDonutTrack} />
        {segments.map(segment => (
          <circle
            key={segment.slice.key}
            cx="20" cy="20" r={radius}
            fill="none"
            className={css.shareDonutSlice}
            stroke={segment.color}
            strokeDasharray={segment.dash}
            strokeDashoffset={segment.offset}
          />
        ))}
      </svg>
    </div>
  )
}

/**
 * 柱状分布（年龄维度）：柱高按占比相对最大档，柱顶百分比、柱下只有年龄段
 * 标签；每列可聚焦并带完整 aria，可见文本即等价明细。share ≤ 0 的档不渲染。
 * @param props.slices - 分布行（接口年龄桶固定顺序）。
 * @param props.aria - localized「{name}：占比 {share}」组装函数。
 * @returns 柱状分布；无可见档时为 null。
 */
export function ShareColumns(props: {
  slices: readonly ShareSlice[]
  aria: (name: string, share: string) => string
}): ReactNode {
  const visible = props.slices.filter(slice => slice.share > 0)
  if (visible.length === 0) return null
  const max = Math.max(...visible.map(slice => slice.share))
  return (
    <ul className={css.shareColumns}>
      {visible.map(slice => (
        <li
          key={slice.key}
          className={css.shareColumn}
          tabIndex={0}
          aria-label={props.aria(slice.label, formatSharePercent(slice.share))}
        >
          <span className={css.shareColumnValue}>{formatSharePercent(slice.share)}</span>
          <span className={css.shareColumnTrack}>
            <span className={css.shareColumnBar} style={{ height: `${Math.max(8, Math.round((slice.share / max) * 100))}%` }} />
          </span>
          <span className={css.shareColumnLabel}>{slice.label}</span>
        </li>
      ))}
    </ul>
  )
}

/**
 * Top-N 横向条形（地域分布）：条长按占比相对 `max`（默认行内最大占比），
 * 行尾百分比；行即明细（名 + 条 + 百分比可见），长尾由调用方截断。share ≤ 0
 * 的行不渲染。
 * @param props.slices - 已降序截断的分布行。
 * @param props.max - 条长基准占比（缺省取行内最大占比）。
 * @param props.aria - localized「{name}：占比 {share}」组装函数。
 * @returns 条形行列表；无可见行时为 null。
 */
export function ShareBars(props: {
  slices: readonly ShareSlice[]
  max?: number
  aria: (name: string, share: string) => string
}): ReactNode {
  const visible = props.slices.filter(slice => slice.share > 0)
  if (visible.length === 0) return null
  const max = props.max ?? Math.max(...visible.map(slice => slice.share))
  return (
    <ul className={css.shareBars}>
      {visible.map(slice => (
        <li
          key={slice.key}
          className={css.shareBarRow}
          tabIndex={0}
          aria-label={props.aria(slice.label, formatSharePercent(slice.share))}
        >
          <span className={css.shareBarLabel}>{slice.label}</span>
          <span className={css.shareBarTrack}>
            <span className={css.shareBarFill} style={{ width: `${Math.max((slice.share / max) * 100, 2)}%` }} />
          </span>
          <span className={css.shareBarValue}>{formatSharePercent(slice.share)}</span>
        </li>
      ))}
    </ul>
  )
}

/**
 * 兴趣标签（1201 单 C3 定稿图 2）：只显示名称的标签流，占比仅进 aria（可见
 * 文本不带数字）；标签按调用方给定的占比降序排布，share ≤ 0 的标签不渲染。
 * @param props.slices - 已降序截断的分布行。
 * @param props.aria - localized「{name}：占比 {share}」组装函数。
 * @returns 标签流；无可见标签时为 null。
 */
export function ShareTags(props: {
  slices: readonly ShareSlice[]
  aria: (name: string, share: string) => string
}): ReactNode {
  const visible = props.slices.filter(slice => slice.share > 0)
  if (visible.length === 0) return null
  return (
    <ul className={css.shareTags}>
      {visible.map(slice => (
        <li
          key={slice.key}
          className={css.shareTag}
          tabIndex={0}
          aria-label={props.aria(slice.label, formatSharePercent(slice.share))}
        >
          {slice.label}
        </li>
      ))}
    </ul>
  )
}
