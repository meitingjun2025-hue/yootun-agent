/**
 * 草稿账本版本域与冷启动恢复：同会话重置后版本严格前进、旧回执不标新草稿、
 * 重置不撞旧意图判重、持久化草稿载荷的编码与恢复（身份与代次归属、暂存有效
 * 性与会话摘要归属、展示资格撤销、未判图/候选/提醒关联/失败角度/模板指纹保
 * 留、重复引用与悬挂引用损坏行隔离、旧行兼容、默认模板经宿主端口核对）；草
 * 稿运行时端口（恢复按原会话精确核对 id、代次、唯一可写主、机器人、预设与完
 * 整归属，缺证据不恢复；保存锁定原会话归属、迟到保存不覆盖新稿；清除不删新
 * 一代；按会话合并与批量恢复；存储故障不当成空草稿）。
 * 运行：`pnpm --filter @yootun/dsh-im-weixin-video test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ImChatKey, ImSessionRecord } from '@deepseek-ai/dsh-im'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { DraftBook, isReadyForSummary, type SessionDraft } from '../src/draft.ts'
import { encodeDraftRecord, restoreDraft, type DraftOwnershipEvidence, type DraftRecoveryPorts, type DraftRecord } from '../src/draft-recovery.ts'
import { createDraftPersister, type DraftRowTable, type OperationEnvelope } from '../src/draft-store.ts'
import { WeixinVideoDraftRuntime } from '../src/draft-runtime.ts'
import { OperationStore, sessionOwnershipOf, type FrozenSpec, type OperationPersister, type OperationRecord } from '../src/operation-store.ts'
import { sessionDigest } from '../src/stage.ts'
import { resolveWorkflow } from '../src/workflow.ts'
import { validConfig } from './support/config.ts'

/** 当前配置解析出的默认工作流；夹具的槽位域以它的实际步骤键为准。 */
const workflow = resolveWorkflow(validConfig())
const workflowAngles = workflow.steps.map(step => step.key)
const firstAngle = workflowAngles[0]
if (firstAngle === undefined) throw new Error('valid config workflow has no steps')

/**
 * 按生产布局构造 stagedId：`${sessionDigest(sessionId)}-${UUID}`。摘要前缀
 * 必须与归属会话一致，恢复按前 16 位核对归属。
 */
function stagedIdOf(sessionId: string, seed: number): string {
  const hex = seed.toString(16)
  return `${sessionDigest(sessionId)}-a${hex.padStart(7, '0')}-b000-4c00-8d00-e${hex.padStart(11, '0')}`
}

/** 构造一份最小冻结规格。 */
function specOf(ordinal = 1): FrozenSpec {
  return {
    versionId: 'car-ad',
    prompt: 'PROMPT',
    defaults: { duration: 15, resolution: '720p', ratio: '9:16', generateAudio: true, watermark: false },
    orderedMedia: [{ angle: 'scene', ordinal, stagedId: `staged-${ordinal}` }],
  }
}

/** 创建指向内存表的持久化面。 */
function memoryPersister(): OperationPersister & { readonly records: Map<string, OperationRecord> } {
  const records = new Map<string, OperationRecord>()
  return {
    records,
    loadAll: async () => [...records.values()],
    put: async record => { records.set(record.operationId, structuredClone(record)) },
    remove: async operationId => { records.delete(operationId) },
  }
}

test('reset 后同一会话的新草稿版本严格前进，不回到 1', () => {
  const book = new DraftBook()
  const first = book.of('session-1')
  book.bump('session-1')
  book.bump('session-1')
  assert.equal(first.revision, 3)
  book.reset('session-1')
  const second = book.of('session-1')
  assert.ok(second.revision > first.revision, `reset 后版本应严格前进，实际 ${second.revision} <= ${first.revision}`)
})

test('reset 后旧版汇总的迟到展示回执不把新草稿标成已展示', () => {
  const book = new DraftBook()
  book.of('session-1')
  book.markShown('session-1', 1)
  const oldRevision = book.of('session-1').revision
  book.reset('session-1')
  const next = book.of('session-1')
  // 旧版分件的确认回执在重置之后才返回：不得让新草稿获得展示资格。
  book.markShown('session-1', oldRevision)
  assert.notEqual(next.shownRevision, next.revision, '旧版迟到回执不得标出新草稿的展示资格')
  assert.equal(next.shownRevision, undefined)
})

test('reset 后新草稿的确认判重不命中旧草稿版本的在途意图', async () => {
  const persister = memoryPersister()
  const store = new OperationStore({ persister, recordTtlMs: 86_400_000, maxRecordsPerSession: 32 })
  await store.load()
  const book = new DraftBook()
  book.of('session-1')
  const first = await store.begin({
    sessionId: 'session-1',
    generation: 1,
    revision: book.of('session-1').revision,
    confirmationMessageKey: 'msg-1',
    botId: 'bot-1',
    homeChat: 'weixin:bot-1|chat-1',
    spec: specOf(),
  })
  assert.equal(first.ok, true)
  // 同会话重置到一份全新草稿：新草稿版本必须避开旧意图已占用的版本。
  book.reset('session-1')
  const nextRevision = book.of('session-1').revision
  const second = await store.begin({
    sessionId: 'session-1',
    generation: 1,
    revision: nextRevision,
    confirmationMessageKey: 'msg-2',
    botId: 'bot-1',
    homeChat: 'weixin:bot-1|chat-1',
    spec: specOf(2),
  })
  assert.equal(second.ok, true)
  if (second.ok) assert.equal(second.reused, false, '新草稿版本的确认不得复用旧草稿版本的意图')
  await store.dispose()
})

test('同草稿内容变更后旧版迟到回执不标新版本（既有回归）', () => {
  const book = new DraftBook()
  book.of('session-1')
  book.markShown('session-1', 1)
  book.bump('session-1')
  book.markShown('session-1', 1)
  const draft = book.of('session-1')
  assert.equal(draft.revision, 2)
  assert.equal(draft.shownRevision, undefined)
})

test('全新会话仍从版本 1 开始', () => {
  const book = new DraftBook()
  assert.equal(book.of('session-fresh').revision, 1)
})

/** 构造一份已整理完成的内存草稿。 */
function stagedDraftOf(book: DraftBook, sessionId: string): ReturnType<DraftBook['of']> {
  const draft = book.of(sessionId)
  draft.versionId = 'car-ad'
  draft.ordinals.set('media-1', 1)
  draft.ordinals.set('media-2', 2)
  draft.slots.set('scene', { mediaId: 'media-1', ordinal: 1, stagedId: stagedIdOf(sessionId, 1) })
  draft.slots.set('front', { mediaId: 'media-2', ordinal: 2, stagedId: stagedIdOf(sessionId, 2) })
  draft.notices.push('车漆颜色与前视图不一致，请核对。')
  draft.unassigned.set('media-9', '发动机舱')
  draft.ordinals.set('media-9', 3)
  draft.ordinals.set('media-4', 4)
  draft.failed.add(4)
  draft.nextOrdinal = 5
  return draft
}

/**
 * 构造一份默认步骤域全部占满的五槽草稿；`versionId` 传 undefined 表示未显式
 * 选择模板的默认稿。
 */
function fullDraftOf(book: DraftBook, sessionId: string, versionId: string | undefined): SessionDraft {
  const draft = book.of(sessionId)
  draft.versionId = versionId
  workflowAngles.forEach((angle, index) => {
    const mediaId = `${index + 1}.1`
    draft.ordinals.set(mediaId, index + 1)
    draft.slots.set(angle, { mediaId, ordinal: index + 1, stagedId: stagedIdOf(sessionId, index + 1) })
  })
  draft.nextOrdinal = workflowAngles.length + 1
  return draft
}

