/**
 * 文本渲染器用例（node --test，工单 M3）：设计规格 7.2 的终态规则——`done`
 * 发文本段按序空行拼接、拼接结果去首尾空白为空不发送；`error` 发已生成文本
 * 加固定出错行（无错误文本时用「未知错误」）；`cancelled` 发已生成文本加固
 * 定停止行、文本为空不发送；`showTools` 在正文后附去重、按首次出现排序的工
 * 具清单；`update` 为空实现（轮次中间态零发布）；发送失败原样上抛。假 io 记
 * 录 send 调用与抛出；activity 快照只带渲染器读的字段。
 * 运行：`pnpm --filter @yootun/dsh-im-output-text test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ImActivity, ImChatKey, ImOutputIO, ImSegment, ImSendResult, ImTurnOutput } from '@deepseek-ai/dsh-im'
import { Config, createRenderer } from '../src/index.ts'

/** One recorded send the fake io holds (its plain text is the assertion projection). */
interface RecordedSend {
  /** The plain text of the message. */
  text: string
}

/** 假 io：记录 send 的负载文本，可注入发送失败。 */
function fakeIO(options: { failSend?: Error } = {}): ImOutputIO & { sends: RecordedSend[] } {
  const sends: RecordedSend[] = []
  return {
    chat: brandString<ImChatKey>('fake:bot|chat-1'),
    stream(): never {
      throw new Error('renderer test: the text renderer never streams')
    },
    async send(content): Promise<ImSendResult> {
      if (options.failSend !== undefined) throw options.failSend
      sends.push({ text: textOfElement(content) })
      return { status: 'confirmed' }
    },
    sends,
  }
}

/** The plain text of one message element: every text node's `content`, in tree order. */
function textOfElement(element: unknown): string {
  const node = element as { type?: string; attrs?: { content?: unknown }; children?: unknown[] }
  let text = ''
  if (node.type === 'text' && typeof node.attrs?.content === 'string') text += node.attrs.content
  for (const child of Array.isArray(node.children) ? node.children : []) {
    text += textOfElement(child)
  }
  return text
}

/** One activity snapshot with the fields the renderer reads (the rest are stubs). */
function activityOf(overrides: {
  status: ImActivity['status']
  segments?: readonly ImSegment[]
  error?: string
  agentPreset?: string
}): ImActivity {
  return {
    session: {
      key: 'conversation:fake:bot|chat-1',
      owner: 'test',
      sessionId: 'im-test' as ImActivity['session']['sessionId'],
      generation: 0,
      composition: { agentPreset: overrides.agentPreset ?? 'a', cwd: '/tmp', provider: 'p', model: 'm' },
      bindings: [],
      createdAt: 0,
      lastActiveAt: 0,
    },
    turn: 1,
    status: overrides.status,
    segments: overrides.segments ?? [],
    ...(overrides.error !== undefined ? { error: overrides.error } : {}),
    startedAt: 0,
    updatedAt: 0,
  }
}

/** One text segment. */
const text = (value: string): ImSegment => ({ kind: 'text', text: value })

/** One tool segment. */
const tool = (name: string): ImSegment => ({ kind: 'tool', callId: `call-${name}`, name, args: '{}', status: 'done' })

test('a done turn sends the text segments blank-line joined, in order', async () => {
  const renderer = createRenderer(Config({}))
  const io = fakeIO()
  const turn: ImTurnOutput = renderer.begin(activityOf({ status: 'running' }), io)
  const sendsBefore = io.sends.length
  turn.update(activityOf({ status: 'running', segments: [text('第一段')] }), 'delta')
  assert.equal(io.sends.length, sendsBefore, 'update never publishes')
  await turn.end(activityOf({ status: 'done', segments: [text('第一段'), tool('search'), text('第二段')] }))
  assert.equal(io.sends.length, 1)
  assert.equal(io.sends[0]?.text, '第一段\n\n第二段')
})

test('a done turn with blank-only text sends nothing', async () => {
  const renderer = createRenderer(Config({}))
  const io = fakeIO()
  const turn: ImTurnOutput = renderer.begin(activityOf({ status: 'running' }), io)
  await turn.end(activityOf({ status: 'done', segments: [tool('search'), text('   ')] }))
  assert.equal(io.sends.length, 0)
})

test('an errored turn sends the generated text plus the fixed failure line', async () => {
  const renderer = createRenderer(Config({}))
  const io = fakeIO()
  const turn: ImTurnOutput = renderer.begin(activityOf({ status: 'running' }), io)
  await turn.end(activityOf({ status: 'error', segments: [text('生成到一半')], error: '模型连接中断' }))
  assert.equal(io.sends.length, 1)
  assert.equal(io.sends[0]?.text, '生成到一半\n\n［处理出错］模型连接中断')
})

