/**
 * 状态机用例（node --test，假时钟）：全流程、pending 保持轮询、slow_down 间隔
 * 增量、品牌切换改打 Lark 域、access_denied / expired_token、本地到期 + abort、
 * 取消、在途响应到达于终态之后不推进状态、onCredentials 失败、start 取代前一
 * 次、repair 的 app_mismatch、begin 失败与链接违约、begin / poll 传输故障经
 * onError 上报（被取代不上报、正常与预期终态不调用）、dispose 清定时器、快照
 * 不含 secret、定时器 unref。
 * 运行：`pnpm --filter @yootun/dsh-im-feishu-setup test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { RegistrationMachine, type RegistrationCredentials } from '../src/state-machine.ts'
import { SetupError } from '../src/errors.ts'
import type { SetupHttp } from '../src/protocol.ts'

/** One scripted protocol answer. */
interface ScriptedAnswer {
  status: number
  body: object
}

/** A transport scripted per action, recording every call; gates hold rounds in flight. */
class ProtocolScript {
  readonly calls: { url: string; form: string }[] = []
  begin: ScriptedAnswer = { status: 200, body: {} }
  polls: ScriptedAnswer[] = []
  /** When set, poll rounds await it before answering (in-flight bookkeeping). */
  pollGate: Promise<void> | undefined
  /** When set, begin rounds await it before answering. */
  beginGate: Promise<void> | undefined
  /** When set, the transport rejects with it instead of answering (a transport failure). */
  throwOnCall: unknown | undefined

  readonly transport: SetupHttp = (async (url, config) => {
    if (this.throwOnCall !== undefined) throw this.throwOnCall
    const form = config.data.toString()
    this.calls.push({ url, form })
    // 门只拦一轮（消耗即清）：后续同名请求直接放行。
    if (form.includes('action=poll')) {
      const gate = this.pollGate
      this.pollGate = undefined
      if (gate !== undefined) await gate
    }
    if (form.includes('action=begin')) {
      const gate = this.beginGate
      this.beginGate = undefined
      if (gate !== undefined) await gate
    }
    const answer = form.includes('action=begin') ? this.begin : (this.polls.shift() ?? { status: 500, body: {} })
    return new Response(JSON.stringify(answer.body), {
      status: answer.status,
      headers: { 'content-type': 'application/json' },
    })
  }) as SetupHttp

  /** The last poll's host (the brand-switch assertions read it). */
  lastPollHost(): string | undefined {
    return this.calls.filter(call => call.form.includes('action=poll')).at(-1)?.url
  }
}

/** A deterministic clock: armed timers fire only when the test advances time. */
class FakeClock {
  now = 1_000_000
  seq = 0
  readonly timers = new Map<number, { at: number; handler: () => void; unrefd: boolean }>()
  readonly handleIds = new WeakMap<object, number>()

  readonly clock = {
    now: (): number => this.now,
    setTimeout: (handler: () => void, ms: number): { unref?(): void } => {
      const id = ++this.seq
      const handle: { unref?(): void } = {
        unref: () => {
          const timer = this.timers.get(id)
          if (timer !== undefined) timer.unrefd = true
        },
      }
      this.timers.set(id, { at: this.now + ms, handler, unrefd: false })
      this.handleIds.set(handle, id)
      return handle
    },
    clearTimeout: (timer: { unref?(): void }): void => {
      const id = this.handleIds.get(timer)
      if (id !== undefined) this.timers.delete(id)
    },
  }

  /** Fire every timer due at or before `now + ms`, in arm order. */
  advance(ms: number): void {
    this.now += ms
    const due = [...this.timers.entries()].filter(([, timer]) => timer.at <= this.now).sort((a, b) => a[0] - b[0])
    for (const [id, timer] of due) {
      if (!this.timers.has(id)) continue
      this.timers.delete(id)
      timer.handler()
    }
  }
}

/** The begin answer every flow test starts from. */
const beginOk = (intervalSeconds = 5): ScriptedAnswer => ({
  status: 200,
  body: {
    verification_uri_complete: 'https://open.feishu.cn/page/launcher?unit=begin',
    device_code: 'dev-1',
    expires_in: 600,
    interval: intervalSeconds,
  },
})

