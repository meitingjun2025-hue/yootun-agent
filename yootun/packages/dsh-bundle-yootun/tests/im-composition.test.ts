/**
 * 真实 Loader 组合测试（工单 M1–M4）：断言一条群聊 @ 消息经 `yootun-im-router`
 * 进入每聊天会话、模型收到带 `<im-chat>` 头的用户消息、渲染器经假适配器发出
 * 流式部件、`/stop` 由 `session-commands` 处理（M1）；企微组合经真实
 * `WecomBot` + 假平台跑流式端到端与图片解密（M2）；注册表 bot 动态挂载与提
 * 供者规则路由（M3）；扫码 setup 落盘与规则出现（M4）；`<p>` 包裹与裸 text 形
 * 态的 `/new` 重置路由会话（真机联调修复轮 2026-12-01，兼作内联改动 #13 的等效
 * 性守卫）；渲染器正文按 GFM 经 `<markdown>` 元素发布，并在组合路径上被真实
 * im-markdown 展开——终态负载含标题文本而 `##` 记号消失（真机联调修复轮 2）；
 * 工作表情回应插件随组合挂载：轮次在触发消息上的 THINKING / DONE / ERROR 序
 * 列与无能力 bot 的零动作（真机联调修复轮 3）；`tools.readOnly` + `publishFiles`
 * 下模型工具面含只读 IM 工具与 im_send_file、im_send / im_reply 不注册，提示词指
 * 名 im_send_file（真机联调修复轮 4；出站文件放开轮 2026-12-02 改口径，兼作内联改
 * 动 #16 的工具面守卫）；审批卡桥接随组合挂载，
 * 探针工具的审批请求在聊天里出「批准 / 拒绝」卡片（警示橙标题条、工具显示描
 * 述首句的展示名），经假平台派发的点击放行 / 拒绝工具、轮次继续、审批卡就地
 * 落终态（绿 / 红标题条、操作人姓名、操作行带展示名）（真机联调修复轮 5，
 * 打磨见修复轮 6）；脚本化 im_send_file 发布工作区文件到假平台（出站文件放开轮）。
 * 装配（官方 im-bundle
 * patch + yootun patch、agent 栈、假模型、模块映射）在
 * `tests/support/boot-composition.ts`，与工单 M5 的切换演练共用；假平台 open
 * 的派发时机（监听器注册先于 open）也在该支撑模块统一收敛。
 * 运行：`pnpm --filter @yootun/dsh-bundle-yootun test`。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { h, Status, type Element } from '@deepseek-ai/cordis-plugin-im-core'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ImMessageKey } from '@deepseek-ai/dsh-im'
import { WecomBot } from '@yootun/cordis-plugin-im-adapter-wecom'
import { WeixinBot } from '@yootun/cordis-plugin-im-adapter-weixin'
import { FakeWecomPlatform } from '../../dsh-im-adapter-wecom/tests/support/fake-wecom-platform.ts'
import { FakeWeixinPlatform } from '../../dsh-im-adapter-weixin/tests/support/fake-weixin-platform.ts'
import { bootComposition, waitFor, ReactingFakeAdapter, SEND_FILE_PATH, type Composition, type SetupHandles } from './support/boot-composition.ts'

test('a group mention routes into a per-chat conversation session with a streamed card', async () => {
  const composition = await bootComposition()
  const { ctx, model, fake } = composition
  try {
    // The router created the chat's conversation session with the chat binding.
    const record = await waitFor(() => ctx.im.sessions.get('conversation:fake:bot|chat-1'))
    assert.equal(record.owner, 'yootun-im-router')
    assert.deepEqual(record.meta, { ruleId: 'default' })
    assert.equal(record.bindings[0]?.chat, 'fake:bot|chat-1')
    assert.equal(record.bindings[0]?.writable, true)
    assert.equal(record.bindings[0]?.home, true)
    assert.equal(record.output, 'yootun-card')

    // The message settled as handled by the router.
    const outcome = await waitFor(() => ctx.im.store.state(brandString<ImMessageKey>('fake:bot|m-1'))?.outcome)
    assert.deepEqual(outcome, { kind: 'handled', by: 'yootun-im-router', sessions: [record.sessionId] })

    // The model read the message under its `<im-chat>` header.
    await waitFor(() => model.requests.length > 0)
    assert.match(model.promptText(0), /<im-chat key="fake:bot\|chat-1" source="yootun-all" type="group" user="user-1" \/>/u)

    // `tools.readOnly` + `publishFiles`（出站文件放开轮 2026-12-02）：模型工具面含
    // 只读 IM 工具与 im_send_file；im_send / im_reply 仍不注册——模型经它们自发答案
    // 会与渲染器的正文卡重复（真机实证：同一问题发出两条消息），答案统一写正文由
    // yootun-card 发布。
    const toolNames = (model.requests[0]?.tools ?? []).map(tool => tool.name)
    for (const readonly of ['im_read', 'im_history', 'im_send_file']) {
      assert.ok(toolNames.includes(readonly), `${readonly} must be registered: ${JSON.stringify(toolNames)}`)
    }
    for (const publishing of ['im_send', 'im_reply']) {
      assert.equal(toolNames.includes(publishing), false, `${publishing} must not be registered under tools.readOnly`)
    }
    // 提示词指名 im_send_file 且不提文本发布工具（词边界断言——im_send_file 自身含
    // im_send 子串，\b 在 d 与 _ 之间不成立）。
    assert.match(model.promptText(0), /\bim_send_file\b/u)
    assert.doesNotMatch(model.promptText(0), /\bim_send\b/u)
    assert.doesNotMatch(model.promptText(0), /\bim_reply\b/u)

    // The renderer published through the per-turn stream: open, at least one refresh, terminal close.
    await waitFor(() => fake.last('stream.close') !== undefined)
    assert.ok(fake.last('stream.open') !== undefined)
    assert.ok(fake.calls('stream.tick').length > 0)

    // 正文按 GFM 经 `<markdown>` 元素发布，装配里 im-markdown 是真实模块：终态负载
    // 含标题文本而 `##` 记号已被解析掉（修复前单一 text 元素会让源码按字面露出）。
    const closed = fake.last('stream.close')
    assert.ok(closed !== undefined)
    const finalBody = fake.payloadText(closed.payload)
    assert.match(finalBody, /ack/u)
    assert.match(finalBody, /小标题/u)
    assert.doesNotMatch(finalBody, /##/u)
  } finally {
    await composition.close()
  }
})

test('a /stop command is handled by session-commands before the router sees it', async () => {
  const composition = await bootComposition()
  const { ctx, model } = composition
  try {
    const outcome = await waitFor(() => ctx.im.store.state(brandString<ImMessageKey>('fake:bot|m-stop'))?.outcome)
    assert.equal(outcome?.kind, 'handled')
    assert.equal(outcome?.by, 'session-commands')
    // Only the routed conversation turn reached the model; the command never became model input.
    await waitFor(() => model.requests.length > 0)
    assert.equal(model.requests.length, 1)
    assert.doesNotMatch(model.promptText(0), /\/stop/u)
  } finally {
    await composition.close()
  }
})

// ---------------------------------------------------------------------------------------------------------------
// 出站文件放开（2026-12-02，内联改动 #16 的组合守卫）：readOnly + publishFiles 下脚本化
// 模型调用 im_send_file，执行体经 fs 替身以 file:// URL 发布（宿主内路径不读字节），
// 假平台记录到带 img 元素的 send（.png 扩展名选图片消息）；工具结果回灌后轮次以回答
// 卡收尾。

test('a scripted im_send_file call publishes the workspace file through the fake platform', { timeout: 30_000 }, async () => {
  const composition = await bootComposition(undefined, undefined, undefined, { sendFile: true })
  const { model, fake } = composition
  try {
    // 第一个请求即脚本化 im_send_file 调用；发布落定后第二个请求带工具结果。
    await waitFor(() => model.requests.length >= 2)
    assert.match(model.promptText(0), /\bim_send_file\b/u)
    // chat-2 的 /stop 回复也走 send；只认 chat-1 里带发布文件的那条。
    const operation = fake.calls('send').filter(operation => operation.error === undefined)
      .find(call => fake.payloadText(call.payload).includes(SEND_FILE_PATH))
    assert.ok(operation !== undefined, `the file publication reached the platform: ${JSON.stringify(fake.operations.map(entry => entry.op))}`)
    // 假适配器的文本模式把 img 元素渲染为 [图片: …]：扩展名选型（.png → 图片消息）
    // 与发布路径都落到了平台上。
    assert.equal(fake.payloadText(operation.payload), '[图片: report.png]')
    // 轮次继续到回答卡终态。
    await waitFor(() => fake.calls('stream.close').some(operation => /ack/u.test(fake.payloadText(operation.payload))))
  } finally {
    await composition.close()
  }
})

// ---------------------------------------------------------------------------------------------------------------
// 会话重置（真机联调修复轮 2026-12-01）：飞书侧命令文本被 Satori normalize 包进
// 前导 `<p>`（入站命令判定因此失灵），官方 `resettable` 默认又不含本产品的会话
// owner——两条用例分别以 `<p>` 形态与裸 text 形态发 `/new`，断言同一聊天记录代
// 际前进（session-commands 重置了 `yootun-im-router` 的会话）且命令不进模型。

/** One group @ message injected through the real intake; `mentions.self` keeps it addressed in a group. */
async function inject(composition: Composition, id: string, chat: string, time: number, content: Element<'message'>): Promise<void> {
  await composition.fake.receive(composition.fake.session({
    type: 'message',
    id,
    timestamp: time,
    message: {
      id,
      chat: { id: chat, type: 'group' },
      sender: { id: 'user-1', name: 'User' },
      content,
      mentions: { self: true, all: false, users: [] },
      time,
      referrer: undefined,
      raw: null,
    },
  }))
}

