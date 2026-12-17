/**
 * 真实确认与受控创建：消费真实入站、核对展示版本与身份、冻结规格、按槽位上传、
 * 受控内层调用、受理与拒绝结算、重复确认不再付费、结果不明停止自动写入。
 * 运行：`pnpm --filter @yootun/dsh-im-weixin-video test`。
 */
import { SAMPLE_IMAGE } from './support/reference-image.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, readFile as readFileFixture, rm, writeFile as writeFileFixture } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brandString } from '@deepseek-ai/dsh-brand'
import { h } from '@deepseek-ai/cordis-plugin-im-core'
import type { ImChatKey, ImMediaFileItem, ImMessage, ImMessageKey, ImSendResult, ImSessionRecord, ImSourceId } from '@deepseek-ai/dsh-im'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { stageMedia, StagingIndex } from '../src/stage.ts'
import { resolveWorkflow, type ResolvedWorkflow } from '../src/workflow.ts'
import { INNER_GET_TOOL, WeixinVideoOps, type ConfirmOutcome, type InnerExecutor, type VideoSendContext } from '../src/generation.ts'
import type { PollClock } from '../src/polling.ts'
import { sendOperationIdOf, sessionOwnershipOf, type BeginOperationInput, type OperationPersister, type OperationRecord } from '../src/operation-store.ts'
import type { DeliveryHost } from '../src/delivery.ts'
import { LatencyScenes, type LatencySample, type LatencySink } from '../src/timing.ts'
import type { ToolsConfig } from '../src/config.ts'
import { relayUserMessageIdOf, sessionIdentityOf } from '../src/intake.ts'
import {
  runVideoGenerate,
  SessionAngleMaps,
  SessionWorkflowSelections,
  specFingerprintOf,
  type MediaToolHost,
  type TurnEventWindow,
} from '../src/tools.ts'
import { FsTargetKey, FsVersion } from '@deepseek-ai/dsh-fs'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import { validConfig, validMultiVersionConfig } from './support/config.ts'

const CONFIG: ToolsConfig = validConfig()
const WORKFLOW: ResolvedWorkflow = resolveWorkflow(CONFIG)
const SESSION = 'session-1'
const CHAT = brandString<ImChatKey>('weixin:bot-1|chat-1')
const ANGLES = WORKFLOW.steps.map(step => step.key)

/** 结构化假件的会话记录。 */
function sessionRecordOf(): ImSessionRecord {
  return {
    sessionId: brandString<SessionId>(SESSION),
    key: `conversation:${CHAT}`,
    owner: 'test',
    composition: { agentPreset: 'yootun-weixin-video', cwd: '/workspace', provider: 'mock', model: 'mock' },
    bindings: [{ chat: CHAT, writable: true, home: true }],
    generation: 1,
    createdAt: 1,
    lastActiveAt: 1,
  }
}

/** 记录型 IM 发送面；会话读取面比生产契约多一个可覆盖的精确读取成员。 */
function deliveryHostOf(): {
  readonly texts: { content: unknown; options: unknown }[]
  readonly im: DeliveryHost['im'] & { readonly sessions: { of(sessionId: string): ImSessionRecord | undefined; get(sessionId: string): ImSessionRecord | undefined } }
} {
  const texts: { content: unknown; options: unknown }[] = []
  const sessions = { of: () => sessionRecordOf(), get: () => sessionRecordOf() }
  return {
    texts,
    im: {
      send: async (_chat: unknown, content: unknown, options: unknown): Promise<ImSendResult> => {
        texts.push({ content, options })
        return { status: 'confirmed' }
      },
      sessions,
    },
  }
}

/** 每个测试的共享夹具。 */
interface Fixture {
  readonly ops: WeixinVideoOps
  readonly host: ReturnType<typeof deliveryHostOf>
  readonly calls: { name: string; args: Record<string, unknown> }[]
  readonly stagedIds: string[]
  readonly stagingDir: string
  /** 文件分件的真实发送记录（配置 sendVideoReceipt 时启用）。 */
  readonly files?: { url: string; name: string }[]
  cleanup(): Promise<void>
}

/** 假 TOS 授权与 PUT 通道；与 generation-host 夹具同形状。 */
const tosUrl = 'https://tos.example.test/presigned-put?signature=secret'
const publicUrl = 'https://media.example.test/public.png'

/** 安装拦截 TOS PUT 的 fetch 替身。 */
function installFetchDouble(): () => void {
  const original = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url === tosUrl) return new Response(null, { status: 201 })
    throw new Error(`unexpected fetch: ${url}`)
  }) as typeof fetch
  return () => {
    globalThis.fetch = original
  }
}

/** 搭建已收齐五角、已展示、可确认的编排夹具。 */
async function fixtureOf(options: {
  invalidImageAngle?: string
  onAuthorize?: () => void
  executorResult?: () => ToolExecutionResult | Promise<ToolExecutionResult>
  taskGetResult?: () => ToolExecutionResult
  taskIdOf?: (callIndex: number) => string
  quotaBalance?: number
  revision?: number
  requestTtlMs?: number
  now?: () => number
  sendVideoReceipt?: ImSendResult
  /** 声明环境具备可核实的补交证据（T 收据重放窗与素材地址寿命）；默认缺证据不补交。 */
  provenReplayEvidence?: boolean
  /** 可注入的内存持久化面；需要核对操作分件落盘的场景提供。 */
  persister?: OperationPersister
  /** 可注入的轮询假时钟；验证自动到期行为的场景提供。 */
  pollClock?: PollClock
  /** 可注入的时延观测汇聚面；验证受理与发送分段计时的场景提供。 */
  latencySink?: LatencySink
  /** 注入的确认配置；多模板场景用它携带非默认版本，缺省用单版本默认配置。 */
  config?: ToolsConfig
} = {}): Promise<Fixture & { readonly files: { url: string; name: string }[] }> {
  const config = options.config ?? CONFIG
  const stagingDir = await mkdtemp(join(tmpdir(), 'video-confirm-'))
  const host = deliveryHostOf()
  const calls: { name: string; args: Record<string, unknown> }[] = []
  const files: { url: string; name: string }[] = []
  const restoreFetch = installFetchDouble()
  const ops = new WeixinVideoOps(host, {
    ...(options.persister === undefined ? {} : { persister: options.persister }),
    ...(options.latencySink === undefined ? {} : { latencySink: options.latencySink }),
    recordTtlMs: 3_600_000,
    maxRecordsPerSession: 8,
    wait: { minSeconds: 1, maxSeconds: 30, pollIntervalSeconds: 10, maxPolls: 36, continuationIntervalSeconds: 30, continuationMaxPolls: 6 },
    generation: config.generation,
    ...(options.requestTtlMs === undefined ? {} : { requestTtlMs: options.requestTtlMs }),
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.pollClock === undefined ? {} : { pollClock: options.pollClock }),
    ...(options.provenReplayEvidence === undefined ? {} : { provenReplayEvidence: options.provenReplayEvidence }),
  })
  const index = new StagingIndex()
  const stagedIds: string[] = []
  for (const [position, angle] of ANGLES.entries()) {
    const image = options.invalidImageAngle === angle ? SAMPLE_IMAGE.subarray(0, 60) : SAMPLE_IMAGE
    const staged = await stageMedia({ im: { media: { readFile: async (): Promise<ImMediaFileItem> => ({
      ref: { message: brandString<ImMessageKey>(`m-${position}`), chat: CHAT, seq: position + 1, index: 1, kind: 'image', src: `https://media.test/${position}.png`, name: `${position}.png` },
      mime: 'image/png',
      bytes: image.byteLength,
      data: image,
    }) } } }, CHAT, `${position + 1}.1`, new AbortController().signal, {
      dir: stagingDir, maxBytes: 10485760, ttlMs: 7_200_000, sessionId: SESSION, index,
    })
    stagedIds.push(staged.stagedId)
    const draft = ops.drafts.of(SESSION)
    draft.ordinals.set(`${position + 1}.1`, position + 1)
    draft.slots.set(angle, { mediaId: `${position + 1}.1`, ordinal: position + 1, stagedId: staged.stagedId })
  }
  const revision = options.revision ?? 1
  ops.drafts.markShown(SESSION, revision)
  const executor: InnerExecutor = {
    execute: async (_callId, toolName, args) => {
      calls.push({ name: toolName, args })
      if (toolName === 'mcp__yootun-agent__yootun_media_task_get') {
        const scriptedGet = options.taskGetResult
        if (scriptedGet !== undefined) return scriptedGet()
        return {
          isError: false,
          value: { structuredContent: { id: 'task-1', kind: 'video', robotId: 'bot-1', status: 'running' }, content: [] },
          content: [],
        } as ToolExecutionResult
      }
      const scripted = options.executorResult
      if (scripted !== undefined) return scripted()
      return {
        isError: false,
        value: {
          structuredContent: {
            id: options.taskIdOf?.(calls.length) ?? 'task-1',
            kind: 'video',
            channel: 'ark',
            status: 'queued',
            created_at: '2026-12-15T00:00:00Z',
            idempotentReplay: false,
            robotId: 'bot-1',
            ...(options.quotaBalance === undefined ? {} : { robotQuota: { balance: options.quotaBalance } }),
          },
          content: [],
        },
        content: [],
      } as ToolExecutionResult
    },
  }
  ops.attachExecutor(SESSION, executor)
  ops.provideFaces({
    sessionRecordOf: () => sessionRecordOf(),
    workflowOf: versionId => {
      try {
        return resolveWorkflow(config, versionId)
      } catch {
        return undefined
      }
    },
    workbenchOf: () => ({
      callTool: async () => {
        options.onAuthorize?.()
        return {
          structuredContent: {
            method: 'PUT',
            url: tosUrl,
            headers: { 'content-type': 'image/png' },
            publicUrl,
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            maxBytes: 1024 * 1024,
          },
          content: [],
        }
      },
    }),
    sendVideoOf: (() => {
      const receipt = options.sendVideoReceipt
      if (receipt === undefined) return () => undefined
      return () => (url: string, name: string) => {
        files.push({ url, name })
        return Promise.resolve(receipt)
      }
    })(),
  })
  return {
    ops,
    host,
    calls,
    stagedIds,
    stagingDir,
    files,
    cleanup: async () => {
      await ops.dispose()
      restoreFetch()
      await rm(stagingDir, { recursive: true, force: true })
    },
  }
}

/** 登记"确认"入站并补全。 */
function registerConfirmation(fixture: Fixture, shownRevision: number, text = '确认', keySuffix = `${shownRevision}`): void {
  const message: ImMessage = {
    key: brandString<ImMessageKey>(`bot|chat-confirm-${keySuffix}`),
    seq: 1,
    chat: { key: CHAT, bot: 'bot-1', ref: { id: 'chat', type: 'direct' }, source: brandString<ImSourceId>('weixin') },
    sender: { id: 'user', self: false },
    content: h('message', h.text(text)),
    text,
    mentions: { self: false, all: false, users: [] },
    addressed: true,
    time: 1,
    via: 'platform',
  }
  fixture.ops.arrivals.register(SESSION, message, shownRevision).complete()
}

async function confirmOf(fixture: Fixture, revision: number, messageKey = `bot|chat-confirm-${revision}`, config: ToolsConfig = CONFIG): Promise<ConfirmOutcome> {
  return fixture.ops.confirm(
    { sessionId: SESSION, messageKey, revision, config, staging: { dir: fixture.stagingDir, ttlMs: 7_200_000 } },
    { callId: 'outer-call', signal: new AbortController().signal },
  )
}

/** 统计真实发出的上传请求数；与夹具的 TOS 假件叠加使用。 */
function countingFetch(): { count(): number; restore(): void } {
  const original = globalThis.fetch
  let uploads = 0
  globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
    uploads += 1
    return original(...args)
  }) as typeof fetch
  return { count: () => uploads, restore: () => { globalThis.fetch = original } }
}

/** 取一个槽位暂存文件的二进制与元数据路径。 */
function stagedPathsOf(fixture: Fixture, stagedId: string): { bin: string; meta: string } {
  const dir = join(fixture.stagingDir, stagedId.slice(0, 16))
  return { bin: join(dir, `${stagedId}.bin`), meta: join(dir, `${stagedId}.json`) }
}

/** 把一个会话之外的可用暂存换入槽位，模拟借用的外会话暂存标识。 */
async function installForeignStagedId(fixture: Fixture, angle: string): Promise<void> {
  const staged = await stageMedia(
    { im: { media: { readFile: async () => ({
      ref: { message: brandString<ImMessageKey>('m-foreign'), chat: brandString<ImChatKey>('weixin:bot-9|chat-9'), seq: 1, index: 1, kind: 'image', src: 'https://media.test/foreign.png', name: 'foreign.png' },
      mime: 'image/png',
      bytes: 3,
      data: new Uint8Array([7, 8, 9]),
    }) } } },
    brandString<ImChatKey>('weixin:bot-9|chat-9'), '9.1', new AbortController().signal,
    { dir: fixture.stagingDir, maxBytes: 10_485_760, ttlMs: 7_200_000, sessionId: 'another-session', index: new StagingIndex() },
  )
  const slot = fixture.ops.drafts.of(SESSION).slots.get(angle)
  assert.ok(slot !== undefined)
  slot.stagedId = staged.stagedId
}

/** 断言一次失效确认的完整行为：零上传、零创建、移除失效角度、撤展示并指出第几张。 */
function assertInvalidatedOutcome(
  label: string,
  outcome: ConfirmOutcome,
  fixture: Fixture,
  uploads: number,
  invalidAngles: readonly string[],
): void {
  assert.ok(!outcome.ok, `${label} must refuse to create`)
  assert.equal(uploads, 0, `${label} must not PUT any image`)
  assert.equal(fixture.calls.length, 0, `${label} must not call the inner create`)
  const live = fixture.ops.drafts.of(SESSION)
  assert.equal(live.slots.size, ANGLES.length - invalidAngles.length, `${label} keeps only the valid slots`)
  for (const angle of invalidAngles) {
    assert.equal(live.slots.has(angle), false, `${label} removes the invalid angle ${angle}`)
  }
  assert.equal(live.shownRevision, undefined, `${label} withdraws the shown revision`)
  // 其余有效图片的展示号保持原分配，不因失效重排。
  const validAngles = ANGLES.filter(angle => !invalidAngles.includes(angle))
  for (const [position, angle] of ANGLES.entries()) {
    const slot = live.slots.get(angle)
    if (validAngles.includes(angle)) {
      assert.ok(slot !== undefined, `${label} keeps the valid angle ${angle}`)
      assert.equal(slot.ordinal, position + 1, `${label} keeps the ordinal of ${angle}`)
    }
  }
}

test('确认按草稿记录的模板冻结创建参数：多模板下时长与提示词不回落默认版本', async () => {
  const config = validMultiVersionConfig()
  const fixture = await fixtureOf({ config, quotaBalance: 2 })
  try {
    // 草稿记录会话选择的 10 秒模板：切换、取消重置或新稿后草稿持有的版本 id。
    fixture.ops.drafts.of(SESSION).versionId = 'car-ad-10s'
    registerConfirmation(fixture, 1)
    const outcome = await confirmOf(fixture, 1, undefined, config)
    assert.ok(outcome.ok && !outcome.reused)
    assert.equal(fixture.calls.length, 1)
    const create = fixture.calls[0]
    assert.ok(create !== undefined)
    const args = create.args as { request: { duration: number; content: { type: string; text?: string }[] } }
    assert.equal(args.request.duration, 10, '冻结时长按草稿模板的 10 秒，不回落默认模板的 15 秒')
    const prompt = args.request.content.at(-1)
    assert.ok(prompt?.type === 'text' && /PROMPT-10S/u.test(prompt.text ?? ''), '提示词按草稿模板，不回落默认模板')
  } finally {
    await fixture.cleanup()
  }
})

test('草稿模板不在配置内时按模板失效拒绝：引导重新核对而非补图', async () => {
  const fixture = await fixtureOf()
  try {
    // 模板 id 指向配置中已不存在的版本：冻结规格无法按草稿模板解析。
    fixture.ops.drafts.of(SESSION).versionId = 'removed-template'
    registerConfirmation(fixture, 1)
    const outcome = await confirmOf(fixture, 1)
    assert.ok(!outcome.ok)
    assert.equal(outcome.reason, 'stale')
    assert.equal(fixture.calls.length, 0, '模板失效不上传不创建')
    assert.match(outcome.reply, /模板或生成参数已更新/u, '按模板失效引导重新核对')
    assert.ok(!outcome.reply.includes('整理结果不完整'), '不误报素材缺失引导无效补图')
  } finally {
    await fixture.cleanup()
  }
})

test('有效确认按冻结槽位上传并受理一次：W=A=B=1，生成中通知带额度', async () => {
  const fixture = await fixtureOf({ quotaBalance: 2 })
  try {
    registerConfirmation(fixture, 1)
    const outcome = await confirmOf(fixture, 1)
    assert.ok(outcome.ok && !outcome.reused)
    // 一次内层创建，参数来自冻结规格与配置。
    assert.equal(fixture.calls.length, 1)
    const create = fixture.calls[0]
    assert.ok(create !== undefined)
    assert.equal(create.name, 'mcp__yootun-agent__yootun_video_task_create')
    const args = create.args as { request: Record<string, unknown>; confirm: boolean; robotId: string; idempotencyKey: string }
    assert.equal(args.confirm, true)
    assert.equal(args.robotId, 'bot-1')
    assert.match(args.idempotencyKey, /^[0-9a-f-]{36}$/u)
    const request = args.request as { channel: string; model: string; content: unknown[]; duration: number; resolution: string; ratio: string; generate_audio: boolean; watermark: boolean }
    assert.equal(request.channel, CONFIG.generation.channel)
    assert.equal(request.model, CONFIG.generation.model)
    assert.equal(request.content.length, ANGLES.length + 1)
    // 引用图按 steps 槽位顺序；最后一条是提示词原文。
    const roles = request.content.slice(0, -1) as { role: string; image_url: { url: string } }[]
    assert.deepEqual(roles.map(block => block.role), Array.from({ length: ANGLES.length }, () => 'reference_image'))
    const last = request.content.at(-1) as { type: string; text: string }
    assert.equal(last.type, 'text')
    assert.equal(last.text, WORKFLOW.prompt)
    assert.deepEqual([request.duration, request.resolution, request.ratio, request.generate_audio, request.watermark], [15, '720p', '9:16', true, false])
    // 受理事实落账本；生成中通知由程序发送并附额度行。
    const record = fixture.ops.store.ofSession(SESSION).at(-1)
    assert.equal(record?.phase, 'accepted')
    assert.equal(record?.taskId, 'task-1')
    assert.equal(record?.quotaBalance, 2)
    assert.equal(fixture.host.texts.length, 1)
    const notice = fixture.host.texts[0]
    assert.ok(notice !== undefined)
    assert.match(JSON.stringify(notice.content), /您的作品正在生成/)
    assert.match(JSON.stringify(notice.content), /您还可以生成 2 次/)
  } finally {
    await fixture.cleanup()
  }
})

test('重复确认不创建第二次：到达已消费，W 保持 1', async () => {
  const fixture = await fixtureOf({ quotaBalance: 0 })
  try {
    registerConfirmation(fixture, 1)
    const first = await confirmOf(fixture, 1)
    assert.ok(first.ok)
    const second = await confirmOf(fixture, 1)
    assert.ok(!second.ok && second.reason === 'no_authority')
    assert.equal(fixture.calls.length, 1)
    // 额度为 0 的通知行是「最后一次」。
    assert.match(JSON.stringify(fixture.host.texts[0]?.content), /本次是最后一次生成/)
  } finally {
    await fixture.cleanup()
  }
})

test('到达时的展示版本与当前版本不一致时不付费', async () => {
  const fixture = await fixtureOf()
  try {
    // 到达时草稿是版本 1，确认时草稿已推进到版本 2。
    registerConfirmation(fixture, 1)
    fixture.ops.drafts.bump(SESSION)
    const outcome = await confirmOf(fixture, 2, 'bot|chat-confirm-1')
    assert.ok(!outcome.ok && outcome.reason === 'stale')
    assert.equal(fixture.calls.length, 0)
  } finally {
    await fixture.cleanup()
  }
})

test('身份不可解析（无微信主绑定）时拒绝创建', async () => {
  const fixture = await fixtureOf()
  try {
    const ops = fixture.ops
    const host = deliveryHostOf()
    const unbound = new WeixinVideoOps(host, {
      recordTtlMs: 3_600_000,
      maxRecordsPerSession: 8,
      wait: { minSeconds: 1, maxSeconds: 30, pollIntervalSeconds: 10, maxPolls: 36, continuationIntervalSeconds: 30, continuationMaxPolls: 6 },
      generation: CONFIG.generation,
    })
    unbound.provideFaces({ sessionRecordOf: () => ({ ...sessionRecordOf(), bindings: [{ chat: brandString<ImChatKey>('mailto:x|y'), writable: true, home: true }] }), workflowOf: () => WORKFLOW, workbenchOf: () => ({ callTool: async () => ({ structuredContent: {}, content: [] }) }), sendVideoOf: () => undefined })
    void ops
    const message: ImMessage = {
      key: brandString<ImMessageKey>('m-1'),
      seq: 1,
      chat: { key: CHAT, bot: 'bot-1', ref: { id: 'chat', type: 'direct' }, source: brandString<ImSourceId>('weixin') },
      sender: { id: 'user', self: false },
      content: h('message', h.text('确认')),
      text: '确认',
      mentions: { self: false, all: false, users: [] },
      addressed: true,
      time: 1,
      via: 'platform',
    }
    unbound.arrivals.register(SESSION, message, 1).complete()
    const draft = unbound.drafts.of(SESSION)
    for (const [position, angle] of ANGLES.entries()) {
      draft.ordinals.set(`${position + 1}.1`, position + 1)
      draft.slots.set(angle, { mediaId: `${position + 1}.1`, ordinal: position + 1, stagedId: `staged-${position}` })
    }
    unbound.drafts.markShown(SESSION, 1)
    const outcome = await unbound.confirm(
      { sessionId: SESSION, messageKey: 'm-1', revision: 1, config: CONFIG, staging: { dir: fixture.stagingDir, ttlMs: 7_200_000 } },
      { callId: 'c', signal: new AbortController().signal },
    )
    assert.ok(!outcome.ok && outcome.reason === 'identity')
    await unbound.dispose()
  } finally {
    await fixture.cleanup()
  }
})

