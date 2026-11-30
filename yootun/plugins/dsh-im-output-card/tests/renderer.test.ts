/**
 * 渲染器行为测试（node --test，真实 @deepseek-ai/dsh-im 输出注册表 + FakeAdapter
 * 流式驱动）：占位首帧、工具行、文本增量、按 locale 计数的探测刷新、
 * done / cancelled / error 三种终态、close 失败补发、注册随 effect 释放。
 * 运行：`pnpm --filter @yootun/dsh-im-output-card test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { PlatformError } from '@deepseek-ai/cordis-plugin-im-core'
import type { ImSegment } from '@deepseek-ai/dsh-im'
import * as OutputCard from '../src/index.ts'
import type { Config as CardConfig } from '../src/index.ts'
import { boot, emitActivity, ensureHostedSession, turnActivity, waitFor, type Harness } from './support/host.ts'

/** One text segment carrying the given accumulated text. */
function text(content: string): ImSegment {
  return { kind: 'text', text: content }
}

/** One finished tool-call segment. */
function tool(name: string, status: 'running' | 'done' | 'error' = 'done'): ImSegment {
  return { kind: 'tool', callId: `call-${name}`, name, args: '{}', status }
}

/**
 * Boot the harness with the renderer mounted, and one hosted session whose output names it.
 * @param config - renderer config overrides.
 * @returns the harness plus the hosted record the synthetic turns run on.
 */
async function bootCard(config: Partial<CardConfig> = {}): Promise<{ harness: Harness; sessionId: string }> {
  const harness = await boot()
  const record = await ensureHostedSession(harness, 'chat-1')
  await harness.ctx.plugin(OutputCard, config)
  return { harness, sessionId: record.sessionId }
}

test('a starting turn opens the placeholder stream', async () => {
  const { harness, sessionId } = await bootCard()
  try {
    const record = harness.ctx.im.sessions.get(sessionId)
    assert.ok(record !== undefined)
    emitActivity(harness, turnActivity(record, 1, 'running', []), 'start')
    const opened = await waitFor(() => harness.fake.last('stream.open'))
    assert.equal(harness.fake.payloadText(opened.payload), '正在处理…')
  } finally {
    await harness.close()
  }
})

test('tool calls render as lines when showTools is on', async () => {
  const { harness, sessionId } = await bootCard({ showTools: true })
  try {
    const record = harness.ctx.im.sessions.get(sessionId)
    assert.ok(record !== undefined)
    emitActivity(harness, turnActivity(record, 1, 'running', []), 'start')
    await waitFor(() => harness.fake.last('stream.open') !== undefined)
    emitActivity(harness, turnActivity(record, 1, 'running', [tool('read_file', 'running')]), 'tool')
    const tick = await waitFor(() => harness.fake.calls('stream.tick').at(-1))
    assert.match(harness.fake.payloadText(tick.payload), /read_file/u)
    emitActivity(harness, turnActivity(record, 1, 'running', [tool('read_file')]), 'tool')
    await waitFor(() => harness.fake.calls('stream.tick').length >= 2)
    assert.match(harness.fake.payloadText(harness.fake.calls('stream.tick').at(-1)?.payload), /完成/u)
  } finally {
    await harness.close()
  }
})

test('tool calls stay hidden when showTools is off', async () => {
  const { harness, sessionId } = await bootCard()
  try {
    const record = harness.ctx.im.sessions.get(sessionId)
    assert.ok(record !== undefined)
    emitActivity(harness, turnActivity(record, 1, 'running', [tool('read_file')]), 'start')
    await waitFor(() => harness.fake.last('stream.open') !== undefined)
    await new Promise(resolve => setTimeout(resolve, 150))
    // No update ever carried the tool line: the placeholder body is the only content so far.
    for (const operation of harness.fake.calls('stream.open')) {
      assert.equal(harness.fake.payloadText(operation.payload), '正在处理…')
    }
    assert.equal(harness.fake.calls('stream.tick').length, 0)
  } finally {
    await harness.close()
  }
})

test('text deltas replace the placeholder while the turn runs', async () => {
  const { harness, sessionId } = await bootCard()
  try {
    const record = harness.ctx.im.sessions.get(sessionId)
    assert.ok(record !== undefined)
    emitActivity(harness, turnActivity(record, 1, 'running', []), 'start')
    await waitFor(() => harness.fake.last('stream.open') !== undefined)
    emitActivity(harness, turnActivity(record, 1, 'running', [text('你好，')]), 'delta')
    emitActivity(harness, turnActivity(record, 1, 'running', [text('你好，世界')]), 'delta')
    const tick = await waitFor(() => harness.fake.calls('stream.tick').at(-1))
    assert.equal(harness.fake.payloadText(tick.payload), '你好，世界')
  } finally {
    await harness.close()
  }
})

test('a silence longer than probeIntervalMs publishes a probe refresh with a full-width zh count', async () => {
  const { harness, sessionId } = await bootCard({ probeIntervalMs: 1000 })
  try {
    const record = harness.ctx.im.sessions.get(sessionId)
    assert.ok(record !== undefined)
    emitActivity(harness, turnActivity(record, 1, 'running', []), 'start')
    await waitFor(() => harness.fake.last('stream.open') !== undefined)
    // No increment arrives: the probe republishes the unchanged body with a liveness line (an
    // identical payload would be skipped as a no-op by the stream scheduler).
    const tick = await waitFor(() => harness.fake.calls('stream.tick').at(-1), 6000)
    assert.match(harness.fake.payloadText(tick.payload), /仍在处理…（1）$/u)
  } finally {
    await harness.close()
  }
})

