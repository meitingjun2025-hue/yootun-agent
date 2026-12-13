/**
 * 行为用例（node --test）：真实 im 宿主 + 真实 ApprovalService + 插件。覆盖：
 * 托管 agent 的审批请求发卡（警示橙标题条、两个按钮携带 id/data/theme）、批准
 * / 拒绝点击收场（收场卡标题条绿 / 红、`操作：` 行带工具中文名、操作人显示姓
 * 名）、sender / chat 两种可批范围、超时按拒绝、signal 中止按取消、非托管
 * agent `next()` 委托、enabled 关闭不接手、发卡打开失败 fail-closed、重复点击
 * 只收场一次、zh/en 文案键集一致，以及收场先放行后查名、名册查姓名与回退、
 * 名册按聊天缓存、工具注册表替身下卡片显示中文工具名。
 * 运行：`pnpm --filter @yootun/dsh-im-approval test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { ask, admit, approvalIdOf, boot, cardTexts, click, hostSession, makeAgent, makeLooseAgent, settledText, waitFor } from './support/host.ts'
import type { FakeAdapter } from '@deepseek-ai/cordis-plugin-im-core/testing'
import { COPY } from '../src/index.ts'

/**
 * The approval id stamped on the `index`-th (0-based) card the fake published; `undefined`
 * until that card is open. Earlier rounds' ids stay findable, so multi-round cases address
 * each card by its own position.
 */
function approvalIdAt(fake: FakeAdapter, index: number): string | undefined {
  const opens = fake.calls('stream.open').filter(operation => /\[button id=[0-9a-f-]{36} data=allow theme=success\]/u.test(fake.payloadText(operation.payload)))
  const operation = opens[index]
  if (operation === undefined) return undefined
  return /\[button id=([0-9a-f-]{36}) data=allow theme=success\]/u.exec(fake.payloadText(operation.payload))?.[1]
}

