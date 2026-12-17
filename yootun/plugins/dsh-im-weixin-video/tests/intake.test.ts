/**
 * 入站到达登记：投递成功才可消费、失败只撤销本条、同键重投不更新版本、
 * 非平台原文不可消费、消息 id 映射稳定；按本轮已消费的 relay 用户消息认领
 * 唯一有效登记，认领在同轮后续步骤保持，混合或不足的证据拒绝。适配器解码
 * 占位（空消息、解密失败、不支持类型）不是本人独立正文；注册上下文记录
 * 到达时草稿与代次，真实私聊键按键内原用户核对发送者，收图未静时到达版本
 * 不可凭信。展示完成锁定原身份与原稿原版本：登记必须与之相符才携带展示
 * 授权，展示后登记前漂移、登记期间双主、借父或无精确记录都不可赋权，锁定
 * 只存进程内不落持久化。
 * 运行：`pnpm --filter @yootun/dsh-im-weixin-video test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { brandString } from '@deepseek-ai/dsh-brand'
import { h } from '@deepseek-ai/cordis-plugin-im-core'
import type { ImChatKey, ImMessage, ImMessageKey, ImSourceId } from '@deepseek-ai/dsh-im'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { OperationOwnership } from '../src/operation-store.ts'
import { ArrivalLedger, homeChatUserOf, relayUserMessageIdOf } from '../src/intake.ts'

const SESSION = brandString<SessionId>('session-1')

/** 消息键自增序号；同一次投递的重放显式传同一个序号。 */
let messageSeq = 0

/** 构造一条 IM 消息夹具；`content` 覆盖整个内容树（含 `text` 的词面），`seq` 用于构造单调序号。 */
function messageOf(
  overrides: Partial<Pick<ImMessage, 'key' | 'text' | 'via' | 'sender' | 'chat' | 'seq' | 'content'>> = {},
): ImMessage {
  messageSeq += 1
  const text = overrides.text ?? '确认'
  return {
    key: overrides.key ?? brandString<ImMessageKey>(`bot|chat-message-${messageSeq}`),
    seq: overrides.seq ?? 1,
    chat: overrides.chat ?? { key: 'weixin:bot|chat' as ImChatKey, bot: 'bot', ref: { id: 'chat', type: 'direct' }, source: brandString<ImSourceId>('weixin') },
    sender: overrides.sender ?? { id: 'user', self: false },
    content: overrides.content ?? h('message', h.text(text)),
    text,
    mentions: { self: false, all: false, users: [] },
    addressed: true,
    time: 1,
    via: overrides.via ?? 'platform',
  }
}

/** 原主聊天键与原用户发送者：与所有权记录同源。 */
const HOME_CHAT = 'weixin:bot|chat'
const OWNER_SENDER = 'user'

/** 按公开 Session `user/message` 事件载荷（im relay 来源）构造一条认领证据。 */
function relayEventOf(message: ImMessage): { id: string; source: { kind: string; form: string } } {
  return { id: relayUserMessageIdOf(SESSION, message.key), source: { kind: 'im', form: 'relay' } }
}

test('投递成功补全后可一次性消费；失败撤销只影响本条', async () => {
  const ledger = new ArrivalLedger()
  const first = messageOf()
  const second = messageOf({ text: '确认生成' })
  const handle1 = ledger.register(SESSION, first, 3)
  const handle2 = ledger.register(SESSION, second, 3)
  // 未补全不可消费。
  assert.equal(ledger.consume(SESSION, first.key), undefined)
  handle1.complete()
  handle2.revoke()
  const consumed = ledger.consume(SESSION, first.key)
  assert.ok(consumed !== undefined)
  assert.equal(consumed.deliveryMessageId, relayUserMessageIdOf(SESSION, first.key))
  // 一次性：重复消费返回 undefined；被撤销的登记不可消费。
  assert.equal(ledger.consume(SESSION, first.key), undefined)
  assert.equal(ledger.consume(SESSION, second.key), undefined)
})

test('同键重投不产生第二条记录，也不更新登记时的展示版本', async () => {
  const ledger = new ArrivalLedger()
  const message = messageOf()
  const first = ledger.register(SESSION, message, 3)
  const duplicate = ledger.register(SESSION, message, 7)
  first.complete()
  duplicate.complete()
  const consumed = ledger.consume(SESSION, message.key)
  assert.ok(consumed !== undefined)
  assert.equal(consumed.shownRevisionAtArrival, 3)
  // 撤销句柄只作用于其登记句柄，不影响已登记事实。
  const otherMessage = messageOf()
  const other = ledger.register(SESSION, otherMessage, 1)
  other.revoke()
  assert.equal(ledger.consume(SESSION, message.key), undefined)
})

