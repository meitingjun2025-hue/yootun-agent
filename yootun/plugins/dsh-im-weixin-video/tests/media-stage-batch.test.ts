/**
 * 批量暂存与重置测试：角度映射、冲突保护、逐项失败、轮次消费、
 * 暂存删除与有界重试都用可编程替身和注入时钟验证。
 * 运行：`pnpm --filter @yootun/dsh-im-weixin-video test`。
 * @module
 */
import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { brandString, type Branded } from '@deepseek-ai/dsh-brand'
import { h } from '@deepseek-ai/cordis-plugin-im-core'
import { ImError } from '@deepseek-ai/dsh-im'
import type { ImChat, ImChatKey, ImMediaFileItem, ImMessage, ImMessageKey, ImSessionRecord, ImSourceId } from '@deepseek-ai/dsh-im'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { FsTargetKey, FsVersion } from '@deepseek-ai/dsh-fs'
import { CollectLedger, type CollectClock, type TimerHandle } from '../src/collect.ts'
import { MediaWorkflowError } from '../src/errors.ts'
import { readStaged, removeStaged, sessionDigest, StagingIndex } from '../src/stage.ts'
import type { ImPresetPolicy } from '../src/policy.ts'
import { yootunImPresetPolicy } from '../src/policy.ts'
import {
  runMediaReset,
  runMediaUpload,
  runMediaStageBatch,
  runWorkflowSelect,
  SessionAngleMaps,
  SessionWorkflowSelections,
  workflowTools,
  type MediaStageBatchConflict,
  type MediaStageBatchError,
  type MediaStageBatchSuccess,
  type MediaToolHost,
} from '../src/tools.ts'
import { carAdVersion, validConfig, validMultiVersionConfig, validPolicyConfig } from './support/config.ts'

const SESSION = brandString<SessionId>('media-batch-session')
const SESSION_B = brandString<SessionId>('media-batch-session-b')
const CHAT = brandString<ImChatKey>('weixin:bot|media-chat')

/** 不启动真实定时器的时钟；用例只显式登记或冲刷。 */
class NoTimeClock implements CollectClock {
  /**
   * 返回一个不会被推进的句柄。
   * @returns 数字句柄。
   */
  setTimer(): TimerHandle {
    return 1
  }

  /**
   * 释放数字句柄。
   * @returns nothing。
   */
  clearTimer(): void {}
}

/** 指定媒体 id 的读取行为；缺省按 id 生成互不相同的图片字节。 */
interface MediaProgram {
  /** 对应 IM admission 的 skipped 原因。 */
  skipped?: string
  /** 直接抛出的读取异常。 */
  error?: unknown
}

/** 批量工具测试宿主与真实收集账本。 */
class BatchHarness {
  readonly root: string
  readonly warnings: string[] = []
  readonly ledger: CollectLedger
  readonly host: MediaToolHost
  /** 按 IM 会话 id 保存的宿主记录；测试可移除以模拟记录消失。 */
  readonly sessionRecords = new Map<string, ImSessionRecord>()
  /** Workbench 授权请求记录；上传测试用它确认实际提交的暂存 id。 */
  readonly authorizeArgs: unknown[] = []
  private readonly mediaProgram = new Map<string, MediaProgram>()

  private constructor(root: string, ledger: CollectLedger, host: MediaToolHost) {
    this.root = root
    this.ledger = ledger
    this.host = host
  }

  /**
   * 创建私有暂存目录、真实账本和策略收集面。
   * @returns 未释放的测试宿主。
   */
  static async create(): Promise<BatchHarness> {
    const root = await mkdtemp(join(tmpdir(), 'video-stage-batch-'))
    const ledger = new CollectLedger({
      windowMs: 10,
      maxItems: 9,
      judgeTimeoutMs: 100,
      clock: new NoTimeClock(),
      deliver: async () => undefined,
      send: async () => undefined,
    })
    const policy: ImPresetPolicy = yootunImPresetPolicy(validPolicyConfig(), () => undefined, { ledger })
    const harness: BatchHarness = new BatchHarness(root, ledger, {
      im: {
        send: async () => ({ status: 'confirmed' }),
        sessions: { of: sessionId => harness.sessionRecords.get(sessionId) },
        media: {
          readFile: async (_chat, id): Promise<ImMediaFileItem> => {
            const program = harness.mediaProgram.get(id)
            if (program?.error !== undefined) throw program.error
            if (program?.skipped !== undefined) return mediaItem(id, program.skipped)
            return mediaItem(id)
          },
        },
      },
      workbench: {
        callTool: async (_caller, _domain, _name, args) => {
          harness.authorizeArgs.push(args)
          return {
            structuredContent: {
              method: 'PUT',
              url: 'https://tos.example.test/presigned-put',
              headers: { 'content-type': 'image/png' },
              publicUrl: 'https://videos.example.test/uploaded.png',
              expiresAt: new Date(Date.now() + 60_000).toISOString(),
              maxBytes: 1024 * 1024,
            },
            content: [],
          }
        },
      },
      fs: {
        resolve: async path => ({ targetKey: FsTargetKey(path), displayPath: `/workspace${path}` }),
        writeBytes: async (_target, data) => ({ operation: 'create', version: FsVersion(`v-${data.byteLength}`) }),
        fileUrl: target => `file://${target.displayPath}`,
      },
      workspaceDirectory: async () => '/workspace/media-batch',
      angles: new SessionAngleMaps(),
      selections: new SessionWorkflowSelections(),
      collect: policy,
      staging: {
        dir: root,
        maxBytes: 1024,
        ttlMs: 1_000_000,
        index: new StagingIndex(),
        logger: { warn: message => { harness.warnings.push(message) } },
      },
      wait: { minSeconds: 1, maxSeconds: 30 },
      send: { maxBytes: 1024, timeoutMs: 1000 },
    })
    harness.sessionRecords.set(SESSION, sessionRecord())
    harness.sessionRecords.set(SESSION_B, sessionRecord(SESSION_B))
    return harness
  }