/** Texts of the `send` publications the fake adapter delivered into one chat. */
function sentTexts(composition: Composition, chat: string): string[] {
  return composition.fake.calls('send')
    .filter(operation => operation.target?.chat?.id === chat && operation.error === undefined)
    .map(operation => composition.fake.payloadText(operation.payload))
}

/** Wait until the streamed turn of one chat has closed, so a later model-request count is stable. */
async function awaitTurnClosed(composition: Composition, chat: string): Promise<void> {
  await waitFor(() => composition.fake.calls('stream.close').some(operation => operation.target?.chat?.id === chat))
}

/** The `/new` flow of one chat: an ordinary message builds the router session, the command resets it. */
async function runNewResetCase(name: string, content: Element<'message'>): Promise<void> {
  const composition = await bootComposition()
  const { ctx, model } = composition
  try {
    const chat = `chat-reset-${name}`
    await inject(composition, `evt-${name}-1`, chat, 3000, h('message', h.text(' 你好')))
    const key = `conversation:fake:bot|${chat}`
    const before = await waitFor(() => ctx.im.sessions.get(key))
    assert.equal(before.owner, 'yootun-im-router')
    await awaitTurnClosed(composition, chat)
    const requestsBefore = model.requests.length
    await inject(composition, `evt-${name}-new`, chat, 3001, content)
    const keyOf = brandString<ImMessageKey>(`fake:bot|evt-${name}-new`)
    const outcome = await waitFor(() => ctx.im.store.state(keyOf)?.outcome)
    assert.deepEqual(outcome, { kind: 'handled', by: 'session-commands', sessions: [before.sessionId] })
    assert.equal(ctx.im.store.state(keyOf)?.message.command?.name, 'new')
    // The same chat record advanced to a fresh generation; the command never became model input.
    const after = ctx.im.sessions.get(key)
    assert.ok(after !== undefined, 'the chat record survives the reset')
    assert.notEqual(after.sessionId, before.sessionId)
    assert.equal(model.requests.length, requestsBefore)
    const texts = sentTexts(composition, chat)
    assert.ok(texts.some(text => text.includes('已重置')), `the reply names the reset: ${JSON.stringify(texts)}`)
    assert.ok(texts.every(text => !text.includes('没有可重置')), `no nothingToReset reply: ${JSON.stringify(texts)}`)
  } finally {
    await composition.close()
  }
}

test('a /new wrapped in a leading <p> (the adapter-lark normalize shape) resets the router-owned session', async () => {
  await runNewResetCase('p', h('message', h('p', h.text('/new'))))
})

test('a bare-text /new (the wecom shape) resets the router-owned session too', async () => {
  await runNewResetCase('bare', h('message', h.text('/new')))
})

// ---------------------------------------------------------------------------------------------------------------
// 工作表情回应（真机联调修复轮 3）：轮次开始触发消息加 THINKING，结束撤掉并按终局
// 加 DONE / ERROR（cancelled 只撤不加）；无表情能力的 bot（普通 FakeAdapter，同平台
// 无方法）零表情调用。表情调用记在 `ReactingFakeAdapter` 子类自有的序列里（不混入
// `operations`），既有用例不受影响。

/** The reaction records of one composition, in platform order (empty for a plain adapter). */
function reactionOps(composition: Composition): { op: 'react' | 'unreact'; message: string; emoji: string }[] {
  const { fake } = composition
  return fake instanceof ReactingFakeAdapter ? fake.reactions : []
}

/** The `op emoji` sequence of one composition's reactions, the assertion projection. */
function reactionSequence(composition: Composition): string[] {
  return reactionOps(composition).map(op => `${op.op} ${op.emoji}`)
}

test('a turn reacts THINKING on start, then unreacts it and reacts DONE on the trigger message', async () => {
  const composition = await bootComposition()
  try {
    // boot fixture 的 m-1 轮次：等三条表情调用都落定（end 的撤加串在 start 的链后）。
    const reactions = await waitFor(() => reactionOps(composition).length >= 3 ? reactionSequence(composition) : undefined)
    assert.deepEqual(reactions, ['react THINKING', 'unreact THINKING', 'react DONE'])
    assert.ok(reactionOps(composition).every(op => op.message === 'm-1'), `every call targets the trigger message: ${JSON.stringify(reactionOps(composition))}`)
  } finally {
    await composition.close()
  }
})

test('an errored turn reacts ERROR after removing the running emoji', { timeout: 30_000 }, async () => {
  const composition = await bootComposition()
  const { model } = composition
  try {
    // 脚本化模型失败：新聊天里注入一条消息，其轮次以 error 收场。
    await awaitTurnClosed(composition, 'chat-1')
    model.failNext = true
    await inject(composition, 'evt-err-1', 'chat-err', 4000, h('message', h.text(' 你好')))
    const reactions = await waitFor(() => {
      const ops = reactionOps(composition).filter(op => op.message === 'evt-err-1')
      return ops.length >= 3 ? ops.map(op => `${op.op} ${op.emoji}`) : undefined
    }, 15_000)
    assert.deepEqual(reactions, ['react THINKING', 'unreact THINKING', 'react ERROR'])
  } finally {
    await composition.close()
  }
})

test('a bot without reaction methods produces no reaction calls and the turn still completes', async () => {
  const composition = await bootComposition(undefined, undefined, undefined, { plainAdapter: true })
  const { fake } = composition
  assert.equal('createReaction' in fake, false, 'the plain adapter carries no reaction methods')
  try {
    await awaitTurnClosed(composition, 'chat-1')
    // 轮次已收尾；再等一拍确认 end 的表情链也没有产出（能力缺席 → 插件零动作）。
    await new Promise(resolve => setTimeout(resolve, 200))
    assert.deepEqual(reactionOps(composition), [])
    // 轮次照常流式发布：终态负载含模型回答（能力缺席不阻塞轮次本身）。
    const closed = fake.last('stream.close')
    assert.ok(closed !== undefined && closed.target?.chat?.id === 'chat-1')
    assert.match(fake.payloadText(closed.payload), /ack/u)
  } finally {
    await composition.close()
  }
})

// ---------------------------------------------------------------------------------------------------------------
// 企微组合（工单 M2）：真实 WecomBot 经 http/websocket 钩子接到假平台。

/** The req_id of the pushed callback, so the passive replies must echo it. */
const WECOM_REQ_ID = 'evt-wecom-1'
/** A 1×1 PNG the fake platform serves encrypted; the intake saves it via `attachments.saveImages`. */
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
)

/** Boot the composition with the wecom row enabled on the fake platform. */
async function bootWecom(): Promise<Composition> {
  const platform = new FakeWecomPlatform()
  return await bootComposition({ botId: 'aibot_demo', platform, savedImages: [] })
}

/** The `stream` bodies of every passive reply the fake platform recorded. */
function wecomStreamFrames(platform: FakeWecomPlatform): { reqId: string; stream: { id: string; finish: boolean; content: string } }[] {
  return platform.sent('aibot_respond_msg')
    .filter(entry => (entry.body as { msgtype?: string }).msgtype === 'stream')
    .map(entry => ({
      reqId: entry.reqId,
      stream: (entry.body as { stream: { id: string; finish: boolean; content: string } }).stream,
    }))
}

test('a wecom group mention streams a card through the real adapter onto the fake platform', { timeout: 30_000 }, async () => {
  const composition = await bootWecom()
  const { ctx, model, wecom } = composition
  assert.ok(wecom)
  try {
    // 订阅回执后 bot 在线；推送一条群聊 @ 文本回调。
    await waitFor(() => wecom.bot.selfId === 'aibot_demo', 15_000)
    assert.equal(wecom.bot.selfId, 'aibot_demo')
    wecom.platform.push({
      cmd: 'aibot_msg_callback',
      headers: { req_id: WECOM_REQ_ID },
      body: {
        msgid: 'msg_wecom_1', aibotid: 'aibot_demo', chattype: 'group', chatid: 'wrChat1',
        from: { userid: 'u1' }, msgtype: 'text', text: { content: '@Demo助手 你好' },
      },
    })

    // 路由建立每聊天会话（剥掉前导 @，mentions.self 置位）。
    const record = await waitFor(() => ctx.im.sessions.get('conversation:wecom:aibot_demo|group:wrChat1'))
    assert.equal(record.owner, 'yootun-im-router')
    assert.equal(record.bindings[0]?.chat, 'wecom:aibot_demo|group:wrChat1')
    // 飞书 fixture 的假消息也在同一 boot 里跑轮次；等包含企微聊天头的那个请求。
    const wecomHeader = /<im-chat key="wecom:aibot_demo\|group:wrChat1" source="yootun-all" type="group" user="u1" \/>/u
    await waitFor(() => model.requests.some((_, index) => wecomHeader.test(model.promptText(index))), 15_000)

    // 渲染器经被动命令流式回复：同一 req_id、msgtype stream、最后一帧 finish=true。
    await waitFor(() => wecomStreamFrames(wecom.platform).some(frame => frame.stream.finish === true), 15_000)
    const frames = wecomStreamFrames(wecom.platform)
    assert.ok(frames.length >= 2, `the stream published ${frames.length} frames`)
    assert.ok(frames.every(frame => frame.reqId === WECOM_REQ_ID), 'every stream frame echoes the callback req_id')
    assert.equal(frames[0]?.stream.finish, false)
    assert.equal(frames.at(-1)?.stream.finish, true)
    assert.equal(wecom.platform.sent('aibot_send_msg').length, 0, 'the reply stayed passive')
  } finally {
    await composition.close()
  }
})