test('非平台原文不可消费：回声、非文字与系统来源都不承载同意', () => {
  const ledger = new ArrivalLedger()
  const echoMessage = messageOf({ sender: { id: 'bot', self: true } })
  const echo = ledger.register(SESSION, echoMessage, undefined)
  echo.complete()
  assert.equal(ledger.consume(SESSION, echoMessage.key), undefined)
  const imageMessage = messageOf({ text: '[图片 #1.1]' })
  const image = ledger.register(SESSION, imageMessage, undefined)
  image.complete()
  assert.equal(ledger.consume(SESSION, imageMessage.key), undefined)
})

test('消息 id 映射逐字符稳定且区分会话与投递键', () => {
  const id = relayUserMessageIdOf('session-1', 'bot|chat-message-1')
  assert.match(id, /^im-[0-9a-f]{32}$/u)
  assert.equal(id, relayUserMessageIdOf('session-1', 'bot|chat-message-1'))
  assert.notEqual(id, relayUserMessageIdOf('session-2', 'bot|chat-message-1'))
  assert.notEqual(id, relayUserMessageIdOf('session-1', 'bot|chat-message-2'))
})

test('会话退役清空登记；容量按会话修剪已消费记录', () => {
  const ledger = new ArrivalLedger(2)
  const firstMessage = messageOf()
  const first = ledger.register(SESSION, firstMessage, undefined)
  first.complete()
  ledger.consume(SESSION, firstMessage.key)
  const secondMessage = messageOf()
  const second = ledger.register(SESSION, secondMessage, undefined)
  second.complete()
  const thirdMessage = messageOf()
  const third = ledger.register(SESSION, thirdMessage, undefined)
  third.complete()
  // 容量 2：修剪后最早且已消费的记录让位，新登记保留。
  assert.equal(ledger.consume(SESSION, thirdMessage.key)?.messageKey, thirdMessage.key)
  ledger.drop(SESSION)
  assert.equal(ledger.isConsumed(SESSION, firstMessage.key), false)
})

test('登记保存到达顺序与聊天键；同键重投不重排', () => {
  const ledger = new ArrivalLedger()
  const firstMessage = messageOf()
  const secondMessage = messageOf()
  const firstRecord = ledger.register(SESSION, firstMessage, 1)
  const secondRecord = ledger.register(SESSION, secondMessage, 1)
  firstRecord.complete()
  secondRecord.complete()
  const first = ledger.pending(SESSION, firstMessage.key)
  const second = ledger.pending(SESSION, secondMessage.key)
  assert.ok(first !== undefined && second !== undefined)
  assert.equal(first.arrivalSeq + 1, second.arrivalSeq, '同会话登记按到达顺序递增')
  assert.equal(first.chatKey, HOME_CHAT, '登记保存到达时的聊天键供原主核实')
  // 同键重投复用原记录：顺序与版本都不变。
  ledger.register(SESSION, firstMessage, 9).complete()
  assert.equal(ledger.pending(SESSION, firstMessage.key)?.arrivalSeq, first.arrivalSeq)
  assert.equal(ledger.pending(SESSION, firstMessage.key)?.shownRevisionAtArrival, 1)
})

test('认领本轮已消费的 relay 用户消息，并在同轮后续步骤保持', () => {
  const ledger = new ArrivalLedger()
  const firstMessage = messageOf()
  const secondMessage = messageOf({ text: '确认生成' })
  ledger.register(SESSION, firstMessage, 3).complete()
  const second = ledger.register(SESSION, secondMessage, 3)
  second.complete()
  const claimed = ledger.claimArrival(SESSION, { events: [relayEventOf(secondMessage)], homeChat: HOME_CHAT, senderId: OWNER_SENDER })
  assert.ok(claimed.outcome === 'claimed', `应认领唯一有效登记：${claimed.outcome === 'rejected' ? claimed.reason : ''}`)
  assert.equal(claimed.record.messageKey, secondMessage.key)
  // 同轮后续工具步骤重复认领：关联保留，同一记录。
  const again = ledger.claimArrival(SESSION, { events: [relayEventOf(secondMessage)], homeChat: HOME_CHAT, senderId: OWNER_SENDER })
  assert.ok(again.outcome === 'claimed')
  assert.equal(again.record.messageKey, secondMessage.key)
  // 一次性消费后同一证据不再授权：返回原状态由宿主映射。
  ledger.consume(SESSION, secondMessage.key)
  assert.equal(
    ledger.claimArrival(SESSION, { events: [relayEventOf(secondMessage)], homeChat: HOME_CHAT, senderId: OWNER_SENDER }).outcome,
    'rejected',
  )
})

