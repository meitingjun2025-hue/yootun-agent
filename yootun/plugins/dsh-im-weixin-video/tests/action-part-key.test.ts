/**
 * 动作分件的入站身份隔离：固定回复的发送键绑定本轮唯一真实入站身份，不再携带
 * 草稿版本号与进程内存尝试号语义——冷启动恢复出的同版本草稿在新入站上产生新
 * 发送 id，不被持久微信旧回执去重吞掉；同一入站请求的重放拼出同一键同尝试，按
 * 持久回执幂等不重发。direct 未能确认送达时返回实际状态说明，continue 把原文
 * 交回模型，无入站身份不发送。
 * 运行：`pnpm --filter @yootun/dsh-im-weixin-video test`。
 */
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { brandString } from '@deepseek-ai/dsh-brand'
import { FsTargetKey, FsVersion } from '@deepseek-ai/dsh-fs'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ImChatKey, ImMediaFileItem, ImSendResult, ImSessionRecord } from '@deepseek-ai/dsh-im'
import { WeixinVideoOps } from '../src/generation.ts'
import type { SessionDraft } from '../src/draft.ts'
import { runVideoReply, SessionAngleMaps, SessionWorkflowSelections, type MediaToolHost } from '../src/tools.ts'
import { resolveWorkflow } from '../src/workflow.ts'
import { relayUserMessageIdOf } from '../src/intake.ts'
import { validConfig } from './support/config.ts'

const chatKey = brandString<ImChatKey>('weixin:bot-1|user:alice')
const SESSION = brandString<SessionId>('session-1')

/** 恢复草稿的固定身份：两个实例代表重启前后，恢复保留同一草稿 id 与版本。 */
const RESTORED_DRAFT: SessionDraft = {
  draftId: 'restored-draft-id',
  revision: 3,
  versionId: 'car-ad',
  shownRevision: undefined,
  slots: new Map(),
  ordinals: new Map(),
  nextOrdinal: 1,
  notices: [],
  unassigned: new Map(),
  failed: new Set(),
  candidates: new Map(),
  noticeRefs: new Map(),
  failedByAngle: new Map(),
  processedIds: new Set(),
}

/** 一个会话的宿主记录；身份与代次与生产装配同构。 */
function sessionRecord(sessionId: string): ImSessionRecord {
  return {
    sessionId: brandString<SessionId>(sessionId),
    key: `conversation:${chatKey}`,
    owner: 'test',
    composition: { agentPreset: 'yootun-weixin-video', cwd: '/tmp', provider: 'test', model: 'test' },
    bindings: [{ chat: chatKey, writable: true, home: true }],
    generation: 1,
    createdAt: 1,
    lastActiveAt: 1,
  }
}

/** 独占轮的合成事件：本轮边界、一条已消费 relay 入站与唯一声明的本次调用。 */
function turnEvents(callId: string, relayKey: string | undefined): readonly unknown[] {
  const events: unknown[] = [{ type: 'turn/start', data: { turn: 1 }, seq: 1, surfaceOp: 'append' }]
  let seq = events.length
  if (relayKey !== undefined) {
    events.push({ type: 'user/message', data: { source: { kind: 'im', form: 'relay' }, id: relayUserMessageIdOf('session-1', relayKey), role: 'user', content: [{ type: 'text', text: '怎么看进度' }] }, seq: seq + 1, surfaceOp: 'append' })
    seq += 1
  }
  events.push({ type: 'assistant/message', data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'tool-call', id: callId, name: 'im_video_reply', arguments: '{}' }] }, stream: [] }, seq: seq + 1, surfaceOp: 'append' })
  return events
}