  /**
   * 配置一个媒体 id 的读取失败或拒绝原因。
   * @param id - 图片媒体 id。
   * @param program - skipped 原因或读取异常。
   * @returns nothing。
   */
  programMedia(id: string, program: MediaProgram): void {
    this.mediaProgram.set(id, program)
  }

  /**
   * 登记一张图并用手动流程立即生成判定轮次。
   * @param ids - 本轮图片媒体 id。
   * @returns nothing。
   */
  async openRound(ids: readonly string[]): Promise<void> {
    const message = imageMessage(Number(ids[0]?.split('.')[0] ?? 1))
    this.ledger.record(SESSION, message.chat.key, ids, message)
    await this.ledger.flush(SESSION)
  }

  /**
   * 用空归属提交消费队首轮次，不改变角度映射。
   * @param id - 要提交为 unassigned 的图片 id。
   * @returns nothing。
   */
  async consumeRoundAsUnassigned(id: string): Promise<void> {
    const result = await runMediaStageBatch(this.host, validConfig(), { unassigned: [{ id, looksLike: 'known' }] }, execOf())
    assert.ok(result.ok)
  }

  /**
   * 删除私有暂存目录。
   * @returns 清理完成的 Promise。
   */
  async dispose(): Promise<void> {
    await rm(this.root, { recursive: true, force: true })
  }
}

/**
 * 创建工具执行上下文。
 * @param withAgent - 是否携带托管 Agent。
 * @returns 只包含批量工具读取字段的最小上下文。
 */
function execOf(withAgent = true, sessionId = SESSION): { agent?: { session: { id: string } }; signal: AbortSignal } {
  return {
    ...(withAgent ? { agent: { session: { id: sessionId } } } : {}),
    signal: new AbortController().signal,
  }
}

/**
 * 创建测试会话的 IM 宿主记录。
 * @returns 主绑定指向测试聊天的记录。
 */
function sessionRecord(sessionId = SESSION): ImSessionRecord {
  return {
    sessionId,
    key: 'conversation:weixin:bot|media-chat',
    owner: 'test',
    composition: { agentPreset: 'yootun-weixin-video', cwd: '/workspace', provider: 'test', model: 'test' },
    bindings: [{ chat: CHAT, writable: true, home: true }],
    generation: 1,
    createdAt: 1,
    lastActiveAt: 1,
  }
}

/**
 * 创建一条可被账本解析的图片消息。
 * @param seq - 会话内消息序号，同时决定媒体 id。
 * @returns 最小 IM 图片消息。
 */
function imageMessage(seq: number): ImMessage {
  const chat: ImChat = {
    key: CHAT,
    bot: 'bot',
    ref: { id: 'media-chat', type: 'direct' },
    source: brandString<ImSourceId>('weixin'),
  }
  return {
    key: brandString<ImMessageKey>(`bot|media-message-${seq}`),
    seq,
    chat,
    sender: { id: 'user', self: false },
    content: h('message', h('img', { src: `https://media.example.test/${seq}.png` })),
    text: `[图片 #${seq}.1]`,
    mentions: { self: false, all: false, users: [] },
    addressed: true,
    time: seq,
    via: 'platform',
  }
}

/**
 * 创建一次可暂存的 IM media admission。
 * @param id - 图片媒体 id。
 * @param skipped - 可选拒绝原因。
 * @returns 字节随 id 变化的图片项。
 */
function mediaItem(id: string, skipped?: string): ImMediaFileItem {
  const bytes = Uint8Array.from([...id].map(character => character.charCodeAt(0)))
  return {
    ref: {
      message: brandString<Branded<'ImMessageKey'>>(`bot|media-${id}`),
      chat: CHAT,
      seq: Number(id.split('.')[0] ?? 1),
      index: Number(id.split('.')[1] ?? 1),
      kind: 'image',
      src: `https://media.example.test/${id}.png`,
      name: `${id}.png`,
    },
    ...(skipped === undefined ? {} : { skipped }),
    mime: 'image/png',
    bytes: bytes.byteLength,
    data: bytes,
  }
}

/**
 * 断言结果成功并收窄类型。
 * @param result - 批量工具返回值。
 * @returns 成功结果。
 */
function assertBatchSuccess(result: MediaStageBatchSuccess | MediaStageBatchError): MediaStageBatchSuccess {
  assert.ok(result.ok)
  return result
}

/**
 * 断言读暂存失败码为 `staged_not_found`。
 * @param root - 暂存根目录。
 * @param stagedId - 已删除的暂存 id。
 * @returns rejection 结束后的 Promise。
 */
async function assertStagedMissing(root: string, stagedId: string): Promise<void> {
  try {
    await readStaged(root, stagedId, 1_000_000)
    assert.fail('staged files still exist')
  } catch (error: unknown) {
    assert.ok(error instanceof MediaWorkflowError)
    assert.equal(error.code, 'staged_not_found')
  }
}

/**
 * 列出会话暂存目录中的文件名；目录未创建时视为空。
 * @param root - 暂存根目录。
 * @returns 文件名清单。
 */
async function stagedFileNames(root: string, sessionId = SESSION): Promise<string[]> {
  try {
    return await readdir(join(root, sessionDigest(sessionId)))
  } catch {
    return []
  }
}

test('a first full submission stages all five angles and reports no gaps or failures', async () => {
  const harness = await BatchHarness.create()
  try {
    const result = assertBatchSuccess(await runMediaStageBatch(harness.host, validConfig(), {
      items: [
        { id: '1.1', angle: 'scene' },
        { id: '2.1', angle: 'front' },
        { id: '3.1', angle: 'side' },
        { id: '4.1', angle: 'cabin' },
        { id: '5.1', angle: 'rear' },
      ],
    }, execOf()))
    assert.equal(Object.keys(result.staged).length, 5)
    assert.deepEqual(result.missing, [])
    assert.deepEqual(result.unprocessed, [])
    assert.deepEqual(result.failed, [])
    assert.deepEqual(result.conflicts, [])
    assert.deepEqual(Object.keys(result.staged), ['scene', 'front', 'side', 'cabin', 'rear'])
  } finally {
    await harness.dispose()
  }
})

