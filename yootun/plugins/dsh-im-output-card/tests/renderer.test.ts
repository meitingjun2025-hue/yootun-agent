/**
 * 渲染器行为测试（node --test，真实 @deepseek-ai/dsh-im 输出注册表 + FakeAdapter
 * 流式驱动）：占位首帧、工具行、文本增量、按 locale 计数的探测刷新、
 * done / cancelled / error 三种终态、close 失败补发、注册随 effect 释放。断言
 * 核对发布的元素树——模型正文是携带未转义 GFM 源的 `markdown` 元素，占位 /
 * 探测 / 思考 / 已停止 / 出错状态行是纯 `text` 元素（观测模式见
 * `support/host.ts`）。另有两例走真实飞书 card 模式 + im-markdown 的完整管线：
 * `<markdown>` 渲染为结构化 markdown 组件，纯 `text` 仍被逐字转义（对照组）。
 * 运行：`pnpm --filter @yootun/dsh-im-output-card test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cardRequestBody, createCardMode, type CardPayload } from '@deepseek-ai/cordis-plugin-im-adapter-lark/src/modes/card.ts'
import { h, PlatformError } from '@deepseek-ai/cordis-plugin-im-core'
import { mountFakeAdapter, renderContent, type FakeAdapter } from '@deepseek-ai/cordis-plugin-im-core/testing'
import * as Markdown from '@deepseek-ai/cordis-plugin-im-markdown'
import type { ImSegment } from '@deepseek-ai/dsh-im'
import * as OutputCard from '../src/index.ts'
import type { Config as CardConfig } from '../src/index.ts'
import { boot, emitActivity, ensureHostedSession, turnActivity, waitFor, type Harness } from './support/host.ts'
import type { ObservedNode } from './support/host.ts'

/** One text segment carrying the given accumulated text. */
function text(content: string): ImSegment {
  return { kind: 'text', text: content }
}

/** One tool-call segment with the given state. */
function tool(name: string, status: 'running' | 'done' | 'error' = 'done'): ImSegment {
  return { kind: 'tool', callId: `call-${name}`, name, args: '{}', status }
}

/**
 * The observed element nodes of one recorded platform operation: one entry per rendered element,
 * with the element kind the renderer emitted (`markdown` keeps its unexpanded GFM source).
 */
function nodes(operation: { payload?: unknown }): ObservedNode[] {
  const payload = operation.payload as { nodes?: ObservedNode[] }
  return payload.nodes ?? []
}

/** The exact node sequence of one recorded operation's payload. */
function assertNodes(operation: { payload?: unknown }, expected: ObservedNode[]): void {
  assert.deepEqual(nodes(operation), expected)
}

/** The card JSON 2.0 view of one interactive payload (`content` JSON string decoded). */
function cardOf(payload: unknown): { body: { elements: { tag: string; content?: string }[] } } {
  return JSON.parse(cardRequestBody(payload as CardPayload).content) as { body: { elements: { tag: string; content?: string }[] } }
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
    assertNodes(opened, [{ type: 'text', content: '正在处理…' }])
  } finally {
    await harness.close()
  }
})

test('tool calls render as one markdown list when showTools is on', async () => {
  const { harness, sessionId } = await bootCard({ showTools: true })
  try {
    const record = harness.ctx.im.sessions.get(sessionId)
    assert.ok(record !== undefined)
    emitActivity(harness, turnActivity(record, 1, 'running', []), 'start')
    await waitFor(() => harness.fake.last('stream.open') !== undefined)
    emitActivity(harness, turnActivity(record, 1, 'running', [tool('read_file', 'running')]), 'tool')
    const tick = await waitFor(() => harness.fake.calls('stream.tick').at(-1))
    assertNodes(tick, [{ type: 'markdown', content: '- read_file (运行中)' }])
    emitActivity(harness, turnActivity(record, 1, 'running', [tool('read_file')]), 'tool')
    await waitFor(() => harness.fake.calls('stream.tick').length >= 2)
    const settled = harness.fake.calls('stream.tick').at(-1)
    assert.ok(settled !== undefined)
    assertNodes(settled, [{ type: 'markdown', content: '- read_file (完成)' }])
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
    // No update ever carried the tool line: the placeholder text element is the only content so far.
    for (const operation of harness.fake.calls('stream.open')) {
      assertNodes(operation, [{ type: 'text', content: '正在处理…' }])
    }
    assert.equal(harness.fake.calls('stream.tick').length, 0)
  } finally {
    await harness.close()
  }
})

