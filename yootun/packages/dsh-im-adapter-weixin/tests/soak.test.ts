/**
 * 单 bot 长稳（工单 M4）：一个 bot 持续运行，假平台按周期轮换注入网络错误、
 * 超时（挂起到适配器自己的超时档）与业务拒绝（`-2`），每轮注入间隙推送一条
 * 消息。断言：每次注入后恢复在线、游标单调推进（getupdates 请求携带的游标
 * 序列不回退，最终游标前进）、全程无未处理拒绝、注入不丢消息（每条推送都被
 * 接收恰好一次）；`stop()` 后活跃句柄回落（在途长轮询与超时定时器收干净）。
 * 记录内存起点与终点、注入次数、恢复次数、推送与接收数、总耗时——放大运行
 * （`WX_SOAK_MS=1800000`）的观测值进交付报告与 README「规模」一节。默认短跑
 * 数秒，与放大运行覆盖同一组断言。
 * 运行：`pnpm --filter @yootun/cordis-plugin-im-adapter-weixin test`；
 * 放大运行：`WX_SOAK_MS=1800000 WX_SOAK_MAX_MESSAGES=2000 WX_SOAK_INJECT_EVERY_MS=2000 node --test tests/soak.test.ts`
 * （纯注入阶段每 2 秒注入一次，贴近真实平台的偶发故障形态；该间隔也是每轮
 * 的真实任务让出，见 `WX_SOAK_INJECT_EVERY_MS` 的注释）。
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import Http from '@deepseek-ai/cordis-plugin-http'
import { Satori, Status, type Session } from '@deepseek-ai/cordis-plugin-im-core'
import WeixinBot from '../src/index.ts'
import { Config, WEIXIN_DEFAULT_BASE_URL, type WeixinConfig } from '../src/config.ts'
import { FakeWeixinPlatform, type FakeWeixinRequest } from './support/fake-weixin-platform.ts'

/** Soak duration in milliseconds (`WX_SOAK_MS`); the default short run is 5 s. */
const soakMs = positiveIntEnv('WX_SOAK_MS', 5_000)

/**
 * Cap on pushed messages (`WX_SOAK_MAX_MESSAGES`); after the cap, the run only
 * injects failures. The default 20 is below what the 5 s default run pushes
 * (about 40), so the default run always reaches the inject-only phase.
 */
const maxMessages = positiveIntEnv('WX_SOAK_MAX_MESSAGES', 20)

/**
 * Injection interval of the inject-only phase (`WX_SOAK_INJECT_EVERY_MS`), in
 * milliseconds; the default short run injects about 15 times in this phase. A
 * scaled run should raise it (e.g. 2000): a real platform's transport failures
 * are occasional, and each interval is also the loop's real task yield —
 * without it, the two `waitFor`
 * checks are both already satisfied in this phase, the loop never waits on a
 * timer, the event loop starves, the adapter's requests never get to run, and
 * every round still enqueues one more unconsumed scripted failure until
 * {@linkcode FakeWeixinPlatform.failNext} throws at its cap.
 */
const injectEveryMs = positiveIntEnv('WX_SOAK_INJECT_EVERY_MS', 100)

/** The failure shapes the soak rotates through (network error, adapter-timeout hang, business refusal). */
const failureKinds = [
  { endpoint: 'getupdates', kind: 'network-error' },
  { endpoint: 'getupdates', kind: 'timeout' },
  { endpoint: 'getupdates', kind: 'business', code: -2, field: 'ret' },
] as const

/** Poll a predicate until it holds or the budget runs out; the budget scales with the soak duration. */
async function waitFor(check: () => boolean, what: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`condition not reached: ${what}`)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

/** One positive-integer environment override, or the default when absent or malformed. */
function positiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return fallback
  const value = Number(raw)
  return Number.isSafeInteger(value) && value >= 1 ? value : fallback
}