test('repeating one image for the same angle reuses its staged id without adding files', async () => {
  const harness = await BatchHarness.create()
  try {
    const first = assertBatchSuccess(await runMediaStageBatch(harness.host, validConfig(), {
      items: [{ id: '1.1', angle: 'scene' }],
    }, execOf()))
    const fileCount = (await stagedFileNames(harness.root)).length
    const second = assertBatchSuccess(await runMediaStageBatch(harness.host, validConfig(), {
      items: [{ id: '1.1', angle: 'scene' }],
    }, execOf()))
    assert.equal(second.staged.scene, first.staged.scene)
    assert.equal((await stagedFileNames(harness.root)).length, fileCount)
  } finally {
    await harness.dispose()
  }
})

test('two candidates submitted for one angle create a batch conflict and stage neither', async () => {
  const harness = await BatchHarness.create()
  try {
    const result = assertBatchSuccess(await runMediaStageBatch(harness.host, validConfig(), {
      items: [
        { id: '1.1', angle: 'front' },
        { id: '2.1', angle: 'front' },
      ],
    }, execOf()))
    const expected: MediaStageBatchConflict[] = [{ angle: 'front', reason: 'batch', ids: ['1.1', '2.1'] }]
    assert.deepEqual(result.conflicts, expected)
    assert.equal(result.staged.front, undefined)
    assert.deepEqual(result.missing, ['scene', 'front', 'side', 'cabin', 'rear'])
    assert.deepEqual(await stagedFileNames(harness.root), [])
  } finally {
    await harness.dispose()
  }
})

test('a new image submitted to an occupied angle replaces the old staged files', async () => {
  const harness = await BatchHarness.create()
  try {
    const first = assertBatchSuccess(await runMediaStageBatch(harness.host, validConfig(), {
      items: [{ id: '1.1', angle: 'front' }],
    }, execOf()))
    const oldStagedId = first.staged.front
    assert.ok(oldStagedId !== undefined)
    await harness.openRound(['2.1'])
    const second = assertBatchSuccess(await runMediaStageBatch(harness.host, validConfig(), {
      items: [{ id: '2.1', angle: 'front' }],
    }, execOf()))
    assert.notEqual(second.staged.front, oldStagedId)
    await assertStagedMissing(harness.root, oldStagedId)
  } finally {
    await harness.dispose()
  }
})

test('an occupied angle is protected from an old image without an override', async () => {
  const harness = await BatchHarness.create()
  try {
    await runMediaStageBatch(harness.host, validConfig(), { items: [{ id: '1.1', angle: 'scene' }] }, execOf())
    await harness.openRound(['2.1'])
    await harness.consumeRoundAsUnassigned('2.1')
    await harness.openRound(['3.1'])
    await harness.consumeRoundAsUnassigned('3.1')
    const before = assertBatchSuccess(await runMediaStageBatch(harness.host, validConfig(), {}, execOf()))
    const result = assertBatchSuccess(await runMediaStageBatch(harness.host, validConfig(), {
      items: [{ id: '3.1', angle: 'scene' }],
    }, execOf()))
    assert.deepEqual(result.conflicts, [{ angle: 'scene', reason: 'occupied', ids: ['3.1'], current: '1.1' }])
    assert.equal(result.staged.scene, before.staged.scene)
    assert.equal(await harness.ledger.peekRound(SESSION), undefined)
  } finally {
    await harness.dispose()
  }
})

test('an explicit override replaces an occupied angle with an old image', async () => {
  const harness = await BatchHarness.create()
  try {
    const first = assertBatchSuccess(await runMediaStageBatch(harness.host, validConfig(), {
      items: [{ id: '1.1', angle: 'scene' }],
    }, execOf()))
    const oldStagedId = first.staged.scene
    assert.ok(oldStagedId !== undefined)
    await harness.openRound(['2.1'])
    const result = assertBatchSuccess(await runMediaStageBatch(harness.host, validConfig(), {
      items: [{ id: '2.1', angle: 'scene' }],
      override: [{ angle: 'scene', id: '2.1' }],
    }, execOf()))
    assert.deepEqual(result.conflicts, [])
    assert.notEqual(result.staged.scene, oldStagedId)
    await assertStagedMissing(harness.root, oldStagedId)
  } finally {
    await harness.dispose()
  }
})

test('an image already assigned elsewhere stays in its original angle without an override', async () => {
  const harness = await BatchHarness.create()
  try {
    const first = assertBatchSuccess(await runMediaStageBatch(harness.host, validConfig(), {
      items: [{ id: '1.1', angle: 'scene' }],
    }, execOf()))
    const result = assertBatchSuccess(await runMediaStageBatch(harness.host, validConfig(), {
      items: [{ id: '1.1', angle: 'front' }],
    }, execOf()))
    assert.deepEqual(result.conflicts, [{ angle: 'front', reason: 'assigned', ids: ['1.1'] }])
    assert.deepEqual(result.staged, first.staged)
    assert.deepEqual(result.missing, ['front', 'side', 'cabin', 'rear'])
  } finally {
    await harness.dispose()
  }
})

test('an explicit override migrates an assigned image and leaves its old angle empty', async () => {
  const harness = await BatchHarness.create()
  try {
    const first = assertBatchSuccess(await runMediaStageBatch(harness.host, validConfig(), {
      items: [{ id: '1.1', angle: 'scene' }],
    }, execOf()))
    const stagedId = first.staged.scene
    assert.ok(stagedId !== undefined)
    const result = assertBatchSuccess(await runMediaStageBatch(harness.host, validConfig(), {
      items: [{ id: '1.1', angle: 'front' }],
      override: [{ angle: 'front', id: '1.1' }],
    }, execOf()))
    assert.equal(result.staged.front, stagedId)
    assert.equal(result.staged.scene, undefined)
    assert.deepEqual(result.missing, ['scene', 'side', 'cabin', 'rear'])
    await readStaged(harness.root, stagedId, 1_000_000)
  } finally {
    await harness.dispose()
  }
})

