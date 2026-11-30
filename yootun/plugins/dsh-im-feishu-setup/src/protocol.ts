/**
 * 飞书设备授权线协议（RFC 8628 Device Authorization Grant，直连实现）。协议
 * 常量与请求/响应封装对照 `@larksuiteoapi/node-sdk` 1.64.0–1.77.0 的
 * `registerApp` 区段（`lib/index.js` 的 `begin` / `requestRegistration` /
 * `startPolling` / `encodeAddons`）——端点属 SDK 内部协议而非开放平台 API 文档
 * 页，升级核对步骤见 README「升级」节。所有请求走 `ctx.http` 可调用形态（返回
 * 原始 `Response`、不做状态校验）：`authorization_pending` 等轮询答复以
 * HTTP 400 + JSON 体送达，便捷方法 `ctx.http.post` 会把它抛成错误，可调用形态
 * 才能自行解码响应体。响应体做 JSON 校验：未知字段忽略，缺字段抛
 * {@link SetupError}（kind `'protocol'`），响应原文不进任何错误消息。
 * @module
 */
import { gzipSync } from 'node:zlib'
import { SetupError } from './errors.ts'

/** 注册端点路径（SDK 1.64.0–1.77.0 的 `ENDPOINT`，未变化）。 */
export const REGISTRATION_PATH = '/oauth/v1/app/registration'

/** `expires_in` 缺省（秒）：验证链接与轮询的总有效期。 */
export const DEFAULT_EXPIRES_IN_SECONDS = 600

/** `interval` 缺省（秒）：轮询起点间隔；`slow_down` 到达后 +{@link SLOW_DOWN_INCREMENT_MS}。 */
export const DEFAULT_INTERVAL_SECONDS = 5

/** `slow_down` 到达后的间隔增量（毫秒；RFC 8628 §3.5 的惯例值，SDK 同值）。 */
export const SLOW_DOWN_INCREMENT_MS = 5000

/** 验证链接 `source` 参数的 SDK 前缀（SDK 固定为 `node-sdk/<source>`）。 */
export const SDK_NAME = 'node-sdk'

/** `tp` 参数的固定取值：标识链接来自 SDK 流程。 */
export const TP_VALUE = 'sdk'

/** 飞书（feishu.cn）品牌的启动页主机。 */
export const LAUNCHER_HOST_FEISHU = 'open.feishu.cn'

/** Lark（larksuite.com）品牌的启动页主机。 */
export const LAUNCHER_HOST_LARK = 'open.larksuite.com'

/** 飞书品牌的开放平台 API 主机（手动绑定校验的两个公开 API）。 */
export const OPEN_HOST_FEISHU = 'open.feishu.cn'

/** Lark 品牌的开放平台 API 主机。 */
export const OPEN_HOST_LARK = 'open.larksuite.com'

/** 品牌：协议域名按品牌成对（accounts / 启动页 / 开放 API）。 */
export type SetupDomain = 'feishu' | 'lark'

/** 启动页主机按品牌取值。 */
export function launcherHostOf(domain: SetupDomain): string {
  return domain === 'lark' ? LAUNCHER_HOST_LARK : LAUNCHER_HOST_FEISHU
}

/** 开放平台 API 主机按品牌取值。 */
export function openHostOf(domain: SetupDomain): string {
  return domain === 'lark' ? OPEN_HOST_LARK : OPEN_HOST_FEISHU
}

/** `begin` 请求的四字段表单（SDK 1.64.0–1.77.0 未见变化）。 */
export function beginForm(): URLSearchParams {
  return new URLSearchParams({
    action: 'begin',
    archetype: 'PersonalAgent',
    auth_method: 'client_secret',
    request_user_info: 'open_id',
  })
}

/** `poll` 请求的表单。 */
export function pollForm(deviceCode: string): URLSearchParams {
  return new URLSearchParams({ action: 'poll', device_code: deviceCode })
}

/** The transport the protocol talks through: `ctx.http`'s callable form returning the raw `Response`. */
export interface SetupHttp {
  /** One request; the caller reads `status` and decodes the body itself. */
  (url: string, config: { method: string; data: URLSearchParams; signal?: AbortSignal }): Promise<Response>
}

