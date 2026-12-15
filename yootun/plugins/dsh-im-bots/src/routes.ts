/**
 * 同源状态路由（设计规格 7.3 / M3 契约）：`GET /api/desktop/yootun/im/status`
 * 只读快照；`POST /api/desktop/yootun/im/bots`（upsert）与
 * `POST /api/desktop/yootun/im/bots/delete`（解绑）。信任判定与错误码沿用
 * `dsh-managed-mcp` 状态路由的口径（loopback 远端、显式 cross-site 拒绝、显式
 * Origin 精确匹配、Desktop 剥双头放行；非本方法 405、不信任 403、卸载中 503、
 * 请求体违约 400），写路由的内部故障以 500 `internal_error` 收敛且响应体永不
 * 回显 secret。
 * @module
 */
import type { ImStatusResponse } from '@yootun/dsh-im-kit'
import { permitted } from '@yootun/dsh-workbench-host-kit'
import { ENDPOINT_MAX_LENGTH, OWNER_ID_MAX_LENGTH, type BotComposition } from './registry.ts'

/** 请求体上限（bytes；与 managed-mcp 状态路由同口径）。 */
export const MAX_BODY_BYTES = 64 * 1024

/** GET 状态路由路径。 */
export const IM_STATUS_PATH = '/api/desktop/yootun/im/status'

/** upsert 写路由路径。 */
export const IM_BOTS_PATH = '/api/desktop/yootun/im/bots'

/** 解绑写路由路径。 */
export const IM_BOTS_DELETE_PATH = '/api/desktop/yootun/im/bots/delete'

/** The minimal request face the routes read (a structural subset of `IncomingMessage`). */
export interface ImRouteRequest {
  /** HTTP method. */
  readonly method?: string | undefined
  /** Remote address (the trust decision's loopback baseline). */
  readonly socket: { readonly remoteAddress?: string | undefined }
  /** Request headers (the Origin / Sec-Fetch-Site trust markers). */
  readonly headers: Record<string, unknown>
  /** Request body stream. */
  [Symbol.asyncIterator](): AsyncIterator<string | Buffer>
}

/** The minimal response face the routes write (a structural subset of `ServerResponse`). */
export interface ImRouteResponse {
  /** HTTP status code. */
  statusCode: number
  /** Set one response header. */
  setHeader(name: string, value: string): void
  /** End the response with a JSON body. */
  end(body?: string | undefined): void
}

/** 同源信任判定（kit 单一实现，与其余 yootun Host 路由同口径）。 */
export { permitted } from '@yootun/dsh-workbench-host-kit'

/**
 * Read the request body under the size cap and require the empty-body
 * contract: no bytes at all or a single empty JSON object.
 * @param req - incoming request.
 * @returns whether the body is acceptable.
 */
async function isEmptyBody(req: ImRouteRequest): Promise<boolean> {
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += bytes.byteLength
    if (size > MAX_BODY_BYTES) return false
    chunks.push(bytes)
  }
  if (chunks.length === 0) return true
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) && Object.keys(parsed).length === 0
  } catch (error: unknown) {
    // JSON 解析失败即违反空对象契约；体为空时不会进入本分支。
    void error
    return false
  }
}

/**
 * Read and parse a bounded JSON object body; malformed or non-object bodies
 * answer `{}` so the caller's validation rejects deterministically.
 * @param req - incoming request.
 * @returns the parsed object.
 * @throws {Error} the body exceeded {@link MAX_BODY_BYTES}.
 */
async function readJsonObjectBody(req: ImRouteRequest): Promise<Record<string, unknown>> {
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += bytes.byteLength
    if (size > MAX_BODY_BYTES) throw new Error('yootun-im-bots: request body exceeds the size cap')
    chunks.push(bytes)
  }
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
    return parsed as Record<string, unknown>
  } catch (error: unknown) {
    // 解析失败按空体处理，校验层给出确定性拒绝。
    void error
    return {}
  }
}

function send(res: ImRouteResponse, code: number, payload: object): void {
  res.statusCode = code
  res.setHeader('cache-control', 'no-store')
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('x-content-type-options', 'nosniff')
  res.end(JSON.stringify(payload))
}

