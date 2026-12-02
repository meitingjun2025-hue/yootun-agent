/**
 * 小红书百分比图表 client 测试（1201 单 B 修正；jsdom）：ShareDonut 的图例
 * 百分比格式（四舍五入 / <1% / 0 跳过）、接口色合法性（合法 #RRGGBB 用接口
 * 色，否则按序语义色）、role=img 汇总 aria；ShareColumns 柱顶百分比无个数；
 * ShareBars 行尾百分比与条长比例。
 */
// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { ShareBars, ShareColumns, ShareDonut, type ShareSlice } from '../../src/client/share-charts.tsx'

afterEach(() => {
  cleanup()
})

const aria = (title: string, share: string): string => `${title}：占比 ${share}`

describe('ShareDonut（占比圆环 + 图例百分比）', () => {
  const slices: ShareSlice[] = [
    { key: 'home', label: '首页推荐', share: 95.9 },
    { key: 'search', label: '搜索', share: 0.1 },
    { key: 'other', label: '其他来源', share: 2.7, color: '#FF2442' },
  ]

  it('图例只显示名称 + 取整百分比；0.1% 显示 <1%；合计 aria 汇总', () => {
    render(<ShareDonut slices={slices} title='观看来源' aria={aria} />)
    expect(screen.getByText('首页推荐 96%')).not.toBeNull()
    expect(screen.getByText('搜索 <1%')).not.toBeNull()
    expect(screen.getByText('其他来源 3%')).not.toBeNull()
    expect(screen.getByRole('img', { name: '观看来源：占比 99%' })).not.toBeNull()
    // 图例是 ul 列表（键盘等价明细）。
    expect(screen.getByRole('list')).not.toBeNull()
  })

  it('share 0 的行不渲染（图例与合计一致）', () => {
    render(
      <ShareDonut
        slices={[{ key: 'a', label: '甲', share: 40 }, { key: 'b', label: '乙', share: 0 }]}
        title='来源'
        aria={aria}
      />,
    )
    expect(screen.getByText('甲 40%')).not.toBeNull()
    expect(screen.queryByText('乙 0%')).toBeNull()
    expect(screen.getByRole('img', { name: '来源：占比 40%' })).not.toBeNull()
  })

  it('合法 #RRGGBB 用接口色（环段 stroke + 图例色点），非法与缺失按序取语义色', () => {
    const { container } = render(
      <ShareDonut
        slices={[
          { key: 'a', label: '甲', share: 50, color: '#FF2442' },
          { key: 'b', label: '乙', share: 30, color: 'red' },
          { key: 'c', label: '丙', share: 20 },
        ]}
        title='来源'
        aria={aria}
      />,
    )
    // CSS module 类名带 hash 前缀，按子串匹配。
    const circles = container.querySelectorAll('svg circle[class*="shareDonutSlice"]')
    expect(circles).toHaveLength(3)
    expect(circles[0]?.getAttribute('stroke')).toBe('#FF2442')
    expect(circles[1]?.getAttribute('stroke')).toBe('var(--yt-chart-2)')
    expect(circles[2]?.getAttribute('stroke')).toBe('var(--yt-chart-3)')
    const dots = container.querySelectorAll('span[class*="shareDot"]')
    expect(dots).toHaveLength(3)
    // jsdom 把 hex 色归一为 rgb()。
    expect((dots[0] as HTMLElement).style.background).toBe('rgb(255, 36, 66)')
    expect((dots[1] as HTMLElement).style.background).toBe('var(--yt-chart-2)')
  })

  it('全部 share 为 0 时渲染 null（空态由上层承担）', () => {
    const { container } = render(
      <ShareDonut slices={[{ key: 'a', label: '甲', share: 0 }]} title='来源' aria={aria} />,
    )
    expect(container.firstElementChild).toBeNull()
  })
})

describe('ShareColumns（年龄柱状，柱顶百分比）', () => {
  it('柱顶百分比、柱下只有年龄段标签，无个数行', () => {
    render(
      <ShareColumns
        slices={[{ key: 'a', label: '25-34', share: 56 }, { key: 'b', label: '18-24', share: 25 }]}
        aria={aria}
      />,
    )
    expect(screen.getByText('56%')).not.toBeNull()
    expect(screen.getByText('25%')).not.toBeNull()
    expect(screen.getByText('25-34')).not.toBeNull()
    // 柱下不再有 kit ColumnChart 的人数行（56 / 25 裸数字不出现）。
    expect(screen.queryByText(/^56$/u)).toBeNull()
    expect(screen.queryByText(/^25$/u)).toBeNull()
    expect(screen.getByLabelText('25-34：占比 56%')).not.toBeNull()
    expect(screen.getByLabelText('18-24：占比 25%')).not.toBeNull()
  })

  it('share 0 的档不渲染；全 0 渲染 null', () => {
    const { container } = render(
      <ShareColumns
        slices={[{ key: 'a', label: '25-34', share: 56 }, { key: 'b', label: '18-24', share: 0 }]}
        aria={aria}
      />,
    )
    expect(screen.getByText('25-34')).not.toBeNull()
    expect(screen.queryByText('18-24')).toBeNull()
    expect(container.querySelectorAll('li[class*="shareColumn"]')).toHaveLength(1)
    const empty = render(<ShareColumns slices={[{ key: 'a', label: '25-34', share: 0 }]} aria={aria} />)
    expect(empty.container.firstElementChild).toBeNull()
  })
})

describe('ShareBars（城市 / 兴趣横条，行尾百分比）', () => {
  it('条长按占比相对最大行，行尾百分比', () => {
    const { container } = render(
      <ShareBars
        slices={[{ key: 'gz', label: '广州', share: 11 }, { key: 'sh', label: '上海', share: 55 }]}
        aria={aria}
      />,
    )
    expect(screen.getByText('广州')).not.toBeNull()
    expect(screen.getByText('11%')).not.toBeNull()
    expect(screen.getByText('55%')).not.toBeNull()
    expect(screen.getByLabelText('广州：占比 11%')).not.toBeNull()
    const fills = container.querySelectorAll('span[class*="shareBarFill"]')
    expect(fills).toHaveLength(2)
    expect((fills[0] as HTMLElement).style.width).toBe('20%')
    expect((fills[1] as HTMLElement).style.width).toBe('100%')
  })

  it('显式 max 作为条长基准；share 0 的行不渲染', () => {
    const { container } = render(
      <ShareBars
        slices={[{ key: 'gz', label: '广州', share: 11 }, { key: 'xx', label: '零值', share: 0 }]}
        max={22}
        aria={aria}
      />,
    )
    expect(screen.queryByText('零值')).toBeNull()
    expect((container.querySelector('span[class*="shareBarFill"]') as HTMLElement).style.width).toBe('50%')
  })
})
