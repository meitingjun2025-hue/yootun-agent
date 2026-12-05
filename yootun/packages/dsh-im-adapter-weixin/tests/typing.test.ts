/**
 * 输入状态用例（设计规格 5.8 / 4.6）：取票据与刷新节奏（假时钟——keepalive
 * 周期到点才再发 `status: 1`，半程不请求）；失败后 `retryDelayMs` 内不再请求
 * （取票据被拒、发送被拒、keepalive 被拒各自退避）；`stopTyping` 发 `status: 2`
 * 且幂等；`suspend` / `resume`（发送窗口的暂停与恢复）；`stopAll`（disconnect
 * 清理：定时器与句柄回落）；毫秒内启停的调用顺序（promise 链保证先 1 后 2）；
 * `enabled: false` 与非私聊零请求；bot 接线（target 解析、disconnect 清理）。
 * 运行：`pnpm --filter @yootun/cordis-plugin-im-adapter-weixin test`。
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import Http from '@deepseek-ai/cordis-plugin-http'
import { Satori } from '@deepseek-ai/cordis-plugin-im-core'
import WeixinBot from '../src/index.ts'
import { Config, WEIXIN_DEFAULT_BASE_URL, type WeixinConfig } from '../src/config.ts'
import { WeixinApiError } from '../src/errors.ts'
import { WeixinTyping, type WeixinTypingApi, type WeixinTypingClock } from '../src/typing.ts'
import { FakeWeixinPlatform } from './support/fake-weixin-platform.ts'

// ---------------------------------------------------------------------------------------------------------------
// 假时钟与假 API（单元层）

/** A deterministic millisecond clock with a timer wheel `advance` drains in due order. */
class FakeClock implements WeixinTypingClock {
  nowMs = 1_000_000
  private seq = 0
  private readonly timers = new Map<number, { at: number; fn: () => void }>()

  readonly now = (): number => this.nowMs

  readonly schedule = (fn: () => void, ms: number): unknown => {
    const id = this.seq += 1
    this.timers.set(id, { at: this.nowMs + ms, fn })
    return id
  }

  readonly cancel = (handle: unknown): void => {
    this.timers.delete(handle as number)
  }

  /** The timers currently armed. */
  get armed(): number {
    return this.timers.size
  }

  /** Advance the clock, running due timers in due order (re-arms included). */
  advance(ms: number): void {
    const target = this.nowMs + ms
    for (;;) {
      let due: { id: number; at: number; fn: () => void } | undefined = undefined
      for (const [id, timer] of this.timers) {
        if (timer.at <= target && (due === undefined || timer.at < due.at)) due = { id, at: timer.at, fn: timer.fn }
      }
      if (due === undefined) break
      this.timers.delete(due.id)
      this.nowMs = Math.max(this.nowMs, due.at)
      due.fn()
    }
    this.nowMs = target
  }
}

/** One recorded `getconfig` request. */
interface RecordedTicket {
  userId: string
  contextToken: string | undefined
}

/** One recorded `sendtyping` frame. */
interface RecordedFrame {
  userId: string
  ticket: string
  status: number
}

/** A fake typing API with per-call refusal budgets. */
function fakeTypingApi(): {
  api: WeixinTypingApi
  tickets: RecordedTicket[]
  frames: RecordedFrame[]
  refuseTickets(n: number): void
  refuseFrames(n: number): void
} {
  const tickets: RecordedTicket[] = []
  const frames: RecordedFrame[] = []
  let refusedTickets = 0
  let refusedFrames = 0
  let issued = 0
  const api: WeixinTypingApi = {
    async getTypingTicket(options) {
      // 请求确实发出（被拒也记录），编号只给成功的。
      tickets.push({ userId: options.toUserId, contextToken: options.contextToken })
      if (refusedTickets > 0) {
        refusedTickets -= 1
        throw new WeixinApiError('rejected', 'weixin getconfig answered -2: fake refusal', { providerCode: '-2' })
      }
      issued += 1
      return `ticket-${issued}`
    },
    async sendTyping(options) {
      frames.push({ userId: options.toUserId, ticket: options.typingTicket, status: options.status })
      if (refusedFrames > 0) {
        refusedFrames -= 1
        throw new WeixinApiError('rejected', 'weixin sendtyping answered -2: fake refusal', { providerCode: '-2' })
      }
    },
  }
  return {
    api,
    tickets,
    frames,
    refuseTickets: n => { refusedTickets = n },
    refuseFrames: n => { refusedFrames = n },
  }
}