function execOf(calls: string[], relayKey: string | undefined): {
  agent: { session: { readonly id: string; readonly seq: number; readonly readEvents: () => Promise<readonly unknown[]> } }
  signal: AbortSignal
  callId: ToolCallId
  concludeTurn: () => void
} {
  const callId = brandString<ToolCallId>(`call-${calls.length}`)
  return {
    agent: { session: { id: 'session-1', seq: 8, readEvents: async () => turnEvents(callId, relayKey) } },
    signal: new AbortController().signal,
    callId,
    concludeTurn: () => { calls.push('conclude') },
  }
}

/**
 * 测试夹具：`receipts` 模拟官方 IM 层按 operationId 的持久回执——同 id 命中返
 * 回 already_sent 且不真实发送；`failMode` 注入不确定回执。
 */
interface Fixture {
  readonly ops: WeixinVideoOps
  readonly host: MediaToolHost
  readonly receipts: Map<string, ImSendResult>
  /** 真实发出的 operationId，按顺序。 */
  readonly sentIds: string[]
  readonly calls: string[]
  dispose(): Promise<void>
}

async function fixture(receipts = new Map<string, ImSendResult>()): Promise<Fixture> {
  const calls: string[] = []
  const sentIds: string[] = []
  const records = new Map<string, ImSessionRecord>([[String(SESSION), sessionRecord('session-1')]])
  const im = {
    sessions: {
      of: (id: string) => records.get(id),
      trigger: (_id: SessionId) => undefined,
    },
    media: {
      readFile: async (): Promise<ImMediaFileItem> => {
        throw new Error('media reads are unused in action part key tests')
      },
    },
    send: async (_chat: unknown, _content: unknown, options?: { operationId?: string }): Promise<ImSendResult> => {
      const operationId = options?.operationId
      if (operationId !== undefined) {
        const prior = receipts.get(operationId)
        // 持久回执命中：官方层对同 operationId 重放不重复发送，返回原回执结论。
        if (prior !== undefined) return prior
        const result: ImSendResult = { status: 'confirmed' }
        receipts.set(operationId, result)
        sentIds.push(operationId)
        return result
      }
      sentIds.push('(no-operation-id)')
      return { status: 'confirmed' }
    },
  }
  const ops = new WeixinVideoOps({ im }, {
    recordTtlMs: 10_000,
    maxRecordsPerSession: 16,
    agentPreset: 'yootun-weixin-video',
    wait: { minSeconds: 1, maxSeconds: 30, pollIntervalSeconds: 10, maxPolls: 36, continuationIntervalSeconds: 30, continuationMaxPolls: 6 },
  })
  await ops.load()
  ops.provideFaces({
    sessionRecordOf: id => records.get(String(id)),
    workflowOf: versionId => resolveWorkflow(validConfig(), versionId),
  })
  // 模拟冷启动恢复：两个实例收入同一份恢复稿，草稿 id 与版本跨进程保留。
  ops.drafts.adoptRestored(String(SESSION), { ...RESTORED_DRAFT, slots: new Map(), ordinals: new Map(), unassigned: new Map(), failed: new Set(), candidates: new Map(), noticeRefs: new Map(), failedByAngle: new Map(), processedIds: new Set() })
  const host: MediaToolHost = {
    ops,
    im,
    workbench: { callTool: async () => ({ structuredContent: {}, content: [] }) },
    angles: new SessionAngleMaps(),
    selections: new SessionWorkflowSelections(),
    staging: { dir: await mkdtemp(join(tmpdir(), 'action-part-key-')), maxBytes: 10, ttlMs: 1000, logger: { warn: () => undefined } },
    fs: {
      resolve: async (path, options) => ({ targetKey: FsTargetKey(path), displayPath: `${options?.cwd ?? ''}/${path}` }),
      writeBytes: async (_target, data) => ({ operation: 'create', version: FsVersion(`v-${data.byteLength}`) }),
      fileUrl: target => `file://${target.displayPath}`,
    },
    workspaceDirectory: async () => '/tmp/action-part-key',
    wait: { minSeconds: 1, maxSeconds: 30 },
    send: { maxBytes: 10_485_760, timeoutMs: 120_000 },
  }
  return { ops, host, receipts, sentIds, calls, dispose: async () => { await ops.dispose() } }
}