/** Validated `begin` answer: the verification link plus the device-code bookkeeping. */
export interface BeginAnswer {
  /** The landing page URL the SDK returned (`verification_uri_complete`, pre-`from`/`source`/`tp`). */
  verificationUriComplete: string
  /** The device code every poll carries (`device_code`). */
  deviceCode: string
  /** Total validity of the attempt in seconds (`expires_in`). */
  expiresInSeconds: number
  /** Initial poll interval in seconds (`interval`). */
  intervalSeconds: number
}

/** One successful poll: the created (or updated) application's credentials. */
export interface PollSuccess {
  kind: 'success'
  /** The application id (`client_id`, `cli_…`). */
  clientId: string
  /** The application secret (`client_secret`). */
  clientSecret: string
  /** The authorizing user's open id when the platform returned it (`user_info.open_id`). */
  openId?: string
  /** The tenant brand when the platform reported it (`user_info.tenant_brand`) — `lark` moves later polls to the Lark accounts host. */
  tenantBrand?: TenantBrand
}

/** The user has not completed authorization yet — keep polling. */
export interface PollPending {
  kind: 'pending'
}

/** The poll rate was rejected — back the interval off and keep polling. */
export interface PollSlowDown {
  kind: 'slow_down'
}

/** One terminal poll answer: the user denied, or the device code expired. */
export interface PollDenied {
  kind: 'denied'
  /** `access_denied` (the user refused) or `expired_token` (the device code expired first). */
  code: 'access_denied' | 'expired_token'
}

/** All poll kinds the machine distinguishes（品牌切换不在其中：它由成功答复的
 * `user_info.tenant_brand` 携带，机器人在把答复当成功处理前先消费它）。 */
export type PollAnswer = PollSuccess | PollPending | PollSlowDown | PollDenied

/** Decoded JSON body of one protocol answer; unknown fields are ignored. */
interface ProtocolBody {
  [key: string]: unknown
}

/**
 * Decode one response body as JSON, tolerating any content type. A non-JSON
 * body is a protocol violation (the caller turns it into a fixed public code;
 * the raw text never enters an error message).
 * @param response - the answered `Response`.
 * @returns the parsed body.
 * @throws {SetupError} the body was not JSON.
 */
async function decodeJson(response: Response): Promise<ProtocolBody> {
  let parsed: unknown
  try {
    parsed = JSON.parse(await response.text())
  } catch {
    throw new SetupError('protocol', 'the registration endpoint answered a non-JSON body')
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new SetupError('protocol', 'the registration endpoint answered a non-object body')
  }
  return parsed as ProtocolBody
}

/** Read one string field, rejecting absence and non-strings (a protocol violation). */
function stringField(body: ProtocolBody, key: string): string {
  const value = body[key]
  if (typeof value !== 'string' || value.length === 0) {
    throw new SetupError('protocol', `the registration answer carries no ${key}`)
  }
  return value
}

/** Read one numeric field with a fallback when absent or unusable. */
function numberField(body: ProtocolBody, key: string, fallback: number): number {
  const value = body[key]
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return fallback
  return value
}

/**
 * `action=begin`: open one device-authorization attempt. A non-2xx status or a
 * malformed body is a protocol failure; the caller surfaces it as the fixed
 * `registration_failed` code.
 * @param http - the `ctx.http` callable form.
 * @param options - the accounts host to begin on, the request timeout and the attempt's abort signal.
 * @returns the validated begin answer.
 * @throws {SetupError} kind `'protocol'` on any transport or body violation.
 */
