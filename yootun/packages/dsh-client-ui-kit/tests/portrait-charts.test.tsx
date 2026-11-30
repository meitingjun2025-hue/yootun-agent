/** DonutChart / ColumnChart / RankBars 渲染与键盘等价明细（jsdom）。 */
// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { ColumnChart, DonutChart, RankBars, type PortraitSlice } from '../src/portrait-charts.tsx'

afterEach(cleanup)

const slices: PortraitSlice[] = [
  { key: 'f', label: '女', count: 60 },
  { key: 'm', label: '男', count: 40 },
]

const aria = (title: string, count: number): string => `${title}：共 ${count} 人`
const barAria = (name: string, count: number, share: number): string => `${name}：${count} 人，占比 ${share}%`

describe('DonutChart', () => {
  it('中心总数与图例「名 人数 · 占比」即等价明细', () => {
    render(<DonutChart slices={slices} localeTag='en' totalLabel='fans' title='Gender' aria={aria} />)
    expect(screen.getByRole('img', { name: 'Gender：共 100 人' })).not.toBeNull()
    expect(screen.getByText('女 60 · 60%')).not.toBeNull()
    expect(screen.getByText('男 40 · 40%')).not.toBeNull()
    expect(document.querySelector('svg')).not.toBeNull()
  })

  it('全零分布：占比回退纯计数，不除零', () => {
    render(<DonutChart slices={[{ key: 'x', label: '未知', count: 0 }]} localeTag='en' totalLabel='fans' title='Gender' aria={aria} />)
    expect(screen.getByText('未知 0')).not.toBeNull()
  })

  it('未知编码行（unknow/unknown）走中性色档', () => {
    const { container } = render(
      <DonutChart
        slices={[{ key: 'unknow', label: '未知', count: 5 }, { key: 'f', label: '女', count: 5 }]}
        localeTag='en' totalLabel='fans' title='Gender' aria={aria}
      />,
    )
    const dots = container.querySelectorAll('span[aria-hidden="true"]')
    expect(dots[0]?.getAttribute('style')).toContain('--yt-chart-6')
  })
})

describe('ColumnChart', () => {
  it('柱顶百分比、柱下标签与完整 aria（人数 + 占比）', () => {
    render(<ColumnChart slices={slices} localeTag='en' aria={barAria} />)
    expect(screen.getByText('60%')).not.toBeNull()
    expect(screen.getByText('40%')).not.toBeNull()
    expect(screen.getByLabelText('女：60 人，占比 60%')).not.toBeNull()
    expect(screen.getByLabelText('男：40 人，占比 40%')).not.toBeNull()
  })

  it('全零分布：柱顶显示 — 且 aria 占比为 0', () => {
    render(<ColumnChart slices={[{ key: 'x', label: '未知', count: 0 }]} localeTag='en' aria={barAria} />)
    expect(screen.getByText('—')).not.toBeNull()
    expect(screen.getByLabelText('未知：0 人，占比 0%')).not.toBeNull()
  })
})

describe('RankBars', () => {
  it('行即明细：名 + 计数可见，aria 占比分母为调用方给的维度完整总数', () => {
    render(<RankBars slices={[slices[0] as PortraitSlice]} total={100} localeTag='en' aria={barAria} />)
    expect(screen.getByText('女')).not.toBeNull()
    expect(screen.getByText('60')).not.toBeNull()
    expect(screen.getByLabelText('女：60 人，占比 60%')).not.toBeNull()
  })

  it('维度完整总数为 0 时占比 0，不除零', () => {
    render(<RankBars slices={[{ key: 'x', label: '未知', count: 0 }]} total={0} localeTag='en' aria={barAria} />)
    expect(screen.getByLabelText('未知：0 人，占比 0%')).not.toBeNull()
  })
})
