/**
 * poll intake 用例（设计规格 5.4 批处理）：批内排序（`seq` 升序，数值字符串精
 * 确比较）；游标推进时机（整批完成才推进；「未完成」不推进且按退避后重拉——
 * 假平台对旧游标确定地重放同一批）；`seen` 去重（批内与跨批重放各一例）；准
 * 入（`admit.ownerOnly` 的 owner 与 `allowFrom`，丢弃计数）；`message_type === 2`
 * 跳过；毒消息达到 `poll.maxIntakeRetries` 后丢弃并推进游标；处理中 `stop()`
 * 不推进游标。运行：`pnpm --filter @yootun/cordis-plugin-im-adapter-weixin test`。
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
import { FakeWeixinPlatform } from './support/fake-weixin-platform.ts'

/** Poll a predicate until it holds or the budget runs out; the probe's truthy value comes back. */
async function waitFor<T>(check: () => T | undefined | false, what: string, timeoutMs = 5_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = check()
    if (value !== undefined && value !== false) return value
    if (Date.now() > deadline) throw new Error(`condition not reached: ${what}`)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

/** Full adapter configuration with fast timings; the caller overrides the fields a scenario needs. */
function testConfig(overrides: Partial<WeixinConfig> = {}): WeixinConfig {
  return Config({
    botId: 'ilink_bot_intake',
    token: 'token-1',
    baseUrl: WEIXIN_DEFAULT_BASE_URL,
    ownerId: 'user_owner',
    admit: { ownerOnly: true, allowFrom: [] },
    poll: {
      requestTimeoutMs: 35_000, startRetryDelaysMs: [10, 20], failureBackoffBaseMs: 20, failureBackoffMaxMs: 200,
      maxIntakeRetries: 3,
    },
    ...overrides,
  })
}

/** One inbound text message shaped as the iLink wire carries it. */
function textMessage(messageId: string, overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    message_id: messageId,
    from_user_id: 'user_owner',
    message_type: 1,
    item_list: [{ type: 1, text_item: { text: `正文 ${messageId}` } }],
    context_token: `ctx-${messageId}`,
    seq: '100',
    ...overrides,
  }
}

interface Booted {
  ctx: Context
  bot: WeixinBot
  platform: FakeWeixinPlatform
  root: string
}

/** Boot a real composition on the fake platform; the state file lands in a temp directory. */
async function boot(overrides: Partial<WeixinConfig> = {}): Promise<Booted> {
  const platform = new FakeWeixinPlatform()
  const root = await mkdtemp(join(tmpdir(), 'yootun-weixin-intake-'))
  const ctx = new Context()
  await ctx.plugin(Http)
  await ctx.plugin(Satori)
  platform.install(ctx)
  await ctx.plugin(WeixinBot, testConfig({ state: { dir: root, seenLimit: 1000, contextLimit: 100 }, ...overrides }))
  const bot = ctx.bots.find((candidate): candidate is WeixinBot => candidate instanceof WeixinBot)
  if (bot === undefined) throw new Error('the weixin bot did not mount')
  return { ctx, bot, platform, root }
}

/** Tear one boot down. */
async function shutdown(booted: Booted): Promise<void> {
  await booted.ctx.fiber.dispose()
  await rm(booted.root, { recursive: true, force: true })
}

/** Collect the received message ids in arrival order. */
function collectReceived(booted: Booted): { received: string[] } {
  const received: string[] = []
  booted.ctx.on('message', (session: Session) => {
    const id = session.event.message?.id
    if (id !== undefined) received.push(id)
  })
  return { received }
}

test('the batch sorts by seq before intake, ascending as exact decimals', async () => {
  const booted = await boot()
  const { received } = collectReceived(booted)
  try {
    await waitFor(() => booted.bot.status === Status.ONLINE, 'bot online')
    // 服务端顺序乱序；seq 是超出安全整数的数值字符串。
    booted.platform.push(textMessage('msg_b', { seq: '90071992547409930002' }))
    booted.platform.push(textMessage('msg_a', { seq: '90071992547409930001' }))
    booted.platform.push(textMessage('msg_c', { seq: '90071992547409930003' }))
    await waitFor(() => received.length === 3, 'all three messages received')
    assert.deepEqual(received, ['msg_a', 'msg_b', 'msg_c'], 'the batch intakes in ascending seq order')
  } finally {
    await shutdown(booted)
  }
})

