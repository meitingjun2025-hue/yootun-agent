/**
 * 同源路由测试（node --test，真实 HTTP 回环 + 隔离临时目录 + 合成数据）：
 * action 路由与文件路由的拒绝矩阵（错误方法、跨源、非环回、未知 action、
 * 伪字段、未知字段、缺必填、类型/枚举/越界、ID 格式、体上限、非 JSON）、
 * 合法请求的封闭窄化与按票选取注入（工厂收到 verify 的原票；选取抛稳定码
 * 两路由一致投影且 handler/租约不运行）、授权绑定（无票据拒绝、handler 抛
 * 错收敛、等待后换人不交付旧结果）、文件路由的成功头与安全下载名、写流前
 * 的稳定 JSON 拒绝（身份、未知作品、删除中、缺件、跨员工）、客户端中断的句
 * 柄释放与关闭失败的异常消费。不联网、不含真实个人数据。
 * 运行：`node --test tests/creative-route.test.ts`。
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { CreativeStoreError } from '../src/host/errors.ts'
import { openCreativeGallery, type CreativeGallery } from '../src/host/gallery.ts'
import { newIntentId, parseRemoteTaskId, type AssetId } from '../src/host/ids.ts'
import type { RunSettings } from '../src/host/model.ts'
import {
  createCreativeFileRouteHandler,
  createCreativeRouteHandler,
  type CreativeActionRouteDeps,
  type CreativeFileRouteDeps,
} from '../src/host/route.ts'
import {
  ACTION_SCHEMAS,
  FILE_BODY_LIMIT_BYTES,
  FILE_ROUTE_PATH,
  ROUTE_PATH,
  STABLE_ERROR_CODES,
  validateActionArgs,
  type CreativeHandlerPayload,
  type CreativeRouteHandlers,
  type ValidatedActionArgs,
} from '../src/host/protocol.ts'
import type { CreativeAccessTicket } from '../src/identity.ts'

// ---------------------------------------------------------------------------
// 测试组装：假授权服务、记录型 handlers、真实图库与回环服务器。
// ---------------------------------------------------------------------------

const SETTINGS: RunSettings = {
  channel: 'ark',
  model: 'doubao-seedream-5-5-261028',
  ratio: null,
  resolution: '1K',
  outputFormat: 'png',
  background: 'auto',
  optimizeMode: 'standard',
}
const REMOTE_ID = parseRemoteTaskId('ark_image_batch_00000000000000000000000000000001')

/** 假授权服务：可控票据、不可用与换人（代次 +1 使旧票失效）。 */
class FakeAccess {
  employeeId = 'employee-001'
  generation = 1
  unavailable = false
  rotated = false
  verifyCount = 0

  async verify(): Promise<CreativeAccessTicket | null> {
    this.verifyCount += 1
    if (this.unavailable) return null
    const employeeId = this.employeeId
    const generation = this.generation
    return {
      employeeId,
      generation,
      isCurrent: () => !this.rotated && this.employeeId === employeeId && this.generation === generation,
    }
  }

  /** 换人（或撤权重授）：代次递增使此前签发的全部票据失效。 */
  rotate(employeeId: string): void {
    this.employeeId = employeeId
    this.generation += 1
    this.rotated = true
  }
}

interface RecordedCall {
  readonly action: string
  readonly args: ValidatedActionArgs
}

/** 建立一次性的真实回环服务器：action 路由 + 文件路由 + 真实员工图库。 */
async function makeServer(options: {
  readonly access?: FakeAccess
  readonly maxBodyBytes?: number
  readonly closeFailure?: boolean
  /** 按票选取工厂抛稳定码错误（装配层会话选取失败的确定性形态）。 */
  readonly selectionFailure?: 'action' | 'file'
  /** 租约真实打开后的同步注入点（等待期间换人等时序的确定性制造）。 */
  readonly onLeaseOpened?: (() => void) | undefined
} = {}): Promise<{
  url: string
  access: FakeAccess
  calls: RecordedCall[]
  /** 按票选取工厂按序收到的开工原票（actions 与文件读取共用记录）。 */
  selectedTickets: CreativeAccessTicket[]
  handlers: {
    readonly record: CreativeRouteHandlers
    set(action: keyof CreativeRouteHandlers, handler: CreativeRouteHandlers[keyof CreativeRouteHandlers]): void
  }
  gallery: CreativeGallery
  leaseCloseCalls(): number
  diagnostics: string[]
  dir: string
  close(): Promise<void>
}> {
  const dir = await mkdtemp(join(tmpdir(), 'creative-route-'))
  const access = options.access ?? new FakeAccess()
  const gallery = await openCreativeGallery(dir, access.employeeId)
  const calls: RecordedCall[] = []
  /** 按票选取工厂收到的原票（断言路由把 verify 的原票交给工厂）。 */
  const selectedTickets: CreativeAccessTicket[] = []
  const okPayload = { status: 'ok' } as const

  const record = {
    bootstrap: async () => {
      calls.push({ action: 'bootstrap', args: { action: 'bootstrap' } })
      return { ...okPayload, models: [] }
    },
    create: async (args: ValidatedActionArgs) => {
      calls.push({ action: 'create', args })
      return { ...okPayload, run: {} }
    },
    recent: async (args: ValidatedActionArgs) => {
      calls.push({ action: 'recent', args })
      return { ...okPayload, runs: [], nextCursor: null }
    },
    run: async (args: ValidatedActionArgs) => {
      calls.push({ action: 'run', args })
      return { ...okPayload, run: {} }
    },
    resumeQuery: async (args: ValidatedActionArgs) => {
      calls.push({ action: 'resumeQuery', args })
      return { ...okPayload, run: {} }
    },
    retrySave: async (args: ValidatedActionArgs) => {
      calls.push({ action: 'retrySave', args })
      return { ...okPayload, slot: {} }
    },
    gallery: async (args: ValidatedActionArgs) => {
      calls.push({ action: 'gallery', args })
      return { ...okPayload, items: [], nextCursor: null }
    },
    asset: async (args: ValidatedActionArgs) => {
      calls.push({ action: 'asset', args })
      return { ...okPayload, asset: {} }
    },
    setFavorite: async (args: ValidatedActionArgs) => {
      calls.push({ action: 'setFavorite', args })
      return { ...okPayload, favorite: true }
    },
    deleteAsset: async (args: ValidatedActionArgs) => {
      calls.push({ action: 'deleteAsset', args })
      return { ...okPayload, deleted: true }
    },
    removeRun: async (args: ValidatedActionArgs) => {
      calls.push({ action: 'removeRun', args })
      return { ...okPayload, runId: 'cwr-00000000-0000-4000-8000-000000000000', removed: true }
    },
    imageTaskLookup: async (args: ValidatedActionArgs) => {
      calls.push({ action: 'imageTaskLookup', args })
      return { ...okPayload, found: false }
    },
  } satisfies CreativeRouteHandlers

  const wrappedHandlers = { ...record } as {
    -readonly [K in keyof CreativeRouteHandlers]: CreativeRouteHandlers[K]
  }

  const leaseClose = { calls: 0 }
  const diagnostics: string[] = []
  /** 装配层会话选取失败的稳定拒绝（kit 按白名单投影为 200 业务错误）。 */
  const selectionRejected = (): never => {
    throw Object.assign(new Error('session no longer available'), { code: 'CREATIVE_ACCESS_UNAVAILABLE' })
  }
  const actionDeps: CreativeActionRouteDeps = {
    access,
    handlers: (ticket) => {
      if (options.selectionFailure === 'action') selectionRejected()
      selectedTickets.push(ticket)
      return wrappedHandlers
    },
    maxBodyBytes: options.maxBodyBytes ?? 256 * 1024,
  }
  const fileDeps: CreativeFileRouteDeps = {
    access,
    files: (ticket) => {
      if (options.selectionFailure === 'file') selectionRejected()
      selectedTickets.push(ticket)
      return {
        // 真实图库租约接口外只包观测与故障注入：句柄与释放语义不变。
        async openRead(assetId, variant) {
          const lease = await gallery.openRead(assetId, variant)
          options.onLeaseOpened?.()
          leaseClose.calls += 1
          return {
            ...lease,
            close: async () => {
              if (options.closeFailure === true) {
                throw new CreativeStoreError('CREATIVE_STORE_IO', 'injected lease close failure')
              }
              await lease.close()
            },
          }
        },
      }
    },
    onDiagnostic: (message: string) => { diagnostics.push(message) },
  }

  const server = createServer((req, res) => {
    const url = req.url ?? ''
    if (url === ROUTE_PATH) void createCreativeRouteHandler(() => origin, actionDeps)(req, res)
    else if (url === FILE_ROUTE_PATH) void createCreativeFileRouteHandler(() => origin, fileDeps)(req, res)
    else {
      res.statusCode = 404
      res.end()
    }
  })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => resolve()) })
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  const origin = `http://127.0.0.1:${String(address.port)}`

  return {
    url: origin,
    access,
    calls,
    selectedTickets,
    handlers: {
      record,
      set: (action, handler) => {
        // 测试经同一记录表覆写单个 action 的行为（慢 handler、抛错等）。
        Object.assign(wrappedHandlers, { [action]: handler })
      },
    },
    gallery,
    leaseCloseCalls: () => leaseClose.calls,
    diagnostics,
    dir,
    close: async () => {
      await new Promise<void>((resolve, reject) => { server.close((error) => { if (error === undefined) resolve(); else reject(error) }) })
      await gallery.dispose()
      await rm(dir, { recursive: true, force: true })
    },
  }
}

