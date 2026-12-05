/**
 * 同源 setup 路由（设计规格 7.5.3）：`GET /api/desktop/yootun/im/weixin/setup`
 * （能力表与状态机快照）、`POST …/weixin/setup/start`（开启一次 attempt，重复
 * start 取代前一次）、`POST …/weixin/setup/input`（提交配对码；非
 * `awaiting_input` 状态 409）、`POST …/weixin/setup/cancel`。信任判定、64 KiB
 * 体上限与错误码沿用 `dsh-im-bots`、飞书 setup 路由口径（非本方法 405、不信
 * 任 403、卸载中 503、请求体违约 400）；`platform` 不是 `weixin` 或 `mode` 不
 * 是 `create` → 400；响应永不携带凭据。请求体字段在服务端校验（客户名称、配
 * 对码），前端同规则预检只是体验。
 * @module
 */
import { permitted } from '@yootun/dsh-workbench-host-kit'
import { WeixinSetupStateError, type WeixinSetupMachine, type WeixinSetupSnapshot } from './state-machine.ts'

/** 请求体上限（bytes；与 dsh-im-bots 路由同口径）。 */
export const MAX_BODY_BYTES = 64 * 1024

/** GET setup 路由路径（独立前缀，来自目录条目 `setup.route`）。 */
export const IM_WEIXIN_SETUP_PATH = '/api/desktop/yootun/im/weixin/setup'

/** start 写路由路径。 */
export const IM_WEIXIN_SETUP_START_PATH = '/api/desktop/yootun/im/weixin/setup/start'

/** input 写路由路径（配对码）。 */
export const IM_WEIXIN_SETUP_INPUT_PATH = '/api/desktop/yootun/im/weixin/setup/input'

/** cancel 写路由路径。 */
export const IM_WEIXIN_SETUP_CANCEL_PATH = '/api/desktop/yootun/im/weixin/setup/cancel'

/** 客户名称的去首尾空白后长度上限（Unicode 码点计；设计规格 7.4）。 */
export const LABEL_MAX_CODEPOINTS = 64

/** 配对码的去首尾空白后长度上限（设计规格 7.5.1；T1 核实前的保守值）。 */
export const VERIFY_CODE_MAX_LENGTH = 16

/** 客户名称的控制字符（U+0000–U+001F、U+007F–U+009F；设计规格 7.4）。 */
const CONTROL_CHARS = /[\u0000-\u001F\u007F-\u009F]/u

/** 配对码的字符集：去首尾空白后 1–16 位数字或英文字母（设计规格 7.5.1）。 */
const VERIFY_CODE_PATTERN = /^[0-9A-Za-z]{1,16}$/u

/** One platform the setup flow supports, with the modes it offers. */
export interface SetupPlatformEntry {
  /** The platform id of the adapter catalog (`weixin`). */
  id: string
  /** The setup modes the platform supports. */
  modes: ('create' | 'repair')[]
}

/** 支持 setup 的平台能力表（本包只服务微信）。 */
export const SETUP_PLATFORMS: readonly SetupPlatformEntry[] = [
  { id: 'weixin', modes: ['create'] },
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
  attempt(): WeixinSetupSnapshot | undefined
}

/** Build the GET body once and reuse it across the answer points. */
function setupBody(source: SetupSnapshotSource): object {
  const attempt = source.attempt()
  return {
    schemaVersion: 1,
    platforms: source.platforms().map(entry => ({ id: entry.id, modes: entry.modes })),
    attempt: attempt ?? null,
  }
}

/**
 * Validate one customer label (design spec 7.4, server side): trimmed length
 * 1–64 Unicode code points (counted per code point — `[...label].length`, not
 * UTF-16 units), no control characters (U+0000–U+001F, U+007F–U+009F);
 * uniqueness is not enforced.
 * @param value - the raw body value.
 * @returns the trimmed label.
 * @throws {InvalidRequestError} on any violation.
 */
export function validateLabel(value: unknown): string {
  if (typeof value !== 'string') throw new InvalidRequestError('the start body names no label')
  const label = value.trim()
  const codePoints = [...label].length
  if (codePoints === 0 || codePoints > LABEL_MAX_CODEPOINTS) {
    throw new InvalidRequestError('the label must be 1–64 code points after trimming')
  }
  if (CONTROL_CHARS.test(label)) throw new InvalidRequestError('the label must not carry control characters')
  return label
}

/**
 * Validate one pairing code (design spec 7.5.1, server side): trimmed 1–16
 * ASCII digits or letters.
 * @param value - the raw body value.
 * @returns the trimmed code.
 * @throws {InvalidRequestError} on any violation.
 */
export function validateVerifyCode(value: unknown): string {
  if (typeof value !== 'string') throw new InvalidRequestError('the input body names no code')
  const code = value.trim()
  if (!VERIFY_CODE_PATTERN.test(code)) throw new InvalidRequestError('the pairing code must be 1–16 digits or letters')
  return code
}