test('空证据与非本轮消息都拒绝认领', () => {
  const ledger = new ArrivalLedger()
  const message = messageOf()
  ledger.register(SESSION, message, 3).complete()
  assert.equal(ledger.claimArrival(SESSION, { events: [], homeChat: HOME_CHAT, senderId: OWNER_SENDER }).outcome, 'rejected')
  // 空账本同样拒绝。
  const empty = new ArrivalLedger()
  assert.equal(empty.claimArrival(SESSION, { events: [relayEventOf(message)], homeChat: HOME_CHAT, senderId: OWNER_SENDER }).outcome, 'rejected')
})

test('混合证据拒绝认领；重复同一事件不构成混合', () => {
  const ledger = new ArrivalLedger()
  const firstMessage = messageOf()
  const secondMessage = messageOf({ text: '确认生成' })
  ledger.register(SESSION, firstMessage, 3).complete()
  ledger.register(SESSION, secondMessage, 3).complete()
  // 两条相互矛盾的消息同一轮被消费：意图不明，拒绝。
  const mixed = ledger.claimArrival(SESSION, { events: [relayEventOf(firstMessage), relayEventOf(secondMessage)], homeChat: HOME_CHAT, senderId: OWNER_SENDER })
  assert.equal(mixed.outcome, 'rejected')
  // 一条可映射、一条不可映射：同样是不确定证据。
  const partly = ledger.claimArrival(SESSION, { events: [relayEventOf(firstMessage), relayEventOf(messageOf())], homeChat: HOME_CHAT, senderId: OWNER_SENDER })
  assert.equal(partly.outcome, 'rejected')
  // 同一事件重复出现（重放）去重后仍是唯一登记；取最新登记避免顺序门拒绝。
  const replayed = ledger.claimArrival(SESSION, { events: [relayEventOf(secondMessage), relayEventOf(secondMessage)], homeChat: HOME_CHAT, senderId: OWNER_SENDER })
  assert.ok(replayed.outcome === 'claimed')
  assert.equal(replayed.record.messageKey, secondMessage.key)
})

test('同键两个在途预占：先撤一方，另一方补全保留最早版本与顺序', () => {
  const ledger = new ArrivalLedger()
  const message = messageOf()
  const first = ledger.register(SESSION, message, 3)
  const retry = ledger.register(SESSION, message, 7)
  first.revoke()
  retry.complete()
  const claimed = ledger.claimArrival(SESSION, { events: [relayEventOf(message)], homeChat: HOME_CHAT, senderId: OWNER_SENDER })
  assert.ok(claimed.outcome === 'claimed', '仍存活的预占补全后记录保留')
  assert.equal(claimed.record.shownRevisionAtArrival, 3, '保留最早登记的版本，不更新到重投版本')
  // 交换次序同样成立：先补全，后撤销的一方不影响已补全的原件。
  const swapped = messageOf({ text: '确认生成' })
  const firstHandle = ledger.register(SESSION, swapped, 2)
  const retryHandle = ledger.register(SESSION, swapped, 9)
  firstHandle.complete()
  retryHandle.revoke()
  const swappedClaim = ledger.claimArrival(SESSION, { events: [relayEventOf(swapped)], homeChat: HOME_CHAT, senderId: OWNER_SENDER })
  assert.ok(swappedClaim.outcome === 'claimed', '先补全后撤销幂等，原件保留')
  assert.equal(swappedClaim.record.shownRevisionAtArrival, 2)
})

test('同一句柄重复撤销幂等；全部预占失败才取消登记', () => {
  const ledger = new ArrivalLedger()
  const message = messageOf()
  const first = ledger.register(SESSION, message, 3)
  const retry = ledger.register(SESSION, message, 7)
  first.revoke()
  first.revoke()
  retry.complete()
  const claimed = ledger.claimArrival(SESSION, { events: [relayEventOf(message)], homeChat: HOME_CHAT, senderId: OWNER_SENDER })
  assert.ok(claimed.outcome === 'claimed', '重复撤销只结算一次，另一个预占补全仍成立')
  assert.equal(claimed.record.shownRevisionAtArrival, 3)
  // 两个预占全部失败：登记取消，证据不再映射。
  const cancelled = messageOf({ text: '确认生成' })
  const firstFailure = ledger.register(SESSION, cancelled, 3)
  const secondFailure = ledger.register(SESSION, cancelled, 7)
  firstFailure.revoke()
  secondFailure.revoke()
  assert.equal(ledger.pending(SESSION, cancelled.key), undefined, '全部失败后登记取消')
  const rejected = ledger.claimArrival(SESSION, { events: [relayEventOf(cancelled)], homeChat: HOME_CHAT, senderId: OWNER_SENDER })
  assert.equal(rejected.outcome, 'rejected')
})