/** 用 store 原语落一份已保存作品（合成原字节与缩略图）；走真实写入顺序。 */
async function seedAsset(gallery: CreativeGallery, init: {
  readonly thumbBytes?: number
  readonly originalBytes?: number
  readonly mime?: 'image/png' | 'image/jpeg'
} = {}): Promise<AssetId> {
  const mime = init.mime ?? 'image/png'
  const registration = await gallery.store.registerRun({
    intentId: newIntentId(),
    intentDigest: 'a'.repeat(64),
    prompt: '合成提示词',
    settings: SETTINGS,
    requestedCount: 1,
    referenceCount: 0,
  })
  const runId = registration.run.runId
  await gallery.store.updateRun(runId, (draft) => ({ ...draft, phase: 'tracking', remoteId: REMOTE_ID }))
  const assetId = await gallery.store.reserveAsset(runId, 1)
  const ext = mime === 'image/png' ? 'png' : 'jpeg'
  const originalBytes = Buffer.alloc(init.originalBytes ?? 64, 0x3c)
  const thumbBytes = Buffer.alloc(init.thumbBytes ?? 32, 0x3e)
  await writeFile(gallery.layout.originalPath(assetId, ext), originalBytes, { mode: 0o600 })
  await writeFile(gallery.layout.thumbPath(assetId, ext), thumbBytes, { mode: 0o600 })
  await gallery.store.commitAsset(assetId, { mime, width: 8, height: 8, bytes: originalBytes.byteLength, sha256: 'b'.repeat(64) })
  return assetId
}

