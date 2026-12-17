/**
 * 交付分支的状态机回归：进度区分已发文件、仅发链接、未交付与仍在生成；补发
 * 失败后链接兜底（含已有已发链接时重发最新有效地址且恰一条）；兜底复核失败保
 * 持待核对；已终态目标按快照回答且零查询；空闲投影未决优先、多条终态不猜新
 * 旧；主动提供原链接的目标边界与返回不携带链接。全部走真实根服务与分件账本，
 * IM 发送与视频发布用记录替身。运行：`pnpm --filter @yootun/dsh-im-weixin-video test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ImChatKey, ImSendResult, ImSessionRecord } from '@deepseek-ai/dsh-im'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { INNER_GET_TOOL, WeixinVideoOps, type InnerExecutor } from '../src/generation.ts'
import { sendOperationIdOf, sessionOwnershipOf, type OperationPersister, type OperationRecord } from '../src/operation-store.ts'
import type { DeliveryHost } from '../src/delivery.ts'

const SESSION = 'session-1'
const CHAT = brandString<ImChatKey>('weixin:bot-1|chat-1')
const PRESET = 'yootun-weixin-video'
const VIDEO_URL = 'https://media.example.test/film.mp4'

/** 一次交付回归夹具的观测面。 */
interface RecoveryFixture {
  readonly ops: WeixinVideoOps
  /** 分件账本直发的文本载荷，按发送顺序。 */
  readonly texts: string[]
  /** 视频文件发布调用，按顺序。 */
  readonly files: { url: string; name: string }[]
  /** 视频发布回执队列；耗尽后按确认结算。 */
  receipts: ImSendResult[]
  /** 内部查询工具调用次数。 */
  readonly reads: string[]
  /** 查询替身的状态注入；`fail` 使查询失败。 */
  status(next: 'succeeded' | 'running' | 'fail'): void
  /** 从下一次查询起全部失败：模拟兜底复核阶段产物不可考。 */
  failReadsAfter(count: number): void
  /** 把会话记录换代到新一代：旧记录失去身份。 */
  bumpGeneration(sessionId: string): void
  /** 新建一条已受理且按指定终态落盘的记录。 */
  seed(sessionId: string, terminal: OperationRecord['wait']['terminal'] | undefined, taskId?: string): Promise<OperationRecord>
  /** 预置一个分件（终态交付的既成事实）。 */
  seedPart(operationId: string, part: OperationRecord['parts'][number]): Promise<void>
  /** 重建一条受理 id 未取得的未决提交（dispatching → uncertain）。 */
  seedUncertain(sessionId: string): Promise<OperationRecord>
  cleanup(): Promise<void>
}

/** 会话记录替身：按 id 生成，代次可变。 */
function sessionRecordOf(sessionId: string, generation = 1): ImSessionRecord {
  return {
    sessionId: brandString<SessionId>(sessionId),
    key: `conversation:${CHAT}`,
    owner: 'test',
    composition: { agentPreset: PRESET, cwd: '/workspace', provider: 'mock', model: 'mock' },
    bindings: [{ chat: CHAT, writable: true, home: true }],
    generation,
    createdAt: 1,
    lastActiveAt: 1,
  }
}

