/** LineTrendChart 与窗口行生成、实测宽度 hook（jsdom）。 */
// @vitest-environment jsdom
import type { ReactNode } from 'react'
import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { LineTrendChart, useMeasuredWidth, workTrendRows, accountTrendRows, type LineRow } from '../src/line-trend.tsx'

function Probe({ onProbe }: { onProbe: (node: HTMLDivElement | null, width: number) => void }): ReactNode {
  const [setNode, width] = useMeasuredWidth(640)
  return (
    <div ref={node => { setNode(node); onProbe(node, width) }} />
  )
}

describe('LineTrendChart', () => {
  it('空态：全部行缺失时只渲染空态文案，不画 SVG', () => {
    const { container } = render(
      <LineTrendChart rows={[{ day: '2026-11-28', value: null }]} seriesLabel='Impressions' localeTag='en' emptyText='no trend yet' singleHint='hint' />,
    )
    expect(screen.getByText('no trend yet')).not.toBeNull()
    expect(container.querySelector('svg')).toBeNull()
  })

  it('渲染轴刻度、点与逐日聚焦热区；单点给提示 role=status', () => {
    render(
      <LineTrendChart
        rows={[{ day: '2026-11-28', value: 12 }]}
        seriesLabel='Impressions'
        localeTag='en'
        emptyText='empty'
        singleHint='collect more days for a trend'
      />,
    )
    expect(screen.getByRole('status').textContent).toBe('collect more days for a trend')
    expect(document.querySelector('svg')).not.toBeNull()
    expect(screen.getByRole('button', { name: '2026-11-28 Impressions 12' })).not.toBeNull()
  })

  it('缺失日不画点；aria 文案对缺失值给 —', () => {
    const rows: LineRow[] = [
      { day: '2026-11-28', value: 4 },
      { day: '2026-11-29', value: null },
      { day: '2026-11-30', value: 6 },
    ]
    render(<LineTrendChart rows={rows} seriesLabel='Views' localeTag='en' emptyText='empty' singleHint='hint' />)
    expect(screen.getByRole('button', { name: '2026-11-29 Views —' })).not.toBeNull()
    expect(screen.getByRole('button', { name: '2026-11-30 Views 6' })).not.toBeNull()
  })
})