/** POST 合成 body 到同源路径；返回状态、JSON、头与原始体。 */
async function post(serverUrl: string, path: string, body: unknown, headers: Record<string, string> = {}): Promise<{
  status: number
  payload: Record<string, unknown>
  raw: Buffer
  headers: Record<string, string>
}> {
  const response = await fetch(`${serverUrl}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: serverUrl, ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
  const raw = Buffer.from(await response.arrayBuffer())
  const text = raw.toString('utf8')
  let payload: Record<string, unknown>
  try {
    payload = JSON.parse(text) as Record<string, unknown>
  } catch {
    payload = { unparsed: text }
  }
  const headerRecord: Record<string, string> = {}
  response.headers.forEach((value, name) => { headerRecord[name] = value })
  return { status: response.status, payload, raw, headers: headerRecord }
}

/** 合法的 create 请求体（可逐字段覆写）。 */
function createBody(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    action: 'create',
    intentId: newIntentId(),
    prompt: '合成提示词',
    model: 'doubao-seedream-5-5-261028',
    ratio: null,
    resolution: '1K',
    count: 1,
    references: [],
    ...extra,
  }
}

/** 轮询等待一个异步事实（句柄释放等）；超时按断言失败结束。 */
async function waitFor(label: string, probe: () => boolean): Promise<void> {
  for (let waited = 0; waited < 3000; waited += 20) {
    if (probe()) return
    await new Promise<void>((resolve) => { setTimeout(resolve, 20) })
  }
  assert.fail(`timed out waiting for ${label}`)
}

// ---------------------------------------------------------------------------
// A · 方法、来源与信任边界（真实回环）。
// ---------------------------------------------------------------------------

test('A1 非 POST 方法两路由一致 405 method_not_allowed', async () => {
  const server = await makeServer()
  try {
    for (const path of [ROUTE_PATH, FILE_ROUTE_PATH]) {
      const response = await fetch(`${server.url}${path}`, { method: 'GET', headers: { origin: server.url } })
      assert.equal(response.status, 405)
      const payload = (await response.json()) as Record<string, unknown>
      assert.deepEqual(payload, { status: 'error', reason: 'method_not_allowed' })
    }
  } finally {
    await server.close()
  }
})

test('A2 跨源 Origin 与显式 cross-site 一律 403 forbidden', async () => {
  const server = await makeServer()
  try {
    const cross = await post(server.url, ROUTE_PATH, { action: 'bootstrap' }, { origin: 'https://evil.example' })
    assert.equal(cross.status, 403)
    assert.deepEqual(cross.payload, { status: 'error', reason: 'forbidden' })
    const fileCross = await post(server.url, FILE_ROUTE_PATH, { assetId: 'cwa-00000000-0000-4000-8000-000000000000', variant: 'thumb' }, { origin: 'https://evil.example' })
    assert.equal(fileCross.status, 403)
    assert.deepEqual(fileCross.payload, { status: 'error', reason: 'forbidden' })
    const fetchSite = await post(server.url, ROUTE_PATH, { action: 'bootstrap' }, { origin: server.url, 'sec-fetch-site': 'cross-site' })
    assert.equal(fetchSite.status, 403)
    assert.deepEqual(fetchSite.payload, { status: 'error', reason: 'forbidden' })
  } finally {
    await server.close()
  }
})

test('A3 缺失 Origin/Desktop 转发形态放行（loopback 承担来源边界）', async () => {
  const server = await makeServer()
  try {
    // 裸请求不带 Origin 头（Desktop 转发剥掉两枚标记的合法形态）。
    const response = await fetch(`${server.url}${ROUTE_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'bootstrap' }),
    })
    assert.equal(response.status, 200)
    assert.equal(((await response.json()) as Record<string, unknown>).status, 'ok')
  } finally {
    await server.close()
  }
})

test('A4 非环回远端 403（handler 直调注入假远端）', async () => {
  const server = await makeServer()
  try {
    const responded: Array<{ status: number; payload: Record<string, unknown> }> = []
    const handler = createCreativeRouteHandler(() => server.url, {
      access: server.access,
      handlers: () => server.handlers.record,
      maxBodyBytes: 64 * 1024,
    })
    await handler(
      {
        method: 'POST',
        socket: { remoteAddress: '10.1.2.3' },
        headers: { origin: server.url },
        async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ action: 'bootstrap' })) },
      },
      {
        statusCode: 0,
        setHeader: () => undefined,
        end: (payload: string) => { responded.push({ status: 0, payload: JSON.parse(payload) as Record<string, unknown> }) },
      },
    )
    assert.equal(responded.length, 1)
    assert.deepEqual(responded[0]?.payload, { status: 'error', reason: 'forbidden' })
  } finally {
    await server.close()
  }
})

// ---------------------------------------------------------------------------
// B · action 拒绝矩阵（校验细节直调；传输行为抽样回环）。
// ---------------------------------------------------------------------------

const ROUTE_INVALID = 'CREATIVE_ROUTE_INVALID_REQUEST'

test('B1 ACTION_SCHEMAS 精确 12 项封闭白名单', () => {
  assert.deepEqual(
    Object.keys(ACTION_SCHEMAS).sort(),
    ['asset', 'bootstrap', 'create', 'deleteAsset', 'gallery', 'imageTaskLookup', 'recent', 'removeRun', 'resumeQuery', 'retrySave', 'run', 'setFavorite'],
  )
})

test('B2 未知 action 与伪字段/未知字段一律拒绝', () => {
  assert.throws(() => validateActionArgs('tool.invoke', { name: 'workbench_hr_employee_list' }), (error: unknown) =>
    (error as { code?: unknown }).code === ROUTE_INVALID)
  // JSON.parse 才会产生 own '__proto__' 键（对象字面量的 '__proto__': 是原型设
  // 置语义），传输层的真实入口是 JSON 体。
  assert.throws(() => validateActionArgs('bootstrap', JSON.parse('{"action":"bootstrap","__proto__":{}}') as Record<string, unknown>), (error: unknown) =>
    (error as { code?: unknown }).code === ROUTE_INVALID)
  assert.throws(() => validateActionArgs('bootstrap', { toString: 'x' }), (error: unknown) =>
    (error as { code?: unknown }).code === ROUTE_INVALID)
  assert.throws(() => validateActionArgs('bootstrap', { constructor: 1 }), (error: unknown) =>
    (error as { code?: unknown }).code === ROUTE_INVALID)
  assert.throws(() => validateActionArgs('bootstrap', { extra: 1 }), (error: unknown) =>
    (error as { code?: unknown }).code === ROUTE_INVALID)
})

test('B3 create 缺必填逐项拒绝', () => {
  const body = createBody()
  for (const key of ['intentId', 'prompt', 'model', 'ratio', 'resolution', 'count', 'references']) {
    const partial = { ...body }
    delete partial[key]
    assert.throws(() => validateActionArgs('create', partial), (error: unknown) =>
      (error as { code?: unknown }).code === ROUTE_INVALID, `缺 ${key} 应拒绝`)
  }
})

test('B4 count 严格整数 1–4：数字字符串、布尔、null、小数、0、5 一律拒绝', () => {
  for (const bad of ['2', true, false, null, 0, 5, 2.5, -1, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => validateActionArgs('create', createBody({ count: bad })), (error: unknown) =>
      (error as { code?: unknown }).code === ROUTE_INVALID, `count=${String(bad)} 应拒绝`)
  }
  for (const good of [1, 2, 3, 4]) {
    const args = validateActionArgs('create', createBody({ count: good }))
    assert.equal(args.action === 'create' ? args.count : undefined, good)
  }
})

