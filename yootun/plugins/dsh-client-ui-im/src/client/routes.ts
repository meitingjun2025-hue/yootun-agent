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

/** 机器人组合覆写的客户端投影（与服务端词表同集）。 */
export interface BotCompositionOverridesView {
  /** Agent preset 覆写。 */
  agentPreset?: string
  /** 模型提供方路由覆写。 */
  provider?: string
  /** 模型 id 覆写。 */
  model?: string
  /** 工作目录覆写。 */
  cwd?: string
}

/** 机器人行的组合覆写形态（与 wire 词表同集，只含四个部署标量键）。 */
export type BotCompositionRow = BotCompositionOverridesView

/** 平台的扫码接入能力投影（与 host 半 `ImPlatformSetup` 同集；状态路由 `platforms[].setup`）。 */
export interface ImPlatformSetupView {
  /** 该平台的 setup 路由前缀（本平台 poller 与 start / input / cancel 动作的路径）。 */
  route: string
  /** 该平台支持的模式。 */
  modes: SetupModeView[]
  /** 接入前是否必须填显示名。 */
  label: 'required' | 'optional'
}

/** 一条待核对登记的客户端投影（状态路由 `bindingVerifications[]` 行）。 */
export interface BindingVerificationNoticeView {
  /** 待核对写指向的机器人注册表 id；目标记录已删除的行省略。 */
  botId?: string
  /** 待核对写的平台 id。 */
  platform: string
  /** 未获远端回执的操作。 */
  action: 'bind' | 'unbind'
  /** 待核对标记的落盘时间（ISO 8601）。 */
  recordedAt: string
}

/** 状态路由 200 响应的客户端投影（wire 解析产物）。 */
export interface ImStatusView {
  /** Wire format version. */
  schemaVersion: 1
  /** 服务端注册表提交的单调计数（进程内，不落盘）；测试断言新鲜度用，客户端不据其分支。 */
  revision?: number
  /** 部署生效的默认工作目录（覆写缺席时工作区行的显示值）。 */
  workspaceDir?: string
  /** 平台目录投影（绑定表单与扫码能力数据驱动）。 */
  platforms: {
    id: string
    fields: { key: string; secret: boolean }[]
    /** 扫码接入能力；缺席表示该平台没有扫码接入（前端判断能力只读这里）。 */
    setup?: ImPlatformSetupView
    /** 是否提供手动绑定表单。 */
    manual: boolean
  }[]
  /** 机器人行。 */
  bots: {
    id: string
    platform: string
    label: string
    principal: string
    enabled: boolean
    state: ImBotStateView
    /** 该机器人的派生默认目录（旧服务端响应缺席；读侧按可选处理）。 */
    defaultCwd?: string
    reason?: string
    lastErrorAt?: string
    /** 记录的组合覆写原样回传；无覆写省略。 */
    composition?: BotCompositionRow
    /** 绑定时间平台返回的接入点；无则省略（排障用，客户端不据其分支）。 */
    endpoint?: string
  }[]
  /**
   * 待核对的登记写（旧服务端响应缺席；核对提示是辅助信息，畸形的行被丢弃而
   * 不拒绝整个负载——机器人列表与接入动作不因提示字段受损）。
   */
  bindingVerifications?: BindingVerificationNoticeView[]
  /** 核对标记落盘不可用，逐项提示不可信（读侧给通用核对引导）。 */
  bindingVerificationsDegraded?: boolean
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
  const record = value as { schemaVersion?: unknown; revision?: unknown; workspaceDir?: unknown; platforms?: unknown; bots?: unknown; bindingVerifications?: unknown; bindingVerificationsDegraded?: unknown }
  if (record.schemaVersion !== 1 || !Array.isArray(record.platforms) || !Array.isArray(record.bots)) return undefined
  const platforms: ImStatusView['platforms'] = []
  for (const entry of record.platforms) {
    if (typeof entry !== 'object' || entry === null) return undefined
    const platform = entry as { id?: unknown; fields?: unknown; setup?: unknown; manual?: unknown }
    if (typeof platform.id !== 'string' || !Array.isArray(platform.fields)) return undefined
    const fields: { key: string; secret: boolean }[] = []
    for (const field of platform.fields) {
      if (typeof field !== 'object' || field === null) return undefined
      const shape = field as { key?: unknown; secret?: unknown }
      if (typeof shape.key !== 'string' || typeof shape.secret !== 'boolean') return undefined
      fields.push({ key: shape.key, secret: shape.secret })
    }
    // setup 与 manual 同口径：存在即必须合法，形态畸形让整个负载被拒绝
    // （静默降级会让扫码入口消失且无从排查）。
    const setup = platform.setup === undefined ? undefined : parsePlatformSetup(platform.setup)
    if (platform.setup !== undefined && setup === undefined) return undefined
    const manual = platform.manual === true || platform.manual === false ? platform.manual : undefined
    if (manual === undefined) return undefined
    platforms.push({ id: platform.id, fields, ...(setup !== undefined ? { setup } : {}), manual })
  }
  const bots: ImStatusView['bots'] = []
  for (const entry of record.bots) {
    if (typeof entry !== 'object' || entry === null) return undefined
    const bot = entry as Record<string, unknown>
    if (typeof bot.id !== 'string' || typeof bot.platform !== 'string' || typeof bot.label !== 'string'
      || typeof bot.principal !== 'string' || typeof bot.enabled !== 'boolean') return undefined
    const state = bot.state
    if (state !== 'online' && state !== 'connecting' && state !== 'offline' && state !== 'displaced' && state !== 'fatal') return undefined
    const composition = isCompositionRow(bot.composition)
    bots.push({
      id: bot.id,
      platform: bot.platform,
      label: bot.label,
      principal: bot.principal,
      enabled: bot.enabled,
      state,
      ...(typeof bot.defaultCwd === 'string' ? { defaultCwd: bot.defaultCwd } : {}),
      ...(typeof bot.reason === 'string' ? { reason: bot.reason } : {}),
      ...(typeof bot.lastErrorAt === 'string' ? { lastErrorAt: bot.lastErrorAt } : {}),
      ...(composition !== undefined ? { composition } : {}),
      ...(typeof bot.endpoint === 'string' ? { endpoint: bot.endpoint } : {}),
    })
  }
  return {
    schemaVersion: 1,
    ...(typeof record.revision === 'number' ? { revision: record.revision } : {}),
    ...(typeof record.workspaceDir === 'string' ? { workspaceDir: record.workspaceDir } : {}),
    platforms,
    bots,
    ...parseVerificationNotices(record.bindingVerifications),
    ...(record.bindingVerificationsDegraded === true ? { bindingVerificationsDegraded: true } : {}),
  }
}

