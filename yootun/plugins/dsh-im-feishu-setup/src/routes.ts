/**
 * 同源 setup 路由（工单 M4）：`GET /api/desktop/yootun/im/setup`（能力表与状态
 * 机快照）、`POST …/im/setup/start`（开启一次 attempt，重复 start 取代前一次）、
 * `POST …/im/setup/cancel`、`POST …/im/setup/verify`（手动绑定校验，不落盘）。
 * 信任判定、64 KiB 体上限与错误码沿用 `dsh-im-bots` 路由口径（非本方法 405、
 * 不信任 403、卸载中 503、请求体违约 400）；响应永不携带 secret，verify 的
 * 失败以 200 `{ valid: false, reason }` 收敛（预期结果而非内部故障）。
 * @module
 */
import { permitted } from '@yootun/dsh-workbench-host-kit'
import { SetupError, type VerifyFailureReason } from './errors.ts'
import type { RegistrationMachine, RegistrationSnapshot } from './state-machine.ts'
import { verifyFeishuApp } from './verify.ts'
import type { SetupDomain } from './protocol.ts'

/** 请求体上限（bytes；与 dsh-im-bots 路由同口径）。 */
export const MAX_BODY_BYTES = 64 * 1024

/** GET setup 路由路径。 */
export const IM_SETUP_PATH = '/api/desktop/yootun/im/setup'

/** start 写路由路径。 */
export const IM_SETUP_START_PATH = '/api/desktop/yootun/im/setup/start'

/** cancel 写路由路径。 */
export const IM_SETUP_CANCEL_PATH = '/api/desktop/yootun/im/setup/cancel'

/** verify 写路由路径。 */
export const IM_SETUP_VERIFY_PATH = '/api/desktop/yootun/im/setup/verify'

/** repair 目标应用的形式校验（平台 appId 的取值形态）。 */
const APP_ID_PATTERN = /^cli_[A-Za-z0-9]+$/u

/** One platform the setup flow supports, with the modes it offers. */
export interface SetupPlatformEntry {
  /** The platform id of the adapter catalog (`lark`). */
  id: string
  /** The setup modes the platform supports. */
  modes: ('create' | 'repair')[]
}

/** 支持 setup 的平台能力表（本包只服务飞书；后续平台按表键加入）。 */
export const SETUP_PLATFORMS: readonly SetupPlatformEntry[] = [
  { id: 'lark', modes: ['create', 'repair'] },
]

