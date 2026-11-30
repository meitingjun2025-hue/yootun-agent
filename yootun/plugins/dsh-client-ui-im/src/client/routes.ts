/**
 * 同源路由的客户端取值层：状态轮询的 GET、绑定与解绑的 POST。路径字面量与
 * 响应校验都在本文件（wire 边界在读取点校验；宿主侧路径常量在 dsh-im-bots，
 * 契约以两包 README 共同记载的同一路径为准）。
 * @module
 */
/** 状态路由路径。 */
export const IM_STATUS_ROUTE_PATH = '/api/desktop/yootun/im/status'

/** 绑定（upsert）路由路径。 */
export const IM_BOTS_ROUTE_PATH = '/api/desktop/yootun/im/bots'

/** 解绑路由路径。 */
export const IM_BOTS_DELETE_ROUTE_PATH = '/api/desktop/yootun/im/bots/delete'

/** 客户端请求的共同超时（毫秒）。 */
export const REQUEST_TIMEOUT_MS = 10_000

/** 状态路由 200 响应的客户端投影（wire 解析产物）。 */
export interface ImStatusView {
  /** Wire format version. */
  schemaVersion: 1
  /** 平台目录投影（绑定表单数据驱动）。 */
  platforms: { id: string; fields: { key: string; secret: boolean }[] }[]
  /** 机器人行。 */
  bots: { id: string; platform: string; label: string; enabled: boolean; state: ImBotStateView; reason?: string; lastErrorAt?: string }[]
}

/** 状态封闭取值（与 host 半 ImBotState 同集）。 */
export type ImBotStateView = 'online' | 'connecting' | 'offline' | 'displaced' | 'fatal'

/**
 * Parse one status-route payload. Values cross an HTTP wire boundary, so the
 * read site — not the type system — rejects malformed payloads.
 * @param value - the parsed response JSON.
 * @returns the view, or `undefined` when the payload is not usable.
 */
export function parseImStatus(value: unknown): ImStatusView | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as { schemaVersion?: unknown; platforms?: unknown; bots?: unknown }
  if (record.schemaVersion !== 1 || !Array.isArray(record.platforms) || !Array.isArray(record.bots)) return undefined
  const platforms: ImStatusView['platforms'] = []
  for (const entry of record.platforms) {
    if (typeof entry !== 'object' || entry === null) return undefined
    const platform = entry as { id?: unknown; fields?: unknown }
    if (typeof platform.id !== 'string' || !Array.isArray(platform.fields)) return undefined
    const fields: { key: string; secret: boolean }[] = []
    for (const field of platform.fields) {
      if (typeof field !== 'object' || field === null) return undefined
      const shape = field as { key?: unknown; secret?: unknown }
      if (typeof shape.key !== 'string' || typeof shape.secret !== 'boolean') return undefined
      fields.push({ key: shape.key, secret: shape.secret })
    }
    platforms.push({ id: platform.id, fields })
  }
  const bots: ImStatusView['bots'] = []
  for (const entry of record.bots) {
    if (typeof entry !== 'object' || entry === null) return undefined
    const bot = entry as Record<string, unknown>
    if (typeof bot.id !== 'string' || typeof bot.platform !== 'string' || typeof bot.label !== 'string'
      || typeof bot.enabled !== 'boolean') return undefined
    const state = bot.state
    if (state !== 'online' && state !== 'connecting' && state !== 'offline' && state !== 'displaced' && state !== 'fatal') return undefined
    bots.push({
      id: bot.id,
      platform: bot.platform,
      label: bot.label,
      enabled: bot.enabled,
      state,
      ...(typeof bot.reason === 'string' ? { reason: bot.reason } : {}),
      ...(typeof bot.lastErrorAt === 'string' ? { lastErrorAt: bot.lastErrorAt } : {}),
    })
  }
  return { schemaVersion: 1, platforms, bots }
}

/**
 * Fetch one status snapshot over the same-origin route. A non-OK response
 * (route missing, plugin disposing) or a transport failure reads as
 * `undefined`; the caller turns both into the not-loaded display.
 * @param signal - cancellation signal owned by the poll cycle.
 * @returns the view, or `undefined` when the route is unavailable.
 */
export async function fetchImStatus(signal: AbortSignal): Promise<ImStatusView | undefined> {
  const response = await fetch(IM_STATUS_ROUTE_PATH, {
    method: 'GET',
    credentials: 'same-origin',
    redirect: 'error',
    signal,
    headers: { Accept: 'application/json' },
  })
  if (!response.ok) return undefined
  return parseImStatus(await response.json())
}

/** One validated binding the section submits. */
export interface BindingInput {
  /** Platform id of the catalog. */
  platform: string
  /** The platform's principal field key (`appId` / `botId`). */
  principalKey: string
  /** The entered principal value. */
  principalValue: string
  /** The entered secret. */
  secret: string
}

/**
 * Submit one binding through the upsert route; the server fills the deployable
 * composition defaults and the label when omitted.
 * @param input - the binding to submit.
 * @returns whether the route answered ok.
 */
export async function bindBot(input: BindingInput): Promise<boolean> {
  const response = await fetch(IM_BOTS_ROUTE_PATH, {
    method: 'POST',
    credentials: 'same-origin',
    redirect: 'error',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      platform: input.platform,
      [input.principalKey]: input.principalValue,
      secret: input.secret,
      enabled: true,
    }),
  })
  if (!response.ok) return false
  return (await response.json() as { status?: unknown }).status === 'ok'
}

/**
 * Remove one binding through the delete route.
 * @param id - the registry id of the bot.
 * @returns whether the route answered ok.
 */
export async function unbindBot(id: string): Promise<boolean> {
  const response = await fetch(IM_BOTS_DELETE_ROUTE_PATH, {
    method: 'POST',
    credentials: 'same-origin',
    redirect: 'error',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ id }),
  })
  if (!response.ok) return false
  return (await response.json() as { status?: unknown }).status === 'ok'
}