test('明确零副作用拒绝不轮询不通知，可行动文案与原句一致', async () => {
  const fixture = await fixtureOf({
    executorResult: () => ({
      isError: true,
      error: { message: 'MEDIA_ROBOT_QUOTA_EXHAUSTED — robot quota exhausted', info: { name: 'mcp', code: 'MEDIA_ROBOT_QUOTA_EXHAUSTED' } },
      content: [],
    } as ToolExecutionResult),
  })
  try {
    registerConfirmation(fixture, 1)
    const outcome = await confirmOf(fixture, 1)
    assert.ok(!outcome.ok && outcome.reason === 'rejected')
    assert.match(outcome.reply, /您的生成次数已用完，请联系业务员增加额度。/)
    assert.equal(fixture.host.texts.length, 0)
    assert.equal(fixture.ops.store.ofSession(SESSION).at(-1)?.phase, 'rejected')
  } finally {
    await fixture.cleanup()
  }
})

test('内层调用断线按结果不明收场，停止自动写入', async () => {
  const fixture = await fixtureOf({
    executorResult: () => { throw new Error('connection reset') },
  })
  try {
    registerConfirmation(fixture, 1)
    const outcome = await confirmOf(fixture, 1)
    assert.ok(!outcome.ok && outcome.reason === 'uncertain')
    assert.match(outcome.reply, /暂时无法确认任务是否受理/)
    assert.equal(fixture.ops.store.ofSession(SESSION).at(-1)?.phase, 'uncertain')
    assert.equal(fixture.host.texts.length, 0)
  } finally {
    await fixture.cleanup()
  }
})

test('成功包缺可信 ID 按结果不明处理，不伪报受理', async () => {
  const fixture = await fixtureOf({
    executorResult: () => ({
      isError: false,
      value: { structuredContent: { kind: 'video' }, content: [] },
      content: [],
    } as ToolExecutionResult),
  })
  try {
    registerConfirmation(fixture, 1)
    const outcome = await confirmOf(fixture, 1)
    assert.ok(!outcome.ok && outcome.reason === 'uncertain')
    assert.equal(fixture.ops.store.ofSession(SESSION).at(-1)?.phase, 'uncertain')
  } finally {
    await fixture.cleanup()
  }
})

test('额度快照缺失时通知不附次数行', async () => {
  const fixture = await fixtureOf({})
  try {
    registerConfirmation(fixture, 1)
    const outcome = await confirmOf(fixture, 1)
    assert.ok(outcome.ok)
    const notice = JSON.stringify(fixture.host.texts[0]?.content)
    assert.match(notice, /您的作品正在生成/)
    assert.doesNotMatch(notice, /您还可以生成/)
  } finally {
    await fixture.cleanup()
  }
})

test('幂等冲突收场为待核对，不换键自动重发', async () => {
  const fixture = await fixtureOf({
    executorResult: () => ({
      isError: true,
      error: { message: 'IDEMPOTENCY_CONFLICT — same key different args', info: { name: 'mcp', code: 'IDEMPOTENCY_CONFLICT' } },
      content: [],
    } as ToolExecutionResult),
  })
  try {
    registerConfirmation(fixture, 1)
    const outcome = await confirmOf(fixture, 1)
    assert.ok(!outcome.ok && outcome.reason === 'idempotency')
    assert.equal(fixture.ops.store.ofSession(SESSION).at(-1)?.phase, 'uncertain')
    assert.equal(fixture.calls.length, 1)
  } finally {
    await fixture.cleanup()
  }
})

test('同一草稿的另一条真实确认返回原意图：W 保持 1，不重复上传', async () => {
  const fixture = await fixtureOf({ quotaBalance: 3 })
  try {
    registerConfirmation(fixture, 1)
    const first = await confirmOf(fixture, 1)
    assert.ok(first.ok && !first.reused)
    assert.equal(fixture.calls.length, 1)
    // 另一条真实消息确认同一版：返回原意图进度，不再上传、建单或扣额。
    registerConfirmation(fixture, 1, '确认生成', 'other-key')
    const second = await confirmOf(fixture, 1, 'bot|chat-confirm-other-key')
    assert.ok(second.ok && second.reused)
    assert.equal(second.record.operationId, first.ok ? first.record.operationId : '')
    assert.equal(fixture.calls.length, 1)
    assert.equal(fixture.ops.store.ofSession(SESSION).length, 1)
  } finally {
    await fixture.cleanup()
  }
})

test('原键原参受控补交：同键同参、无二次上传，受理后立即释放补交资格', async () => {
  let attempt = 0
  const fixture = await fixtureOf({
    // G07：受控可证环境显式声明补交证据，用户明确要求后同键同参补交一次。
    provenReplayEvidence: true,
    executorResult: () => {
      attempt += 1
      if (attempt === 1) throw new Error('connection reset')
      return {
        isError: false,
        value: {
          structuredContent: { id: 'task-9', kind: 'video', channel: 'ark', status: 'queued', created_at: '2026-12-15T00:00:00Z', idempotentReplay: false, robotId: 'bot-1' },
          content: [],
        },
        content: [],
      } as ToolExecutionResult
    },
  })
  try {
    registerConfirmation(fixture, 1)
    const first = await confirmOf(fixture, 1)
    assert.ok(!first.ok && first.reason === 'uncertain')
    const uncertain = fixture.ops.store.ofSession(SESSION).at(-1)
    assert.equal(uncertain?.phase, 'uncertain')
    const retry = await fixture.ops.retryOriginalSubmission(SESSION)
    assert.ok(retry.ok && retry.record.phase === 'accepted' && retry.record.taskId === 'task-9')
    // 两次创建调用同键同参同身份；没有第二次上传授权与 PUT。
    assert.equal(fixture.calls.length, 2)
    const [firstCall, retryCall] = fixture.calls
    assert.ok(firstCall !== undefined && retryCall !== undefined)
    assert.deepEqual(retryCall.args.request, firstCall.args.request)
    assert.equal(retryCall.args.idempotencyKey, firstCall.args.idempotencyKey)
    assert.equal(retryCall.args.robotId, firstCall.args.robotId)
    assert.equal(retryCall.args.confirm, true)
    // 受理后重放载荷立即删除：同一条记录不再可补交。
    const second = await fixture.ops.retryOriginalSubmission(SESSION)
    assert.ok(!second.ok && second.reason === 'no_target')
    assert.equal(fixture.calls.length, 2)
  } finally {
    await fixture.cleanup()
  }
})

test('补交资格不成立时不写入：窗口到期与目标不唯一都不猜', async () => {
  let now = 1_800_000_000_000
  const fixture = await fixtureOf({
    requestTtlMs: 1_000,
    now: () => now,
    executorResult: () => { throw new Error('connection reset') },
  })
  try {
    registerConfirmation(fixture, 1)
    const first = await confirmOf(fixture, 1)
    assert.ok(!first.ok && first.reason === 'uncertain')
    // 重放窗口到期：载荷已清除，不再补交。
    now += 2_000
    const expired = await fixture.ops.retryOriginalSubmission(SESSION)
    assert.ok(!expired.ok && expired.reason === 'no_target')
    assert.equal(fixture.calls.length, 1)
  } finally {
    await fixture.cleanup()
  }
})

test('补交在重放落盘后紧贴执行面前重新核对资格：任一失效不写第二次且保留原未决', async () => {
  for (const mode of ['control', 'abort', 'generation', 'disable', 'later', 'expire', 'detach'] as const) {
    let now = Date.now()
    const fixture = await fixtureOf({
      executorResult: () => { throw new Error('offline') },
      now: () => now,
      provenReplayEvidence: true,
    })
    const controller = new AbortController()
    try {
      registerConfirmation(fixture, 1)
      const first = await confirmOf(fixture, 1)
      assert.ok(!first.ok && first.reason === 'uncertain')
      const original = fixture.ops.store.ofSession(SESSION)[0]
      assert.ok(original?.phase === 'uncertain' && original.replay !== undefined)
      registerConfirmation(fixture, 1, 'retry original', 'retry')
      const claim = fixture.ops.arrivals.pending(SESSION, 'bot|chat-confirm-retry')
      assert.ok(claim !== undefined)
      fixture.ops.arrivals.consume(SESSION, 'bot|chat-confirm-retry')
      // 重放落盘（beginReplay）之后、实际调用执行面前注入资格变化。
      const start = fixture.ops.store.beginReplay.bind(fixture.ops.store)
      fixture.ops.store.beginReplay = async (operationId: string) => {
        const result = await start(operationId)
        assert.ok(result.ok)
        if (mode === 'abort') controller.abort()
        if (mode === 'generation' || mode === 'disable') {
          fixture.ops.provideFaces({
            sessionRecordOf: () => ({
              ...sessionRecordOf(),
              ...(mode === 'generation' ? { generation: 2 } : { bindings: [{ home: true, writable: false, chat: CHAT }] }),
            }),
          })
        }
        if (mode === 'later') registerConfirmation(fixture, 1, 'cancel', 'newer')
        if (mode === 'expire') now = original.replay?.until ?? now
        if (mode === 'detach') fixture.ops.detachExecutor(SESSION)
        return result
      }
      await fixture.ops.retryOriginalSubmission(SESSION, { signal: controller.signal, arrival: claim })
      const creates = fixture.calls.filter(call => call.name.endsWith('_create'))
      const latest = fixture.ops.store.of(original.operationId)
      // 任一资格失效都不写第二次，且保留原未决与补交依据，绝不改成 rejected。
      assert.equal(latest?.phase, 'uncertain', `mode=${mode} must keep the original pending phase`)
      assert.equal(creates.length, mode === 'control' ? 2 : 1, `mode=${mode} writes`)
      if (mode === 'control') {
        const [firstCall, retryCall] = creates
        assert.ok(firstCall !== undefined && retryCall !== undefined)
        assert.deepEqual(JSON.parse(JSON.stringify(retryCall.args)), JSON.parse(JSON.stringify(firstCall.args)))
      }
      if (mode !== 'control') {
        assert.ok(latest?.replay !== undefined, `mode=${mode} keeps the replay payload`)
      }
    } finally {
      await fixture.cleanup()
    }
  }
})

test('进度回答等待一次实际查询后按最新事实投影，且不发起第二次查询', async () => {
  let terminal = false
  const taskGetOf = (): ToolExecutionResult => ({
    isError: false,
    value: {
      structuredContent: terminal
        ? { id: 'task-1', kind: 'video', robotId: 'bot-1', status: 'succeeded', outputs: [{ type: 'video', url: 'https://media.example.test/film.mp4', expires_at: null }] }
        : { id: 'task-1', kind: 'video', robotId: 'bot-1', status: 'running' },
      content: [],
    },
    content: [],
  })
  // 文件发送按成功回执结算：本测试只验证查询合并语义，不引入发送失败后的
  // 兜底复查（那会多一次只读查询）。
  const fixture = await fixtureOf({ taskGetResult: () => taskGetOf(), sendVideoReceipt: { status: 'confirmed' } })
  try {
    registerConfirmation(fixture, 1)
    const outcome = await confirmOf(fixture, 1)
    assert.ok(outcome.ok)
    const getsBefore = fixture.calls.filter(call => call.name.endsWith('_task_get')).length
    // 同步口径不变：不发起读请求，按账本现状回答仍在生成。
    const before = fixture.ops.progressOf(SESSION, Date.now())
    assert.match(before, /正在生成/u)
    assert.equal(fixture.calls.filter(call => call.name.endsWith('_task_get')).length, getsBefore)
    terminal = true
    // 异步口径：恰好一次实际查询并等待结算后，按查询后的最新事实投影；文件已
    // 确认送达时进度区分交付事实，按已送达收尾句回答。
    const after = await fixture.ops.progressAfterPoll(SESSION, Date.now())
    assert.equal(fixture.calls.filter(call => call.name.endsWith('_task_get')).length, getsBefore + 1)
    assert.match(after, /请查收上方的视频文件/u)
    // 已终态的意图不再有查询资格：重问不产生第二次读请求。
    const again = await fixture.ops.progressAfterPoll(SESSION, Date.now())
    assert.equal(fixture.calls.filter(call => call.name.endsWith('_task_get')).length, getsBefore + 1)
    assert.match(again, /请查收上方的视频文件/u)
  } finally {
    await fixture.cleanup()
  }
})

test('终态交付发送期间会话换代后不再补寄收尾、链接或说明', async () => {
  const session = sessionRecordOf()
  // 内存持久化面：sending 分件落盘必须经过操作账本，换代钩子才能挂在写回上。
  const rows = new Map<string, OperationRecord>()
  const fixture = await fixtureOf({
    persister: {
      loadAll: async () => [...rows.values()],
      put: async record => { rows.set(record.operationId, structuredClone(record)) },
      remove: async id => { rows.delete(id) },
    },
    taskGetResult: () => ({
      isError: false,
      value: {
        structuredContent: { id: 'task-1', kind: 'video', robotId: 'bot-1', status: 'succeeded', outputs: [{ type: 'video', url: 'https://media.example.test/film.mp4', expires_at: null }] },
        content: [],
      },
      content: [],
    }),
  })
  try {
    registerConfirmation(fixture, 1)
    const outcome = await confirmOf(fixture, 1)
    assert.ok(outcome.ok)
    // 受理通知已占一条发送；终态交付不得再新增任何文本。
    const textsBefore = fixture.host.texts.length
    const record = fixture.ops.store.ofSession(SESSION)[0]
    assert.ok(record?.taskId === 'task-1')
    const marked = await fixture.ops.store.mutate(record.operationId, ['accepted'], current => ({
      ...current,
      wait: { ...current.wait, status: 'terminal' as const, terminal: { status: 'succeeded' as const } },
    }))
    assert.ok(marked.ok)
    // `video_file` 分件的 sending 落盘（发送前最后写回）期间会话换代。
    const change = fixture.ops.store.mutate.bind(fixture.ops.store)
    fixture.ops.store.mutate = async (...args: Parameters<typeof change>) => {
      const result = await change(...args)
      if (result.ok && result.record.parts.some(part => part.kind === 'video_file' && part.state === 'sending')) session.generation += 1
      return result
    }
    let sentCount = 0
    fixture.ops.provideFaces({
      sessionRecordOf: id => ({ ...session, sessionId: brandString<SessionId>(id) }),
      sendVideoOf: () => async () => {
        sentCount += 1
        return { status: 'confirmed' }
      },
    })
    // 重新登记执行面触发终态续跑交付；再次创建属于违规，直接抛错暴露。
    fixture.ops.attachExecutor(SESSION, {
      execute: async (_callId, toolName) => {
        if (toolName === INNER_GET_TOOL) return {
          isError: false,
          value: {
            structuredContent: { id: 'task-1', kind: 'video', robotId: 'bot-1', status: 'succeeded', outputs: [{ type: 'video', url: 'https://media.example.test/film.mp4', expires_at: null }] },
            content: [],
          },
          content: [],
        } as ToolExecutionResult
        throw new Error('unexpected inner create after generation change')
      },
    })
    for (let round = 0; round < 6; round += 1) await new Promise(resolve => setImmediate(resolve))
    const part = fixture.ops.store.of(record.operationId)?.parts.find(item => item.kind === 'video_file')
    // 文件没有发出，也没有任何收尾、链接或说明文本补寄给已换代的目标。
    assert.equal(sentCount, 0)
    assert.equal(fixture.host.texts.length, textsBefore)
    assert.equal(part?.state, 'failed')
  } finally {
    await fixture.cleanup()
  }
})

test('补发原视频不猜目标：唯一时直发，多个时要求指明，指明后只补目标', async () => {
  const succeededView = (): ToolExecutionResult => ({
    isError: false,
    value: {
      structuredContent: {
        id: 'task-1', kind: 'video', robotId: 'bot-1', status: 'succeeded',
        outputs: [{ type: 'last_frame', url: 'https://media.example.test/cover.jpg', expires_at: null }, { type: 'video', url: 'https://media.example.test/video.mp4', expires_at: '2027-01-15T00:00:00Z' }],
      },
      content: [],
    },
    content: [],
  } as ToolExecutionResult)
  const fixture = await fixtureOf({ taskIdOf: index => `task-${index}`, taskGetResult: succeededView, sendVideoReceipt: { status: 'confirmed' } })
  try {
    registerConfirmation(fixture, 1)
    const first = await confirmOf(fixture, 1)
    assert.ok(first.ok)
    const record = first.ok ? first.record : undefined
    assert.ok(record !== undefined)
    // 已受理任务先推进到成功终态。
    const settled = await fixture.ops.store.mutate(record.operationId, ['accepted'], current => ({
      ...current,
      wait: { ...current.wait, status: 'terminal', terminal: { status: 'succeeded' } },
    }))
    assert.ok(settled.ok)
    const only = await fixture.ops.resendOriginal(SESSION)
    assert.ok(only.sent)
    assert.equal(fixture.files.length, 1)
    assert.equal(fixture.files[0]?.url, 'https://media.example.test/video.mp4')
    // 再明确补一次：新尝试号，不是重放。
    const again = await fixture.ops.resendOriginal(SESSION)
    assert.ok(again.sent)
    assert.equal(fixture.files.length, 2)
  } finally {
    await fixture.cleanup()
  }
})

test('已生成任务不唯一时补发不默选；指明目标只补那一条', async () => {
  const succeededView = (taskId: string): (() => ToolExecutionResult) => () => ({
    isError: false,
    value: {
      structuredContent: {
        id: taskId, kind: 'video', robotId: 'bot-1', status: 'succeeded',
        outputs: [{ type: 'video', url: `https://media.example.test/${taskId}.mp4`, expires_at: null }],
      },
      content: [],
    },
    content: [],
  } as ToolExecutionResult)
  const fixture = await fixtureOf({
    taskIdOf: index => `task-${index}`,
    taskGetResult: succeededView('task-2'),
    sendVideoReceipt: { status: 'confirmed' },
  })
  try {
    registerConfirmation(fixture, 1)
    const first = await confirmOf(fixture, 1)
    assert.ok(first.ok)
    const recordA = first.ok ? first.record : undefined
    assert.ok(recordA !== undefined)
    // 第二条独立意图：新展示版本与新消息键。
    fixture.ops.drafts.bump(SESSION)
    fixture.ops.drafts.markShown(SESSION, 2)
    registerConfirmation(fixture, 2, '确认', 'r2')
    const second = await confirmOf(fixture, 2, 'bot|chat-confirm-r2')
    assert.ok(second.ok && !second.reused)
    const recordB = second.ok ? second.record : undefined
    assert.ok(recordB !== undefined)
    for (const record of [recordA, recordB]) {
      const settled = await fixture.ops.store.mutate(record.operationId, ['accepted'], current => ({
        ...current,
        wait: { ...current.wait, status: 'terminal', terminal: { status: 'succeeded' } },
      }))
      assert.ok(settled.ok)
    }
    const ambiguous = await fixture.ops.resendOriginal(SESSION)
    assert.ok(!ambiguous.sent)
    assert.match(ambiguous.reply, /请先说明要补发哪一条/)
    assert.equal(fixture.files.length, 0)
    // 指明目标只补那一条；跨会话目标被拒绝。
    const picked = await fixture.ops.resendOriginal(SESSION, recordB.operationId)
    assert.ok(picked.sent)
    assert.equal(fixture.files.length, 1)
    const foreign = await fixture.ops.resendOriginal(SESSION, 'not-a-record')
    assert.ok(!foreign.sent)
    assert.equal(fixture.files.length, 1)
  } finally {
    await fixture.cleanup()
  }
})

test('归档去敏后的同版确认返回待核对口径，不再创建', async () => {
  let now = 1_800_000_000_000
  const fixture = await fixtureOf({
    now: () => now,
    executorResult: () => { throw new Error('connection reset') },
  })
  try {
    registerConfirmation(fixture, 1)
    const first = await confirmOf(fixture, 1)
    assert.ok(!first.ok && first.reason === 'uncertain')
    now += 3_700_000
    await fixture.ops.store.sweep()
    const archived = fixture.ops.store.ofSession(SESSION)[0]
    assert.ok(archived !== undefined && archived.archivedAt !== undefined)
    registerConfirmation(fixture, 1, '确认', 'again')
    const second = await confirmOf(fixture, 1, 'bot|chat-confirm-again')
    // 归档的原意图仍阻塞同版重复确认，并按待核对口径回答。
    assert.ok(second.ok && second.reused)
    assert.match(second.reply, /暂时无法确认任务是否受理/)
    assert.equal(fixture.calls.length, 1)
  } finally {
    await fixture.cleanup()
  }
})

/** 挂起首次外发 PUT 的 fetch 替身：请求进入即挂起，放行后交给原有替身链。 */
function suspendFetch(): { entered: Promise<void>; resume: () => void; restore: () => void } {
  const original = globalThis.fetch
  const entered = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
    entered.resolve()
    await resume.promise
    return original(...args)
  }) as typeof fetch
  return {
    entered: entered.promise,
    resume: () => resume.resolve(),
    restore: () => { globalThis.fetch = original },
  }
}

/** 用挂起的上传发一次确认；在首个 PUT 进入时返回未决的确认与挂起句柄。 */
async function confirmWithSuspendedUpload(
  fixture: Fixture,
  callId: string,
  signal: AbortSignal,
  stagingIndex?: StagingIndex,
): Promise<{ work: Promise<ConfirmOutcome>; gate: ReturnType<typeof suspendFetch> }> {
  const gate = suspendFetch()
  const work = fixture.ops.confirm(
    {
      sessionId: SESSION,
      messageKey: 'bot|chat-confirm-1',
      revision: 1,
      config: CONFIG,
      staging: { dir: fixture.stagingDir, ttlMs: 7_200_000, ...(stagingIndex === undefined ? {} : { index: stagingIndex }) },
    },
    { callId, signal },
  )
  await gate.entered
  return { work, gate }
}

test('上传至派发前草稿版本推进时不派发：无创建调用且资格释放可重新确认', async () => {
  const fixture = await fixtureOf()
  let gate: ReturnType<typeof suspendFetch> | undefined
  try {
    registerConfirmation(fixture, 1)
    const suspended = await confirmWithSuspendedUpload(fixture, 'outer-gate-revision', new AbortController().signal)
    gate = suspended.gate
    fixture.ops.drafts.bump(SESSION)
    gate.resume()
    const outcome = await suspended.work
    assert.ok(!outcome.ok)
    assert.equal(fixture.calls.length, 0)
    const record = fixture.ops.store.ofSession(SESSION)[0]
    assert.equal(record?.phase, 'rejected')
    assert.equal(record?.stopReason, 'revision_advanced')
    // 本次确知未派发：新版本重新展示并确认后可正常受理。
    fixture.ops.drafts.markShown(SESSION, 2)
    registerConfirmation(fixture, 2, '确认', 'after-bump')
    const again = await confirmOf(fixture, 2, 'bot|chat-confirm-after-bump')
    assert.ok(again.ok && !again.reused)
    assert.equal(fixture.calls.length, 1)
  } finally {
    gate?.restore()
    await fixture.cleanup()
  }
})