test('带图正文、附件与纯引文不承载同意；引文外独立正文保留', () => {
  const ledger = new ArrivalLedger()
  // 图文同发：正文是对图片的指令，不是授权提交的独立消息（识图能力不受影响，仅无确认资格）。
  const withImage = messageOf({
    text: '确认生成',
    content: h('message', h('img', { src: 'https://media.example.test/6.jpg' }), h.text('确认生成')),
  })
  ledger.register(SESSION, withImage, 1).complete()
  assert.equal(ledger.consume(SESSION, withImage.key), undefined, '带图的消息不能充作确认')
  // 附件同理。
  const withFile = messageOf({
    text: '确认生成',
    content: h('message', h('file', { src: 'https://media.example.test/a.pdf', name: 'a.pdf' }), h.text('确认生成')),
  })
  ledger.register(SESSION, withFile, 1).complete()
  assert.equal(ledger.consume(SESSION, withFile.key), undefined, '带附件的消息不能充作确认')
  // 纯引文：引文内的文本是转述，引用外没有本人正文。
  const quoted = messageOf({
    text: '确认生成',
    content: h('message', h('quote', { id: 'q-1' }, h.text('确认生成'))),
  })
  ledger.register(SESSION, quoted, 1).complete()
  assert.equal(ledger.consume(SESSION, quoted.key), undefined, '纯引文不是确认')
  // 引用之外有本人独立正文：确认资格保留。
  const quotedWithBody = messageOf({
    text: '确认生成',
    content: h('message', h('quote', { id: 'q-2' }, h.text('上一条')), h.text('确认生成')),
  })
  ledger.register(SESSION, quotedWithBody, 1).complete()
  assert.notEqual(ledger.consume(SESSION, quotedWithBody.key), undefined, '引文外的本人正文保留确认资格')
})

test('适配器解码占位的正文不承载同意；正文含占位之外的真实文字时保留', () => {
  const ledger = new ArrivalLedger()
  // 微信适配器在无正文或单项降级时注入的占位词面（decode.ts 契约）：
  // 纯引文的 content 是 `[空消息]`，解密失败项是 `[媒体解密失败]`，
  // 未识别项是 `[不支持的消息类型 <type>]`；它们都不是发送者本人输入。
  for (const placeholder of ['[空消息]', '[媒体解密失败]', '[不支持的消息类型 999]', '[不支持的消息类型 abc]']) {
    const message = messageOf({ text: placeholder, content: h('message', h.text(placeholder)) })
    ledger.register(SESSION, message, 1).complete()
    assert.equal(ledger.consume(SESSION, message.key), undefined, `占位正文不授予确认资格：${placeholder}`)
  }
  // 占位之外仍有本人文字：资格保留，话意交给模型。
  const mixed = messageOf({ text: '确认生成', content: h('message', h.text('确认生成'), h.text('[媒体解密失败]')) })
  ledger.register(SESSION, mixed, 1).complete()
  assert.notEqual(ledger.consume(SESSION, mixed.key), undefined, '占位混合真实文字时保留资格')
  // 语音转写带前缀进入正文：转写是发送者本人的话，保留既有语义。
  const voice = messageOf({ text: '[语音] 确认生成', content: h('message', h.text('[语音] 确认生成')) })
  ledger.register(SESSION, voice, 1).complete()
  assert.notEqual(ledger.consume(SESSION, voice.key), undefined, '语音转写保留既有资格语义')
})

test('主聊天键的原用户段按尾段整取，不按冒号或竖线截断', () => {
  assert.equal(homeChatUserOf('weixin:bot-1|user:user'), 'user')
  assert.equal(homeChatUserOf('weixin:bot-1|user:id:with:colons'), 'id:with:colons')
  assert.equal(homeChatUserOf('weixin:bot-1|user:id|with|pipes'), 'id|with|pipes')
  assert.equal(homeChatUserOf('weixin:bot-1|user:weixin:x|user:y'), 'weixin:x|user:y')
  // 合成键没有 `|user:` 段：解析不出原用户，不据此核对。
  assert.equal(homeChatUserOf('weixin:bot|chat'), undefined)
  assert.equal(homeChatUserOf('chat:1'), undefined)
})

test('注册上下文记录到达时的草稿、代次与收图状态', () => {
  const ledger = new ArrivalLedger()
  const message = messageOf()
  ledger.register(SESSION, message, 2, { draftId: 'draft-1', generation: 3 }).complete()
  const record = ledger.pending(SESSION, message.key)
  assert.ok(record !== undefined)
  assert.equal(record.draftId, 'draft-1', '登记保存到达时的草稿身份')
  assert.equal(record.generation, 3, '登记保存到达时的托管会话代次')
  assert.equal(record.shownRevisionAtArrival, 2, '收图已静时保留到达时展示版本')
  // 同键重投复用原件：上下文不更新已登记事实。
  ledger.register(SESSION, message, 9, { draftId: 'draft-2', generation: 4 }).complete()
  const kept = ledger.pending(SESSION, message.key)
  assert.ok(kept !== undefined)
  assert.equal(kept.draftId, 'draft-1', '重投不更新草稿身份')
  assert.equal(kept.generation, 3, '重投不更新代次')
  // 收图未静时到达版本不可凭信：置为 undefined，消费端版本核对自然拒绝。
  const unsettled = messageOf({ text: '确认生成' })
  ledger.register(SESSION, unsettled, 2, { draftId: 'draft-1', generation: 3, collectUnsettled: true }).complete()
  const unsettledRecord = ledger.pending(SESSION, unsettled.key)
  assert.ok(unsettledRecord !== undefined)
  assert.equal(unsettledRecord.shownRevisionAtArrival, undefined, '收图未静时不把旧展示版本授给本次新文字')
  assert.equal(unsettledRecord.draftId, 'draft-1', '收图未静仍记录到达时草稿身份')
})