const PENDING: ScriptedAnswer = { status: 400, body: { error: 'authorization_pending' } }
const SLOW_DOWN: ScriptedAnswer = { status: 400, body: { error: 'slow_down' } }
const SUCCESS: ScriptedAnswer = { status: 200, body: { client_id: 'cli_ok', client_secret: 'sec-ok', user_info: { open_id: 'ou_1' } } }

interface MachineHarness {
  machine: RegistrationMachine
  script: ProtocolScript
  clock: FakeClock
  credentials: RegistrationCredentials[]
  /** The machine state observed at each `onCredentials` entry ('saving' expected). */
  statesAtPersist: string[]
  /** Every `onError` observation, in order. */
  errors: { phase: 'begin' | 'poll'; error: unknown }[]
  setFailCredentials(fail: boolean): void
}

/** A machine over the scripted transport and the fake clock. */
function harness(): MachineHarness {
  const script = new ProtocolScript()
  const clock = new FakeClock()
  const credentials: RegistrationCredentials[] = []
  const statesAtPersist: string[] = []
  const errors: { phase: 'begin' | 'poll'; error: unknown }[] = []
  let failCredentials = false
  let machineRef: RegistrationMachine | undefined
  const machine = new RegistrationMachine({
    http: script.transport,
    accountsDomain: 'accounts.feishu.cn',
    larkAccountsDomain: 'accounts.larksuite.com',
    requestTimeoutMs: 15_000,
    source: 'yootun-agent',
    appName: '{user} 的助手',
    addons: { preset: false, scopes: { tenant: ['im:resource'] } },
    domain: 'feishu',
    onCredentials: async (received) => {
      statesAtPersist.push(machineRef?.status()?.state ?? '')
      if (failCredentials) throw new Error('store exploded')
      credentials.push(received)
    },
    onError: (error, phase) => { errors.push({ phase, error }) },
    clock: clock.clock,
  })
  machineRef = machine
  return {
    machine,
    script,
    clock,
    credentials,
    statesAtPersist,
    errors,
    setFailCredentials(fail: boolean) { failCredentials = fail },
  }
}

/** Let the machine's microtask chains settle (begin / poll promises and callbacks). */
async function flushMicrotasks(): Promise<void> {
  for (let round = 0; round < 8; round += 1) await new Promise(resolve => setImmediate(resolve))
}

