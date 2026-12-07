/**
 * 状态行时间展示契约：固定 Asia/Shanghai，避免宿主时区改变页面文案。
 * 运行：`pnpm --filter @yootun/dsh-sysmgmt-workbench test`（vitest 段）。
 */
// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { syncedTimeText } from '../../src/client/format.ts'

describe('syncedTimeText', () => {
  it('formats a fixed ISO instant as Asia/Shanghai MM-DD HH:mm', () => {
    expect(syncedTimeText('2026-12-07T06:32:00Z')).toBe('12-07 14:32')
    expect(syncedTimeText('2026-12-07T18:31:00Z')).toBe('12-08 02:31')
  })

  it('keeps missing or invalid timestamps as an explicit placeholder', () => {
    expect(syncedTimeText(null)).toBe('—')
    expect(syncedTimeText('not-a-date')).toBe('—')
  })
})