test('上传至派发前出现更新入站时先停派发', async () => {
  const fixture = await fixtureOf()
  let gate: ReturnType<typeof suspendFetch> | undefined
  try {
    registerConfirmation(fixture, 1)
    const suspended = await confirmWithSuspendedUpload(fixture, 'outer-gate-inbound', new AbortController().signal)
    gate = suspended.gate
    registerConfirmation(fixture, 1, '算了，换张图', 'later')
    gate.resume()
    const outcome = await suspended.work
    assert.ok(!outcome.ok)
    assert.equal(fixture.calls.length, 0)
    const record = fixture.ops.store.ofSession(SESSION)[0]
    assert.equal(record?.phase, 'rejected')
    assert.equal(record?.stopReason, 'new_inbound')
  } finally {
    gate?.restore()
    await fixture.cleanup()
  }
})

test('上传至派发前主聊天失去写权限或会话换代时不派发', async () => {
  const cases = [
    { label: 'home-not-writable', stopReason: 'home_chat_changed', recordOf: () => ({ ...sessionRecordOf(), bindings: [{ chat: CHAT, writable: false, home: true }] }) },
    { label: 'generation-advanced', stopReason: 'generation_changed', recordOf: () => ({ ...sessionRecordOf(), generation: 2 }) },
  ]
  for (const item of cases) {
    const fixture = await fixtureOf()
    let gate: ReturnType<typeof suspendFetch> | undefined
    try {
      registerConfirmation(fixture, 1)
      const suspended = await confirmWithSuspendedUpload(fixture, `outer-gate-${item.label}`, new AbortController().signal)
      gate = suspended.gate
      fixture.ops.provideFaces({ sessionRecordOf: item.recordOf })
      gate.resume()
      const outcome = await suspended.work
      assert.ok(!outcome.ok && outcome.reason === 'identity', `${item.label} should refuse on identity`)
      assert.equal(fixture.calls.length, 0)
      const record = fixture.ops.store.ofSession(SESSION)[0]
      assert.equal(record?.phase, 'rejected')
      assert.equal(record?.stopReason, item.stopReason)
    } finally {
      gate?.restore()
      await fixture.cleanup()
    }
  }
})

test('派发前执行信号取消时不派发：无创建调用且资格释放', async () => {
  const fixture = await fixtureOf()
  const controller = new AbortController()
  let gate: ReturnType<typeof suspendFetch> | undefined
  try {
    registerConfirmation(fixture, 1)
    const suspended = await confirmWithSuspendedUpload(fixture, 'outer-gate-abort', controller.signal)
    gate = suspended.gate
    controller.abort()
    gate.resume()
    const outcome = await suspended.work
    assert.ok(!outcome.ok)
    assert.equal(fixture.calls.length, 0)
    assert.equal(fixture.ops.store.ofSession(SESSION)[0]?.phase, 'rejected')
  } finally {
    gate?.restore()
    await fixture.cleanup()
  }
})

test('确认期间修改传入配置不改变创建参数：通道与模型在首次等待前按值冻结', async () => {
  for (const field of ['model', 'channel'] as const) {
    for (const boundary of ['claimed', 'uploading', 'first-put', 'prepared'] as const) {
      const config: ToolsConfig = validConfig()
      const original = { ...config.generation }
      let changed = false
      const change = (phase: string): void => {
        if (changed || phase !== boundary) return
        changed = true
        config.generation[field] = `another-${field}`
      }
      const fixture = await fixtureOf({
        persister: {
          loadAll: async () => [],
          remove: async () => {},
          put: async record => { change(record.phase) },
        },
      })
      const put = globalThis.fetch
      globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
        change('first-put')
        return put(...args)
      }) as typeof fetch
      try {
        registerConfirmation(fixture, 1)
        const outcome = await fixture.ops.confirm(
          { sessionId: SESSION, messageKey: 'bot|chat-confirm-1', revision: 1, config, staging: { dir: fixture.stagingDir, ttlMs: 7_200_000 } },
          { callId: 'outer-frozen-input', signal: new AbortController().signal },
        )
        assert.ok(outcome.ok, `${boundary} 落盘时改 ${field} 不影响受理`)
        assert.equal(fixture.calls.length, 1, `${boundary} 落盘时改 ${field} 仍只创建一次`)
        const request = fixture.calls[0]?.args.request as { channel: string; model: string }
        assert.equal(request.channel, original.channel, `${boundary} 落盘时改 ${field}：通道用原值`)
        assert.equal(request.model, original.model, `${boundary} 落盘时改 ${field}：模型用原值`)
      } finally {
        await fixture.cleanup()
      }
    }
  }
})

test('框架包装码、超时与未知错误按结果不明收场，不当作明确拒绝', async () => {
  const cases = [
    { label: 'internal', code: 'INTERNAL_ERROR', message: 'synthetic' },
    { label: 'timeout', code: 'workbench_call_timeout', message: 'synthetic' },
    { label: 'wrapped-media-text', code: 'MCP_TOOL_ERROR', message: 'synthetic text MEDIA_ROBOT_QUOTA_EXHAUSTED' },
  ]
  for (const item of cases) {
    const fixture = await fixtureOf({
      executorResult: () => ({
        isError: true,
        error: { message: item.message, info: { name: 'mcp', code: item.code } },
        content: [],
      } as ToolExecutionResult),
    })
    try {
      registerConfirmation(fixture, 1)
      const outcome = await confirmOf(fixture, 1)
      assert.ok(!outcome.ok && outcome.reason === 'uncertain', `${item.label} should stay uncertain`)
      assert.match(outcome.reply, /可能已占用生成次数/)
      assert.equal(fixture.ops.store.ofSession(SESSION)[0]?.phase, 'uncertain')
      assert.equal(fixture.calls.length, 1)
    } finally {
      await fixture.cleanup()
    }
  }
})

test('幂等冲突、处理中与结果未知都清除补交载荷：不再自动补交', async () => {
  for (const code of ['IDEMPOTENCY_CONFLICT', 'IDEMPOTENCY_IN_PROGRESS', 'IDEMPOTENCY_OUTCOME_UNKNOWN']) {
    const fixture = await fixtureOf({
      executorResult: () => ({
        isError: true,
        error: { message: `${code} — synthetic`, info: { name: 'mcp', code } },
        content: [],
      } as ToolExecutionResult),
    })
    try {
      registerConfirmation(fixture, 1)
      const outcome = await confirmOf(fixture, 1)
      assert.ok(!outcome.ok && outcome.reason === 'idempotency')
      assert.equal(fixture.ops.store.ofSession(SESSION)[0]?.phase, 'uncertain')
      // T 已应答过这个键：补交载荷清除，不再换一次在途补交，也不换键重发。
      const retry = await fixture.ops.retryOriginalSubmission(SESSION)
      assert.ok(!retry.ok && retry.reason === 'no_target')
      assert.equal(fixture.calls.length, 1)
    } finally {
      await fixture.cleanup()
    }
  }
})

test('资格不成立时不消费确认消息：补齐展示后同一消息仍可确认', async () => {
  const fixture = await fixtureOf({ quotaBalance: 1 })
  try {
    // 展示回执尚未记到当前版本：这条确认现在无资格，也不应烧掉这条真实入站。
    fixture.ops.drafts.bump(SESSION)
    registerConfirmation(fixture, 2, '确认', 'v2')
    const early = await confirmOf(fixture, 2, 'bot|chat-confirm-v2')
    assert.ok(!early.ok && early.reason === 'not_shown')
    assert.equal(fixture.calls.length, 0)
    // 汇总展示补齐后，同一条消息一次性消费并正常受理。
    fixture.ops.drafts.markShown(SESSION, 2)
    const settled = await confirmOf(fixture, 2, 'bot|chat-confirm-v2')
    assert.ok(settled.ok && !settled.reused)
    assert.equal(fixture.calls.length, 1)
  } finally {
    await fixture.cleanup()
  }
})

test('确认时一张图片无法解码，保留其他角度且整批不授权、不上传、不创建', async () => {
  let authorizations = 0
  const fixture = await fixtureOf({ invalidImageAngle: 'front', onAuthorize: () => { authorizations += 1 } })
  const counter = countingFetch()
  try {
    registerConfirmation(fixture, 1)
    const outcome = await confirmOf(fixture, 1)
    assertInvalidatedOutcome('invalid image', outcome, fixture, counter.count(), ['front'])
    assert.equal(authorizations, 0)
    assert.equal(counter.count(), 0)
    assert.equal(fixture.calls.length, 0)
    assert.match(outcome.reply, /您发的第 2 张/u)
  } finally {
    counter.restore()
    await fixture.cleanup()
  }
})

test('确认前素材失效：移除仍匹配的失效角度并撤展示，指出第几张，不上传不创建', async () => {
  const cases: { label: string; prepare: (fixture: Awaited<ReturnType<typeof fixtureOf>>) => Promise<void> }[] = [
    {
      label: 'missing',
      prepare: async fixture => {
        const slot = fixture.ops.drafts.of(SESSION).slots.get('front')
        assert.ok(slot !== undefined)
        await rm(stagedPathsOf(fixture, slot.stagedId).bin)
      },
    },
    {
      label: 'expired',
      prepare: async fixture => {
        const slot = fixture.ops.drafts.of(SESSION).slots.get('front')
        assert.ok(slot !== undefined)
        const { meta } = stagedPathsOf(fixture, slot.stagedId)
        const parsed = JSON.parse(await readFileFixture(meta, 'utf8')) as { createdAt: number }
        await writeFileFixture(meta, `${JSON.stringify({ ...parsed, createdAt: 1 })}\n`, 'utf8')
      },
    },
    {
      label: 'corrupted',
      prepare: async fixture => {
        const slot = fixture.ops.drafts.of(SESSION).slots.get('front')
        assert.ok(slot !== undefined)
        // 同长度替换字节：大小核对通过，只有内容摘要能识破。
        await writeFileFixture(stagedPathsOf(fixture, slot.stagedId).bin, new Uint8Array(SAMPLE_IMAGE.byteLength).fill(9))
      },
    },
    {
      label: 'wrong-media',
      prepare: async fixture => {
        // 同会话错引用：front 槽位借用本会话 side 图的有效暂存标识。
        const draft = fixture.ops.drafts.of(SESSION)
        const front = draft.slots.get('front')
        const side = draft.slots.get('side')
        assert.ok(front !== undefined && side !== undefined)
        front.stagedId = side.stagedId
      },
    },
    {
      label: 'foreign-session',
      prepare: fixture => installForeignStagedId(fixture, 'front'),
    },
  ]
  for (const item of cases) {
    const fixture = await fixtureOf()
    const counter = countingFetch()
    try {
      await item.prepare(fixture)
      registerConfirmation(fixture, 1)
      const outcome = await confirmOf(fixture, 1)
      assertInvalidatedOutcome(item.label, outcome, fixture, counter.count(), ['front'])
      assert.match(outcome.reply, /车头|图2/u, `${item.label} must name the angle`)
      assert.match(outcome.reply, /您发的第 2 张/u, `${item.label} must name the ordinal`)
      assert.match(outcome.reply, /重新发送/u, `${item.label} must ask for a resend`)
    } finally {
      counter.restore()
      await fixture.cleanup()
    }
  }
})

test('两个角度同时失效：只移除仍匹配的失效角度，保留其余并逐一指出', async () => {
  const fixture = await fixtureOf()
  const counter = countingFetch()
  try {
    const slot = fixture.ops.drafts.of(SESSION).slots.get('front')
    assert.ok(slot !== undefined)
    await rm(stagedPathsOf(fixture, slot.stagedId).bin)
    await installForeignStagedId(fixture, 'side')
    registerConfirmation(fixture, 1)
    const outcome = await confirmOf(fixture, 1)
    assertInvalidatedOutcome('two-invalid', outcome, fixture, counter.count(), ['front', 'side'])
    assert.match(outcome.reply, /车头|图2/u)
    assert.match(outcome.reply, /您发的第 2 张/u)
    assert.match(outcome.reply, /侧面|图3/u)
    assert.match(outcome.reply, /您发的第 3 张/u)
  } finally {
    counter.restore()
    await fixture.cleanup()
  }
})

test('上传传输失败不撤有效素材：槽位与展示资格保留，可稍后重试', async () => {
  const fixture = await fixtureOf()
  const original = globalThis.fetch
  const failing = async (): Promise<Response> => { throw new Error('local transport unavailable') }
  globalThis.fetch = failing as typeof fetch
  const counter = countingFetch()
  try {
    registerConfirmation(fixture, 1)
    const outcome = await confirmOf(fixture, 1)
    assert.ok(!outcome.ok)
    assert.equal(counter.count(), 3, 'transport retries follow the existing attempt cap')
    assert.equal(fixture.calls.length, 0)
    const live = fixture.ops.drafts.of(SESSION)
    assert.equal(live.slots.size, ANGLES.length)
    assert.equal(live.shownRevision, 1)
    assert.match(outcome.reply, /图片上传失败/u)
  } finally {
    counter.restore()
    globalThis.fetch = original
    await fixture.cleanup()
  }
})

test('上传前冻结所选已被替换：不删除新图不撤展示，按资格失效收场', async () => {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let firstPut = true
  const persister: OperationPersister = {
    loadAll: async () => [],
    put: async () => {
      if (!firstPut) return
      firstPut = false
      entered.resolve()
      await release.promise
    },
    remove: async () => {},
  }
  const fixture = await fixtureOf({ persister })
  const counter = countingFetch()
  try {
    registerConfirmation(fixture, 1)
    const work = confirmOf(fixture, 1)
    await entered.promise
    // 占用落盘期间用户替换了 front 槽位的图：新图是当前草稿的事实，旧失效
    // 结果不得删除它。
    const replacement = await stageMedia(
      { im: { media: { readFile: async () => ({
        ref: { message: brandString<ImMessageKey>('m-6'), chat: CHAT, seq: 6, index: 1, kind: 'image', src: 'https://media.test/6.png', name: '6.png' },
        mime: 'image/png',
        bytes: 3,
        data: new Uint8Array([4, 5, 6]),
      }) } } },
      CHAT, '2.1', new AbortController().signal,
      { dir: fixture.stagingDir, maxBytes: 10_485_760, ttlMs: 7_200_000, sessionId: SESSION, index: new StagingIndex() },
    )
    const draft = fixture.ops.drafts.of(SESSION)
    const front = draft.slots.get('front')
    assert.ok(front !== undefined)
    front.stagedId = replacement.stagedId
    release.resolve()
    const outcome = await work
    assert.ok(!outcome.ok)
    assert.equal(outcome.reason, 'stale')
    assert.equal(counter.count(), 0, 'replaced selection must not PUT')
    assert.equal(fixture.calls.length, 0, 'replaced selection must not create')
    const live = fixture.ops.drafts.of(SESSION)
    assert.equal(live.slots.get('front')?.stagedId, replacement.stagedId, 'the replacement image must survive')
    assert.equal(live.slots.size, ANGLES.length)
    assert.equal(live.shownRevision, 1, 'the untouched draft keeps its shown revision')
  } finally {
    counter.restore()
    await fixture.cleanup()
  }
})

test('确认上传期间占用暂存引用，结束对称释放', async () => {
  const fixture = await fixtureOf()
  const index = new StagingIndex()
  let gate: ReturnType<typeof suspendFetch> | undefined
  try {
    registerConfirmation(fixture, 1)
    const suspended = await confirmWithSuspendedUpload(fixture, 'outer-staging-occupy', new AbortController().signal, index)
    gate = suspended.gate
    const occupiedDuringUpload = fixture.stagedIds.every(stagedId => index.occupied(stagedId))
    gate.resume()
    const outcome = await suspended.work
    assert.ok(outcome.ok)
    assert.ok(occupiedDuringUpload, 'all staged ids should be occupied during upload')
    assert.ok(fixture.stagedIds.every(stagedId => !index.occupied(stagedId)), 'occupancy released after upload settles')
  } finally {
    gate?.restore()
    await fixture.cleanup()
  }
})

test('上传失败同样对称释放暂存占用', async () => {
  const fixture = await fixtureOf()
  const index = new StagingIndex()
  const original = globalThis.fetch
  globalThis.fetch = (async (): Promise<Response> => new Response(null, { status: 500 })) as typeof fetch
  fixture.ops.provideFaces({ uploadOptionsOf: () => ({ maxAttempts: 1, retryDelayMs: 0 }) })
  try {
    registerConfirmation(fixture, 1)
    const outcome = await fixture.ops.confirm(
      { sessionId: SESSION, messageKey: 'bot|chat-confirm-1', revision: 1, config: CONFIG, staging: { dir: fixture.stagingDir, ttlMs: 7_200_000, index } },
      { callId: 'outer-staging-failed', signal: new AbortController().signal },
    )
    assert.ok(!outcome.ok && outcome.reason === 'upload')
    assert.ok(fixture.stagedIds.every(stagedId => !index.occupied(stagedId)))
    assert.equal(fixture.calls.length, 0)
  } finally {
    globalThis.fetch = original
    await fixture.cleanup()
  }
})

test('无受理 ID 的未决提交在进度里如实提示可能已占用', async () => {
  const fixture = await fixtureOf({ executorResult: () => { throw new Error('connection reset') } })
  try {
    registerConfirmation(fixture, 1)
    const outcome = await confirmOf(fixture, 1)
    assert.ok(!outcome.ok && outcome.reason === 'uncertain')
    const reply = fixture.ops.progressOf(SESSION, Date.now())
    assert.match(reply, /可能已占用生成次数/)
    assert.notEqual(reply, '目前没有正在进行的视频任务。')
  } finally {
    await fixture.cleanup()
  }
})

/** 在 dispatching 落盘之后注入变化：覆盖后到入站、版本推进、身份变化与取消。 */
function hookAfterDispatching(
  fixture: Fixture,
  prepare: (fixture: Fixture, controller: AbortController) => void,
  controller: AbortController,
): void {
  const mutate = fixture.ops.store.mutate.bind(fixture.ops.store)
  fixture.ops.store.mutate = async (operationId, expected, apply) => {
    const result = await mutate(operationId, expected, apply)
    if (result.ok && result.record.phase === 'dispatching') prepare(fixture, controller)
    return result
  }
}

test('dispatching 落盘后、内层调用前复核后到变化：不派发且资格释放', async () => {
  const cases = [
    { label: 'new-inbound', stopReason: 'new_inbound', prepare: (fixture: Fixture) => registerConfirmation(fixture, 1, '先等等', 'later') },
    { label: 'revision-advanced', stopReason: 'revision_advanced', prepare: (fixture: Fixture) => { fixture.ops.drafts.bump(SESSION) } },
    { label: 'home-not-writable', stopReason: 'home_chat_changed', prepare: (fixture: Fixture) => fixture.ops.provideFaces({ sessionRecordOf: () => ({ ...sessionRecordOf(), bindings: [{ chat: CHAT, writable: false, home: true }] }) }) },
    { label: 'generation-advanced', stopReason: 'generation_changed', prepare: (fixture: Fixture) => fixture.ops.provideFaces({ sessionRecordOf: () => ({ ...sessionRecordOf(), generation: 2 }) }) },
    { label: 'aborted', stopReason: 'aborted_before_dispatch', prepare: (_fixture: Fixture, controller: AbortController) => controller.abort() },
  ]
  for (const item of cases) {
    const fixture = await fixtureOf()
    const controller = new AbortController()
    try {
      hookAfterDispatching(fixture, item.prepare, controller)
      registerConfirmation(fixture, 1)
      const outcome = await fixture.ops.confirm(
        { sessionId: SESSION, messageKey: 'bot|chat-confirm-1', revision: 1, config: CONFIG, staging: { dir: fixture.stagingDir, ttlMs: 7_200_000 } },
        { callId: 'outer-last-gate', signal: controller.signal },
      )
      assert.ok(!outcome.ok, `${item.label} should refuse to dispatch`)
      assert.equal(fixture.calls.length, 0, `${item.label} must not call create after dispatching`)
      const record = fixture.ops.store.ofSession(SESSION)[0]
      assert.equal(record?.phase, 'rejected', `${item.label} should release eligibility`)
      assert.equal(record?.stopReason, item.stopReason)
    } finally {
      await fixture.cleanup()
    }
  }
})

test('缺可核实补交证据时默认不得补交：受理不明的原提交只提示人工核对', async () => {
  const fixture = await fixtureOf({ executorResult: () => { throw new Error('connection reset') } })
  try {
    registerConfirmation(fixture, 1)
    const first = await confirmOf(fixture, 1)
    assert.ok(!first.ok && first.reason === 'uncertain')
    // T 收据重放窗与素材地址寿命均无可核实证据：默认不发第二次创建。
    const retry = await fixture.ops.retryOriginalSubmission(SESSION)
    assert.ok(!retry.ok && retry.reason === 'not_replayable')
    assert.match(retry.reply, /人工核对/)
    assert.equal(fixture.calls.length, 1)
  } finally {
    await fixture.cleanup()
  }
})

test('取消后不得补交：中止信号使重试资格失效', async () => {
  const fixture = await fixtureOf({
    provenReplayEvidence: true,
    executorResult: () => { throw new Error('connection reset') },
  })
  try {
    registerConfirmation(fixture, 1)
    const first = await confirmOf(fixture, 1)
    assert.ok(!first.ok && first.reason === 'uncertain')
    const controller = new AbortController()
    controller.abort()
    const retry = await fixture.ops.retryOriginalSubmission(SESSION, { signal: controller.signal })
    assert.ok(!retry.ok && retry.reason === 'not_replayable')
    assert.equal(fixture.calls.length, 1)
  } finally {
    await fixture.cleanup()
  }
})

test('受理回执首写失败优先补存：暂态失败后受理与任务 id 落盘', async () => {
  const fixture = await fixtureOf({ quotaBalance: 1 })
  let transient = true
  const mutate = fixture.ops.store.mutate.bind(fixture.ops.store)
  fixture.ops.store.mutate = async (operationId, expected, apply) => {
    const current = fixture.ops.store.of(operationId)
    if (transient && current !== undefined && expected.includes('dispatching') && current.phase === 'dispatching' && apply(current).phase === 'accepted') {
      transient = false
      return { ok: false as const, reason: 'persist_failed' as const }
    }
    return mutate(operationId, expected, apply)
  }
  try {
    registerConfirmation(fixture, 1)
    const outcome = await confirmOf(fixture, 1)
    assert.ok(outcome.ok && !outcome.reused)
    const record = fixture.ops.store.ofSession(SESSION).at(-1)
    assert.equal(record?.phase, 'accepted')
    assert.equal(record?.taskId, 'task-1')
    assert.equal(fixture.calls.length, 1)
  } finally {
    await fixture.cleanup()
  }
})

