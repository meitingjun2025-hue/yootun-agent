/**
 * 浏览器侧幂等键（hr-comptime-ledger 实施单 §2.2）：attempt 标识为 32 位小写
 * hex（`crypto.getRandomValues` 生成，形态与 Host 校验一致），键模板前缀与
 * Host `handlers.ts` 逐字同源。attempt 的边界只有浏览器知道：一次用户提交
 * 生成一个键，网络重试复用同一个（Host 与服务端按键命中同一收据），载荷
 * 变化、提交成功或弹窗关闭后丢弃。`dryRun=true` 的请求不生成也不携带键。
 * @module
 */

/** usage.register 幂等键前缀（§2.2 模板，逐字）。 */
export const USAGE_KEY_PREFIX = 'hr:comptime:usage:'

/** usage.revoke 幂等键前缀（§2.2 模板，逐字）。 */
export const REVOKE_KEY_PREFIX = 'hr:comptime:revoke:'

/**
 * 生成一个 attempt 标识：16 随机字节的 32 位小写 hex。
 * @returns the attempt id.
 */
export function newAttemptId(): string {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  let hex = ''
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0')
  return hex
}

/**
 * usage.register 幂等键：`hr:comptime:usage:{employeeId}:{attempt}`。
 * @param employeeId - 目标员工（键内嵌标识，须与入参一致）。
 * @param attempt - 浏览器持有的 attempt 标识。
 * @returns the idempotency key.
 */
export function usageRegisterKey(employeeId: string, attempt: string): string {
  return `${USAGE_KEY_PREFIX}${employeeId}:${attempt}`
}

/**
 * usage.revoke 幂等键：`hr:comptime:revoke:{usageId}:{attempt}`。
 * @param usageId - 目标使用记录（键内嵌标识，须与入参一致）。
 * @param attempt - 浏览器持有的 attempt 标识。
 * @returns the idempotency key.
 */
export function usageRevokeKey(usageId: string, attempt: string): string {
  return `${REVOKE_KEY_PREFIX}${usageId}:${attempt}`
}

export interface AttemptLedger {
  /**
   * 取该载荷当前提交的键：载荷未变时复用既有 attempt（网络重试命中同一
   * 收据），载荷变化则丢弃旧键并生成新 attempt。
   * @param payloadKey - 提交载荷的稳定性标识（各字段拼接）。
   * @param makeKey - 由 attempt 拼出完整键（模板 + 目标标识）。
   * @returns the idempotency key for this submission.
   */
  keyFor(payloadKey: string, makeKey: (attempt: string) => string): string
  /** 丢弃当前键（提交成功或弹窗关闭后调用；下次提交重新生成 attempt）。 */
  drop(): void
}

/**
 * 一次弹窗会话的幂等键台账：以闭包持有「当前载荷 → attempt」绑定，弹窗
 * 组件各持一个实例，不落模块级状态。
 * @returns the attempt ledger.
 */
export function createAttemptLedger(): AttemptLedger {
  let payloadKey: string | null = null
  let attempt: string | null = null
  return {
    keyFor(nextPayloadKey, makeKey) {
      if (attempt !== null && payloadKey === nextPayloadKey) return makeKey(attempt)
      attempt = newAttemptId()
      payloadKey = nextPayloadKey
      return makeKey(attempt)
    },
    drop() {
      payloadKey = null
      attempt = null
    },
  }
}
