/**
 * 分件交付编排：两条汇总分件、正文失败合并一次、确认行失败只补一次、回执
 * 不明保留待核对、去重命中返回已发；分段观测的场景名、发送与回执时点、回执
 * client 引用与「去重命中不产生分段」也在账本真实发送路径上验证。并发与卸载
 * 面覆盖：首个异步落盘前同步预占使同拍并发只发一次（同载荷合并、异载荷明确
 * 冲突）；挂起落盘期间换绑或撤权后不再向原聊天或新聊天发送；dispose 等待挂
 * 落盘、直发在途与文件结算并拒绝未启动的发送，发送前复核挂起期间卸载的四个
 * 汇总分件（正文初发、确认行初发、合并件、仅确认行补发件）放行后同样不再发
 * 起真实发送（sendText 同样不得绕过，且不接受指定聊天）；确认回执以落盘为准——挂起或失败期间重入按待核对处理，不
 * 报已发；发送抛错与持久化抛错都收场为不明，回执原文不落盘、原因只记稳定类
 * 别；正文载荷冲突不改发合并版，确认行载荷冲突不改号补发，合并版已确认重入
 * 按两件已发处理；无预占记录不补造已发结算。整份汇总绑定编排入口的完整出站
 * 身份（会话记录 id、代次、可写主聊天与归属材料摘要）：每件入口、发送前落盘
 * 之后、补发与合并版重入、最终回执后复核，任一成分变化后不再投递任何目标、
 * 落盘等待期间变化同样拦截、旧结果不当新身份的展示授权（`identityStable`），
 * 同 owner 重入不拿别的身份的既有确认当已发；官方会话读取沿父链回溯，账本只
 * 信任恰为目标会话 id 的记录（不借父投递），可写主绑定必须唯一（不取第一条）。
 * 每个汇总分件（正文初发、确认行初发、合并件、补发件）在 `sending` 预占落盘
 * 写入期间收图窗口变为未结清时，于真实发送前的最后异步间隙复核拦截，停在
 * sending 待核对，不发送也不回退补发旧版核对单；窗口中途变化的用例按实际发
 * 送事件取真值，不以恒定返回值模拟首件已发。
 * 运行：`pnpm --filter @yootun/dsh-im-weixin-video test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { h } from '@deepseek-ai/cordis-plugin-im-core'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ImChatKey, ImSendResult, ImSessionRecord } from '@deepseek-ai/dsh-im'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { DeliveryLedger, type DeliveryHost, type DeliveryPartSink, type PartOutcome, type PartOwner, type SendTextOptions } from '../src/delivery.ts'
import { payloadDigestOf, sendOperationIdOf, type DeliveryPart } from '../src/operation-store.ts'
import { LatencyObserver, LatencyScenes, type LatencySample } from '../src/timing.ts'

/** 构造可编程回执的宿主发送面。 */
function hostOf(receipts: ImSendResult[]): DeliveryHost & { readonly calls: number[] } {
  const calls: number[] = []
  return {
    calls,
    im: {
      send: async () => {
        const receipt = receipts[calls.length]
        calls.push(calls.length)
        if (receipt === undefined) throw new Error('script exhausted')
        return receipt
      },
      sessions: {
        of: (): ImSessionRecord => ({
          sessionId: brandString<SessionId>('session-1'),
          key: 'k',
          owner: 'test',
          composition: { agentPreset: 'p', cwd: '/', provider: 'x', model: 'x' },
          bindings: [{ chat: brandString<ImChatKey>('weixin:bot|chat'), writable: true, home: true }],
          generation: 1,
          createdAt: 1,
          lastActiveAt: 1,
        }),
      },
    },
  }
}

/** 无会话绑定的宿主面：发送按不可写主绑定失败。 */
function unboundHost(): DeliveryHost {
  return {
    im: {
      send: async () => { throw new Error('must not send') },
      sessions: { of: () => undefined },
    },
  }
}

const OWNER: PartOwner = { ownerKey: 'draft:s-1:1', sessionId: 'session-1' }
const BODY = '正文'
const CONFIRM = '回复【确认】开始生成；回复【取消】放弃'

test('两条汇总分件均确认后物理发布两条，重复命中不再发送', async () => {
  const host = hostOf([{ status: 'confirmed' }, { status: 'confirmed' }])
  const ledger = new DeliveryLedger(host)
  const first = await ledger.publishSummary(OWNER, BODY, CONFIRM)
  assert.equal(first.body.status, 'confirmed')
  assert.equal(first.confirm.status, 'confirmed')
  assert.equal(host.calls.length, 2)
  const repeat = await ledger.publishSummary(OWNER, BODY, CONFIRM)
  assert.equal(repeat.body.status, 'already_sent')
  assert.equal(host.calls.length, 2)
})

test('正文明确未发时完整正文与确认行合并一次；合并也失败则不能确认', async () => {
  const host = hostOf([{ status: 'failed', error: 'platform refused' }, { status: 'confirmed' }])
  const ledger = new DeliveryLedger(host)
  const outcome = await ledger.publishSummary(OWNER, BODY, CONFIRM)
  assert.equal(outcome.confirm.status, 'confirmed')
  assert.equal(host.calls.length, 2)
  // 第二种：合并也失败，正文保持失败事实，不再重试。
  const failingHost = hostOf([{ status: 'failed', error: 'x' }, { status: 'failed', error: 'y' }])
  const failing = new DeliveryLedger(failingHost)
  const failed = await failing.publishSummary(OWNER, BODY, CONFIRM)
  assert.equal(failed.body.status, 'failed')
  assert.equal(failingHost.calls.length, 2)
})

test('正文已发而确认行明确未发时只补发一次确认行', async () => {
  const host = hostOf([{ status: 'confirmed' }, { status: 'failed', error: 'x' }, { status: 'confirmed' }])
  const ledger = new DeliveryLedger(host)
  const outcome = await ledger.publishSummary(OWNER, BODY, CONFIRM)
  assert.equal(outcome.body.status, 'confirmed')
  assert.equal(outcome.confirm.status, 'confirmed')
  assert.equal(host.calls.length, 3)
  // 第三种：补发仍失败，半份汇总不是有效展示。
  const stillFailing = hostOf([{ status: 'confirmed' }, { status: 'failed', error: 'x' }, { status: 'failed', error: 'y' }])
  const ledger2 = new DeliveryLedger(stillFailing)
  const outcome2 = await ledger2.publishSummary(OWNER, BODY, CONFIRM)
  assert.equal(outcome2.confirm.status, 'failed')
  assert.equal(stillFailing.calls.length, 3)
})

test('回执不明保留待核对，不自动合并或重发', async () => {
  const host = hostOf([{ status: 'uncertain' }])
  const ledger = new DeliveryLedger(host)
  const outcome = await ledger.publishSummary(OWNER, BODY, CONFIRM)
  assert.equal(outcome.body.status, 'uncertain')
  assert.equal(outcome.confirm.status, 'uncertain')
  assert.equal(host.calls.length, 1)
})

test('无可写主绑定按发送失败处理，不触碰平台', async () => {
  const ledger = new DeliveryLedger(unboundHost())
  const outcome = await ledger.publishTextPart(OWNER, 'generating_notice', 'text')
  assert.equal(outcome.status, 'failed')
})

test('主绑定不可写时不回退其他绑定，不触碰平台', async () => {
  const host: DeliveryHost = {
    im: {
      send: async () => { throw new Error('must not send') },
      sessions: {
        of: (): ImSessionRecord => ({
          ...recordOf(),
          bindings: [
            { chat: brandString<ImChatKey>('weixin:bot|chat'), writable: false, home: true },
            { chat: brandString<ImChatKey>('weixin:bot|other'), writable: true },
          ],
        }),
      },
    },
  }
  const ledger = new DeliveryLedger(host)
  const outcome = await ledger.publishTextPart(OWNER, 'generating_notice', 'text')
  assert.equal(outcome.status, 'failed')
})

test('同件在途时再次调用与在途合并，只发起一次真实发送', async () => {
  const gate = Promise.withResolvers<void>()
  let calls = 0
  const host: DeliveryHost = {
    im: {
      send: async () => {
        calls += 1
        await gate.promise
        return { status: 'confirmed' }
      },
      sessions: { of: () => recordOf() },
    },
  }
  const ledger = new DeliveryLedger(host)
  const first = ledger.publishTextPart(OWNER, 'generating_notice', 'text')
  await drain()
  const second = ledger.publishTextPart(OWNER, 'generating_notice', 'text')
  gate.resolve()
  const outcomes = await Promise.all([first, second])
  assert.equal(calls, 1)
  assert.equal(outcomes[0]?.status, 'confirmed')
  assert.equal(outcomes[1]?.status, 'confirmed')
  await ledger.dispose()
})

test('回执不明或部分送达的同一尝试不自动重发', async () => {
  for (const status of ['uncertain', 'partial'] as const) {
    const host = hostOf([{ status }])
    const ledger = new DeliveryLedger(host)
    const first = await ledger.publishTextPart(OWNER, 'generating_notice', 'text')
    assert.equal(first.status, status)
    const second = await ledger.publishTextPart(OWNER, 'generating_notice', 'text')
    assert.equal(second.status, status)
    assert.equal(host.calls.length, 1)
    await ledger.dispose()
  }
})

test('释放后拒绝一切发送，不触碰宿主发送面', async () => {
  const host = hostOf([{ status: 'confirmed' }])
  const ledger = new DeliveryLedger(host)
  await ledger.dispose()
  const outcome = await ledger.publishTextPart(OWNER, 'generating_notice', 'text')
  assert.equal(outcome.status, 'failed')
  assert.equal(host.calls.length, 0)
})