/** 全部暂存可读、模板存在的恢复端口。 */
function portsOf(options: { unreadable?: readonly string[]; missingVersion?: boolean } = {}) {
  return {
    stagedReadable: (stagedId: string) => !(options.unreadable ?? []).includes(stagedId),
    versionSteps: (versionId: string | undefined) => options.missingVersion && versionId === 'car-ad'
      ? undefined
      : workflowAngles,
  }
}

test('持久化草稿编码后可完整恢复原模板、展示号与有效项，展示资格撤销', async () => {
  const book = new DraftBook()
  const draft = stagedDraftOf(book, 'session-1')
  draft.shownRevision = draft.revision
  const record = encodeDraftRecord('session-1', 7, draft, 1_000)
  const outcome = await restoreDraft(record, { sessionId: 'session-1', generation: 7 }, portsOf())
  assert.equal(outcome.ok, true)
  if (!outcome.ok) return
  assert.equal(outcome.lost.length, 0)
  assert.equal(outcome.templateMissing, false)
  const restored = outcome.draft
  assert.equal(restored.draftId, draft.draftId)
  assert.equal(restored.revision, draft.revision)
  assert.equal(restored.versionId, 'car-ad')
  assert.equal(restored.shownRevision, undefined, '任何恢复先撤展示资格')
  assert.deepEqual([...restored.slots.entries()].map(([angle, slot]) => [angle, slot.mediaId, slot.ordinal, slot.stagedId]), [
    ['scene', 'media-1', 1, stagedIdOf('session-1', 1)],
    ['front', 'media-2', 2, stagedIdOf('session-1', 2)],
  ])
  assert.deepEqual([...restored.ordinals.entries()], [['media-1', 1], ['media-2', 2], ['media-9', 3], ['media-4', 4]])
  assert.deepEqual([...restored.unassigned.entries()], [['media-9', '发动机舱']])
  assert.deepEqual([...restored.failed], [4])
  assert.deepEqual(restored.notices, ['车漆颜色与前视图不一致，请核对。'])
  assert.equal(restored.nextOrdinal, 5)
})

test('暂存已过期的槽位单独列出，其余有效角度保留', async () => {
  const book = new DraftBook()
  const draft = stagedDraftOf(book, 'session-1')
  const record = encodeDraftRecord('session-1', 1, draft, 1_000)
  const outcome = await restoreDraft(record, { sessionId: 'session-1', generation: 1 }, portsOf({ unreadable: [stagedIdOf('session-1', 1)] }))
  assert.equal(outcome.ok, true)
  if (!outcome.ok) return
  assert.deepEqual(outcome.lost, [{ angle: 'scene', ordinal: 1, mediaId: 'media-1', reason: 'staged_expired' }])
  assert.equal(outcome.draft.slots.has('scene'), false)
  assert.equal(outcome.draft.slots.get('front')?.stagedId, stagedIdOf('session-1', 2))
  assert.equal(outcome.draft.ordinals.get('media-1'), 1, '失效项的展示号保留，供提示用户重发')
})

test('模板已不在当前配置时回落默认版本，槽位逐项列出待核对', async () => {
  const book = new DraftBook()
  const draft = stagedDraftOf(book, 'session-1')
  const record = encodeDraftRecord('session-1', 1, draft, 1_000)
  const outcome = await restoreDraft(record, { sessionId: 'session-1', generation: 1 }, portsOf({ missingVersion: true }))
  assert.equal(outcome.ok, true)
  if (!outcome.ok) return
  assert.equal(outcome.templateMissing, true)
  assert.equal(outcome.draft.versionId, undefined)
  assert.deepEqual(outcome.lost.map(item => [item.angle, item.reason]), [['scene', 'template_missing'], ['front', 'template_missing']])
  assert.equal(outcome.draft.ordinals.size, 4, '模板缺失不丢弃展示号域')
})

test('会话归属不符的草稿行拒绝恢复', async () => {
  const book = new DraftBook()
  const record = encodeDraftRecord('session-1', 1, stagedDraftOf(book, 'session-1'), 1_000)
  const wrongSession = await restoreDraft(record, { sessionId: 'session-2', generation: 1 }, portsOf())
  assert.equal(wrongSession.ok, false)
  if (!wrongSession.ok) assert.equal(wrongSession.reason, 'session_mismatch')
  const wrongGeneration = await restoreDraft(record, { sessionId: 'session-1', generation: 2 }, portsOf())
  assert.equal(wrongGeneration.ok, false)
  if (!wrongGeneration.ok) assert.equal(wrongGeneration.reason, 'session_mismatch')
})

test('损坏载荷与未知格式版本分别拒绝，不改动介质行', async () => {
  const book = new DraftBook()
  const record = encodeDraftRecord('session-1', 1, stagedDraftOf(book, 'session-1'), 1_000)
  const corrupted = { ...record, revision: 0 }
  const badPayload = await restoreDraft(corrupted, { sessionId: 'session-1', generation: 1 }, portsOf())
  assert.equal(badPayload.ok, false)
  if (!badPayload.ok) assert.equal(badPayload.reason, 'bad_payload')
  const inconsistent = { ...record, slots: [{ angle: 'scene', mediaId: 'media-2', ordinal: 1, stagedId: stagedIdOf('session-1', 1) }] }
  const mismatched = await restoreDraft(inconsistent, { sessionId: 'session-1', generation: 1 }, portsOf())
  assert.equal(mismatched.ok, false)
  if (!mismatched.ok) assert.equal(mismatched.reason, 'bad_payload')
  const future: Record<string, unknown> = { ...record, schemaVersion: 99 }
  const unknown = await restoreDraft(future, { sessionId: 'session-1', generation: 1 }, portsOf())
  assert.equal(unknown.ok, false)
  if (!unknown.ok) assert.equal(unknown.reason, 'unknown_format')
})

test('恢复草稿收入账本后未经重新展示不可确认，重置后版本继续前进', async () => {
  const book = new DraftBook()
  const draft = stagedDraftOf(book, 'session-1')
  const record = encodeDraftRecord('session-1', 1, draft, 1_000)
  const outcome = await restoreDraft(record, { sessionId: 'session-1', generation: 1 }, portsOf())
  assert.equal(outcome.ok, true)
  if (!outcome.ok) return
  book.adoptRestored('session-1', outcome.draft)
  const adopted = book.of('session-1')
  assert.equal(adopted.shownRevision, undefined)
  assert.equal(adopted.revision, draft.revision)
  book.reset('session-1')
  const next = book.of('session-1')
  assert.equal(next.revision, draft.revision + 1)
})

test('恢复草稿的确认判重不与旧草稿版本的意图相撞', async () => {
  const persister = memoryPersister()
  const store = new OperationStore({ persister, recordTtlMs: 86_400_000, maxRecordsPerSession: 32 })
  await store.load()
  const book = new DraftBook()
  const draft = stagedDraftOf(book, 'session-1')
  const first = await store.begin({
    sessionId: 'session-1',
    generation: 1,
    revision: draft.revision,
    confirmationMessageKey: 'msg-1',
    botId: 'bot-1',
    homeChat: 'weixin:bot-1|chat-1',
    spec: specOf(),
  })
  assert.equal(first.ok, true)
  // 冷启动：新账本收入同一草稿，展示资格撤销；后续内容变更的版本继续前进，
  // 不落回旧意图已占用的版本。
  const freshBook = new DraftBook()
  const outcome = await restoreDraft(encodeDraftRecord('session-1', 1, draft, 1_000), { sessionId: 'session-1', generation: 1 }, portsOf())
  assert.equal(outcome.ok, true)
  if (!outcome.ok) return
  freshBook.adoptRestored('session-1', outcome.draft)
  freshBook.bump('session-1')
  const nextRevision = freshBook.of('session-1').revision
  assert.ok(nextRevision > draft.revision)
  const second = await store.begin({
    sessionId: 'session-1',
    generation: 1,
    revision: nextRevision,
    confirmationMessageKey: 'msg-2',
    botId: 'bot-1',
    homeChat: 'weixin:bot-1|chat-1',
    spec: specOf(2),
  })
  assert.equal(second.ok, true)
  if (second.ok) assert.equal(second.reused, false, '恢复草稿新版本的确认不得复用旧版本的意图')
  await store.dispose()
})