/** Soak configuration: the timeout tier and the back-off schedule are fast, everything else is stock. */
function soakConfig(stateDir: string): WeixinConfig {
  return Config({
    botId: 'ilink_bot_soak',
    token: 'token-soak',
    baseUrl: WEIXIN_DEFAULT_BASE_URL,
    ownerId: 'user_soak',
    botAgent: 'DeepSeekHarness/1.1.0',
    admit: { ownerOnly: true, allowFrom: [] },
    poll: {
      requestTimeoutMs: 300, startRetryDelaysMs: [10, 20], failureBackoffBaseMs: 20, failureBackoffMaxMs: 200,
      maxIntakeRetries: 5,
    },
    send: {
      requestTimeoutMs: 5_000, rate: { perMinute: 8, perHour: 100, maxQueued: 16, queueTimeoutMs: 60_000 },
      networkRetryDelaysMs: [10, 20],
    },
    media: { maxUploadBytes: 20 * 1024 * 1024, maxInboundBytes: 50 * 1024 * 1024, uploadIdleTimeoutMs: 60_000, uploadRetries: 3, inboundTtlMs: 1_800_000 },
    typing: { enabled: true, keepaliveMs: 5000, retryDelayMs: 60_000 },
    state: { dir: stateDir, seenLimit: 1000, contextLimit: 100 },
  })
}

/** One inbound text message of the soak, shaped as the wire carries it. */
function soakMessage(seq: number): Record<string, unknown> {
  return {
    message_id: `msg_soak_${seq}`,
    from_user_id: 'user_soak',
    message_type: 1,
    item_list: [{ type: 1, text_item: { text: `长稳第 ${seq} 条` } }],
    context_token: `ctx_soak_${seq}`,
    create_time_ms: 1_765_000_000_000 + seq,
    seq: String(seq),
  }
}

/** Tally of one resource snapshot, e.g. `{ Timeout: 4, TCPSocketWrap: 2 }`. */
function resourceTally(): Record<string, number> {
  const tally: Record<string, number> = {}
  for (const name of process.getActiveResourcesInfo()) {
    tally[name] = (tally[name] ?? 0) + 1
  }
  return tally
}

/** The numeric ordinal of one fake cursor (`cursor-N`); the empty cursor is 0. */
function cursorOrdinal(cursor: unknown): number {
  return typeof cursor === 'string' && cursor.startsWith('cursor-') ? Number(cursor.slice('cursor-'.length)) : 0
}

/** Every recorded `getupdates` request of the run, in order. */
function syncRequests(platform: FakeWeixinPlatform): FakeWeixinRequest[] {
  return platform.requests.filter(request => request.path === '/ilink/bot/getupdates')
}