test('重启去重：用持久化分件重建事实后已确认分件不再发送', async () => {
  const host = hostOf([{ status: 'confirmed' }])
  const first = new DeliveryLedger(host)
  await first.publishTextPart(OWNER, 'video_receipt', 'done')
  assert.equal(host.calls.length, 1)
  const part = first.partOf(OWNER.ownerKey, 'video_receipt', 1)
  assert.ok(part !== undefined)
  await first.dispose()
  // 新账本以落盘分件为唯一事实：确认过的不再发送。
  const restarted = new DeliveryLedger(host)
  restarted.seedPart(OWNER.ownerKey, part)
  const outcome = await restarted.publishTextPart(OWNER, 'video_receipt', 'done')
  assert.equal(outcome.status, 'already_sent')
  assert.equal(host.calls.length, 1)
  await restarted.dispose()
})

test('发送前落盘失败不发送；发送前与结算后各落盘一次', async () => {
  const host = hostOf([{ status: 'confirmed' }])
  const persisted: { state: string }[] = []
  let failing = false
  const sink = {
    persist: async (_ownerKey: string, part: { state: string }) => {
      if (failing) return false
      persisted.push({ state: part.state })
      return true
    },
  }
  const ledger = new DeliveryLedger(host, Date.now, undefined, sink)
  const outcome = await ledger.publishTextPart(OWNER, 'generating_notice', 'text')
  assert.equal(outcome.status, 'confirmed')
  assert.deepEqual(persisted.map(item => item.state), ['sending', 'confirmed'])
  assert.equal(host.calls.length, 1)
  // 落盘失败：发送被阻止，宁可待核对不可中断后重复投递。
  failing = true
  const blocked = await ledger.publishTextPart(OWNER, 'generating_notice', 'text-2', 2)
  assert.equal(blocked.status, 'uncertain')
  assert.equal(host.calls.length, 1)
  await ledger.dispose()
})

test('同一分件键换载荷按冲突拒绝，不发送也不覆盖原结果', async () => {
  const host = hostOf([{ status: 'confirmed' }])
  const ledger = new DeliveryLedger(host)
  await ledger.publishTextPart(OWNER, 'generating_notice', 'text')
  const conflict = await ledger.publishTextPart(OWNER, 'generating_notice', 'different')
  assert.equal(conflict.status, 'failed')
  assert.equal(host.calls.length, 1)
  await ledger.dispose()
})

test('文件分件发送前登记 sending，落盘失败不发起下载与发送', async () => {
  const host = hostOf([{ status: 'confirmed' }])
  const states: string[] = []
  const sink = { persist: async (_key: string, part: { state: string }) => { states.push(part.state); return true } }
  const ledger = new DeliveryLedger(host, Date.now, undefined, sink)
  const begun = await ledger.beginPart(OWNER, 'video_file', 1, 'digest-1')
  assert.ok(begun.ok)
  const settled = await ledger.settlePart(OWNER, 'video_file', 1, { status: 'confirmed' })
  assert.equal(settled.status, 'confirmed')
  assert.deepEqual(states, ['sending', 'confirmed'])
  // 已确认的同一尝试不再登记。
  const repeat = await ledger.beginPart(OWNER, 'video_file', 1, 'digest-1')
  assert.ok(!repeat.ok && repeat.reason === 'already_sent')
  await ledger.dispose()
})

// ---------------------------------------------------------------------------------------------------------------
// 同拍并发与卸载排空：预占发生在首个异步落盘之前；dispose 等待在途收场并拒绝未启动的发送。

/** 落盘挂起到显式放行的 sink；进入时通知 entered，放行后返回成功。 */
function gatedSink(entered: PromiseWithResolvers<void>, release: PromiseWithResolvers<void>): { persist: (key: string, part: { state: string }) => Promise<boolean> } {
  return { persist: async () => { entered.resolve(); await release.promise; return true } }
}

test('发送前落盘挂起期间同拍到达的第二调用：同载荷与在途合并只发一次', async () => {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const chats: ImChatKey[] = []
  const host: DeliveryHost = {
    im: {
      send: async chat => { chats.push(chat); return { status: 'confirmed' } },
      sessions: { of: () => recordOf() },
    },
  }
  const ledger = new DeliveryLedger(host, Date.now, undefined, gatedSink(entered, release))
  const first = ledger.publishTextPart(OWNER, 'generating_notice', 'text')
  const second = ledger.publishTextPart(OWNER, 'generating_notice', 'text')
  release.resolve()
  const outcomes = await Promise.all([first, second])
  assert.equal(chats.length, 1, `首个落盘完成前不得发起第二次真实发送：${chats.length}`)
  assert.equal(outcomes[0]?.status, 'confirmed')
  assert.equal(outcomes[1]?.status, 'confirmed')
  await ledger.dispose()
})

test('发送前落盘挂起期间同拍到达的异载荷调用：明确冲突且不发送', async () => {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const chats: ImChatKey[] = []
  const host: DeliveryHost = {
    im: {
      send: async chat => { chats.push(chat); return { status: 'confirmed' } },
      sessions: { of: () => recordOf() },
    },
  }
  const ledger = new DeliveryLedger(host, Date.now, undefined, gatedSink(entered, release))
  const first = ledger.publishTextPart(OWNER, 'generating_notice', 'text')
  const second = ledger.publishTextPart(OWNER, 'generating_notice', 'other')
  release.resolve()
  const outcomes = await Promise.all([first, second])
  assert.equal(chats.length, 1, `载荷不同的第二调用不得发起真实发送：${chats.length}`)
  assert.equal(outcomes[0]?.status, 'confirmed')
  assert.equal(outcomes[1]?.status, 'failed')
  assert.equal(outcomes[1]?.reason, 'payload_conflict')
  await ledger.dispose()
})

test('发送回调内重入同一分件：与在途合并拿到同一次回执', async () => {
  let calls = 0
  let reentrant: Promise<PartOutcome> | undefined
  const host: DeliveryHost = {
    im: {
      send: async () => {
        calls += 1
        reentrant ??= ledger.publishTextPart(OWNER, 'generating_notice', 'text')
        return { status: 'confirmed' }
      },
      sessions: { of: () => recordOf() },
    },
  }
  const ledger = new DeliveryLedger(host)
  const first = await ledger.publishTextPart(OWNER, 'generating_notice', 'text')
  const second = await (reentrant ?? Promise.reject(new Error('重入未发生')))
  assert.equal(calls, 1, `重入不得发起第二次真实发送：${calls}`)
  assert.equal(first.status, 'confirmed')
  assert.equal(second.status, 'confirmed', '重入调用与在途共享同一次回执')
  await ledger.dispose()
})

test('文件分件同拍双占：同一发送键只有一个登记成功', async () => {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const ledger = new DeliveryLedger(hostOf([]), Date.now, undefined, gatedSink(entered, release))
  const first = ledger.beginPart(OWNER, 'video_file', 1, 'digest-1')
  const second = ledger.beginPart(OWNER, 'video_file', 1, 'digest-1')
  release.resolve()
  const outcomes = await Promise.all([first, second])
  const admitted = outcomes.filter(outcome => outcome.ok)
  assert.equal(admitted.length, 1, `同拍双占只允许一个登记成功：${JSON.stringify(outcomes)}`)
  await ledger.dispose()
})

test('发送前落盘期间切换主聊天：不得再向原聊天或新聊天发送', async () => {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let destination = 'weixin:bot|original'
  const chats: ImChatKey[] = []
  const host: DeliveryHost = {
    im: {
      send: async chat => { chats.push(chat); return { status: 'confirmed' } },
      sessions: {
        of: () => ({ ...recordOf(), bindings: [{ chat: brandString<ImChatKey>(destination), writable: true, home: true }] }),
      },
    },
  }
  const ledger = new DeliveryLedger(host, Date.now, undefined, gatedSink(entered, release))
  const first = ledger.publishTextPart(OWNER, 'generating_notice', 'text')
  await entered.promise
  destination = 'weixin:bot|new'
  release.resolve()
  const outcome = await first
  assert.equal(chats.length, 0, `挂起落盘期间换绑后不得再发送：${chats.map(String)}`)
  assert.equal(outcome.status, 'uncertain', '换绑后的发送收场为待核对')
  await ledger.dispose()
})

test('发送前落盘挂起时卸载：dispose 等待落盘收场，且不启动被拒新的真实发送', async () => {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let calls = 0
  const host: DeliveryHost = {
    im: {
      send: async () => { calls += 1; return { status: 'confirmed' } },
      sessions: { of: () => recordOf() },
    },
  }
  const ledger = new DeliveryLedger(host, Date.now, undefined, gatedSink(entered, release))
  const first = ledger.publishTextPart(OWNER, 'generating_notice', 'text')
  await entered.promise
  let settled = false
  const stopped = ledger.dispose().then(() => { settled = true })
  await drain()
  assert.equal(settled, false, 'dispose 必须等待挂起的发送前落盘')
  release.resolve()
  const outcome = await first
  await stopped
  assert.equal(calls, 0, `卸载等待期间完成的落盘不得再启动真实发送：${calls}`)
  assert.equal(outcome.status, 'uncertain')
})

test('真实发送挂起时卸载：dispose 等待在途发送收场后才返回', async () => {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const host: DeliveryHost = {
    im: {
      send: async () => { entered.resolve(); await release.promise; return { status: 'confirmed' } },
      sessions: { of: () => recordOf() },
    },
  }
  const ledger = new DeliveryLedger(host)
  const first = ledger.publishTextPart(OWNER, 'generating_notice', 'text')
  await entered.promise
  let settled = false
  const stopped = ledger.dispose().then(() => { settled = true })
  await drain()
  assert.equal(settled, false, 'dispose 必须等待在途发送完成')
  release.resolve()
  await stopped
  assert.equal((await first).status, 'confirmed')
})

