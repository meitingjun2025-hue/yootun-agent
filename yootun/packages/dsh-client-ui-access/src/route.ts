/**
 * Same-origin activation API routes probing the TokenHub models endpoint. The
 * browser never talks to the platform directly: these handlers keep the key on
 * the host side of the exchange, so the renderer sees neither CORS nor the
 * raw platform contract. Request-side checks follow the old desktop shell's
 * dofe-access-route (loopback peer, same-origin fetch metadata, JSON body
 * ceiling). Verification and the catalog share one endpoint: an authorized
 * `GET https://api.yootun.top/v1/models` with the key as the bearer token
 * proves the key is valid and yields the conversation catalog in the standard
 * `data[].id` form. No legacy protocol filter and no tenant header are sent.
 * The managed carrier is the llm-pi-ai adapter serving the patched `yootun`
 * provider over the openai-responses protocol（cordis.patch.yml）.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'

/** TokenHub 目录端点：验证与目录共用（2026-12-23 端点迁移实施单）。 */
const MODEL_CATALOG_URL = 'https://api.yootun.top/v1/models'

const MAX_BODY_BYTES = 16 * 1024
const CATALOG_TIMEOUT_MS = 10_000

/**
 * Why an activation step failed; the client maps each to localized copy.
 * `invalid_key` is reserved for an explicit platform rejection (401 / 403) or
 * an empty catalog; fetch failures, timeouts, and 5xx read as
 * `network_unavailable`.
 */
export type AccessFailureReason = 'invalid_key' | 'network_unavailable'

export interface ValidateResult {
  valid: boolean
  reason?: AccessFailureReason
}

export interface ModelsResult {
  models: GatewayModel[]
  reason?: AccessFailureReason
}

/** One catalog row the platform advertises in the standard listing form. */
export interface GatewayModel {
  id: string
  name: string
  description?: string
  contextWindow?: number
  maxTokens?: number
  inputModalities?: ('text' | 'image')[]
}

/** Model ids the platform lists that are not conversation models. */
const NON_CHAT_MODEL_PATTERN = /(?:voice|speech|tts|stt|audio|seedance|seedream|embedding|rerank|moderation|music|video-generation|image-generation)/iu

function finish(res: ServerResponse, status: number, value: object): void {
  res.statusCode = status
  res.setHeader('cache-control', 'no-store')
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('x-content-type-options', 'nosniff')
  res.end(JSON.stringify(value))
}

/**
 * Whether the request may reach the platform through this host: loopback
 * peer, browser same-origin fetch metadata (origin is optional — the desktop
 * dsh-app forwarder strips it by design), and a JSON body. Non-browser
 * callers have no origin and fail this check.
 * @param req - incoming request.
 * @param expectedOrigin - the local webServer origin the client page is served from.
 * @returns whether the exchange may proceed.
 */
function permitted(req: IncomingMessage, expectedOrigin: string): boolean {
  const address = req.socket.remoteAddress ?? ''
  const loopback = address === '::1' || address.startsWith('127.') || address.startsWith('::ffff:127.')
  return loopback
    && (req.headers.origin === undefined || req.headers.origin === expectedOrigin)
    && (req.headers['sec-fetch-site'] === undefined || req.headers['sec-fetch-site'] === 'same-origin')
    && req.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase() === 'application/json'
}

async function readRequest(req: IncomingMessage): Promise<{ key: string } | undefined> {
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
    size += bytes.byteLength
    if (size > MAX_BODY_BYTES) return undefined
    chunks.push(bytes)
  }
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
    const record = value as Record<string, unknown>
    if (Object.keys(record).some(key => key !== 'key')) return undefined
    if (typeof record.key !== 'string') return undefined
    const key = record.key.trim()
    return key.length > 0 && key.length <= 4096 ? { key } : undefined
  } catch {
    return undefined
  }
}

/** Convert one raw platform row into the catalog shape, dropping non-conversation entries. */
function catalogRow(row: Record<string, unknown>): GatewayModel | undefined {
  const id = typeof row.id === 'string' ? row.id.trim() : ''
  if (id.length === 0 || NON_CHAT_MODEL_PATTERN.test(id)) return undefined
  return {
    id,
    name: typeof row.name === 'string' && row.name.trim().length > 0 ? row.name : id,
    ...(typeof row.description === 'string' && row.description.length > 0 ? { description: row.description } : {}),
    ...(typeof row.contextWindow === 'number' && Number.isSafeInteger(row.contextWindow) && row.contextWindow > 0
      ? { contextWindow: row.contextWindow } : {}),
    ...(typeof row.maxTokens === 'number' && Number.isSafeInteger(row.maxTokens) && row.maxTokens > 0
      ? { maxTokens: row.maxTokens } : {}),
    ...(Array.isArray(row.inputModalities)
      ? { inputModalities: row.inputModalities.filter((item): item is 'text' | 'image' => item === 'text' || item === 'image') }
      : {}),
  }
}