/** 挂一套交付回归夹具：真实根服务、内存持久化面与记录替身。 */
async function fixtureOf(): Promise<RecoveryFixture> {
  const rows = new Map<string, OperationRecord>()
  const SESSION2 = 'session-2'
  const sessions = new Map<string, ImSessionRecord>([[SESSION, sessionRecordOf(SESSION)], [SESSION2, sessionRecordOf(SESSION2)]])
  const persister: OperationPersister = {
    loadAll: async () => [...rows.values()],
    put: async record => { rows.set(record.operationId, structuredClone(record)) },
    remove: async id => { rows.delete(id) },
  }
  const texts: string[] = []
  const deliveryHost: DeliveryHost = {
    im: {
      send: async (_chat, content): Promise<ImSendResult> => {
        texts.push(JSON.stringify(content))
        return { status: 'confirmed' }
      },
      sessions: { of: sessionId => sessions.get(String(sessionId)) },
    },
  }
  const files: { url: string; name: string }[] = []
  let receiptQueue: ImSendResult[] = []
  let seedSeq = 0
  const reads: string[] = []
  let statusOf = (): 'succeeded' | 'running' | 'fail' => 'succeeded'
  let failReadsFrom: number | undefined
  const sessionTable = { generation: {} as Record<string, number> }
  const ops = new WeixinVideoOps(deliveryHost, {
    persister,
    recordTtlMs: 86_400_000,
    maxRecordsPerSession: 8,
    agentPreset: PRESET,
    wait: { minSeconds: 1, maxSeconds: 2, pollIntervalSeconds: 3600, maxPolls: 1, continuationIntervalSeconds: 3600, continuationMaxPolls: 1 },
    pollClock: { setTimer: () => undefined, clearTimer: () => {} },
    logger: { warn: () => {} },
  })
  await ops.load()
  const agentsBySession = new Map<string, { readonly session: { readonly id: string } }>()
  ops.provideFaces({
    sessionRecordOf: sessionId => sessions.get(sessionId),
    sendVideoOf: id => (url, name, _context) => {
      if (agentsBySession.get(id) === undefined) return Promise.resolve({ status: 'failed' as const, error: 'no agent' })
      files.push({ url, name })
      const receipt = receiptQueue.shift() ?? { status: 'confirmed' as const }
      return Promise.resolve(receipt)
    },
  })
  const executor: InnerExecutor = {
    execute: async (_callId, toolName, args): Promise<ToolExecutionResult> => {
      reads.push(toolName)
      assert.equal(toolName, INNER_GET_TOOL)
      if (failReadsFrom !== undefined && reads.length > failReadsFrom) {
        return { isError: true, error: { message: 'query failed' }, content: [] } as ToolExecutionResult
      }
      if (statusOf() === 'fail') {
        return { isError: true, error: { message: 'query failed' }, content: [] } as ToolExecutionResult
      }
      const queriedId = typeof args.id === 'string' && args.id !== '' ? args.id : 'task-1'
      return {
        isError: false,
        value: {
          structuredContent: {
            id: queriedId,
            kind: 'video',
            robotId: 'bot-1',
            status: statusOf(),
            outputs: [{ type: 'video', url: VIDEO_URL, expires_at: null }],
          },
          content: [],
        },
        content: [],
      } as ToolExecutionResult
    },
  }
  for (const sessionId of sessions.keys()) {
    agentsBySession.set(sessionId, { session: { id: brandString<SessionId>(sessionId) } })
    ops.attachExecutor(sessionId, executor)
  }
  void SESSION2
  return {
    ops,
    texts,
    files,
    get receipts(): ImSendResult[] { return receiptQueue },
    set receipts(value: ImSendResult[]) { receiptQueue = value },
    reads,
    status: next => { statusOf = () => next },
    failReadsAfter: count => { failReadsFrom = count },
    bumpGeneration: sessionId => {
      const record = sessions.get(sessionId)
      assert.ok(record !== undefined)
      const previous = sessionTable.generation[sessionId] ?? record.generation
      const next = previous + 1
      sessionTable.generation[sessionId] = next
      sessions.set(sessionId, sessionRecordOf(sessionId, next))
    },
    seed: async (sessionId, terminal, taskId = 'task-1') => {
      const record = sessions.get(sessionId)
      assert.ok(record !== undefined)
      seedSeq += 1
      const revision = seedSeq
      const begin = await ops.store.begin({
        sessionId,
        generation: record.generation,
        revision,
        draftId: `draft-${sessionId}-${revision}`,
        confirmationMessageKey: `msg-${sessionId}-${revision}`,
        botId: 'bot-1',
        homeChat: CHAT,
        ownership: sessionOwnershipOf(record),
        spec: {
          versionId: 'v',
          prompt: 'p',
          defaults: { duration: 15, resolution: '720p', ratio: '9:16', generateAudio: true, watermark: false },
          orderedMedia: [{ angle: 'front', ordinal: 1, stagedId: 'staged-1' }],
        },
      })
      if (!begin.ok) throw new Error(`seed: begin rejected (${begin.reason})`)
      const operationId = begin.record.operationId
      for (const [expect, phase] of [
        [['claimed'], 'uploading'],
        [['uploading'], 'prepared'],
        [['prepared'], 'dispatching'],
      ] as const) {
        const stepped = await ops.store.mutate(operationId, [...expect], current => ({ ...current, phase }))
        if (!stepped.ok) throw new Error(`seed: ${phase} rejected (${stepped.reason})`)
      }
      const accepted = await ops.store.mutate(operationId, ['dispatching'], current => ({
        ...current,
        phase: 'accepted' as const,
        taskId,
        wait: {
          ...current.wait,
          status: terminal === undefined ? ('pending' as const) : ('terminal' as const),
          acceptedAt: Date.now() - 300_000,
          ...(terminal === undefined ? {} : { terminal }),
        },
      }))
      if (!accepted.ok) throw new Error(`seed: accept rejected (${accepted.reason})`)
      return accepted.record
    },
    seedPart: async (operationId, part) => {
      const mutated = await ops.store.mutate(operationId, ['accepted'], current => ({ ...current, parts: [...current.parts, part] }))
      if (!mutated.ok) throw new Error(`seedPart rejected (${mutated.reason})`)
      // 进度投影读分件账本内存：落盘分件同步 seed 进账本。
      ops.delivery.seedPart(operationId, part)
    },
    seedUncertain: async sessionId => {
      seedSeq += 1
      const record = sessions.get(sessionId)
      assert.ok(record !== undefined)
      const begin = await ops.store.begin({
        sessionId,
        generation: record.generation,
        revision: seedSeq,
        draftId: `draft-${sessionId}-${seedSeq}`,
        confirmationMessageKey: `msg-${sessionId}-${seedSeq}`,
        botId: 'bot-1',
        homeChat: CHAT,
        ownership: sessionOwnershipOf(record),
        spec: {
          versionId: 'v',
          prompt: 'p',
          defaults: { duration: 15, resolution: '720p', ratio: '9:16', generateAudio: true, watermark: false },
          orderedMedia: [{ angle: 'front', ordinal: 1, stagedId: 'staged-1' }],
        },
      })
      if (!begin.ok) throw new Error(`seedUncertain: begin rejected (${begin.reason})`)
      for (const [expect, phase] of [
        [['claimed'], 'uploading'],
        [['uploading'], 'prepared'],
        [['prepared'], 'dispatching'],
      ] as const) {
        const stepped = await ops.store.mutate(begin.record.operationId, [...expect], current => ({ ...current, phase }))
        if (!stepped.ok) throw new Error(`seedUncertain: ${phase} rejected (${stepped.reason})`)
      }
      const uncertain = await ops.store.mutate(begin.record.operationId, ['dispatching'], current => ({
        ...current,
        phase: 'uncertain' as const,
        taskId: undefined,
      }))
      if (!uncertain.ok) throw new Error(`seedUncertain rejected (${uncertain.reason})`)
      return uncertain.record
    },
    cleanup: async () => {
      await ops.dispose()
    },
  }
}

