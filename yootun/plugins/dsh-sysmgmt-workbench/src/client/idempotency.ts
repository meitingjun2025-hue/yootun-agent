/**
 * 浏览器侧幂等键（sysmgmt-workbench 实施单 §3.4 / §9.8）：attempt 标识为 32 位小写
 * hex（`crypto.getRandomValues` 生成，形态与 Host 校验一致），键模板前缀与
 * Host `handlers.ts` 逐字同源。attempt 的边界只有浏览器知道：一次用户提交
 * 生成一个键，网络重试复用同一个（Host 与服务端按键命中同一收据），载荷
 * 变化、提交成功或弹窗关闭后丢弃。`dryRun=true` 的请求不生成也不携带键。
 * @module
 */

/** 员工新增幂等键前缀（Host `handlers.ts` 模板，逐字）。 */
export const EMPLOYEE_CREATE_KEY_PREFIX = 'hr:admin:employee-create:'

/** 员工更新幂等键前缀（Host `handlers.ts` 模板，逐字）。 */
export const EMPLOYEE_UPDATE_KEY_PREFIX = 'hr:admin:employee:'

/** 角色新增幂等键前缀（Host `handlers.ts` 模板，逐字）。 */
export const ROLE_CREATE_KEY_PREFIX = 'hr:admin:role-create:'

/** 角色目标操作幂等键前缀（Host `handlers.ts` 模板，逐字）。 */
export const ROLE_TARGET_KEY_PREFIX = 'hr:admin:role:'

/** 微信视频额度增加幂等键前缀（Host `handlers.ts` 模板，逐字）。 */
export const BOT_QUOTA_GRANT_KEY_PREFIX = 'im:bot:quota-grant:'

/** 微信视频额度减少幂等键前缀（Host `handlers.ts` 模板，逐字）。 */
export const BOT_QUOTA_REVOKE_KEY_PREFIX = 'im:bot:quota-revoke:'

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
 * 员工新增幂等键：`hr:admin:employee-create:{attempt}`。
 * @param attempt - 浏览器持有的 attempt 标识。
 * @returns the idempotency key.
 */
export function employeeCreateAttempt(): { key: string; attempt: string } {
  const attempt = newAttemptId()
  return { key: `${EMPLOYEE_CREATE_KEY_PREFIX}${attempt}`, attempt }
}

/**
 * 员工更新幂等键：`hr:admin:employee:{employeeId}:{attempt}`。
 * @param employeeId - 目标员工（键内嵌标识，须与入参一致）。
 * @param attempt - 浏览器持有的 attempt 标识。
 * @returns the idempotency key.
 */
export function employeeUpdateAttempt(employeeId: string): { key: string; attempt: string } {
  const attempt = newAttemptId()
  return { key: `${EMPLOYEE_UPDATE_KEY_PREFIX}${employeeId}:${attempt}`, attempt }
}

/** 角色新增幂等键：`hr:admin:role-create:{attempt}`。 */
export function roleCreateAttempt(): { key: string; attempt: string } {
  const attempt = newAttemptId()
  return { key: `${ROLE_CREATE_KEY_PREFIX}${attempt}`, attempt }
}

/** 角色目标操作幂等键：`hr:admin:role:{roleId}:{attempt}`。 */
export function roleTargetAttempt(roleId: string): { key: string; attempt: string } {
  const attempt = newAttemptId()
  return { key: `${ROLE_TARGET_KEY_PREFIX}${roleId}:${attempt}`, attempt }
}

/**
 * 目标绑定三元组的完整键片段：Host 模板将三个标识按顺序内嵌。
 * @param input - 打开弹窗时固化的机器人绑定三元组。
 * @returns the target segment with its trailing separator.
 */
export function botQuotaTarget(input: { installId: string; platform: string; appId: string }): string {
  return `${input.installId}:${input.platform}:${input.appId}:`
}

/**
 * 微信视频额度增加幂等键：`im:bot:quota-grant:{installId}:{platform}:{appId}:{attempt}`。
 * @param input - 目标绑定三元组。
 * @param attempt - 浏览器持有的 attempt 标识。
 * @returns the idempotency key.
 */
export function botQuotaGrantKey(input: { installId: string; platform: string; appId: string }, attempt: string): string {
  return `${BOT_QUOTA_GRANT_KEY_PREFIX}${botQuotaTarget(input)}${attempt}`
}

/**
 * 微信视频额度减少幂等键：`im:bot:quota-revoke:{installId}:{platform}:{appId}:{attempt}`。
 * @param input - 目标绑定三元组。
 * @param attempt - 浏览器持有的 attempt 标识。
 * @returns the idempotency key.
 */
export function botQuotaRevokeKey(input: { installId: string; platform: string; appId: string }, attempt: string): string {
  return `${BOT_QUOTA_REVOKE_KEY_PREFIX}${botQuotaTarget(input)}${attempt}`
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
