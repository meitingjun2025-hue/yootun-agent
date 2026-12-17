/**
 * TOS 批量上传测试：完整批次、整批失败、重试边界、授权响应校验与敏感
 * URL 不外泄。
 * 运行：`pnpm --filter @yootun/dsh-im-weixin-video test`。
 */
import { SAMPLE_IMAGE } from './support/reference-image.ts'
import assert from 'node:assert/strict'
import sharp from 'sharp'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { ToolCallOutcome } from '@yootun/dsh-workbench-mcp'
import { inspectStagedSelection, uploadStaged, uploadVerifiedStaged } from '../src/upload.ts'
import type { TosWorkbenchFace } from '../src/tos-shared.ts'
import { MediaWorkflowError } from '../src/errors.ts'
import { createHash } from 'node:crypto'
import { sessionDigest } from '../src/stage.ts'

/** Authorization payload shape used by the shared validator. */
interface AuthorizationResponse {
  method: string
  url: string
  headers: Record<string, string>
  publicUrl: string
  expiresAt: string
  maxBytes: number
}

/** One recorded Workbench authorize request. */
interface AuthorizeCall {
  name: string
  args: Record<string, unknown>
}

/** Programmable structured Workbench fake. */
class FakeWorkbench implements TosWorkbenchFace {
  readonly calls: AuthorizeCall[] = []
  private readonly answer: (ordinal: number, call: AuthorizeCall) => Promise<ToolCallOutcome> | ToolCallOutcome | Error

  /**
   * Create a fake whose behavior can be changed per call.
   * @param answer - callback mapping the call ordinal and metadata to an outcome or error.
   */
  constructor(
    answer: (ordinal: number, call: AuthorizeCall) =>
      Promise<ToolCallOutcome> | ToolCallOutcome | Error,
  ) {
    this.answer = answer
  }

  /**
   * Record one Workbench call and return the programmed result.
   * @param caller - expected caller.
   * @param domain - expected domain.
   * @param name - tool name.
   * @param args - tool arguments.
   * @param _signal - ignored cancellation.
   * @returns the stable Workbench outcome.
   */
  async callTool(
    caller: 'im-weixin-video',
    domain: 'tos',
    name: string,
    args: unknown,
    _signal?: AbortSignal,
  ): Promise<ToolCallOutcome> {
    const call: AuthorizeCall = { name, args: args as Record<string, unknown> }
    this.calls.push(call)
    assert.equal(caller, 'im-weixin-video')
    assert.equal(domain, 'tos')
    const answer = this.answer(this.calls.length, call)
    if (answer instanceof Error) throw answer
    return answer
  }
}

/** Recorded fetch calls and programmed responses. */
class FakeFetch {
  readonly calls: { url: string; method: string | undefined; headers: HeadersInit | undefined; body: Blob }[] = []
  private readonly answers: ((call: { url: string; method: string | undefined; headers: HeadersInit | undefined; body: Blob }) => Response | Error)[]

  /**
   * Create a fake with one response or thrown error per attempt.
   * @param answers - response factories or errors.
   */
  constructor(answers: ((call: (typeof this.calls)[number]) => Response | Error)[]) {
    this.answers = answers
  }

  /**
   * The fetch implementation passed into the uploader.
   * @param input - presigned URL.
   * @param init - request options.
   * @returns programmed response.
   */
  implementation = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const body = init?.body
    assert.ok(body instanceof Blob)
    const call = { url: String(input), method: init?.method, headers: init?.headers, body }
    this.calls.push(call)
    const answer = this.answers.at(this.calls.length - 1)
    assert.ok(answer !== undefined, 'each recorded PUT needs one programmed answer')
    const result = answer(call)
    if (result instanceof Error) throw result
    return result
  }
}

/**
 * Assert rejection with a workflow code.
 * @param promise - operation under test.
 * @param code - expected code.
 * @returns nothing.
 */
async function rejectsUploadCode(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise
    assert.fail(`expected ${code}`)
  } catch (error: unknown) {
    assert.ok(error instanceof MediaWorkflowError)
    assert.equal(error.code, code)
  }
}

