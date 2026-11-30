/**
 * 页内图表 marks（ChartFrame 的 children）：横向分布条与性别环（本插件特有
 * 形态）。单系列折线趋势及其窗口行生成、实测宽度 hook 已上移共享包
 * `@yootun/dsh-client-ui-kit`（`line-trend.tsx`），本插件与小红书工作台共用
 * 同一份实现。柱线组合图（报表趋势）在共享包 `@yootun/dsh-client-report`。
 * 绘图只消费集中 `--yt-chart-*` 语义变量（ChartFrame 根部下发）；分布行文本
 * 即键盘等价明细。
 * @module
 */
import type { ReactNode } from 'react'
import { Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { DistRow } from './schema.ts'
import css from './workbench.module.css'

/**
 * 横向分布条（前 N 行）：行即明细（名 + 占比可见，aria 同步）；缺失 pct 不
 * 画条。占比直接取服务端口径，不本地重算。
 * @param props.rows - 分布行。
 * @param props.format - 行标签格式化（性别/年龄等中文化由调用方完成）。
 * @param props.localeTag - 数值格式化 locale。
 * @returns 条形行列表。
 */
export function DistributionBars(props: {
  rows: readonly DistRow[]
  format: (key: string) => string
  localeTag: string
}): ReactNode {
  const rows = props.rows.slice(0, 3)
  const max = rows.reduce((acc, row) => Math.max(acc, row.pct ?? 0), 0) || 1
  return (
    <ul className={css.barList}>
      {rows.map(row => (
        <li key={row.key} className={css.barRow}>
          <Tooltip label={props.format(row.key)} onlyWhenClipped portal><span className={css.barLabel}>{props.format(row.key)}</span></Tooltip>
          <span className={css.barTrack}>
            {row.pct !== null && (
              <span className={css.barFill} style={{ width: `${Math.min(100, (row.pct / max) * 100)}%`, background: 'var(--yt-chart-2)' }} />
            )}
          </span>
          <span className={css.barCount}>{row.pct === null ? '—' : `${Math.round(row.pct * 10) / 10}%`}</span>
        </li>
      ))}
    </ul>
  )
}

/**
 * 性别环形图：SVG 描边环 + 中心总数；图例行「名 占比」即键盘等价明细；
 * 颜色按语义 key 固定（男 `--yt-chart-2`、女 `--yt-chart-negative`、其他
 * `--yt-chart-6`），不按数组下标取色。
 * @param props.rows - 性别分布行。
 * @param props.format - key 中文化函数。
 * @returns 环形 + 图例。
 */
export function GenderRing(props: { rows: readonly DistRow[]; format: (key: string) => string }): ReactNode {
  const rows = props.rows
  const total = rows.reduce((acc, row) => acc + (row.pct ?? 0), 0)
  const radius = 15.9155
  const circumference = 2 * Math.PI * radius
  let acc = 0
  const colorOf = (key: string): string => {
    if (key === 'male') return 'var(--yt-chart-2)'
    if (key === 'female') return 'var(--yt-chart-negative)'
    return 'var(--yt-chart-6)'
  }
  return (
    <div className={css.donutRow}>
      <svg className={css.donut} viewBox='0 0 40 40' aria-hidden='true'>
        <circle cx='20' cy='20' r={radius} fill='none' className={css.donutTrack} />
        {rows.map(row => {
          const start = total > 0 ? (acc / total) * circumference : 0
          const pct = row.pct ?? 0
          acc += pct
          const length = total > 0 ? (pct / total) * circumference : 0
          return (
            <circle
              key={row.key}
              cx='20' cy='20' r={radius}
              fill='none'
              className={css.donutSlice}
              stroke={colorOf(row.key)}
              strokeDasharray={`${length.toFixed(3)} ${(circumference - length).toFixed(3)}`}
              strokeDashoffset={(circumference / 4 - start).toFixed(3)}
            />
          )
        })}
      </svg>
      <ul className={css.donutLegend}>
        {rows.map(row => (
          <li key={row.key} className={css.donutLegendRow}>
            <span className={css.donutDot} style={{ background: colorOf(row.key) }} aria-hidden='true' />
            <span className={css.donutLegendText}>
              {props.format(row.key)} {row.pct === null ? '—' : `${Math.round(row.pct * 10) / 10}%`}
            </span>
          </li>
        ))}
      </ul>
    </div>
  )
}