test('受理回执持续写失败停止创建：账本停用且不再允许补交', async () => {
  const fixture = await fixtureOf()
  const mutate = fixture.ops.store.mutate.bind(fixture.ops.store)
  fixture.ops.store.mutate = async (operationId, expected, apply) => {
    const current = fixture.ops.store.of(operationId)
    if (current !== undefined && expected.includes('dispatching') && current.phase === 'dispatching' && apply(current).phase === 'accepted') {
      return { ok: false as const, reason: 'persist_failed' as const }
    }
    return mutate(operationId, expected, apply)
  }
  try {
    registerConfirmation(fixture, 1)
    const outcome = await confirmOf(fixture, 1)
    assert.ok(!outcome.ok && outcome.reason === 'storage')
    assert.match(outcome.reply, /可能已占用生成次数/)
    assert.equal(fixture.ops.ready, false)
    // 停止创建后：新确认与补交都被拒绝，且没有第二次创建调用。
    registerConfirmation(fixture, 1, '确认', 'after-failure')
    const again = await fixture.ops.confirm(
      { sessionId: SESSION, messageKey: 'bot|chat-confirm-after-failure', revision: 1, config: CONFIG, staging: { dir: fixture.stagingDir, ttlMs: 7_200_000 } },
      { callId: 'outer-after-failure', signal: new AbortController().signal },
    )
    assert.ok(!again.ok)
    const retry = await fixture.ops.retryOriginalSubmission(SESSION)
    assert.ok(!retry.ok)
    assert.equal(fixture.calls.length, 1)
  } finally {
    await fixture.cleanup()
  }
})

test('卸载等待挂起的上传收场：dispose 不提前返回，不出现创建调用', async () => {
  const fixture = await fixtureOf()
  let gate: ReturnType<typeof suspendFetch> | undefined
  try {
    registerConfirmation(fixture, 1)
    const suspended = await confirmWithSuspendedUpload(fixture, 'outer-dispose-upload', new AbortController().signal)
    gate = suspended.gate
    let closed = false
    const drain = fixture.ops.dispose().then(() => { closed = true })
    await new Promise(resolve => setImmediate(resolve))
    const early = closed
    gate.resume()
    await drain
    assert.equal(early, false, 'dispose must wait for the suspended upload to settle')
    assert.equal(fixture.calls.length, 0)
    const outcome = await suspended.work
    assert.ok(!outcome.ok)
  } finally {
    gate?.restore()
    await fixture.cleanup()
  }
})

test('卸载等待挂起的创建收场：dispose 等内层调用结算后返回', async () => {
  const gate = Promise.withResolvers<void>()
  const entered = Promise.withResolvers<void>()
  const fixture = await fixtureOf({
    executorResult: async () => {
      entered.resolve()
      await gate.promise
      throw new Error('offline')
    },
  })
  try {
    registerConfirmation(fixture, 1)
    const work = fixture.ops.confirm(
      { sessionId: SESSION, messageKey: 'bot|chat-confirm-1', revision: 1, config: CONFIG, staging: { dir: fixture.stagingDir, ttlMs: 7_200_000 } },
      { callId: 'outer-dispose-create', signal: new AbortController().signal },
    )
    await entered.promise
    let closed = false
    const drain = fixture.ops.dispose().then(() => { closed = true })
    await new Promise(resolve => setImmediate(resolve))
    const early = closed
    gate.resolve()
    await drain
    assert.equal(early, false, 'dispose must wait for the in-flight creation to settle')
    const outcome = await work
    assert.ok(!outcome.ok && outcome.reason === 'uncertain')
    assert.equal(fixture.calls.length, 1)
  } finally {
    gate.resolve()
    await fixture.cleanup()
  }
})

test('补发交付核对原会话归属与产物时效：身份变化不发文件、同任务不借用他条查询面、发布抛错结算待核对', async () => {
  type ResendFixture = Awaited<ReturnType<typeof fixtureOf>>
  /** 成功视图：给定任务 id 与产物有效期字段。 */
  const succeededView = (taskId: string, expiresAt: unknown = null): (() => ToolExecutionResult) => () => ({
    isError: false,
    value: {
      structuredContent: {
        id: taskId, kind: 'video', robotId: 'bot-1', status: 'succeeded',
        outputs: [{ type: 'video', url: 'https://media.example.test/film.mp4', expires_at: expiresAt }],
      },
      content: [],
    },
    content: [],
  } as ToolExecutionResult)
  /** 受理一笔并推进到成功终态；返回该记录。 */
  const settledTargetOf = async (fixture: ResendFixture): Promise<OperationRecord> => {
    registerConfirmation(fixture, 1)
    const outcome = await confirmOf(fixture, 1)
    assert.ok(outcome.ok)
    const record = outcome.ok ? outcome.record : undefined
    assert.ok(record !== undefined)
    const marked = await fixture.ops.store.mutate(record.operationId, ['accepted'], current => ({
      ...current,
      wait: { ...current.wait, status: 'terminal', terminal: { status: 'succeeded' } },
    }))
    assert.ok(marked.ok)
    return marked.record
  }
  /** 覆盖文件发送面：记录第三参上下文，可注入抛错与回执。 */
  const probeSendOf = (fixture: ResendFixture, behavior: 'confirm' | 'throw' = 'confirm'): { url: string; name: string; context: VideoSendContext | undefined }[] => {
    const files: { url: string; name: string; context: VideoSendContext | undefined }[] = []
    fixture.ops.provideFaces({
      sendVideoOf: () => async (url, name, context) => {
        if (behavior === 'throw') throw new Error('platform boom')
        files.push({ url, name, context })
        return { status: 'confirmed' }
      },
    })
    return files
  }
  /** 以补丁覆盖会话记录面；归属核对读取覆盖后的最新记录。 */
  const patchSessionFor = (target: ResendFixture, patch: Partial<ImSessionRecord>): void => {
    target.ops.provideFaces({ sessionRecordOf: () => ({ ...sessionRecordOf(), ...patch }) })
  }
  /** 内存持久化面：需要核对操作分件落盘的场景注入。 */
  const memoryPersisterOf = (): OperationPersister => {
    const rows = new Map<string, OperationRecord>()
    return {
      loadAll: async () => [...rows.values()],
      put: async record => { rows.set(record.operationId, structuredClone(record)) },
      remove: async id => { rows.delete(id) },
    }
  }

  // 归属与产物时效先于任何发送：查询 id 不符、有效期畸形、cwd/owner 变化都不得发文件。
  const refusalScenarios: { name: string; taskGet?: () => ToolExecutionResult; mutateIdentity?: (fixture: ResendFixture) => void }[] = [
    { name: '查询返回其他任务 id', taskGet: succeededView('different-task') },
    { name: '产物有效期字段畸形', taskGet: succeededView('task-1', 123) },
    {
      name: '工作区归属变化',
      mutateIdentity: target => patchSessionFor(target, { composition: { ...sessionRecordOf().composition, cwd: '/other-workspace' } }),
    },
    {
      name: '会话所有者变化',
      mutateIdentity: target => patchSessionFor(target, { owner: 'other-owner' }),
    },
  ]
  for (const scenario of refusalScenarios) {
    let fixture: ResendFixture | undefined
    try {
      fixture = await fixtureOf(scenario.taskGet === undefined ? {} : { taskGetResult: scenario.taskGet })
      const record = await settledTargetOf(fixture)
      const files = probeSendOf(fixture)
      scenario.mutateIdentity?.(fixture)
      const sent = await fixture.ops.resendOriginal(SESSION)
      assert.ok(!sent.sent, `${scenario.name} 不得发送文件`)
      assert.equal(files.length, 0, `${scenario.name} 不得触达发送端`)
      assert.equal(record.taskId, 'task-1')
    } finally {
      if (fixture !== undefined) await fixture.cleanup()
    }
  }

  // 查询期间换代：受理时身份一致，查询返回后、发送前复核拦下旧身份的投递。
  {
    let fixture: ResendFixture | undefined
    try {
      let bumped = false
      fixture = await fixtureOf({
        persister: memoryPersisterOf(),
        taskGetResult: () => {
          if (!bumped && fixture !== undefined) {
            bumped = true
            patchSessionFor(fixture, { generation: 2 })
          }
          return succeededView('task-1')()
        },
      })
      const record = await settledTargetOf(fixture)
      const files = probeSendOf(fixture)
      const sent = await fixture.ops.resendOriginal(SESSION)
      assert.ok(!sent.sent, '发送登记后换代不得继续投递')
      assert.equal(files.length, 0, '换代后不得触达发送端')
      // 查询期间换代在发送登记之前即拦下：不创建分件、不留下悬空登记。
      const part = fixture.ops.store.of(record.operationId)?.parts.find(item => item.kind === 'video_file')
      assert.equal(part, undefined, '查询期间换代不登记发送分件')
    } finally {
      if (fixture !== undefined) await fixture.cleanup()
    }
  }

  // sending 落盘后换代：不调用发送端，分件按明确未发结算且不悬空。
  {
    let fixture: ResendFixture | undefined
    try {
      fixture = await fixtureOf({ persister: memoryPersisterOf(), taskGetResult: succeededView('task-1') })
      const record = await settledTargetOf(fixture)
      const files = probeSendOf(fixture)
      const store = fixture.ops.store
      const baseMutate = store.mutate.bind(store)
      store.mutate = (id, expected, apply) => baseMutate(id, expected, apply).then(outcome => {
        if (outcome.ok && fixture !== undefined && outcome.record.parts.some(part => part.kind === 'video_file' && part.state === 'sending')) {
          patchSessionFor(fixture, { generation: 2 })
        }
        return outcome
      })
      const sent = await fixture.ops.resendOriginal(SESSION)
      assert.ok(!sent.sent, 'sending 落盘后换代不得发起真实发送')
      assert.equal(files.length, 0, 'sending 落盘后换代不得触达发送端')
      const part = fixture.ops.store.of(record.operationId)?.parts.find(item => item.kind === 'video_file')
      assert.equal(part?.state, 'failed', '未发起的发送按明确未发结算')
    } finally {
      if (fixture !== undefined) await fixture.cleanup()
    }
  }

  // 同一任务 id 的两条会话：补发只借目标会话自己的执行面查询。
  {
    let fixture: ResendFixture | undefined
    try {
      fixture = await fixtureOf({ taskGetResult: succeededView('task-1') })
      const record = await settledTargetOf(fixture)
      const files = probeSendOf(fixture)
      const secondQueried: string[] = []
      fixture.ops.attachExecutor('second', {
        execute: async () => {
          secondQueried.push('second')
          return succeededView('task-1')()
        },
      })
      // 第二会话记录先构造为命名值：provideFaces 的身份面与归属固化共用同一
      // 份记录，不把覆盖 sessionId 的新鲜对象字面量直接传给窄类型。
      const secondBase = sessionRecordOf()
      const secondSession: ImSessionRecord = { ...secondBase, sessionId: brandString<SessionId>('second') }
      fixture.ops.provideFaces({ sessionRecordOf: id => ({ ...secondBase, sessionId: brandString<SessionId>(id) }) })
      const claim = await fixture.ops.store.begin({
        sessionId: 'second', generation: 1, revision: 1, confirmationMessageKey: 'second-key', botId: 'bot-1', homeChat: CHAT, spec: record.spec,
        // 受理口径一致：用同一第二会话记录固化原始归属材料，补发按同一派生重算比对。
        ownership: sessionOwnershipOf(secondSession),
      })
      assert.ok(claim.ok && !claim.reused)
      const claimedId = claim.ok ? claim.record.operationId : ''
      for (const phase of ['uploading', 'prepared', 'dispatching'] as const) {
        const current = fixture.ops.store.of(claimedId)?.phase
        assert.ok(current !== undefined)
        const step = await fixture.ops.store.mutate(claimedId, [current], item => ({ ...item, phase }))
        assert.ok(step.ok)
      }
      const accepted = await fixture.ops.store.mutate(claimedId, ['dispatching'], item => ({
        ...item, phase: 'accepted' as const, taskId: 'task-1',
        wait: { ...item.wait, status: 'terminal' as const, terminal: { status: 'succeeded' as const } },
      }))
      assert.ok(accepted.ok)
      const sent = await fixture.ops.resendOriginal('second')
      assert.ok(sent.sent, '第二会话的补发应成功')
      assert.equal(secondQueried.length, 1, '同任务 id 的查询必须走目标会话的执行面')
      assert.equal(fixture.calls.filter(call => call.name === 'mcp__yootun-agent__yootun_media_task_get').length, 0, '不得借用首条会话的查询面')
      assert.equal(files.length, 1)
    } finally {
      if (fixture !== undefined) await fixture.cleanup()
    }
  }

  // 无原归属材料的旧行：补发在查询前按身份裁决拒绝，不借任何执行面、不触发送端。
  {
    let fixture: ResendFixture | undefined
    try {
      fixture = await fixtureOf({ taskGetResult: succeededView('task-1') })
      const record = await settledTargetOf(fixture)
      const files = probeSendOf(fixture)
      const secondQueried: string[] = []
      fixture.ops.attachExecutor('second', {
        execute: async () => {
          secondQueried.push('second')
          return succeededView('task-1')()
        },
      })
      fixture.ops.provideFaces({ sessionRecordOf: id => ({ ...sessionRecordOf(), sessionId: brandString<SessionId>(id) }) })
      // 旧行种子：受理早于归属材料固化，记录不含 ownership。
      const claim = await fixture.ops.store.begin({
        sessionId: 'second', generation: 1, revision: 1, confirmationMessageKey: 'second-key-legacy', botId: 'bot-1', homeChat: CHAT, spec: record.spec,
      })
      assert.ok(claim.ok && !claim.reused)
      const claimedId = claim.ok ? claim.record.operationId : ''
      for (const phase of ['uploading', 'prepared', 'dispatching'] as const) {
        const current = fixture.ops.store.of(claimedId)?.phase
        assert.ok(current !== undefined)
        const step = await fixture.ops.store.mutate(claimedId, [current], item => ({ ...item, phase }))
        assert.ok(step.ok)
      }
      const accepted = await fixture.ops.store.mutate(claimedId, ['dispatching'], item => ({
        ...item, phase: 'accepted' as const, taskId: 'task-1',
        wait: { ...item.wait, status: 'terminal' as const, terminal: { status: 'succeeded' as const } },
      }))
      assert.ok(accepted.ok)
      assert.equal(accepted.record.ownership, undefined, '旧行种子不含归属材料')
      const sent = await fixture.ops.resendOriginal('second')
      assert.ok(!sent.sent, '缺原归属材料的旧行不得补发')
      assert.equal(secondQueried.length, 0, '缺归属旧行在查询前即拒绝')
      assert.equal(fixture.calls.filter(call => call.name === 'mcp__yootun-agent__yootun_media_task_get').length, 0, '缺归属旧行不借用任何查询面')
      assert.equal(files.length, 0, '缺归属旧行不得触达发送端')
    } finally {
      if (fixture !== undefined) await fixture.cleanup()
    }
  }

  // 发布端抛错：调用正常收场，分件按待核对结算，不悬空、不误报已发。
  {
    let fixture: ResendFixture | undefined
    try {
      fixture = await fixtureOf({ persister: memoryPersisterOf(), taskGetResult: succeededView('task-1') })
      const record = await settledTargetOf(fixture)
      probeSendOf(fixture, 'throw')
      const sent = await fixture.ops.resendOriginal(SESSION)
      assert.ok(!sent.sent, '发布端抛错不得按已发回答')
      const part = fixture.ops.store.of(record.operationId)?.parts.find(item => item.kind === 'video_file')
      assert.equal(part?.state, 'uncertain', '发布端抛错按结果不明结算')
    } finally {
      if (fixture !== undefined) await fixture.cleanup()
    }
  }

  // 第三参契约：operationId 等于 video_file 的发送去重 id，session 为当前记录，canSend 反映最新身份。
  {
    let fixture: ResendFixture | undefined
    try {
      fixture = await fixtureOf({ taskGetResult: succeededView('task-1') })
      const record = await settledTargetOf(fixture)
      const files = probeSendOf(fixture)
      const sent = await fixture.ops.resendOriginal(SESSION)
      assert.ok(sent.sent)
      assert.equal(files.length, 1)
      const context = files[0]?.context
      assert.ok(context !== undefined, '文件发送回调必须收到第三参上下文')
      assert.equal(context.operationId, sendOperationIdOf(record.operationId, 'video_file', 1))
      assert.equal(context.session.sessionId, SESSION)
      assert.equal(context.canSend(), true, '身份未变化时 canSend 为 true')
    } finally {
      if (fixture !== undefined) await fixture.cleanup()
    }
  }

  // 归属材料以摘要持久化：记录不含工作区与所有者明文。
  {
    let fixture: ResendFixture | undefined
    try {
      fixture = await fixtureOf({ taskGetResult: succeededView('task-1') })
      const record = await settledTargetOf(fixture)
      const ownership = record.ownership
      assert.ok(ownership !== undefined, '受理记录必须固化原会话归属材料')
      assert.match(ownership.ownerDigest, /^[0-9a-f]{64}$/u)
      assert.match(ownership.cwdDigest, /^[0-9a-f]{64}$/u)
      assert.match(ownership.keyDigest, /^[0-9a-f]{64}$/u)
      assert.equal(ownership.agentPreset, 'yootun-weixin-video')
      const serialized = JSON.stringify(record)
      assert.ok(!serialized.includes('/workspace'), '记录不得含工作区明文')
      assert.ok(!serialized.includes('"owner":"test"'), '记录不得含会话所有者明文')
    } finally {
      if (fixture !== undefined) await fixture.cleanup()
    }
  }

  // 首次续查到期点按实际间隔持久化，不是受理时刻本身。
  {
    let fixture: ResendFixture | undefined
    try {
      fixture = await fixtureOf({ taskGetResult: succeededView('task-1') })
      const record = await settledTargetOf(fixture)
      assert.equal(record.wait.nextDueAt, record.wait.acceptedAt + 10_000, '首次 nextDueAt 应为受理时刻加首段间隔')
    } finally {
      if (fixture !== undefined) await fixture.cleanup()
    }
  }
})

/** 成功终态视图：给定视频地址与 `expires_at` 原始字段值。 */
function succeededViewOf(url: string, expiresAt: string | null): () => ToolExecutionResult {
  return () => ({
    isError: false,
    value: {
      structuredContent: { id: 'task-1', kind: 'video', robotId: 'bot-1', status: 'succeeded', outputs: [{ type: 'video', url, expires_at: expiresAt }] },
      content: [],
    },
    content: [],
  } as ToolExecutionResult)
}

test('无效有效期的终态产物不自动投递：复查原任务一次后如实说明，不发文件或失效链接', async () => {
  // T 只产出带时区 ISO 8601 或 null；空串、缺时区与不存在的日期都不取用，
  // 与已过期同口径：先按原 ID 只读核对，仍无效则说明真实情况。
  for (const expiresAt of ['', '2099-01-01T00:00:00', '2099-02-31T01:02:03Z'] as const) {
    const fixture = await fixtureOf({ taskGetResult: succeededViewOf('https://media.example.test/film.mp4', expiresAt), sendVideoReceipt: { status: 'confirmed' } })
    try {
      registerConfirmation(fixture, 1)
      const outcome = await confirmOf(fixture, 1)
      assert.ok(outcome.ok)
      const textsBefore = fixture.host.texts.length
      await fixture.ops.progressAfterPoll(SESSION, Date.now())
      // 恰好两次只读查询：终态一次，交付前按原 ID 核对一次；没有模型调用与创建。
      const gets = fixture.calls.filter(call => call.name.endsWith('_task_get')).length
      assert.equal(gets, 2, `expires_at=${JSON.stringify(expiresAt)} 交付前必须复查原任务`)
      assert.equal(fixture.calls.filter(call => call.name.endsWith('_create')).length, 1)
      // 不发文件、不发携带地址的失效链接：只补一条如实说明。
      assert.equal(fixture.files.length, 0, `expires_at=${JSON.stringify(expiresAt)} 不得发送文件`)
      assert.equal(fixture.host.texts.length, textsBefore + 1)
      const text = JSON.stringify(fixture.host.texts.at(-1)?.content)
      assert.match(text, /暂时无法取得有效文件/u)
      assert.ok(!text.includes('media.example.test'), `expires_at=${JSON.stringify(expiresAt)} 不得携带产物地址`)
    } finally {
      await fixture.cleanup()
    }
  }
})

test('发送明确失败后重新核对原任务：已更新则用新地址，仍旧地址且已过期不发失效链接', async () => {
  const t0 = 1_800_000_000_000
  for (const branch of ['refreshed', 'stale-invalid'] as const) {
    let now = t0
    const views: (() => ToolExecutionResult)[] = [
      succeededViewOf('https://media.example.test/old.mp4', new Date(t0 + 5_000).toISOString()),
      branch === 'refreshed'
        ? succeededViewOf('https://media.example.test/new.mp4', new Date(t0 + 10_000 + 3_600_000).toISOString())
        : succeededViewOf('https://media.example.test/old.mp4', new Date(t0 + 5_000).toISOString()),
    ]
    const fixture = await fixtureOf({
      now: () => now,
      taskGetResult: () => views.shift()?.() ?? { isError: true, error: { message: 'script exhausted' }, content: [] } as ToolExecutionResult,
    })
    const sentUrls: string[] = []
    try {
      registerConfirmation(fixture, 1)
      const outcome = await confirmOf(fixture, 1)
      assert.ok(outcome.ok)
      const textsBefore = fixture.host.texts.length
      // 文件发送明确失败，且发送期间时钟推进越过原有效期。
      fixture.ops.provideFaces({
        sendVideoOf: () => async (url: string) => {
          sentUrls.push(url)
          now += 10_000
          return { status: 'failed', error: 'media upload failed' } as ImSendResult
        },
      })
      await fixture.ops.progressAfterPoll(SESSION, now)
      // 终态一次、失败兜底重新核对一次；旧地址不得沿用为兜底链接。
      const gets = fixture.calls.filter(call => call.name.endsWith('_task_get')).length
      assert.equal(gets, 2, `${branch} 兜底链接前必须重新核对原任务`)
      assert.deepEqual(sentUrls, ['https://media.example.test/old.mp4'], `${branch} 下载只对首次选取的地址发起一次`)
      const text = JSON.stringify(fixture.host.texts.at(-1)?.content)
      if (branch === 'refreshed') {
        // 原任务已更新真实有效的新地址：链接只指向新地址。
        assert.equal(fixture.host.texts.length, textsBefore + 1)
        assert.ok(text.includes('media.example.test/new.mp4'), `${branch} 链接应使用更新后的新地址`)
        assert.ok(!text.includes('media.example.test/old.mp4'), `${branch} 决不能沿用旧地址`)
      } else {
        // 核对后仍旧地址且已过期：不发失效链接，如实说明。
        assert.equal(fixture.host.texts.length, textsBefore + 1)
        assert.match(text, /暂时无法取得有效文件/u)
        assert.ok(!text.includes('media.example.test'), `${branch} 已过期不得发出旧地址`)
      }
    } finally {
      await fixture.cleanup()
    }
  }
})