/** 读取一条记录的某分件当前状态；每次从账本重读，不引用落盘前的旧快照。 */
function partStateOf(ops: WeixinVideoOps, operationId: string, kind: string, attempt = 1): string | undefined {
  return ops.store.of(operationId)?.parts.find(part => part.kind === kind && part.attempt === attempt)?.state
}

test('补发明确失败后链接兜底：重发最新有效地址恰一条并投影已投递链接', async () => {
  const fix = await fixtureOf()
  try {
    const record = await fix.seed(SESSION, { status: 'succeeded' })
    fix.receipts = [{ status: 'failed', error: 'platform refused the file card' }]
    const result = await fix.ops.resendOriginal(SESSION)
    assert.equal(result.sent, false)
    assert.equal(result.linkSent, true, '链接兜底已确认送达')
    assert.equal(partStateOf(fix.ops, record.operationId, 'video_file'), 'failed', '文件按明确未发结算')
    assert.equal(partStateOf(fix.ops, record.operationId, 'video_link'), 'confirmed', '链接兜底按确认结算')
    const links = fix.texts.filter(text => text.includes(VIDEO_URL))
    assert.equal(links.length, 1, '链接恰好一条')
    assert.ok(!result.reply.includes(VIDEO_URL), '返回不携带链接本身')
  } finally {
    await fix.cleanup()
  }
})

