/**
 * 页面格式化与稳定码映射：错误码只查 zh 键集（键集事实源），未登记码回退
 * `error.INTERNAL_ERROR`；工作台标签按封闭枚举查词典；Key 掩码兜底与 tools
 * 服务端 `mask_llm_key` 三档规则一致，仅在旧信封缺掩码时使用；机器人平台
 * 标签按封闭清单显示，未知平台保留服务端原码。
 * @module
 */
import { zh, type SysmgmtLocaleKey, type Translate } from './locales.ts'
import type { JsonTreeLabels, TagTone } from '@deepseek-ai/dsh-client-ui-primitives/client'

/** 角色弹窗与标签可引用的工作台 id（与 tools HrWorkbenchId 同序；creative 为末位）。 */
export const WORKBENCH_IDS = ['wx', 'xhs', 'douyin', 'hr', 'sysmgmt', 'creative'] as const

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

/** 工作台 id → 词典键封闭映射（与 `WORKBENCH_IDS` 同序；选择器与标签共用）。 */
export const WORKBENCH_LABELS: Record<WorkbenchLabelId, SysmgmtLocaleKey> = Object.freeze({
  wx: 'workbench.wx', xhs: 'workbench.xhs', douyin: 'workbench.douyin', hr: 'workbench.hr', sysmgmt: 'workbench.sysmgmt', creative: 'workbench.creative',
})

/**
 * 工作台 id → 词典键下的用户可见标签。
 * @param t - 页面翻译函数。
 * @param id - 封闭枚举中的工作台 id。
 * @returns the workbench label.
 */
export function workbenchLabel(t: Translate, id: WorkbenchLabelId): string {
  return t(WORKBENCH_LABELS[id])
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

/** 媒体任务产物类型封闭清单。 */
export type MediaKind = 'image' | 'video'

/** 媒体任务精确状态封闭清单（与服务端七态同序）。 */
export type MediaStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'expired' | 'unknown'

/** 精确状态的展示分组。 */
export type MediaStatusGroup = 'requesting' | 'completed' | 'failed' | 'ended'

/** 媒体任务七态常量（筛选菜单与格式化共用同一顺序）。 */
export const MEDIA_STATUSES: readonly MediaStatus[] = ['queued', 'running', 'succeeded', 'failed', 'cancelled', 'expired', 'unknown']

/** 精确状态 → 词典键映射。 */
const MEDIA_STATUS_KEYS: Record<MediaStatus, SysmgmtLocaleKey> = {
  queued: 'media.status.queued',
  running: 'media.status.running',
  succeeded: 'media.status.succeeded',
  failed: 'media.status.failed',
  cancelled: 'media.status.cancelled',
  expired: 'media.status.expired',
  unknown: 'media.status.unknown',
}

/**
 * 是否为服务端七态中的已知状态。
 * @param value - Host 返回的状态原码。
 * @returns whether the status is in the closed list.
 */
export function isMediaStatus(value: string): value is MediaStatus {
  return (MEDIA_STATUSES as readonly string[]).includes(value)
}

/**
 * 产物类型 → 用户可见标签；未知类型保留服务端原码，不丢信息。
 * @param t - 页面翻译函数。
 * @param kind - Host 返回的类型原码。
 * @returns the media kind label.
 */
export function mediaKindLabel(t: Translate, kind: string | null): string {
  if (kind === 'image') return t('media.kind.image')
  if (kind === 'video') return t('media.kind.video')
  return kind ?? '—'
}

/**
 * 精确状态 → 用户可见标签；未知状态保留服务端原码，不丢信息。
 * @param t - 页面翻译函数。
 * @param status - Host 返回的状态原码。
 * @returns the exact status label.
 */
export function mediaStatusLabel(t: Translate, status: string | null): string {
  if (status === null || !isMediaStatus(status)) return status ?? '—'
  return t(MEDIA_STATUS_KEYS[status])
}

/**
 * 精确状态 → 展示分组；未知或缺失归入已结束，不猜测请求中或失败。
 * @param t - 页面翻译函数。
 * @param status - Host 返回的状态原码。
 * @returns the status group label.
 */
export function mediaStatusGroup(t: Translate, status: string | null): string {
  if (status === 'queued' || status === 'running') return t('media.group.requesting')
  if (status === 'succeeded') return t('media.group.completed')
  if (status === 'failed') return t('media.group.failed')
  return t('media.group.ended')
}

/**
 * 精确状态 → Tag 色调；文本始终伴随展示，颜色不单独承载状态含义。
 * @param status - Host 返回的状态原码。
 * @returns the tag tone.
 */
export function mediaStatusTone(status: string | null): TagTone {
  switch (status) {
    case 'running': return 'info'
    case 'succeeded': return 'success'
    case 'failed': return 'danger'
    case 'expired':
    case 'unknown': return 'warning'
    default: return 'neutral'
  }
}

/**
 * 任务时间展示：固定 Asia/Shanghai（UTC+8）的完整 `YYYY-MM-DD HH:mm:ss`，
 * 不依赖宿主时区；非法 / 缺失返回 em dash 数据占位。
 * @param value - ISO 8601 时间或 null。
 * @returns the display stamp.
 */
export function mediaTimeText(value: string | null): string {
  if (value === null) return '—'
  const ms = Date.parse(value)
  if (!Number.isFinite(ms)) return '—'
  const shifted = new Date(ms + 8 * 60 * 60 * 1000)
  const year = String(shifted.getUTCFullYear()).padStart(4, '0')
  const month = String(shifted.getUTCMonth() + 1).padStart(2, '0')
  const day = String(shifted.getUTCDate()).padStart(2, '0')
  const hour = String(shifted.getUTCHours()).padStart(2, '0')
  const minute = String(shifted.getUTCMinutes()).padStart(2, '0')
  const second = String(shifted.getUTCSeconds()).padStart(2, '0')
  return `${year}-${month}-${day} ${hour}:${minute}:${second}`
}

/**
 * 判断产物链接是否已过解析出的有效期；解析失败表示未知，调用方不显示失效提示。
 * @param expiresAt - ISO 8601 有效期或 null。
 * @param now - 当前毫秒时间戳。
 * @returns whether the known expiry is before now.
 */
export function mediaOutputExpired(expiresAt: string | null, now: number = Date.now()): boolean {
  if (expiresAt === null) return false
  const ms = Date.parse(expiresAt)
  return Number.isFinite(ms) && ms < now
}

/**
 * 官方 JsonTree 的词典投影。
 * @param t - 页面翻译函数。
 * @returns the JSON tree labels.
 */
export function jsonTreeLabels(t: Translate): JsonTreeLabels {
  return {
    copyValue: t('json.copyValue'),
    copyJson: t('json.copyJson'),
    copyPath: t('json.copyPath'),
    copyPrettyJson: t('json.copyPrettyJson'),
    copyCompactJson: t('json.copyCompactJson'),
    copied: t('json.copied'),
    copyFailed: t('json.copyFailed'),
    collapseNode: t('json.collapseNode'),
    expandNode: t('json.expandNode'),
    copyButtonTitle: action => t('json.copyButtonTitle', { action }),
  }
}