test('B5 枚举与组合字段封闭：ratio/resolution/format/background/optimize', () => {
  assert.throws(() => validateActionArgs('create', createBody({ ratio: '4:5' })), ROUTE_INVALID_CODE())
  assert.throws(() => validateActionArgs('create', createBody({ ratio: '16:9 ' })), ROUTE_INVALID_CODE())
  assert.throws(() => validateActionArgs('create', createBody({ resolution: '3K' })), ROUTE_INVALID_CODE())
  assert.throws(() => validateActionArgs('create', createBody({ format: 'gif' })), ROUTE_INVALID_CODE())
  assert.throws(() => validateActionArgs('create', createBody({ background: 'solid' })), ROUTE_INVALID_CODE())
  assert.throws(() => validateActionArgs('create', createBody({ optimize: 'turbo' })), ROUTE_INVALID_CODE())
  // ratio 显式 null（自动）与固定比例均合法；format/background/optimize 可省略。
  const auto = validateActionArgs('create', createBody())
  assert.equal(auto.action === 'create' ? auto.ratio : undefined, null)
  const fixed = validateActionArgs('create', createBody({ ratio: '3:2', format: 'jpeg', background: 'opaque', optimize: 'fast' }))
  assert.equal(fixed.action === 'create' ? fixed.ratio : undefined, '3:2')
  assert.equal(fixed.action === 'create' ? fixed.format : undefined, 'jpeg')
})

/** 断言窄化器以 ROUTE_INVALID 拒绝的共用形态。 */
function ROUTE_INVALID_CODE(): (error: unknown) => boolean {
  return (error: unknown) => (error as { code?: unknown }).code === ROUTE_INVALID
}

test('B6 ID 字段格式：intentId/runId/assetId 拒绝任意字符串', () => {
  assert.throws(() => validateActionArgs('create', createBody({ intentId: 'cwi-not-a-uuid' })), ROUTE_INVALID_CODE())
  assert.throws(() => validateActionArgs('run', { action: 'run', runId: '../../etc/passwd' }), ROUTE_INVALID_CODE())
  assert.throws(() => validateActionArgs('asset', { action: 'asset', assetId: 'cwa-00000000-0000-4000-8000-00000000000' }), ROUTE_INVALID_CODE())
  assert.throws(() => validateActionArgs('setFavorite', { action: 'setFavorite', assetId: 'run-relative', favorite: true }), ROUTE_INVALID_CODE())
  assert.throws(() => validateActionArgs('removeRun', { action: 'removeRun', runId: 'run-relative', confirm: true }), ROUTE_INVALID_CODE())
  assert.throws(() => validateActionArgs('imageTaskLookup', { action: 'imageTaskLookup', runId: 'run-relative' }), ROUTE_INVALID_CODE())
  assert.throws(() => validateActionArgs('imageTaskLookup', { action: 'imageTaskLookup', runId: 'cwr-00000000-0000-4000-8000-000000000000', confirm: true }), ROUTE_INVALID_CODE())
})

test('B7 布尔与数值边界：favorite 必须布尔、index 1–4、limit 1–60', () => {
  assert.throws(() => validateActionArgs('setFavorite', { action: 'setFavorite', assetId: 'cwa-00000000-0000-4000-8000-000000000000', favorite: 'yes' }), ROUTE_INVALID_CODE())
  assert.throws(() => validateActionArgs('setFavorite', { action: 'setFavorite', assetId: 'cwa-00000000-0000-4000-8000-000000000000' }), ROUTE_INVALID_CODE())
  for (const bad of [0, 5, 2.5, '3', null]) {
    assert.throws(() => validateActionArgs('retrySave', { action: 'retrySave', runId: 'cwr-00000000-0000-4000-8000-000000000000', index: bad }), ROUTE_INVALID_CODE(), `index=${String(bad)} 应拒绝`)
  }
  assert.equal((validateActionArgs('retrySave', { action: 'retrySave', runId: 'cwr-00000000-0000-4000-8000-000000000000', index: 4 }) as { index: number }).index, 4)
  for (const bad of [0, 61, '24', true]) {
    assert.throws(() => validateActionArgs('gallery', { action: 'gallery', limit: bad }), ROUTE_INVALID_CODE(), `limit=${String(bad)} 应拒绝`)
  }
  // limit 显式 null 与图库查询契约一致：交给图库按配置默认值处理。
  assert.equal((validateActionArgs('gallery', { action: 'gallery', limit: null }) as { limit: number | null | undefined }).limit, null)
  assert.equal((validateActionArgs('gallery', { action: 'gallery', limit: 60 }) as { limit: number | undefined }).limit, 60)
})

test('B8 deleteAsset 与 removeRun 的 confirm 必须显式 true；references 必须是有序数组', () => {
  assert.throws(() => validateActionArgs('deleteAsset', { action: 'deleteAsset', assetId: 'cwa-00000000-0000-4000-8000-000000000000', confirm: false }), ROUTE_INVALID_CODE())
  assert.throws(() => validateActionArgs('deleteAsset', { action: 'deleteAsset', assetId: 'cwa-00000000-0000-4000-8000-000000000000', confirm: 'true' }), ROUTE_INVALID_CODE())
  assert.throws(() => validateActionArgs('deleteAsset', { action: 'deleteAsset', assetId: 'cwa-00000000-0000-4000-8000-000000000000' }), ROUTE_INVALID_CODE())
  const ok = validateActionArgs('deleteAsset', { action: 'deleteAsset', assetId: 'cwa-00000000-0000-4000-8000-000000000000', confirm: true })
  assert.equal((ok as { confirm: boolean }).confirm, true)
  assert.throws(() => validateActionArgs('removeRun', { action: 'removeRun', runId: 'cwr-00000000-0000-4000-8000-000000000000', confirm: false }), ROUTE_INVALID_CODE())
  assert.throws(() => validateActionArgs('removeRun', { action: 'removeRun', runId: 'cwr-00000000-0000-4000-8000-000000000000', confirm: 'true' }), ROUTE_INVALID_CODE())
  assert.throws(() => validateActionArgs('removeRun', { action: 'removeRun', runId: 'cwr-00000000-0000-4000-8000-000000000000' }), ROUTE_INVALID_CODE())
  assert.throws(() => validateActionArgs('removeRun', { action: 'removeRun', runId: 'cwr-00000000-0000-4000-8000-000000000000', confirm: true, assetId: 'cwa-00000000-0000-4000-8000-000000000000' }), ROUTE_INVALID_CODE())
  const removeOk = validateActionArgs('removeRun', { action: 'removeRun', runId: 'cwr-00000000-0000-4000-8000-000000000000', confirm: true })
  assert.equal(removeOk.action, 'removeRun')
  assert.equal((removeOk as { confirm: boolean }).confirm, true)
  assert.throws(() => validateActionArgs('create', createBody({ references: { kind: 'inline', dataUri: 'data:image/png;base64,AAAA' } })), ROUTE_INVALID_CODE())
  // references 数组内容不在此收窄：原样透传给业务解析（伪项由 handler 拒绝）。
  const passthrough = validateActionArgs('create', createBody({ references: [{ kind: 'nonsense' }] }))
  assert.deepEqual(passthrough.action === 'create' ? passthrough.references : undefined, [{ kind: 'nonsense' }])
})

