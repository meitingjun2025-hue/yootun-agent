/**
 * 生成意图账本：单写队列、相位状态机、重复确认复用、持久化失败不落内存、
 * 容量限制与保留期清扫、冷启动恢复归一化与原请求受控补交复核。
 * 运行：`pnpm --filter @yootun/dsh-im-weixin-video test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  OperationStore,
  operationRecordSchema,
  requestDigestOf,
  sendOperationIdOf,
  payloadDigestOf,
  tombstoneRowKeyOf,
  type FrozenSpec,
  type OperationPersister,
  type OperationPhase,
  type OperationRecord,
  type OperationTombstone,
  type PollBudget,
} from '../src/operation-store.ts'

/** 构造一份最小冻结规格。 */
function specOf(ordinal = 1): FrozenSpec {
  return {
    versionId: 'car-ad',
    prompt: 'PROMPT',
    defaults: { duration: 15, resolution: '720p', ratio: '9:16', generateAudio: true, watermark: false },
    orderedMedia: [{ angle: 'scene', ordinal, stagedId: `staged-${ordinal}` }],
  }
}

/** 创建指向临时记录表的持久化面。 */
function memoryPersister(): OperationPersister & { readonly records: Map<string, OperationRecord> } {
  const records = new Map<string, OperationRecord>()
  return {
    records,
    loadAll: async () => [...records.values()],
    put: async record => { records.set(record.operationId, structuredClone(record)) },
    remove: async operationId => { records.delete(operationId) },
  }
}

/** 创建无持久化的账本与登记入参。 */
function beginInputOf(overrides: Partial<{ sessionId: string; generation: number; revision: number; messageKey: string; draftId: string }> = {}) {
  return {
    sessionId: overrides.sessionId ?? 'session-1',
    generation: overrides.generation ?? 1,
    revision: overrides.revision ?? 1,
    ...(overrides.draftId === undefined ? {} : { draftId: overrides.draftId }),
    confirmationMessageKey: overrides.messageKey ?? 'msg-1',
    botId: 'bot-1',
    homeChat: 'weixin:bot-1|chat-1',
    spec: specOf(),
  }
}

test('begin 占用并持久化；同会话同版本同消息键返回原意图', async () => {
  const persister = memoryPersister()
  const store = new OperationStore({ persister, recordTtlMs: 3_600_000, maxRecordsPerSession: 4 })
  const first = await store.begin(beginInputOf())
  assert.equal(first.ok, true)
  assert.ok(first.ok && first.reused === false)
  const second = await store.begin(beginInputOf())
  assert.ok(second.ok && second.reused === true)
  assert.ok(second.ok && first.ok && second.record.operationId === first.record.operationId)
  assert.equal(persister.records.size, 1)
  store.dispose()
})

test('判重按会话代次与草稿版本：同版不同键返回原意图，新版本各自成意图', async () => {
  const store = new OperationStore({ recordTtlMs: 3_600_000, maxRecordsPerSession: 4 })
  const first = await store.begin(beginInputOf())
  // 同一草稿同一版由另一条真实消息确认：返回原意图，不再新建。
  const sameDraft = await store.begin(beginInputOf({ messageKey: 'msg-2' }))
  assert.ok(first.ok && sameDraft.ok)
  assert.ok(first.ok && sameDraft.ok && sameDraft.reused === true)
  assert.ok(first.ok && sameDraft.ok && sameDraft.record.operationId === first.record.operationId)
  // 新版本是新意图。
  const nextRevision = await store.begin(beginInputOf({ revision: 2, messageKey: 'msg-3' }))
  assert.ok(nextRevision.ok && nextRevision.reused === false)
  assert.ok(first.ok && nextRevision.ok && nextRevision.record.operationId !== first.record.operationId)
  store.dispose()
})

test('草稿 id 进入记录与介质：同稿异消息复用，明确不同稿的同版新消息各自成意图', async () => {
  const persister = memoryPersister()
  const store = new OperationStore({ persister, recordTtlMs: 3_600_000, maxRecordsPerSession: 8 })
  const first = await store.begin(beginInputOf({ draftId: 'draft-a', revision: 2, messageKey: 'msg-1' }))
  assert.ok(first.ok && first.reused === false)
  if (!first.ok) return
  assert.equal(first.record.draftId, 'draft-a')
  // 同稿同一版由另一条真实消息确认：返回原意图，不再新建。
  const sameDraft = await store.begin(beginInputOf({ draftId: 'draft-a', revision: 2, messageKey: 'msg-2' }))
  assert.ok(sameDraft.ok && sameDraft.reused === true)
  if (!sameDraft.ok) return
  assert.equal(sameDraft.record.operationId, first.record.operationId)
  // 明确不同稿的同版新消息：版本号不能代替草稿身份，各自成意图。
  const otherDraft = await store.begin(beginInputOf({ draftId: 'draft-b', revision: 2, messageKey: 'msg-3' }))
  assert.ok(otherDraft.ok && otherDraft.reused === false)
  if (!otherDraft.ok) return
  assert.notEqual(otherDraft.record.operationId, first.record.operationId)
  // 草稿 id 通过持久化校验并随行保存，跨重启读入后保留。
  const disk = persister.records.get(first.record.operationId)
  assert.equal(disk?.draftId, 'draft-a')
  assert.equal(operationRecordSchema.safeParse(disk).success, true)
  const reopened = new OperationStore({ persister, recordTtlMs: 3_600_000, maxRecordsPerSession: 8 })
  await reopened.load()
  assert.equal(reopened.of(first.record.operationId)?.draftId, 'draft-a')
  reopened.dispose()
  store.dispose()
})

test('已登记的原确认消息键不能给另一稿或另一版本再开意图；明确拒绝后新消息可重新确认', async () => {
  const store = new OperationStore({ recordTtlMs: 3_600_000, maxRecordsPerSession: 8 })
  const first = await store.begin(beginInputOf({ draftId: 'draft-a', revision: 2, messageKey: 'msg-1' }))
  assert.ok(first.ok)
  if (!first.ok) return
  await store.mutate(first.record.operationId, ['claimed'], current => ({ ...current, phase: 'accepted', taskId: 'task-1' }))
  // 同一代次的旧键不能给另一稿（同版）再开意图。
  const otherDraftOldKey = await store.begin(beginInputOf({ draftId: 'draft-b', revision: 2, messageKey: 'msg-1' }))
  assert.ok(!otherDraftOldKey.ok, '被消费的确认消息键不得为另一稿登记新意图')
  // 同一代次的旧键不能给另一版本（同稿）再开意图。
  const otherRevisionOldKey = await store.begin(beginInputOf({ draftId: 'draft-a', revision: 3, messageKey: 'msg-1' }))
  assert.ok(!otherRevisionOldKey.ok, '被消费的确认消息键不得为另一版本登记新意图')
  // 第二条意图明确拒绝后，其旧键不得重新登记（拒绝不得投影成受理复用），新消息可重新确认同一草稿。
  const refused = await store.begin(beginInputOf({ draftId: 'draft-b', revision: 2, messageKey: 'msg-2' }))
  assert.ok(refused.ok && refused.reused === false)
  if (!refused.ok) return
  await store.mutate(refused.record.operationId, ['claimed'], current => ({ ...current, phase: 'rejected', stopReason: 'user_refused' }))
  const refusedOldKey = await store.begin(beginInputOf({ draftId: 'draft-b', revision: 2, messageKey: 'msg-2' }))
  assert.ok(!refusedOldKey.ok, '明确拒绝后旧消息键不得重新登记')
  const newMessage = await store.begin(beginInputOf({ draftId: 'draft-b', revision: 2, messageKey: 'msg-3' }))
  assert.ok(newMessage.ok && newMessage.reused === false, '明确拒绝后新消息可重新确认')
  store.dispose()
})

test('相位只沿状态机前进；非法推进返回 phase_conflict 且不落盘', async () => {
  const persister = memoryPersister()
  const store = new OperationStore({ persister, recordTtlMs: 3_600_000, maxRecordsPerSession: 4 })
  const opened = await store.begin(beginInputOf())
  assert.ok(opened.ok)
  if (!opened.ok) return
  const id = opened.record.operationId
  // claimed → prepared 跳级非法。
  const skipped = await store.mutate(id, ['claimed'], current => ({ ...current, phase: 'prepared' }))
  assert.ok(!skipped.ok && skipped.reason === 'phase_conflict')
  const moved = await store.mutate(id, ['claimed'], current => ({ ...current, phase: 'uploading' }))
  assert.ok(moved.ok)
  // 已派发（dispatching）不得回到可首次提交。
  await store.mutate(id, ['uploading'], current => ({ ...current, phase: 'prepared' }))
  await store.mutate(id, ['prepared'], current => ({ ...current, phase: 'dispatching' }))
  const back = await store.mutate(id, ['dispatching'], current => ({ ...current, phase: 'claimed' }))
  assert.ok(!back.ok && back.reason === 'phase_conflict')
  store.dispose()
})

test('持久化失败返回 persist_failed 且账本不落内存；恢复后可重试', async () => {
  let failing = true
  const persister: OperationPersister = {
    loadAll: async () => [],
    put: async () => { if (failing) throw new Error('disk full') },
    remove: async () => undefined,
  }
  const store = new OperationStore({ persister, recordTtlMs: 3_600_000, maxRecordsPerSession: 4 })
  const opened = await store.begin(beginInputOf())
  assert.ok(!opened.ok && opened.reason === 'persist_failed')
  assert.equal(store.all().length, 0)
  failing = false
  const retried = await store.begin(beginInputOf())
  assert.ok(retried.ok && retried.reused === false)
  store.dispose()
})

test('容量满拒绝新写；终局清扫只回收过保留期的可清记录', async () => {
  let now = 1_000_000
  const store = new OperationStore({ recordTtlMs: 1_000, maxRecordsPerSession: 2, now: () => now })
  const first = await store.begin(beginInputOf({ revision: 1, messageKey: 'm1' }))
  const second = await store.begin(beginInputOf({ revision: 2, messageKey: 'm2' }))
  assert.ok(first.ok && second.ok)
  const third = await store.begin(beginInputOf({ revision: 3, messageKey: 'm3' }))
  assert.ok(!third.ok && third.reason === 'persist_failed')
  // 未决两条，推进到超过保留期后按保留语义分别处置。
  assert.ok(second.ok)
  await store.mutate(second.record.operationId, ['claimed'], current => ({ ...current, phase: 'rejected' }))
  now += 2_000
  const swept = await store.sweep()
  // 明确拒绝的终局记录清除；在途占用的记录归档（保留最小核对状态，不挤掉）。
  assert.equal(swept, 2)
  assert.equal(store.all().length, 1)
  assert.equal(first.ok && store.of(first.record.operationId)?.archivedAt, now)
  store.dispose()
})

test('未决记录到期归档：保留最小核对状态并去除重放材料', async () => {
  let now = 1_000_000
  const store = new OperationStore({ recordTtlMs: 1_000, maxRecordsPerSession: 8, now: () => now })
  const opened = await store.begin(beginInputOf())
  assert.ok(opened.ok)
  if (!opened.ok) return
  const id = opened.record.operationId
  for (const [expect, phase] of [['claimed', 'uploading'], ['uploading', 'prepared'], ['prepared', 'dispatching'], ['dispatching', 'uncertain']] as const) {
    const moved = await store.mutate(id, [expect], current => ({ ...current, phase }))
    assert.ok(moved.ok, `phase ${phase} failed`)
  }
  now += 2_000
  await store.sweep()
  const archived = store.of(id)
  // 记录保留用于人工核对与阻塞旧确认重入，但幂等键与冻结原文已去除。
  assert.ok(archived !== undefined)
  assert.equal(archived.idempotencyKey, '')
  assert.equal(archived.spec.prompt, '')
  assert.equal(archived.spec.orderedMedia.length, 0)
  assert.equal(archived.spec.versionId, 'car-ad')
  assert.equal(archived.archivedAt, now)
  assert.equal(archived.wait.status, 'paused')
  // 归档记录通过持久化 schema 校验，可跨重启加载。
  const parsed = operationRecordSchema.safeParse(archived)
  assert.equal(parsed.success, true)
  // 归档后同版确认返回原意图（阻塞重复提交），不能回到可首次提交。
  const again = await store.begin(beginInputOf({ messageKey: 'msg-9' }))
  assert.ok(again.ok && again.reused === true)
  assert.ok(again.ok && again.record.operationId === id)
  const replayBlocked = await store.beginReplay(id)
  assert.ok(!replayBlocked.ok)
  store.dispose()
})

test('受理未终态记录到期归档：保留任务 id、停止自动续查', async () => {
  let now = 1_000_000
  const store = new OperationStore({ recordTtlMs: 1_000, maxRecordsPerSession: 8, now: () => now })
  const opened = await store.begin(beginInputOf())
  assert.ok(opened.ok)
  if (!opened.ok) return
  const id = opened.record.operationId
  for (const [expect, phase] of [['claimed', 'uploading'], ['uploading', 'prepared'], ['prepared', 'dispatching'], ['dispatching', 'accepted']] as const) {
    const moved = await store.mutate(id, [expect], current => ({
      ...current,
      phase,
      ...(phase === 'accepted' ? { taskId: 'task-1' } : {}),
    }))
    assert.ok(moved.ok, `phase ${phase} failed`)
  }
  now += 2_000
  await store.sweep()
  const archived = store.of(id)
  assert.ok(archived !== undefined)
  assert.equal(archived.taskId, 'task-1')
  assert.equal(archived.idempotencyKey, '')
  assert.equal(archived.spec.prompt, '')
  assert.equal(archived.wait.status, 'paused')
  store.dispose()
})

