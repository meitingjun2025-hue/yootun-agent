/**
 * decode 用例（设计规格 5.5/5.11）：5.5 表逐行——text（群聊剥 @；群聊所有
 * msgtype 置 self，剥后空白占位 `[空消息]`）、voice、mixed（群聊首个 text item
 * 剥 @，剥后空白按其余 item 丢弃或整条占位）、image / file / video（占位 +
 * 媒体登记）、quote、compat_info 两态、template_card_event →
 * interaction/button、feedback_event 两态、enter_chat 欢迎语直接回复、未知
 * msgtype 占位、msgid / userid 缺失丢弃；`create_time` 秒 → 毫秒。goldens 在
 * `tests/goldens/decode/*.json`（`IM_GOLDENS=update` 重录）。帧夹具在
 * `tests/fixtures/frames/*.json`。
 * 运行：`pnpm --filter @yootun/cordis-plugin-im-adapter-wecom test`。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { Satori, type Session } from '@deepseek-ai/cordis-plugin-im-core'
import { expectGolden } from '@deepseek-ai/cordis-plugin-im-core/testing'
import { Config, type WecomConfig } from '../src/config.ts'
import WecomBot from '../src/index.ts'
import { parseFrame, type WecomCallbackFrame } from '../src/api.ts'
import { readWecomReferrer } from '../src/send.ts'

/** The decode clock of the whole suite (a fixed ms epoch). */
const NOW = 1_764_400_000_000

/** A mounted bot that never connects (constructed directly, no WsClient start). */
async function mount(overrides: Partial<WecomConfig> = {}): Promise<{ ctx: Context; bot: WecomBot }> {
  const ctx = new Context()
  await ctx.plugin(Satori)
  const base = Config({
    botId: 'aibot_demo',
    secret: 'secret-1',
    reply: { windowMs: 23 * 60 * 60 * 1000, timeoutMs: 1000 },
    stream: { enabled: false, rotateAfterMs: 510_000, intervalMs: 1500 },
    rate: { perMinute: 30, perHour: 1000, maxQueued: 64, queueTimeoutMs: 60_000 },
    admit: { compatSources: false, feedback: false },
    cards: { buttons: true },
    ws: {
      retryTimes: 0, retryInterval: 10, retryLazy: 20, connectTimeoutMs: 1000, heartbeatMs: 50,
      displacedBackoffMs: 60_000, maxFrameBytes: 1024 * 1024, maxPendingEvents: 64, maxQueueBytes: 8 * 1024 * 1024,
      maxIntakeRetries: 5,
    },
  } as WecomConfig)
  const bot = new WecomBot(ctx, { ...base, ...overrides } as WecomConfig)
  // 订阅成功后 ws.ts 才会设置 selfId；解码用例直接构造 bot，这里按同一事实补齐。
  bot.selfId = 'aibot_demo'
  return { ctx, bot }
}

/** One callback frame from its fixture. */
function frame(name: string): WecomCallbackFrame {
  const parsed = parseFrame(readFileSync(new URL(`./fixtures/frames/${name}.json`, import.meta.url), 'utf8'))
  assert.ok(parsed !== undefined && !('errcode' in parsed), `fixture ${name} must parse as a callback frame`)
  return parsed
}

/** One callback frame built in place (frames the fixture files do not carry). */
function callbackFrame(body: Record<string, unknown>, reqId: string): WecomCallbackFrame {
  const parsed = parseFrame(JSON.stringify({ cmd: body.event !== undefined ? 'aibot_event_callback' : 'aibot_msg_callback', headers: { req_id: reqId }, body }))
  assert.ok(parsed !== undefined && !('errcode' in parsed), `inline frame ${reqId} must parse`)
  return parsed
}

/** Decode one fixture and answer its sessions. */
async function decode(name: string, overrides: Partial<WecomConfig> = {}): Promise<Session[]> {
  const { ctx, bot } = await mount(overrides)
  try {
    return await bot.decodeEvent(frame(name), NOW)
  } finally {
    await ctx.fiber.dispose()
  }
}

/** The JSON view of a session (the bot is stripped: it is circular and not part of the contract). */
function view(session: Session): unknown {
  const button = session.event.button
  return {
    type: session.event.type,
    id: session.event.id,
    timestamp: session.event.timestamp,
    ...(session.event.message ? { message: session.event.message } : {}),
    ...(button ? {
      button: {
        id: button.id,
        data: button.data,
        referrer: button.referrer,
        time: button.time,
        user: button.user,
        chat: button.chat,
        message: button.message,
      },
    } : {}),
    ...(session.event.reaction ? { reaction: session.event.reaction } : {}),
    ...(session.event.referrer !== undefined ? { referrer: session.event.referrer } : {}),
  }
}

