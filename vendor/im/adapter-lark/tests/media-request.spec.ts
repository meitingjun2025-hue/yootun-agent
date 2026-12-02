/**
 * The live wire shape of the Lark media routes, captured through the real transport.
 *
 * A real-tenant refusal of `im_send_file` answers "the platform rejected the request" with no platform code — the
 * generic sentence of a gateway refusal, whose reason only the raw request can explain. These tests therefore drive
 * the same wiring production uses (`ctx.http` of the `http` service, wrapped exactly like `bot.ts` wraps it, handed
 * to {@link LarkApi}) against a local `node:http` server that records every request header and every body byte:
 *
 * - `POST /im/v1/files`: multipart with the `file_type` / `file_name` / optional `duration` / `file` fields;
 * - `POST /im/v1/images`: multipart with `image_type` / `image`;
 * - `POST /im/v1/messages`: a JSON body whose `content` is the serialized JSON string.
 *
 * What is pinned: `Content-Length` is present and correct (undici must not fall back to a chunked multipart body),
 * the boundary travels in `Content-Type`, every part parses back through a standard multipart reader with its
 * original (non-ASCII) file name and exact bytes, and a media message carries the key name the route expects —
 * `file_key` for `audio`/`media`/`file`, and `img_key` inside the card JSON for a picture (the adapter never sends a
 * standalone `msg_type: 'image'` message).
 */

import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Http from '@deepseek-ai/cordis-plugin-http'
import { type Fragment, h } from '@deepseek-ai/satori-element'
import { mountFakeAdapter, renderContent } from '@deepseek-ai/cordis-plugin-im-core/src/testing.ts'
import { LarkApi, type LarkHttp } from '../src/api/client.ts'
import { cardRequestBody, createCardMode, type CardPayload } from '../src/modes/card.ts'

/** One request the local server recorded. */
interface CapturedRequest {
  method: string
  url: string
  headers: IncomingHttpHeaders
  body: Buffer
}

/** One local capture server: the routes a test registers plus their answers. */
interface CaptureServer {
  /** OpenAPI root of the server (with a trailing slash), for `LarkApi`'s `baseUrl`. */
  baseUrl: string
  requests: CapturedRequest[]
  close(): Promise<void>
}

/** The success envelope of the media routes. */
const ANSWERS: Record<string, unknown> = {
  '/open-apis/im/v1/files': { code: 0, data: { file_key: 'file_v2_captured' } },
  '/open-apis/im/v1/images': { code: 0, data: { image_key: 'img_v2_captured' } },
  '/open-apis/im/v1/messages': { code: 0, data: { message_id: 'om_captured' } },
}

/**
 * Start a local `node:http` server recording every request verbatim. Only routes of {@link ANSWERS} are served (the
 * REST client never needs the token route here: `LarkApi` receives a fixed token), so an unexpected path fails the
 * request instead of passing silently.
 */
