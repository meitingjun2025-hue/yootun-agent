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
