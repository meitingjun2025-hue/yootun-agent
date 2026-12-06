/**
 * poll 生命周期用例（设计规格 5.4）：握手成功；可重试错误按 `startRetryDelaysMs`
 * 重试后成功；`-14` → fatal（固定文案）且不进入循环；重试耗尽 → retryable；循
 * 环内失败置 RECONNECT 并按退避重试、恢复后 online 且计数清零；`stop()` 中止在
 * 途长轮询并发出 notifystop；`stop()` 后再 `start()` 不受旧循环干扰且无遗留定
 * 时器；循环内状态派发的监听器抛错不终止循环且无未处理拒绝；首批 intake 在
 * `stop()` 的等待范围内（首批同步带回的消息在 `start()` 返回前 intake）。运行：
 * `pnpm --filter @yootun/cordis-plugin-im-adapter-weixin test`。
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import Http from '@deepseek-ai/cordis-plugin-http'
import { PlatformError, Satori, Status, type Session } from '@deepseek-ai/cordis-plugin-im-core'
import WeixinBot from '../src/index.ts'
import { Config, WEIXIN_DEFAULT_BASE_URL, type WeixinConfig } from '../src/config.ts'
import { isStaleTokenError, WEIXIN_STALE_TOKEN_MESSAGE } from '../src/errors.ts'
import { FakeWeixinPlatform } from './support/fake-weixin-platform.ts'

/** Poll a predicate until it holds or the budget runs out. */
async function waitFor(check: () => boolean, what: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`condition not reached: ${what}`)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