test('B9 query/cursor/favoriteOnly 形状与长度上限', () => {
  assert.throws(() => validateActionArgs('gallery', { action: 'gallery', favoriteOnly: 'true' }), ROUTE_INVALID_CODE())
  assert.throws(() => validateActionArgs('gallery', { action: 'gallery', cursor: 7 }), ROUTE_INVALID_CODE())
  assert.throws(() => validateActionArgs('gallery', { action: 'gallery', query: 'x'.repeat(401) }), ROUTE_INVALID_CODE())
  assert.throws(() => validateActionArgs('gallery', { action: 'gallery', cursor: 'c'.repeat(1025) }), ROUTE_INVALID_CODE())
  const trimmed = validateActionArgs('gallery', { action: 'gallery', query: '  山湖  ' })
  assert.equal((trimmed as { query?: string }).query, '山湖')
  const blank = validateActionArgs('gallery', { action: 'gallery', query: '   ' })
  assert.equal((blank as { query?: string }).query, undefined)
  const nullCursor = validateActionArgs('gallery', { action: 'gallery', cursor: null })
  assert.equal((nullCursor as { cursor?: string | null }).cursor, null)
  assert.equal((validateActionArgs('gallery', { action: 'gallery' }) as { query?: string }).query, undefined)
})

test('B10 超 prompt 长度上限拒绝（不截断）', () => {
  assert.throws(() => validateActionArgs('create', createBody({ prompt: 'x'.repeat(8001) })), ROUTE_INVALID_CODE())
  const ok = validateActionArgs('create', createBody({ prompt: 'x'.repeat(8000) }))
  assert.equal((ok as { prompt: string }).prompt.length, 8000)
})

test('B11 稳定码白名单封闭：路由两码在册且无外部命名空间', () => {
  assert.ok((STABLE_ERROR_CODES as readonly string[]).includes('CREATIVE_ROUTE_INVALID_REQUEST'))
  assert.ok((STABLE_ERROR_CODES as readonly string[]).includes('CREATIVE_ROUTE_PAYLOAD_TOO_LARGE'))
  assert.ok((STABLE_ERROR_CODES as readonly string[]).includes('CREATIVE_ACCESS_UNAVAILABLE'))
  assert.ok((STABLE_ERROR_CODES as readonly string[]).includes('CREATIVE_ASSET_NOT_FOUND'))
  assert.ok((STABLE_ERROR_CODES as readonly string[]).includes('CREATIVE_STORE_BUSY'))
  assert.ok((STABLE_ERROR_CODES as readonly string[]).includes('CREATIVE_DELETE_PENDING'))
  for (const code of STABLE_ERROR_CODES) assert.match(code, /^CREATIVE_/u)
})

// ---------------------------------------------------------------------------
// C · 合法请求、身份绑定与代次复核（真实回环）。
// ---------------------------------------------------------------------------

test('C1 合法 bootstrap：handler 收到封闭空参，响应原样透传', async () => {
  const server = await makeServer()
  try {
    const result = await post(server.url, ROUTE_PATH, { action: 'bootstrap' })
    assert.equal(result.status, 200)
    assert.equal(result.payload.status, 'ok')
    assert.equal(server.calls.length, 1)
    assert.deepEqual(server.calls[0]?.args, { action: 'bootstrap' })
    assert.equal(server.access.verifyCount, 1)
    // 按票选取：工厂收到的是开工 verify 的原票（同员工同代次、选取时仍现行）。
    const selected = server.selectedTickets[0]
    assert.ok(selected !== undefined)
    assert.equal(selected.employeeId, server.access.employeeId)
    assert.equal(selected.generation, server.access.generation)
    assert.equal(selected.isCurrent(), true)
  } finally {
    await server.close()
  }
})

test('C2 合法 create：字段封闭窄化后注入 handler（references 原样透传）', async () => {
  const server = await makeServer()
  try {
    const body = createBody({ ratio: '3:2', count: 4, references: [{ kind: 'inline', dataUri: 'data:image/png;base64,AAAA' }], format: 'png', background: 'opaque', optimize: 'standard' })
    const result = await post(server.url, ROUTE_PATH, body)
    assert.equal(result.status, 200)
    const call = server.calls[0]
    assert.ok(call !== undefined && call.args.action === 'create')
    if (call.args.action !== 'create') return
    assert.equal(call.args.intentId, body.intentId)
    assert.equal(call.args.prompt, '合成提示词')
    assert.equal(call.args.ratio, '3:2')
    assert.equal(call.args.resolution, '1K')
    assert.equal(call.args.count, 4)
    assert.equal(call.args.format, 'png')
    assert.equal(call.args.background, 'opaque')
    assert.equal(call.args.optimize, 'standard')
    assert.deepEqual(call.args.references, body.references)
    // 省略的可选项保持省略（不在 args 上出现 undefined 键）。
    const omitted = await post(server.url, ROUTE_PATH, createBody())
    assert.equal(omitted.payload.status, 'ok')
    const second = server.calls[1]
    assert.ok(second !== undefined && second.args.action === 'create')
    if (second.args.action !== 'create') return
    assert.equal('format' in second.args, false)
    assert.equal('background' in second.args, false)
    assert.equal('optimize' in second.args, false)
  } finally {
    await server.close()
  }
})