test('a wecom single-chat image decrypts into the delivery pipeline', { timeout: 30_000 }, async () => {
  const composition = await bootWecom()
  const { ctx, wecom } = composition
  assert.ok(wecom)
  try {
    await waitFor(() => wecom.bot.selfId === 'aibot_demo', 15_000)
    // 平台产密文 + per-URL aeskey；回调携带它们，解码登记，intake 经内部路由解密。
    const media = wecom.platform.media(PNG_1X1)
    wecom.platform.push({
      cmd: 'aibot_msg_callback',
      headers: { req_id: 'evt-wecom-img' },
      body: {
        msgid: 'msg_wecom_img', aibotid: 'aibot_demo', chattype: 'single',
        from: { userid: 'u1' }, msgtype: 'image',
        image: { url: media.url, aeskey: media.aeskey },
      },
    })

    // 消息进入每聊天会话并被路由。
    const record = await waitFor(() => ctx.im.sessions.get('conversation:wecom:aibot_demo|user:u1'))
    assert.equal(record.owner, 'yootun-im-router')

    // intake 下载密文、解密、嗅探 PNG 并经 attachments.saveImages 交付。
    await waitFor(() => wecom.savedImages.length > 0, 15_000)
    const saved = wecom.savedImages[0]!
    assert.equal(saved.mediaType, 'image/png')
    assert.deepEqual(Buffer.from(saved.data), PNG_1X1)

    // 渲染器的被动流式回复同样走回调 req_id 并以 finish=true 收尾；等它落定，
    // dispose 才不会把在途帧变成未处理的回执超时。
    await waitFor(() => wecomStreamFrames(wecom.platform).some(frame => frame.reqId === 'evt-wecom-img' && frame.stream.finish === true), 15_000)
    assert.ok(wecomStreamFrames(wecom.platform).every(frame => frame.reqId === 'evt-wecom-img'))
  } finally {
    await composition.close()
  }
})

// ---------------------------------------------------------------------------------------------------------------
// 微信组合（微信接入工单 M1）：注册表写入一条微信记录 → 动态挂载真实
// WeixinBot → 假平台推一条文本 → 路由进托管会话（mock 模型）→ 测试内最小脚本
// 渲染器（id yootun-text，只在轮次终态发送文本，工单 M3 才有产品渲染器）经宿
// 主输出登记处把回复以微信文本模式发回假平台。

/** The weixin bot identity the seeded registry record carries. */
const WEIXIN_BOT_ID = 'ilink_bot_wx'
/** The binding user (the admission owner) of the weixin scenario. */
const WEIXIN_OWNER_ID = 'user_wx_owner'
/** The credential reference of the weixin record. */
const WEIXIN_CREDENTIAL = 'YOOTUN_IM_SECRET_WEIXIN_000000000000'

/**
 * Boot the composition with a weixin registry record mounted on the fake iLink
 * platform. The dynamic mount is an async effect chain that finishes after the
 * boot resolves, so the caller waits for the bot through `ctx.bots`; the fake
 * platform is returned directly (the `weixin` face of a composition only
 * appears once the adapter mounted).
 * @param agentPreset - the composition preset the seeded record runs; the
 *   video preset aims the reset-welcome path at this record with the product
 *   welcome entry unchanged, the default `im` is an ordinary weixin bot.
 * @param admins - when given, the official command row pins admin-only `/new`
 *   to this list (the denied-command case); absent keeps `allow: 'all'`.
 */
async function bootWeixin(agentPreset?: string, admins?: string[]): Promise<Composition & { weixinPlatform: FakeWeixinPlatform }> {
  const platform = new FakeWeixinPlatform()
  const composition = await bootComposition(undefined, {
    weixin: {
      platform,
      botId: WEIXIN_BOT_ID,
      credential: WEIXIN_CREDENTIAL,
      secret: 'wx-secret-1',
      ownerId: WEIXIN_OWNER_ID,
      ...(agentPreset !== undefined ? { agentPreset } : {}),
    },
  }, undefined, admins !== undefined ? { sessionCommandsAdmins: admins } : undefined)
  return Object.assign(composition, { weixinPlatform: platform })
}

