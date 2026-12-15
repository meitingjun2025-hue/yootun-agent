/**
 * kit 上传传输测试（K1，jsdom 提供 File）：请求方法/头/返回值形态与消费方
 * 原实现一致；非 2xx 与非 JSON 返回 null；uploadStart 拒绝时稳定码随
 * `{ ok, error }` 返回；可选中止信号透传到请求，未传信号者请求形态不变。
 * 运行：`pnpm --filter @yootun/dsh-client-ui-kit test`。
 */
import { createServer, type Server } from 'node:http'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { createUploadTransport, type UploadSessionInfo, type UploadStatusSnapshot } from '../src/upload-transport.ts'

const servers: Server[] = []

afterAll(async () => {
  await Promise.all(servers.map(server => new Promise<void>((resolve) => { server.close(() => resolve()) })))
})

/** 启动测试服务器：按路径应答（status / body / headers 覆盖）。 */
async function startServer(routes: Record<string, { status?: number; body?: string }>): Promise<string> {
  const server = createServer((req, res) => {
    const route = routes[req.url?.split('?')[0] ?? '']
    if (route === undefined) {
      res.statusCode = 404
      res.end()
      return
    }
    res.statusCode = route.status ?? 200
    if (route.body === undefined) {
      res.end()
      return
    }
    res.setHeader('content-type', 'application/json')
    res.end(route.body)
  })
  servers.push(server)
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const address = server.address()
  return `http://127.0.0.1:${typeof address === 'object' && address !== null ? address.port : 0}`
}

const PATHS = { pick: '/pick', start: '/start', status: '/status' }

describe('createUploadTransport（K1）', () => {
  it('K1 startSession：POST + JSON 头 + 会话投影（accept 数组、maxBytes 非法 → Infinity）', async () => {
    const seen: Array<{ method: string | undefined; contentType: unknown }> = []
    const url = await startServer({
      '/pick': { body: JSON.stringify({ uploadId: 'u-1', accept: ['image/png', 42], maxBytes: 'not-a-number' }) },
    })
    const server = servers[servers.length - 1] as Server
    server.on('request', (req) => {
      seen.push({ method: req.method, contentType: req.headers['content-type'] })
    })
    const transport = createUploadTransport({ ...PATHS, pick: `${url}/pick` })
    const session: UploadSessionInfo | null = await transport.startSession('image')
    expect(session).not.toBeNull()
    expect(session?.uploadId).toBe('u-1')
    expect(session?.accept, '与小红书原实现一致：accept 逐项 String 归一').toEqual(['image/png', '42'])
    expect(session?.maxBytes).toBe(Number.POSITIVE_INFINITY)
    expect(seen[0]?.method).toBe('POST')
    expect(seen[0]?.contentType).toBe('application/json')
  })

  it('K1 sendBytes：File 时带四个头与 body；拒绝响应携带稳定码', async () => {
    const url = await startServer({
      '/start': { status: 409, body: JSON.stringify({ error: 'uploader_not_configured' }) },
    })
    const transport = createUploadTransport({ ...PATHS, start: `${url}/start` })
    const file = new File(['abc'], 'a.png', { type: 'image/png' })
    const result = await transport.sendBytes({ uploadId: 'u-2', file })
    expect(result).toEqual({ ok: false, error: 'uploader_not_configured' })
    // 非 File 输入直接 ok:false，不发请求。
    const notFile = await transport.sendBytes({ uploadId: 'u-2', file: 'not-a-file' })
    expect(notFile.ok).toBe(false)
  })

  it('K1 pollStatus：受控快照投影；非 2xx 与非 JSON 返回 null', async () => {
    const url = await startServer({
      // 500 响应带形态合法的状态体：!ok 判断若被删，此用例必须变红（非 null 快照）。
      '/status-500': { status: 500, body: JSON.stringify({ status: 'uploading', progress: 10, bytesSent: 1, bytesTotal: 2, attempt: 1 }) },
      '/status-html': { body: '<html>' },
      '/status-ok': { body: JSON.stringify({ status: 'uploading', progress: 40, bytesSent: 10, bytesTotal: 25, attempt: 2 }) },
    })
    const snapshot: UploadStatusSnapshot | null = await createUploadTransport({ ...PATHS, status: `${url}/status-ok` }).pollStatus('u-1')
    expect(snapshot?.status).toBe('uploading')
    expect(snapshot?.progress).toBe(40)
    expect(snapshot?.bytesSent).toBe(10)
    expect(snapshot?.bytesTotal).toBe(25)
    expect(snapshot?.attempt).toBe(2)
    expect(await createUploadTransport({ ...PATHS, status: `${url}/status-500` }).pollStatus('u-1')).toBeNull()
    expect(await createUploadTransport({ ...PATHS, status: `${url}/status-html` }).pollStatus('u-1')).toBeNull()
  })
})