/**
 * Parse the pending-verification rows off a status payload. The hints are
 * auxiliary: a malformed field or row is dropped instead of rejecting the
 * payload, so the bot list and the setup actions keep working.
 * @param value - the unknown `bindingVerifications` value.
 * @returns the object holding the usable rows, or `{}` when none is usable.
 */
function parseVerificationNotices(value: unknown): { bindingVerifications?: BindingVerificationNoticeView[] } {
  if (!Array.isArray(value)) return {}
  const notices: BindingVerificationNoticeView[] = []
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null) continue
    const row = entry as Record<string, unknown>
    if (typeof row.platform !== 'string' || row.platform.length === 0) continue
    if (row.action !== 'bind' && row.action !== 'unbind') continue
    if (typeof row.recordedAt !== 'string' || row.recordedAt.length === 0) continue
    if (row.botId !== undefined && (typeof row.botId !== 'string' || row.botId.length === 0)) continue
    notices.push({
      platform: row.platform,
      action: row.action,
      recordedAt: row.recordedAt,
      ...(typeof row.botId === 'string' ? { botId: row.botId } : {}),
    })
  }
  return notices.length > 0 ? { bindingVerifications: notices } : {}
}

/**
 * Parse one platform's setup capability off a status payload: a `route` /
 * `modes` / `label` triple with a closed mode vocabulary; absent reads as no
 * capability.
 * @param value - the unknown `setup` value.
 * @returns the capability, or `undefined` when absent or unusable.
 */
function parsePlatformSetup(value: unknown): ImPlatformSetupView | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as { route?: unknown; modes?: unknown; label?: unknown }
  if (typeof record.route !== 'string' || record.route.length === 0 || !Array.isArray(record.modes)) return undefined
  const modes: SetupModeView[] = []
  for (const mode of record.modes) {
    if (mode !== 'create' && mode !== 'repair') return undefined
    modes.push(mode)
  }
  if (record.label !== 'required' && record.label !== 'optional') return undefined
  return { route: record.route, modes, label: record.label }
}

/** 组合覆写的已知键集（与服务端 upsert 校验同集）。 */
const COMPOSITION_OVERRIDE_KEYS = ['agentPreset', 'provider', 'model', 'cwd'] as const