test('text deltas replace the placeholder with a markdown element of the unescaped source', async () => {
  const { harness, sessionId } = await bootCard()
  try {
    const record = harness.ctx.im.sessions.get(sessionId)
    assert.ok(record !== undefined)
    emitActivity(harness, turnActivity(record, 1, 'running', []), 'start')
    await waitFor(() => harness.fake.last('stream.open') !== undefined)
    emitActivity(harness, turnActivity(record, 1, 'running', [text('## 你好，')]), 'delta')
    emitActivity(harness, turnActivity(record, 1, 'running', [text('## 你好，**世界**')]), 'delta')
    const tick = await waitFor(() => harness.fake.calls('stream.tick').at(-1))
    assertNodes(tick, [{ type: 'markdown', content: '## 你好，**世界**' }])
  } finally {
    await harness.close()
  }
})

test('a silence longer than probeIntervalMs appends a plain-text probe line with a full-width zh count', async () => {
  const { harness, sessionId } = await bootCard({ probeIntervalMs: 1000 })
  try {
    const record = harness.ctx.im.sessions.get(sessionId)
    assert.ok(record !== undefined)
    emitActivity(harness, turnActivity(record, 1, 'running', []), 'start')
    await waitFor(() => harness.fake.last('stream.open') !== undefined)
    // No increment arrives: the probe republishes the unchanged body plus a trailing text line (an
    // identical payload would be skipped as a no-op by the stream scheduler). normalize merges the
    // adjacent text elements into one node — still a text element, so the count stays escaped copy.
    const tick = await waitFor(() => harness.fake.calls('stream.tick').at(-1), 6000)
    assertNodes(tick, [{ type: 'text', content: '正在处理…仍在处理…（1）' }])
  } finally {
    await harness.close()
  }
})

test('an en-locale probe line counts with half-width parens', async () => {
  const { harness, sessionId } = await bootCard({ locale: 'en', probeIntervalMs: 1000 })
  try {
    const record = harness.ctx.im.sessions.get(sessionId)
    assert.ok(record !== undefined)
    emitActivity(harness, turnActivity(record, 1, 'running', []), 'start')
    await waitFor(() => harness.fake.last('stream.open') !== undefined)
    const tick = await waitFor(() => harness.fake.calls('stream.tick').at(-1), 6000)
    assertNodes(tick, [{ type: 'text', content: '正在处理…Still working… (1)' }])
  } finally {
    await harness.close()
  }
})

test('a done turn closes into one markdown element of the final text only', async () => {
  const { harness, sessionId } = await bootCard({ showTools: true })
  try {
    const record = harness.ctx.im.sessions.get(sessionId)
    assert.ok(record !== undefined)
    emitActivity(harness, turnActivity(record, 1, 'running', [tool('read_file'), text('答案正文')]), 'start')
    await waitFor(() => harness.fake.last('stream.open') !== undefined)
    emitActivity(harness, turnActivity(record, 1, 'done', [tool('read_file'), text('答案正文')]), 'end')
    const closed = await waitFor(() => harness.fake.last('stream.close'))
    assertNodes(closed, [{ type: 'markdown', content: '答案正文' }])
  } finally {
    await harness.close()
  }
})

test('a cancelled turn keeps the generated part below a plain-text stopped line', async () => {
  const { harness, sessionId } = await bootCard()
  try {
    const record = harness.ctx.im.sessions.get(sessionId)
    assert.ok(record !== undefined)
    emitActivity(harness, turnActivity(record, 1, 'running', [text('写到一半')]), 'start')
    await waitFor(() => harness.fake.last('stream.open') !== undefined)
    emitActivity(harness, turnActivity(record, 1, 'cancelled', [text('写到一半')]), 'end')
    const closed = await waitFor(() => harness.fake.last('stream.close'))
    assertNodes(closed, [
      { type: 'text', content: '已停止，保留已生成的部分：' },
      { type: 'markdown', content: '写到一半' },
    ])
  } finally {
    await harness.close()
  }
})