/**
 * One pending binding verification projected for the settings page: the
 * operation whose remote receipt is unverified. A row attached to a live bot
 * carries its registry id; a row whose target record has been deleted carries
 * none. The payload never carries the platform principal, the target digest,
 * or any request-body field.
 */
export interface ImBindingVerificationNotice {
  /** Registry id of the bot the pending write addresses; absent once its record is deleted. */
  botId?: string
  /** Platform id of the pending write. */
  platform: string
  /** The unverified operation. */
  action: 'bind' | 'unbind'
  /** ISO 8601 time the pending mark was recorded. */
  recordedAt: string
}

/**
 * The status payload with this plugin's binding-verification projection. The
 * extra fields are optional wire additions: readers of the base
 * {@linkcode ImStatusResponse} ignore them, and an older deployment omits them.
 */
export interface ImStatusSnapshot extends ImStatusResponse {
  /** Pending binding verifications, oldest first; absent while none is pending. */
  bindingVerifications?: ImBindingVerificationNotice[]
  /** The verification marks are unreadable or unwritable; the per-item hints cannot be trusted. */
  bindingVerificationsDegraded?: boolean
}

/** The snapshot source the GET route projects (the registry runtime's read face). */
export interface ImStatusSnapshotSource {
  /** Build the current read-only status payload. */
  snapshot(): ImStatusSnapshot
}

/**
 * Build the GET status route handler: GET only, the same trust decision as the
 * other yootun same-origin routes, the empty-body contract, 503 while the
 * plugin is disposing, and a payload that never carries secrets.
 * @param expectedOrigin - origin provider (the local webServer binds during init).
 * @param source - the snapshot source.
 * @param isDisposing - whether the plugin is currently unloading.
 * @returns the webServer route handler.
 */
export function createImStatusRouteHandler(
  expectedOrigin: () => string,
  source: ImStatusSnapshotSource,
  isDisposing: () => boolean,
): (req: ImRouteRequest, res: ImRouteResponse) => Promise<void> {
  return async (req, res) => {
    if (req.method !== 'GET') return send(res, 405, { status: 'error', reason: 'invalid_request' })
    if (!permitted(req, expectedOrigin())) return send(res, 403, { status: 'error', reason: 'forbidden' })
    if (isDisposing()) return send(res, 503, { status: 'error', reason: 'plugin_disposing' })
    if (!await isEmptyBody(req)) return send(res, 400, { status: 'error', reason: 'invalid_request' })
    send(res, 200, source.snapshot())
  }
}

/** One validated upsert request. */
export interface UpsertRequest {
  /** Registry id of an existing record to update; absent creates one. */
  id?: string
  /** Platform id of the adapter catalog. */
  platform: string
  /** Platform principal per the catalog fields (`appId` / `botId`). */
  principal: { key: string; value: string }
  /** New secret; absent on update keeps the stored credential. */
  secret?: string
  /** Display label (defaults to the principal value). */
  label: string
  /** Enabled flag (defaults to true). */
  enabled: boolean
  /** Composition overrides merged over the deployable defaults. */
  composition?: Partial<BotComposition>
  /** Binding-time endpoint the platform returned; absent on update keeps the stored one. */
  endpoint?: string
  /** Binding user's platform id; absent on update keeps the stored one. */
  ownerId?: string
}

/** One validated delete request. */
export interface DeleteRequest {
  /** Registry id of the record to remove. */
  id: string
}

/** A request rejected at the validation layer (400 `invalid_request`). */
export class InvalidRequestError extends Error {
  constructor(reason: string) {
    super(`yootun-im-bots: ${reason}`)
    this.name = 'InvalidRequestError'
  }
}

/**
 * Read one optional binding-time string field off an upsert body: present must
 * be a non-empty string within the bound.
 * @param body - the parsed request body.
 * @param key - the body field name.
 * @param maxLength - the length bound.
 * @returns the string value, or `undefined` when absent.
 * @throws {InvalidRequestError} on any violation.
 */
function optionalBodyField(body: Record<string, unknown>, key: 'endpoint' | 'ownerId', maxLength: number): string | undefined {
  const value = body[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.length === 0) {
    throw new InvalidRequestError(`${key} must be a non-empty string`)
  }
  if (value.length > maxLength) {
    throw new InvalidRequestError(`${key} must be at most ${String(maxLength)} characters`)
  }
  return value
}

