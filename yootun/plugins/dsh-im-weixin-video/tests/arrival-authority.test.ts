/**
 * 入站到达登记的确认资格边界：重投失败只撤销本次预占，不删除已补全或已消费的
 * 原件；已消费键被修剪后不得因重新登记而再次获得授权；认领只接受本轮已消费的
 * relay 用户消息，更新入站停派发，消费不丢顺序，陈旧消息不可补授权。注册上下
 * 文保存到达时的草稿、代次与收图状态：收图未静时到达版本不可凭信，撤销预占
 * 后的新消息按本次到达版本正常授权，三参调用保持原语义。提供消费身份时，认领
 * 还核对登记携带的展示授权：无授权或登记后身份漂移都拒绝，缺省输入保持原语义。
 * 运行：`pnpm --filter @yootun/dsh-im-weixin-video test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { h } from '@deepseek-ai/cordis-plugin-im-core'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ImChatKey, ImMessage, ImMessageKey, ImSourceId } from '@deepseek-ai/dsh-im'
import type { OperationOwnership } from '../src/operation-store.ts'
import { ArrivalLedger, relayUserMessageIdOf } from '../src/intake.ts'

/** 一条平台用户文字消息；`seq` 用于构造真实会话的单调序号（存储时分配、每聊天递增）。 */
function textMessage(key: string, chatKey: string = 'weixin:bot|chat', seq: number = 1): ImMessage {
  return {
    key: brandString<ImMessageKey>(key),
    seq,
    chat: { key: brandString<ImChatKey>(chatKey), bot: 'bot', ref: { id: 'chat', type: 'direct' }, source: brandString<ImSourceId>('weixin') },
    sender: { id: 'user', name: 'user', self: false },
    content: h('message', h.text('确认')),
    text: '确认',
    mentions: { self: false, all: false, users: [] },
    addressed: true,
    time: 1,
    via: 'platform',
  }
}

/** 一条平台用户图片消息：无独立正文，不能承载同意。 */
function imageMessage(key: string): ImMessage {
  return { ...textMessage(key), text: '[图片 #1.1]', content: h('message', h.text('[图片 #1.1]')) }
}

/** 原主聊天键与原用户发送者：与所有权记录同源。 */
const HOME_CHAT = 'weixin:bot|chat'
const OWNER_SENDER = 'user'
const SESSION = 'auth-session'

/** 按公开 Session `user/message` 事件载荷（im relay 来源）构造一条认领证据。 */
function relayEventOf(session: string, key: string): { id: string; source: { kind: string; form: string } } {
  return { id: relayUserMessageIdOf(session, key), source: { kind: 'im', form: 'relay' } }
}

test('重投失败的撤销不删除已补全的原件', () => {
  const ledger = new ArrivalLedger()
  ledger.register('s1', textMessage('m-1'), 3).complete()
  // 同一消息键重投：登记复用原件，本次投递失败撤销不得影响原件资格。
  ledger.register('s1', textMessage('m-1'), 3).revoke()
  assert.notEqual(ledger.pending('s1', 'm-1'), undefined, '已补全的原件必须保留消费资格')
  assert.equal(ledger.pending('s1', 'm-1')?.shownRevisionAtArrival, 3, '重投不更新已登记的展示版本')
})

test('已消费键被修剪后重新登记不得再获授权', () => {
  const ledger = new ArrivalLedger(1)
  const first = ledger.register('s1', textMessage('m-1'), 2)
  first.complete()
  assert.notEqual(ledger.consume('s1', 'm-1'), undefined)
  // 容量满：新登记修剪掉已消费记录。
  ledger.register('s1', textMessage('m-2'), 2).complete()
  // 平台重投旧键：不得因重新登记而再次成为可消费的确认。
  const retry = ledger.register('s1', textMessage('m-1'), 5)
  retry.complete()
  assert.equal(ledger.pending('s1', 'm-1'), undefined, '已消费键重投不得再获授权')
  assert.equal(ledger.consume('s1', 'm-1'), undefined)
  assert.equal(ledger.isConsumed('s1', 'm-1'), true, '已消费事实在修剪后仍可核对')
  assert.notEqual(ledger.pending('s1', 'm-2'), undefined, '墓碑不影响其他键的正常资格')
})