async function startCapture(): Promise<CaptureServer> {
  const requests: CapturedRequest[] = []
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', chunk => chunks.push(chunk as Buffer))
    request.on('end', () => {
      requests.push({
        method: request.method ?? 'GET',
        url: request.url ?? '/',
        headers: request.headers,
        body: Buffer.concat(chunks),
      })
      const answer = ANSWERS[(request.url ?? '').split('?')[0] ?? '']
      if (answer === undefined) {
        response.writeHead(404, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ code: 99999, msg: `unexpected route ${request.url}` }))
        return
      }
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify(answer))
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/open-apis/`,
    requests,
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    },
  }
}

const servers: CaptureServer[] = []
const contexts: Context[] = []

afterEach(async () => {
  for (const server of servers.splice(0)) await server.close()
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
})

/**
 * The `LarkApi` of one capture server, wired through the real `ctx.http` service exactly as `bot.ts` does
 * (`LarkHttp` adapter building an `Http.RequestConfig` and calling the service). The token is fixed, so no token
 * route is ever contacted.
 */
async function mountApi(): Promise<{ api: LarkApi; server: CaptureServer }> {
  const server = await startCapture()
  servers.push(server)
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(Http)
  const http: LarkHttp = (url, init) => {
    const request: Http.RequestConfig = {}
    if (init.method !== undefined) request.method = init.method
    if (init.data !== undefined) request.data = init.data
    if (init.headers !== undefined) request.headers = init.headers
    if (init.params !== undefined) request.params = init.params
    if (init.signal !== undefined) request.signal = init.signal
    return ctx.http(url, request)
  }
  return { api: new LarkApi({ http, baseUrl: server.baseUrl, token: async () => 't-token' }), server }
}

/** The `Content-Disposition` line of every multipart part, as the raw bytes carry it (UTF-8 decoded). */
function dispositionLines(request: CapturedRequest): string[] {
  return request.body.toString('utf8').split('\r\n').filter(line => /^Content-Disposition:/.test(line))
}

/** Whether the raw body carries the boundary, per the `Content-Type` header. */
function boundaryOf(request: CapturedRequest): string {
  const type = request.headers['content-type']
  expect(String(type)).toMatch(/^multipart\/form-data; boundary=/)
  return String(type).replace(/^multipart\/form-data; boundary=/, '')
}

/** Parse the multipart body back with a standard reader, and hand the `file`/`image` part alongside its field parts. */
async function formOf(request: CapturedRequest): Promise<FormData> {
  const response = new Response(new Uint8Array(request.body), {
    headers: { 'content-type': String(request.headers['content-type']) },
  })
  return await response.formData()
}

/** Render one tree through the real card mode (the offline pipeline, keys resolved by the fake upload). */
async function cardPayloads(content: Fragment): Promise<CardPayload[]> {
  const mode = createCardMode()
  const { bot, ctx } = await mountFakeAdapter({ modes: { card: mode } })
  const target = { chat: { id: 'lark:test', type: 'group' as const } }
  const rendered = await renderContent(bot, content, { target, mode })
  await ctx.fiber.dispose()
  return rendered.payloads as CardPayload[]
}

describe('captured wire shape of the upload routes', () => {
  it('sends POST /im/v1/files as a complete multipart body: Content-Length, intact parts, original file name', async () => {
    const { api, server } = await mountApi()
    // A real PDF head plus a real file name of the failing reports: non-ASCII, underscores, dots, dashes.
    const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x00, 0x01, 0x02, 0x03])
    const name = '小包的移动城堡_三平台数据日报_2026-12-01.pdf'
    const key = await api.uploadFile(bytes, name, 'pdf')
    expect(key).toBe('file_v2_captured')

    expect(server.requests).toHaveLength(1)
    const request = server.requests[0]!
    expect(request.method).toBe('POST')
    expect(request.url).toBe('/open-apis/im/v1/files')
    // A byte body must carry its length: a chunked multipart (`Transfer-Encoding`) is what a gateway may refuse
    // before the platform even answers.
    expect(request.headers['transfer-encoding']).toBeUndefined()
    expect(request.headers['content-length']).toBe(String(request.body.length))
    expect(request.headers.authorization).toBe('Bearer t-token')
    const boundary = boundaryOf(request)

    const form = await formOf(request)
    expect(form.get('file_type')).toBe('pdf')
    expect(form.get('file_name')).toBe(name)
    const file = form.get('file') as File
    expect(file.name).toBe(name)
    // The `file` part carries the media type derived from `file_type`, not the undici octet-stream default.
    expect(file.type).toBe('application/pdf')
    expect(file.size).toBe(bytes.length)
    expect(Buffer.from(await file.arrayBuffer()).equals(Buffer.from(bytes))).toBe(true)
    // The raw part headers, for the report: the original name travels verbatim in `Content-Disposition` (UTF-8 on
    // the wire, not percent-encoded).
    const dispositions = dispositionLines(request).filter(line => line.includes('name="file"'))
    expect(dispositions).toEqual([
      `Content-Disposition: form-data; name="file"; filename="${name}"`,
    ])
    expect(request.body.toString('utf8')).toContain('Content-Type: application/pdf\r\n')
    expect(boundary.length).toBeGreaterThan(0)
  })

  it('sends POST /im/v1/images as a complete multipart body: Content-Length, typed part, exact bytes', async () => {
    const { api, server } = await mountApi()
    // A PNG signature the platform can check the magic of.
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xfa, 0xce])
    const key = await api.uploadImage(bytes, 'test-image.png', 'image/png')
    expect(key).toBe('img_v2_captured')

    const request = server.requests[0]!
    expect(request.method).toBe('POST')
    expect(request.url).toBe('/open-apis/im/v1/images')
    expect(request.headers['transfer-encoding']).toBeUndefined()
    expect(request.headers['content-length']).toBe(String(request.body.length))
    boundaryOf(request)

    const form = await formOf(request)
    expect(form.get('image_type')).toBe('message')
    const image = form.get('image') as File
    expect(image.name).toBe('test-image.png')
    expect(image.type).toBe('image/png')
    expect(image.size).toBe(bytes.length)
    expect(Buffer.from(await image.arrayBuffer()).equals(Buffer.from(bytes))).toBe(true)
    expect(dispositionLines(request)).toContain('Content-Disposition: form-data; name="image"; filename="test-image.png"')
    expect(request.body.toString('utf8')).toContain('Content-Type: image/png\r\n')
  })

  it('keeps a media duration field on the file route when the caller supplies one', async () => {
    const { api, server } = await mountApi()
    const bytes = new Uint8Array([0x4f, 0x67, 0x67, 0x53]) // an opus head
    await api.uploadFile(bytes, 'voice.opus', 'opus', undefined, 3200)
    const request = server.requests[0]!
    const form = await formOf(request)
    expect(form.get('file_type')).toBe('opus')
    expect(form.get('duration')).toBe('3200')
    expect((form.get('file') as File).type).toBe('audio/ogg')
    expect(request.body.toString('utf8')).toContain('Content-Type: audio/ogg\r\n')
  })
})

describe('captured wire shape of the message route', () => {
  it('publishes a file message whose content is a JSON string carrying file_key', async () => {
    const payloads = await cardPayloads(
      h('message', h('file', { src: 'https://example.com/media/report.pdf', name: 'report.pdf', size: 20480 })),
    )
    // The media draft is its own platform message of `msg_type: file`; no separate interactive card rides along.
    expect(payloads).toHaveLength(1)
    const payload = payloads[0]!
    if (payload.msg_type !== 'file') throw new Error(`expected a file payload, got ${payload.msg_type}`)
    expect(typeof payload.content.file_key).toBe('string')

    const { api, server } = await mountApi()
    await api.createMessage('chat_id', { ...cardRequestBody(payload), receive_id: 'oc_chat' })
    const request = server.requests[0]!
    expect(request.url).toBe('/open-apis/im/v1/messages?receive_id_type=chat_id')
    const body = JSON.parse(request.body.toString('utf8')) as { msg_type: string; content: string }
    expect(body.msg_type).toBe('file')
    expect(JSON.parse(body.content)).toEqual({ file_key: payload.content.file_key })
  })

  it('publishes a picture inside the card JSON by img_key, never as a standalone image message', async () => {
    const payloads = await cardPayloads(
      h('message', h('img', { src: 'https://example.com/media/block.png', alt: 'a block image' })),
    )
    // The adapter has no `msg_type: 'image'` path: a picture is a card element keyed by `img_key`.
    expect(payloads).toHaveLength(1)
    const payload = payloads[0]!
    if (payload.msg_type !== 'interactive') throw new Error(`expected an interactive payload, got ${payload.msg_type}`)
    const elements = payload.content.body.elements as Record<string, unknown>[]
    expect(elements.some(element => element.tag === 'img' && typeof element.img_key === 'string')).toBe(true)

    const { api, server } = await mountApi()
    await api.createMessage('chat_id', { ...cardRequestBody(payload), receive_id: 'oc_chat' })
    const body = JSON.parse(server.requests[0]!.body.toString('utf8')) as { msg_type: string; content: string }
    expect(body.msg_type).toBe('interactive')
    const card = JSON.parse(body.content) as { body: { elements: Record<string, unknown>[] } }
    expect(card.body.elements.some(element => element.tag === 'img' && typeof element.img_key === 'string')).toBe(true)
  })

  it('publishes audio and video messages with file_key as well', async () => {
    for (const [element, msgType] of [
      [h('audio', { src: 'https://example.com/media/voice.opus', name: 'voice.opus', duration: 3000 }), 'audio'],
      [h('video', { src: 'https://example.com/media/clip.mp4', name: 'clip.mp4', duration: 12000 }), 'media'],
    ] as const) {
      const payloads = await cardPayloads(h('message', element))
      expect(payloads).toHaveLength(1)
      const payload = payloads[0]!
      if (payload.msg_type !== msgType) throw new Error(`expected a ${msgType} payload, got ${payload.msg_type}`)
      expect(typeof payload.content.file_key).toBe('string')

      const { api, server } = await mountApi()
      await api.createMessage('chat_id', { ...cardRequestBody(payload), receive_id: 'oc_chat' })
      const body = JSON.parse(server.requests[0]!.body.toString('utf8')) as { msg_type: string; content: string }
      expect(body.msg_type).toBe(msgType)
      expect(JSON.parse(body.content)).toEqual({ file_key: payload.content.file_key })
    }
  })
})