test('卸载后 sendText 也不再触碰平台', async () => {
  const host = hostOf([{ status: 'confirmed' }])
  const ledger = new DeliveryLedger(host)
  await ledger.dispose()
  const receipt = await ledger.sendText('session-1', 'text')
  assert.equal(receipt.status, 'failed')
  assert.equal(host.calls.length, 0)
})

// ---------------------------------------------------------------------------------------------------------------
// 换绑复核、直发与文件结算的排空、确认落盘次序、稳定原因与无预占不补造：
// 主线程反例的同因覆盖。

test('发送前落盘期间主绑定撤权：不得再向任何聊天发送', async () => {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let writable = true
  const chats: ImChatKey[] = []
  const host: DeliveryHost = {
    im: {
      send: async chat => { chats.push(chat); return { status: 'confirmed' } },
      sessions: { of: () => ({ ...recordOf(), bindings: [{ chat: brandString<ImChatKey>('weixin:bot|chat'), writable, home: true }] }) },
    },
  }
  const ledger = new DeliveryLedger(host, Date.now, undefined, gatedSink(entered, release))
  const first = ledger.publishTextPart(OWNER, 'generating_notice', 'text')
  await entered.promise
  writable = false
  release.resolve()
  const outcome = await first
  assert.equal(chats.length, 0, `撤权后不得再向原聊天发送：${chats.map(String)}`)
  assert.equal(outcome.status, 'uncertain', '撤权后的发送收场为待核对')
  await ledger.dispose()
})

test('直发不接受指定聊天：携带 chat 的调用按失败返回且不触碰发送面', async () => {
  const chats: ImChatKey[] = []
  const host: DeliveryHost = {
    im: {
      send: async chat => { chats.push(chat); return { status: 'confirmed' } },
      sessions: { of: () => recordOf() },
    },
  }
  const ledger = new DeliveryLedger(host)
  // 直发目标始终是会话可写主绑定；JS 调用面可能携带 chat 字段，运行时必须拒绝。
  const leaked: SendTextOptions & { readonly chat: ImChatKey } = { chat: brandString<ImChatKey>('weixin:bot|other') }
  const receipt = await ledger.sendText('session-1', 'text', leaked)
  assert.equal(receipt.status, 'failed')
  assert.equal(chats.length, 0, `直发不得使用指定聊天：${chats.map(String)}`)
  await ledger.dispose()
})

test('直发在途纳入排空：dispose 等待直发收场后才返回', async () => {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const host: DeliveryHost = {
    im: {
      send: async () => { entered.resolve(); await release.promise; return { status: 'confirmed' } },
      sessions: { of: () => recordOf() },
    },
  }
  const ledger = new DeliveryLedger(host)
  const work = ledger.sendText('session-1', 'text')
  await entered.promise
  let early = false
  const stopped = ledger.dispose().then(() => { early = true })
  await drain()
  assert.equal(early, false, 'dispose 必须等待直发在途收场')
  release.resolve()
  const receipt = await work
  await stopped
  assert.equal(receipt.status, 'confirmed')
})

test('文件结算纳入排空：dispose 等待结算落盘收场后才返回', async () => {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const sink = {
    persist: async (_key: string, part: { state: string }) => {
      if (part.state === 'confirmed') { entered.resolve(); await release.promise }
      return true
    },
  }
  const ledger = new DeliveryLedger(hostOf([{ status: 'confirmed' }]), Date.now, undefined, sink)
  const begun = await ledger.beginPart(OWNER, 'video_file', 1, 'digest-1')
  assert.ok(begun.ok)
  const settled = ledger.settlePart(OWNER, 'video_file', 1, { status: 'confirmed' })
  await entered.promise
  let early = false
  const stopped = ledger.dispose().then(() => { early = true })
  await drain()
  assert.equal(early, false, 'dispose 必须等待文件结算落盘收场')
  release.resolve()
  const outcome = await settled
  await stopped
  assert.equal(outcome.status, 'confirmed')
})

test('释放后结算拒绝且不落盘', async () => {
  const states: string[] = []
  const sink = { persist: async (_key: string, part: { state: string }) => { states.push(part.state); return true } }
  const ledger = new DeliveryLedger(hostOf([{ status: 'confirmed' }]), Date.now, undefined, sink)
  await ledger.beginPart(OWNER, 'video_file', 1, 'digest-1')
  await ledger.dispose()
  const outcome = await ledger.settlePart(OWNER, 'video_file', 1, { status: 'confirmed' })
  assert.equal(outcome.status, 'uncertain', '释放后的结算不得报 confirmed')
  assert.deepEqual(states, ['sending'], `释放后不得落盘新状态：${states}`)
})

test('无预占记录的结算不补造已发事实', async () => {
  const states: string[] = []
  const sink = { persist: async (_key: string, part: { state: string }) => { states.push(part.state); return true } }
  const ledger = new DeliveryLedger(hostOf([]), Date.now, undefined, sink)
  const outcome = await ledger.settlePart(OWNER, 'video_file', 1, { status: 'confirmed' })
  assert.equal(outcome.status, 'uncertain', '无预占不得按已发结算')
  assert.equal(outcome.reason, 'unrecorded_part')
  assert.deepEqual(states, [], `无预占不得落盘：${states}`)
  await ledger.dispose()
})

test('确认行载荷冲突不改号补发', async () => {
  const host = hostOf([{ status: 'confirmed' }, { status: 'confirmed' }])
  const ledger = new DeliveryLedger(host)
  await ledger.publishSummary(OWNER, BODY, CONFIRM)
  const second = await ledger.publishSummary(OWNER, BODY, '换版确认行')
  assert.equal(second.body.status, 'already_sent')
  assert.equal(second.confirm.status, 'failed', '确认行载荷冲突按冲突收场')
  assert.equal(second.confirm.reason, 'payload_conflict')
  assert.equal(host.calls.length, 2, `确认行冲突不得改号再发：${host.calls.length}`)
  await ledger.dispose()
})

test('合并版已确认重入：正文与确认行都按已发处理', async () => {
  const host = hostOf([{ status: 'failed', error: 'platform refused' }, { status: 'confirmed' }])
  const ledger = new DeliveryLedger(host)
  const first = await ledger.publishSummary(OWNER, BODY, CONFIRM)
  assert.equal(first.confirm.status, 'confirmed')
  const second = await ledger.publishSummary(OWNER, BODY, CONFIRM)
  assert.equal(second.body.status, 'already_sent', '合并版已确认时正文按已发处理')
  assert.equal(second.confirm.status, 'already_sent', '确认行随合并分件一起送达')
  assert.equal(host.calls.length, 2)
  await ledger.dispose()
})

test('确认回执落盘挂起期间重入：与在途合并收场为待核对，不报已发', async () => {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const chats: ImChatKey[] = []
  const sink = {
    persist: async (_key: string, part: { state: string }) => {
      if (part.state === 'confirmed') { entered.resolve(); await release.promise; return false }
      return true
    },
  }
  const host: DeliveryHost = {
    im: {
      send: async chat => { chats.push(chat); return { status: 'confirmed' } },
      sessions: { of: () => recordOf() },
    },
  }
  const ledger = new DeliveryLedger(host, Date.now, undefined, sink)
  const first = ledger.publishTextPart(OWNER, 'generating_notice', 'text')
  await entered.promise
  const second = ledger.publishTextPart(OWNER, 'generating_notice', 'text')
  release.resolve()
  const outcomes = await Promise.all([first, second])
  assert.equal(chats.length, 1, `落盘挂起期间重入不得发起第二次真实发送：${chats.length}`)
  assert.equal(outcomes[0]?.status, 'uncertain', '确认回执未落盘不得报 confirmed')
  assert.equal(outcomes[1]?.status, 'uncertain', '落盘挂起期间重入不得报已发')
  await ledger.dispose()
})

test('回执原文不落盘：原因只记稳定类别', async () => {
  const saved: DeliveryPart[] = []
  const sink = { persist: async (_key: string, part: DeliveryPart) => { saved.push(part); return true } }
  const host = hostOf([
    { status: 'uncertain', error: 'synthetic-private-details' },
    { status: 'failed', error: 'media upload failed: transient platform detail' },
  ])
  const ledger = new DeliveryLedger(host, Date.now, undefined, sink)
  const uncertain = await ledger.publishTextPart(OWNER, 'generating_notice', 'text')
  assert.equal(uncertain.status, 'uncertain')
  const failed = await ledger.publishTextPart(OWNER, 'generating_notice', 'other', 2)
  assert.equal(failed.status, 'failed')
  assert.equal(failed.reason, 'upload failed', '已知分类归纳为稳定类别')
  assert.ok(!JSON.stringify(saved).includes('synthetic-private-details'), '回执原文不落盘')
  assert.ok(!JSON.stringify(saved).includes('transient platform detail'), '回执原文不落盘')
  assert.equal(ledger.partOf(OWNER.ownerKey, 'generating_notice', 2)?.reason, 'upload failed')
  await ledger.dispose()
})

test('结算持久化抛错收场为待核对：确认事实不进内存', async () => {
  const host = hostOf([{ status: 'confirmed' }])
  const sink = {
    persist: async (_key: string, part: { state: string }) => {
      if (part.state === 'confirmed') throw new Error('storage backend crashed')
      return true
    },
  }
  const ledger = new DeliveryLedger(host, Date.now, undefined, sink)
  const outcome = await ledger.publishTextPart(OWNER, 'generating_notice', 'text')
  assert.equal(outcome.status, 'uncertain', '持久化抛错的确认不得报 confirmed')
  assert.equal(ledger.partOf(OWNER.ownerKey, 'generating_notice', 1)?.state, 'sending', '确认事实未落盘不进内存')
  assert.equal(host.calls.length, 1)
  await ledger.dispose()
})