test('手动补发与自动交付同口径：无效或已过期不发文件，无证据或仍有效照发', async () => {
  const cases: readonly (readonly [string | null, boolean])[] = [
    ['', false],
    ['2099-01-01T00:00:00', false],
    ['2099-02-31T01:02:03Z', false],
    ['2000-01-01T00:00:00Z', false],
    [null, true],
    ['2099-01-01T00:00:00+08:00', true],
  ]
  for (const [expiresAt, expectSent] of cases) {
    const fixture = await fixtureOf({ taskGetResult: succeededViewOf('https://media.example.test/film.mp4', expiresAt), sendVideoReceipt: { status: 'confirmed' } })
    try {
      registerConfirmation(fixture, 1)
      const outcome = await confirmOf(fixture, 1)
      assert.ok(outcome.ok)
      const record = outcome.ok ? outcome.record : undefined
      assert.ok(record !== undefined)
      const settled = await fixture.ops.store.mutate(record.operationId, ['accepted'], current => ({
        ...current,
        wait: { ...current.wait, status: 'terminal' as const, terminal: { status: 'succeeded' as const } },
      }))
      assert.ok(settled.ok)
      const sent = await fixture.ops.resendOriginal(SESSION)
      // 补发只做一次只读查询：查询即按当前时刻核对有效期。
      assert.equal(fixture.calls.filter(call => call.name.endsWith('_task_get')).length, 1)
      if (expectSent) {
        assert.ok(sent.sent, `expires_at=${JSON.stringify(expiresAt)} 应补发文件`)
        assert.equal(fixture.files.length, 1)
        assert.equal(fixture.files[0]?.url, 'https://media.example.test/film.mp4')
      } else {
        assert.ok(!sent.sent, `expires_at=${JSON.stringify(expiresAt)} 不得补发文件`)
        assert.equal(fixture.files.length, 0)
        assert.match(sent.reply, /暂时无法取得有效文件/u)
      }
    } finally {
      await fixture.cleanup()
    }
  }
})

/** 构造官方存储契约的域级未知状态错误；与真实域的隔离报告同形。 */
function unknownStateErrorOf(): Error {
  const error: Error & { code?: string } = new Error('synthetic storage unit entered an unknown state')
  error.name = 'StorageError'
  error.code = 'unknown-state'
  return error
}

/** 兄弟会话的最小登记入参；只用于在另一会话队列上触发介质写入。 */
function siblingInputOf(): BeginOperationInput {
  return {
    sessionId: 'session-sibling',
    generation: 1,
    revision: 1,
    confirmationMessageKey: 'sibling-key',
    botId: 'bot-1',
    homeChat: CHAT,
    spec: { versionId: WORKFLOW.version.id, prompt: 'synthetic', defaults: WORKFLOW.defaults, orderedMedia: [] },
  }
}

test('派发落盘后存储域进入未知状态：紧贴创建前复核可用性，实际创建不发出', async () => {
  let failing = false
  const persister: OperationPersister = {
    loadAll: async () => [],
    put: async () => { if (failing) throw unknownStateErrorOf() },
    remove: async () => undefined,
  }
  const fixture = await fixtureOf({ persister })
  try {
    // 兄弟会话的登记在 dispatching 落盘成功后、实际创建前触发介质进入未知状态。
    const mutate = fixture.ops.store.mutate.bind(fixture.ops.store)
    let triggered = false
    fixture.ops.store.mutate = async (...args: Parameters<WeixinVideoOps['store']['mutate']>) => {
      const result = await mutate(...args)
      if (!triggered && result.ok && result.record.phase === 'dispatching') {
        triggered = true
        failing = true
        await fixture.ops.store.begin(siblingInputOf())
      }
      return result
    }
    registerConfirmation(fixture, 1)
    const outcome = await confirmOf(fixture, 1)
    // 可用性在派发闸门之前翻转：创建与发送都不发生。
    assert.ok(triggered)
    assert.equal(fixture.ops.ready, false)
    assert.equal(fixture.calls.filter(call => call.name.endsWith('_create')).length, 0)
    assert.equal(fixture.host.texts.length, 0)
    assert.ok(!outcome.ok)
  } finally {
    await fixture.cleanup()
  }
})

test('补交落盘后存储域进入未知状态：紧贴执行面前止步，不写第二次', async () => {
  let failing = false
  const records = new Map<string, OperationRecord>()
  const persister: OperationPersister = {
    loadAll: async () => [...records.values()],
    put: async record => {
      if (failing) throw unknownStateErrorOf()
      records.set(record.operationId, structuredClone(record))
    },
    remove: async id => { records.delete(id) },
  }
  const fixture = await fixtureOf({
    persister,
    provenReplayEvidence: true,
    executorResult: () => { throw new Error('connection reset') },
  })
  try {
    registerConfirmation(fixture, 1)
    const first = await confirmOf(fixture, 1)
    assert.ok(!first.ok && first.reason === 'uncertain')
    const original = fixture.ops.store.ofSession(SESSION)[0]
    assert.ok(original?.phase === 'uncertain' && original.replay !== undefined)
    // 重放落盘成功后、实际调用执行面前，另一会话触发介质进入未知状态。
    const start = fixture.ops.store.beginReplay.bind(fixture.ops.store)
    fixture.ops.store.beginReplay = async operationId => {
      const result = await start(operationId)
      if (result.ok) {
        failing = true
        await fixture.ops.store.begin(siblingInputOf())
      }
      return result
    }
    const retry = await fixture.ops.retryOriginalSubmission(SESSION)
    // 补交资格复核发现域已隔离：不写第二次。域隔离下回滚写同样被拒，内存停
    // 留在已落盘的 dispatching 且补交材料保留（重启后按中断结论归一化为
    // uncertain，仍可受控补交）；绝不改成 rejected。
    assert.ok(!retry.ok)
    assert.equal(fixture.ops.ready, false)
    assert.equal(fixture.calls.filter(call => call.name.endsWith('_create')).length, 1)
    const latest = fixture.ops.store.of(original.operationId)
    assert.ok(latest?.phase === 'dispatching' && latest.replay !== undefined && latest.taskId === undefined)
  } finally {
    await fixture.cleanup()
  }
})

// ---------------------------------------------------------------------------------------------------------------
// 原会话身份与执行面的后置复核：入口与紧贴创建都只认最初原会话与原执行面；
// 受理通知使用入口锁定的出站身份，身份变化后受理 id 已保存但不再投递任何目标。

/** 把夹具的会话读取面切到可变槽：编排侧与交付侧按同一份当前记录读取。 */
function sessionSlotOf(fixture: Fixture): { readonly set: (change: (record: ImSessionRecord) => void) => void } {
  let current = sessionRecordOf()
  const read = (): ImSessionRecord => current
  fixture.ops.provideFaces({ sessionRecordOf: read })
  fixture.host.im.sessions.of = read
  fixture.host.im.sessions.get = read
  return {
    set: change => {
      const changed = structuredClone(sessionRecordOf())
      change(changed)
      current = changed
    },
  }
}

/** 一份合法受理回执；身份变化场景在执行面返回前注入变化。 */
function acceptedReceipt(): ToolExecutionResult {
  return {
    isError: false,
    value: {
      structuredContent: { id: 'task-1', kind: 'video', channel: 'ark', status: 'queued', created_at: '2026-12-15T00:00:00Z', idempotentReplay: false, robotId: 'bot-1', robotQuota: { balance: 2 } },
      content: [],
    },
    content: [],
  }
}

test('宿主返回的记录不是原会话 id 时不进入确认', async () => {
  const fixture = await fixtureOf()
  try {
    const foreign = { ...sessionRecordOf(), sessionId: brandString<SessionId>('different-session') }
    fixture.ops.provideFaces({ sessionRecordOf: () => foreign })
    fixture.host.im.sessions.of = () => foreign
    fixture.host.im.sessions.get = () => foreign
    registerConfirmation(fixture, 1)
    const outcome = await confirmOf(fixture, 1)
    assert.ok(!outcome.ok && outcome.reason === 'identity', '借到的其他会话记录不得作为确认身份')
    assert.equal(fixture.calls.length, 0, '身份不可核实时不得创建')
    assert.equal(fixture.host.texts.length, 0)
  } finally {
    await fixture.cleanup()
  }
})

test('派发落盘后原会话归属材料变化时不创建：owner、工作区、稳定键、预设与返回会话 id', async () => {
  const cases: readonly { readonly label: string; readonly change: (record: ImSessionRecord) => void }[] = [
    { label: 'owner', change: record => { record.owner = 'someone-else' } },
    { label: 'cwd', change: record => { record.composition.cwd = '/elsewhere' } },
    { label: 'key', change: record => { record.key = 'conversation:unrelated' } },
    { label: 'preset', change: record => { record.composition.agentPreset = 'different-preset' } },
    { label: 'session-id', change: record => { record.sessionId = brandString<SessionId>('different-session') } },
  ]
  for (const item of cases) {
    let triggered = false
    const fixture = await fixtureOf({ persister: { loadAll: async () => [], remove: async () => {}, put: async record => {
      if (!triggered && record.phase === 'dispatching') {
        triggered = true
        slot.set(item.change)
      }
    } } })
    const slot = sessionSlotOf(fixture)
    try {
      registerConfirmation(fixture, 1)
      const outcome = await confirmOf(fixture, 1)
      assert.ok(!outcome.ok, `${item.label} 变化后不得派发`)
      assert.equal(fixture.calls.length, 0, `${item.label} 变化后不得创建`)
      const record = fixture.ops.store.ofSession(SESSION)[0]
      assert.equal(record?.phase, 'rejected', `${item.label} 未发出创建，按未提交收场`)
    } finally {
      await fixture.cleanup()
    }
  }
})

test('创建返回时会话身份已变化时保存受理但不发送生成中通知', async () => {
  const cases: readonly { readonly label: string; readonly change: (record: ImSessionRecord) => void }[] = [
    { label: 'generation', change: record => { record.generation = 2 } },
    { label: 'owner', change: record => { record.owner = 'someone-else' } },
    { label: 'session-id', change: record => { record.sessionId = brandString<SessionId>('different-session') } },
  ]
  for (const item of cases) {
    const fixture = await fixtureOf({ executorResult: () => { slot.set(item.change); return acceptedReceipt() } })
    const slot = sessionSlotOf(fixture)
    try {
      registerConfirmation(fixture, 1)
      const outcome = await confirmOf(fixture, 1)
      assert.ok(outcome.ok, `${item.label} 变化不吞受理 id`)
      const record = fixture.ops.store.ofSession(SESSION).at(-1)
      assert.equal(record?.phase, 'accepted')
      assert.equal(record?.taskId, 'task-1')
      assert.equal(fixture.host.texts.length, 0, `${item.label} 变化后不发送生成中通知`)
    } finally {
      await fixture.cleanup()
    }
  }
})

test('生成中通知首条发送途中换绑失败后兜底句不追发新主聊天', async () => {
  const fixture = await fixtureOf()
  const chats: unknown[] = []
  try {
    const slot = sessionSlotOf(fixture)
    fixture.host.im.send = async (chat: unknown, content: unknown, options: unknown): Promise<ImSendResult> => {
      chats.push(chat)
      void content
      void options
      if (chats.length === 1) {
        slot.set(record => { record.bindings = [{ chat: brandString<ImChatKey>('weixin:bot-1|moved-chat'), writable: true, home: true }] })
        return { status: 'failed' }
      }
      return { status: 'confirmed' }
    }
    registerConfirmation(fixture, 1)
    const outcome = await confirmOf(fixture, 1)
    assert.ok(outcome.ok)
    assert.equal(chats.length, 1, '兜底句不得追发到变化后的新主聊天')
  } finally {
    await fixture.cleanup()
  }
})

test('派发落盘后执行面被注销或替换时按未提交收场；其他会话执行面接入不影响', async () => {
  const cases: readonly { readonly label: string; readonly act: (fixture: Fixture) => void; readonly accepted: boolean }[] = [
    { label: 'detach', act: fixture => { fixture.ops.detachExecutor(SESSION) }, accepted: false },
    { label: 'replace', act: fixture => { fixture.ops.attachExecutor(SESSION, { execute: async () => { throw new Error('unexpected replacement executor') } }) }, accepted: false },
    { label: 'different', act: fixture => { fixture.ops.attachExecutor('sibling', { execute: async () => ({ isError: false, value: {}, content: [] }) }) }, accepted: true },
  ]
  for (const item of cases) {
    let triggered = false
    const fixture = await fixtureOf({ persister: { loadAll: async () => [], remove: async () => {}, put: async record => {
      if (!triggered && record.phase === 'dispatching') {
        triggered = true
        item.act(fixture)
      }
    } } })
    try {
      registerConfirmation(fixture, 1)
      const outcome = await confirmOf(fixture, 1)
      const record = fixture.ops.store.ofSession(SESSION)[0]
      if (item.accepted) {
        assert.ok(outcome.ok, `${item.label} 会话的执行面接入不影响原会话派发`)
        assert.equal(fixture.calls.length, 1)
        assert.equal(record?.phase, 'accepted')
      } else {
        assert.ok(!outcome.ok, `${item.label} 后不得派发`)
        assert.equal(fixture.calls.length, 0, `${item.label} 后不得创建`)
        assert.equal(record?.phase, 'rejected', `${item.label} 未发出创建，不得判结果不明`)
      }
    } finally {
      await fixture.cleanup()
    }
  }
})

test('会话出现多条可写主绑定时入口拒绝创建：不凭空选定主聊天', async () => {
  const fixture = await fixtureOf()
  try {
    fixture.ops.provideFaces({
      sessionRecordOf: () => ({
        ...sessionRecordOf(),
        bindings: [
          { chat: CHAT, writable: true, home: true },
          { chat: brandString<ImChatKey>('weixin:bot-1|chat-2'), writable: true, home: true },
        ],
      }),
    })
    registerConfirmation(fixture, 1)
    const outcome = await confirmOf(fixture, 1)
    assert.ok(!outcome.ok && outcome.reason === 'identity', '多条可写主并存时无法核实唯一主聊天，不得受理')
    assert.equal(fixture.calls.length, 0, '多主并存不得创建')
    assert.equal(fixture.host.texts.length, 0, '多主并存不得投递受理通知')
  } finally {
    await fixture.cleanup()
  }
})

test('派发落盘后出现第二条可写主绑定时止步不创建', async () => {
  let triggered = false
  let slot: ReturnType<typeof sessionSlotOf> | undefined
  const fixture = await fixtureOf({ persister: { loadAll: async () => [], remove: async () => {}, put: async record => {
    if (!triggered && record.phase === 'dispatching') {
      triggered = true
      slot?.set(record => { record.bindings = [...record.bindings, { chat: brandString<ImChatKey>('weixin:bot-1|chat-2'), writable: true, home: true }] })
    }
  } } })
  slot = sessionSlotOf(fixture)
  try {
    registerConfirmation(fixture, 1)
    const outcome = await confirmOf(fixture, 1)
    assert.ok(!outcome.ok, '多主并存后不得派发')
    assert.equal(fixture.calls.length, 0, '多主并存后不得创建')
    const record = fixture.ops.store.ofSession(SESSION)[0]
    assert.equal(record?.phase, 'rejected', '未发出创建，按未提交收场')
  } finally {
    await fixture.cleanup()
  }
})

test('补交落盘后出现双可写主时不写第二次', async () => {
  let now = Date.now()
  const fixture = await fixtureOf({
    executorResult: () => { throw new Error('offline') },
    now: () => now,
    provenReplayEvidence: true,
  })
  try {
    registerConfirmation(fixture, 1)
    const first = await confirmOf(fixture, 1)
    assert.ok(!first.ok && first.reason === 'uncertain')
    const original = fixture.ops.store.ofSession(SESSION)[0]
    assert.ok(original?.phase === 'uncertain' && original.replay !== undefined)
    registerConfirmation(fixture, 1, 'retry original', 'retry-dual')
    const claim = fixture.ops.arrivals.pending(SESSION, 'bot|chat-confirm-retry-dual')
    assert.ok(claim !== undefined)
    fixture.ops.arrivals.consume(SESSION, 'bot|chat-confirm-retry-dual')
    // 重放落盘之后、实际调用执行面前注入第二条可写主绑定。
    const start = fixture.ops.store.beginReplay.bind(fixture.ops.store)
    fixture.ops.store.beginReplay = async (operationId: string) => {
      const result = await start(operationId)
      assert.ok(result.ok)
      fixture.ops.provideFaces({
        sessionRecordOf: () => ({
          ...sessionRecordOf(),
          bindings: [
            { chat: CHAT, writable: true, home: true },
            { chat: brandString<ImChatKey>('weixin:bot-1|chat-2'), writable: true, home: true },
          ],
        }),
      })
      return result
    }
    await fixture.ops.retryOriginalSubmission(SESSION, { arrival: claim })
    assert.equal(fixture.calls.filter(call => call.name.endsWith('_create')).length, 1, '只保留首次创建，落盘后多主并存不写第二次')
    const latest = fixture.ops.store.of(original.operationId)
    assert.ok(latest?.phase === 'uncertain' && latest.replay !== undefined, '保留原未决与补交依据')
  } finally {
    await fixture.cleanup()
  }
})

test('身份漂移或退役后手动查询不读取原任务也不报正在生成', async () => {
  const cases: readonly {
    readonly label: string
    readonly change?: (record: ImSessionRecord) => void
    readonly absent?: true
  }[] = [
    { label: 'dual-home', change: record => { record.bindings = [...record.bindings, { chat: brandString<ImChatKey>('weixin:bot-1|chat-2'), writable: true, home: true }] } },
    { label: 'owner', change: record => { record.owner = 'someone-else' } },
    { label: 'cwd', change: record => { record.composition.cwd = '/elsewhere' } },
    { label: 'key', change: record => { record.key = 'conversation:unrelated' } },
    { label: 'generation', change: record => { record.generation = 2 } },
    { label: 'foreign-session', change: record => { record.sessionId = brandString<SessionId>('different-session') } },
    { label: 'retired', absent: true },
  ]
  const fixture = await fixtureOf()
  try {
    registerConfirmation(fixture, 1)
    const outcome = await confirmOf(fixture, 1)
    assert.ok(outcome.ok)
    for (const item of cases) {
      fixture.ops.provideFaces({
        sessionRecordOf: item.absent === true
          ? () => undefined
          : () => {
            const changed = structuredClone(sessionRecordOf())
            item.change?.(changed)
            return changed
          },
      })
      const text = fixture.ops.progressOf(SESSION, Date.now())
      assert.doesNotMatch(text, /正在生成/u, `${item.label} 不得按旧快照报进度`)
      assert.match(text, /身份/u, `${item.label} 应如实说明身份变化`)
      assert.equal(fixture.calls.filter(call => call.name.endsWith('_task_get')).length, 0, `${item.label} 同步口径不得读取原任务`)
      const after = await fixture.ops.progressAfterPoll(SESSION, Date.now())
      assert.doesNotMatch(after, /正在生成/u, `${item.label} 异步口径不得按旧快照报进度`)
      assert.match(after, /身份/u, `${item.label} 异步口径应如实说明身份变化`)
      assert.equal(fixture.calls.filter(call => call.name.endsWith('_task_get')).length, 0, `${item.label} 异步口径不得发起查询`)
    }
  } finally {
    await fixture.cleanup()
  }
})

test('上传期间执行信号中止时诚实收场：零创建、不发送上传失败说明', async () => {
  const controller = new AbortController()
  const fixture = await fixtureOf()
  const wrapped = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url === tosUrl) {
      controller.abort()
      throw new DOMException('The upload was aborted', 'AbortError')
    }
    return wrapped(input, init)
  }) as typeof fetch
  try {
    registerConfirmation(fixture, 1)
    const outcome = await fixture.ops.confirm(
      { sessionId: SESSION, messageKey: 'bot|chat-confirm-1', revision: 1, config: CONFIG, staging: { dir: fixture.stagingDir, ttlMs: 7_200_000 } },
      { callId: 'outer-abort', signal: controller.signal },
    )
    assert.ok(!outcome.ok)
    assert.equal(outcome.reason, 'cancelled', '中止收场不冒充上传失败')
    assert.equal(outcome.reply, '', '中止轮次不带说明文本')
    assert.equal(fixture.calls.length, 0, '中止后不得创建')
    assert.equal(fixture.host.texts.length, 0, '中止后不得发送任何说明')
    const record = fixture.ops.store.ofSession(SESSION)[0]
    assert.equal(record?.phase, 'rejected', '未发出创建，按未提交收场')
  } finally {
    globalThis.fetch = wrapped
    await fixture.cleanup()
  }
})

test('受理落盘冻结当时的轮询预算值拷贝，热更不改变已受理意图', async () => {
  const fixture = await fixtureOf({ quotaBalance: 2 })
  try {
    registerConfirmation(fixture, 1)
    const outcome = await confirmOf(fixture, 1)
    assert.ok(outcome.ok)
    const record = fixture.ops.store.ofSession(SESSION).at(-1)
    assert.deepEqual(record?.wait.pollBudget, { pollIntervalSeconds: 10, maxPolls: 36, continuationIntervalSeconds: 30, continuationMaxPolls: 6 })
    fixture.ops.configureRuntime({ minSeconds: 1, maxSeconds: 30, pollIntervalSeconds: 90, maxPolls: 2, continuationIntervalSeconds: 120, continuationMaxPolls: 1 })
    const operationId = record?.operationId ?? ''
    assert.deepEqual(
      fixture.ops.store.of(operationId)?.wait.pollBudget,
      { pollIntervalSeconds: 10, maxPolls: 36, continuationIntervalSeconds: 30, continuationMaxPolls: 6 },
      '冻结预算是受理时刻的值拷贝，不受后续配置注入影响',
    )
  } finally {
    await fixture.cleanup()
  }
})