test('等待状态的 nextDueAt 随记录持久化；归档后随续查一起去除', async () => {
  let now = 1_000_000
  const persister = memoryPersister()
  const store = new OperationStore({ recordTtlMs: 1_000, maxRecordsPerSession: 8, now: () => now, persister })
  const opened = await store.begin(beginInputOf())
  assert.ok(opened.ok)
  if (!opened.ok) return
  const id = opened.record.operationId
  for (const [expect, phase] of [['claimed', 'uploading'], ['uploading', 'prepared'], ['prepared', 'dispatching'], ['dispatching', 'accepted']] as const) {
    const moved = await store.mutate(id, [expect], current => ({
      ...current,
      phase,
      ...(phase === 'accepted' ? { taskId: 'task-1' } : {}),
    }))
    assert.ok(moved.ok, `phase ${phase} failed`)
  }
  await store.mutate(id, ['accepted'], current => ({
    ...current,
    wait: { ...current.wait, nextDueAt: now + 10_000 },
  }))
  // 到期时间进入介质，重启后轮询按剩余时间恢复。
  assert.equal(persister.records.get(id)?.wait.nextDueAt, now + 10_000)
  assert.equal(operationRecordSchema.safeParse(persister.records.get(id)).success, true)
  now += 2_000
  await store.sweep()
  // 归档停止自动续查：到期时间与等待状态一并去除。
  assert.equal(store.of(id)?.wait.nextDueAt, undefined)
  store.dispose()
})

test('冻结轮询预算随记录持久化，重启读入后原样保留', async () => {
  const persister = memoryPersister()
  const store = new OperationStore({ recordTtlMs: 3_600_000, maxRecordsPerSession: 8, persister })
  const opened = await store.begin(beginInputOf())
  assert.ok(opened.ok)
  if (!opened.ok) return
  const id = opened.record.operationId
  for (const [expect, phase] of [['claimed', 'uploading'], ['uploading', 'prepared'], ['prepared', 'dispatching'], ['dispatching', 'accepted']] as const) {
    const moved = await store.mutate(id, [expect], current => ({
      ...current,
      phase,
      ...(phase === 'accepted' ? { taskId: 'task-1' } : {}),
    }))
    assert.ok(moved.ok, `phase ${phase} failed`)
  }
  const frozen: PollBudget = { pollIntervalSeconds: 2, maxPolls: 2, continuationIntervalSeconds: 5, continuationMaxPolls: 1 }
  const settled = await store.mutate(id, ['accepted'], current => ({
    ...current,
    wait: { ...current.wait, pollBudget: frozen },
  }))
  assert.ok(settled.ok, 'freezing the poll budget failed')
  // 冻结值进入介质并通过持久化校验。
  assert.deepEqual(persister.records.get(id)?.wait.pollBudget, frozen)
  assert.equal(operationRecordSchema.safeParse(persister.records.get(id)).success, true)
  const reopened = new OperationStore({ recordTtlMs: 3_600_000, maxRecordsPerSession: 8, persister })
  await reopened.load()
  assert.deepEqual(reopened.of(id)?.wait.pollBudget, frozen)
  store.dispose()
  reopened.dispose()
})

test('无冻结预算的旧记录照常加载；冻结预算异常的行被隔离不进账本', async () => {
  const valid = await (async () => {
    const store = new OperationStore({ recordTtlMs: 3_600_000, maxRecordsPerSession: 8 })
    const opened = await store.begin(beginInputOf())
    assert.ok(opened.ok)
    if (!opened.ok) throw new Error('unreachable')
    await store.dispose()
    return opened.record
  })()
  const legacy = { ...structuredClone(valid), operationId: 'legacy' }
  assert.equal(legacy.wait.pollBudget, undefined)
  const budgetRowOf = (operationId: string, budget: PollBudget): unknown => ({
    ...structuredClone(valid),
    operationId,
    wait: { ...structuredClone(valid).wait, pollBudget: budget },
  })
  const records = new Map<string, unknown>([
    // 旧记录没有冻结证据：照常加载，轮询按运行中配置执行，不损坏行。
    ['legacy', legacy],
    // 零值不是正整数；续段间隔短于首段；两段合计超出轮询总预算。
    ['zero-budget', budgetRowOf('zero-budget', { pollIntervalSeconds: 0, maxPolls: 2, continuationIntervalSeconds: 5, continuationMaxPolls: 1 })],
    ['crossed-budget', budgetRowOf('crossed-budget', { pollIntervalSeconds: 5, maxPolls: 2, continuationIntervalSeconds: 2, continuationMaxPolls: 1 })],
    ['oversized-budget', budgetRowOf('oversized-budget', { pollIntervalSeconds: 2, maxPolls: 9999, continuationIntervalSeconds: 5, continuationMaxPolls: 9999 })],
  ])
  const persister: OperationPersister = {
    loadAll: async () => [...records.values()] as OperationRecord[],
    put: async record => { records.set(record.operationId, structuredClone(record)) },
    remove: async operationId => { records.delete(operationId) },
  }
  const store = new OperationStore({ persister, recordTtlMs: 3_600_000, maxRecordsPerSession: 8 })
  const summary = await store.load()
  assert.equal(summary.loaded, 1)
  assert.equal(summary.isolated, 3)
  assert.equal(store.of('legacy')?.wait.pollBudget, undefined)
  assert.ok(store.of('legacy') !== undefined)
  assert.equal(store.of('zero-budget'), undefined)
  assert.equal(store.of('crossed-budget'), undefined)
  assert.equal(store.of('oversized-budget'), undefined)
  store.dispose()
})

test('冻结预算的间隔与配置同口径：超过定时器可表达延迟的行被隔离', async () => {
  const valid = await (async () => {
    const store = new OperationStore({ recordTtlMs: 3_600_000, maxRecordsPerSession: 8 })
    const opened = await store.begin(beginInputOf())
    assert.ok(opened.ok)
    if (!opened.ok) throw new Error('unreachable')
    await store.dispose()
    return opened.record
  })()
  const budgetRowOf = (operationId: string, budget: PollBudget): unknown => ({
    ...structuredClone(valid),
    operationId,
    wait: { ...structuredClone(valid).wait, pollBudget: budget },
  })
  const records = new Map<string, unknown>([
    // 2147483 秒换算后仍在定时器可表达延迟内：与配置校验同一口径，照常加载。
    ['boundary-budget', budgetRowOf('boundary-budget', { pollIntervalSeconds: 2_147_483, maxPolls: 2, continuationIntervalSeconds: 2_147_483, continuationMaxPolls: 1 })],
    // 任一段间隔换算后超过定时器可表达延迟：恢复时会把超长延迟交给计时器，
    // 与配置校验同一口径按坏行隔离，不以放宽的预算排程。
    ['overdue-first', budgetRowOf('overdue-first', { pollIntervalSeconds: 2_147_484, maxPolls: 2, continuationIntervalSeconds: 30, continuationMaxPolls: 1 })],
    ['overdue-slow', budgetRowOf('overdue-slow', { pollIntervalSeconds: 10, maxPolls: 2, continuationIntervalSeconds: 2_147_484, continuationMaxPolls: 1 })],
  ])
  const persister: OperationPersister = {
    loadAll: async () => [...records.values()] as OperationRecord[],
    put: async record => { records.set(record.operationId, structuredClone(record)) },
    remove: async operationId => { records.delete(operationId) },
  }
  const store = new OperationStore({ persister, recordTtlMs: 3_600_000, maxRecordsPerSession: 8 })
  const summary = await store.load()
  assert.equal(summary.loaded, 1)
  assert.equal(summary.isolated, 2)
  assert.deepEqual(store.of('boundary-budget')?.wait.pollBudget, { pollIntervalSeconds: 2_147_483, maxPolls: 2, continuationIntervalSeconds: 2_147_483, continuationMaxPolls: 1 })
  assert.equal(store.of('overdue-first'), undefined)
  assert.equal(store.of('overdue-slow'), undefined)
  store.dispose()
})

test('重放窗口截止即归档不确定记录：键与载荷清除、补交停止，保留期内不再重复处置', async () => {
  let now = 1_000_000
  const store = new OperationStore({ recordTtlMs: 10_000, maxRecordsPerSession: 8, now: () => now })
  const first = await store.begin(beginInputOf())
  assert.ok(first.ok)
  if (!first.ok) return
  const id = first.record.operationId
  await store.mutate(id, ['claimed'], current => ({ ...current, phase: 'uploading' }))
  await store.mutate(id, ['uploading'], current => ({ ...current, phase: 'prepared' }))
  await store.mutate(id, ['prepared'], current => ({
    ...current,
    phase: 'dispatching',
    replay: { request: { channel: 'ark', model: 'm', content: [{ type: 'text', text: 'P' }], duration: 15, resolution: '720p', ratio: '9:16', generate_audio: true, watermark: false }, until: now + 1_000 },
  }))
  await store.mutate(id, ['dispatching'], current => ({ ...current, phase: 'uncertain' }))
  // 重放窗口到期：无受理 ID 的不确定记录补交资格终止，就此归档——键、载荷与
  // 摘要清除，记录保留阻塞旧确认重入。
  now += 2_000
  const swept = await store.sweep()
  assert.equal(swept, 1)
  const archived = store.of(id)
  assert.ok(archived !== undefined && archived.replay === undefined)
  assert.equal(archived.idempotencyKey, '')
  assert.equal(archived.archivedAt, now)
  // 记录仍在保留期内但已归档：再次清扫不重复处置。
  now += 1_000
  assert.equal(await store.sweep(), 0)
  assert.equal(store.of(id)?.archivedAt, now - 1_000)
  store.dispose()
})

test('原键原参补交只经 beginReplay 授权：非 uncertain 或缺载荷被拒绝', async () => {
  const store = new OperationStore({ recordTtlMs: 3_600_000, maxRecordsPerSession: 8 })
  const opened = await store.begin(beginInputOf())
  assert.ok(opened.ok)
  if (!opened.ok) return
  const id = opened.record.operationId
  // claimed 不能直接补交。
  const claimedReplay = await store.beginReplay(id)
  assert.ok(!claimedReplay.ok && claimedReplay.reason === 'phase_conflict')
  const replayRequest = { channel: 'ark', model: 'm', content: [{ type: 'text', text: 'P' }], duration: 15, resolution: '720p', ratio: '9:16', generate_audio: true, watermark: false } as const
  await store.mutate(id, ['claimed'], current => ({ ...current, phase: 'uploading' }))
  await store.mutate(id, ['uploading'], current => ({ ...current, phase: 'prepared' }))
  await store.mutate(id, ['prepared'], current => ({
    ...current,
    phase: 'dispatching',
    replay: { request: replayRequest, until: 9_999_999_999_999 },
  }))
  await store.mutate(id, ['dispatching'], current => ({ ...current, phase: 'uncertain' }))
  const resumed = await store.beginReplay(id)
  assert.ok(resumed.ok && resumed.record.phase === 'dispatching')
  // 幂等键与原载荷保持不变。
  assert.ok(resumed.ok && resumed.record.idempotencyKey === opened.record.idempotencyKey)
  store.dispose()
})

test('卸载排空挂起写入；已释放账本拒绝新写', async () => {
  const gate = Promise.withResolvers<void>()
  const records = new Map<string, OperationRecord>()
  const persister: OperationPersister = {
    loadAll: async () => [...records.values()],
    put: async record => {
      await gate.promise
      records.set(record.operationId, structuredClone(record))
    },
    remove: async id => { records.delete(id) },
  }
  const store = new OperationStore({ persister, recordTtlMs: 3_600_000, maxRecordsPerSession: 8 })
  const pending = store.begin(beginInputOf())
  const settle = (): Promise<void> => new Promise(resolve => setImmediate(resolve))
  // 让写入任务进入挂起的 put。
  await settle()
  let disposed = false
  const stopping = store.dispose().then(() => { disposed = true })
  await settle()
  // 挂起写入未收场前卸载不提前结束。
  assert.equal(disposed, false)
  gate.resolve()
  await Promise.all([pending, stopping])
  assert.equal(records.size, 1)
  assert.equal(store.all().length, 0)
  const after = await store.begin(beginInputOf())
  assert.ok(!after.ok && after.reason === 'persist_failed')
})

test('读入逐行校验：损坏行隔离不进账本，其余行照常加载', async () => {
  const valid = await (async () => {
    const store = new OperationStore({ recordTtlMs: 3_600_000, maxRecordsPerSession: 8 })
    const opened = await store.begin(beginInputOf())
    assert.ok(opened.ok)
    if (!opened.ok) throw new Error('unreachable')
    await store.dispose()
    return opened.record
  })()
  const records = new Map<string, unknown>([
    [valid.operationId, structuredClone(valid)],
    ['corrupt', { ...structuredClone(valid), operationId: 'corrupt', phase: 'accepted', taskId: undefined }],
    ['unknown-version', { ...structuredClone(valid), operationId: 'unknown-version', schemaVersion: 99 }],
  ])
  const persister: OperationPersister = {
    loadAll: async () => [...records.values()] as OperationRecord[],
    put: async record => { records.set(record.operationId, structuredClone(record)) },
    remove: async id => { records.delete(id) },
  }
  const store = new OperationStore({ persister, recordTtlMs: 3_600_000, maxRecordsPerSession: 8 })
  const summary = await store.load()
  assert.equal(summary.loaded, 1)
  assert.equal(summary.isolated, 2)
  assert.equal(store.all().length, 1)
  assert.equal(store.of('corrupt'), undefined)
  store.dispose()
})