test('全流程：starting → qr_ready → polling → saving → succeeded，终态清定时器且快照不含 secret', async () => {
  const state = harness()
  state.script.begin = beginOk(5)
  state.script.polls = [PENDING, SUCCESS]
  const started = state.machine.start({ platform: 'lark', mode: 'create' })
  assert.equal(started.state, 'starting')
  assert.equal(started.qrUrl, undefined)
  await flushMicrotasks()

  const qrReady = state.machine.status()
  assert.equal(qrReady?.state, 'qr_ready')
  assert.match(qrReady?.qrUrl ?? '', /^https:\/\/open\.feishu\.cn\//u)
  assert.equal(qrReady?.remainingSeconds, 600)
  assert.equal(qrReady?.pollIntervalSeconds, undefined, 'qr_ready does not advertise a poll interval')

  state.clock.advance(5_000)
  await flushMicrotasks()
  assert.equal(state.machine.status()?.state, 'polling')
  assert.equal(state.machine.status()?.pollIntervalSeconds, 5)
  assert.ok(state.machine.status()?.qrUrl, 'polling keeps the QR visible')

  // 第二轮 poll 带回凭据：saving 态内执行落盘回调（快照先清二维码），回调返回后 succeeded。
  // （pending 保持 polling 的分支在 slow_down / 到期用例覆盖。）
  state.clock.advance(5_000)
  await flushMicrotasks()
  assert.deepEqual(state.statesAtPersist, ['saving'])
  assert.equal(state.machine.status()?.qrUrl, undefined)
  assert.equal(state.machine.status()?.remainingSeconds, undefined, 'expiry bookkeeping is gone once the credentials arrived')
  const done = state.machine.status()
  assert.equal(done?.state, 'succeeded')
  assert.deepEqual(state.credentials, [{ clientId: 'cli_ok', clientSecret: 'sec-ok', openId: 'ou_1' }])
  assert.equal(state.clock.timers.size, 0, 'terminal states clear every timer')
  assert.ok(!JSON.stringify(done).includes('sec-ok'), 'the snapshot never carries a secret')
  assert.deepEqual(state.errors, [], 'the normal pending → success path never reports onError')
})

test('slow_down 间隔 +5 秒并反映在快照', async () => {
  const state = harness()
  state.script.begin = beginOk(5)
  state.script.polls = [SLOW_DOWN, PENDING]
  state.machine.start({ platform: 'lark', mode: 'create' })
  await flushMicrotasks()
  state.clock.advance(5_000)
  await flushMicrotasks()
  assert.equal(state.machine.status()?.pollIntervalSeconds, 10)
  assert.equal(state.script.calls.filter(call => call.form.includes('action=poll')).length, 1)
  // 新间隔 10 秒：再过 5 秒不轮询，再过 5 秒才轮询 pending。
  state.clock.advance(5_000)
  await flushMicrotasks()
  assert.equal(state.script.calls.filter(call => call.form.includes('action=poll')).length, 1)
  state.clock.advance(5_000)
  await flushMicrotasks()
  assert.equal(state.script.calls.filter(call => call.form.includes('action=poll')).length, 2)
  assert.equal(state.machine.status()?.state, 'polling')
})

test('品牌切换：lark 答复改打 Lark accounts 域，凭据以切换后的域下发', async () => {
  const state = harness()
  state.script.begin = beginOk(5)
  state.script.polls = [
    { status: 200, body: { client_id: 'cli_hint', client_secret: 'sec-hint', user_info: { open_id: 'ou_1', tenant_brand: 'lark' } } },
    { status: 200, body: { client_id: 'cli_ok', client_secret: 'sec-ok' } },
  ]
  state.machine.start({ platform: 'lark', mode: 'create' })
  await flushMicrotasks()
  state.clock.advance(5_000)
  await flushMicrotasks()
  // 第一轮答复携带 lark 品牌：切换域并立即重投一轮，凭据以切换后的一轮下发。
  assert.match(state.script.lastPollHost() ?? '', /^https:\/\/accounts\.larksuite\.com\//u)
  await flushMicrotasks()
  assert.equal(state.machine.status()?.state, 'succeeded')
  assert.deepEqual(state.credentials, [{ clientId: 'cli_ok', clientSecret: 'sec-ok' }])
})

test('access_denied 进入 error；轮询 expired_token 进入 expired', async () => {
  const denied = harness()
  denied.script.begin = beginOk(5)
  denied.script.polls = [{ status: 400, body: { error: 'access_denied' } }]
  denied.machine.start({ platform: 'lark', mode: 'create' })
  await flushMicrotasks()
  denied.clock.advance(5_000)
  await flushMicrotasks()
  assert.equal(denied.machine.status()?.state, 'error')
  assert.equal(denied.machine.status()?.error?.code, 'access_denied')
  assert.equal(denied.clock.timers.size, 0)
  assert.deepEqual(denied.errors, [], 'denied is an expected terminal state and never reports onError')

  const expired = harness()
  expired.script.begin = beginOk(5)
  expired.script.polls = [{ status: 400, body: { error: 'expired_token' } }]
  expired.machine.start({ platform: 'lark', mode: 'create' })
  await flushMicrotasks()
  expired.clock.advance(5_000)
  await flushMicrotasks()
  assert.equal(expired.machine.status()?.state, 'expired')
  assert.equal(expired.machine.status()?.error?.code, 'expired_token')
  assert.equal(expired.clock.timers.size, 0)
  assert.deepEqual(expired.errors, [], 'expired is an expected terminal state and never reports onError')
})

test('本地到期进入 expired 并 abort 在途轮询；迟到的答复不推进状态、不武装新定时器', async () => {
  const state = harness()
  state.script.begin = beginOk(5)
  let releasePoll: (() => void) | undefined
  const gate = new Promise<void>(resolve => { releasePoll = resolve })
  state.script.pollGate = gate
  state.machine.start({ platform: 'lark', mode: 'create' })
  await flushMicrotasks()
  state.clock.advance(5_000)
  await flushMicrotasks()
  assert.equal(state.machine.status()?.state, 'polling')

  // 到期：expired + abort；在途答复之后到达也不得推进。
  state.clock.advance(600_000)
  await flushMicrotasks()
  assert.equal(state.machine.status()?.state, 'expired')
  assert.equal(state.machine.status()?.error?.code, 'expired_token')
  assert.equal(state.clock.timers.size, 0)
  releasePoll?.()
  await flushMicrotasks()
  assert.equal(state.machine.status()?.state, 'expired', 'a late in-flight answer never advances a settled attempt')
  assert.equal(state.clock.timers.size, 0, 'no timer is armed after the terminal state')
  assert.deepEqual(state.credentials, [])
})

test('取消进入 cancelled；取消后的在途答复不推进状态、不武装新定时器', async () => {
  const state = harness()
  state.script.begin = beginOk(5)
  state.script.polls = [SUCCESS]
  let releasePoll: (() => void) | undefined
  const gate = new Promise<void>(resolve => { releasePoll = resolve })
  state.script.pollGate = gate
  state.machine.start({ platform: 'lark', mode: 'create' })
  await flushMicrotasks()
  state.clock.advance(5_000)
  await flushMicrotasks()

  const cancelled = state.machine.cancel()
  assert.equal(cancelled?.state, 'cancelled')
  assert.equal(cancelled?.error, undefined, 'cancellation carries no error object')
  releasePoll?.()
  await flushMicrotasks()
  assert.equal(state.machine.status()?.state, 'cancelled')
  assert.deepEqual(state.credentials, [])
  assert.equal(state.clock.timers.size, 0)
})

test('onCredentials 失败收敛为 credentials_callback_failed', async () => {
  const state = harness()
  state.setFailCredentials(true)
  state.script.begin = beginOk(5)
  state.script.polls = [SUCCESS]
  state.machine.start({ platform: 'lark', mode: 'create' })
  await flushMicrotasks()
  state.clock.advance(5_000)
  await flushMicrotasks()
  await flushMicrotasks()
  assert.equal(state.machine.status()?.state, 'error')
  assert.equal(state.machine.status()?.error?.code, 'credentials_callback_failed')
})

test('start 取代前一次：被取代 attempt 的迟到 begin 不产生状态', async () => {
  const state = harness()
  state.script.begin = beginOk(5)
  let releaseFirstBegin: (() => void) | undefined
  const gate = new Promise<void>(resolve => { releaseFirstBegin = resolve })
  state.script.beginGate = gate
  state.machine.start({ platform: 'lark', mode: 'create' })
  state.machine.start({ platform: 'lark', mode: 'create' })
  await flushMicrotasks()
  assert.equal(state.machine.status()?.state, 'qr_ready')
  assert.equal(state.clock.timers.size, 2, 'only the current attempt keeps its poll and expiry timers')
  releaseFirstBegin?.()
  await flushMicrotasks()
  assert.equal(state.machine.status()?.state, 'qr_ready', 'the superseded attempt never surfaces')
  assert.equal(state.clock.timers.size, 2)
})

test('repair 模式：目标一致落盘，扫描出其它应用给 app_mismatch 且不落盘', async () => {
  const matched = harness()
  matched.script.begin = beginOk(5)
  matched.machine.start({ platform: 'lark', mode: 'repair', appId: 'cli_target' })
  await flushMicrotasks()
  assert.equal(matched.machine.status()?.appId, 'cli_target')
  matched.script.polls = [{ status: 200, body: { client_id: 'cli_target', client_secret: 'sec-new' } }]
  matched.clock.advance(5_000)
  await flushMicrotasks()
  await flushMicrotasks()
  assert.equal(matched.machine.status()?.state, 'succeeded')
  assert.deepEqual(matched.credentials, [{ clientId: 'cli_target', clientSecret: 'sec-new' }])

  const mismatched = harness()
  mismatched.script.begin = beginOk(5)
  mismatched.machine.start({ platform: 'lark', mode: 'repair', appId: 'cli_target' })
  await flushMicrotasks()
  mismatched.script.polls = [{ status: 200, body: { client_id: 'cli_other', client_secret: 'sec-other' } }]
  mismatched.clock.advance(5_000)
  await flushMicrotasks()
  assert.equal(mismatched.machine.status()?.state, 'error')
  assert.equal(mismatched.machine.status()?.error?.code, 'app_mismatch')
  assert.deepEqual(mismatched.credentials, [])
})

test('begin 失败与链接违约收敛为 registration_failed，原文不进快照', async () => {
  const state = harness()
  state.script.begin = { status: 500, body: { oops: 'internal detail with credentials sec-1' } }
  state.machine.start({ platform: 'lark', mode: 'create' })
  await flushMicrotasks()
  const status = state.machine.status()
  assert.equal(status?.state, 'error')
  assert.equal(status?.error?.code, 'registration_failed')
  assert.ok(!JSON.stringify(status).includes('sec-1'))
  assert.ok(!JSON.stringify(status).includes('internal detail'))

  const badLink = harness()
  badLink.script.begin = {
    status: 200,
    body: { verification_uri_complete: 'https://evil.example/page/launcher?tp=sdk&addons=abc', device_code: 'd', expires_in: 600, interval: 5 },
  }
  badLink.machine.start({ platform: 'lark', mode: 'create' })
  await flushMicrotasks()
  assert.equal(badLink.machine.status()?.state, 'error')
  assert.equal(badLink.machine.status()?.error?.code, 'registration_failed')
})

test('begin 传输故障：error{registration_failed}，onError 收到 phase begin 与底层 SetupError', async () => {
  const state = harness()
  // Http.Error 同形的超时拒绝（ctx.http 以 TIMEOUT 中止超时请求）。
  state.script.throwOnCall = Object.assign(new Error('request timeout'), { name: 'HttpError', code: 'TIMEOUT' })
  state.machine.start({ platform: 'lark', mode: 'create' })
  await flushMicrotasks()
  assert.equal(state.machine.status()?.state, 'error')
  assert.equal(state.machine.status()?.error?.code, 'registration_failed')
  assert.ok(!JSON.stringify(state.machine.status()).includes('request timeout'), 'the timeout text never enters the snapshot')
  assert.equal(state.errors.length, 1)
  assert.equal(state.errors[0]?.phase, 'begin')
  assert.ok(state.errors[0]?.error instanceof SetupError, 'onError observes the protocol-layer SetupError')
  assert.equal((state.errors[0]?.error as SetupError).kind, 'protocol')
  assert.equal(state.clock.timers.size, 0)
})

test('poll 传输故障：onError 收到 phase poll；迟到的故障不上报', async () => {
  const state = harness()
  state.script.begin = beginOk(5)
  state.machine.start({ platform: 'lark', mode: 'create' })
  await flushMicrotasks()
  state.script.throwOnCall = Object.assign(new Error('request timeout'), { name: 'HttpError', code: 'TIMEOUT' })
  state.clock.advance(5_000)
  await flushMicrotasks()
  assert.equal(state.machine.status()?.state, 'error')
  assert.equal(state.machine.status()?.error?.code, 'registration_failed')
  assert.equal(state.errors.length, 1)
  assert.equal(state.errors[0]?.phase, 'poll')
  assert.ok(state.errors[0]?.error instanceof SetupError)
  assert.equal(state.clock.timers.size, 0)

  // 被取代 attempt 的迟到故障不收场、不上报（gate 拒绝 → 传输抛错）。
  const superseded = harness()
  superseded.script.begin = beginOk(5)
  let breakFirstBegin: (() => void) | undefined
  const heldBegin = new Promise<void>((_resolve, reject) => { breakFirstBegin = reject })
  superseded.script.beginGate = heldBegin
  superseded.machine.start({ platform: 'lark', mode: 'create' })
  superseded.machine.start({ platform: 'lark', mode: 'create' })
  await flushMicrotasks()
  assert.equal(superseded.machine.status()?.state, 'qr_ready')
  breakFirstBegin?.()
  await flushMicrotasks()
  assert.equal(superseded.machine.status()?.state, 'qr_ready', 'a superseded attempt never surfaces')
  assert.deepEqual(superseded.errors, [], 'a superseded attempt never reports onError')
})

test('dispose 清定时器并拒绝后续 start；定时器都 unref', async () => {
  const state = harness()
  state.script.begin = beginOk(5)
  state.machine.start({ platform: 'lark', mode: 'create' })
  await flushMicrotasks()
  assert.ok(state.clock.timers.size > 0)
  assert.ok([...state.clock.timers.values()].every(timer => timer.unrefd), 'every armed timer is unref\'d')
  state.machine.dispose()
  assert.equal(state.clock.timers.size, 0)
  assert.throws(() => state.machine.start({ platform: 'lark', mode: 'create' }), /disposed/u)
})

test('机器输入校验：repair 必带目标、mode 限二值', () => {
  const state = harness()
  assert.throws(() => state.machine.start({ platform: 'lark', mode: 'repair' }), /repair attempt requires/u)
  assert.throws(() => state.machine.start({ platform: 'lark', mode: 'other' as 'create' }), /mode must be/u)
})
