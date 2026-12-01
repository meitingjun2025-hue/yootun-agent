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

/** setup 能力与快照路由路径。 */
export const IM_SETUP_ROUTE_PATH = '/api/desktop/yootun/im/setup'

/** setup start 写路由路径。 */
export const IM_SETUP_START_ROUTE_PATH = '/api/desktop/yootun/im/setup/start'

/** setup cancel 写路由路径。 */
export const IM_SETUP_CANCEL_ROUTE_PATH = '/api/desktop/yootun/im/setup/cancel'

/** setup verify 写路由路径。 */
export const IM_SETUP_VERIFY_ROUTE_PATH = '/api/desktop/yootun/im/setup/verify'

/** 客户端请求的共同超时（毫秒）。 */
export const REQUEST_TIMEOUT_MS = 10_000

/** 状态路由 200 响应的客户端投影（wire 解析产物）。 */
export interface ImStatusView {
  /** Wire format version. */
  schemaVersion: 1
  /** 服务端注册表提交的单调计数（进程内，不落盘）；测试断言新鲜度用，客户端不据其分支。 */
  revision?: number
  /** 平台目录投影（绑定表单数据驱动）。 */
  platforms: { id: string; fields: { key: string; secret: boolean }[] }[]
  /** 机器人行。 */
  bots: { id: string; platform: string; label: string; principal: string; enabled: boolean; state: ImBotStateView; reason?: string; lastErrorAt?: string }[]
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
  const record = value as { schemaVersion?: unknown; revision?: unknown; platforms?: unknown; bots?: unknown }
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
      || typeof bot.principal !== 'string' || typeof bot.enabled !== 'boolean') return undefined
    const state = bot.state
    if (state !== 'online' && state !== 'connecting' && state !== 'offline' && state !== 'displaced' && state !== 'fatal') return undefined
    bots.push({
      id: bot.id,
      platform: bot.platform,
      label: bot.label,
      principal: bot.principal,
      enabled: bot.enabled,
      state,
      ...(typeof bot.reason === 'string' ? { reason: bot.reason } : {}),
      ...(typeof bot.lastErrorAt === 'string' ? { lastErrorAt: bot.lastErrorAt } : {}),
    })
  }
  return {
    schemaVersion: 1,
    ...(typeof record.revision === 'number' ? { revision: record.revision } : {}),
    platforms,
    bots,
  }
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
    cache: 'no-store',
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
  /** Display label (the verify application name); omitted keeps the server default, the principal value. */
  label?: string
}

/**
 * Submit one binding through the upsert route; the server fills the deployable
 * composition defaults and the label when `label` is absent or empty.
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
      ...(input.label !== undefined && input.label.length > 0 ? { label: input.label } : {}),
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

/** setup 路由支持的一种模式。 */
export type SetupModeView = 'create' | 'repair'

/** setup 路由能力表里的一种平台。 */
export interface SetupPlatformView {
  /** 平台 id（与状态路由 `platforms[].id` 同一取值域）。 */
  id: string
  /** 该平台支持的模式。 */
  modes: SetupModeView[]
}

/** setup 快照携带的公共错误码（与状态机词表同集）。 */
export type SetupErrorCodeView =
  | 'access_denied'
  | 'expired_token'
  | 'registration_failed'
  | 'credentials_callback_failed'
  | 'app_mismatch'
  | 'invalid_credentials'

/** setup 快照的封闭状态词表。 */
export type SetupStateView =
  | 'idle'
  | 'starting'
  | 'qr_ready'
  | 'polling'
  | 'saving'
  | 'succeeded'
  | 'expired'
  | 'cancelled'
  | 'error'