test('持久化载荷只含结构性引用，不含聊天原文或展示回执字段', () => {
  const book = new DraftBook()
  const draft = stagedDraftOf(book, 'session-1')
  draft.shownRevision = draft.revision
  draft.candidates?.set('front', ['media-2'])
  draft.noticeRefs?.set('media-1', ['车漆颜色与前视图不一致，请核对。'])
  draft.failedByAngle?.set('front', 2)
  draft.processedIds?.add('media-2')
  draft.specDigest = 'config-digest'
  const record = encodeDraftRecord('session-1', 1, draft, 1_000)
  assert.deepEqual(Object.keys(record).sort(), [
    'candidates', 'draftId', 'failed', 'failedByAngle', 'generation', 'nextOrdinal', 'noticeRefs', 'notices',
    'ordinals', 'processedIds', 'revision', 'savedAt', 'schemaVersion', 'sessionId', 'slots', 'specDigest', 'unassigned', 'versionId',
  ])
})

test('未显式选择模板的默认稿按宿主解析的默认工作流恢复全部槽位', async () => {
  const book = new DraftBook()
  const draft = fullDraftOf(book, 'session-1', undefined)
  draft.shownRevision = draft.revision
  const outcome = await restoreDraft(encodeDraftRecord('session-1', 1, draft, 1_000), { sessionId: 'session-1', generation: 1 }, portsOf())
  assert.equal(outcome.ok, true)
  if (!outcome.ok) return
  assert.equal(outcome.templateMissing, false)
  assert.equal(outcome.lost.length, 0)
  assert.equal(outcome.draft.versionId, undefined, '未显式选择的默认稿恢复后仍无显式版本')
  assert.equal(outcome.draft.shownRevision, undefined, '任何恢复先撤展示资格')
  assert.deepEqual([...outcome.draft.slots.keys()], workflowAngles, '默认稿不得因未显式选模板丢失槽位')
  assert.equal(isReadyForSummary(outcome.draft, workflow), true)
})

test('同角度、同图片或同暂存引用重复占槽的持久化行按坏载荷隔离', async () => {
  const book = new DraftBook()
  const record = encodeDraftRecord('session-1', 1, fullDraftOf(book, 'session-1', 'car-ad'), 1_000)
  const head = record.slots[0]
  if (head === undefined) throw new Error('full draft has no slots')
  const corrupted: readonly { readonly name: string; readonly row: DraftRecord }[] = [
    { name: '同角度两行', row: { ...record, slots: [...record.slots, head] } },
    {
      name: '同图片占两槽',
      row: {
        ...record,
        slots: record.slots.map((slot, index) => index === 1 ? { ...slot, mediaId: head.mediaId, ordinal: head.ordinal } : slot),
      },
    },
    {
      name: '同暂存引用占两槽',
      row: {
        ...record,
        slots: record.slots.map((slot, index) => index === 1 ? { ...slot, stagedId: head.stagedId } : slot),
      },
    },
  ]
  for (const { name, row } of corrupted) {
    const outcome = await restoreDraft(row, { sessionId: 'session-1', generation: 1 }, portsOf())
    assert.equal(outcome.ok, false, `${name}不得恢复成齐图`)
    if (!outcome.ok) assert.equal(outcome.reason, 'bad_payload', `${name}应作为坏载荷整行隔离`)
  }
})

test('归属其他会话的暂存引用单独失效，其余槽位保留且不进入齐图', async () => {
  const book = new DraftBook()
  const draft = fullDraftOf(book, 'session-1', 'car-ad')
  const record = encodeDraftRecord('session-1', 1, draft, 1_000)
  const foreign: DraftRecord = {
    ...record,
    slots: record.slots.map((slot, index) => index === 0 ? { ...slot, stagedId: stagedIdOf('sibling-session', 1) } : slot),
  }
  const outcome = await restoreDraft(foreign, { sessionId: 'session-1', generation: 1 }, portsOf())
  assert.equal(outcome.ok, true)
  if (!outcome.ok) return
  assert.deepEqual(outcome.lost, [{ angle: firstAngle, ordinal: 1, mediaId: '1.1', reason: 'staged_foreign' }])
  assert.equal(outcome.draft.slots.size, workflowAngles.length - 1, '外会话暂存不得进入恢复草稿')
  assert.equal(isReadyForSummary(outcome.draft, workflow), false, '缺一项必要素材不得当作齐图')
  assert.equal(outcome.draft.ordinals.get('1.1'), 1, '失效项的展示号保留，供提示用户重发')
})

test('判图未结清的已登记图片恢复后阻断齐图且保留重新核对依据', async () => {
  const book = new DraftBook()
  const draft = fullDraftOf(book, 'session-1', 'car-ad')
  draft.ordinals.set('6.1', 6)
  draft.nextOrdinal = 7
  draft.processedIds?.add('6.1')
  const outcome = await restoreDraft(encodeDraftRecord('session-1', 1, draft, 1_000), { sessionId: 'session-1', generation: 1 }, portsOf())
  assert.equal(outcome.ok, true)
  if (!outcome.ok) return
  assert.equal(isReadyForSummary(outcome.draft, workflow), false, '判图未结清不得因重启变成齐图')
  assert.deepEqual([...(outcome.draft.processedIds ?? [])], ['6.1'], '未结清判图的核对依据不得丢失')
  assert.equal(outcome.draft.ordinals.get('6.1'), 6, '未结清图片保留展示号，判图可继续')
})

test('同角度多候选的待选关系恢复保留', async () => {
  const book = new DraftBook()
  const draft = fullDraftOf(book, 'session-1', 'car-ad')
  draft.slots.delete(firstAngle)
  draft.ordinals.set('6.1', 6)
  draft.nextOrdinal = 7
  draft.candidates?.set(firstAngle, ['1.1', '6.1'])
  const outcome = await restoreDraft(encodeDraftRecord('session-1', 1, draft, 1_000), { sessionId: 'session-1', generation: 1 }, portsOf())
  assert.equal(outcome.ok, true)
  if (!outcome.ok) return
  assert.deepEqual([...(outcome.draft.candidates?.get(firstAngle) ?? [])], ['1.1', '6.1'], '候选与展示号的关系不得丢失')
  assert.equal(isReadyForSummary(outcome.draft, workflow), false, '未决候选阻断齐图')
})

test('提醒与关联图片的关系恢复保留', async () => {
  const book = new DraftBook()
  const draft = fullDraftOf(book, 'session-1', 'car-ad')
  draft.notices.push('车型提醒')
  draft.noticeRefs?.set('1.1', ['车型提醒'])
  const outcome = await restoreDraft(encodeDraftRecord('session-1', 1, draft, 1_000), { sessionId: 'session-1', generation: 1 }, portsOf())
  assert.equal(outcome.ok, true)
  if (!outcome.ok) return
  assert.deepEqual(outcome.draft.notices, ['车型提醒'])
  assert.deepEqual([...(outcome.draft.noticeRefs?.get('1.1') ?? [])], ['车型提醒'], '提醒与图片的关联不得丢失')
})

