/**
 * 作品详情读取器测试（1201 xhs-work-detail-ingest §2 + 弹层重做单 B；schema
 * 投影纯函数）：work.detail 的 kpi/fans/audience/capturedAt 投影（缺块 null、
 * 块内缺失逐键 null、画像条目收敛为百分比切片）、work.viewTrend 的 points 投
 * 影与空态。
 */
import { describe, expect, it } from 'vitest'
import { readWorkDetailFresh, readWorkViewTrend } from '../../src/client/schema.ts'

describe('readWorkDetailFresh（work.detail 投影）', () => {
  it('完整块逐键收敛；viewSource info / color 直通；画像条目收敛为百分比切片（title/value/color）', () => {
    const detail = readWorkDetailFresh({
      status: 'ready',
      data: {
        kpi: { impCount: 89972, viewCount: 19462, interactionCount: 697, viewTimeAvgS: 32, coverClickRatePct: 22.6, fullViewRatePct: 0 },
        fans: { interactionRateWithFans: 55.6, viewTimeAvgWithFans: 24 },
        audience: {
          viewSource: [
            { sourceType: 1, title: '首页推荐', valuePct: 88.3, color: '#FF2442', info: { impCount: 1961 } },
            { sourceType: 99, title: '其他来源', valuePct: 10.7, info: null },
          ],
          gender: [{ color: '#3D8AF5', title: '男性', value: 66 }],
          age: null,
          city: [{ color: '#FF2442', title: '海外', value: 26 }],
          interest: null,
          sourceUpdatedAt: '2026-12-01T00:00:00.000Z',
        },
        capturedAt: '2026-12-01T10:00:00.000Z',
      },
    })
    expect(detail.kpi?.impCount).toBe(89972)
    expect(detail.kpi?.interactionCount).toBe(697)
    expect(detail.kpi?.likeCount).toBeNull()
    expect(detail.fans?.interactionRateWithFans).toBe(55.6)
    expect(detail.fans?.impRateWithFans).toBeNull()
    expect(detail.audience?.viewSource).toHaveLength(2)
    expect(detail.audience?.viewSource[0]?.info).toEqual({ impCount: 1961 })
    expect(detail.audience?.viewSource[0]?.color).toBe('#FF2442')
    expect(detail.audience?.viewSource[1]?.info).toBeNull()
    expect(detail.audience?.viewSource[1]?.color).toBeNull()
    expect(detail.audience?.gender).toEqual([{ key: '男性', label: '男性', share: 66, color: '#3D8AF5' }])
    expect(detail.audience?.city).toEqual([{ key: '海外', label: '海外', share: 26, color: '#FF2442' }])
    expect(detail.audience?.age).toBeNull()
    expect(detail.audience?.sourceUpdatedAt).toBe('2026-12-01T00:00:00.000Z')
    expect(detail.capturedAt).toBe('2026-12-01T10:00:00.000Z')
  })

  it('画像条目缺失 title / value 时丢弃该行，全空分布保留 null', () => {
    const detail = readWorkDetailFresh({
      status: 'ready',
      data: {
        audience: {
          gender: [{ title: '男性', value: 66 }, { color: '#FF2442' }, { title: null, value: 1 }, { title: '女性', value: '34' }],
        },
      },
    })
    expect(detail.audience?.gender).toEqual([
      { key: '男性', label: '男性', share: 66, color: null },
      { key: '女性', label: '女性', share: 34, color: null },
    ])
  })

  it('尚未采到的空态：kpi/fans/audience 为 null 不造空壳', () => {
    const detail = readWorkDetailFresh({ status: 'ready', data: { kpi: null, fans: null, audience: null, capturedAt: null } })
    expect(detail.kpi).toBeNull()
    expect(detail.fans).toBeNull()
    expect(detail.audience).toBeNull()
    expect(detail.capturedAt).toBeNull()
  })

  it('data 信封缺失时整体空投影', () => {
    const detail = readWorkDetailFresh({ status: 'error', reason: 'WORK_NOT_FOUND' })
    expect(detail.kpi).toBeNull()
    expect(detail.audience).toBeNull()
  })
})

describe('readWorkViewTrend（work.viewTrend 投影）', () => {
  it('points 逐点投影（day/viewCount 缺失 null 不造 0）', () => {
    const trend = readWorkViewTrend({
      status: 'ready',
      data: { points: [{ day: '2026-11-01', viewCount: 834 }, { day: null, viewCount: null }, {}] },
    })
    expect(trend).toEqual([
      { day: '2026-11-01', viewCount: 834 },
      { day: null, viewCount: null },
      { day: null, viewCount: null },
    ])
  })

  it('空态与信封缺失返回空数组', () => {
    expect(readWorkViewTrend({ status: 'ready', data: { points: [] } })).toEqual([])
    expect(readWorkViewTrend({ status: 'error', reason: 'WORK_NOT_FOUND' })).toEqual([])
  })
})
