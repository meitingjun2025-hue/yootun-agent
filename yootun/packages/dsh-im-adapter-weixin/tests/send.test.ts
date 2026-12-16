/**
 * send 用例（设计规格 5.7 / 5.11 / 4.4）：文本 payload 落到 sendmessage（`to_user_id`
 * / `client_id` / `item_list`）；`contextToken` 取 referrer（`v === 1` 且
 * `kind === 'message'`）、回退运行态文件、两者皆无不携带；非 direct 聊天与畸
 * 形媒体 payload 拒绝；图片 / 文件 payload 的请求体（`item_list` 的 `type: 2`
 * `image_item.media` 三字段与 `mid_size`、`type: 4` `file_item` 的 `file_name`
 * 与 `len`）；文本 `network-error` 按间隔重试且 `clientId` 不变、重试耗尽抛
 * 出、`timeout` 不重试；媒体最终发送步骤不重试且不确定结果以
 * `published: 'unknown'` 报告；HTTP 200 + 业务码在真实发送路径被识别
 * （`-2` → permission、`-14` → fatal）；发送前后输入状态挂点被调用。`SendGate`
 * 单元（注入时钟，确定性）：按用户串行、分钟桶第 N 次排队、预计等待超
 * `queueTimeoutMs` 拒 rate-limit、`maxQueued` 超限拒绝、空闲 gate 回收。观测缝
 * 回调抛错只丢时点，不阻止发送、不改变发送次数。运行：
 * `pnpm --filter @yootun/cordis-plugin-im-adapter-weixin test`。
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import Http from '@deepseek-ai/cordis-plugin-http'
import { PlatformError, Satori, type SendContext, type Target } from '@deepseek-ai/cordis-plugin-im-core'
import WeixinBot from '../src/index.ts'
import { Config, WEIXIN_DEFAULT_BASE_URL, type WeixinConfig } from '../src/config.ts'
import { WeixinApi } from '../src/api.ts'
import { SendGate, type WeixinSendObserver, type WeixinTypingSeam } from '../src/send.ts'
import type { WeixinReferrer } from '../src/decode.ts'
import { WeixinApiError, WEIXIN_STALE_TOKEN_MESSAGE } from '../src/errors.ts'
import { FakeWeixinPlatform } from './support/fake-weixin-platform.ts'

/** Full adapter configuration with fast timings; the caller overrides the fields a scenario needs. */
function testConfig(overrides: Partial<WeixinConfig> = {}): WeixinConfig {
  return Config({
    botId: 'ilink_bot_send',
    token: 'token-1',
    baseUrl: WEIXIN_DEFAULT_BASE_URL,
    ownerId: 'user_u1',
    send: {
      requestTimeoutMs: 80,
      rate: { perMinute: 8, perHour: 100, maxQueued: 16, queueTimeoutMs: 60_000 },
      networkRetryDelaysMs: [10, 20],
    },
    ...overrides,
  })
}

/** The send context one direct call carries. */
function sendContext(signal?: AbortSignal): SendContext {
  return { index: 0, options: signal === undefined ? {} : { signal }, previous: [] }
}

/** The direct-chat target of one user. */
function targetOf(userId: string, referrer?: WeixinReferrer): Target {
  return { chat: { id: `user:${userId}`, type: 'direct' }, ...(referrer !== undefined ? { referrer } : {}) }
}

interface Booted {
  ctx: Context
  bot: WeixinBot
  platform: FakeWeixinPlatform
  root: string
}

/**
 * Boot a mounted (not connected) bot on the fake platform: sendPayload needs no
 * connection, and the auto-started poll rides the fake transport.
 * @returns the context, the bot, its platform and the temp state root.
 */
