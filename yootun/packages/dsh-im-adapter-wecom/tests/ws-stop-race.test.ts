/**
 * ws 停机与重启竞态用例（node --test，真实 Context + cordis-plugin-http + 假平台）：
 * `drain()` 的在途 admission 交 core `WsClientBase.track()` 登记，`stop()` 等
 * 它落定；`stop()` 递增队列代数（epoch），被取代的 drain 轮次在 admission 后
 * 直接退出——不改写队列（新连接可能已入队）、不武装重试定时器；`stop()` 后无
 * 遗留 intake 定时器，重启后的新帧恰好被处理一次、无重复（工单 M5 / M2 遗留
 * 加固）。admission 用 decodeEvent 闸门停驻，竞争点确定，断言不依赖时序。
 * 运行：`pnpm --filter @yootun/cordis-plugin-im-adapter-wecom test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import Http from '@deepseek-ai/cordis-plugin-http'
import { Satori, Status, type Session } from '@deepseek-ai/cordis-plugin-im-core'
import WecomBot from '../src/index.ts'
import { Config, type WecomConfig } from '../src/config.ts'
import type { WecomCallbackFrame } from '../src/api.ts'
import { FakeWecomPlatform } from './support/fake-wecom-platform.ts'

/** Poll a predicate until it holds or the budget runs out. */
async function waitFor(check: () => boolean, what: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`condition not reached: ${what}`)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

/** Full adapter configuration with fast timings; the caller overrides the fields a scenario needs. */
function testConfig(): WecomConfig {
  return {
    botId: 'aibot_demo', secret: 'secret-1', wsUrl: 'wss://openws.work.weixin.qq.com', allowInsecureWs: false,
    reply: { windowMs: 23 * 60 * 60 * 1000, timeoutMs: 1000 },
    stream: { enabled: false, rotateAfterMs: 510_000, intervalMs: 1500 },
    rate: { perMinute: 30, perHour: 1000, maxQueued: 64, queueTimeoutMs: 60_000 },
    admit: { compatSources: false, feedback: false },
    cards: { buttons: true },
    ws: {
      retryTimes: 0, retryInterval: 20, retryLazy: 20, connectTimeoutMs: 1000, heartbeatMs: 10_000,
      displacedBackoffMs: 60_000, maxFrameBytes: 1024 * 1024, maxPendingEvents: 64,
      maxQueueBytes: 8 * 1024 * 1024, maxIntakeRetries: 5,
    },
  }
}

interface Booted {
  ctx: Context
  bot: WecomBot
  /** One fake platform per transport request, in connection order (a restart gets a fresh one). */
  platforms: FakeWecomPlatform[]
}

/** Boot a connected bot whose transports are fake platforms handed out by the `http/websocket` hook. */
async function boot(): Promise<Booted> {
  const platforms: FakeWecomPlatform[] = []
  const ctx = new Context()
  await ctx.plugin(Http)
  await ctx.plugin(Satori)
  ctx.on('http/websocket', () => {
    const platform = new FakeWecomPlatform()
    platforms.push(platform)
    setTimeout(() => platform.open(), 5)
    return platform
  })
  await ctx.plugin(WecomBot, Config(testConfig()))
  const bot = ctx.bots.find((candidate): candidate is WecomBot => candidate instanceof WecomBot)
  if (bot === undefined) throw new Error('the wecom bot did not mount')
  await waitFor(() => bot.status === Status.ONLINE, 'bot online after the subscription receipt')
  return { ctx, bot, platforms }
}

/** One single-chat text callback frame; the decoder yields exactly one session. */
function pushTextFrame(platform: FakeWecomPlatform, msgid: string, reqId: string): void {
  platform.push({
    cmd: 'aibot_msg_callback', headers: { req_id: reqId },
    body: { msgid, aibotid: 'aibot_demo', chattype: 'single', from: { userid: 'u1' }, msgtype: 'text', text: { content: '你好' } },
  })
}

/** The `msgid` of a decoded frame, for decode-attempt bookkeeping. */
function msgidOf(frame: WecomCallbackFrame): string {
  return (frame.body as { msgid?: unknown }).msgid as string
}