/** A typing service on the fake clock and API. */
function typingOf(faces: ReturnType<typeof fakeTypingApi>, clock: FakeClock, overrides: Partial<{ enabled: boolean; keepaliveMs: number; retryDelayMs: number }> = {}): WeixinTyping {
  return new WeixinTyping({
    api: faces.api,
    config: { enabled: true, keepaliveMs: 5_000, retryDelayMs: 60_000, ...overrides },
    logger: { warn: () => {} },
    contextTokenFor: userId => userId === 'user_ctx' ? 'ctx-latest' : undefined,
    clock,
  })
}

test('a start fetches the ticket with the latest context token, sends status 1 and refreshes per keepaliveMs', async () => {
  const faces = fakeTypingApi()
  const clock = new FakeClock()
  const typing = typingOf(faces, clock)
  assert.equal(await typing.startTyping('user_ctx'), true)
  assert.deepEqual(faces.tickets, [{ userId: 'user_ctx', contextToken: 'ctx-latest' }])
  assert.deepEqual(faces.frames, [{ userId: 'user_ctx', ticket: 'ticket-1', status: 1 }])
  assert.equal(typing.typingActive('user_ctx'), true)
  assert.equal(clock.armed, 1, 'one keepalive timer is armed')
  // 半程不请求。
  clock.advance(2_500)
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.deepEqual(faces.frames, [{ userId: 'user_ctx', ticket: 'ticket-1', status: 1 }])
  // 到点刷新 status 1，复用票据（不再取票据）。
  clock.advance(2_500)
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.deepEqual(faces.frames, [
    { userId: 'user_ctx', ticket: 'ticket-1', status: 1 },
    { userId: 'user_ctx', ticket: 'ticket-1', status: 1 },
  ])
  assert.equal(faces.tickets.length, 1)
  // 重复 startTyping 复用进行中的定时器：不发请求。
  assert.equal(await typing.startTyping('user_ctx'), true)
  assert.equal(faces.frames.length, 2)
  clock.advance(5_000)
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(faces.frames.length, 3)
  assert.equal(clock.armed, 1)
})

test('a refused ticket backs off for retryDelayMs and a refused frame drops the ticket', async () => {
  const faces = fakeTypingApi()
  const clock = new FakeClock()
  const typing = typingOf(faces, clock)
  // 取票据被拒：false、无 status 1、退避。
  faces.refuseTickets(1)
  assert.equal(await typing.startTyping('user_ctx'), false)
  assert.deepEqual(faces.frames, [])
  assert.equal(typing.typingActive('user_ctx'), false)
  assert.equal(clock.armed, 0)
  // 退避期内不再发请求。
  assert.equal(await typing.startTyping('user_ctx'), false)
  assert.equal(faces.tickets.length, 1)
  clock.advance(59_999)
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(await typing.startTyping('user_ctx'), false)
  assert.equal(faces.tickets.length, 1, 'still inside the back-off window')
  // 退避期满：重新取票据（旧票据已被丢弃——被拒那次从未签发票）并成功。
  clock.advance(1)
  assert.equal(await typing.startTyping('user_ctx'), true)
  assert.equal(faces.tickets.length, 2)
  assert.deepEqual(faces.frames, [{ userId: 'user_ctx', ticket: 'ticket-1', status: 1 }])
  // 发送被拒：票据丢弃、退避武装。
  faces.refuseFrames(1)
  const second = fakeTypingApi()
  const secondClock = new FakeClock()
  const secondTyping = typingOf(second, secondClock)
  await secondTyping.startTyping('user_ctx')
  await secondTyping.stopTyping('user_ctx')
  second.refuseFrames(1)
  assert.equal(await secondTyping.startTyping('user_ctx'), false)
  assert.deepEqual(second.frames, [
    { userId: 'user_ctx', ticket: 'ticket-1', status: 1 },
    { userId: 'user_ctx', ticket: 'ticket-1', status: 2 },
    { userId: 'user_ctx', ticket: 'ticket-1', status: 1 }, // 被拒的 status 1:票据丢弃、退避武装。
  ])
  assert.equal(secondClock.armed, 0)
  secondClock.advance(60_000)
  assert.equal(await secondTyping.startTyping('user_ctx'), true)
  assert.equal(second.tickets.length, 2, 'the dropped ticket was refetched')
})