test('登记持久化抛错按落盘失败收场：不发送也不上抛', async () => {
  const chats: ImChatKey[] = []
  const host: DeliveryHost = {
    im: {
      send: async chat => { chats.push(chat); return { status: 'confirmed' } },
      sessions: { of: () => recordOf() },
    },
  }
  const sink = { persist: async (): Promise<boolean> => { throw new Error('storage backend crashed') } }
  const ledger = new DeliveryLedger(host, Date.now, undefined, sink)
  const begun = await ledger.beginPart(OWNER, 'video_file', 1, 'digest-1')
  assert.ok(!begun.ok && begun.reason === 'persist_failed', '持久化抛错按落盘失败收场')
  assert.equal(chats.length, 0, '登记失败不得发起真实发送')
  await ledger.dispose()
})

test('回执落盘失败不报 confirmed：收场为不明且同件重入按待核对处理', async () => {
  const host = hostOf([{ status: 'confirmed' }, { status: 'confirmed' }])
  let persistReceipt = false
  const sink = {
    persist: async (_key: string, part: { state: string }) => part.state !== 'confirmed' || persistReceipt,
  }
  const ledger = new DeliveryLedger(host, Date.now, undefined, sink)
  const outcome = await ledger.publishTextPart(OWNER, 'generating_notice', 'text')
  assert.equal(outcome.status, 'uncertain', '确认回执未落盘不得报 confirmed')
  assert.equal(host.calls.length, 1)
  // 确认事实未落盘：重入不报已发，也不重发。
  const repeat = await ledger.publishTextPart(OWNER, 'generating_notice', 'text')
  assert.equal(repeat.status, 'uncertain')
  assert.equal(host.calls.length, 1)
  await ledger.dispose()
})

test('发送抛错收场为不明：不向调用方抛出，分件停在 sending 待核对', async () => {
  const host: DeliveryHost = {
    im: {
      send: async () => { throw new Error('transport unavailable') },
      sessions: { of: () => recordOf() },
    },
  }
  const ledger = new DeliveryLedger(host)
  const outcome = await ledger.publishTextPart(OWNER, 'generating_notice', 'text')
  assert.equal(outcome.status, 'uncertain')
  const part = ledger.partOf(OWNER.ownerKey, 'generating_notice', 1)
  assert.equal(part?.state, 'sending', '无回执时分件保持 sending 待核对')
  await ledger.dispose()
})

test('汇总正文换载荷冲突不是明确未发：不改发合并版', async () => {
  const host = hostOf([{ status: 'confirmed' }, { status: 'confirmed' }])
  const ledger = new DeliveryLedger(host)
  await ledger.publishTextPart(OWNER, 'summary_body', BODY, 1)
  const outcome = await ledger.publishSummary(OWNER, '换版正文', CONFIRM)
  assert.equal(outcome.body.status, 'failed')
  assert.equal(outcome.body.reason, 'payload_conflict')
  assert.equal(host.calls.length, 1, `载荷冲突不得改发合并版：${host.calls.length}`)
  await ledger.dispose()
})

test('重启后已确认的汇总两条都不再发送', async () => {
  const host = hostOf([{ status: 'confirmed' }, { status: 'confirmed' }])
  const ledger = new DeliveryLedger(host)
  await ledger.publishSummary(OWNER, BODY, CONFIRM)
  assert.equal(host.calls.length, 2)
  const body = ledger.partOf(OWNER.ownerKey, 'summary_body', 1)
  const confirm = ledger.partOf(OWNER.ownerKey, 'summary_confirm', 1)
  assert.ok(body !== undefined && confirm !== undefined)
  await ledger.dispose()
  // 新账本以持久化分件为唯一事实：已确认的正文与确认行都不重发。
  const restarted = new DeliveryLedger(host)
  restarted.seedPart(OWNER.ownerKey, body)
  restarted.seedPart(OWNER.ownerKey, confirm)
  const outcome = await restarted.publishSummary(OWNER, BODY, CONFIRM)
  assert.equal(outcome.body.status, 'already_sent')
  assert.equal(outcome.confirm.status, 'already_sent')
  assert.equal(host.calls.length, 2, `已确认的两条分件不得再次发送：${host.calls.length}`)
  await restarted.dispose()
})

test('重启后正文不明：汇总保留待核对，不补发确认行', async () => {
  const host = hostOf([{ status: 'confirmed' }])
  const ledger = new DeliveryLedger(host)
  ledger.seedPart(OWNER.ownerKey, {
    kind: 'summary_body',
    attempt: 1,
    sendOperationId: sendOperationIdOf(OWNER.ownerKey, 'summary_body', 1),
    payloadDigest: payloadDigestOf(BODY),
    state: 'uncertain',
    updatedAt: 1,
  } satisfies DeliveryPart)
  const outcome = await ledger.publishSummary(OWNER, BODY, CONFIRM)
  assert.equal(outcome.body.status, 'uncertain')
  assert.equal(outcome.confirm.status, 'uncertain')
  assert.equal(host.calls.length, 0, `正文不明时不得补发确认行：${host.calls.length}`)
  await ledger.dispose()
})

// ---------------------------------------------------------------------------------------------------------------
// 分段观测与账本发送路径的集成：场景名、单调时点顺序、回执 client 引用。

/** 一条带平台句柄的确认回执；首件 id 即适配器 client id。 */
function confirmedReceipt(clientId: string): ImSendResult {
  return {
    status: 'confirmed',
    handle: {
      bot: 'weixin:bot',
      target: { chat: { id: 'user:u1', type: 'direct' } },
      mode: 'text',
      parts: [{ id: clientId, kind: 'text', time: 1 }],
      createdAt: 1,
      edits: 0,
      content: h('message', h.text('text')),
    },
  }
}

test('分段观测：场景名、时点顺序与回执 client 引用进入样本；去重命中不产生分段', async () => {
  const calls: number[] = []
  const host: DeliveryHost = {
    im: {
      send: async () => {
        calls.push(calls.length)
        return confirmedReceipt('client-1')
      },
      sessions: { of: () => recordOf() },
    },
  }
  const samples: LatencySample[] = []
  const observer = new LatencyObserver({ record: sample => samples.push(sample) })
  const ledger = new DeliveryLedger(host, Date.now, observer)
  const outcome = await ledger.publishTextPart(OWNER, 'summary_body', 'text', 1, LatencyScenes.progress)
  assert.equal(outcome.status, 'confirmed')
  assert.equal(samples.length, 1)
  const sample = samples[0]
  assert.ok(sample !== undefined)
  assert.equal(sample.scene, LatencyScenes.progress)
  assert.equal(sample.receiptStatus, 'confirmed')
  assert.equal(sample.clientRef, 'client-1', '回执 client 引用来自平台句柄首件')
  assert.ok(sample.readyAt <= (sample.imSendAt ?? 0), '业务就绪不晚于发起发送')
  assert.ok((sample.imSendAt ?? 0) <= (sample.receiptAt ?? 0), '发起发送不晚于回执落地')

  // 去重命中（同件同载荷）不重复发送也不产生新分段。
  const repeat = await ledger.publishTextPart(OWNER, 'summary_body', 'text', 1, LatencyScenes.progress)
  assert.equal(repeat.status, 'already_sent')
  assert.equal(calls.length, 1)
  assert.equal(samples.length, 1)
  await ledger.dispose()
})

test('分段观测：汇总两条分别记录正文与确认行场景，正文明确未发时只走合并分段', async () => {
  const host = hostOf([confirmedReceipt('client-body'), confirmedReceipt('client-confirm')])
  const samples: LatencySample[] = []
  const observer = new LatencyObserver({ record: sample => samples.push(sample) })
  const ledger = new DeliveryLedger(host, Date.now, observer)
  const outcome = await ledger.publishSummary(OWNER, BODY, CONFIRM, { body: LatencyScenes.summaryBody, confirm: LatencyScenes.summaryConfirm })
  assert.equal(outcome.body.status, 'confirmed')
  assert.equal(outcome.confirm.status, 'confirmed')
  assert.deepEqual(samples.map(sample => sample.scene), [LatencyScenes.summaryBody, LatencyScenes.summaryConfirm], '两条汇总分件分开计时')
  assert.deepEqual(samples.map(sample => sample.clientRef), ['client-body', 'client-confirm'])
  await ledger.dispose()

  // 正文明确未发：合并分件产生一条分段，确认行没有独立分段。
  const failingHost = hostOf([{ status: 'failed', error: 'platform refused' }, confirmedReceipt('client-merged')])
  const failingSamples: LatencySample[] = []
  const failingLedger = new DeliveryLedger(failingHost, Date.now, new LatencyObserver({ record: sample => failingSamples.push(sample) }))
  const failed = await failingLedger.publishSummary(OWNER, BODY, CONFIRM, { body: LatencyScenes.summaryBody, confirm: LatencyScenes.summaryConfirm })
  assert.equal(failed.confirm.status, 'confirmed')
  assert.equal(failingSamples.length, 2, `正文失败与合并分件各一条分段：${failingSamples.length}`)
  assert.equal(failingSamples[0]?.scene, LatencyScenes.summaryBody)
  assert.equal(failingSamples[1]?.receiptStatus, 'confirmed')
  await failingLedger.dispose()
})