test('等待配置未注入时不冻结预算', async () => {
  const host = deliveryHostOf()
  const ops = new WeixinVideoOps(host, { recordTtlMs: 3_600_000, maxRecordsPerSession: 8 })
  try {
    const opened = await ops.store.begin({
      sessionId: SESSION,
      generation: 1,
      revision: 1,
      confirmationMessageKey: 'bot|chat-confirm-budget',
      botId: 'bot-1',
      homeChat: String(CHAT),
      spec: { versionId: WORKFLOW.version.id, prompt: 'synthetic', defaults: WORKFLOW.defaults, orderedMedia: [] },
    })
    assert.ok(opened.ok && !opened.reused)
    for (const [expect, next] of [['claimed', 'uploading'], ['uploading', 'prepared'], ['prepared', 'dispatching']] as const) {
      const moved = await ops.store.mutate(opened.record.operationId, [expect], current => ({ ...current, phase: next }))
      assert.ok(moved.ok)
    }
    const receipted = await ops.store.mutate(opened.record.operationId, ['dispatching'], current => ({ ...current, phase: 'accepted', taskId: 'task-x' }))
    assert.ok(receipted.ok)
    assert.equal(receipted.record.wait.pollBudget, undefined, '等待配置缺席时不写冻结预算')
  } finally {
    await ops.dispose()
  }
})

/** 构造官方 MCP 客户端包装形态的失败结果：`McpToolError` + T `tool_error` 信封文本。 */
function wrappedFailureOf(envelopeText: string): ToolExecutionResult {
  return {
    isError: true,
    error: { message: envelopeText, info: { name: 'McpToolError', code: 'MCP_TOOL_ERROR' } },
    content: [],
  } as ToolExecutionResult
}

/** 构造 T `tool_error` 产出的严格信封文本。 */
function envelopeOf(code: string, detail = 'synthetic'): string {
  return JSON.stringify({ error: { code, message: detail, retryable: false, requestId: null } })
}

test('官方 MCP 包装错误按 canonical 信封分类：九码拒绝、三幂等清载荷、限流与夹带不释放资格', async () => {
  const rejections = [
    'MEDIA_ROBOT_QUOTA_EXHAUSTED',
    'MEDIA_ROBOT_QUOTA_NOT_FOUND',
    'MEDIA_BUDGET_EXHAUSTED',
    'MEDIA_ACTOR_BUDGET_EXHAUSTED',
    'MEDIA_MODEL_NOT_ALLOWED',
    'MEDIA_CHANNEL_NOT_CONFIGURED',
    'MEDIA_CHANNEL_INVALID',
    'MEDIA_PARAM_UNSUPPORTED_FOR_MODEL',
    'VALIDATION_ERROR',
  ] as const
  for (const code of rejections) {
    const fixture = await fixtureOf({ executorResult: () => wrappedFailureOf(envelopeOf(code)) })
    try {
      registerConfirmation(fixture, 1)
      const outcome = await confirmOf(fixture, 1)
      assert.ok(!outcome.ok && outcome.reason === 'rejected', `${code} 按明确拒绝收场`)
      assert.ok(outcome.reply.length > 0, `${code} 文案给出原因`)
      assert.doesNotMatch(outcome.reply, /可能已占用|正在生成/u, `${code} 不按结果不明口径回话`)
      assert.equal(fixture.ops.store.ofSession(SESSION).at(-1)?.phase, 'rejected')
      assert.equal(fixture.host.texts.length, 0, `${code} 不发送生成中通知`)
    } finally {
      await fixture.cleanup()
    }
  }
  for (const code of ['IDEMPOTENCY_CONFLICT', 'IDEMPOTENCY_IN_PROGRESS', 'IDEMPOTENCY_OUTCOME_UNKNOWN'] as const) {
    const fixture = await fixtureOf({ executorResult: () => wrappedFailureOf(envelopeOf(code)) })
    try {
      registerConfirmation(fixture, 1)
      const outcome = await confirmOf(fixture, 1)
      assert.ok(!outcome.ok && outcome.reason === 'idempotency', `${code} 按幂等回执收场`)
      const record = fixture.ops.store.ofSession(SESSION).at(-1)
      assert.equal(record?.phase, 'uncertain')
      assert.equal(record?.replay, undefined, `${code} 键已到达服务端，重放载荷随之清除`)
    } finally {
      await fixture.cleanup()
    }
  }
  for (const code of ['MEDIA_RATE_LIMITED', 'MEDIA_PAYLOAD_MISSING'] as const) {
    const fixture = await fixtureOf({ executorResult: () => wrappedFailureOf(envelopeOf(code)) })
    try {
      registerConfirmation(fixture, 1)
      const outcome = await confirmOf(fixture, 1)
      assert.ok(!outcome.ok && outcome.reason === 'uncertain', `${code} 也出现在受理后的执行结果，不当作受理前拒绝`)
      const record = fixture.ops.store.ofSession(SESSION).at(-1)
      assert.equal(record?.phase, 'uncertain')
      assert.ok(record?.replay !== undefined, `${code} 载荷保留供受控补交`)
    } finally {
      await fixture.cleanup()
    }
  }
  for (const [label, envelopeText] of [
    ['未知码', envelopeOf('INTERNAL_ERROR')],
    ['信封正文夹带码词面', envelopeOf('INTERNAL_ERROR', 'synthetic MEDIA_ROBOT_QUOTA_EXHAUSTED')],
    ['非信封正文夹带码词面', 'synthetic MEDIA_ROBOT_QUOTA_EXHAUSTED'],
  ] as const) {
    const fixture = await fixtureOf({ executorResult: () => wrappedFailureOf(envelopeText) })
    try {
      registerConfirmation(fixture, 1)
      const outcome = await confirmOf(fixture, 1)
      assert.ok(!outcome.ok && outcome.reason === 'uncertain', `${label} 从严按结果不明收场`)
      const record = fixture.ops.store.ofSession(SESSION).at(-1)
      assert.equal(record?.phase, 'uncertain')
      assert.ok(record?.replay !== undefined, `${label} 载荷保留`)
    } finally {
      await fixture.cleanup()
    }
  }
})

test('受理回执按 T 契约从严校验：通道、时刻、重放标记或 id 不可信时不伪受理', async () => {
  const base = { id: 'task-1', kind: 'video', channel: 'ark', status: 'queued', created_at: '2026-12-15T00:00:00Z', idempotentReplay: false }
  for (const [label, patch] of [
    ['通道与原请求不符', { channel: 'different' }],
    ['受理时刻不是日期', { created_at: 'not-a-time' }],
    ['受理时刻缺时区', { created_at: '2026-12-15T00:00:00' }],
    ['受理时刻日历不存在', { created_at: '2026-02-30T00:00:00Z' }],
    ['重放标记不是布尔', { idempotentReplay: 'false' }],
    ['任务 id 是空白串', { id: '   ' }],
  ] as const) {
    const fixture = await fixtureOf({
      executorResult: () => ({
        isError: false,
        value: { structuredContent: { ...base, ...patch }, content: [] },
        content: [],
      } as ToolExecutionResult),
    })
    try {
      registerConfirmation(fixture, 1)
      const outcome = await confirmOf(fixture, 1)
      assert.ok(!outcome.ok && outcome.reason === 'uncertain', `${label} 的畸形成功包按结果不明收场`)
      assert.equal(fixture.ops.store.ofSession(SESSION).at(-1)?.phase, 'uncertain')
      assert.equal(fixture.host.texts.length, 0, `${label} 不伪报受理`)
    } finally {
      await fixture.cleanup()
    }
  }
})

/** 构造 T 查询出参的结构化假件；身份与错误字段按场景覆盖。 */
function taskViewOf(status: string, overrides: { reason?: string; robotId?: string } = {}): ToolExecutionResult {
  return {
    isError: false,
    value: {
      structuredContent: {
        id: 'task-1',
        kind: 'video',
        channel: 'ark',
        status,
        robotId: overrides.robotId ?? 'bot-1',
        outputs: [],
        created_at: '2026-12-15T00:00:00Z',
        updated_at: '2026-12-15T00:05:00Z',
        createdBy: 'employee',
        ...(overrides.reason === undefined ? {} : { error: { code: overrides.reason, message: 'static text', retryable: false } }),
      },
      content: [],
    },
    content: [],
  } as ToolExecutionResult
}

test('同键重放的受理按真实事实交付：不以旧排队快照发送生成中通知', async () => {
  const replayAcceptance = (): ToolExecutionResult => ({
    isError: false,
    value: { structuredContent: { id: 'task-1', kind: 'video', channel: 'ark', status: 'queued', created_at: '2026-12-15T00:00:00Z', idempotentReplay: true, robotId: 'bot-1' }, content: [] },
    content: [],
  } as ToolExecutionResult)
  for (const [label, taskGetResult, expectText] of [
    ['仍在途', () => taskViewOf('running'), /仍在生成中/u],
    ['真实失败', () => taskViewOf('failed', { reason: 'MEDIA_CHANNEL_UNAVAILABLE' }), /生成失败/u],
    ['查询没成功', () => ({ isError: true, error: { message: 'synthetic read failure' }, content: [] }) as ToolExecutionResult, /进度核对暂时没有成功/u],
    ['归属不符', () => taskViewOf('running', { robotId: 'other-bot' }), /进度核对暂时没有成功/u],
  ] as const) {
    const fixture = await fixtureOf({ executorResult: replayAcceptance, taskGetResult })
    try {
      registerConfirmation(fixture, 1)
      const outcome = await confirmOf(fixture, 1)
      assert.ok(outcome.ok, `${label} 的重放受理快照按受理保存`)
      const record = fixture.ops.store.ofSession(SESSION).at(-1)
      assert.equal(record?.phase, 'accepted')
      assert.equal(record?.taskId, 'task-1')
      assert.equal(fixture.calls.filter(call => call.name.endsWith('_get')).length, 1, `${label} 只对原 ID 只读一次`)
      assert.equal(fixture.host.texts.length, 1, `${label} 只发真实进度或待核对一句`)
      const notice = JSON.stringify(fixture.host.texts[0]?.content)
      assert.match(notice, expectText)
      assert.doesNotMatch(notice, /您的作品正在生成/u, `${label} 不按旧排队快照发送受理通知`)
      if (label === '真实失败') {
        assert.equal(record?.wait.terminal?.status, 'failed', `${label} 的真实终态落盘`)
      } else {
        assert.equal(record?.wait.terminal, undefined)
      }
    } finally {
      await fixture.cleanup()
    }
  }
})

test('补交返回同键重放受理时按真实进度交付：只读一次、不恢复补交资格', async () => {
  let attempt = 0
  const fixture = await fixtureOf({
    provenReplayEvidence: true,
    executorResult: () => {
      attempt += 1
      if (attempt === 1) throw new Error('connection reset')
      return {
        isError: false,
        value: { structuredContent: { id: 'task-1', kind: 'video', channel: 'ark', status: 'queued', created_at: '2026-12-15T00:00:00Z', idempotentReplay: true, robotId: 'bot-1' }, content: [] },
        content: [],
      } as ToolExecutionResult
    },
  })
  try {
    registerConfirmation(fixture, 1)
    const first = await confirmOf(fixture, 1)
    assert.ok(!first.ok && first.reason === 'uncertain')
    registerConfirmation(fixture, 1, 'retry original', 'retry')
    const claim = fixture.ops.arrivals.consume(SESSION, 'bot|chat-confirm-retry')
    assert.ok(claim !== undefined)
    const retry = await fixture.ops.retryOriginalSubmission(SESSION, { signal: new AbortController().signal, arrival: claim })
    assert.ok(retry.ok && retry.record.phase === 'accepted' && retry.record.taskId === 'task-1')
    // 重放受理只读一次，无受理通知；在途按真实进度说明。
    assert.equal(fixture.calls.filter(call => call.name.endsWith('_get')).length, 1)
    const notice = JSON.stringify(fixture.host.texts[0]?.content)
    assert.doesNotMatch(notice, /您的作品正在生成/u)
    assert.match(notice, /仍在生成中/u)
    // 受理事实保留但重放载荷已清：同一条记录不再可补交，付费写资格不恢复。
    const second = await fixture.ops.retryOriginalSubmission(SESSION)
    assert.ok(!second.ok && second.reason === 'no_target')
  } finally {
    await fixture.cleanup()
  }
})

test('首次受理保存中断后补存：用同一受理时刻、首次到期点与预算值拷贝', async () => {
  let now = 1_800_000_000_000
  const rows = new Map<string, OperationRecord>()
  let attempts = 0
  let firstTime = 0
  let firstDue: number | undefined
  let firstBudget: OperationRecord['wait']['pollBudget']
  const fixture = await fixtureOf({
    now: () => now,
    persister: {
      loadAll: async () => [],
      remove: async id => { rows.delete(id) },
      put: async record => {
        if (record.phase === 'accepted' && (attempts += 1) === 1) {
          firstTime = record.wait.acceptedAt
          firstDue = record.wait.nextDueAt
          firstBudget = record.wait.pollBudget === undefined ? undefined : { ...record.wait.pollBudget }
          // 首次写被介质中断：时钟推进与配置热更都发生在首次快照之后，补存不得重取。
          now += 1_000
          fixture.ops.configureRuntime({ minSeconds: 1, maxSeconds: 30, pollIntervalSeconds: 3, maxPolls: 5, continuationIntervalSeconds: 8, continuationMaxPolls: 2 })
          throw new Error('temporary write interruption')
        }
        rows.set(record.operationId, structuredClone(record))
      },
    },
  })
  try {
    registerConfirmation(fixture, 1)
    const outcome = await confirmOf(fixture, 1)
    assert.ok(outcome.ok)
    const record = fixture.ops.store.ofSession(SESSION).at(-1)
    assert.ok(record !== undefined)
    assert.equal(fixture.calls.length, 1, '只创建一次')
    const persisted = rows.get(record.operationId)?.wait
    assert.ok(persisted !== undefined, '补存最终落盘')
    assert.equal(persisted.acceptedAt, firstTime, '补存沿用首次受理时刻')
    assert.equal(persisted.nextDueAt, firstDue, '补存沿用首次到期点')
    assert.deepEqual(persisted.pollBudget, firstBudget, '补存沿用首次预算值拷贝')
    assert.equal(persisted.pollBudget?.maxPolls, 36, '预算是受理时刻的旧配置值，不受热更影响')
  } finally {
    await fixture.cleanup()
  }
})

test('确认登记携带原稿草稿身份', async () => {
  const fixture = await fixtureOf()
  try {
    registerConfirmation(fixture, 1)
    const outcome = await confirmOf(fixture, 1)
    assert.ok(outcome.ok)
    const record = fixture.ops.store.ofSession(SESSION).at(-1)
    assert.equal(record?.draftId, fixture.ops.drafts.of(SESSION).draftId, '登记的 draftId 是原稿自身身份')
  } finally {
    await fixture.cleanup()
  }
})

/** 补交受理核对反例用的最小假时钟：tick 把时刻推进到最早到期点并触发回调。 */
class ManualPollClock implements PollClock {
  readonly pending = new Map<unknown, { at: number; callback: () => void }>()
  #nowMs = 1_800_000_000_000
  /** 注入根服务的当前时刻；仅随 tick 前进。 */
  readonly now = (): number => this.#nowMs

  setTimer(callback: () => void, ms: number): unknown {
    const handle = { seq: this.pending.size + 1 }
    this.pending.set(handle, { at: Math.max(0, ms), callback })
    return handle
  }

  clearTimer(handle: unknown): void {
    this.pending.delete(handle)
  }

  /** 触发最早到期的回调并把时刻推进到该到期点。 */
  tick(): boolean {
    const first = [...this.pending.entries()].at(0)
    if (first === undefined) return false
    this.pending.delete(first[0])
    this.#nowMs += first[1].at
    first[1].callback()
    return true
  }
}

test('同键补交受理后核对没成功：如实说明并按剩余冻结预算续排自动再试', async () => {
  for (const mode of ['foreign', 'transient'] as const) {
    const captured: NodeJS.Timeout[] = []
    const originalSetTimeout = globalThis.setTimeout
    const originalClearTimeout = globalThis.clearTimeout
    globalThis.setTimeout = ((callback: () => void, ms?: number) => {
      const handle = originalSetTimeout(callback, ms)
      if (ms === 10_000) captured.push(handle)
      return handle
    }) as typeof setTimeout
    globalThis.clearTimeout = (handle: string | number | NodeJS.Timeout | undefined) => {
      const index = typeof handle === 'object' ? captured.indexOf(handle) : -1
      if (index >= 0) captured.splice(index, 1)
      return originalClearTimeout(handle)
    }
    let writes = 0
    const fixture = await fixtureOf({
      provenReplayEvidence: true,
      now: () => 1_800_000_000_000,
      executorResult: () => {
        writes += 1
        if (writes === 1) throw new Error('lost receipt')
        return {
          isError: false,
          value: {
            structuredContent: { id: 'task-1', kind: 'video', channel: 'ark', created_at: '2026-12-15T08:00:00Z', status: 'queued', idempotentReplay: true, robotId: 'bot-1' },
            content: [],
          },
          content: [],
        } as ToolExecutionResult
      },
      taskGetResult: mode === 'transient'
        ? () => { throw new Error('read interruption') }
        : () => ({
          isError: false,
          value: { structuredContent: { id: 'task-1', kind: 'video', robotId: 'other', status: 'running', outputs: [] }, content: [] },
          content: [],
        } as ToolExecutionResult),
    })
    try {
      registerConfirmation(fixture, 1)
      const first = await confirmOf(fixture, 1)
      assert.ok(!first.ok && first.reason === 'uncertain', `mode=${mode}`)
      registerConfirmation(fixture, 1, 'retry', 'retry')
      const arrival = fixture.ops.arrivals.consume(SESSION, 'bot|chat-confirm-retry')
      assert.ok(arrival !== undefined, `mode=${mode}`)
      const retry = await fixture.ops.retryOriginalSubmission(SESSION, { arrival, signal: new AbortController().signal })
      assert.ok(retry.ok, `mode=${mode}`)
      const [row] = fixture.ops.store.ofSession(SESSION)
      assert.ok(row?.taskId !== undefined, `mode=${mode}`)
      // 核对没成功如实说明，不伪报「仍在生成中」，受理 id 照常保留。
      const text = JSON.stringify(fixture.host.texts.map(item => item.content))
      assert.ok(text.includes('稍后会自动再试'), `mode=${mode} text: ${text}`)
      assert.equal(text.includes('仍在生成中'), false, `mode=${mode}`)
      assert.ok(row.wait.lastQueryError !== undefined, `mode=${mode} keeps the query error`)
      // 「稍后会自动再试」必须真实排程：恰好一个首段续查计时器，且手动核对未消耗冻结预算。
      assert.equal(captured.length, 1, `mode=${mode} scheduled retries: ${String(captured.length)}`)
      assert.equal(row.wait.fastUsed + row.wait.slowUsed, 0, `mode=${mode} budget untouched`)
    } finally {
      await fixture.cleanup()
      for (const handle of captured) originalClearTimeout(handle)
      globalThis.setTimeout = originalSetTimeout
      globalThis.clearTimeout = originalClearTimeout
    }
  }
})

test('挂载后身份漂移：自动到期读前拦截不发读请求，恢复后手查仍可核对', async () => {
  const clock = new ManualPollClock()
  let session = sessionRecordOf()
  const fixture = await fixtureOf({ pollClock: clock, now: () => clock.now() })
  fixture.ops.provideFaces({ sessionRecordOf: () => session })
  try {
    registerConfirmation(fixture, 1)
    const confirmed = await confirmOf(fixture, 1)
    assert.ok(confirmed.ok)
    const [row] = fixture.ops.store.ofSession(SESSION)
    assert.ok(row?.taskId !== undefined)
    const getsAt = (): number => fixture.calls.filter(call => call.name === INNER_GET_TOOL).length
    const before = getsAt()
    session = { ...sessionRecordOf(), generation: 2 }
    assert.equal(clock.tick(), true, 'acceptance scheduled the first due tick')
    assert.equal(getsAt(), before, 'drifted identity must not issue reads')
    assert.equal(clock.pending.size, 0, 'observation stops after drift')
    session = sessionRecordOf()
    const text = await fixture.ops.progressAfterPoll(SESSION, clock.now())
    assert.equal(getsAt(), before + 1, 'restored identity allows exactly one manual read')
    assert.ok(text.includes('正在生成'), text)
  } finally {
    await fixture.cleanup()
  }
})

test('身份漂移后进度不投影未决提交，查询挂起期间漂移不投影原任务事实', async () => {
  // 未决提交的 idle 分支：身份漂移后按身份变化说明，不提示可能已占用生成次数。
  {
    const fixture = await fixtureOf({ executorResult: () => { throw new Error('lost receipt') } })
    try {
      registerConfirmation(fixture, 1)
      const first = await confirmOf(fixture, 1)
      assert.ok(!first.ok && first.reason === 'uncertain')
      fixture.ops.provideFaces({ sessionRecordOf: () => ({ ...sessionRecordOf(), generation: 2 }) })
      const idle = fixture.ops.progressOf(SESSION, Date.now())
      assert.ok(idle.includes('身份已变化'), idle)
      assert.equal(idle.includes('生成次数'), false, idle)
      const after = await fixture.ops.progressAfterPoll(SESSION, Date.now())
      assert.ok(after.includes('身份已变化'), after)
      assert.equal(after.includes('生成次数'), false, after)
    } finally {
      await fixture.cleanup()
    }
  }
  // await 挂起期间漂移：查询返回后不把任务事实投影给变化后的身份。
  {
    const fixture = await fixtureOf({})
    try {
      registerConfirmation(fixture, 1)
      const confirmed = await confirmOf(fixture, 1)
      assert.ok(confirmed.ok)
      const gate = Promise.withResolvers<void>()
      let session = sessionRecordOf()
      fixture.ops.provideFaces({ sessionRecordOf: () => session })
      fixture.ops.attachExecutor(SESSION, {
        execute: async (_callId, toolName) => {
          fixture.calls.push({ name: toolName, args: {} })
          if (toolName === INNER_GET_TOOL) await gate.promise
          return {
            isError: false,
            value: { structuredContent: { id: 'task-1', kind: 'video', robotId: 'bot-1', status: 'running', outputs: [] }, content: [] },
            content: [],
          } as ToolExecutionResult
        },
      })
      const pending = fixture.ops.progressAfterPoll(SESSION, Date.now())
      for (let i = 0; i < 10; i += 1) await new Promise(resolve => setImmediate(resolve))
      assert.ok(fixture.calls.some(call => call.name === INNER_GET_TOOL), 'read in flight')
      session = { ...sessionRecordOf(), generation: 2 }
      gate.resolve()
      const text = await pending
      assert.ok(text.includes('身份已变化'), text)
      assert.equal(text.includes('仍在生成中'), false, text)
    } finally {
      await fixture.cleanup()
    }
  }
})