/**
 * Validate one upsert body against the catalog projection (the principal field
 * is required per platform, the secret is required on create and optional on
 * update, and every other field is typed and bounded).
 * @param body - the parsed request body.
 * @param platforms - the catalog's platform projection.
 * @returns the validated request.
 * @throws {InvalidRequestError} on any violation.
 */
export function validateUpsert(body: Record<string, unknown>, platforms: { id: string; fields: { key: string; secret: boolean }[] }[]): UpsertRequest {
  if (body.platform === undefined) throw new InvalidRequestError('the upsert body names no platform')
  if (typeof body.platform !== 'string') throw new InvalidRequestError('platform must be a string')
  const entry = platforms.find(candidate => candidate.id === body.platform)
  if (entry === undefined) throw new InvalidRequestError(`platform ${JSON.stringify(body.platform)} is not in the catalog`)
  const principalField = entry.fields.find(field => !field.secret)
  if (principalField === undefined) throw new InvalidRequestError(`platform ${entry.id} declares no principal field`)
  const principalValue = body[principalField.key]
  if (typeof principalValue !== 'string' || principalValue.length === 0) {
    throw new InvalidRequestError(`platform ${entry.id} requires a non-empty ${principalField.key}`)
  }
  const id = body.id
  if (id !== undefined && (typeof id !== 'string' || id.length === 0)) throw new InvalidRequestError('id must be a non-empty string')
  const secret = body.secret
  if (secret !== undefined && (typeof secret !== 'string' || secret.length === 0)) throw new InvalidRequestError('secret must be a non-empty string')
  if (id === undefined && typeof secret !== 'string') throw new InvalidRequestError('a new binding requires a secret')
  const label = body.label
  if (label !== undefined && (typeof label !== 'string' || label.length === 0)) throw new InvalidRequestError('label must be a non-empty string')
  const enabled = body.enabled
  if (enabled !== undefined && typeof enabled !== 'boolean') throw new InvalidRequestError('enabled must be a boolean')
  const composition = body.composition
  let overrides: Partial<BotComposition> | undefined
  if (composition !== undefined) {
    if (typeof composition !== 'object' || composition === null || Array.isArray(composition)) {
      throw new InvalidRequestError('composition must be an object')
    }
    const source = composition as Record<string, unknown>
    const picked: Partial<BotComposition> = {}
    for (const [key, value] of Object.entries(source)) {
      if (key !== 'agentPreset' && key !== 'provider' && key !== 'model' && key !== 'cwd') {
        throw new InvalidRequestError(`composition.${key} is not a composition field`)
      }
      if (typeof value !== 'string' || value.length === 0) throw new InvalidRequestError(`composition.${key} must be a non-empty string`)
      picked[key] = value
    }
    overrides = picked
  }
  // 绑定时间的可选字段：endpoint 必须是可解析的 https URL（平台在绑定时返回
  // 的接入点）；ownerId 只要求非空与长度上限（ilink id 的字符形态不做假设）。
  const endpoint = optionalBodyField(body, 'endpoint', ENDPOINT_MAX_LENGTH)
  if (endpoint !== undefined) {
    let parsed: URL
    try {
      parsed = new URL(endpoint)
    } catch {
      throw new InvalidRequestError('endpoint must be a parseable URL')
    }
    if (parsed.protocol !== 'https:') throw new InvalidRequestError('endpoint must be an https URL')
  }
  const ownerId = optionalBodyField(body, 'ownerId', OWNER_ID_MAX_LENGTH)
  return {
    ...(typeof id === 'string' ? { id } : {}),
    platform: body.platform,
    principal: { key: principalField.key, value: principalValue },
    ...(typeof secret === 'string' ? { secret } : {}),
    label: typeof label === 'string' ? label : principalValue,
    enabled: enabled ?? true,
    ...(overrides !== undefined ? { composition: overrides } : {}),
    ...(endpoint !== undefined ? { endpoint } : {}),
    ...(ownerId !== undefined ? { ownerId } : {}),
  }
}

/**
 * Validate one delete body.
 * @param body - the parsed request body.
 * @returns the validated request.
 * @throws {InvalidRequestError} on any violation.
 */
