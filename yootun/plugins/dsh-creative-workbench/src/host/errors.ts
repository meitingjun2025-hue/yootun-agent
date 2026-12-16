/**
 * 创作台本机存储的稳定错误投影：一个错误类承载全部存储面稳定码，调用方按
 * `code` 分流——`CREATIVE_STORE_BUSY`、`CREATIVE_STORE_INVALID`、
 * `CREATIVE_DELETE_PENDING`、`CREATIVE_ASSET_NOT_FOUND` 在实施单 §2.7 的插件
 * 错误白名单内，其余为模块内部分流码。message 只携带状态与关联 ID 的诊断
 * 事实，不含提示词、原图内容、完整路径或上游原文。
 * @module
 */

/** Stable machine codes the store and its consumers switch on. */
export type CreativeStoreErrorCode =
  /** 无法证明自己是该员工根的唯一写者（活持有者、损坏锁文件或竞争未收敛）。 */
  | 'CREATIVE_STORE_BUSY'
  /** 索引不存在、不可解析、版本不支持或持久化不变量被破坏：停写并保留原件。 */
  | 'CREATIVE_STORE_INVALID'
  /** 索引读写或目录操作的文件系统失败（errno 记入 details.ioCode）。 */
  | 'CREATIVE_STORE_IO'
  /** 同一意图 ID 已登记但携带不同摘要（同一意图不得改写摘要）；details.existingRunId 指认既有记录。 */
  | 'CREATIVE_STORE_INTENT_CONFLICT'
  /** runId 未知。 */
  | 'CREATIVE_STORE_RUN_NOT_FOUND'
  /** 槽位 index 超出该 run 的 1..requestedCount。 */
  | 'CREATIVE_STORE_SLOT_NOT_FOUND'
  /** 作品记录未知（含已删除后的再查询，不泄露存在性）。 */
  | 'CREATIVE_ASSET_NOT_FOUND'
  /** 已登记删除的槽拒绝新的保存写入；迟到的保存须复核删除标记后退出。 */
  | 'CREATIVE_DELETE_PENDING'
  /** 状态迁移不在迁移表内（phase、remote、save 或槽指针不一致），或已关闭实例的写入（含关闭前入队未及开始的迟到写）。 */
  | 'CREATIVE_STORE_STATE_INVALID'

/** Structured fields a caller can act on without parsing the message. */
export interface CreativeStoreErrorDetails {
  /** `CREATIVE_STORE_INTENT_CONFLICT`：既有登记的 runId。 */
  readonly existingRunId?: string
  /** 与本错误关联的 runId（非敏感关联号）。 */
  readonly runId?: string
  /** 与本错误关联的 assetId（非敏感关联号）。 */
  readonly assetId?: string
  /** `CREATIVE_STORE_IO`：底层 errno 稳定字符串（如 `EACCES`）。 */
  readonly ioCode?: string
}

/**
 * One projected store failure: a stable code plus structured details.
 * `name` 固定为类名；上层据此判断是否本域错误。
 */
export class CreativeStoreError extends Error {
  /** Stable machine code; callers localize and branch from this, never from the message. */
  readonly code: CreativeStoreErrorCode
  /** Structured, non-sensitive fields for callers and diagnostics. */
  readonly details: CreativeStoreErrorDetails

  /**
   * @param code - stable projection code.
   * @param message - diagnostic text safe for logs (no prompts, image data or paths).
   * @param details - structured fields when applicable.
   */
  constructor(code: CreativeStoreErrorCode, message: string, details: CreativeStoreErrorDetails = {}) {
    super(message)
    this.name = 'CreativeStoreError'
    this.code = code
    this.details = details
  }
}

/** 从文件系统错误提取 errno 稳定字符串；`exactOptionalPropertyTypes` 下不写入 undefined 键。 */
export function ioErrorDetails(error: unknown): CreativeStoreErrorDetails {
  const ioCode = (error as NodeJS.ErrnoException).code
  return ioCode === undefined ? {} : { ioCode }
}
