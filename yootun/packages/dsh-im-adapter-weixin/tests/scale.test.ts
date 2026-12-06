/**
 * 多 bot 规模压测（工单 M4）：一个进程内 Context 同时挂载 `WX_SCALE_BOTS`
 * 个微信 bot（默认 50，贴近真实部署的注册表动态挂载形态），每个 bot 推送
 * `WX_SCALE_MSGS` 条文本消息（默认 20）。断言：无消息丢失（每 bot 恰好收到
 * 自己的 20 条）、无跨 bot 串扰（每条消息由自己的 bot 接收、其余 bot 零接收）、
 * 长轮询并发峰值等于 bot 数（每 bot 一个在途同步）、收消息不建发送 gate、
 * 每 bot 一次回复后 gate 数为 1（不随消息数增长）。记录内存增量、句柄计数、
 * 长轮询并发峰值与总耗时——放大运行（`WX_SCALE_BOTS=50 WX_SCALE_MSGS=20`
 * 或更大）的观测值进交付报告与 README「规模」一节；默认规模秒级完成，与放
 * 大运行覆盖同一组断言。另含 `SendGate` 的规模与回收用例：假时钟下大量用户
 * 的空闲 gate 在下一次新建时全部回收，gate 数不随历史用户总数增长。
 * 运行：`pnpm --filter @yootun/cordis-plugin-im-adapter-weixin test`；
 * 放大运行：`WX_SCALE_BOTS=50 WX_SCALE_MSGS=20 node --test tests/scale.test.ts`。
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
import { SendGate } from '../src/send.ts'
import { FakeWeixinPlatform } from './support/fake-weixin-platform.ts'

/** Bot count of the scale run (`WX_SCALE_BOTS`), 50 by default. */
const scaleBots = positiveIntEnv('WX_SCALE_BOTS', 50)

/** Inbound messages per bot (`WX_SCALE_MSGS`), 20 by default. */
const scaleMessages = positiveIntEnv('WX_SCALE_MSGS', 20)