describe('LineTrendChart 空位行与 y 轴整数刻度', () => {
  /** svg 里的 y 轴刻度文本（排除含「-」的 MM-DD 日标签）。 */
  const tickTexts = (container: HTMLElement): string[] =>
    Array.from(container.querySelectorAll('svg text'))
      .map(node => node.textContent ?? '')
      .filter(text => !text.includes('-'))
  /** 水平网格线的 y 范围：首条 = 顶刻度位，末条 = 底刻度位（与横轴重合）。 */
  const tickRange = (container: HTMLElement): { top: number; bottom: number } => {
    const ys = Array.from(container.querySelectorAll('svg line'))
      .filter(node => node.getAttribute('x1') !== node.getAttribute('x2'))
      .map(node => Number(node.getAttribute('y1')))
    return { top: Math.min(...ys), bottom: Math.max(...ys) }
  }

  it('emptySlot 行只占横轴位：无点、无热区、无 x 轴标签；有效行照常渲染', () => {
    const rows: LineRow[] = [
      { day: '', value: null, emptySlot: true },
      { day: '', value: null, emptySlot: true },
      { day: '2026-11-28', value: 4 },
      { day: '2026-11-29', value: null },
      { day: '2026-11-30', value: 6 },
    ]
    const { container } = render(<LineTrendChart rows={rows} seriesLabel='Views' localeTag='en' emptyText='empty' singleHint='hint' />)
    // 热区只有 3 个（两个空位行不渲染按钮）；点只有 2 个（缺失日也不画）。
    expect(container.querySelectorAll('button')).toHaveLength(3)
    expect(container.querySelectorAll('circle')).toHaveLength(2)
    // x 轴日标签只有 3 个真实日（空位行不产标签）。
    const dayLabels = Array.from(container.querySelectorAll('svg text'))
      .map(node => node.textContent ?? '')
      .filter(text => text.includes('-'))
    expect(dayLabels).toEqual(['11-28', '11-29', '11-30'])
    // 相邻有效点跨空位/缺失日照常连段（不因空位中断整条线）。
    expect(container.querySelector('path')).not.toBeNull()
  })

  it('全空位行呈空态文案（空位不算有效点）', () => {
    const rows: LineRow[] = [
      { day: '', value: null, emptySlot: true },
      { day: '', value: null, emptySlot: true },
    ]
    const { container } = render(<LineTrendChart rows={rows} seriesLabel='Views' localeTag='en' emptyText='no trend yet' singleHint='hint' />)
    expect(container.textContent).toBe('no trend yet')
    expect(container.querySelector('svg')).toBeNull()
  })

  it('单点 y 轴：5 档整数、互不重复、包含该值（不再出现 ±1 五等分的小数档）', () => {
    const { container } = render(
      <LineTrendChart rows={[{ day: '2026-11-29', value: 1048 }]} seriesLabel='Fans' localeTag='en' emptyText='empty' singleHint='hint' />,
    )
    const ticks = tickTexts(container)
    expect(ticks).toHaveLength(5)
    expect(new Set(ticks).size).toBe(5)
    expect(ticks).toContain('1,048')
    for (const tick of ticks) expect(tick).toMatch(/^-?[\d,]+$/u)
  })

  it('多点：纵轴范围取数据最小值–最大值（折线占满绘图区），5 档等步', () => {
    const rows: LineRow[] = [
      { day: '2026-11-28', value: 1490 },
      { day: '2026-11-29', value: null },
      { day: '2026-11-30', value: 1510 },
    ]
    const { container } = render(<LineTrendChart rows={rows} seriesLabel='Fans' localeTag='en' emptyText='empty' singleHint='hint' />)
    // 万级以下轴标签沿用 kit 原口径（无分组整数）。
    expect(tickTexts(container)).toEqual(['1490', '1495', '1500', '1505', '1510'])
  })

  it('大数值大跨度：compact 标签口径保持（≥ 万级仍走 locale compact）', () => {
    const rows: LineRow[] = [
      { day: '2026-11-28', value: 0 },
      { day: '2026-11-29', value: null },
      { day: '2026-11-30', value: 50_000 },
    ]
    const { container } = render(<LineTrendChart rows={rows} seriesLabel='Views' localeTag='en' emptyText='empty' singleHint='hint' />)
    expect(tickTexts(container)).toEqual(['0', '12.5K', '25K', '37.5K', '50K'])
  })

  it('大数值小跨度：紧凑标签区分不了相邻刻度时全部改用完整数字，标签列随宽度加宽（单点 142,939）', () => {
    const { container } = render(
      <LineTrendChart rows={[{ day: '2026-11-30', value: 142_939 }]} seriesLabel='Fans' localeTag='en' emptyText='empty' singleHint='hint' />,
    )
    const ticks = [...container.querySelectorAll('svg text')].filter(node => !(node.textContent ?? '').includes('-'))
    expect(ticks.map(node => node.textContent)).toEqual(['142,937', '142,938', '142,939', '142,940', '142,941'])
    // 7 字符标签：列宽 6 × 8 + 4 + 6 = 58，标签右端锚在 58 - 8 = 50，左端不被 SVG 裁切。
    expect(Number(ticks[0]?.getAttribute('x'))).toBe(50)
    expect(container.querySelector('svg line')?.getAttribute('x1')).toBe('58')
  })

  it('长标签列宽：9 位整数标签（123,456,787）列宽 86，左端留有余量', () => {
    const { container } = render(
      <LineTrendChart rows={[{ day: '2026-11-30', value: 123_456_789 }]} seriesLabel='Views' localeTag='en' emptyText='empty' singleHint='hint' />,
    )
    const ticks = [...container.querySelectorAll('svg g > text')].map(node => node.textContent)
    expect(ticks).toEqual(['123,456,787', '123,456,788', '123,456,789', '123,456,790', '123,456,791'])
    // 9 位数字 + 2 个千分位：9 × 8 + 2 × 4 + 6 = 86。
    expect(container.querySelector('svg line')?.getAttribute('x1')).toBe('86')
  })

  it('单点负值与非整数：以取整后的值居中取 5 档整数（-3 → -5..-1；1047.5 → 1046..1050）', () => {
    const negative = render(
      <LineTrendChart rows={[{ day: '2026-11-30', value: -3 }]} seriesLabel='Net fans' localeTag='en' emptyText='empty' singleHint='hint' />,
    )
    expect([...negative.container.querySelectorAll('svg g > text')].map(node => node.textContent)).toEqual(['-5', '-4', '-3', '-2', '-1'])
    const fraction = render(
      <LineTrendChart rows={[{ day: '2026-11-30', value: 1047.5 }]} seriesLabel='Fans' localeTag='en' emptyText='empty' singleHint='hint' />,
    )
    expect(tickTexts(fraction.container)).toEqual(['1,046', '1,047', '1,048', '1,049', '1,050'])
  })

  it('大数值中跨度（多日粉丝）：5 档紧凑标签全折成同一值时改用完整数字（142,900–142,940）', () => {
    const rows: LineRow[] = [
      { day: '2026-11-28', value: 142_900 },
      { day: '2026-11-29', value: null },
      { day: '2026-11-30', value: 142_940 },
    ]
    const { container } = render(<LineTrendChart rows={rows} seriesLabel='Fans' localeTag='en' emptyText='empty' singleHint='hint' />)
    expect(tickTexts(container)).toEqual(['142,900', '142,910', '142,920', '142,930', '142,940'])
  })

  it('紧凑标签区分不了相邻刻度（zh 的 10,000 与 10,300 都折成 1万）时改用完整数字', () => {
    const rows: LineRow[] = [
      { day: '2026-11-28', value: 9400 },
      { day: '2026-11-29', value: null },
      { day: '2026-11-30', value: 10_600 },
    ]
    const zh = render(<LineTrendChart rows={rows} seriesLabel='Fans' localeTag='zh-CN' emptyText='empty' singleHint='hint' />)
    expect(tickTexts(zh.container)).toEqual(['9,400', '9,700', '10,000', '10,300', '10,600'])
    // en 的 K 档保留 1 位小数即可区分相邻刻度，照旧用紧凑写法。
    const en = render(<LineTrendChart rows={rows} seriesLabel='Fans' localeTag='en' emptyText='empty' singleHint='hint' />)
    expect(tickTexts(en.container)).toEqual(['9400', '9700', '10K', '10.3K', '10.6K'])
  })

  it('常规场景标签列宽不变：紧凑标签可精确区分时刻度与列宽照旧（0–10,900，zh）', () => {
    const rows: LineRow[] = [
      { day: '2026-11-28', value: 0 },
      { day: '2026-11-29', value: null },
      { day: '2026-11-30', value: 10_900 },
    ]
    const { container } = render(<LineTrendChart rows={rows} seriesLabel='Views' localeTag='zh-CN' emptyText='empty' singleHint='hint' />)
    expect(tickTexts(container)).toEqual(['0', '2725', '5450', '8175', '1.1万'])
    expect(container.querySelector('svg line')?.getAttribute('x1')).toBe('46')
  })

  it('多点纵轴贴合数据：最小值点落在最底档、最大值点落在最顶档（50–8050）', () => {
    const rows: LineRow[] = [
      { day: '2026-11-28', value: 50 },
      { day: '2026-11-29', value: 8050 },
    ]
    const { container } = render(<LineTrendChart rows={rows} seriesLabel='Views' localeTag='en' emptyText='empty' singleHint='hint' />)
    expect(tickTexts(container)).toEqual(['50', '2050', '4050', '6050', '8050'])
    const { top, bottom } = tickRange(container)
    const dotYs = Array.from(container.querySelectorAll('svg circle')).map(node => Number(node.getAttribute('cy'))).sort((a, b) => a - b)
    expect(dotYs[0]).toBeCloseTo(top, 1)
    expect(dotYs[1]).toBeCloseTo(bottom, 1)
  })

  it.each([
    [50, 8050],
    [1900, 9900],
    [1, 20_001],
    [-39, 4],
    [1048, 1048],
    [0, 0],
    [-3, -3],
    [1047.5, 1047.5],
  ])('数据点全部落在 y 轴刻度范围内（%j–%j）', (low, high) => {
    const rows: LineRow[] = [
      { day: '2026-11-28', value: low },
      { day: '2026-11-29', value: high },
    ]
    const { container } = render(<LineTrendChart rows={rows} seriesLabel='Views' localeTag='en' emptyText='empty' singleHint='hint' />)
    const { top, bottom } = tickRange(container)
    const dotYs = Array.from(container.querySelectorAll('svg circle')).map(node => Number(node.getAttribute('cy')))
    expect(dotYs).toHaveLength(2)
    for (const cy of dotYs) {
      expect(cy).toBeGreaterThanOrEqual(top - 0.05)
      expect(cy).toBeLessThanOrEqual(bottom + 0.05)
    }
  })
})