test('a weixin registry record mounts the real adapter and routes a text message end to end', { timeout: 30_000 }, async () => {
  const composition = await bootWeixin()
  const { ctx, model, weixinPlatform } = composition
  try {
    // 注册表里的微信 bot 被动态挂载（boot 完成后的异步 effect 链）：目录派生
    // id `weixin:<botId>`，握手后在线。
    const bot = await waitFor(() => {
      const candidate = ctx.bots.find(entry => entry.id === `weixin:${WEIXIN_BOT_ID}`)
      return candidate instanceof WeixinBot ? candidate : undefined
    }, 15_000)
    await waitFor(() => bot.status === Status.ONLINE ? true : undefined, 15_000)
    assert.equal(bot.selfId, WEIXIN_BOT_ID)
    // 注册表 endpoint 无尾斜杠：接入点归一后首个请求仍落在微信域（不产生 // 或粘连）。
    const firstEndpoint = weixinPlatform.requests[0]
    assert.ok(firstEndpoint !== undefined && firstEndpoint.path === '/ilink/bot/msg/notifystart')

    // 派生规则读目录条目：p2p scope、yootun-text 渲染器、never 审批（微信无按钮卡）。
    const provider = ctx.get('yootunImRules')
    assert.ok(provider !== undefined)
    const rule = provider.list().find(candidate => candidate.id === `bot:${WEIXIN_BOT_ID}`)
    assert.ok(rule !== undefined)
    assert.equal(rule.scope, 'p2p')
    assert.equal(rule.output, 'yootun-text')
    assert.equal(rule.approval, 'never')

    // 绑定人发一条私聊文本：准入放行 → 路由建每聊天会话（ruleId 是提供者规则 id）。
    weixinPlatform.push({
      message_id: 'msg_wx_1',
      from_user_id: WEIXIN_OWNER_ID,
      message_type: 1,
      item_list: [{ type: 1, text_item: { text: '你好' } }],
      context_token: 'ctx-wx-1',
      seq: '10',
    })
    const record = await waitFor(() => ctx.im.sessions.get(`conversation:weixin:${WEIXIN_BOT_ID}|user:${WEIXIN_OWNER_ID}`), 15_000)
    assert.equal(record.owner, 'yootun-im-router')
    assert.equal(record.meta?.ruleId, `bot:${WEIXIN_BOT_ID}`)
    assert.equal(record.output, 'yootun-text')

    // 模型收到带微信聊天头的用户消息（direct、通配来源 yootun-all）。
    const header = new RegExp(`<im-chat key="weixin:${WEIXIN_BOT_ID}\|user:${WEIXIN_OWNER_ID}" source="yootun-all" type="direct" user="${WEIXIN_OWNER_ID}" \\/>`, 'u')
    await waitFor(() => model.requests.some((_, index) => header.test(model.promptText(index))), 15_000)

    // 回复经 yootun-text 渲染器在轮次终态发出：微信文本模式保持纯文本（不解析
    // markdown，`## ` 记号原样）——与飞书 / 企微的 yootun-card 流式路径不同。
    await waitFor(() => weixinPlatform.sends.length > 0, 15_000)
    const send = weixinPlatform.sends[0]
    assert.ok(send !== undefined)
    assert.equal(send.toUserId, WEIXIN_OWNER_ID)
    const items = send.itemList as { type: number; text_item?: { text?: string } }[] | undefined
    assert.ok(Array.isArray(items) && items.length > 0)
    assert.equal(items[0]?.type, 1)
    assert.match(items[0]?.text_item?.text ?? '', /ack/u)
    assert.match(items[0]?.text_item?.text ?? '', /## 小标题/u)
    // 回复带回了入站的 context_token（referrer 链路）。
    assert.equal(send.contextToken, 'ctx-wx-1')
  } finally {
    await composition.close()
  }
})

// ---------------------------------------------------------------------------------------------------------------
// bots 组合（工单 M3）：注册表行的动态挂载与规则提供者被路由消费。

test('the registry bots row mounts its bot dynamically and the provider rules route it', { timeout: 30_000 }, async () => {
  const platform = new FakeWecomPlatform()
  const composition = await bootComposition(undefined, {
    botId: 'aibot_demo',
    platform,
    credential: 'YOOTUN_IM_SECRET_WECOM_000000000000',
    secret: 'wecom-secret-1',
  })
  const { ctx, model } = composition
  try {
    // 注册表里的 bot 被动态挂载（静态 im-wecom 行已停用：wecom bot 只有一个）。
    const bot = await waitFor(() => ctx.bots.find(candidate => candidate.id === 'wecom:aibot_demo'), 15_000)
    assert.ok(bot instanceof WecomBot)
    assert.equal(ctx.bots.filter(candidate => candidate.id.startsWith('wecom:')).length, 1)
    await waitFor(() => bot.status === Status.ONLINE ? true : undefined)
    assert.equal(bot.selfId, 'aibot_demo')

    // 推送一条群聊 @ 回调：规则提供者的规则按 bot 匹配、来源通配（`sources: ['*']`），
    // 不绑定准入来源 id。0.3.0 起通配来源固定由 yootun-im-bots 注册为 `yootun-all`
    // （上游移除了 im 行的 sources 配置），运维 patch 不再能改写来源 id。
    platform.push({
      cmd: 'aibot_msg_callback',
      headers: { req_id: 'evt-bots-1' },
      body: {
        msgid: 'msg_bots_1', aibotid: 'aibot_demo', chattype: 'group', chatid: 'wrChat1',
        from: { userid: 'u1' }, msgtype: 'text', text: { content: '@RegistryBot 你好' },
      },
    })

    // 路由建立每聊天会话：meta.ruleId 是提供者规则 id（bot:<botId>），
    // composition 来自注册表（mock 模型可解析，轮次能跑完）。
    const record = await waitFor(() => ctx.im.sessions.get('conversation:wecom:aibot_demo|group:wrChat1'), 15_000)
    assert.equal(record.owner, 'yootun-im-router')
    assert.equal(record.meta?.ruleId, 'bot:aibot_demo')
    assert.equal(record.bindings[0]?.writable, true, 'the wildcard bot source is writable')
    const wecomHeader = /<im-chat key="wecom:aibot_demo\|group:wrChat1" source="yootun-all" type="group" user="u1" \/>/u
    await waitFor(() => model.requests.some((_, index) => wecomHeader.test(model.promptText(index))), 15_000)

    // 渲染器经被动流式回复到假平台（finish=true 终态），等它落定再收尾。
    await waitFor(() => wecomStreamFrames(platform).some(frame => frame.stream.finish === true), 15_000)
    assert.ok(wecomStreamFrames(platform).every(frame => frame.reqId === 'evt-bots-1'))
  } finally {
    await composition.close()
  }
})

// ---------------------------------------------------------------------------------------------------------------
// 扫码接入组合（工单 M4）：setup 路由 → 状态机 → 假 http 脚本 → yootunImBots 落盘。

/** The appId the scripted scan creates; the registry record and the provider rule carry it. */
const SCAN_APP_ID = 'cli_scan_demo'

/** The registry credential reference the scripted scan lands under. */
const SCAN_REF = `YOOTUN_IM_SECRET_LARK_${createHash('sha256').update(SCAN_APP_ID).digest('hex').slice(0, 12)}`

/** The structured response the route handlers write into. */
interface CompositionResponse {
  statusCode: number
  body: string
}

/**
 * One fake response collecting the JSON body the handler writes.
 * @returns the response face.
 */
function compositionResponse(): CompositionResponse & { setHeader(name: string, value: string): void; end(body?: string): void } {
  const chunks: string[] = []
  return {
    statusCode: 0,
    setHeader: () => {},
    end: (body?: string) => { if (body !== undefined) chunks.push(body) },
    get body() { return chunks.join('') },
  }
}

/**
 * Call one registered route with a JSON body (or none for GET).
 * @param handles - the setup boot handles.
 * @param path - the registered route path.
 * @param method - the HTTP method.
 * @param body - the JSON body; omitted for GET.
 * @returns the status code and body.
 */
async function callRoute(handles: SetupHandles, path: string, method: 'GET' | 'POST', body?: unknown): Promise<{ code: number; body: string }> {
  const handler = handles.routes.get(path)
  if (handler === undefined) throw new Error(`composition test: the route ${path} is not registered`)
  const request = {
    method,
    socket: { remoteAddress: '127.0.0.1' },
    headers: {} as Record<string, unknown>,
    ...(method === 'POST'
      ? { [Symbol.asyncIterator]: async function* () { yield JSON.stringify(body ?? {}) } }
      : { [Symbol.asyncIterator]: async function* () {} }),
  }
  const res = compositionResponse()
  await handler(request, res)
  return { code: res.statusCode, body: res.body }
}

test('the feishu setup scan persists the binding through yootunImBots and the provider emits its rule', { timeout: 30_000 }, async () => {
  const composition = await bootComposition(undefined, {}, {
    begins: [{
      status: 200,
      body: {
        verification_uri_complete: 'https://open.feishu.cn/page/launcher?device_code_hint=scan-demo',
        device_code: 'dev-scan-1',
        expires_in: 600,
        interval: 1,
      },
    }],
    polls: [
      { status: 400, body: { error: 'authorization_pending' } },
      { status: 200, body: { client_id: SCAN_APP_ID, client_secret: 'scan-secret-1', user_info: { open_id: 'ou_scan', tenant_brand: 'feishu' } } },
    ],
  })
  const { ctx, setup, root } = composition
  assert.ok(setup)
  try {
    // start 路由接受请求（快照从 starting 起步）；begin 完成后进入 qr_ready。
    const started = await callRoute(setup, '/api/desktop/yootun/im/setup/start', 'POST', { platform: 'lark', mode: 'create' })
    assert.equal(started.code, 200)
    const startView = JSON.parse(started.body) as { schemaVersion: number; platforms: { id: string; modes: string[] }[]; attempt: { state: string } }
    assert.equal(startView.schemaVersion, 1)
    assert.deepEqual(startView.platforms, [{ id: 'lark', modes: ['create', 'repair'] }])
    assert.ok(['starting', 'qr_ready'].includes(startView.attempt.state))
    let readyView: { state: string; qrUrl: string } | undefined
    const deadline = Date.now() + 10_000
    while (readyView === undefined && Date.now() < deadline) {
      const snapshot = await callRoute(setup, '/api/desktop/yootun/im/setup', 'GET')
      const parsed = JSON.parse(snapshot.body) as { attempt: { state: string; qrUrl: string } | null }
      if (parsed.attempt?.state === 'qr_ready') readyView = parsed.attempt
      else await new Promise(resolve => setTimeout(resolve, 25))
    }
    assert.ok(readyView !== undefined, 'the attempt never reached qr_ready')
    const qr = new URL(readyView.qrUrl)
    assert.equal(qr.host, 'open.feishu.cn')
    assert.equal(qr.searchParams.get('createOnly'), 'true')
    assert.equal(qr.searchParams.get('tp'), 'sdk')
    assert.ok((qr.searchParams.get('addons') ?? '').length > 0)
    assert.equal(qr.searchParams.has('clientID'), false, 'the create attempt carries no clientID')

    // 轮询脚本：400 authorization_pending 后成功；成功路径经 verify（假 http 应答）
    // 取应用名作 label，再经 yootunImBots.upsert 落盘（注册表出现 lark 记录）。
    const registryPath = join(root, 'yootun', 'im', 'bots.json')
    await waitFor(() => {
      try {
        const registry = JSON.parse(readFileSync(registryPath, 'utf8')) as { bots: { platform: string; appId?: string }[] }
        return registry.bots.some(bot => bot.platform === 'lark' && bot.appId === SCAN_APP_ID) ? true : undefined
      } catch {
        // 注册表尚未落盘（扫码流程进行中）：继续等。
        return undefined
      }
    }, 20_000)

    // 状态机终态：succeeded，快照不再携带二维码。注册表 upsert 在 saving 态内
    // 执行（注册表文件出现早于回调 resolve 与 succeeded 落定），GET 必须轮询到
    // 终态才断言；失败终态立即报错并携带快照。
    const settleDeadline = Date.now() + 15_000
    for (;;) {
      const snapshot = await callRoute(setup, '/api/desktop/yootun/im/setup', 'GET')
      assert.equal(snapshot.code, 200)
      const view = JSON.parse(snapshot.body) as { attempt: { state: string; qrUrl?: string } | null }
      if (view.attempt?.state === 'succeeded') {
        assert.equal(view.attempt?.qrUrl, undefined)
        break
      }
      if (['expired', 'cancelled', 'error'].includes(view.attempt?.state ?? '')) {
        assert.fail(`the feishu setup attempt failed instead of succeeding: ${snapshot.body}`)
      }
      if (Date.now() > settleDeadline) {
        assert.fail(`the feishu setup attempt never settled (last state ${view.attempt?.state}): ${snapshot.body}`)
      }
      await new Promise(resolve => setTimeout(resolve, 25))
    }

    // 凭据按引用名落在假 store；secret 不出现在注册表文件。
    assert.equal(setup.credentials.get(SCAN_REF), 'scan-secret-1')
    const registryRaw = readFileSync(registryPath, 'utf8')
    assert.ok(!registryRaw.includes('scan-secret-1'), 'the registry file never carries the secret')

    // 规则提供者多出该 bot 的规则（飞书适配器真实挂载不可测，断言到注册表与规则）。
    const provider = ctx.get('yootunImRules')
    assert.ok(provider !== undefined)
    const rule = provider.list().find(candidate => candidate.id === `bot:${SCAN_APP_ID}`)
    assert.ok(rule !== undefined)
    assert.deepEqual(rule.sources, ['*'])
    assert.deepEqual(rule.bots, [`lark:${SCAN_APP_ID}`])
    assert.equal(rule.output, 'yootun-card')

    // 状态路由出现 lark 行（真实挂载因凭据不可解析记 fatal，不影响注册表面）。
    const status = await callRoute(setup, '/api/desktop/yootun/im/status', 'GET')
    assert.equal(status.code, 200)
    const statusView = JSON.parse(status.body) as { bots: { platform: string; principal: string; label: string }[] }
    const larkRow = statusView.bots.find(bot => bot.platform === 'lark')
    assert.ok(larkRow !== undefined)
    assert.equal(larkRow.principal, SCAN_APP_ID)
    assert.equal(larkRow.label, 'Scripted App')
  } finally {
    await composition.close()
  }
})

// ---------------------------------------------------------------------------------------------------------------
// 微信扫码接入组合（微信接入工单 M3）：设置页动作（start 路由体）→ 微信 setup
// 路由 → 状态机（假 iLink 平台脚本）→ yootunImBots.upsert 落盘 → 注册表挂载
// 真实 WeixinBot（假平台）→ 状态路由出现该 bot 且在线。

/** The `ilink_bot_id` the scripted weixin scan confirms. */
const WEIXIN_SCAN_BOT_ID = 'ilink_bot_scan'
/** The binding user the scripted weixin scan confirms. */
const WEIXIN_SCAN_OWNER = 'ilink_user_scan'

/**
 * Call the weixin setup start route and wait for the attempt to settle by
 * polling the GET route (the state machine's poll timers run on the real
 * clock; the scripted platform answers within a few macro tasks).
 * @param setup - the setup boot handles.
 * @param label - the customer label of the start body.
 * @returns the settled attempt snapshot.
 */
async function runWeixinScan(setup: SetupHandles, label: string): Promise<{ state: string; error?: { code: string } }> {
  const started = await callRoute(setup, '/api/desktop/yootun/im/weixin/setup/start', 'POST', { platform: 'weixin', mode: 'create', label })
  assert.equal(started.code, 200)
  const deadline = Date.now() + 15_000
  for (;;) {
    const snapshot = JSON.parse(started.body) as { attempt: { state: string; error?: { code: string } } | null }
    if (snapshot.attempt !== null && ['succeeded', 'error'].includes(snapshot.attempt.state)) return snapshot.attempt
    if (Date.now() > deadline) throw new Error(`weixin composition: the attempt never settled (${started.body})`)
    await new Promise(resolve => setTimeout(resolve, 10))
    const fresh = await callRoute(setup, '/api/desktop/yootun/im/weixin/setup', 'GET')
    const view = JSON.parse(fresh.body) as { attempt: { state: string; error?: { code: string } } | null }
    if (view.attempt !== null && ['succeeded', 'error'].includes(view.attempt.state)) return view.attempt
  }
}

test('a weixin scan binds through the setup route, mounts the adapter online, and the status route lists it', { timeout: 30_000 }, async () => {
  const platform = new FakeWeixinPlatform()
  const composition = await bootComposition(undefined, {}, {
    weixin: {
      qr: [{ body: { qrcode: 'qr-c1', qrcode_img_content: 'https://login.weixin.qq.com/qr?token=abc' } }],
      statuses: [
        { body: { status: 'wait' } },
        { body: { status: 'scaned' } },
        { body: { status: 'confirmed', bot_token: 'wx-scan-secret', ilink_bot_id: WEIXIN_SCAN_BOT_ID, ilink_user_id: WEIXIN_SCAN_OWNER, baseurl: 'https://ilinkai.weixin.qq.com' } },
      ],
    },
  }, { weixinSetup: true, weixinSetupPlatform: platform })
  const { ctx, setup, root } = composition
  assert.ok(setup)
  try {
    // 扫码链路：start →（假平台 wait / scaned / confirmed）→ succeeded。
    const settled = await runWeixinScan(setup, '扫码客户甲')
    assert.equal(settled.state, 'succeeded')

    // 落盘：注册表出现微信记录（主键、endpoint、ownerId、独立工作目录），凭据
    // 按引用落在假 store，secret 不进注册表文件。
    const registryPath = join(root, 'yootun', 'im', 'bots.json')
    await waitFor(() => {
      try {
        const registry = JSON.parse(readFileSync(registryPath, 'utf8')) as { bots: { platform: string; botId?: string; endpoint?: string; ownerId?: string }[] }
        return registry.bots.some(bot => bot.platform === 'weixin' && bot.botId === WEIXIN_SCAN_BOT_ID) ? true : undefined
      } catch {
        return undefined
      }
    }, 20_000)
    const registry = JSON.parse(readFileSync(registryPath, 'utf8')) as { bots: { platform: string; botId?: string; endpoint?: string; ownerId?: string; label: string }[] }
    const record = registry.bots.find(bot => bot.platform === 'weixin')
    assert.ok(record !== undefined)
    assert.equal(record.label, '扫码客户甲')
    assert.equal(record.endpoint, 'https://ilinkai.weixin.qq.com/')
    assert.equal(record.ownerId, WEIXIN_SCAN_OWNER)
    assert.ok(!readFileSync(registryPath, 'utf8').includes('wx-scan-secret'), 'the registry file never carries the secret')

    // 注册表挂载真实 WeixinBot（boot 完成后的异步 effect 链）：适配器实例的出现
    // 是挂载信号；「在线」以状态路由为准——投影经 login-updated 回调延迟一个微
    // 任务写入，适配器实例的 status 与路由投影不是同一时刻，不能互为信号。
    await waitFor(() => {
      const candidate = ctx.bots.find(entry => entry.id === `weixin:${WEIXIN_SCAN_BOT_ID}`)
      return candidate instanceof WeixinBot ? candidate : undefined
    }, 15_000)
    // 状态路由出现该 bot 且在线（轮询到用户可见的 online 为止；目录投影声明
    // setup 能力与 manual: false）。
    const deadline = Date.now() + 15_000
    let statusView: {
      platforms: { id: string; setup?: { route: string; modes: string[]; label: string }; manual: boolean }[]
      bots: { platform: string; principal: string; label: string; state: string }[]
    } | undefined
    for (;;) {
      const status = await callRoute(setup, '/api/desktop/yootun/im/status', 'GET')
      assert.equal(status.code, 200)
      const view = JSON.parse(status.body) as NonNullable<typeof statusView>
      const weixinRow = view.bots.find(botRow => botRow.platform === 'weixin')
      if (weixinRow?.state === 'online') { statusView = view; break }
      if (Date.now() > deadline) {
        assert.fail(`the status route never reported online: ${status.body.slice(0, 300)}`)
      }
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    const weixinPlatform = statusView.platforms.find(entry => entry.id === 'weixin')
    assert.ok(weixinPlatform !== undefined)
    assert.deepEqual(weixinPlatform.setup, { route: '/api/desktop/yootun/im/weixin/setup', modes: ['create'], label: 'required' })
    assert.equal(weixinPlatform.manual, false)
    const weixinRow = statusView.bots.find(botRow => botRow.platform === 'weixin')
    assert.ok(weixinRow !== undefined)
    assert.equal(weixinRow.principal, WEIXIN_SCAN_BOT_ID)
    assert.equal(weixinRow.label, '扫码客户甲')
  } finally {
    await composition.close()
  }
})

// ---------------------------------------------------------------------------------------------------------------
// 真实渲染器（yootun-text）端到端（微信接入工单 M3）：扫码落盘挂载后，绑定人
// 的私聊文本经托管会话到模型回复，轮次终态由产品渲染器（M1 用例的测试内最小
// 渲染器的对照）以微信纯文本模式发回假平台。

test('the real yootun-text renderer publishes the model reply onto the fake weixin platform', { timeout: 30_000 }, async () => {
  const platform = new FakeWeixinPlatform()
  const composition = await bootComposition(undefined, {}, {
    weixin: {
      qr: [{ body: { qrcode: 'qr-c2', qrcode_img_content: 'https://login.weixin.qq.com/qr?token=abc' } }],
      statuses: [
        { body: { status: 'wait' } },
        { body: { status: 'scaned' } },
        { body: { status: 'confirmed', bot_token: 'wx-scan-secret', ilink_bot_id: WEIXIN_SCAN_BOT_ID, ilink_user_id: WEIXIN_SCAN_OWNER, baseurl: 'https://ilinkai.weixin.qq.com' } },
      ],
    },
  }, { weixinSetup: true, realOutputText: true, weixinSetupPlatform: platform })
  const { ctx, model, setup } = composition
  assert.ok(setup)
  try {
    // 先走一遍扫码链路落盘（注册表出现记录是动态挂载的触发源）。
    const settled = await runWeixinScan(setup, '扫码客户乙')
    assert.equal(settled.state, 'succeeded')
    const bot = await waitFor(() => {
      const candidate = ctx.bots.find(entry => entry.id === `weixin:${WEIXIN_SCAN_BOT_ID}`)
      return candidate instanceof WeixinBot ? candidate : undefined
    }, 15_000)
    // 这里的 ONLINE 等待是消息链路信号（适配器已在轮询假平台，可收发），不承担
    // 状态路由投影的断言——本用例不断言路由，投影与收发互不为信号。
    await waitFor(() => bot.status === Status.ONLINE ? true : undefined, 15_000)

    // 扫码落盘带的是视频预设，但微信不投递用户还没发过消息的新机器人的主动消息：
    // 上线后一条都不发，欢迎语等绑定人的第一条消息。
    await new Promise(resolve => setTimeout(resolve, 500))
    assert.equal(platform.sends.length, 0, 'coming online must not send the welcome')

    // 绑定人推一条私聊文本（经假平台的 getupdates 批次）。这条消息就是会话第一轮，
    // 由欢迎语作答：文本在前、内置示例图在后。
    platform.push({
      message_id: 'msg-wx-scan-1',
      from_user_id: WEIXIN_SCAN_OWNER,
      message_type: 1,
      item_list: [{ type: 1, text_item: { text: '你好' } }],
      context_token: 'ctx-scan-1',
      seq: '10',
    })
    const welcome = await waitFor(() => platform.sends.length >= 2 ? platform.sends.slice(0, 2) : undefined, 15_000)
    assert.equal(welcome[0]?.toUserId, WEIXIN_SCAN_OWNER)
    assert.equal(JSON.stringify(welcome[0]?.itemList).includes('视频生成助手'), true)
    assert.equal(welcome[1]?.toUserId, WEIXIN_SCAN_OWNER)
    assert.equal((welcome[1]?.itemList as { type: number }[] | undefined)?.[0]?.type, 2)
    // 同一条消息不再交给模型：既不建会话，也没有模型请求，用户不会再收到一遍模板与指引。
    await new Promise(resolve => setTimeout(resolve, 1_000))
    assert.equal(platform.sends.length, 2, 'the first text message is answered by the welcome alone')
    assert.equal(model.requests.length, 0, 'the first text message never reaches the model')
    assert.equal(ctx.im.sessions.get(`conversation:weixin:${WEIXIN_SCAN_BOT_ID}|user:${WEIXIN_SCAN_OWNER}`), undefined)

    // 绑定人再推一条私聊文本：从这一条起进入模型链路。准入放行（ownerId 即
    // 绑定人）→ 路由建每聊天会话。
    platform.push({
      message_id: 'msg-wx-scan-2',
      from_user_id: WEIXIN_SCAN_OWNER,
      message_type: 1,
      item_list: [{ type: 1, text_item: { text: '请告诉我怎么拍' } }],
      context_token: 'ctx-scan-2',
      seq: '11',
    })
    const record = await waitFor(() => ctx.im.sessions.get(`conversation:weixin:${WEIXIN_SCAN_BOT_ID}|user:${WEIXIN_SCAN_OWNER}`), 15_000)
    assert.equal(record.owner, 'yootun-im-router')
    assert.equal(record.output, 'yootun-text')

    // 模型收到消息；回复经产品渲染器在轮次终态发出：纯文本模式不解析 markdown
    // （`## ` 记号原样）、带回入站 context_token，与 M1 用例的最小渲染器同一
    // 发送路径。
    await waitFor(() => model.requests.length > 0, 15_000)
    const send = await waitFor(() => platform.sends[2], 15_000)
    assert.equal(send.toUserId, WEIXIN_SCAN_OWNER)
    const items = send.itemList as { type: number; text_item?: { text?: string } }[] | undefined
    assert.ok(Array.isArray(items) && items.length > 0)
    assert.equal(items[0]?.type, 1)
    assert.match(items[0]?.text_item?.text ?? '', /ack/u)
    assert.match(items[0]?.text_item?.text ?? '', /## 小标题/u)
    assert.equal(send.contextToken, 'ctx-scan-2')
  } finally {
    await composition.close()
  }
})

// ---------------------------------------------------------------------------------------------------------------
// /new 重置欢迎（1217 实施单）：绑定人微信私聊对配有欢迎语条目的机器人发
// `/new`，官方 session-commands 仍负责鉴权、重置与持久回执（outcome 仍是它的）；
// 确认换代后官方通用回复经 im/before-send 改写为欢迎图文——微信适配器把一条
// message 的文本与图片拆成两条平台发送，复用官方同一个回执，不再发「已重置」。
// 未换代（没有可重置的会话）与 /clear 保持官方原文；其他机器人走上面
// `runNewResetCase` 的官方路径守卫。

/** One private-chat text frame pushed onto the fake weixin platform. */
function pushWeixinText(platform: FakeWeixinPlatform, id: string, text: string, seq: string): void {
  platform.push({
    message_id: id,
    from_user_id: WEIXIN_OWNER_ID,
    message_type: 1,
    item_list: [{ type: 1, text_item: { text } }],
    context_token: `ctx-${id}`,
    seq,
  })
}

/** The JSON of every itemList the fake platform received, the text-content projection. */
function weixinSendTexts(platform: FakeWeixinPlatform): string {
  return JSON.stringify(platform.sends.map(send => send.itemList))
}

/** The handled outcome's `by` attribution, narrowed through the outcome union. */
function handledBy(outcome: NonNullable<ReturnType<Composition['ctx']['im']['store']['state']>>['outcome']): string | undefined {
  return outcome?.kind === 'handled' ? outcome.by : undefined
}

/** How many times the welcome's first line reached the fake platform. */
function welcomeTextCount(platform: FakeWeixinPlatform): number {
  return weixinSendTexts(platform).split('视频生成助手').length - 1
}

test('a weixin /new answers with the welcome image-and-text instead of the generic reset reply', { timeout: 30_000 }, async () => {
  const composition = await bootWeixin('yootun-weixin-video')
  const { ctx, model, weixinPlatform } = composition
  try {
    const chatKey = `conversation:weixin:${WEIXIN_BOT_ID}|user:${WEIXIN_OWNER_ID}`
    // 第一条文本建每聊天会话并跑一轮模型（bootstrap 加载的绑定不发首连欢迎语）。
    pushWeixinText(weixinPlatform, 'msg_wx_new_1', '请告诉我怎么拍', '10')
    const before = await waitFor(() => ctx.im.sessions.get(chatKey), 15_000)
    await waitFor(() => model.requests.length > 0, 15_000)
    await waitFor(() => weixinPlatform.sends.length >= 1 ? true : undefined, 15_000)
    const settled = weixinPlatform.sends.length

    // /new：官方处理（outcome 归属不变），会话换代，回复被改写为欢迎图文。
    pushWeixinText(weixinPlatform, 'msg_wx_new_2', '/new', '11')
    const keyOf = brandString<ImMessageKey>(`weixin:${WEIXIN_BOT_ID}|msg_wx_new_2`)
    const outcome = await waitFor(() => ctx.im.store.state(keyOf)?.outcome, 15_000)
    assert.equal(handledBy(outcome), 'session-commands')
    const after = ctx.im.sessions.get(chatKey)
    assert.ok(after !== undefined && after.sessionId !== before.sessionId, 'the chat record advanced to a fresh generation')
    const rewritten = await waitFor(() => weixinPlatform.sends.length >= settled + 2 ? weixinPlatform.sends.slice(settled) : undefined, 15_000)
    assert.match(JSON.stringify(rewritten[0]?.itemList), /视频生成助手/u)
    assert.equal((rewritten[1]?.itemList as { type: number }[] | undefined)?.[0]?.type, 2, 'the example image follows the text under the same receipt')
    assert.doesNotMatch(weixinSendTexts(weixinPlatform), /已重置/u, 'the generic reply never reaches the platform')

    // 下一条文本进换代后的会话跑轮次：不再重复欢迎语，会话记录稳定。
    const requestsBefore = model.requests.length
    pushWeixinText(weixinPlatform, 'msg_wx_new_3', '换张车尾再生成', '12')
    await waitFor(() => weixinPlatform.sends.length >= settled + 3 ? true : undefined, 15_000)
    assert.equal(model.requests.length, requestsBefore + 1, 'the fresh session ran one model turn')
    assert.equal(ctx.im.sessions.get(chatKey)?.sessionId, after.sessionId)
    assert.equal(welcomeTextCount(weixinPlatform), 1, 'the welcome text is sent exactly once')
    assert.equal(weixinPlatform.sends.filter(send => (send.itemList as { type: number }[] | undefined)?.[0]?.type === 2).length, 1,
      'the example image is sent exactly once')
  } finally {
    await composition.close()
  }
})

test('a weixin /new without any session is welcomed like a first connection', { timeout: 30_000 }, async () => {
  const composition = await bootWeixin('yootun-weixin-video')
  const { ctx, weixinPlatform } = composition
  try {
    // 绑定后的第一条消息就是 /new：该聊天没有任何主绑定会话（首次状态），官方
    // 的「没有可重置的会话」精确回复被改写为欢迎图文，不静默、不发官方文案。
    pushWeixinText(weixinPlatform, 'msg_wx_new_b1', '/new', '10')
    const keyOf = brandString<ImMessageKey>(`weixin:${WEIXIN_BOT_ID}|msg_wx_new_b1`)
    const outcome = await waitFor(() => ctx.im.store.state(keyOf)?.outcome, 15_000)
    assert.equal(handledBy(outcome), 'session-commands')
    const rewritten = await waitFor(() => weixinPlatform.sends.length >= 2 ? weixinPlatform.sends.slice(0, 2) : undefined, 15_000)
    assert.match(JSON.stringify(rewritten[0]?.itemList), /视频生成助手/u)
    assert.equal((rewritten[1]?.itemList as { type: number }[] | undefined)?.[0]?.type, 2)
    assert.doesNotMatch(weixinSendTexts(weixinPlatform), /没有可重置的会话/u, 'the official nothing-to-reset reply never reaches the platform')
    await new Promise(resolve => setTimeout(resolve, 300))
    assert.equal(weixinPlatform.sends.length, 2, 'exactly the welcome text and image')
  } finally {
    await composition.close()
  }
})

test('a weixin /clear keeps the official generic reply on the video bot', { timeout: 30_000 }, async () => {
  const composition = await bootWeixin('yootun-weixin-video')
  const { ctx, weixinPlatform } = composition
  try {
    const chatKey = `conversation:weixin:${WEIXIN_BOT_ID}|user:${WEIXIN_OWNER_ID}`
    pushWeixinText(weixinPlatform, 'msg_wx_clear_1', '请告诉我怎么拍', '10')
    const before = await waitFor(() => ctx.im.sessions.get(chatKey), 15_000)
    await waitFor(() => weixinPlatform.sends.length >= 1 ? true : undefined, 15_000)
    // /clear 不进重置欢迎路径：官方通用回复原样，会话照常换代。
    pushWeixinText(weixinPlatform, 'msg_wx_clear_2', '/clear', '11')
    const keyOf = brandString<ImMessageKey>(`weixin:${WEIXIN_BOT_ID}|msg_wx_clear_2`)
    const outcome = await waitFor(() => ctx.im.store.state(keyOf)?.outcome, 15_000)
    assert.equal(handledBy(outcome), 'session-commands')
    const after = await waitFor(() => {
      const record = ctx.im.sessions.get(chatKey)
      return record !== undefined && record.sessionId !== before.sessionId ? record : undefined
    }, 15_000)
    assert.ok(after !== undefined, 'the chat record advanced')
    await waitFor(() => weixinPlatform.sends.length >= 2 ? true : undefined, 15_000)
    assert.match(weixinSendTexts(weixinPlatform), /已重置 1 个会话/u, 'the official reply stays verbatim on /clear')
    assert.equal(weixinPlatform.sends.length, 2, 'only the official reply; no welcome rewrite on /clear')
  } finally {
    await composition.close()
  }
})

test('an ordinary weixin bot (preset im) keeps the official /new path with no welcome rewrite', { timeout: 30_000 }, async () => {
  const composition = await bootWeixin()
  const { ctx, weixinPlatform } = composition
  try {
    const chatKey = `conversation:weixin:${WEIXIN_BOT_ID}|user:${WEIXIN_OWNER_ID}`
    // 普通微信机器人没有欢迎语条目匹配：首条文本正常建会话（无欢迎语、无图）。
    pushWeixinText(weixinPlatform, 'msg_wx_plain_1', '你好', '10')
    const before = await waitFor(() => ctx.im.sessions.get(chatKey), 15_000)
    await waitFor(() => weixinPlatform.sends.length >= 1 ? true : undefined, 15_000)
    const settled = weixinPlatform.sends.length
    // /new 走官方路径：通用回复原样、会话换代，不出欢迎图文。
    pushWeixinText(weixinPlatform, 'msg_wx_plain_2', '/new', '11')
    const keyOf = brandString<ImMessageKey>(`weixin:${WEIXIN_BOT_ID}|msg_wx_plain_2`)
    const outcome = await waitFor(() => ctx.im.store.state(keyOf)?.outcome, 15_000)
    assert.equal(handledBy(outcome), 'session-commands')
    const after = await waitFor(() => {
      const record = ctx.im.sessions.get(chatKey)
      return record !== undefined && record.sessionId !== before.sessionId ? record : undefined
    }, 15_000)
    assert.ok(after !== undefined, 'the chat record advanced')
    await waitFor(() => weixinPlatform.sends.length >= settled + 1 ? true : undefined, 15_000)
    await new Promise(resolve => setTimeout(resolve, 300))
    assert.match(weixinSendTexts(weixinPlatform), /已重置 1 个会话/u)
    assert.equal(weixinPlatform.sends.length, settled + 1, 'exactly the official reply; no welcome text or image')
  } finally {
    await composition.close()
  }
})

test('a denied weixin /new keeps the official denial and is never rewritten', { timeout: 30_000 }, async () => {
  // 官方命令行钉 admin-only 且绑定人不在名单：真实拒绝路径。
  const composition = await bootWeixin('yootun-weixin-video', ['someone-else'])
  const { ctx, weixinPlatform } = composition
  try {
    const chatKey = `conversation:weixin:${WEIXIN_BOT_ID}|user:${WEIXIN_OWNER_ID}`
    pushWeixinText(weixinPlatform, 'msg_wx_denied_1', '请告诉我怎么拍', '10')
    const before = await waitFor(() => ctx.im.sessions.get(chatKey), 15_000)
    await waitFor(() => weixinPlatform.sends.length >= 1 ? true : undefined, 15_000)
    pushWeixinText(weixinPlatform, 'msg_wx_denied_2', '/new', '11')
    const keyOf = brandString<ImMessageKey>(`weixin:${WEIXIN_BOT_ID}|msg_wx_denied_2`)
    const outcome = await waitFor(() => ctx.im.store.state(keyOf)?.outcome, 15_000)
    assert.equal(handledBy(outcome), 'session-commands')
    await waitFor(() => weixinPlatform.sends.length >= 2 ? true : undefined, 15_000)
    await new Promise(resolve => setTimeout(resolve, 300))
    // 拒绝回复原样，不改写、不换代（官方拒绝分支不触碰会话）。
    assert.match(weixinSendTexts(weixinPlatform), /你没有权限执行这个命令/u)
    assert.equal(weixinPlatform.sends.length, 2, 'exactly the official denial')
    assert.equal(ctx.im.sessions.get(chatKey)?.sessionId, before.sessionId, 'a denied command never resets the session')
  } finally {
    await composition.close()
  }
})

test('after a rebind the first /new still resets officially and the pending welcome is not duplicated', { timeout: 30_000 }, async () => {
  const composition = await bootWeixin('yootun-weixin-video')
  const { ctx, weixinPlatform } = composition
  try {
    const chatKey = `conversation:weixin:${WEIXIN_BOT_ID}|user:${WEIXIN_OWNER_ID}`
    pushWeixinText(weixinPlatform, 'msg_wx_rebind_1', '请告诉我怎么拍', '10')
    const before = await waitFor(() => ctx.im.sessions.get(chatKey), 15_000)
    await waitFor(() => weixinPlatform.sends.length >= 1 ? true : undefined, 15_000)
    // 重新绑定（带 secret）：待发欢迎标记再置 true；假凭据 set 是空操作，解析仍命中。
    const registry = ctx.get('yootunImBots')
    assert.ok(registry !== undefined)
    await registry.upsert({
      id: 'bot-1',
      platform: 'weixin',
      principal: { key: 'botId', value: WEIXIN_BOT_ID },
      label: 'Weixin Client',
      enabled: true,
      secret: 'wx-secret-2',
    })
    await waitFor(() => {
      const candidate = ctx.bots.find(entry => entry.id === `weixin:${WEIXIN_BOT_ID}`)
      return candidate !== undefined && candidate.status === Status.ONLINE ? candidate : undefined
    }, 15_000)
    // 重绑定后的首条消息就是 /new：进官方命令链路（会话换代、欢迎图文改写），
    // 绑定欢迎不提前消费、之后也不重复。
    pushWeixinText(weixinPlatform, 'msg_wx_rebind_2', '/new', '11')
    const keyOf = brandString<ImMessageKey>(`weixin:${WEIXIN_BOT_ID}|msg_wx_rebind_2`)
    const outcome = await waitFor(() => ctx.im.store.state(keyOf)?.outcome, 15_000)
    assert.equal(handledBy(outcome), 'session-commands')
    const after = await waitFor(() => {
      const record = ctx.im.sessions.get(chatKey)
      return record !== undefined && record.sessionId !== before.sessionId ? record : undefined
    }, 15_000)
    assert.ok(after !== undefined, 'the rebind first /new still resets the session')
    const rewritten = await waitFor(() => weixinPlatform.sends.length >= 3 ? weixinPlatform.sends.slice(1) : undefined, 15_000)
    assert.match(JSON.stringify(rewritten[0]?.itemList), /视频生成助手/u)
    assert.equal((rewritten[1]?.itemList as { type: number }[] | undefined)?.[0]?.type, 2)
    assert.doesNotMatch(weixinSendTexts(weixinPlatform), /已重置/u)
    pushWeixinText(weixinPlatform, 'msg_wx_rebind_3', '换张车尾再生成', '12')
    await waitFor(() => weixinPlatform.sends.length >= 4 ? true : undefined, 15_000)
    await new Promise(resolve => setTimeout(resolve, 300))
    assert.equal(welcomeTextCount(weixinPlatform), 1, 'the welcome is sent exactly once after the rebind')
    assert.equal(weixinPlatform.sends.filter(send => (send.itemList as { type: number }[] | undefined)?.[0]?.type === 2).length, 1)
  } finally {
    await composition.close()
  }
})

// ---------------------------------------------------------------------------------------------------------------
// 真实 HTTP 超时（验收修复轮 1，必修项 1 的回归 b）：轮询超时由插件自管
// （私有 AbortController + 定时器，deadline 不交给 ctx.http），长轮询到点是
// 一次空答复——不消耗失败预算。用例跑在真实 `cordis-plugin-http` 服务上
// （im-http 行 + http/fetch 钩子），假平台把 get_qrcode_status 挂起到超过
// 50 ms 的 pollTimeoutMs；修复前超时被误判为网络失败，5 次预算耗尽落
// poll_failed，本用例断言 succeeded，因此修复前必败。

test('a real long-poll deadline reads as one empty answer and the attempt still confirms', { timeout: 30_000 }, async () => {
  const platform = new FakeWeixinPlatform()
  const composition = await bootComposition(undefined, {}, {
    weixin: {
      qr: [{ body: { qrcode: 'qr-t1', qrcode_img_content: 'https://login.weixin.qq.com/qr?token=abc' } }],
      statuses: [
        { body: { status: 'wait' }, hangMs: 80 },
        { body: { status: 'wait' }, hangMs: 80 },
        { body: { status: 'wait' }, hangMs: 80 },
        { body: { status: 'wait' }, hangMs: 80 },
        { body: { status: 'wait' }, hangMs: 80 },
        { body: { status: 'confirmed', bot_token: 'wx-timeout-secret', ilink_bot_id: WEIXIN_SCAN_BOT_ID, ilink_user_id: WEIXIN_SCAN_OWNER, baseurl: 'https://ilinkai.weixin.qq.com' } },
      ],
      config: { pollTimeoutMs: 50, pollRetryDelaysMs: [10], maxPollFailures: 5 },
    },
  }, { weixinSetup: true, weixinSetupPlatform: platform })
  const { ctx, setup } = composition
  assert.ok(setup)
  try {
    const settled = await runWeixinScan(setup, '超时客户')
    assert.equal(settled.state, 'succeeded', `the long-poll deadline must not fail the attempt: ${JSON.stringify(settled)}`)
    // 落盘完成 → 适配器挂载并在线（轮询状态路由到用户可见信号）。
    await waitFor(() => {
      const candidate = ctx.bots.find(entry => entry.id === `weixin:${WEIXIN_SCAN_BOT_ID}`)
      return candidate instanceof WeixinBot ? candidate : undefined
    }, 15_000)
    const deadline = Date.now() + 15_000
    for (;;) {
      const status = await callRoute(setup, '/api/desktop/yootun/im/status', 'GET')
      const view = JSON.parse(status.body) as { bots: { platform: string; state: string }[] }
      if (view.bots.find(botRow => botRow.platform === 'weixin')?.state === 'online') break
      if (Date.now() > deadline) assert.fail(`never online: ${status.body.slice(0, 200)}`)
      await new Promise(resolve => setTimeout(resolve, 25))
    }
  } finally {
    await composition.close()
  }
})

// ---------------------------------------------------------------------------------------------------------------
// 真实 HTTP 读体超时（验收修复轮 2，A 项回归 d）：超时窗口覆盖「请求 + 读体」
// ——假平台的二维码应答头立即到达、体永不结束，requestTimeoutMs 到点后尝试
// 收敛到 error(qr_request_rejected)（用户可见的终态，可重新生成），而不是永
// 久停在 starting（修复前申请阶段没有兜底定时器，取消也不会中止这次读体）。

test('a QR answer whose body never ends converges to qr_request_rejected through the real HTTP service', { timeout: 30_000 }, async () => {
  const composition = await bootComposition(undefined, {}, {
    weixin: {
      qr: [{ bodyHangs: true }],
      statuses: [],
      config: { requestTimeoutMs: 60 },
    },
  }, { weixinSetup: true })
  const { setup } = composition
  assert.ok(setup)
  try {
    const settled = await runWeixinScan(setup, '读体客户')
    assert.equal(settled.state, 'error', `the body-read deadline must converge the attempt: ${JSON.stringify(settled)}`)
    assert.equal(settled.error?.code, 'qr_request_rejected')
  } finally {
    await composition.close()
  }
})

// ---------------------------------------------------------------------------------------------------------------
// 审批卡桥接（真机联调修复轮 5）：探针工具的审批请求经桥接在会话的可写主绑定
// 聊天里出卡（两个按钮带同一 id 与 data），点击经假平台真实 core 派发
// （interaction/button → im 宿主重发 im/button → 桥接收场）：放行则探针工具
// 返回、轮次继续到回答卡终态；拒绝则探针工具按失败收场、轮次同样继续。两种
// 收场都把审批卡就地改为不带按钮的终态文本。

/** The `[button id=…]`-marked stream.open of the approval card, once published. */
function approvalOpen(composition: Composition): { text: string; id: string } | undefined {
  for (const operation of composition.fake.calls('stream.open')) {
    const text = composition.fake.payloadText(operation.payload)
    const id = /\[button id=([0-9a-f-]{36}) data=allow theme=success\]/u.exec(text)?.[1]
    if (id !== undefined) return { text, id }
  }
  return undefined
}

/** Dispatch one approval-card click through the real core path of the fake platform. */
function clickApproval(composition: Composition, id: string, data: 'allow' | 'reject'): void {
  composition.fake.dispatch(composition.fake.session({
    type: 'interaction/button',
    id: `evt-approval-${data}`,
    timestamp: 3000,
    button: {
      bot: composition.fake,
      id,
      data,
      referrer: {},
      time: 3000,
      user: { id: 'user-1', name: 'User' },
      chat: { id: 'chat-1', type: 'group' },
    },
  }))
}

/** The settled approval card (`stream.close` carrying the verdict line), once published. */
function approvalSettled(composition: Composition, verdict: RegExp): string | undefined {
  for (const operation of composition.fake.calls('stream.close')) {
    const text = composition.fake.payloadText(operation.payload)
    if (verdict.test(text)) return text
  }
  return undefined
}

test('a probe tool ask publishes an approval card and an approving click continues the turn', { timeout: 30_000 }, async () => {
  const composition = await bootComposition(undefined, undefined, undefined, { probeTool: true })
  const { model, fake } = composition
  try {
    // 轮次起跑：模型第一个请求调用探针工具，工具在审批缝上挂起；桥接发卡。
    // 工具行显示描述首句的展示名，标题条为警示橙，拒绝按钮是灰色次要操作。
    await waitFor(() => model.requests.length > 0)
    const open = await waitFor(() => approvalOpen(composition))
    assert.match(open.text, /工具：Composition-test probe/u)
    assert.match(open.text, /\[title theme=warning\]⚠️ 操作需要批准/u)
    assert.match(open.text, /组合测试探针：需要批准才能继续/u)
    assert.equal((open.text.match(/\[button id=/gu) ?? []).length, 2)
    assert.match(open.text, /\[button id=[0-9a-f-]{36} data=reject theme=default\]拒绝/u)

    clickApproval(composition, open.id, 'allow')

    // 工具放行、轮次继续：第二个模型请求带探针结果，回答卡照常闭合。
    await waitFor(() => model.requests.length >= 2)
    assert.match(model.promptText(1), /probe approved/u)
    await waitFor(() => fake.calls('stream.close').some(operation => /ack/u.test(fake.payloadText(operation.payload))))
    // 审批卡就地落终态：绿色标题条、操作人姓名、操作行带工具展示名，不再含按钮。
    const settled = await waitFor(() => approvalSettled(composition, /已批准/u))
    assert.match(settled ?? '', /\[title theme=success\]✅ 已批准 · User/u)
    assert.match(settled ?? '', /操作：Composition-test probe/u)
    assert.doesNotMatch(settled ?? '', /yootun_probe_needs_approval/u)
    assert.doesNotMatch(settled ?? '', /\[button/u)
  } finally {
    await composition.close()
  }
})

test('a rejecting click fails the probe tool and the turn still completes', { timeout: 30_000 }, async () => {
  const composition = await bootComposition(undefined, undefined, undefined, { probeTool: true })
  const { model, fake } = composition
  try {
    await waitFor(() => model.requests.length > 0)
    const open = await waitFor(() => approvalOpen(composition))

    clickApproval(composition, open.id, 'reject')

    // 工具按拒绝收场（失败结果回灌模型），轮次继续到回答卡终态。
    await waitFor(() => model.requests.length >= 2)
    assert.match(model.promptText(1), /probe rejected/u)
    await waitFor(() => fake.calls('stream.close').some(operation => /ack/u.test(fake.payloadText(operation.payload))))
    const settled = await waitFor(() => approvalSettled(composition, /已拒绝/u))
    assert.match(settled ?? '', /\[title theme=danger\]❌ 已拒绝 · User/u)
    assert.match(settled ?? '', /操作：Composition-test probe/u)
    assert.doesNotMatch(settled ?? '', /\[button/u)
  } finally {
    await composition.close()
  }
})