export function validateDelete(body: Record<string, unknown>): DeleteRequest {
  if (typeof body.id !== 'string' || body.id.length === 0) throw new InvalidRequestError('the delete body names no id')
  return { id: body.id }
}

/** The upsert action the POST route drives (the registry runtime's write face). */
export interface ImBotsUpsertAction {
  /** Apply one validated upsert: credentials first, registry commit, then the mount reload. */
  upsert(request: UpsertRequest): Promise<{ id: string }>
}

/** The delete action the POST route drives. */
export interface ImBotsDeleteAction {
  /** Remove one record: registry commit, then credential unset and unmount. */
  remove(id: string): Promise<void>
}

/**
 * Build the upsert route handler: POST only, the shared trust decision, 503
 * while disposing, 400 for rejected bodies, 500 for internal write failures,
 * and a payload that never carries the secret.
 * @param expectedOrigin - origin provider.
 * @param platforms - the catalog projection the body is validated against.
 * @param action - the upsert action.
 * @param isDisposing - whether the plugin is currently unloading.
 * @returns the webServer route handler.
 */
export function createImBotsRouteHandler(
  expectedOrigin: () => string,
  platforms: () => { id: string; fields: { key: string; secret: boolean }[] }[],
  action: ImBotsUpsertAction,
  isDisposing: () => boolean,
): (req: ImRouteRequest, res: ImRouteResponse) => Promise<void> {
  return async (req, res) => {
    if (req.method !== 'POST') return send(res, 405, { status: 'error', reason: 'invalid_request' })
    if (!permitted(req, expectedOrigin())) return send(res, 403, { status: 'error', reason: 'forbidden' })
    if (isDisposing()) return send(res, 503, { status: 'error', reason: 'plugin_disposing' })
    let body: Record<string, unknown>
    let request: UpsertRequest
    try {
      body = await readJsonObjectBody(req)
      request = validateUpsert(body, platforms())
    } catch (error: unknown) {
      if (error instanceof InvalidRequestError) return send(res, 400, { status: 'error', reason: 'invalid_request' })
      // 体超限等读取故障与校验违约同码收敛（managed-mcp 口径），不透传内部消息。
      void error
      return send(res, 400, { status: 'error', reason: 'invalid_request' })
    }
    try {
      const record = await action.upsert(request)
      send(res, 200, { status: 'ok', bot: { id: record.id } })
    } catch (error: unknown) {
      // 身份冲突（id 失配）是请求违约，与体校验同码；其余内部故障以稳定码收敛，不透传原始错误。
      if (error instanceof InvalidRequestError) return send(res, 400, { status: 'error', reason: 'invalid_request' })
      void error
      send(res, 500, { status: 'error', reason: 'internal_error' })
    }
  }
}

/**
 * Build the delete route handler with the same response matrix as the upsert route.
 * @param expectedOrigin - origin provider.
 * @param action - the delete action.
 * @param isDisposing - whether the plugin is currently unloading.
 * @returns the webServer route handler.
 */
export function createImBotsDeleteRouteHandler(
  expectedOrigin: () => string,
  action: ImBotsDeleteAction,
  isDisposing: () => boolean,
): (req: ImRouteRequest, res: ImRouteResponse) => Promise<void> {
  return async (req, res) => {
    if (req.method !== 'POST') return send(res, 405, { status: 'error', reason: 'invalid_request' })
    if (!permitted(req, expectedOrigin())) return send(res, 403, { status: 'error', reason: 'forbidden' })
    if (isDisposing()) return send(res, 503, { status: 'error', reason: 'plugin_disposing' })
    let request: DeleteRequest
    try {
      request = validateDelete(await readJsonObjectBody(req))
    } catch (error: unknown) {
      if (error instanceof InvalidRequestError) return send(res, 400, { status: 'error', reason: 'invalid_request' })
      void error
      return send(res, 400, { status: 'error', reason: 'invalid_request' })
    }
    try {
      await action.remove(request.id)
      send(res, 200, { status: 'ok' })
    } catch (error: unknown) {
      void error
      send(res, 500, { status: 'error', reason: 'internal_error' })
    }
  }
}