test('one bot survives a rotating failure soak: recovers online, the cursor only moves forward, nothing leaks', async () => {
  const platform = new FakeWeixinPlatform()
  platform.pollHangMs = 10
  const root = await mkdtemp(join(tmpdir(), 'yootun-weixin-soak-'))
  const ctx = new Context()
  await ctx.plugin(Http)
  await ctx.plugin(Satori)
  platform.install(ctx)
  await ctx.plugin(WeixinBot, soakConfig(root))
  const bot = ctx.bots.find((candidate): candidate is WeixinBot => candidate instanceof WeixinBot)
  if (bot === undefined) throw new Error('the weixin bot did not mount')
  const received: string[] = []
  ctx.on('message', (session: Session) => {
    const id = session.event.message?.id
    if (id !== undefined) received.push(id)
  })
  const rejections: unknown[] = []
  const onRejection = (reason: unknown): void => { rejections.push(reason) }
  process.on('unhandledRejection', onRejection)
  const memBefore = process.memoryUsage()
  const startedAt = Date.now()
  try {
    await waitFor(() => bot.status === Status.ONLINE, 'bot online')
    const deadline = startedAt + soakMs
    let pushed = 0
    let injections = 0
    let recoveries = 0
    // 主循环：注入 → 推送（或纯注入间隔）→ 等恢复在线 → 等消息到达。等待确
    // 定性信号，不猜时长。推送阶段每轮有真实的接收确认等待（宏任务让出）；
    // 纯注入阶段的让出是下面这个固定间隔——两个 waitFor 此时都已满足，没有
    // 真实等待时事件循环会被紧密循环饿死（见 WX_SOAK_INJECT_EVERY_MS 的注释）。
    while (Date.now() < deadline) {
      const failure = failureKinds[injections % failureKinds.length]
      if (failure !== undefined) platform.failNext({ ...failure })
      injections += 1
      if (pushed < maxMessages) {
        pushed += 1
        platform.push(soakMessage(pushed), 'token-soak')
      } else {
        await new Promise(resolve => setTimeout(resolve, injectEveryMs))
      }
      // 注入把循环打进 RECONNECT（或超时归空批不置 RECONNECT）；恢复在线是
      // 每轮的确定性收尾信号。
      await waitFor(() => bot.status === Status.ONLINE, `online after injection ${injections}`)
      recoveries += 1
      if (pushed > 0) {
        await waitFor(() => received.length === pushed, `message ${pushed} received after injection ${injections}`)
      }
    }
    // 停止前不再注入：最后一次同步干净完成后停。等待确定性信号（一个长轮询
    // 在途 hang）后读运行中句柄数；stop 后等在途数归零再读回落值。
    await waitFor(() => received.length === pushed, 'all pushed messages received')
    await waitFor(() => platform.longPollsInFlight === 1, 'one long poll in flight before the stop')
    const handlesRunning = process.getActiveResourcesInfo().length
    const tallyRunning = resourceTally()
    await bot.stop()
    assert.equal(bot.status, Status.OFFLINE)
    assert.equal(platform.notices.notifyStop, 1, 'the stop notice went out')
    assert.equal(platform.longPollsInFlight, 0, 'no long poll survives the stop')

    // 游标单调：全部同步请求携带的游标序号不回退，最终游标前进（批完成后才
    // 推进的确定性表现）。
    const ordinals = syncRequests(platform).map(request => cursorOrdinal(request.body?.get_updates_buf))
    assert.ok(ordinals.length > injections, `the loop synced through the soak: ${ordinals.length} syncs`)
    for (let index = 1; index < ordinals.length; index += 1) {
      const now = ordinals[index] ?? 0
      const before = ordinals[index - 1] ?? 0
      assert.ok(now >= before,
        `the cursor never stepped back: request ${index} carried ${now} after ${before}`)
    }
    const finalOrdinal = ordinals.at(-1) ?? 0
    assert.ok(finalOrdinal > 0, 'the cursor advanced past the empty start')

    // 注入不丢消息：每条推送恰好接收一次。
    assert.equal(received.length, pushed, `every pushed message was received exactly once (${pushed} of ${pushed})`)
    const unique = new Set(received)
    assert.equal(unique.size, received.length, 'no message was received twice')
    for (let seq = 1; seq <= pushed; seq += 1) assert.ok(unique.has(`msg_soak_${seq}`), `message ${seq} arrived`)

    // 全程无未处理拒绝（给在途收尾留一个微任务窗口后断言）。
    await new Promise(resolve => setTimeout(resolve, 100))
    assert.deepEqual(rejections, [], 'no unhandled rejection escaped during the soak')

    // stop() 后活跃句柄回落：在途长轮询的等待定时器与请求超时定时器收干净。
    const handlesAfter = process.getActiveResourcesInfo().length
    const tallyAfter = resourceTally()
    assert.ok(handlesAfter < handlesRunning,
      `the active handles fell back after stop(): ${handlesAfter} < ${handlesRunning}`)
    const memAfter = process.memoryUsage()
    const observation = {
      soakMs: Date.now() - startedAt,
      injectEveryMs,
      injections,
      recoveries,
      pushedMessages: pushed,
      receivedMessages: received.length,
      syncRequests: ordinals.length,
      finalCursorOrdinal: finalOrdinal,
      heapUsedBeforeMiB: Math.round(memBefore.heapUsed / (1024 * 1024) * 10) / 10,
      heapUsedAfterMiB: Math.round(memAfter.heapUsed / (1024 * 1024) * 10) / 10,
      rssAfterMiB: Math.round(memAfter.rss / (1024 * 1024) * 10) / 10,
      handlesRunningBeforeStop: handlesRunning,
      handlesRunningTally: tallyRunning,
      handlesAfterStop: handlesAfter,
      handlesAfterTally: tallyAfter,
    }
    console.log('weixin soak observation:', JSON.stringify(observation))
    console.log('WX_SOAK_COMPLETE')
  } finally {
    process.off('unhandledRejection', onRejection)
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})