test('撤销只影响未补全的本次预占，补全句柄失效不复活记录', () => {
  const ledger = new ArrivalLedger()
  const first = ledger.register('s1', textMessage('m-1'), 1)
  first.revoke()
  assert.equal(ledger.pending('s1', 'm-1'), undefined, '未补全预占撤销后删除')
  const second = ledger.register('s1', textMessage('m-1'), 1)
  // 先前预占的补全句柄在记录被删除后到达：不得让记录脱离账本后复活资格。
  second.revoke()
  first.complete()
  assert.equal(ledger.pending('s1', 'm-1'), undefined, '脱离账本的旧预占补全无效')
})

test('非 relay 来源与未登记投递不构成确认', () => {
  const ledger = new ArrivalLedger()
  const message = textMessage('m-1')
  ledger.register(SESSION, message, 3).complete()
  const claimOf = (events: readonly { id: string; source: { kind: string; form: string } }[]) =>
    ledger.claimArrival(SESSION, { events, homeChat: HOME_CHAT, senderId: OWNER_SENDER })
  // 直接注入的用户消息（kind=user）不是平台入站。
  assert.equal(claimOf([{ id: relayUserMessageIdOf(SESSION, 'm-1'), source: { kind: 'user', form: '' } }]).outcome, 'rejected')
  // im 来源但非 relay 形态（如召回）同样不是真实入站。
  assert.equal(claimOf([{ id: relayUserMessageIdOf(SESSION, 'm-1'), source: { kind: 'im', form: 'recall' } }]).outcome, 'rejected')
  // 判图投递 collect:<roundId> 及其 retry 是 relay 但从未登记：映射不中即拒绝。
  assert.equal(claimOf([relayEventOf(SESSION, 'collect:r1')]).outcome, 'rejected')
  assert.equal(claimOf([relayEventOf(SESSION, 'collect:r1:retry')]).outcome, 'rejected')
})

test('更新入站使旧证据停派发；投递撤销后顺序资格恢复', () => {
  const ledger = new ArrivalLedger()
  const confirmed = textMessage('m-1')
  ledger.register(SESSION, confirmed, 3).complete()
  const claimed = ledger.claimArrival(SESSION, { events: [relayEventOf(SESSION, 'm-1')], homeChat: HOME_CHAT, senderId: OWNER_SENDER })
  assert.ok(claimed.outcome === 'claimed')
  // 上传中收到一张图（投递在途、未补全）：停派发。
  const incoming = imageMessage('m-2')
  const handle = ledger.register(SESSION, incoming, 3)
  assert.equal(ledger.claimArrival(SESSION, { events: [relayEventOf(SESSION, 'm-1')], homeChat: HOME_CHAT, senderId: OWNER_SENDER }).outcome, 'rejected')
  assert.equal(ledger.hasNewerInbound(SESSION, claimed.record), true, '未补全的图片也计入更新入站')
  // 该次投递失败撤销：只撤销本条预占，先前认领恢复有效。
  handle.revoke()
  const resumed = ledger.claimArrival(SESSION, { events: [relayEventOf(SESSION, 'm-1')], homeChat: HOME_CHAT, senderId: OWNER_SENDER })
  assert.ok(resumed.outcome === 'claimed', '撤销的预占不得让旧证据永久失效')
  assert.equal(ledger.hasNewerInbound(SESSION, resumed.record), false)
  // 新的文字（可能是取消）补全到达：停派发。
  ledger.register(SESSION, textMessage('m-3'), 3).complete()
  assert.equal(ledger.hasNewerInbound(SESSION, resumed.record), true)
})

test('重复到达失败不撤销他次登记的认领资格', () => {
  const ledger = new ArrivalLedger()
  ledger.register(SESSION, textMessage('m-1'), 3).complete()
  const failing = ledger.register(SESSION, textMessage('m-2'), 3)
  const kept = ledger.register(SESSION, textMessage('m-3'), 3)
  kept.complete()
  failing.revoke()
  assert.equal(ledger.pending(SESSION, 'm-1') === undefined, false)
  assert.equal(ledger.pending(SESSION, 'm-3') === undefined, false)
  const claim = ledger.claimArrival(SESSION, { events: [relayEventOf(SESSION, 'm-3')], homeChat: HOME_CHAT, senderId: OWNER_SENDER })
  assert.ok(claim.outcome === 'claimed', '他次登记不因另一次投递失败失去顺序资格')
  assert.equal(claim.record.messageKey, 'm-3')
})