/** setup 路由 200 响应的客户端投影。 */
export interface ImSetupView {
  /** Wire format version. */
  schemaVersion: 1
  /** 支持 setup 的平台能力表（空表时不渲染扫码区块）。 */
  platforms: SetupPlatformView[]
  /** 当前（或最近一次）attempt 的快照；从未 start 过为 null。 */
  attempt: {
    platform: string
    mode: SetupModeView
    appId?: string
    state: SetupStateView
    qrUrl?: string
    expiresAt?: number
    remainingSeconds?: number
    pollIntervalSeconds?: number
    error?: { code: SetupErrorCodeView; message: string }
  } | null
}

/** 快照仍需要轮询的活动状态。 */
/** 快照仍需要轮询的活动状态（setup 轮询器据此启停定时）。 */
export const ACTIVE_SETUP_STATES: readonly SetupStateView[] = ['starting', 'qr_ready', 'polling', 'saving']

/** 封闭状态词表，用于 wire 校验。 */
const SETUP_STATES: readonly SetupStateView[] = [...ACTIVE_SETUP_STATES, 'succeeded', 'expired', 'cancelled', 'error', 'idle']

/** 封闭错误码词表，用于 wire 校验。 */
const SETUP_ERROR_CODES: readonly SetupErrorCodeView[] = [
  'access_denied', 'expired_token', 'registration_failed', 'credentials_callback_failed', 'app_mismatch', 'invalid_credentials',
]

/** Whether one unknown value is in the closed setup-state vocabulary. */
function isSetupState(value: unknown): value is SetupStateView {
  return SETUP_STATES.some(candidate => candidate === value)
}

/** Whether one unknown value is in the closed setup error-code vocabulary. */
function isSetupErrorCode(value: unknown): value is SetupErrorCodeView {
  return SETUP_ERROR_CODES.some(candidate => candidate === value)
}

/**
 * Parse one setup-route payload. Values cross an HTTP wire boundary, so the
 * read site — not the type system — rejects malformed payloads.
 * @param value - the parsed response JSON.
 * @returns the view, or `undefined` when the payload is not usable.
 */
export function parseImSetup(value: unknown): ImSetupView | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as { schemaVersion?: unknown; platforms?: unknown; attempt?: unknown }
  if (record.schemaVersion !== 1 || !Array.isArray(record.platforms)) return undefined
  const platforms: SetupPlatformView[] = []
  for (const entry of record.platforms) {
    if (typeof entry !== 'object' || entry === null) return undefined
    const platform = entry as { id?: unknown; modes?: unknown }
    if (typeof platform.id !== 'string' || !Array.isArray(platform.modes)) return undefined
    const modes: SetupModeView[] = []
    for (const mode of platform.modes) {
      if (mode !== 'create' && mode !== 'repair') return undefined
      modes.push(mode)
    }
    platforms.push({ id: platform.id, modes })
  }
  if (record.attempt === null) return { schemaVersion: 1, platforms, attempt: null }
  if (typeof record.attempt !== 'object') return undefined
  const raw = record.attempt as Record<string, unknown>
  if (typeof raw.platform !== 'string' || (raw.mode !== 'create' && raw.mode !== 'repair')) return undefined
  if (!isSetupState(raw.state)) return undefined
  const attempt: NonNullable<ImSetupView['attempt']> = {
    platform: raw.platform,
    mode: raw.mode,
    state: raw.state,
    ...(typeof raw.appId === 'string' ? { appId: raw.appId } : {}),
    ...(typeof raw.qrUrl === 'string' ? { qrUrl: raw.qrUrl } : {}),
    ...(typeof raw.expiresAt === 'number' ? { expiresAt: raw.expiresAt } : {}),
    ...(typeof raw.remainingSeconds === 'number' ? { remainingSeconds: raw.remainingSeconds } : {}),
    ...(typeof raw.pollIntervalSeconds === 'number' ? { pollIntervalSeconds: raw.pollIntervalSeconds } : {}),
  }
  if (typeof raw.error === 'object' && raw.error !== null) {
    const error = raw.error as Record<string, unknown>
    if (!isSetupErrorCode(error.code) || typeof error.message !== 'string') return undefined
    attempt.error = { code: error.code, message: error.message }
  } else if (raw.error !== undefined) {
    return undefined
  }
  return { schemaVersion: 1, platforms, attempt }
}

