/**
 * 状态机用例（node --test，工单 M3）：设计规格 7.5.1 的每条迁移一例——
 * start → starting → qr_ready、轮询推进、scaned / scaned_but_redirect（换接
 * 入点）、need_verifycode → awaiting_input → 提交配对码回 polling、confirmed
 * → saving → succeeded、expired（服务端与本地到期）、verify_code_blocked、
 * binded_redirect；settled 守卫（终态后到达的在途响应不推进、不再武装定时
 * 器）、取消、取代前一次、轮询传输失败的退避与上限、超时按空答复、申请业务
 * 拒绝与形态违约的两类收敛、凭据不完整不落盘。协议请求用假 http 应答，定时
 * 器用假时钟驱动——无真实等待。
 * 运行：`pnpm --filter @yootun/dsh-im-weixin-setup test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  CredentialsIncompleteError, WeixinSetupMachine, WeixinSetupStateError,
  type CredentialsCallback, type LocalTokensFace, type MachineClock, type WeixinSetupMachineDeps,
} from '../src/state-machine.ts'
import type { SetupHttp } from '../src/protocol.ts'

/** 二维码申请的默认应答（合法 https 微信域扫码地址）。 */
const QR_URL = 'https://login.weixin.qq.com/qr?token=abc'

/** One fake timer the clock holds (structurally a `{ unref?(): void }` handle). */
interface FakeTimer {
  /** Fires when the clock passes `at`. */
  callback: () => void
  /** Epoch ms the timer fires at. */
  at: number
  /** Set by `clearTimeout`; a cleared timer never fires. */
  cleared: boolean
  /** The `MachineClock` timer handle face (unused; present for the structural type). */
  unref?(): void
}

/** 假时钟：手动推进并触发到期定时器（unref 形态与真实时钟同构）。 */
class FakeClock implements MachineClock {
  #now = 1_000_000
  readonly timers: FakeTimer[] = []

  now(): number {
    return this.#now
  }

  setTimeout(handler: () => void, ms: number): { unref?(): void } {
    const timer: FakeTimer = { callback: handler, at: this.#now + ms, cleared: false }
    this.timers.push(timer)
    return timer
  }

  clearTimeout(timer: { unref?(): void }): void {
    ;(timer as FakeTimer).cleared = true
  }

  /** Advance the clock and fire every due timer that is still armed. */
  advance(ms: number): void {
    this.#now += ms
    for (const timer of [...this.timers]) {
      if (!timer.cleared && timer.at <= this.#now) {
        timer.cleared = true
        timer.callback()
      }
    }
  }

  /** Whether any timer is still armed. */
  get armed(): boolean {
    return this.timers.some(timer => !timer.cleared)
  }
}

/** One scripted answer the fake http hands out for the next request. */
interface ScriptedAnswer {
  /** Answer with this JSON body (200). */
  body?: object
  /** Or answer with this HTTP status and JSON body. */
  status?: number
  /** Or reject the transport with this error. */
  throws?: Error
}

/** The handle of one hanging request: settle it from the test. */
interface HangingRequest {
  /** Resolve the transport with this JSON body (and optional HTTP status). */
  resolve(body: object, status?: number): void
  /** Reject the transport with this error. */
  reject(error: unknown): void
}

/** 假 http：按请求队列应答（含挂起请求——在途窗口由测试显式收放），记录每次请求的 URL、方法与体。 */
class FakeHttp {
  readonly requests: { url: string; method: string; data?: string }[] = []
  #queue: (ScriptedAnswer | { hanging: Promise<Response> })[] = []

  push(answer: ScriptedAnswer): void {
    this.#queue.push(answer)
  }

  /**
   * Queue one hanging request: the transport never settles until the test
   * settles the returned handle (or the attempt's abort signal rejects it).
   * @returns the settle handle.
   */
  pushHanging(): HangingRequest {
    let handle: HangingRequest | undefined
    const promise = new Promise<Response>((resolve, reject) => {
      handle = {
        resolve: (body, status) => resolve(new Response(JSON.stringify(body), { status: status ?? 200 })),
        reject,
      }
    })
    this.#queue.push({ hanging: promise })
    return handle as HangingRequest
  }

