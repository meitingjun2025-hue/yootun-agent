/**
 * 页面格式化与稳定码映射：错误码只查 zh 键集（键集事实源），未登记码回退
 * `error.INTERNAL_ERROR`；工作台标签按封闭枚举查词典；Key 掩码兜底与 tools
 * 服务端 `mask_llm_key` 三档规则一致，仅在旧信封缺掩码时使用；机器人平台
 * 标签按封闭清单显示，未知平台保留服务端原码。
 * @module
 */
import { zh, type SysmgmtLocaleKey, type Translate } from './locales.ts'

/** 角色弹窗与标签可引用的工作台 id（与 tools HrWorkbenchId 同序）。 */
export const WORKBENCH_IDS = ['wx', 'xhs', 'douyin', 'hr', 'sysmgmt'] as const

/** 工作台 id 的封闭类型。 */
export type WorkbenchLabelId = typeof WORKBENCH_IDS[number]

/**
 * 稳定码 → `error.<CODE>` 词典键：命中返回键，未登记码返回 null（调用方回退
 * 通用服务错误文案）。
 * @param code - Host 响应中的稳定 reason 码。
 * @returns the dictionary key, or null for an unregistered code.
 */
export function errorKey(code: string): SysmgmtLocaleKey | null {
  const key = `error.${code}` as SysmgmtLocaleKey
  return Object.hasOwn(zh, key) ? key : null
}

/**
 * 工作台 id → 词典键下的用户可见标签。
 * @param t - 页面翻译函数。
 * @param id - 封闭枚举中的工作台 id。
 * @returns the workbench label.
 */
export function workbenchLabel(t: Translate, id: WorkbenchLabelId): string {
  const keys: Record<WorkbenchLabelId, SysmgmtLocaleKey> = {
    wx: 'workbench.wx', xhs: 'workbench.xhs', douyin: 'workbench.douyin', hr: 'workbench.hr', sysmgmt: 'workbench.sysmgmt',
  }
  return t(keys[id])
}

/** 机器人平台封闭清单（与 tools `IM_BOT_PLATFORMS` 同步；服务端扩平台时两仓同改）。 */
export const BOT_PLATFORM_IDS = ['lark', 'wecom', 'weixin'] as const

/** 机器人平台 id 的封闭类型。 */
export type BotPlatformId = typeof BOT_PLATFORM_IDS[number]

/**
 * 是否为已知平台 id。
 * @param id - 服务端返回的平台原码。
 * @returns whether the id is in the closed list.
 */
export function isBotPlatform(id: string): id is BotPlatformId {
  return (BOT_PLATFORM_IDS as readonly string[]).includes(id)
}

/**
 * 平台 id → 用户可见标签；未知平台回退原码（不丢信息）。
 * @param t - 页面翻译函数。
 * @param id - 服务端返回的平台原码。
 * @returns the platform label.
 */
export function botPlatformLabel(t: Translate, id: BotPlatformId): string {
  const keys: Record<BotPlatformId, SysmgmtLocaleKey> = {
    lark: 'bot.platform.lark', wecom: 'bot.platform.wecom', weixin: 'bot.platform.weixin',
  }
  return t(keys[id])
}

/**
 * 角色代码 client 预检（与 Host `ROLE_CODE_PATTERN` 同一口径）。
 * @param code - 用户输入的角色代码。
 * @returns whether the code is syntactically valid.
 */
export function roleCodeValid(code: string): boolean {
  return /^[a-z][a-z0-9_]{1,63}$/u.test(code)
}

/**
 * 服务端未返回掩码时的本地兜底：≥12 保留前 3 + 后 4；8–11 保留后 4；更短全掩。
 * @param key - 明文 Key。
 * @returns the masked key.
 */
export function maskFallback(key: string): string {
  if (key.length >= 12) return `${key.slice(0, 3)}${'•'.repeat(8)}${key.slice(-4)}`
  if (key.length >= 8) return `${'•'.repeat(8)}${key.slice(-4)}`
  return '•'.repeat(8)
}

/**
 * 同步时间展示：固定 Asia/Shanghai（UTC+8）的 `MM-DD HH:mm`，与 HR 工作台
 * 状态行同口径；不依赖宿主时区。非法 / 缺失返回 em dash 数据占位。
 * @param value - ISO 8601 时间或 null。
 * @returns the display stamp.
 */
export function syncedTimeText(value: string | null): string {
  if (value === null) return '—'
  const ms = Date.parse(value)
  if (!Number.isFinite(ms)) return '—'
  const shifted = new Date(ms + 8 * 60 * 60 * 1000)
  const month = String(shifted.getUTCMonth() + 1).padStart(2, '0')
  const day = String(shifted.getUTCDate()).padStart(2, '0')
  const hour = String(shifted.getUTCHours()).padStart(2, '0')
  const minute = String(shifted.getUTCMinutes()).padStart(2, '0')
  return `${month}-${day} ${hour}:${minute}`
}