test('发送者与原主聊天不符的登记拒绝确认', () => {
  const ledger = new ArrivalLedger()
  const otherChat = textMessage('m-1', 'weixin:bot|other')
  ledger.register(SESSION, otherChat, 3).complete()
  assert.equal(
    ledger.claimArrival(SESSION, { events: [relayEventOf(SESSION, 'm-1')], homeChat: HOME_CHAT, senderId: OWNER_SENDER }).outcome,
    'rejected',
    '非原主聊天的消息不是确认',
  )
  const sameChat = ledger.register(SESSION, textMessage('m-2'), 3)
  sameChat.complete()
  assert.equal(
    ledger.claimArrival(SESSION, { events: [relayEventOf(SESSION, 'm-2')], homeChat: HOME_CHAT, senderId: 'someone-else' }).outcome,
    'rejected',
    '发送者与原用户不符拒绝',
  )
  const ok = ledger.claimArrival(SESSION, { events: [relayEventOf(SESSION, 'm-2')], homeChat: HOME_CHAT, senderId: OWNER_SENDER })
  assert.ok(ok.outcome === 'claimed')
})

test('消费不丢顺序：已消费记录仍参与更新入站核对', () => {
  const ledger = new ArrivalLedger()
  const confirmed = textMessage('m-1')
  const handle = ledger.register(SESSION, confirmed, 3)
  handle.complete()
  const claimed = ledger.claimArrival(SESSION, { events: [relayEventOf(SESSION, 'm-1')], homeChat: HOME_CHAT, senderId: OWNER_SENDER })
  assert.ok(claimed.outcome === 'claimed')
  ledger.consume(SESSION, 'm-1')
  // 上传后核对：消费后的记录自己不算更新入站。
  assert.equal(ledger.hasNewerInbound(SESSION, claimed.record), false)
  // 随后到达的未补全消息仍是更新入站，消费不丢序。
  ledger.register(SESSION, imageMessage('m-2'), 3)
  assert.equal(ledger.hasNewerInbound(SESSION, claimed.record), true)
})

test('陈旧消息不可借新版本补授权', () => {
  const ledger = new ArrivalLedger()
  const stale = textMessage('m-1')
  ledger.register(SESSION, stale, 2).complete()
  const claimed = ledger.claimArrival(SESSION, { events: [relayEventOf(SESSION, 'm-1')], homeChat: HOME_CHAT, senderId: OWNER_SENDER })
  assert.ok(claimed.outcome === 'claimed')
  assert.equal(claimed.record.shownRevisionAtArrival, 2, '登记保留到达时版本，新版本核对由宿主比较')
  // 新版本展示后 B 到达并补全：旧键已非最新输入，不得再确认。
  ledger.register(SESSION, textMessage('m-2'), 5).complete()
  assert.equal(ledger.claimArrival(SESSION, { events: [relayEventOf(SESSION, 'm-1')], homeChat: HOME_CHAT, senderId: OWNER_SENDER }).outcome, 'rejected')
  const fresh = ledger.claimArrival(SESSION, { events: [relayEventOf(SESSION, 'm-2')], homeChat: HOME_CHAT, senderId: OWNER_SENDER })
  assert.ok(fresh.outcome === 'claimed')
  assert.equal(fresh.record.shownRevisionAtArrival, 5)
})

test('账本满后早到未授权旧键重投不得借新版本复活', () => {
  const ledger = new ArrivalLedger(3)
  // 旧键补全但未被消费：随后更晚的消息把它挤出队列（未消费不入墓碑）。
  const stale = textMessage('m-1', 'weixin:bot|chat', 1)
  ledger.register(SESSION, stale, 1).complete()
  for (let seq = 2; seq <= 4; seq++) {
    ledger.register(SESSION, textMessage(`m-${seq}`, 'weixin:bot|chat', seq), 1).complete()
  }
  // 平台重投旧键：真实 IM 的 seq 每聊天单调，更旧序号证明这是早到旧输入的回放，
  // 即使键已移出有界队列也不得按新登记复活。
  const retry = ledger.register(SESSION, textMessage('m-1', 'weixin:bot|chat', 1), 5)
  retry.complete()
  assert.equal(ledger.pending(SESSION, 'm-1'), undefined, '早到未授权旧键重投不获得新版本')
  assert.equal(ledger.consume(SESSION, 'm-1'), undefined)
})