test('migration keeps its staged files readable whether replacement runs before or after migration', async () => {
  const submissionOrders = [
    [
      { id: '4.1', angle: 'side' },
      { id: '1.1', angle: 'front' },
    ],
    [
      { id: '1.1', angle: 'front' },
      { id: '4.1', angle: 'side' },
    ],
  ] as const
  for (const items of submissionOrders) {
    const harness = await BatchHarness.create()
    try {
      const initial = assertBatchSuccess(await runMediaStageBatch(harness.host, validConfig(), {
        items: [{ id: '1.1', angle: 'side' }],
      }, execOf()))
      const migratedStagedId = initial.staged.side
      assert.ok(migratedStagedId !== undefined)
      await harness.openRound(['4.1'])
      const result = assertBatchSuccess(await runMediaStageBatch(harness.host, validConfig(), {
        items,
        override: [{ angle: 'front', id: '1.1' }],
      }, execOf()))
      const replacedStagedId = result.staged.side
      assert.ok(replacedStagedId !== undefined && replacedStagedId !== migratedStagedId)
      assert.equal(result.staged.front, migratedStagedId)
      await readStaged(harness.root, migratedStagedId, 1_000_000)
    } finally {
      await harness.dispose()
    }
  }
})

test('deferred removal deletes an old occupant that migration no longer references', async () => {
  const harness = await BatchHarness.create()
  try {
    const initial = assertBatchSuccess(await runMediaStageBatch(harness.host, validConfig(), {
      items: [
        { id: '2.1', angle: 'front' },
        { id: '1.1', angle: 'side' },
      ],
    }, execOf()))
    const migratedStagedId = initial.staged.side
    const replacedStagedId = initial.staged.front
    assert.ok(migratedStagedId !== undefined && replacedStagedId !== undefined)
    await harness.openRound(['1.1'])
    const result = assertBatchSuccess(await runMediaStageBatch(harness.host, validConfig(), {
      items: [{ id: '1.1', angle: 'front' }],
      override: [{ angle: 'front', id: '1.1' }],
    }, execOf()))
    assert.equal(result.staged.front, migratedStagedId)
    assert.equal(result.staged.side, undefined)
    await readStaged(harness.root, migratedStagedId, 1_000_000)
    await assertStagedMissing(harness.root, replacedStagedId)
  } finally {
    await harness.dispose()
  }
})

test('a judge round reports only ids omitted from both items and unassigned', async () => {
  const harness = await BatchHarness.create()
  try {
    await harness.openRound(['1.1', '2.1', '3.1'])
    const result = assertBatchSuccess(await runMediaStageBatch(harness.host, validConfig(), {
      items: [{ id: '1.1', angle: 'scene' }],
      unassigned: [{ id: '2.1', looksLike: 'engine bay' }],
    }, execOf()))
    assert.deepEqual(result.unprocessed, ['3.1'])
    assert.equal(harness.ledger.peekRound(SESSION), undefined)
  } finally {
    await harness.dispose()
  }
})

test('media failures report stable per-item codes while another item still stages', async () => {
  const cases: readonly { name: string; program: MediaProgram; code: MediaStageBatchSuccess['failed'][number]['code'] }[] = [
    { name: 'access miss', program: { error: new ImError('access', 'missing media') }, code: 'media_not_found' },
    { name: 'store failure', program: { error: new Error('media store unavailable') }, code: 'media_expired' },
    { name: 'too large', program: { skipped: 'too-large' }, code: 'media_too_large' },
    { name: 'unsupported', program: { skipped: 'unsupported' }, code: 'media_unsupported' },
    { name: 'persistence', program: { skipped: 'persistence' }, code: 'stage_failed' },
  ]
  for (const failure of cases) {
    const harness = await BatchHarness.create()
    try {
      harness.programMedia('9.9', failure.program)
      const result = assertBatchSuccess(await runMediaStageBatch(harness.host, validConfig(), {
        items: [
          { id: '9.9', angle: 'front' },
          { id: '1.1', angle: 'scene' },
        ],
      }, execOf()))
      assert.deepEqual(result.failed, [{ id: '9.9', angle: 'front', code: failure.code }])
      const stagedId = result.staged.scene
      assert.ok(stagedId !== undefined && stagedId !== '')
    } finally {
      await harness.dispose()
    }
  }
})

test('invalid structure returns one stable error, writes nothing and keeps the round', async () => {
  const harness = await BatchHarness.create()
  try {
    await harness.openRound(['1.1'])
    const before = harness.ledger.peekRound(SESSION)
    const invalid: MediaStageBatchError = {
      ok: false,
      error: { code: 'workflow_invalid', message: 'Workflow configuration is invalid.' },
    }
    const cases = [
      { items: [{ id: '1.1', angle: 'hood' }] },
      { items: [{ id: 'not-an-id', angle: 'scene' }] },
      { items: [{ id: '1.1', angle: 'scene' }, { id: '1.1', angle: 'front' }] },
      { items: [{ id: '1.1', angle: 'scene' }], unassigned: [{ id: '1.1', looksLike: 'duplicate' }] },
      { items: [{ id: '2.1', angle: 'scene' }], override: [{ angle: 'scene', id: '3.1' }] },
    ] as const
    for (const args of cases) {
      assert.deepEqual(await runMediaStageBatch(harness.host, validConfig(), args, execOf()), invalid)
    }
    assert.deepEqual(await stagedFileNames(harness.root), [])
    assert.deepEqual(harness.ledger.peekRound(SESSION), before)
  } finally {
    await harness.dispose()
  }
})