test('派生键稳定：摘要与发送 id 不含明文用户信息', () => {
  const spec = specOf()
  assert.equal(requestDigestOf(spec), requestDigestOf(structuredClone(spec)))
  assert.notEqual(requestDigestOf(spec), requestDigestOf({ ...spec, prompt: 'OTHER' }))
  assert.equal(sendOperationIdOf('op-1', 'summary_body', 1), sendOperationIdOf('op-1', 'summary_body', 1))
  assert.notEqual(sendOperationIdOf('op-1', 'summary_body', 1), sendOperationIdOf('op-1', 'summary_confirm', 1))
  assert.notEqual(sendOperationIdOf('op-1', 'summary_body', 1), sendOperationIdOf('op-2', 'summary_body', 1))
  assert.equal(payloadDigestOf('a'), payloadDigestOf('a'))
  assert.notEqual(payloadDigestOf('a'), payloadDigestOf('b'))
})

test('启动期间的重复读入共享同一次介质扫描；读入失败同样只发生一次', async () => {
  let reads = 0
  const records = new Map<string, OperationRecord>()
  const persister: OperationPersister = {
    loadAll: async () => {
      reads += 1
      await new Promise(resolve => setImmediate(resolve))
      return [...records.values()]
    },
    put: async record => { records.set(record.operationId, structuredClone(record)) },
    remove: async id => { records.delete(id) },
  }
  const store = new OperationStore({ persister, recordTtlMs: 3_600_000, maxRecordsPerSession: 8 })
  const first = await store.begin(beginInputOf())
  assert.ok(first.ok)
  const [left, right] = await Promise.all([store.load(), store.load()])
  assert.equal(reads, 1)
  assert.equal(left.loaded, 1)
  assert.equal(right.loaded, 1)
  store.dispose()
})

test('并发卸载共享同一次排空：挂起写入完成后才全部返回', async () => {
  const gate = Promise.withResolvers<void>()
  const records = new Map<string, OperationRecord>()
  const persister: OperationPersister = {
    loadAll: async () => [...records.values()],
    put: async record => {
      await gate.promise
      records.set(record.operationId, structuredClone(record))
    },
    remove: async id => { records.delete(id) },
  }
  const store = new OperationStore({ persister, recordTtlMs: 3_600_000, maxRecordsPerSession: 8 })
  const pending = store.begin(beginInputOf())
  const settle = (): Promise<void> => new Promise(resolve => setImmediate(resolve))
  await settle()
  let settled = 0
  const first = store.dispose().then(() => { settled += 1 })
  const second = store.dispose().then(() => { settled += 1 })
  await settle()
  // 挂起写入未收场前，两次卸载都不提前结束。
  assert.equal(settled, 0)
  gate.resolve()
  await Promise.all([pending, first, second])
  assert.equal(settled, 2)
  assert.equal(records.size, 1)
})

/** 构造官方存储契约的域级未知状态错误：类名与稳定码共同判别，不携带原文之外的内容。 */
function unknownStateErrorOf(): Error {
  const error: Error & { code?: string } = new Error('synthetic storage unit entered an unknown state')
  error.name = 'StorageError'
  error.code = 'unknown-state'
  return error
}

/** 构造与 beginInputOf 同版的最小补交请求。 */
function replayRequestOf() {
  return { channel: 'ark', model: 'm', content: [{ type: 'text', text: 'P' }], duration: 15, resolution: '720p', ratio: '9:16', generate_audio: true, watermark: false } as const
}

/** 把一笔记录沿状态机推进到目标相位；进入 dispatching 时写入补交载荷，受理时写入任务 ID。 */
async function advanceTo(store: OperationStore, operationId: string, phase: 'uploading' | 'prepared' | 'dispatching' | 'uncertain' | 'rejected' | 'accepted'): Promise<void> {
  const targets = phase === 'uploading'
    ? ['uploading'] as const
    : phase === 'prepared'
      ? ['uploading', 'prepared'] as const
      : phase === 'dispatching'
        ? ['uploading', 'prepared', 'dispatching'] as const
        : ['uploading', 'prepared', 'dispatching', phase] as const
  let current: OperationPhase = 'claimed'
  for (const target of targets) {
    const moved = await store.mutate(operationId, [current], item => ({
      ...item,
      phase: target,
      ...(target === 'dispatching' && current === 'prepared' ? { replay: { request: replayRequestOf(), until: 2_000_000 } } : {}),
      ...(target === 'accepted' ? { taskId: 'task-1' } : {}),
    }))
    assert.ok(moved.ok, `advance to ${target} failed`)
    current = target
  }
}

test('冷启动恢复把派发前记录作废为 rejected：原因可识别、授权去除、素材保留、重新确认建新意图', async () => {
  for (const phase of ['claimed', 'uploading', 'prepared'] as const) {
    const persister = memoryPersister()
    const first = new OperationStore({ persister, recordTtlMs: 3_600_000, maxRecordsPerSession: 8 })
    const opened = await first.begin(beginInputOf())
    assert.ok(opened.ok)
    if (!opened.ok) return
    const id = opened.record.operationId
    if (phase !== 'claimed') await advanceTo(first, id, phase)
    // 运行中的在途相位保持原样；作废只发生在冷启动读入。
    assert.equal(first.of(id)?.phase, phase)
    await first.dispose()
    const second = new OperationStore({ persister, recordTtlMs: 3_600_000, maxRecordsPerSession: 8 })
    await second.load()
    const record = second.of(id)
    // 旧尝试停止并明确未发：作废为 rejected、原因可识别、旧授权去除。
    assert.equal(record?.phase, 'rejected')
    assert.equal(record?.stopReason, 'restart_before_dispatch')
    assert.equal(record?.replay, undefined)
    assert.equal(record?.idempotencyKey, '')
    // 冻结素材保留供重新核对。
    assert.equal(record?.spec.prompt, 'PROMPT')
    assert.equal(record?.spec.orderedMedia.length, 1)
    // rejected 不阻塞重新确认：新消息建立新意图与新幂等键。
    const again = await second.begin(beginInputOf({ messageKey: 'msg-restart' }))
    assert.ok(again.ok)
    if (!again.ok) return
    assert.equal(again.reused, false)
    assert.notEqual(again.record.operationId, id)
    assert.notEqual(again.record.idempotencyKey, '')
    second.dispose()
  }
})

test('重启归一为拒绝的行的确认键不能给另一稿或另一版本再开意图，新消息可重新确认', async () => {
  let now = 1_000_000
  const persister = memoryPersister()
  const first = new OperationStore({ persister, recordTtlMs: 3_600_000, maxRecordsPerSession: 8, now: () => now })
  const opened = await first.begin(beginInputOf({ draftId: 'draft-a', revision: 2, messageKey: 'msg-1' }))
  assert.ok(opened.ok)
  if (!opened.ok) return
  now += 34
  await advanceTo(first, opened.record.operationId, 'prepared')
  await first.dispose()
  const second = new OperationStore({ persister, recordTtlMs: 3_600_000, maxRecordsPerSession: 8, now: () => now })
  await second.load()
  assert.equal(second.of(opened.record.operationId)?.phase, 'rejected')
  // 重启归一行的键已被消费：不能给另一稿（同版）或另一版本（同稿）再开意图。
  const otherDraft = await second.begin(beginInputOf({ draftId: 'draft-b', revision: 2, messageKey: 'msg-1' }))
  assert.ok(!otherDraft.ok, '重启归一行的确认键不得为另一稿登记新意图')
  const otherRevision = await second.begin(beginInputOf({ draftId: 'draft-a', revision: 3, messageKey: 'msg-1' }))
  assert.ok(!otherRevision.ok, '重启归一行的确认键不得为另一版本登记新意图')
  // 新消息可重新确认。
  const newMessage = await second.begin(beginInputOf({ draftId: 'draft-a', revision: 2, messageKey: 'msg-2' }))
  assert.ok(newMessage.ok && newMessage.reused === false, '重启归一后新消息可重新确认')
  second.dispose()
})

test('冷启动恢复把无 ID 的 dispatching 保留为 uncertain，凭完整材料放行受控补交', async () => {
  let now = 1_000_000
  const persister = memoryPersister()
  const first = new OperationStore({ persister, recordTtlMs: 3_600_000, maxRecordsPerSession: 8, now: () => now })
  const opened = await first.begin(beginInputOf())
  assert.ok(opened.ok)
  if (!opened.ok) return
  const id = opened.record.operationId
  // 介质停在 dispatching：包已就绪但进程在受控调用前后中断，无受理 ID。
  await advanceTo(first, id, 'dispatching')
  await first.dispose()
  const second = new OperationStore({ persister, recordTtlMs: 3_600_000, maxRecordsPerSession: 8, now: () => now })
  await second.load()
  // 无受理 ID 时不能证明是否受理：保留核对状态，不自动重试。
  assert.equal(second.of(id)?.phase, 'uncertain')
  // 载荷、键与摘要完整且未过期时，受控补交授权可用；键保持原样。
  const resumed = await second.beginReplay(id)
  assert.ok(resumed.ok)
  if (!resumed.ok) return
  assert.equal(resumed.record.idempotencyKey, opened.record.idempotencyKey)
  second.dispose()
})

test('冷启动恢复不回退已有 ID 的记录：dispatching 带 ID 保持原相并禁止重放，已受理记录原样保留', async () => {
  const persister = memoryPersister()
  const first = new OperationStore({ persister, recordTtlMs: 3_600_000, maxRecordsPerSession: 8 })
  const opened = await first.begin(beginInputOf())
  assert.ok(opened.ok)
  if (!opened.ok) return
  const id = opened.record.operationId
  // 绕过账本直接在介质模拟：受理 ID 已写回但相位仍停在 dispatching。
  persister.records.set(id, { ...structuredClone(opened.record), phase: 'dispatching', taskId: 'task-restored' })
  await first.dispose()
  const second = new OperationStore({ persister, recordTtlMs: 3_600_000, maxRecordsPerSession: 8 })
  await second.load()
  const record = second.of(id)
  assert.equal(record?.phase, 'dispatching')
  assert.equal(record?.taskId, 'task-restored')
  // 已有可信 ID 永不重放创建：补交授权阻断，只能按 ID 核对。
  const blocked = await second.beginReplay(id)
  assert.ok(!blocked.ok && blocked.reason === 'phase_conflict')
  second.dispose()

  // 已受理记录跨重启原样保留，不受恢复归一化影响。
  const acceptedPersister = memoryPersister()
  const third = new OperationStore({ persister: acceptedPersister, recordTtlMs: 3_600_000, maxRecordsPerSession: 8 })
  const thirdOpened = await third.begin(beginInputOf({ revision: 2, messageKey: 'msg-2' }))
  assert.ok(thirdOpened.ok)
  if (!thirdOpened.ok) return
  const acceptedId = thirdOpened.record.operationId
  await advanceTo(third, acceptedId, 'accepted')
  await third.dispose()
  const fourth = new OperationStore({ persister: acceptedPersister, recordTtlMs: 3_600_000, maxRecordsPerSession: 8 })
  await fourth.load()
  const accepted = fourth.of(acceptedId)
  assert.equal(accepted?.phase, 'accepted')
  assert.equal(accepted?.taskId, 'task-1')
  const replayBlocked = await fourth.beginReplay(acceptedId)
  assert.ok(!replayBlocked.ok)
  fourth.dispose()
})

test('beginReplay 以最新读数复核截止与摘要：过期、载荷改动、键或身份改动、旧格式无依据一律阻断', async () => {
  /** 推进一笔记录到 uncertain 并固化补交摘要，返回介质与意图事实。 */
  async function stagedOf(now: () => number = () => 1_000_000) {
    const persister = memoryPersister()
    const first = new OperationStore({ persister, recordTtlMs: 3_600_000, maxRecordsPerSession: 8, now })
    const opened = await first.begin(beginInputOf())
    assert.ok(opened.ok)
    if (!opened.ok) throw new Error('unreachable')
    await advanceTo(first, opened.record.operationId, 'uncertain')
    await first.dispose()
    return { persister, id: opened.record.operationId }
  }
  /** 用注入时钟重新读入介质。 */
  async function reopen(persister: ReturnType<typeof memoryPersister>, now: () => number = () => 1_000_000) {
    const second = new OperationStore({ persister, recordTtlMs: 3_600_000, maxRecordsPerSession: 8, now })
    await second.load()
    return second
  }
  // 截止边界：until 与当前时刻相等即视为过期，补交资格停止。
  {
    let now = 1_000_000
    const staged = await stagedOf(() => now)
    const second = await reopen(staged.persister, () => now)
    now = 2_000_000
    const blocked = await second.beginReplay(staged.id)
    assert.ok(!blocked.ok && blocked.reason === 'phase_conflict')
    second.dispose()
  }
  // 介质上的原请求载荷被改动：摘要复核失败，保留人工核对。
  {
    const staged = await stagedOf()
    const row = staged.persister.records.get(staged.id)
    assert.ok(row?.replay !== undefined)
    staged.persister.records.set(staged.id, {
      ...row,
      replay: { ...row.replay, request: { ...row.replay.request, content: [{ type: 'text', text: 'modified' }] } },
    })
    const second = await reopen(staged.persister)
    const blocked = await second.beginReplay(staged.id)
    assert.ok(!blocked.ok && blocked.reason === 'phase_conflict')
    second.dispose()
  }
  // 幂等键或绑定身份被改动：摘要复核失败。
  for (const [label, patch] of [
    ['idempotencyKey', { idempotencyKey: 'swapped-key' }],
    ['homeChat', { homeChat: 'weixin:bot-9|chat-9' }],
  ] as const) {
    const staged = await stagedOf()
    const row = staged.persister.records.get(staged.id)
    assert.ok(row !== undefined, 'fixture record missing')
    staged.persister.records.set(staged.id, { ...row, ...patch })
    const second = await reopen(staged.persister)
    const blocked = await second.beginReplay(staged.id)
    assert.ok(!blocked.ok && blocked.reason === 'phase_conflict', label)
    second.dispose()
  }
  // 旧格式无摘要依据：记录仍可加载展示，但补交资格无依据。
  {
    const staged = await stagedOf()
    const row = staged.persister.records.get(staged.id)
    assert.ok(row !== undefined, 'fixture record missing')
    staged.persister.records.set(staged.id, { ...row, replayDigest: undefined })
    const second = await reopen(staged.persister)
    assert.equal(second.of(staged.id)?.phase, 'uncertain')
    const blocked = await second.beginReplay(staged.id)
    assert.ok(!blocked.ok && blocked.reason === 'phase_conflict')
    second.dispose()
  }
})