async function boot(overrides: Partial<WeixinConfig> = {}): Promise<Booted> {
  const platform = new FakeWeixinPlatform()
  const root = await mkdtemp(join(tmpdir(), 'yootun-weixin-send-'))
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

test('a text payload reaches the platform with the referrer context token', async () => {
  const booted = await boot()
  try {
    const referrer: WeixinReferrer = { v: 1, kind: 'message', messageId: 'msg_in', userId: 'user_u1', contextToken: 'ctx-ref' }
    const part = await booted.bot.sendPayload({ kind: 'text', text: '回复正文' }, targetOf('user_u1', referrer), sendContext())
    assert.match(part.id, /^yootun-weixin-/u)
    assert.equal(part.kind, 'text')
    const send = booted.platform.sends[0]
    assert.ok(send !== undefined)
    assert.equal(send.toUserId, 'user_u1')
    assert.equal(send.clientId, part.id)
    assert.deepEqual(send.itemList, [{ type: 1, text_item: { text: '回复正文' } }])
    assert.equal(send.contextToken, 'ctx-ref')
    // 回执 referrer 带回同一上下文凭证。
    const partReferrer = part.referrer as WeixinReferrer
    assert.equal(partReferrer.v, 1)
    assert.equal(partReferrer.kind, 'message')
    assert.equal(partReferrer.contextToken, 'ctx-ref')
    assert.equal(partReferrer.userId, 'user_u1')
  } finally {
    await shutdown(booted)
  }
})

test('the context token falls back to the runtime state and is omitted when neither has one', async () => {
  const booted = await boot()
  try {
    // 运行态文件回退：该用户最近一次入站的 context_token。
    const state = await booted.bot.ensureState()
    state.rememberContextToken('user_state', 'ctx-state', '10', 1000)
    await booted.bot.sendPayload({ kind: 'text', text: '有状态' }, targetOf('user_state'), sendContext())
    assert.equal(booted.platform.sends[0]?.contextToken, 'ctx-state')
    // 两者皆无：请求不带 context_token。
    await booted.bot.sendPayload({ kind: 'text', text: '无上下文' }, targetOf('user_bare'), sendContext())
    assert.equal(booted.platform.sends[1]?.contextToken, undefined)
    // referrer 优先于运行态文件。
    state.rememberContextToken('user_both', 'ctx-state-newer', '20', 2000)
    const referrer: WeixinReferrer = { v: 1, kind: 'message', messageId: 'm', userId: 'user_both', contextToken: 'ctx-ref' }
    await booted.bot.sendPayload({ kind: 'text', text: '都有' }, targetOf('user_both', referrer), sendContext())
    assert.equal(booted.platform.sends[2]?.contextToken, 'ctx-ref')
  } finally {
    await shutdown(booted)
  }
})

test('a non-direct chat and a malformed media payload are refused without touching the platform', async () => {
  const booted = await boot()
  try {
    await assert.rejects(
      booted.bot.sendPayload({ kind: 'text', text: 'x' }, { chat: { id: 'group:g1', type: 'group' } }, sendContext()),
      (error: unknown): boolean => PlatformError.is(error) && error.kind === 'invalid',
    )
    // media JSON 缺密钥对的图片 payload 无法成形,拒绝且不触网。
    await assert.rejects(
      booted.bot.sendPayload({ kind: 'image', media: '{}', midSize: 1 }, targetOf('user_u1'), sendContext()),
      (error: unknown): boolean => PlatformError.is(error) && error.kind === 'invalid',
    )
    await assert.rejects(
      booted.bot.sendPayload({ kind: 'file', media: 'not-json', name: 'a', size: 1 }, targetOf('user_u1'), sendContext()),
      (error: unknown): boolean => PlatformError.is(error) && error.kind === 'invalid',
    )
    assert.equal(booted.platform.requests.filter(request => request.path === '/ilink/bot/sendmessage').length, 0)
  } finally {
    await shutdown(booted)
  }
})

test('an image payload sends the media object from the upload with mid_size', async () => {
  const booted = await boot()
  try {
    // 媒体对象形态与三步上传产出一致(encryptQueryParam + 32 位 hex 的 aesKey)。
    const media = JSON.stringify({ encryptQueryParam: 'param-out', aesKey: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6' })
    const part = await booted.bot.sendPayload({ kind: 'image', media, midSize: 4112 }, targetOf('user_u1'), sendContext())
    assert.equal(part.kind, 'image')
    const send = booted.platform.sends[0]
    assert.ok(send !== undefined)
    assert.deepEqual(send.itemList, [{
      type: 2,
      image_item: {
        media: { encrypt_query_param: 'param-out', aes_key: 'YTFiMmMzZDRlNWY2YTdiOGM5ZDBlMWYyYTNiNGM1ZDY=', encrypt_type: 1 },
        mid_size: 4112,
      },
    }])
    assert.equal(send.contextToken, undefined)
    // 回执 referrer 带回发送身份。
    assert.equal((part.referrer as WeixinReferrer).messageId, part.id)
  } finally {
    await shutdown(booted)
  }
})

test('a file payload sends file_name and the raw byte count as len', async () => {
  const booted = await boot()
  try {
    const media = JSON.stringify({ encryptQueryParam: 'param-file', aesKey: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6' })
    const part = await booted.bot.sendPayload({ kind: 'file', media, name: 'clip.mp4', size: 98_304 }, targetOf('user_u1'), sendContext())
    assert.equal(part.kind, 'file')
    const send = booted.platform.sends[0]
    assert.ok(send !== undefined)
    assert.deepEqual(send.itemList, [{
      type: 4,
      file_item: {
        media: { encrypt_query_param: 'param-file', aes_key: 'YTFiMmMzZDRlNWY2YTdiOGM5ZDBlMWYyYTNiNGM1ZDY=', encrypt_type: 1 },
        file_name: 'clip.mp4',
        len: '98304',
      },
    }])
  } finally {
    await shutdown(booted)
  }
})

test('a media send carries the referrer context token through the gate', async () => {
  const booted = await boot()
  try {
    const state = await booted.bot.ensureState()
    state.rememberContextToken('user_u1', 'ctx-media', '30', 3000)
    const media = JSON.stringify({ encryptQueryParam: 'p', aesKey: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6' })
    await booted.bot.sendPayload({ kind: 'file', media, name: 'a.pdf', size: 8 }, targetOf('user_u1'), sendContext())
    assert.equal(booted.platform.sends[0]?.contextToken, 'ctx-media')
  } finally {
    await shutdown(booted)
  }
})

test('the final media send step never retries and reports uncertain outcomes', async () => {
  const booted = await boot()
  try {
    const media = JSON.stringify({ encryptQueryParam: 'p', aesKey: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6' })
    const payload = { kind: 'image' as const, media, midSize: 16 }
    // network-error:文本可重试,媒体的最终一步一次发出。
    booted.platform.failNext({ endpoint: 'sendmessage', kind: 'network-error' })
    await assert.rejects(
      booted.bot.sendPayload(payload, targetOf('user_u1'), sendContext()),
      (error: unknown): boolean => error instanceof WeixinApiError && error.code === 'network-error',
    )
    assert.equal(booted.platform.requests.filter(request => request.path === '/ilink/bot/sendmessage').length, 1)
    // 不确定的结果经 classify 报告:published 'unknown'(artifact-delivery-uncertain 口径)。
    const networkClassified = booted.bot.classify(new WeixinApiError('network-error', 'weixin ilink/bot/sendmessage request failed'))
    assert.equal(networkClassified.kind, 'retryable')
    assert.equal(networkClassified.published, 'unknown')
    // timeout 同样不确定:一次请求、published 'unknown'。
    booted.platform.failNext({ endpoint: 'sendmessage', kind: 'timeout' })
    await assert.rejects(
      booted.bot.sendPayload(payload, targetOf('user_u1'), sendContext()),
      (error: unknown): boolean => error instanceof WeixinApiError && error.code === 'timeout',
    )
    assert.equal(booted.platform.requests.filter(request => request.path === '/ilink/bot/sendmessage').length, 2)
    const timeoutClassified = booted.bot.classify(new WeixinApiError('timeout', 'weixin ilink/bot/sendmessage timed out after 5000 ms'))
    assert.equal(timeoutClassified.published, 'unknown')
    // 5xx 发生在发送步骤:同样不重试、结果不确定。
    booted.platform.failNext({ endpoint: 'sendmessage', kind: 'http', status: 502 })
    await assert.rejects(
      booted.bot.sendPayload(payload, targetOf('user_u1'), sendContext()),
      (error: unknown): boolean => error instanceof WeixinApiError && error.code === 'http-error' && error.status === 502,
    )
    assert.equal(booted.platform.requests.filter(request => request.path === '/ilink/bot/sendmessage').length, 3)
    const serverClassified = booted.bot.classify(new WeixinApiError('http-error', 'weixin ilink/bot/sendmessage answered HTTP 502', { status: 502 }))
    assert.equal(serverClassified.kind, 'retryable')
    assert.equal(serverClassified.published, 'unknown')
  } finally {
    await shutdown(booted)
  }
})

test('a media send refused on the real path classifies the business code', async () => {
  const booted = await boot()
  try {
    const media = JSON.stringify({ encryptQueryParam: 'p', aesKey: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6' })
    // HTTP 200 + ret -2(额度用尽的典型形态)在真实发送路径被识别,消息不计为送达。
    booted.platform.failNext({ endpoint: 'sendmessage', kind: 'business', code: -2, message: 'prepare failed' })
    let refused: unknown
    try {
      await booted.bot.sendPayload({ kind: 'file', media, name: 'a.pdf', size: 8 }, targetOf('user_u1'), sendContext())
    } catch (error: unknown) {
      refused = error
    }
    assert.ok(refused !== undefined, 'the media send was refused')
    const classified = booted.bot.classify(refused)
    assert.equal(classified.kind, 'permission')
    assert.equal(classified.published, 'no')
    assert.match(classified.message, /weixin ilink\/bot\/sendmessage answered -2: prepare failed/u)
    // 发送成功但回复业务码 -14:固定 fatal 文案。
    booted.platform.failNext({ endpoint: 'sendmessage', kind: 'business', code: -14, field: 'errcode' })
    await assert.rejects(
      booted.bot.sendPayload({ kind: 'file', media, name: 'a.pdf', size: 8 }, targetOf('user_u1'), sendContext()),
      (error: unknown): boolean => error instanceof WeixinApiError,
    )
    assert.equal(booted.platform.requests.filter(request => request.path === '/ilink/bot/sendmessage').length, 2)
  } finally {
    await shutdown(booted)
  }
})

test('a network-error retries with the same client_id and exhausts into the platform error', async () => {
  const booted = await boot()
  try {
    // 两次 network-error（间隔 [10, 20]）后第三次成功：同一 clientId。
    booted.platform.failNext({ endpoint: 'sendmessage', kind: 'network-error' })
    booted.platform.failNext({ endpoint: 'sendmessage', kind: 'network-error' })
    const part = await booted.bot.sendPayload({ kind: 'text', text: '重试' }, targetOf('user_u1'), sendContext())
    const sends = booted.platform.requests.filter(request => request.path === '/ilink/bot/sendmessage')
    assert.equal(sends.length, 3)
    const clientIds = sends.map(request => (request.body?.msg as { client_id?: string } | undefined)?.client_id)
    assert.ok(clientIds.every(id => id === part.id), `every retry carries the same client_id: ${JSON.stringify(clientIds)}`)
    // 三次失败（间隔耗尽）：平台错误原样上抛。
    booted.platform.failNext({ endpoint: 'sendmessage', kind: 'network-error' })
    booted.platform.failNext({ endpoint: 'sendmessage', kind: 'network-error' })
    booted.platform.failNext({ endpoint: 'sendmessage', kind: 'network-error' })
    // 直接调用 sendPayload（不经 core pipeline 的 classify）时，间隔耗尽后原始
    // WeixinApiError 冒出；core 的管线会把它分类为 retryable。
    await assert.rejects(
      booted.bot.sendPayload({ kind: 'text', text: '耗尽' }, targetOf('user_u1'), sendContext()),
      (error: unknown): boolean => error instanceof WeixinApiError && error.code === 'network-error',
    )
    assert.equal(booted.platform.requests.filter(request => request.path === '/ilink/bot/sendmessage').length, 6)
  } finally {
    await shutdown(booted)
  }
})

test('an HTTP-200 business rejection refuses the send and classifies permission with the platform sentence', async () => {
  const booted = await boot()
  try {
    // 平台以 HTTP 200 + ret: -2 拒绝（额度用尽的典型形态，设计规格 4.7）：消息
    // 未送达，core 必须看到投递失败而不是静默吞掉。
    booted.platform.failNext({ endpoint: 'sendmessage', kind: 'business', code: -2, message: 'prepare failed' })
    let refused: unknown
    try {
      await booted.bot.sendPayload({ kind: 'text', text: '额度外' }, targetOf('user_u1'), sendContext())
    } catch (error: unknown) {
      refused = error
    }
    assert.ok(refused !== undefined, 'the send was refused')
    const classified = booted.bot.classify(refused)
    assert.equal(classified.kind, 'permission')
    assert.equal(classified.published, 'no')
    assert.match(classified.message, /weixin ilink\/bot\/sendmessage answered -2: prepare failed/u,
      'the platform sentence is preserved')
    assert.ok(booted.platform.sends.length === 0, 'nothing counted as delivered')
  } finally {
    await shutdown(booted)
  }
})

test('an HTTP-200 stale-token rejection classifies the fixed fatal sentence', async () => {
  const booted = await boot()
  try {
    booted.platform.failNext({ endpoint: 'sendmessage', kind: 'business', code: -14, field: 'errcode' })
    let refused: unknown
    try {
      await booted.bot.sendPayload({ kind: 'text', text: '凭据外' }, targetOf('user_u1'), sendContext())
    } catch (error: unknown) {
      refused = error
    }
    assert.ok(refused !== undefined)
    const classified = booted.bot.classify(refused)
    assert.equal(classified.kind, 'fatal')
    assert.equal(classified.message, WEIXIN_STALE_TOKEN_MESSAGE)
    assert.equal(classified.code, -14)
  } finally {
    await shutdown(booted)
  }
})

test('the configured long-poll timeout bounds a hanging getUpdates instead of the 35 s default', async () => {
  // 直接构造 API 实例：transport 挂到被中止为止（request() 自己的定时器触发），
  // `pollTimeoutMs` 60 ms 生效——超时归一为空批，绝不等 35 秒默认档。
  const api = new WeixinApi(async (_url, init) => {
    await new Promise<void>((_resolve, reject) => {
      const signal = init.signal
      const onAbort = (): void => {
        signal?.removeEventListener('abort', onAbort)
        reject(signal?.reason ?? new DOMException('aborted', 'AbortError'))
      }
      if (signal?.aborted) return onAbort()
      signal?.addEventListener('abort', onAbort, { once: true })
    })
    return new Response('{}')
  }, {
    baseUrl: WEIXIN_DEFAULT_BASE_URL, token: 't', botAgent: 'a', pollTimeoutMs: 60,
  })
  const started = Date.now()
  const updates = await api.getUpdates('cursor-pending')
  const elapsed = Date.now() - started
  assert.deepEqual(updates, { msgs: [], cursor: 'cursor-pending' }, 'the timeout normalized to an empty batch')
  assert.ok(elapsed < 5_000, `returned near the configured timeout, not after 35 s (${elapsed} ms)`)
})

test('a timeout is not retried', async () => {
  const booted = await boot()
  try {
    // send.requestTimeoutMs 80ms：假平台挂起直到适配器超时中止。
    booted.platform.failNext({ endpoint: 'sendmessage', kind: 'timeout' })
    await assert.rejects(
      booted.bot.sendPayload({ kind: 'text', text: '超时' }, targetOf('user_u1'), sendContext()),
      (error: unknown): boolean => error instanceof WeixinApiError && error.code === 'timeout',
    )
    assert.equal(booted.platform.requests.filter(request => request.path === '/ilink/bot/sendmessage').length, 1,
      'a timeout never retries (the request may have landed)')
  } finally {
    await shutdown(booted)
  }
})

test('the typing seam is suspended before and resumed after the send', async () => {
  const booted = await boot()
  try {
    const calls: string[] = []
    const seam: WeixinTypingSeam = {
      suspend: userId => { calls.push(`suspend:${userId}`) },
      resume: userId => { calls.push(`resume:${userId}`) },
    }
    booted.bot.typing = seam
    await booted.bot.sendPayload({ kind: 'text', text: '挂点' }, targetOf('user_u1'), sendContext())
    assert.deepEqual(calls, ['suspend:user_u1', 'resume:user_u1'])
    // 发送失败同样恢复（finally）。
    booted.platform.failNext({ endpoint: 'sendmessage', kind: 'timeout' })
    await assert.rejects(booted.bot.sendPayload({ kind: 'text', text: '失败' }, targetOf('user_u1'), sendContext()))
    assert.deepEqual(calls, ['suspend:user_u1', 'resume:user_u1', 'suspend:user_u1', 'resume:user_u1'])
  } finally {
    await shutdown(booted)
  }
})

// ---------------------------------------------------------------------------------------------------------------
// SendGate 单元（注入时钟，确定性）

/** A mutable millisecond clock: every read advances 50 ms. */
function fakeClock(): { now(): number } {
  const state = { value: 1_000_000 }
  return { now: (): number => {
    state.value += 50
    return state.value
  } }
}

test('SendGate serializes the sends of one user and predicts the minute-bucket wait', async () => {
  const clock = fakeClock()
  const gate = new SendGate({ perMinute: 20, perHour: 1000, maxQueued: 64, queueTimeoutMs: 500 }, clock.now)
  const order: string[] = []
  const slow = gate.run('u1', async () => {
    await new Promise(resolve => setTimeout(resolve, 30))
    order.push('slow')
    return 'slow'
  })
  const fast = gate.run('u1', async () => {
    order.push('fast')
    return 'fast'
  })
  assert.equal(await slow, 'slow')
  assert.equal(await fast, 'fast')
  assert.deepEqual(order, ['slow', 'fast'], 'one user sends strictly one at a time')
  // 分钟桶耗尽：perMinute 2 的同一用户第三次预计等待 60s / 2 = 30000 ms > cap 500 → rate-limit。
  const tight = new SendGate({ perMinute: 2, perHour: 1000, maxQueued: 8, queueTimeoutMs: 500 }, clock.now)
  assert.equal(await tight.run('u1', async () => 'a'), 'a')
  assert.equal(await tight.run('u1', async () => 'b'), 'b')
  await assert.rejects(tight.run('u1', async () => 'c'),
    (error: unknown): boolean => PlatformError.is(error) && error.kind === 'rate-limit')
  // 新用户桶满：第一次不受其他用户的桶影响。
  assert.equal(await tight.run('u2', async () => 'fresh'), 'fresh')
})

test('SendGate rejects past maxQueued and reclaims idle gates', async () => {
  const clock = fakeClock()
  const gate = new SendGate({ perMinute: 1000, perHour: 1000, maxQueued: 3, queueTimeoutMs: 60_000 }, clock.now)
  let release: () => void = () => {}
  const barrier = new Promise<void>(resolve => { release = resolve })
  const hold = gate.run('u1', () => barrier.then(() => 'held'))
  gate.run('u1', async () => 'q2')
  gate.run('u1', async () => 'q3')
  // 第 4 次排队超限。
  await assert.rejects(gate.run('u1', async () => 'q4'),
    (error: unknown): boolean => PlatformError.is(error) && error.kind === 'rate-limit')
  release()
  assert.equal(await hold, 'held')
  // 队列空、令牌回满的 gate 在下一次新建 gate 时回收：gate 数不随用户总数增长。
  await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(gate.gateCount, 1, 'u1 keeps its gate until a new gate is created')
  for (let index = 0; index < 30; index += 1) {
    await gate.run(`u-bulk-${index}`, async () => 'x')
  }
  assert.ok(gate.gateCount < 30, `idle gates are reclaimed on creation: ${gate.gateCount}`)
})

test('SendGate bounds the real wait by the enqueue-time timeout', async () => {
  const clock = fakeClock()
  const gate = new SendGate({ perMinute: 1, perHour: 1, maxQueued: 8, queueTimeoutMs: 120 }, clock.now)
  const first = gate.run('u1', async () => 'first')
  assert.equal(await first, 'first')
  // 第二次要等一整分钟（或超时）：queueTimeoutMs 120（注入时钟每 tick 50ms，真实等待由时钟判定）。
  await assert.rejects(gate.run('u1', async () => 'second'),
    (error: unknown): boolean => PlatformError.is(error) && error.kind === 'rate-limit')
})

// ---------------------------------------------------------------------------------------------------------------
// 发送阶段计时观测缝（实施单 §3.1 的可选观察点）：门控进入、获得资格与适配器
// 发起三个时点按 client id 顺序回调，缺省无观测且不影响发送行为。

test('the send-gate observer records gate_enter, gate_admit and api_start per send', async () => {
  const booted = await boot()
  try {
    const events: string[] = []
    booted.bot.sendGate.sendObserver = {
      onGateEnter: (_userId, clientId) => { events.push(`enter:${clientId}`) },
      onGateAdmit: (_userId, clientId) => { events.push(`admit:${clientId}`) },
      onApiStart: (_userId, clientId, kind) => { events.push(`api:${kind}:${clientId}`) },
    }
    const part = await booted.bot.sendPayload({ kind: 'text', text: '观测正文' }, targetOf('user_u1'), sendContext())
    assert.deepEqual(events, [`enter:${part.id}`, `admit:${part.id}`, `api:text:${part.id}`],
      '三个时点按序回调且携带同一次发送的 client id')
    assert.equal(booted.platform.sends.length, 1, '观测不改变发送行为')

    // 媒体载荷的发起时点携带 file 种类。
    events.length = 0
    const media = JSON.stringify({ encryptQueryParam: 'p', aesKey: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6' })
    const filePart = await booted.bot.sendPayload({ kind: 'file', media, name: 'v.mp4', size: 8 }, targetOf('user_u1'), sendContext())
    assert.deepEqual(events, [`enter:${filePart.id}`, `admit:${filePart.id}`, `api:file:${filePart.id}`])

    // 置空观测面后发送不再回调：生产缺省零开销。
    booted.bot.sendGate.sendObserver = undefined
    events.length = 0
    await booted.bot.sendPayload({ kind: 'text', text: '未观测正文' }, targetOf('user_u1'), sendContext())
    assert.deepEqual(events, [])
    assert.equal(booted.platform.sends.length, 3, '未观测发送照常到达平台')
  } finally {
    await shutdown(booted)
  }
})

test('a throwing send-observer callback drops the timing point but never blocks the send', async () => {
  // 媒体对象形态与三步上传产出一致（encryptQueryParam + 32 位 hex 的 aesKey）。
  const media = JSON.stringify({ encryptQueryParam: 'p', aesKey: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6' })
  for (const kind of ['text', 'file'] as const) {
    for (const hook of ['onGateEnter', 'onGateAdmit', 'onApiStart'] as const) {
      const booted = await boot()
      try {
        const observer: WeixinSendObserver = {
          onGateEnter: () => {},
          onGateAdmit: () => {},
          onApiStart: () => {},
        }
        let called = false
        const throwing = (): never => {
          called = true
          throw new Error('metric sink unavailable')
        }
        if (hook === 'onGateEnter') observer.onGateEnter = throwing
        else if (hook === 'onGateAdmit') observer.onGateAdmit = throwing
        else observer.onApiStart = throwing
        booted.bot.sendGate.sendObserver = observer
        const payload = kind === 'text'
          ? { kind: 'text' as const, text: '观测正文' }
          : { kind: 'file' as const, name: 'synthetic.mp4', size: 8, media }
        const part = await booted.bot.sendPayload(payload, targetOf('user_u1'), sendContext())
        assert.ok(called, `${kind} ${hook} was invoked and threw`)
        assert.equal(part.kind, kind, 'the send settles with its own receipt')
        assert.equal(booted.platform.sends.length, 1, `${kind} ${hook} 抛错后平台仍恰好收到一次真实发送`)
      } finally {
        await shutdown(booted)
      }
    }
  }
})