test('an empty submission is a query and neither writes files nor consumes a round', async () => {
  const harness = await BatchHarness.create()
  try {
    await runMediaStageBatch(harness.host, validConfig(), { items: [{ id: '1.1', angle: 'front' }] }, execOf())
    const before = assertBatchSuccess(await runMediaStageBatch(harness.host, validConfig(), {}, execOf()))
    await harness.openRound(['2.1'])
    const fileCount = (await stagedFileNames(harness.root)).length
    const result = assertBatchSuccess(await runMediaStageBatch(harness.host, validConfig(), {}, execOf()))
    assert.deepEqual(result.staged, before.staged)
    assert.deepEqual(result.missing, ['scene', 'side', 'cabin', 'rear'])
    assert.deepEqual(result.conflicts, [])
    assert.deepEqual(result.unprocessed, [])
    assert.equal((await stagedFileNames(harness.root)).length, fileCount)
    assert.ok(harness.ledger.peekRound(SESSION) !== undefined)
  } finally {
    await harness.dispose()
  }
})

test('two sessions sharing one tools host keep angle mappings isolated', async () => {
  const harness = await BatchHarness.create()
  try {
    const first = assertBatchSuccess(await runMediaStageBatch(harness.host, validConfig(), {
      items: [
        { id: '1.1', angle: 'scene' },
        { id: '2.1', angle: 'front' },
        { id: '3.1', angle: 'side' },
        { id: '4.1', angle: 'cabin' },
        { id: '5.1', angle: 'rear' },
      ],
    }, execOf(true, SESSION)))
    const missingAll = ['scene', 'front', 'side', 'cabin', 'rear']
    const initialQuery = assertBatchSuccess(await runMediaStageBatch(harness.host, validConfig(), {}, execOf(true, SESSION_B)))
    assert.deepEqual(initialQuery.staged, {})
    assert.deepEqual(initialQuery.missing, missingAll)

    const second = assertBatchSuccess(await runMediaStageBatch(harness.host, validConfig(), {
      items: [
        { id: '11.1', angle: 'scene' },
        { id: '12.1', angle: 'front' },
        { id: '13.1', angle: 'side' },
      ],
    }, execOf(true, SESSION_B)))
    const secondStagedIds = Object.values(second.staged)
    assert.equal(secondStagedIds.length, 3)
    assert.ok(secondStagedIds.every(id => id.startsWith(sessionDigest(SESSION_B))))
    const firstQuery = assertBatchSuccess(await runMediaStageBatch(harness.host, validConfig(), {}, execOf(true, SESSION)))
    assert.deepEqual(firstQuery.staged, first.staged)
    assert.deepEqual(firstQuery.missing, [])

    const uploadHost: MediaToolHost = { ...harness.host, upload: { fetch: async () => new Response(null, { status: 201 }) } }
    const upload = await runMediaUpload(uploadHost, { stagedIds: secondStagedIds }, execOf(true, SESSION_B))
    assert.ok(upload.ok)
    assert.deepEqual(upload.items.map(item => item.stagedId), secondStagedIds)
    assert.deepEqual(harness.authorizeArgs.map(args => {
      assert.ok(typeof args === 'object' && args !== null && 'filename' in args && typeof args.filename === 'string')
      return args.filename.replace(/^image-/, '').replace(/\.[a-z]+$/u, '')
    }), secondStagedIds)

    assert.deepEqual(await runMediaReset(harness.host, {}, execOf(true, SESSION_B)), { ok: true, cleared: 3 })
    const afterReset = assertBatchSuccess(await runMediaStageBatch(harness.host, validConfig(), {}, execOf(true, SESSION)))
    assert.deepEqual(afterReset.staged, first.staged)
    assert.deepEqual(afterReset.missing, [])
    assert.equal((await stagedFileNames(harness.root, SESSION)).length, 10)
    assert.equal((await stagedFileNames(harness.root, SESSION_B)).length, 0)

  } finally {
    await harness.dispose()
  }
})

test('a vanished IM session record has its angle mapping recycled by the next tool call', async () => {
  const harness = await BatchHarness.create()
  try {
    const first = assertBatchSuccess(await runMediaStageBatch(harness.host, validConfig(), {
      items: [{ id: '1.1', angle: 'front' }],
    }, execOf(true, SESSION)))
    await runMediaStageBatch(harness.host, validConfig(), {
      items: [{ id: '11.1', angle: 'front' }],
    }, execOf(true, SESSION_B))
    harness.sessionRecords.delete(SESSION_B)
    const duringRemoval = assertBatchSuccess(await runMediaStageBatch(harness.host, validConfig(), {}, execOf(true, SESSION)))
    assert.deepEqual(duringRemoval.staged, first.staged)
    harness.sessionRecords.set(SESSION_B, sessionRecord(SESSION_B))
    const restoredQuery = assertBatchSuccess(await runMediaStageBatch(harness.host, validConfig(), {}, execOf(true, SESSION_B)))
    assert.deepEqual(restoredQuery.staged, {})
    assert.deepEqual(restoredQuery.missing, ['scene', 'front', 'side', 'cabin', 'rear'])
    const remainingMetadata = (await stagedFileNames(harness.root, SESSION_B)).filter(name => name.endsWith('.json'))
    assert.equal(remainingMetadata.length, 1)
  } finally {
    await harness.dispose()
  }
})

test('a successful non-empty submission consumes its round and later calls see no backlog', async () => {
  const harness = await BatchHarness.create()
  try {
    await harness.openRound(['1.1'])
    await harness.openRound(['2.1'])
    const first = assertBatchSuccess(await runMediaStageBatch(harness.host, validConfig(), {
      items: [{ id: '1.1', angle: 'scene' }],
    }, execOf()))
    assert.deepEqual(first.unprocessed, [])
    assert.equal(harness.ledger.peekRound(SESSION)?.roundId !== undefined, true)
    const second = assertBatchSuccess(await runMediaStageBatch(harness.host, validConfig(), {
      items: [{ id: '2.1', angle: 'front' }],
    }, execOf()))
    assert.deepEqual(second.unprocessed, [])
    assert.equal(harness.ledger.peekRound(SESSION), undefined)
  } finally {
    await harness.dispose()
  }
})