test('beginReplay 持久化失败不放行：内存保持 uncertain，恢复后可重新申请', async () => {
  const records = new Map<string, OperationRecord>()
  let failing = false
  const persister: OperationPersister = {
    loadAll: async () => [...records.values()],
    put: async record => {
      if (failing) throw new Error('disk full')
      records.set(record.operationId, structuredClone(record))
    },
    remove: async id => { records.delete(id) },
  }
  let now = 1_000_000
  const store = new OperationStore({ persister, recordTtlMs: 3_600_000, maxRecordsPerSession: 8, now: () => now })
  const opened = await store.begin(beginInputOf())
  assert.ok(opened.ok)
  if (!opened.ok) return
  await advanceTo(store, opened.record.operationId, 'uncertain')
  failing = true
  const blocked = await store.beginReplay(opened.record.operationId)
  assert.ok(!blocked.ok && blocked.reason === 'persist_failed')
  assert.equal(store.of(opened.record.operationId)?.phase, 'uncertain')
  failing = false
  const resumed = await store.beginReplay(opened.record.operationId)
  assert.ok(resumed.ok && resumed.record.phase === 'dispatching')
  store.dispose()
})

test('受理与明确拒绝后归一化删除原请求载荷与幂等键，账本与介质一致', async () => {
  for (const terminal of ['rejected', 'accepted'] as const) {
    const persister = memoryPersister()
    const store = new OperationStore({ persister, recordTtlMs: 3_600_000, maxRecordsPerSession: 8 })
    const opened = await store.begin(beginInputOf())
    assert.ok(opened.ok)
    if (!opened.ok) return
    await advanceTo(store, opened.record.operationId, terminal)
    const record = store.of(opened.record.operationId)
    // 原请求载荷在受理或明确拒绝后立即删除；幂等键一并作废——受理后键的使命
    // 已完成，明确拒绝的授权已撤销。
    assert.equal(record?.replay, undefined)
    assert.equal(record?.replayDigest, undefined)
    assert.equal(record?.idempotencyKey, '')
    if (terminal === 'accepted') assert.equal(record?.taskId, 'task-1')
    // 内存与介质一致：归一化后的终局行通过持久化 schema，可跨重启加载。
    const parsed = operationRecordSchema.safeParse(persister.records.get(opened.record.operationId))
    assert.equal(parsed.success, true)
    store.dispose()
  }
})

test('受理后立即删除幂等键与原请求载荷及摘要：介质行同步收场', async () => {
  let now = 1_000_000
  const persister = memoryPersister()
  const store = new OperationStore({ persister, recordTtlMs: 3_600_000, maxRecordsPerSession: 8, now: () => now })
  const opened = await store.begin(beginInputOf())
  assert.ok(opened.ok)
  if (!opened.ok) return
  const id = opened.record.operationId
  await store.mutate(id, ['claimed'], current => ({ ...current, phase: 'uploading' }))
  await store.mutate(id, ['uploading'], current => ({ ...current, phase: 'prepared' }))
  await store.mutate(id, ['prepared'], current => ({
    ...current,
    phase: 'dispatching',
    replay: { request: replayRequestOf(), until: now + 100 },
  }))
  // 可信 ID 落盘的同一拍：载荷、摘要与幂等键全部清除。
  now += 1
  const accepted = await store.mutate(id, ['dispatching'], current => ({ ...current, phase: 'accepted', taskId: 'task-live' }))
  assert.ok(accepted.ok)
  if (!accepted.ok) return
  assert.equal(accepted.record.idempotencyKey, '')
  assert.equal(accepted.record.replay, undefined)
  assert.equal(accepted.record.replayDigest, undefined)
  const row = persister.records.get(id)
  assert.equal(row?.taskId, 'task-live')
  assert.equal(row?.idempotencyKey, '')
  assert.equal(row?.replay, undefined)
  assert.equal(row?.replayDigest, undefined)
  assert.equal(operationRecordSchema.safeParse(row).success, true)
  store.dispose()
})

test('原请求重放窗口截止（含相等）清除幂等键与载荷并停止补交，归档保留核对状态', async () => {
  let now = 1_000_000
  const persister = memoryPersister()
  const store = new OperationStore({ persister, recordTtlMs: 10_000, maxRecordsPerSession: 8, now: () => now })
  const opened = await store.begin(beginInputOf())
  assert.ok(opened.ok)
  if (!opened.ok) return
  const id = opened.record.operationId
  await store.mutate(id, ['claimed'], current => ({ ...current, phase: 'uploading' }))
  await store.mutate(id, ['uploading'], current => ({ ...current, phase: 'prepared' }))
  await store.mutate(id, ['prepared'], current => ({
    ...current,
    phase: 'dispatching',
    replay: { request: replayRequestOf(), until: now + 100 },
  }))
  await store.mutate(id, ['dispatching'], current => ({ ...current, phase: 'uncertain' }))
  // 窗口截止时刻与当前时刻相等即资格终止；此时仍在记录保留期内。
  now += 100
  const swept = await store.sweep()
  assert.equal(swept, 1)
  const archived = store.of(id)
  // 幂等键、原请求载荷与授权摘要清干净，补交资格停止。
  assert.equal(archived?.idempotencyKey, '')
  assert.equal(archived?.replay, undefined)
  assert.equal(archived?.replayDigest, undefined)
  assert.ok(archived?.archivedAt !== undefined)
  assert.equal(persister.records.get(id)?.idempotencyKey, '')
  const replay = await store.beginReplay(id)
  assert.ok(!replay.ok)
  // 归档保留阻塞旧确认重入：同版确认不得重新登记付费意图。
  const again = await store.begin(beginInputOf({ messageKey: 'msg-again' }))
  assert.ok(again.ok && again.reused === true)
  assert.ok(again.ok && again.record.operationId === id)
  // 归档行通过持久化 schema，可跨重启加载且不再要求幂等键。
  assert.equal(operationRecordSchema.safeParse(persister.records.get(id)).success, true)
  store.dispose()
})

test('终局记录介质删除失败时内存与介质都保留并抛出；恢复后重试完成清扫', async () => {
  let now = 1_000_000
  let stuckId: string | undefined
  const records = new Map<string, OperationRecord>()
  const persister: OperationPersister = {
    loadAll: async () => [...records.values()],
    put: async record => { records.set(record.operationId, structuredClone(record)) },
    remove: async operationId => {
      if (operationId === stuckId) throw new Error('offline')
      records.delete(operationId)
    },
  }
  const store = new OperationStore({ persister, recordTtlMs: 1_000, maxRecordsPerSession: 8, now: () => now })
  const opened = await store.begin(beginInputOf())
  assert.ok(opened.ok)
  if (!opened.ok) return
  const id = opened.record.operationId
  await store.mutate(id, ['claimed'], current => ({ ...current, phase: 'rejected' }))
  stuckId = id
  now += 2_000
  await assert.rejects(() => store.sweep(), /offline/, '删除失败必须原样暴露，不得静默')
  // 删除失败不得先从内存移除：内存与介质都保留，可重试。
  assert.ok(store.of(id) !== undefined)
  assert.ok(records.has(id))
  stuckId = undefined
  assert.equal(await store.sweep(), 1)
  assert.equal(store.of(id), undefined)
  assert.equal(records.has(id), false)
  store.dispose()
})

test('一个会话的终局删除失败不阻断其他会话清扫', async () => {
  let now = 1_000_000
  let stuckId: string | undefined
  const records = new Map<string, OperationRecord>()
  const persister: OperationPersister = {
    loadAll: async () => [...records.values()],
    put: async record => { records.set(record.operationId, structuredClone(record)) },
    remove: async operationId => {
      if (operationId === stuckId) throw new Error('offline')
      records.delete(operationId)
    },
  }
  const store = new OperationStore({ persister, recordTtlMs: 1_000, maxRecordsPerSession: 8, now: () => now })
  const first = await store.begin(beginInputOf({ sessionId: 'session-a', revision: 1, messageKey: 'a1' }))
  const second = await store.begin(beginInputOf({ sessionId: 'session-b', revision: 1, messageKey: 'b1' }))
  assert.ok(first.ok && second.ok)
  if (!first.ok || !second.ok) return
  await store.mutate(first.record.operationId, ['claimed'], current => ({ ...current, phase: 'rejected' }))
  await store.mutate(second.record.operationId, ['claimed'], current => ({ ...current, phase: 'rejected' }))
  stuckId = first.record.operationId
  now += 2_000
  await assert.rejects(() => store.sweep(), /offline/)
  // 失败会话的记录保留；另一会话照常完成清扫，不被同一失败阻断。
  assert.ok(store.of(first.record.operationId) !== undefined)
  assert.ok(records.has(first.record.operationId))
  assert.equal(store.of(second.record.operationId), undefined)
  assert.equal(records.has(second.record.operationId), false)
  stuckId = undefined
  assert.equal(await store.sweep(), 1)
  assert.equal(store.of(first.record.operationId), undefined)
  store.dispose()
})

test('坏行隔离建立草稿墓碑：同草稿确认被拒绝，其他会话与其他版本不受影响', async () => {
  const valid = await (async () => {
    const store = new OperationStore({ recordTtlMs: 3_600_000, maxRecordsPerSession: 8 })
    const opened = await store.begin(beginInputOf({ sessionId: 'session-seed', revision: 1, messageKey: 'msg-seed' }))
    assert.ok(opened.ok)
    if (!opened.ok) throw new Error('unreachable')
    await store.dispose()
    return opened.record
  })()
  const rows = new Map<string, unknown>([
    [valid.operationId, structuredClone(valid)],
    // 已受理却缺服务端 ID 的行：载荷可解析但校验失败。
    ['missing-id', { ...structuredClone(valid), operationId: 'missing-id', sessionId: 'session-missing', phase: 'accepted' }],
    // 未知业务版本的行。
    ['future', { ...structuredClone(valid), operationId: 'future', sessionId: 'session-future', generation: 2, revision: 3, schemaVersion: 99 }],
  ])
  const persister: OperationPersister = {
    loadAll: async () => [...rows.values()] as OperationRecord[],
    put: async record => { rows.set(record.operationId, structuredClone(record)) },
    remove: async id => { rows.delete(id) },
  }
  const store = new OperationStore({ persister, recordTtlMs: 3_600_000, maxRecordsPerSession: 8 })
  const summary = await store.load()
  assert.equal(summary.loaded, 1)
  assert.equal(summary.isolated, 2)
  assert.equal(store.of('missing-id'), undefined)
  assert.equal(store.of('future'), undefined)
  // 同草稿（同会话、同代次、同版本）确认被拒绝：坏行隔离后不得重新登记付费意图。
  const sameDraft = await store.begin(beginInputOf({ sessionId: 'session-missing', revision: 1, messageKey: 'msg-again' }))
  assert.ok(!sameDraft.ok, '被隔离草稿的同一确认不得重新登记')
  const sameVersioned = await store.begin({ ...beginInputOf({ sessionId: 'session-future', revision: 3, messageKey: 'msg-future' }), generation: 2 })
  assert.ok(!sameVersioned.ok, '未知版本行的同草稿确认不得重新登记')
  // 同会话的其他版本与其他会话照常登记。
  const otherRevision = await store.begin(beginInputOf({ sessionId: 'session-missing', revision: 2, messageKey: 'msg-next' }))
  assert.ok(otherRevision.ok && otherRevision.reused === false)
  const otherSession = await store.begin(beginInputOf({ sessionId: 'session-other', revision: 1, messageKey: 'msg-other' }))
  assert.ok(otherSession.ok && otherSession.reused === false)
  // 被隔离的原行保持原样，未被改写。
  assert.ok(rows.has('missing-id') && rows.has('future'))
  store.dispose()
})

test('持久化面上报的隔离草稿身份同样建立墓碑', async () => {
  const persister: OperationPersister = {
    loadAll: async () => [],
    isolatedDrafts: () => [{ sessionId: 'session-reported', generation: 1, revision: 5 }],
    put: async () => undefined,
    remove: async () => undefined,
  }
  const store = new OperationStore({ persister, recordTtlMs: 3_600_000, maxRecordsPerSession: 8 })
  await store.load()
  const blocked = await store.begin(beginInputOf({ sessionId: 'session-reported', revision: 5, messageKey: 'msg-reported' }))
  assert.ok(!blocked.ok, '上报的隔离草稿身份不得重新登记')
  const unaffected = await store.begin(beginInputOf({ sessionId: 'session-reported', revision: 6, messageKey: 'msg-next' }))
  assert.ok(unaffected.ok && unaffected.reused === false)
  store.dispose()
})