test('a refused keepalive frame stops the refresh and arms the back-off', async () => {
  const faces = fakeTypingApi()
  const clock = new FakeClock()
  const typing = typingOf(faces, clock)
  assert.equal(await typing.startTyping('user_ctx'), true)
  faces.refuseFrames(1)
  clock.advance(5_000)
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(typing.typingActive('user_ctx'), false, 'the indicator stopped')
  assert.equal(clock.armed, 0, 'the keepalive timer is gone')
  // 退避期内 startTyping 静默返回 false。
  assert.equal(await typing.startTyping('user_ctx'), false)
  clock.advance(60_000)
  assert.equal(await typing.startTyping('user_ctx'), true)
})

test('stopTyping sends status 2 once and is idempotent', async () => {
  const faces = fakeTypingApi()
  const clock = new FakeClock()
  const typing = typingOf(faces, clock)
  await typing.stopTyping('user_idle')
  assert.deepEqual(faces.frames, [], 'a stop for an idle user sends nothing')
  assert.equal(await typing.startTyping('user_ctx'), true)
  await typing.stopTyping('user_ctx')
  assert.deepEqual(faces.frames, [
    { userId: 'user_ctx', ticket: 'ticket-1', status: 1 },
    { userId: 'user_ctx', ticket: 'ticket-1', status: 2 },
  ])
  assert.equal(typing.typingActive('user_ctx'), false)
  assert.equal(clock.armed, 0, 'the keepalive timer is disarmed')
  // 幂等：再次 stop 不发第二帧。
  await typing.stopTyping('user_ctx')
  assert.equal(faces.frames.length, 2)
  // 停止后的 keepalive 定时器不再发 status 1。
  clock.advance(10_000)
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(faces.frames.length, 2)
})

test('a refused stop frame warns but keeps the indicator stopped', async () => {
  const faces = fakeTypingApi()
  const clock = new FakeClock()
  const typing = typingOf(faces, clock)
  assert.equal(await typing.startTyping('user_ctx'), true)
  faces.refuseFrames(1)
  await typing.stopTyping('user_ctx')
  assert.equal(typing.typingActive('user_ctx'), false)
  assert.equal(clock.armed, 0)
})

test('suspend sends status 2 and resume restarts the keepalive only while the user is still typing', async () => {
  const faces = fakeTypingApi()
  const clock = new FakeClock()
  const typing = typingOf(faces, clock)
  // 未启动时 suspend / resume 零请求。
  typing.suspend('user_ctx')
  typing.resume('user_ctx')
  assert.equal(faces.frames.length, 0)
  assert.equal(await typing.startTyping('user_ctx'), true)
  faces.frames.length = 0
  // 发送窗口：suspend 发 2；resume 发 1 并重启 keepalive。
  typing.suspend('user_ctx')
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.deepEqual(faces.frames, [{ userId: 'user_ctx', ticket: 'ticket-1', status: 2 }])
  assert.equal(clock.armed, 0, 'the keepalive timer is disarmed during the send')
  typing.resume('user_ctx')
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.deepEqual(faces.frames, [
    { userId: 'user_ctx', ticket: 'ticket-1', status: 2 },
    { userId: 'user_ctx', ticket: 'ticket-1', status: 1 },
  ])
  assert.equal(clock.armed, 1, 'the keepalive timer is armed again')
  // 用户已停止（stopTyping）后 suspend / resume 零请求。
  await typing.stopTyping('user_ctx')
  faces.frames.length = 0
  typing.suspend('user_ctx')
  typing.resume('user_ctx')
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(faces.frames.length, 0)
  // 不重复 suspend：第二次 suspend 不再发 2。
  await typing.startTyping('user_ctx')
  faces.frames.length = 0
  typing.suspend('user_ctx')
  typing.suspend('user_ctx')
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(faces.frames.filter(frame => frame.status === 2).length, 1)
})