export async function beginRegistration(
  http: SetupHttp,
  options: { accountsDomain: string; timeoutMs: number; signal?: AbortSignal },
): Promise<BeginAnswer> {
  let response: Response
  try {
    response = await http(`https://${options.accountsDomain}${REGISTRATION_PATH}`, {
      method: 'POST',
      data: beginForm(),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    })
  } catch (error: unknown) {
    // 传输故障（DNS / 超时 / abort）：协议层统一收敛，原文不进状态响应。
    void error
    throw new SetupError('protocol', 'the registration begin request failed')
  }
  if (!response.ok) {
    void response
    throw new SetupError('protocol', 'the registration begin request was refused')
  }
  const body = await decodeJson(response)
  return {
    verificationUriComplete: stringField(body, 'verification_uri_complete'),
    deviceCode: stringField(body, 'device_code'),
    expiresInSeconds: numberField(body, 'expires_in', DEFAULT_EXPIRES_IN_SECONDS),
    intervalSeconds: numberField(body, 'interval', DEFAULT_INTERVAL_SECONDS),
  }
}

/**
 * `action=poll`: one device-code poll. The platform answers `authorization_pending` /
 * `slow_down` with HTTP 400 + JSON, so the response is decoded regardless of its status.
 * An unknown `error` value (anything beyond the four documented codes) or a protocol
 * violation throws kind `'protocol'` — the machine converges it to the fixed
 * `registration_failed` code.
 * @param http - the `ctx.http` callable form.
 * @param options - the accounts host to poll (switches to the Lark host after a brand switch), the device code, the request timeout and the abort signal.
 * @returns one {@link PollAnswer}.
 * @throws {SetupError} kind `'protocol'` on a transport failure, a non-JSON body, a missing field or an unknown error code.
 */
export async function pollRegistration(
  http: SetupHttp,
  options: { accountsDomain: string; deviceCode: string; timeoutMs: number; signal?: AbortSignal },
): Promise<PollAnswer> {
  let response: Response
  try {
    response = await http(`https://${options.accountsDomain}${REGISTRATION_PATH}`, {
      method: 'POST',
      data: pollForm(options.deviceCode),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    })
  } catch (error: unknown) {
    void error
    throw new SetupError('protocol', 'the registration poll request failed')
  }
  const body = await decodeJson(response)
  // 成功：两枚凭据字段齐备即成功（与 SDK 的判定一致，其余字段忽略）。
  if (typeof body.client_id === 'string' && body.client_id.length > 0
    && typeof body.client_secret === 'string' && body.client_secret.length > 0) {
    const userInfo = typeof body.user_info === 'object' && body.user_info !== null
      ? body.user_info as ProtocolBody
      : undefined
    const openId = userInfo?.open_id
    const brand = userInfo?.tenant_brand
    return {
      kind: 'success',
      clientId: body.client_id,
      clientSecret: body.client_secret,
      ...(typeof openId === 'string' && openId.length > 0 ? { openId } : {}),
      ...(brand === 'feishu' || brand === 'lark' ? { tenantBrand: brand } : {}),
    }
  }
  switch (body.error) {
    case 'authorization_pending': return { kind: 'pending' }
    case 'slow_down': return { kind: 'slow_down' }
    case 'access_denied': return { kind: 'denied', code: 'access_denied' }
    case 'expired_token': return { kind: 'denied', code: 'expired_token' }
    default: throw new SetupError('protocol', 'the registration poll answered an unknown error')
  }
}

/** The tenant brand one successful poll may carry (`user_info.tenant_brand`); it must precede its readers. */
export type TenantBrand = 'feishu' | 'lark'

/**
 * The tenant brand of one successful poll, when the platform reported it.
 * @param answer - the successful poll answer.
 * @returns the brand, or `undefined` when the platform did not report one.
 */
export function tenantBrandOf(answer: PollSuccess): TenantBrand | undefined {
  const raw = (answer as { userInfo?: { tenantBrand?: unknown } }).userInfo
  return raw?.tenantBrand === 'lark' ? 'lark' : raw?.tenantBrand === 'feishu' ? 'feishu' : undefined
}

/** Addons pre-filled into the confirm page: incremental scopes, events and callbacks. */
export interface RegistrationAddons {
  /** `preset: false` keeps the landing page from pre-enabling its default preset. */
  preset?: boolean
  /** Tenant / user scopes to request. */
  scopes?: { tenant?: string[]; user?: string[] }
  /** Events to subscribe, per tenant / user. */
  events?: { items?: { tenant?: string[]; user?: string[] } }
  /** Callbacks (card actions) to subscribe. */
  callbacks?: { items?: string[] }
}