test('注册时按主聊天键内的原用户核对发送者', () => {
  const ledger = new ArrivalLedger()
  // 真实微信私聊键 `weixin:<bot>|user:<userId>`：发送者不是键内原用户的登记被拒绝。
  const strangerKey = brandString<ImMessageKey>('bot|chat-stranger')
  const stranger = ledger.register(
    SESSION,
    messageOf({ key: strangerKey, sender: { id: 'other', self: false } }),
    2,
    { draftId: 'draft-1', generation: 1, homeChat: 'weixin:bot-1|user:user' },
  )
  stranger.complete()
  assert.equal(ledger.pending(SESSION, strangerKey), undefined, '发送者与原私聊用户不符的登记被拒绝')
  // 句柄补全与撤销都无效果：登记不存在。
  stranger.revoke()
  // 原用户本人的消息正常登记。
  const ownerKey = brandString<ImMessageKey>('bot|chat-owner')
  const owner = ledger.register(
    SESSION,
    messageOf({ key: ownerKey, sender: { id: 'user', self: false }, text: '确认生成' }),
    2,
    { homeChat: 'weixin:bot-1|user:user' },
  )
  owner.complete()
  assert.notEqual(ledger.pending(SESSION, ownerKey), undefined, '原用户本人的消息正常登记')
  // 合成键没有 `|user:` 段：不做键内核对，身份由认领时的所有权记录核对。
  const syntheticKey = brandString<ImMessageKey>('bot|chat-synthetic')
  const synthetic = ledger.register(
    SESSION,
    messageOf({ key: syntheticKey, sender: { id: 'someone', self: false }, text: '确认生成' }),
    2,
    { homeChat: 'weixin:bot|chat' },
  )
  synthetic.complete()
  assert.notEqual(ledger.pending(SESSION, syntheticKey), undefined, '合成键不按键内段核对发送者')
})

test('图片登记的收集终局由收图流程标记；终局前计入在途', () => {
  const ledger = new ArrivalLedger()
  const image = messageOf({
    text: '[图片 #1.1]',
    content: h('message', h('img', { src: 'https://media.example.test/1.jpg' })),
  })
  const handle = ledger.register(SESSION, image, undefined)
  assert.deepEqual(ledger.uncollectedIdsOf(SESSION), ['1.1'], '预占未完成的图片计入在途')
  handle.complete()
  assert.deepEqual(ledger.uncollectedIdsOf(SESSION), ['1.1'], '已投递尚未纳入收图账本的图片仍计入在途')
  ledger.markCollected(SESSION, image.key)
  assert.deepEqual(ledger.uncollectedIdsOf(SESSION), [], '纳入收图账本后不再计入在途')
  // 幂等：重复标记无副作用。
  ledger.markCollected(SESSION, image.key)
  assert.deepEqual(ledger.uncollectedIdsOf(SESSION), [])
  // 未收集的图片撤回后不再计入：预占撤销即终局删除。
  const second = messageOf({
    seq: 2,
    text: '[图片 #2.1]',
    content: h('message', h('img', { src: 'https://media.example.test/2.jpg' })),
  })
  const revoked = ledger.register(SESSION, second, undefined)
  assert.deepEqual(ledger.uncollectedIdsOf(SESSION), ['2.1'])
  revoked.revoke()
  assert.deepEqual(ledger.uncollectedIdsOf(SESSION), [], '撤销的预占不计入在途')
  // 文字消息没有媒体 id：不计入在途。
  const text = messageOf()
  ledger.register(SESSION, text, 1)
  assert.deepEqual(ledger.uncollectedIdsOf(SESSION), [], '文字登记不产生在途图片')
})