test('已消费键的墓碑溢出后重投同样不得复活', () => {
  const ledger = new ArrivalLedger(3)
  // 旧键消费后，持续的新消费把墓碑本身挤出有界集合。
  ledger.register(SESSION, textMessage('m-1', 'weixin:bot|chat', 1), 1).complete()
  assert.notEqual(ledger.consume(SESSION, 'm-1'), undefined)
  for (let seq = 2; seq <= 9; seq++) {
    const message = textMessage(`m-${seq}`, 'weixin:bot|chat', seq)
    ledger.register(SESSION, message, 1).complete()
    ledger.consume(SESSION, message.key)
  }
  // 平台重投旧键：墓碑已溢出，单调 seq 仍拒绝复活。
  const retry = ledger.register(SESSION, textMessage('m-1', 'weixin:bot|chat', 1), 5)
  retry.complete()
  assert.equal(ledger.pending(SESSION, 'm-1'), undefined, '已消费旧键重投不因墓碑溢出而复活')
  assert.equal(ledger.consume(SESSION, 'm-1'), undefined)
  assert.equal(ledger.isConsumed(SESSION, 'm-1'), false, '溢出墓碑不再声称已消费事实，只拒绝再授权')
})

test('更晚到达的新键与相同序号的合成键不因水位拒绝', () => {
  const ledger = new ArrivalLedger(3)
  // 让账本满过一轮：旧键被挤出，水位推进到更晚序号。
  ledger.register(SESSION, textMessage('m-1', 'weixin:bot|chat', 1), 1).complete()
  for (let seq = 2; seq <= 4; seq++) {
    ledger.register(SESSION, textMessage(`m-${seq}`, 'weixin:bot|chat', seq), 1).complete()
  }
  // 正常新键：序号晚于水位，正常登记并保留到达时版本。
  const fresh = ledger.register(SESSION, textMessage('m-5', 'weixin:bot|chat', 5), 4)
  fresh.complete()
  const pending = ledger.pending(SESSION, 'm-5')
  assert.notEqual(pending, undefined, '正常新键不因旧键重投拒绝而受影响')
  assert.equal(pending?.shownRevisionAtArrival, 4)
  // 合成重复序号：不同键携带相同 seq（等于水位），不得误伤。
  const synthetic = ledger.register(SESSION, textMessage('m-6', 'weixin:bot|chat', 5), 4)
  synthetic.complete()
  assert.notEqual(ledger.pending(SESSION, 'm-6'), undefined, '序号不小于水位的键正常登记')
})

test('全部预占失败取消后，同键的全新登记按新版本授权', () => {
  const ledger = new ArrivalLedger()
  const message = textMessage('m-1')
  const first = ledger.register(SESSION, message, 1)
  const retry = ledger.register(SESSION, textMessage('m-1'), 2)
  first.revoke()
  retry.revoke()
  assert.equal(ledger.pending(SESSION, 'm-1'), undefined, '两次预占都失败，登记取消')
  // 全新登记（同键重投）是新的到达：按本次登记的版本授权，不继承旧预占。
  const fresh = ledger.register(SESSION, textMessage('m-1'), 5)
  fresh.complete()
  const pending = ledger.pending(SESSION, 'm-1')
  assert.notEqual(pending, undefined, '重新登记的键按新版本授权')
  assert.equal(pending?.shownRevisionAtArrival, 5)
})