describe('workTrendRows / accountTrendRows', () => {
  it('workTrendRows：7 行窗口锚定最后有效点；窗口内缺失日 null；无有效点为空', () => {
    const rows = workTrendRows([{ day: '2026-11-28', value: 4 }, { day: '2026-11-30', value: 6 }])
    expect(rows).toHaveLength(7)
    expect(rows[0]?.day).toBe('2026-11-24')
    expect(rows[1]?.value).toBeNull()
    expect(rows.at(-1)?.day).toBe('2026-11-30')
    expect(rows.at(-1)?.value).toBe(6)
    expect(workTrendRows([{ day: 'x', value: null }])).toHaveLength(0)
  })

  it('accountTrendRows：30 行窗口；窗口外历史日丢弃', () => {
    const rows = accountTrendRows([
      { day: '2026-11-01', value: 1 },
      { day: '2026-11-05', value: null },
      { day: '2026-11-30', value: 9 },
    ])
    expect(rows).toHaveLength(30)
    expect(rows[0]?.day).toBe('2026-11-01')
    expect(rows[4]?.value).toBeNull()
    expect(rows.at(-1)?.value).toBe(9)
  })
})

describe('useMeasuredWidth', () => {
  it('无 ResizeObserver 触发时保持回退宽度并挂载节点', () => {
    let probedNode: HTMLDivElement | null = null
    let probedWidth = 0
    render(<Probe onProbe={(node, width) => { probedNode = node; probedWidth = width }} />)
    expect(probedNode).not.toBeNull()
    expect(probedWidth).toBe(640)
  })
})