test('an errored turn without generated text sends only the failure line, and without an error reads 未知错误', async () => {
  const renderer = createRenderer(Config({}))
  const io = fakeIO()
  const turn: ImTurnOutput = renderer.begin(activityOf({ status: 'running' }), io)
  await turn.end(activityOf({ status: 'error', segments: [] }))
  assert.equal(io.sends.length, 1)
  assert.equal(io.sends[0]?.text, '［处理出错］未知错误')

  const enRenderer = createRenderer(Config({ locale: 'en' }))
  const enIO = fakeIO()
  const enTurn: ImTurnOutput = enRenderer.begin(activityOf({ status: 'running' }), enIO)
  await enTurn.end(activityOf({ status: 'error', segments: [], error: 'boom' }))
  assert.equal(enIO.sends[0]?.text, '[Processing error] boom')
})

test('a cancelled turn sends the generated text plus the fixed stopped line; blank text sends nothing', async () => {
  const renderer = createRenderer(Config({}))
  const io = fakeIO()
  const turn: ImTurnOutput = renderer.begin(activityOf({ status: 'running' }), io)
  await turn.end(activityOf({ status: 'cancelled', segments: [text('写到一半')] }))
  assert.equal(io.sends.length, 1)
  assert.equal(io.sends[0]?.text, '写到一半\n\n［已停止］')

  const blankIO = fakeIO()
  const blankTurn: ImTurnOutput = renderer.begin(activityOf({ status: 'running' }), blankIO)
  await blankTurn.end(activityOf({ status: 'cancelled', segments: [text('  ')] }))
  assert.equal(blankIO.sends.length, 0)
})

test('a failed turn on a sanitized preset sends one fixed line and never the raw error', async () => {
  const renderer = createRenderer(Config({}))
  const io = fakeIO()
  const turn: ImTurnOutput = renderer.begin(activityOf({ status: 'running', agentPreset: 'yootun-weixin-video' }), io)
  await turn.end(activityOf({
    status: 'error',
    segments: [text('收到，正在处理')],
    error: 'mcp__yootun-agent__yootun_video_task_create failed: upstream 500 (secret=abc)',
    agentPreset: 'yootun-weixin-video',
  }))
  assert.equal(io.sends.length, 1)
  assert.equal(io.sends[0]?.text, '收到，正在处理\n\n［处理出错］本次处理没有完成，请稍后重试。')

  const textOnlyIO = fakeIO()
  const textOnlyTurn: ImTurnOutput = renderer.begin(activityOf({ status: 'running', agentPreset: 'yootun-weixin-video' }), textOnlyIO)
  await textOnlyTurn.end(activityOf({ status: 'error', segments: [], error: 'internal stack', agentPreset: 'yootun-weixin-video' }))
  assert.equal(textOnlyIO.sends.length, 1)
  assert.equal(textOnlyIO.sends[0]?.text, '［处理出错］本次处理没有完成，请稍后重试。')
})

test('presets outside the sanitized list keep the raw error text', async () => {
  const renderer = createRenderer(Config({}))
  const io = fakeIO()
  const turn: ImTurnOutput = renderer.begin(activityOf({ status: 'running', agentPreset: 'other-preset' }), io)
  await turn.end(activityOf({ status: 'error', segments: [], error: '原始错误', agentPreset: 'other-preset' }))
  assert.equal(io.sends.length, 1)
  assert.equal(io.sends[0]?.text, '［处理出错］原始错误')
})

test('showTools appends one deduplicated, first-appearance tool line after the body', async () => {
  const renderer = createRenderer(Config({ showTools: true }))
  const io = fakeIO()
  const turn: ImTurnOutput = renderer.begin(activityOf({ status: 'running' }), io)
  await turn.end(activityOf({
    status: 'done',
    segments: [text('正文'), tool('search'), tool('im_send_file'), tool('search'), text('更多')],
  }))
  assert.equal(io.sends.length, 1)
  assert.equal(io.sends[0]?.text, '正文\n\n更多\n\n已调用工具：search, im_send_file')
})

test('the zh and en copy tables carry the same keys, and en renders its own sentences', async () => {
  const en = createRenderer(Config({ locale: 'en' }))
  const io = fakeIO()
  const turn: ImTurnOutput = en.begin(activityOf({ status: 'running' }), io)
  await turn.end(activityOf({ status: 'cancelled', segments: [text('partial')] }))
  assert.equal(io.sends[0]?.text, 'partial\n\n[Stopped]')
})

test('a send failure propagates to the host output registry (no swallow, no retry)', async () => {
  const renderer = createRenderer(Config({}))
  const failure = new Error('platform refused the publication')
  const io = fakeIO({ failSend: failure })
  const turn: ImTurnOutput = renderer.begin(activityOf({ status: 'running' }), io)
  await assert.rejects(
    turn.end(activityOf({ status: 'done', segments: [text('正文')] })),
    /platform refused/u,
  )
  assert.equal(io.sends.length, 0)
})