test('C3 合法 recent/gallery/run/resumeQuery/retrySave/asset/setFavorite/deleteAsset/removeRun 注入', async () => {
  const server = await makeServer()
  try {
    const runId = 'cwr-00000000-0000-4000-8000-000000000001'
    const assetId = 'cwa-00000000-0000-4000-8000-000000000002'
    assert.equal((await post(server.url, ROUTE_PATH, { action: 'recent', cursor: null, limit: 10 })).payload.status, 'ok')
    assert.equal((await post(server.url, ROUTE_PATH, { action: 'run', runId })).payload.status, 'ok')
    assert.equal((await post(server.url, ROUTE_PATH, { action: 'resumeQuery', runId })).payload.status, 'ok')
    assert.equal((await post(server.url, ROUTE_PATH, { action: 'retrySave', runId, index: 2 })).payload.status, 'ok')
    assert.equal((await post(server.url, ROUTE_PATH, { action: 'gallery', favoriteOnly: true, limit: 24 })).payload.status, 'ok')
    assert.equal((await post(server.url, ROUTE_PATH, { action: 'asset', assetId })).payload.status, 'ok')
    assert.equal((await post(server.url, ROUTE_PATH, { action: 'setFavorite', assetId, favorite: false })).payload.status, 'ok')
    assert.equal((await post(server.url, ROUTE_PATH, { action: 'deleteAsset', assetId, confirm: true })).payload.status, 'ok')
    assert.equal((await post(server.url, ROUTE_PATH, { action: 'removeRun', runId, confirm: true })).payload.status, 'ok')
    assert.equal((await post(server.url, ROUTE_PATH, { action: 'imageTaskLookup', runId })).payload.status, 'ok')
    assert.equal(server.calls.length, 10)
    const runCall = server.calls[1]
    assert.ok(runCall !== undefined && runCall.args.action === 'run' && runCall.args.runId === runId)
    const favoriteCall = server.calls[6]
    assert.ok(favoriteCall !== undefined && favoriteCall.args.action === 'setFavorite' && favoriteCall.args.favorite === false)
    const deleteCall = server.calls[7]
    assert.ok(deleteCall !== undefined && deleteCall.args.action === 'deleteAsset' && deleteCall.args.confirm === true)
    const removeCall = server.calls[8]
    assert.ok(removeCall !== undefined && removeCall.args.action === 'removeRun' && removeCall.args.runId === runId && removeCall.args.confirm === true)
    const lookupCall = server.calls[9]
    assert.ok(lookupCall !== undefined && lookupCall.args.action === 'imageTaskLookup' && lookupCall.args.runId === runId)
    assert.equal(server.access.verifyCount, 10)
  } finally {
    await server.close()
  }
})

test('C4 无有效授权：写流前 200 稳定 JSON，handler 不被调用', async () => {
  const access = new FakeAccess()
  access.unavailable = true
  const server = await makeServer({ access })
  try {
    const result = await post(server.url, ROUTE_PATH, { action: 'bootstrap' })
    assert.equal(result.status, 200)
    assert.deepEqual(result.payload, { status: 'error', reason: 'CREATIVE_ACCESS_UNAVAILABLE' })
    assert.equal(server.calls.length, 0)
    assert.equal('detail' in result.payload, false)
  } finally {
    await server.close()
  }
})

test('C5 handler 抛白名单码 → 200 业务错误；未知异常收敛 400 且不透传原文', async () => {
  const server = await makeServer()
  try {
    server.handlers.set('run', async (): Promise<CreativeHandlerPayload> => {
      throw new CreativeStoreError('CREATIVE_STORE_BUSY', 'another process holds the writer lock')
    })
    const busy = await post(server.url, ROUTE_PATH, { action: 'run', runId: 'cwr-00000000-0000-4000-8000-000000000001' })
    assert.equal(busy.status, 200)
    assert.deepEqual(busy.payload, { status: 'error', reason: 'CREATIVE_STORE_BUSY' })
    server.handlers.set('run', async (): Promise<CreativeHandlerPayload> => {
      throw new Error('boom with /etc/passwd and prompt 泄漏')
    })
    const unknown = await post(server.url, ROUTE_PATH, { action: 'run', runId: 'cwr-00000000-0000-4000-8000-000000000001' })
    assert.equal(unknown.status, 400)
    assert.deepEqual(unknown.payload, { status: 'error', reason: ROUTE_INVALID })
    const text = unknown.raw.toString('utf8')
    assert.equal(text.includes('boom'), false)
    assert.equal(text.includes('passwd'), false)
    assert.equal(text.includes('泄漏'), false)
  } finally {
    await server.close()
  }
})

test('C6 等待后换人：旧票据失效的 ok 结果不交付（稳定 ACCESS_UNAVAILABLE）', async () => {
  const server = await makeServer()
  try {
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    server.handlers.set('bootstrap', async (): Promise<CreativeHandlerPayload> => {
      await gate
      return { status: 'ok', models: [{ id: 'doubao-seedream-5-5-261028' }] }
    })
    const pending = post(server.url, ROUTE_PATH, { action: 'bootstrap' })
    await waitFor('handler entered', () => server.access.verifyCount >= 1)
    server.access.rotate('employee-002')
    release?.()
    const result = await pending
    assert.equal(result.status, 200)
    assert.deepEqual(result.payload, { status: 'error', reason: 'CREATIVE_ACCESS_UNAVAILABLE' })
    assert.equal(JSON.stringify(result.payload).includes('doubao'), false)
  } finally {
    await server.close()
  }
})

test('C7 handler 返回 error payload 时原样透传（结构化逐项失败可到达客户端）', async () => {
  const server = await makeServer()
  try {
    server.handlers.set('create', async (): Promise<CreativeHandlerPayload> => ({
      status: 'error',
      reason: 'CREATIVE_INPUT_INVALID',
      failures: [{ index: 0, reason: 'duplicate' }],
    }))
    const result = await post(server.url, ROUTE_PATH, createBody())
    assert.equal(result.status, 200)
    assert.deepEqual(result.payload, { status: 'error', reason: 'CREATIVE_INPUT_INVALID', failures: [{ index: 0, reason: 'duplicate' }] })
  } finally {
    await server.close()
  }
})

test('C8 按票选取工厂抛稳定码：两路由一致投影为 200 业务错误', async () => {
  const actionServer = await makeServer({ selectionFailure: 'action' })
  try {
    const result = await post(actionServer.url, ROUTE_PATH, { action: 'bootstrap' })
    assert.equal(result.status, 200)
    assert.deepEqual(result.payload, { status: 'error', reason: 'CREATIVE_ACCESS_UNAVAILABLE' })
    assert.equal(actionServer.calls.length, 0, '选取拒绝时业务 handler 不运行')
    const fileServer = await makeServer({ selectionFailure: 'file' })
    try {
      const assetId = await seedAsset(fileServer.gallery)
      const fileResult = await post(fileServer.url, FILE_ROUTE_PATH, { assetId, variant: 'thumb' })
      assert.deepEqual(fileResult.payload, { status: 'error', reason: 'CREATIVE_ACCESS_UNAVAILABLE' })
      assert.equal(fileResult.headers['content-type'], 'application/json; charset=utf-8')
      assert.equal(fileServer.leaseCloseCalls(), 0, '选取拒绝时租约未打开')
    } finally {
      await fileServer.close()
    }
  } finally {
    await actionServer.close()
  }
})

// ---------------------------------------------------------------------------
// D · action 体上限与非 JSON（真实回环）。
// ---------------------------------------------------------------------------