test('坏行草稿 id 可核实时墓碑只隔离该稿；稿号损坏或缺席时保守覆盖同版', async () => {
  const seed = await (async () => {
    const store = new OperationStore({ recordTtlMs: 3_600_000, maxRecordsPerSession: 8 })
    const opened = await store.begin(beginInputOf({ sessionId: 'session-seed', draftId: 'draft-a', revision: 2, messageKey: 'msg-seed' }))
    assert.ok(opened.ok)
    if (!opened.ok) throw new Error('unreachable')
    await store.dispose()
    return opened.record
  })()
  const rows = new Map<string, unknown>([
    // 未知格式版本的坏行：草稿 id 字段完好，稿身份可核实。
    ['broken', { ...structuredClone(seed), operationId: 'broken', schemaVersion: 99 }],
    // 草稿 id 字段损坏的坏行：稿身份不可采信，墓碑保守覆盖同会话同代次同版本。
    ['corrupt-id', { ...structuredClone(seed), operationId: 'corrupt-id', sessionId: 'session-corrupt', draftId: 7, schemaVersion: 99 }],
    // 旧格式行：无草稿 id，通过校验照常加载。
    ['legacy', { ...structuredClone(seed), operationId: 'legacy', sessionId: 'session-legacy', draftId: undefined, confirmationMessageKey: 'msg-legacy' }],
  ])
  const persister: OperationPersister = {
    loadAll: async () => [...rows.values()] as OperationRecord[],
    put: async record => { rows.set(record.operationId, structuredClone(record)) },
    remove: async id => { rows.delete(id) },
  }
  const store = new OperationStore({ persister, recordTtlMs: 3_600_000, maxRecordsPerSession: 8 })
  const summary = await store.load()
  assert.equal(summary.loaded, 1)
  assert.equal(summary.isolated, 2)
  // 可核实的墓碑只覆盖该稿：同一草稿确认被拒绝。
  const sameDraft = await store.begin(beginInputOf({ sessionId: 'session-seed', draftId: 'draft-a', revision: 2, messageKey: 'msg-again' }))
  assert.ok(!sameDraft.ok, '被隔离草稿的同一确认不得重新登记')
  // 明确不同稿的同版确认不受坏行影响，照常登记。
  const otherDraft = await store.begin(beginInputOf({ sessionId: 'session-seed', draftId: 'draft-b', revision: 2, messageKey: 'msg-next' }))
  assert.ok(otherDraft.ok && otherDraft.reused === false, '坏行墓碑不伤及明确不同的另一稿')
  // 稿号损坏的坏行保守覆盖同版：同会话同版确认不得重新登记，其他版本照常。
  const corruptDraft = await store.begin(beginInputOf({ sessionId: 'session-corrupt', revision: 2, messageKey: 'msg-corrupt' }))
  assert.ok(!corruptDraft.ok, '稿号损坏的坏行保守拦同版确认')
  const corruptNextRevision = await store.begin(beginInputOf({ sessionId: 'session-corrupt', revision: 3, messageKey: 'msg-corrupt-next' }))
  assert.ok(corruptNextRevision.ok && corruptNextRevision.reused === false, '其他版本不受保守墓碑影响')
  // 坏行保持原样，未被改写。
  assert.ok(rows.has('broken') && rows.has('corrupt-id'))
  store.dispose()
  // 运行中的旧行缺少稿依据：带稿 id 的新确认保守按同一草稿复用，不放宽旧行为。
  const live = new OperationStore({ recordTtlMs: 3_600_000, maxRecordsPerSession: 8 })
  const legacyRow = await live.begin(beginInputOf({ sessionId: 'session-live', revision: 2, messageKey: 'msg-live' }))
  assert.ok(legacyRow.ok)
  if (!legacyRow.ok) return
  assert.equal(legacyRow.record.draftId, undefined)
  const legacyReuse = await live.begin(beginInputOf({ sessionId: 'session-live', draftId: 'draft-b', revision: 2, messageKey: 'msg-live-next' }))
  assert.ok(legacyReuse.ok && legacyReuse.reused === true)
  live.dispose()
})

test('稿号损坏的坏行保留会话代次版本的保守墓碑：同版确认被拦，其他版本与其他会话不受影响', async () => {
  const seed = await (async () => {
    const store = new OperationStore({ recordTtlMs: 3_600_000, maxRecordsPerSession: 8 })
    const opened = await store.begin(beginInputOf({ sessionId: 'session-seed', draftId: 'draft-a', revision: 2, messageKey: 'msg-seed' }))
    assert.ok(opened.ok)
    if (!opened.ok) throw new Error('unreachable')
    await advanceTo(store, opened.record.operationId, 'accepted')
    await store.dispose()
    return opened.record
  })()
  // 逐行只改变稿号的坏行：空串、null、数值与纯空白都不是可核实的稿身份。
  const rows = new Map<string, unknown>([
    [seed.operationId, structuredClone(seed)],
    ['empty-id', { ...structuredClone(seed), operationId: 'empty-id', sessionId: 'session-empty', draftId: '' }],
    ['null-id', { ...structuredClone(seed), operationId: 'null-id', sessionId: 'session-null', draftId: null }],
    ['numeric-id', { ...structuredClone(seed), operationId: 'numeric-id', sessionId: 'session-numeric', draftId: 7 }],
    ['blank-id', { ...structuredClone(seed), operationId: 'blank-id', sessionId: 'session-blank', draftId: '   ' }],
  ])
  const frozenRows = new Map<string, string>([...rows].map(([key, row]) => [key, JSON.stringify(row)]))
  const persister: OperationPersister = {
    loadAll: async () => [...rows.values()] as OperationRecord[],
    put: async record => { rows.set(record.operationId, structuredClone(record)) },
    remove: async id => { rows.delete(id) },
  }
  const store = new OperationStore({ persister, recordTtlMs: 3_600_000, maxRecordsPerSession: 8 })
  const summary = await store.load()
  assert.equal(summary.loaded, 1)
  assert.equal(summary.isolated, 4)
  // 稿号损坏的坏行保留会话、代次与版本的墓碑：同稿与不带稿的同版确认都不得重新
  // 登记，不能当空状态放行。
  for (const sessionId of ['session-empty', 'session-null', 'session-numeric', 'session-blank']) {
    const sameDraft = await store.begin(beginInputOf({ sessionId, draftId: 'draft-a', revision: 2, messageKey: 'msg-again' }))
    assert.ok(!sameDraft.ok, `${sessionId} 的同稿同版确认不得重新登记`)
    const withoutDraft = await store.begin(beginInputOf({ sessionId, revision: 2, messageKey: 'msg-again' }))
    assert.ok(!withoutDraft.ok, `${sessionId} 的同版不带稿确认不得重新登记`)
    const otherRevision = await store.begin(beginInputOf({ sessionId, revision: 3, messageKey: 'msg-next' }))
    assert.ok(otherRevision.ok && otherRevision.reused === false, `${sessionId} 的其他版本不受坏行墓碑影响`)
  }
  const otherSession = await store.begin(beginInputOf({ sessionId: 'session-other', draftId: 'draft-a', revision: 2, messageKey: 'msg-other' }))
  assert.ok(otherSession.ok && otherSession.reused === false, '其他会话不受坏行墓碑影响')
  // 坏行原载荷保持原样，未被改写。
  for (const [key, frozen] of frozenRows) assert.equal(JSON.stringify(rows.get(key)), frozen, `${key} 的原载荷未被改写`)
  store.dispose()
})

test('冻结规格损坏的坏行保留确认键墓碑：同键不得移给另一稿或另一版本，键不依赖稿依据', async () => {
  const seedOf = async (sessionId: string, messageKey: string): Promise<OperationRecord> => {
    const store = new OperationStore({ recordTtlMs: 3_600_000, maxRecordsPerSession: 8 })
    const opened = await store.begin(beginInputOf({ sessionId, draftId: 'draft-a', revision: 2, messageKey }))
    assert.ok(opened.ok)
    if (!opened.ok) throw new Error('unreachable')
    await advanceTo(store, opened.record.operationId, 'accepted')
    await store.dispose()
    return opened.record
  }
  const specSeed = await seedOf('session-spec', 'msg-spec')
  const revisionSeed = await seedOf('session-rev', 'msg-rev')
  const rows = new Map<string, unknown>([
    // 冻结规格损坏的坏行：稿号与确认键仍可核实。
    ['broken-spec', { ...structuredClone(specSeed), operationId: 'broken-spec', sessionId: 'session-spec', spec: { ...structuredClone(specSeed).spec, defaults: { ...structuredClone(specSeed).spec.defaults, resolution: '999p' } } }],
    // 展示版本损坏的坏行：草稿墓碑缺席，确认键仍可独立核实。
    ['broken-revision', { ...structuredClone(revisionSeed), operationId: 'broken-revision', sessionId: 'session-rev', revision: 0 }],
  ])
  const frozenRows = new Map<string, string>([...rows].map(([key, row]) => [key, JSON.stringify(row)]))
  const persister: OperationPersister = {
    loadAll: async () => [...rows.values()] as OperationRecord[],
    put: async record => { rows.set(record.operationId, structuredClone(record)) },
    remove: async id => { rows.delete(id) },
  }
  const store = new OperationStore({ persister, recordTtlMs: 3_600_000, maxRecordsPerSession: 8 })
  const summary = await store.load()
  assert.equal(summary.loaded, 0)
  assert.equal(summary.isolated, 2)
  // 规格损坏行的草稿墓碑拦同稿同版；确认键墓碑拦键的移用。
  const sameDraft = await store.begin(beginInputOf({ sessionId: 'session-spec', draftId: 'draft-a', revision: 2, messageKey: 'msg-next' }))
  assert.ok(!sameDraft.ok, '规格损坏行的同稿同版确认不得重新登记')
  const keyToOtherDraft = await store.begin(beginInputOf({ sessionId: 'session-spec', draftId: 'draft-b', revision: 2, messageKey: 'msg-spec' }))
  assert.ok(!keyToOtherDraft.ok, '坏行可核实的确认键不得移给另一稿或另一版本')
  const otherDraftNewKey = await store.begin(beginInputOf({ sessionId: 'session-spec', draftId: 'draft-b', revision: 2, messageKey: 'msg-b' }))
  assert.ok(otherDraftNewKey.ok && otherDraftNewKey.reused === false, '另一稿的新键确认不被误拦')
  // 键墓碑不依赖稿依据：版本损坏行的确认键同样不可移用。
  const keyWithoutRevision = await store.begin(beginInputOf({ sessionId: 'session-rev', draftId: 'draft-a', revision: 2, messageKey: 'msg-rev' }))
  assert.ok(!keyWithoutRevision.ok, '版本损坏行的确认键不得移给另一稿或另一版本')
  const newKeyAfterRevision = await store.begin(beginInputOf({ sessionId: 'session-rev', draftId: 'draft-a', revision: 2, messageKey: 'msg-rev-new' }))
  assert.ok(newKeyAfterRevision.ok && newKeyAfterRevision.reused === false, '版本损坏行的其他键确认不受影响')
  // 坏行原载荷保持原样，未被改写。
  for (const [key, frozen] of frozenRows) assert.equal(JSON.stringify(rows.get(key)), frozen, `${key} 的原载荷未被改写`)
  store.dispose()
})

test('队列条目在队尾结算后清理：越过清理阈值后同会话确认仍复用原意图', async () => {
  const store = new OperationStore({ recordTtlMs: 3_600_000, maxRecordsPerSession: 8 })
  const first = await store.begin(beginInputOf({ sessionId: 'session-0', revision: 1, messageKey: 'm0' }))
  assert.ok(first.ok)
  if (!first.ok) return
  // 越过清理阈值（512）的会话数：清理循环在每笔登记的队列挂载后触发。
  for (let index = 1; index < 600; index += 1) {
    const opened = await store.begin(beginInputOf({ sessionId: `session-${index}`, revision: 1, messageKey: `m${index}` }))
    assert.ok(opened.ok, `session-${index} failed`)
  }
  // 清理不得删掉后继：首个会话的同版确认照常复用，挂起队列链保持。
  const reused = await store.begin(beginInputOf({ sessionId: 'session-0', revision: 1, messageKey: 'm0-again' }))
  assert.ok(reused.ok && reused.reused === true)
  assert.ok(reused.ok && reused.record.operationId === first.record.operationId)
  store.dispose()
})

test('挂起的队尾不被清理移除：清理触发时同会话后继仍排队等待', async () => {
  const gate = Promise.withResolvers<void>()
  let stalledId: string | undefined
  const records = new Map<string, OperationRecord>()
  const persister: OperationPersister = {
    loadAll: async () => [...records.values()],
    put: async record => {
      if (record.operationId === stalledId) await gate.promise
      records.set(record.operationId, structuredClone(record))
    },
    remove: async id => { records.delete(id) },
  }
  const store = new OperationStore({ persister, recordTtlMs: 3_600_000, maxRecordsPerSession: 8 })
  const stalled = await store.begin(beginInputOf({ sessionId: 'session-stalled', revision: 1, messageKey: 's1' }))
  assert.ok(stalled.ok)
  if (!stalled.ok) return
  stalledId = stalled.record.operationId
  const pending = store.mutate(stalled.record.operationId, ['claimed'], current => ({
    ...current,
    wait: { ...current.wait, fastUsed: current.wait.fastUsed + 1 },
  }))
  await new Promise(resolve => setImmediate(resolve))
  // 另一会话越过清理阈值完成多轮登记：清理循环在挂起队列存在时触发。
  const churn = await store.begin(beginInputOf({ sessionId: 'session-churn', revision: 1, messageKey: 'c1' }))
  assert.ok(churn.ok)
  if (!churn.ok) return
  for (let index = 0; index < 600; index += 1) {
    const opened = await store.begin(beginInputOf({ sessionId: `session-${index}`, revision: 1, messageKey: `c${index}` }))
    assert.ok(opened.ok, `churn session-${index} failed`)
  }
  // 同会话后继在挂起任务收场前不得开始执行：挂起队尾未被清理移除。
  let successorRan = false
  const successor = store.mutate(stalled.record.operationId, ['claimed'], current => ({
    ...current,
    wait: { ...current.wait, fastUsed: current.wait.fastUsed + 1 },
  })).then(outcome => { successorRan = outcome.ok; return outcome })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(successorRan, false, '挂起任务收场前后继不得提前执行')
  gate.resolve()
  await Promise.all([pending, successor])
  assert.ok(successorRan)
  store.dispose()
})

