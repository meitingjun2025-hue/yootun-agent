/**
 * 单系列折线趋势（从抖音 charts.tsx 上移的三平台共有最小子集）：真实 y 轴
 * 刻度、缺口日虚线断开不补零、按日聚焦点 + tooltip；窗口行生成（7 天作品窗
 * / 30 天账号窗）与实测宽度 hook 同文件随迁。绘图只消费集中 `--yt-chart-*`
 * 语义变量（ChartFrame 根部下发）；日期列可聚焦，focus 与 hover 同一 tooltip
 * （§5.2/§5.3 键盘路径等价 hover）。多系列折线、分布条与性别环留在各插件。
 * @module
 */
import { useEffect, useLayoutEffect, useState, type ReactNode } from 'react'
import { ChartTooltip, type ChartTooltipRow } from './chart-tooltip.tsx'
import css from './line-trend.module.css'

const INT_FORMATS = new Map<string, Intl.NumberFormat>()
function formatInt(value: number, localeTag: string): string {
  let formatter = INT_FORMATS.get(localeTag)
  if (formatter === undefined) {
    formatter = new Intl.NumberFormat(localeTag, { maximumFractionDigits: 0 })
    INT_FORMATS.set(localeTag, formatter)
  }
  return formatter.format(value)
}

const COMPACT_FORMATS = new Map<string, Intl.NumberFormat>()
/** 紧凑数值（zh 万/亿、en K/M，最多 1 位小数）。 */
function formatCompact(value: number, localeTag: string): string {
  let formatter = COMPACT_FORMATS.get(localeTag)
  if (formatter === undefined) {
    formatter = new Intl.NumberFormat(localeTag, { notation: 'compact', maximumFractionDigits: 1 })
    COMPACT_FORMATS.set(localeTag, formatter)
  }
  return formatter.format(value)
}

/**
 * y 轴刻度标签。万级以下的刻度：跨度小于 10 用分组整数，否则用无分组整数；
 * 万级及以上用 locale compact，且仅当每个紧凑标签都精确对应其刻度（刻度两侧
 * 半步之内的值不会折成同一标签）时使用，否则全部刻度改用分组完整数字。
 * @param ticks - 升序等步刻度值。
 * @param localeTag - 数值格式化 locale。
 * @returns 与 `ticks` 逐位对应的标签。
 */
function axisLabels(ticks: readonly number[], localeTag: string): string[] {
  const span = (ticks[ticks.length - 1] as number) - (ticks[0] as number)
  const label = (value: number): string => {
    if (Math.abs(value) >= 10_000) return formatCompact(value, localeTag)
    return span < 10 ? new Intl.NumberFormat(localeTag, { maximumFractionDigits: 1 }).format(value) : String(Math.round(value))
  }
  const halfStep = span / (ticks.length - 1) / 2
  const exact = ticks.every(tick => Math.abs(tick) < 10_000
    || (label(tick - halfStep) !== label(tick) && label(tick + halfStep) !== label(tick)))
  return exact ? ticks.map(label) : ticks.map(tick => formatInt(tick, localeTag))
}

/**
 * y 轴标签列宽（px）：12px 轴字号下数字与字母约 7px、小数点与千分位约 4px、
 * 万/亿约 12px，外加与绘图区的间距；不小于常规列宽 46。
 * @param labels - 本图全部 y 轴标签。
 * @returns 绘图区左侧留白宽度。
 */
function axisPadLeft(labels: readonly string[]): number {
  let widest = 0
  for (const label of labels) {
    let width = 0
    for (const char of label) {
      const code = char.codePointAt(0) ?? 0
      width += char === '.' || char === ',' ? 4 : code >= 0x4e00 && code <= 0x9fff ? 12 : 7
    }
    widest = Math.max(widest, width)
  }
  return Math.max(46, widest + 6)
}

/**
 * 1/2/5×10^k 序列中不小于 `value` 的最小步长（`value ≥ 1`，结果为整数）。
 */
function niceStepAtLeast(value: number): number {
  const magnitude = 10 ** Math.floor(Math.log10(value))
  const residual = value / magnitude
  return residual <= 1 ? magnitude : residual <= 2 ? 2 * magnitude : residual <= 5 ? 5 * magnitude : 10 * magnitude
}