/**
 * Whether one unknown value is a usable composition-override row: a plain
 * object whose known keys carry non-empty strings. Unknown keys are ignored
 * (forward compatibility); a known key with a non-string or empty value
 * rejects the row.
 * @param value - the unknown value.
 * @returns the narrowed row, or `undefined` when unusable.
 */
function isCompositionRow(value: unknown): BotCompositionRow | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const source = value as Record<string, unknown>
  const row: BotCompositionRow = {}
  for (const key of COMPOSITION_OVERRIDE_KEYS) {
    const entry = source[key]
    if (entry === undefined) continue
    if (typeof entry !== 'string' || entry.length === 0) return undefined
    row[key] = entry
  }
  return row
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

/** 一次常用配置保存的输入（按 id 的 upsert 更新；更新不需要 secret）。 */
export interface BotConfigInput {
  /** 注册表 id（更新的目标记录）。 */
  id: string
  /** 平台 id。 */
  platform: string
  /** 主键字段键（`appId` / `botId`）。 */
  principalKey: string
  /** 主键值（原样回传，服务端按它定位同主键记录）。 */
  principalValue: string
  /** 显示名（原样回传；validateUpsert 缺省时取主键值，不能省）。 */
  label: string
  /** 启用旗标（原样回传；validateUpsert 缺省时取 true，不能省）。 */
  enabled: boolean
  /**
   * 组合覆写的完整集合（整体替换语义）：不含的键即清掉该覆写。
   * `agentPreset` 沿用记录既有覆写；`provider` / `model` 成对出现或同时缺席
   * （跟随 DSH 默认）；`cwd` 仅在用户覆写工作目录时携带。
   */
  composition: BotCompositionOverridesView
}

/**
 * Save one bot's composition overrides through the upsert route. Updating an
 * existing record needs no secret; the label and the enabled flag ride along
 * because the server defaults them (`label` → principal, `enabled` → true).
 * @param input - the current row values plus the full override set.
 * @returns whether the route answered ok.
 */