test('stopAll stops every typing user, disarms every timer and clears the state', async () => {
  const faces = fakeTypingApi()
  const clock = new FakeClock()
  const typing = typingOf(faces, clock)
  assert.equal(await typing.startTyping('user_a'), true)
  assert.equal(await typing.startTyping('user_b'), true)
  typing.suspend('user_a')
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(clock.armed, 1, 'only the non-suspended user keeps a timer')
  await typing.stopAll()
  assert.deepEqual(faces.frames, [
    { userId: 'user_a', ticket: 'ticket-1', status: 1 },
    { userId: 'user_b', ticket: 'ticket-2', status: 1 },
    // suspend 的暂停帧与 stopAll 的停止帧各自一帧 status 2（平台幂等，无害）。
    { userId: 'user_a', ticket: 'ticket-1', status: 2 },
    { userId: 'user_a', ticket: 'ticket-1', status: 2 },
    { userId: 'user_b', ticket: 'ticket-2', status: 2 },
  ])
  assert.equal(typing.typingActive('user_a'), false)
  assert.equal(typing.typingActive('user_b'), false)
  assert.equal(clock.armed, 0)
  clock.advance(60_000)
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(faces.frames.length, 5, 'no timer survives the stopAll')
})

test('a start and a stop within the same millisecond keep the frame order 1 then 2', async () => {
  const faces = fakeTypingApi()
  const clock = new FakeClock()
  const typing = typingOf(faces, clock)
  const start = typing.startTyping('user_ctx')
  const stop = typing.stopTyping('user_ctx')
  await Promise.all([start, stop])
  assert.deepEqual(faces.frames.map(frame => frame.status), [1, 2],
    'the per-user chain serializes stop after start')
})

test('disabled typing answers false without any request', async () => {
  const faces = fakeTypingApi()
  const clock = new FakeClock()
  const typing = typingOf(faces, clock, { enabled: false })
  assert.equal(await typing.startTyping('user_ctx'), false)
  assert.deepEqual(faces.tickets, [])
  assert.deepEqual(faces.frames, [])
  await typing.stopTyping('user_ctx')
  assert.equal(typing.typingActive('user_ctx'), false)
})

// ---------------------------------------------------------------------------------------------------------------
// bot 接线（真实组合，假平台在传输层）

/** Full adapter configuration with fast timings. */
function testConfig(overrides: Partial<WeixinConfig> = {}): WeixinConfig {
  const base: WeixinConfig = {
    botId: 'ilink_bot_typing',
    token: 'token-1',
    baseUrl: WEIXIN_DEFAULT_BASE_URL,
    ownerId: 'user_u1',
    botAgent: 'DeepSeekHarness/1.1.0',
    admit: { ownerOnly: true, allowFrom: [] },
    poll: {
      requestTimeoutMs: 500, startRetryDelaysMs: [10, 20], failureBackoffBaseMs: 20, failureBackoffMaxMs: 200,
      maxIntakeRetries: 5,
    },
    send: {
      requestTimeoutMs: 5_000, rate: { perMinute: 8, perHour: 100, maxQueued: 16, queueTimeoutMs: 60_000 },
      networkRetryDelaysMs: [10, 20],
    },
    media: {
      maxUploadBytes: 20 * 1024 * 1024, maxInboundBytes: 50 * 1024 * 1024,
      uploadIdleTimeoutMs: 60_000, uploadRetries: 3, inboundTtlMs: 1_800_000,
    },
    typing: { enabled: true, keepaliveMs: 5_000, retryDelayMs: 60_000 },
    state: { seenLimit: 1000, contextLimit: 100 },
  }
  return Config({ ...base, ...overrides })
}

interface Booted {
  ctx: Context
  bot: WeixinBot
  platform: FakeWeixinPlatform
  root: string
}

