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

  it('多点小跨度：5 档整数等步覆盖数据（1490–1500 → 步长 5）', () => {
    const rows: LineRow[] = [
      { day: '2026-11-28', value: 1490 },
      { day: '2026-11-29', value: null },
      { day: '2026-11-30', value: 1500 },
    ]
    const { container } = render(<LineTrendChart rows={rows} seriesLabel='Fans' localeTag='en' emptyText='empty' singleHint='hint' />)
    // 万级以下轴标签沿用 kit 原口径（无分组整数），关键约束是整数、等步、5 档。
    expect(tickTexts(container)).toEqual(['1490', '1495', '1500', '1505', '1510'])
  })

  it('大数值大跨度：compact 标签口径保持（≥ 万级仍走 locale compact）', () => {
    const rows: LineRow[] = [
      { day: '2026-11-28', value: 0 },
      { day: '2026-11-29', value: null },
      { day: '2026-11-30', value: 50_000 },
    ]
    const { container } = render(<LineTrendChart rows={rows} seriesLabel='Views' localeTag='en' emptyText='empty' singleHint='hint' />)
    expect(tickTexts(container)).toContain('20K')
  })

  it('多点下界不对齐步长：4 步盖不住上界时步长升档（50–8050 → 5000，范围 0–20000），最小值点不落到横轴以下', () => {
    const rows: LineRow[] = [
      { day: '2026-11-28', value: 50 },
      { day: '2026-11-29', value: 8050 },
    ]
    const { container } = render(<LineTrendChart rows={rows} seriesLabel='Views' localeTag='en' emptyText='empty' singleHint='hint' />)
    expect(tickTexts(container)).toEqual(['0', '5000', '10K', '15K', '20K'])
  })

  it.each([
    [50, 8050],
    [1900, 9900],
    [1, 20_001],
    [-39, 4],
    [1048, 1048],
    [0, 0],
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