export async function saveBotConfig(input: BotConfigInput): Promise<boolean> {
  const response = await fetch(IM_BOTS_ROUTE_PATH, {
    method: 'POST',
    credentials: 'same-origin',
    redirect: 'error',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      id: input.id,
      platform: input.platform,
      [input.principalKey]: input.principalValue,
      label: input.label,
      enabled: input.enabled,
      composition: input.composition,
    }),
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

/** setup 快照携带的公共错误码（飞书与微信两台状态机词表的并集）。 */
export type SetupErrorCodeView =
  | 'access_denied'
  | 'expired_token'
  | 'registration_failed'
  | 'credentials_callback_failed'
  | 'app_mismatch'
  | 'invalid_credentials'
  | 'qr_request_rejected'
  | 'poll_failed'
  | 'invalid_response'
  | 'already_bound'
  | 'verify_code_blocked'
  | 'credentials_incomplete'

/** setup 快照的封闭状态词表。 */
export type SetupStateView =
  | 'idle'
  | 'starting'
  | 'qr_ready'
  | 'polling'
  | 'awaiting_input'
  | 'saving'
  | 'succeeded'
  | 'expired'
  | 'cancelled'
  | 'error'

/** setup 路由 200 响应的客户端投影。 */
export interface ImSetupView {
  /** Wire format version. */
  schemaVersion: 1
  /** 支持 setup 的平台能力表（保留以兼容读方；前端判断能力只读状态路由的 `platforms[].setup`）。 */
  platforms: SetupPlatformView[]
  /** 当前（或最近一次）attempt 的快照；从未 start 过为 null。 */
  attempt: {
    platform: string
    mode: SetupModeView
    appId?: string
    /** 本次尝试的显示名（客户名称或应用名）；缺席时扫码标题用平台通用词条。 */
    label?: string
    state: SetupStateView
    qrUrl?: string
    expiresAt?: number
    remainingSeconds?: number
    pollIntervalSeconds?: number
    /** 已扫码标记（polling 且平台已确认扫码）。 */
    detail?: 'scanned'
    error?: { code: SetupErrorCodeView; message: string }
  } | null
}

/** 快照仍需要轮询的活动状态（setup 轮询器据此启停定时；awaiting_input 等用户输入配对码）。 */
export const ACTIVE_SETUP_STATES: readonly SetupStateView[] = ['starting', 'qr_ready', 'polling', 'awaiting_input', 'saving']

/** 封闭状态词表，用于 wire 校验。 */
const SETUP_STATES: readonly SetupStateView[] = [...ACTIVE_SETUP_STATES, 'succeeded', 'expired', 'cancelled', 'error', 'idle']

/** 封闭错误码词表，用于 wire 校验。 */
const SETUP_ERROR_CODES: readonly SetupErrorCodeView[] = [
  'access_denied', 'expired_token', 'registration_failed', 'credentials_callback_failed', 'app_mismatch', 'invalid_credentials',
  'qr_request_rejected', 'poll_failed', 'invalid_response', 'already_bound', 'verify_code_blocked', 'credentials_incomplete',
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
  if (raw.detail !== undefined && raw.detail !== 'scanned') return undefined
  const attempt: NonNullable<ImSetupView['attempt']> = {
    platform: raw.platform,
    mode: raw.mode,
    state: raw.state,
    ...(typeof raw.appId === 'string' ? { appId: raw.appId } : {}),
    ...(typeof raw.label === 'string' ? { label: raw.label } : {}),
    ...(typeof raw.qrUrl === 'string' ? { qrUrl: raw.qrUrl } : {}),
    ...(typeof raw.expiresAt === 'number' ? { expiresAt: raw.expiresAt } : {}),
    ...(typeof raw.remainingSeconds === 'number' ? { remainingSeconds: raw.remainingSeconds } : {}),
    ...(typeof raw.pollIntervalSeconds === 'number' ? { pollIntervalSeconds: raw.pollIntervalSeconds } : {}),
    ...(raw.detail === 'scanned' ? { detail: 'scanned' as const } : {}),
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
 * Fetch one setup snapshot over one platform's setup route. A non-OK response
 * or a transport failure reads as `undefined`; the caller turns it into the
 * not-loaded display.
 * @param signal - cancellation signal owned by the poll cycle.
 * @param route - the platform's setup route prefix (`platforms[].setup.route`).
 * @returns the view, or `undefined` when the route is unavailable.
 */
export async function fetchImSetup(signal: AbortSignal, route: string): Promise<ImSetupView | undefined> {
  const response = await fetch(route, {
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

/** 一次 start 请求的输入；create 的显示名只有要求接入名的平台携带。 */
export type SetupStartInput =
  | { platform: string; mode: 'create'; label?: string }
  | { platform: string; mode: 'repair'; appId: string }

/**
 * Start one setup attempt through one platform's start route; the answer is
 * ignored — the section refreshes its setup poller to read the fresh snapshot.
 * @param route - the platform's setup route prefix.
 * @param input - the platform, mode, customer label of a create and (repair) target application.
 * @returns whether the route answered ok.
 */
export async function startImSetup(route: string, input: SetupStartInput): Promise<boolean> {
  const response = await fetch(`${route}/start`, {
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
 * Cancel the active setup attempt through one platform's cancel route.
 * @param route - the platform's setup route prefix.
 * @returns whether the route answered ok.
 */
export async function cancelImSetup(route: string): Promise<boolean> {
  const response = await fetch(`${route}/cancel`, {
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

/** One pairing-code submission's outcome: `ok`, or which side rejected it. */
export type SetupSubmitOutcome =
  /** The route answered 200 with a snapshot. */
  | 'ok'
  /** The route answered 400 — the server rejected the body (the same-rules format check). */
  | 'invalid'
  /** The route answered 409 or an unusable body — the attempt's state moved (the poll cycle refreshes it). */
  | 'conflict'
  /** A transport failure or a non-OK status outside the matrix — the route may be down. */
  | 'unreachable'

/**
 * Submit the pairing code of an `awaiting_input` attempt through one
 * platform's input route.
 * @param route - the platform's setup route prefix.
 * @param input - the platform and the pairing code (trimmed by the caller; the
 *   server re-validates).
 * @returns which side rejected the submission, so the form can show the
 *   format copy only for a server-side format rejection.
 */
export async function submitImSetupCode(route: string, input: { platform: string; code: string }): Promise<SetupSubmitOutcome> {
  let response: Response
  try {
    response = await fetch(`${route}/input`, {
      method: 'POST',
      credentials: 'same-origin',
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(input),
    })
  } catch {
    return 'unreachable'
  }
  if (response.status === 400) return 'invalid'
  if (response.status !== 200) return 'conflict'
  let value: { attempt?: unknown } | undefined
  try {
    value = await response.json() as { attempt?: unknown }
  } catch {
    return 'conflict'
  }
  return value.attempt !== undefined ? 'ok' : 'conflict'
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