/** Boot a mounted (not connected) bot on the fake platform. */
async function boot(overrides: Partial<WeixinConfig> = {}): Promise<Booted> {
  const platform = new FakeWeixinPlatform()
  const root = await mkdtemp(join(tmpdir(), 'yootun-weixin-typing-'))
  const ctx = new Context()
  await ctx.plugin(Http)
  await ctx.plugin(Satori)
  platform.install(ctx)
  await ctx.plugin(WeixinBot, testConfig({ state: { dir: root, seenLimit: 1000, contextLimit: 100 }, ...overrides }))
  const bot = ctx.bots.find((candidate): candidate is WeixinBot => candidate instanceof WeixinBot)
  if (bot === undefined) throw new Error('the weixin bot did not mount')
  return { ctx, bot, platform, root }
}

/** Tear one boot down (the temp state root goes either way). */
async function shutdown(booted: Booted): Promise<void> {
  await booted.ctx.fiber.dispose()
  await rm(booted.root, { recursive: true, force: true })
}

const directTarget = { chat: { id: 'user:user_u1', type: 'direct' as const } }

test('the bot resolves the target chat, refuses non-direct chats and honours typing.enabled', async () => {
  const booted = await boot()
  try {
    assert.equal(await booted.bot.startTyping(directTarget), true)
    assert.equal(booted.bot.typingActive('user_u1'), true)
    assert.deepEqual(booted.platform.typingFrames, [{ userId: 'user_u1', ticket: 'ticket-1', status: 1 }])
    // 非私聊：false、零请求。
    assert.equal(await booted.bot.startTyping({ chat: { id: 'group:g1', type: 'group' } }), false)
    assert.equal(await booted.bot.stopTyping({ chat: { id: 'group:g1', type: 'group' } }), undefined)
    assert.equal(booted.platform.typingFrames.length, 1)
    // stopTyping 发 status 2（幂等）。
    await booted.bot.stopTyping(directTarget)
    await booted.bot.stopTyping(directTarget)
    assert.deepEqual(booted.platform.typingFrames.map(frame => frame.status), [1, 2])
    assert.equal(booted.bot.typingActive('user_u1'), false)
  } finally {
    await shutdown(booted)
  }
  // enabled: false：零请求。
  const disabled = await boot({ typing: { enabled: false, keepaliveMs: 5_000, retryDelayMs: 60_000 } })
  try {
    assert.equal(await disabled.bot.startTyping(directTarget), false)
    assert.equal(disabled.platform.typingFrames.length, 0)
    assert.equal(disabled.platform.requests.filter(request => request.path === '/ilink/bot/getconfig').length, 0)
  } finally {
    await shutdown(disabled)
  }
})

test('disconnect stops every running indicator and clears the timers', async () => {
  const booted = await boot({ typing: { enabled: true, keepaliveMs: 20, retryDelayMs: 60_000 } })
  try {
    await booted.bot.startTyping(directTarget)
    assert.equal(booted.bot.typingActive('user_u1'), true)
    await booted.bot.disconnect()
    assert.equal(booted.bot.typingActive('user_u1'), false)
    assert.ok(booted.platform.typingFrames.some(frame => frame.status === 2), 'the stop frame went out')
    const framesAfterStop = booted.platform.typingFrames.length
    await new Promise(resolve => setTimeout(resolve, 60))
    assert.equal(booted.platform.typingFrames.length, framesAfterStop,
      'no keepalive frame survives the disconnect')
  } finally {
    await shutdown(booted)
  }
})

test('a send suspends and resumes the indicator through the real typing service', async () => {
  const booted = await boot({ typing: { enabled: true, keepaliveMs: 5_000, retryDelayMs: 60_000 } })
  try {
    await booted.bot.startTyping(directTarget)
    await booted.bot.sendPayload({ kind: 'text', text: '发送窗口' }, directTarget, { index: 0, options: {}, previous: [] })
    const statuses = booted.platform.typingFrames.map(frame => frame.status)
    // 序列：1（启动）→ 2（暂停）→ 1（恢复；用户仍处于输入状态）。
    assert.deepEqual(statuses, [1, 2, 1], JSON.stringify(booted.platform.typingFrames))
  } finally {
    await shutdown(booted)
  }
})