test('认领按主聊天键内的原用户核对所有权身份', () => {
  const ledger = new ArrivalLedger()
  const homeChat = 'weixin:bot-1|user:user'
  const homeChatKey = homeChat as ImChatKey
  const message = messageOf({
    sender: { id: 'user', self: false },
    text: '确认生成',
    chat: { key: homeChatKey, bot: 'bot-1', ref: { id: 'user', type: 'direct' }, source: brandString<ImSourceId>('weixin') },
  })
  ledger.register(SESSION, message, 3, { homeChat }).complete()
  // 所有权记录的原用户与键内段不符：记录与聊天矛盾，从严拒绝。
  assert.equal(
    ledger.claimArrival(SESSION, { events: [relayEventOf(message)], homeChat, senderId: 'someone-else' }).outcome,
    'rejected',
    '原用户来自私聊本身，与键内段不符的所有权身份不用于真实确认',
  )
  const ok = ledger.claimArrival(SESSION, { events: [relayEventOf(message)], homeChat, senderId: 'user' })
  assert.ok(ok.outcome === 'claimed', `键内原用户一致时正常认领：${ok.outcome === 'rejected' ? ok.reason : ''}`)
  // 登记的发送者被替换成第三者时拒绝。
  const stranger = messageOf({
    sender: { id: 'other', self: false },
    text: '确认生成',
    chat: { key: homeChatKey, bot: 'bot-1', ref: { id: 'user', type: 'direct' }, source: brandString<ImSourceId>('weixin') },
  })
  ledger.register(SESSION, stranger, 3).complete()
  assert.equal(
    ledger.claimArrival(SESSION, { events: [relayEventOf(stranger)], homeChat, senderId: 'user' }).outcome,
    'rejected',
    '登记发送者与原私聊用户不符拒绝',
  )
})

// ---------------------------------------------------------------------------------------------------------------
// 展示授权的登记核对：展示完成时锁定原身份（代次、唯一可写主聊天与机器人、
// 归属材料）同原稿原版本一起记录；登记必须与之相符才携带授权。展示后登记前
// 漂移、登记期间双主、借父或无精确记录都不可赋权；拒绝授权不丢到达事实。

/** 固化的归属材料夹具；摘要值只参与相等比较。 */
const OWNERSHIP: OperationOwnership = {
  ownerDigest: 'owner-digest',
  cwdDigest: 'cwd-digest',
  keyDigest: 'key-digest',
  agentPreset: 'yootun-weixin-video',
}

/** 展示锁定夹具：真实私聊键、代次 1、草稿 draft-1 的版本 2。 */
function lockOf(overrides: Partial<{ draftId: string; revision: number; generation: number; chat: string; botId: string; ownership: OperationOwnership }> = {}) {
  return {
    draftId: 'draft-1',
    revision: 2,
    generation: 1,
    chat: 'weixin:bot-1|user:user',
    botId: 'bot-1',
    ownership: OWNERSHIP,
    ...overrides,
  }
}

/** 与锁定相符的登记上下文夹具；成分可显式置为 undefined 模拟借父或双主。 */
function matchedContextOf(overrides: Partial<{ draftId: string; generation: number | undefined; homeChat: string | undefined; botId: string | undefined; ownership: OperationOwnership | undefined }> = {}) {
  return {
    draftId: 'draft-1',
    generation: 1 as number | undefined,
    homeChat: 'weixin:bot-1|user:user' as string | undefined,
    botId: 'bot-1' as string | undefined,
    ownership: OWNERSHIP as OperationOwnership | undefined,
    ...overrides,
  }
}

test('展示锁定相符的登记携带展示授权', () => {
  const ledger = new ArrivalLedger()
  ledger.markDisplayed(SESSION, lockOf())
  const message = messageOf()
  ledger.register(SESSION, message, 2, matchedContextOf()).complete()
  const record = ledger.pending(SESSION, message.key)
  assert.ok(record !== undefined)
  assert.ok(record.authority !== undefined, '登记与展示锁定相符时携带授权')
  assert.equal(record.authority.draftId, 'draft-1')
  assert.equal(record.authority.revision, 2, '授权绑定展示时的原稿版本')
  assert.equal(record.authority.chat, 'weixin:bot-1|user:user')
  assert.equal(record.authority.botId, 'bot-1')
  assert.deepEqual(record.authority.ownership, OWNERSHIP)
  assert.equal(record.shownRevisionAtArrival, 2, '授权与到达版本一致')
})

test('展示后登记前归属或代次漂移：登记不携带授权也不丢到达事实', () => {
  const drifts: readonly { readonly label: string; readonly context: ReturnType<typeof matchedContextOf> }[] = [
    { label: 'owner', context: matchedContextOf({ ownership: { ...OWNERSHIP, ownerDigest: 'other-owner' } }) },
    { label: 'cwd', context: matchedContextOf({ ownership: { ...OWNERSHIP, cwdDigest: 'other-cwd' } }) },
    { label: 'key', context: matchedContextOf({ ownership: { ...OWNERSHIP, keyDigest: 'other-key' } }) },
    { label: 'preset', context: matchedContextOf({ ownership: { ...OWNERSHIP, agentPreset: 'other-preset' } }) },
    { label: 'generation', context: matchedContextOf({ generation: 2 }) },
  ]
  for (const { label, context } of drifts) {
    const ledger = new ArrivalLedger()
    ledger.markDisplayed(SESSION, lockOf())
    const message = messageOf()
    ledger.register(SESSION, message, 2, context).complete()
    const record = ledger.pending(SESSION, message.key)
    assert.ok(record !== undefined, `${label} 漂移后登记仍然保存到达事实`)
    assert.equal(record.authority, undefined, `${label} 漂移后的登记不携带展示授权`)
    assert.equal(record.shownRevisionAtArrival, 2, `${label} 漂移只拒绝授权，不丢到达版本事实`)
  }
})