test('D1 超体上限 413 与业务错误清楚区分', async () => {
  const server = await makeServer({ maxBodyBytes: 256 })
  try {
    const big = await post(server.url, ROUTE_PATH, { action: 'create', prompt: 'x'.repeat(1024) })
    assert.equal(big.status, 413)
    assert.deepEqual(big.payload, { status: 'error', reason: 'CREATIVE_ROUTE_PAYLOAD_TOO_LARGE' })
    const small = await post(server.url, ROUTE_PATH, { action: 'bootstrap' })
    assert.equal(small.status, 200)
  } finally {
    await server.close()
  }
})

test('D2 非 JSON 与数组体收敛为确定性 400（kit 折叠为 unknown_action）', async () => {
  const server = await makeServer()
  try {
    const malformed = await post(server.url, ROUTE_PATH, '{"action": "bootstrap",,}')
    assert.equal(malformed.status, 400)
    assert.deepEqual(malformed.payload, { status: 'error', reason: 'unknown_action' })
    const array = await post(server.url, ROUTE_PATH, '[1,2,3]')
    assert.equal(array.status, 400)
    assert.equal(array.payload.reason, 'unknown_action')
  } finally {
    await server.close()
  }
})

// ---------------------------------------------------------------------------
// E · 文件路由：成功头、安全下载名与写流前稳定拒绝（真实回环 + 真实租约）。
// ---------------------------------------------------------------------------

test('E1 thumb 变体：no-store、nosniff、真实 MIME 与当前变体实际 bytes', async () => {
  const server = await makeServer()
  try {
    const assetId = await seedAsset(server.gallery, { thumbBytes: 32, originalBytes: 64 })
    const result = await post(server.url, FILE_ROUTE_PATH, { assetId, variant: 'thumb' })
    assert.equal(result.status, 200)
    assert.equal(result.headers['cache-control'], 'no-store')
    assert.equal(result.headers['x-content-type-options'], 'nosniff')
    assert.equal(result.headers['content-type'], 'image/png')
    assert.equal(result.headers['content-length'], '32')
    assert.deepEqual([...result.raw], [...Buffer.alloc(32, 0x3e)])
    assert.equal(result.headers['content-disposition'], undefined)
  } finally {
    await server.close()
  }
})

test('E2 download 变体附安全下载名；original 无处置头且内容与原件一致', async () => {
  const server = await makeServer()
  try {
    const assetId = await seedAsset(server.gallery, { originalBytes: 64 })
    const download = await post(server.url, FILE_ROUTE_PATH, { assetId, variant: 'download' })
    assert.equal(download.status, 200)
    assert.equal(
      download.headers['content-disposition'],
      `attachment; filename="yootun-creative-${assetId}.png"`,
    )
    assert.match(download.headers['content-disposition'] ?? '', /^attachment; filename="[\w.-]+"$/u)
    const original = await post(server.url, FILE_ROUTE_PATH, { assetId, variant: 'original' })
    assert.equal(original.headers['content-disposition'], undefined)
    assert.equal(original.headers['content-length'], '64')
    assert.equal(original.raw.byteLength, 64)
  } finally {
    await server.close()
  }
})

test('E3 jpeg 作品 MIME 正确', async () => {
  const server = await makeServer()
  try {
    const assetId = await seedAsset(server.gallery, { mime: 'image/jpeg' })
    const result = await post(server.url, FILE_ROUTE_PATH, { assetId, variant: 'thumb' })
    assert.equal(result.headers['content-type'], 'image/jpeg')
  } finally {
    await server.close()
  }
})

test('E4 写流前稳定 JSON：身份不可用、未知作品、删除中、缺件、跨员工', async () => {
  const server = await makeServer()
  try {
    const assetId = await seedAsset(server.gallery)
    server.access.unavailable = true
    const denied = await post(server.url, FILE_ROUTE_PATH, { assetId, variant: 'thumb' })
    assert.equal(denied.status, 200)
    assert.deepEqual(denied.payload, { status: 'error', reason: 'CREATIVE_ACCESS_UNAVAILABLE' })
    assert.equal(denied.headers['content-type'], 'application/json; charset=utf-8')
    server.access.unavailable = false

    const unknown = await post(server.url, FILE_ROUTE_PATH, {
      assetId: 'cwa-00000000-0000-4000-8000-00000000000f',
      variant: 'thumb',
    })
    assert.deepEqual(unknown.payload, { status: 'error', reason: 'CREATIVE_ASSET_NOT_FOUND' })

    await server.gallery.store.beginDelete(assetId)
    const deleting = await post(server.url, FILE_ROUTE_PATH, { assetId, variant: 'thumb' })
    assert.deepEqual(deleting.payload, { status: 'error', reason: 'CREATIVE_DELETE_PENDING' })
  } finally {
    await server.close()
  }
})

test('E5 thumb 缺件按变体拒绝且不冒充原图', async () => {
  const server = await makeServer()
  try {
    const assetId = await seedAsset(server.gallery)
    await rm(server.gallery.layout.thumbPath(assetId, 'png'), { force: true })
    const missing = await post(server.url, FILE_ROUTE_PATH, { assetId, variant: 'thumb' })
    assert.deepEqual(missing.payload, { status: 'error', reason: 'CREATIVE_ASSET_FILE_MISSING' })
    // original 在场：同一作品的原变体照常可用。
    const original = await post(server.url, FILE_ROUTE_PATH, { assetId, variant: 'original' })
    assert.equal(original.status, 200)
  } finally {
    await server.close()
  }
})

test('E6 跨员工不可访问：另一员工图库中的 assetId 一律不泄露存在性', async () => {
  const server = await makeServer()
  try {
    const foreignDir = await mkdtemp(join(tmpdir(), 'creative-route-foreign-'))
    const foreign = await openCreativeGallery(foreignDir, 'employee-foreign')
    try {
      // 在员工甲的图库登记作品；文件路由的注入源绑定员工乙（服务器员工）。
      const registration = await foreign.store.registerRun({
        intentId: newIntentId(),
        intentDigest: 'a'.repeat(64),
        prompt: '甲的合成提示词',
        settings: SETTINGS,
        requestedCount: 1,
        referenceCount: 0,
      })
      const runId = registration.run.runId
      await foreign.store.updateRun(runId, (draft) => ({ ...draft, phase: 'tracking', remoteId: REMOTE_ID }))
      const foreignAssetId = await foreign.store.reserveAsset(runId, 1)
      await writeFile(foreign.layout.originalPath(foreignAssetId, 'png'), Buffer.alloc(16, 0x21), { mode: 0o600 })
      await foreign.store.commitAsset(foreignAssetId, { mime: 'image/png', width: 4, height: 4, bytes: 16, sha256: 'c'.repeat(64) })

      const result = await post(server.url, FILE_ROUTE_PATH, { assetId: foreignAssetId, variant: 'original' })
      assert.deepEqual(result.payload, { status: 'error', reason: 'CREATIVE_ASSET_NOT_FOUND' })
      const text = JSON.stringify(result.payload)
      assert.equal(text.includes('employee-foreign'), false)
      assert.equal(text.includes('甲'), false)
    } finally {
      await foreign.dispose()
      await rm(foreignDir, { recursive: true, force: true })
    }
  } finally {
    await server.close()
  }
})