test('失败角度与失败图片的对应关系恢复保留', async () => {
  const book = new DraftBook()
  const draft = fullDraftOf(book, 'session-1', 'car-ad')
  draft.slots.delete(firstAngle)
  draft.failed.add(1)
  draft.failedByAngle?.set(firstAngle, 1)
  const outcome = await restoreDraft(encodeDraftRecord('session-1', 1, draft, 1_000), { sessionId: 'session-1', generation: 1 }, portsOf())
  assert.equal(outcome.ok, true)
  if (!outcome.ok) return
  assert.equal(outcome.draft.failedByAngle?.get(firstAngle), 1, '失败角度不得丢失')
  assert.deepEqual([...outcome.draft.failed], [1])
  assert.equal(isReadyForSummary(outcome.draft, workflow), false, '失败图片阻断齐图')
})

test('模板指纹恢复保留，供宿主核对配置热更后的汇总资格', async () => {
  const book = new DraftBook()
  const draft = fullDraftOf(book, 'session-1', 'car-ad')
  draft.specDigest = 'config-digest'
  const outcome = await restoreDraft(encodeDraftRecord('session-1', 1, draft, 1_000), { sessionId: 'session-1', generation: 1 }, portsOf())
  assert.equal(outcome.ok, true)
  if (!outcome.ok) return
  assert.equal(outcome.draft.specDigest, 'config-digest')
})

test('无扩展字段的旧持久化行恢复成功且扩展字段缺席', async () => {
  const book = new DraftBook()
  // stagedDraftOf 不设置任何扩展字段，编码结果即为旧格式行。
  const record = encodeDraftRecord('session-1', 1, stagedDraftOf(book, 'session-1'), 1_000)
  for (const key of ['candidates', 'noticeRefs', 'failedByAngle', 'processedIds', 'specDigest']) {
    assert.equal(key in record, false, `空扩展字段 ${key} 应从载荷省略`)
  }
  const outcome = await restoreDraft(record, { sessionId: 'session-1', generation: 1 }, portsOf())
  assert.equal(outcome.ok, true)
  if (!outcome.ok) return
  assert.equal(outcome.draft.candidates, undefined)
  assert.equal(outcome.draft.noticeRefs, undefined)
  assert.equal(outcome.draft.failedByAngle, undefined)
  assert.equal(outcome.draft.processedIds, undefined)
  assert.equal(outcome.draft.specDigest, undefined)
})

test('扩展引用字段指向未知图片或未知提醒文本的行按坏载荷隔离', async () => {
  const book = new DraftBook()
  const record = encodeDraftRecord('session-1', 1, fullDraftOf(book, 'session-1', 'car-ad'), 1_000)
  const corrupted: readonly { readonly name: string; readonly row: DraftRecord }[] = [
    { name: '候选指向未知图片', row: { ...record, candidates: [[firstAngle, ['9.9']]] } },
    { name: '提醒关联未知图片', row: { ...record, notices: ['车型提醒'], noticeRefs: [['9.9', ['车型提醒']]] } },
    { name: '提醒关联未知文本', row: { ...record, notices: ['车型提醒'], noticeRefs: [['1.1', ['未登记提醒']]] } },
    { name: '失败角度指向未知展示号', row: { ...record, failedByAngle: [[firstAngle, 9]] } },
    { name: '判图记录未知图片', row: { ...record, processedIds: ['9.9'] } },
  ]
  for (const { name, row } of corrupted) {
    const outcome = await restoreDraft(row, { sessionId: 'session-1', generation: 1 }, portsOf())
    assert.equal(outcome.ok, false, `${name}不得恢复`)
    if (!outcome.ok) assert.equal(outcome.reason, 'bad_payload', `${name}应作为坏载荷整行隔离`)
  }
})

/** 受理时固化的归属证据；摘要成分与操作记录的归属材料同派生口径。 */
function evidenceOf(): DraftOwnershipEvidence {
  return {
    homeChat: 'weixin:bot|chat',
    botId: 'bot',
    ownership: {
      ownerDigest: 'a'.repeat(64),
      cwdDigest: 'b'.repeat(64),
      keyDigest: 'c'.repeat(64),
      agentPreset: 'yootun-weixin-video',
    },
  }
}

test('归属证据随载荷保留并在恢复时透传，草稿主体不受影响', async () => {
  const book = new DraftBook()
  const draft = fullDraftOf(book, 'session-1', 'car-ad')
  const record = encodeDraftRecord('session-1', 1, draft, 1_000, evidenceOf())
  assert.equal(record.homeChat, 'weixin:bot|chat')
  assert.equal(record.botId, 'bot')
  assert.deepEqual(record.ownership, evidenceOf().ownership)
  const outcome = await restoreDraft(record, { sessionId: 'session-1', generation: 1 }, portsOf())
  assert.equal(outcome.ok, true)
  if (!outcome.ok) return
  assert.deepEqual(outcome.ownership, evidenceOf(), '恢复结论必须带出归属证据供恢复裁决')
  assert.equal(outcome.draft.slots.size, workflowAngles.length, '证据字段不得影响草稿主体')
  assert.equal(outcome.draft.shownRevision, undefined, '任何恢复先撤展示资格')
})

test('无归属证据的旧格式行恢复成功且证据缺席', async () => {
  const book = new DraftBook()
  const record = encodeDraftRecord('session-1', 1, fullDraftOf(book, 'session-1', 'car-ad'), 1_000)
  for (const key of ['homeChat', 'botId', 'ownership']) {
    assert.equal(key in record, false, `旧格式行不应携带 ${key}`)
  }
  const outcome = await restoreDraft(record, { sessionId: 'session-1', generation: 1 }, portsOf())
  assert.equal(outcome.ok, true)
  if (!outcome.ok) return
  assert.equal(outcome.ownership, undefined, '旧行无证据时恢复结论不带归属依据')
})

test('归属证据损坏的行按坏载荷整行隔离', async () => {
  const book = new DraftBook()
  const record = encodeDraftRecord('session-1', 1, fullDraftOf(book, 'session-1', 'car-ad'), 1_000, evidenceOf())
  // 损坏行不是合法的 DraftRecord：预设缺席变体缺归属材料的必填字段，按恢复
  // 入参的 unknown 语义以记录结构传入，断言保持整行隔离。
  const corrupted: readonly { readonly name: string; readonly row: DraftRecord | Record<string, unknown> }[] = [
    { name: '主聊天为空串', row: { ...record, homeChat: '' } },
    { name: '机器人 id 为空串', row: { ...record, botId: ' ' } },
    { name: '所有者摘要越界', row: { ...record, ownership: { ...evidenceOf().ownership, ownerDigest: 'short' } } },
    { name: '预设缺席', row: { ...record, ownership: { ownerDigest: 'a'.repeat(64), cwdDigest: 'b'.repeat(64), keyDigest: 'c'.repeat(64) } } },
  ]
  for (const { name, row } of corrupted) {
    const outcome = await restoreDraft(row, { sessionId: 'session-1', generation: 1 }, portsOf())
    assert.equal(outcome.ok, false, `${name}不得恢复`)
    if (!outcome.ok) assert.equal(outcome.reason, 'bad_payload', `${name}应作为坏载荷整行隔离`)
  }
})

/** 运行时夹具的会话 id 与主绑定聊天键。 */
const RUNTIME_SESSION = 'session-runtime'
const RUNTIME_CHAT = brandString<ImChatKey>('weixin:bot-1|chat-1')
const RUNTIME_PRESET = 'yootun-weixin-video'

