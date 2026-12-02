/**
 * 观看时段图（账号级观众快照的 viewPeriods，对照小红书账号概览「观看时段」）：
 * 24 个小时档等宽柱状分布，柱高按观看次数相对纵轴峰值；横轴标 00:00 / 06:00 /
 * 12:00 / 18:00 / 24:00，纵轴 0 / 半量 / 峰值（半量仅整数时显示）；悬停或键盘
 * 聚焦某档显示「HH:00-HH:00 + 观看次数」提示。接口未下发的档位不出柱也不可聚焦（不造 0）；
 * 观看次数为 0 的档位出基线短柱。提示气泡用 kit ChartTooltip，绘图只用集中
 * `--yt-chart-*` 语义变量与文本 token。
 * @module
 */
import { useRef, useState, type ReactNode } from 'react'
import { ChartTooltip } from '@yootun/dsh-client-ui-kit'
import { formatCount, type Translate } from './format.ts'
import type { XhsViewPeriodSlot } from './schema.ts'
import css from './workbench.module.css'

/** 一天的小时档数（横轴固定 24 档，接口未下发的档位留空）。 */
const HOURS = 24

/** 小时 → 「HH:00」。 */
function hourLabel(hour: number): string {
  return `${String(hour).padStart(2, '0')}:00`
}

/** 档位区间文案「HH:00-HH:00」。 */
function slotLabel(slot: XhsViewPeriodSlot): string {
  return `${hourLabel(slot.startHour)}-${hourLabel(slot.endHour)}`
}

/** 纵轴峰值：向上取整到 1 / 2 / 5 × 10^n，使刻度可读；无观看时取 1（避免除零）。 */
export function viewPeriodAxisTop(max: number): number {
  if (!(max > 0)) return 1
  const unit = 10 ** Math.floor(Math.log10(max))
  const scaled = max / unit
  return (scaled <= 1 ? 1 : scaled <= 2 ? 2 : scaled <= 5 ? 5 : 10) * unit
}

/** 纵轴刻度：峰值 / 半量 / 0；半量非整数（峰值 1 或 5）时不出半量刻度。 */
function viewPeriodAxisTicks(top: number): number[] {
  const half = top / 2
  return Number.isInteger(half) ? [top, half, 0] : [top, 0]
}

interface ActiveSlot {
  slot: XhsViewPeriodSlot
  point: { x: number; y: number }
}

/**
 * 观看时段图。
 * @param props.periods - 小时档（读取器已按 startHour 升序并去重）。
 * @param props.t - 页面翻译函数。
 * @param props.localeTag - 计数格式化用的 locale。
 * @returns 横轴 24 档的柱状分布；提示气泡锚在被激活档的柱顶。
 */
export function ViewPeriodChart(props: { periods: readonly XhsViewPeriodSlot[]; t: Translate; localeTag: string }): ReactNode {
  const containerRef = useRef<HTMLDivElement>(null)
  const [active, setActive] = useState<ActiveSlot | null>(null)
  const top = viewPeriodAxisTop(props.periods.reduce((max, slot) => Math.max(max, slot.viewCount), 0))
  const total = props.periods.reduce((sum, slot) => sum + slot.viewCount, 0)
  const byStart = new Map(props.periods.map(slot => [slot.startHour, slot]))
  const slots = Array.from({ length: HOURS }, (_, hour) => byStart.get(hour) ?? null)
  const activate = (slot: XhsViewPeriodSlot) => (event: { currentTarget: HTMLElement }) => {
    const container = containerRef.current
    if (container === null) return
    const rect = event.currentTarget.getBoundingClientRect()
    const box = container.getBoundingClientRect()
    setActive({
      slot,
      point: {
        x: rect.left - box.left + rect.width / 2,
        y: rect.top - box.top + rect.height * (1 - slot.viewCount / top),
      },
    })
  }
  return (
    <div
      ref={containerRef}
      className={css.viewPeriodChart}
      role="group"
      aria-label={props.t('overview.viewPeriod.aria', { count: formatCount(total, props.localeTag) })}
    >
      <div className={css.viewPeriodAxis} aria-hidden="true">
        {viewPeriodAxisTicks(top).map(value => (
          <span key={value} className={css.viewPeriodAxisText}>{formatCount(value, props.localeTag)}</span>
        ))}
      </div>
      <div className={css.viewPeriodPlot}>
        {slots.map((slot, hour) => slot === null
          ? <span key={hour} className={css.viewPeriodSlot} />
          : (
            <button
              key={hour}
              type="button"
              className={css.viewPeriodSlot}
              aria-label={props.t('overview.viewPeriod.slotAria', {
                start: hourLabel(slot.startHour),
                end: hourLabel(slot.endHour),
                count: formatCount(slot.viewCount, props.localeTag),
              })}
              onMouseEnter={activate(slot)}
              onMouseLeave={() => { setActive(null) }}
              onFocus={activate(slot)}
              onBlur={() => { setActive(null) }}
            >
              <span className={css.viewPeriodBar} style={{ height: `${(slot.viewCount / top) * 100}%` }} />
            </button>
          ))}
      </div>
      <div className={css.viewPeriodHours} aria-hidden="true">
        {[0, 6, 12, 18, 24].map(hour => (
          <span key={hour} className={css.viewPeriodAxisText}>{hourLabel(hour)}</span>
        ))}
      </div>
      <ChartTooltip
        visible={active !== null}
        point={active?.point ?? { x: 0, y: 0 }}
        title={active === null ? '' : slotLabel(active.slot)}
        rows={active === null ? [] : [{ label: props.t('col.view'), value: formatCount(active.slot.viewCount, props.localeTag) }]}
        container={containerRef.current}
      />
    </div>
  )
}