test('a missing agent or home binding returns the stable invalid-session error', async () => {
  const harness = await BatchHarness.create()
  try {
    const expected: MediaStageBatchError = {
      ok: false,
      error: { code: 'workflow_invalid', message: 'Workflow configuration is invalid.' },
    }
    assert.deepEqual(await runMediaStageBatch(harness.host, validConfig(), {}, execOf(false)), expected)
    const noHome: MediaToolHost = {
      ...harness.host,
      im: { ...harness.host.im, sessions: { of: () => undefined } },
    }
    assert.deepEqual(await runMediaStageBatch(noHome, validConfig(), {}, execOf()), expected)
  } finally {
    await harness.dispose()
  }
})

test('the batch tool registry rejects malformed arguments and its schema rejects invalid output', async () => {
  const harness = await BatchHarness.create()
  try {
    const tool = workflowTools(validConfig(), harness.host).find(candidate => candidate.name === 'im_media_stage_batch')
    assert.ok(tool !== undefined)
    assert.deepEqual(validateJsonSchemaValue(tool.parameters, {}), [])
    assert.equal(validateJsonSchemaValue(tool.parameters, { items: [{ id: '1.1' }] }).length > 0, true)
    assert.equal(validateJsonSchemaValue(tool.parameters, { items: [{ id: 1, angle: 'scene' }] }).length > 0, true)
    assert.equal(validateJsonSchemaValue(tool.parameters, { items: 'nope' }).length > 0, true)
    const extraArgs: Record<string, unknown> = { extra: true }
    const invalid = await runMediaStageBatch(harness.host, validConfig(), extraArgs, execOf())
    assert.deepEqual(invalid, { ok: false, error: { code: 'workflow_invalid', message: 'Workflow configuration is invalid.' } })
    const value = assertBatchSuccess(await runMediaStageBatch(harness.host, validConfig(), {}, execOf()))
    assert.deepEqual(validateJsonSchemaValue(tool.output.schema, value), [])
    assert.equal(validateJsonSchemaValue(tool.output.schema, { ...value, ok: 'yes' }).length > 0, true)
  } finally {
    await harness.dispose()
  }
})

test('batch staging and reset declare non-concurrent execution', async () => {
  const harness = await BatchHarness.create()
  try {
    const tools = workflowTools(validConfig(), harness.host)
    assert.equal(tools.find(tool => tool.name === 'im_media_stage_batch')?.isConcurrencySafe?.({}), false)
    assert.equal(tools.find(tool => tool.name === 'im_media_reset')?.isConcurrencySafe?.({}), false)
  } finally {
    await harness.dispose()
  }
})

test('reset removes mapped files, clears the map and collect state, and is repeatable', async () => {
  const harness = await BatchHarness.create()
  try {
    const first = assertBatchSuccess(await runMediaStageBatch(harness.host, validConfig(), {
      items: [
        { id: '1.1', angle: 'scene' },
        { id: '2.1', angle: 'front' },
      ],
    }, execOf()))
    const sceneId = first.staged.scene
    const frontId = first.staged.front
    assert.ok(sceneId !== undefined && frontId !== undefined)
    await harness.openRound(['3.1'])
    const base = harness.host.collect
    assert.ok(base !== undefined)
    const clearedSessions: string[] = []
    const host: MediaToolHost = {
      ...harness.host,
      collect: {
        ...base,
        clearCollect: sessionId => {
          clearedSessions.push(sessionId)
          base.clearCollect?.(sessionId)
        },
      },
    }
    assert.deepEqual(await runMediaReset(host, {}, execOf()), { ok: true, cleared: 2 })
    assert.equal(host.angles.of(SESSION).size, 0)
    assert.deepEqual(clearedSessions, [SESSION])
    assert.equal(harness.ledger.peekRound(SESSION), undefined)
    assert.equal(harness.ledger.isRecent(SESSION, '3.1'), false)
    await assertStagedMissing(harness.root, sceneId)
    await assertStagedMissing(harness.root, frontId)
    assert.deepEqual(await runMediaReset(host, {}, execOf()), { ok: true, cleared: 0 })
  } finally {
    await harness.dispose()
  }
})

test('workflow select clears mapped files, the map and collect state, then switches the session version', async () => {
  const harness = await BatchHarness.create()
  try {
    const first = assertBatchSuccess(await runMediaStageBatch(harness.host, validMultiVersionConfig(), {
      items: [
        { id: '1.1', angle: 'scene' },
        { id: '2.1', angle: 'front' },
      ],
    }, execOf()))
    const sceneId = first.staged.scene
    const frontId = first.staged.front
    assert.ok(sceneId !== undefined && frontId !== undefined)
    await harness.openRound(['3.1'])
    const base = harness.host.collect
    assert.ok(base !== undefined)
    const clearedSessions: string[] = []
    const host: MediaToolHost = {
      ...harness.host,
      collect: {
        ...base,
        clearCollect: sessionId => {
          clearedSessions.push(sessionId)
          base.clearCollect?.(sessionId)
        },
      },
    }
    const selected = await runWorkflowSelect(host, validMultiVersionConfig(), { version: 'car-ad-10s' }, execOf())
    assert.ok(selected.ok)
    assert.equal(selected.version.id, 'car-ad-10s')
    assert.equal(host.angles.of(SESSION).size, 0)
    assert.deepEqual(clearedSessions, [SESSION])
    assert.equal(harness.ledger.peekRound(SESSION), undefined)
    assert.equal(harness.ledger.isRecent(SESSION, '3.1'), false)
    await assertStagedMissing(harness.root, sceneId)
    await assertStagedMissing(harness.root, frontId)
    const query = assertBatchSuccess(await runMediaStageBatch(host, validMultiVersionConfig(), { items: [], unassigned: [] }, execOf()))
    assert.deepEqual(query.missing, ['front', 'side', 'rear', 'cabin', 'scene'])
  } finally {
    await harness.dispose()
  }
})