/**
 * y 轴 5 档整数刻度（nice 步长）。步长取数据跨度 1/4 所在的 1/2/5×10^k 档（最小
 * 1）；下界是不大于数据最小值的步长整数倍，上界 = 下界 + 4 步；4 步盖不住数据
 * 上界时步长升一档重算下界，上界与下界始终同时覆盖全部数据。全部值相等（单点/
 * 平台）时以值居中 ±2 步，非负数据下界不越过 0。5 档恒为整数、严格等步、互不
 * 重复。
 */
function niceScale(rawMin: number, rawMax: number): { min: number; max: number; step: number } {
  let step = niceStepAtLeast(Math.max((rawMax - rawMin) / 4, 1))
  if (rawMin === rawMax) {
    const center = Math.round(rawMin)
    const min = rawMin >= 0 ? Math.max(center - 2 * step, 0) : center - 2 * step
    return { min, max: min + 4 * step, step }
  }
  let min = Math.floor(rawMin / step) * step
  while (min + 4 * step < rawMax) {
    step = niceStepAtLeast(step + 1)
    min = Math.floor(rawMin / step) * step
  }
  return { min, max: min + 4 * step, step }
}

/** 折线窗口函数的入参日点：day 为 `YYYY-MM-DD`，value 缺失（null）断线。 */
interface TrendPoint {
  day: string
  value: number | null
}

/** 单系列折线一行（缺失 null 断线，不按 0 计）。 */
export interface LineRow {
  day: string
  value: number | null
  /** 空位（横轴占位但窗口内无此日）：无点、无热区、无 x 轴标签；缺省不占位。 */
  emptySlot?: boolean
}

/**
 * 单系列折线趋势：真实 y 轴 5 档整数刻度（nice 等步）、x 轴自然日（MM-DD）；
 * 缺失日不画点；相邻有效日间隔 >1 天以虚线相连（缺口显式可见，不补零）；
 * 每个日期列是可聚焦的透明热区，focus/hover 弹出数值 tooltip。`emptySlot`
 * 行只占横轴位：无点、无热区、无 x 轴标签，折线在此断开（短窗口靠右对齐
 * 由调用方补空位实现）。
 * @param props.rows - 顺序日行（缺失行 value=null；可含 emptySlot 空位行）。
 * @param props.seriesLabel - tooltip / aria 里的系列名。
 * @param props.localeTag - 数值格式化 locale。
 * @param props.emptyText - 无任何有效值时的空态文案。
 * @param props.singleHint - 仅 1 个有效点时的提示文案。
 * @returns 绘图层元素。
 */