  /** The callable `SetupHttp` face the machine takes. */
  get callable(): SetupHttp {
    return async (url, config) => {
      this.requests.push({ url, method: config.method, ...(config.data !== undefined ? { data: config.data } : {}) })
      const answer = this.#queue.shift()
      if (answer === undefined) throw new Error('fake http: no scripted answer queued')
      if ('hanging' in answer) {
        const signal = config.signal
        const hanging = answer.hanging
        if (signal === undefined) return await hanging
        return await new Promise<Response>((resolve, reject) => {
          const onAbort = (): void => reject(signal.reason)
          if (signal.aborted) return onAbort()
          signal.addEventListener('abort', onAbort, { once: true })
          hanging.then(
            (response) => {
              signal.removeEventListener('abort', onAbort)
              resolve(response)
            },
            (error: unknown) => {
              signal.removeEventListener('abort', onAbort)
              reject(error)
            },
          )
        })
      }
      if (answer.throws !== undefined) throw answer.throws
      return new Response(JSON.stringify(answer.body ?? {}), { status: answer.status ?? 200 })
    }
  }

  /** URLs of every request, in order. */
  get urls(): string[] {
    return this.requests.map(request => request.url)
  }
}

/** An empty local-token face (no prior bindings). */
const noTokens: LocalTokensFace = async () => []

/** The fixed credentials a `confirmed` answer carries. */
const CONFIRMED = {
  bot_token: 'tok-1',
  ilink_bot_id: 'bot-1',
  ilink_user_id: 'user-1',
}

/** A no-op persistence callback that records its calls. */
function recordingCallback(): CredentialsCallback & { calls: { botToken: string; botId: string; ownerUserId: string; baseUrl: string; label: string }[] } {
  const calls: { botToken: string; botId: string; ownerUserId: string; baseUrl: string; label: string }[] = []
  const callback = (async (credentials) => {
    calls.push({ ...credentials })
  }) as CredentialsCallback & { calls: typeof calls }
  callback.calls = calls
  return callback
}

/** Deps of one machine under test: fake http, fake clock, scripted timings. */
function machineDeps(overrides: {
  fake: FakeHttp
  clock?: MachineClock
  localTokens?: LocalTokensFace
  onCredentials?: CredentialsCallback
  onError?: (error: unknown, phase: 'qr' | 'poll' | 'callback') => void
  locale?: 'zh' | 'en'
  qrTtlMs?: number
  pollTimeoutMs?: number
  maxPollFailures?: number
  pollRetryDelaysMs?: readonly number[]
}): WeixinSetupMachineDeps {
  return {
    http: overrides.fake.callable,
    qrTtlMs: overrides.qrTtlMs ?? 300_000,
    requestTimeoutMs: 10_000,
    pollTimeoutMs: overrides.pollTimeoutMs ?? 35_000,
    maxPollFailures: overrides.maxPollFailures ?? 3,
    pollRetryDelaysMs: overrides.pollRetryDelaysMs ?? [1_000, 2_000, 4_000],
    localTokens: overrides.localTokens ?? noTokens,
    onCredentials: overrides.onCredentials ?? recordingCallback(),
    locale: overrides.locale ?? 'zh',
    ...(overrides.onError !== undefined ? { onError: overrides.onError } : {}),
    ...(overrides.clock !== undefined ? { clock: overrides.clock } : {}),
  }
}

/** Queue a QR-request success followed by one status answer. */
function scriptQrThenStatus(http: FakeHttp, status: object): void {
  http.push({ body: { qrcode: 'qr-1', qrcode_img_content: QR_URL } })
  http.push({ body: status })
}

test('start answers starting, then the QR answer moves the attempt to qr_ready with the scan address', async () => {
  const http = new FakeHttp()
  const clock = new FakeClock()
  const machine = new WeixinSetupMachine(machineDeps({ fake: http, clock }))
  http.push({ body: { qrcode: 'qr-1', qrcode_img_content: QR_URL } })
  const starting = machine.start({ label: '测试客户 A' })
  assert.equal(starting.state, 'starting')
  assert.equal(starting.platform, 'weixin')
  assert.equal(starting.mode, 'create')
  assert.equal(starting.label, '测试客户 A')
  await new Promise(resolve => setTimeout(resolve, 0))
  const ready = machine.status()
  assert.equal(ready?.state, 'qr_ready')
  assert.equal(ready?.qrUrl, QR_URL)
  assert.equal(ready?.expiresAt, clock.now() + 300_000)
  assert.equal(ready?.remainingSeconds, 300)
  // 申请二维码固定发往默认接入点，体携带 local_token_list（空清单）。
  assert.equal(http.requests[0]?.url, 'https://ilinkai.weixin.qq.com/ilink/bot/get_bot_qrcode?bot_type=3')
  assert.deepEqual(JSON.parse(http.requests[0]?.data ?? '{}'), { local_token_list: [] })
  machine.dispose()
})

test('a `scaned` poll answer sets detail scanned and keeps polling', async () => {
  const http = new FakeHttp()
  const clock = new FakeClock()
  const machine = new WeixinSetupMachine(machineDeps({ fake: http, clock }))
  scriptQrThenStatus(http, { status: 'scaned' })
  machine.start({ label: 'L' })
  await new Promise(resolve => setTimeout(resolve, 0))
  clock.advance(0)
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(machine.status()?.state, 'polling')
  assert.equal(machine.status()?.detail, 'scanned')
  machine.dispose()
})

test('a `wait` poll answer keeps polling without the scanned detail', async () => {
  const http = new FakeHttp()
  const clock = new FakeClock()
  const machine = new WeixinSetupMachine(machineDeps({ fake: http, clock }))
  scriptQrThenStatus(http, { status: 'wait' })
  machine.start({ label: 'L' })
  await new Promise(resolve => setTimeout(resolve, 0))
  clock.advance(0)
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(machine.status()?.state, 'polling')
  assert.equal(machine.status()?.detail, undefined)
  machine.dispose()
})

test('a `scaned_but_redirect` answer switches the poll endpoint to the validated redirect host', async () => {
  const http = new FakeHttp()
  const clock = new FakeClock()
  const machine = new WeixinSetupMachine(machineDeps({ fake: http, clock }))
  http.push({ body: { qrcode: 'qr-1', qrcode_img_content: QR_URL } })
  http.push({ body: { status: 'scaned_but_redirect', redirect_host: 'ilinkai.weixin.qq.com' } })
  http.push({ body: { status: 'confirmed', ...CONFIRMED } })
  machine.start({ label: 'L' })
  await new Promise(resolve => setTimeout(resolve, 0))
  clock.advance(0)
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(machine.status()?.detail, 'scanned')
  // 后续轮询改打新接入点（无 scheme 补 https://，尾斜杠补齐）。
  clock.advance(0)
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(http.urls[2], 'https://ilinkai.weixin.qq.com/ilink/bot/get_qrcode_status?qrcode=qr-1')
  machine.dispose()
})

test('a `scaned_but_redirect` answer with an untrusted redirect host settles invalid_response', async () => {
  const http = new FakeHttp()
  const clock = new FakeClock()
  const errors: unknown[] = []
  const machine = new WeixinSetupMachine(machineDeps({
    fake: http,
    clock,
    onError: (error: unknown) => { errors.push(error) },
  }))
  scriptQrThenStatus(http, { status: 'scaned_but_redirect', redirect_host: 'https://evil.example.com/' })
  machine.start({ label: 'L' })
  await new Promise(resolve => setTimeout(resolve, 0))
  clock.advance(0)
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(machine.status()?.state, 'error')
  assert.equal(machine.status()?.error?.code, 'invalid_response')
  assert.equal(errors.length, 1)
  machine.dispose()
})

test('a `need_verifycode` answer moves to awaiting_input; submitting the code rides the next poll and returns to polling', async () => {
  const http = new FakeHttp()
  const clock = new FakeClock()
  const machine = new WeixinSetupMachine(machineDeps({ fake: http, clock }))
  http.push({ body: { qrcode: 'qr-1', qrcode_img_content: QR_URL } })
  http.push({ body: { status: 'need_verifycode' } })
  http.push({ body: { status: 'confirmed', ...CONFIRMED } })
  machine.start({ label: 'L' })
  await new Promise(resolve => setTimeout(resolve, 0))
  clock.advance(0)
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(machine.status()?.state, 'awaiting_input')
  const after = machine.submitVerifyCode('  4821  ')
  assert.equal(after.state, 'polling')
  // 提交后立即投一轮带 verify_code 的轮询（trim 过的码）。
  clock.advance(0)
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(http.urls[2], 'https://ilinkai.weixin.qq.com/ilink/bot/get_qrcode_status?qrcode=qr-1&verify_code=4821')
  machine.dispose()
})

test('submitVerifyCode outside awaiting_input throws the state error', async () => {
  const http = new FakeHttp()
  const clock = new FakeClock()
  const machine = new WeixinSetupMachine(machineDeps({ fake: http, clock }))
  scriptQrThenStatus(http, { status: 'wait' })
  machine.start({ label: 'L' })
  await new Promise(resolve => setTimeout(resolve, 0))
  clock.advance(0)
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(machine.status()?.state, 'polling')
  assert.throws(() => machine.submitVerifyCode('1'), WeixinSetupStateError)
  machine.dispose()
})

test('a `confirmed` answer clears the QR first, enters saving and settles succeeded after the callback', async () => {
  const http = new FakeHttp()
  const clock = new FakeClock()
  const callback = recordingCallback()
  const machine = new WeixinSetupMachine(machineDeps({ fake: http, clock, onCredentials: callback }))
  scriptQrThenStatus(http, { status: 'confirmed', ...CONFIRMED, baseurl: 'https://ilinkai.weixin.qq.com' })
  machine.start({ label: '客户甲' })
  await new Promise(resolve => setTimeout(resolve, 0))
  clock.advance(0)
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(machine.status()?.state, 'succeeded')
  assert.equal(machine.status()?.qrUrl, undefined, 'the QR is cleared before saving')
  assert.equal(machine.status()?.expiresAt, undefined)
  assert.equal(machine.status()?.error, undefined)
  assert.equal(callback.calls.length, 1)
  assert.deepEqual(callback.calls[0], { botToken: 'tok-1', botId: 'bot-1', ownerUserId: 'user-1', baseUrl: 'https://ilinkai.weixin.qq.com/', label: '客户甲' })
  machine.dispose()
})

test('a `confirmed` answer without baseurl keeps the attempt endpoint (the redirect-switched one)', async () => {
  const http = new FakeHttp()
  const clock = new FakeClock()
  const callback = recordingCallback()
  const machine = new WeixinSetupMachine(machineDeps({ fake: http, clock, onCredentials: callback }))
  http.push({ body: { qrcode: 'qr-1', qrcode_img_content: QR_URL } })
  http.push({ body: { status: 'scaned_but_redirect', redirect_host: 'ilinkai.weixin.qq.com' } })
  http.push({ body: { status: 'confirmed', ...CONFIRMED } })
  machine.start({ label: 'L' })
  await new Promise(resolve => setTimeout(resolve, 0))
  clock.advance(0)
  await new Promise(resolve => setTimeout(resolve, 0))
  clock.advance(0)
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(machine.status()?.state, 'succeeded')
  assert.equal(callback.calls[0]?.baseUrl, 'https://ilinkai.weixin.qq.com/')
  machine.dispose()
})

test('a `confirmed` answer missing any of the three credentials settles credentials_incomplete without calling the callback', async () => {
  const http = new FakeHttp()
  const clock = new FakeClock()
  const callback = recordingCallback()
  const machine = new WeixinSetupMachine(machineDeps({ fake: http, clock, onCredentials: callback }))
  scriptQrThenStatus(http, { status: 'confirmed', bot_token: 'tok-1', ilink_bot_id: 'bot-1' })
  machine.start({ label: 'L' })
  await new Promise(resolve => setTimeout(resolve, 0))
  clock.advance(0)
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(machine.status()?.state, 'error')
  assert.equal(machine.status()?.error?.code, 'credentials_incomplete')
  assert.equal(callback.calls.length, 0)
  machine.dispose()
})

test('a `confirmed` answer with an untrusted baseurl settles invalid_response without calling the callback', async () => {
  const http = new FakeHttp()
  const clock = new FakeClock()
  const callback = recordingCallback()
  const machine = new WeixinSetupMachine(machineDeps({ fake: http, clock, onCredentials: callback }))
  scriptQrThenStatus(http, { status: 'confirmed', ...CONFIRMED, baseurl: 'http://ilinkai.weixin.qq.com/' })
  machine.start({ label: 'L' })
  await new Promise(resolve => setTimeout(resolve, 0))
  clock.advance(0)
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(machine.status()?.state, 'error')
  assert.equal(machine.status()?.error?.code, 'invalid_response')
  assert.equal(callback.calls.length, 0)
  machine.dispose()
})

test('a callback failure settles credentials_callback_failed', async () => {
  const http = new FakeHttp()
  const clock = new FakeClock()
  const machine = new WeixinSetupMachine(machineDeps({
    fake: http,
    clock,
    onCredentials: async () => { throw new Error('registry write failed') },
  }))
  scriptQrThenStatus(http, { status: 'confirmed', ...CONFIRMED })
  machine.start({ label: 'L' })
  await new Promise(resolve => setTimeout(resolve, 0))
  clock.advance(0)
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(machine.status()?.state, 'error')
  assert.equal(machine.status()?.error?.code, 'credentials_callback_failed')
  machine.dispose()
})

test('a callback shape failure (CredentialsIncompleteError) settles credentials_incomplete', async () => {
  const http = new FakeHttp()
  const clock = new FakeClock()
  const machine = new WeixinSetupMachine(machineDeps({
    fake: http,
    clock,
    onCredentials: async () => { throw new CredentialsIncompleteError() },
  }))
  scriptQrThenStatus(http, { status: 'confirmed', ...CONFIRMED })
  machine.start({ label: 'L' })
  await new Promise(resolve => setTimeout(resolve, 0))
  clock.advance(0)
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(machine.status()?.state, 'error')
  assert.equal(machine.status()?.error?.code, 'credentials_incomplete')
  machine.dispose()
})

test('server answers drive the terminal states: expired, verify_code_blocked and binded_redirect', async () => {
  for (const [status, state, code] of [
    [{ status: 'expired' }, 'expired', undefined],
    [{ status: 'verify_code_blocked' }, 'error', 'verify_code_blocked'],
    [{ status: 'binded_redirect' }, 'error', 'already_bound'],
  ] as const) {
    const http = new FakeHttp()
    const clock = new FakeClock()
    const machine = new WeixinSetupMachine(machineDeps({ fake: http, clock }))
    scriptQrThenStatus(http, status)
    machine.start({ label: 'L' })
    await new Promise(resolve => setTimeout(resolve, 0))
    clock.advance(0)
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.equal(machine.status()?.state, state)
    assert.equal(machine.status()?.error?.code, code)
    machine.dispose()
  }
})

test('an unrecognized poll status settles invalid_response', async () => {
  const http = new FakeHttp()
  const clock = new FakeClock()
  const machine = new WeixinSetupMachine(machineDeps({ fake: http, clock }))
  scriptQrThenStatus(http, { status: 'something_else' })
  machine.start({ label: 'L' })
  await new Promise(resolve => setTimeout(resolve, 0))
  clock.advance(0)
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(machine.status()?.state, 'error')
  assert.equal(machine.status()?.error?.code, 'invalid_response')
  machine.dispose()
})

test('the local expiry timer settles expired before the poll returns', async () => {
  const http = new FakeHttp()
  const clock = new FakeClock()
  const machine = new WeixinSetupMachine(machineDeps({ fake: http, clock, qrTtlMs: 5_000 }))
  http.push({ body: { qrcode: 'qr-1', qrcode_img_content: QR_URL } })
  const hanging = http.pushHanging()
  machine.start({ label: 'L' })
  await new Promise(resolve => setTimeout(resolve, 0))
  clock.advance(0)
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(machine.status()?.state, 'polling')
  // 到期定时器先到：终态 expired，在途轮询被中止（迟到应答不再推进）。
  clock.advance(5_000)
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(machine.status()?.state, 'expired')
  assert.equal(machine.status()?.error, undefined)
  assert.equal(machine.status()?.qrUrl, undefined)
  hanging.resolve({ status: 'confirmed', bot_token: 't', ilink_bot_id: 'b', ilink_user_id: 'u' })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(machine.status()?.state, 'expired', 'the late confirmed answer cannot advance the expired attempt')
  machine.dispose()
})

test('cancel settles cancelled and aborts the in-flight poll', async () => {
  const http = new FakeHttp()
  const clock = new FakeClock()
  const machine = new WeixinSetupMachine(machineDeps({ fake: http, clock }))
  // 轮询请求挂起（在途窗口），cancel 中止它。
  http.push({ body: { qrcode: 'qr-1', qrcode_img_content: QR_URL } })
  const hanging = http.pushHanging()
  machine.start({ label: 'L' })
  await new Promise(resolve => setTimeout(resolve, 0))
  clock.advance(0)
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(machine.status()?.state, 'polling')
  const cancelled = machine.cancel()
  assert.equal(cancelled?.state, 'cancelled')
  assert.equal(cancelled?.error, undefined)
  // 被中止的在途请求迟到收敛：不推进状态、不武装定时器。
  hanging.resolve({ status: 'confirmed', bot_token: 't', ilink_bot_id: 'b', ilink_user_id: 'u' })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(machine.status()?.state, 'cancelled')
  assert.equal(clock.armed, false)
  machine.dispose()
})

test('cancel without an active attempt is a no-op; status before the first start is undefined', () => {
  const http = new FakeHttp()
  const clock = new FakeClock()
  const machine = new WeixinSetupMachine(machineDeps({ fake: http, clock }))
  assert.equal(machine.status(), undefined)
  assert.equal(machine.cancel(), undefined)
  machine.dispose()
})

test('a second start supersedes the first: its late answers cannot advance any state', async () => {
  const http = new FakeHttp()
  const clock = new FakeClock()
  const machine = new WeixinSetupMachine(machineDeps({ fake: http, clock }))
  // 第一次 attempt：QR 已应答，首轮轮询挂起（在途窗口）。
  http.push({ body: { qrcode: 'qr-1', qrcode_img_content: QR_URL } })
  const hanging = http.pushHanging()
  machine.start({ label: '第一次' })
  await new Promise(resolve => setTimeout(resolve, 0))
  clock.advance(0)
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(machine.status()?.state, 'polling')
  // 第二次 attempt 取代前一次：前一次的定时器清掉、在途轮询被中止。
  http.push({ body: { qrcode: 'qr-2', qrcode_img_content: QR_URL } })
  const second = machine.start({ label: '第二次' })
  assert.equal(second.state, 'starting')
  assert.equal(second.label, '第二次')
  // 第一次 attempt 的迟到应答（confirmed）落在取代之后：不推进任何状态。
  hanging.resolve({ status: 'confirmed', bot_token: 't', ilink_bot_id: 'b', ilink_user_id: 'u' })
  await new Promise(resolve => setTimeout(resolve, 0))
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(machine.status()?.state, 'qr_ready')
  assert.equal(machine.status()?.label, '第二次')
  machine.dispose()
})

test('the settled guard: an answer arriving after the terminal state advances nothing and arms no timer', async () => {
  const http = new FakeHttp()
  const clock = new FakeClock()
  const machine = new WeixinSetupMachine(machineDeps({ fake: http, clock }))
  scriptQrThenStatus(http, { status: 'expired' })
  machine.start({ label: 'L' })
  await new Promise(resolve => setTimeout(resolve, 0))
  clock.advance(0)
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(machine.status()?.state, 'expired')
  // 终态后再触发一次轮询定时器（若残留）也不推进。
  clock.advance(60_000)
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(machine.status()?.state, 'expired')
  assert.equal(clock.armed, false, 'no timer survives the terminal state')
  machine.dispose()
})

test('poll transport failures back off per pollRetryDelaysMs and converge to poll_failed at the cap', async () => {
  const http = new FakeHttp()
  const clock = new FakeClock()
  const machine = new WeixinSetupMachine(machineDeps({ fake: http, clock, maxPollFailures: 3, pollRetryDelaysMs: [1_000, 2_000, 4_000] }))
  http.push({ body: { qrcode: 'qr-1', qrcode_img_content: QR_URL } })
  http.push({ throws: new Error('ECONNREFUSED') })
  http.push({ throws: new Error('ECONNREFUSED') })
  http.push({ throws: new Error('ECONNREFUSED') })
  machine.start({ label: 'L' })
  await new Promise(resolve => setTimeout(resolve, 0))
  clock.advance(0)
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(machine.status()?.state, 'polling', 'failure one backs off')
  clock.advance(1_000)
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(machine.status()?.state, 'polling', 'failure two backs off on the second delay')
  clock.advance(2_000)
  await new Promise(resolve => setTimeout(resolve, 0))
  // 第三次失败达上限：error(poll_failed)。
  assert.equal(machine.status()?.state, 'error')
  assert.equal(machine.status()?.error?.code, 'poll_failed')
  machine.dispose()
})

test('an HTTP 4xx poll answer fails immediately without retrying', async () => {
  const http = new FakeHttp()
  const clock = new FakeClock()
  const machine = new WeixinSetupMachine(machineDeps({ fake: http, clock }))
  http.push({ body: { qrcode: 'qr-1', qrcode_img_content: QR_URL } })
  http.push({ status: 400, body: { message: 'bad request' } })
  machine.start({ label: 'L' })
  await new Promise(resolve => setTimeout(resolve, 0))
  clock.advance(0)
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(machine.status()?.state, 'error')
  assert.equal(machine.status()?.error?.code, 'poll_failed')
  assert.equal(http.requests.length, 2, 'no retry follows a 4xx')
  machine.dispose()
})

test('an HTTP 503 poll answer retries within the budget and recovers on success', async () => {
  const http = new FakeHttp()
  const clock = new FakeClock()
  const machine = new WeixinSetupMachine(machineDeps({ fake: http, clock, maxPollFailures: 3 }))
  http.push({ body: { qrcode: 'qr-1', qrcode_img_content: QR_URL } })
  http.push({ status: 503, body: {} })
  http.push({ body: { status: 'scaned' } })
  machine.start({ label: 'L' })
  await new Promise(resolve => setTimeout(resolve, 0))
  clock.advance(0)
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(machine.status()?.state, 'polling', 'the 503 backs off')
  clock.advance(1_000)
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(machine.status()?.state, 'polling')
  assert.equal(machine.status()?.detail, 'scanned')
  machine.dispose()
})

test('a poll timeout reads as one empty answer and keeps polling', async () => {
  const http = new FakeHttp()
  const clock = new FakeClock()
  // 真实超时路径：挂起应答 + 40 ms 的自管轮询超时（deadline 不交给宿主）。
  const machine = new WeixinSetupMachine(machineDeps({ fake: http, clock, pollTimeoutMs: 40 }))
  http.push({ body: { qrcode: 'qr-1', qrcode_img_content: QR_URL } })
  http.pushHanging()
  http.push({ body: { status: 'scaned' } })
  machine.start({ label: 'L' })
  await new Promise(resolve => setTimeout(resolve, 0))
  clock.advance(0)
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(machine.status()?.state, 'polling', 'still polling while the long poll hangs')
  // 40 ms 自管超时到点：一次空答复，不记失败，继续轮询。
  await new Promise(resolve => setTimeout(resolve, 120))
  assert.equal(machine.status()?.state, 'polling', 'the timeout kept polling')
  assert.equal(machine.status()?.error, undefined)
  clock.advance(0)
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(machine.status()?.detail, 'scanned')
  machine.dispose()
})

test('a rejected QR request (business code) settles qr_request_rejected', async () => {
  const http = new FakeHttp()
  const clock = new FakeClock()
  const machine = new WeixinSetupMachine(machineDeps({ fake: http, clock }))
  http.push({ body: { errcode: -1, errmsg: 'rate limited' } })
  machine.start({ label: 'L' })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(machine.status()?.state, 'error')
  assert.equal(machine.status()?.error?.code, 'qr_request_rejected')
  machine.dispose()
})

test('a malformed QR answer (untrusted scan address) settles invalid_response', async () => {
  const http = new FakeHttp()
  const clock = new FakeClock()
  const machine = new WeixinSetupMachine(machineDeps({ fake: http, clock }))
  http.push({ body: { qrcode: 'qr-1', qrcode_img_content: 'http://login.weixin.qq.com/qr' } })
  machine.start({ label: 'L' })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(machine.status()?.state, 'error')
  assert.equal(machine.status()?.error?.code, 'invalid_response')
  machine.dispose()
})

test('a transport failure of the QR request settles qr_request_rejected', async () => {
  const http = new FakeHttp()
  const clock = new FakeClock()
  const machine = new WeixinSetupMachine(machineDeps({ fake: http, clock }))
  http.push({ throws: new Error('ECONNREFUSED') })
  machine.start({ label: 'L' })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(machine.status()?.state, 'error')
  assert.equal(machine.status()?.error?.code, 'qr_request_rejected')
  machine.dispose()
})

test('the local-token face failure reads as an empty list and the request still goes out', async () => {
  const http = new FakeHttp()
  const clock = new FakeClock()
  const localTokens: LocalTokensFace = async () => { throw new Error('registry unreadable') }
  const machine = new WeixinSetupMachine(machineDeps({ fake: http, clock, localTokens }))
  http.push({ body: { qrcode: 'qr-1', qrcode_img_content: QR_URL } })
  machine.start({ label: 'L' })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(machine.status()?.state, 'qr_ready')
  machine.dispose()
})

test('error messages carry fixed copy only: no response body, no credential, no endpoint value', async () => {
  const http = new FakeHttp()
  const clock = new FakeClock()
  const machine = new WeixinSetupMachine(machineDeps({ fake: http, clock }))
  http.push({ body: { errcode: -99, errmsg: 'SECRET-tok-1 internal-detail' } })
  machine.start({ label: 'L' })
  await new Promise(resolve => setTimeout(resolve, 0))
  const error = machine.status()?.error
  assert.ok(error !== undefined)
  assert.ok(!error.message.includes('SECRET'))
  assert.ok(!error.message.includes('-99'))
  assert.ok(!error.message.includes('internal-detail'))
  machine.dispose()
})

test('dispose aborts the in-flight poll, clears the timers and rejects further starts', async () => {
  const http = new FakeHttp()
  const clock = new FakeClock()
  const machine = new WeixinSetupMachine(machineDeps({ fake: http, clock }))
  http.push({ body: { qrcode: 'qr-1', qrcode_img_content: QR_URL } })
  machine.start({ label: 'L' })
  await new Promise(resolve => setTimeout(resolve, 0))
  machine.dispose()
  clock.advance(60_000)
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(clock.armed, false)
  assert.throws(() => machine.start({ label: 'L2' }), /disposed/u)
})

test('an awaiting_input attempt still expires when the local deadline fires first', async () => {
  const http = new FakeHttp()
  const clock = new FakeClock()
  const machine = new WeixinSetupMachine(machineDeps({ fake: http, clock, qrTtlMs: 4_000 }))
  http.push({ body: { qrcode: 'qr-1', qrcode_img_content: QR_URL } })
  http.push({ body: { status: 'need_verifycode' } })
  machine.start({ label: 'L' })
  await new Promise(resolve => setTimeout(resolve, 0))
  clock.advance(0)
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(machine.status()?.state, 'awaiting_input')
  // awaiting_input 不解除到期定时器：本地兜底先到仍落 expired。
  clock.advance(4_000)
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(machine.status()?.state, 'expired')
  machine.dispose()
})

test('a throwing onError observer cannot strand the attempt', async () => {
  const http = new FakeHttp()
  const clock = new FakeClock()
  const machine = new WeixinSetupMachine(machineDeps({
    fake: http,
    clock,
    onError: () => { throw new Error('observer exploded') },
  }))
  http.push({ body: { errcode: -1 } })
  machine.start({ label: 'L' })
  await new Promise(resolve => setTimeout(resolve, 0))
  // 观察者抛错被收容：尝试照常收敛到固定终态，无未处理拒绝。
  assert.equal(machine.status()?.state, 'error')
  assert.equal(machine.status()?.error?.code, 'qr_request_rejected')
  machine.dispose()
})

test('the fixed error copy follows the configured locale on the real settle path', async () => {
  for (const [locale, fragment] of [['zh', '微信拒绝了二维码申请'], ['en', 'WeChat rejected the QR-code request']] as const) {
    const http = new FakeHttp()
    const clock = new FakeClock()
    const machine = new WeixinSetupMachine(machineDeps({ fake: http, clock, locale }))
    http.push({ body: { errcode: -1 } })
    machine.start({ label: 'L' })
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.equal(machine.status()?.error?.code, 'qr_request_rejected')
    assert.match(machine.status()?.error?.message ?? '', new RegExp(fragment, 'u'), `locale ${locale}`)
    machine.dispose()
  }
})

test('a QR answer whose body never ends settles qr_request_rejected instead of hanging on starting', async () => {
  // 假 http 返回头立即到达、体永不结束的应答：申请二维码阶段的读体超时由
  // requestTimeoutMs 收敛（本用例 40 ms），尝试落到 error 而不是停在 starting。
  // 泄漏的可观察面：收敛即证明 gate 打断了读体且尝试照常落终态——挂起的
  // text() 被吞与引用不可达（无 unhandled rejection，node:test 会报）由本用例
  // 不挂死、不报错共同证明；真实 fetch 产物的体流另随中止信号由宿主回收。
  const hangingHttp: SetupHttp = async () => new Response(new ReadableStream<Uint8Array>({
    start() {
      // 永不 enqueue、永不 close：读体挂起。
    },
  }), { status: 200, headers: { 'content-type': 'application/json' } })
  const clock = new FakeClock()
  const machine = new WeixinSetupMachine({
    ...machineDeps({ fake: new FakeHttp(), clock }),
    http: hangingHttp,
    requestTimeoutMs: 40,
  })
  machine.start({ label: 'L' })
  await new Promise(resolve => setTimeout(resolve, 200))
  assert.equal(machine.status()?.state, 'error')
  assert.equal(machine.status()?.error?.code, 'qr_request_rejected')
  machine.dispose()
})