test('登记期间双主并存不获授权，恢复唯一主后重投不补授权、新消息正常授权', () => {
  const ledger = new ArrivalLedger()
  ledger.markDisplayed(SESSION, lockOf())
  // 双主期间到达：唯一可写主聊天不可考，登记事实不含聊天身份，不携带授权。
  const duringDual = messageOf()
  ledger.register(SESSION, duringDual, 2, matchedContextOf({ homeChat: undefined, botId: undefined })).complete()
  assert.equal(ledger.pending(SESSION, duringDual.key)?.authority, undefined, '歧义绑定期间到达的文字不获授权')
  // 恢复唯一主后同键重投：复用原件，不借恢复后的单主补授权。
  ledger.register(SESSION, duringDual, 2, matchedContextOf()).complete()
  assert.equal(ledger.pending(SESSION, duringDual.key)?.authority, undefined, '重投不借恢复后的单主补授权')
  // 恢复后到达的新消息按本次登记正常授权。
  const afterRestore = messageOf({ text: '确认生成' })
  ledger.register(SESSION, afterRestore, 2, matchedContextOf()).complete()
  assert.ok(ledger.pending(SESSION, afterRestore.key)?.authority !== undefined, '恢复唯一主后的新登记正常授权')
})

test('身份事实缺席的登记不可赋权', () => {
  const missingCases: readonly { readonly label: string; readonly context: ReturnType<typeof matchedContextOf> }[] = [
    { label: '无精确记录', context: matchedContextOf({ generation: undefined, homeChat: undefined, botId: undefined, ownership: undefined }) },
    { label: '无代次', context: matchedContextOf({ generation: undefined }) },
    { label: '无主聊天', context: matchedContextOf({ homeChat: undefined }) },
    { label: '无机器人', context: matchedContextOf({ botId: undefined }) },
    { label: '无归属材料', context: matchedContextOf({ ownership: undefined }) },
  ]
  for (const { label, context } of missingCases) {
    const ledger = new ArrivalLedger()
    ledger.markDisplayed(SESSION, lockOf())
    const message = messageOf()
    ledger.register(SESSION, message, 2, context).complete()
    assert.equal(ledger.pending(SESSION, message.key)?.authority, undefined, `${label}的登记不可赋权`)
  }
})

test('草稿变更或版本前进后的登记不继承旧展示授权', () => {
  const ledger = new ArrivalLedger()
  ledger.markDisplayed(SESSION, lockOf())
  const bumped = messageOf()
  ledger.register(SESSION, bumped, 3, matchedContextOf()).complete()
  assert.equal(ledger.pending(SESSION, bumped.key)?.authority, undefined, '版本前进后旧锁定不赋权')
  const changed = messageOf({ text: '确认生成' })
  ledger.register(SESSION, changed, 2, matchedContextOf({ draftId: 'draft-2' })).complete()
  assert.equal(ledger.pending(SESSION, changed.key)?.authority, undefined, '换稿后旧锁定不赋权')
})

test('收图未静的登记不可凭信也不携带授权', () => {
  const ledger = new ArrivalLedger()
  ledger.markDisplayed(SESSION, lockOf())
  const message = messageOf()
  ledger.register(SESSION, message, 2, { ...matchedContextOf(), collectUnsettled: true }).complete()
  const record = ledger.pending(SESSION, message.key)
  assert.ok(record !== undefined)
  assert.equal(record.shownRevisionAtArrival, undefined, '收图未静时到达版本记 undefined')
  assert.equal(record.authority, undefined, '收图未静时展示版本不可凭信，也不赋权')
})

test('展示锁定按会话隔离：新展示覆盖旧锁定，退役清除', () => {
  const ledger = new ArrivalLedger()
  ledger.markDisplayed(SESSION, lockOf({ revision: 2 }))
  ledger.markDisplayed(SESSION, lockOf({ revision: 5 }))
  assert.equal(ledger.displayedAuthorityOf(SESSION)?.revision, 5, '新展示覆盖旧锁定')
  const other = brandString<SessionId>('session-2')
  assert.equal(ledger.displayedAuthorityOf(other), undefined, '锁定按会话隔离')
  ledger.drop(SESSION)
  assert.equal(ledger.displayedAuthorityOf(SESSION), undefined, '会话退役清除锁定')
})