test('域级未知状态写失败上报隔离：此后新写与变更立即拒绝，不使用内存可用态', async () => {
  let failing = false
  const persister = memoryPersister()
  const faults: unknown[] = []
  const store = new OperationStore({
    persister,
    recordTtlMs: 3_600_000,
    maxRecordsPerSession: 8,
    onDomainFault: error => { faults.push(error) },
  })
  const opened = await store.begin(beginInputOf())
  assert.ok(opened.ok)
  if (!opened.ok) return
  failing = true
  persister.put = async () => { if (failing) throw unknownStateErrorOf() }
  // 写入报告域级未知状态：隔离被上报，本次返回 persist_failed，账本不落内存。
  const refused = await store.begin(beginInputOf({ revision: 2, messageKey: 'msg-2' }))
  assert.ok(!refused.ok && refused.reason === 'persist_failed')
  assert.equal(faults.length, 1)
  assert.equal(store.all().length, 1)
  // 变更同样立即拒绝，内存记录不被改写。
  const mutation = await store.mutate(opened.record.operationId, ['claimed'], current => ({ ...current, phase: 'uploading' }))
  assert.ok(!mutation.ok && mutation.reason === 'persist_failed')
  assert.equal(store.of(opened.record.operationId)?.phase, 'claimed')
  // 介质恢复后隔离仍成立：不把内存可用态当作介质可用重新登记。
  failing = false
  const after = await store.begin(beginInputOf({ revision: 3, messageKey: 'msg-3' }))
  assert.ok(!after.ok && after.reason === 'persist_failed')
  // 同草稿重确认也不返回既有意图放行。
  const reused = await store.begin(beginInputOf())
  assert.ok(!reused.ok)
  store.dispose()
})

test('普通与暂态写失败不上报隔离，恢复后可重试', async () => {
  let failing = false
  const persister = memoryPersister()
  const faults: unknown[] = []
  const store = new OperationStore({
    persister,
    recordTtlMs: 3_600_000,
    maxRecordsPerSession: 8,
    onDomainFault: error => { faults.push(error) },
  })
  failing = true
  persister.put = async () => { if (failing) throw new Error('temporary') }
  const refused = await store.begin(beginInputOf())
  assert.ok(!refused.ok && refused.reason === 'persist_failed')
  // 普通可重试写失败不是全域故障：不隔离，恢复后同一意图照常登记。
  assert.equal(faults.length, 0)
  failing = false
  const retried = await store.begin(beginInputOf())
  assert.ok(retried.ok && retried.reused === false)
  store.dispose()
})

test('清扫的归档写失败可见并保留记录：其他会话照常清扫，故障解除后重试完成', async () => {
  let now = 1_000_000
  let failing = false
  const persister = memoryPersister()
  const store = new OperationStore({ persister, recordTtlMs: 1_000, maxRecordsPerSession: 8, now: () => now })
  const ids: string[] = []
  for (const sessionId of ['session-a', 'session-b']) {
    const opened = await store.begin(beginInputOf({ sessionId, revision: 1, messageKey: `m-${sessionId}` }))
    assert.ok(opened.ok)
    if (!opened.ok) return
    ids.push(opened.record.operationId)
    // 推进到 uncertain 并固化已过期的补交窗口：到期后归档路径写入。
    for (const phase of ['uploading', 'prepared'] as const) {
      const moved = await store.mutate(opened.record.operationId, [store.of(opened.record.operationId)?.phase as OperationPhase], current => ({ ...current, phase }))
      assert.ok(moved.ok, `advance to ${phase} failed`)
    }
    const dispatched = await store.mutate(opened.record.operationId, ['prepared'], current => ({
      ...current, phase: 'dispatching', replay: { request: replayRequestOf(), until: now + 100 },
    }))
    assert.ok(dispatched.ok)
    const settled = await store.mutate(opened.record.operationId, ['dispatching'], current => ({ ...current, phase: 'uncertain' }))
    assert.ok(settled.ok)
  }
  now += 1_001
  failing = true
  persister.put = async record => {
    if (failing && record.sessionId === 'session-a') throw new Error('synthetic storage failure')
    persister.records.set(record.operationId, structuredClone(record))
  }
  let reported: unknown
  try {
    await store.sweep()
  } catch (error: unknown) {
    reported = error
  }
  const [firstId, secondId] = ids
  assert.ok(firstId !== undefined && secondId !== undefined)
  // 归档写失败不可静默成功：清扫失败可见，失败会话的记录两侧保留待重试。
  assert.ok(reported instanceof Error, 'sweep must report the archive write failure')
  assert.equal(store.of(firstId)?.archivedAt, undefined)
  assert.ok(store.of(firstId)?.replay !== undefined, 'pending record keeps its replay payload')
  assert.equal(persister.records.get(firstId)?.archivedAt, undefined)
  // 其他会话不受失败阻断，照常归档。
  assert.ok(persister.records.get(secondId)?.archivedAt !== undefined)
  assert.equal(store.of(secondId)?.replay, undefined)
  // 故障解除后下一轮清扫补完失败会话的归档。
  failing = false
  await store.sweep()
  assert.ok(persister.records.get(firstId)?.archivedAt !== undefined)
  assert.equal(store.of(firstId)?.replay, undefined)
  store.dispose()
})

test('清扫的终局删除报告域级未知状态时同样上报隔离', async () => {
  let now = 1_000_000
  const persister = memoryPersister()
  const faults: unknown[] = []
  const store = new OperationStore({
    persister,
    recordTtlMs: 1_000,
    maxRecordsPerSession: 8,
    now: () => now,
    onDomainFault: error => { faults.push(error) },
  })
  const opened = await store.begin(beginInputOf())
  assert.ok(opened.ok)
  if (!opened.ok) return
  await store.mutate(opened.record.operationId, ['claimed'], current => ({ ...current, phase: 'rejected', stopReason: 'user_refused' }))
  now += 2_000
  persister.remove = async () => { throw unknownStateErrorOf() }
  let reported: unknown
  try {
    await store.sweep()
  } catch (error: unknown) {
    reported = error
  }
  assert.ok(reported !== undefined, 'sweep must surface the delete failure')
  assert.equal(faults.length, 1)
  // 删除失败时记录两侧保留待重试。
  assert.ok(store.of(opened.record.operationId) !== undefined)
  assert.ok(persister.records.get(opened.record.operationId) !== undefined)
  store.dispose()
})

test('冷启动对账把派发前旧行与终局旧行的残留键和载荷尽早持久化清除', async () => {
  let now = 1_000_000
  const persister = memoryPersister()
  const first = new OperationStore({ persister, recordTtlMs: 3_600_000, maxRecordsPerSession: 8, now: () => now })
  // 派发前中断行：介质停在 prepared，带旧幂等键、补交载荷与摘要。
  const staleOpened = await first.begin(beginInputOf({ sessionId: 'session-stale', revision: 1, messageKey: 'm-stale' }))
  assert.ok(staleOpened.ok)
  if (!staleOpened.ok) return
  const staleId = staleOpened.record.operationId
  // 受控时钟明确推进：begin 时刻与最后落盘时刻可区分，保留期基准取最后落盘时间。
  now += 34
  await advanceTo(first, staleId, 'prepared')
  const staleUpdatedAt = persister.records.get(staleId)?.updatedAt
  assert.ok(staleUpdatedAt !== undefined, 'stale row missing on disk')
  assert.notEqual(staleUpdatedAt, staleOpened.record.updatedAt)
  // 受理旧行：为模拟旧版本残留，落盘后向介质塞回幂等键与补交材料。
  now += 17
  const acceptedOpened = await first.begin(beginInputOf({ sessionId: 'session-accepted', revision: 1, messageKey: 'm-accepted' }))
  assert.ok(acceptedOpened.ok)
  if (!acceptedOpened.ok) return
  const acceptedId = acceptedOpened.record.operationId
  now += 17
  await advanceTo(first, acceptedId, 'accepted')
  // 原生拒绝行：同样塞回残留材料。
  now += 17
  const refusedOpened = await first.begin(beginInputOf({ sessionId: 'session-refused', revision: 1, messageKey: 'm-refused' }))
  assert.ok(refusedOpened.ok)
  if (!refusedOpened.ok) return
  const refusedId = refusedOpened.record.operationId
  now += 17
  await first.mutate(refusedId, ['claimed'], current => ({ ...current, phase: 'rejected', stopReason: 'user_refused' }))
  // 无 ID 的 dispatching 行：不确定转换保持决定论，不回写介质。
  now += 17
  const uncertainOpened = await first.begin(beginInputOf({ sessionId: 'session-uncertain', revision: 1, messageKey: 'm-uncertain' }))
  assert.ok(uncertainOpened.ok)
  if (!uncertainOpened.ok) return
  const uncertainId = uncertainOpened.record.operationId
  now += 17
  await advanceTo(first, uncertainId, 'dispatching')
  await first.dispose()

  const acceptedRow = persister.records.get(acceptedId)
  assert.ok(acceptedRow !== undefined, 'accepted row missing')
  const acceptedUpdatedAt = acceptedRow.updatedAt
  const acceptedWait = acceptedRow.wait
  persister.records.set(acceptedId, { ...structuredClone(acceptedRow), idempotencyKey: 'legacy-key', replay: { request: replayRequestOf(), until: 1 }, replayDigest: 'legacy-digest' })
  const refusedRow = persister.records.get(refusedId)
  assert.ok(refusedRow !== undefined, 'refused row missing')
  const refusedUpdatedAt = refusedRow.updatedAt
  persister.records.set(refusedId, { ...structuredClone(refusedRow), idempotencyKey: 'legacy-key', replay: { request: replayRequestOf(), until: 1 }, replayDigest: 'legacy-digest' })
  // 不确定行的补交窗口改为未到期：对账与清扫都不动它。
  const uncertainRow = persister.records.get(uncertainId)
  assert.ok(uncertainRow?.replay !== undefined, 'uncertain row missing replay')
  persister.records.set(uncertainId, { ...structuredClone(uncertainRow), replay: { ...uncertainRow.replay, until: now + 600_000 } })
  // 隔离坏行：不进入账本，也不被对账改写；未知格式版本在持久化边界被拒绝。
  const mediumRows = new Map<string, unknown>([...persister.records])
  mediumRows.set('corrupt-row', { schemaVersion: 99 })
  persister.loadAll = async () => [...mediumRows.values()] as OperationRecord[]

  const second = new OperationStore({ persister, recordTtlMs: 3_600_000, maxRecordsPerSession: 8, now: () => now })
  const summary = await second.load()
  assert.ok(summary.isolated >= 1, 'corrupt row must be isolated')
  await second.sweep()

  // 派发前旧行：介质与内存一致收敛为 rejected，键、补交载荷与摘要清除；
  // 素材与原保留期保留，updatedAt 仍是 prepared 的最后落盘时间，不被对账重置。
  const staleDisk = persister.records.get(staleId)
  assert.equal(staleDisk?.phase, 'rejected')
  assert.equal(staleDisk?.stopReason, 'restart_before_dispatch')
  assert.equal(staleDisk?.idempotencyKey, '')
  assert.equal(staleDisk?.replay, undefined)
  assert.equal(staleDisk?.replayDigest, undefined)
  assert.equal(staleDisk?.updatedAt, staleUpdatedAt)
  assert.equal(staleDisk?.spec.prompt, 'PROMPT')
  assert.equal(second.of(staleId)?.replayDigest, undefined)

  // 受理旧行：残留键与载荷清除，可信任务 ID、等待事实与原保留期保留。
  const acceptedDisk = persister.records.get(acceptedId)
  assert.equal(acceptedDisk?.idempotencyKey, '')
  assert.equal(acceptedDisk?.replay, undefined)
  assert.equal(acceptedDisk?.replayDigest, undefined)
  assert.equal(acceptedDisk?.taskId, 'task-1')
  assert.deepEqual(acceptedDisk?.wait, acceptedWait)
  assert.equal(acceptedDisk?.updatedAt, acceptedUpdatedAt)
  assert.equal(second.of(acceptedId)?.idempotencyKey, '')

  // 拒绝旧行：残留同样清除，不可误发的事实保留。
  const refusedDisk = persister.records.get(refusedId)
  assert.equal(refusedDisk?.idempotencyKey, '')
  assert.equal(refusedDisk?.replay, undefined)
  assert.equal(refusedDisk?.replayDigest, undefined)
  assert.equal(refusedDisk?.phase, 'rejected')
  assert.equal(refusedDisk?.stopReason, 'user_refused')
  assert.equal(refusedDisk?.updatedAt, refusedUpdatedAt)

  // 不确定行保持决定论：介质不动，材料留给受控补交复核。
  const uncertainDisk = persister.records.get(uncertainId)
  assert.equal(uncertainDisk?.phase, 'dispatching')
  assert.ok(uncertainDisk?.replay !== undefined)
  assert.notEqual(uncertainDisk?.idempotencyKey, '')

  // 隔离坏行不被对账改写。
  assert.equal(JSON.stringify(mediumRows.get('corrupt-row')), JSON.stringify({ schemaVersion: 99 }))
  second.dispose()
})