test('re-staging the same media after switching versions stages fresh files that upload', async () => {
  const harness = await BatchHarness.create()
  try {
    const first = assertBatchSuccess(await runMediaStageBatch(harness.host, validMultiVersionConfig(), {
      items: [{ id: '1.1', angle: 'scene' }],
    }, execOf()))
    const firstId = first.staged.scene
    assert.ok(firstId !== undefined)
    const selected = await runWorkflowSelect(harness.host, validMultiVersionConfig(), { version: 'car-ad-10s' }, execOf())
    assert.ok(selected.ok)
    await assertStagedMissing(harness.root, firstId)
    const second = assertBatchSuccess(await runMediaStageBatch(harness.host, validMultiVersionConfig(), {
      items: [{ id: '1.1', angle: 'front' }],
    }, execOf()))
    const secondId = second.staged.front
    assert.ok(secondId !== undefined)
    assert.notEqual(secondId, firstId)
    assert.deepEqual(second.missing, ['side', 'rear', 'cabin', 'scene'])
    const uploadHost: MediaToolHost = { ...harness.host, upload: { fetch: async () => new Response(null, { status: 201 }) } }
    const upload = await runMediaUpload(uploadHost, { stagedIds: [secondId] }, execOf())
    assert.ok(upload.ok)
  } finally {
    await harness.dispose()
  }
})

test('selecting the current version keeps staged images and pending rounds', async () => {
  const harness = await BatchHarness.create()
  try {
    const first = assertBatchSuccess(await runMediaStageBatch(harness.host, validMultiVersionConfig(), {
      items: [{ id: '1.1', angle: 'scene' }],
    }, execOf()))
    const stagedId = first.staged.scene
    assert.ok(stagedId !== undefined)
    await harness.openRound(['2.1'])
    const keepDefault = await runWorkflowSelect(harness.host, validMultiVersionConfig(), { version: 'car-ad' }, execOf())
    assert.ok(keepDefault.ok)
    assert.equal(harness.host.angles.of(SESSION).size, 1)
    assert.equal(harness.ledger.peekRound(SESSION)?.roundId !== undefined, true)
    const afterDefault = assertBatchSuccess(await runMediaStageBatch(harness.host, validMultiVersionConfig(), {}, execOf()))
    assert.deepEqual(afterDefault.staged, first.staged)
    const switched = await runWorkflowSelect(harness.host, validMultiVersionConfig(), { version: 'car-ad-10s' }, execOf())
    assert.ok(switched.ok)
    const second = assertBatchSuccess(await runMediaStageBatch(harness.host, validMultiVersionConfig(), {
      items: [{ id: '3.1', angle: 'front' }],
    }, execOf()))
    const secondId = second.staged.front
    assert.ok(secondId !== undefined)
    const keepSame = await runWorkflowSelect(harness.host, validMultiVersionConfig(), { version: 'car-ad-10s' }, execOf())
    assert.ok(keepSame.ok)
    const afterSame = assertBatchSuccess(await runMediaStageBatch(harness.host, validMultiVersionConfig(), {}, execOf()))
    assert.deepEqual(afterSame.staged, second.staged)
  } finally {
    await harness.dispose()
  }
})

test('two sessions sharing one tools host keep workflow selections isolated', async () => {
  const harness = await BatchHarness.create()
  try {
    const selected = await runWorkflowSelect(harness.host, validMultiVersionConfig(), { version: 'car-ad-10s' }, execOf(true, SESSION))
    assert.ok(selected.ok)
    const defaultQuery = assertBatchSuccess(await runMediaStageBatch(harness.host, validMultiVersionConfig(), {}, execOf(true, SESSION_B)))
    assert.deepEqual(defaultQuery.missing, ['scene', 'front', 'side', 'cabin', 'rear'])
    const selectedQuery = assertBatchSuccess(await runMediaStageBatch(harness.host, validMultiVersionConfig(), {}, execOf(true, SESSION)))
    assert.deepEqual(selectedQuery.missing, ['front', 'side', 'rear', 'cabin', 'scene'])
  } finally {
    await harness.dispose()
  }
})

test('a vanished IM session record has its workflow selection recycled by the next tool call', async () => {
  const harness = await BatchHarness.create()
  try {
    const selected = await runWorkflowSelect(harness.host, validMultiVersionConfig(), { version: 'car-ad-10s' }, execOf(true, SESSION_B))
    assert.ok(selected.ok)
    harness.sessionRecords.delete(SESSION_B)
    await runMediaStageBatch(harness.host, validMultiVersionConfig(), {}, execOf(true, SESSION))
    harness.sessionRecords.set(SESSION_B, sessionRecord(SESSION_B))
    const query = assertBatchSuccess(await runMediaStageBatch(harness.host, validMultiVersionConfig(), {}, execOf(true, SESSION_B)))
    assert.deepEqual(query.missing, ['scene', 'front', 'side', 'cabin', 'rear'])
  } finally {
    await harness.dispose()
  }
})

test('batch validates angles against the session-selected version', async () => {
  const harness = await BatchHarness.create()
  try {
    const alt = {
      ...carAdVersion(),
      id: 'car-ad-alt',
      name: '双门版',
      steps: [
        { key: 'hood', label: '图1', hint: '发动机盖' },
        { key: 'trunk', label: '图2', hint: '后备箱' },
      ],
      promptTemplate: 'ALT\n保持原文\n',
    }
    const config = { ...validConfig(), versions: [carAdVersion(), alt] }
    const selected = await runWorkflowSelect(harness.host, config, { version: 'car-ad-alt' }, execOf())
    assert.ok(selected.ok)
    const rejected = await runMediaStageBatch(harness.host, config, { items: [{ id: '1.1', angle: 'scene' }] }, execOf())
    assert.deepEqual(rejected, { ok: false, error: { code: 'workflow_invalid', message: 'Workflow configuration is invalid.' } })
    const accepted = assertBatchSuccess(await runMediaStageBatch(harness.host, config, { items: [{ id: '1.1', angle: 'hood' }] }, execOf()))
    assert.deepEqual(accepted.missing, ['trunk'])
  } finally {
    await harness.dispose()
  }
})