/** 安装计数上传授权的 Workbench 面；授权行为与夹具默认一致，返回读取次数的句柄。 */
function countingAuthorizationsOf(fixture: Fixture): { count(): number } {
  let count = 0
  fixture.ops.provideFaces({
    workbenchOf: () => ({
      callTool: async () => {
        count += 1
        return {
          structuredContent: {
            method: 'PUT',
            url: tosUrl,
            headers: { 'content-type': 'image/png' },
            publicUrl,
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            maxBytes: 1024 * 1024,
          },
          content: [],
        }
      },
    }),
  })
  return { count: () => count }
}

/** 在目标 phase 首次落盘时注入一次变化的持久化替身；mount 在夹具搭好后调用。 */
function mutationAtPhaseOf(
  phase: 'claimed' | 'uploading' | 'prepared' | 'dispatching',
  fire: (fixture: Fixture) => void,
): { persister: OperationPersister; mount(fixture: Fixture): void } {
  let fired = false
  let injected: Fixture | undefined
  return {
    persister: {
      loadAll: async () => [],
      remove: async () => {},
      put: async record => {
        if (fired || record.phase !== phase) return
        fired = true
        if (injected !== undefined) fire(injected)
      },
    },
    mount: fixture => { injected = fixture },
  }
}

test('占用或上传落盘期间资格变化：首个上传授权与 PUT 都为零、不创建', async t => {
  const cases: { label: string; phase: 'claimed' | 'uploading'; prepare: (fixture: Fixture) => void }[] = [
    {
      label: '占用落盘后更换归属所有者',
      phase: 'claimed',
      prepare: fixture => fixture.ops.provideFaces({ sessionRecordOf: () => ({ ...sessionRecordOf(), owner: 'new-owner' }) }),
    },
    {
      label: '上传落盘后更换归属所有者',
      phase: 'uploading',
      prepare: fixture => fixture.ops.provideFaces({ sessionRecordOf: () => ({ ...sessionRecordOf(), owner: 'new-owner' }) }),
    },
    {
      label: '上传落盘后主聊天失去写权限',
      phase: 'uploading',
      prepare: fixture => fixture.ops.provideFaces({ sessionRecordOf: () => ({ ...sessionRecordOf(), bindings: [{ chat: CHAT, writable: false, home: true }] }) }),
    },
    {
      label: '上传落盘后草稿版本推进',
      phase: 'uploading',
      prepare: fixture => { fixture.ops.drafts.bump(SESSION) },
    },
    {
      label: '上传落盘后执行面被注销',
      phase: 'uploading',
      prepare: fixture => { fixture.ops.detachExecutor(SESSION) },
    },
    {
      label: '上传落盘后同版更换草稿身份',
      phase: 'uploading',
      prepare: fixture => { Object.assign(fixture.ops.drafts.of(SESSION), { draftId: crypto.randomUUID() }) },
    },
  ]
  for (const item of cases) {
    await t.test(item.label, async () => {
      const hook = mutationAtPhaseOf(item.phase, item.prepare)
      const fixture = await fixtureOf({ persister: hook.persister })
      hook.mount(fixture)
      const authorizations = countingAuthorizationsOf(fixture)
      const counter = countingFetch()
      try {
        registerConfirmation(fixture, 1)
        const outcome = await confirmOf(fixture, 1)
        assert.ok(!outcome.ok, 'must refuse to create')
        assert.equal(authorizations.count(), 0, 'must not authorize any upload')
        assert.equal(counter.count(), 0, 'must not PUT any image')
        assert.equal(fixture.calls.length, 0, 'must not call the inner create')
      } finally {
        counter.restore()
        await fixture.cleanup()
      }
    })
  }
})

test('prepared 与 dispatching 落盘后草稿身份或槽位变化：上传已完成但不再创建', async t => {
  const newDraftIdOf = (): (fixture: Fixture) => void => fixture => {
    Object.assign(fixture.ops.drafts.of(SESSION), { draftId: crypto.randomUUID() })
  }
  const cases: { label: string; phase: 'prepared' | 'dispatching'; prepare: (fixture: Fixture) => void }[] = [
    { label: 'prepared 落盘后同版更换草稿身份', phase: 'prepared', prepare: newDraftIdOf() },
    { label: 'dispatching 落盘后同版更换草稿身份', phase: 'dispatching', prepare: newDraftIdOf() },
    {
      label: 'dispatching 落盘后替换原槽位',
      phase: 'dispatching',
      prepare: fixture => {
        const front = fixture.ops.drafts.of(SESSION).slots.get('front')
        assert.ok(front !== undefined)
        front.stagedId = 'replaced'
      },
    },
    { label: 'prepared 落盘后草稿版本推进', phase: 'prepared', prepare: fixture => { fixture.ops.drafts.bump(SESSION) } },
  ]
  for (const item of cases) {
    await t.test(item.label, async () => {
      const hook = mutationAtPhaseOf(item.phase, item.prepare)
      const fixture = await fixtureOf({ persister: hook.persister })
      hook.mount(fixture)
      const counter = countingFetch()
      try {
        registerConfirmation(fixture, 1)
        const outcome = await confirmOf(fixture, 1)
        assert.ok(!outcome.ok, 'must not report acceptance')
        assert.equal(counter.count(), 5, 'uploads already settled before the change')
        assert.equal(fixture.calls.length, 0, 'must not call the inner create')
      } finally {
        counter.restore()
        await fixture.cleanup()
      }
    })
  }
  // 原稿未变的正常对照：同样五次上传、恰好一次创建、正常受理。
  const fixture = await fixtureOf()
  const counter = countingFetch()
  try {
    registerConfirmation(fixture, 1)
    const outcome = await confirmOf(fixture, 1)
    assert.ok(outcome.ok && !outcome.reused, 'unchanged draft must be accepted')
    assert.equal(counter.count(), 5, 'unchanged draft uploads all five images')
    assert.equal(fixture.calls.length, 1, 'unchanged draft creates exactly once')
  } finally {
    counter.restore()
    await fixture.cleanup()
  }
})

test('确认前素材删掉：零授权零上传零创建，失效移除推进草稿版本', async () => {
  const fixture = await fixtureOf()
  const authorizations = countingAuthorizationsOf(fixture)
  const counter = countingFetch()
  try {
    const originalRevision = fixture.ops.drafts.of(SESSION).revision
    const slot = fixture.ops.drafts.of(SESSION).slots.get('front')
    assert.ok(slot !== undefined)
    await rm(stagedPathsOf(fixture, slot.stagedId).bin)
    registerConfirmation(fixture, 1)
    const outcome = await confirmOf(fixture, 1)
    assert.ok(!outcome.ok, 'missing staged media must refuse to create')
    assert.equal(authorizations.count(), 0, 'missing staged media must not authorize any upload')
    assert.equal(counter.count(), 0, 'missing staged media must not PUT any image')
    assert.equal(fixture.calls.length, 0, 'missing staged media must not call the inner create')
    const live = fixture.ops.drafts.of(SESSION)
    assert.ok(live.revision > originalRevision, 'invalidated removal must advance the draft revision')
    assert.equal(live.shownRevision, undefined, 'invalidated removal must withdraw the shown revision')
  } finally {
    counter.restore()
    await fixture.cleanup()
  }
})

test('受理后素材删掉，重复确认仍走原意图：零新上传零新创建', async () => {
  const fixture = await fixtureOf({ quotaBalance: 1 })
  const counter = countingFetch()
  try {
    registerConfirmation(fixture, 1)
    const first = await confirmOf(fixture, 1)
    assert.ok(first.ok && !first.reused, 'the first confirmation must be accepted')
    assert.equal(counter.count(), 5)
    assert.equal(fixture.calls.length, 1)
    const slot = fixture.ops.drafts.of(SESSION).slots.get('front')
    assert.ok(slot !== undefined)
    await rm(stagedPathsOf(fixture, slot.stagedId).bin)
    registerConfirmation(fixture, 1, '确认生成', 'repeated')
    const second = await confirmOf(fixture, 1, 'bot|chat-confirm-repeated')
    assert.ok(second.ok && second.reused, 'the duplicate must reuse the accepted intent even with media gone')
    assert.equal(counter.count(), 5, 'the reused intent must not upload again')
    assert.equal(fixture.calls.length, 1, 'the reused intent must not create again')
    assert.equal(fixture.ops.store.ofSession(SESSION).length, 1, 'the duplicate must not open a second intent')
  } finally {
    counter.restore()
    await fixture.cleanup()
  }
})

test('内部创建的未消费许可：本会话重置、摘除、替换、取消与卸载立即撤权，释放后无残留', async t => {
  const cases: { label: string; revokes: boolean }[] = [
    { label: 'control', revokes: false },
    { label: 'other-session-reset', revokes: false },
    { label: 'same-session-reset', revokes: true },
    { label: 'executor-detach', revokes: true },
    { label: 'executor-replace', revokes: true },
    { label: 'abort', revokes: true },
    { label: 'dispose', revokes: true },
  ]
  for (const item of cases) {
    await t.test(item.label, async () => {
      const fixture = await fixtureOf()
      const entered = Promise.withResolvers<{ callId: string; tool: string }>()
      const release = Promise.withResolvers<void>()
      const controller = new AbortController()
      let shutdown: Promise<void> | undefined
      try {
        fixture.ops.attachExecutor(SESSION, {
          execute: async (callId, toolName) => {
            entered.resolve({ callId, tool: toolName })
            await release.promise
            throw new Error('local fixture ended')
          },
        })
        registerConfirmation(fixture, 1)
        const pending = fixture.ops.confirm(
          { sessionId: SESSION, messageKey: 'bot|chat-confirm-1', revision: 1, config: CONFIG, staging: { dir: fixture.stagingDir, ttlMs: 7_200_000 } },
          { callId: 'permit-life', signal: controller.signal },
        )
        const inner = await entered.promise
        const live = (): boolean => fixture.ops.permits.hasLive(inner.callId, inner.tool, SESSION)
        assert.ok(live(), 'the executor must hold a live permit')
        if (item.label === 'other-session-reset') fixture.ops.resetSession('another-session', 1)
        if (item.label === 'same-session-reset') fixture.ops.resetSession(SESSION, 1)
        if (item.label === 'executor-detach') fixture.ops.detachExecutor(SESSION)
        if (item.label === 'executor-replace') fixture.ops.attachExecutor(SESSION, { execute: async () => { throw new Error('unused') } })
        if (item.label === 'abort') controller.abort()
        if (item.label === 'dispose') shutdown = fixture.ops.dispose()
        const during = live()
        release.resolve()
        const outcome = await pending
        await shutdown
        assert.equal(during, !item.revokes, 'revocation must be immediate')
        assert.ok(!live(), 'no permit residue after the executor settles')
        assert.ok(!outcome.ok, 'an interrupted executor must not report acceptance')
      } finally {
        release.resolve()
        await fixture.cleanup()
      }
    })
  }
})

/** 内存持久化面：恢复回归需要分件结算经操作账本落盘可读。 */
function resumePersisterOf(): OperationPersister {
  const rows = new Map<string, OperationRecord>()
  return {
    loadAll: async () => [...rows.values()],
    put: async record => { rows.set(record.operationId, structuredClone(record)) },
    remove: async id => { rows.delete(id) },
  }
}

test('执行面接入按启动恢复同口径逐条核准：已确认链接的记录不再查原任务，缺收尾记录补收尾落盘，归档记录不动', async () => {
  const succeededGet = (): ToolExecutionResult => ({
    isError: false,
    value: {
      structuredContent: { id: 'task-1', kind: 'video', robotId: 'bot-1', status: 'succeeded', outputs: [{ type: 'video', url: 'https://media.example.test/film.mp4', expires_at: null }] },
      content: [],
    },
    content: [],
  } as ToolExecutionResult)
  const fixture = await fixtureOf({ persister: resumePersisterOf() })
  try {
    registerConfirmation(fixture, 1)
    const outcome = await confirmOf(fixture, 1)
    assert.ok(outcome.ok)
    const record = outcome.ok ? outcome.record : undefined
    assert.ok(record !== undefined)
    assert.ok(record.ownership !== undefined, '正向受理种子必须固化原会话归属材料')
    const terminalWait: OperationRecord['wait'] = { ...record.wait, status: 'terminal' as const, terminal: { status: 'succeeded' as const } }
    // 同会话再种两条终态记录：一条交付已完结（文件明确失败且链接已确认），一条
    // 已归档且缺收尾。逐条核准后只有缺收尾的第一条需要动作，两条都不再查原任务。
    const completed = await fixture.ops.store.mutate(record.operationId, ['accepted'], current => ({
      ...current,
      wait: terminalWait,
      parts: [
        { kind: 'video_file', attempt: 1, sendOperationId: sendOperationIdOf(record.operationId, 'video_file', 1), payloadDigest: 'd'.repeat(64), state: 'failed', updatedAt: 2 },
        { kind: 'video_link', attempt: 1, sendOperationId: sendOperationIdOf(record.operationId, 'video_link', 1), payloadDigest: 'e'.repeat(64), state: 'confirmed', updatedAt: 3 },
      ],
    }))
    assert.ok(completed.ok)
    // 与装配读入同构：持久化分件重建交付去重事实，恢复循环按分件状态定分支。
    if (completed.ok) for (const part of completed.record.parts) fixture.ops.delivery.seedPart(record.operationId, part)
    // 缺收尾记录：文件已确认仅缺收尾——重挂执行面后照常补收尾。
    const pairClaim = await fixture.ops.store.begin({
      sessionId: SESSION, generation: 1, revision: record.revision + 1, confirmationMessageKey: `${record.confirmationMessageKey}-pair`,
      botId: record.botId, homeChat: CHAT, spec: record.spec, ownership: record.ownership,
    })
    assert.ok(pairClaim.ok && !pairClaim.reused)
    const pairId = pairClaim.ok ? pairClaim.record.operationId : ''
    for (const phase of ['uploading', 'prepared', 'dispatching'] as const) {
      const current = fixture.ops.store.of(pairId)?.phase
      assert.ok(current !== undefined)
      const step = await fixture.ops.store.mutate(pairId, [current], item => ({ ...item, phase }))
      assert.ok(step.ok)
    }
    const pair = await fixture.ops.store.mutate(pairId, ['dispatching'], item => ({
      ...item, phase: 'accepted' as const, taskId: 'task-1',
      wait: terminalWait,
      parts: [{ kind: 'video_file', attempt: 1, sendOperationId: sendOperationIdOf(pairId, 'video_file', 1), payloadDigest: 'd'.repeat(64), state: 'confirmed', updatedAt: 2 }],
    }))
    assert.ok(pair.ok)
    if (pair.ok) for (const part of pair.record.parts) fixture.ops.delivery.seedPart(pairId, part)
    const archivedClaim = await fixture.ops.store.begin({
      sessionId: SESSION, generation: 1, revision: record.revision + 2, confirmationMessageKey: `${record.confirmationMessageKey}-archived`,
      botId: record.botId, homeChat: CHAT, spec: record.spec, ownership: record.ownership,
    })
    assert.ok(archivedClaim.ok && !archivedClaim.reused)
    const archivedId = archivedClaim.ok ? archivedClaim.record.operationId : ''
    for (const phase of ['uploading', 'prepared', 'dispatching'] as const) {
      const current = fixture.ops.store.of(archivedId)?.phase
      assert.ok(current !== undefined)
      const step = await fixture.ops.store.mutate(archivedId, [current], item => ({ ...item, phase }))
      assert.ok(step.ok)
    }
    const archived = await fixture.ops.store.mutate(archivedId, ['dispatching'], item => ({
      ...item, phase: 'accepted' as const, taskId: 'task-1', archivedAt: 2,
      wait: terminalWait,
      parts: [{ kind: 'video_file', attempt: 1, sendOperationId: sendOperationIdOf(archivedId, 'video_file', 1), payloadDigest: 'd'.repeat(64), state: 'confirmed', updatedAt: 2 }],
    }))
    assert.ok(archived.ok)
    if (archived.ok) for (const part of archived.record.parts) fixture.ops.delivery.seedPart(archivedId, part)
    // 重新登记执行面触发恢复循环：查询若发生即违规——已完结记录的链接分件不再
    // 核对原任务，归档记录也不再补投。
    let reads = 0
    fixture.ops.attachExecutor(SESSION, {
      execute: async (_callId, toolName) => {
        if (toolName === INNER_GET_TOOL) {
          reads += 1
          return succeededGet()
        }
        throw new Error('unexpected inner create on resume')
      },
    })
    const textsBefore = fixture.host.texts.length
    // 有界等待缺收尾记录的收尾结算落盘（账本读数确定性）；已完结与归档记录全程零动作。
    for (let round = 0; round < 200; round += 1) {
      const part = fixture.ops.store.of(pairId)?.parts.find(item => item.kind === 'video_receipt')
      if (part?.state === 'confirmed') break
      await new Promise(resolve => setImmediate(resolve))
    }
    assert.equal(reads, 0, '已确认链接的记录不再查原任务')
    const texts = fixture.host.texts.slice(textsBefore).map(entry => JSON.stringify(entry.content))
    assert.equal(texts.length, 1, `恢复恰为缺收尾记录的收尾一件：实为 ${texts.length}`)
    assert.match(texts[0] ?? '', /请查收上方的视频文件/u, '缺收尾记录照常补收尾')
    const pairParts = fixture.ops.store.of(pairId)?.parts ?? []
    assert.ok(pairParts.some(part => part.kind === 'video_receipt' && part.state === 'confirmed'), '收尾分件结算落盘已确认')
    const archivedParts = fixture.ops.store.of(archivedId)?.parts ?? []
    assert.ok(!archivedParts.some(part => part.kind === 'video_receipt'), '已归档记录不补收尾')
    // 续跑登记为在途工作：卸载排空等待其收场，收场后不再有新增投递。
    await fixture.ops.dispose()
  } finally {
    await fixture.cleanup()
  }
})

test('执行面更替期间的在途续跑不重复投递：替换执行面零调用，恰一次补发', async () => {
  const fixture = await fixtureOf({ persister: resumePersisterOf() })
  try {
    registerConfirmation(fixture, 1)
    const outcome = await confirmOf(fixture, 1)
    assert.ok(outcome.ok)
    const record = outcome.ok ? outcome.record : undefined
    assert.ok(record !== undefined)
    // 文件明确失败且链接从未发起：续跑需按原 ID 只读核对原任务后改发链接。
    const failed = await fixture.ops.store.mutate(record.operationId, ['accepted'], current => ({
      ...current,
      wait: { ...current.wait, status: 'terminal' as const, terminal: { status: 'succeeded' as const } },
      parts: [{ kind: 'video_file', attempt: 1, sendOperationId: sendOperationIdOf(record.operationId, 'video_file', 1), payloadDigest: 'd'.repeat(64), state: 'failed', updatedAt: 2 }],
    }))
    assert.ok(failed.ok)
    if (failed.ok) for (const part of failed.record.parts) fixture.ops.delivery.seedPart(record.operationId, part)
    const gate = Promise.withResolvers<void>()
    let reads = 0
    fixture.ops.attachExecutor(SESSION, {
      execute: async (_callId, toolName) => {
        if (toolName !== INNER_GET_TOOL) throw new Error('unexpected inner create on resume')
        reads += 1
        await gate.promise
        return {
          isError: false,
          value: {
            structuredContent: { id: 'task-1', kind: 'video', robotId: 'bot-1', status: 'succeeded', outputs: [{ type: 'video', url: 'https://media.example.test/film.mp4', expires_at: null }] },
            content: [],
          },
          content: [],
        } as ToolExecutionResult
      },
    })
    assert.equal(reads, 1, '续跑的只读核对已在途')
    // 查询在途时替换执行面：并发续跑并入第一次，替换面不得被触碰，也不产生第二次投递。
    let replacementCalls = 0
    fixture.ops.attachExecutor(SESSION, {
      execute: async () => {
        replacementCalls += 1
        throw new Error('replacement executor must not run')
      },
    })
    gate.resolve()
    // 有界等待在途续跑收场（链接分件结算落盘）后再断言投递事实；卸载排空只验证收场后无新增投递。
    for (let round = 0; round < 200; round += 1) {
      const part = fixture.ops.store.of(record.operationId)?.parts.find(item => item.kind === 'video_link')
      if (part?.state === 'confirmed') break
      await new Promise(resolve => setImmediate(resolve))
    }
    assert.equal(reads, 1, '迟到更替不重发查询')
    assert.equal(replacementCalls, 0, '替换执行面不承接在途续跑的补查')
    const texts = fixture.host.texts.map(entry => JSON.stringify(entry.content))
    const links = texts.filter(text => text.includes('请点击链接查看'))
    assert.equal(links.length, 1, `迟到更替后恰一次补发链接：实为 ${links.length}`)
    const linkPart = fixture.ops.store.of(record.operationId)?.parts.find(part => part.kind === 'video_link')
    assert.equal(linkPart?.state, 'confirmed', '链接分件结算落盘已确认')
    await fixture.ops.dispose()
  } finally {
    await fixture.cleanup()
  }
})

test('执行面接入的续跑纳入卸载排空：dispose 等待在途收场，续跑查询遵从卸载中止', async () => {
  const fixture = await fixtureOf({ persister: resumePersisterOf() })
  try {
    registerConfirmation(fixture, 1)
    const outcome = await confirmOf(fixture, 1)
    assert.ok(outcome.ok)
    const record = outcome.ok ? outcome.record : undefined
    assert.ok(record !== undefined)
    const failed = await fixture.ops.store.mutate(record.operationId, ['accepted'], current => ({
      ...current,
      wait: { ...current.wait, status: 'terminal' as const, terminal: { status: 'succeeded' as const } },
      parts: [{ kind: 'video_file', attempt: 1, sendOperationId: sendOperationIdOf(record.operationId, 'video_file', 1), payloadDigest: 'd'.repeat(64), state: 'failed', updatedAt: 2 }],
    }))
    assert.ok(failed.ok)
    if (failed.ok) for (const part of failed.record.parts) fixture.ops.delivery.seedPart(record.operationId, part)
    const gate = Promise.withResolvers<void>()
    let resumeSignal: AbortSignal | undefined
    fixture.ops.attachExecutor(SESSION, {
      execute: async (_callId, _toolName, _args, signal) => {
        resumeSignal = signal
        await gate.promise
        return {
          isError: false,
          value: {
            structuredContent: { id: 'task-1', kind: 'video', robotId: 'bot-1', status: 'succeeded', outputs: [{ type: 'video', url: 'https://media.example.test/film.mp4', expires_at: null }] },
            content: [],
          },
          content: [],
        } as ToolExecutionResult
      },
    })
    assert.ok(resumeSignal !== undefined, '续跑的只读核对已在途')
    const textsBefore = fixture.host.texts.length
    const drained = fixture.ops.dispose()
    let settled = false
    void drained.then(() => { settled = true })
    for (let round = 0; round < 8; round += 1) await new Promise(resolve => setImmediate(resolve))
    assert.ok(!settled, '卸载排空必须等待在途续跑收场')
    assert.ok(resumeSignal.aborted, '续跑查询的中止信号遵从卸载中止')
    gate.resolve()
    await drained
    const texts = fixture.host.texts.slice(textsBefore).map(entry => JSON.stringify(entry.content))
    assert.equal(texts.length, 0, '卸载中止后不再投递')
  } finally {
    await fixture.cleanup()
  }
})