test('a hosted ask publishes a card with two buttons and an approving click settles allowed-once', async () => {
  const harness = await boot()
  try {
    await admit(harness, { messageId: 'm-1' })
    const record = await hostSession(harness.ctx, 'chat-1')
    const pending = ask(harness.ctx, await makeAgent(harness.ctx, record))
    const id = await waitFor(() => approvalIdOf(harness.fake))
    // 待决卡恰好两个按钮：批准（data=allow，主题实心蓝）与拒绝（data=reject，
    // 主题灰色次要），同一 id；标题条为警示橙。
    const open = cardTexts(harness.fake).find(card => card.op === 'stream.open')
    assert.ok(open !== undefined, 'the pending card opened on the fake platform')
    assert.match(open.text, /\[title theme=warning\]⚠️ 操作需要批准/u)
    assert.equal((open.text.match(/\[button id=/gu) ?? []).length, 2)
    assert.match(open.text, /\[button id=[0-9a-f-]{36} data=allow theme=success\]批准/u)
    assert.match(open.text, /\[button id=[0-9a-f-]{36} data=reject theme=default\]拒绝/u)
    assert.match(open.text, /shell/u)
    assert.match(open.text, /需要删除会话工作目录里的一个文件/u)

    click(harness.fake, { id, data: 'allow', user: 'user-1' })
    assert.equal(await pending, 'allowed-once')
    const settled = await waitFor(() => settledText(harness.fake))
    // 收场卡：绿色标题条带操作人姓名，第二行是操作与工具展示名，无按钮、无平台 id。
    assert.match(settled ?? '', /\[title theme=success\]✅ 已批准 · User/u)
    assert.match(settled ?? '', /操作：shell/u)
    assert.doesNotMatch(settled ?? '', /ou_0/u)
    assert.doesNotMatch(settled ?? '', /mcp__/u)
    assert.doesNotMatch(settled ?? '', /\[button/u, 'the settled card carries no buttons')
  } finally {
    await harness.close()
  }
})

test('a rejecting click settles the request rejected', async () => {
  const harness = await boot()
  try {
    await admit(harness, { messageId: 'm-1' })
    const record = await hostSession(harness.ctx, 'chat-1')
    const pending = ask(harness.ctx, await makeAgent(harness.ctx, record))
    const id = await waitFor(() => approvalIdOf(harness.fake))
    click(harness.fake, { id, data: 'reject', user: 'user-1' })
    assert.equal(await pending, 'rejected')
    const settled = await waitFor(() => settledText(harness.fake))
    assert.match(settled ?? '', /\[title theme=danger\]❌ 已拒绝 · User/u)
    assert.match(settled ?? '', /操作：shell/u)
    assert.doesNotMatch(settled ?? '', /\[button/u)
  } finally {
    await harness.close()
  }
})

test('under approvers sender a non-sender click is ignored until the sender clicks', async () => {
  const harness = await boot({ approvers: 'sender' })
  try {
    await admit(harness, { messageId: 'm-1', senderId: 'user-1' })
    const record = await hostSession(harness.ctx, 'chat-1')
    const pending = ask(harness.ctx, await makeAgent(harness.ctx, record))
    const id = await waitFor(() => approvalIdOf(harness.fake))
    let settled = false
    void pending.then(() => { settled = true }, () => { settled = true })

    click(harness.fake, { id, data: 'allow', user: 'user-2' })
    await new Promise(resolve => setTimeout(resolve, 150))
    assert.equal(settled, false, 'a non-sender click must not settle the request')
    assert.equal(harness.fake.last('stream.close'), undefined, 'the card keeps waiting')
    assert.ok(harness.warns.some(warn => warn.includes('只有触发这条消息的用户可以批准或拒绝')),
      `the non-sender click warns: ${JSON.stringify(harness.warns)}`)

    click(harness.fake, { id, data: 'allow', user: 'user-1' })
    assert.equal(await pending, 'allowed-once')
  } finally {
    await harness.close()
  }
})

test('under approvers chat a non-sender click approves and names the operator', async () => {
  const harness = await boot({ approvers: 'chat' })
  try {
    await admit(harness, { messageId: 'm-1', senderId: 'user-1' })
    const record = await hostSession(harness.ctx, 'chat-1')
    const pending = ask(harness.ctx, await makeAgent(harness.ctx, record))
    const id = await waitFor(() => approvalIdOf(harness.fake))
    click(harness.fake, { id, data: 'allow', user: 'user-2', userName: '乙' })
    assert.equal(await pending, 'allowed-once')
    const settled = await waitFor(() => settledText(harness.fake))
    assert.match(settled ?? '', /✅ 已批准 · 乙/u)
  } finally {
    await harness.close()
  }
})

test('the deadline settles the card rejected', { timeout: 20_000 }, async () => {
  const harness = await boot({ timeoutMs: 10000 })
  try {
    await admit(harness, { messageId: 'm-1' })
    const record = await hostSession(harness.ctx, 'chat-1')
    const pending = ask(harness.ctx, await makeAgent(harness.ctx, record))
    await waitFor(() => approvalIdOf(harness.fake))
    assert.equal(await pending, 'rejected')
    const settled = await waitFor(() => settledText(harness.fake))
    assert.match(settled ?? '', /\[title theme=default\]已拒绝：超时未批准/u)
    assert.match(settled ?? '', /操作：shell/u)
    assert.doesNotMatch(settled ?? '', /\[button/u)
  } finally {
    await harness.close()
  }
})

test('an aborted signal settles the card cancelled', async () => {
  const harness = await boot()
  try {
    await admit(harness, { messageId: 'm-1' })
    const record = await hostSession(harness.ctx, 'chat-1')
    const controller = new AbortController()
    const pending = ask(harness.ctx, await makeAgent(harness.ctx, record), { signal: controller.signal })
    await waitFor(() => approvalIdOf(harness.fake))
    controller.abort()
    assert.equal(await pending, 'cancelled')
    const settled = await waitFor(() => settledText(harness.fake))
    assert.match(settled ?? '', /\[title theme=default\]已取消/u)
    assert.match(settled ?? '', /操作：shell/u)
    assert.doesNotMatch(settled ?? '', /\[button/u)
  } finally {
    await harness.close()
  }
})

test('a nameless click resolves the operator from the chat roster after the outcome lands', async () => {
  let resolved = false
  let rosterReadAfterResolve = false
  const harness = await boot({
    members: {
      roster: [{ id: 'ou_op', name: '凯文' }],
      onMember: () => { rosterReadAfterResolve = resolved },
    },
  })
  try {
    // 触发者自己点击（真机形状：平台点击事件只有 id，无姓名），姓名经名册解析。
    await admit(harness, { messageId: 'm-1', senderId: 'ou_op' })
    const record = await hostSession(harness.ctx, 'chat-1')
    const pending = ask(harness.ctx, await makeAgent(harness.ctx, record))
    void pending.then(() => { resolved = true })
    const id = await waitFor(() => approvalIdOf(harness.fake))
    click(harness.fake, { id, data: 'allow', user: 'ou_op', userName: null })
    assert.equal(await pending, 'allowed-once')
    const settled = await waitFor(() => settledText(harness.fake))
    assert.match(settled ?? '', /✅ 已批准 · 凯文/u)
    assert.doesNotMatch(settled ?? '', /ou_op/u)
    assert.equal(rosterReadAfterResolve, true, 'the outcome resolves before the roster is read')
  } finally {
    await harness.close()
  }
})

test('a nameless click of an unknown member settles without an operator', async () => {
  const harness = await boot({ members: { roster: [{ id: 'ou_other', name: '别人' }] } })
  try {
    await admit(harness, { messageId: 'm-1', senderId: 'ou_op' })
    const record = await hostSession(harness.ctx, 'chat-1')
    const pending = ask(harness.ctx, await makeAgent(harness.ctx, record))
    const id = await waitFor(() => approvalIdOf(harness.fake))
    click(harness.fake, { id, data: 'allow', user: 'ou_op', userName: null })
    assert.equal(await pending, 'allowed-once')
    const settled = await waitFor(() => settledText(harness.fake))
    assert.match(settled ?? '', /✅ 已批准/u)
    assert.doesNotMatch(settled ?? '', /ou_op|操作人/u)
    assert.ok(harness.infos.some(info => info.includes('names no operator')),
      `the fallback logs one info: ${JSON.stringify(harness.infos)}`)
  } finally {
    await harness.close()
  }
})

test('a nameless click without roster support settles without an operator', async () => {
  const harness = await boot()
  try {
    await admit(harness, { messageId: 'm-1', senderId: 'ou_op' })
    const record = await hostSession(harness.ctx, 'chat-1')
    const pending = ask(harness.ctx, await makeAgent(harness.ctx, record))
    const id = await waitFor(() => approvalIdOf(harness.fake))
    click(harness.fake, { id, data: 'allow', user: 'ou_op', userName: null })
    assert.equal(await pending, 'allowed-once')
    const settled = await waitFor(() => settledText(harness.fake))
    assert.match(settled ?? '', /✅ 已批准/u)
    assert.doesNotMatch(settled ?? '', /ou_op|操作人/u)
    assert.ok(harness.infos.some(info => info.includes('names no operator')),
      `the unavailable roster logs one info: ${JSON.stringify(harness.infos)}`)
  } finally {
    await harness.close()
  }
})

test('the roster is read once per chat across settles', async () => {
  const harness = await boot({ members: { roster: [{ id: 'ou_op', name: '凯文' }] } })
  try {
    const record = await hostSession(harness.ctx, 'chat-1')
    for (let round = 0; round < 2; round += 1) {
      // 每轮审批都骑在一条新触发的消息上（真机形状：上一轮的 trigger 已消费）。
      await admit(harness, { messageId: `m-roster-${round}`, senderId: 'ou_op' })
      const pending = ask(harness.ctx, await makeAgent(harness.ctx, record))
      const id = await waitFor(() => approvalIdAt(harness.fake, round))
      click(harness.fake, { id, data: 'allow', user: 'ou_op', userName: null })
      assert.equal(await pending, 'allowed-once')
      await waitFor(() => harness.fake.last('stream.close') !== undefined)
    }
    assert.equal(harness.memberCalls.count, 1, 'the second settle of the same chat reuses the cached roster')
  } finally {
    await harness.close()
  }
})

test('a hosted ask shows the description first sentence as the tool display name', async () => {
  const harness = await boot({ tools: { shell: '删除会话工作目录里的文件（需要批准）。' } })
  try {
    await admit(harness, { messageId: 'm-1' })
    const record = await hostSession(harness.ctx, 'chat-1')
    const pending = ask(harness.ctx, await makeAgent(harness.ctx, record))
    const id = await waitFor(() => approvalIdOf(harness.fake))
    const open = cardTexts(harness.fake).find(card => card.op === 'stream.open')
    assert.ok(open !== undefined, 'the pending card opened on the fake platform')
    assert.match(open.text, /工具：删除会话工作目录里的文件/u)
    assert.doesNotMatch(open.text, /mcp__/u)
    click(harness.fake, { id, data: 'allow', user: 'user-1' })
    assert.equal(await pending, 'allowed-once')
    const settled = await waitFor(() => settledText(harness.fake))
    assert.match(settled ?? '', /操作：删除会话工作目录里的文件/u)
    // 同名工具的注册表只查一次：发卡与收场共享缓存。
    assert.deepEqual(harness.toolLookups, ['shell'])
  } finally {
    await harness.close()
  }
})

test('a non-hosted agent delegates to the answerers behind the bridge', async () => {
  const harness = await boot({ trailingAnswerer: true })
  try {
    // 未托管：im.sessions 里没有该 agent 的记录——桥接 next()，尾随应答者放行。
    const agent = await makeLooseAgent(harness.ctx, brandString<SessionId>('not-hosted'))
    const before = harness.fake.operations.length
    assert.equal(await ask(harness.ctx, agent), 'allowed-once')
    assert.equal(harness.fake.operations.length, before, 'no card is published for a non-hosted agent')
  } finally {
    await harness.close()
  }
})

test('enabled false leaves the request unbridged', async () => {
  const harness = await boot({ enabled: false })
  try {
    await admit(harness, { messageId: 'm-1' })
    const record = await hostSession(harness.ctx, 'chat-1')
    const before = harness.fake.operations.length
    // 无其它应答者：瀑布流末端归一为 unavailable（fail-closed），不发卡。
    assert.equal(await ask(harness.ctx, await makeAgent(harness.ctx, record)), 'unavailable')
    assert.equal(harness.fake.operations.length, before)
  } finally {
    await harness.close()
  }
})

test('a card that cannot be opened fails closed', async () => {
  const harness = await boot()
  try {
    await admit(harness, { messageId: 'm-1' })
    // 主绑定指向未挂载的 bot：imKit.stream 在打开一步抛 ImError('unavailable')。
    const record = await hostSession(harness.ctx, 'chat-1', { bot: 'ghost:bot' })
    const before = harness.fake.operations.length
    assert.equal(await ask(harness.ctx, await makeAgent(harness.ctx, record)), 'unavailable')
    assert.equal(harness.fake.operations.length, before, 'no platform operation happens')
    assert.ok(harness.warns.some(warn => warn.includes('fails closed')), `the failure warns: ${JSON.stringify(harness.warns)}`)
  } finally {
    await harness.close()
  }
})

test('a duplicate click settles exactly once', async () => {
  const harness = await boot()
  try {
    await admit(harness, { messageId: 'm-1' })
    const record = await hostSession(harness.ctx, 'chat-1')
    const pending = ask(harness.ctx, await makeAgent(harness.ctx, record))
    const id = await waitFor(() => approvalIdOf(harness.fake))
    click(harness.fake, { id, data: 'allow', user: 'user-1' })
    click(harness.fake, { id, data: 'allow', user: 'user-1' })
    assert.equal(await pending, 'allowed-once')
    await waitFor(() => harness.fake.last('stream.close') !== undefined)
    // 第二次点击命中已删除的表项：静默忽略，终态只发布一次。
    await new Promise(resolve => setTimeout(resolve, 150))
    assert.equal(harness.fake.calls('stream.close').length, 1)
  } finally {
    await harness.close()
  }
})

test('the copy dictionaries keep the same key set across locales', () => {
  assert.deepEqual(Object.keys(COPY.zh).sort(), Object.keys(COPY.en).sort())
})