/** The minimal request face the routes read (a structural subset of `IncomingMessage`). */
export interface SetupRouteRequest {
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
export interface SetupRouteResponse {
  /** HTTP status code. */
  statusCode: number
  /** Set one response header. */
  setHeader(name: string, value: string): void
  /** End the response with a JSON body. */
  end(body?: string | undefined): void
}

function send(res: SetupRouteResponse, code: number, payload: object): void {
  res.statusCode = code
  res.setHeader('cache-control', 'no-store')
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('x-content-type-options', 'nosniff')
  res.end(JSON.stringify(payload))
}

/**
 * Read and parse a bounded JSON object body; malformed or non-object bodies
 * answer `{}` so the caller's validation rejects deterministically.
 * @param req - incoming request.
 * @returns the parsed object.
 */
async function readJsonObjectBody(req: SetupRouteRequest): Promise<Record<string, unknown>> {
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += bytes.byteLength
    if (size > MAX_BODY_BYTES) return {}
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

/** Whether the request body is empty or a single empty JSON object (the GET contract). */
async function isEmptyBody(req: SetupRouteRequest): Promise<boolean> {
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

/** The snapshot face the GET body projects (the machine's read face plus the capability table). */
export interface SetupSnapshotSource {
  /** The capability table (`platforms`). */
  platforms(): readonly SetupPlatformEntry[]
  /** The machine snapshot, or `undefined` before the first start. */
  attempt(): RegistrationSnapshot | undefined
}

/** Build the GET body once and reuse it across the three answer points. */
function setupBody(source: SetupSnapshotSource): object {
  const attempt = source.attempt()
  return {
    schemaVersion: 1,
    platforms: source.platforms().map(entry => ({ id: entry.id, modes: entry.modes })),
    attempt: attempt ?? null,
  }
}

/**
 * Build the GET setup route handler: GET only, the shared trust decision, the
 * empty-body contract, 503 while the plugin is disposing, and a payload that
 * never carries secrets.
 * @param expectedOrigin - origin provider (the local webServer binds during init).
 * @param source - the snapshot source.
 * @param isDisposing - whether the plugin is currently unloading.
 * @returns the webServer route handler.
 */
export function createImSetupRouteHandler(
  expectedOrigin: () => string,
  source: SetupSnapshotSource,
  isDisposing: () => boolean,
): (req: SetupRouteRequest, res: SetupRouteResponse) => Promise<void> {
  return async (req, res) => {
    if (req.method !== 'GET') return send(res, 405, { status: 'error', reason: 'invalid_request' })
    if (!permitted(req, expectedOrigin())) return send(res, 403, { status: 'error', reason: 'forbidden' })
    if (isDisposing()) return send(res, 503, { status: 'error', reason: 'plugin_disposing' })
    if (!await isEmptyBody(req)) return send(res, 400, { status: 'error', reason: 'invalid_request' })
    send(res, 200, setupBody(source))
  }
}

/** A start request rejected at the validation layer (400 `invalid_request`). */
export class InvalidRequestError extends Error {
  constructor(reason: string) {
    super(`yootun-im-feishu-setup: ${reason}`)
    this.name = 'InvalidRequestError'
  }
}

/**
 * Validate one start body: the platform must appear in the capability table,
 * the mode must be one it offers, and a repair start must carry a well-formed
 * target application.
 * @param body - the parsed request body.
 * @returns the validated start request.
 * @throws {InvalidRequestError} on any violation.
 */
export function validateStart(body: Record<string, unknown>): { platform: string; mode: 'create' | 'repair'; appId?: string } {
  if (typeof body.platform !== 'string') throw new InvalidRequestError('the start body names no platform')
  const entry = SETUP_PLATFORMS.find(candidate => candidate.id === body.platform)
  if (entry === undefined) throw new InvalidRequestError(`platform ${JSON.stringify(body.platform)} is not supported by the setup`)
  if (body.mode !== 'create' && body.mode !== 'repair') throw new InvalidRequestError('the start body names no supported mode')
  if (body.mode === 'create') return { platform: entry.id, mode: 'create' }
  if (typeof body.appId !== 'string' || !APP_ID_PATTERN.test(body.appId)) {
    throw new InvalidRequestError('a repair start requires a well-formed appId')
  }
  return { platform: entry.id, mode: 'repair', appId: body.appId }
}

/**
 * Build the start route handler: POST only, the shared trust decision, 503
 * while disposing, 400 for rejected bodies, and the GET body as the answer
 * (the machine converges begin failures into its own snapshot states).
 * @param expectedOrigin - origin provider.
 * @param machine - the registration machine the route drives.
 * @param source - the snapshot source the answer projects.
 * @param isDisposing - whether the plugin is currently unloading.
 * @param onInternalError - observer for the 500 path; the handler still answers `internal_error`.
 * @returns the webServer route handler.
 */
export function createImSetupStartRouteHandler(
  expectedOrigin: () => string,
  machine: RegistrationMachine,
  source: SetupSnapshotSource,
  isDisposing: () => boolean,
  onInternalError?: (error: unknown) => void,
): (req: SetupRouteRequest, res: SetupRouteResponse) => Promise<void> {
  return async (req, res) => {
    if (req.method !== 'POST') return send(res, 405, { status: 'error', reason: 'invalid_request' })
    if (!permitted(req, expectedOrigin())) return send(res, 403, { status: 'error', reason: 'forbidden' })
    if (isDisposing()) return send(res, 503, { status: 'error', reason: 'plugin_disposing' })
    let request: { platform: string; mode: 'create' | 'repair'; appId?: string }
    try {
      request = validateStart(await readJsonObjectBody(req))
    } catch (error: unknown) {
      void error
      return send(res, 400, { status: 'error', reason: 'invalid_request' })
    }
    try {
      machine.start(request)
    } catch (error: unknown) {
      // start 只在校验与 disposed 语义上失败；到这一步的失败按内部故障收敛。
      onInternalError?.(error)
      return send(res, 500, { status: 'error', reason: 'internal_error' })
    }
    send(res, 200, setupBody(source))
  }
}

/**
 * Build the cancel route handler: POST only, the shared trust decision, and
 * the GET body after the cancellation (no active attempt is a no-op).
 * @param expectedOrigin - origin provider.
 * @param machine - the registration machine the route drives.
 * @param source - the snapshot source the answer projects.
 * @param isDisposing - whether the plugin is currently unloading.
 * @returns the webServer route handler.
 */
export function createImSetupCancelRouteHandler(
  expectedOrigin: () => string,
  machine: RegistrationMachine,
  source: SetupSnapshotSource,
  isDisposing: () => boolean,
): (req: SetupRouteRequest, res: SetupRouteResponse) => Promise<void> {
  return async (req, res) => {
    if (req.method !== 'POST') return send(res, 405, { status: 'error', reason: 'invalid_request' })
    if (!permitted(req, expectedOrigin())) return send(res, 403, { status: 'error', reason: 'forbidden' })
    if (isDisposing()) return send(res, 503, { status: 'error', reason: 'plugin_disposing' })
    await readJsonObjectBody(req)
    machine.cancel()
    send(res, 200, setupBody(source))
  }
}

/** One validated verify request. */
export interface VerifyRequest {
  /** The platform the credentials belong to. */
  platform: string
  /** The application id (`cli_…`). */
  appId: string
  /** The application secret to check. */
  secret: string
}

/** The answer of the verify action: success carries the bot identity, failure the fixed reason. */
export type VerifyAnswer =
  | { valid: true; name?: string; openId?: string; activated?: boolean }
  | { valid: false; reason: VerifyFailureReason }

/** The verify action the route drives (the plugin wires the transport and the brand). */
export interface SetupVerifyAction {
  /** Check one credential pair without persisting anything. */
  verify(request: VerifyRequest): Promise<VerifyAnswer>
}

/**
 * Build the verify route handler: POST only, the shared trust decision, 400
 * for rejected bodies; expected verify failures answer 200 `{ valid: false,
 * reason }`, an unexpected failure converges to 500 `internal_error`. The
 * response never carries the secret or the token.
 * @param expectedOrigin - origin provider.
 * @param action - the verify action.
 * @param isDisposing - whether the plugin is currently unloading.
 * @param onInternalError - observer for the 500 path; the handler still answers `internal_error`.
 * @returns the webServer route handler.
 */
export function createImSetupVerifyRouteHandler(
  expectedOrigin: () => string,
  action: SetupVerifyAction,
  isDisposing: () => boolean,
  onInternalError?: (error: unknown) => void,
): (req: SetupRouteRequest, res: SetupRouteResponse) => Promise<void> {
  return async (req, res) => {
    if (req.method !== 'POST') return send(res, 405, { status: 'error', reason: 'invalid_request' })
    if (!permitted(req, expectedOrigin())) return send(res, 403, { status: 'error', reason: 'forbidden' })
    if (isDisposing()) return send(res, 503, { status: 'error', reason: 'plugin_disposing' })
    const body = await readJsonObjectBody(req)
    const entry = SETUP_PLATFORMS.find(candidate => candidate.id === body.platform)
    if (entry === undefined || typeof body.appId !== 'string' || !APP_ID_PATTERN.test(body.appId)
      || typeof body.secret !== 'string' || body.secret.length === 0) {
      return send(res, 400, { status: 'error', reason: 'invalid_request' })
    }
    try {
      const answer = await action.verify({ platform: entry.id, appId: body.appId, secret: body.secret })
      send(res, 200, answer)
    } catch (error: unknown) {
      onInternalError?.(error)
      send(res, 500, { status: 'error', reason: 'internal_error' })
    }
  }
}

/** One plugin-wired verify action: the transport, brand and timeout come from the plugin context. */
export function wireVerifyAction(http: Parameters<typeof verifyFeishuApp>[0], options: { domain: SetupDomain; timeoutMs: number }): SetupVerifyAction {
  return {
    verify: async (request): Promise<VerifyAnswer> => {
      try {
        const answer = await verifyFeishuApp(http, {
          appId: request.appId,
          secret: request.secret,
          domain: options.domain,
          timeoutMs: options.timeoutMs,
        })
        return {
          valid: true,
          ...(answer.name !== undefined ? { name: answer.name } : {}),
          ...(answer.openId !== undefined ? { openId: answer.openId } : {}),
          ...(answer.activated !== undefined ? { activated: answer.activated } : {}),
        }
      } catch (error: unknown) {
        // 预期失败（凭据错 / 机器人未开启 / 传输故障）以固定 reason 收敛；
        // 其余异常上抛，由路由收敛为 internal_error。
        if (error instanceof SetupError && error.kind === 'verify') {
          return { valid: false, reason: error.reason ?? 'verify_failed' }
        }
        throw error
      }
    },
  }
}