/**
 * 测试假件的清扫防重摘要结构；与生产摘要载荷同形。摘要不含明文会话、确认键
 * 或稿号：身份只以按作用域派生的摘要出现。
 */
type TombstoneSeed = OperationTombstone

/** 创建带摘要读写面的持久化假件；摘要行以生产派生行键寻址且永不被删除。 */
function tombstonePersisterOf(): OperationPersister & {
  readonly records: Map<string, OperationRecord>
  readonly tombstones: Map<string, TombstoneSeed>
  /** 预置坏摘要行：派生行键到不可解析原文；loadTombstones 不读回，仅按行键上报。 */
  readonly brokenTombstones: Map<string, string>
  /** 面上报的坏摘要行实际派生键；模拟 loadAll 时的坏行收集。 */
  readonly isolatedBadKeys: string[]
  /** putTombstone 的实际写入键序列；账本跳过坏行键时不得出现。 */
  readonly tombstoneWrites: string[]
  /** 置真后摘要写入按介质失败处理；恢复置假后可重试。 */
  breakTombstoneWrites: boolean
} {
  const records = new Map<string, OperationRecord>()
  const tombstones = new Map<string, TombstoneSeed>()
  const brokenTombstones = new Map<string, string>()
  const isolatedBadKeys: string[] = []
  const tombstoneWrites: string[] = []
  const persister = {
    records,
    tombstones,
    brokenTombstones,
    isolatedBadKeys,
    tombstoneWrites,
    breakTombstoneWrites: false,
    loadAll: async () => [...records.values()],
    isolatedTombstoneKeys: () => isolatedBadKeys,
    put: async (record: OperationRecord) => { records.set(record.operationId, structuredClone(record)) },
    remove: async (operationId: string) => { records.delete(operationId) },
    putTombstone: async (tombstone: TombstoneSeed) => {
      if (persister.breakTombstoneWrites) throw new Error('tombstone offline')
      const rowKey = tombstoneRowKeyOf(tombstone)
      tombstoneWrites.push(rowKey)
      tombstones.set(rowKey, structuredClone(tombstone))
    },
    loadTombstones: async () => [...tombstones.values()],
  }
  return persister
}

/** 把一笔记录推进到已受理并写终态成功。 */
async function seedSucceededOf(store: OperationStore, overrides: Parameters<typeof beginInputOf>[0]): Promise<void> {
  const opened = await store.begin(beginInputOf(overrides))
  assert.ok(opened.ok)
  if (!opened.ok) return
  await advanceTo(store, opened.record.operationId, 'accepted')
  const settled = await store.mutate(opened.record.operationId, ['accepted'], current => ({
    ...current,
    wait: { ...current.wait, status: 'terminal' as const, terminal: { status: 'succeeded' as const } },
  }))
  assert.ok(settled.ok)
}

test('终局记录过保留期清扫后保留防重摘要：受理终局同稿不再登记，另一稿、新版本与拒绝修正照常', async () => {
  let now = 1_000_000
  const store = new OperationStore({ recordTtlMs: 1_000, maxRecordsPerSession: 8, now: () => now })
  // 已受理取得终态的记录与明确拒绝的记录各一条；保留期过后清扫清除。
  await seedSucceededOf(store, { draftId: 'draft-a', revision: 2, messageKey: 'msg-1' })
  const refused = await store.begin(beginInputOf({ draftId: 'draft-b', revision: 2, messageKey: 'msg-2' }))
  assert.ok(refused.ok)
  if (!refused.ok) return
  await store.mutate(refused.record.operationId, ['claimed'], current => ({ ...current, phase: 'rejected', stopReason: 'user_refused' }))
  now += 2_000
  assert.equal(await store.sweep(), 2)
  assert.equal(store.all().length, 0)
  // 受理终局的同稿同版：换一条真实消息再确认也不得重新登记付费意图。
  const sameDraftAgain = await store.begin(beginInputOf({ draftId: 'draft-a', revision: 2, messageKey: 'msg-9' }))
  assert.ok(!sameDraftAgain.ok, '受理终局清扫后同稿同版新消息不得重新登记')
  // 两类旧确认键都不得换稿或换版重复用（全新稿号避免撞上新登记的开放意图）。
  const acceptedKeyMoved = await store.begin(beginInputOf({ draftId: 'draft-d', revision: 2, messageKey: 'msg-1' }))
  assert.ok(!acceptedKeyMoved.ok, '受理记录的旧确认键不得移给另一稿')
  const refusedKeyMoved = await store.begin(beginInputOf({ draftId: 'draft-d', revision: 2, messageKey: 'msg-2' }))
  assert.ok(!refusedKeyMoved.ok, '拒绝记录的旧确认键不得移给另一稿')
  const refusedKeyOtherRevision = await store.begin(beginInputOf({ draftId: 'draft-a', revision: 3, messageKey: 'msg-2' }))
  assert.ok(!refusedKeyOtherRevision.ok, '拒绝记录的旧确认键不得移给另一版本')
  // 明确不同稿的同版新消息、同稿推进的新版本不受摘要影响。
  const otherDraft = await store.begin(beginInputOf({ draftId: 'draft-c', revision: 2, messageKey: 'msg-10' }))
  assert.ok(otherDraft.ok && otherDraft.reused === false, '另一稿同版新消息照常登记')
  const nextRevision = await store.begin(beginInputOf({ draftId: 'draft-a', revision: 3, messageKey: 'msg-11' }))
  assert.ok(nextRevision.ok && nextRevision.reused === false, '同稿新版本照常登记')
  // 明确拒绝的同稿同版：新消息修正后可重新确认。
  const corrected = await store.begin(beginInputOf({ draftId: 'draft-b', revision: 2, messageKey: 'msg-12' }))
  assert.ok(corrected.ok && corrected.reused === false, '明确拒绝清扫后新消息可重新确认')
  // 其他会话与其他代次不受摘要影响。
  const otherSession = await store.begin(beginInputOf({ sessionId: 'session-2', draftId: 'draft-a', revision: 2, messageKey: 'msg-13' }))
  assert.ok(otherSession.ok && otherSession.reused === false, '其他会话不受影响')
  const otherGeneration = await store.begin(beginInputOf({ generation: 2, draftId: 'draft-a', revision: 2, messageKey: 'msg-14' }))
  assert.ok(otherGeneration.ok && otherGeneration.reused === false, '其他代次不受影响')
  // 时间再推进与重复清扫不得解除任何一类防重：过期不能把旧确认变成新授权。
  // 矩阵放行的五条新登记按保留期归档（防重由归档记录继续承担），不入摘要。
  now += 10_000
  assert.equal(await store.sweep(), 5)
  const stillBlocked = await store.begin(beginInputOf({ draftId: 'draft-a', revision: 2, messageKey: 'msg-15' }))
  assert.ok(!stillBlocked.ok, '受理终局同稿同版防重不随时间推进与重复清扫解除')
  const keyStillBlocked = await store.begin(beginInputOf({ draftId: 'draft-e', revision: 2, messageKey: 'msg-1' }))
  assert.ok(!keyStillBlocked.ok, '旧确认键防重不随时间推进与重复清扫解除')
  const freshDraftStillOpen = await store.begin(beginInputOf({ draftId: 'draft-f', revision: 2, messageKey: 'msg-17' }))
  assert.ok(freshDraftStillOpen.ok && freshDraftStillOpen.reused === false, '同版异稿新键照常放行')
  store.dispose()
})

test('清扫防重摘要随介质保留：行不可逆且无明文，账本重开读回后同稿防重与键移用同口径', async () => {
  let now = 1_000_000
  const persister = tombstonePersisterOf()
  const store = new OperationStore({ persister, recordTtlMs: 1_000, maxRecordsPerSession: 8, now: () => now })
  await seedSucceededOf(store, { draftId: 'draft-a', revision: 2, messageKey: 'msg-1' })
  const refused = await store.begin(beginInputOf({ draftId: 'draft-b', revision: 2, messageKey: 'msg-2' }))
  assert.ok(refused.ok)
  if (!refused.ok) return
  await store.mutate(refused.record.operationId, ['claimed'], current => ({ ...current, phase: 'rejected', stopReason: 'user_refused' }))
  now += 2_000
  await store.sweep()
  store.dispose()
  // 介质上原操作行已删除；受理终局留稿摘要与键摘要各一行，拒绝只留键摘要。
  assert.equal(persister.records.size, 0)
  assert.equal(persister.tombstones.size, 3)
  const scopes = [...persister.tombstones.values()].map(seed => seed.scope).sort()
  assert.deepEqual(scopes, ['accepted-draft', 'message-key', 'message-key'])
  // 摘要行不可逆且无明文：会话、确认键、稿号、规格、归属材料、幂等键与补交载荷都不在摘要里，
  // 身份只以按作用域派生的稳定摘要出现，且没有按时间解除防重的字段。
  for (const seed of persister.tombstones.values()) {
    const payload = JSON.stringify(seed)
    assert.equal(payload.includes('session-1'), false, '摘要行不得含明文会话 id')
    assert.equal(payload.includes('msg-1') || payload.includes('msg-2'), false, '摘要行不得含明文确认键')
    assert.equal(payload.includes('draft-a') || payload.includes('draft-b'), false, '摘要行不得含明文稿号')
    for (const field of ['sessionId', 'confirmationMessageKey', 'draftId', 'spec', 'ownership', 'idempotencyKey', 'replay', 'retainedUntil'] as const) {
      assert.equal(field in seed, false, `摘要行不得保留 ${field}`)
    }
    assert.equal(seed.schemaVersion, 1)
    assert.equal(seed.kind, 'yootun-weixin-video.tombstone')
    assert.equal(seed.sessionDigest, payloadDigestOf('session-1'), '会话身份按摘要派生')
    assert.equal(seed.generation, 1)
    assert.equal(seed.sweptAt, now)
  }
  const acceptedSeeds = [...persister.tombstones.values()].filter(seed => seed.scope === 'accepted-draft')
  assert.equal(acceptedSeeds.length, 1)
  assert.equal(acceptedSeeds[0]?.revision, 2)
  assert.equal(acceptedSeeds[0]?.draftDigest, payloadDigestOf('draft-a'), '稿身份按摘要派生')
  const keySeeds = [...persister.tombstones.values()].filter(seed => seed.scope === 'message-key').map(seed => seed.keyDigest).sort()
  assert.deepEqual(keySeeds, [payloadDigestOf('msg-1'), payloadDigestOf('msg-2')].sort(), '两类终局记录的确认键各留键摘要')
  // 重开账本读回摘要：受理终局同稿同版仍被拦，键不可移用，另一稿与拒绝修正放行；
  // 读回后再推进时刻防重同样不解除。
  now += 100_000
  const reopened = new OperationStore({ persister, recordTtlMs: 1_000, maxRecordsPerSession: 8, now: () => now })
  const summary = await reopened.load()
  assert.equal(summary.loaded, 0)
  const sameDraftAgain = await reopened.begin(beginInputOf({ draftId: 'draft-a', revision: 2, messageKey: 'msg-9' }))
  assert.ok(!sameDraftAgain.ok, '重开后受理终局同稿同版不得重新登记')
  const keyMoved = await reopened.begin(beginInputOf({ draftId: 'draft-c', revision: 2, messageKey: 'msg-1' }))
  assert.ok(!keyMoved.ok, '重开后旧确认键不得移给另一稿')
  const otherDraft = await reopened.begin(beginInputOf({ draftId: 'draft-c', revision: 2, messageKey: 'msg-3' }))
  assert.ok(otherDraft.ok && otherDraft.reused === false, '重开后另一稿照常登记')
  const corrected = await reopened.begin(beginInputOf({ draftId: 'draft-b', revision: 2, messageKey: 'msg-4' }))
  assert.ok(corrected.ok && corrected.reused === false, '重开后拒绝修正放行')
  reopened.dispose()
})

test('无稿号旧记录的受理摘要保守匹配：同版本全部确认被拦，新版本与其他代次照常', async () => {
  let now = 1_000_000
  const persister = tombstonePersisterOf()
  const store = new OperationStore({ persister, recordTtlMs: 1_000, maxRecordsPerSession: 8, now: () => now })
  // 旧格式记录：只有展示版本，无草稿 id。
  await seedSucceededOf(store, { revision: 2, messageKey: 'msg-1' })
  now += 2_000
  assert.equal(await store.sweep(), 1)
  const acceptedSeeds = [...persister.tombstones.values()].filter(seed => seed.scope === 'accepted-draft')
  assert.equal(acceptedSeeds.length, 1)
  assert.equal(acceptedSeeds[0]?.draftDigest, undefined, '无稿号记录的稿摘要不带稿依据')
  // 同版本无论带哪一稿号或沿用旧调用格式，都被保守拦下。
  const withDraft = await store.begin(beginInputOf({ draftId: 'draft-x', revision: 2, messageKey: 'msg-9' }))
  assert.ok(!withDraft.ok, '无稿号受理摘要保守拦同版本带稿号的确认')
  const withoutDraft = await store.begin(beginInputOf({ revision: 2, messageKey: 'msg-10' }))
  assert.ok(!withoutDraft.ok, '无稿号受理摘要拦同版本无稿号的确认')
  // 新版本、其他代次与其他会话照常放行。
  const nextRevision = await store.begin(beginInputOf({ draftId: 'draft-x', revision: 3, messageKey: 'msg-11' }))
  assert.ok(nextRevision.ok && nextRevision.reused === false, '新版本照常登记')
  const otherGeneration = await store.begin(beginInputOf({ draftId: 'draft-x', revision: 2, messageKey: 'msg-12', generation: 2 }))
  assert.ok(otherGeneration.ok && otherGeneration.reused === false, '其他代次照常登记')
  const otherSession = await store.begin(beginInputOf({ draftId: 'draft-x', revision: 2, messageKey: 'msg-13', sessionId: 'session-2' }))
  assert.ok(otherSession.ok && otherSession.reused === false, '其他会话照常登记')
  store.dispose()
})