test('收图未静时到达版本不可凭信；撤销预占后的新消息按本次到达版本授权', () => {
  const ledger = new ArrivalLedger()
  // 文字确认到达时收图未静（到达上下文标注）：不把旧展示版本授给本次新文字。
  const duringCollect = ledger.register(SESSION, textMessage('m-1'), 2, {
    draftId: 'draft-1',
    generation: 1,
    collectUnsettled: true,
  })
  duringCollect.complete()
  const unsettled = ledger.pending(SESSION, 'm-1')
  assert.notEqual(unsettled, undefined, '登记存在，消费端凭到达版本核对自然拒绝')
  assert.equal(unsettled?.shownRevisionAtArrival, undefined, '收图未静时到达版本记 undefined')
  assert.equal(unsettled?.draftId, 'draft-1', '到达时的草稿身份仍保留')
  assert.equal(unsettled?.generation, 1, '到达时的托管会话代次仍保留')
  // 同键重投复用原件：不借重投把版本补回来。
  ledger.register(SESSION, textMessage('m-1'), 7, { collectUnsettled: false }).complete()
  assert.equal(ledger.pending(SESSION, 'm-1')?.shownRevisionAtArrival, undefined, '重投不更新已登记版本')
  // 预占撤销（收图恢复已静）后的全新消息按本次到达版本正常授权。
  const afterQuiet = ledger.register(SESSION, textMessage('m-2'), 2)
  afterQuiet.complete()
  const quiet = ledger.pending(SESSION, 'm-2')
  assert.notEqual(quiet, undefined)
  assert.equal(quiet?.shownRevisionAtArrival, 2, '收图已静的新消息按到达版本授权')
})

test('三参注册与上下文注册并存；上下文不改变撤销与消费语义', () => {
  const ledger = new ArrivalLedger()
  // 三参调用（无上下文）保持原语义。
  const legacy = ledger.register(SESSION, textMessage('m-1'), 3)
  legacy.complete()
  assert.notEqual(ledger.consume(SESSION, 'm-1'), undefined, '三参注册的登记照常一次性消费')
  // 上下文注册的记录同样走撤销与消费路径。
  const contextual = ledger.register(SESSION, textMessage('m-2'), 4, { draftId: 'draft-9', generation: 2 })
  contextual.revoke()
  assert.equal(ledger.consume(SESSION, 'm-2'), undefined, '撤销的上下文登记不可消费')
  const retried = ledger.register(SESSION, textMessage('m-2'), 4, { draftId: 'draft-9', generation: 2 })
  retried.complete()
  const consumed = ledger.consume(SESSION, 'm-2')
  assert.ok(consumed !== undefined, '重投补全后照常消费')
  assert.equal(consumed.draftId, 'draft-9', '消费返回的记录携带到达时草稿身份')
  assert.equal(consumed.generation, 2, '消费返回的记录携带到达时代次')
})

// ---------------------------------------------------------------------------------------------------------------
// 展示授权的消费核对：提供当前会话身份事实时，认领核对登记携带的展示授权。
// 展示前登记、身份漂移期间登记或借父登记都没有授权，拒绝；登记之后归属漂移，
// 消费也拒绝；不提供消费身份的认领保持原有语义。

/** 固化的归属材料夹具；摘要值只参与相等比较。 */
const OWNERSHIP: OperationOwnership = {
  ownerDigest: 'owner-digest',
  cwdDigest: 'cwd-digest',
  keyDigest: 'key-digest',
  agentPreset: 'yootun-weixin-video',
}

/** 与展示锁定同源的消费身份事实夹具。 */
function identityOf(overrides: Partial<{ generation: number | undefined; chat: string | undefined; botId: string | undefined; ownership: OperationOwnership | undefined }> = {}) {
  return {
    generation: 1 as number | undefined,
    chat: HOME_CHAT as string | undefined,
    botId: 'bot' as string | undefined,
    ownership: OWNERSHIP as OperationOwnership | undefined,
    ...overrides,
  }
}

/** 登记一条与展示锁定相符的已补全到达。 */
function registerAuthorizedArrival(ledger: ArrivalLedger, key: string): void {
  ledger.markDisplayed(SESSION, { draftId: 'draft-1', revision: 3, generation: 1, chat: HOME_CHAT, botId: 'bot', ownership: OWNERSHIP })
  ledger.register(SESSION, textMessage(key), 3, { draftId: 'draft-1', generation: 1, homeChat: HOME_CHAT, botId: 'bot', ownership: OWNERSHIP }).complete()
}

test('无展示授权的登记在提供消费身份时拒绝认领', () => {
  const ledger = new ArrivalLedger()
  ledger.register(SESSION, textMessage('m-1'), 3).complete()
  const claim = ledger.claimArrival(SESSION, {
    events: [relayEventOf(SESSION, 'm-1')],
    homeChat: HOME_CHAT,
    senderId: OWNER_SENDER,
    authority: identityOf(),
  })
  assert.ok(claim.outcome === 'rejected' && claim.reason === 'authority_missing', `无授权登记拒绝认领：${claim.outcome === 'claimed' ? 'claimed' : claim.reason}`)
})