test('E7 file 体上限与非 JSON 同样收敛', async () => {
  const server = await makeServer()
  try {
    const big = await post(server.url, FILE_ROUTE_PATH, `{"assetId":"${'x'.repeat(FILE_BODY_LIMIT_BYTES)}"}`)
    assert.equal(big.status, 413)
    assert.deepEqual(big.payload, { status: 'error', reason: 'CREATIVE_ROUTE_PAYLOAD_TOO_LARGE' })
    const malformed = await post(server.url, FILE_ROUTE_PATH, '{"assetId":}')
    assert.equal(malformed.status, 400)
    assert.equal(malformed.payload.reason, ROUTE_INVALID)
    const badVariant = await post(server.url, FILE_ROUTE_PATH, {
      assetId: 'cwa-00000000-0000-4000-8000-000000000000',
      variant: 'originals',
    })
    assert.equal(badVariant.status, 400)
    assert.equal(badVariant.payload.reason, ROUTE_INVALID)
  } finally {
    await server.close()
  }
})

// ---------------------------------------------------------------------------
// F · 流生命周期：客户端中断、句柄释放与关闭失败的异常消费。
// ---------------------------------------------------------------------------

test('F1 客户端中断：流中止、句柄释放、删除可立即完成（不挂起）', async () => {
  const server = await makeServer()
  try {
    const assetId = await seedAsset(server.gallery, { thumbBytes: 2 * 1024 * 1024 })
    const body = JSON.stringify({ assetId, variant: 'thumb' })
    // 手动 http 请求：读一小块后销毁 socket，制造真实客户端中断。
    const interrupted = new Promise<void>((resolve) => {
      const request = httpRequest(`${server.url}${FILE_ROUTE_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: server.url },
      }, (response) => {
        response.on('readable', () => {
          const chunk = response.read(4096)
          if (chunk !== null) {
            response.destroy()
            resolve()
          }
        })
      })
      request.on('error', () => resolve())
      request.end(body)
    })
    await interrupted
    await waitFor('lease close after client abort', () => server.leaseCloseCalls() >= 1)
    // 句柄已释放：删除（等待租约排空）立即收敛，不挂起。
    const deletion = await Promise.race([
      server.gallery.deleteAsset(assetId, { confirm: true }),
      new Promise<never>((_, reject) => { setTimeout(() => { reject(new Error('delete hung after client abort')) }, 3000) }),
    ])
    assert.equal(deletion.deleted, true)
    // 服务器继续正常服务。
    const after = await post(server.url, ROUTE_PATH, { action: 'bootstrap' })
    assert.equal(after.payload.status, 'ok')
  } finally {
    await server.close()
  }
})

test('F2 租约关闭失败：响应完整、诊断可见、异常被消费（无 unhandled rejection）', async () => {
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown): void => { unhandled.push(reason) }
  process.on('unhandledRejection', onUnhandled)
  const server = await makeServer({ closeFailure: true })
  try {
    const assetId = await seedAsset(server.gallery, { thumbBytes: 32, originalBytes: 64 })
    const result = await post(server.url, FILE_ROUTE_PATH, { assetId, variant: 'thumb' })
    assert.equal(result.status, 200)
    // 关闭失败不改变已完成的响应：变体字节如实到达客户端。
    assert.equal(result.raw.byteLength, 32)
    await waitFor('release diagnostics', () => server.diagnostics.length >= 1)
    assert.match(server.diagnostics[0] ?? '', /release failed/u)
    await new Promise<void>((resolve) => { setImmediate(() => { setImmediate(resolve) }) })
    assert.equal(unhandled.length, 0)
  } finally {
    await server.close()
    process.off('unhandledRejection', onUnhandled)
  }
})

test('F3 中断后写流不再投递错误响应（写流后出错只中断并释放）', async () => {
  const server = await makeServer()
  try {
    const assetId = await seedAsset(server.gallery, { thumbBytes: 2 * 1024 * 1024 })
    const body = JSON.stringify({ assetId, variant: 'thumb' })
    const sawBytes = new Promise<void>((resolve) => {
      const request = httpRequest(`${server.url}${FILE_ROUTE_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: server.url },
      }, (response) => {
        response.on('readable', () => {
          if (response.read(4096) !== null) {
            response.destroy()
            resolve()
          }
        })
      })
      request.on('error', () => resolve())
      request.end(body)
    })
    await sawBytes
    await waitFor('lease close', () => server.leaseCloseCalls() >= 1)
    // 中断后服务器状态健康：图库仍可列出（无半途写入、无未决租约）。
    const page = server.gallery.list()
    assert.equal(page.items.length, 1)
  } finally {
    await server.close()
  }
})

test('F4 打开租约的等待期间换人：句柄释放且不交付图片字节', async () => {
  let server: Awaited<ReturnType<typeof makeServer>> | undefined
  server = await makeServer({
    // 租约真实打开后立刻换人：复核发生在租约打开与写流之间，时序确定。
    onLeaseOpened: () => { server?.access.rotate('employee-002') },
  })
  try {
    const assetId = await seedAsset(server.gallery)
    const result = await post(server.url, FILE_ROUTE_PATH, { assetId, variant: 'thumb' })
    assert.equal(result.status, 200)
    assert.deepEqual(result.payload, { status: 'error', reason: 'CREATIVE_ACCESS_UNAVAILABLE' })
    assert.equal(result.headers['content-type'], 'application/json; charset=utf-8')
    // 旧读取的句柄已释放：不向新连接交付任何图片字节。
    assert.equal(server.leaseCloseCalls(), 1)
    assert.equal(result.raw.byteLength < 100, true)
  } finally {
    await server?.close()
  }
})