/** Decode one fixture and pin its sessions to the decode golden. */
async function expectDecodeGolden(name: string, overrides: Partial<WecomConfig> = {}): Promise<Session[]> {
  const sessions = await decode(name, overrides)
  expectGolden(name, sessions.map(view), { dir: 'tests/goldens/decode' })
  return sessions
}

test('text in a single chat decodes verbatim with the message referrer', async () => {
  const sessions = await expectDecodeGolden('text-single')
  assert.equal(sessions.length, 1)
  const message = sessions[0]!.event.message!
  assert.equal(message.id, 'msg_text_single')
  assert.deepEqual(message.chat, { id: 'user:zhang_san', type: 'direct' })
  assert.deepEqual(message.sender, { id: 'zhang_san' })
  assert.deepEqual(message.mentions, { self: false, all: false, users: [] })
  assert.equal(message.time, NOW)
  const referrer = readWecomReferrer(message.referrer)
  assert.equal(referrer?.kind, 'message')
  assert.equal(referrer?.reqId, 'req-text-single')
  assert.equal(referrer?.chatId, 'zhang_san')
  assert.equal((message.content.children[0] as { attrs: { content: string } }).attrs.content, '你好，机器人')
  // create_time 1764400000（秒）→ 毫秒时间戳。
  assert.equal(sessions[0]!.event.timestamp, 1_764_400_000_000)
})

test('text in a group strips the leading mention and marks mentions.self', async () => {
  const sessions = await expectDecodeGolden('text-group')
  const message = sessions[0]!.event.message!
  assert.deepEqual(message.chat, { id: 'group:wrZZZZ1234', type: 'group' })
  assert.equal(message.mentions.self, true)
  assert.equal((message.content.children[0] as { attrs: { content: string } }).attrs.content, '今天的天气怎么样')
  assert.equal(readWecomReferrer(message.referrer)?.chatId, 'wrZZZZ1234')
})

test('a group text without a leading mention keeps its text and is still addressed', async () => {
  const { ctx, bot } = await mount()
  try {
    const sessions = await bot.decodeEvent(callbackFrame({ msgid: 'g2', aibotid: 'aibot_demo', chattype: 'group', chatid: 'wrG2', from: { userid: 'u1' }, msgtype: 'text', text: { content: '普通发言' } }, 'req-g2'), NOW)
    const message = sessions[0]!.event.message!
    // mentions.self 由 chattype 决定：平台只在群内 @ 机器人时推送群回调。
    assert.equal(message.mentions.self, true)
    assert.equal((message.content.children[0] as { attrs: { content: string } }).attrs.content, '普通发言')
  } finally {
    await ctx.fiber.dispose()
  }
})