/** The addons JSON's allowed top-level keys (SDK whitelist; unknown keys throw). */
const ADDONS_KEYS = ['preset', 'scopes', 'events', 'callbacks'] as const

/** Validate one plain object with an exact key set (the SDK's `assertPlainObject` + `assertAllowedKeys`). */
function assertObject(value: unknown, path: string, keys: readonly string[]): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new SetupError('protocol', `${path} must be an object`)
  }
  const record = value as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (!keys.includes(key)) throw new SetupError('protocol', `${path}.${key} is not an allowed key`)
  }
  return record
}

/** Validate one string array (the SDK's `validateStringArray`). */
function stringArray(value: unknown, path: string): string[] {
  if (!Array.isArray(value)) throw new SetupError('protocol', `${path} must be an array of strings`)
  return value.map((item, index) => {
    if (typeof item !== 'string' || item.length === 0) {
      throw new SetupError('protocol', `${path}[${String(index)}] must be a non-empty string`)
    }
    return item
  })
}

/**
 * Validate one addons manifest against the SDK's whitelist and shape. An empty
 * payload (no scope, event or callback item) is illegal unless `preset` is
 * exactly `false` — the landing page would otherwise have nothing to confirm.
 * @param addons - the manifest to validate.
 * @returns the manifest, narrowed (unknown keys and non-boolean preset rejected).
 * @throws {SetupError} on any whitelist, shape or empty-payload violation.
 */
export function normalizeAddons(addons: RegistrationAddons): RegistrationAddons {
  const source = assertObject(addons, 'addons', ADDONS_KEYS)
  const normalized: RegistrationAddons = {}
  let itemCount = 0
  if (source.preset !== undefined) {
    if (typeof source.preset !== 'boolean') throw new SetupError('protocol', 'addons.preset must be a boolean')
    normalized.preset = source.preset
  }
  if (source.scopes !== undefined) {
    const scopes = assertObject(source.scopes, 'addons.scopes', ['tenant', 'user'])
    normalized.scopes = {}
    for (const key of ['tenant', 'user'] as const) {
      if (scopes[key] === undefined) continue
      const items = stringArray(scopes[key], `addons.scopes.${key}`)
      itemCount += items.length
      normalized.scopes[key] = items
    }
  }
  if (source.events !== undefined) {
    const events = assertObject(source.events, 'addons.events', ['items'])
    normalized.events = {}
    if (events.items !== undefined) {
      const items = assertObject(events.items, 'addons.events.items', ['tenant', 'user'])
      normalized.events.items = {}
      for (const key of ['tenant', 'user'] as const) {
        if (items[key] === undefined) continue
        const list = stringArray(items[key], `addons.events.items.${key}`)
        itemCount += list.length
        normalized.events.items[key] = list
      }
    }
  }
  if (source.callbacks !== undefined) {
    const callbacks = assertObject(source.callbacks, 'addons.callbacks', ['items'])
    normalized.callbacks = {}
    if (callbacks.items !== undefined) {
      const items = stringArray(callbacks.items, 'addons.callbacks.items')
      itemCount += items.length
      normalized.callbacks.items = items
    }
  }
  if (itemCount === 0 && normalized.preset !== false) {
    throw new SetupError('protocol', 'addons must carry at least one item, or set preset to false')
  }
  return normalized
}

/**
 * Encode one validated addons manifest the way the SDK does for the URL:
 * `JSON → gzip → base64 → URL-safe`（`+ → -`、`/ → _`、去 `=`）.
 * @param addons - the manifest to encode (validated first).
 * @returns the URL parameter value.
 * @throws {SetupError} on any whitelist, shape or empty-payload violation.
 */