test('分段观测：调用方锁定的就绪时刻成为样本起点，缺省仍按分段入口计时', async () => {
  let tick = 1000
  const clock = (): number => { tick += 10; return tick }
  const host = hostOf([confirmedReceipt('client-locked')])
  const samples: LatencySample[] = []
  const observer = new LatencyObserver({ record: sample => samples.push(sample) }, clock)
  const ledger = new DeliveryLedger(host, Date.now, observer)
  // 锁定值早于分段入口：锁定与入口之间的业务落盘（受理落盘等）应计入分段。
  const lockedAt = observer.now() - 40
  const outcome = await ledger.publishTextPart(OWNER, 'summary_body', 'text', 1, LatencyScenes.progress, undefined, lockedAt)
  assert.equal(outcome.status, 'confirmed')
  assert.equal(samples.length, 1)
  const locked = samples[0]
  assert.ok(locked !== undefined)
  assert.equal(locked.readyAt, lockedAt, '锁定时刻成为样本起点')
  assert.ok((locked.imSendAt ?? 0) > locked.readyAt, '锁定起点早于发起发送')
  assert.ok((locked.receiptAt ?? 0) >= (locked.imSendAt ?? 0), '时点顺序保持单调')
  await ledger.dispose()

  // 缺省（不传锁定时刻）保持现状：样本起点即分段入口的时钟读数。
  const defaultSamples: LatencySample[] = []
  let defaultTick = 2000
  const defaultClock = (): number => { defaultTick += 10; return defaultTick }
  const defaultLedger = new DeliveryLedger(
    hostOf([confirmedReceipt('client-default')]),
    Date.now,
    new LatencyObserver({ record: sample => defaultSamples.push(sample) }, defaultClock),
  )
  await defaultLedger.publishTextPart(OWNER, 'summary_body', 'text', 1, LatencyScenes.progress)
  assert.equal(defaultSamples.length, 1)
  assert.equal(defaultSamples[0]?.readyAt, 2010, '缺省起点为分段入口的时钟读数')
  await defaultLedger.dispose()
})

test('分段观测：锁定的就绪时刻覆盖发送前落盘等待', async () => {
  const host = hostOf([confirmedReceipt('client-persist')])
  const samples: LatencySample[] = []
  const observer = new LatencyObserver({ record: sample => samples.push(sample) })
  const sink: DeliveryPartSink = {
    persist: async () => {
      await new Promise(resolve => setTimeout(resolve, 50))
      return true
    },
  }
  const ledger = new DeliveryLedger(host, Date.now, observer, sink)
  const lockedAt = observer.now()
  const outcome = await ledger.publishTextPart(OWNER, 'summary_body', 'text', 1, LatencyScenes.progress, undefined, lockedAt)
  assert.equal(outcome.status, 'confirmed')
  assert.equal(samples.length, 1)
  const sample = samples[0]
  assert.ok(sample !== undefined)
  assert.equal(sample.readyAt, lockedAt, '样本起点为锁定时刻')
  const covered = (sample.imSendAt ?? 0) - sample.readyAt
  assert.ok(covered >= 45, `发送前落盘等待计入分段：${covered.toFixed(2)}ms`)
  await ledger.dispose()
})

test('分段观测：正文确认结算写入计入确认行分段，确认行发送不早于写入完成', async () => {
  const host = hostOf([confirmedReceipt('client-body'), confirmedReceipt('client-confirm')])
  const samples: LatencySample[] = []
  const observer = new LatencyObserver({ record: sample => samples.push(sample) })
  const persists: { kind: DeliveryPart['kind']; state: DeliveryPart['state'] }[] = []
  let bodyConfirmedBeganAt = Number.NaN
  let bodyConfirmedEndedAt = Number.NaN
  const sink: DeliveryPartSink = {
    persist: async (_ownerKey, part) => {
      persists.push({ kind: part.kind, state: part.state })
      if (part.kind === 'summary_body' && part.state === 'confirmed') {
        // 可控屏障挂在正文确认回执的结算写入上：挂起窗口由真实单调钟实测，
        // 断言只用实测窗口，不依赖具体毫秒值。
        bodyConfirmedBeganAt = observer.now()
        await new Promise(resolve => setTimeout(resolve, 30))
        bodyConfirmedEndedAt = observer.now()
      }
      return true
    },
  }
  const ledger = new DeliveryLedger(host, Date.now, observer, sink)
  const outcome = await ledger.publishSummary(OWNER, BODY, CONFIRM, { body: LatencyScenes.summaryBody, confirm: LatencyScenes.summaryConfirm })
  assert.equal(outcome.body.status, 'confirmed')
  assert.equal(outcome.confirm.status, 'confirmed')
  assert.equal(host.calls.length, 2, '正文与确认行各真实发送一次，不重复')
  assert.deepEqual(persists, [
    { kind: 'summary_body', state: 'sending' },
    { kind: 'summary_body', state: 'confirmed' },
    { kind: 'summary_confirm', state: 'sending' },
    { kind: 'summary_confirm', state: 'confirmed' },
  ], '正文 sending→confirmed 结算完整落在确认行 sending 之前')
  assert.deepEqual(samples.map(sample => sample.scene), [LatencyScenes.summaryBody, LatencyScenes.summaryConfirm], '正文与确认行各一条分段样本')
  const body = samples[0]
  const confirm = samples[1]
  assert.ok(body !== undefined && confirm !== undefined)
  assert.ok(body.imSendAt !== undefined, '正文样本必须带实际发送时点')
  const confirmSendAt = confirm.imSendAt
  assert.ok(confirmSendAt !== undefined, '确认行样本必须带实际发送时点')
  // 红测判定（验收单 §4.1 确认行口径）：正文确认回执的结算写入起点不早于确认行
  // readyAt——确认行起点锁定在上一件平台回执取得时，其后的确认落盘等待计入
  // 确认行分段，不得移到起点之前；确认行实际发送必须在正文结算写入完成之后。
  assert.ok(confirm.readyAt <= bodyConfirmedBeganAt, `确认行起点不晚于正文确认结算写入开始：${confirm.readyAt.toFixed(2)} <= ${bodyConfirmedBeganAt.toFixed(2)}`)
  assert.ok(confirmSendAt >= bodyConfirmedEndedAt, `确认行发送不早于正文确认结算写入完成：${confirmSendAt.toFixed(2)} >= ${bodyConfirmedEndedAt.toFixed(2)}`)
  const covered = confirmSendAt - confirm.readyAt
  const injected = bodyConfirmedEndedAt - bodyConfirmedBeganAt
  assert.ok(covered >= injected, `注入的结算写入等待计入确认行分段：${covered.toFixed(2)} >= ${injected.toFixed(2)}`)
  await ledger.dispose()
})

/** 排空账本内部的微任务链。 */
async function drain(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await new Promise(resolve => setImmediate(resolve))
}

/** 构造一个可写主绑定的会话记录。 */
function recordOf(): ImSessionRecord {
  return {
    sessionId: brandString<SessionId>('session-1'),
    key: 'k',
    owner: 'test',
    composition: { agentPreset: 'p', cwd: '/', provider: 'x', model: 'x' },
    bindings: [{ chat: brandString<ImChatKey>('weixin:bot|chat'), writable: true, home: true }],
    generation: 1,
    createdAt: 1,
    lastActiveAt: 1,
  }
}

// ---------------------------------------------------------------------------------------------------------------
// 整份汇总的身份隔离:正文、确认行、合并版与仅确认行补发都绑定编排入口的完整
// 出站身份(会话记录 id、代次、可写主聊天与归属材料),每件入口、发送前落盘之后、
// 补发与合并版重入、最终回执后复核;任一成分变化后不再投递任何目标,旧结果不当
// 新身份的展示授权;同 owner 重入不拿别的身份的既有确认当已发。

/** 可变会话身份材料;宿主记录每次读取都按它重建。 */
interface IdentityRecord {
  /** 可写主聊天键。 */
  chat: string
  /** 会话代次。 */
  generation: number
  /** 主绑定是否可写。 */
  writable: boolean
  /** 会话记录 id;缺席时保持原始值。 */
  sessionId?: string
  /** 会话所有者;缺席时保持原始值。 */
  owner?: string
  /** 会话稳定键;缺席时保持原始值。 */
  key?: string
  /** 会话工作区;缺席时保持原始值。 */
  cwd?: string
  /** 会话预设;缺席时保持原始值。 */
  agentPreset?: string
}

/** 按可变身份材料构造一条会话记录。 */
function identityRecordOf(record: IdentityRecord): ImSessionRecord {
  const base = recordOf()
  return {
    ...base,
    generation: record.generation,
    bindings: [{ chat: brandString<ImChatKey>(record.chat), writable: record.writable, home: true }],
    sessionId: record.sessionId === undefined ? base.sessionId : brandString<SessionId>(record.sessionId),
    owner: record.owner ?? base.owner,
    key: record.key ?? base.key,
    composition: {
      ...base.composition,
      cwd: record.cwd ?? base.composition.cwd,
      agentPreset: record.agentPreset ?? base.composition.agentPreset,
    },
  }
}

/** 会话身份可编程变化的宿主:发送回调与可变身份材料都暴露给用例。 */
function identityRigOf(options: { onSend?: () => void; receipts?: readonly ImSendResult[] } = {}): {
  readonly host: DeliveryHost
  /** 按顺序记录的发送目标聊天。 */
  readonly chats: ImChatKey[]
  /** 用例直接修改的身份材料。 */
  readonly record: IdentityRecord
} {
  const chats: ImChatKey[] = []
  const record: IdentityRecord = { chat: 'weixin:bot|home', generation: 1, writable: true }
  const host: DeliveryHost = {
    im: {
      send: async chat => {
        chats.push(chat)
        options.onSend?.()
        return options.receipts?.[chats.length - 1] ?? { status: 'confirmed' }
      },
      sessions: { of: () => identityRecordOf(record) },
    },
  }
  return { host, chats, record }
}