test('a group mixed marks mentions.self and strips the mention of its first text item', async () => {
  const { ctx, bot } = await mount()
  try {
    const sessions = await bot.decodeEvent(frame('mixed-group'), NOW)
    expectGolden('mixed-group', sessions.map(view), { dir: 'tests/goldens/decode' })
    const message = sessions[0]!.event.message!
    assert.equal(message.mentions.self, true)
    assert.equal(message.content.children.length, 2)
    assert.equal((message.content.children[0] as { attrs: { content: string } }).attrs.content, '看这张图：')
    assert.equal((message.content.children[1] as { type: string; attrs: { src: string } }).type, 'img')
    // 群聊图片媒体照常登记，占位 URL 指向内部路由。
    assert.equal(bot.media.assetsOf('msg_mixed_group').length, 1)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('a group text that only mentions the bot decodes to the empty placeholder', async () => {
  const sessions = await expectDecodeGolden('text-group-empty')
  const message = sessions[0]!.event.message!
  assert.equal(message.mentions.self, true)
  assert.equal((message.content.children[0] as { attrs: { content: string } }).attrs.content, '[空消息]')
})

test('a group mixed whose mention-slot text strips to blank drops it or falls back to the placeholder', async () => {
  const { ctx, bot } = await mount()
  try {
    // 其余 item 还有内容：丢弃空白的首 text item，图片保留。
    const withImage = await bot.decodeEvent(callbackFrame({
      msgid: 'g3', aibotid: 'aibot_demo', chattype: 'group', chatid: 'wrG3', from: { userid: 'u1' }, msgtype: 'mixed',
      mixed: { msg_item: [
        { msgtype: 'text', text: { content: '@Demo助手 ' } },
        { msgtype: 'image', image: { url: 'https://openws.work.weixin.qq.com/wwmedia/g3', aeskey: 'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVphYmNkZWZnaGlqa2xtbg==' } },
      ] },
    }, 'req-g3'), NOW)
    assert.equal(withImage[0]!.event.message!.mentions.self, true)
    assert.deepEqual(withImage[0]!.event.message!.content.children.map(child => child.type), ['img'])
    // 再无其他 item：整条占位 [空消息]。
    const onlyMention = await bot.decodeEvent(callbackFrame({
      msgid: 'g4', aibotid: 'aibot_demo', chattype: 'group', chatid: 'wrG3', from: { userid: 'u1' }, msgtype: 'mixed',
      mixed: { msg_item: [{ msgtype: 'text', text: { content: '@Demo助手' } }] },
    }, 'req-g4'), NOW)
    const text = onlyMention[0]!.event.message!.content.children[0] as { attrs: { content: string } }
    assert.equal(text.attrs.content, '[空消息]')
  } finally {
    await ctx.fiber.dispose()
  }
})

test('voice decodes with the [语音] prefix and the transcript', async () => {
  const sessions = await expectDecodeGolden('voice')
  const message = sessions[0]!.event.message!
  assert.equal((message.content.children[0] as { attrs: { content: string } }).attrs.content, '[语音] 帮我看看这个报表')
})

test('mixed concatenates text and image items in order', async () => {
  const { ctx, bot } = await mount()
  try {
    const sessions = await bot.decodeEvent(frame('mixed'), NOW)
    expectGolden('mixed', sessions.map(view), { dir: 'tests/goldens/decode' })
    const message = sessions[0]!.event.message!
    assert.equal(message.content.children.length, 2)
    assert.equal((message.content.children[0] as { attrs: { content: string } }).attrs.content, '看这张图：')
    const img = message.content.children[1] as { type: string; attrs: { src: string } }
    assert.equal(img.type, 'img')
    assert.equal(img.attrs.src, `satori:wecom/aibot_demo/messages/msg_mixed/resources/0`)
    // 媒体已按 msgid 登记（url + aeskey，TTL 5 分钟）。
    const assets = bot.media.assetsOf('msg_mixed')
    assert.equal(assets.length, 1)
    assert.equal(assets[0]!.url, 'https://openws.work.weixin.qq.com/wwmedia/mixed-1')
    assert.equal(assets[0]!.name, undefined)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('image decodes to an internal placeholder and registers the download asset', async () => {
  const { ctx, bot } = await mount()
  try {
    const sessions = await bot.decodeEvent(frame('image'), NOW)
    expectGolden('image', sessions.map(view), { dir: 'tests/goldens/decode' })
    const img = sessions[0]!.event.message!.content.children[0] as { type: string; attrs: { src: string } }
    assert.equal(img.type, 'img')
    assert.equal(img.attrs.src, `satori:wecom/aibot_demo/messages/msg_image/resources/0`)
    const assets = bot.media.assetsOf('msg_image')
    assert.equal(assets[0]!.aeskey, 'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVphYmNkZWZnaGlqa2xtbg==')
    assert.ok(assets[0]!.expiresAt > NOW + 4 * 60 * 1000)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('file decodes to a file placeholder carrying its filename', async () => {
  const sessions = await expectDecodeGolden('file')
  const file = sessions[0]!.event.message!.content.children[0] as { type: string; attrs: { src: string; name?: string } }
  assert.equal(file.type, 'file')
  assert.equal(file.attrs.name, '季度报表.pdf')
  assert.ok(file.attrs.src.endsWith('/messages/msg_file/resources/0'))
})

test('video decodes to a video placeholder', async () => {
  const sessions = await expectDecodeGolden('video')
  const video = sessions[0]!.event.message!.content.children[0] as { type: string; attrs: { src: string } }
  assert.equal(video.type, 'video')
  assert.ok(video.attrs.src.endsWith('/messages/msg_video/resources/0'))
})

test('quote decodes as the quoted id with a plain-text preview', async () => {
  const sessions = await expectDecodeGolden('quote')
  const message = sessions[0]!.event.message!
  assert.deepEqual(message.quote?.id, 'msg_quoted')
  const quote = message.quote!.content!.children[0] as { attrs: { content: string } }
  assert.equal(quote.attrs.content, '上线时间定在周五')
})

test('compat_info sources are refused by default and admitted when configured', async () => {
  assert.deepEqual(await decode('compat'), [])
  const sessions = await decode('compat', { admit: { compatSources: true, feedback: false } })
  expectGolden('compat-admitted', sessions.map(view), { dir: 'tests/goldens/decode' })
  const message = sessions[0]!.event.message!
  assert.deepEqual(message.raw, frame('compat').body)
  assert.equal(message.sender.id, 'ai_bridge')
})

test('an unknown msgtype decodes to the placeholder text', async () => {
  const sessions = await expectDecodeGolden('unknown')
  const text = sessions[0]!.event.message!.content.children[0] as { attrs: { content: string } }
  assert.equal(text.attrs.content, '[不支持的消息类型 link]')
})

test('a frame without msgid or without from.userid is dropped', async () => {
  const { ctx, bot } = await mount()
  try {
    assert.deepEqual(await bot.decodeEvent(callbackFrame({ aibotid: 'aibot_demo', chattype: 'single', from: { userid: 'u1' }, msgtype: 'text', text: { content: 'x' } }, 'r1'), NOW), [])
    assert.deepEqual(await bot.decodeEvent(callbackFrame({ msgid: 'm2', aibotid: 'aibot_demo', chattype: 'single', msgtype: 'text', text: { content: 'x' } }, 'r2'), NOW), [])
    assert.equal(bot.decodedFrames.length, 2, 'dropped frames are still recorded')
  } finally {
    await ctx.fiber.dispose()
  }
})

test('template_card_event decodes to an interaction/button session with a card referrer', async () => {
  const { ctx, bot } = await mount()
  const commands = recordCommands(bot)
  try {
    const sessions = await bot.decodeEvent(frame('card'), NOW)
    expectGolden('card-button', sessions.map(view), { dir: 'tests/goldens/decode' })
    const button = sessions[0]!.event.button!
    assert.equal(button.id, 'btn_confirm')
    assert.deepEqual(JSON.parse(button.data!), {
      taskId: 'task_alert_1',
      selectedItems: [{ questionKey: 'choice', optionIds: ['opt_a', 'opt_b'] }],
    })
    assert.deepEqual(button.chat, { id: 'group:wrZZZZ1234', type: 'group' })
    assert.deepEqual(button.message, { id: 'task_alert_1', chat: { id: 'group:wrZZZZ1234', type: 'group' } })
    assert.deepEqual(button.user, { id: 'li_si' })
    const referrer = button.referrer as { kind: string; reqId: string; msgid: string; taskId: string; v: number }
    assert.equal(referrer.kind, 'card')
    assert.equal(referrer.v, 1)
    assert.equal(referrer.reqId, 'req-card')
    assert.equal(referrer.msgid, 'task_alert_1')
    assert.equal(referrer.taskId, 'task_alert_1')
    // 回执帧被记录但没有任何自动应答命令发出。
    assert.equal(bot.decodedFrames.length, 1)
    assert.equal(commands.length, 0)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('feedback_event is ignored by default and decodes to a reaction session when admitted', async () => {
  assert.deepEqual(await decode('feedback'), [])
  const sessions = await decode('feedback', { admit: { compatSources: false, feedback: true } })
  expectGolden('feedback-admitted', sessions.map(view), { dir: 'tests/goldens/decode' })
  assert.equal(sessions[0]!.event.type, 'reaction-added')
  assert.deepEqual(sessions[0]!.event.reaction, { message: { id: 'msg_text_single' }, emoji: 'like', user: { id: 'zhang_san' } })
})

test('enter_chat answers the welcome directly and admits no session', async () => {
  const { ctx, bot } = await mount({ admit: { compatSources: false, feedback: false, welcome: '你好，我是 yootun 助手' } })
  const commands = recordCommands(bot)
  try {
    const sessions = await bot.decodeEvent(frame('enter-chat'), NOW)
    expectGolden('enter-chat-welcome', sessions.map(view), { dir: 'tests/goldens/decode' })
    assert.deepEqual(sessions, [])
    assert.equal(commands.length, 1)
    assert.deepEqual(commands[0], {
      cmd: 'aibot_respond_welcome_msg',
      reqId: 'req-enter-chat',
      body: { msgtype: 'text', text: { content: '你好，我是 yootun 助手' } },
    })
  } finally {
    await ctx.fiber.dispose()
  }
})

test('enter_chat without a configured welcome sends nothing', async () => {
  const { ctx, bot } = await mount()
  const commands = recordCommands(bot)
  try {
    assert.deepEqual(await bot.decodeEvent(frame('enter-chat'), NOW), [])
    assert.equal(commands.length, 0)
  } finally {
    await ctx.fiber.dispose()
  }
})

/** The outbound commands a bot wrote while `send` is intercepted (no socket is attached in these tests). */
interface SentCommand { cmd: string; reqId?: string; body?: unknown }

function recordCommands(bot: WecomBot): SentCommand[] {
  const commands: SentCommand[] = []
  // 拦截命令通道的写出（覆盖原型方法为自有属性），让欢迎语等命令可断言。
  bot.api.send = (cmd: string, body?: unknown, reqId?: string): string => {
    commands.push({ cmd, body, ...reqId !== undefined ? { reqId } : {} })
    return reqId ?? 'req-recorded'
  }
  return commands
}