/** Full adapter configuration with fast timings; the caller overrides the fields a scenario needs. */
function testConfig(overrides: Partial<WeixinConfig> = {}): WeixinConfig {
  return Config({
    botId: 'ilink_bot_poll',
    token: 'token-1',
    baseUrl: WEIXIN_DEFAULT_BASE_URL,
    ownerId: 'user_u1',
    poll: {
      requestTimeoutMs: 35_000, startRetryDelaysMs: [10, 20], failureBackoffBaseMs: 20, failureBackoffMaxMs: 200,
      maxIntakeRetries: 5,
    },
    ...overrides,
  })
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
  const root = await mkdtemp(join(tmpdir(), 'yootun-weixin-poll-'))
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

/** The started poll client of one bot. */
function clientOf(bot: WeixinBot): NonNullable<WeixinBot['pollClient']> {
  const client = bot.pollClient
  if (client === undefined) throw new Error('the poll client is not installed')
  return client
}

test('the handshake succeeds, the loop runs and the stop aborts the in-flight long poll with a notice', async () => {
  const booted = await boot()
  try {
    await waitFor(() => booted.bot.status === Status.ONLINE, 'bot online')
    const client = clientOf(booted.bot)
    assert.equal(client.running, true)
    // 长轮询在途（空批 hang 250ms）：stop() 中止它并发 notifystop。
    const syncsBefore = booted.platform.requests.filter(request => request.path === '/ilink/bot/getupdates').length
    assert.ok(syncsBefore > 0)
    await booted.bot.stop()
    assert.equal(booted.platform.notices.notifyStop, 1)
    assert.equal(client.running, false)
    assert.equal(booted.bot.status, Status.OFFLINE)
  } finally {
    await shutdown(booted)
  }
})

test('a retryable handshake failure retries per the delays and then succeeds', async () => {
  const booted = await boot()
  try {
    const client = clientOf(booted.bot)
    await waitFor(() => booted.bot.status === Status.ONLINE, 'the mount connected')
    await client.stop()
    // 一次可重试失败后按间隔重试成功（startRetryDelaysMs [10, 20]）：本次 start
    // 路径发出 2 次 notifyStart（失败 + 重试成功）。
    const noticesBefore = booted.platform.notices.notifyStart
    booted.platform.failNext({ endpoint: 'notifystart', kind: 'network-error' })
    await client.start()
    assert.equal(booted.platform.notices.notifyStart, noticesBefore + 2)
    assert.equal(client.running, true)
    assert.equal(booted.bot.status, Status.ONLINE)
    await client.stop()
  } finally {
    await shutdown(booted)
  }
})

test('a -14 handshake classifies fatal with the fixed sentence and never enters the loop', async () => {
  const booted = await boot()
  try {
    const client = clientOf(booted.bot)
    await waitFor(() => booted.bot.status === Status.ONLINE, 'the mount connected')
    await client.stop()
    booted.platform.expireToken()
    const syncsBefore = booted.platform.requests.filter(request => request.path === '/ilink/bot/getupdates').length
    await assert.rejects(client.start(), (error: unknown): boolean => {
      const ok = PlatformError.is(error) && error.kind === 'fatal' && error.code === -14
        && error.message === WEIXIN_STALE_TOKEN_MESSAGE
      return ok
    })
    assert.equal(client.running, false, 'the client is stopped again after the fatal handshake')
    // 本次 start 在握手即失败，未发起新同步（相对计数不变）。
    assert.equal(booted.platform.requests.filter(request => request.path === '/ilink/bot/getupdates').length, syncsBefore,
      'the loop never starts')
  } finally {
    await shutdown(booted)
  }
})

test('an exhausted handshake retry schedule classifies retryable', async () => {
  const booted = await boot()
  try {
    const client = clientOf(booted.bot)
    await waitFor(() => booted.bot.status === Status.ONLINE, 'the mount connected')
    await client.stop()
    for (let index = 0; index < 3; index += 1) {
      booted.platform.failNext({ endpoint: 'notifystart', kind: 'network-error' })
    }
    // startRetryDelaysMs [10, 20]：三次失败耗尽间隔（第三次失败无间隔可用）。
    await assert.rejects(client.start(), (error: unknown): boolean => {
      return PlatformError.is(error) && error.kind === 'retryable' && !isStaleTokenError(error.cause)
    })
    assert.equal(client.running, false)
    assert.equal(booted.platform.notices.notifyStart, 4)
  } finally {
    await shutdown(booted)
  }
})

test('a loop failure sets RECONNECT with a backoff and recovers online with a zeroed counter', async () => {
  const booted = await boot()
  try {
    await waitFor(() => booted.bot.status === Status.ONLINE, 'bot online')
    const client = clientOf(booted.bot)
    booted.platform.failNext({ endpoint: 'getupdates', kind: 'network-error' })
    await waitFor(() => booted.bot.status === Status.RECONNECT, 'RECONNECT on the failed sync')
    assert.ok(client.consecutiveFailures >= 1, `the failure counter advanced: ${client.consecutiveFailures}`)
    await waitFor(() => booted.bot.status === Status.ONLINE, 'recovered online')
    assert.equal(client.consecutiveFailures, 0, 'the counter cleared on recovery')
  } finally {
    await shutdown(booted)
  }
})

test('a -14 inside the loop takes the bot offline with the fixed sentence and ends the loop', async () => {
  const booted = await boot()
  try {
    await waitFor(() => booted.bot.status === Status.ONLINE, 'bot online')
    const client = clientOf(booted.bot)
    booted.platform.expireToken()
    await waitFor(() => booted.bot.status === Status.OFFLINE, 'offline on the stale token')
    assert.ok(booted.bot.error instanceof PlatformError && booted.bot.error.kind === 'fatal')
    assert.equal(booted.bot.error.message, WEIXIN_STALE_TOKEN_MESSAGE)
    assert.equal(client.running, false, 'the loop ended')
    // 不再发起新同步。
    const syncs = booted.platform.requests.filter(request => request.path === '/ilink/bot/getupdates').length
    await new Promise(resolve => setTimeout(resolve, 150))
    assert.equal(booted.platform.requests.filter(request => request.path === '/ilink/bot/getupdates').length, syncs)
  } finally {
    await shutdown(booted)
  }
})

test('a restart after the stop is clean: no interference from the old loop and no leftover timers', async () => {
  const booted = await boot()
  const received: string[] = []
  try {
    const client = clientOf(booted.bot)
    await waitFor(() => booted.bot.status === Status.ONLINE, 'bot online')
    booted.ctx.on('message', (session: Session) => {
      const id = session.event.message?.id
      if (id !== undefined) received.push(id)
    })
    booted.platform.push({
      message_id: 'msg_first_run', from_user_id: 'user_u1', message_type: 1,
      item_list: [{ type: 1, text_item: { text: '第一轮' } }], seq: '10',
    })
    await waitFor(() => received.includes('msg_first_run'), 'the first-run message was received')
    await client.stop()
    assert.equal(client.running, false)

    // 重启：新 controller、旧循环不干扰、消息恰好处理一次。
    await client.start()
    assert.equal(client.running, true)
    booted.platform.push({
      message_id: 'msg_second_run', from_user_id: 'user_u1', message_type: 1,
      item_list: [{ type: 1, text_item: { text: '第二轮' } }], seq: '11',
    })
    await waitFor(() => received.includes('msg_second_run'), 'the second-run message was received')
    await new Promise(resolve => setTimeout(resolve, 100))
    assert.deepEqual(received.filter(id => id === 'msg_first_run'), ['msg_first_run'])
    assert.deepEqual(received.filter(id => id === 'msg_second_run'), ['msg_second_run'])
    await client.stop()
  } finally {
    await shutdown(booted)
  }
})

test('a restart on the same state dir resumes from the persisted cursor; a token rotation starts empty', async () => {
  const platformA = new FakeWeixinPlatform()
  const rootA = await mkdtemp(join(tmpdir(), 'yootun-weixin-resume-'))
  const botId = 'ilink_bot_resume'
  // 每个实例挂载后立即登记清理：任一段的断言失败，finally 仍停掉全部实例并
  // 删除临时目录（长轮询的等待定时器挂在活的 ctx 上，泄漏会让进程挂死）。
  const teardowns: (() => Promise<void>)[] = []
  try {
    // 实例 A：处理一批带游标的同步后停止（游标随批收尾落盘）。
    {
      const ctx = new Context()
      await ctx.plugin(Http)
      await ctx.plugin(Satori)
      platformA.install(ctx)
      await ctx.plugin(WeixinBot, testConfig({
        botId, state: { dir: rootA, seenLimit: 1000, contextLimit: 100 },
      }))
      const bot = ctx.bots.find((candidate): candidate is WeixinBot => candidate instanceof WeixinBot)
      if (bot === undefined) throw new Error('the weixin bot did not mount')
      teardowns.push(async () => {
        await bot.stop()
        await ctx.fiber.dispose()
      })
      await waitFor(() => bot.status === Status.ONLINE, 'A online')
      platformA.push({
        message_id: 'msg_gen_a', from_user_id: 'user_u1', message_type: 1,
        item_list: [{ type: 1, text_item: { text: 'A 轮' } }], seq: '5',
      })
      await waitFor(() => platformA.batches.some(entry => entry.messageIds.includes('msg_gen_a')), 'A took the batch')
      const batch = platformA.batches.find(entry => entry.messageIds.includes('msg_gen_a'))
      assert.ok(batch !== undefined)
      await waitFor(() => platformA.requests.some(request => request.path === '/ilink/bot/getupdates'
        && request.body?.get_updates_buf === batch.cursor), 'A acknowledged the batch cursor')
    }
    // 实例 B：同 botId / token / state.dir 重启——首个同步携带 A 落盘的游标；
    // 假平台按旧游标重放该批消息时，以持久化游标继续、不重复 receive（seen
    // 去重），新消息照常接收恰好一次。
    {
      const platformB = new FakeWeixinPlatform()
      const ctx = new Context()
      await ctx.plugin(Http)
      await ctx.plugin(Satori)
      platformB.install(ctx)
      const persisted = platformA.batches.at(-1)?.cursor
      assert.ok(persisted !== undefined && persisted !== '')
      // 平台侧在 B 的桶上预置「该游标产生的批」的重放（进程重启后服务端仍会
      // 重放未确认窗口内的消息）。
      platformB.stageBatch(persisted, [{
        message_id: 'msg_gen_a', from_user_id: 'user_u1', message_type: 1,
        item_list: [{ type: 1, text_item: { text: 'A 轮' } }], seq: '5',
      }], 'token-1')
      const receivedB: string[] = []
      ctx.on('message', (session: Session) => {
        const id = session.event.message?.id
        if (id !== undefined) receivedB.push(id)
      })
      await ctx.plugin(WeixinBot, testConfig({
        botId, state: { dir: rootA, seenLimit: 1000, contextLimit: 100 },
      }))
      const bot = ctx.bots.find((candidate): candidate is WeixinBot => candidate instanceof WeixinBot)
      if (bot === undefined) throw new Error('the weixin bot did not mount')
      teardowns.push(async () => {
        await bot.stop()
        await ctx.fiber.dispose()
      })
      await waitFor(() => platformB.requests.some(request => request.path === '/ilink/bot/getupdates'),
        'B sent its first sync')
      const firstSync = platformB.requests.find(request => request.path === '/ilink/bot/getupdates')
      assert.ok(firstSync !== undefined)
      assert.equal(firstSync.body?.get_updates_buf, persisted, 'the first sync carries the persisted cursor')
      // 首批同步拿到重放批：seen 去重后不重复 receive；游标推进到重放批返回
      // 的新值（以持久化游标继续）。
      await waitFor(() => platformB.requests.some(request => request.path === '/ilink/bot/getupdates'
        && request.body?.get_updates_buf !== persisted), 'the sync after the replayed batch (cursor advanced)')
      assert.equal(receivedB.length, 0, 'the replayed message was not received again')
      // 新消息照常接收恰好一次。
      platformB.push({
        message_id: 'msg_gen_b', from_user_id: 'user_u1', message_type: 1,
        item_list: [{ type: 1, text_item: { text: 'B 轮新消息' } }], seq: '6',
      }, 'token-1')
      await waitFor(() => receivedB.includes('msg_gen_b'), 'the new message was received after the restart')
      await new Promise(resolve => setTimeout(resolve, 100))
      assert.deepEqual(receivedB, ['msg_gen_b'], 'exactly the new message, exactly once')
    }
    // 实例 C：token 轮换（tokenDigest 变化清游标）——首个同步带空游标。
    {
      const platformC = new FakeWeixinPlatform()
      const ctx = new Context()
      await ctx.plugin(Http)
      await ctx.plugin(Satori)
      platformC.install(ctx)
      await ctx.plugin(WeixinBot, testConfig({
        botId, token: 'rotated-token', state: { dir: rootA, seenLimit: 1000, contextLimit: 100 },
      }))
      const bot = ctx.bots.find((candidate): candidate is WeixinBot => candidate instanceof WeixinBot)
      if (bot === undefined) throw new Error('the weixin bot did not mount')
      teardowns.push(async () => {
        await bot.stop()
        await ctx.fiber.dispose()
      })
      await waitFor(() => platformC.requests.some(request => request.path === '/ilink/bot/getupdates'),
        'C sent its first sync')
      const firstSync = platformC.requests.find(request => request.path === '/ilink/bot/getupdates')
      assert.ok(firstSync !== undefined)
      assert.equal(firstSync.body?.get_updates_buf, '', 'the rotated token cleared the persisted cursor')
    }
  } finally {
    for (const teardown of teardowns.reverse()) await teardown()
    await rm(rootA, { recursive: true, force: true })
  }
})

test('a start() during an in-flight stop() mounts the next generation after the stop settles, and it stops cleanly again', async () => {
  const booted = await boot()
  try {
    const client = clientOf(booted.bot)
    await waitFor(() => booted.bot.status === Status.ONLINE, 'bot online')
    // receive 门挂起批处理：stop() 停在等待在途 intake。
    const receive = booted.bot.receive.bind(booted.bot)
    let receiveEntered = false
    let releaseReceive: () => void = () => {}
    const receiveGate = new Promise<void>(resolve => { releaseReceive = resolve })
    booted.bot.receive = async (session: Session): Promise<void> => {
      receiveEntered = true
      await receiveGate
      await receive(session)
    }
    booted.platform.push({
      message_id: 'msg_stop_start', from_user_id: 'user_u1', message_type: 1,
      item_list: [{ type: 1, text_item: { text: '门上' } }], seq: '30',
    })
    // 等 intake 真正停驻在 receive 门（确定性信号），不靠固定 sleep。
    await waitFor(() => receiveEntered, 'the intake is parked at the receive gate')
    const stopping = client.stop()
    // stop 未完成即 start：start 等待 stop 收尾后挂新一代。
    const starting = client.start()
    releaseReceive()
    await stopping
    await starting
    assert.equal(client.running, true, 'the next generation is running')
    assert.equal(booted.bot.status, Status.ONLINE, 'the next generation is online')
    // 新一代正常同步：push 的消息进入宿主。
    const received: string[] = []
    booted.ctx.on('message', (session: Session) => {
      const id = session.event.message?.id
      if (id !== undefined) received.push(id)
    })
    booted.platform.push({
      message_id: 'msg_next_gen', from_user_id: 'user_u1', message_type: 1,
      item_list: [{ type: 1, text_item: { text: '新代' } }], seq: '31',
    })
    await waitFor(() => received.includes('msg_next_gen'), 'the next generation kept syncing')
    // 新一代可被再次 stop：通知发出、running 落回 false。
    await client.stop()
    assert.equal(booted.platform.notices.notifyStop >= 2, true, 'the second stop sent its notice')
    assert.equal(client.running, false)
    booted.bot.receive = receive
  } finally {
    await shutdown(booted)
  }
})

test('stop() waits for the first batch intake: a message decoded at start time is settled before the notice', async () => {
  const booted = await boot()
  const received: string[] = []
  booted.ctx.on('message', (session: Session) => {
    const id = session.event.message?.id
    if (id !== undefined) received.push(id)
  })
  const decodeEvent = booted.bot.decodeEvent.bind(booted.bot)
  try {
    const client = clientOf(booted.bot)
    // 首批带消息：start() 的首次同步同步带回消息；decode 门挂起 intake。
    booted.platform.push({
      message_id: 'msg_startup_window', from_user_id: 'user_u1', message_type: 1,
      item_list: [{ type: 1, text_item: { text: '首批' } }], seq: '1', context_token: 'ctx-window',
    })
    let decodeEntered = false
    let releaseDecode: () => void = () => {}
    const decodeGate = new Promise<void>(resolve => { releaseDecode = resolve })
    booted.bot.decodeEvent = async (message, now) => {
      const sessions = await decodeEvent(message, now)
      if (message.message_id === 'msg_startup_window') {
        decodeEntered = true
        await decodeGate
      }
      return sessions
    }
    const starting = client.start()
    await waitFor(() => booted.platform.batches.some(entry => entry.messageIds.includes('msg_startup_window')),
      'the first batch carrying the message')
    // 等 intake 停驻在 decode 门（确定性信号：门前置标志），不靠固定 sleep。
    // 收到门后的 receive 才产生宿主事件。
    await waitFor(() => decodeEntered, 'the intake is parked at the decode gate')
    assert.deepEqual(received, [], 'the intake is parked at the decode gate')

    // stop() 等待在途 intake：门未放开时 stop 不落定。
    const stopping = client.stop()
    const settledEarly = await Promise.race([
      stopping.then(() => true),
      new Promise<false>(resolve => setTimeout(() => resolve(false), 200)),
    ])
    assert.equal(settledEarly, false, 'stop() waits for the in-flight first-batch intake')
    releaseDecode()
    await stopping
    await starting
    assert.deepEqual(received, ['msg_startup_window'], 'the parked message completed exactly once')
    assert.equal(booted.platform.notices.notifyStop, 1, 'the stop notice follows the intake')
    assert.equal(client.running, false)
  } finally {
    booted.bot.decodeEvent = decodeEvent
    await shutdown(booted)
  }
})

test('a throwing login listener does not end the loop and never surfaces an unhandled rejection', async () => {
  const booted = await boot()
  const rejections: unknown[] = []
  const onRejection = (reason: unknown): void => { rejections.push(reason) }
  process.on('unhandledRejection', onRejection)
  try {
    await waitFor(() => booted.bot.status === Status.ONLINE, 'bot online')
    const removeListener = booted.ctx.on('login-updated', () => {
      throw new Error('listener boom')
    })
    // RECONNECT 赋值（失败）与 online 恢复都在监听器抛错下进行。
    booted.platform.failNext({ endpoint: 'getupdates', kind: 'network-error' })
    await waitFor(() => booted.bot.status === Status.RECONNECT, 'RECONNECT assigned through the throwing listener')
    await waitFor(() => booted.bot.status === Status.ONLINE, 'recovered online through the throwing listener')
    // 循环继续同步：之后 push 的消息照常进入宿主。
    const received: string[] = []
    booted.ctx.on('message', (session: Session) => {
      const id = session.event.message?.id
      if (id !== undefined) received.push(id)
    })
    booted.platform.push({
      message_id: 'msg_after_boom', from_user_id: 'user_u1', message_type: 1,
      item_list: [{ type: 1, text_item: { text: '还在' } }], seq: '20',
    })
    await waitFor(() => received.includes('msg_after_boom'), 'the loop kept syncing')
    await new Promise(resolve => setTimeout(resolve, 200))
    assert.deepEqual(rejections, [], 'no unhandled rejection escaped')
    removeListener()
    await booted.bot.stop()
  } finally {
    process.off('unhandledRejection', onRejection)
    await shutdown(booted)
  }
})
