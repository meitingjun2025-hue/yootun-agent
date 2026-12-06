/**
 * 协议层用例（验收修复轮 2，必修项 A 的回归）：超时与中止保护覆盖「请求 +
 * 读体」全过程——响应头立即到达而体永不结束的应答在 `timeoutMs` 后按
 * `SetupProtocolError('timeout')` 拒绝；读体阶段调用方中止以调用方原因拒绝，
 * 不泄漏挂起的读体。用例经 `requestQrCode` / `pollQrStatus` 的真实调用路径。
 * 运行：`pnpm --filter @yootun/dsh-im-weixin-setup test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { pollQrStatus, requestQrCode, SetupProtocolError, type SetupHttp } from '../src/protocol.ts'

/**
 * A `Response` whose head arrives immediately and whose body never ends (the
 * read hangs until the caller's deadline cuts it off).
 * @returns the hanging response.
 */
function hangingBodyResponse(): Response {
  return new Response(new ReadableStream<Uint8Array>({
    start() {
      // 永不 enqueue、永不 close：读体挂起。
    },
  }), { status: 200, headers: { 'content-type': 'application/json' } })
}

/** The QR endpoint URL the protocol targets (asserted off the recorded call). */
const QR_URL_PREFIX = 'https://ilinkai.weixin.qq.com/ilink/bot/get_bot_qrcode?bot_type=3'

/** 假 http：应答由用例给出的异步函数产生（可返回挂起的 Response）。 */
function fakeHttp(answer: () => Promise<Response>): SetupHttp & { calls: { url: string }[] } {
  const calls: { url: string }[] = []
  const callable: SetupHttp & { calls: { url: string }[] } = Object.assign(
    async (url: string) => {
      calls.push({ url })
      return await answer()
    },
    { calls },
  )
  return callable
}

test('a head that arrives while the body never ends rejects with timeout inside the window', async () => {
  const http = fakeHttp(async () => hangingBodyResponse())
  const attempt = requestQrCode(http, { localTokens: [], timeoutMs: 40 })
  await assert.rejects(attempt, (error: unknown) => {
    assert.ok(error instanceof SetupProtocolError)
    assert.equal(error.kind, 'timeout')
    return true
  })
  assert.equal(http.calls[0]?.url, QR_URL_PREFIX)
})

test('a caller abort during the body read rejects with the caller reason and does not leak', async () => {
  const http = fakeHttp(async () => hangingBodyResponse())
  const controller = new AbortController()
  const reason = new Error('the caller cancelled the attempt')
  const attempt = requestQrCode(http, { localTokens: [], timeoutMs: 10_000, signal: controller.signal })
  // 头已到达、读体挂起：等一拍再中止，确保中止落在读体窗口内。
  await new Promise(resolve => setTimeout(resolve, 30))
  controller.abort(reason)
  await assert.rejects(attempt, (error: unknown) => {
    assert.equal(error, reason, 'the caller abort reason passes through the body read')
    return true
  })
})

test('a poll whose body never ends rejects with timeout through pollQrStatus', async () => {
  const http = fakeHttp(async () => hangingBodyResponse())
  const attempt = pollQrStatus(http, {
    baseUrl: 'https://ilinkai.weixin.qq.com/',
    qrcode: 'qr-1',
    timeoutMs: 40,
  })
  await assert.rejects(attempt, (error: unknown) => {
    assert.ok(error instanceof SetupProtocolError)
    assert.equal(error.kind, 'timeout')
    return true
  })
})