test('an en-locale probe refresh counts with half-width parens', async () => {
  const { harness, sessionId } = await bootCard({ locale: 'en', probeIntervalMs: 1000 })
  try {
    const record = harness.ctx.im.sessions.get(sessionId)
    assert.ok(record !== undefined)
    emitActivity(harness, turnActivity(record, 1, 'running', []), 'start')
    await waitFor(() => harness.fake.last('stream.open') !== undefined)
    const tick = await waitFor(() => harness.fake.calls('stream.tick').at(-1), 6000)
    assert.match(harness.fake.payloadText(tick.payload), /Still working… \(1\)$/u)
  } finally {
    await harness.close()
  }
})

test('a done turn closes into the final text only', async () => {
  const { harness, sessionId } = await bootCard({ showTools: true })
  try {
    const record = harness.ctx.im.sessions.get(sessionId)
    assert.ok(record !== undefined)
    emitActivity(harness, turnActivity(record, 1, 'running', [tool('read_file'), text('答案正文')]), 'start')
    await waitFor(() => harness.fake.last('stream.open') !== undefined)
    emitActivity(harness, turnActivity(record, 1, 'done', [tool('read_file'), text('答案正文')]), 'end')
    const closed = await waitFor(() => harness.fake.last('stream.close'))
    assert.equal(harness.fake.payloadText(closed.payload), '答案正文')
  } finally {
    await harness.close()
  }
})

test('a cancelled turn keeps the generated part and says so', async () => {
  const { harness, sessionId } = await bootCard()
  try {
    const record = harness.ctx.im.sessions.get(sessionId)
    assert.ok(record !== undefined)
    emitActivity(harness, turnActivity(record, 1, 'running', [text('写到一半')]), 'start')
    await waitFor(() => harness.fake.last('stream.open') !== undefined)
    emitActivity(harness, turnActivity(record, 1, 'cancelled', [text('写到一半')]), 'end')
    const closed = await waitFor(() => harness.fake.last('stream.close'))
    assert.match(harness.fake.payloadText(closed.payload), /已停止/u)
    assert.match(harness.fake.payloadText(closed.payload), /写到一半/u)
  } finally {
    await harness.close()
  }
})

test('an errored turn renders a readable failure', async () => {
  const { harness, sessionId } = await bootCard()
  try {
    const record = harness.ctx.im.sessions.get(sessionId)
    assert.ok(record !== undefined)
    emitActivity(harness, turnActivity(record, 1, 'running', [text('部分内容')]), 'start')
    await waitFor(() => harness.fake.last('stream.open') !== undefined)
    emitActivity(harness, turnActivity(record, 1, 'error', [text('部分内容')], 'provider quota exhausted'), 'end')
    const closed = await waitFor(() => harness.fake.last('stream.close'))
    assert.match(harness.fake.payloadText(closed.payload), /出错了/u)
    assert.match(harness.fake.payloadText(closed.payload), /provider quota exhausted/u)
  } finally {
    await harness.close()
  }
})

test('the terminal state is resent as a message when the stream close fails', async () => {
  const { harness, sessionId } = await bootCard()
  try {
    const record = harness.ctx.im.sessions.get(sessionId)
    assert.ok(record !== undefined)
    emitActivity(harness, turnActivity(record, 1, 'running', []), 'start')
    await waitFor(() => harness.fake.last('stream.open') !== undefined)
    harness.fake.failNext('stream.close', new PlatformError('invalid', 'the platform refused the final card'))
    emitActivity(harness, turnActivity(record, 1, 'done', [text('最终答案')]), 'end')
    // The open's own first publication is a send too; wait for the resend carrying the terminal body.
    const sent = await waitFor(() => harness.fake.calls('send').find(operation => !operation.error
      && harness.fake.payloadText(operation.payload).includes('最终答案')))
    assert.match(harness.fake.payloadText(sent.payload), /最终答案/u)
    assert.ok(harness.fake.last('stream.close')?.error !== undefined)
  } finally {
    await harness.close()
  }
})

test('releasing the plugin effect unregisters the renderer', async () => {
  const { harness, sessionId } = await bootCard()
  try {
    assert.ok(harness.ctx.im.outputs.get('yootun-card') !== undefined)
    harness.ctx.registry.delete(OutputCard)
    await waitFor(() => harness.ctx.im.outputs.get('yootun-card') === undefined ? true : undefined)
    // A later turn renders nothing: the id no longer names a renderer.
    const before = harness.fake.operations.length
    const record = harness.ctx.im.sessions.get(sessionId)
    assert.ok(record !== undefined)
    emitActivity(harness, turnActivity(record, 2, 'running', []), 'start')
    await new Promise(resolve => setTimeout(resolve, 150))
    assert.equal(harness.fake.operations.length, before)
  } finally {
    await harness.close()
  }
})
