/**
 * 页内图表 marks（ChartFrame 的 children）：多系列折线趋势（真实 y 轴刻度、
 * 缺失断线、按日聚焦点 + tooltip）。画像分布三图（环形 / 柱状 / Top-N 条形）
 * 已上移 kit（`@yootun/dsh-client-ui-kit` 的 DonutChart / ColumnChart /
 * RankBars）。绘图只消费集中 `--yt-chart-*` 语义变量（ChartFrame 根部下发）；
 * 折线日期点可聚焦，tooltip 在 focus 时同样出现（§5.2/§5.3：键盘路径等价于
 * hover）。
 * @module
 */
import { useEffect, useLayoutEffect, useState, type ReactNode } from 'react'
import { ChartTooltip, type ChartTooltipRow, type YtChartColor } from '@yootun/dsh-client-ui-kit'
import css from './workbench.module.css'

/** 折线一个系列定义。 */
export interface TrendSeries {
  /** 行记录里的数值键。 */
  key: string
  /** 图例 / tooltip 里的系列名。 */
  label: string
  /** 集中类别变量名（如 `--yt-chart-1`）。 */
  color: YtChartColor
}

/** 折线一行：day 标签 + 各系列数值（null 断线，不按 0 计）。 */
export interface TrendRow {
  day: string
  values: Record<string, number | null>
  /** 空位（横轴占位但窗口内无此日）：无日期标签、无聚焦热区，折线在此断开。 */
  emptySlot?: boolean
}

/** locale 整数千分位格式化（模块级缓存，按 locale 复用）。 */
const INT_FORMATS = new Map<string, Intl.NumberFormat>()
function formatInt(value: number, locale: string): string {
  let formatter = INT_FORMATS.get(locale)
  if (formatter === undefined) {
    formatter = new Intl.NumberFormat(locale, { maximumFractionDigits: 0 })
    INT_FORMATS.set(locale, formatter)
  }
  return formatter.format(value)
}

/** 坐轴标签：大数值用 locale compact（zh 万/亿、en K/M），小跨度保留必要精度。 */
function axisLabel(value: number, span: number, locale: string): string {
  const abs = Math.abs(value)
  if (abs >= 10_000) return new Intl.NumberFormat(locale, { notation: 'compact', maximumFractionDigits: 1 }).format(value)
  if (span < 10) return new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(value)
  return String(Math.round(value))
}

/**
 * 多系列折线趋势：统一真实 y 轴刻度（5 档横网格 + 左侧数值标签）、x 轴为行
 * 给出的自然日（MM-DD）；缺失值断线（不跨缺口连线、不造 0）；每个日期列是
 * 一个可聚焦的透明热区，focus/hover 都在当日 x 位置画一根贯穿绘图区的竖虚线
 * 并弹出全系列 tooltip（虚线止于日期带上方，不遮日期文字）。focus 与 hover
 * 是两个独立来源：任一路结束都回落到另一路的指示，键盘焦点指示不因鼠标划过
 * 而消失。主系列（首项）最后绘制、压在最上层。`emptySlot` 行只占横轴位：
 * 无日期标签、无热区，折线在此断开。`markSinglePoint` 开启且全图有值行恰为
 * 1 个时（单日窗口），在该行主系列点画系列色实心圆点并在点旁标注数值。
 * @param props.rows - 顺序日行（已按最近 N 日补齐；可含 emptySlot 空位行）。
 * @param props.series - 系列定义（首项为主系列）。
 * @param props.locale - 数值格式化的 locale 标签。
 * @param props.trendEmpty - 无任何有效值时的空态文案。
 * @param props.markSinglePoint - 有值行恰为 1 个时标注单点（缺省不画点）。
 * @returns 绘图层元素（配合绝对定位容器）。
 */
/** x 轴日期标签稀疏规则（B.2 ③）：≤7 全显；8–31 首、尾、中点；>31 首尾。 */
function isLabeledIndex(count: number, index: number): boolean {
  if (count <= 7) return true
  if (count <= 31) return index === 0 || index === count - 1 || index === Math.floor((count - 1) / 2)
  return index === 0 || index === count - 1
}