export function LineTrendChart(props: {
  rows: readonly LineRow[]
  seriesLabel: string
  localeTag: string
  emptyText: string
  singleHint: string
}): ReactNode {
  const [container, setContainer] = useState<HTMLDivElement | null>(null)
  const [hoverIndex, setHoverIndex] = useState<number | null>(null)
  const [focusIndex, setFocusIndex] = useState<number | null>(null)
  const [anchor, setAnchor] = useState<{ x: number; y: number }>({ x: 0, y: 0 })
  const rows = props.rows
  // 实测宽度：固定 viewBox 被 width:100% 拉伸会让轴文字与点线整体放大（旧 trend-chart 同构）。
  const [measuredWidth, setMeasuredWidth] = useState(680)
  useEffect(() => {
    if (container === null || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(entries => {
      const entry = entries[0]
      const next = entry === undefined ? 0 : Math.round(entry.contentRect.width)
      if (next >= 200) setMeasuredWidth(next)
    })
    observer.observe(container)
    return () => { observer.disconnect() }
  }, [container])
  const width = Math.max(320, measuredWidth)
  const height = 190
  const valid = rows.filter(row => row.emptySlot !== true && row.value !== null) as { day: string; value: number }[]
  const scale = valid.length === 0
    ? null
    : niceScale(Math.min(...valid.map(row => row.value)), Math.max(...valid.map(row => row.value)))
  const yLabels = scale === null
    ? []
    : axisLabels(Array.from({ length: 5 }, (_, index) => scale.min + scale.step * index), props.localeTag)
  const padLeft = axisPadLeft(yLabels)
  const padRight = 12
  const padTop = 12
  const padBottom = 24
  const plotWidth = width - padLeft - padRight
  const plotHeight = height - padTop - padBottom
  const stepX = rows.length > 1 ? plotWidth / (rows.length - 1) : 0
  const xAt = (index: number): number => padLeft + index * stepX
  /** 横轴 5 等分刻度位（旧 axisLabels 同构；逐日标注在窄容器下会互相重叠）。 */
  const axisTickIndexes = rows.length <= 1
    ? [0]
    : [0, 1, 2, 3, 4].map(quarter => Math.floor((quarter * (rows.length - 1)) / 4))
  const activeIndex = hoverIndex ?? focusIndex
  const activeRow = activeIndex !== null ? rows[activeIndex] : undefined
  const rowCount = rows.length

  // hooks 必须先于任何提前返回（空态→有值切换时 hooks 数量变化会触发 React #310 崩溃）。
  useEffect(() => {
    setHoverIndex(null)
    setFocusIndex(null)
  }, [rowCount])

  useLayoutEffect(() => {
    const plotRect = container?.getBoundingClientRect()
    if (plotRect !== undefined && activeIndex !== null) {
      setAnchor({ x: (xAt(activeIndex) / width) * plotRect.width, y: 8 })
    }
  }, [activeIndex, container, rowCount])

  if (valid.length === 0) {
    return <p className={css.chartEmpty}>{props.emptyText}</p>
  }
  const single = valid.length === 1
  const { min: yMin, max: yMax, step: yStep } = scale as { min: number; max: number; step: number }
  const yAt = (value: number): number => padTop + plotHeight - ((value - yMin) / (yMax - yMin)) * plotHeight
  const ticks = Array.from({ length: 5 }, (_, index) => yMin + yStep * index)

  // 折线分段：相邻有效点成段；两点之间的缺口日（列间隔 >1）以虚线连接。
  const segments: { d: string; dashed: boolean }[] = []
  const validIndexes = rows.map((row, index) => row.value === null || row.emptySlot === true ? null : index)
    .filter((index): index is number => index !== null)
  for (let i = 1; i < validIndexes.length; i += 1) {
    const prev = validIndexes[i - 1] as number
    const current = validIndexes[i] as number
    const prevRow = rows[prev] as { day: string; value: number }
    const currentRow = rows[current] as { day: string; value: number }
    segments.push({
      d: `M${xAt(prev).toFixed(1)},${yAt(prevRow.value).toFixed(1)}L${xAt(current).toFixed(1)},${yAt(currentRow.value).toFixed(1)}`,
      dashed: current - prev > 1,
    })
  }

  const tooltipRows = (row: LineRow): ChartTooltipRow[] => [{
    label: props.seriesLabel,
    value: row.value === null ? '—' : formatInt(row.value, props.localeTag),
  }]

  return (
    <div ref={setContainer} className={css.ltPlotLayer}>
      {single && <p className={css.chartInlineHint} role='status'>{props.singleHint}</p>}
      <svg className={css.axisSvg} viewBox={`0 0 ${width} ${height}`} aria-hidden='true'>
        {ticks.map((tick, index) => (
          <g key={index}>
            <line
              x1={padLeft} x2={width - padRight}
              y1={yAt(tick).toFixed(1)} y2={yAt(tick).toFixed(1)}
              className={css.ltPlotGrid}
            />
            <text x={padLeft - 8} y={(yAt(tick) + 3).toFixed(1)} textAnchor='end' className={css.ltAxisText}>
              {yLabels[index]}
            </text>
          </g>
        ))}
        {segments.map((segment, index) => (
          <path
            key={index}
            d={segment.d}
            fill='none'
            className={segment.dashed ? css.plotLineDashed : css.plotLine}
            style={{ stroke: 'var(--yt-chart-1)' }}
          />
        ))}
        <line
          x1={padLeft} y1={padTop + plotHeight} x2={width - padRight} y2={padTop + plotHeight}
          className={css.ltPlotGrid}
        />
        {rows.map((row, index) => row.value === null || row.emptySlot === true ? null : (
          <circle key={row.day} cx={xAt(index).toFixed(1)} cy={yAt(row.value as number).toFixed(1)} r={3} className={css.plotDot} style={{ fill: 'var(--yt-chart-1)' }} />
        ))}
        {axisTickIndexes.map((index, tickIndex) => {
          const row = rows[index]
          if (row === undefined || row.emptySlot === true) return null
          return (
            <text
              key={row.day}
              x={xAt(index).toFixed(1)} y={height - 8}
              textAnchor={tickIndex === 0 ? 'start' : tickIndex === axisTickIndexes.length - 1 ? 'end' : 'middle'}
              className={css.ltAxisText}
            >
              {row.day.slice(5)}
            </text>
          )
        })}
      </svg>
      {activeRow !== undefined && (
        <span
          className={css.ltPlotCrosshair}
          aria-hidden='true'
          style={{ left: `${(xAt(activeIndex as number) / width) * 100}%`, height: `${((height - padBottom) / height) * 100}%` }}
        />
      )}
      {rows.map((row, index) => row.emptySlot === true ? null : (
        <button
          key={row.day}
          type='button'
          className={css.plotColumn}
          style={{ left: `${(xAt(index) / width) * 100}%` }}
          aria-label={`${row.day} ${props.seriesLabel} ${row.value === null ? '—' : formatInt(row.value, props.localeTag)}`}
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
        rows={activeRow !== undefined ? tooltipRows(activeRow) : []}
        container={container}
      />
    </div>
  )
}

/**
 * 账号趋势点 → 折线日行（30 天固定窗口：窗口锚点 = 最后一个有效点的自然日；
 * 窗口外历史日丢弃——clamp 会叠成一列点；窗口内缺失日 value=null 断线）。
 * @param points - 服务端趋势点。
 * @returns 30 行折线数据。
 */
export function accountTrendRows(points: readonly TrendPoint[]): LineRow[] {
  const valid = points
    .filter((point): point is { day: string; value: number } => point.value !== null)
    .sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0))
  const anchorRow = valid.at(-1)
  if (anchorRow === undefined) return []
  const byDay = new Map(points.map(point => [point.day, point.value]))
  const anchor = Date.parse(`${anchorRow.day}T00:00:00Z`)
  if (Number.isNaN(anchor)) return []
  const days = Array.from({ length: 30 }, (_, index) =>
    new Date(anchor - (29 - index) * 86_400_000).toISOString().slice(0, 10))
  return days.map(day => ({ day, value: byDay.get(day) ?? null }))
}

/**
 * 作品趋势点 → 7 天窗口折线日行（窗口锚点 = 最后有效点；发布前不画、缺失
 * 断线，不补零）。
 * @param points - work.trend 趋势点。
 * @returns 7 行折线数据。
 */
export function workTrendRows(points: readonly TrendPoint[]): LineRow[] {
  const valid = points
    .filter((point): point is { day: string; value: number } => point.value !== null)
    .sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0))
  const anchorRow = valid.at(-1)
  if (anchorRow === undefined) return []
  const byDay = new Map(points.map(point => [point.day, point.value]))
  const anchor = Date.parse(`${anchorRow.day}T00:00:00Z`)
  if (Number.isNaN(anchor)) return []
  const days = Array.from({ length: 7 }, (_, index) =>
    new Date(anchor - (6 - index) * 86_400_000).toISOString().slice(0, 10))
  return days.map(day => ({ day, value: byDay.get(day) ?? null }))
}

/**
 * 实测容器宽度（旧插件 useMeasuredWidth 同构）：ResizeObserver 跟随容器宽度，
 * 忽略塌缩态（隐藏/折叠时的 0 宽）；无 ResizeObserver 的环境保持回退宽度。
 * SVG 按实测像素绘制，刻度与徽标字号不随容器缩放。
 * @param fallbackWidth - 首帧与不可测环境的宽度。
 * @returns 挂到容器上的 ref 回调与当前实测宽度。
 */
export function useMeasuredWidth(fallbackWidth: number): [(node: HTMLDivElement | null) => void, number] {
  const [node, setNode] = useState<HTMLDivElement | null>(null)
  const [width, setWidth] = useState(fallbackWidth)
  useEffect(() => {
    if (node === null || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(entries => {
      const entry = entries[0]
      const nextWidth = entry === undefined ? 0 : Math.round(entry.contentRect.width)
      if (nextWidth >= 200) setWidth(nextWidth)
    })
    observer.observe(node)
    return () => { observer.disconnect() }
  }, [node])
  return [setNode, width]
}