/** 运行时夹具的会话记录；归属材料按它固化。 */
function runtimeSessionRecordOf(options: {
  sessionId?: string
  generation?: number
  agentPreset?: string
  homeChat?: ImChatKey
  owner?: string
} = {}): ImSessionRecord {
  const chat = options.homeChat ?? RUNTIME_CHAT
  return {
    sessionId: brandString<SessionId>(options.sessionId ?? RUNTIME_SESSION),
    key: `conversation:${chat}`,
    owner: options.owner ?? 'owner-a',
    composition: { agentPreset: options.agentPreset ?? RUNTIME_PRESET, cwd: '/workspace', provider: 'mock', model: 'mock' },
    bindings: [{ chat, writable: true, home: true }],
    generation: options.generation ?? 1,
    createdAt: 1,
    lastActiveAt: 1,
  }
}

/** 运行时夹具：内存行表、草稿账本与持久化面共用，会话记录可整体替换。 */
function runtimeFixtureOf(options: { preset?: string } = {}) {
  const rows = new Map<string, OperationEnvelope>()
  const table: DraftRowTable = {
    entries: () => rows.entries(),
    get: key => rows.get(key),
    put: async (key, value) => { rows.set(key, value) },
    delete: async key => rows.delete(key),
  }
  const persister = createDraftPersister({ warn: () => undefined }, table)
  const drafts = new DraftBook()
  let sessionRecord: ImSessionRecord | undefined = runtimeSessionRecordOf()
  const runtime = new WeixinVideoDraftRuntime({
    drafts,
    persister,
    ...(options.preset === undefined ? {} : { agentPreset: options.preset }),
    sessionRecordOf: () => sessionRecord,
    now: () => 1_000,
  })
  return {
    rows,
    table,
    persister,
    drafts,
    runtime,
    /** 用新的会话记录替换身份面返回值（换代、漂移、退役的注入点）。 */
    setSession(record: ImSessionRecord | undefined): void { sessionRecord = record },
    /** 当前会话记录按行内证据同口径固化的归属证据。 */
    evidence(): DraftOwnershipEvidence {
      const current = sessionRecord
      if (current === undefined) throw new Error('runtime fixture session record is missing')
      const chat = current.bindings.find(binding => binding.home === true)?.chat ?? RUNTIME_CHAT
      return { homeChat: chat, botId: String(chat).split('|')[0]?.slice('weixin:'.length) ?? '', ownership: sessionOwnershipOf(current) }
    },
    async cleanup(): Promise<void> {
      await runtime.dispose()
    },
  }
}

/** 运行时恢复端口：暂存全部可读、模板存在；记录核对入参供归属断言。 */
function runtimePortsOf(options: { unreadable?: readonly string[]; seen?: { stagedId: string; mediaId: string; chat?: string }[] } = {}): DraftRecoveryPorts {
  return {
    stagedReadable: (stagedId: string, media) => {
      options.seen?.push({ stagedId, mediaId: media?.mediaId ?? '', ...(media?.chat === undefined ? {} : { chat: media.chat }) })
      return !(options.unreadable ?? []).includes(stagedId)
    },
    versionSteps: () => workflowAngles,
  }
}

/** 按运行时会话身份保存一份五槽草稿行到介质；构造稿用临时账本，不污染夹具账本。 */
async function seedRuntimeDraft(fixture: ReturnType<typeof runtimeFixtureOf>, sessionId = RUNTIME_SESSION): Promise<DraftRecord> {
  const staging = new DraftBook()
  const draft = fullDraftOf(staging, sessionId, 'car-ad')
  draft.shownRevision = draft.revision
  const evidence = fixture.evidence()
  const record = encodeDraftRecord(sessionId, 1, draft, 1_000, evidence)
  await fixture.persister.put(record)
  await fixture.persister.load()
  return record
}

test('运行时恢复：身份全项一致时采纳原稿，稿号与展示号保留、展示资格撤销', async () => {
  const fixture = runtimeFixtureOf()
  try {
    const record = await seedRuntimeDraft(fixture)
    const result = await fixture.runtime.restore(RUNTIME_SESSION, runtimePortsOf())
    assert.ok(result.ok, `身份一致的恢复应成功：${JSON.stringify(result)}`)
    if (!result.ok) return
    assert.equal(result.draft.draftId, record.draftId, '恢复保留原稿身份')
    assert.equal(result.draft.revision, record.revision, '恢复保留原内容版本')
    assert.equal(result.draft.shownRevision, undefined, '任何恢复先撤展示资格')
    assert.equal(result.templateMissing, false)
    assert.equal(result.lost.length, 0)
    const adopted = fixture.drafts.of(RUNTIME_SESSION)
    assert.equal(adopted.draftId, record.draftId, '恢复草稿已收入账本')
    assert.equal(adopted.ordinals.get('1.1'), 1, '展示号域保留')
    assert.equal(adopted.slots.size, workflowAngles.length, '有效槽位保留')
  } finally {
    await fixture.cleanup()
  }
})

test('运行时恢复：暂存端口核对原媒体 id 与原主聊天', async () => {
  const fixture = runtimeFixtureOf()
  try {
    await seedRuntimeDraft(fixture)
    const seen: { stagedId: string; mediaId: string; chat?: string }[] = []
    const result = await fixture.runtime.restore(RUNTIME_SESSION, runtimePortsOf({ seen }))
    assert.ok(result.ok)
    assert.ok(seen.length > 0, '每个槽位都经暂存端口核对')
    for (const call of seen) {
      assert.equal(call.chat, RUNTIME_CHAT, '暂存核对携带行内受理主聊天')
      assert.ok(call.mediaId !== '', '暂存核对携带原媒体 id')
    }
    // 不可读槽位按失效列出：只标失效槽位与展示号，其余槽位保留。
    const firstSlot = seen[0]
    if (firstSlot === undefined) return
    const expired = runtimeFixtureOf()
    try {
      await seedRuntimeDraft(expired)
      const outcome = await expired.runtime.restore(RUNTIME_SESSION, runtimePortsOf({ unreadable: [firstSlot.stagedId] }))
      assert.ok(outcome.ok)
      assert.equal(outcome.lost.length, 1, '仅失效槽位列出')
      const lost = outcome.lost[0]
      assert.ok(lost !== undefined)
      assert.equal(lost.angle, workflowAngles[0], '失效项指明角度')
      assert.equal(lost.ordinal, 1, '失效项带用户展示号')
      assert.equal(lost.mediaId, '1.1', '失效项带原媒体 id')
      assert.equal(outcome.draft.ordinals.get('1.1'), 1, '失效项的展示号保留供提示')
      assert.equal(outcome.draft.slots.has(firstAngle), false, '失效槽位不再占位')
    } finally {
      await expired.cleanup()
    }
  } finally {
    await fixture.cleanup()
  }
})

test('运行时恢复：缺归属证据的旧行不读旧素材不采纳', async () => {
  const fixture = runtimeFixtureOf()
  try {
    const draft = fullDraftOf(new DraftBook(), RUNTIME_SESSION, 'car-ad')
    draft.shownRevision = draft.revision
    const record = encodeDraftRecord(RUNTIME_SESSION, 1, draft, 1_000)
    for (const key of ['homeChat', 'botId', 'ownership']) {
      assert.equal(key in record, false, '旧行不携带归属证据')
    }
    await fixture.persister.put(record)
    await fixture.persister.load()
    const result = await fixture.runtime.restore(RUNTIME_SESSION, runtimePortsOf())
    assert.equal(result.ok, false, '缺证据不恢复')
    if (!result.ok) assert.equal(result.reason, 'no_evidence')
    assert.equal(fixture.drafts.of(RUNTIME_SESSION).slots.size, 0, '旧素材未进入内存账本')
  } finally {
    await fixture.cleanup()
  }
})