/**
 * Write one valid staged image fixture.
 * @param root - staging root.
 * @param bytes - plaintext bytes.
 * @param contentType - image MIME.
 * @param createdAt - creation timestamp.
 * @param ownership - chat and media id recorded in the idempotency key.
 * @returns its stagedId.
 */
async function stagedFixture(
  root: string,
  bytes: Uint8Array,
  contentType = 'image/png',
  createdAt = Date.now(),
  ownership = { chat: 'weixin:bot-1|chat-1', mediaId: '1.1' },
): Promise<string> {
  const stagedId = `${sessionDigest('session-1')}-${crypto.randomUUID()}`
  const dir = join(root, stagedId.slice(0, 16))
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const metadata = {
    stagedId,
    contentType,
    sha256,
    size: bytes.byteLength,
    createdAt,
    idempotencyKey: `${ownership.chat}\0${ownership.mediaId}\0${sha256}`,
  }
  await writeFile(join(dir, `${stagedId}.bin`), bytes, { mode: 0o600 })
  await writeFile(join(dir, `${stagedId}.json`), `${JSON.stringify(metadata)}\n`, 'utf8')
  return stagedId
}

/**
 * Build a strict authorization accepted by the shared validator.
 * @param meta - authorize metadata.
 * @param overrides - response fields to replace.
 * @returns outcome accepted as structured content.
 */
function authorization(meta: { contentType: string; size: number }, overrides: Partial<AuthorizationResponse> = {}): ToolCallOutcome {
  const response: AuthorizationResponse = {
    method: 'PUT',
    url: 'https://tos.example.test/presigned-put?signature=secret',
    headers: { 'content-type': meta.contentType },
    publicUrl: 'https://public.example.test/object',
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    maxBytes: 1024,
    ...overrides,
  }
  return { structuredContent: response, content: [] }
}

/**
 * Build the same strict authorization as a raw text content block, exercising
 * the fallback for servers without structured output.
 * @param meta - authorize metadata.
 * @param mode - plain JSON or a fenced JSON text block.
 * @returns an outcome with no structured content.
 */
function contentAuthorization(
  meta: { contentType: string; size: number },
  mode: 'json' | 'fenced-json' | 'invalid',
): ToolCallOutcome {
  const response = authorization(meta).structuredContent
  const text = mode === 'invalid'
    ? 'not-json'
    : mode === 'fenced-json'
      ? `\`\`\`json\n${JSON.stringify(response)}\n\`\`\``
      : JSON.stringify(response)
  return { structuredContent: undefined, content: [{ type: 'text', text }] }
}

