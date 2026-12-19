/**
 * 批量暂存与重置测试：角度映射、冲突保护、逐项失败、轮次消费、
 * 暂存删除与有界重试都用可编程替身和注入时钟验证。
 * 运行：`pnpm --filter @yootun/dsh-im-weixin-video test`。
 * @module
 */
import { SAMPLE_IMAGE } from './support/reference-image.ts'
import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { brandString, type Branded } from '@deepseek-ai/dsh-brand'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import { h } from '@deepseek-ai/cordis-plugin-im-core'
import { ImError } from '@deepseek-ai/dsh-im'
import type { ImChat, ImChatKey, ImMediaFileItem, ImMessage, ImMessageKey, ImSessionRecord, ImSourceId } from '@deepseek-ai/dsh-im'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { FsTargetKey, FsVersion } from '@deepseek-ai/dsh-fs'
import { CollectLedger, type CollectClock, type TimerHandle } from '../src/collect.ts'
import { MediaWorkflowError } from '../src/errors.ts'
import { payloadDigestOf } from '../src/operation-store.ts'
import { readStaged, removeStaged, sessionDigest, StagingIndex } from '../src/stage.ts'
// 编排夹具别名：与本文件被验收脚本拼接时的尾部 import（原名）互不冲突。
import { WeixinVideoOps as OrchestrationOps } from '../src/generation.ts'
import { resolveWorkflow as resolveWorkflowOf } from '../src/workflow.ts'
import { frozenSpecOf as frozenSpecAlias } from '../src/draft.ts'
import { relayUserMessageIdOf } from '../src/intake.ts'
import type { CollectWindowFacts, ImPresetPolicy } from '../src/policy.ts'
import { yootunImPresetPolicy } from '../src/policy.ts'
import {
  runMediaReset,
  runMediaUpload,
  runMediaStageBatch,
  runVideoReply as runReplyTool,
  runWorkflowSelect,
  runWorkflowSpec as runSpecTool,
  SessionAngleMaps,
  SessionWorkflowSelections,
  workflowTools,
  type MediaStageBatchConflict,
  type MediaStageBatchError,
  type MediaStageBatchSuccess,
  type MediaToolHost,
} from '../src/tools.ts'
import { carAd10sVersion, carAdVersion, validConfig, validMultiVersionConfig, validPolicyConfig } from './support/config.ts'

const SESSION = brandString<SessionId>('media-batch-session')
const SESSION_B = brandString<SessionId>('media-batch-session-b')
const CHAT = brandString<ImChatKey>('weixin:bot|media-chat')

/** 编排夹具的安静窗口事实：无在途、无待判、无未结轮次，核对不因窗口阻断。 */
const QUIET_COLLECT_WINDOW: CollectWindowFacts = {
  inFlightIds: [],
  pendingCount: 0,
  pendingIds: [],
  roundOpen: false,
  quiet: true,
}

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

/** 编排夹具：真实草稿账本与可编程 IM 回执挂在 BatchHarness 上。 */
interface OrchestrationFixture {
  /** 宿主编排根服务。 */
  readonly ops: OrchestrationOps
  /** 带编排根服务与可编程发送面的工具宿主；批量与只读工具都用它执行。 */
  readonly host: MediaToolHost
  /** 每次 IM 发送的完整载荷序列化。 */
  readonly sends: string[]
  /** `concludeTurn` 的调用记录。 */
  readonly concludes: string[]
  /** 覆盖下一次 IM 发送的平台回执。 */
  setReceipt(status: 'confirmed' | 'failed' | 'uncertain'): void
  /** 覆盖每次发送回执前执行的钩子；用于在发送途中推进草稿版本。 */
  setSendHook(hook: (() => Promise<void>) | undefined): void
  /** 覆盖收图窗口事实；undefined 时窗口面缺席，核对跳过窗口检查。 */
  setCollectWindow(facts: CollectWindowFacts | undefined): void
}

/**
 * 给 BatchHarness 挂上宿主编排根服务与可编程发送面。
 * @param harness - 批量工具测试宿主。
 * @param config - 工作流配置；模板解析面使用它。
 * @returns 编排夹具。
 */
async function orchestrate(harness: BatchHarness, config: Parameters<typeof resolveWorkflowOf>[0] = validConfig()): Promise<OrchestrationFixture> {
  const sends: string[] = []
  let receipt: { status: 'confirmed' | 'failed' | 'uncertain' } = { status: 'confirmed' }
  let hook: (() => Promise<void>) | undefined
  let collectWindow: CollectWindowFacts | undefined
  const im = {
    ...harness.host.im,
    send: async (_chat: unknown, content: unknown) => {
      sends.push(JSON.stringify(content))
      await hook?.()
      return receipt
    },
  }
  const ops = new OrchestrationOps({ im }, { recordTtlMs: 60_000, maxRecordsPerSession: 16, agentPreset: 'yootun-weixin-video' })
  await ops.load()
  ops.provideFaces({
    sessionRecordOf: id => harness.sessionRecords.get(id),
    workflowOf: versionId => resolveWorkflowOf(config, versionId),
  })
  const baseCollect = harness.host.collect
  const host: MediaToolHost = {
    ...harness.host,
    im,
    ops,
    collect: {
      ...baseCollect,
      // 账本窗口面缺席时按安静事实兜底：收图面声明要求返回事实本体，不返回 undefined。
      collectWindowOf: sessionId => collectWindow ?? baseCollect?.collectWindowOf?.(sessionId) ?? QUIET_COLLECT_WINDOW,
    },
  }
  return {
    ops,
    host,
    sends,
    concludes: [],
    setReceipt: status => { receipt = { status } },
    setSendHook: value => { hook = value },
    setCollectWindow: facts => { collectWindow = facts },
  }
}

/**
 * 编排批量调用的独占执行上下文：本轮边界、唯一声明与已消费 relay 消息。
 * @param concludes - `concludeTurn` 的调用记录。
 * @param sessionId - 托管会话 id。
 * @returns 带真实事件窗口的执行上下文。
 */
function orchestratedExecOf(concludes: string[], sessionId = SESSION): {
  agent: { session: { id: string; seq: number; readEvents: () => Promise<readonly unknown[]> } }
  signal: AbortSignal
  callId: ToolCallId
  concludeTurn: () => void
} {
  const callId = brandString<ToolCallId>('orchestrated-call')
  const block = { type: 'tool-call', name: 'im_media_stage_batch', id: callId, arguments: '{}' }
  const events = [
    { type: 'turn/start', data: { turn: 1 }, seq: 1, surfaceOp: 'append' },
    { type: 'step/start', data: { turn: 1, step: 1 }, seq: 2, surfaceOp: 'append' },
    { type: 'user/message', data: { role: 'user', id: 'probe', source: { kind: 'im', form: 'relay' }, content: [{ type: 'text', text: '合成归类' }] }, seq: 3, surfaceOp: 'append' },
    { type: 'assistant/message', data: { turn: 1, step: 1, stream: [], message: { role: 'assistant', content: [block] } }, seq: 4, surfaceOp: 'append' },
    { type: 'tool/call', data: { turn: 1, step: 1, callId, name: 'im_media_stage_batch', arguments: '{}' }, seq: 5, surfaceOp: 'append' },
  ]
  return {
    agent: { session: { id: sessionId, seq: events.length, readEvents: async () => events } },
    signal: new AbortController().signal,
    callId,
    concludeTurn: () => { concludes.push('end') },
  }
}

/**
 * 与 {@link orchestratedExecOf} 同形但批次形状可编程的执行上下文。
 * @param concludes - `concludeTurn` 的调用记录。
 * @param calls - 本批次声明的工具调用 id；第一个是本次执行的调用。
 * @param options - `text` 注入整轮正文；`bounded` 为 false 时事件窗口没有本轮边界。
 * @returns 可编程形状的执行上下文。
 */