/** Parse a platform listing response into deduplicated catalog rows. */
export function parseModelCatalog(value: unknown): GatewayModel[] {
  const rows = Array.isArray(value)
    ? value
    : typeof value === 'object' && value !== null && Array.isArray((value as { data?: unknown }).data)
      ? (value as { data: unknown[] }).data
      : []
  const seen = new Set<string>()
  const models: GatewayModel[] = []
  for (const row of rows) {
    if (typeof row !== 'object' || row === null) continue
    const model = catalogRow(row as Record<string, unknown>)
    if (model === undefined || seen.has(model.id)) continue
    seen.add(model.id)
    models.push(model)
  }
  return models
}

/**
 * Probe the models endpoint with the key as the bearer token. Transport-level
 * failures never throw out: they answer as `network_unavailable`, while a
 * 401 / 403 reads as a key rejection.
 * @param key - model_api_key the user entered.
 * @param fetcher - outbound fetch; injectable for tests.
 * @returns the catalog, or why it could not load; `models` is empty on failure.
 */
async function loadModels(key: string, fetcher: typeof fetch): Promise<{ models: GatewayModel[]; reason?: AccessFailureReason }> {
  try {
    const response = await fetcher(MODEL_CATALOG_URL, {
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS),
    })
    if (!response.ok) {
      return { models: [], reason: response.status === 401 || response.status === 403 ? 'invalid_key' : 'network_unavailable' }
    }
    return { models: parseModelCatalog(await response.json()) }
  } catch {
    return { models: [], reason: 'network_unavailable' }
  }
}

/**
 * Same-origin key validation: a catalog probe that proves the key is
 * authorized and can actually reach a model. Every outcome answers 200 with
 * a JSON verdict — transport-level failures degrade to `network_unavailable`,
 * an explicit platform rejection or an empty catalog to `invalid_key`.
 * @param req - incoming request.
 * @param res - response owned for the whole exchange.
 * @param expectedOrigin - the local client page origin.
 * @param fetcher - outbound fetch; injectable for tests.
 */
export async function handleDofeValidateRequest(
  req: IncomingMessage, res: ServerResponse, expectedOrigin: string, fetcher: typeof fetch = globalThis.fetch,
): Promise<void> {
  if (req.method !== 'POST') return finish(res, 405, { valid: false })
  if (!permitted(req, expectedOrigin)) return finish(res, 403, { valid: false })
  const request = await readRequest(req)
  if (request === undefined) return finish(res, 400, { valid: false })
  try {
    const catalog = await loadModels(request.key, fetcher)
    if (catalog.reason !== undefined) return finish(res, 200, { valid: false, reason: catalog.reason })
    finish(res, 200, catalog.models.length > 0 ? { valid: true } : { valid: false, reason: 'invalid_key' })
  } catch {
    finish(res, 200, { valid: false, reason: 'network_unavailable' })
  }
}

/**
 * Same-origin model catalog route with the same request-side checks; the
 * renderer saw the key in the form, so no stored-credential path exists here.
 * @param req - incoming request.
 * @param res - response owned for the whole exchange.
 * @param expectedOrigin - the local client page origin.
 * @param fetcher - outbound fetch; injectable for tests.
 */
export async function handleDofeModelsRequest(
  req: IncomingMessage, res: ServerResponse, expectedOrigin: string, fetcher: typeof fetch = globalThis.fetch,
): Promise<void> {
  if (req.method !== 'POST') return finish(res, 405, { models: [] })
  if (!permitted(req, expectedOrigin)) return finish(res, 403, { models: [] })
  const request = await readRequest(req)
  if (request === undefined) return finish(res, 400, { models: [] })
  try {
    const catalog = await loadModels(request.key, fetcher)
    finish(res, 200, catalog.reason !== undefined ? { models: [], reason: catalog.reason } : { models: catalog.models })
  } catch {
    finish(res, 200, { models: [], reason: 'network_unavailable' })
  }
}