/** x 轴日期标签：稀疏规则外的行渲染 null（数据列热区不受影响）；`anchor` 由调用方按行位置给出，首行左锚、末行右锚，两端的标签不越出绘图区。 */
function LabeledAxisText(props: { x: string; y: number; labeled: boolean; anchor: 'start' | 'middle' | 'end'; children: ReactNode }): ReactNode {
  if (!props.labeled) return null
  return (
    <text
      x={props.x} y={props.y}
      textAnchor={props.anchor} className={css.axisText}
    >
      {props.children}
    </text>
  )
}

/**
 * 全图有值行恰为 1 个时的单点标注位（行号 + 主系列值）；空位行与主系列缺失
 * 的行不参与计数，其余情况返回 undefined（不画点）。
 */
function singlePointOf(rows: readonly TrendRow[], series: readonly TrendSeries[]): { index: number; value: number } | undefined {
  const main = series[0]
  if (main === undefined) return undefined
  let found: { index: number; value: number } | undefined
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]
    if (row === undefined || row.emptySlot === true) continue
    const value = row.values[main.key]
    if (value === null || value === undefined) continue
    if (found !== undefined) return undefined
    found = { index, value }
  }
  return found
}

export function LineTrendChart(props: {
  rows: readonly TrendRow[]
  series: readonly TrendSeries[]
  locale: string
  trendEmpty: string
  markSinglePoint?: boolean
}): ReactNode {
  const [container, setContainer] = useState<HTMLDivElement | null>(null)
  /** hover 与 focus 分开记录：activeIndex = hover 优先，其次 focus。 */
  const [hoverIndex, setHoverIndex] = useState<number | null>(null)
  const [focusIndex, setFocusIndex] = useState<number | null>(null)
  /** 激活列的 tooltip 锚点（容器 CSS 像素坐标；由 viewBox 坐标等比换算）。 */
  const [anchor, setAnchor] = useState<{ x: number; y: number }>({ x: 0, y: 0 })
  const rows = props.rows
  const series = props.series
  const width = 680
  const height = 210
  const padLeft = 46
  const padRight = 12
  const padTop = 12
  const padBottom = 24
  const plotWidth = width - padLeft - padRight
  const plotHeight = height - padTop - padBottom
  const stepX = rows.length > 1 ? plotWidth / (rows.length - 1) : 0
  const xAt = (index: number): number => padLeft + index * stepX
  const activeIndex = hoverIndex ?? focusIndex
  const activeRow = activeIndex !== null ? rows[activeIndex] : undefined

  const values: number[] = []
  for (const line of series) {
    for (const row of rows) {
      const value = row.values[line.key]
      if (value !== null && value !== undefined) values.push(value)
    }
  }

  // 行数变化后旧索引可能越界 / 错位（数据刷新换行）：重置两路激活态。
  // hooks 必须先于任何提前返回（空态→有值切换时 hooks 数量变化会触发 React #310 崩溃）。
  const rowCount = rows.length
  useEffect(() => {
    setHoverIndex(null)
    setFocusIndex(null)
  }, [rowCount])

  // 激活列变化时按 viewBox → 容器的等比缩放重算 tooltip 锚点。
  useLayoutEffect(() => {
    const plotRect = container?.getBoundingClientRect()
    if (plotRect !== undefined && activeIndex !== null) {
      setAnchor({ x: (xAt(activeIndex) / width) * plotRect.width, y: 8 })
    }
    // xAt 随 rows.length 变化；anchor 只依赖激活列与容器宽度。
  }, [activeIndex, container, rowCount])

  if (values.length === 0) {
    return <p className={css.chartEmpty}>{props.trendEmpty}</p>
  }
  const rawMin = Math.min(...values)
  const rawMax = Math.max(...values)
  const yMin = rawMin === rawMax ? Math.max(0, rawMin - 1) : rawMin
  const yMax = rawMin === rawMax ? rawMax + 1 : rawMax
  const yAt = (value: number): number => padTop + plotHeight - ((value - yMin) / (yMax - yMin)) * plotHeight
  const span = yMax - yMin
  const ticks = Array.from({ length: 5 }, (_, index) => yMin + (span * index) / 4)
  const locale = props.locale
  // 单点标注（单日窗口）：全图有值行恰为 1 个时在该点画圆点并旁注数值。
  const singlePoint = props.markSinglePoint === true ? singlePointOf(rows, series) : undefined

  const dayTooltipRows = (row: TrendRow): ChartTooltipRow[] =>
    series.map(line => ({
      label: line.label,
      value: row.values[line.key] === null || row.values[line.key] === undefined
        ? '—'
        : formatInt(row.values[line.key] as number, locale),
      color: line.color,
    }))

  return (
    <div ref={setContainer} className={css.plotLayer}>
      <svg className={css.axisSvg} viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
        {ticks.map((tick, index) => (
          <g key={index}>
            <line
              x1={padLeft} x2={width - padRight}
              y1={yAt(tick).toFixed(1)} y2={yAt(tick).toFixed(1)}
              className={css.plotGrid}
            />
            <text
              x={padLeft - 8} y={(yAt(tick) + 3).toFixed(1)}
              textAnchor="end" className={css.axisText}
            >
              {axisLabel(tick, span, locale)}
            </text>
          </g>
        ))}
        {[...series].reverse().map(line => {
          let d = ''
          let segmentOpen = false
          rows.forEach((row, index) => {
            const value = row.values[line.key]
            if (value === null || value === undefined) {
              segmentOpen = false
              return
            }
            d += `${segmentOpen ? 'L' : 'M'}${xAt(index).toFixed(1)},${yAt(value).toFixed(1)}`
            segmentOpen = true
          })
          if (d === '') return null
          return (
            <path
              key={line.key}
              d={d}
              fill="none"
              className={css.plotLine}
              style={{ stroke: `var(${line.color})` }}
            />
          )
        })}
        <line
          x1={padLeft} y1={padTop + plotHeight} x2={width - padRight} y2={padTop + plotHeight}
          className={css.plotGrid}
        />
        {singlePoint !== undefined && series[0] !== undefined && (
          <g aria-hidden="true">
            <circle
              cx={xAt(singlePoint.index).toFixed(1)}
              cy={yAt(singlePoint.value).toFixed(1)}
              r="4"
              style={{ fill: `var(${series[0].color})` }}
            />
            {/* 点旁数值：终点位在绘图区右缘，文本向左锚定避免越出 viewBox。 */}
            <text
              x={(xAt(singlePoint.index) - 9).toFixed(1)}
              y={Math.max(yAt(singlePoint.value) - 9, 16).toFixed(1)}
              textAnchor="end"
              className={css.axisText}
              style={{ fill: `var(${series[0].color})` }}
            >
              {formatInt(singlePoint.value, locale)}
            </text>
          </g>
        )}
        {rows.map((row, index) => (
          <LabeledAxisText
            key={row.day === '' ? `slot:${index}` : row.day}
            x={xAt(index).toFixed(1)} y={height - 8}
            labeled={row.emptySlot !== true && isLabeledIndex(rows.length, index)}
            anchor={index === 0 ? 'start' : index === rows.length - 1 ? 'end' : 'middle'}
          >
            {row.day.slice(5)}
          </LabeledAxisText>
        ))}
      </svg>
      {activeRow !== undefined && (
        // 竖虚线只贯穿数值绘图区：止于日期带上方，不遮挡 x 轴日期文字。
        <span
          className={css.plotCrosshair}
          aria-hidden="true"
          style={{
            left: `${(xAt(activeIndex as number) / width) * 100}%`,
            height: `${((height - padBottom) / height) * 100}%`,
          }}
        />
      )}
      {rows.map((row, index) => row.emptySlot === true ? null : (
        <button
          key={row.day}
          type="button"
          className={css.plotColumn}
          style={{ left: `${(xAt(index) / width) * 100}%` }}
          aria-label={dayAria(row, series, locale)}
          onFocus={() => { setFocusIndex(index) }}
          onBlur={() => { setFocusIndex(null) }}
          onMouseEnter={() => { setHoverIndex(index) }}
          onMouseLeave={() => { setHoverIndex(null) }}
        />
      ))}
      <ChartTooltip
        visible={activeRow !== undefined}
        point={anchor}
        title={activeRow !== undefined ? activeRow.day : ''}
        rows={activeRow !== undefined ? dayTooltipRows(activeRow) : []}
        container={container}
      />
    </div>
  )
}

/** 日期点 aria：day + 各系列「名 值」，缺失为 —。 */
function dayAria(row: TrendRow, series: readonly TrendSeries[], locale: string): string {
  const parts = series.map(line => {
    const value = row.values[line.key]
    return `${line.label} ${value === null || value === undefined ? '—' : formatInt(value, locale)}`
  })
  return `${row.day} ${parts.join(', ')}`
}