test('an errored turn renders the failure as text above the markdown body', async () => {
  const { harness, sessionId } = await bootCard()
  try {
    const record = harness.ctx.im.sessions.get(sessionId)
    assert.ok(record !== undefined)
    emitActivity(harness, turnActivity(record, 1, 'running', [text('部分内容')]), 'start')
    await waitFor(() => harness.fake.last('stream.open') !== undefined)
    // 网关失败文案里的 markdown 形近记号（`****` 密文掩码）必须按字面到达读者。
    emitActivity(harness, turnActivity(record, 1, 'error', [text('部分内容')], 'provider quota exhausted (****60fc)'), 'end')
    const closed = await waitFor(() => harness.fake.last('stream.close'))
    assertNodes(closed, [
      { type: 'text', content: '出错了: provider quota exhausted (****60fc)' },
      { type: 'markdown', content: '部分内容' },
    ])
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
    await waitFor(() => harness.fake.calls('send').find(operation => !operation.error
      && nodes(operation).some(node => node.type === 'markdown' && node.content === '最终答案')))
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

// ---------------------------------------------------------------------------------------------------------------
// 真实飞书 card 管线（照官方 adapter-lark card.spec 的离线渲染装配）：`<markdown>`
// 经 im-markdown 展开后由 card 模式渲染为 card JSON 2.0 的结构化 markdown 组件；
// 同一管线的纯 `text` 元素仍被逐字转义——两条路径因此可区分。

/**
 * Mount the real Lark card mode with the im-markdown contribution on a fresh fake adapter.
 * @returns the mounted mode (the one instance the render goes through), its bot, and the disposer.
 */
async function mountLarkCard(): Promise<{
  mode: ReturnType<typeof createCardMode>
  bot: FakeAdapter
  dispose(): Promise<void>
}> {
  const mode = createCardMode()
  const mounted = await mountFakeAdapter({ modes: { card: mode } })
  await mounted.ctx.plugin(Markdown)
  return { mode, bot: mounted.bot, dispose: () => mounted.ctx.fiber.dispose() }
}

/** The group-chat target the offline renders publish into. */
function larkTarget(): { chat: { id: string; type: 'group' } } {
  return { chat: { id: 'lark:test', type: 'group' } }
}

test('the model text renders as structured markdown components in the real Lark card pipeline', async () => {
  const { mode, bot, dispose } = await mountLarkCard()
  try {
    const result = await renderContent(bot, h('message', h.markdown('## 标题\n\n**粗体**\n\n| a | b |\n|---|---|\n| 1 | 2 |')), {
      target: larkTarget(),
      mode,
    })
    const component = cardOf(result.payloads[0]).body.elements.find(element => element.tag === 'markdown')
    assert.ok(component !== undefined, 'the card carries a markdown component')
    // 标题、强调与表格语法未转义地进入组件内容：平台按原生 markdown 渲染它们。
    for (const piece of ['## 标题', '**粗体**', '| a | b |', '| 1 | 2 |']) {
      assert.ok(component.content?.includes(piece) ?? false, `the component keeps ${piece}: ${JSON.stringify(component.content)}`)
    }
  } finally {
    await dispose()
  }
})

test('the same pipeline escapes a plain text element (the control the markdown element replaces)', async () => {
  const { mode, bot, dispose } = await mountLarkCard()
  try {
    const result = await renderContent(bot, h('message', h.text('## 标题 **粗体**')), {
      target: larkTarget(),
      mode,
    })
    const component = cardOf(result.payloads[0]).body.elements.find(element => element.tag === 'markdown')
    assert.ok(component !== undefined, 'the card carries a markdown component')
    // 与上一例相反：纯 text 的 markdown 记号全部转义，源码按字面显示（修复前的形态）。
    assert.equal(component.content, '\\## 标题 \\*\\*粗体\\*\\*')
  } finally {
    await dispose()
  }
})