test('a text content-block authorization parses and uploads', async () => {
  const root = await mkdtemp(join(tmpdir(), 'video-upload-content-'))
  try {
    const id = await stagedFixture(root, SAMPLE_IMAGE)
    const workbench = new FakeWorkbench((_ordinal, call) => contentAuthorization({
      contentType: String(call.args.contentType),
      size: Number(call.args.size),
    }, 'json'))
    const transport = new FakeFetch([() => new Response(null, { status: 201 })])
    const result = await uploadStaged(root, [id], 1000, workbench, undefined, {
      fetch: transport.implementation,
      retryDelayMs: 0,
    })
    assert.equal(result.items[0]?.url, 'https://public.example.test/object')
    assert.equal(transport.calls.length, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a fenced JSON content-block authorization parses and uploads', async () => {
  const root = await mkdtemp(join(tmpdir(), 'video-upload-fenced-'))
  try {
    const id = await stagedFixture(root, SAMPLE_IMAGE)
    const workbench = new FakeWorkbench((_ordinal, call) => contentAuthorization({
      contentType: String(call.args.contentType),
      size: Number(call.args.size),
    }, 'fenced-json'))
    const transport = new FakeFetch([() => new Response(null, { status: 201 })])
    const result = await uploadStaged(root, [id], 1000, workbench, undefined, {
      fetch: transport.implementation,
      retryDelayMs: 0,
    })
    assert.equal(result.items[0]?.url, 'https://public.example.test/object')
    assert.equal(transport.calls.length, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('non-JSON tool content fails closed without a PUT', async () => {
  const root = await mkdtemp(join(tmpdir(), 'video-upload-invalid-content-'))
  try {
    const id = await stagedFixture(root, SAMPLE_IMAGE)
    const workbench = new FakeWorkbench((_ordinal, call) => contentAuthorization({
      contentType: String(call.args.contentType),
      size: Number(call.args.size),
    }, 'invalid'))
    const transport = new FakeFetch([])
    await rejectsUploadCode(
      uploadStaged(root, [id], 1000, workbench, undefined, { fetch: transport.implementation, retryDelayMs: 0 }),
      'upload_failed',
    )
    assert.equal(transport.calls.length, 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

async function distinctPng(index: number): Promise<Buffer> {
  return sharp({ create: { width: 300, height: 300, channels: 3, background: { r: index * 30, g: 40, b: 80 } } })
    .png({ palette: true }).toBuffer()
}

test('uploadStaged uploads a complete batch in order and exposes only public URLs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'video-upload-ok-'))
  try {
    const ids: string[] = []
    const originals: Buffer[] = []
    for (let index = 0; index < 5; index += 1) {
      const image = await distinctPng(index)
      originals.push(image)
      ids.push(await stagedFixture(root, image))
    }
    const workbench = new FakeWorkbench((_ordinal, call) => authorization({
      contentType: String(call.args.contentType),
      size: Number(call.args.size),
    }))
    const transport = new FakeFetch(Array.from({ length: 5 }, () => () => new Response(null, { status: 201 })))
    const result = await uploadStaged(root, ids, 1000, workbench, undefined, {
      fetch: transport.implementation,
      retryDelayMs: 0,
    })
    assert.equal(result.items.length, ids.length)
    assert.deepEqual(result.items.map(item => item.stagedId), ids)
    for (const item of result.items) {
      assert.deepEqual(Object.keys(item).sort(), ['contentType', 'size', 'stagedId', 'url'])
      assert.equal(item.url, 'https://public.example.test/object')
      assert.ok(!JSON.stringify(result).includes('presigned-put'))
      assert.ok(!JSON.stringify(result).includes('secret'))
    }
    assert.equal(transport.calls.length, originals.length)
    for (const [index, call] of transport.calls.entries()) {
      assert.equal(call.url, 'https://tos.example.test/presigned-put?signature=secret')
      assert.equal(call.method, 'PUT')
      assert.ok(!(call.headers instanceof Headers))
      const headers = new Headers(call.headers)
      assert.equal(headers.get('content-type'), 'image/png')
      // content-length 必须交给 fetch 按 Blob 大小生成；手动声明会被 undici 拒绝。
      assert.equal(headers.has('content-length'), false)
      assert.deepEqual(Buffer.from(await call.body.arrayBuffer()), originals[index])
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a third authorization failure fails the whole batch and performs no third PUT', async () => {
  const root = await mkdtemp(join(tmpdir(), 'video-upload-partial-'))
  try {
    const ids: string[] = []
    for (let index = 0; index < 3; index += 1) ids.push(await stagedFixture(root, SAMPLE_IMAGE))
    const workbench = new FakeWorkbench((ordinal, call) => {
      if (ordinal === 3) return authorization({ contentType: String(call.args.contentType), size: Number(call.args.size) + 1 }, { maxBytes: 1 })
      return authorization({ contentType: String(call.args.contentType), size: Number(call.args.size) })
    })
    const transport = new FakeFetch([() => new Response(null, { status: 201 }), () => new Response(null, { status: 201 })])
    try {
      await rejectsUploadCode(
        uploadStaged(root, ids, 1000, workbench, undefined, { fetch: transport.implementation, retryDelayMs: 0 }),
        'upload_failed',
      )
    } catch (error) {
      console.error('THIRDERR', error, workbench.calls.map(c=>[c.args, c.args]), transport.calls.map(c=>[c.headers, c.body.size]))
      throw error
    }
    assert.equal(workbench.calls.length, 3)
    assert.equal(transport.calls.length, 2)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('PUT 4xx is deterministic and does not retry', async () => {
  const root = await mkdtemp(join(tmpdir(), 'video-upload-4xx-'))
  try {
    const id = await stagedFixture(root, SAMPLE_IMAGE)
    const workbench = new FakeWorkbench((_ordinal, call) => authorization({
      contentType: String(call.args.contentType),
      size: Number(call.args.size),
    }))
    const transport = new FakeFetch([() => new Response('denied', { status: 403 })])
    await rejectsUploadCode(
      uploadStaged(root, [id], 1000, workbench, undefined, { fetch: transport.implementation, maxAttempts: 3, retryDelayMs: 0 }),
      'upload_failed',
    )
    assert.equal(transport.calls.length, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('onFailure reports the failing stage without leaking the presigned URL', async () => {
  const root = await mkdtemp(join(tmpdir(), 'video-upload-onfailure-'))
  try {
    const id = await stagedFixture(root, SAMPLE_IMAGE)
    const reports: string[] = []
    const onFailure = (stage: string, detail: string): void => { reports.push(`${stage}: ${detail}`) }

    // authorize：Workbench 调用抛稳定码
    const unavailable = new FakeWorkbench(() => {
      const error = new Error('not activated')
      Object.defineProperty(error, 'code', { value: 'workbench_not_activated' })
      throw error
    })
    await rejectsUploadCode(uploadStaged(root, [id], 1000, unavailable, undefined, { onFailure }), 'uploader_not_configured')

    // validate：授权响应非法
    const malformed = new FakeWorkbench((_ordinal, call) => authorization({
      contentType: String(call.args.contentType),
      size: Number(call.args.size),
    }, { maxBytes: 1 }))
    await rejectsUploadCode(
      uploadStaged(root, [id], 1000, malformed, undefined, { fetch: new FakeFetch([]).implementation, onFailure }),
      'upload_failed',
    )

    // put：4xx 不重试，带状态码
    const workbench = new FakeWorkbench((_ordinal, call) => authorization({
      contentType: String(call.args.contentType),
      size: Number(call.args.size),
    }))
    const denied = new FakeFetch([() => new Response('denied', { status: 403 })])
    await rejectsUploadCode(
      uploadStaged(root, [id], 1000, workbench, undefined, { fetch: denied.implementation, onFailure }),
      'upload_failed',
    )

    // put：传输异常重试耗尽，带错误名与 cause 码
    const broken = new FakeFetch([
      () => { throw new TypeError('fetch failed', { cause: Object.assign(new Error('x'), { code: 'UND_ERR_CONNECT_TIMEOUT' }) }) },
      () => { throw new TypeError('fetch failed', { cause: Object.assign(new Error('x'), { code: 'UND_ERR_CONNECT_TIMEOUT' }) }) },
      () => { throw new TypeError('fetch failed', { cause: Object.assign(new Error('x'), { code: 'UND_ERR_CONNECT_TIMEOUT' }) }) },
    ])
    await rejectsUploadCode(
      uploadStaged(root, [id], 1000, workbench, undefined, { fetch: broken.implementation, maxAttempts: 3, retryDelayMs: 0, onFailure }),
      'upload_failed',
    )

    assert.deepEqual(reports, [
      'authorize: Error / workbench_not_activated',
      `validate: file size exceeds the authorized maxBytes`,
      'put: status 403',
      'put: TypeError / UND_ERR_CONNECT_TIMEOUT',
    ])
    assert.ok(!reports.join('\n').includes('presigned-put'))
    assert.ok(!reports.join('\n').includes('signature'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('PUT 5xx is retried until success within the attempt budget', async () => {
  const root = await mkdtemp(join(tmpdir(), 'video-upload-5xx-'))
  try {
    const id = await stagedFixture(root, SAMPLE_IMAGE)
    const workbench = new FakeWorkbench((_ordinal, call) => authorization({
      contentType: String(call.args.contentType),
      size: Number(call.args.size),
    }))
    const transport = new FakeFetch([
      () => new Response(null, { status: 500 }),
      () => new Response(null, { status: 503 }),
      () => new Response(null, { status: 201 }),
    ])
    const result = await uploadStaged(root, [id], 1000, workbench, undefined, {
      fetch: transport.implementation,
      maxAttempts: 3,
      retryDelayMs: 0,
    })
    const item = result.items[0]
    assert.ok(item !== undefined)
    assert.equal(item.url, 'https://public.example.test/object')
    assert.equal(transport.calls.length, 3)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('invalid authorization is rejected before any PUT', async () => {
  const root = await mkdtemp(join(tmpdir(), 'video-upload-invalid-'))
  try {
    const id = await stagedFixture(root, SAMPLE_IMAGE)
    const transport = new FakeFetch([])
    const cases: Partial<AuthorizationResponse>[] = [
      { url: 'http://tos.example.test/presigned-put' },
      { url: 'https://127.0.0.1/presigned-put' },
      { maxBytes: 1 },
      { publicUrl: 'http://public.example.test/object' },
    ]
    for (const override of cases) {
      const workbench = new FakeWorkbench((_ordinal, call) => authorization({
        contentType: String(call.args.contentType),
        size: Number(call.args.size),
      }, override))
      await rejectsUploadCode(
        uploadStaged(root, [id], 1000, workbench, undefined, { fetch: transport.implementation, retryDelayMs: 0 }),
        'upload_failed',
      )
    }
    assert.equal(transport.calls.length, 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('stagedIds bounds, missing staged items and unavailable Workbench map to stable codes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'video-upload-boundaries-'))
  try {
    const id = await stagedFixture(root, SAMPLE_IMAGE)
    const transport = new FakeFetch([])
    const unavailable = new FakeWorkbench(() => {
      const error = new Error('not activated')
      Object.defineProperty(error, 'code', { value: 'workbench_not_activated' })
      throw error
    })
    const missing = await stagedFixture(root, SAMPLE_IMAGE)
    const expired = await stagedFixture(root, new Uint8Array([1]), 'image/png', Date.now() - 1000)
    await rm(join(root, missing.slice(0, 16), `${missing}.json`))
    await rejectsUploadCode(uploadStaged(root, [], 100, unavailable, undefined), 'upload_failed')
    await rejectsUploadCode(uploadStaged(root, Array.from({ length: 10 }, (_, index) => `${index}`), 100, unavailable, undefined), 'upload_failed')
    await rejectsUploadCode(uploadStaged(root, [missing], 100, unavailable, undefined), 'staged_not_found')
    await rejectsUploadCode(uploadStaged(root, [expired], 100, unavailable, undefined), 'staged_expired')
    await rejectsUploadCode(
      uploadStaged(root, [id], 1000, unavailable, undefined, { fetch: transport.implementation, retryDelayMs: 0 }),
      'uploader_not_configured',
    )
    assert.equal(transport.calls.length, 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a PUT transport error retries and a final failure stays upload_failed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'video-upload-network-'))
  try {
    const id = await stagedFixture(root, SAMPLE_IMAGE)
    const workbench = new FakeWorkbench((_ordinal, call) => authorization({
      contentType: String(call.args.contentType),
      size: Number(call.args.size),
    }))
    const transport = new FakeFetch([
      () => new Error('network reset'),
      () => new Error('network reset'),
      () => new Response(null, { status: 201 }),
    ])
    const result = await uploadStaged(root, [id], 1000, workbench, undefined, {
      fetch: transport.implementation,
      maxAttempts: 3,
      retryDelayMs: 0,
    })
    assert.equal(result.items.length, 1)
    const exhausted = new FakeFetch([() => new Error('network reset')])
    await rejectsUploadCode(
      uploadStaged(root, [id], 1000, workbench, undefined, { fetch: exhausted.implementation, maxAttempts: 1 }),
      'upload_failed',
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

/** 本会话冻结所选的标准期望。 */
function expectationOf(stagedId: string, overrides: Partial<{ chat: string; mediaId: string; sessionId: string }> = {}) {
  return {
    stagedId,
    chat: overrides.chat ?? 'weixin:bot-1|chat-1',
    mediaId: overrides.mediaId ?? '1.1',
    sessionId: overrides.sessionId ?? 'session-1',
  }
}

test('inspectStagedSelection splits foreign refs, wrong media, corruption and expiry from valid items', async () => {
  const root = await mkdtemp(join(tmpdir(), 'video-upload-inspect-'))
  try {
    const good = await stagedFixture(root, SAMPLE_IMAGE)
    const wrongMedia = await stagedFixture(root, new Uint8Array([4]), 'image/png', Date.now(), { chat: 'weixin:bot-1|chat-1', mediaId: '2.1' })
    const corrupted = await stagedFixture(root, new Uint8Array([5, 5, 5]))
    const expired = await stagedFixture(root, new Uint8Array([6]), 'image/png', Date.now() - 5000)
    const missing = await stagedFixture(root, new Uint8Array([7]))
    await rm(join(root, missing.slice(0, 16), `${missing}.bin`))
    // 同会话错引用：front 槽位借用 side 图的暂存标识，文件完好但归属不符。
    const expectations = [
      expectationOf(good),
      expectationOf(wrongMedia, { mediaId: '3.1' }),
      expectationOf(corrupted),
      expectationOf(expired),
      expectationOf(missing),
    ]
    await writeFile(join(root, corrupted.slice(0, 16), `${corrupted}.bin`), new Uint8Array([8, 8, 8]))
    const inspected = await inspectStagedSelection(root, expectations, 1000)
    assert.deepEqual(inspected.invalid.map(item => [item.stagedId, item.code]), [
      [wrongMedia, 'staged_not_found'],
      [corrupted, 'stage_failed'],
      [expired, 'staged_expired'],
      [missing, 'staged_not_found'],
    ])
    assert.equal(inspected.valid.length, 1)
    const valid = inspected.valid[0]
    assert.ok(valid !== undefined)
    assert.equal(valid.expectation.stagedId, good)
    assert.deepEqual(Buffer.from(valid.bytes), SAMPLE_IMAGE)
    assert.equal(valid.contentType, 'image/png')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('inspectStagedSelection rejects a staged id minted for another session', async () => {
  const root = await mkdtemp(join(tmpdir(), 'video-upload-foreign-'))
  try {
    const foreignDir = await mkdir(join(root, sessionDigest('another-session')), { recursive: true })
    assert.ok(foreignDir !== undefined)
    // 直接写入另一会话摘要目录下的合法暂存项：文件完好，但会话归属不符。
    const foreignId = `${sessionDigest('another-session')}-${crypto.randomUUID()}`
    const bytes = new Uint8Array([7, 8, 9])
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    await writeFile(join(foreignDir, `${foreignId}.bin`), bytes, { mode: 0o600 })
    await writeFile(join(foreignDir, `${foreignId}.json`), `${JSON.stringify({
      stagedId: foreignId,
      contentType: 'image/png',
      sha256,
      size: bytes.byteLength,
      createdAt: Date.now(),
      idempotencyKey: `weixin:bot-9|chat-9\0${'9.1'}\0${sha256}`,
    })}\n`, 'utf8')
    const inspected = await inspectStagedSelection(root, [expectationOf(foreignId)], 1000)
    assert.deepEqual(inspected.valid, [])
    assert.deepEqual(inspected.invalid, [{ stagedId: foreignId, code: 'staged_not_found' }])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('inspectStagedSelection refuses an aborted signal and an out-of-range batch', async () => {
  const root = await mkdtemp(join(tmpdir(), 'video-upload-abort-'))
  try {
    const controller = new AbortController()
    controller.abort()
    await rejectsUploadCode(inspectStagedSelection(root, [], 1000), 'upload_failed')
    await rejectsUploadCode(
      inspectStagedSelection(root, [expectationOf(`${sessionDigest('session-1')}-${crypto.randomUUID()}`)], 1000, controller.signal),
      'upload_failed',
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('uploadVerifiedStaged uploads exactly the inspected items in order', async () => {
  const root = await mkdtemp(join(tmpdir(), 'video-upload-verified-'))
  try {
    const ids: string[] = []
    const originals: Buffer[] = []
    for (let index = 0; index < 3; index += 1) {
      const image = await distinctPng(index)
      originals.push(image)
      ids.push(await stagedFixture(root, image, 'image/png', Date.now(), { chat: 'weixin:bot-1|chat-1', mediaId: `${index + 1}.1` }))
    }
    const inspected = await inspectStagedSelection(root, ids.map((id, index) => expectationOf(id, { mediaId: `${index + 1}.1` })), 1000)
    assert.equal(inspected.valid.length, 3)
    assert.equal(inspected.invalid.length, 0)
    const workbench = new FakeWorkbench((_ordinal, call) => authorization({
      contentType: String(call.args.contentType),
      size: Number(call.args.size),
    }))
    const transport = new FakeFetch(Array.from({ length: 3 }, () => () => new Response(null, { status: 201 })))
    const result = await uploadVerifiedStaged(inspected.valid, workbench, undefined, { fetch: transport.implementation, retryDelayMs: 0 })
    assert.deepEqual(result.items.map(item => item.stagedId), ids)
    assert.ok(!JSON.stringify(result).includes('presigned-put'))
    assert.equal(transport.calls.length, originals.length)
    for (const [index, call] of transport.calls.entries()) {
      assert.deepEqual(Buffer.from(await call.body.arrayBuffer()), originals[index])
      const headers = new Headers(call.headers)
      assert.equal(headers.get('content-type'), 'image/png')
    }
    // 失效分箱存在时上传面只接受有效项：全失效批次拒绝授权，不发出任何 PUT。
    const allInvalid = await inspectStagedSelection(root, [expectationOf(`${sessionDigest('session-1')}-${crypto.randomUUID()}`)], 1000)
    await rejectsUploadCode(
      uploadVerifiedStaged(allInvalid.valid, workbench, undefined, { fetch: transport.implementation, retryDelayMs: 0 }),
      'upload_failed',
    )
    assert.equal(transport.calls.length, 3)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('微信误标的 JPEG 以原字节、真实类型和扩展名授权直传', async () => {
  const root = await mkdtemp(join(tmpdir(), 'video-upload-jpeg-'))
  try {
    const jpeg = await sharp(SAMPLE_IMAGE).jpeg().toBuffer()
    const id = await stagedFixture(root, jpeg, 'image/png')
    const workbench = new FakeWorkbench(() => authorization({ contentType: 'image/jpeg', size: jpeg.length }, { maxBytes: jpeg.length }))
    const transport = new FakeFetch([() => new Response(null, { status: 200 })])
    const batch = await uploadStaged(root, [id], 60_000, workbench, undefined, { fetch: transport.implementation })
    assert.deepEqual(workbench.calls[0]?.args, { filename: 'image-' + id + '.jpg', contentType: 'image/jpeg', size: jpeg.length })
    const sent = transport.calls[0]
    assert.ok(sent)
    assert.equal(new Headers(sent.headers).get('content-type'), 'image/jpeg')
    assert.deepEqual(Buffer.from(await sent.body.arrayBuffer()), jpeg)
    assert.equal(batch.items[0]?.contentType, 'image/jpeg')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('参考图预检保留边界比例、居中补齐短边并隔离损坏的图片', async () => {
  const root = await mkdtemp(join(tmpdir(), 'video-upload-padding-'))
  try {
    for (const [width, height, targetWidth, targetHeight] of [
      [750, 300, 750, 300], [300, 750, 300, 750], [901, 300, 901, 361],
      [300, 901, 361, 901], [250, 180, 300, 300], [6001, 3000, 6000, 3000],
    ] as const) {
      const original = await sharp({ create: { width, height, channels: 3, background: '#213141' } })
        .composite(width >= 300 && height >= 300 ? [{ input: SAMPLE_IMAGE, gravity: 'center' }] : [])
        .png().toBuffer()
      const id = await stagedFixture(root, original, 'image/jpeg')
      const inspected = await inspectStagedSelection(root, [expectationOf(id)], 60_000)
      assert.deepEqual(inspected.invalid, [])
      const prepared = inspected.valid[0]
      assert.ok(prepared)
      assert.equal(prepared.contentType, 'image/png')
      const result = await sharp(prepared.bytes).metadata()
      assert.deepEqual([result.width, result.height], [targetWidth, targetHeight])
      if (width === targetWidth && height === targetHeight) assert.deepEqual(Buffer.from(prepared.bytes), original)
      else if (width <= targetWidth && height <= targetHeight) {
        const center = await sharp(prepared.bytes).extract({ left: Math.floor((targetWidth - width) / 2), top: Math.floor((targetHeight - height) / 2), width, height }).raw().toBuffer()
        assert.deepEqual(center, await sharp(original).raw().toBuffer())
      }
    }
    const corrupt = await stagedFixture(root, SAMPLE_IMAGE.subarray(0, 60))
    const rejected = await inspectStagedSelection(root, [expectationOf(corrupt)], 60_000)
    assert.deepEqual(rejected.invalid, [{ stagedId: corrupt, code: 'stage_failed' }])
    assert.equal(rejected.valid.length, 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