test('运行时恢复：换代后按当前代次查行，旧行保留不恢复也不删除', async () => {
  const fixture = runtimeFixtureOf()
  try {
    const record = await seedRuntimeDraft(fixture)
    fixture.setSession(runtimeSessionRecordOf({ generation: 2 }))
    const result = await fixture.runtime.restore(RUNTIME_SESSION, runtimePortsOf())
    assert.equal(result.ok, false, '代次前进后旧草稿不恢复')
    if (!result.ok) assert.equal(result.reason, 'no_persisted_draft')
    assert.ok(fixture.rows.has(draftRowKeyOfRuntime(RUNTIME_SESSION, 1)), '旧代次的持久化行保留')
    assert.equal(fixture.rows.get(draftRowKeyOfRuntime(RUNTIME_SESSION, 1))?.payload, JSON.stringify(record), '旧行逐字节保留')
  } finally {
    await fixture.cleanup()
  }
})

test('运行时恢复：归属漂移（主聊天、机器人、所有者、预设）都不恢复', async () => {
  const variants: readonly { readonly name: string; readonly session: ImSessionRecord }[] = [
    { name: '主聊天换绑', session: runtimeSessionRecordOf({ homeChat: brandString<ImChatKey>('weixin:bot-1|chat-2') }) },
    { name: '机器人更换', session: runtimeSessionRecordOf({ homeChat: brandString<ImChatKey>('weixin:bot-9|chat-1') }) },
    { name: '所有者更换', session: runtimeSessionRecordOf({ owner: 'owner-b' }) },
    { name: '预设切换', session: runtimeSessionRecordOf({ agentPreset: 'standard' }) },
  ]
  for (const { name, session } of variants) {
    const fixture = runtimeFixtureOf()
    try {
      await seedRuntimeDraft(fixture)
      fixture.setSession(session)
      const result = await fixture.runtime.restore(RUNTIME_SESSION, runtimePortsOf())
      assert.equal(result.ok, false, `${name}后不得恢复旧稿`)
      if (!result.ok) assert.equal(result.reason, 'identity', `${name}按身份漂移拒绝`)
      const slots = fixture.drafts.of(RUNTIME_SESSION).slots.size
      assert.equal(slots, 0, `${name}后旧素材不进入内存账本`)
    } finally {
      await fixture.cleanup()
    }
  }
})

test('运行时恢复：会话退役（无记录）不恢复，恢复端口缺席明确拒绝', async () => {
  const fixture = runtimeFixtureOf()
  try {
    await seedRuntimeDraft(fixture)
    fixture.setSession(undefined)
    const retired = await fixture.runtime.restore(RUNTIME_SESSION, runtimePortsOf())
    assert.equal(retired.ok, false, '会话退役不恢复')
    if (!retired.ok) assert.equal(retired.reason, 'identity')
    const missingPorts = await fixture.runtime.restore(RUNTIME_SESSION)
    assert.equal(missingPorts.ok, false, '缺暂存与模板端口不得恢复')
    if (!missingPorts.ok) assert.equal(missingPorts.reason, 'ports_missing')
  } finally {
    await fixture.cleanup()
  }
})

test('运行时恢复：按会话合并，进行中的恢复共享同一结算', async () => {
  const fixture = runtimeFixtureOf()
  try {
    await seedRuntimeDraft(fixture)
    let release: (() => void) | undefined
    const gate = new Promise<void>(resolve => { release = resolve })
    const slowPorts: DraftRecoveryPorts = {
      stagedReadable: async () => {
        await gate
        return true
      },
      versionSteps: () => workflowAngles,
    }
    const first = fixture.runtime.restore(RUNTIME_SESSION, slowPorts)
    const second = fixture.runtime.restore(RUNTIME_SESSION, slowPorts)
    release?.()
    const [firstOutcome, secondOutcome] = await Promise.all([first, second])
    assert.equal(firstOutcome, secondOutcome, '同会话并发恢复合并为同一结算')
    assert.ok(firstOutcome.ok && secondOutcome.ok)
    assert.equal(fixture.drafts.of(RUNTIME_SESSION).draftId, firstOutcome.ok ? firstOutcome.draft.draftId : '', '恢复只采纳一次')
  } finally {
    await fixture.cleanup()
  }
})

test('运行时恢复：已采纳后重置作废，再恢复不复活已重置的稿', async () => {
  const fixture = runtimeFixtureOf()
  try {
    const record = await seedRuntimeDraft(fixture)
    const first = await fixture.runtime.restore(RUNTIME_SESSION, runtimePortsOf())
    assert.ok(first.ok)
    fixture.runtime.invalidate(RUNTIME_SESSION)
    fixture.drafts.reset(RUNTIME_SESSION)
    const second = await fixture.runtime.restore(RUNTIME_SESSION, runtimePortsOf())
    assert.equal(second.ok, false, '重置后再次恢复不复活旧稿')
    if (!second.ok) assert.equal(second.reason, 'superseded')
    assert.notEqual(fixture.drafts.of(RUNTIME_SESSION).draftId, record.draftId, '重置后的新稿不被旧稿替换')
  } finally {
    await fixture.cleanup()
  }
})

test('运行时批量恢复：逐会话核对，只采纳身份一致的会话', async () => {
  const fixture = runtimeFixtureOf()
  try {
    await seedRuntimeDraft(fixture, RUNTIME_SESSION)
    const drifted = 'session-runtime-drift'
    const driftedDraft = fullDraftOf(new DraftBook(), drifted, 'car-ad')
    await fixture.persister.put(encodeDraftRecord(drifted, 1, driftedDraft, 1_000, {
      homeChat: 'weixin:bot|elsewhere',
      botId: 'other-bot',
      ownership: sessionOwnershipOf(runtimeSessionRecordOf({ sessionId: drifted })),
    }))
    await fixture.persister.load()
    const summary = await fixture.runtime.restoreAll(runtimePortsOf())
    assert.ok(summary.ok, `批量恢复应成功：${JSON.stringify(summary)}`)
    if (!summary.ok) return
    const healthy = summary.results.get(RUNTIME_SESSION)
    const rejected = summary.results.get(drifted)
    assert.ok(healthy !== undefined && healthy.ok, '身份一致的会话恢复')
    assert.ok(rejected !== undefined && !rejected.ok, '归属漂移的会话拒绝')
    assert.equal(fixture.drafts.of(drifted).slots.size, 0, '漂移会话的旧素材不进入账本')
  } finally {
    await fixture.cleanup()
  }
})

test('运行时保存：锁定原会话归属，介质行携带当前身份固化证据', async () => {
  const fixture = runtimeFixtureOf()
  try {
    fixture.drafts.of(RUNTIME_SESSION)
    fixture.drafts.assignOrdinals(RUNTIME_SESSION, ['7.1'])
    const result = await fixture.runtime.save(RUNTIME_SESSION)
    assert.ok(result.ok, `身份一致的保存应成功：${JSON.stringify(result)}`)
    if (!result.ok) return
    const evidence = fixture.evidence()
    const raw = fixture.rows.get(draftRowKeyOfRuntime(RUNTIME_SESSION, 1))
    assert.ok(raw !== undefined, '保存已落介质')
    const saved = JSON.parse(raw.payload) as DraftRecord
    assert.equal(saved.homeChat, evidence.homeChat, '保存行带受理主聊天')
    assert.equal(saved.botId, evidence.botId, '保存行带机器人 id')
    assert.deepEqual(saved.ownership, evidence.ownership, '保存行带当前会话固化的归属材料')
  } finally {
    await fixture.cleanup()
  }
})