// ---------------------------------------------------------------------------------------------------------------
// 会话身份门的登记核对：到达身份四项成分齐全时固化进登记，与展示授权无关；
// 消费时与当前身份全项比较。借父、双主或归属不全期间的到达不固化身份，身份
// 恢复后也不放行。

/** 与固化身份一致的会话门夹具。 */
function sessionGateOf(overrides: Partial<{ generation: number; chat: string; botId: string; ownership: OperationOwnership }> = {}) {
  return { generation: 1, chat: 'weixin:bot-1|user:user', botId: 'bot-1', ownership: OWNERSHIP, ...overrides }
}

test('会话身份门：登记固化完整身份且与门全项一致时放行', () => {
  const ledger = new ArrivalLedger()
  const message = messageOf({ chat: { key: 'weixin:bot-1|user:user' as ImChatKey, bot: 'bot-1', ref: { id: 'chat', type: 'direct' }, source: brandString<ImSourceId>('weixin') } })
  ledger.register(SESSION, message, undefined, matchedContextOf()).complete()
  const record = ledger.pending(SESSION, message.key)
  assert.ok(record !== undefined)
  assert.ok(record.identity !== undefined, '成分齐全的登记固化到达身份')
  const claim = ledger.claimArrival(SESSION, {
    events: [relayEventOf(message)],
    homeChat: 'weixin:bot-1|user:user',
    senderId: 'user',
    sessionGate: sessionGateOf(),
  })
  assert.ok(claim.outcome === 'claimed', `固化身份与门一致时放行：${claim.outcome === 'rejected' ? claim.reason : 'claimed'}`)
})

test('会话身份门：借父或双主期间到达不固化身份，身份恢复后仍拒绝', () => {
  const ledger = new ArrivalLedger()
  const message = messageOf({ chat: { key: 'weixin:bot-1|user:user' as ImChatKey, bot: 'bot-1', ref: { id: 'chat', type: 'direct' }, source: brandString<ImSourceId>('weixin') } })
  ledger.register(SESSION, message, undefined, matchedContextOf({ homeChat: undefined, botId: undefined, ownership: undefined })).complete()
  const record = ledger.pending(SESSION, message.key)
  assert.ok(record !== undefined)
  assert.equal(record.identity, undefined, '成分不全的到达不固化身份')
  const claim = ledger.claimArrival(SESSION, {
    events: [relayEventOf(message)],
    homeChat: 'weixin:bot-1|user:user',
    senderId: 'user',
    sessionGate: sessionGateOf(),
  })
  assert.ok(claim.outcome === 'rejected' && claim.reason === 'arrival_identity_missing', `身份恢复后不放行：${claim.outcome === 'claimed' ? 'claimed' : claim.reason}`)
})

test('会话身份门：固化身份与门任一成分不符都拒绝', () => {
  const ledger = new ArrivalLedger()
  const message = messageOf({ chat: { key: 'weixin:bot-1|user:user' as ImChatKey, bot: 'bot-1', ref: { id: 'chat', type: 'direct' }, source: brandString<ImSourceId>('weixin') } })
  ledger.register(SESSION, message, undefined, matchedContextOf()).complete()
  for (const [label, gate] of [
    ['代次', sessionGateOf({ generation: 2 })],
    ['主聊天', sessionGateOf({ chat: 'weixin:bot-1|user:other' })],
    ['机器人', sessionGateOf({ botId: 'bot-2' })],
    ['归属材料', sessionGateOf({ ownership: { ...OWNERSHIP, ownerDigest: 'other' } })],
  ] as const) {
    const claim = ledger.claimArrival(SESSION, {
      events: [relayEventOf(message)],
      homeChat: 'weixin:bot-1|user:user',
      senderId: 'user',
      sessionGate: gate,
    })
    assert.ok(claim.outcome === 'rejected' && claim.reason === 'arrival_identity_drifted', `${label}漂移拒绝：${claim.outcome === 'claimed' ? 'claimed' : claim.reason}`)
  }
})

test('会话身份门缺席时不核对到达身份', () => {
  const ledger = new ArrivalLedger()
  const message = messageOf({ chat: { key: 'weixin:bot-1|user:user' as ImChatKey, bot: 'bot-1', ref: { id: 'chat', type: 'direct' }, source: brandString<ImSourceId>('weixin') } })
  ledger.register(SESSION, message, undefined, matchedContextOf({ homeChat: undefined, botId: undefined, ownership: undefined })).complete()
  const claim = ledger.claimArrival(SESSION, {
    events: [relayEventOf(message)],
    homeChat: 'weixin:bot-1|user:user',
    senderId: 'user',
  })
  assert.ok(claim.outcome === 'claimed', `缺省输入与旧调用方兼容：${claim.outcome === 'rejected' ? claim.reason : 'claimed'}`)
})