// ---------------------------------------------------------------------------------------------------------------
// 生成通知分段的业务就绪计时：ready 锁定在生成回执确认可用的时刻，受理落盘、
// 通知分件的发送前落盘与 im.send 全程计入；首次受理、兜底补发与同键重放一致。

/** 受理成功的创建回执；与默认执行面脚本同形。 */
function acceptedCreationResult(): ToolExecutionResult {
  return {
    isError: false,
    value: {
      structuredContent: {
        id: 'task-1',
        kind: 'video',
        channel: 'ark',
        status: 'queued',
        created_at: '2026-12-15T00:00:00Z',
        idempotentReplay: false,
        robotId: 'bot-1',
      },
      content: [],
    },
    content: [],
  } as ToolExecutionResult
}

/** 同键重放的受理快照回执；告知 T 已受理原任务。 */
function replayedAcceptanceResult(): ToolExecutionResult {
  return {
    isError: false,
    value: {
      structuredContent: {
        id: 'task-1',
        kind: 'video',
        channel: 'ark',
        status: 'queued',
        created_at: '2026-12-15T00:00:00Z',
        idempotentReplay: true,
        robotId: 'bot-1',
      },
      content: [],
    },
    content: [],
  } as ToolExecutionResult
}

test('生成通知分段覆盖受理落盘等待：ready 锁定在生成回执确认可用时刻', async () => {
  const samples: LatencySample[] = []
  let readyAt = Number.NaN
  let putBeginAt = Number.NaN
  let issuedAt = Number.NaN
  let delayed = false
  const fixture = await fixtureOf({
    latencySink: { record: sample => samples.push(sample) },
    persister: {
      loadAll: async () => [],
      remove: async () => {},
      put: async record => {
        if (!delayed && record.phase === 'accepted' && record.parts.length === 0) {
          delayed = true
          putBeginAt = performance.now()
          await new Promise(resolve => setTimeout(resolve, 50))
        }
      },
    },
    executorResult: () => {
      readyAt = performance.now()
      return acceptedCreationResult()
    },
  })
  try {
    const originalSend = fixture.host.im.send
    fixture.host.im.send = async (...args: Parameters<typeof originalSend>): Promise<ImSendResult> => {
      issuedAt = performance.now()
      return originalSend(...args)
    }
    registerConfirmation(fixture, 1)
    const outcome = await confirmOf(fixture, 1)
    assert.ok(outcome.ok)
    assert.equal(fixture.host.texts.length, 1)
    assert.equal(delayed, true, '受理落盘延迟已注入')
    assert.equal(samples.length, 1)
    const sample = samples[0]
    assert.ok(sample !== undefined)
    assert.equal(sample.scene, LatencyScenes.generatingNotice)
    assert.ok(sample.readyAt <= putBeginAt, `锁定时刻不晚于受理落盘开始：${sample.readyAt.toFixed(2)} <= ${putBeginAt.toFixed(2)}`)
    const measured = (sample.imSendAt ?? 0) - sample.readyAt
    assert.ok(measured >= 45, `分段覆盖受理落盘等待：${measured.toFixed(2)}ms`)
    const actual = issuedAt - readyAt
    assert.ok(Math.abs(measured - actual) < 30, `样本与真实窗口一致：${measured.toFixed(2)} vs ${actual.toFixed(2)}`)
  } finally {
    await fixture.cleanup()
  }
})

test('生成通知分段：兜底句与首条锁定同一业务就绪时刻', async () => {
  const samples: LatencySample[] = []
  const fixture = await fixtureOf({ latencySink: { record: sample => samples.push(sample) } })
  try {
    fixture.host.im.send = async (): Promise<ImSendResult> =>
      samples.length === 0 ? { status: 'failed', error: 'refused' } : { status: 'confirmed' }
    registerConfirmation(fixture, 1)
    const outcome = await confirmOf(fixture, 1)
    assert.ok(outcome.ok)
    assert.equal(samples.length, 2, '首条明确未发后补发兜底句，两段各一条分段')
    const first = samples[0]
    const fallback = samples[1]
    assert.ok(first !== undefined && fallback !== undefined)
    assert.equal(first.receiptStatus, 'failed', '首条明确未发')
    assert.equal(fallback.receiptStatus, 'confirmed', '兜底句送达')
    assert.notEqual(first.correlationId, fallback.correlationId, '首条与兜底句是不同分件')
    assert.equal(fallback.readyAt, first.readyAt, '兜底句锁定与首条同一业务就绪时刻')
  } finally {
    await fixture.cleanup()
  }
})

test('同键重放受理的分段同样锁定生成回执确认可用时刻', async () => {
  const samples: LatencySample[] = []
  let pollBeganAt = Number.NaN
  const fixture = await fixtureOf({
    latencySink: { record: sample => samples.push(sample) },
    executorResult: replayedAcceptanceResult,
    taskGetResult: () => {
      pollBeganAt = performance.now()
      return {
        isError: false,
        value: { structuredContent: { id: 'task-1', kind: 'video', robotId: 'bot-1', status: 'running' }, content: [] },
        content: [],
      } as ToolExecutionResult
    },
  })
  try {
    registerConfirmation(fixture, 1)
    const outcome = await confirmOf(fixture, 1)
    assert.ok(outcome.ok)
    assert.equal(fixture.host.texts.length, 1, '重放受理只发真实进度一句')
    assert.equal(samples.length, 1)
    const sample = samples[0]
    assert.ok(sample !== undefined)
    assert.equal(sample.scene, LatencyScenes.generatingNotice)
    assert.ok(sample.readyAt <= pollBeganAt, `锁定时刻不晚于重放只读核对：${sample.readyAt.toFixed(2)} <= ${pollBeganAt.toFixed(2)}`)
  } finally {
    await fixture.cleanup()
  }
})

// ---------------------------------------------------------------------------------------------------------------
// 明确拒绝说明的分段计时走外层工具入口（`runVideoGenerate`）：拒绝说明由工具层的
// 生产分支发出。验收单 §4.1 受理/拒绝口径：`ready` 锁定在收到可判定结果（创建回
// 执）时，其后的拒绝写回落盘等待计入分段，不得移到起点之前；发送不早于落盘完成。

/** 外层确认工具夹具：齐五角真实暂存、已展示已授权、内层创建脚本可注入。 */
async function toolConfirmFixtureOf(options: {
  latencySink?: LatencySink
  persister?: OperationPersister
  executorResult?: () => ToolExecutionResult | Promise<ToolExecutionResult>
} = {}): Promise<{
  ops: WeixinVideoOps
  host: MediaToolHost
  calls: { name: string; args: Record<string, unknown> }[]
  texts: { content: unknown; options: unknown }[]
  stagingDir: string
  /** 登记带展示授权的确认到达并补全；返回 relay 消息 id 供本轮事件构造。 */
  admitConfirmation(): string
  cleanup(): Promise<void>
}> {
  const stagingDir = await mkdtemp(join(tmpdir(), 'video-confirm-tool-'))
  const delivery = deliveryHostOf()
  const calls: { name: string; args: Record<string, unknown> }[] = []
  const restoreFetch = installFetchDouble()
  const ops = new WeixinVideoOps(delivery, {
    ...(options.persister === undefined ? {} : { persister: options.persister }),
    ...(options.latencySink === undefined ? {} : { latencySink: options.latencySink }),
    recordTtlMs: 3_600_000,
    maxRecordsPerSession: 8,
    wait: { minSeconds: 1, maxSeconds: 30, pollIntervalSeconds: 10, maxPolls: 36, continuationIntervalSeconds: 30, continuationMaxPolls: 6 },
    generation: CONFIG.generation,
  })
  const index = new StagingIndex()
  for (const [position, angle] of ANGLES.entries()) {
    const staged = await stageMedia({ im: { media: { readFile: async (): Promise<ImMediaFileItem> => ({
      ref: { message: brandString<ImMessageKey>(`m-${position}`), chat: CHAT, seq: position + 1, index: 1, kind: 'image', src: `https://media.test/${position}.png`, name: `${position}.png` },
      mime: 'image/png',
      bytes: SAMPLE_IMAGE.byteLength,
      data: SAMPLE_IMAGE,
    }) } } }, CHAT, `${position + 1}.1`, new AbortController().signal, {
      dir: stagingDir, maxBytes: 10485760, ttlMs: 7_200_000, sessionId: SESSION, index,
    })
    const filling = ops.drafts.of(SESSION)
    filling.ordinals.set(`${position + 1}.1`, position + 1)
    filling.slots.set(angle, { mediaId: `${position + 1}.1`, ordinal: position + 1, stagedId: staged.stagedId })
  }
  const draft = ops.drafts.of(SESSION)
  draft.specDigest = specFingerprintOf(WORKFLOW, CONFIG.generation)
  draft.shownRevision = draft.revision
  const record = sessionRecordOf()
  const identity = sessionIdentityOf(record)
  if (identity.generation === undefined || identity.chat === undefined || identity.botId === undefined || identity.ownership === undefined) {
    throw new Error('fixture session record lacks complete identity')
  }
  ops.arrivals.markDisplayed(SESSION, {
    draftId: draft.draftId,
    revision: draft.revision,
    generation: identity.generation,
    chat: identity.chat,
    botId: identity.botId,
    ownership: identity.ownership,
  })
  const executor: InnerExecutor = {
    execute: async (_callId, toolName, args) => {
      calls.push({ name: toolName, args })
      const scripted = options.executorResult
      if (scripted !== undefined) return scripted()
      throw new Error(`unexpected inner call: ${toolName}`)
    },
  }
  ops.attachExecutor(SESSION, executor)
  // 合成主聊天键解析不出原用户段，认领发送者回落本轮触发消息；登记时保存它。
  let triggerMessage: ImMessage | undefined
  const host: MediaToolHost = {
    ops,
    im: {
      send: delivery.im.send,
      sessions: {
        of: delivery.im.sessions.of,
        get: delivery.im.sessions.get,
        trigger: (id: SessionId) => (String(id) === SESSION ? triggerMessage : undefined),
      },
      media: { readFile: async (): Promise<ImMediaFileItem> => {
        throw new Error('media reads are unused in tool confirm tests')
      } },
    },
    workbench: { callTool: async () => ({
      structuredContent: {
        method: 'PUT',
        url: tosUrl,
        headers: { 'content-type': 'image/png' },
        publicUrl,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        maxBytes: 1024 * 1024,
      },
      content: [],
    }) },
    angles: new SessionAngleMaps(),
    selections: new SessionWorkflowSelections(),
    staging: { dir: stagingDir, maxBytes: 10485760, ttlMs: 7_200_000 },
    fs: {
      resolve: async (path, fsOptions) => ({ targetKey: FsTargetKey(path), displayPath: `${fsOptions?.cwd ?? ''}/${path}` }),
      writeBytes: async (_target, data) => ({ operation: 'create', version: FsVersion(`v-${data.byteLength}`) }),
      fileUrl: target => `file://${target.displayPath}`,
    },
    workspaceDirectory: async () => '/workspace',
    wait: { minSeconds: 1, maxSeconds: 30 },
    send: { maxBytes: 10_485_760, timeoutMs: 120_000 },
  }
  return {
    ops,
    host,
    calls,
    texts: delivery.texts,
    stagingDir,
    admitConfirmation: () => {
      const current = ops.drafts.of(SESSION)
      const messageKey = `user-confirm-${current.draftId}`
      const message: ImMessage = {
        key: brandString<ImMessageKey>(messageKey),
        seq: 1,
        chat: { key: CHAT, bot: 'bot-1', ref: { id: 'chat', type: 'direct' }, source: brandString<ImSourceId>('weixin') },
        sender: { id: 'user', self: false },
        content: h('message', h.text('确认')),
        text: '确认',
        mentions: { self: false, all: false, users: [] },
        addressed: true,
        time: 1,
        via: 'platform',
      }
      ops.arrivals.register(SESSION, message, current.shownRevision, {
        draftId: current.draftId,
        generation: identity.generation,
        homeChat: identity.chat,
        botId: identity.botId,
        ownership: identity.ownership,
      }).complete()
      triggerMessage = message
      return relayUserMessageIdOf(SESSION, messageKey)
    },
    cleanup: async () => {
      await ops.dispose()
      restoreFetch()
      await rm(stagingDir, { recursive: true, force: true })
    },
  }
}

/** 独占批次的本轮事件形状：本轮边界加唯一声明的工具调用与 relay 消费证据，无正文。 */
function exclusiveConfirmEvents(relayId: string): readonly unknown[] {
  return [
    { type: 'turn/start', data: { turn: 1 }, seq: 1, surfaceOp: 'append' },
    { type: 'user/message', data: { source: { kind: 'im', form: 'relay' }, id: relayId, role: 'user', content: [{ type: 'text', text: '确认' }] }, seq: 2, surfaceOp: 'append' },
    { type: 'assistant/message', data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'tool-call', id: 'call-1', name: 'im_video_reply', arguments: '{}' }] }, stream: [] }, seq: 3, surfaceOp: 'append' },
  ]
}

/** 外层确认的执行上下文；`readEvents` 返回带 relay 证据的独占批次事件。 */
function confirmExecOf(
  relayId: string,
): {
  agent: { session: { readonly id: string } & Partial<Pick<TurnEventWindow, 'seq' | 'readEvents'>> }
  signal: AbortSignal
  callId: ToolCallId
  concludeTurn: () => void
} {
  const events = exclusiveConfirmEvents(relayId)
  return {
    agent: { session: { id: SESSION, seq: events.length, readEvents: async () => events } },
    signal: new AbortController().signal,
    callId: brandString<ToolCallId>('call-1'),
    concludeTurn: () => {},
  }
}

test('明确拒绝说明的分段覆盖拒绝落盘等待：ready 锁定在创建回执可判定时刻', async () => {
  const samples: LatencySample[] = []
  const entered = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  let rejectedPersistBeganAt = Number.NaN
  let rejectedPersistEndedAt = Number.NaN
  let delayed = false
  const fixture = await toolConfirmFixtureOf({
    latencySink: { record: sample => samples.push(sample) },
    persister: {
      loadAll: async () => [],
      remove: async () => {},
      put: async record => {
        if (!delayed && record.phase === 'rejected') {
          delayed = true
          rejectedPersistBeganAt = performance.now()
          entered.resolve()
          await gate.promise
          rejectedPersistEndedAt = performance.now()
        }
      },
    },
    executorResult: () => ({
      isError: true,
      error: { message: 'MEDIA_ROBOT_QUOTA_EXHAUSTED — robot quota exhausted', info: { name: 'mcp', code: 'MEDIA_ROBOT_QUOTA_EXHAUSTED' } },
      content: [],
    } as ToolExecutionResult),
  })
  try {
    const relayId = fixture.admitConfirmation()
    const pending = runVideoGenerate(fixture.host, CONFIG, { action: 'confirm', reply: 'direct' }, confirmExecOf(relayId))
    await entered.promise
    // 屏障挂起一段真实窗口：落盘等待有实质长度，时序证据不靠毫秒阈值判定。
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(fixture.texts.length, 0, '拒绝写回落盘未完成时不得先发说明')
    gate.resolve()
    const result = await pending
    assert.ok(result.ok)
    assert.equal(result.outcome, 'rejected', '明确拒绝按拒绝收场')
    assert.equal(fixture.calls.length, 1, '拒绝不产生第二次内层调用')
    assert.equal(fixture.texts.length, 1, '拒绝说明经工具层真实发出一条')
    assert.match(JSON.stringify(fixture.texts[0]?.content), /生成次数已用完/)
    assert.equal(fixture.ops.store.ofSession(SESSION).at(-1)?.phase, 'rejected')
    assert.equal(samples.length, 1)
    const sample = samples[0]
    assert.ok(sample !== undefined)
    assert.equal(sample.scene, LatencyScenes.rejection)
    // 红测判定：ready 锁定不晚于拒绝写回落盘开始——持久化等待计入分段，不得移到起点之前。
    assert.ok(sample.readyAt <= rejectedPersistBeganAt, `锁定时刻不晚于拒绝写回落盘开始：${sample.readyAt.toFixed(2)} <= ${rejectedPersistBeganAt.toFixed(2)}`)
    // 发送不早于落盘完成：落盘未结束前不发说明。
    assert.ok(sample.imSendAt !== undefined, '已确认发送的样本必须包含实际发送时点')
    assert.ok(sample.imSendAt >= rejectedPersistEndedAt, `发送不早于落盘完成：${sample.imSendAt.toFixed(2)} >= ${rejectedPersistEndedAt.toFixed(2)}`)
  } finally {
    gate.resolve()
    await fixture.cleanup()
  }
})

// ---------------------------------------------------------------------------------------------------------------
// 文件收尾的分段计时走终态续跑交付（`#deliverTerminal`）：收尾 `ready` 锁定在文件
// 回执取得时刻，其后文件确认事实的结算落盘等待计入收尾分段，不得移到起点之前；
// 收尾实际发送必须在写入完成之后（验收单 §4.1 文件收尾口径）。

test('文件收尾分段覆盖文件确认结算写入等待：ready 锁定在文件回执取得时刻', async () => {
  const samples: LatencySample[] = []
  let fileConfirmedBeganAt = Number.NaN
  let fileConfirmedEndedAt = Number.NaN
  let delayed = false
  const rows = new Map<string, OperationRecord>()
  const taskSucceeded: ToolExecutionResult = {
    isError: false,
    value: {
      structuredContent: { id: 'task-1', kind: 'video', robotId: 'bot-1', status: 'succeeded', outputs: [{ type: 'video', url: 'https://media.example.test/film.mp4', expires_at: null }] },
      content: [],
    },
    content: [],
  }
  const fixture = await fixtureOf({
    latencySink: { record: sample => samples.push(sample) },
    persister: {
      loadAll: async () => [...rows.values()],
      remove: async id => { rows.delete(id) },
      put: async record => {
        rows.set(record.operationId, structuredClone(record))
        if (!delayed && record.parts.some(part => part.kind === 'video_file' && part.state === 'confirmed')) {
          // 可控屏障挂在文件确认事实的结算写回上：挂起窗口由真实单调钟实测，
          // 断言只用实测窗口，不依赖具体毫秒值。
          delayed = true
          fileConfirmedBeganAt = performance.now()
          await new Promise(resolve => setTimeout(resolve, 30))
          fileConfirmedEndedAt = performance.now()
        }
      },
    },
    taskGetResult: () => taskSucceeded,
    sendVideoReceipt: { status: 'confirmed' },
  })
  try {
    registerConfirmation(fixture, 1)
    const outcome = await confirmOf(fixture, 1)
    assert.ok(outcome.ok)
    assert.equal(fixture.host.texts.length, 1, '受理通知已发一条')
    const record = fixture.ops.store.ofSession(SESSION)[0]
    assert.ok(record?.taskId === 'task-1')
    const marked = await fixture.ops.store.mutate(record.operationId, ['accepted'], current => ({
      ...current,
      wait: { ...current.wait, status: 'terminal' as const, terminal: { status: 'succeeded' as const } },
    }))
    assert.ok(marked.ok)
    // 重新登记执行面触发终态续跑交付：文件经真实发送链发出，回执确认结算后发收尾。
    fixture.ops.attachExecutor(SESSION, {
      execute: async (_callId, toolName) => {
        if (toolName === INNER_GET_TOOL) return taskSucceeded
        throw new Error('unexpected inner create in terminal delivery')
      },
    })
    // 有界等待后台交付把文件确认结算与收尾分段跑完：等待真实异步完成，不靠
    // 固定 sleep 对齐时序。
    const deadline = performance.now() + 10_000
    const settled = (): boolean =>
      rows.get(record.operationId)?.parts.find(item => item.kind === 'video_receipt')?.state === 'confirmed'
    while (!settled() && !samples.some(sample => sample.scene === LatencyScenes.fileReceipt) && performance.now() < deadline) {
      await new Promise(resolve => setImmediate(resolve))
    }
    const receiptSample = samples.find(sample => sample.scene === LatencyScenes.fileReceipt)
    assert.ok(receiptSample !== undefined, '文件收尾分段样本已产生')
    assert.equal(fixture.files.length, 1, '文件恰好发送一次，不重复')
    assert.equal(fixture.host.texts.length, 2, '受理通知与收尾各一条，无重复文本')
    assert.equal(rows.get(record.operationId)?.parts.find(item => item.kind === 'video_receipt')?.state, 'confirmed', '收尾分件结算落盘已确认')
    // 红测判定（验收单 §4.1 文件收尾口径）：文件已确认的结算写入起点不早于收尾
    // readyAt——收尾起点锁定在文件回执取得时，其后的确认落盘等待计入收尾分段，
    // 不得移到起点之前；收尾实际发送必须在写入完成之后。
    assert.ok(receiptSample.readyAt <= fileConfirmedBeganAt, `收尾起点不晚于文件确认结算写入开始：${receiptSample.readyAt.toFixed(2)} <= ${fileConfirmedBeganAt.toFixed(2)}`)
    const receiptSendAt = receiptSample.imSendAt
    assert.ok(receiptSendAt !== undefined, '已发送收尾的样本必须带实际发送时点')
    assert.ok(receiptSendAt >= fileConfirmedEndedAt, `收尾发送不早于文件确认结算写入完成：${receiptSendAt.toFixed(2)} >= ${fileConfirmedEndedAt.toFixed(2)}`)
    const covered = receiptSendAt - receiptSample.readyAt
    const injected = fileConfirmedEndedAt - fileConfirmedBeganAt
    assert.ok(covered >= injected, `注入的结算写入等待计入收尾分段：${covered.toFixed(2)} >= ${injected.toFixed(2)}`)
  } finally {
    await fixture.cleanup()
  }
})