test('汇总正文发送途中换绑:确认行不再向任何聊天发送', async () => {
  const rig = identityRigOf({ onSend: () => { if (rig.chats.length === 1) rig.record.chat = 'weixin:bot|moved' } })
  const ledger = new DeliveryLedger(rig.host)
  const outcome = await ledger.publishSummary(OWNER, BODY, CONFIRM)
  assert.equal(rig.chats.length, 1, `换绑后确认行不得再发送:${rig.chats.map(String)}`)
  assert.notEqual(outcome.confirm.status, 'confirmed')
  assert.notEqual(outcome.confirm.status, 'already_sent')
  assert.equal(outcome.identityStable, false, '身份已漂移的编排不授展示')
  await ledger.dispose()
})

test('正文明确未发后换绑:合并版不再向任何聊天发送', async () => {
  const rig = identityRigOf({
    onSend: () => { if (rig.chats.length === 1) rig.record.chat = 'weixin:bot|moved' },
    receipts: [{ status: 'failed', error: 'platform refused' }],
  })
  const ledger = new DeliveryLedger(rig.host)
  const outcome = await ledger.publishSummary(OWNER, BODY, CONFIRM)
  assert.equal(rig.chats.length, 1, `换绑后合并版不得再发送:${rig.chats.map(String)}`)
  assert.notEqual(outcome.confirm.status, 'confirmed')
  assert.notEqual(outcome.confirm.status, 'already_sent')
  await ledger.dispose()
})

test('确认行补发前换绑:补发不再向任何聊天发送', async () => {
  const rig = identityRigOf({
    onSend: () => { if (rig.chats.length === 2) rig.record.chat = 'weixin:bot|moved' },
    receipts: [{ status: 'confirmed' }, { status: 'failed', error: 'x' }],
  })
  const ledger = new DeliveryLedger(rig.host)
  const outcome = await ledger.publishSummary(OWNER, BODY, CONFIRM)
  assert.equal(rig.chats.length, 2, `换绑后确认行补发不得再发送:${rig.chats.map(String)}`)
  assert.notEqual(outcome.confirm.status, 'confirmed')
  assert.notEqual(outcome.confirm.status, 'already_sent')
  assert.equal(outcome.identityStable, false)
  await ledger.dispose()
})

test('正文发送途中换代:确认行不再发送', async () => {
  const rig = identityRigOf({ onSend: () => { if (rig.chats.length === 1) rig.record.generation = 2 } })
  const ledger = new DeliveryLedger(rig.host)
  const outcome = await ledger.publishSummary(OWNER, BODY, CONFIRM)
  assert.equal(rig.chats.length, 1, `换代后确认行不得再发送:${rig.chats.map(String)}`)
  assert.notEqual(outcome.confirm.status, 'confirmed')
  assert.notEqual(outcome.confirm.status, 'already_sent')
  assert.equal(outcome.identityStable, false)
  await ledger.dispose()
})

test('发送前落盘期间换代:首件也不发送', async () => {
  const chats: ImChatKey[] = []
  const record: IdentityRecord = { chat: 'weixin:bot|home', generation: 1, writable: true }
  const host: DeliveryHost = {
    im: {
      send: async chat => { chats.push(chat); return { status: 'confirmed' } },
      sessions: { of: () => identityRecordOf(record) },
    },
  }
  // 落盘执行期间会话换代:落盘本身成功,发送前复核拦截。
  const sink = {
    persist: async (_key: string, part: { state: string }) => {
      if (part.state === 'sending') record.generation = 2
      return true
    },
  }
  const ledger = new DeliveryLedger(host, Date.now, undefined, sink)
  const outcome = await ledger.publishSummary(OWNER, BODY, CONFIRM)
  assert.equal(chats.length, 0, `落盘等待期间换代后不得发送任何目标:${chats.map(String)}`)
  assert.notEqual(outcome.body.status, 'confirmed')
  assert.notEqual(outcome.confirm.status, 'confirmed')
  assert.notEqual(outcome.confirm.status, 'already_sent')
  assert.equal(outcome.identityStable, false)
  await ledger.dispose()
})

test('最终回执后换代:分件保持已发事实,编排不授展示', async () => {
  const rig = identityRigOf({ onSend: () => { if (rig.chats.length === 2) rig.record.generation = 2 } })
  const ledger = new DeliveryLedger(rig.host)
  const outcome = await ledger.publishSummary(OWNER, BODY, CONFIRM)
  assert.equal(rig.chats.length, 2, '两件都在换代前发出,发送事实保持')
  assert.equal(outcome.body.status, 'confirmed')
  assert.equal(outcome.confirm.status, 'confirmed')
  assert.equal(outcome.identityStable, false, '最终回执后身份已变,不得把旧结果当新身份的展示授权')
  await ledger.dispose()
})

test('同 owner 重入而主绑定已移动:不按已发处理也不再发送', async () => {
  const rig = identityRigOf()
  const ledger = new DeliveryLedger(rig.host)
  const first = await ledger.publishSummary(OWNER, BODY, CONFIRM)
  assert.equal(first.confirm.status, 'confirmed')
  assert.equal(first.identityStable, true)
  rig.record.chat = 'weixin:bot|moved'
  const second = await ledger.publishSummary(OWNER, BODY, CONFIRM)
  assert.equal(rig.chats.length, 2, `身份变化后的重入不得再发送:${rig.chats.map(String)}`)
  assert.notEqual(second.confirm.status, 'confirmed', '别的聊天的既有确认不能当本次已发')
  assert.notEqual(second.confirm.status, 'already_sent')
  assert.equal(second.identityStable, false)
  await ledger.dispose()
})

test('编排全程身份一致:identityStable 成立', async () => {
  const rig = identityRigOf()
  const ledger = new DeliveryLedger(rig.host)
  const outcome = await ledger.publishSummary(OWNER, BODY, CONFIRM)
  assert.equal(rig.chats.length, 2)
  assert.equal(outcome.body.status, 'confirmed')
  assert.equal(outcome.confirm.status, 'confirmed')
  assert.equal(outcome.identityStable, true)
  await ledger.dispose()
})

/** 整份身份的单成分替换矩阵:会话记录的任一非绑定成分被更换都是身份漂移。 */
const RECORD_FIELD_MUTATIONS: readonly (readonly [string, (record: IdentityRecord) => void])[] = [
  ['sessionId', record => { record.sessionId = 'session-2' }],
  ['owner', record => { record.owner = 'other' }],
  ['key', record => { record.key = 'k2' }],
  ['cwd', record => { record.cwd = '/other' }],
  ['agentPreset', record => { record.agentPreset = 'q' }],
]

test('正文发送途中会话记录身份任一成分被更换:确认行不再发送且不授展示', async () => {
  for (const [field, mutate] of RECORD_FIELD_MUTATIONS) {
    const rig = identityRigOf({ onSend: () => { if (rig.chats.length === 1) mutate(rig.record) } })
    const ledger = new DeliveryLedger(rig.host)
    const outcome = await ledger.publishSummary(OWNER, BODY, CONFIRM)
    assert.equal(rig.chats.length, 1, `${field} 变化后确认行不得再发送:${rig.chats.map(String)}`)
    assert.equal(outcome.body.status, 'confirmed', `${field} 变化前正文已发事实保持`)
    assert.notEqual(outcome.confirm.status, 'confirmed', `${field} 变化后确认行不得报已发`)
    assert.notEqual(outcome.confirm.status, 'already_sent')
    assert.equal(outcome.identityStable, false, `${field} 变化后旧结果不得当新身份的展示授权`)
    await ledger.dispose()
  }
})

test('最终回执后会话记录身份被更换:两件保持已发事实,编排不授展示', async () => {
  const rig = identityRigOf({ onSend: () => { if (rig.chats.length === 2) rig.record.key = 'k2' } })
  const ledger = new DeliveryLedger(rig.host)
  const outcome = await ledger.publishSummary(OWNER, BODY, CONFIRM)
  assert.equal(rig.chats.length, 2, '两件都在身份变化前发出,发送事实保持')
  assert.equal(outcome.body.status, 'confirmed')
  assert.equal(outcome.confirm.status, 'confirmed')
  assert.equal(outcome.identityStable, false, '最终回执后身份已变,不得把旧结果当新身份的展示授权')
  await ledger.dispose()
})

test('发送前落盘期间会话记录身份被更换:首件也不发送', async () => {
  const record: IdentityRecord = { chat: 'weixin:bot|home', generation: 1, writable: true }
  const chats: ImChatKey[] = []
  const host: DeliveryHost = {
    im: {
      send: async chat => { chats.push(chat); return { status: 'confirmed' } },
      sessions: { of: () => identityRecordOf(record) },
    },
  }
  // 落盘执行期间会话记录身份被更换:落盘本身成功,发送前复核拦截。
  const sink = {
    persist: async (_key: string, part: { state: string }) => {
      if (part.state === 'sending') record.owner = 'other'
      return true
    },
  }
  const ledger = new DeliveryLedger(host, Date.now, undefined, sink)
  const outcome = await ledger.publishSummary(OWNER, BODY, CONFIRM)
  assert.equal(chats.length, 0, `落盘等待期间身份变化后不得发送任何目标:${chats.map(String)}`)
  assert.notEqual(outcome.body.status, 'confirmed')
  assert.notEqual(outcome.confirm.status, 'confirmed')
  assert.equal(outcome.identityStable, false)
  await ledger.dispose()
})

test('同 owner 重入而会话记录 id 已更换:不按已发处理也不再发送', async () => {
  const rig = identityRigOf()
  const ledger = new DeliveryLedger(rig.host)
  const first = await ledger.publishSummary(OWNER, BODY, CONFIRM)
  assert.equal(first.confirm.status, 'confirmed')
  assert.equal(first.identityStable, true)
  rig.record.sessionId = 'session-2'
  const second = await ledger.publishSummary(OWNER, BODY, CONFIRM)
  assert.equal(rig.chats.length, 2, `身份变化后的重入不得再发送:${rig.chats.map(String)}`)
  assert.notEqual(second.confirm.status, 'confirmed', '旧会话记录的既有确认不能当本次已发')
  assert.notEqual(second.confirm.status, 'already_sent')
  assert.equal(second.identityStable, false)
  await ledger.dispose()
})