/** Poll a predicate until it holds or the budget runs out; the budget scales with the run size. */
async function waitFor(check: () => boolean, what: string, timeoutMs = 30_000 + scaleBots * scaleMessages * 10): Promise<void> {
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

/** Configuration of one scale bot; only botId, token and ownerId differ between bots. */
function scaleConfig(index: number, stateDir: string): WeixinConfig {
  return Config({
    botId: `ilink_bot_${index}`,
    token: `token-${index}`,
    baseUrl: WEIXIN_DEFAULT_BASE_URL,
    ownerId: `user_b${index}`,
    botAgent: 'DeepSeekHarness/1.1.0',
    admit: { ownerOnly: true, allowFrom: [] },
    poll: {
      requestTimeoutMs: 35_000, startRetryDelaysMs: [10, 20], failureBackoffBaseMs: 20, failureBackoffMaxMs: 200,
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

/** One inbound text message for bot `index`, message `seq`, shaped as the wire carries it. */
function scaleMessage(index: number, seq: number): Record<string, unknown> {
  return {
    message_id: `msg_b${index}_${seq}`,
    from_user_id: `user_b${index}`,
    message_type: 1,
    item_list: [{ type: 1, text_item: { text: `bot ${index} 的第 ${seq} 条` } }],
    context_token: `ctx_b${index}_${seq}`,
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

test(`a context carrying ${scaleBots} bots delivers every message to its own bot without loss or cross-talk`, async () => {
  const platform = new FakeWeixinPlatform()
  platform.pollHangMs = 10
  const root = await mkdtemp(join(tmpdir(), 'yootun-weixin-scale-'))
  const ctx = new Context()
  await ctx.plugin(Http)
  await ctx.plugin(Satori)
  platform.install(ctx)
  // 接收观测：bot id（session.bot.id，形如 weixin:ilink_bot_<i>）与消息 id。
  const received: { botId: string; messageId: string }[] = []
  ctx.on('message', (session: Session) => {
    const id = session.event.message?.id
    if (id !== undefined) received.push({ botId: session.bot.id, messageId: id })
  })
  const memBefore = process.memoryUsage()
  const handlesBefore = resourceTally()
  const totalHandlesBefore = process.getActiveResourcesInfo().length
  const startedAt = Date.now()
  try {
    // 挂载全部 bot（真实形态：一个进程、注册表动态挂载、每 bot 一份状态文件）。
    const bots: WeixinBot[] = []
    for (let index = 0; index < scaleBots; index += 1) {
      await ctx.plugin(WeixinBot, scaleConfig(index, root))
    }
    for (const candidate of ctx.bots) {
      if (candidate instanceof WeixinBot) bots.push(candidate)
    }
    assert.equal(bots.length, scaleBots, 'every configured bot mounted')
    await waitFor(() => bots.every(bot => bot.status === Status.ONLINE), `all ${scaleBots} bots online`)

    // 每个 bot 推 20 条消息：下轮同步一次取整批。
    for (let index = 0; index < scaleBots; index += 1) {
      for (let seq = 1; seq <= scaleMessages; seq += 1) {
        platform.push(scaleMessage(index, seq), `token-${index}`)
      }
    }
    const totalMessages = scaleBots * scaleMessages
    await waitFor(() => received.length === totalMessages, `all ${totalMessages} messages received`)

    // 无丢失：每 bot 恰好收到自己的 20 条，消息 id 齐全。
    const byBot = new Map<string, string[]>()
    for (const entry of received) {
      const ids = byBot.get(entry.botId) ?? []
      ids.push(entry.messageId)
      byBot.set(entry.botId, ids)
    }
    assert.equal(byBot.size, scaleBots, 'every bot received messages')
    for (let index = 0; index < scaleBots; index += 1) {
      const ids = byBot.get(`weixin:ilink_bot_${index}`)
      assert.ok(ids !== undefined, `bot ${index} received its messages`)
      assert.equal(ids.length, scaleMessages, `bot ${index} received exactly ${scaleMessages} messages (no loss)`)
      for (let seq = 1; seq <= scaleMessages; seq += 1) {
        assert.ok(ids.includes(`msg_b${index}_${seq}`), `bot ${index} received its message ${seq}`)
      }
    }

    // 无跨 bot 串扰：每条消息都由自己的 bot 接收（message_id 编码了 bot 序号）。
    for (const entry of received) {
      const expected = `weixin:ilink_bot_${entry.messageId.slice('msg_b'.length).replace(/_\d+$/u, '')}`
      assert.equal(entry.botId, expected, `message ${entry.messageId} was received by its own bot`)
    }

    // 长轮询并发峰值等于 bot 数：每 bot 一个在途同步，无共享瓶颈。先等信号
    // 成立（全部 bot 的空批 hang 同时挂着）再断言。
    await waitFor(() => platform.maxLongPollsInFlight === scaleBots, 'every bot holds one in-flight long poll')
    assert.equal(platform.maxLongPollsInFlight, scaleBots,
      `the long-poll concurrency peaked at the bot count: ${platform.maxLongPollsInFlight}`)

    // SendGate 实例数：收消息不建 gate；每 bot 一次回复建一个 gate（每用户一个）。
    for (const bot of bots) assert.equal(bot.sendGate.gateCount, 0, 'receiving builds no gate')
    for (const bot of bots) {
      const index = Number(bot.config.botId.replace('ilink_bot_', ''))
      const part = await bot.sendPayload(
        { kind: 'text', text: `bot ${index} 的回复` },
        { chat: { id: `user:user_b${index}`, type: 'direct' } },
        { index: 0, options: {}, previous: [] },
      )
      assert.match(part.id, /^yootun-weixin-/u)
    }
    await waitFor(() => platform.sends.length === scaleBots, 'every reply reached the platform')
    for (let index = 0; index < scaleBots; index += 1) {
      const send = platform.sends.find(entry => entry.toUserId === `user_b${index}`)
      assert.ok(send !== undefined, `bot ${index}'s reply reached the platform`)
      assert.equal(send.contextToken, `ctx_b${index}_${scaleMessages}`,
        'the reply carried the context token of the last message in the batch (seq-monotonic retention)')
    }
    for (const bot of bots) assert.equal(bot.sendGate.gateCount, 1, 'one user, one gate; the count does not grow with messages')

    // 停止全部 bot：每 bot 发出 notifystop、落回 OFFLINE。
    await Promise.all(bots.map(bot => bot.stop()))
    assert.equal(platform.notices.notifyStop, scaleBots, 'every bot sent its stop notice')
    for (const bot of bots) assert.equal(bot.status, Status.OFFLINE)

    // 规模观测值（放大运行的数据进交付报告与 README；默认规模同样记录）。
    const memAfter = process.memoryUsage()
    const handlesAfter = resourceTally()
    const totalHandlesAfter = process.getActiveResourcesInfo().length
    const elapsedMs = Date.now() - startedAt
    const observation = {
      bots: scaleBots,
      messagesPerBot: scaleMessages,
      heapUsedBeforeMiB: roundMiB(memBefore.heapUsed),
      heapUsedAfterMiB: roundMiB(memAfter.heapUsed),
      heapUsedDeltaMiB: roundMiB(memAfter.heapUsed - memBefore.heapUsed),
      rssAfterMiB: roundMiB(memAfter.rss),
      handlesBefore: totalHandlesBefore,
      handlesBeforeTally: handlesBefore,
      handlesAfter: totalHandlesAfter,
      handlesAfterTally: handlesAfter,
      maxLongPollsInFlight: platform.maxLongPollsInFlight,
      elapsedMs,
    }
    console.log('weixin scale observation:', JSON.stringify(observation))
  } finally {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('SendGate keeps one gate per live user and reclaims every idle gate on the next creation', async () => {
  // 假时钟：200 个用户并发入队（同一同步段内各 gate 都有排队任务，sweep 不
  // 会在「令牌只差一个」的 gate 上运行）；令牌桶初满，全部任务立即执行，完成
  // 后各差一个令牌（时钟未动，没有回填）→ 200 个 gate 同时存在。之后一次前
  // 拨两分钟——全部令牌回填、队列空——下一次新建 gate 触发回收，全掉。
  let now = 1_765_000_000_000
  const clock = (): number => now
  const gate = new SendGate({ perMinute: 8, perHour: 100, maxQueued: 256, queueTimeoutMs: 60_000 }, clock)
  const sends: Promise<unknown>[] = []
  for (let user = 0; user < 200; user += 1) {
    sends.push(gate.run(`user_${user}`, async () => {}))
  }
  await Promise.all(sends)
  assert.equal(gate.gateCount, 200, 'one gate per user the run touched')
  now += 2 * 60_000
  await gate.run('user_new', async () => {})
  assert.equal(gate.gateCount, 1, 'the idle gates were reclaimed on the next creation; only the new gate remains')
})

/** Megabytes with one decimal. */
function roundMiB(bytes: number): number {
  return Math.round(bytes / (1024 * 1024) * 10) / 10
}