/**
 * Build the GET setup route handler: GET only, the shared trust decision, the
 * empty-body contract, 503 while the plugin is disposing, and a payload that
 * never carries credentials.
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
    super(`yootun-im-weixin-setup: ${reason}`)
    this.name = 'InvalidRequestError'
  }
}

/**
 * Validate one start body: the platform must be `weixin`, the mode must be
 * `create`, and the customer label must pass the label rules.
 * @param body - the parsed request body.
 * @returns the validated start request.
 * @throws {InvalidRequestError} on any violation.
 */
export function validateStart(body: Record<string, unknown>): { platform: string; mode: 'create'; label: string } {
  if (typeof body.platform !== 'string' || !SETUP_PLATFORMS.some(entry => entry.id === body.platform)) {
    throw new InvalidRequestError('the start body names no supported platform')
  }
  if (body.mode !== 'create') throw new InvalidRequestError('the start body names no supported mode')
  const entry = SETUP_PLATFORMS.find(candidate => candidate.id === body.platform)
  if (entry === undefined || !entry.modes.includes('create')) {
    throw new InvalidRequestError('the platform offers no create mode')
  }
  return { platform: entry.id, mode: 'create', label: validateLabel(body.label) }
}

/**
 * Build the start route handler: POST only, the shared trust decision, 503
 * while disposing, 400 for rejected bodies, and the GET body as the answer
 * (the machine converges request failures into its own snapshot states).
 * @param expectedOrigin - origin provider.
 * @param machine - the setup machine the route drives.
 * @param source - the snapshot source the answer projects.
 * @param isDisposing - whether the plugin is currently unloading.
 * @param onInternalError - observer for the 500 path; the handler still answers `internal_error`.
 * @returns the webServer route handler.
 */
export function createImSetupStartRouteHandler(
  expectedOrigin: () => string,
  machine: WeixinSetupMachine,
  source: SetupSnapshotSource,
  isDisposing: () => boolean,
  onInternalError?: (error: unknown) => void,
): (req: SetupRouteRequest, res: SetupRouteResponse) => Promise<void> {
  return async (req, res) => {
    if (req.method !== 'POST') return send(res, 405, { status: 'error', reason: 'invalid_request' })
    if (!permitted(req, expectedOrigin())) return send(res, 403, { status: 'error', reason: 'forbidden' })
    if (isDisposing()) return send(res, 503, { status: 'error', reason: 'plugin_disposing' })
    let request: { platform: string; mode: 'create'; label: string }
    try {
      request = validateStart(await readJsonObjectBody(req))
    } catch (error: unknown) {
      void error
      return send(res, 400, { status: 'error', reason: 'invalid_request' })
    }
    try {
      machine.start({ label: request.label })
    } catch (error: unknown) {
      // start 只在 disposed 语义上失败；到这一步的失败按内部故障收敛。
      onInternalError?.(error)
      return send(res, 500, { status: 'error', reason: 'internal_error' })
    }
    send(res, 200, setupBody(source))
  }
}

/**
 * Build the input route handler (the pairing code): POST only, the shared
 * trust decision, 400 for rejected bodies, and 409 when no active attempt is
 * in `awaiting_input` (design spec 7.5.3).
 * @param expectedOrigin - origin provider.
 * @param machine - the setup machine the route drives.
 * @param source - the snapshot source the answer projects.
 * @param isDisposing - whether the plugin is currently unloading.
 * @param onInternalError - observer for the 500 path; the handler still answers `internal_error`.
 * @returns the webServer route handler.
 */
export function createImSetupInputRouteHandler(
  expectedOrigin: () => string,
  machine: WeixinSetupMachine,
  source: SetupSnapshotSource,
  isDisposing: () => boolean,
  onInternalError?: (error: unknown) => void,
): (req: SetupRouteRequest, res: SetupRouteResponse) => Promise<void> {
  return async (req, res) => {
    if (req.method !== 'POST') return send(res, 405, { status: 'error', reason: 'invalid_request' })
    if (!permitted(req, expectedOrigin())) return send(res, 403, { status: 'error', reason: 'forbidden' })
    if (isDisposing()) return send(res, 503, { status: 'error', reason: 'plugin_disposing' })
    let code: string
    try {
      const body = await readJsonObjectBody(req)
      if (typeof body.platform !== 'string' || !SETUP_PLATFORMS.some(entry => entry.id === body.platform)) {
        throw new InvalidRequestError('the input body names no supported platform')
      }
      code = validateVerifyCode(body.code)
    } catch (error: unknown) {
      void error
      return send(res, 400, { status: 'error', reason: 'invalid_request' })
    }
    try {
      machine.submitVerifyCode(code)
    } catch (error: unknown) {
      if (error instanceof WeixinSetupStateError) {
        return send(res, 409, { status: 'error', reason: 'invalid_state' })
      }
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
 * @param machine - the setup machine the route drives.
 * @param source - the snapshot source the answer projects.
 * @param isDisposing - whether the plugin is currently unloading.
 * @returns the webServer route handler.
 */
export function createImSetupCancelRouteHandler(
  expectedOrigin: () => string,
  machine: WeixinSetupMachine,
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