/**
 * Fetch one setup snapshot over the same-origin route. A non-OK response or a
 * transport failure reads as `undefined`; the caller turns it into the
 * not-loaded display.
 * @param signal - cancellation signal owned by the poll cycle.
 * @returns the view, or `undefined` when the route is unavailable.
 */
export async function fetchImSetup(signal: AbortSignal): Promise<ImSetupView | undefined> {
  const response = await fetch(IM_SETUP_ROUTE_PATH, {
    method: 'GET',
    credentials: 'same-origin',
    redirect: 'error',
    cache: 'no-store',
    signal,
    headers: { Accept: 'application/json' },
  })
  if (!response.ok) return undefined
  return parseImSetup(await response.json())
}

/** 一次 start 请求的输入。 */
export type SetupStartInput = { platform: string; mode: 'create' } | { platform: string; mode: 'repair'; appId: string }

/**
 * Start one setup attempt through the start route; the answer is ignored — the
 * section refreshes its setup poller to read the fresh snapshot.
 * @param input - the platform, mode and (repair) target application.
 * @returns whether the route answered ok.
 */
export async function startImSetup(input: SetupStartInput): Promise<boolean> {
  const response = await fetch(IM_SETUP_START_ROUTE_PATH, {
    method: 'POST',
    credentials: 'same-origin',
    redirect: 'error',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(input),
  })
  if (!response.ok) return false
  return (await response.json() as { attempt?: unknown }).attempt !== undefined
}

/**
 * Cancel the active setup attempt through the cancel route.
 * @returns whether the route answered ok.
 */
export async function cancelImSetup(): Promise<boolean> {
  const response = await fetch(IM_SETUP_CANCEL_ROUTE_PATH, {
    method: 'POST',
    credentials: 'same-origin',
    redirect: 'error',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({}),
  })
  if (!response.ok) return false
  return (await response.json() as { attempt?: unknown }).attempt !== undefined
}

/** verify 路由支持的固定失败原因（与宿主词表同集）。 */
export type VerifyReasonView = 'invalid_credentials' | 'bot_unavailable' | 'verify_failed'

/** verify 路由的答案投影。 */
export interface VerifyAnswerView {
  valid: boolean
  name?: string
  openId?: string
  activated?: boolean
  reason?: VerifyReasonView
}

/**
 * Check one credential pair through the verify route without persisting it.
 * Any transport failure reads as `verify_failed` so the form can block on a
 * definite answer.
 * @param input - the platform, application id and secret to check.
 * @returns the answer, with `reason` set whenever `valid` is false.
 */
export async function verifyBinding(input: { platform: string; appId: string; secret: string }): Promise<VerifyAnswerView> {
  let response: Response
  try {
    response = await fetch(IM_SETUP_VERIFY_ROUTE_PATH, {
      method: 'POST',
      credentials: 'same-origin',
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(input),
    })
  } catch {
    return { valid: false, reason: 'verify_failed' }
  }
  if (!response.ok) return { valid: false, reason: 'verify_failed' }
  const value: unknown = await response.json()
  if (typeof value !== 'object' || value === null) return { valid: false, reason: 'verify_failed' }
  const record = value as Record<string, unknown>
  if (record.valid === true) {
    return {
      valid: true,
      ...(typeof record.name === 'string' ? { name: record.name } : {}),
      ...(typeof record.openId === 'string' ? { openId: record.openId } : {}),
      ...(record.activated === true || record.activated === false ? { activated: record.activated } : {}),
    }
  }
  const reason = record.reason === 'invalid_credentials' || record.reason === 'bot_unavailable' || record.reason === 'verify_failed'
    ? record.reason
    : 'verify_failed'
  return { valid: false, reason }
}