test('运行时保存：身份漂移后不给新所有者保存旧稿', async () => {
  const fixture = runtimeFixtureOf()
  try {
    fixture.drafts.of(RUNTIME_SESSION)
    await fixture.runtime.save(RUNTIME_SESSION)
    const frozen = fixture.rows.get(draftRowKeyOfRuntime(RUNTIME_SESSION, 1))?.payload
    fixture.setSession(runtimeSessionRecordOf({ owner: 'owner-b' }))
    const result = await fixture.runtime.save(RUNTIME_SESSION)
    assert.equal(result.ok, false, '所有者漂移后不得保存')
    if (!result.ok) assert.equal(result.reason, 'identity')
    assert.equal(fixture.rows.get(draftRowKeyOfRuntime(RUNTIME_SESSION, 1))?.payload, frozen, '原行未被新归属覆盖')
  } finally {
    await fixture.cleanup()
  }
})

test('运行时保存：等待期间本地推进后按最新稿保存，旧保存不覆盖新版本', async () => {
  const fixture = runtimeFixtureOf()
  try {
    fixture.drafts.of(RUNTIME_SESSION)
    fixture.drafts.assignOrdinals(RUNTIME_SESSION, ['1.1'])
    let release: (() => void) | undefined
    const gate = new Promise<void>(resolve => { release = resolve })
    const originalPut = fixture.persister.put.bind(fixture.persister)
    let firstPut = true
    fixture.persister.put = async record => {
      if (firstPut) {
        firstPut = false
        await gate
      }
      await originalPut(record)
    }
    const first = fixture.runtime.save(RUNTIME_SESSION)
    const oldRevision = fixture.drafts.of(RUNTIME_SESSION).revision
    fixture.drafts.bump(RUNTIME_SESSION)
    fixture.drafts.assignOrdinals(RUNTIME_SESSION, ['2.1'])
    const second = fixture.runtime.save(RUNTIME_SESSION)
    release?.()
    await first
    const secondOutcome = await second
    assert.ok(secondOutcome.ok)
    assert.ok(secondOutcome.revision > oldRevision, '第二个保存按等待期间的最新稿')
    const saved = JSON.parse(fixture.rows.get(draftRowKeyOfRuntime(RUNTIME_SESSION, 1))?.payload ?? '{}') as DraftRecord
    assert.equal(saved.revision, secondOutcome.revision, '介质终态是最新版本，迟到旧保存不覆盖')
    assert.ok((saved.ordinals ?? []).some(([, ordinal]) => ordinal === 2), '最新稿的新图已落盘')
  } finally {
    await fixture.cleanup()
  }
})

test('运行时清除：只删当前代次行，旧代次行保留', async () => {
  const fixture = runtimeFixtureOf()
  try {
    const record = await seedRuntimeDraft(fixture)
    fixture.setSession(runtimeSessionRecordOf({ generation: 2 }))
    const result = await fixture.runtime.clear(RUNTIME_SESSION)
    assert.ok(result.ok, '清除按当前代次执行')
    assert.ok(fixture.rows.has(draftRowKeyOfRuntime(RUNTIME_SESSION, 1)), '旧代次行不得被当前代次的清除删除')
    assert.equal(fixture.rows.get(draftRowKeyOfRuntime(RUNTIME_SESSION, 1))?.payload, JSON.stringify(record), '旧行逐字节保留')
    // 回到原代次：清除精确命中原行。
    fixture.setSession(runtimeSessionRecordOf({ generation: 1 }))
    const retry = await fixture.runtime.clear(RUNTIME_SESSION)
    assert.ok(retry.ok)
    assert.equal(fixture.rows.has(draftRowKeyOfRuntime(RUNTIME_SESSION, 1)), false, '同代次的清除删行')
  } finally {
    await fixture.cleanup()
  }
})

test('运行时清除：会话退役不删行', async () => {
  const fixture = runtimeFixtureOf()
  try {
    const record = await seedRuntimeDraft(fixture)
    fixture.setSession(undefined)
    const result = await fixture.runtime.clear(RUNTIME_SESSION)
    assert.equal(result.ok, false, '会话记录缺席不删行')
    if (!result.ok) assert.equal(result.reason, 'identity')
    assert.ok(fixture.rows.has(draftRowKeyOfRuntime(RUNTIME_SESSION, 1)), '退役会话的行保留')
    assert.equal(fixture.rows.get(draftRowKeyOfRuntime(RUNTIME_SESSION, 1))?.payload, JSON.stringify(record), '行逐字节保留')
  } finally {
    await fixture.cleanup()
  }
})

test('运行时重置清除：旧记录已不可查仍按事件代次精确删行', async () => {
  const fixture = runtimeFixtureOf()
  try {
    const record = await seedRuntimeDraft(fixture)
    assert.equal(fixture.rows.get(draftRowKeyOfRuntime(RUNTIME_SESSION, 1))?.payload, JSON.stringify(record), '行已在介质')
    // 重置事件在换代落盘后才发出：此刻旧会话记录已不可查（缺席即典型状态）。
    fixture.setSession(undefined)
    const result = await fixture.runtime.clearAt(RUNTIME_SESSION, 1)
    assert.ok(result.ok, '重置清除按事件给出的旧代次执行，不依赖会话记录可查')
    assert.equal(fixture.rows.has(draftRowKeyOfRuntime(RUNTIME_SESSION, 1)), false, '旧代次行已删除')
  } finally {
    await fixture.cleanup()
  }
})

test('运行时重置清除：只删事件给出的旧代次行', async () => {
  const fixture = runtimeFixtureOf()
  try {
    await seedRuntimeDraft(fixture)
    fixture.setSession(undefined)
    const result = await fixture.runtime.clearAt(RUNTIME_SESSION, 2)
    assert.ok(result.ok, '行缺席幂等成功')
    assert.ok(fixture.rows.has(draftRowKeyOfRuntime(RUNTIME_SESSION, 1)), '其他代次的行不受影响')
  } finally {
    await fixture.cleanup()
  }
})

test('运行时存储故障：介质写失败按存储故障拒绝，内存稿保留不当成空草稿', async () => {
  const fixture = runtimeFixtureOf()
  try {
    fixture.drafts.of(RUNTIME_SESSION)
    fixture.drafts.assignOrdinals(RUNTIME_SESSION, ['1.1'])
    fixture.persister.put = async () => { throw new Error('disk full') }
    const failed = await fixture.runtime.save(RUNTIME_SESSION)
    assert.equal(failed.ok, false, '介质写失败按存储故障拒绝')
    if (!failed.ok) assert.equal(failed.reason, 'storage')
    assert.ok(fixture.drafts.of(RUNTIME_SESSION).ordinals.has('1.1'), '内存稿保留，不当成空草稿')
  } finally {
    await fixture.cleanup()
  }
})

test('运行时读入失败：恢复、保存与清除全部按存储故障拒绝，不把介质当空表', async () => {
  const fixture = runtimeFixtureOf()
  try {
    fixture.persister.load = async () => { throw new Error('domain unreadable') }
    const loadOutcome = await fixture.runtime.load().then(() => 'ok', () => 'failed')
    assert.equal(loadOutcome, 'failed', '读入失败向上报告')
    const restoreOutcome = await fixture.runtime.restore(RUNTIME_SESSION, runtimePortsOf())
    assert.equal(restoreOutcome.ok, false, '读入失败后不恢复')
    if (!restoreOutcome.ok) assert.equal(restoreOutcome.reason, 'storage')
    const saveOutcome = await fixture.runtime.save(RUNTIME_SESSION)
    assert.equal(saveOutcome.ok, false, '读入失败后不保存（防盲覆盖介质）')
    if (!saveOutcome.ok) assert.equal(saveOutcome.reason, 'storage')
    const clearOutcome = await fixture.runtime.clear(RUNTIME_SESSION)
    assert.equal(clearOutcome.ok, false, '读入失败后不清除')
    if (!clearOutcome.ok) assert.equal(clearOutcome.reason, 'storage')
  } finally {
    await fixture.cleanup()
  }
})

