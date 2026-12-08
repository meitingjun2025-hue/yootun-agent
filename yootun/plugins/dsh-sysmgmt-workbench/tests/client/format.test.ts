/**
 * 状态行时间展示契约：固定 Asia/Shanghai，避免宿主时区改变页面文案。
 * 运行：`pnpm --filter @yootun/dsh-sysmgmt-workbench test`（vitest 段）。
 */
// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import {
  MEDIA_STATUSES, botPlatformLabel, isBotPlatform, isMediaStatus, jsonTreeLabels, mediaKindLabel,
  mediaOutputExpired, mediaStatusGroup, mediaStatusLabel, mediaStatusTone, mediaTimeText, syncedTimeText,
} from '../../src/client/format.ts'
import { testTranslate } from './support.ts'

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

describe('bot platform formatting', () => {
  it('recognizes the closed platform list and maps each known id', () => {
    expect(isBotPlatform('lark')).toBe(true)
    expect(isBotPlatform('wecom')).toBe(true)
    expect(isBotPlatform('weixin')).toBe(true)
    expect(isBotPlatform('matrix')).toBe(false)
    expect(botPlatformLabel(testTranslate, 'lark')).toBe('Lark')
    expect(botPlatformLabel(testTranslate, 'wecom')).toBe('WeCom')
    expect(botPlatformLabel(testTranslate, 'weixin')).toBe('Weixin')
  })
})

describe('media task formatting', () => {
  it('keeps the frozen seven-status order and recognizes exactly those statuses', () => {
    expect(MEDIA_STATUSES).toEqual(['queued', 'running', 'succeeded', 'failed', 'cancelled', 'expired', 'unknown'])
    for (const status of MEDIA_STATUSES) expect(isMediaStatus(status)).toBe(true)
    expect(isMediaStatus('done')).toBe(false)
  })

  it('labels known media kinds and preserves unknown server values', () => {
    expect(mediaKindLabel(testTranslate, 'image')).toBe('Image')
    expect(mediaKindLabel(testTranslate, 'video')).toBe('Video')
    expect(mediaKindLabel(testTranslate, 'audio')).toBe('audio')
    expect(mediaKindLabel(testTranslate, null)).toBe('—')
  })

  it('labels each exact status, group, and tone without losing precision', () => {
    expect(mediaStatusLabel(testTranslate, 'queued')).toBe('Queued')
    expect(mediaStatusLabel(testTranslate, 'running')).toBe('Running')
    expect(mediaStatusLabel(testTranslate, 'succeeded')).toBe('Succeeded')
    expect(mediaStatusLabel(testTranslate, 'failed')).toBe('Failed')
    expect(mediaStatusLabel(testTranslate, 'cancelled')).toBe('Cancelled')
    expect(mediaStatusLabel(testTranslate, 'expired')).toBe('Expired')
    expect(mediaStatusLabel(testTranslate, 'unknown')).toBe('Unknown')
    expect(mediaStatusLabel(testTranslate, 'done')).toBe('done')
    expect(mediaStatusGroup(testTranslate, 'queued')).toBe('Requesting')
    expect(mediaStatusGroup(testTranslate, 'running')).toBe('Requesting')
    expect(mediaStatusGroup(testTranslate, 'succeeded')).toBe('Completed')
    expect(mediaStatusGroup(testTranslate, 'failed')).toBe('Failed')
    expect(mediaStatusGroup(testTranslate, 'expired')).toBe('Ended')
    expect(mediaStatusTone('queued')).toBe('neutral')
    expect(mediaStatusTone('running')).toBe('info')
    expect(mediaStatusTone('succeeded')).toBe('success')
    expect(mediaStatusTone('failed')).toBe('danger')
    expect(mediaStatusTone('cancelled')).toBe('neutral')
    expect(mediaStatusTone('expired')).toBe('warning')
    expect(mediaStatusTone('unknown')).toBe('warning')
  })

  it('formats media timestamps at UTC+8 with seconds', () => {
    expect(mediaTimeText('2026-12-07T18:00:00Z')).toBe('2026-12-08 02:00:00')
    expect(mediaTimeText(null)).toBe('—')
    expect(mediaTimeText('not-a-date')).toBe('—')
  })

  it('treats an unparseable output expiry as unknown, not expired', () => {
    expect(mediaOutputExpired('2026-12-07T23:59:00Z', Date.parse('2026-12-08T00:00:00Z'))).toBe(true)
    expect(mediaOutputExpired('2026-12-08T00:01:00Z', Date.parse('2026-12-08T00:00:00Z'))).toBe(false)
    expect(mediaOutputExpired(null, Date.parse('2026-12-08T00:00:00Z'))).toBe(false)
    expect(mediaOutputExpired('not-a-date', Date.parse('2026-12-08T00:00:00Z'))).toBe(false)
  })

  it('projects every official JSON-tree label', () => {
    const labels = jsonTreeLabels(testTranslate)
    expect(labels.copyValue).toBe('Copy value')
    expect(labels.copyJson).toBe('Copy JSON')
    expect(labels.copyPath).toBe('Copy path')
    expect(labels.copyPrettyJson).toBe('Copy pretty JSON')
    expect(labels.copyCompactJson).toBe('Copy compact JSON')
    expect(labels.copied).toBe('Copied')
    expect(labels.copyFailed).toBe('Copy failed')
    expect(labels.collapseNode).toBe('Collapse')
    expect(labels.expandNode).toBe('Expand')
    expect(labels.copyButtonTitle('Copy JSON')).toBe('Copy JSON')
  })
})