test('补发再次失败时重发新的有效链接，不与已确认尝试互撞', async () => {
  const fix = await fixtureOf()
  try {
    const record = await fix.seed(SESSION, { status: 'succeeded' })
    // 第一次补发失败并兜底成功；第二次补发再失败时必须重发新尝试的链接。
    fix.receipts = [{ status: 'failed', error: 'refused' }, { status: 'failed', error: 'refused again' }]
    const first = await fix.ops.resendOriginal(SESSION)
    assert.equal(first.linkSent, true)
    const second = await fix.ops.resendOriginal(SESSION)
    assert.equal(second.linkSent, true, '已确认过的链接在明确补发要求下也重发')
    const links = fix.ops.store.of(record.operationId)?.parts.filter(part => part.kind === 'video_link')
    assert.equal(links?.length, 2, '两次兜底各占一个尝试号')
    assert.equal(links?.every(part => part.state === 'confirmed'), true, '两次链接都确认送达')
    assert.equal(fix.texts.filter(text => text.includes(VIDEO_URL)).length, 2, '链接各发一条')
  } finally {
    await fix.cleanup()
  }
})

test('兜底复核失败保持待核对：不给链接也不声称已投递', async () => {
  const fix = await fixtureOf()
  try {
    const record = await fix.seed(SESSION, { status: 'succeeded' })
    fix.failReadsAfter(1)
    fix.receipts = [{ status: 'failed', error: 'refused' }]
    const result = await fix.ops.resendOriginal(SESSION)
    assert.equal(result.sent, false)
    assert.equal(result.linkSent, undefined, '复核失败不给链接')
    assert.equal(partStateOf(fix.ops, record.operationId, 'video_file'), 'failed')
    assert.equal(partStateOf(fix.ops, record.operationId, 'video_link'), undefined, '没有链接分件')
    assert.equal(fix.texts.filter(text => text.includes(VIDEO_URL)).length, 0, '不发送链接')
    assert.match(result.reply, /待核对/u, '待核对说明交回模型')
  } finally {
    await fix.cleanup()
  }
})

test('进度区分交付现状：已发文件、仅发链接与未交付各自如实说明', async () => {
  const fix = await fixtureOf()
  try {
    // 已发文件：收尾句引导查收文件。
    await fix.seed(SESSION, { status: 'succeeded' })
    fix.receipts = []
    await fix.ops.resendOriginal(SESSION)
    const fileText = await fix.ops.progressAfterPoll(SESSION, Date.now())
    assert.match(fileText, /请查收上方的视频文件/u)

    // 仅发链接：不引导查收文件。
    const linkRecord = await fix.seed(SESSION, { status: 'succeeded' }, 'task-2')
    const linkOutcome = await fix.ops.delivery.publishTextPart(
      { ownerKey: linkRecord.operationId, sessionId: SESSION },
      'video_link',
      '兜底链接',
      1,
    )
    assert.equal(linkOutcome.status, 'confirmed')
    const linkText = await fix.ops.progressAfterPoll(SESSION, Date.now(), linkRecord.operationId)
    assert.match(linkText, /查看链接已发送/u)
    assert.doesNotMatch(linkText, /请查收/u)

    // 未交付且兜底说明已发出：不冒充「正在发送」，引导主动补发或要链接。
    const undelivered = await fix.seed(SESSION, { status: 'succeeded' }, 'task-3')
    await fix.seedPart(undelivered.operationId, { kind: 'video_file', attempt: 1, sendOperationId: sendOperationIdOf(undelivered.operationId, 'video_file', 1), payloadDigest: 'a'.repeat(64), state: 'failed', updatedAt: Date.now() })
    await fix.seedPart(undelivered.operationId, { kind: 'video_receipt', attempt: 1, sendOperationId: sendOperationIdOf(undelivered.operationId, 'video_receipt', 1), payloadDigest: 'b'.repeat(64), state: 'confirmed', updatedAt: Date.now() })
    const undeliveredText = await fix.ops.progressAfterPoll(SESSION, Date.now(), undelivered.operationId)
    assert.match(undeliveredText, /还没能确认您已收到/u)
    assert.doesNotMatch(undeliveredText, /正在发送|请查收|已发送给您/u)
  } finally {
    await fix.cleanup()
  }
})