test('正文明确未发后归属材料被更换:合并版不再向任何聊天发送', async () => {
  const rig = identityRigOf({
    onSend: () => { if (rig.chats.length === 1) rig.record.agentPreset = 'q' },
    receipts: [{ status: 'failed', error: 'platform refused' }],
  })
  const ledger = new DeliveryLedger(rig.host)
  const outcome = await ledger.publishSummary(OWNER, BODY, CONFIRM)
  assert.equal(rig.chats.length, 1, `归属变化后合并版不得再发送:${rig.chats.map(String)}`)
  assert.notEqual(outcome.confirm.status, 'confirmed')
  assert.notEqual(outcome.confirm.status, 'already_sent')
  assert.equal(outcome.identityStable, false)
  await ledger.dispose()
})

// 官方会话读取沿父链回溯到最近的宿主记录:账本每次锁定与复核都只信任恰为
// 目标会话 id 的记录,返回父会话或其他会话的记录一律按记录缺席处理,不借父
// 身份投递;可写主绑定还必须唯一,多条并存时不选定任何目标。

test('宿主记录指向父会话(记录 id 不是目标)时:两件都不借父投递', async () => {
  const chats: ImChatKey[] = []
  const host: DeliveryHost = {
    im: {
      send: async chat => { chats.push(chat); return { status: 'confirmed' } },
      sessions: { of: () => ({ ...recordOf(), sessionId: brandString<SessionId>('session-parent') }) },
    },
  }
  const ledger = new DeliveryLedger(host)
  const outcome = await ledger.publishSummary(OWNER, BODY, CONFIRM)
  assert.equal(chats.length, 0, `父会话记录不得借用来投递:${chats.map(String)}`)
  assert.equal(outcome.body.status, 'failed', '借不到目标会话记录时正文明确未发')
  assert.equal(outcome.confirm.status, 'failed', '合并版同样明确未发')
  await ledger.dispose()
})

test('宿主记录指向其他会话时:单件与直发都不借其绑定投递', async () => {
  const chats: ImChatKey[] = []
  const host: DeliveryHost = {
    im: {
      send: async chat => { chats.push(chat); return { status: 'confirmed' } },
      sessions: { of: () => ({ ...recordOf(), sessionId: brandString<SessionId>('session-other') }) },
    },
  }
  const ledger = new DeliveryLedger(host)
  const part = await ledger.publishTextPart(OWNER, 'generating_notice', 'text')
  assert.equal(part.status, 'failed', '单件入口按无绑定明确未发')
  const direct = await ledger.sendText('session-1', 'text')
  assert.equal(direct.status, 'failed')
  assert.equal(direct.error, 'no writable home binding', '直发同样不借其他会话的绑定')
  assert.equal(chats.length, 0, `异 id 记录的绑定不得成为投递目标:${chats.map(String)}`)
  await ledger.dispose()
})

test('多条可写主绑定并存时:不选定任何目标,两件都明确未发', async () => {
  const chats: ImChatKey[] = []
  const host: DeliveryHost = {
    im: {
      send: async chat => { chats.push(chat); return { status: 'confirmed' } },
      sessions: {
        of: (): ImSessionRecord => ({
          ...recordOf(),
          bindings: [
            { chat: brandString<ImChatKey>('weixin:bot|home'), writable: true, home: true },
            { chat: brandString<ImChatKey>('weixin:bot|unrelated'), writable: true, home: true },
          ],
        }),
      },
    },
  }
  const ledger = new DeliveryLedger(host)
  const outcome = await ledger.publishSummary(OWNER, BODY, CONFIRM)
  assert.equal(chats.length, 0, `可写主绑定不唯一时不得取第一条投递:${chats.map(String)}`)
  assert.equal(outcome.body.status, 'failed', '无唯一可写主绑定时正文明确未发')
  assert.equal(outcome.confirm.status, 'failed', '合并版同样明确未发')
  await ledger.dispose()
})

test('发送前落盘期间记录被换成异 id:发送前复核拦截,首件也不发送', async () => {
  const record: IdentityRecord = { chat: 'weixin:bot|home', generation: 1, writable: true }
  const chats: ImChatKey[] = []
  const host: DeliveryHost = {
    im: {
      send: async chat => { chats.push(chat); return { status: 'confirmed' } },
      sessions: { of: () => identityRecordOf(record) },
    },
  }
  // 落盘执行期间宿主记录被换成其他会话:落盘本身成功,发送前复核按记录缺席拦截。
  const sink = {
    persist: async (_key: string, part: { state: string }) => {
      if (part.state === 'sending') record.sessionId = 'session-2'
      return true
    },
  }
  const ledger = new DeliveryLedger(host, Date.now, undefined, sink)
  const outcome = await ledger.publishSummary(OWNER, BODY, CONFIRM)
  assert.equal(chats.length, 0, `落盘等待期间记录换成异 id 后不得发送任何目标:${chats.map(String)}`)
  assert.notEqual(outcome.body.status, 'confirmed')
  assert.notEqual(outcome.confirm.status, 'confirmed')
  assert.notEqual(outcome.confirm.status, 'already_sent')
  assert.equal(outcome.identityStable, false)
  await ledger.dispose()
})

// ---------------------------------------------------------------------------------------------------------------
// 汇总编排的中途复核：正文已发而草稿或收图窗口漂移时确认行不再发送；复核通过
// 的编排照常两件发布。

test('中途复核不通过时确认行不再发送', async () => {
  const host = hostOf([{ status: 'confirmed' }])
  const ledger = new DeliveryLedger(host)
  // 窗口在正文真实发出后变化:发送前复核按实际发送事件放行,正文回执后的中途复核拦截。
  const outcome = await ledger.publishSummary(OWNER, BODY, CONFIRM, undefined, undefined, () => host.calls.length === 0)
  assert.equal(outcome.body.status, 'confirmed', '正文在复核之前已发出，发送事实保持')
  assert.equal(outcome.confirm.status, 'failed')
  assert.equal(outcome.confirm.reason, 'summary_recheck_failed')
  assert.equal(host.calls.length, 1, `复核不通过后不得继续发送确认行:${host.calls.length}`)
})

test('中途复核通过时两件照常发布', async () => {
  const host = hostOf([{ status: 'confirmed' }, { status: 'confirmed' }])
  const ledger = new DeliveryLedger(host)
  const outcome = await ledger.publishSummary(OWNER, BODY, CONFIRM, undefined, undefined, async () => true)
  assert.equal(outcome.body.status, 'confirmed')
  assert.equal(outcome.confirm.status, 'confirmed')
  assert.equal(host.calls.length, 2)
})

test('正文明确未发且复核不通过时合并版不再补发', async () => {
  const host = hostOf([{ status: 'failed' }])
  const ledger = new DeliveryLedger(host)
  // 窗口在正文真实发出(明确未发)后变化:发送前复核放行,正文回执后的中途复核拦截合并版。
  const outcome = await ledger.publishSummary(OWNER, BODY, CONFIRM, undefined, undefined, () => host.calls.length === 0)
  assert.equal(outcome.body.status, 'failed', '正文发送事实保持')
  assert.equal(outcome.confirm.status, 'failed', '合并版被中途复核拦截为明确未发')
  assert.equal(outcome.confirm.reason, 'summary_recheck_failed')
  assert.equal(host.calls.length, 1, `正文发送期间的漂移不得补发旧版核对单:${host.calls.length}`)
})

test('正文已发且确认行明确未发时补发前复核不通过则不补发', async () => {
  const host = hostOf([{ status: 'confirmed' }, { status: 'failed' }])
  const ledger = new DeliveryLedger(host)
  // 复核按实际已发送件数判定：正文与确认行初发期间窗口未变，初发确认行明确
  // 未发（已发送两次）后的补发前复核返回 false。
  const outcome = await ledger.publishSummary(OWNER, BODY, CONFIRM, undefined, undefined, () => host.calls.length <= 1)
  assert.equal(outcome.body.status, 'confirmed')
  assert.equal(outcome.confirm.status, 'failed', '补发被复核拦截，初发确认行的失败事实保持')
  assert.equal(host.calls.length, 2, `补发前复核不通过时不再补发:${host.calls.length}`)
})

// ---------------------------------------------------------------------------------------------------------------
// 汇总分件发送前的窗口复核:`sending` 预占落盘写入期间收图窗口变为未结清时,
// 该件在真实发送前的最后异步间隙复核不通过,停在 sending 待核对,不再发送。
// 四个场景分别覆盖正文初发、确认行初发、正文明确未发后的合并件与确认行明确
// 未发后的补发件;待核对不是明确未发,不得引发旧版核对单的回退补发。

/** 构造在指定分件的 sending 预占落盘写入期间使窗口变为未结清的持久化替身。 */
function quietDriftSinkOf(host: { readonly calls: number[] }, occupiedCalls: number): DeliveryPartSink & { readonly quiet: boolean } {
  let quiet = true
  return {
    get quiet(): boolean { return quiet },
    async persist(_key: string, part: DeliveryPart): Promise<boolean> {
      if (part.state === 'sending' && host.calls.length === occupiedCalls) {
        // 预占落盘的异步间隙中新图到达:写入返回前窗口已变化。
        await Promise.resolve()
        quiet = false
      }
      return true
    },
  }
}

