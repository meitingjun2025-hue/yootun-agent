/**
 * 进度用时的终态冻结：已成功任务按首次可靠终态时刻（`wait.terminalAt`）冻结
 * 用时，之后的查询、重启与补发不再增加用时；旧记录没有终态时刻证据时省略时
 * 长。当前身份下没有任何任务时，进度答复明确只覆盖本次对话。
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
import type { ImChatKey, ImMediaFileItem, ImSendResult, ImSessionRecord } from '@deepseek-ai/dsh-im'
import { WeixinVideoOps, sendOperationIdOf } from '../src/generation.ts'
import { sessionOwnershipOf, type OperationRecord } from '../src/operation-store.ts'
import { SessionAngleMaps, SessionWorkflowSelections, type MediaToolHost } from '../src/tools.ts'
import { resolveWorkflow } from '../src/workflow.ts'
import { validConfig } from './support/config.ts'

const chatKey = brandString<ImChatKey>('weixin:bot-1|user:alice')
const SESSION = brandString<SessionId>('session-1')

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

async function fixture(now: () => number): Promise<{ readonly ops: WeixinVideoOps; readonly host: MediaToolHost; dispose(): Promise<void> }> {
  const records = new Map<string, ImSessionRecord>([[String(SESSION), sessionRecord('session-1')]])
  const im = {
    sessions: {
      of: (id: string) => records.get(id),
      trigger: (_id: SessionId) => undefined,
    },
    media: {
      readFile: async (): Promise<ImMediaFileItem> => {
        throw new Error('media reads are unused in progress timing tests')
      },
    },
    send: async (): Promise<ImSendResult> => ({ status: 'confirmed' }),
  }
  const ops = new WeixinVideoOps({ im }, {
    recordTtlMs: 600_000,
    maxRecordsPerSession: 16,
    agentPreset: 'yootun-weixin-video',
    now,
    wait: { minSeconds: 1, maxSeconds: 30, pollIntervalSeconds: 10, maxPolls: 36, continuationIntervalSeconds: 30, continuationMaxPolls: 6 },
  })
  await ops.load()
  ops.provideFaces({
    sessionRecordOf: id => records.get(String(id)),
    workflowOf: versionId => resolveWorkflow(validConfig(), versionId),
  })
  const host: MediaToolHost = {
    ops,
    im,
    workbench: { callTool: async () => ({ structuredContent: {}, content: [] }) },
    angles: new SessionAngleMaps(),
    selections: new SessionWorkflowSelections(),
    staging: { dir: await mkdtemp(join(tmpdir(), 'progress-timing-')), maxBytes: 10, ttlMs: 1000, logger: { warn: () => undefined } },
    fs: {
      resolve: async (path, options) => ({ targetKey: FsTargetKey(path), displayPath: `${options?.cwd ?? ''}/${path}` }),
      writeBytes: async (_target, data) => ({ operation: 'create', version: FsVersion(`v-${data.byteLength}`) }),
      fileUrl: target => `file://${target.displayPath}`,
    },
    workspaceDirectory: async () => '/tmp/progress-timing',
    wait: { minSeconds: 1, maxSeconds: 30 },
    send: { maxBytes: 10_485_760, timeoutMs: 120_000 },
  }
  return { ops, host, dispose: async () => { await ops.dispose() } }
}

/** 受理并成功结算一条任务；`terminalAt` 控制是否携带终态时刻（旧行缺席）。 */
async function seedSucceeded(ops: WeixinVideoOps, options: { readonly terminalAt?: number; readonly fileConfirmed?: boolean }): Promise<OperationRecord> {
  const opened = await ops.store.begin({
    sessionId: String(SESSION),
    generation: 1,
    revision: 1,
    confirmationMessageKey: 'msg-progress-timing',
    botId: 'bot-1',
    homeChat: String(chatKey),
    ownership: sessionOwnershipOf(sessionRecord('session-1')),
    spec: {
      versionId: 'car-ad',
      prompt: 'PROMPT',
      defaults: { duration: 15, resolution: '720p', ratio: '9:16', generateAudio: true, watermark: false },
      orderedMedia: [],
    },
  })
  assert.ok(opened.ok)
  const id = opened.record.operationId
  for (const [expect, phase] of [['claimed', 'uploading'], ['uploading', 'prepared'], ['prepared', 'dispatching']] as const) {
    const moved = await ops.store.mutate(id, [expect], current => ({ ...current, phase }))
    assert.ok(moved.ok)
  }
  const accepted = await ops.store.mutate(id, ['dispatching'], current => ({ ...current, phase: 'accepted', taskId: 'task-timing' }))
  assert.ok(accepted.ok)
  const settled = await ops.store.mutate(id, ['accepted'], current => ({
    ...current,
    wait: {
      ...current.wait,
      status: 'terminal',
      terminal: { status: 'succeeded' },
      ...(options.terminalAt === undefined ? {} : { terminalAt: options.terminalAt }),
    },
  }))
  assert.ok(settled.ok)
  if (options.fileConfirmed === true) {
    // 分件键按生产同口径派生：账本按 sendOperationIdOf 定位持久分件。
    ops.delivery.seedPart(id, {
      kind: 'video_file',
      attempt: 1,
      sendOperationId: sendOperationIdOf(id, 'video_file', 1),
      payloadDigest: 'digest',
      state: 'confirmed',
      updatedAt: options.terminalAt ?? 0,
    })
  }
  return settled.record
}

test('成功任务在终态后查询，用时冻结为终态时刻用时且不再增长', async () => {
  const acceptedAt = 1_750_000_000_000
  const terminalAt = acceptedAt + 3 * 60_000
  let now = acceptedAt
  const f = await fixture(() => now)
  try {
    const record = await seedSucceeded(f.ops, { terminalAt, fileConfirmed: true })
    now = terminalAt
    const atTerminal = f.ops.progressOf(String(SESSION), now)
    assert.match(atTerminal, /用时约 3 分钟/u, '终态当刻投影受理到终态的用时')
    // 六分钟后再次查询（重启、补发与用户主动查询的等效场景）：用时仍冻结。
    now = terminalAt + 6 * 60_000
    const later = f.ops.progressOf(String(SESSION), now)
    assert.match(later, /用时约 3 分钟/u, '终态后的查询不再增加用时')
    assert.doesNotMatch(later, /9 分钟/u)
    assert.equal(record.wait.terminal?.status, 'succeeded')
  } finally {
    await f.dispose()
  }
})

test('旧记录没有终态时刻证据时省略用时，不拿当前时刻冒充', async () => {
  const acceptedAt = 1_750_000_000_000
  let now = acceptedAt
  const f = await fixture(() => now)
  try {
    await seedSucceeded(f.ops, { fileConfirmed: true })
    now = acceptedAt + 9 * 60_000
    const reply = f.ops.progressOf(String(SESSION), now)
    assert.ok(reply.includes('视频已生成'), '仍如实投影已生成')
    assert.doesNotMatch(reply, /用时约/u, '无可信终值省略时长')
  } finally {
    await f.dispose()
  }
})

test('当前对话没有任何任务时，进度答复明确本次对话局限且不引导跨会话查询', async () => {
  const f = await fixture(() => 1_750_000_000_000)
  try {
    const reply = f.ops.progressOf(String(SESSION), 1_750_000_000_000)
    assert.match(reply, /本次对话里目前没有正在进行的视频任务/u)
    assert.match(reply, /只能查到本次对话里的任务/u)
    assert.doesNotMatch(reply, /编号/u, '不引导用户按服务端编号跨会话查询')
  } finally {
    await f.dispose()
  }
})