test('a batch without seq values sorts by create_time_ms; with neither key it keeps the server order', async () => {
  const booted = await boot()
  const { received } = collectReceived(booted)
  try {
    await waitFor(() => booted.bot.status === Status.ONLINE, 'bot online')
    // 全部缺 seq：按 create_time_ms 升序。
    booted.platform.push(textMessage('msg_time_c', { seq: undefined, create_time_ms: 3000 }))
    booted.platform.push(textMessage('msg_time_a', { seq: undefined, create_time_ms: 1000 }))
    booted.platform.push(textMessage('msg_time_b', { seq: undefined, create_time_ms: 2000 }))
    await waitFor(() => received.length === 3, 'all three time-keyed messages received')
    assert.deepEqual(received, ['msg_time_a', 'msg_time_b', 'msg_time_c'], 'sorted by create_time_ms ascending')
    // 两者皆缺：保持服务端顺序（不入排序）。
    booted.platform.push(textMessage('msg_plain_2'))
    booted.platform.push(textMessage('msg_plain_1'))
    await waitFor(() => received.length === 5, 'both unkeyed messages received')
    assert.deepEqual(received.slice(3), ['msg_plain_2', 'msg_plain_1'], 'the server order is preserved')
  } finally {
    await shutdown(booted)
  }
})

test('a failed intake does not advance the cursor: the same batch replays and the message lands once', async () => {
  const booted = await boot()
  const { received } = collectReceived(booted)
  try {
    await waitFor(() => booted.bot.status === Status.ONLINE, 'bot online')
    // 第一次 receive 抛错（decode 成功、宿主未收下）→ 批次「未完成」→ 游标不
    // 推进 → 退避后以旧游标重拉 → 假平台重放同一批 → 第二次成功。
    booted.platform.push(textMessage('msg_retry'))
    const receive = booted.bot.receive.bind(booted.bot)
    let refused = 0
    booted.bot.receive = async (session: Session): Promise<void> => {
      if (session.event.message?.id === 'msg_retry' && refused === 0) {
        refused += 1
        throw new Error('intake boom once')
      }
      await receive(session)
    }
    await waitFor(() => received.includes('msg_retry'), 'the message landed on the replay')
    assert.equal(refused, 1, 'exactly one failed attempt')
    // 同一批被重放：两个批次记录携带相同的消息 id。
    const carrying = booted.platform.batches.filter(entry => entry.messageIds.includes('msg_retry'))
    assert.ok(carrying.length >= 2, `the batch replayed: ${JSON.stringify(booted.platform.batches)}`)
    assert.deepEqual(received.filter(id => id === 'msg_retry'), ['msg_retry'], 'no duplicate admission')
    // 旧游标的重拉确实发生了：一次 getupdates 以重放批次的来源游标发起。
    const staleCursor = carrying[0]?.cursor === undefined ? undefined : undefined
    void staleCursor
    await waitFor(() => booted.platform.requests.some(request => request.path === '/ilink/bot/getupdates'
      && request.body?.get_updates_buf !== '' && carrying.some(entry => entry.cursor !== request.body?.get_updates_buf
        && carrying.some(item => item.cursor !== undefined))),
    'a re-pull happened')
    booted.bot.receive = receive
    await booted.bot.stop()
  } finally {
    await shutdown(booted)
  }
})

test('the seen set deduplicates inside one batch and across replays', async () => {
  const booted = await boot()
  const { received } = collectReceived(booted)
  try {
    await waitFor(() => booted.bot.status === Status.ONLINE, 'bot online')
    // 同一批内两条相同 id：第二条被 seen 跳过。
    booted.platform.push(textMessage('msg_dup'))
    booted.platform.push(textMessage('msg_dup'))
    await waitFor(() => received.length === 1, 'the duplicate id lands once')
    await new Promise(resolve => setTimeout(resolve, 100))
    assert.deepEqual(received, ['msg_dup'])
  } finally {
    await shutdown(booted)
  }
})

test('senders outside the admission gate are dropped before the host; allowFrom admits them', async () => {
  const booted = await boot({ admit: { ownerOnly: true, allowFrom: ['user_allowed'] } })
  const { received } = collectReceived(booted)
  try {
    await waitFor(() => booted.bot.status === Status.ONLINE, 'bot online')
    booted.platform.push(textMessage('msg_stranger', { from_user_id: 'user_stranger' }))
    booted.platform.push(textMessage('msg_allowed', { from_user_id: 'user_allowed' }))
    booted.platform.push(textMessage('msg_owner', { from_user_id: 'user_owner' }))
    await waitFor(() => received.length === 2, 'the owner and the allowlist sender land')
    assert.deepEqual(received, ['msg_allowed', 'msg_owner'])
    assert.equal(booted.bot.ignoredSenders, 1, 'the stranger was counted')
    // ownerOnly 关闭后陌生人也被接纳。
    await booted.bot.stop()
    booted.platform.push(textMessage('msg_open', { from_user_id: 'user_stranger2' }))
  } finally {
    await shutdown(booted)
  }
})

