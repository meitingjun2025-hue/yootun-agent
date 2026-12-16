/**
 * 批次查询投影的单一事实源（Tools 正式契约 §2.3；合成、无密钥）：驱动的
 * 假服查询脚本与 authored session 录制里的 `tool/result` 文本都从这里生成，
 * 并经 tools.dofe.ai 正式 `ImageBatchGetResult.model_validate` 离线校验。
 * 与包测试 `managed-mcp.test.ts` 的批次投影同形（槽位、计数、时间线）。
 * @module
 */
import { PACED_ACCEPTED_AT, PACED_BATCH_ACCEPT_ID } from './paced-agent-server.ts'

/** 场景内固定批次受理 id（paced 假服务的固定合成值，查询投影按它索引）。 */
export const BATCH_ID = PACED_BATCH_ACCEPT_ID

/** 批次受理时刻（受理与查询投影共用，查询间保持不回退）。 */
export const ACCEPTED_AT = PACED_ACCEPTED_AT

/** One recorded-image output inside a batch projection (Tools 契约 §2.3 的七键形态). */
interface BatchOutput {
  readonly type: 'image'
  readonly url: string
  readonly expires_at: string | null
  readonly size: string | null
  readonly width: number | null
  readonly height: number | null
  readonly format: string | null
}

/** One slot of a batch projection's `items`. */
interface BatchItem {
  readonly index: number
  readonly status: 'succeeded' | 'failed' | 'running' | 'unknown'
  readonly outputIndex: number | null
  readonly error?: { readonly code: string; readonly message: string; readonly retryable: boolean }
}

/** One recorded output in its §2.3 seven-key shape. */
function imageOutput(url: string, expiresAt: string): BatchOutput {
  return { type: 'image', url, expires_at: expiresAt, size: null, width: 1024, height: 1024, format: 'png' }
}

/** 批次投影的公共骨架（§2.3 的顶层键集）。 */
function batchProjection(status: string, items: readonly BatchItem[], outputs: readonly BatchOutput[]): Record<string, unknown> {
  const succeededCount = items.filter(item => item.status === 'succeeded').length
  const failedCount = items.filter(item => item.status === 'failed').length
  const unknownCount = items.filter(item => item.status === 'unknown').length
  return {
    id: BATCH_ID,
    channel: 'ark',
    kind: 'image',
    status,
    channel_status: null,
    result: null,
    created_at: ACCEPTED_AT,
    updated_at: '2026-12-15T08:34:00Z',
    createdBy: 'demo-artist',
    robotId: null,
    request: { model: 'doubao-seedream-5-5-261028', size: '1K' },
    prompt: '高山湖泊与白帆，复古旅行海报',
    requestedCount: 4,
    succeededCount,
    failedCount,
    unknownCount,
    items: [...items],
    outputs: [...outputs],
  }
}

/**
 * 批次一 running 中间态（首查即完整批次）：1、3 成功（下标 0、1），2 运行
 * 中，4 已失败；输出按槽位升序 2 项。与包测试 `batchRunningMidway` 同形。
 */
export const BATCH_RUNNING: Record<string, unknown> = {
  ...batchProjection('running', [
    { index: 1, status: 'succeeded', outputIndex: 0 },
    { index: 2, status: 'running', outputIndex: null },
    { index: 3, status: 'succeeded', outputIndex: 1 },
    { index: 4, status: 'failed', outputIndex: null, error: { code: 'MEDIA_REQUEST_REJECTED', message: 'Request rejected.', retryable: false } },
  ], [
    imageOutput('https://example.invalid/a.png', '2026-12-16T08:32:30Z'),
    imageOutput('https://example.invalid/c.png', '2026-12-16T08:32:42Z'),
  ]),
  updated_at: '2026-12-15T08:33:00Z',
}

/** 批次一 partial 终态：1/2/3 成功（输出下标 0–2）、4 失败。 */
export const BATCH_PARTIAL: Record<string, unknown> = batchProjection('partial', [
  { index: 1, status: 'succeeded', outputIndex: 0 },
  { index: 2, status: 'succeeded', outputIndex: 1 },
  { index: 3, status: 'succeeded', outputIndex: 2 },
  { index: 4, status: 'failed', outputIndex: null, error: { code: 'MEDIA_REQUEST_REJECTED', message: 'Request rejected.', retryable: false } },
], [
  imageOutput('https://example.invalid/a.png', '2026-12-16T08:32:30Z'),
  imageOutput('https://example.invalid/b.png', '2026-12-16T08:32:36Z'),
  imageOutput('https://example.invalid/c.png', '2026-12-16T08:32:42Z'),
])

/** 批次一 unknown 终态：1、3 成功，2 未知单算，4 失败；输出 2 项。 */
export const BATCH_UNKNOWN: Record<string, unknown> = batchProjection('unknown', [
  { index: 1, status: 'succeeded', outputIndex: 0 },
  { index: 2, status: 'unknown', outputIndex: null, error: { code: 'MEDIA_OUTCOME_UNKNOWN', message: 'Outcome unknown.', retryable: false } },
  { index: 3, status: 'succeeded', outputIndex: 1 },
  { index: 4, status: 'failed', outputIndex: null, error: { code: 'MEDIA_RATE_LIMITED', message: 'Rate limited.', retryable: true } },
], [
  imageOutput('https://example.invalid/a.png', '2026-12-16T08:32:30Z'),
  imageOutput('https://example.invalid/c.png', '2026-12-16T08:32:42Z'),
])