test('正文初发的预占落盘期间到图:发送前复核拦截,正文不发送', async () => {
  const host = hostOf([{ status: 'confirmed' }, { status: 'confirmed' }])
  const sink = quietDriftSinkOf(host, 0)
  const ledger = new DeliveryLedger(host, Date.now, undefined, sink)
  const outcome = await ledger.publishSummary(OWNER, BODY, CONFIRM, undefined, undefined, () => sink.quiet)
  assert.equal(host.calls.length, 0, `正文预占落盘期间到图不得再发正文:${host.calls.length}`)
  assert.equal(outcome.body.status, 'uncertain', '正文停在待核对,不误报明确未发或已发')
  assert.equal(outcome.confirm.status, 'uncertain', '半份汇总不补发确认行')
  await ledger.dispose()
})

test('确认行初发的预占落盘期间到图:发送前复核拦截,确认行不发送', async () => {
  const host = hostOf([{ status: 'confirmed' }, { status: 'confirmed' }])
  const sink = quietDriftSinkOf(host, 1)
  const ledger = new DeliveryLedger(host, Date.now, undefined, sink)
  const outcome = await ledger.publishSummary(OWNER, BODY, CONFIRM, undefined, undefined, () => sink.quiet)
  assert.equal(host.calls.length, 1, `正文已发后确认行预占落盘期间到图不得再发确认行:${host.calls.length}`)
  assert.equal(outcome.body.status, 'confirmed', '正文发送事实保持')
  assert.equal(outcome.confirm.status, 'uncertain', '确认行停在待核对,不误报已发')
  await ledger.dispose()
})

test('正文明确未发后合并件的预占落盘期间到图:发送前复核拦截,不回退补发旧单', async () => {
  const host = hostOf([{ status: 'failed', error: 'platform refused' }, { status: 'confirmed' }])
  const sink = quietDriftSinkOf(host, 1)
  const ledger = new DeliveryLedger(host, Date.now, undefined, sink)
  const outcome = await ledger.publishSummary(OWNER, BODY, CONFIRM, undefined, undefined, () => sink.quiet)
  assert.equal(host.calls.length, 1, `正文明确未发后合并件预占落盘期间到图,合并件不得发送:${host.calls.length}`)
  assert.equal(outcome.body.status, 'failed', '正文明确未发的事实保持')
  assert.equal(outcome.confirm.status, 'uncertain', '合并件停在待核对,不回退补发旧版核对单')
  await ledger.dispose()
})

test('确认行明确未发后补发件的预占落盘期间到图:发送前复核拦截,不再补发', async () => {
  const host = hostOf([{ status: 'confirmed' }, { status: 'failed', error: 'x' }, { status: 'confirmed' }])
  const sink = quietDriftSinkOf(host, 2)
  const ledger = new DeliveryLedger(host, Date.now, undefined, sink)
  const outcome = await ledger.publishSummary(OWNER, BODY, CONFIRM, undefined, undefined, () => sink.quiet)
  assert.equal(host.calls.length, 2, `确认行明确未发后补发件预占落盘期间到图,补发不得发送:${host.calls.length}`)
  assert.equal(outcome.body.status, 'confirmed', '正文发送事实保持')
  assert.equal(outcome.confirm.status, 'uncertain', '补发停在待核对,初发明确未发不再改号重试')
  await ledger.dispose()
})

// ---------------------------------------------------------------------------------------------------------------
// 发送前复核挂起时卸载:dispose 在任一汇总分件(正文初发、确认行初发、合并件、
// 仅确认行补发件)的发送前复核等待期间释放账本,放行后该件不得再发起真实发送,
// 停在 sending 待核对;待核对不引发回退或补发,已发起的真实发送照常排空。

/** 在第 gateAt 次复核挂起、放行门释放后返回通过的复核;其余调用直接通过。 */
function gatedRecheckOf(gateAt: number, entered: PromiseWithResolvers<void>, release: PromiseWithResolvers<void>): () => Promise<boolean> {
  let calls = 0
  return async () => {
    calls += 1
    if (calls === gateAt) { entered.resolve(); await release.promise }
    return true
  }
}

test('正文初发的发送前复核挂起时卸载:放行后正文不再发送', async () => {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const host = hostOf([{ status: 'confirmed' }, { status: 'confirmed' }])
  const ledger = new DeliveryLedger(host)
  const publishing = ledger.publishSummary(OWNER, BODY, CONFIRM, undefined, undefined, gatedRecheckOf(1, entered, release))
  await entered.promise
  let settled = false
  const stopped = ledger.dispose().then(() => { settled = true })
  await drain()
  assert.equal(settled, false, 'dispose 必须等待挂起的发送前复核')
  release.resolve()
  const outcome = await publishing
  await stopped
  assert.equal(host.calls.length, 0, `卸载放行后正文不得再发起真实发送:${host.calls.length}`)
  assert.equal(outcome.body.status, 'uncertain', '卸载拦截的正文停在待核对,不误报明确未发')
  assert.equal(outcome.confirm.status, 'uncertain', '半份汇总不补发确认行')
})

test('确认行初发的发送前复核挂起时卸载:放行后确认行不再发送', async () => {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const host = hostOf([{ status: 'confirmed' }, { status: 'confirmed' }])
  const ledger = new DeliveryLedger(host)
  const publishing = ledger.publishSummary(OWNER, BODY, CONFIRM, undefined, undefined, gatedRecheckOf(3, entered, release))
  await entered.promise
  let settled = false
  const stopped = ledger.dispose().then(() => { settled = true })
  await drain()
  assert.equal(settled, false, 'dispose 必须等待挂起的发送前复核')
  release.resolve()
  const outcome = await publishing
  await stopped
  assert.equal(host.calls.length, 1, `卸载放行后确认行不得再发起真实发送:${host.calls.length}`)
  assert.equal(outcome.body.status, 'confirmed', '正文发送事实保持')
  assert.equal(outcome.confirm.status, 'uncertain', '卸载拦截的确认行停在待核对,不补发')
})

test('合并件的发送前复核挂起时卸载:放行后合并版不再补发', async () => {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const host = hostOf([{ status: 'failed', error: 'platform refused' }, { status: 'confirmed' }])
  const ledger = new DeliveryLedger(host)
  const publishing = ledger.publishSummary(OWNER, BODY, CONFIRM, undefined, undefined, gatedRecheckOf(3, entered, release))
  await entered.promise
  let settled = false
  const stopped = ledger.dispose().then(() => { settled = true })
  await drain()
  assert.equal(settled, false, 'dispose 必须等待挂起的发送前复核')
  release.resolve()
  const outcome = await publishing
  await stopped
  assert.equal(host.calls.length, 1, `卸载放行后合并版不得再发起真实发送:${host.calls.length}`)
  assert.equal(outcome.body.status, 'failed', '正文明确未发的事实保持')
  assert.equal(outcome.confirm.status, 'uncertain', '卸载拦截的合并件停在待核对,不回退补发旧版核对单')
})

test('补发件的发送前复核挂起时卸载:放行后不再补发', async () => {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const host = hostOf([{ status: 'confirmed' }, { status: 'failed', error: 'x' }, { status: 'confirmed' }])
  const ledger = new DeliveryLedger(host)
  const publishing = ledger.publishSummary(OWNER, BODY, CONFIRM, undefined, undefined, gatedRecheckOf(5, entered, release))
  await entered.promise
  let settled = false
  const stopped = ledger.dispose().then(() => { settled = true })
  await drain()
  assert.equal(settled, false, 'dispose 必须等待挂起的发送前复核')
  release.resolve()
  const outcome = await publishing
  await stopped
  assert.equal(host.calls.length, 2, `卸载放行后补发不得再发起真实发送:${host.calls.length}`)
  assert.equal(outcome.body.status, 'confirmed', '正文发送事实保持')
  assert.equal(outcome.confirm.status, 'uncertain', '卸载拦截的补发停在待核对,不再改号重试')
})

// ---------------------------------------------------------------------------------------------------------------
// 记录时延样本抛错:观测失败只丢弃样本,不改变分件回执、编排发送次数与后续派发。
// 正文已确认仍发确认行,正文明确未发仍补合并版,部分送达仍按 partial 保留待核对;
// 汇聚回调被真实触达,回执不被误记为不明。

/** 观测失败的四种回执编排预期:回执脚本、正文与确认行结算、真实发送次数。正文明确未发时随合并版结算为已确认。 */
const OBSERVER_FAILURE_CASES: { readonly receipts: ImSendResult[]; readonly body: PartOutcome['status']; readonly confirm: PartOutcome['status']; readonly sends: number }[] = [
  { receipts: [{ status: 'confirmed' }, { status: 'confirmed' }], body: 'confirmed', confirm: 'confirmed', sends: 2 },
  { receipts: [{ status: 'failed', error: 'platform refused' }, { status: 'confirmed' }], body: 'confirmed', confirm: 'confirmed', sends: 2 },
  { receipts: [{ status: 'partial' }], body: 'partial', confirm: 'uncertain', sends: 1 },
  { receipts: [{ status: 'uncertain' }], body: 'uncertain', confirm: 'uncertain', sends: 1 },
]

test('记录时延样本抛错:分件回执、发送次数与后续派发保持原状', async () => {
  for (const expected of OBSERVER_FAILURE_CASES) {
    let observations = 0
    const observer = new LatencyObserver({ record: () => {
      observations += 1
      throw new Error('sink unavailable')
    } })
    const host = hostOf([...expected.receipts])
    const ledger = new DeliveryLedger(host, Date.now, observer)
    try {
      const outcome = await ledger.publishSummary(OWNER, BODY, CONFIRM)
      assert.equal(outcome.body.status, expected.body, `正文回执不得因观测抛错变为不明:${expected.body}`)
      assert.equal(outcome.confirm.status, expected.confirm, `确认行结算不得因观测抛错改变:${expected.confirm}`)
      assert.equal(host.calls.length, expected.sends, `发送次数不得因观测抛错改变:${expected.sends}`)
      assert.equal(observations, expected.sends, '每次发送仍各结算一条分段样本')
    } finally {
      await ledger.dispose()
    }
  }
})