test('不同入站的同动作产生不同发送 id，跨草稿版本隔离', async () => {
  const f = await fixture()
  try {
    const first = await runVideoReply(f.host, validConfig(), { action: 'guide', reply: 'direct' }, execOf(f.calls, 'inbound-a'))
    assert.ok(first.ok && first.outcome === 'sent', '第一条入站真实发送')
    const second = await runVideoReply(f.host, validConfig(), { action: 'guide', reply: 'direct' }, execOf(f.calls, 'inbound-b'))
    assert.ok(second.ok && second.outcome === 'sent', '第二条入站同样真实发送')
    assert.equal(f.sentIds.length, 2, '两次入站各产生一次真实发送')
    assert.notEqual(f.sentIds[0], f.sentIds[1], '不同入站永不共用发送 id')
  } finally {
    await f.dispose()
  }
})

test('冷启动恢复后新入站的发送不被旧回执去重吞掉', async () => {
  const sharedReceipts = new Map<string, ImSendResult>()
  const before = await fixture(sharedReceipts)
  try {
    const first = await runVideoReply(before.host, validConfig(), { action: 'guide', reply: 'direct' }, execOf(before.calls, 'inbound-a'))
    assert.ok(first.ok && first.outcome === 'sent')
    assert.equal(before.sentIds.length, 1)
    // 重启：全新 ops 实例收入同一份恢复草稿，重启后的用户发来新入站。
    const after = await fixture(sharedReceipts)
    try {
      const resumed = await runVideoReply(after.host, validConfig(), { action: 'guide', reply: 'direct' }, execOf(after.calls, 'inbound-restart'))
      assert.ok(resumed.ok, '重启后的新入站可正常查询')
      assert.equal(resumed.outcome, 'sent', '重启后新入站的固定回复真实发送，不误报已发')
      assert.equal(after.sentIds.length, 1, '新入站产生一次真实发送，没有被旧回执吞掉')
      assert.notEqual(after.sentIds[0], before.sentIds[0], '重启后新入站的发送 id 与旧回执不同')
    } finally {
      await after.dispose()
    }
  } finally {
    await before.dispose()
  }
})

test('同一入站请求重放拼出同一发送 id，按持久回执幂等不重发', async () => {
  const sharedReceipts = new Map<string, ImSendResult>()
  const before = await fixture(sharedReceipts)
  try {
    const first = await runVideoReply(before.host, validConfig(), { action: 'guide', reply: 'direct' }, execOf(before.calls, 'inbound-a'))
    assert.ok(first.ok && first.outcome === 'sent')
    const after = await fixture(sharedReceipts)
    try {
      // 同一条入站请求在重启后重放：同键同尝试命中持久回执，不产生第二条真实
      // 发送，投影仍如实报告已发送。
      const replay = await runVideoReply(after.host, validConfig(), { action: 'guide', reply: 'direct' }, execOf(after.calls, 'inbound-a'))
      assert.ok(replay.ok)
      assert.equal(replay.outcome, 'sent', '重放按已有确证诚实投影已发送')
      assert.equal(after.sentIds.length, 0, '重放不产生第二条真实发送')
    } finally {
      await after.dispose()
    }
  } finally {
    await before.dispose()
  }
})