test('stop() settles only after the in-flight admission, arms no retry, and the restarted connection admits new frames once', async () => {
  const booted = await boot()
  try {
    const bot = booted.bot
    const client = bot.adapter
    assert.ok(client !== undefined)

    // Decode gate: the first frame's decode holds until the test releases it, which parks the admission
    // mid-flight at a deterministic point.
    let releaseFirst: () => void = () => {}
    const firstSettled = new Promise<void>(resolve => { releaseFirst = resolve })
    const decodeEvent = bot.decodeEvent.bind(bot)
    const firstMsgid = 'msg_stop_race_a'
    bot.decodeEvent = async (frame: WecomCallbackFrame, now?: number): Promise<Session[]> => {
      const sessions = await decodeEvent(frame, now)
      if (msgidOf(frame) === firstMsgid) await firstSettled
      return sessions
    }

    const received: string[] = []
    bot.receive = async (session: Session): Promise<void> => {
      const id = session.message?.id
      if (id !== undefined) received.push(id)
    }

    pushTextFrame(booted.platforms[0]!, firstMsgid, 'evt-stop-race-a')
    await waitFor(() => bot.decodedFrames.length === 1, 'the gated decode started')
    assert.equal(client.pendingIntake, 1, 'the frame stays queued while its admission is parked')

    // stop() bumps the generation and clears the queue synchronously, then waits on the tracked drain run —
    // that is, on the parked admission. While the admission is parked the stop must stay unsettled.
    const stopping = client.stop()
    const settledEarly = await Promise.race([
      stopping.then(() => true),
      new Promise<false>(resolve => setTimeout(() => resolve(false), 200)),
    ])
    assert.equal(settledEarly, false, 'stop() waits for the in-flight admission')
    releaseFirst()
    await stopping
    assert.deepEqual(received, [firstMsgid], 'the in-flight admission completed exactly once before the stop settled')
    assert.equal(client.pendingIntake, 0, 'stop() cleared the queue')
    assert.equal(client.intakeRetryArmed, false, 'no retry timer survives the stop')
    assert.equal(bot.decodedFrames.length, 1, 'the superseded run decoded the frame only once')

    // Restart on a fresh connection and push a new frame: admitted exactly once, no duplicate of the first.
    // The subscribe frame on the new transport proves the message listener is attached (it registers first).
    await client.start()
    const next = booted.platforms.at(-1)
    assert.ok(next !== undefined && next !== booted.platforms[0], 'the restart opened a fresh transport')
    await waitFor(() => next.sent('aibot_subscribe').length === 1, 'the restarted connection subscribed')
    pushTextFrame(next, 'msg_stop_race_b', 'evt-stop-race-b')
    await waitFor(() => received.includes('msg_stop_race_b'), 'the new frame was admitted')
    await waitFor(() => client.pendingIntake === 0, 'the new frame left the queue')
    assert.deepEqual(received, [firstMsgid, 'msg_stop_race_b'], 'no duplicate admission across the restart')
    assert.equal(client.intakeRetryArmed, false, 'no retry timer after a clean admission')
    assert.equal(bot.status, Status.ONLINE)
  } finally {
    await booted.ctx.fiber.dispose()
  }
})

test('a failed admission under a superseded generation exits without arming the retry timer', async () => {
  const booted = await boot()
  try {
    const bot = booted.bot
    const client = bot.adapter
    assert.ok(client !== undefined)

    let releaseFirst: () => void = () => {}
    const firstSettled = new Promise<void>(resolve => { releaseFirst = resolve })
    const decodeEvent = bot.decodeEvent.bind(bot)
    const firstMsgid = 'msg_stop_race_fail'
    bot.decodeEvent = async (frame: WecomCallbackFrame, now?: number): Promise<Session[]> => {
      const sessions = await decodeEvent(frame, now)
      if (msgidOf(frame) === firstMsgid) await firstSettled
      return sessions
    }
    bot.receive = async (): Promise<void> => {
      throw new Error('the parked admission fails after the stop')
    }

    pushTextFrame(booted.platforms[0]!, firstMsgid, 'evt-stop-race-fail')
    await waitFor(() => bot.decodedFrames.length === 1, 'the gated decode started')

    const stopping = client.stop()
    releaseFirst()
    await stopping
    assert.equal(client.pendingIntake, 0, 'stop() cleared the queue')
    assert.equal(client.intakeRetryArmed, false, 'the superseded failure armed no retry timer')

    // The retryInterval passes with no timer: a restart admits a fresh frame cleanly and the failed frame is
    // not retried past the stop.
    await new Promise(resolve => setTimeout(resolve, 3 * testConfig().ws.retryInterval))
    assert.equal(bot.decodedFrames.length, 1, 'no retry attempt happened after the stop')
    await client.start()
    const next = booted.platforms.at(-1)
    assert.ok(next !== undefined && next !== booted.platforms[0])
    await waitFor(() => next.sent('aibot_subscribe').length === 1, 'the restarted connection subscribed')
    const received: string[] = []
    bot.receive = async (session: Session): Promise<void> => {
      const id = session.message?.id
      if (id !== undefined) received.push(id)
    }
    pushTextFrame(next, 'msg_stop_race_next', 'evt-stop-race-next')
    await waitFor(() => client.pendingIntake === 0, 'the post-restart frame was admitted')
    assert.deepEqual(received, ['msg_stop_race_next'])
  } finally {
    await booted.ctx.fiber.dispose()
  }
})