test('reset logs one removal failure and still clears the remaining slot and map', async () => {
  const harness = await BatchHarness.create()
  try {
    const first = assertBatchSuccess(await runMediaStageBatch(harness.host, validConfig(), {
      items: [{ id: '1.1', angle: 'scene' }],
    }, execOf()))
    const second = assertBatchSuccess(await runMediaStageBatch(harness.host, validConfig(), {
      items: [{ id: '2.1', angle: 'front' }],
    }, execOf()))
    const blockedId = first.staged.scene
    const removedId = second.staged.front
    assert.ok(blockedId !== undefined && removedId !== undefined)
    const sessionDir = join(harness.root, sessionDigest(SESSION))
    await rm(join(sessionDir, `${blockedId}.bin`), { force: true })
    await mkdir(join(sessionDir, `${blockedId}.bin`))
    assert.deepEqual(await runMediaReset(harness.host, {}, execOf()), { ok: true, cleared: 2 })
    assert.equal(harness.host.angles.of(SESSION).size, 0)
    assert.equal(harness.warnings.length, 1)
    assert.match(harness.warnings[0] ?? '', /staged removal failed/u)
    await assertStagedMissing(harness.root, removedId)
    assert.ok(await readdir(join(sessionDir, `${blockedId}.bin`)) !== undefined)
  } finally {
    await harness.dispose()
  }
})

test('removeStaged deletes both the binary and metadata files', async () => {
  const harness = await BatchHarness.create()
  try {
    const staged = assertBatchSuccess(await runMediaStageBatch(harness.host, validConfig(), {
      items: [{ id: '1.1', angle: 'scene' }],
    }, execOf()))
    const stagedId = staged.staged.scene
    assert.ok(stagedId !== undefined)
    await removeStaged(harness.root, stagedId)
    await assertStagedMissing(harness.root, stagedId)
    assert.deepEqual(await stagedFileNames(harness.root), [])
  } finally {
    await harness.dispose()
  }
})

test('removeStaged treats missing files as already deleted', async () => {
  const harness = await BatchHarness.create()
  try {
    const staged = assertBatchSuccess(await runMediaStageBatch(harness.host, validConfig(), {
      items: [{ id: '1.1', angle: 'scene' }],
    }, execOf()))
    const stagedId = staged.staged.scene
    assert.ok(stagedId !== undefined)
    const sessionDir = join(harness.root, sessionDigest(SESSION))
    await rm(join(sessionDir, `${stagedId}.bin`), { force: true })
    await rm(join(sessionDir, `${stagedId}.json`), { force: true })
    await assert.doesNotReject(removeStaged(harness.root, stagedId))
  } finally {
    await harness.dispose()
  }
})

test('removeStaged rejects a caller-provided id that is not a server staged id', async () => {
  const harness = await BatchHarness.create()
  try {
    await assert.rejects(removeStaged(harness.root, '../other/uuid'), (error: unknown) => {
      assert.ok(error instanceof MediaWorkflowError)
      assert.equal(error.code, 'stage_failed')
      assert.equal(error.message, 'remove staged received an invalid staged id')
      return true
    })
    assert.deepEqual(await stagedFileNames(harness.root), [])
  } finally {
    await harness.dispose()
  }
})

test('removeStaged leaves files for another staged id untouched', async () => {
  const harness = await BatchHarness.create()
  try {
    const staged = assertBatchSuccess(await runMediaStageBatch(harness.host, validConfig(), {
      items: [
        { id: '1.1', angle: 'scene' },
        { id: '2.1', angle: 'front' },
      ],
    }, execOf()))
    const removedId = staged.staged.scene
    const keptId = staged.staged.front
    assert.ok(removedId !== undefined && keptId !== undefined)
    await removeStaged(harness.root, removedId)
    await readStaged(harness.root, keptId, 1_000_000)
    await assertStagedMissing(harness.root, removedId)
  } finally {
    await harness.dispose()
  }
})

test('removeStaged retries a busy delete after the injected delay and succeeds', async () => {
  const harness = await BatchHarness.create()
  try {
    const staged = assertBatchSuccess(await runMediaStageBatch(harness.host, validConfig(), {
      items: [{ id: '1.1', angle: 'scene' }],
    }, execOf()))
    const stagedId = staged.staged.scene
    assert.ok(stagedId !== undefined)
    const sessionDir = join(harness.root, sessionDigest(SESSION))
    await chmod(sessionDir, 0o500)
    const delays: number[] = []
    await assert.doesNotReject(removeStaged(harness.root, stagedId, {
      attempts: 2,
      delay: async ms => {
        delays.push(ms)
        await chmod(sessionDir, 0o700)
      },
    }))
    assert.deepEqual(delays, [10])
    await assertStagedMissing(harness.root, stagedId)
  } finally {
    await chmod(join(harness.root, sessionDigest(SESSION)), 0o700).catch(() => undefined)
    await harness.dispose()
  }
})

test('removeStaged rejects a non-positive attempt count as a programming error', async () => {
  const stagedId = '0123456789abcdef-01234567-89ab-cdef-0123-456789abcdef'
  for (const attempts of [0, -1, 1.5, Number.NaN]) {
    await assert.rejects(removeStaged('/unused', stagedId, { attempts }), (error: unknown) => {
      assert.ok(error instanceof TypeError)
      assert.equal(error.message, 'remove staged attempts must be a positive integer')
      return true
    })
  }
})

test('removeStaged uses the 10, 20 and 40 millisecond retry schedule before failing', async () => {
  const harness = await BatchHarness.create()
  try {
    const staged = assertBatchSuccess(await runMediaStageBatch(harness.host, validConfig(), {
      items: [{ id: '1.1', angle: 'scene' }],
    }, execOf()))
    const stagedId = staged.staged.scene
    assert.ok(stagedId !== undefined)
    const sessionDir = join(harness.root, sessionDigest(SESSION))
    await chmod(sessionDir, 0o500)
    const delays: number[] = []
    await assert.rejects(removeStaged(harness.root, stagedId, { delay: async ms => { delays.push(ms) } }))
    assert.deepEqual(delays, [10, 20, 40])
  } finally {
    await chmod(join(harness.root, sessionDigest(SESSION)), 0o700).catch(() => undefined)
    await harness.dispose()
  }
})