export function encodeAddons(addons: RegistrationAddons): string {
  const json = JSON.stringify(normalizeAddons(addons))
  return gzipSync(Buffer.from(json, 'utf8')).toString('base64').replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

/** Options of one verification link build. */
export interface VerificationUrlOptions {
  /** The setup mode: `create` adds `createOnly=true`, `repair` adds `clientID=<appId>`. */
  mode: 'create' | 'repair'
  /** The target application of a repair link (`clientID`). */
  appId?: string
  /** The `source` parameter suffix (`node-sdk/<source>`). */
  source?: string
  /** Application name preset, `{user}` placeholder allowed (create only). */
  appName?: string
  /** Application description preset (create only). */
  appDesc?: string
  /** The addons manifest carried as the `addons` parameter. */
  addons: RegistrationAddons
}

/**
 * Build the QR verification URL from a begin answer, reproducing the SDK's
 * parameter set: `from=sdk`、`source=node-sdk/<source>`、`tp=sdk`、mode 参数
 * （`createOnly=true` 或 `clientID`）、应用预设（`name` / `desc`，仅 create）与
 * `addons`。与 SDK 一致：`createOnly` 与 `clientID` 同传时落地页以 `createOnly`
 * 优先，本构建按模式只写其一。
 * @param begin - the begin answer the link builds from.
 * @param options - mode, source, presets and addons.
 * @returns the absolute verification URL.
 * @throws {SetupError} when the begin answer's URL is not absolute or the addons manifest is invalid.
 */
export function buildVerificationUrl(begin: BeginAnswer, options: VerificationUrlOptions): string {
  let url: URL
  try {
    url = new URL(begin.verificationUriComplete)
  } catch {
    throw new SetupError('protocol', 'the begin answer carries no absolute verification URL')
  }
  url.searchParams.set('from', 'sdk')
  url.searchParams.set('source', options.source === undefined || options.source.length === 0 ? SDK_NAME : `${SDK_NAME}/${options.source}`)
  url.searchParams.set('tp', TP_VALUE)
  // 应用预设仅 create：repair 不得改写既有应用的名称与描述。
  if (options.mode === 'create') {
    if (options.appName !== undefined) url.searchParams.set('name', options.appName)
    if (options.appDesc !== undefined) url.searchParams.set('desc', options.appDesc)
    url.searchParams.set('createOnly', 'true')
  } else if (options.appId !== undefined) {
    url.searchParams.set('clientID', options.appId)
  }
  url.searchParams.set('addons', encodeAddons(options.addons))
  return url.toString()
}

/** Guards of one verification URL, per mode. */
export interface LauncherUrlOptions {
  /** The brand the launcher host must match. */
  domain: SetupDomain
  /** The expected application of a repair link; a create link omits it. */
  appId?: string
}

/**
 * Assert one QR verification URL is safe to hand to the browser: HTTPS, no
 * port or credentials, the brand's launcher host, exactly one `tp=sdk`, one
 * non-empty `addons`, no `{{` / `}}` placeholder anywhere in the parameters,
 * and — repair only — exactly one `clientID` equal to the target application
 * and no `createOnly` (a repair link must never fall back to the create flow).
 * Create links are built by this package itself; the assert is the last guard
 * before the URL reaches the settings page.
 * @param url - the URL to assert.
 * @param options - the expected brand and, for repair, the target application.
 * @throws {SetupError} on any violation; the message carries no parameter value.
 */
export function assertLauncherUrl(url: string, options: LauncherUrlOptions): void {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new SetupError('protocol', 'the verification URL is not absolute')
  }
  const transportProviders = parsed.searchParams.getAll('tp')
  const addons = parsed.searchParams.getAll('addons')
  const clientIds = parsed.searchParams.getAll('clientID')
  const placeholder = [...parsed.searchParams.values()].some(value => value.includes('{{') || value.includes('}}'))
  if (parsed.protocol !== 'https:'
    || parsed.hostname !== launcherHostOf(options.domain)
    || parsed.port !== ''
    || parsed.username !== ''
    || parsed.password !== ''
    || transportProviders.length !== 1
    || transportProviders[0] !== TP_VALUE
    || addons.length !== 1
    || addons[0]?.trim() === ''
    || placeholder) {
    throw new SetupError('protocol', 'the verification URL failed the safety checks')
  }
  if (options.appId !== undefined
    && (clientIds.length !== 1 || clientIds[0] !== options.appId || parsed.searchParams.has('createOnly'))) {
    throw new SetupError('protocol', 'the repair URL does not target its application')
  }
}