test('有稿号的受理摘要拦住无稿号的旧调用：同一版本不得借旧格式绕过同稿防重', async () => {
  let now = 1_000_000
  const persister = tombstonePersisterOf()
  const store = new OperationStore({ persister, recordTtlMs: 1_000, maxRecordsPerSession: 8, now: () => now })
  await seedSucceededOf(store, { draftId: 'draft-a', revision: 2, messageKey: 'msg-1' })
  now += 2_000
  await store.sweep()
  const legacy = await store.begin(beginInputOf({ revision: 2, messageKey: 'msg-9' }))
  assert.ok(!legacy.ok, '有稿号的受理摘要保守拦同版本无稿号的确认')
  store.dispose()
})

test('防重摘要不随保留期解除：时间推进与重复清扫后同稿同版与键移用仍拦', async () => {
  let now = 1_000_000
  const persister = tombstonePersisterOf()
  const store = new OperationStore({ persister, recordTtlMs: 1_000, maxRecordsPerSession: 8, now: () => now })
  await seedSucceededOf(store, { draftId: 'draft-a', revision: 2, messageKey: 'msg-1' })
  now += 2_000
  await store.sweep()
  // 清扫后同稿同版被拦。
  const blocked = await store.begin(beginInputOf({ draftId: 'draft-a', revision: 2, messageKey: 'msg-9' }))
  assert.ok(!blocked.ok, '清扫后同稿同版不得重新登记')
  // 摘要没有按时间的解除口：远超旧摘要时长地推进并重复清扫，防重与介质行都原样保留。
  now += 10_000
  assert.equal(await store.sweep(), 0)
  assert.equal(persister.tombstones.size, 2, '摘要行不随清扫删除')
  assert.equal(store.all().length, 0)
  const stillBlocked = await store.begin(beginInputOf({ draftId: 'draft-a', revision: 2, messageKey: 'msg-10' }))
  assert.ok(!stillBlocked.ok, '时间推进与重复清扫不得解除受理终局的同稿防重')
  const keyStillBlocked = await store.begin(beginInputOf({ draftId: 'draft-c', revision: 2, messageKey: 'msg-1' }))
  assert.ok(!keyStillBlocked.ok, '时间推进与重复清扫不得解除旧确认键防重')
  const freshDraft = await store.begin(beginInputOf({ draftId: 'draft-d', revision: 2, messageKey: 'msg-11' }))
  assert.ok(freshDraft.ok && freshDraft.reused === false, '同版异稿新键照常放行')
  store.dispose()
})

test('介质摘要读回后防重继续：重开账本与时刻推进都不解除', async () => {
  let now = 1_000_000
  const persister = tombstonePersisterOf()
  const store = new OperationStore({ persister, recordTtlMs: 1_000, maxRecordsPerSession: 8, now: () => now })
  await seedSucceededOf(store, { draftId: 'draft-a', revision: 2, messageKey: 'msg-1' })
  now += 2_000
  await store.sweep()
  assert.equal(persister.tombstones.size, 2)
  store.dispose()
  // 摘要行永久留在介质：大幅推进时刻后重开，读回的摘要继续拦截同稿确认与键移用。
  now += 100_000
  const reopened = new OperationStore({ persister, recordTtlMs: 1_000, maxRecordsPerSession: 8, now: () => now })
  const summary = await reopened.load()
  assert.equal(summary.loaded, 0)
  const blocked = await reopened.begin(beginInputOf({ draftId: 'draft-a', revision: 2, messageKey: 'msg-9' }))
  assert.ok(!blocked.ok, '读回的介质摘要继续拦截同稿确认')
  const keyMoved = await reopened.begin(beginInputOf({ draftId: 'draft-c', revision: 2, messageKey: 'msg-1' }))
  assert.ok(!keyMoved.ok, '读回的介质摘要继续拦截键移用')
  const otherDraft = await reopened.begin(beginInputOf({ draftId: 'draft-c', revision: 2, messageKey: 'msg-10' }))
  assert.ok(otherDraft.ok && otherDraft.reused === false, '同版异稿新键照常放行')
  reopened.dispose()
})

test('清扫的摘要写入失败时记录两侧保留并抛出；恢复后重试完成', async () => {
  let now = 1_000_000
  const persister = tombstonePersisterOf()
  persister.breakTombstoneWrites = true
  const store = new OperationStore({ persister, recordTtlMs: 1_000, maxRecordsPerSession: 8, now: () => now })
  const opened = await store.begin(beginInputOf({ draftId: 'draft-a', revision: 2, messageKey: 'msg-1' }))
  assert.ok(opened.ok)
  if (!opened.ok) return
  await store.mutate(opened.record.operationId, ['claimed'], current => ({ ...current, phase: 'rejected', stopReason: 'user_refused' }))
  now += 2_000
  await assert.rejects(() => store.sweep(), /tombstone offline/, '摘要写失败必须原样暴露，不得静默')
  // 摘要未落盘时原记录两侧都保留，防重由既有记录语义继续承担。
  assert.ok(store.of(opened.record.operationId) !== undefined, '摘要失败时记录不得从内存移除')
  assert.ok(persister.records.has(opened.record.operationId), '摘要失败时介质行保留')
  persister.breakTombstoneWrites = false
  assert.equal(await store.sweep(), 1)
  assert.equal(store.of(opened.record.operationId), undefined)
  assert.equal(persister.records.size, 0)
  assert.equal(persister.tombstones.size, 1)
  store.dispose()
})

test('坏摘要行键按实际派生键精确防重：旧确认键与原稿被拦，无关材料照常放行', async () => {
  const persister = tombstonePersisterOf()
  const store = new OperationStore({ persister, recordTtlMs: 1_000, maxRecordsPerSession: 8 })
  // 持久化面只上报坏摘要行的实际表行键：损坏或挪位载荷声称的身份不可信，账本
  // 按行键材料派生精确匹配，不保守扩大。
  persister.isolatedBadKeys.push(
    tombstoneRowKeyOf({ schemaVersion: 1, kind: 'yootun-weixin-video.tombstone', scope: 'message-key', sessionDigest: payloadDigestOf('session-1'), generation: 1, keyDigest: payloadDigestOf('msg-1'), sweptAt: 0 }),
    tombstoneRowKeyOf({ schemaVersion: 1, kind: 'yootun-weixin-video.tombstone', scope: 'accepted-draft', sessionDigest: payloadDigestOf('session-1'), generation: 1, revision: 2, draftDigest: payloadDigestOf('draft-a'), sweptAt: 0 }),
  )
  await store.load()
  // 旧确认键不得换稿或换版重复用；原稿同版不得重新登记。
  const keyMoved = await store.begin(beginInputOf({ draftId: 'draft-b', revision: 2, messageKey: 'msg-1' }))
  assert.ok(!keyMoved.ok, '坏键摘要行的旧确认键不得换稿重复用')
  const keyOtherRevision = await store.begin(beginInputOf({ draftId: 'draft-b', revision: 3, messageKey: 'msg-1' }))
  assert.ok(!keyOtherRevision.ok, '坏键摘要行的旧确认键不得换版重复用')
  const sameDraft = await store.begin(beginInputOf({ draftId: 'draft-a', revision: 2, messageKey: 'msg-9' }))
  assert.ok(!sameDraft.ok, '坏稿摘要行的同稿同版不得重新登记')
  // 精确匹配不扩大：无稿号确认派生不出受理稿精确键。先放行并立即明确拒绝，
  // 避免无稿号开放意图与后续确认产生保守复用。
  const withoutDraft = await store.begin(beginInputOf({ revision: 2, messageKey: 'msg-10' }))
  assert.ok(withoutDraft.ok && withoutDraft.reused === false, '无稿号确认不受带稿号坏行键影响')
  if (!withoutDraft.ok) return
  const refused = await store.mutate(withoutDraft.record.operationId, ['claimed'], current => ({ ...current, phase: 'rejected', stopReason: 'user_refused' }))
  assert.ok(refused.ok)
  const otherDraft = await store.begin(beginInputOf({ draftId: 'draft-c', revision: 2, messageKey: 'msg-11' }))
  assert.ok(otherDraft.ok && otherDraft.reused === false, '另一稿新键照常登记')
  const nextRevision = await store.begin(beginInputOf({ draftId: 'draft-a', revision: 3, messageKey: 'msg-12' }))
  assert.ok(nextRevision.ok && nextRevision.reused === false, '同稿新版本照常登记')
  const otherGeneration = await store.begin(beginInputOf({ draftId: 'draft-a', revision: 2, messageKey: 'msg-13', generation: 2 }))
  assert.ok(otherGeneration.ok && otherGeneration.reused === false, '其他代次照常登记')
  const otherSession = await store.begin(beginInputOf({ draftId: 'draft-a', revision: 2, messageKey: 'msg-14', sessionId: 'session-2' }))
  assert.ok(otherSession.ok && otherSession.reused === false, '其他会话照常登记')
  store.dispose()
})

test('清扫写摘要跳过坏摘要行键：原行保留不覆盖，无关材料照常写，再次清扫仍保留', async () => {
  let now = 1_000_000
  // 先在独立账本上把一笔记录推进到受理终态，再把终态记录直接放进持久化面：
  // 坏行与活记录同材料的组合只能来自此前进程的遗留，不得经本次 begin 重建。
  const seed = await (async () => {
    const scratch = new OperationStore({ recordTtlMs: 3_600_000, maxRecordsPerSession: 8 })
    await seedSucceededOf(scratch, { draftId: 'draft-a', revision: 2, messageKey: 'msg-1' })
    const record = scratch.all()[0]
    assert.ok(record !== undefined)
    scratch.dispose()
    return record
  })()
  const stale = { ...structuredClone(seed), createdAt: 1_000_000, updatedAt: 1_000_000 }
  const persister = tombstonePersisterOf()
  persister.records.set(stale.operationId, stale)
  // 介质上同材料键已有坏摘要行（载荷损坏待人工处置），面在 load 时按行键上报。
  const damagedRowKey = tombstoneRowKeyOf({ schemaVersion: 1, kind: 'yootun-weixin-video.tombstone', scope: 'message-key', sessionDigest: payloadDigestOf('session-1'), generation: 1, keyDigest: payloadDigestOf('msg-1'), sweptAt: 0 })
  const damagedOriginal = '{"broken":'
  persister.brokenTombstones.set(damagedRowKey, damagedOriginal)
  persister.isolatedBadKeys.push(damagedRowKey)
  const store = new OperationStore({ persister, recordTtlMs: 1_000, maxRecordsPerSession: 8, now: () => now })
  const summary = await store.load()
  assert.equal(summary.loaded, 1)
  now += 2_000
  assert.equal(await store.sweep(), 1)
  // 同键摘要写被跳过：坏行原文保留，健康摘要表不含该键；draft-a 材料的受理
  // 稿摘要键不撞坏行，照常写入。
  const acceptedWriteKey = tombstoneRowKeyOf({ schemaVersion: 1, kind: 'yootun-weixin-video.tombstone', scope: 'accepted-draft', sessionDigest: payloadDigestOf('session-1'), generation: 1, revision: 2, draftDigest: payloadDigestOf('draft-a'), sweptAt: 0 })
  assert.deepEqual(persister.tombstoneWrites, [acceptedWriteKey], '被跳过坏行键不得出现在摘要写入里')
  assert.equal(persister.brokenTombstones.get(damagedRowKey), damagedOriginal, '坏摘要行原文不得被清扫覆盖')
  assert.equal(persister.tombstones.has(damagedRowKey), false, '坏行键上不得写入健康摘要')
  assert.equal(persister.tombstones.has(acceptedWriteKey), true, '无关材料的受理稿摘要照常写入')
  // 清扫后旧确认键与同稿同版防重继续：坏行键集合在账本生命周期内持续生效。
  const keyMoved = await store.begin(beginInputOf({ draftId: 'draft-c', revision: 2, messageKey: 'msg-1' }))
  assert.ok(!keyMoved.ok, '清扫后旧确认键不得移给另一稿')
  const sameDraftAgain = await store.begin(beginInputOf({ draftId: 'draft-a', revision: 2, messageKey: 'msg-9' }))
  assert.ok(!sameDraftAgain.ok, '清扫后同稿同版不得重新登记')
  // 再次清扫：坏行原文仍保留，跳过行的键仍不出现在摘要写入里。
  now += 10_000
  assert.equal(await store.sweep(), 0)
  assert.equal(persister.brokenTombstones.get(damagedRowKey), damagedOriginal, '再次清扫不得覆盖坏摘要行原文')
  assert.deepEqual(persister.tombstoneWrites, [acceptedWriteKey], '再次清扫不得重写坏行键')
  store.dispose()
})
