/**
 * 行为用例（node --test）：真实 im 宿主 + 真实 ApprovalService + 插件。覆盖：
 * 托管 agent 的审批请求发卡（两个按钮携带 id 与 data）、批准 / 拒绝点击收场、
 * sender / chat 两种可批范围、超时按拒绝、signal 中止按取消、非托管 agent
 * `next()` 委托、enabled 关闭不接手、发卡打开失败 fail-closed、重复点击只收
 * 场一次、zh/en 文案键集一致。
 * 运行：`pnpm --filter @yootun/dsh-im-approval test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { ask, admit, approvalIdOf, boot, cardTexts, click, hostSession, makeAgent, makeLooseAgent, settledText, waitFor } from './support/host.ts'
import { COPY } from '../src/index.ts'

test('a hosted ask publishes a card with two buttons and an approving click settles allowed-once', async () => {
  const harness = await boot()
  try {
    await admit(harness, { messageId: 'm-1' })
    const record = await hostSession(harness.ctx, 'chat-1')
    const pending = ask(harness.ctx, makeAgent(record))
    const id = await waitFor(() => approvalIdOf(harness.fake))
    // 待决卡恰好两个按钮：批准（data=allow）与拒绝（data=reject），同一 id。
    const open = cardTexts(harness.fake).find(card => card.op === 'stream.open')
    assert.ok(open !== undefined, 'the pending card opened on the fake platform')
    assert.equal((open.text.match(/\[button id=/gu) ?? []).length, 2)
    assert.match(open.text, /\[button id=[0-9a-f-]{36} data=allow\]批准/u)
    assert.match(open.text, /\[button id=[0-9a-f-]{36} data=reject\]拒绝/u)
    assert.match(open.text, /shell/u)
    assert.match(open.text, /需要删除会话工作目录里的一个文件/u)

    click(harness.fake, { id, data: 'allow', user: 'user-1' })
    assert.equal(await pending, 'allowed-once')
    const settled = await waitFor(() => settledText(harness.fake))
    assert.match(settled ?? '', /已批准/u)
    assert.match(settled ?? '', /操作人 user-1/u)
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
    const pending = ask(harness.ctx, makeAgent(record))
    const id = await waitFor(() => approvalIdOf(harness.fake))
    click(harness.fake, { id, data: 'reject', user: 'user-1' })
    assert.equal(await pending, 'rejected')
    const settled = await waitFor(() => settledText(harness.fake))
    assert.match(settled ?? '', /已拒绝/u)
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
    const pending = ask(harness.ctx, makeAgent(record))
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
    const pending = ask(harness.ctx, makeAgent(record))
    const id = await waitFor(() => approvalIdOf(harness.fake))
    click(harness.fake, { id, data: 'allow', user: 'user-2' })
    assert.equal(await pending, 'allowed-once')
    const settled = await waitFor(() => settledText(harness.fake))
    assert.match(settled ?? '', /操作人 user-2/u)
  } finally {
    await harness.close()
  }
})

test('the deadline settles the card rejected', { timeout: 20_000 }, async () => {
  const harness = await boot({ timeoutMs: 10000 })
  try {
    await admit(harness, { messageId: 'm-1' })
    const record = await hostSession(harness.ctx, 'chat-1')
    const pending = ask(harness.ctx, makeAgent(record))
    await waitFor(() => approvalIdOf(harness.fake))
    assert.equal(await pending, 'rejected')
    const settled = await waitFor(() => settledText(harness.fake))
    assert.match(settled ?? '', /超时未批准/u)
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
    const pending = ask(harness.ctx, makeAgent(record), { signal: controller.signal })
    await waitFor(() => approvalIdOf(harness.fake))
    controller.abort()
    assert.equal(await pending, 'cancelled')
    const settled = await waitFor(() => settledText(harness.fake))
    assert.match(settled ?? '', /已取消/u)
    assert.doesNotMatch(settled ?? '', /\[button/u)
  } finally {
    await harness.close()
  }
})

test('a non-hosted agent delegates to the answerers behind the bridge', async () => {
  const harness = await boot({ trailingAnswerer: true })
  try {
    // 未托管：im.sessions 里没有该 agent 的记录——桥接 next()，尾随应答者放行。
    const agent = makeLooseAgent(brandString<SessionId>('not-hosted'))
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
    assert.equal(await ask(harness.ctx, makeAgent(record)), 'unavailable')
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
    assert.equal(await ask(harness.ctx, makeAgent(record)), 'unavailable')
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
    const pending = ask(harness.ctx, makeAgent(record))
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