test('展示前登记、双主期间登记与登记后漂移都按消费身份拒绝', () => {
  const ledger = new ArrivalLedger()
  // 展示前登记：登记时没有可相符的展示授权。
  ledger.register(SESSION, textMessage('m-0'), 3).complete()
  const beforeShown = ledger.claimArrival(SESSION, { events: [relayEventOf(SESSION, 'm-0')], homeChat: HOME_CHAT, senderId: OWNER_SENDER, authority: identityOf() })
  assert.ok(beforeShown.outcome === 'rejected' && beforeShown.reason === 'authority_missing', `展示前登记拒绝：${beforeShown.outcome === 'claimed' ? 'claimed' : beforeShown.reason}`)
  // 展示锁定相符的登记：身份一致时认领通过。
  registerAuthorizedArrival(ledger, 'm-1')
  const matched = ledger.claimArrival(SESSION, { events: [relayEventOf(SESSION, 'm-1')], homeChat: HOME_CHAT, senderId: OWNER_SENDER, authority: identityOf() })
  assert.ok(matched.outcome === 'claimed', `登记授权与当前身份相符时认领通过：${matched.outcome === 'rejected' ? matched.reason : ''}`)
  // 登记之后各身份轴漂移：消费拒绝。
  const drifts: readonly { readonly label: string; readonly identity: ReturnType<typeof identityOf> }[] = [
    { label: 'owner', identity: identityOf({ ownership: { ...OWNERSHIP, ownerDigest: 'other-owner' } }) },
    { label: 'cwd', identity: identityOf({ ownership: { ...OWNERSHIP, cwdDigest: 'other-cwd' } }) },
    { label: 'key', identity: identityOf({ ownership: { ...OWNERSHIP, keyDigest: 'other-key' } }) },
    { label: 'preset', identity: identityOf({ ownership: { ...OWNERSHIP, agentPreset: 'other-preset' } }) },
    { label: 'generation', identity: identityOf({ generation: 2 }) },
    { label: 'chat', identity: identityOf({ chat: 'weixin:bot|other' }) },
    { label: 'bot', identity: identityOf({ botId: 'other-bot' }) },
    { label: '归属材料缺席', identity: identityOf({ ownership: undefined }) },
  ]
  for (const { label, identity } of drifts) {
    const drifted = ledger.claimArrival(SESSION, { events: [relayEventOf(SESSION, 'm-1')], homeChat: HOME_CHAT, senderId: OWNER_SENDER, authority: identity })
    assert.ok(drifted.outcome === 'rejected' && drifted.reason === 'authority_drifted', `登记后${label}漂移拒绝：${drifted.outcome === 'claimed' ? 'claimed' : drifted.reason}`)
  }
})

test('登记瞬间双主随后恢复唯一主：歧义期间到达的文字不获授权', () => {
  const ledger = new ArrivalLedger()
  ledger.markDisplayed(SESSION, { draftId: 'draft-1', revision: 3, generation: 1, chat: HOME_CHAT, botId: 'bot', ownership: OWNERSHIP })
  // 登记时双主并存：聊天与机器人身份不可考，登记不携带授权。
  ledger.register(SESSION, textMessage('m-dual'), 3, { draftId: 'draft-1', generation: 1, homeChat: undefined, botId: undefined, ownership: OWNERSHIP }).complete()
  const restored = identityOf()
  const claim = ledger.claimArrival(SESSION, { events: [relayEventOf(SESSION, 'm-dual')], homeChat: HOME_CHAT, senderId: OWNER_SENDER, authority: restored })
  assert.ok(claim.outcome === 'rejected' && claim.reason === 'authority_missing', `恢复单主不补授权：${claim.outcome === 'claimed' ? 'claimed' : claim.reason}`)
})

test('缺省消费身份的认领保持原有语义', () => {
  const ledger = new ArrivalLedger()
  ledger.register(SESSION, textMessage('m-1'), 3).complete()
  const claim = ledger.claimArrival(SESSION, { events: [relayEventOf(SESSION, 'm-1')], homeChat: HOME_CHAT, senderId: OWNER_SENDER })
  assert.ok(claim.outcome === 'claimed', '不提供消费身份时不做展示授权核对')
})