function shapedExecOf(
  concludes: string[],
  calls: readonly string[],
  options: { readonly text?: string; readonly bounded?: boolean } = {},
): {
  agent: { session: { id: string; seq: number; readEvents: () => Promise<readonly unknown[]> } }
  signal: AbortSignal
  callId: ToolCallId
  concludeTurn: () => void
} {
  const callId = brandString<ToolCallId>(calls[0] ?? 'shaped-call')
  const blocks: Record<string, unknown>[] = calls.map(id => ({ type: 'tool-call', id, name: 'im_media_stage_batch', arguments: '{}' }))
  if (options.text !== undefined) blocks.unshift({ type: 'text', text: options.text })
  const events: unknown[] = options.bounded === false
    ? [
        { type: 'step/start', data: { turn: 1, step: 1 }, seq: 1, surfaceOp: 'append' },
        { type: 'assistant/message', data: { turn: 1, step: 1, stream: [], message: { role: 'assistant', content: blocks } }, seq: 2, surfaceOp: 'append' },
      ]
    : [
        { type: 'turn/start', data: { turn: 1 }, seq: 1, surfaceOp: 'append' },
        { type: 'step/start', data: { turn: 1, step: 1 }, seq: 2, surfaceOp: 'append' },
        { type: 'assistant/message', data: { turn: 1, step: 1, stream: [], message: { role: 'assistant', content: blocks } }, seq: 3, surfaceOp: 'append' },
      ]
  return {
    agent: { session: { id: SESSION, seq: events.length, readEvents: async () => events } },
    signal: new AbortController().signal,
    callId,
    concludeTurn: () => { concludes.push('end') },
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
    chat: CHAT,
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
 * @returns 带真实 PNG 数据的图片项。
 */
function mediaItem(id: string, skipped?: string): ImMediaFileItem {
  const bytes = SAMPLE_IMAGE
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

test('a partially judged round stays open until the omitted ids are processed', async () => {
  const harness = await BatchHarness.create()
  const fixture = await orchestrate(harness)
  try {
    await harness.openRound(['1.1', '2.1', '3.1'])
    const result = assertBatchSuccess(await runMediaStageBatch(fixture.host, validConfig(), {
      items: [{ id: '1.1', angle: 'scene' }],
      unassigned: [{ id: '2.1', looksLike: 'engine bay' }],
      reply: 'continue',
    }, orchestratedExecOf(fixture.concludes)))
    assert.deepEqual(result.unprocessed, ['3.1'])
    assert.equal(harness.ledger.peekRound(SESSION)?.roundId !== undefined, true, 'unprocessed 非空时轮次保留，不能提前结轮')
    const rest = assertBatchSuccess(await runMediaStageBatch(fixture.host, validConfig(), {
      items: [{ id: '3.1', angle: 'front' }],
      reply: 'continue',
    }, orchestratedExecOf(fixture.concludes)))
    assert.deepEqual(rest.unprocessed, [], '已提交过的 id 不再计入遗漏')
    assert.equal(harness.ledger.peekRound(SESSION), undefined, '本轮全部结算后仅消费一次')
  } finally {
    await fixture.ops.dispose()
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

    assert.deepEqual(await runMediaReset(harness.host, validConfig(), {}, execOf(true, SESSION_B)), { ok: true, cleared: 3 })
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
    assert.deepEqual(await runMediaReset(host, validConfig(), {}, execOf()), { ok: true, cleared: 2 })
    assert.equal(host.angles.of(SESSION).size, 0)
    assert.deepEqual(clearedSessions, [SESSION])
    assert.equal(harness.ledger.peekRound(SESSION), undefined)
    assert.equal(harness.ledger.isRecent(SESSION, '3.1'), false)
    await assertStagedMissing(harness.root, sceneId)
    await assertStagedMissing(harness.root, frontId)
    assert.deepEqual(await runMediaReset(host, validConfig(), {}, execOf()), { ok: true, cleared: 0 })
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
    assert.deepEqual(await runMediaReset(harness.host, validConfig(), {}, execOf()), { ok: true, cleared: 2 })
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

/** 编排路径共用的五角度清单（展示号 1–5）。 */
const ORCHESTRATED_ITEMS = [
  { id: '1.1', angle: 'cabin' },
  { id: '2.1', angle: 'side' },
  { id: '3.1', angle: 'front' },
  { id: '4.1', angle: 'rear' },
  { id: '5.1', angle: 'scene' },
] as const

test('an id outside the judged round rejects the whole batch without writes', async () => {
  for (const orchestrated of [false, true] as const) {
    const harness = await BatchHarness.create()
    const fixture = orchestrated ? await orchestrate(harness) : undefined
    try {
      await harness.openRound(['1.1', '2.1'])
      const before = harness.ledger.peekRound(SESSION)
      const host = fixture?.host ?? harness.host
      const result = await runMediaStageBatch(host, validConfig(), {
        items: [{ id: '93.1', angle: 'front' }],
      }, orchestrated ? orchestratedExecOf([]) : execOf())
      assert.equal(result.ok, false, '判图轮次中的未登记 id 不能当有来源媒体写入')
      if (!result.ok) assert.equal(result.error.code, 'workflow_invalid')
      assert.equal(host.angles.of(SESSION).size, 0, '整批零写入')
      assert.deepEqual(await stagedFileNames(harness.root), [], '不产生暂存文件')
      assert.deepEqual(harness.ledger.peekRound(SESSION), before, '轮次保留，等待重新归类')
      assert.equal(harness.ledger.isRecent(SESSION, '93.1'), false)
    } finally {
      await fixture?.ops.dispose()
      await harness.dispose()
    }
  }
})

test('registered round ids and recently seen images stay writable in later corrections', async () => {
  const harness = await BatchHarness.create()
  const fixture = await orchestrate(harness)
  try {
    await harness.openRound(['1.1', '2.1'])
    const first = assertBatchSuccess(await runMediaStageBatch(fixture.host, validConfig(), {
      items: [
        { id: '1.1', angle: 'front' },
        { id: '2.1', angle: 'side' },
      ],
      reply: 'continue',
    }, orchestratedExecOf(fixture.concludes)))
    assert.ok(first.ok)
    // 本轮已结算后，最近周期内的图仍可作为纠正来源。
    const correction = assertBatchSuccess(await runMediaStageBatch(fixture.host, validConfig(), {
      items: [{ id: '1.1', angle: 'scene' }],
      override: [{ angle: 'scene', id: '1.1' }],
    }, orchestratedExecOf(fixture.concludes)))
    assert.ok(correction.ok)
    assert.equal(correction.staged.scene !== undefined, true)
  } finally {
    await fixture.ops.dispose()
    await harness.dispose()
  }
})

test('贴膜分组只提示当前缺图，拒绝跨组误填并按七个参考图号冻结素材', async () => {
  const config = validConfig()
  const first = ['scene', 'beforeFront', 'beforeSide', 'beforeRear']
  const second = ['afterFront', 'afterSide', 'afterRear']
  const film = {
    ...carAdVersion(), id: 'car-film-15s',
    steps: ['scene', ...second, 'beforeRear', 'beforeFront', 'beforeSide'].map(key => ({ key, label: key, hint: key })),
    collectionGroups: [{ keys: first, guide: '先发场地和贴膜前照片' }, { keys: second, guide: '请发贴膜后照片' }],
  }
  config.versions.push(film)
  const harness = await BatchHarness.create()
  const fixture = await orchestrate(harness, config)
  const exec = () => orchestratedExecOf(fixture.concludes)
  const stage = (items: { id: string; angle: string }[]) => runMediaStageBatch(fixture.host, config, { items, reply: 'direct' }, exec())
  try {
    const selected = await runWorkflowSelect(fixture.host, config, { version: film.id, reply: 'direct' }, exec())
    assert.ok(selected.ok)
    assert.match(fixture.sends.at(-1) ?? '', /先发场地和贴膜前照片/u)
    await harness.openRound(['1.1', '2.1', '3.1'])
    assert.equal((await stage([{ id: '1.1', angle: 'afterRear' }])).ok, false)
    const premature = [{ id: '1.1', angle: 'afterRear' }]
    assert.equal((await runMediaStageBatch(fixture.host, config, { items: premature, override: premature }, exec())).ok, false)
    assert.equal(fixture.ops.drafts.of(SESSION).slots.size, 0)
    const partial = assertBatchSuccess(await stage([
      { id: '1.1', angle: 'beforeRear' }, { id: '2.1', angle: 'scene' }, { id: '3.1', angle: 'beforeSide' },
    ]))
    assert.deepEqual(partial.snapshot?.collecting, first)
    assert.match(fixture.sends.at(-1) ?? '', /还缺「beforeFront」/u)
    assert.doesNotMatch(fixture.sends.at(-1) ?? '', /after/u)
    await harness.openRound(['4.1', '5.1', '6.1', '7.1'])
    const split = assertBatchSuccess(await stage([{ id: '4.1', angle: 'beforeFront' }]))
    assert.deepEqual(split.unprocessed, ['5.1', '6.1', '7.1'])
    assert.deepEqual(split.snapshot?.collecting, first)
    assert.equal((await stage([{ id: '5.1', angle: 'afterRear' }])).ok, false)
    const before = assertBatchSuccess(await runMediaStageBatch(fixture.host, config, {
      unassigned: split.unprocessed.map(id => ({ id, looksLike: '组别待核对' })), reply: 'direct',
    }, exec()))
    assert.deepEqual(before.snapshot?.collecting, second)
    assert.equal(before.snapshot?.ready, false)
    assert.match(fixture.sends.at(-1) ?? '', /请发贴膜后照片/u)
    await harness.openRound(['8.1', '9.1', '10.1'])
    const complete = assertBatchSuccess(await stage([
      { id: '8.1', angle: 'afterRear' }, { id: '9.1', angle: 'afterFront' }, { id: '10.1', angle: 'afterSide' },
    ]))
    assert.equal(complete.snapshot?.ready, true)
    assert.deepEqual(complete.snapshot?.collecting, [])
    const frozen = frozenSpecAlias(fixture.ops.drafts.of(SESSION), resolveWorkflowOf(config, film.id))
    assert.deepEqual(frozen.orderedMedia.map(media => media.ordinal), [2, 9, 10, 8, 1, 4, 3])
    assert.match(fixture.sends.at(-1) ?? '', /确认.*取消/u)
  } finally {
    await fixture.ops.dispose()
    await harness.dispose()
  }
})

test('贴膜纯收图自动发送标准核对单，排队的额外图片判完才允许确认', async () => {
  const config = validConfig()
  const first = ['scene', 'beforeSide', 'beforeFront', 'beforeRear']
  const second = ['afterSide', 'afterFront', 'afterRear']
  const version = carAdVersion()
  version.steps = ['scene', 'afterFront', 'afterSide', 'afterRear', 'beforeRear', 'beforeFront', 'beforeSide']
    .map((key, index) => ({ key, label: '图' + (index + 1) + ' ' + key, hint: key }))
  version.collectionGroups = [{ keys: first, guide: '先发场地和贴膜前照片' }, { keys: second, guide: '请发贴膜后照片' }]
  config.versions = [version]
  const harness = await BatchHarness.create()
  const fixture = await orchestrate(harness, config)
  const judge = async (angles: string[], extraText = false) => {
    const round = fixture.host.collect?.collectRoundOf?.(SESSION)
    assert.ok(round)
    const exec = orchestratedExecOf(fixture.concludes)
    const events = await exec.agent.session.readEvents()
    const keys = [...(angles.length ? round.imageMessageKeys ?? [] : []), 'collect:' + round.roundId]
    if (angles === second) keys.push(imageMessage(14).key)
    if (extraText) keys.push('user-question')
    const inputs = keys.map(key => ({ type: 'user/message', data: {
      id: relayUserMessageIdOf(SESSION, key), source: { kind: 'im', form: 'relay' },
    } }))
    const context = { type: 'user/message', data: { id: 'context', source: { kind: 'runtime-context' } } }
    exec.agent.session.readEvents = async () => [...events.slice(0, 2), context, ...inputs, ...events.slice(3)]
    return assertBatchSuccess(await runMediaStageBatch(fixture.host, config, {
      items: angles.map((angle, index) => ({ id: round.ids[index], angle })),
      unassigned: angles.length ? [] : [{ id: round.ids[0], looksLike: '橙色车内饰' }], reply: 'continue',
    }, exec))
  }
  try {
    await harness.openRound(['6.1', '7.1', '8.1', '9.1'])
    await judge(first)
    assert.equal(fixture.sends.length, 1)
    assert.match(fixture.sends[0] ?? '', /请发贴膜后照片/u)
    await harness.openRound(['11.1', '12.1', '13.1'])
    await harness.openRound(['14.1'])
    const queued = await judge(second)
    assert.equal(queued.snapshot?.pendingConfirmation, false)
    assert.equal(fixture.sends.length, 2)
    assert.doesNotMatch(fixture.sends.join(''), /回复【确认】/u)
    const before = fixture.sends.length
    const complete = await judge([])
    assert.equal(complete.snapshot?.pendingConfirmation, true)
    assert.equal(fixture.sends.length, before + 2)
    const body = fixture.sends.at(-2) ?? ''
    assert.match(body, /7 个角度都收齐了.*图2 afterFront：您发的第 6 张.*第 8 张.*橙色车内饰.*模型费用/u)
    assert.doesNotMatch(body, /6[.]1|12[.]1|回复【确认】/u)
    assert.match(fixture.sends.at(-1) ?? '', /回复【确认】开始生成；回复【取消】放弃/u)
    assert.equal(fixture.concludes.length, fixture.sends.length - 1)
    await harness.openRound(['15.1'])
    await judge([], true)
    assert.equal(fixture.sends.length, before + 2)
  } finally {
    await fixture.ops.dispose()
    await harness.dispose()
  }
})

test('分组补图保留原有候选，用户选定后才进入下一组', async () => {
  const config = validConfig()
  const version = carAdVersion()
  version.collectionGroups = [{ keys: ['front', 'side'], guide: '先发前侧' }, { keys: ['scene', 'rear', 'cabin'], guide: '再发其余照片' }]
  config.versions = [version]
  const harness = await BatchHarness.create()
  const fixture = await orchestrate(harness, config)
  const stage = (items: { id: string; angle: string }[], choose = false) => runMediaStageBatch(fixture.host, config,
    { items, override: choose ? items : [], reply: 'direct' }, orchestratedExecOf(fixture.concludes))
  try {
    await harness.openRound(['1.1', '2.1'])
    assertBatchSuccess(await stage([{ id: '1.1', angle: 'front' }, { id: '2.1', angle: 'front' }]))
    await harness.openRound(['3.1', '4.1'])
    const pending = assertBatchSuccess(await stage([{ id: '3.1', angle: 'front' }, { id: '4.1', angle: 'side' }]))
    assert.deepEqual(pending.snapshot?.candidates[0]?.ids.map(item => item.id), ['1.1', '2.1', '3.1'])
    assert.deepEqual(pending.snapshot?.collecting, ['front', 'side'])
    assert.equal(pending.staged.front, undefined)
    const chosen = assertBatchSuccess(await stage([{ id: '2.1', angle: 'front' }], true))
    assert.deepEqual(chosen.snapshot?.collecting, ['scene', 'rear', 'cabin'])
    assert.equal(chosen.snapshot?.staged.front, 2)
    assert.match(fixture.sends.at(-1) ?? '', /再发其余照片/u)
  } finally {
    await fixture.ops.dispose()
    await harness.dispose()
  }
})

test('an empty orchestrated query returns the snapshot without granting display', async () => {
  const harness = await BatchHarness.create()
  const fixture = await orchestrate(harness)
  try {
    await harness.openRound(ORCHESTRATED_ITEMS.map(item => item.id))
    const fill = assertBatchSuccess(await runMediaStageBatch(fixture.host, validConfig(), {
      items: [...ORCHESTRATED_ITEMS],
      reply: 'continue',
    }, orchestratedExecOf(fixture.concludes)))
    assert.ok(fill.ok)
    const draft = fixture.ops.drafts.of(SESSION)
    // 齐图核对单与回复模式无关：continue 也由程序发送正文与独立确认行，回执正
    // 确才授展示；发送后轮次继续，补答说明交回模型。
    assert.equal(fixture.sends.length, 2, 'continue 齐图也由程序发送核对单两件')
    assert.equal(draft.shownRevision, draft.revision, 'continue 发送回执正确后同样授予展示资格')
    assert.equal(fill.note, '核对单已由程序发送；请回答用户的其余问题，不要重复核对单内容，也不要再调用 current 重新发送。')
    assert.equal(fixture.concludes.length, 0, 'continue 不结束回合')
    const query = assertBatchSuccess(await runMediaStageBatch(fixture.host, validConfig(), {
      items: [],
      reply: 'direct',
    }, orchestratedExecOf(fixture.concludes)))
    assert.ok(query.ok)
    assert.equal(fixture.sends.length, 2, '空查询不发送')
    assert.equal(fixture.concludes.length, 0, '空查询不结束回合')
    assert.ok(query.snapshot !== undefined, '空查询返回整份快照')
    assert.equal(query.snapshot?.revision, draft.revision)
    assert.equal(query.snapshot?.versionId, 'car-ad')
    assert.equal(query.snapshot?.pendingConfirmation, true, '空查询不撤回已授予的展示资格')
    assert.deepEqual(Object.values(query.snapshot?.staged ?? {}).sort(), [1, 2, 3, 4, 5])
    assert.equal(query.snapshot?.ready, true, '齐槽且无未决项时标记可展示')
  } finally {
    await fixture.ops.dispose()
    await harness.dispose()
  }
})

test('continue and omitted reply keep gaps with the model but send the ready checklist themselves', async () => {
  for (const reply of ['continue', undefined] as const) {
    const harness = await BatchHarness.create()
    const fixture = await orchestrate(harness)
    try {
      // 缺口阶段仍交回模型补答：程序只发齐图后的标准核对单。
      await harness.openRound(['1.1', '2.1'])
      const gap = assertBatchSuccess(await runMediaStageBatch(fixture.host, validConfig(), {
        items: [{ id: '1.1', angle: 'cabin' }, { id: '2.1', angle: 'side' }],
        ...(reply === undefined ? {} : { reply }),
      }, orchestratedExecOf(fixture.concludes)))
      assert.ok(gap.ok)
      assert.equal(fixture.sends.length, 0, `${reply ?? '省略 reply'} 缺口事实交回模型，不发送`)
      assert.equal(fixture.concludes.length, 0)
      assert.equal(fixture.ops.drafts.of(SESSION).shownRevision, undefined, '缺口不授予展示资格')
      // 补齐后齐图：正文与独立确认行都由程序发送，回执正确才授展示，轮次继续。
      await harness.openRound(['3.1', '4.1', '5.1'])
      const fill = assertBatchSuccess(await runMediaStageBatch(fixture.host, validConfig(), {
        items: [
          { id: '3.1', angle: 'front' },
          { id: '4.1', angle: 'rear' },
          { id: '5.1', angle: 'scene' },
        ],
        ...(reply === undefined ? {} : { reply }),
      }, orchestratedExecOf(fixture.concludes)))
      assert.ok(fill.ok)
      assert.equal(fixture.sends.length, 2, `${reply ?? '省略 reply'} 齐图也由程序发送核对单两件`)
      const confirmLine = fixture.sends.at(-1) ?? ''
      assert.match(confirmLine, /回复【确认】开始生成；回复【取消】放弃/u, '确认行独立成件')
      const draft = fixture.ops.drafts.of(SESSION)
      assert.equal(draft.shownRevision, draft.revision, `${reply ?? '省略 reply'} 发送回执正确后授予展示资格`)
      assert.equal(fill.note, '核对单已由程序发送；请回答用户的其余问题，不要重复核对单内容，也不要再调用 current 重新发送。')
      assert.equal(fixture.concludes.length, 0, `${reply ?? '省略 reply'} 不结束回合`)
    } finally {
      await fixture.ops.dispose()
      await harness.dispose()
    }
  }
})

test('a direct full submission publishes the checklist as two parts and marks it shown', async () => {
  const harness = await BatchHarness.create()
  const fixture = await orchestrate(harness)
  try {
    await harness.openRound(ORCHESTRATED_ITEMS.map(item => item.id))
    const result = assertBatchSuccess(await runMediaStageBatch(fixture.host, validConfig(), {
      items: [...ORCHESTRATED_ITEMS],
      reply: 'direct',
    }, orchestratedExecOf(fixture.concludes)))
    assert.ok(result.ok)
    assert.equal(fixture.sends.length, 2, '正文与确认行两件独立发送')
    const draft = fixture.ops.drafts.of(SESSION)
    assert.equal(draft.shownRevision, draft.revision, '两件都确认后记展示资格')
    // 展示授权在授予展示资格的同一时刻锁定：原身份与原稿原版本，进程内不落持久化。
    const authority = fixture.ops.arrivals.displayedAuthorityOf(SESSION)
    assert.ok(authority !== undefined, '完整展示后记录展示授权锁定')
    assert.equal(authority.draftId, draft.draftId, '锁定绑定展示时的草稿身份')
    assert.equal(authority.revision, draft.revision, '锁定绑定展示时的版本')
    assert.equal(authority.generation, 1, '锁定固化展示时的托管会话代次')
    assert.equal(authority.chat, CHAT, '锁定固化展示时的唯一可写主聊天')
    assert.equal(authority.botId, 'bot', '锁定固化展示时的机器人 id')
    assert.deepEqual(authority.ownership, {
      ownerDigest: payloadDigestOf('test'),
      cwdDigest: payloadDigestOf('/workspace'),
      keyDigest: payloadDigestOf('conversation:weixin:bot|media-chat'),
      agentPreset: 'yootun-weixin-video',
    }, '锁定固化展示时的归属材料摘要')
    assert.equal(fixture.concludes.length, 1, '独占 direct 在送达后结束回合')
  } finally {
    await fixture.ops.dispose()
    await harness.dispose()
  }
})

test('a content change mid-flight stops the confirm line and grants no display', async () => {
  const harness = await BatchHarness.create()
  const fixture = await orchestrate(harness)
  try {
    // 第一件发出后、确认行发送前内容变更：正文后的同版本复核不再继续确认行，
    // 半份汇总不构成展示，迟到的旧回执也不能把新版本标成已展示。
    fixture.setSendHook(async () => {
      if (fixture.sends.length === 1) fixture.ops.drafts.bump(SESSION)
    })
    await harness.openRound(ORCHESTRATED_ITEMS.map(item => item.id))
    const result = assertBatchSuccess(await runMediaStageBatch(fixture.host, validConfig(), {
      items: [...ORCHESTRATED_ITEMS],
      reply: 'direct',
    }, orchestratedExecOf(fixture.concludes)))
    assert.ok(result.ok)
    assert.equal(fixture.sends.length, 1, `同版本复核不通过后确认行不得继续发送:${fixture.sends.length}`)
    const draft = fixture.ops.drafts.of(SESSION)
    assert.equal(draft.revision > 1, true, '变更已递增版本')
    assert.equal(draft.shownRevision, undefined, '旧版回执不能把新版本标成已展示')
    assert.equal(fixture.concludes.length, 0, '不完整的汇总不结束回合')
  } finally {
    await fixture.ops.dispose()
    await harness.dispose()
  }
})

test('the spec snapshot carries candidates, unused images, ordinals and the template', async () => {
  const harness = await BatchHarness.create()
  const fixture = await orchestrate(harness)
  try {
    const ids = [...ORCHESTRATED_ITEMS.map(item => item.id), '6.1', '7.1']
    await harness.openRound(ids)
    const result = assertBatchSuccess(await runMediaStageBatch(fixture.host, validConfig(), {
      items: [
        { id: '1.1', angle: 'cabin' },
        { id: '2.1', angle: 'side' },
        { id: '3.1', angle: 'front' },
        { id: '4.1', angle: 'side' },
        { id: '5.1', angle: 'rear' },
        { id: '6.1', angle: 'scene' },
      ],
      unassigned: [{ id: '7.1', looksLike: '发动机舱' }],
      reply: 'continue',
    }, orchestratedExecOf(fixture.concludes)))
    assert.ok(result.ok)
    assert.equal(result.conflicts.some(conflict => conflict.reason === 'batch'), true)
    const spec = await runSpecTool(validConfig(), fixture.host, orchestratedExecOf(fixture.concludes))
    assert.ok(spec.ok)
    const snapshot = JSON.stringify(spec.snapshot)
    assert.ok(snapshot.includes('发动机舱'), '快照带未用图的模型画面描述')
    assert.ok(snapshot.includes('2.1') && snapshot.includes('4.1'), '快照带候选媒体 id')
    assert.ok(snapshot.includes('"versionId":"car-ad"'), '快照带模板状态')
    assert.ok(snapshot.includes('"ordinals"') || snapshot.includes('ordinal'), '快照带展示号')
    if (!spec.ok) return
    assert.deepEqual(spec.snapshot?.candidates, [{ angle: 'side', ids: [{ id: '2.1', ordinal: 2 }, { id: '4.1', ordinal: 4 }] }])
    assert.deepEqual(spec.snapshot?.unassigned, [{ id: '7.1', ordinal: 7, looksLike: '发动机舱' }])
    assert.equal(spec.snapshot?.ready, false, '候选未决时不可确认')
  } finally {
    await fixture.ops.dispose()
    await harness.dispose()
  }
})

test('a replacement image drops its related notice and clears the angle failure', async () => {
  const harness = await BatchHarness.create()
  const fixture = await orchestrate(harness)
  try {
    harness.programMedia('5.1', { skipped: 'expired' })
    await harness.openRound(['5.1'])
    const first = assertBatchSuccess(await runMediaStageBatch(fixture.host, validConfig(), {
      items: [{ id: '5.1', angle: 'rear' }],
      notices: [{ ids: ['5.1'], text: '第 5 张车型不一致，请核对' }],
      reply: 'continue',
    }, orchestratedExecOf(fixture.concludes)))
    assert.deepEqual(first.failed, [{ id: '5.1', angle: 'rear', code: 'media_expired' }])
    const draft = fixture.ops.drafts.of(SESSION)
    assert.equal(draft.failed.has(1), true, '失败图按入站展示号保留说明')
    assert.deepEqual(draft.notices, ['第 5 张车型不一致，请核对'])
    // 用户按原车尾补发新图：旧失败说明与关联提醒随替换失效。
    await harness.openRound(['8.1'])
    const second = assertBatchSuccess(await runMediaStageBatch(fixture.host, validConfig(), {
      items: [{ id: '8.1', angle: 'rear' }],
      reply: 'continue',
    }, orchestratedExecOf(fixture.concludes)))
    assert.ok(second.ok)
    assert.equal(draft.failed.has(1), false, '角度被新图占据后旧失败说明失效')
    assert.deepEqual(draft.notices, [], '换掉相关图后关联提醒移除')
    // 其余提醒保留：新图带新提醒时旧文案不复活、不误删他人。
    await harness.openRound(['9.1'])
    const third = assertBatchSuccess(await runMediaStageBatch(fixture.host, validConfig(), {
      items: [{ id: '9.1', angle: 'front' }],
      notices: [{ ids: ['9.1'], text: '第 9 张徽标不同，请核对' }],
      reply: 'continue',
    }, orchestratedExecOf(fixture.concludes)))
    assert.ok(third.ok)
    assert.deepEqual(draft.notices, ['第 9 张徽标不同，请核对'])
  } finally {
    await fixture.ops.dispose()
    await harness.dispose()
  }
})

test('replacing an occupant invalidates the deleted staging entry while this round stays usable', async () => {
  const harness = await BatchHarness.create()
  const fixture = await orchestrate(harness)
  try {
    await harness.openRound(['1.1', '2.1'])
    const first = assertBatchSuccess(await runMediaStageBatch(fixture.host, validConfig(), {
      items: [{ id: '1.1', angle: 'front' }],
      reply: 'continue',
    }, orchestratedExecOf(fixture.concludes)))
    const firstId = first.staged.front
    assert.ok(firstId !== undefined)
    await harness.openRound(['2.1'])
    const second = assertBatchSuccess(await runMediaStageBatch(fixture.host, validConfig(), {
      items: [{ id: '2.1', angle: 'front' }],
      reply: 'continue',
    }, orchestratedExecOf(fixture.concludes)))
    const secondId = second.staged.front
    assert.ok(secondId !== undefined && secondId !== firstId)
    await assertStagedMissing(harness.root, firstId)
    assert.equal(harness.host.staging.index?.ownedIds.has(firstId), false, '被删除的暂存项已同步失效索引所有权')
    // 本轮授权保留：被腾出的图仍可纠正回来。
    const restore = assertBatchSuccess(await runMediaStageBatch(fixture.host, validConfig(), {
      items: [{ id: '1.1', angle: 'front' }],
      override: [{ angle: 'front', id: '1.1' }],
    }, orchestratedExecOf(fixture.concludes)))
    assert.ok(restore.ok)
    const restoredId = restore.staged.front
    assert.ok(restoredId !== undefined && restoredId !== firstId && restoredId !== secondId, '重新暂存产生新文件')
    await readStaged(harness.root, restoredId, 1_000_000)
  } finally {
    await fixture.ops.dispose()
    await harness.dispose()
  }
})

test('a hot-swapped template invalidates the shown summary of the same version', async () => {
  const harness = await BatchHarness.create()
  const fixture = await orchestrate(harness)
  try {
    await harness.openRound(ORCHESTRATED_ITEMS.map(item => item.id))
    const fill = assertBatchSuccess(await runMediaStageBatch(fixture.host, validConfig(), {
      items: [...ORCHESTRATED_ITEMS],
      reply: 'direct',
    }, orchestratedExecOf(fixture.concludes)))
    assert.ok(fill.ok)
    const draft = fixture.ops.drafts.of(SESSION)
    assert.equal(draft.shownRevision, draft.revision)
    // 同版本热更参数：未确认的旧汇总失效，新展示与冻结规格一致。
    const hot = {
      ...validConfig(),
      versions: validConfig().versions.map(version => version.id === 'car-ad'
        ? { ...version, defaults: { ...version.defaults, duration: 20 } }
        : version),
    }
    fixture.ops.provideFaces({
      sessionRecordOf: id => harness.sessionRecords.get(id),
      workflowOf: versionId => resolveWorkflowOf(hot, versionId),
    })
    await harness.openRound(['1.1'])
    const touched = assertBatchSuccess(await runMediaStageBatch(fixture.host, hot, {
      items: [{ id: '1.1', angle: 'cabin' }],
      override: [{ angle: 'cabin', id: '1.1' }],
    }, orchestratedExecOf(fixture.concludes)))
    assert.ok(touched.ok)
    // 热更使旧汇总失效（版本递增、展示资格撤销），齐图后的重新展示与回复模式
    // 无关：continue 的替换提交也由程序发送新参数核对单，回执正确后重新授权。
    assert.equal(fixture.sends.length, 4, '热更替换后 continue 也重新发送核对单两件')
    const body = fixture.sends.at(-2) ?? ''
    assert.match(body, /20 秒/u, '新核对单按热更后的参数渲染')
    assert.equal(draft.shownRevision, draft.revision, '热更替换后的新汇总重新授予展示资格')
    assert.notEqual(draft.shownRevision, undefined, '热更后旧汇总不再视为已展示：展示资格绑定新版本')
    const workflow = resolveWorkflowOf(hot, 'car-ad')
    const frozen = frozenSpecAlias(draft, workflow)
    assert.equal(frozen.defaults.duration, 20, '随后的确认冻结与当前配置一致')
  } finally {
    await fixture.ops.dispose()
    await harness.dispose()
  }
})

test('occupied slots keep their image until an explicit override replaces it', async () => {
  const harness = await BatchHarness.create()
  const fixture = await orchestrate(harness)
  try {
    await harness.openRound(['1.1', '2.1'])
    const first = assertBatchSuccess(await runMediaStageBatch(fixture.host, validConfig(), {
      items: [
        { id: '1.1', angle: 'front' },
        { id: '2.1', angle: 'side' },
      ],
      reply: 'continue',
    }, orchestratedExecOf(fixture.concludes)))
    assert.ok(first.ok)
    // 用户明确把 2.1 挪到前视图：side 腾空，1.1 被替换出 front。
    const moved = assertBatchSuccess(await runMediaStageBatch(fixture.host, validConfig(), {
      items: [{ id: '2.1', angle: 'front' }],
      override: [{ angle: 'front', id: '2.1' }],
      reply: 'continue',
    }, orchestratedExecOf(fixture.concludes)))
    assert.ok(moved.ok)
    // 新的收集周期：旧图 1.1 失去本轮新图资格，3.1 占据侧视图。
    await harness.openRound(['3.1'])
    const next = assertBatchSuccess(await runMediaStageBatch(fixture.host, validConfig(), {
      items: [{ id: '3.1', angle: 'side' }],
      reply: 'continue',
    }, orchestratedExecOf(fixture.concludes)))
    assert.ok(next.ok)
    // 未获授权的旧图重复 items：occupied 冲突，不覆盖既有槽位。
    const repeated = assertBatchSuccess(await runMediaStageBatch(fixture.host, validConfig(), {
      items: [{ id: '1.1', angle: 'side' }],
      reply: 'continue',
    }, orchestratedExecOf(fixture.concludes)))
    assert.deepEqual(repeated.conflicts, [{ angle: 'side', reason: 'occupied', ids: ['1.1'], current: '3.1' }])
    assert.equal(repeated.staged.side, next.staged.side)
    // 明确纠正带 override：替换生效。
    const chosen = assertBatchSuccess(await runMediaStageBatch(fixture.host, validConfig(), {
      items: [{ id: '1.1', angle: 'side' }],
      override: [{ angle: 'side', id: '1.1' }],
      reply: 'continue',
    }, orchestratedExecOf(fixture.concludes)))
    assert.ok(chosen.ok)
    assert.notEqual(chosen.staged.side, next.staged.side)
    // 与 items 不匹配的 override 整批拒绝。
    const mismatched = await runMediaStageBatch(fixture.host, validConfig(), {
      items: [{ id: '3.1', angle: 'front' }],
      override: [{ angle: 'front', id: '1.1' }],
    }, orchestratedExecOf(fixture.concludes))
    assert.equal(mismatched.ok, false)
  } finally {
    await fixture.ops.dispose()
    await harness.dispose()
  }
})

test('旧上传路径在暂存读取加上传全程占用引用，失败与成功都对称释放', async () => {
  const harness = await BatchHarness.create()
  try {
    const staged = await runMediaStageBatch(harness.host, validConfig(), { items: [{ id: '1.1', angle: 'cabin' }] }, execOf())
    assert.ok(staged.ok)
    const stagedId = staged.staged.cabin
    assert.ok(typeof stagedId === 'string')
    const index = harness.host.staging.index
    assert.ok(index !== undefined)
    const trace: string[] = []
    const originalOccupy = index.occupy.bind(index)
    const originalVacate = index.vacate.bind(index)
    index.occupy = (id: string) => {
      trace.push(`occupy:${id}`)
      originalOccupy(id)
    }
    index.vacate = (id: string) => {
      trace.push(`vacate:${id}`)
      originalVacate(id)
    }
    const uploadHost: MediaToolHost = { ...harness.host, upload: { fetch: async () => new Response(null, { status: 201 }) } }
    const upload = await runMediaUpload(uploadHost, { stagedIds: [stagedId] }, execOf())
    assert.ok(upload.ok)
    assert.deepEqual(trace, [`occupy:${stagedId}`, `vacate:${stagedId}`], '上传前后占用与释放必须对称成对')
    assert.equal(index.occupied(stagedId), false, '成功上传后引用重新可被回收')
    // 失败路径：不存在的暂存 id 在占用前就按稳定错误拒绝（工具不抛出）。
    trace.length = 0
    // 失败路径：占用先于暂存读取登记，读取失败也必须走 finally 对称释放。
    trace.length = 0
    const missing = await runMediaUpload(harness.host, { stagedIds: ['missing-staged-id'] }, execOf())
    assert.equal(missing.ok, false)
    if (!missing.ok) assert.equal(missing.error.code, 'staged_not_found')
    assert.deepEqual(trace, ['occupy:missing-staged-id', 'vacate:missing-staged-id'], '读取失败后占用对称释放')
    assert.equal(index.occupied('missing-staged-id'), false)
    // 授权读取失败路径：同样对称释放，不留下占用痕迹。
    trace.length = 0
    const failed = await runMediaUpload(harness.host, { stagedIds: [`${stagedId}-vanished`] }, execOf())
    assert.equal(failed.ok, false)
    if (!failed.ok) assert.equal(failed.error.code, 'staged_not_found')
    assert.deepEqual(trace, [`occupy:${stagedId}-vanished`, `vacate:${stagedId}-vanished`], '读取或上传失败后占用必须对称释放')
    assert.equal(index.occupied(`${stagedId}-vanished`), false, '失败上传后引用重新可被回收')
  } finally {
    await harness.dispose()
  }
})

// ---------------------------------------------------------------------------------------------------------------
// Direct summary identity checks: the checklist is bound to the session identity
// captured at orchestration entry. A mid-flight rebinding or generation change
// stops the remaining parts, and a change after the final receipt neither grants
// display nor concludes the turn.

import type { ImSendResult } from '@deepseek-ai/dsh-im'

test('a direct summary stops delivering the confirm line after the home binding moves mid-flight', async () => {
  const harness = await BatchHarness.create()
  const fixture = await orchestrate(harness)
  try {
    await harness.openRound(ORCHESTRATED_ITEMS.map(item => item.id))
    fixture.setSendHook(async () => {
      if (fixture.sends.length === 1) {
        harness.sessionRecords.set(SESSION, { ...sessionRecord(), chat: brandString<ImChatKey>('weixin:bot|moved') })
      }
    })
    const result = assertBatchSuccess(await runMediaStageBatch(fixture.host, validConfig(), {
      items: [...ORCHESTRATED_ITEMS],
      reply: 'direct',
    }, orchestratedExecOf(fixture.concludes)))
    assert.ok(result.ok)
    assert.equal(fixture.sends.length, 1, `换绑后确认行不得再向任何聊天发送:${fixture.sends.length}`)
    const draft = fixture.ops.drafts.of(SESSION)
    assert.equal(draft.shownRevision, undefined, '不完整的汇总不记展示资格')
    assert.equal(fixture.ops.arrivals.displayedAuthorityOf(SESSION), undefined, '换绑后的不完整汇总不记录展示授权')
    assert.equal(fixture.concludes.length, 0, '未确认完整交付不结束回合')
  } finally {
    await fixture.ops.dispose()
    await harness.dispose()
  }
})

test('a direct summary stops delivering the confirm line after the session generation advances mid-flight', async () => {
  const harness = await BatchHarness.create()
  const fixture = await orchestrate(harness)
  try {
    await harness.openRound(ORCHESTRATED_ITEMS.map(item => item.id))
    fixture.setSendHook(async () => {
      if (fixture.sends.length === 1) harness.sessionRecords.set(SESSION, { ...sessionRecord(), generation: 2 })
    })
    const result = assertBatchSuccess(await runMediaStageBatch(fixture.host, validConfig(), {
      items: [...ORCHESTRATED_ITEMS],
      reply: 'direct',
    }, orchestratedExecOf(fixture.concludes)))
    assert.ok(result.ok)
    assert.equal(fixture.sends.length, 1, `换代后确认行不得再发送:${fixture.sends.length}`)
    const draft = fixture.ops.drafts.of(SESSION)
    assert.equal(draft.shownRevision, undefined, '换代后旧结果不得记为新身份的展示资格')
    assert.equal(fixture.ops.arrivals.displayedAuthorityOf(SESSION), undefined, '换代后的不完整汇总不记录展示授权')
    assert.equal(fixture.concludes.length, 0)
  } finally {
    await fixture.ops.dispose()
    await harness.dispose()
  }
})

test('a generation change after the final receipt keeps both parts sent but grants no display', async () => {
  const harness = await BatchHarness.create()
  const fixture = await orchestrate(harness)
  try {
    await harness.openRound(ORCHESTRATED_ITEMS.map(item => item.id))
    fixture.setSendHook(async () => {
      if (fixture.sends.length === 2) harness.sessionRecords.set(SESSION, { ...sessionRecord(), generation: 2 })
    })
    const result = assertBatchSuccess(await runMediaStageBatch(fixture.host, validConfig(), {
      items: [...ORCHESTRATED_ITEMS],
      reply: 'direct',
    }, orchestratedExecOf(fixture.concludes)))
    assert.ok(result.ok)
    assert.equal(fixture.sends.length, 2, '两件都在换代前发出,发送事实保持')
    const draft = fixture.ops.drafts.of(SESSION)
    assert.equal(draft.shownRevision, undefined, '最终回执后换代不得把旧结果当新身份的展示授权')
    assert.equal(fixture.ops.arrivals.displayedAuthorityOf(SESSION), undefined, '收场身份漂移后不得记录展示授权')
    assert.equal(fixture.concludes.length, 0, '身份漂移后不得用旧结果结束回合')
  } finally {
    await fixture.ops.dispose()
    await harness.dispose()
  }
})

test('a fresh draft identity of the same version resends the summary with distinct operation ids', async () => {
  // 每轮独立草稿账本:同一会话同一版本、不同草稿身份。旧回执键若不含草稿身份,
  // 平台侧按 operationId 去重会吞掉第二份汇总,这里断言两轮键互不相交。
  const sendRound = async (): Promise<{ readonly operationIds: readonly string[]; dispose(): Promise<void> }> => {
    const harness = await BatchHarness.create()
    const operationIds: string[] = []
    const im = {
      ...harness.host.im,
      send: async (_chat: ImChatKey, _content: unknown, options?: { readonly operationId?: string }): Promise<ImSendResult> => {
        operationIds.push(options?.operationId ?? '')
        return { status: 'confirmed' }
      },
    }
    const ops = new OrchestrationOps({ im }, { recordTtlMs: 60_000, maxRecordsPerSession: 16, agentPreset: 'yootun-weixin-video' })
    await ops.load()
    ops.provideFaces({
      sessionRecordOf: id => harness.sessionRecords.get(id),
      workflowOf: versionId => resolveWorkflowOf(validConfig(), versionId),
    })
    const host: MediaToolHost = { ...harness.host, im, ops }
    const release = async (): Promise<void> => {
      await ops.dispose()
      await harness.dispose()
    }
    try {
      await harness.openRound(ORCHESTRATED_ITEMS.map(item => item.id))
      const result = assertBatchSuccess(await runMediaStageBatch(host, validConfig(), {
        items: [...ORCHESTRATED_ITEMS],
        reply: 'direct',
      }, orchestratedExecOf([])))
      assert.ok(result.ok)
      const draft = ops.drafts.of(SESSION)
      assert.equal(draft.shownRevision, draft.revision, '每轮完整汇总都记本轮展示资格')
      assert.equal(operationIds.length, 2, '每轮实际发送正文与确认行两件')
      return { operationIds, dispose: release }
    } catch (error: unknown) {
      await release()
      throw error
    }
  }
  const first = await sendRound()
  const second = await sendRound()
  try {
    for (const id of second.operationIds) {
      assert.equal(first.operationIds.includes(id), false, `新草稿身份不得复用旧 IM 回执键:${id}`)
    }
  } finally {
    await first.dispose()
    await second.dispose()
  }
})

// ---------------------------------------------------------------------------------------------------------------
// current 的统一展示资格：未判完轮次、未决候选、已说明的未用图与模板或冻结配置
// 热更分别决定宿主发一件缺口还是两件核对单、是否授展示与是否收尾。

test('pending judgement keeps the checklist ungranted and sends one accurate gap', async () => {
  const harness = await BatchHarness.create()
  const fixture = await orchestrate(harness)
  try {
    await harness.openRound([...ORCHESTRATED_ITEMS.map(item => item.id), '7.1'])
    const batch = assertBatchSuccess(await runMediaStageBatch(fixture.host, validConfig(), {
      items: [...ORCHESTRATED_ITEMS],
      reply: 'continue',
    }, orchestratedExecOf(fixture.concludes)))
    assert.ok(batch.ok)
    assert.deepEqual(batch.unprocessed, ['7.1'], '有一张图未归类时轮次不结清')
    const reply = await runReplyTool(fixture.host, validConfig(), { action: 'current', reply: 'direct' }, orchestratedExecOf(fixture.concludes))
    assert.ok(reply.ok)
    assert.equal(fixture.sends.length, 1, '判图未结清时只发一件缺口')
    const sent = fixture.sends.at(-1) ?? ''
    assert.ok(sent.includes('目前的整理进度'), '缺口件列出当前整理进度')
    assert.ok(sent.includes('1 张图片在识别中'), '缺口件如实说明仍待归类的图片')
    assert.equal(sent.includes('回复【确认】'), false, '缺口件不带确认行')
    const draft = fixture.ops.drafts.of(SESSION)
    assert.equal(draft.shownRevision, undefined, '判图未结清不授展示资格')
    assert.equal(fixture.concludes.length, 1, 'direct 独占的缺口件在送达后收尾')
  } finally {
    await fixture.ops.dispose()
    await harness.dispose()
  }
})

test('an explained unused image does not block the checklist and ships with the summary', async () => {
  const harness = await BatchHarness.create()
  const fixture = await orchestrate(harness)
  try {
    await harness.openRound([...ORCHESTRATED_ITEMS.map(item => item.id), '7.1'])
    const batch = assertBatchSuccess(await runMediaStageBatch(fixture.host, validConfig(), {
      items: [...ORCHESTRATED_ITEMS],
      unassigned: [{ id: '7.1', looksLike: '发动机舱' }],
      reply: 'continue',
    }, orchestratedExecOf(fixture.concludes)))
    assert.ok(batch.ok)
    // 齐图核对单与回复模式无关：已说明的未用图随正文一起由程序展示。
    assert.equal(fixture.sends.length, 2, 'continue 齐图也由程序发送核对单两件')
    const stagedBody = fixture.sends.at(0) ?? ''
    assert.ok(stagedBody.includes('5 个角度都收齐了'), '正文按齐图汇总渲染')
    assert.ok(stagedBody.includes('发动机舱'), '未用图的画面说明随核对单展示')
    assert.equal(fixture.concludes.length, 0, 'continue 不结束回合')
    const reply = await runReplyTool(fixture.host, validConfig(), { action: 'current', reply: 'direct' }, orchestratedExecOf(fixture.concludes))
    assert.ok(reply.ok)
    assert.equal(fixture.sends.length, 4, 'current 是显式重显入口，再次发送完整核对单两件')
    const body = fixture.sends.at(0) ?? ''
    assert.ok(body.includes('5 个角度都收齐了'), '正文按齐图汇总渲染')
    assert.ok(body.includes('发动机舱'), '未用图的画面说明随核对单展示')
    assert.equal((fixture.sends.at(-1) ?? '').includes('回复【确认】'), true, '确认行单独成件')
    const draft = fixture.ops.drafts.of(SESSION)
    assert.equal(draft.shownRevision, draft.revision, '两件同版确证后授展示资格')
    assert.equal(fixture.concludes.length, 1, 'direct 独占的核对单在送达后收尾')
  } finally {
    await fixture.ops.dispose()
    await harness.dispose()
  }
})

test('unresolved candidates keep the summary ungranted and list their ordinals', async () => {
  const harness = await BatchHarness.create()
  const fixture = await orchestrate(harness)
  try {
    await harness.openRound([...ORCHESTRATED_ITEMS.map(item => item.id), '6.1'])
    const batch = assertBatchSuccess(await runMediaStageBatch(fixture.host, validConfig(), {
      items: [...ORCHESTRATED_ITEMS, { id: '6.1', angle: 'side' }],
      reply: 'continue',
    }, orchestratedExecOf(fixture.concludes)))
    assert.ok(batch.ok)
    assert.equal(batch.conflicts.some(conflict => conflict.reason === 'batch'), true, '同角度两张候选等待选择')
    const reply = await runReplyTool(fixture.host, validConfig(), { action: 'current', reply: 'direct' }, orchestratedExecOf(fixture.concludes))
    assert.ok(reply.ok)
    assert.equal(fixture.sends.length, 1, '候选未决时只发一件缺口')
    const sent = fixture.sends.at(-1) ?? ''
    assert.ok(sent.includes('候选'), '缺口件列出到手候选')
    assert.ok(sent.includes('第 2、6 张'), '候选行带全部候选的展示号')
    assert.equal(sent.includes('回复【确认】'), false, '缺口件不带确认行')
    const draft = fixture.ops.drafts.of(SESSION)
    assert.equal(draft.shownRevision, undefined, '候选未决不授展示资格')
    assert.equal(fixture.concludes.length, 1)
  } finally {
    await fixture.ops.dispose()
    await harness.dispose()
  }
})

test('整套换图分批判定时保留新车尾候选，旧车尾不能触发确认', async () => {
  for (const candidatesFirst of [true, false]) {
    const harness = await BatchHarness.create()
    const fixture = await orchestrate(harness)
    try {
      const exec = () => orchestratedExecOf(fixture.concludes)
      await harness.openRound(ORCHESTRATED_ITEMS.map(item => item.id))
      assertBatchSuccess(await runMediaStageBatch(fixture.host, validConfig(), { items: ORCHESTRATED_ITEMS, reply: 'direct' }, exec()))
      const incoming = ['scene', 'front', 'rear', 'rear', 'side', 'cabin'].map((angle, index) => ({ id: (101 + index) + '.1', angle }))
      await harness.openRound(incoming.map(item => item.id))
      const first = incoming.filter(item => (item.angle === 'rear') === candidatesFirst)
      const second = incoming.filter(item => !first.includes(item))
      const partial = assertBatchSuccess(await runMediaStageBatch(fixture.host, validConfig(), { items: first, override: first, reply: 'continue' }, exec()))
      assert.ok(partial.unprocessed.length > 0)
      const done = assertBatchSuccess(await runMediaStageBatch(fixture.host, validConfig(), { items: second, override: second, reply: 'continue' }, exec()))
      assert.equal(done.snapshot?.pendingConfirmation, false)
      assert.ok(done.missing.includes('rear'))
      assert.deepEqual(done.snapshot?.candidates, [{ angle: 'rear', ids: [{ id: '103.1', ordinal: 3 }, { id: '104.1', ordinal: 4 }] }])
      assert.equal(fixture.sends.length, 2)
      const choice = [{ angle: 'rear', id: '104.1' }]
      const chosen = assertBatchSuccess(await runMediaStageBatch(fixture.host, validConfig(), { items: choice, override: choice, reply: 'continue' }, exec()))
      assert.equal(chosen.snapshot?.staged.rear, 4)
      assert.equal(chosen.snapshot?.pendingConfirmation, true)
    } finally {
      await fixture.ops.dispose()
      await harness.dispose()
    }
  }
})

test('choosing a candidate by text keeps the checklist program-sent and granted even for continue', async () => {
  const harness = await BatchHarness.create()
  const fixture = await orchestrate(harness)
  try {
    // 真机回归：模型只以文字选择候选（items 与 override 指向同一张候选图），
    // reply 是 continue——核对单仍由程序发送完整两件，回执正确才授展示与确认
    // 授权，不让模型转述一份没有确认行的齐图回答。
    await harness.openRound([...ORCHESTRATED_ITEMS.map(item => item.id), '6.1'])
    const candidates = assertBatchSuccess(await runMediaStageBatch(fixture.host, validConfig(), {
      items: [...ORCHESTRATED_ITEMS, { id: '6.1', angle: 'side' }],
      reply: 'continue',
    }, orchestratedExecOf(fixture.concludes)))
    assert.ok(candidates.ok)
    assert.equal(fixture.sends.length, 0, '候选未决时 continue 不发送，缺口事实交回模型')
    const revisionBeforeChoice = fixture.ops.drafts.of(SESSION).revision
    assert.equal(fixture.ops.drafts.of(SESSION).shownRevision, undefined, '候选未决不授展示资格')
    // 文字选择候选：同 id 同 angle 写 items 与 override。
    const chosen = assertBatchSuccess(await runMediaStageBatch(fixture.host, validConfig(), {
      items: [{ id: '6.1', angle: 'side' }],
      override: [{ angle: 'side', id: '6.1' }],
      reply: 'continue',
    }, orchestratedExecOf(fixture.concludes)))
    assert.ok(chosen.ok)
    assert.equal(fixture.sends.length, 2, '候选解决齐图后 continue 也由程序发送核对单两件')
    assert.match(fixture.sends.at(-1) ?? '', /回复【确认】开始生成；回复【取消】放弃/u, '确认行独立成件')
    const draft = fixture.ops.drafts.of(SESSION)
    assert.equal(draft.revision, revisionBeforeChoice + 1, '替换使版本前进')
    assert.equal(draft.shownRevision, draft.revision, '回执正确后按新版本授展示资格')
    assert.equal(chosen.snapshot?.pendingConfirmation, true, '快照如实反映待确认')
    assert.equal(chosen.snapshot?.ready, true)
    assert.equal(chosen.note, '核对单已由程序发送；请回答用户的其余问题，不要重复核对单内容，也不要再调用 current 重新发送。')
    assert.equal(fixture.concludes.length, 0, 'continue 全程不收尾')
  } finally {
    await fixture.ops.dispose()
    await harness.dispose()
  }
})

/** 模板3（贴膜对比）的测试版本：七角度两分组。 */
function filmVersionOf(): ReturnType<typeof carAdVersion> {
  const first = ['scene', 'beforeFront', 'beforeSide', 'beforeRear']
  const second = ['afterFront', 'afterSide', 'afterRear']
  return {
    ...carAdVersion(), id: 'car-film-15s',
    steps: [...first, ...second].map(key => ({ key, label: key, hint: key })),
    collectionGroups: [{ keys: first, guide: '先发场地和贴膜前照片' }, { keys: second, guide: '请发贴膜后照片' }],
  }
}

test('三个模板的文字选候选与换图 continue 链路都由程序发送核对单并授权', async () => {
  // 每个模板同一链路：候选未决只交回模型 → 文字选候选（items+override 同一 id）
  // 齐图后程序发送两件并授权 → 换图递增版本并重新发送授权。continue 全程不收尾。
  const configs = [
    { label: 'car-ad', config: validConfig(), select: undefined, stages: {
      first: [
        { id: '1.1', angle: 'cabin' }, { id: '2.1', angle: 'side' }, { id: '3.1', angle: 'front' },
        { id: '4.1', angle: 'rear' }, { id: '5.1', angle: 'scene' }, { id: '6.1', angle: 'side' },
      ],
      candidates: [{ id: '6.1', angle: 'side' }],
      swap: [{ id: '9.1', angle: 'scene' }],
      round: [...ORCHESTRATED_ITEMS.map(item => item.id), '6.1'],
    } },
    { label: 'car-ad-10s', config: { ...validConfig(), versions: [carAdVersion(), carAd10sVersion()] }, select: 'car-ad-10s', stages: {
      first: [
        { id: '1.1', angle: 'cabin' }, { id: '2.1', angle: 'side' }, { id: '3.1', angle: 'front' },
        { id: '4.1', angle: 'rear' }, { id: '5.1', angle: 'scene' }, { id: '6.1', angle: 'side' },
      ],
      candidates: [{ id: '6.1', angle: 'side' }],
      swap: [{ id: '9.1', angle: 'scene' }],
      round: [...ORCHESTRATED_ITEMS.map(item => item.id), '6.1'],
    } },
    { label: 'car-film-15s', config: { ...validConfig(), versions: [carAdVersion(), filmVersionOf()] }, select: 'car-film-15s', stages: {
      first: [
        { id: '1.1', angle: 'scene' }, { id: '2.1', angle: 'beforeFront' }, { id: '3.1', angle: 'beforeSide' },
        { id: '4.1', angle: 'beforeRear' },
      ],
      second: [
        { id: '5.1', angle: 'afterFront' }, { id: '8.1', angle: 'afterFront' },
        { id: '6.1', angle: 'afterSide' }, { id: '7.1', angle: 'afterRear' },
      ],
      candidates: [{ id: '8.1', angle: 'afterFront' }],
      swap: [{ id: '11.1', angle: 'scene' }],
      round: ['1.1', '2.1', '3.1', '4.1'],
      secondRound: ['5.1', '6.1', '7.1', '8.1'],
    } },
  ]
  for (const each of configs) {
    const harness = await BatchHarness.create()
    const fixture = await orchestrate(harness, each.config)
    const exec = () => orchestratedExecOf(fixture.concludes)
    try {
      if (each.select !== undefined) {
        const selected = await runWorkflowSelect(fixture.host, each.config, { version: each.select }, exec())
        assert.ok(selected.ok, `${each.label} 选择模板成功`)
      }
      // 第一组判图齐组（film 分组链路的第一段）：缺口交回模型，不发送。
      await harness.openRound(each.stages.round)
      const firstBatch = assertBatchSuccess(await runMediaStageBatch(fixture.host, each.config, {
        items: each.stages.first,
        reply: 'continue',
      }, exec()))
      assert.ok(firstBatch.ok)
      if (each.stages.second !== undefined) {
        // film 第二组：组内同角度两张候选一次提交，轮次结清后等待文字选择。
        await harness.openRound(each.stages.secondRound ?? [])
        const secondBatch = assertBatchSuccess(await runMediaStageBatch(fixture.host, each.config, {
          items: each.stages.second ?? [],
          reply: 'continue',
        }, exec()))
        assert.ok(secondBatch.ok)
      }
      assert.equal(fixture.sends.length, 0, `${each.label} 候选未决 continue 不发送`)
      assert.equal(fixture.ops.drafts.of(SESSION).shownRevision, undefined, `${each.label} 候选未决不授权`)
      // 文字选候选：同 id 同 angle 写 items 与 override，齐图后程序发送两件并授权。
      const chosen = assertBatchSuccess(await runMediaStageBatch(fixture.host, each.config, {
        items: each.stages.candidates,
        override: each.stages.candidates.map(item => ({ angle: item.angle, id: item.id })),
        reply: 'continue',
      }, exec()))
      assert.ok(chosen.ok)
      assert.equal(fixture.sends.length, 2, `${each.label} 齐图 continue 由程序发送核对单两件`)
      assert.match(fixture.sends.at(-1) ?? '', /回复【确认】开始生成/u, `${each.label} 确认行独立成件`)
      const draft = fixture.ops.drafts.of(SESSION)
      const revisionAfterChoice = draft.revision
      assert.equal(draft.shownRevision, revisionAfterChoice, `${each.label} 回执正确后授展示资格`)
      assert.equal(chosen.note, '核对单已由程序发送；请回答用户的其余问题，不要重复核对单内容，也不要再调用 current 重新发送。')
      assert.equal(fixture.concludes.length, 0, `${each.label} continue 不收尾`)
      // 换图：替换一个已占槽位，版本前进并重新发送授权。
      await harness.openRound([...each.stages.swap.map(item => item.id)])
      const swapped = assertBatchSuccess(await runMediaStageBatch(fixture.host, each.config, {
        items: each.stages.swap,
        override: each.stages.swap.map(item => ({ angle: item.angle, id: item.id })),
        reply: 'continue',
      }, exec()))
      assert.ok(swapped.ok)
      assert.equal(fixture.sends.length, 4, `${each.label} 换图 continue 重新发送核对单两件`)
      assert.equal(fixture.ops.drafts.of(SESSION).shownRevision, fixture.ops.drafts.of(SESSION).revision, `${each.label} 换图后按新版本授权`)
      assert.equal(fixture.ops.drafts.of(SESSION).revision, revisionAfterChoice + 1, `${each.label} 换图使版本前进`)
      assert.equal(fixture.concludes.length, 0, `${each.label} 换图 continue 不收尾`)
    } finally {
      await fixture.ops.dispose()
      await harness.dispose()
    }
  }
})

test('a mixed batch keeps current unsent even for continue', async () => {
  const harness = await BatchHarness.create()
  const fixture = await orchestrate(harness)
  try {
    await harness.openRound(ORCHESTRATED_ITEMS.map(item => item.id))
    const batch = assertBatchSuccess(await runMediaStageBatch(fixture.host, validConfig(), {
      items: [...ORCHESTRATED_ITEMS],
      reply: 'continue',
    }, orchestratedExecOf(fixture.concludes)))
    assert.ok(batch.ok)
    // 齐图核对单与回复模式无关：stage_batch 的 continue 自己发送两件并授权。
    assert.equal(fixture.sends.length, 2, 'stage_batch continue 齐图由程序发送核对单两件')
    assert.equal(fixture.ops.drafts.of(SESSION).shownRevision, fixture.ops.drafts.of(SESSION).revision)
    assert.equal(fixture.concludes.length, 0, 'stage_batch continue 不收尾')
    // 同批声明两次工具调用：混批时 current 的 direct 与 continue 都不再发送。
    const callIds = ['mixed-a', 'mixed-b']
    const blocks = callIds.map(id => ({ type: 'tool-call', name: 'im_video_reply', id, arguments: '{}' }))
    const events = [
      { type: 'turn/start', data: { turn: 1 }, seq: 1, surfaceOp: 'append' },
      { type: 'step/start', data: { turn: 1, step: 1 }, seq: 2, surfaceOp: 'append' },
      { type: 'assistant/message', data: { turn: 1, step: 1, stream: [], message: { role: 'assistant', content: blocks } }, seq: 3, surfaceOp: 'append' },
      { type: 'tool/call', data: { turn: 1, step: 1, callId: 'mixed-a', name: 'im_video_reply', arguments: '{}' }, seq: 4, surfaceOp: 'append' },
    ]
    // 与 orchestratedExecOf 同形的双声明执行上下文：批内混排时 current 的
    // direct 与 continue 都按降级处理。
    const mixedExec: {
      agent: { session: { id: string; seq: number; readEvents: () => Promise<readonly unknown[]> } }
      signal: AbortSignal
      callId: ToolCallId
      concludeTurn: () => void
    } = {
      agent: { session: { id: SESSION, seq: events.length, readEvents: async () => events } },
      signal: new AbortController().signal,
      callId: brandString<ToolCallId>('mixed-a'),
      concludeTurn: () => { fixture.concludes.push('end') },
    }
    for (const reply of ['direct', 'continue'] as const) {
      const replyResult = await runReplyTool(fixture.host, validConfig(), { action: 'current', reply }, mixedExec)
      assert.ok(replyResult.ok)
      assert.equal(fixture.sends.length, 2, `混批时 ${reply} 不再增发`)
      assert.equal(fixture.concludes.length, 0, `混批时 ${reply} 不收尾`)
    }
  } finally {
    await fixture.ops.dispose()
    await harness.dispose()
  }
})

test('a hot-swapped frozen model invalidates the shown summary before confirming again', async () => {
  const harness = await BatchHarness.create()
  const fixture = await orchestrate(harness)
  try {
    await harness.openRound(ORCHESTRATED_ITEMS.map(item => item.id))
    const batch = assertBatchSuccess(await runMediaStageBatch(fixture.host, validConfig(), {
      items: [...ORCHESTRATED_ITEMS],
      reply: 'direct',
    }, orchestratedExecOf(fixture.concludes)))
    assert.ok(batch.ok)
    const draft = fixture.ops.drafts.of(SESSION)
    assert.equal(draft.shownRevision, draft.revision, '齐图 direct 先按原配置展示')
    // 冻结模型热更：同一模板的旧汇总失效，current 只发一件重新核对说明。
    const hotConfig = { ...validConfig(), generation: { channel: 'ark', model: 'doubao-seedance-hot' } }
    const revisionBefore = draft.revision
    const reply = await runReplyTool(fixture.host, hotConfig, { action: 'current', reply: 'direct' }, orchestratedExecOf(fixture.concludes))
    assert.ok(reply.ok)
    assert.equal(fixture.sends.length, 3, '热更后只补发一件失效说明')
    assert.equal((fixture.sends.at(-1) ?? '').includes('回复【确认】'), false, '失效说明不带确认行')
    assert.equal(draft.revision, revisionBefore + 1, '热更递增版本')
    assert.equal(draft.shownRevision, undefined, '热更撤销旧版展示资格，重新核对后才接受确认')
  } finally {
    await fixture.ops.dispose()
    await harness.dispose()
  }
})

// ---------------------------------------------------------------------------------------------------------------
// 批量 direct 后置的批次形状与中途复核：整轮已有正文、混批或丢证时批量后置不得
// 发送也不授展示；正文已发而收图窗口不静时确认行不再继续，末件回执后窗口不静
// 不授予展示资格。

test('a mixed batch keeps the direct checklist unsent and ungranted', async () => {
  const harness = await BatchHarness.create()
  const fixture = await orchestrate(harness)
  try {
    await harness.openRound(ORCHESTRATED_ITEMS.map(item => item.id))
    const result = assertBatchSuccess(await runMediaStageBatch(fixture.host, validConfig(), {
      items: [...ORCHESTRATED_ITEMS],
      reply: 'direct',
    }, shapedExecOf(fixture.concludes, ['batch-a', 'probe-b'])))
    assert.ok(result.ok)
    assert.equal(fixture.sends.length, 0, `混批时批量 direct 后置不得发送:${fixture.sends.length}`)
    assert.equal(fixture.ops.drafts.of(SESSION).shownRevision, undefined, '混批时不授予展示资格')
    assert.equal(fixture.concludes.length, 0, '混批时不结束回合')
  } finally {
    await fixture.ops.dispose()
    await harness.dispose()
  }
})

test('an exclusive batch without any consumed inbound keeps the checklist unsent and ungranted', async () => {
  const harness = await BatchHarness.create()
  const fixture = await orchestrate(harness)
  try {
    await harness.openRound(ORCHESTRATED_ITEMS.map(item => item.id))
    // 独占单调用但本轮没有任何已消费的真实入站：没有本轮授权依据，齐图核对单
    // 不得发送、不得授予展示，也不收尾。
    const result = assertBatchSuccess(await runMediaStageBatch(fixture.host, validConfig(), {
      items: [...ORCHESTRATED_ITEMS],
      reply: 'direct',
    }, shapedExecOf(fixture.concludes, ['batch-a'])))
    assert.ok(result.ok)
    assert.equal(fixture.sends.length, 0, `无真实入站不得发送核对单:${fixture.sends.length}`)
    assert.equal(result.note, '这一轮没有核实到您的消息，正式核对单未发送；请让我在下一轮单独调用 current（direct）重新发送。')
    assert.equal(fixture.ops.drafts.of(SESSION).shownRevision, undefined, '无真实入站不授予展示资格')
    assert.equal(fixture.concludes.length, 0, '无真实入站不结束回合')
  } finally {
    await fixture.ops.dispose()
    await harness.dispose()
  }
})

test('a turn that already carries text keeps the direct checklist unsent and ungranted', async () => {
  const harness = await BatchHarness.create()
  const fixture = await orchestrate(harness)
  try {
    await harness.openRound(ORCHESTRATED_ITEMS.map(item => item.id))
    const result = assertBatchSuccess(await runMediaStageBatch(fixture.host, validConfig(), {
      items: [...ORCHESTRATED_ITEMS],
      reply: 'direct',
    }, shapedExecOf(fixture.concludes, ['batch-a'], { text: '收到，我先把图整理好。' })))
    assert.ok(result.ok)
    assert.equal(fixture.sends.length, 0, `整轮已有正文时批量 direct 后置不得发送:${fixture.sends.length}`)
    assert.equal(fixture.ops.drafts.of(SESSION).shownRevision, undefined, '整轮已有正文时不授予展示资格')
    assert.equal(fixture.concludes.length, 0, '整轮已有正文时不结束回合')
  } finally {
    await fixture.ops.dispose()
    await harness.dispose()
  }
})

test('a batch without a turn boundary keeps the direct checklist unsent and ungranted', async () => {
  const harness = await BatchHarness.create()
  const fixture = await orchestrate(harness)
  try {
    await harness.openRound(ORCHESTRATED_ITEMS.map(item => item.id))
    const result = assertBatchSuccess(await runMediaStageBatch(fixture.host, validConfig(), {
      items: [...ORCHESTRATED_ITEMS],
      reply: 'direct',
    }, shapedExecOf(fixture.concludes, ['batch-a'], { bounded: false })))
    assert.ok(result.ok)
    assert.equal(fixture.sends.length, 0, `丢证时批量 direct 后置不得发送:${fixture.sends.length}`)
    assert.equal(fixture.ops.drafts.of(SESSION).shownRevision, undefined, '丢证时不授予展示资格')
    assert.equal(fixture.concludes.length, 0, '丢证时不结束回合')
  } finally {
    await fixture.ops.dispose()
    await harness.dispose()
  }
})

test('a late image in the collect window stops the confirm line after the body', async () => {
  const harness = await BatchHarness.create()
  const fixture = await orchestrate(harness)
  try {
    await harness.openRound(ORCHESTRATED_ITEMS.map(item => item.id))
    fixture.setCollectWindow({ inFlightIds: [], pendingCount: 0, pendingIds: [], roundOpen: false, quiet: true })
    fixture.setSendHook(async () => {
      if (fixture.sends.length === 1) {
        fixture.setCollectWindow({ inFlightIds: ['6.1'], pendingCount: 1, pendingIds: ['6.1'], roundOpen: false, quiet: false })
      }
    })
    const result = assertBatchSuccess(await runMediaStageBatch(fixture.host, validConfig(), {
      items: [...ORCHESTRATED_ITEMS],
      reply: 'direct',
    }, orchestratedExecOf(fixture.concludes)))
    assert.ok(result.ok)
    assert.equal(fixture.sends.length, 1, `收图窗口不静时确认行不得继续发送:${fixture.sends.length}`)
    assert.equal(fixture.ops.drafts.of(SESSION).shownRevision, undefined, '窗口不静时不授予展示资格')
    assert.equal(fixture.concludes.length, 0, '不完整的汇总不结束回合')
  } finally {
    await fixture.ops.dispose()
    await harness.dispose()
  }
})

test('a late image after the final receipt keeps both parts sent but grants no display', async () => {
  const harness = await BatchHarness.create()
  const fixture = await orchestrate(harness)
  try {
    await harness.openRound(ORCHESTRATED_ITEMS.map(item => item.id))
    fixture.setCollectWindow({ inFlightIds: [], pendingCount: 0, pendingIds: [], roundOpen: false, quiet: true })
    fixture.setSendHook(async () => {
      if (fixture.sends.length === 2) {
        fixture.setCollectWindow({ inFlightIds: ['6.1'], pendingCount: 1, pendingIds: ['6.1'], roundOpen: false, quiet: false })
      }
    })
    const result = assertBatchSuccess(await runMediaStageBatch(fixture.host, validConfig(), {
      items: [...ORCHESTRATED_ITEMS],
      reply: 'direct',
    }, orchestratedExecOf(fixture.concludes)))
    assert.ok(result.ok)
    assert.equal(fixture.sends.length, 2, '两件都在新图入窗前发出,发送事实保持')
    assert.equal(fixture.ops.drafts.of(SESSION).shownRevision, undefined, '末件回执后窗口不静不得授予展示资格')
    assert.equal(fixture.concludes.length, 0, '未授展示不结束回合')
  } finally {
    await fixture.ops.dispose()
    await harness.dispose()
  }
})

test('an in-flight image before the first send keeps the checklist unsent with an accurate gap', async () => {
  const harness = await BatchHarness.create()
  const fixture = await orchestrate(harness)
  try {
    await harness.openRound(ORCHESTRATED_ITEMS.map(item => item.id))
    // 第六张图在批量判图前已在途：正式核对单不初发，缺口如实说明收取中的张数。
    fixture.setCollectWindow({ inFlightIds: ['6.1'], pendingCount: 0, pendingIds: [], roundOpen: false, quiet: false })
    const result = assertBatchSuccess(await runMediaStageBatch(fixture.host, validConfig(), {
      items: [...ORCHESTRATED_ITEMS],
      reply: 'direct',
    }, orchestratedExecOf(fixture.concludes)))
    assert.ok(result.ok)
    assert.equal(fixture.sends.length, 1, `在途图片未静时只发一件缺口:${fixture.sends.length}`)
    const sent = fixture.sends[0] ?? ''
    assert.ok(!sent.includes('个角度都收齐了'), '在途图片未静时不得宣称已收齐')
    assert.ok(sent.includes('还有 1 张图片在收取中'), `缺口须如实说明在途张数:${sent.slice(0, 200)}`)
    assert.equal(result.snapshot?.ready, false, '在途图片让 snapshot.ready 为 false')
    assert.equal(fixture.ops.drafts.of(SESSION).shownRevision, undefined, '窗口未静不授予展示资格')
  } finally {
    await fixture.ops.dispose()
    await harness.dispose()
  }
})

test('a pending image before the first send keeps the checklist unsent with an accurate gap', async () => {
  const harness = await BatchHarness.create()
  const fixture = await orchestrate(harness)
  try {
    await harness.openRound(ORCHESTRATED_ITEMS.map(item => item.id))
    // 第六张图已投递但未判定：待判不算已齐，缺口说明等待判定的张数。
    fixture.setCollectWindow({ inFlightIds: [], pendingCount: 1, pendingIds: ['6.1'], roundOpen: false, quiet: false })
    const result = assertBatchSuccess(await runMediaStageBatch(fixture.host, validConfig(), {
      items: [...ORCHESTRATED_ITEMS],
      reply: 'direct',
    }, orchestratedExecOf(fixture.concludes)))
    assert.ok(result.ok)
    assert.equal(fixture.sends.length, 1, `待判定图片未静时只发一件缺口:${fixture.sends.length}`)
    const sent = fixture.sends[0] ?? ''
    assert.ok(!sent.includes('个角度都收齐了'), '待判定图片未静时不得宣称已收齐')
    assert.ok(sent.includes('还有 1 张图片等待判定'), `缺口须如实说明待判张数:${sent.slice(0, 200)}`)
    assert.equal(result.snapshot?.ready, false, '待判定图片让 snapshot.ready 为 false')
    assert.equal(fixture.ops.drafts.of(SESSION).shownRevision, undefined, '窗口未静不授予展示资格')
  } finally {
    await fixture.ops.dispose()
    await harness.dispose()
  }
})

test('占用中的暂存项在重置、换模板与显式替换时不被删除或失效', async () => {
  for (const action of ['reset', 'select', 'replace'] as const) {
    for (const held of [false, true] as const) {
      const harness = await BatchHarness.create()
      try {
        const index = harness.host.staging.index
        assert.ok(index !== undefined, '本测试需要独立索引')
        const config = validMultiVersionConfig()
        const first = assertBatchSuccess(await runMediaStageBatch(harness.host, config, { items: [{ id: '1.1', angle: 'front' }] }, execOf()))
        const staged = first.staged.front
        assert.ok(staged !== undefined, '首轮必须暂存成功')
        assert.ok(index.ownedIds.has(staged))
        if (held) index.occupy(staged)
        if (action === 'reset') {
          const result = await runMediaReset(harness.host, config, {}, execOf())
          assert.ok(result.ok, `${action} 应成功`)
        }
        if (action === 'select') {
          const result = await runWorkflowSelect(harness.host, config, { version: 'car-ad-10s' }, execOf())
          assert.ok(result.ok, `${action} 应成功`)
        }
        if (action === 'replace') {
          await harness.openRound(['2.1'])
          const second = assertBatchSuccess(await runMediaStageBatch(harness.host, config, {
            items: [{ id: '2.1', angle: 'front' }],
            override: [{ id: '2.1', angle: 'front' }],
          }, execOf()))
          assert.ok(second.staged.front !== undefined && second.staged.front !== staged, '显式替换必须换新暂存')
        }
        if (held) {
          // 占用中的引用：读取与上传可能正在进行，删除会打断持有方；文件保留给
          // 后续过期清扫，索引所有权同步保留。
          await readStaged(harness.root, staged, 1_000_000)
          assert.ok(index.ownedIds.has(staged), `${action} 不得把占用中的暂存项移出索引`)
          index.vacate(staged)
        } else {
          // 空闲对照：无引用旧项照常回收并失效索引。
          await assertStagedMissing(harness.root, staged)
          assert.equal(index.ownedIds.has(staged), false, `${action} 空闲旧项应失效索引`)
        }
      } finally {
        await harness.dispose()
      }
    }
  }
})