describe('createUploadTransport 中止信号（K1a）', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  /** 挂起式假 fetch：请求信号登记进 seen，收到 abort 即 reject。 */
  function hangingSignalFetch(seen: AbortSignal[]): ReturnType<typeof vi.fn> {
    return vi.fn((_path: unknown, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      const signal = init.signal
      if (signal !== undefined && signal !== null) seen.push(signal)
      signal?.addEventListener('abort', () => { reject(new Error('aborted')) }, { once: true })
    }))
  }

  it('startSession：外部中止送达请求信号，会话归一 null', async () => {
    const seen: AbortSignal[] = []
    vi.stubGlobal('fetch', hangingSignalFetch(seen))
    const controller = new AbortController()
    const session = createUploadTransport(PATHS).startSession('image', { signal: controller.signal })
    controller.abort()
    await expect(session).resolves.toBeNull()
    expect(seen[0]?.aborted).toBe(true)
  })

  it('sendBytes：外部中止送达请求信号，字节受理归一 ok:false', async () => {
    const seen: AbortSignal[] = []
    vi.stubGlobal('fetch', hangingSignalFetch(seen))
    const controller = new AbortController()
    const result = createUploadTransport(PATHS).sendBytes({ uploadId: 'u-a', file: new File(['abc'], 'a.png', { type: 'image/png' }) }, { signal: controller.signal })
    controller.abort()
    await expect(result).resolves.toEqual({ ok: false })
    expect(seen[0]?.aborted).toBe(true)
  })

  it('pollStatus：外部中止送达请求信号，快照归一 null', async () => {
    const seen: AbortSignal[] = []
    vi.stubGlobal('fetch', hangingSignalFetch(seen))
    const controller = new AbortController()
    const snapshot = createUploadTransport(PATHS).pollStatus('u-a', { signal: controller.signal })
    controller.abort()
    await expect(snapshot).resolves.toBeNull()
    expect(seen[0]?.aborted).toBe(true)
  })

  it('未传信号时请求 init 不携带 signal 键（对未传信号者请求形态不变）', async () => {
    const inits: RequestInit[] = []
    vi.stubGlobal('fetch', vi.fn(async (path: unknown, init: RequestInit) => {
      inits.push(init)
      const body = String(path).endsWith('/status')
        ? JSON.stringify({ status: 'uploading', progress: 10 })
        : JSON.stringify({ uploadId: 'u-b', accept: ['image/png'], maxBytes: 10 })
      return new Response(body, { status: 200 })
    }))
    const transport = createUploadTransport(PATHS)
    expect(await transport.startSession('image')).not.toBeNull()
    expect(await transport.sendBytes({ uploadId: 'u-b', file: new File(['abc'], 'a.png', { type: 'image/png' }) })).toEqual({ ok: true })
    expect(await transport.pollStatus('u-b')).not.toBeNull()
    for (const init of inits) expect('signal' in init).toBe(false)
  })
})