test('运行时卸载：等待在途保存落地后关闭，之后的调用全部拒绝', async () => {
  const fixture = runtimeFixtureOf()
  try {
    fixture.drafts.of(RUNTIME_SESSION)
    fixture.drafts.assignOrdinals(RUNTIME_SESSION, ['1.1'])
    let release: (() => void) | undefined
    const gate = new Promise<void>(resolve => { release = resolve })
    const originalPut = fixture.persister.put.bind(fixture.persister)
    fixture.persister.put = async record => {
      await gate
      await originalPut(record)
    }
    const saving = fixture.runtime.save(RUNTIME_SESSION)
    const disposing = fixture.runtime.dispose()
    release?.()
    await Promise.all([saving, disposing])
    assert.ok(fixture.rows.has(draftRowKeyOfRuntime(RUNTIME_SESSION, 1)), '卸载前已入队的保存随排空落地')
    const late = await fixture.runtime.save(RUNTIME_SESSION)
    assert.equal(late.ok, false, '卸载后不再保存')
    if (!late.ok) assert.equal(late.reason, 'unavailable')
    const lateRestore = await fixture.runtime.restore(RUNTIME_SESSION, runtimePortsOf())
    assert.equal(lateRestore.ok, false, '卸载后不再恢复')
  } finally {
    await fixture.cleanup()
  }
})

test('运行时排队：同会话保存与清除按请求顺序排空，清除删掉刚落的行', async () => {
  const fixture = runtimeFixtureOf()
  try {
    fixture.drafts.of(RUNTIME_SESSION)
    fixture.drafts.assignOrdinals(RUNTIME_SESSION, ['1.1'])
    const saving = fixture.runtime.save(RUNTIME_SESSION)
    const clearing = fixture.runtime.clear(RUNTIME_SESSION)
    const [saveOutcome, clearOutcome] = await Promise.all([saving, clearing])
    assert.ok(saveOutcome.ok, `保存应成功：${JSON.stringify(saveOutcome)}`)
    assert.ok(clearOutcome.ok, `清除应成功：${JSON.stringify(clearOutcome)}`)
    assert.equal(fixture.rows.size, 0, '清除排在保存之后时必须删掉刚落的行，不得残留')
  } finally {
    await fixture.cleanup()
  }
})

test('运行时排队：卸载排空已接纳的保存与清除后再关闭，行不残留', async () => {
  const fixture = runtimeFixtureOf()
  try {
    fixture.drafts.of(RUNTIME_SESSION)
    fixture.drafts.assignOrdinals(RUNTIME_SESSION, ['1.1'])
    const saving = fixture.runtime.save(RUNTIME_SESSION)
    const clearing = fixture.runtime.clear(RUNTIME_SESSION)
    const disposing = fixture.runtime.dispose()
    const [saveOutcome, clearOutcome] = await Promise.all([saving, clearing, disposing])
    assert.ok(saveOutcome.ok, '卸载前已接纳的保存随排空落地')
    assert.ok(clearOutcome.ok, '卸载前已接纳的清除随排空执行')
    assert.equal(fixture.rows.size, 0, '卸载排空完成后行不残留')
    const lateSave = await fixture.runtime.save(RUNTIME_SESSION)
    assert.equal(lateSave.ok, false, '卸载后不再保存')
    if (!lateSave.ok) assert.equal(lateSave.reason, 'unavailable')
    const lateClear = await fixture.runtime.clear(RUNTIME_SESSION)
    assert.equal(lateClear.ok, false, '卸载后不再清除')
    if (!lateClear.ok) assert.equal(lateClear.reason, 'unavailable')
  } finally {
    await fixture.cleanup()
  }
})

test('运行时排队：先清除后保存按请求顺序执行，保存仍落盘', async () => {
  const fixture = runtimeFixtureOf()
  try {
    fixture.drafts.of(RUNTIME_SESSION)
    fixture.drafts.assignOrdinals(RUNTIME_SESSION, ['1.1'])
    const clearing = fixture.runtime.clear(RUNTIME_SESSION)
    const saving = fixture.runtime.save(RUNTIME_SESSION)
    const [clearOutcome, saveOutcome] = await Promise.all([clearing, saving])
    assert.ok(clearOutcome.ok, '行缺席的清除幂等成功')
    assert.ok(saveOutcome.ok, '排在清除之后的保存仍落盘')
    assert.equal(fixture.rows.size, 1, '按请求顺序：清除先执行，其后保存落盘')
    assert.ok(fixture.rows.has(draftRowKeyOfRuntime(RUNTIME_SESSION, 1)))
  } finally {
    await fixture.cleanup()
  }
})

test('运行时排队：排队间隙换代，清除按执行时刻代次定位不跨代删旧行', async () => {
  const fixture = runtimeFixtureOf()
  try {
    const record = await seedRuntimeDraft(fixture)
    fixture.drafts.of(RUNTIME_SESSION)
    fixture.drafts.assignOrdinals(RUNTIME_SESSION, ['1.1'])
    let release: (() => void) | undefined
    const gate = new Promise<void>(resolve => { release = resolve })
    const originalPut = fixture.persister.put.bind(fixture.persister)
    fixture.persister.put = async record => {
      await gate
      await originalPut(record)
    }
    const saving = fixture.runtime.save(RUNTIME_SESSION)
    fixture.setSession(runtimeSessionRecordOf({ generation: 2 }))
    const clearing = fixture.runtime.clear(RUNTIME_SESSION)
    release?.()
    const [saveOutcome, clearOutcome] = await Promise.all([saving, clearing])
    assert.ok(saveOutcome.ok, `换代后已接纳的保存按执行时刻身份落地：${JSON.stringify(saveOutcome)}`)
    assert.ok(clearOutcome.ok, '清除按执行时刻代次定位，新代次行缺席幂等成功')
    assert.equal(fixture.rows.size, 1, '同会话排空后只剩旧代次行')
    assert.equal(fixture.rows.get(draftRowKeyOfRuntime(RUNTIME_SESSION, 1))?.payload, JSON.stringify(record), '旧代次行不跨代删除，逐字节保留')
    assert.equal(fixture.rows.has(draftRowKeyOfRuntime(RUNTIME_SESSION, 2)), false, '新代次的保存行随其后的清除删掉')
  } finally {
    await fixture.cleanup()
  }
})

test('运行时排队：排队间隙身份漂移，保存按执行时刻归属复核拒绝', async () => {
  const fixture = runtimeFixtureOf()
  try {
    const record = await seedRuntimeDraft(fixture)
    fixture.drafts.of(RUNTIME_SESSION)
    fixture.drafts.assignOrdinals(RUNTIME_SESSION, ['1.1'])
    const saving = fixture.runtime.save(RUNTIME_SESSION)
    // 保存入队后、执行前所有者漂移：执行时刻归属复核按漂移后身份核对既有行，
    // 材料不一致即拒绝，不给新所有者保存旧稿。
    fixture.setSession(runtimeSessionRecordOf({ owner: 'owner-b' }))
    const outcome = await saving
    assert.equal(outcome.ok, false, '排队间隙漂移后保存按执行时刻归属复核拒绝')
    if (!outcome.ok) assert.equal(outcome.reason, 'identity')
    assert.equal(fixture.rows.get(draftRowKeyOfRuntime(RUNTIME_SESSION, 1))?.payload, JSON.stringify(record), '原行逐字节保留，未被新归属覆盖')
  } finally {
    await fixture.cleanup()
  }
})

/** 运行时测试用的草稿行键；与持久化面的派生一致。 */
function draftRowKeyOfRuntime(sessionId: string, generation: number): string {
  return `draft:${encodeURIComponent(sessionId)}:${generation}`
}