test('同一入站内同动作重放（不同工具调用）只产生一次真实发送', async () => {
  const f = await fixture()
  try {
    const first = await runVideoReply(f.host, validConfig(), { action: 'guide', reply: 'direct' }, execOf(f.calls, 'inbound-a'))
    assert.ok(first.ok && first.outcome === 'sent')
    assert.equal(f.sentIds.length, 1)
    // 同一条入站的第二次调用（新的工具调用 id，同一 relay 入站）：动作分件尝试
    // 号固定，同键同尝试按分件账本去重，不产生第二条真实发送。
    const replay = await runVideoReply(f.host, validConfig(), { action: 'guide', reply: 'direct' }, execOf(f.calls, 'inbound-a'))
    assert.ok(replay.ok)
    assert.equal(replay.outcome, 'sent', '重放按已有确证诚实投影已发送')
    assert.equal(f.sentIds.length, 1, '同一入站内重放不重复发送')
    assert.equal(f.calls.filter(kind => kind === 'conclude').length, 2, '两次确认送达都允许收尾')
    // 用户发新消息（新入站身份）：新键起算，重试真实可用。
    const retry = await runVideoReply(f.host, validConfig(), { action: 'guide', reply: 'direct' }, execOf(f.calls, 'inbound-b'))
    assert.ok(retry.ok && retry.outcome === 'sent', '新入站的重试真实发送')
    assert.equal(f.sentIds.length, 2, '新入站产生新的真实发送')
    assert.notEqual(f.sentIds[0], f.sentIds[1])
  } finally {
    await f.dispose()
  }
})

test('direct 回执不明与部分送达按无法确认陈述，明确失败才说发送失败', async () => {
  const unconfirmedNote = '固定回复暂时无法确认是否送达；请向用户说明这条可能还没有送到，稍后再发一次试试，不要自行拼发内容。'
  const failedNote = '固定回复发送失败；请向用户说明这次没有发送成功，请稍后再发一次，不要自行拼发内容。'
  for (const [receipt, expectedNote] of [
    [{ status: 'uncertain' as const }, unconfirmedNote],
    [{ status: 'partial' as const }, unconfirmedNote],
    [{ status: 'failed' as const }, failedNote],
  ] as const) {
    const f = await fixture()
    try {
      // 注入指定类别回执：账本按该类别收场，direct 按实际状态投影，不谎报已发送。
      const im = f.host.im as { send: (chat: unknown, content: unknown, options?: { operationId?: string }) => Promise<ImSendResult> }
      const originalSend = im.send
      im.send = (chat: unknown, content: unknown, options?: { operationId?: string }) =>
        options?.operationId !== undefined ? Promise.resolve(receipt) : originalSend(chat, content, options)
      const reply = await runVideoReply(f.host, validConfig(), { action: 'guide', reply: 'direct' }, execOf(f.calls, 'inbound-a'))
      assert.ok(reply.ok)
      assert.equal(reply.outcome, 'none', `${receipt.status} 时不报已发送`)
      assert.equal(reply.note, expectedNote, `${receipt.status} 的实际状态说明`)
      assert.equal(f.calls.includes('conclude'), false, `${receipt.status} 不结束回合`)
    } finally {
      await f.dispose()
    }
  }
})

test('continue 保留原文交回模型，不发送也不收尾', async () => {
  const f = await fixture()
  try {
    const reply = await runVideoReply(f.host, validConfig(), { action: 'guide', reply: 'continue' }, execOf(f.calls, 'inbound-a'))
    assert.ok(reply.ok)
    assert.equal(reply.outcome, 'none')
    assert.match(reply.note ?? '', /一次性发送 5 个角度/u, 'continue 把指引原文交回模型')
    assert.equal(f.sentIds.length, 0, 'continue 不发送')
    assert.equal(f.calls.includes('conclude'), false)
  } finally {
    await f.dispose()
  }
})

test('无入站身份证据时不发送动作分件，事实降级交回模型', async () => {
  const f = await fixture()
  try {
    const reply = await runVideoReply(f.host, validConfig(), { action: 'guide', reply: 'direct' }, execOf(f.calls, undefined))
    assert.ok(reply.ok)
    assert.equal(reply.outcome, 'none', '无入站身份不发送')
    assert.match(reply.note ?? '', /一次性发送 5 个角度/u, '降级把原文交回模型')
    assert.equal(f.sentIds.length, 0)
    assert.equal(f.calls.includes('conclude'), false)
  } finally {
    await f.dispose()
  }
})