test('已终态目标按快照回答且零查询，失败与成功终态各自投影', async () => {
  const fix = await fixtureOf()
  try {
    const failed = await fix.seed(SESSION, { status: 'failed', reason: 'MEDIA_TASK_CANCELLED' }, 'task-1')
    const succeeded = await fix.seed(SESSION, { status: 'succeeded' }, 'task-2')
    const readsBefore = fix.reads.length
    const failedText = await fix.ops.progressAfterPoll(SESSION, Date.now(), failed.operationId)
    assert.match(failedText, /已被取消/u)
    const succeededText = await fix.ops.progressAfterPoll(SESSION, Date.now(), succeeded.operationId)
    assert.match(succeededText, /还没有能确认|正在发送/u, '成功终态按交付事实投影')
    assert.equal(fix.reads.length, readsBefore, '终态目标零查询')
    const unknownTarget = await fix.ops.progressAfterPoll(SESSION, Date.now(), 'not-a-record')
    assert.match(unknownTarget, /没有这条任务/u, '未知目标按目标缺失说明')
  } finally {
    await fix.cleanup()
  }
})

test('空闲投影未决优先于旧终态，多条终态不猜新旧', async () => {
  const fix = await fixtureOf()
  try {
    await fix.seed(SESSION, { status: 'failed' }, 'task-1')
    const idleFailed = await fix.ops.progressAfterPoll(SESSION, Date.now())
    assert.match(idleFailed, /生成失败/u, '单条失败终态按终态说明')
    // 未决提交优先于旧终态：受理 id 未取得的未决提交不进入进行中集合。
    await fix.seedUncertain(SESSION)
    const idleUncertain = await fix.ops.progressAfterPoll(SESSION, Date.now())
    assert.match(idleUncertain, /占用生成次数/u, '未决提交优先')
    // 多条终态不按会话序猜最新：另一会话的两条终态并列，未指明对象不猜。
    await fix.seed('session-2', { status: 'succeeded' }, 'task-3')
    await fix.seed('session-2', { status: 'cancelled' }, 'task-4')
    const idleAmbiguous = await fix.ops.progressAfterPoll('session-2', Date.now())
    assert.match(idleAmbiguous, /请说明要查哪一条/u, '多条终态不猜')
  } finally {
    await fix.cleanup()
  }
})

test('主动提供原链接：单条直发不携带链接进返回，多目标不默选，跨会话拒绝', async () => {
  const fix = await fixtureOf()
  try {
    const only = await fix.seed(SESSION, { status: 'succeeded' })
    const first = await fix.ops.sendOriginalLink(SESSION)
    assert.equal(first.sent, true)
    assert.ok(!first.reply.includes(VIDEO_URL), '返回不携带链接本身')
    assert.equal(partStateOf(fix.ops, only.operationId, 'video_link'), 'confirmed')
    assert.equal(fix.texts.filter(text => text.includes(VIDEO_URL)).length, 1)
    // 多目标不默选；指明目标只发那一条；跨会话目标拒绝。
    const second = await fix.seed(SESSION, { status: 'succeeded' }, 'task-2')
    const ambiguous = await fix.ops.sendOriginalLink(SESSION)
    assert.equal(ambiguous.sent, false)
    assert.match(ambiguous.reply, /要哪一条的链接/u)
    const picked = await fix.ops.sendOriginalLink(SESSION, second.operationId)
    assert.equal(picked.sent, true)
    const foreign = await fix.ops.sendOriginalLink(SESSION, 'not-a-record')
    assert.equal(foreign.sent, false)
    assert.match(foreign.reply, /不属于本会话/u)
    assert.equal(fix.ops.store.ofSession(SESSION).some(item => item.phase === 'claimed' || item.phase === 'dispatching'), false, '要链接不创建新任务')
  } finally {
    await fix.cleanup()
  }
})

test('会话身份换代后补发与链接兜底都不投递', async () => {
  const fix = await fixtureOf()
  try {
    const record = await fix.seed(SESSION, { status: 'succeeded' })
    fix.bumpGeneration(SESSION)
    const result = await fix.ops.resendOriginal(SESSION)
    assert.equal(result.sent, false, '换代后不发送文件')
    assert.equal(result.linkSent, undefined, '换代后不发链接兜底')
    assert.equal(fix.files.length, 0, '不触达视频发布端')
    assert.equal(fix.texts.filter(text => text.includes(VIDEO_URL)).length, 0, '不投递链接')
    assert.equal(partStateOf(fix.ops, record.operationId, 'video_file'), undefined, '不登记文件分件')
    assert.match(result.reply, /身份已变化/u)
  } finally {
    await fix.cleanup()
  }
})
