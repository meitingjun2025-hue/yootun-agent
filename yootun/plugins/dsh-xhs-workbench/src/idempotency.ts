/**
 * Workbench 写操作幂等键模板（`xhs:` 前缀；与抖音同构，实施单 2.2）：服务端按
 * 模板前缀校验，键形不符直接拒绝。页面写 action 的键由页面生成并经 route 层
 * 模板校验；本模块只承载 Host 自身发起的编排写（session 上报 / account_save /
 * 采集 run 链）。旧仿写链沿用 `xhs_detail:{sha256}` 前缀，与本表无交集。
 * attemptUuid 为 32 位小写 hex。
 * @module
 */
import { randomBytes } from 'node:crypto'

/** 生成 32 位小写 hex 的 attemptUuid（run_start 键模板的白名单后缀）。 */
export function attemptUuid(): string {
  return randomBytes(16).toString('hex')
}

/** 会话状态上报键：同一序号重投安全，不含 checkedAt。 */
export const sessionIdempotencyKey = (accountId: string, seq: number): string => `xhs:session:${accountId}:${String(seq)}`

/** account_save 键：刻意时间戳（upsert 幂等由 accountId 承载，键只做收据去重）。 */
export const accountSaveIdempotencyKey = (accountId: string, stamp = Date.now()): string => `xhs:account:${accountId}:${String(stamp)}`

/** account_remove 键：每次操作新键（远端删除的收据去重；与 account_save 同形）。 */
export const accountRemoveIdempotencyKey = (accountId: string, stamp = Date.now()): string => `xhs:account_remove:${accountId}:${String(stamp)}`

/** run_start 键：键段必须是本次 runAttemptId（服务端前缀匹配 + 尝试号非空校验）。 */
export const runStartIdempotencyKey = (runAttemptId: string): string => `xhs:run_start:${runAttemptId}`

/** 列表元信息键：固定为 runId。 */
export const listMetaIdempotencyKey = (runId: string): string => `xhs:list_meta:${runId}`

/** 心跳键：seq 单调。 */
export const heartbeatIdempotencyKey = (runId: string, seq: number): string => `xhs:heartbeat:${runId}:${String(seq)}`

/** works 批次键：(runId, batchNo) 服务端账本去重，同键重投安全。 */
export const ingestBatchIdempotencyKey = (runId: string, batchNo: number): string => `xhs:ingest:${runId}:${String(batchNo)}`

/**
 * 详情批次键：`xhs:detail_ingest:{runId}:{batchNo}`，与服务端
 * `DETAIL_INGEST_KEY_PREFIX` 及契约文档（tools `docs/1116/yootun-mcp.md`）同模板；
 * 前缀与作品批次 `xhs:ingest:` 隔离，同一 run 两种批次各自从 batchNo=1 编号。
 */
export const ingestDetailBatchIdempotencyKey = (runId: string, batchNo: number): string => `xhs:detail_ingest:${runId}:${String(batchNo)}`

/** 日度入库键：固定为 runId。 */
export const ingestDailyIdempotencyKey = (runId: string): string => `xhs:daily:${runId}`

/** run_finish 键：固定为 runId。 */
export const runFinishIdempotencyKey = (runId: string): string => `xhs:run_finish:${runId}`