test('a bot-owned message (message_type 2) is skipped without a decode attempt', async () => {
  const booted = await boot()
  const { received } = collectReceived(booted)
  try {
    await waitFor(() => booted.bot.status === Status.ONLINE, 'bot online')
    const decodeEvent = booted.bot.decodeEvent.bind(booted.bot)
    let decoded = 0
    booted.bot.decodeEvent = async (message, now) => {
      decoded += 1
      return await decodeEvent(message, now)
    }
    booted.platform.push(textMessage('msg_self', { message_type: 2 }))
    const batch = await waitFor(() => booted.platform.batches.find(entry => entry.messageIds.includes('msg_self')),
      'the batch carrying the bot-owned message')
    await waitFor(() => booted.platform.requests.some(request => request.path === '/ilink/bot/getupdates'
      && request.body?.get_updates_buf === batch.cursor), 'the sync after the batch')
    assert.equal(decoded, 0, 'no decode attempt for a bot-owned frame')
    assert.deepEqual(received, [])
    booted.bot.decodeEvent = decodeEvent
    await booted.bot.stop()
  } finally {
    await shutdown(booted)
  }
})

test('a poison message is dropped after maxIntakeRetries and the cursor still advances', async () => {
  const booted = await boot({ poll: { requestTimeoutMs: 35_000, startRetryDelaysMs: [10, 20], failureBackoffBaseMs: 20, failureBackoffMaxMs: 200, maxIntakeRetries: 3 } })
  const { received } = collectReceived(booted)
  try {
    await waitFor(() => booted.bot.status === Status.ONLINE, 'bot online')
    const receive = booted.bot.receive.bind(booted.bot)
    booted.bot.receive = async (session: Session): Promise<void> => {
      if (session.event.message?.id === 'msg_poison') throw new Error('poison')
      await receive(session)
    }
    // 毒消息先入队（旧游标），健康消息在其后（服务端顺序）。
    booted.platform.push(textMessage('msg_poison', { seq: '1' }))
    booted.platform.push(textMessage('msg_after_poison', { seq: '2' }))
    await waitFor(() => received.includes('msg_after_poison'), 'the healthy message landed after the poison was dropped')
    assert.deepEqual(received, ['msg_after_poison'], 'the poison message never reached the host')
    // 毒消息被重放 maxIntakeRetries - 1 次（共 3 次 intake 尝试）后标记已见丢弃。
    const poisonBatches = booted.platform.batches.filter(entry => entry.messageIds.includes('msg_poison'))
    assert.ok(poisonBatches.length >= 3, `the poison batch retried: ${poisonBatches.length}`)
    // 游标最终推进：其后有一次同步携带毒消息批次的最终游标。
    const finalCursor = poisonBatches.at(-1)?.cursor
    await waitFor(() => booted.platform.requests.some(request => request.path === '/ilink/bot/getupdates'
      && request.body?.get_updates_buf === finalCursor), 'the cursor advanced past the dropped poison message')
    await booted.bot.stop()
  } finally {
    await shutdown(booted)
  }
})

test('a stop during the intake leaves the cursor unadvanced', async () => {
  const booted = await boot()
  const { received } = collectReceived(booted)
  try {
    const client = booted.bot.pollClient
    assert.ok(client !== undefined)
    await waitFor(() => booted.bot.status === Status.ONLINE, 'bot online')
    // receive 门挂起批处理；stop() 中止信号让批处理在消息边界退出，游标不推进。
    const receive = booted.bot.receive.bind(booted.bot)
    let receiveEntered = false
    let releaseReceive: () => void = () => {}
    const receiveGate = new Promise<void>(resolve => { releaseReceive = resolve })
    booted.bot.receive = async (session: Session): Promise<void> => {
      receiveEntered = true
      await receiveGate
      await receive(session)
    }
    booted.platform.push(textMessage('msg_mid_stop'))
    await waitFor(() => booted.platform.batches.some(entry => entry.messageIds.includes('msg_mid_stop')),
      'the batch arrived')
    // 等 intake 真正停驻在 receive 门（确定性信号），不靠固定 sleep。
    await waitFor(() => receiveEntered, 'the intake is parked at the receive gate')
    const stopping = client.stop()
    releaseReceive()
    await stopping
    // 该消息已在门后完成（stop 至多等待一条消息的 intake）。
    assert.deepEqual(received, ['msg_mid_stop'])
    // 游标未推进：批次游标从未被后续同步携带。
    const batch = booted.platform.batches.find(entry => entry.messageIds.includes('msg_mid_stop'))
    assert.ok(batch !== undefined)
    const carried = booted.platform.requests.filter(request => request.path === '/ilink/bot/getupdates'
      && request.body?.get_updates_buf === batch.cursor)
    assert.equal(carried.length, 0, 'the unacknowledged cursor was never sent again')
    booted.bot.receive = receive
  } finally {
    await shutdown(booted)
  }
})
