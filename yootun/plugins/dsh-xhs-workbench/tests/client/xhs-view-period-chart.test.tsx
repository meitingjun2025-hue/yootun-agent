/**
 * 观看时段图 client 测试（jsdom）：小时档按钮只对应接口下发的档位、柱高相对
 * 纵轴峰值、纵轴峰值向上取整、观看为 0 的档位保留、聚焦显示提示、整图 aria 汇总。
 */
// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { ViewPeriodChart, viewPeriodAxisTop } from '../../src/client/view-period-chart.tsx'
import { en, type XhsLocaleKey } from '../../src/client/locales.ts'
import type { XhsViewPeriodSlot } from '../../src/client/schema.ts'

afterEach(() => {
  cleanup()
})

const t = (key: XhsLocaleKey, values?: Record<string, string | number>): string => {
  const text = en[key] ?? key
  if (values === undefined) return text
  return text.replace(/\{(\w+)\}/gu, (_match, token: string) => String(values[token] ?? `{${token}}`))
}

const renderChart = (periods: XhsViewPeriodSlot[]): void => {
  render(<ViewPeriodChart periods={periods} t={t} localeTag='en' />)
}

const slotButton = (start: string, end: string, count: string): HTMLElement => screen.getByRole('button', { name: t('overview.viewPeriod.slotAria', { start, end, count }) })

describe('viewPeriodAxisTop（纵轴峰值）', () => {
  it('向上取整到 1 / 2 / 5 × 10^n；无观看时取 1', () => {
    expect(viewPeriodAxisTop(0)).toBe(1)
    expect(viewPeriodAxisTop(1)).toBe(1)
    expect(viewPeriodAxisTop(335)).toBe(500)
    expect(viewPeriodAxisTop(900)).toBe(1000)
    expect(viewPeriodAxisTop(1200)).toBe(2000)
    expect(viewPeriodAxisTop(5000)).toBe(5000)
    expect(viewPeriodAxisTop(5001)).toBe(10000)
  })
})

describe('ViewPeriodChart（24 小时档柱状分布）', () => {
  const periods: XhsViewPeriodSlot[] = [
    { startHour: 0, endHour: 1, viewCount: 300 },
    { startHour: 2, endHour: 3, viewCount: 335 },
    { startHour: 21, endHour: 22, viewCount: 900 },
  ]

  it('只有接口下发的档位可聚焦并带「区间 + 次数」aria；整图 aria 汇总次数', () => {
    renderChart(periods)
    expect(slotButton('00:00', '01:00', '300')).not.toBeNull()
    expect(slotButton('02:00', '03:00', '335')).not.toBeNull()
    expect(slotButton('21:00', '22:00', '900')).not.toBeNull()
    expect(screen.getAllByRole('button')).toHaveLength(3)
    expect(screen.getByRole('group', { name: t('overview.viewPeriod.aria', { count: '1,535' }) })).not.toBeNull()
    // 横轴 00:00 至 24:00，纵轴 0 / 峰值一半 / 峰值。
    for (const label of ['00:00', '06:00', '12:00', '18:00', '24:00', '0', '500', '1,000']) {
      expect(screen.getByText(label)).not.toBeNull()
    }
  })

  it('柱高相对纵轴峰值：900 为峰值 1000 → 300 为 30%、335 为 33.5%', () => {
    renderChart(periods)
    const bar = (button: HTMLElement): HTMLElement | null => button.querySelector<HTMLElement>('[class*="viewPeriodBar"]')
    expect(bar(slotButton('00:00', '01:00', '300'))?.style.height).toBe('30%')
    expect(bar(slotButton('02:00', '03:00', '335'))?.style.height).toBe('33.5%')
    expect(bar(slotButton('21:00', '22:00', '900'))?.style.height).toBe('90%')
  })

  it('半量刻度只在整数时显示：峰值 5 不出 2.5，只标峰值与 0', () => {
    renderChart([{ startHour: 3, endHour: 4, viewCount: 3 }])
    expect(screen.getByText('5')).not.toBeNull()
    expect(screen.getByText('0')).not.toBeNull()
    expect(screen.queryByText('2.5')).toBeNull()
  })

  it('半量刻度只在整数时显示：峰值 1 不出 0.5，只标峰值与 0', () => {
    renderChart([{ startHour: 3, endHour: 4, viewCount: 1 }])
    expect(screen.getByText('1')).not.toBeNull()
    expect(screen.getByText('0')).not.toBeNull()
    expect(screen.queryByText('0.5')).toBeNull()
  })

  it('观看为 0 的档位仍可聚焦（次数 0），柱高 0 不产生 NaN', () => {
    renderChart([{ startHour: 5, endHour: 6, viewCount: 0 }])
    const button = slotButton('05:00', '06:00', '0')
    expect(button.querySelector<HTMLElement>('[class*="viewPeriodBar"]')?.style.height).toBe('0%')
    expect(screen.getByRole('group', { name: t('overview.viewPeriod.aria', { count: '0' }) })).not.toBeNull()
  })

  it('聚焦某档显示「区间 + 观看次数」提示，失焦后消失', async () => {
    renderChart(periods)
    expect(screen.queryByText('02:00-03:00')).toBeNull()
    fireEvent.focus(slotButton('02:00', '03:00', '335'))
    expect(await screen.findByText('02:00-03:00')).not.toBeNull()
    expect(await screen.findByText('335')).not.toBeNull()
    fireEvent.blur(slotButton('02:00', '03:00', '335'))
    await waitFor(() => expect(screen.queryByText('02:00-03:00')).toBeNull())
  })

  it('无小时档时不渲染任何可聚焦元素，整图 aria 次数为 0', () => {
    renderChart([])
    expect(screen.queryByRole('button')).toBeNull()
    expect(screen.getByRole('group', { name: t('overview.viewPeriod.aria', { count: '0' }) })).not.toBeNull()
  })
})
