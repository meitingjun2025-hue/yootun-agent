/**
 * 操作存储域：服务缺席与域打开失败停止创建、启动只读一次介质、行键与载荷意
 * 图一致、同根写主凭据互斥、卸载先排空挂起写入再关域再释放凭据。
 * 运行：`pnpm --filter @yootun/dsh-im-weixin-video test`。
 */
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readdir, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import Storage from '@deepseek-ai/dsh-storage'
import type { KvFacet, KvUnit, KvUnitDescriptor, StorageBackend } from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import type { ImChatKey, ImSessionRecord } from '@deepseek-ai/dsh-im'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { DraftBook, type SessionDraft } from '../src/draft.ts'
import { encodeDraftRecord, restoreDraft, type DraftOwnershipEvidence, type DraftRecoveryPorts, type DraftRecord } from '../src/draft-recovery.ts'
import { createDraftPersister, draftRowKeyOf, isDraftPayloadOf, type DraftRowTable } from '../src/draft-store.ts'
import { apply as applyWeixinVideoPlugin } from '../src/index.ts'
import { openOperationPersister, OperationWriterLease, recoveryVerdictOf, type OpenedOperationDomain, type OperationEnvelope } from '../src/recovery.ts'
import { OperationStore, payloadDigestOf, sendOperationIdOf, sessionOwnershipOf, tombstoneRowKeyOf, type BeginOperationInput, type OperationOwnership, type OperationRecord, type OperationTombstone } from '../src/operation-store.ts'
import { sessionDigest } from '../src/stage.ts'
import { WeixinVideoOps, type DeliveryHost } from '../src/generation.ts'
import { resolveWorkflow } from '../src/workflow.ts'
import { provideSyntheticDomain, SyntheticOperationDomain, withTestDshHome } from './support/generation-host.ts'
import { validConfig, validPolicyRoleConfig } from './support/config.ts'

/** 合成确认入参；与生产冻结规格同形，字段最小化。 */
function beginInputOf(revision = 1, messageKey = 'message', ownership?: OperationOwnership, draftId?: string): BeginOperationInput {
  return {
    sessionId: 'session',
    generation: 1,
    revision,
    ...(draftId === undefined ? {} : { draftId }),
    confirmationMessageKey: messageKey,
    botId: 'bot',
    homeChat: 'weixin:bot|chat',
    ...(ownership === undefined ? {} : { ownership }),
    spec: {
      versionId: 'local',
      prompt: 'synthetic',
      defaults: { duration: 5, resolution: '720p', ratio: '9:16', generateAudio: true, watermark: false },
      orderedMedia: ['front', 'back', 'left', 'right', 'inside'].map((angle, index) => ({ angle, ordinal: index + 1, stagedId: `image-${index}` })),
    },
  }
}

/** 让挂起的异步链前进一轮。 */
function settle(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve))
}

interface MountedDomain {
  ctx: Context
  ops: WeixinVideoOps
  domain: SyntheticOperationDomain
  cleanup: () => Promise<void>
}

/** 建一个带合成域与独立写主凭据目录的根上下文，并装配插件。 */
async function boot(domain = new SyntheticOperationDomain()): Promise<MountedDomain> {
  const ctx = new Context()
  provideSyntheticDomain(ctx, domain)
  const leaseRoot = await mkdtemp(join(tmpdir(), 'weixin-video-domain-'))
  await withTestDshHome(leaseRoot, async () => {
    await applyWeixinVideoPlugin(ctx, validPolicyRoleConfig())
  })
  const ops = ctx.get('yootunWeixinVideoOps')
  assert.ok(ops !== undefined)
  return {
    ctx,
    ops,
    domain,
    cleanup: async () => {
      await ctx.fiber.dispose()
      await rm(leaseRoot, { recursive: true, force: true })
    },
  }
}

test('存储域服务缺席时停止创建与自动交付', async () => {
  const ctx = new Context()
  const leaseRoot = await mkdtemp(join(tmpdir(), 'weixin-video-domain-'))
  await withTestDshHome(leaseRoot, async () => {
    await applyWeixinVideoPlugin(ctx, validPolicyRoleConfig())
  })
  const ops = ctx.get('yootunWeixinVideoOps')
  assert.ok(ops !== undefined)
  // 创建与自动交付入口都以 ready 为门：存储不可用时不受理新意图。
  assert.equal(ops.ready, false)
  const confirm = await ops.confirm({
    sessionId: 'session',
    messageKey: 'message',
    revision: 1,
    config: validConfig(),
    staging: { dir: '', ttlMs: 1 },
  }, { callId: 'call-1', signal: new AbortController().signal })
  assert.ok(!confirm.ok && confirm.reason === 'storage')
  await ctx.fiber.dispose()
  await rm(leaseRoot, { recursive: true, force: true })
})

test('启动只读一次介质并保持可创建', async () => {
  const domain = new SyntheticOperationDomain()
  const mounted = await boot(domain)
  try {
    assert.equal(mounted.ops.ready, true)
    // 装配恰好两次全表扫描：操作账本面与草稿面各自唯一读入，不多不少。
    assert.equal(domain.events.filter(event => event === 'entries').length, 2)
    const claimed = await mounted.ops.store.begin(beginInputOf())
    assert.ok(claimed.ok && claimed.reused === false)
    assert.equal(domain.rows.size, 1)
    assert.deepEqual(domain.events.slice(-2), ['write', 'written'])
    // 读入结算共享：重复调用不再扫描介质，装配期每个面恰好一次的口径不随调用漂移。
    const again = await mounted.ops.store.load()
    assert.equal(again.loaded, 0, '重复读入共享装配期结算：不重新扫描也不重复计数')
    assert.equal(domain.events.filter(event => event === 'entries').length, 2)
  } finally {
    await mounted.cleanup()
  }
})

test('同一写主凭据目录内的第二实例拒绝副作用，释放后可接管', async () => {
  const leaseRoot = await mkdtemp(join(tmpdir(), 'weixin-video-writer-'))
  const first = new Context()
  provideSyntheticDomain(first, new SyntheticOperationDomain())
  await withTestDshHome(leaseRoot, async () => {
    await applyWeixinVideoPlugin(first, validPolicyRoleConfig())
  })
  const firstOps = first.get('yootunWeixinVideoOps')
  assert.ok(firstOps !== undefined && firstOps.ready)

  // 第二实例与第一实例共享同一凭据目录：拿不到写主凭据即停止创建。
  const second = new Context()
  provideSyntheticDomain(second, new SyntheticOperationDomain())
  await withTestDshHome(leaseRoot, async () => {
    await applyWeixinVideoPlugin(second, validPolicyRoleConfig())
  })
  const secondOps = second.get('yootunWeixinVideoOps')
  assert.ok(secondOps !== undefined)
  assert.equal(secondOps.ready, false)
  await second.fiber.dispose()

  // 第一实例卸载释放凭据后，第三实例取得写主并可创建。
  await first.fiber.dispose()
  const third = new Context()
  provideSyntheticDomain(third, new SyntheticOperationDomain())
  await withTestDshHome(leaseRoot, async () => {
    await applyWeixinVideoPlugin(third, validPolicyRoleConfig())
  })
  const thirdOps = third.get('yootunWeixinVideoOps')
  assert.ok(thirdOps !== undefined && thirdOps.ready)
  await third.fiber.dispose()
  await rm(leaseRoot, { recursive: true, force: true })
})

test('卸载先排空挂起写入，再关闭域并释放凭据', async () => {
  const domain = new SyntheticOperationDomain()
  const gate = Promise.withResolvers<void>()
  domain.putGate = () => gate.promise
  const mounted = await boot(domain)
  try {
    const work = mounted.ops.store.begin(beginInputOf())
    await settle()
    assert.ok(domain.events.includes('write'), 'write must have started before unload')
    const stopping = mounted.ctx.fiber.dispose()
    await settle()
    // 挂起写入未收场前，卸载不得先关闭域。
    assert.equal(domain.closed, false)
    gate.resolve()
    const [outcome] = await Promise.all([work, stopping])
    assert.ok(outcome.ok && outcome.reused === false)
    assert.equal(domain.rows.size, 1)
    assert.deepEqual(domain.events.slice(-3), ['write', 'written', 'close'])
    assert.equal(domain.events.indexOf('close'), domain.events.length - 1)
  } finally {
    await mounted.cleanup()
  }
})

test('行键与载荷意图不一致的行被隔离且不被覆盖', async () => {
  const domain = new SyntheticOperationDomain()
  const mounted = await boot(domain)
  const claimed = await mounted.ops.store.begin(beginInputOf())
  assert.ok(claimed.ok)
  const record = claimed.ok ? claimed.record : undefined
  assert.ok(record !== undefined)
  // 换键复制的行：载荷指向同一意图、内容版本不同。重开后不得采信它覆盖原行。
  const tampered: OperationEnvelope = {
    format: 'yootun-weixin-video.operations',
    version: 1,
    payload: JSON.stringify({ ...record, revision: 99 }),
  }
  domain.rows.set('wrong-key', tampered)
  const originalRow = domain.rows.get(record.operationId)
  assert.ok(originalRow !== undefined)
  await mounted.cleanup()

  const reopened = await boot(domain)
  try {
    const loaded = reopened.ops.store.all()
    assert.equal(loaded.length, 1)
    assert.equal(loaded[0]?.operationId, record.operationId)
    assert.equal(loaded[0]?.revision, 1)
    // 隔离行保留在介质上，未被改写或删除。
    assert.equal(domain.rows.get('wrong-key'), tampered)
    assert.equal(domain.rows.get(record.operationId), originalRow)
  } finally {
    await reopened.cleanup()
  }
})

test('域打开失败时停止创建并释放写主凭据', async () => {
  const leaseRoot = await mkdtemp(join(tmpdir(), 'weixin-video-domain-'))
  const ctx = new Context()
  const failing = { open: async () => { throw new Error('open failed') } }
  const serviceName: string = 'storageDomain'
  ctx.provide(serviceName, failing)
  await withTestDshHome(leaseRoot, async () => {
    await applyWeixinVideoPlugin(ctx, validPolicyRoleConfig())
  })
  const ops = ctx.get('yootunWeixinVideoOps')
  assert.equal(ops?.ready, false)
  await ctx.fiber.dispose()
  // 失败路径已释放凭据：同一目录可以直接再次取得。
  const lease = new OperationWriterLease(leaseRoot)
  await lease.acquire()
  await lease.release()
  await rm(leaseRoot, { recursive: true, force: true })
})

test('写主凭据：同目录互斥、释放后可重取、死进程残留可接管', async () => {
  const home = await mkdtemp(join(tmpdir(), 'weixin-video-lease-'))
  const lease = new OperationWriterLease(home)
  await lease.acquire()
  // 同进程的第二把凭据读到存活持有者：拒绝。
  const rival = new OperationWriterLease(home)
  await assert.rejects(() => rival.acquire(), /writer lease/)
  await lease.release()
  // 释放后同目录可重取。
  await rival.acquire()
  await rival.release()
  // 持有进程已退出的残留凭据被探测后接管。
  const stalePath = join(home, 'yootun', 'im', 'weixin-video-operations.writer')
  await writeFile(stalePath, JSON.stringify({ pid: 999_999_999 }), 'utf8')
  await lease.acquire()
  await lease.release()
  // 持有进程仍存活的残留凭据拒绝接管。
  await writeFile(stalePath, JSON.stringify({ pid: process.pid }), 'utf8')
  await assert.rejects(() => lease.acquire(), /writer lease/)
  await rm(home, { recursive: true, force: true })
})

test('openOperationPersister 提供键寻址的持久化面', async () => {
  const home = await mkdtemp(join(tmpdir(), 'weixin-video-persister-'))
  const ctx = new Context()
  provideSyntheticDomain(ctx, new SyntheticOperationDomain())
  const opened = await openOperationPersister(ctx, { leaseHome: home })
  try {
    const store = new OperationStore({ persister: opened.persister, recordTtlMs: 3_600_000, maxRecordsPerSession: 8 })
    const outcome = await store.begin(beginInputOf())
    assert.ok(outcome.ok)
    const record = outcome.ok ? outcome.record : undefined
    assert.ok(record !== undefined)
    await store.dispose()
    // 持久化按意图 id 寻址；读回只含这一行。
    const summary = await opened.persister.loadAll()
    assert.equal(summary.length, 1)
    assert.equal(summary[0]?.operationId, record.operationId)
    await opened.persister.remove(record.operationId)
    assert.equal((await opened.persister.loadAll()).length, 0)
  } finally {
    await opened.domain.close()
    await opened.lease.release()
    await rm(home, { recursive: true, force: true })
  }
})

/** 在指定账本里铺一条已受理的带稿行并返回其载荷；用于坏行墓碑场景。 */
async function seedAcceptedPayloadOf(store: OperationStore, sessionId: string, messageKey: string): Promise<OperationRecord> {
  const opened = await store.begin({ ...beginInputOf(2, messageKey), sessionId, draftId: 'draft-a' })
  assert.ok(opened.ok && opened.reused === false)
  if (!opened.ok) throw new Error('unreachable')
  let phase: OperationRecord['phase'] = 'claimed'
  for (const next of ['uploading', 'prepared', 'dispatching', 'accepted'] as const) {
    const moved = await store.mutate(opened.record.operationId, [phase], item => ({
      ...item,
      phase: next,
      ...(next === 'accepted' ? { taskId: 'task-1' } : {}),
    }))
    assert.ok(moved.ok, `transition to ${next} must persist`)
    phase = next
  }
  return opened.record
}

test('坏行稿号、冻结规格与行键重开后保留墓碑：同版确认被拦、另一稿不被误拦、键不可移用、原载荷不改写', async () => {
  const domain = new SyntheticOperationDomain()
  const home = await mkdtemp(join(tmpdir(), 'weixin-video-persister-'))
  const ctx = new Context()
  provideSyntheticDomain(ctx, domain)
  const opened = await openOperationPersister(ctx, { leaseHome: home })
  const seedRowOf = async (sessionId: string, messageKey: string): Promise<OperationRecord> => {
    const store = new OperationStore({ persister: opened.persister, recordTtlMs: 3_600_000, maxRecordsPerSession: 16 })
    const record = await seedAcceptedPayloadOf(store, sessionId, messageKey)
    await store.dispose()
    return record
  }
  const emptySeed = await seedRowOf('session-empty', 'msg-empty')
  const nullSeed = await seedRowOf('session-null', 'msg-null')
  const numericSeed = await seedRowOf('session-numeric', 'msg-numeric')
  const blankSeed = await seedRowOf('session-blank', 'msg-blank')
  const specSeed = await seedRowOf('session-spec', 'msg-spec')
  const wrongKeySeed = await seedRowOf('session-wrongkey', 'msg-wrongkey')
  const noIdSeed = await seedRowOf('session-noid', 'msg-noid')
  const blankIdSeed = await seedRowOf('session-blankid', 'msg-blankid')
  const nullIdSeed = await seedRowOf('session-nullid', 'msg-nullid')
  const numericIdSeed = await seedRowOf('session-numericid', 'msg-numericid')
  // 逐行只改变稿号或冻结规格，行键与载荷意图保持一致；行键变体把载荷挪到另一
  // 行键，原键行不再存在。操作 ID 损坏变体只破坏意图 id 本身，phase、spec 与
  // 确认键等操作业务成分保留——这类行不得按草稿跳过隔离。
  const tamperedOf = (seed: OperationRecord, patch: Record<string, unknown>): OperationEnvelope => ({
    format: 'yootun-weixin-video.operations',
    version: 1,
    payload: JSON.stringify({ ...structuredClone(seed), ...patch }),
  })
  domain.rows.set(emptySeed.operationId, tamperedOf(emptySeed, { draftId: '' }))
  domain.rows.set(nullSeed.operationId, tamperedOf(nullSeed, { draftId: null }))
  domain.rows.set(numericSeed.operationId, tamperedOf(numericSeed, { draftId: 7 }))
  domain.rows.set(blankSeed.operationId, tamperedOf(blankSeed, { draftId: '   ' }))
  domain.rows.set(specSeed.operationId, tamperedOf(specSeed, { spec: { ...specSeed.spec, defaults: { ...specSeed.spec.defaults, resolution: '999p' } } }))
  domain.rows.set(noIdSeed.operationId, tamperedOf(noIdSeed, { operationId: undefined }))
  domain.rows.set(blankIdSeed.operationId, tamperedOf(blankIdSeed, { operationId: '   ' }))
  domain.rows.set(nullIdSeed.operationId, tamperedOf(nullIdSeed, { operationId: null }))
  domain.rows.set(numericIdSeed.operationId, tamperedOf(numericIdSeed, { operationId: 7 }))
  domain.rows.delete(wrongKeySeed.operationId)
  domain.rows.set('wrong-key', {
    format: 'yootun-weixin-video.operations',
    version: 1,
    payload: JSON.stringify(structuredClone(wrongKeySeed)),
  })
  const frozenRows = new Map(domain.rows)
  await opened.domain.close()
  await opened.lease.release()

  const reopened = new Context()
  provideSyntheticDomain(reopened, domain)
  const second = await openOperationPersister(reopened, { leaseHome: home })
  try {
    const store = new OperationStore({ persister: second.persister, recordTtlMs: 3_600_000, maxRecordsPerSession: 16 })
    const summary = await store.load()
    assert.equal(summary.loaded, 0)
    // 适配面逐行上报坏行的可核实身份：稿号损坏行上报不带稿 id 的保守草稿身份，
    // 规格损坏行与行键不符行上报载荷可核实的稿 id 与确认键。
    const drafts = second.persister.isolatedDrafts?.() ?? []
    assert.equal(drafts.length, 10)
    assert.deepEqual(drafts.find(draft => draft.sessionId === 'session-null'), { sessionId: 'session-null', generation: 1, revision: 2 })
    assert.deepEqual(drafts.find(draft => draft.sessionId === 'session-spec'), { sessionId: 'session-spec', generation: 1, revision: 2, draftId: 'draft-a' })
    assert.deepEqual(drafts.find(draft => draft.sessionId === 'session-wrongkey'), { sessionId: 'session-wrongkey', generation: 1, revision: 2, draftId: 'draft-a' })
    assert.deepEqual(drafts.find(draft => draft.sessionId === 'session-noid'), { sessionId: 'session-noid', generation: 1, revision: 2, draftId: 'draft-a' })
    const keys = second.persister.isolatedMessageKeys?.() ?? []
    assert.equal(keys.length, 10)
    assert.deepEqual(keys.find(key => key.sessionId === 'session-wrongkey'), { sessionId: 'session-wrongkey', generation: 1, confirmationMessageKey: 'msg-wrongkey' })
    assert.deepEqual(keys.find(key => key.sessionId === 'session-nullid'), { sessionId: 'session-nullid', generation: 1, confirmationMessageKey: 'msg-nullid' })
    // 稿号损坏的坏行保守拦同版：同稿与不带稿确认都不得重新登记，其他版本照常。
    for (const sessionId of ['session-empty', 'session-null', 'session-numeric', 'session-blank']) {
      const sameDraft = await store.begin({ ...beginInputOf(2, 'msg-again'), sessionId, draftId: 'draft-a' })
      assert.ok(!sameDraft.ok, `${sessionId} 的同稿同版确认不得重新登记`)
      const withoutDraft = await store.begin({ ...beginInputOf(2, 'msg-again'), sessionId })
      assert.ok(!withoutDraft.ok, `${sessionId} 的同版不带稿确认不得重新登记`)
      const otherRevision = await store.begin({ ...beginInputOf(3, 'msg-next'), sessionId, draftId: 'draft-b' })
      assert.ok(otherRevision.ok && otherRevision.reused === false, `${sessionId} 的其他版本不受坏行墓碑影响`)
    }
    // 规格损坏行：同稿被拦、确认键不可移给另一稿或另一版本、另一稿新键照常。
    const specSameDraft = await store.begin({ ...beginInputOf(2, 'msg-next'), sessionId: 'session-spec', draftId: 'draft-a' })
    assert.ok(!specSameDraft.ok, '规格损坏行的同稿同版确认不得重新登记')
    const specKeyMoved = await store.begin({ ...beginInputOf(2, 'msg-spec'), sessionId: 'session-spec', draftId: 'draft-b' })
    assert.ok(!specKeyMoved.ok, '规格损坏行的确认键不得移给另一稿')
    const specOtherDraft = await store.begin({ ...beginInputOf(2, 'msg-spec-next'), sessionId: 'session-spec', draftId: 'draft-b' })
    assert.ok(specOtherDraft.ok && specOtherDraft.reused === false, '规格损坏行的墓碑不伤及明确不同的另一稿')
    // 行键不符行：载荷稿 id 可核实，墓碑只拦该稿；确认键不可移用；另一稿不被误拦。
    const wrongKeySameDraft = await store.begin({ ...beginInputOf(2, 'msg-again'), sessionId: 'session-wrongkey', draftId: 'draft-a' })
    assert.ok(!wrongKeySameDraft.ok, '行键不符行的同稿同版确认不得重新登记')
    const wrongKeyMoved = await store.begin({ ...beginInputOf(2, 'msg-wrongkey'), sessionId: 'session-wrongkey', draftId: 'draft-b' })
    assert.ok(!wrongKeyMoved.ok, '行键不符行的确认键不得移给另一稿')
    const wrongKeyOtherDraft = await store.begin({ ...beginInputOf(2, 'msg-wrongkey-next'), sessionId: 'session-wrongkey', draftId: 'draft-b' })
    assert.ok(wrongKeyOtherDraft.ok && wrongKeyOtherDraft.reused === false, '行键不符行的墓碑不伤及明确不同的另一稿')
    // 操作 ID 损坏的操作行（缺失、空串、null、数值）仍带操作业务成分：同稿同
    // 版与原确认键移用都被墓碑拦截，明确不同的另一稿不被误拦。
    const damagedIdRows: readonly (readonly [string, string])[] = [
      ['session-noid', 'msg-noid'],
      ['session-blankid', 'msg-blankid'],
      ['session-nullid', 'msg-nullid'],
      ['session-numericid', 'msg-numericid'],
    ]
    for (const [sessionId, messageKey] of damagedIdRows) {
      const sameDraft = await store.begin({ ...beginInputOf(2, 'msg-again'), sessionId, draftId: 'draft-a' })
      assert.ok(!sameDraft.ok, `${sessionId} 的同稿同版确认不得重新登记`)
      const keyMoved = await store.begin({ ...beginInputOf(2, messageKey), sessionId, draftId: 'draft-b' })
      assert.ok(!keyMoved.ok, `${sessionId} 的原确认键不得移给另一稿`)
      const otherDraft = await store.begin({ ...beginInputOf(2, 'msg-next'), sessionId, draftId: 'draft-b' })
      assert.ok(otherDraft.ok && otherDraft.reused === false, `${sessionId} 的墓碑不伤及明确不同的另一稿`)
    }
    // 坏行原载荷保持原样，未被改写。
    for (const [key, frozen] of frozenRows) assert.equal(JSON.stringify(domain.rows.get(key)), JSON.stringify(frozen), `${key} 的原载荷未被改写`)
    store.dispose()
  } finally {
    await second.domain.close()
    await second.lease.release()
    await rm(home, { recursive: true, force: true })
  }
})

/** 恢复裁决用的最小托管会话记录；preset 与 policy 配置一致。 */
function resumeRecordOf(): ImSessionRecord {
  return {
    sessionId: brandString<SessionId>('session'),
    key: 'conversation:weixin:bot|chat',
    owner: 'test',
    composition: { agentPreset: 'yootun-weixin-video', cwd: '/workspace', provider: 'mock', model: 'mock' },
    bindings: [{ chat: brandString<ImChatKey>('weixin:bot|chat'), writable: true, home: true }],
    generation: 1,
    createdAt: 1,
    lastActiveAt: 1,
  }
}

/**
 * 铺一条已受理、已成功、可补发的记录并返回其意图 id；正向自动动作的种子必须
 * 传 `sessionOwnershipOf(resumeRecordOf())` 固化真实归属，传 undefined 铺的是
 * 无归属依据的旧行（恢复裁决一律退役）。
 */
async function seedDeliveredRecord(ops: WeixinVideoOps, ownership?: OperationOwnership): Promise<string> {
  const begun = await ops.store.begin(beginInputOf(1, 'message', ownership))
  assert.ok(begun.ok && begun.reused === false)
  const operationId = begun.ok ? begun.record.operationId : ''
  let phase: OperationRecord['phase'] = 'claimed'
  for (const next of ['uploading', 'prepared', 'dispatching', 'accepted'] as const) {
    const moved = await ops.store.mutate(operationId, [phase], item => ({
      ...item,
      phase: next,
      ...(next === 'accepted' ? { taskId: 'task-1' } : {}),
    }))
    assert.ok(moved.ok, `transition to ${next} must persist`)
    phase = next
  }
  const marked = await ops.store.mutate(operationId, ['accepted'], item => ({
    ...item,
    wait: { ...item.wait, status: 'terminal' as const, terminal: { status: 'succeeded' as const } },
  }))
  assert.ok(marked.ok)
  return operationId
}

test('重挂时身份漂移的旧任务不自动续查：双主、归属材料、换代、借链与退役', async () => {
  const cases: readonly {
    readonly label: string
    /** 重挂后宿主读取面返回的会话记录；undefined 模拟原会话已退役。 */
    readonly variant: (record: ImSessionRecord) => ImSessionRecord | undefined
    /** 铺记录时是否固化归属材料；缺省固化。 */
    readonly legacyRow?: true
    /** 仍可续跑的对照场景。 */
    readonly resumable?: true
  }[] = [
    { label: 'control', variant: record => record, resumable: true },
    { label: 'readonly-extra-home', variant: record => ({ ...record, bindings: [...record.bindings, { chat: brandString<ImChatKey>('weixin:bot|elsewhere'), writable: false, home: true }] }), resumable: true },
    // 旧行无归属依据时按完整身份核对一律退役：不能借当前会话身份补全，正
    // 向自动动作的种子必须固化真实归属（legacyRow 缺席即固化）。
    { label: 'legacy-row-owner-drift', legacyRow: true, variant: record => ({ ...record, owner: 'someone-else' }) },
    { label: 'dual-home', variant: record => ({ ...record, bindings: [...record.bindings, { chat: brandString<ImChatKey>('weixin:bot|elsewhere'), writable: true, home: true }] }) },
    { label: 'owner', variant: record => ({ ...record, owner: 'someone-else' }) },
    { label: 'cwd', variant: record => ({ ...record, composition: { ...record.composition, cwd: '/elsewhere' } }) },
    { label: 'key', variant: record => ({ ...record, key: 'conversation:unrelated' }) },
    { label: 'generation', variant: record => ({ ...record, generation: 2 }) },
    { label: 'foreign-session', variant: record => ({ ...record, sessionId: brandString<SessionId>('parent-session') }) },
    { label: 'retired', variant: () => undefined },
  ]
  for (const item of cases) {
    const domain = new SyntheticOperationDomain()
    const mounted = await boot(domain)
    try {
      await seedDeliveredRecord(mounted.ops, item.legacyRow === true ? undefined : sessionOwnershipOf(resumeRecordOf()))
    } finally {
      await mounted.cleanup()
    }
    const reopened = await boot(domain)
    let queries = 0
    try {
      reopened.ops.provideFaces({ sessionRecordOf: () => item.variant(resumeRecordOf()) })
      reopened.ops.attachExecutor('session', {
        execute: async (_callId, toolName) => {
          if (toolName === 'mcp__yootun-agent__yootun_media_task_get') queries += 1
          return {
            isError: false,
            value: {
              structuredContent: { id: 'task-1', kind: 'video', robotId: 'bot', status: 'succeeded', outputs: [{ type: 'video', url: 'https://fixture.invalid/film.mp4', expires_at: null }] },
              content: [],
            },
            content: [],
          }
        },
      })
      for (let round = 0; round < 4; round += 1) await settle()
      if (item.resumable === true) {
        assert.ok(queries >= 1, `${item.label} 仍可续跑：重挂后继续未完成的查询与交付`)
      } else {
        assert.equal(queries, 0, `${item.label} 变化后重挂不得读取旧任务（实际 queries=${queries}）`)
      }
    } finally {
      await reopened.cleanup()
    }
  }
})

test('恢复裁决按完整身份核对：机器人不符或归属依据缺失的记录退役', async () => {
  const domain = new SyntheticOperationDomain()
  const mounted = await boot(domain)
  let accepted: OperationRecord
  try {
    accepted = await seedAcceptedPayloadOf(mounted.ops.store, 'session', 'msg-verdict')
  } finally {
    await mounted.cleanup()
  }
  // 可续跑的记录带与原会话一致的机器人、主聊天与固化归属材料。
  const record: OperationRecord = {
    ...accepted,
    botId: 'bot',
    homeChat: 'weixin:bot|chat',
    ownership: sessionOwnershipOf(resumeRecordOf()),
  }
  const noOwnership: OperationRecord = { ...record, ownership: undefined }
  const variants: readonly { readonly name: string; readonly row: OperationRecord; readonly session: ImSessionRecord; readonly resumable?: true }[] = [
    { name: 'control', row: record, session: resumeRecordOf(), resumable: true },
    { name: 'bot-field', row: { ...record, botId: 'other-bot' }, session: resumeRecordOf() },
    { name: 'missing', row: noOwnership, session: resumeRecordOf() },
    { name: 'missing-owner', row: noOwnership, session: { ...resumeRecordOf(), owner: 'different' } },
    { name: 'missing-cwd', row: record, session: { ...resumeRecordOf(), composition: { ...resumeRecordOf().composition, cwd: '/different' } } },
    { name: 'missing-preset', row: record, session: { ...resumeRecordOf(), composition: { ...resumeRecordOf().composition, agentPreset: 'different' } } },
    { name: 'both-chat-and-bot', row: { ...record, botId: 'other-bot' }, session: { ...resumeRecordOf(), bindings: [{ chat: brandString<ImChatKey>('weixin:other-bot|chat'), writable: true, home: true }] } },
  ]
  for (const item of variants) {
    const verdict = recoveryVerdictOf(item.row, item.session, 'yootun-weixin-video')
    assert.equal(verdict === 'resumable', item.resumable === true, `${item.name} 的裁决应为 ${item.resumable === true ? 'resumable' : 'retired'}，实际 ${verdict}`)
  }
})

test('卸载等待在途补发的分件收场写回后才关域', async () => {
  const domain = new SyntheticOperationDomain()
  const mounted = await boot(domain)
  // 门闩提到 cleanup 之前：断言失败时先放行在途发送，卸载排空才能收场。
  const gate = Promise.withResolvers<void>()
  try {
    const operationId = await seedDeliveredRecord(mounted.ops, sessionOwnershipOf(resumeRecordOf()))
    // 文件发送挂起在门闩上；查询返回仍有效的原产物。
    mounted.ops.provideFaces({
      sessionRecordOf: id => ({ ...resumeRecordOf(), sessionId: brandString<SessionId>(id) }),
      sendVideoOf: () => async () => {
        await gate.promise
        return { status: 'confirmed' }
      },
    })
    mounted.ops.attachExecutor('session', {
      execute: async () => ({
        isError: false,
        value: {
          structuredContent: { id: 'task-1', kind: 'video', robotId: 'bot', status: 'succeeded', outputs: [{ type: 'video', url: 'https://fixture.invalid/film.mp4', expires_at: null }] },
          content: [],
        },
        content: [],
      }),
    })
    // 续跑交付先占首个尝试号并挂起；补发用下一尝试号，同样挂起在发送中。
    for (let round = 0; round < 4; round += 1) await settle()
    const resend = mounted.ops.resendOriginal('session')
    for (let round = 0; round < 3; round += 1) await settle()
    assert.ok(domain.events.includes('write'), 'sending part must be recorded before unload')
    const stopping = mounted.ctx.fiber.dispose()
    await settle()
    // 在途补发收场（含分件写回）之前不得关域。
    assert.equal(domain.closed, false, 'domain must stay open while a resend is in flight')
    gate.resolve()
    const [outcome] = await Promise.all([resend, stopping])
    assert.ok(outcome.sent, 'in-flight resend must settle as sent')
    // 补发分件（第二尝试号）的 confirmed 回执先落盘，之后才关域。
    const resendPartKey = sendOperationIdOf(operationId, 'video_file', 2)
    const stored = [...domain.rows.values()].some(row => {
      const payload = JSON.parse(row.payload) as { parts?: { kind: string; state: string; sendOperationId: string }[] }
      return payload.parts?.some(part => part.kind === 'video_file' && part.state === 'confirmed' && part.sendOperationId === resendPartKey) === true
    })
    assert.ok(stored, 'confirmed file part must be persisted before the domain closes')
    assert.equal(domain.events.at(-1), 'close')
  } finally {
    gate.resolve()
    await mounted.cleanup()
  }
})

test('多次卸载排空共用同一收场，收场尾段只执行一次', async () => {
  const domain = new SyntheticOperationDomain()
  const mounted = await boot(domain)
  try {
    const first = mounted.ops.dispose()
    const second = mounted.ops.dispose()
    assert.equal(second, first, 'concurrent dispose calls must share one drain promise')
    await Promise.all([first, second])
    assert.equal(domain.events.filter(event => event === 'close').length, 1)
    // 装配层随后的卸载等待同一收场，不再重复关域。
    await mounted.ctx.fiber.dispose()
    assert.equal(domain.events.filter(event => event === 'close').length, 1)
  } finally {
    await mounted.cleanup()
  }
})

/** 可注入域级未知状态的合成域：写入按测试开关抛出官方契约的隔离错误。 */
class QuarantinedOperationDomain extends SyntheticOperationDomain {
  /** 写入是否抛出域级未知状态。 */
  failing = false

  override table(): ReturnType<SyntheticOperationDomain['table']> {
    const table = super.table()
    return {
      ...table,
      put: async (key: string, value: OperationEnvelope) => {
        if (this.failing) {
          const error: Error & { code?: string } = new Error('synthetic storage unit entered an unknown state')
          error.name = 'StorageError'
          error.code = 'unknown-state'
          throw error
        }
        return table.put(key, value)
      },
    }
  }
}

test('运行中域进入未知状态后停止创建与自动交付', async () => {
  const domain = new QuarantinedOperationDomain()
  const mounted = await boot(domain)
  try {
    assert.equal(mounted.ops.ready, true)
    const claimed = await mounted.ops.store.begin(beginInputOf())
    assert.ok(claimed.ok && claimed.reused === false)
    // 下一笔写入触发域级未知状态：写入被拒，可用性立即翻转。
    domain.failing = true
    const refused = await mounted.ops.store.begin(beginInputOf(2, 'message-2'))
    assert.ok(!refused.ok && refused.reason === 'persist_failed')
    assert.equal(mounted.ops.ready, false)
    // 确认入口同样拒绝：不受理新意图、不消费确认。
    const confirm = await mounted.ops.confirm({
      sessionId: 'session',
      messageKey: 'message',
      revision: 1,
      config: validConfig(),
      staging: { dir: '', ttlMs: 1 },
    }, { callId: 'call-quarantined', signal: new AbortController().signal })
    assert.ok(!confirm.ok && confirm.reason === 'storage')
  } finally {
    await mounted.cleanup()
  }
})

/** 当前配置解析出的默认工作流；五图夹具的槽位域以它的实际步骤键为准。 */
const jsonWorkflowAngles = resolveWorkflow(validConfig()).steps.map(step => step.key)

/**
 * 按生产布局构造 stagedId：`${sessionDigest(sessionId)}-${UUID}`；恢复按前
 * 16 位核对归属会话。
 */
function jsonStagedIdOf(sessionId: string, seed: number): string {
  const hex = seed.toString(16)
  return `${sessionDigest(sessionId)}-a${hex.padStart(7, '0')}-b000-4c00-8d00-e${hex.padStart(11, '0')}`
}

/** 构造一份默认步骤域全部占满的五图草稿。 */
function fiveSlotDraftOf(sessionId: string): { readonly book: DraftBook; readonly draft: SessionDraft } {
  const book = new DraftBook()
  const draft = book.of(sessionId)
  draft.versionId = 'car-ad'
  jsonWorkflowAngles.forEach((angle, index) => {
    const mediaId = `${index + 1}.1`
    draft.ordinals.set(mediaId, index + 1)
    draft.slots.set(angle, { mediaId, ordinal: index + 1, stagedId: jsonStagedIdOf(sessionId, index + 1) })
  })
  draft.nextOrdinal = jsonWorkflowAngles.length + 1
  return { book, draft }
}

/** 受理时固化的归属证据；摘要成分与操作记录的归属材料同派生口径。 */
function jsonEvidenceOf(): DraftOwnershipEvidence {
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

/** 全部暂存可读、模板存在的恢复端口。 */
function jsonRestorePorts(): DraftRecoveryPorts {
  return {
    stagedReadable: () => true,
    versionSteps: () => jsonWorkflowAngles,
  }
}

/**
 * 真实落盘 JSON 后端：每条记录一个 JSON 文档落在共享目录，经临时文件原子重
 * 命名发布，重开的实例从磁盘重读——域层经官方 DomainFacility 走完整打开、
 * 信封校验与写链。仅测试使用；官方 storage-json 后端的跨进程语义由主线程
 * 独立验收。
 */
class JsonFileBackend implements StorageBackend {
  readonly kv: KvFacet
  /** 测试注入的挂起点：指定行键的记录文档落盘前等待。 */
  putGate?: (key: string) => Promise<void>
  #closed = false
  readonly #openUnits = new Set<string>()
  readonly #root: string

  /**
   * @param root - 行文档目录根；两次挂载传入同一目录即为同一介质。
   */
  constructor(root: string) {
    const backend = this
    this.#root = root
    this.kv = {
      open: async (descriptor: KvUnitDescriptor): Promise<KvUnit> => {
        if (backend.#closed) throw new Error('json file backend is closed')
        if (backend.#openUnits.has(descriptor.name)) {
          throw new Error(`json file unit '${descriptor.name}' is already open (double-open is a caller bug)`)
        }
        backend.#openUnits.add(descriptor.name)
        return backend.#unitOf(descriptor)
      },
    }
  }

  /** 关闭后端；重开须以同目录新建实例。 */
  async close(): Promise<void> {
    this.#closed = true
    this.#openUnits.clear()
  }

  /** 构造一个单元句柄：读写全部直落共享目录的 JSON 文档。 */
  #unitOf(descriptor: KvUnitDescriptor): KvUnit {
    const backend = this
    const unitDir = join(backend.#root, descriptor.name)
    const recordFile = (table: string, key: string): string => join(unitDir, table, `${key}.json`)
    const globalFile = join(unitDir, '_global.json')
    const unit: KvUnit = {
      async loadAll(): Promise<{ tables: Record<string, Record<string, unknown>>; global: unknown }> {
        const tables: Record<string, Record<string, unknown>> = {}
        for (const table of descriptor.tables) {
          const dir = join(unitDir, table)
          const names = await readdir(dir).catch((error: unknown) => {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [] as string[]
            throw error
          })
          const records: Record<string, unknown> = {}
          for (const name of names) {
            if (!name.endsWith('.json')) continue
            records[name.slice(0, -'.json'.length)] = JSON.parse(await readFile(join(dir, name), 'utf8')) as unknown
          }
          tables[table] = records
        }
        const global: unknown = await readFile(globalFile, 'utf8')
          .then(text => JSON.parse(text) as unknown)
          .catch((error: unknown) => {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
            throw error
          })
        return { tables, global }
      },
      async putRecord(table: string, key: string, value: unknown): Promise<void> {
        if (backend.putGate !== undefined) await backend.putGate(key)
        await mkdir(join(unitDir, table), { recursive: true })
        const file = recordFile(table, key)
        await writeFile(`${file}.tmp`, JSON.stringify(value))
        await rename(`${file}.tmp`, file)
      },
      async deleteRecord(table: string, key: string): Promise<void> {
        await unit.deleteRecords(table, [key])
      },
      async deleteRecords(table: string, keys: readonly string[]): Promise<void> {
        for (const key of keys) {
          await unlink(recordFile(table, key)).catch((error: unknown) => {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
          })
        }
      },
      async setGlobal(value: unknown): Promise<void> {
        await mkdir(unitDir, { recursive: true })
        await writeFile(`${globalFile}.tmp`, JSON.stringify(value))
        await rename(`${globalFile}.tmp`, globalFile)
      },
      async close(): Promise<void> {
        backend.#openUnits.delete(descriptor.name)
      },
    }
    return unit
  }
}

/** 一次真实 JSON 域挂载：域层全真实，介质为共享目录的行文档。 */
interface MountedJsonDomain {
  ctx: Context
  opened: OpenedOperationDomain
  backend: JsonFileBackend
  /** 排空草稿面挂起写入、关域并释放写主凭据。 */
  finish: () => Promise<void>
}

/**
 * 在共享目录上挂载真实 JSON 域并打开持久化面；同一目录的两次挂载即跨进程
 * 重开的同介质对照。
 */
async function mountJsonDomain(root: string, leaseHome: string): Promise<MountedJsonDomain> {
  const ctx = new Context()
  await ctx.plugin(Storage)
  const backend = new JsonFileBackend(root)
  ctx.effect(() => ctx.storage.backend.register('json-file', backend))
  const facility = new DomainFacility(ctx, { backend: 'json-file' })
  ctx.effect(() => {
    const unmount = ctx.storage.mount('domain', facility)
    ctx.provide('storageDomain', facility)
    return async () => {
      await facility.closeAll()
      unmount()
    }
  })
  const opened = await openOperationPersister(ctx, { leaseHome })
  let finished = false
  return {
    ctx,
    opened,
    backend,
    finish: async () => {
      if (finished) return
      finished = true
      await opened.draftPersister.dispose()
      await opened.domain.close()
      await opened.lease.release()
      await ctx.fiber.dispose()
    },
  }
}

/** 草稿行文档路径；与后端的每记录一文档布局一致。 */
function jsonRowFile(root: string, key: string): string {
  return join(root, 'yootun_weixin_video', 'sessions', `${key}.json`)
}

test('真实 JSON 域重开：五图草稿与操作账本共存，展示资格不复活', async () => {
  const root = await mkdtemp(join(tmpdir(), 'weixin-video-json-'))
  const leaseHome = await mkdtemp(join(tmpdir(), 'weixin-video-json-lease-'))
  const { draft } = fiveSlotDraftOf('session-json')
  let operationId = ''
  const first = await mountJsonDomain(root, leaseHome)
  try {
    const record = encodeDraftRecord('session-json', 1, draft, 1_000, jsonEvidenceOf())
    await first.opened.draftPersister.put(record)
    const store = new OperationStore({ persister: first.opened.persister, recordTtlMs: 3_600_000, maxRecordsPerSession: 8 })
    const claimed = await store.begin(beginInputOf())
    assert.ok(claimed.ok && claimed.reused === false)
    operationId = claimed.ok ? claimed.record.operationId : ''
    await store.dispose()
    await first.finish()
  } finally {
    await first.finish().catch(() => undefined)
  }

  const second = await mountJsonDomain(root, leaseHome)
  try {
    const summary = await second.opened.draftPersister.load()
    assert.deepEqual(summary, { loaded: 1, displaced: 0 })
    const snap = second.opened.draftPersister.of('session-json', 1)
    assert.ok(snap !== undefined, '重开后五图草稿行必须按实际会话与代次读回')
    assert.equal(snap.nextOrdinal, jsonWorkflowAngles.length + 1)
    assert.equal(snap.ordinals.length, jsonWorkflowAngles.length)
    assert.deepEqual(snap.ordinals.map(([, ordinal]) => ordinal), jsonWorkflowAngles.map((_, index) => index + 1))
    assert.deepEqual(snap.homeChat, 'weixin:bot|chat')
    assert.deepEqual(snap.ownership, jsonEvidenceOf().ownership)
    // 取值是快照：改动副本不得影响正本，再次读取得到相同内容。
    const mutated = structuredClone(snap) as { draftId: string }
    mutated.draftId = 'tampered'
    assert.equal(second.opened.draftPersister.of('session-json', 1)?.draftId, snap.draftId)
    // 操作账本与草稿面共存：同一介质上两条记录互不污染。
    const store = new OperationStore({ persister: second.opened.persister, recordTtlMs: 3_600_000, maxRecordsPerSession: 8 })
    const loaded = await store.load()
    assert.equal(loaded.loaded, 1)
    assert.equal(store.all()[0]?.operationId, operationId)
    assert.equal(store.all().length, 1)
    // 恢复按纯函数核对：槽位与展示号域完整，展示资格一律撤销。
    const outcome = await restoreDraft(snap, { sessionId: 'session-json', generation: 1 }, jsonRestorePorts())
    assert.equal(outcome.ok, true)
    if (outcome.ok) {
      assert.equal(outcome.lost.length, 0)
      assert.equal(outcome.templateMissing, false)
      assert.equal(outcome.draft.slots.size, jsonWorkflowAngles.length)
      assert.equal(outcome.draft.shownRevision, undefined, '任何恢复先撤展示资格')
      assert.deepEqual(outcome.ownership, jsonEvidenceOf())
    }
    store.dispose()
  } finally {
    await second.finish().catch(() => undefined)
    await rm(root, { recursive: true, force: true })
    await rm(leaseHome, { recursive: true, force: true })
  }
})

test('不同代次与不同会话的草稿行各自隔离', async () => {
  const root = await mkdtemp(join(tmpdir(), 'weixin-video-json-'))
  const leaseHome = await mkdtemp(join(tmpdir(), 'weixin-video-json-lease-'))
  const first = await mountJsonDomain(root, leaseHome)
  const firstGeneration = fiveSlotDraftOf('session-json').draft
  const secondBook = new DraftBook()
  const secondGeneration = secondBook.of('session-json')
  secondGeneration.versionId = 'car-ad'
  secondGeneration.ordinals.set('1.1', 1)
  secondGeneration.slots.set(jsonWorkflowAngles[0] ?? 'front', { mediaId: '1.1', ordinal: 1, stagedId: jsonStagedIdOf('session-json', 1) })
  secondGeneration.nextOrdinal = 2
  const otherSession = fiveSlotDraftOf('session-other').draft
  try {
    await first.opened.draftPersister.put(encodeDraftRecord('session-json', 1, firstGeneration, 1_000))
    await first.opened.draftPersister.put(encodeDraftRecord('session-json', 2, secondGeneration, 2_000))
    await first.opened.draftPersister.put(encodeDraftRecord('session-other', 1, otherSession, 3_000))
    await first.finish()
  } finally {
    await rm(leaseHome, { recursive: true, force: true }).catch(() => undefined)
  }
  const second = await mountJsonDomain(root, leaseHome)
  try {
    const summary = await second.opened.draftPersister.load()
    assert.deepEqual(summary, { loaded: 3, displaced: 0 })
    const generationOne = second.opened.draftPersister.of('session-json', 1)
    const generationTwo = second.opened.draftPersister.of('session-json', 2)
    assert.ok(generationOne !== undefined && generationTwo !== undefined)
    assert.notEqual(generationOne.draftId, generationTwo.draftId, '换代产生新草稿，两代各行其是')
    assert.equal(generationOne.slots.length, jsonWorkflowAngles.length)
    assert.equal(generationTwo.slots.length, 1, '旧代不继承新代内容，反之亦然')
    assert.equal(second.opened.draftPersister.of('session-json', 3), undefined, '缺席代次不得回落到旧行')
    const other = second.opened.draftPersister.of('session-other', 1)
    assert.ok(other !== undefined)
    assert.equal(other.draftId, otherSession.draftId)
    assert.equal(second.opened.draftPersister.of('session-other', 2), undefined)
  } finally {
    await second.finish()
    await rm(root, { recursive: true, force: true })
    await rm(leaseHome, { recursive: true, force: true })
  }
})

test('坏行保留原样：不加载、拒绝覆盖与清除，其他会话不受影响', async () => {
  const root = await mkdtemp(join(tmpdir(), 'weixin-video-json-'))
  const leaseHome = await mkdtemp(join(tmpdir(), 'weixin-video-json-lease-'))
  const healthy = fiveSlotDraftOf('session-healthy').draft
  const first = await mountJsonDomain(root, leaseHome)
  const unparsableKey = draftRowKeyOf('session-unparsable', 1)
  const invalidKey = draftRowKeyOf('session-invalid', 1)
  const healthyKey = draftRowKeyOf('session-healthy', 1)
  try {
    await first.opened.draftPersister.put(encodeDraftRecord('session-unparsable', 1, fiveSlotDraftOf('session-unparsable').draft, 1_000))
    await first.opened.draftPersister.put(encodeDraftRecord('session-invalid', 1, fiveSlotDraftOf('session-invalid').draft, 1_000))
    await first.opened.draftPersister.put(encodeDraftRecord('session-healthy', 1, healthy, 1_000))
    await first.finish()
  } finally {
    await rm(leaseHome, { recursive: true, force: true }).catch(() => undefined)
  }
  // 直接改介质：一行载荷不可解析，一行载荷合法但跨字段损坏。
  await writeFile(jsonRowFile(root, unparsableKey), JSON.stringify({ format: 'yootun-weixin-video.operations', version: 1, payload: 'not-json' }))
  const invalid = encodeDraftRecord('session-invalid', 1, fiveSlotDraftOf('session-invalid').draft, 1_000)
  await writeFile(jsonRowFile(root, invalidKey), JSON.stringify({ format: 'yootun-weixin-video.operations', version: 1, payload: JSON.stringify({ ...invalid, nextOrdinal: 0 }) }))
  const frozenUnparsable = await readFile(jsonRowFile(root, unparsableKey), 'utf8')
  const frozenInvalid = await readFile(jsonRowFile(root, invalidKey), 'utf8')

  const second = await mountJsonDomain(root, leaseHome)
  try {
    const summary = await second.opened.draftPersister.load()
    // 载荷不可解析的行无身份可判，由操作账本面统一告警隔离，不计入草稿面；
    // 跨字段损坏的草稿行由草稿面告警隔离。
    assert.deepEqual(summary, { loaded: 1, displaced: 1 }, '坏行隔离不加载，健康行照常')
    assert.equal(second.opened.draftPersister.of('session-unparsable', 1), undefined)
    assert.equal(second.opened.draftPersister.of('session-invalid', 1), undefined)
    // 坏行待人工处置：同键写入与显式清除都拒绝，原行逐字节保留。
    const replacement = encodeDraftRecord('session-unparsable', 1, fiveSlotDraftOf('session-unparsable').draft, 9_000)
    await assert.rejects(() => second.opened.draftPersister.put(replacement), /kept unwritable/)
    await assert.rejects(() => second.opened.draftPersister.put({ ...invalid, savedAt: 9_000 }), /kept unwritable/)
    await assert.rejects(() => second.opened.draftPersister.remove('session-unparsable', 1), /kept unwritable/)
    await assert.rejects(() => second.opened.draftPersister.remove('session-invalid', 1), /kept unwritable/)
    assert.equal(await readFile(jsonRowFile(root, unparsableKey), 'utf8'), frozenUnparsable)
    assert.equal(await readFile(jsonRowFile(root, invalidKey), 'utf8'), frozenInvalid)
    // 其他会话不受坏行影响：读、写、清照常。
    const healthySnap = second.opened.draftPersister.of('session-healthy', 1)
    assert.ok(healthySnap !== undefined && healthySnap.draftId === healthy.draftId)
    await second.opened.draftPersister.put(encodeDraftRecord('session-fresh', 1, fiveSlotDraftOf('session-fresh').draft, 4_000))
    assert.ok(second.opened.draftPersister.of('session-fresh', 1) !== undefined)
    await second.opened.draftPersister.remove('session-healthy', 1)
    assert.equal(second.opened.draftPersister.of('session-healthy', 1), undefined)
    await assert.rejects(() => readFile(jsonRowFile(root, healthyKey), 'utf8'), /ENOENT/, '显式清除必须删掉介质行')
  } finally {
    await second.finish()
    await rm(root, { recursive: true, force: true })
    await rm(leaseHome, { recursive: true, force: true })
  }
})

test('位移行按载荷治理：草稿键上的坏操作行仍进稿号与键隔离，操作键上的草稿行不进草稿面', async () => {
  const root = await mkdtemp(join(tmpdir(), 'weixin-video-json-'))
  const leaseHome = await mkdtemp(join(tmpdir(), 'weixin-video-json-lease-'))
  const draft = fiveSlotDraftOf('session-mixed').draft
  const first = await mountJsonDomain(root, leaseHome)
  let operationPayload: string
  const mixedKey = draftRowKeyOf('session-mixed', 1)
  try {
    await first.opened.draftPersister.put(encodeDraftRecord('session-mixed', 1, draft, 1_000))
    const store = new OperationStore({ persister: first.opened.persister, recordTtlMs: 3_600_000, maxRecordsPerSession: 8 })
    const claimed = await store.begin(beginInputOf())
    assert.ok(claimed.ok && claimed.reused === false)
    operationPayload = JSON.stringify(claimed.ok ? claimed.record : {})
    await store.dispose()
    await first.finish()
  } finally {
    await rm(leaseHome, { recursive: true, force: true }).catch(() => undefined)
  }
  // 反向位移：合法草稿载荷复制到任意非草稿键上（先取原草稿信封再覆盖原键）。
  const draftEnvelope = await readFile(jsonRowFile(root, mixedKey), 'utf8')
  // 挪位的坏操作行：合法操作载荷落在草稿行键上（行键与载荷意图不符）。
  await writeFile(jsonRowFile(root, mixedKey), JSON.stringify({ format: 'yootun-weixin-video.operations', version: 1, payload: operationPayload }))
  await writeFile(jsonRowFile(root, 'displaced-draft-key'), draftEnvelope)
  const frozenMixed = await readFile(jsonRowFile(root, mixedKey), 'utf8')

  const second = await mountJsonDomain(root, leaseHome)
  try {
    // 操作面按键前缀之外的事实治理：坏操作行虽在草稿键上，稿号与键隔离照常上报。
    const store = new OperationStore({ persister: second.opened.persister, recordTtlMs: 3_600_000, maxRecordsPerSession: 8 })
    const loaded = await store.load()
    assert.equal(loaded.loaded, 1, '原键操作行照常载入')
    const drafts = second.opened.persister.isolatedDrafts?.() ?? []
    assert.deepEqual(drafts, [{ sessionId: 'session', generation: 1, revision: 1 }], '挪到草稿键上的坏操作行不得被排除出稿号隔离')
    const keys = second.opened.persister.isolatedMessageKeys?.() ?? []
    assert.deepEqual(keys, [{ sessionId: 'session', generation: 1, confirmationMessageKey: 'message' }], '确认键隔离同样不被键前缀豁免')
    // 草稿面：位移的草稿行按载荷发现、告警隔离，不进入正本；原草稿键已被
    // 操作载荷占据，该会话代次无健康草稿。
    const summary = await second.opened.draftPersister.load()
    assert.deepEqual(summary, { loaded: 0, displaced: 1 })
    assert.equal(second.opened.draftPersister.of('session-mixed', 1), undefined, '草稿键被操作载荷占据时该会话代次无草稿')
    // 同键写入被既有行拒绝：坏行待人工处置，原行逐字节保留。
    await assert.rejects(() => second.opened.draftPersister.put(encodeDraftRecord('session-mixed', 1, draft, 9_000)), /kept unwritable/)
    assert.equal(await readFile(jsonRowFile(root, mixedKey), 'utf8'), frozenMixed)
    store.dispose()
  } finally {
    await second.finish()
    await rm(root, { recursive: true, force: true })
    await rm(leaseHome, { recursive: true, force: true })
  }
})

test('同会话写清按序排队、跨会话写入独立收场，卸载排空挂起写入', async () => {
  const root = await mkdtemp(join(tmpdir(), 'weixin-video-json-'))
  const leaseHome = await mkdtemp(join(tmpdir(), 'weixin-video-json-lease-'))
  const first = await mountJsonDomain(root, leaseHome)
  const queuedKey = draftRowKeyOf('session-queued', 1)
  const firstDraft = fiveSlotDraftOf('session-queued').draft
  const secondDraftBook = new DraftBook()
  const secondDraft = secondDraftBook.of('session-queued')
  const unblockedKey = draftRowKeyOf('session-unblocked', 1)
  const unblockedDraft = fiveSlotDraftOf('session-unblocked').draft
  // 门闩按阶段安装：先只挂挂起会话的行键；卸载排空阶段换全量门闩。
  const gate = Promise.withResolvers<void>()
  const drainGate = Promise.withResolvers<void>()
  try {
    await first.opened.draftPersister.put(encodeDraftRecord('session-queued', 1, firstDraft, 1_000))
    // 门闩在首笔落地后按行键安装：同会话第二笔写入门闩挂起。
    first.backend.putGate = (key: string) => key === queuedKey ? gate.promise : Promise.resolve()
    const gated = first.opened.draftPersister.put(encodeDraftRecord('session-queued', 1, secondDraft, 2_000))
    await new Promise(resolve => setImmediate(resolve))
    const beforeGate = await readFile(jsonRowFile(root, queuedKey), 'utf8')
    assert.ok(beforeGate.includes(String(firstDraft.draftId)), '门闩放行前介质仍是第一笔内容')
    gate.resolve()
    await gated
    // 跨会话写入不排队在挂起会话的草稿队列之后：该会话门闩放行后独立收场。
    await first.opened.draftPersister.put(encodeDraftRecord('session-unblocked', 1, unblockedDraft, 3_000))
    assert.ok((await readFile(jsonRowFile(root, unblockedKey), 'utf8')).includes(String(unblockedDraft.draftId)))
    // 卸载排空：换全量门闩挂起一笔写入，dispose 等它落地后才收场。
    first.backend.putGate = () => drainGate.promise
    const pending = first.opened.draftPersister.put(encodeDraftRecord('session-unblocked', 1, fiveSlotDraftOf('session-unblocked').draft, 4_000))
    await new Promise(resolve => setImmediate(resolve))
    const draining = first.opened.draftPersister.dispose()
    drainGate.resolve()
    await Promise.all([pending, draining])
    // 信封是双层 JSON：载荷内的字段值经转义出现，按保存时刻的终值核对。
    const drainedFile = await readFile(jsonRowFile(root, unblockedKey), 'utf8')
    assert.ok(drainedFile.includes(':4000}"'), '排空后挂起写入已落地')
    await first.finish()
  } finally {
    gate.resolve()
    drainGate.resolve()
    await first.finish().catch(() => undefined)
  }

  const second = await mountJsonDomain(root, leaseHome)
  try {
    await second.opened.draftPersister.load()
    assert.equal(second.opened.draftPersister.of('session-queued', 1)?.draftId, secondDraft.draftId, '重开读回队列末笔')
    // 同会话写清交错：最后一次写决定介质终态。
    const thirdBook = new DraftBook()
    const thirdDraft = thirdBook.of('session-queued')
    thirdDraft.versionId = 'car-ad'
    thirdDraft.ordinals.set('9.1', 9)
    thirdDraft.nextOrdinal = 10
    const fourthBook = new DraftBook()
    const fourthDraft = fourthBook.of('session-queued')
    fourthDraft.versionId = 'car-ad'
    fourthDraft.ordinals.set('8.1', 8)
    fourthDraft.nextOrdinal = 9
    await second.opened.draftPersister.put(encodeDraftRecord('session-queued', 1, thirdDraft, 4_000))
    await second.opened.draftPersister.put(encodeDraftRecord('session-queued', 1, fourthDraft, 5_000))
    await second.opened.draftPersister.remove('session-queued', 1)
    await second.opened.draftPersister.put(encodeDraftRecord('session-queued', 1, fourthDraft, 6_000))
    assert.deepEqual(second.opened.draftPersister.of('session-queued', 1)?.ordinals, [['8.1', 8]], '队列内写清交错后以末笔为准')
  } finally {
    await second.finish()
    await rm(root, { recursive: true, force: true })
    await rm(leaseHome, { recursive: true, force: true })
  }
})

/** 内存行表替身：与草稿面消费的域表读写形态一致，行内容直接可查。 */
function memoryRowTable(): DraftRowTable & { readonly rows: Map<string, OperationEnvelope> } {
  const rows = new Map<string, OperationEnvelope>()
  return {
    rows,
    entries: () => rows.entries(),
    get: key => rows.get(key),
    put: async (key, value) => { rows.set(key, value) },
    delete: async key => rows.delete(key),
  }
}

test('带操作业务成分的载荷不判为草稿，操作 ID 损坏行归账本面坏行治理', () => {
  const record = encodeDraftRecord('session-draft-payload', 1, fiveSlotDraftOf('session-draft-payload').draft, 1_000)
  assert.equal(isDraftPayloadOf(JSON.parse(JSON.stringify(record)) as DraftRecord), true, '健康草稿载荷仍判为草稿')
  assert.equal(isDraftPayloadOf({ ...record, operationId: undefined }), false, '操作 ID 键损坏（undefined）不得按草稿跳过')
  assert.equal(isDraftPayloadOf({ ...record, operationId: '' }), false, '操作 ID 为空串不得按草稿跳过')
  assert.equal(isDraftPayloadOf({ ...record, operationId: null }), false, '操作 ID 为 null 不得按草稿跳过')
  assert.equal(isDraftPayloadOf({ ...record, operationId: 7 }), false, '操作 ID 为数值不得按草稿跳过')
  // JSON 往返省略 undefined 键，但 phase、spec 与确认键等操作业务成分仍在：
  // 带这些成分的载荷同样不得按草稿跳过。
  const operationish = { ...JSON.parse(JSON.stringify(record)) as DraftRecord, phase: 'accepted', spec: {}, confirmationMessageKey: 'message' }
  assert.equal(isDraftPayloadOf(operationish), false, '带操作业务成分的载荷不得按草稿跳过')
  assert.equal(isDraftPayloadOf(JSON.parse(JSON.stringify({ ...record, operationId: undefined })) as DraftRecord), true, 'JSON 往返后仅剩草稿成分的载荷仍判为草稿')
})

test('草稿写入在入队时固定内容：入队后与写后的输入改动不污染介质与正本', async () => {
  const table = memoryRowTable()
  const drafts = createDraftPersister({ warn: () => undefined }, table)
  const record = encodeDraftRecord('session-edit', 1, fiveSlotDraftOf('session-edit').draft, 1_000, jsonEvidenceOf())
  // 改动输入用拷贝出的可变 notices 承载：记录载荷的数组按只读契约传递，
  // 混入测试改动不得依赖类型断言去 readonly。
  const editable = { ...record, notices: [...record.notices] }
  const writing = drafts.put(editable)
  // 入队后、落盘前改动调用方输入：介质与正本都不得跟随。
  editable.notices.push('入队后混入')
  await writing
  editable.notices.push('写后混入')
  const saved = JSON.parse(table.rows.get(draftRowKeyOf('session-edit', 1))?.payload ?? '{}') as { notices?: string[] }
  assert.deepEqual(saved.notices, [], '入队后的输入改动不得进入介质载荷')
  assert.deepEqual(drafts.of('session-edit', 1)?.notices, [], '写后的输入改动不得污染内存正本')
  await drafts.dispose()
})

test('同会话代次的草稿行不可由归属证据不同的稿覆盖，原行保持待人工处置', async () => {
  const table = memoryRowTable()
  const drafts = createDraftPersister({ warn: () => undefined }, table)
  const record = encodeDraftRecord('session-owner', 1, fiveSlotDraftOf('session-owner').draft, 1_000, jsonEvidenceOf())
  await drafts.put(record)
  const key = draftRowKeyOf('session-owner', 1)
  const frozen = table.rows.get(key)?.payload
  const evidence = jsonEvidenceOf()
  const variants: readonly { readonly name: string; readonly row: DraftRecord }[] = [
    { name: '所有者不同', row: { ...record, ownership: { ...evidence.ownership, ownerDigest: '8'.repeat(64) } } },
    { name: '主聊天不同', row: { ...record, homeChat: 'weixin:bot|different' } },
    { name: '工作区不同', row: { ...record, ownership: { ...evidence.ownership, cwdDigest: '7'.repeat(64) } } },
    { name: '稳定键不同', row: { ...record, ownership: { ...evidence.ownership, keyDigest: '6'.repeat(64) } } },
    { name: '预设不同', row: { ...record, ownership: { ...evidence.ownership, agentPreset: 'standard' } } },
    { name: '机器人不同', row: { ...record, botId: 'other-bot' } },
    // 无归属证据不推定相同：缺席证据的稿同样不得覆盖有归属的原行。
    { name: '归属证据缺席', row: { ...record, homeChat: undefined, botId: undefined, ownership: undefined } },
  ]
  for (const item of variants) {
    await assert.rejects(() => drafts.put(item.row), /kept unwritable/, `${item.name}不得覆盖同代次原行`)
  }
  assert.equal(table.rows.get(key)?.payload, frozen, '原行逐字节保留')
  const kept = drafts.of('session-owner', 1)
  assert.ok(kept !== undefined && kept.draftId === record.draftId)
  assert.deepEqual(kept.ownership, evidence.ownership, '原行归属材料未被覆盖')
  // 相同归属证据的重写仍放行：同稿内容推进照常。
  await drafts.put(encodeDraftRecord('session-owner', 1, fiveSlotDraftOf('session-owner').draft, 2_000, jsonEvidenceOf()))
  assert.ok(drafts.of('session-owner', 1) !== undefined)
  await drafts.dispose()
})

test('卸载立即停止接新写入，排空此前已排队的写入；重复卸载共享同一次收场', async () => {
  const table = memoryRowTable()
  const drafts = createDraftPersister({ warn: () => undefined }, table)
  const queued = encodeDraftRecord('session-drain', 1, fiveSlotDraftOf('session-drain').draft, 1_000)
  const writing = drafts.put(queued)
  const stopping = drafts.dispose()
  assert.equal(drafts.dispose(), stopping, '并发卸载共享同一次排空')
  await assert.rejects(() => drafts.put(encodeDraftRecord('session-drain', 2, fiveSlotDraftOf('session-drain').draft, 2_000)), /disposed/, '卸载后不再接新写入')
  await Promise.all([writing, stopping])
  assert.ok(table.rows.has(draftRowKeyOf('session-drain', 1)), '卸载前已排队的保存随排空落地')
  assert.equal(table.rows.has(draftRowKeyOf('session-drain', 2)), false, '卸载后的新写入不落地')
  await drafts.dispose()
})

test('坏草稿行的告警与拒绝不泄漏原会话、原行键或载荷内容', async () => {
  const warns: string[] = []
  const table = memoryRowTable()
  const drafts = createDraftPersister({ warn: message => warns.push(message) }, table)
  const record = encodeDraftRecord('session-secret', 1, fiveSlotDraftOf('session-secret').draft, 1_000)
  // 直接铺两行坏行：载荷跨字段损坏的行、键与载荷身份错位的行。
  table.rows.set(draftRowKeyOf('session-secret', 1), {
    format: 'yootun-weixin-video.operations',
    version: 1,
    payload: JSON.stringify({ ...record, nextOrdinal: 0 }),
  })
  table.rows.set(draftRowKeyOf('session-elsewhere', 1), {
    format: 'yootun-weixin-video.operations',
    version: 1,
    payload: JSON.stringify(record),
  })
  const summary = await drafts.load()
  assert.deepEqual(summary, { loaded: 0, displaced: 2 })
  assert.ok(warns.length >= 2, '两行坏行都应告警')
  for (const message of warns) {
    assert.equal(message.includes('session-secret'), false, '告警不得泄漏原会话 id')
    assert.equal(message.includes('draft:'), false, '告警不得泄漏派生行键')
    assert.equal(message.includes(record.draftId), false, '告警不得泄漏载荷内容')
  }
  // 占据坏行的写入拒绝同样不泄漏。
  try {
    await drafts.put(encodeDraftRecord('session-secret', 1, fiveSlotDraftOf('session-secret').draft, 9_000))
    assert.fail('坏行上的写入必须被拒绝')
  } catch (error: unknown) {
    assert.ok(error instanceof Error)
    assert.match(error.message, /kept unwritable/)
    assert.equal(error.message.includes('session-secret'), false, '拒绝错误不得泄漏原会话 id')
    assert.equal(error.message.includes('draft:'), false, '拒绝错误不得泄漏行键')
  }
  await drafts.dispose()
})

test('坏操作行的告警只报稳定摘要：不可解析、校验失败与键错位行不泄漏会话、原键与未核实操作 ID', async () => {
  const root = await mkdtemp(join(tmpdir(), 'weixin-video-json-'))
  const leaseHome = await mkdtemp(join(tmpdir(), 'weixin-video-json-lease-'))
  const session = 'session-warning-secret'
  const first = await mountJsonDomain(root, leaseHome)
  let displacedPayload: string
  try {
    // 健康行对照：健康草稿行与原键健康操作行照常加载，坏行隔离不牵连。
    await first.opened.draftPersister.put(encodeDraftRecord('session-warning-healthy', 1, fiveSlotDraftOf('session-warning-healthy').draft, 1_000))
    const store = new OperationStore({ persister: first.opened.persister, recordTtlMs: 3_600_000, maxRecordsPerSession: 8 })
    const claimed = await store.begin(beginInputOf())
    assert.ok(claimed.ok)
    // 错位行载荷：健康操作记录的意图 id 换成未核实标记后复制到草稿行键上，
    // 行键与载荷意图必然不一致；原键健康行留在原位。
    displacedPayload = JSON.stringify({ ...(claimed.ok ? claimed.record : {}), operationId: 'unverified-operation-label' })
    await store.dispose()
    await first.finish()
  } finally {
    await rm(leaseHome, { recursive: true, force: true }).catch(() => undefined)
  }
  const invalidDraft = encodeDraftRecord(session, 2, fiveSlotDraftOf(session).draft, 1_000)
  const invalidPayload = JSON.stringify({ ...JSON.parse(JSON.stringify(invalidDraft)) as DraftRecord, phase: 'invalid' })
  // 三行坏行直接铺上介质，全部落在草稿行键上：不可解析载荷、带操作业务成分
  // 的校验失败载荷、行键与载荷意图错位的操作载荷。
  const rows: readonly (readonly [string, string])[] = [
    [draftRowKeyOf(session, 1), '{'],
    [draftRowKeyOf(session, 2), invalidPayload],
    [draftRowKeyOf(session, 3), displacedPayload],
  ]
  for (const [key, payload] of rows) {
    await writeFile(jsonRowFile(root, key), JSON.stringify({ format: 'yootun-weixin-video.operations', version: 1, payload }))
  }
  const frozen = await Promise.all(rows.map(async ([key]) => readFile(jsonRowFile(root, key), 'utf8')))

  const warns: string[] = []
  const second = await mountJsonDomain(root, leaseHome)
  try {
    Object.defineProperty(second.ctx, 'logger', { value: { warn: (message: string) => warns.push(message) } })
    // 生产读入入口：操作面逐行解析坏行时告警。
    const records = await second.opened.persister.loadAll()
    assert.equal(records.length, 1, '原键健康操作行照常加载')
    assert.equal(warns.length, 3, '三行坏行各告警一次')
    for (const message of warns) {
      assert.equal(message.includes(session), false, '告警不得泄漏原会话 id')
      assert.equal(message.includes('draft:'), false, '告警不得泄漏派生行键')
      assert.equal(message.includes('unverified-operation-label'), false, '告警不得泄漏载荷声称的未核实操作 ID')
      assert.equal(message.includes(invalidDraft.draftId), false, '告警不得泄漏载荷内容')
      assert.equal(message.includes('Unexpected'), false, '告警不得携带解析错误原文')
      assert.match(message, /operation row [0-9a-f]{16} /, '告警只带稳定匿名行摘要')
    }
    for (const category of ['unparsable payload', 'failed payload validation', 'misattributed']) {
      assert.equal(warns.filter(message => message.includes(category)).length, 1, `类别「${category}」恰好一条`)
    }
    // 摘要逐行可区分：不同坏行的摘要互不相同，且重复读入逐字相同。
    const digests = warns.map(message => /operation row ([0-9a-f]{16}) /.exec(message)?.[1])
    assert.equal(new Set(digests).size, 3, '三行坏行的摘要互不相同')
    const stable = [...warns]
    warns.length = 0
    await second.opened.persister.loadAll()
    assert.deepEqual(warns, stable, '同一介质重复读入的告警逐字稳定')
    // 稿号与确认键墓碑照常上报：键和稿号防重不被坏行阻断，也不采信未核实的稿 id。
    const isolated = second.opened.persister.isolatedDrafts?.() ?? []
    assert.equal(isolated.length, 2, '两行能核实稿身份的坏行各建一条稿号墓碑')
    assert.ok(isolated.some(draft => draft.generation === 2 && draft.revision === 1 && draft.draftId === invalidDraft.draftId), '校验失败行的稿号墓碑可核实')
    assert.ok(isolated.some(draft => draft.generation === 1 && draft.revision === 1 && draft.draftId === undefined), '错位行的稿号墓碑不带未核实稿 id')
    const keys = second.opened.persister.isolatedMessageKeys?.() ?? []
    assert.deepEqual(keys, [{ sessionId: 'session', generation: 1, confirmationMessageKey: 'message' }], '错位行的确认键墓碑照常上报')
    // 草稿面：坏操作行不进草稿正本，健康草稿行不受牵连。
    const summary = await second.opened.draftPersister.load()
    assert.deepEqual(summary, { loaded: 1, displaced: 0 })
    assert.ok(second.opened.draftPersister.of('session-warning-healthy', 1) !== undefined)
    // 坏行原载荷逐字节保留。
    for (const [index, [key]] of rows.entries()) {
      assert.equal(await readFile(jsonRowFile(root, key), 'utf8'), frozen[index], '坏行原载荷逐字节保留')
    }
  } finally {
    await second.finish()
    await rm(root, { recursive: true, force: true })
    await rm(leaseHome, { recursive: true, force: true })
  }
})

test('行信封损坏时域打开整体失败且释放写主凭据', async () => {
  const root = await mkdtemp(join(tmpdir(), 'weixin-video-json-'))
  const leaseHome = await mkdtemp(join(tmpdir(), 'weixin-video-json-lease-'))
  const first = await mountJsonDomain(root, leaseHome)
  const key = draftRowKeyOf('session-envelope', 1)
  try {
    await first.opened.draftPersister.put(encodeDraftRecord('session-envelope', 1, fiveSlotDraftOf('session-envelope').draft, 1_000))
    await first.finish()
  } finally {
    await rm(leaseHome, { recursive: true, force: true }).catch(() => undefined)
  }
  await writeFile(jsonRowFile(root, key), JSON.stringify({ unexpected: true }))
  const second = new Context()
  await second.plugin(Storage)
  const backend = new JsonFileBackend(root)
  second.effect(() => second.storage.backend.register('json-file', backend))
  const facility = new DomainFacility(second, { backend: 'json-file' })
  second.effect(() => {
    const unmount = second.storage.mount('domain', facility)
    second.provide('storageDomain', facility)
    return async () => {
      await facility.closeAll()
      unmount()
    }
  })
  await assert.rejects(() => openOperationPersister(second, { leaseHome }), /does not match its schema/)
  await second.fiber.dispose()
  // 失败路径已释放凭据：同一目录可以直接再次取得。
  const lease = new OperationWriterLease(leaseHome)
  await lease.acquire()
  await lease.release()
  await rm(root, { recursive: true, force: true })
  await rm(leaseHome, { recursive: true, force: true })
})

/** 根服务草稿面集成夹具的会话 id 与主绑定聊天键。 */
const OPS_DRAFT_SESSION = 'session-ops-draft'
const OPS_DRAFT_CHAT = brandString<ImChatKey>('weixin:bot|ops-chat')

/** 根服务草稿面集成夹具的会话记录；归属材料按它固化。 */
function opsDraftSessionRecordOf(options: { generation?: number; owner?: string } = {}): ImSessionRecord {
  return {
    sessionId: brandString<SessionId>(OPS_DRAFT_SESSION),
    key: `conversation:${OPS_DRAFT_CHAT}`,
    owner: options.owner ?? 'owner-a',
    composition: { agentPreset: 'yootun-weixin-video', cwd: '/workspace', provider: 'mock', model: 'mock' },
    bindings: [{ chat: OPS_DRAFT_CHAT, writable: true, home: true }],
    generation: options.generation ?? 1,
    createdAt: 1,
    lastActiveAt: 1,
  }
}

/** 建一个接入给定草稿持久化面的根服务；会话身份面可整体替换，介质行可跨实例共享。 */
async function opsDraftFixtureOf(options: { settle?: () => Promise<void>; rows?: Map<string, OperationEnvelope> } = {}): Promise<{
  ops: WeixinVideoOps
  table: ReturnType<typeof memoryRowTable>
  drafts: DraftBook
  setSession(record: ImSessionRecord | undefined): void
  cleanup(): Promise<void>
}> {
  const rows = options.rows ?? new Map<string, OperationEnvelope>()
  const table: ReturnType<typeof memoryRowTable> = {
    rows,
    entries: () => rows.entries(),
    get: key => rows.get(key),
    put: async (key, value) => { rows.set(key, value) },
    delete: async key => rows.delete(key),
  }
  const draftPersister = createDraftPersister({ warn: () => undefined }, table)
  let sessionRecord: ImSessionRecord | undefined = opsDraftSessionRecordOf()
  const deliveryHost: DeliveryHost = {
    im: {
      send: async () => ({ status: 'confirmed' }),
      sessions: { of: () => sessionRecord },
    },
  }
  const ops = new WeixinVideoOps(deliveryHost, {
    draftPersister,
    recordTtlMs: 3_600_000,
    maxRecordsPerSession: 8,
    agentPreset: 'yootun-weixin-video',
    ...(options.settle === undefined ? {} : { settle: options.settle }),
  })
  ops.provideFaces({ sessionRecordOf: () => sessionRecord })
  return {
    ops,
    table,
    drafts: ops.drafts,
    setSession: record => { sessionRecord = record },
    cleanup: async () => { await ops.dispose() },
  }
}

test('根服务草稿面：保存后重开经运行时端口恢复原稿且展示资格撤销', async () => {
  const fixture = await opsDraftFixtureOf()
  try {
    const runtime = fixture.ops.draftRuntime
    assert.ok(runtime !== undefined, '接入草稿持久化面后运行时端口可用')
    if (runtime === undefined) return
    fixture.drafts.of(OPS_DRAFT_SESSION)
    fixture.drafts.assignOrdinals(OPS_DRAFT_SESSION, ['1.1', '2.1'])
    const saved = await runtime.save(OPS_DRAFT_SESSION)
    assert.ok(saved.ok, `保存应成功：${JSON.stringify(saved)}`)
    if (!saved.ok) return
    const savedRevision = saved.revision
    const savedDraftId = saved.draftId
    // 重启：新根服务实例接同一介质行重开。
    const reopened = await opsDraftFixtureOf({ rows: fixture.table.rows })
    try {
      const reopenRuntime = reopened.ops.draftRuntime
      assert.ok(reopenRuntime !== undefined)
      if (reopenRuntime === undefined) return
      await reopened.ops.load()
      await reopenRuntime.load()
      const restored = await reopenRuntime.restore(OPS_DRAFT_SESSION, jsonRestorePorts())
      assert.ok(restored.ok, `重开后恢复应成功：${JSON.stringify(restored)}`)
      if (!restored.ok) return
      assert.equal(restored.draft.draftId, savedDraftId, '重启后保留原稿身份')
      assert.equal(restored.draft.revision, savedRevision, '重启后保留原内容版本')
      assert.equal(restored.draft.shownRevision, undefined, '恢复不复活展示资格')
      assert.ok(restored.draft.ordinals.has('1.1'), '展示号域恢复')
      assert.ok(restored.draft.ordinals.has('2.1'), '全部展示号恢复')
      // 恢复后重新保存携带完整归属证据。
      const resaved = await reopenRuntime.save(OPS_DRAFT_SESSION)
      assert.ok(resaved.ok && resaved.revision === savedRevision)
      const raw = reopened.table.rows.get(draftRowKeyOf(OPS_DRAFT_SESSION, 1))?.payload
      const record = JSON.parse(raw ?? '{}') as DraftRecord
      assert.equal(record.homeChat, 'weixin:bot|ops-chat', '恢复后的保存带当前会话主聊天')
      assert.deepEqual(record.ownership, sessionOwnershipOf(opsDraftSessionRecordOf()), '恢复后的保存带当前会话固化归属')
    } finally {
      await reopened.cleanup()
    }
  } finally {
    await fixture.cleanup()
  }
})

test('根服务卸载：挂起草稿写入先落地，关域收场尾段随后执行', async () => {
  const events: string[] = []
  const table = memoryRowTable()
  const draftPersister = createDraftPersister({ warn: () => undefined }, table)
  const originalPut = draftPersister.put.bind(draftPersister)
  let release: (() => void) | undefined
  const gate = new Promise<void>(resolve => { release = resolve })
  draftPersister.put = async record => {
    await gate
    await originalPut(record)
    events.push('written')
  }
  let sessionRecord: ImSessionRecord | undefined = opsDraftSessionRecordOf()
  const deliveryHost: DeliveryHost = {
    im: { send: async () => ({ status: 'confirmed' }), sessions: { of: () => sessionRecord } },
  }
  const ops = new WeixinVideoOps(deliveryHost, {
    draftPersister,
    recordTtlMs: 3_600_000,
    maxRecordsPerSession: 8,
    agentPreset: 'yootun-weixin-video',
    settle: async () => { events.push('settle') },
  })
  ops.provideFaces({ sessionRecordOf: () => sessionRecord })
  const runtime = ops.draftRuntime
  assert.ok(runtime !== undefined)
  if (runtime === undefined) return
  ops.drafts.of(OPS_DRAFT_SESSION)
  ops.drafts.assignOrdinals(OPS_DRAFT_SESSION, ['1.1'])
  const saving = runtime.save(OPS_DRAFT_SESSION)
  const draining = ops.dispose()
  release?.()
  await Promise.all([saving, draining])
  assert.deepEqual(events, ['written', 'settle'], '挂起草稿写入先落地，关域收场随后')
  assert.ok(table.rows.has(draftRowKeyOf(OPS_DRAFT_SESSION, 1)), '挂起保存已随排空落地')
})

test('重置会话清除当前代次的持久化草稿行并作废后续恢复', async () => {
  const fixture = await opsDraftFixtureOf()
  try {
    const runtime = fixture.ops.draftRuntime
    assert.ok(runtime !== undefined)
    if (runtime === undefined) return
    fixture.drafts.of(OPS_DRAFT_SESSION)
    fixture.drafts.assignOrdinals(OPS_DRAFT_SESSION, ['1.1'])
    assert.ok((await runtime.save(OPS_DRAFT_SESSION)).ok)
    assert.ok(fixture.table.rows.has(draftRowKeyOf(OPS_DRAFT_SESSION, 1)), '重置前行已在介质')
    fixture.ops.resetSession(OPS_DRAFT_SESSION, 1)
    // 恢复作废即时生效：重置后的恢复不复活旧稿。
    const again = await runtime.restore(OPS_DRAFT_SESSION, jsonRestorePorts())
    assert.equal(again.ok, false, '重置后恢复作废')
    if (!again.ok) assert.equal(again.reason, 'superseded')
    // 持久化行的清除异步收场：等到行消失为止。
    for (let round = 0; round < 50 && fixture.table.rows.has(draftRowKeyOf(OPS_DRAFT_SESSION, 1)); round += 1) {
      await settle()
    }
    assert.equal(fixture.table.rows.has(draftRowKeyOf(OPS_DRAFT_SESSION, 1)), false, '重置后持久化行已清除')
    assert.equal(fixture.drafts.of(OPS_DRAFT_SESSION).ordinals.size, 0, '内存草稿已重置')
  } finally {
    await fixture.cleanup()
  }
})

test('无草稿持久化面的根服务保持现状：运行时端口缺席且重置不受影响', async () => {
  let sessionRecord: ImSessionRecord | undefined = opsDraftSessionRecordOf()
  const deliveryHost: DeliveryHost = {
    im: { send: async () => ({ status: 'confirmed' }), sessions: { of: () => sessionRecord } },
  }
  const ops = new WeixinVideoOps(deliveryHost, { recordTtlMs: 3_600_000, maxRecordsPerSession: 8 })
  ops.provideFaces({ sessionRecordOf: () => sessionRecord })
  assert.equal(ops.draftRuntime, undefined, '未接入草稿面时运行时端口缺席')
  assert.doesNotThrow(() => ops.resetSession(OPS_DRAFT_SESSION, 1), '无草稿面的重置保持现状')
  await ops.dispose()
})

test('草稿面读入失败不阻断根服务读入，运行时端口按存储故障拒绝', async () => {
  const table = memoryRowTable()
  const draftPersister = createDraftPersister({ warn: () => undefined }, table)
  draftPersister.load = async () => { throw new Error('domain unreadable') }
  let sessionRecord: ImSessionRecord | undefined = opsDraftSessionRecordOf()
  const deliveryHost: DeliveryHost = {
    im: { send: async () => ({ status: 'confirmed' }), sessions: { of: () => sessionRecord } },
  }
  const ops = new WeixinVideoOps(deliveryHost, {
    draftPersister,
    recordTtlMs: 3_600_000,
    maxRecordsPerSession: 8,
    agentPreset: 'yootun-weixin-video',
  })
  ops.provideFaces({ sessionRecordOf: () => sessionRecord })
  try {
    const summary = await ops.load()
    assert.deepEqual(summary, { loaded: 0, isolated: 0 }, '草稿故障不影响操作账本读入')
    assert.equal(ops.ready, true, '草稿非付费事实，读入失败不停止创建')
    const runtime = ops.draftRuntime
    assert.ok(runtime !== undefined)
    if (runtime === undefined) return
    const restored = await runtime.restore(OPS_DRAFT_SESSION, jsonRestorePorts())
    assert.equal(restored.ok, false, '读入失败后不恢复')
    if (!restored.ok) assert.equal(restored.reason, 'storage')
  } finally {
    await ops.dispose()
  }
})

test('终局清扫后的防重摘要跨域重开同口径：同稿被拦、另一稿与拒绝修正放行、旧键不可移用、摘要载荷最小', async () => {
  let now = 1_000_000
  const domain = new SyntheticOperationDomain()
  const home = await mkdtemp(join(tmpdir(), 'weixin-video-tombstone-'))
  const ctx = new Context()
  provideSyntheticDomain(ctx, domain)
  const opened = await openOperationPersister(ctx, { leaseHome: home })
  const first = new OperationStore({ persister: opened.persister, recordTtlMs: 1_000, maxRecordsPerSession: 16, now: () => now })
  // 已受理取得终态的记录：清扫后同稿同版的再确认不得重新登记付费意图。
  const accepted = await first.begin(beginInputOf(2, 'msg-accepted', undefined, 'draft-a'))
  assert.ok(accepted.ok && accepted.reused === false)
  if (!accepted.ok) throw new Error('unreachable')
  let phase: OperationRecord['phase'] = 'claimed'
  for (const next of ['uploading', 'prepared', 'dispatching', 'accepted'] as const) {
    const moved = await first.mutate(accepted.record.operationId, [phase], item => ({
      ...item,
      phase: next,
      ...(next === 'accepted' ? { taskId: 'task-1' } : {}),
    }))
    assert.ok(moved.ok, `transition to ${next} must persist`)
    phase = next
  }
  const settled = await first.mutate(accepted.record.operationId, ['accepted'], item => ({
    ...item,
    wait: { ...item.wait, status: 'terminal' as const, terminal: { status: 'succeeded' as const } },
  }))
  assert.ok(settled.ok)
  // 明确拒绝的记录：清扫后允许同稿同版新消息修正。
  const refused = await first.begin(beginInputOf(2, 'msg-refused', undefined, 'draft-b'))
  assert.ok(refused.ok && refused.reused === false)
  if (!refused.ok) throw new Error('unreachable')
  await first.mutate(refused.record.operationId, ['claimed'], item => ({ ...item, phase: 'rejected', stopReason: 'user_refused' }))
  now += 2_000
  assert.equal(await first.sweep(), 2)
  first.dispose()
  // 摘要行独立于操作行键域：受理终局留稿摘要与键摘要各一行，拒绝只留键摘要；行与载荷都不含明文身份。
  const operationRows = [...domain.rows.keys()].filter(key => /^[0-9a-f-]{36}$/u.test(key))
  assert.equal(operationRows.length, 0, '终局记录已从介质删除')
  const tombstoneKeys = [...domain.rows.keys()].filter(key => key.startsWith('tombstone:'))
  assert.equal(tombstoneKeys.length, 3)
  for (const key of tombstoneKeys) {
    const payloadText = domain.rows.get(key)?.payload ?? ''
    assert.equal(payloadText.includes('"session"'), false, '摘要行不得含明文会话 id')
    assert.equal(payloadText.includes('"draft-a"') || payloadText.includes('"draft-b"'), false, '摘要行不得含明文稿号')
    assert.equal(payloadText.includes('"msg-accepted"') || payloadText.includes('"msg-refused"'), false, '摘要行不得含明文确认键')
    const payload = JSON.parse(payloadText) as OperationTombstone
    // 行键与载荷材料一致：每个摘要行都能由生产派生函数寻址，挪位行不冒充健康行。
    assert.equal(tombstoneRowKeyOf(payload), key)
    assert.equal(payload.sessionDigest, payloadDigestOf('session'))
    assert.equal(payload.generation, 1)
    for (const field of ['sessionId', 'confirmationMessageKey', 'draftId', 'spec', 'ownership', 'idempotencyKey', 'replay', 'retainedUntil'] as const) {
      assert.equal(field in payload, false, `摘要行不得保留 ${field}`)
    }
  }
  const acceptedRows = tombstoneKeys.map(key => JSON.parse(domain.rows.get(key)?.payload ?? '{}') as OperationTombstone).filter(payload => payload.scope === 'accepted-draft')
  assert.equal(acceptedRows.length, 1)
  assert.equal(acceptedRows[0]?.revision, 2)
  assert.equal(acceptedRows[0]?.draftDigest, payloadDigestOf('draft-a'), '稿身份按摘要派生')
  const keyDigests = tombstoneKeys.map(key => JSON.parse(domain.rows.get(key)?.payload ?? '{}') as OperationTombstone).filter(payload => payload.scope === 'message-key').map(payload => payload.keyDigest).sort()
  assert.deepEqual(keyDigests, [payloadDigestOf('msg-accepted'), payloadDigestOf('msg-refused')].sort(), '两类终局记录的确认键各留键摘要')
  await opened.domain.close()
  await opened.lease.release()

  const reopened = new Context()
  provideSyntheticDomain(reopened, domain)
  const second = await openOperationPersister(reopened, { leaseHome: home })
  try {
    const store = new OperationStore({ persister: second.persister, recordTtlMs: 1_000, maxRecordsPerSession: 16, now: () => now })
    const summary = await store.load()
    assert.equal(summary.loaded, 0)
    // 受理终局同稿同版被拦；旧键不可移给另一稿或另一版本（键检查先于新稿登记，
    // 避免撞上同稿号的开放意图复用分支）。
    const sameDraftAgain = await store.begin(beginInputOf(2, 'msg-again', undefined, 'draft-a'))
    assert.ok(!sameDraftAgain.ok, '重开后受理终局同稿同版不得重新登记')
    const keyMovedToDraft = await store.begin(beginInputOf(2, 'msg-accepted', undefined, 'draft-c'))
    assert.ok(!keyMovedToDraft.ok, '重开后受理旧确认键不得移给另一稿')
    const refusedKeyMoved = await store.begin(beginInputOf(2, 'msg-refused', undefined, 'draft-c'))
    assert.ok(!refusedKeyMoved.ok, '重开后拒绝旧确认键不得移给另一稿')
    const keyMovedToRevision = await store.begin(beginInputOf(3, 'msg-accepted', undefined, 'draft-a'))
    assert.ok(!keyMovedToRevision.ok, '重开后受理旧确认键不得移给另一版本')
    // 明确不同稿的同版新消息与拒绝修正放行。
    const otherDraft = await store.begin(beginInputOf(2, 'msg-other', undefined, 'draft-c'))
    assert.ok(otherDraft.ok && otherDraft.reused === false, '重开后另一稿照常登记')
    const corrected = await store.begin(beginInputOf(2, 'msg-fix', undefined, 'draft-b'))
    assert.ok(corrected.ok && corrected.reused === false, '重开后拒绝修正放行')
    // 重开后再推进时刻并重复清扫：摘要防重不解除，摘要行不随清扫删除；
    // 新登记的未决记录按保留期归档，不入摘要。
    now += 100_000
    assert.equal(await store.sweep(), 2)
    assert.equal([...domain.rows.keys()].filter(key => key.startsWith('tombstone:')).length, 3)
    const stillBlocked = await store.begin(beginInputOf(2, 'msg-still', undefined, 'draft-a'))
    assert.ok(!stillBlocked.ok, '重开、时间推进与重复清扫都不得解除受理终局同稿防重')
    store.dispose()
  } finally {
    await second.domain.close()
    await second.lease.release()
    await rm(home, { recursive: true, force: true })
  }
})

test('摘要行按派生行键与载荷核对：健康行读回防重，挪位、损坏与旧明文行隔离上报', async () => {
  const domain = new SyntheticOperationDomain()
  const ctx = new Context()
  provideSyntheticDomain(ctx, domain)
  const warnings: string[] = []
  Object.defineProperty(ctx, 'logger', { value: { warn: (message: string) => warnings.push(message) } })
  const home = await mkdtemp(join(tmpdir(), 'weixin-video-tombstone-row-'))
  const opened = await openOperationPersister(ctx, { leaseHome: home })
  try {
    const envelopeOf = (tombstone: OperationTombstone): OperationEnvelope => ({
      format: 'yootun-weixin-video.operations',
      version: 1,
      payload: JSON.stringify(tombstone),
    })
    const accepted: OperationTombstone = {
      schemaVersion: 1,
      kind: 'yootun-weixin-video.tombstone',
      scope: 'accepted-draft',
      sessionDigest: payloadDigestOf('session'),
      generation: 1,
      revision: 2,
      draftDigest: payloadDigestOf('draft-a'),
      sweptAt: 1,
    }
    const consumed: OperationTombstone = {
      schemaVersion: 1,
      kind: 'yootun-weixin-video.tombstone',
      scope: 'message-key',
      sessionDigest: payloadDigestOf('session'),
      generation: 1,
      keyDigest: payloadDigestOf('msg-1'),
      sweptAt: 1,
    }
    // 健康摘要行经 putTombstone 落盘后按派生行键读回；载荷无明文身份可上报。
    await opened.persister.putTombstone?.(accepted)
    await opened.persister.putTombstone?.(consumed)
    // 挪位行：健康载荷落到别的键上。坏载荷行：判别标识对但材料损坏。
    // 旧明文摘要行：上一轮临时格式，从未发布，不迁移——按坏行口径保守上报身份。
    domain.rows.set('displaced-row', envelopeOf(consumed))
    domain.rows.set('corrupt-tombstone', {
      format: 'yootun-weixin-video.operations',
      version: 1,
      payload: JSON.stringify({ schemaVersion: 1, kind: 'yootun-weixin-video.tombstone', scope: 'message-key', sessionDigest: 'not-a-digest', generation: 1, keyDigest: payloadDigestOf('msg-2'), sweptAt: 1 }),
    })
    domain.rows.set('legacy-tombstone', {
      format: 'yootun-weixin-video.operations',
      version: 1,
      payload: JSON.stringify({ schemaVersion: 1, kind: 'yootun-weixin-video.tombstone', sessionId: 'legacy-session', generation: 1, revision: 2, draftId: 'legacy-draft', confirmationMessageKey: 'legacy-key', accepted: true, sweptAt: 1, retainedUntil: 2 }),
    })
    const records = await opened.persister.loadAll()
    assert.equal(records.length, 0)
    // 健康两行读回防重；挪位与坏载荷行不读回、不冒充健康行。
    const tombstones = await opened.persister.loadTombstones?.() ?? []
    assert.deepEqual(tombstones, [accepted, consumed])
    assert.equal(warnings.filter(message => message.includes('tombstone')).length, 3, '挪位、坏载荷与旧明文的摘要行各告警一次')
    assert.equal(warnings.filter(message => message.includes('misattributed')).length, 1, '挪位行按行键与载荷不一致单独说明')
    // 隔离告警只带行键摘要，不落明文身份。
    for (const message of warnings) {
      assert.equal(message.includes('legacy-session') || message.includes('legacy-key') || message.includes('legacy-draft'), false, '隔离告警不得携带明文身份')
    }
    // 新格式摘要行无明文身份可上报；旧明文摘要行按坏行口径保守上报身份，防重不回退。
    assert.deepEqual(opened.persister.isolatedDrafts?.() ?? [], [{ sessionId: 'legacy-session', generation: 1, revision: 2, draftId: 'legacy-draft' }])
    assert.deepEqual(opened.persister.isolatedMessageKeys?.() ?? [], [{ sessionId: 'legacy-session', generation: 1, confirmationMessageKey: 'legacy-key' }])
    // 三把坏行都落在非摘要键域的键上：无法以实际行键锚定摘要材料，不上报坏行键。
    assert.deepEqual(opened.persister.isolatedTombstoneKeys?.() ?? [], [])
    // 摘要治理不覆盖、不删除任何介质行：全部原行保留待人工处置。
    assert.equal(domain.rows.has('displaced-row'), true)
    assert.equal(domain.rows.has('corrupt-tombstone'), true)
    assert.equal(domain.rows.has('legacy-tombstone'), true)
  } finally {
    await opened.domain.close()
    await opened.lease.release()
    await rm(home, { recursive: true, force: true })
  }
})

test('坏摘要行重开按实际行键防重：损坏与不可解析拦同材料，挪位行按落键拦，清扫不覆盖原行', async () => {
  const root = await mkdtemp(join(tmpdir(), 'weixin-video-json-'))
  const leaseHome = await mkdtemp(join(tmpdir(), 'weixin-video-json-lease-'))
  const envelopeOf = (payload: string): OperationEnvelope => ({ format: 'yootun-weixin-video.operations', version: 1, payload })
  const consumed: OperationTombstone = { schemaVersion: 1, kind: 'yootun-weixin-video.tombstone', scope: 'message-key', sessionDigest: payloadDigestOf('session-bad'), generation: 1, keyDigest: payloadDigestOf('msg-1'), sweptAt: 5_000 }
  const accepted: OperationTombstone = { schemaVersion: 1, kind: 'yootun-weixin-video.tombstone', scope: 'accepted-draft', sessionDigest: payloadDigestOf('session-bad'), generation: 1, revision: 2, draftDigest: payloadDigestOf('draft-a'), sweptAt: 5_000 }
  const consumedRowKey = tombstoneRowKeyOf(consumed)
  const acceptedRowKey = tombstoneRowKeyOf(accepted)
  // 挪位行：健康载荷（材料 msg-2）落到 msg-3 材料的派生键上。
  const misplaced: OperationTombstone = { schemaVersion: 1, kind: 'yootun-weixin-video.tombstone', scope: 'message-key', sessionDigest: payloadDigestOf('session-bad'), generation: 1, keyDigest: payloadDigestOf('msg-2'), sweptAt: 5_000 }
  const misplacedTarget = tombstoneRowKeyOf({ ...misplaced, keyDigest: payloadDigestOf('msg-3') })
  // 遗留活记录：与两条坏行同材料，经独立账本推进到受理终态后直接写入介质——
  // 该组合只能来自此前进程的遗留，不得经本次 begin 重建。
  const stale = await (async () => {
    const scratch = new OperationStore({ recordTtlMs: 3_600_000, maxRecordsPerSession: 8 })
    const opened = await scratch.begin({ ...beginInputOf(2, 'msg-1'), sessionId: 'session-bad', draftId: 'draft-a' })
    assert.ok(opened.ok)
    if (!opened.ok) throw new Error('unreachable')
    let phase: OperationRecord['phase'] = 'claimed'
    for (const next of ['uploading', 'prepared', 'dispatching', 'accepted'] as const) {
      const moved = await scratch.mutate(opened.record.operationId, [phase], item => ({ ...item, phase: next, ...(next === 'accepted' ? { taskId: 'task-1' } : {}) }))
      assert.ok(moved.ok, `transition to ${next} must persist`)
      phase = next
    }
    const settled = await scratch.mutate(opened.record.operationId, ['accepted'], item => ({ ...item, wait: { ...item.wait, status: 'terminal' as const, terminal: { status: 'succeeded' as const } } }))
    assert.ok(settled.ok)
    const record = settled.record
    scratch.dispose()
    return { ...structuredClone(record), createdAt: 1_000_000, updatedAt: 1_000_000 }
  })()
  const first = await mountJsonDomain(root, leaseHome)
  try {
    await first.opened.persister.putTombstone?.(consumed)
    await first.opened.persister.putTombstone?.(accepted)
    await first.finish()
  } finally {
    await rm(leaseHome, { recursive: true, force: true }).catch(() => undefined)
  }
  // 关域后破坏介质：一行 sweptAt 损坏（可解析但校验失败），一行载荷不可解析；
  // 挪位行与遗留活记录行直接落盘。
  await writeFile(jsonRowFile(root, consumedRowKey), JSON.stringify(envelopeOf(JSON.stringify({ ...consumed, sweptAt: 'bad' }))))
  await writeFile(jsonRowFile(root, acceptedRowKey), JSON.stringify(envelopeOf('{')))
  await writeFile(jsonRowFile(root, misplacedTarget), JSON.stringify(envelopeOf(JSON.stringify(misplaced))))
  await writeFile(jsonRowFile(root, stale.operationId), JSON.stringify(envelopeOf(JSON.stringify(stale))))
  const frozen = new Map<string, string>()
  for (const key of [consumedRowKey, acceptedRowKey, misplacedTarget]) {
    frozen.set(key, await readFile(jsonRowFile(root, key), 'utf8'))
  }

  const second = await mountJsonDomain(root, leaseHome)
  try {
    let now = 1_000_000
    const store = new OperationStore({ persister: second.opened.persister, recordTtlMs: 1_000, maxRecordsPerSession: 8, now: () => now })
    const summary = await store.load()
    assert.equal(summary.loaded, 1, '遗留活记录照常读入')
    // 持久化面按实际行键上报三把坏摘要行键；损坏或挪位载荷声称的身份不进入上报。
    const badKeys = [...(second.opened.persister.isolatedTombstoneKeys?.() ?? [])].sort()
    assert.deepEqual(badKeys, [consumedRowKey, acceptedRowKey, misplacedTarget].sort())
    // sweptAt 损坏：旧确认键不得换稿或换版重复用。
    const keyMoved = await store.begin({ ...beginInputOf(2, 'msg-1'), sessionId: 'session-bad', draftId: 'draft-b' })
    assert.ok(!keyMoved.ok, 'sweptAt 损坏的坏键行拦住旧确认键换稿')
    const keyOtherRevision = await store.begin({ ...beginInputOf(3, 'msg-1'), sessionId: 'session-bad', draftId: 'draft-b' })
    assert.ok(!keyOtherRevision.ok, '坏键行拦住旧确认键换版')
    // 载荷不可解析：同稿同版不得重新登记。
    const sameDraft = await store.begin({ ...beginInputOf(2, 'msg-9'), sessionId: 'session-bad', draftId: 'draft-a' })
    assert.ok(!sameDraft.ok, '载荷不可解析的坏稿行拦住同稿同版重新登记')
    // 无稿号确认放行：精确匹配不扩大。版本避开遗留记录，且先放行并立即明确拒
    // 绝，避免无稿号开放意图与后续确认产生保守复用。
    const withoutDraft = await store.begin({ ...beginInputOf(5, 'msg-9'), sessionId: 'session-bad' })
    assert.ok(withoutDraft.ok && withoutDraft.reused === false, '无稿号确认不受带稿号坏行键影响')
    if (!withoutDraft.ok) throw new Error('unreachable')
    const refused = await store.mutate(withoutDraft.record.operationId, ['claimed'], item => ({ ...item, phase: 'rejected', stopReason: 'user_refused' }))
    assert.ok(refused.ok)
    // 挪位行按落键材料拦：msg-3 材料被拦，载荷声称的 msg-2 材料不被采信。
    const landedKey = await store.begin({ ...beginInputOf(2, 'msg-3'), sessionId: 'session-bad', draftId: 'draft-c' })
    assert.ok(!landedKey.ok, '挪位行按实际落键材料拦截')
    const claimedKey = await store.begin({ ...beginInputOf(2, 'msg-2'), sessionId: 'session-bad', draftId: 'draft-d' })
    assert.ok(claimedKey.ok && claimedKey.reused === false, '挪位载荷声称的材料不被采信')
    // 无关会话放行：精确匹配不扩大。
    const otherSession = await store.begin({ ...beginInputOf(2, 'msg-1'), sessionId: 'session-good', draftId: 'draft-a' })
    assert.ok(otherSession.ok && otherSession.reused === false, '无关会话不受坏行键影响')
    // 无关材料的新终局记录经正常入口登记并推进，供清扫对照。
    const freeOpened = await store.begin({ ...beginInputOf(2, 'msg-free'), sessionId: 'session-bad', draftId: 'draft-free' })
    assert.ok(freeOpened.ok && freeOpened.reused === false)
    if (!freeOpened.ok) throw new Error('unreachable')
    let freePhase: OperationRecord['phase'] = 'claimed'
    for (const next of ['uploading', 'prepared', 'dispatching', 'accepted'] as const) {
      const moved = await store.mutate(freeOpened.record.operationId, [freePhase], item => ({ ...item, phase: next, ...(next === 'accepted' ? { taskId: 'task-free' } : {}) }))
      assert.ok(moved.ok, `transition to ${next} must persist`)
      freePhase = next
    }
    const freeSettled = await store.mutate(freeOpened.record.operationId, ['accepted'], item => ({ ...item, wait: { ...item.wait, status: 'terminal' as const, terminal: { status: 'succeeded' as const } } }))
    assert.ok(freeSettled.ok)

    // 保留期过后清扫：遗留终态记录与对照记录清除，三条无稿号或无关会话的未决
    // 记录按保留期归档。遗留记录的两把摘要键都撞坏行——介质写被跳过、原行保留；
    // 对照记录的两把摘要照常写入。
    now += 2_000
    assert.equal(await store.sweep(), 5)
    for (const [key, original] of frozen) {
      assert.equal(await readFile(jsonRowFile(root, key), 'utf8'), original, `${key} 的坏摘要行原文未被清扫覆盖`)
    }
    const freeKeyRow = tombstoneRowKeyOf({ schemaVersion: 1, kind: 'yootun-weixin-video.tombstone', scope: 'message-key', sessionDigest: payloadDigestOf('session-bad'), generation: 1, keyDigest: payloadDigestOf('msg-free'), sweptAt: 0 })
    const freeDraftRow = tombstoneRowKeyOf({ schemaVersion: 1, kind: 'yootun-weixin-video.tombstone', scope: 'accepted-draft', sessionDigest: payloadDigestOf('session-bad'), generation: 1, revision: 2, draftDigest: payloadDigestOf('draft-free'), sweptAt: 0 })
    for (const key of [freeKeyRow, freeDraftRow]) {
      const payload = JSON.parse(JSON.parse(await readFile(jsonRowFile(root, key), 'utf8')).payload) as OperationTombstone
      assert.equal(typeof payload.sweptAt, 'number', `${key} 的对照摘要行已照常写入`)
    }
    // 再次清扫：坏行原文仍保留，对照摘要行不因重复清扫改变键域。
    now += 10_000
    assert.equal(await store.sweep(), 0)
    for (const [key, original] of frozen) {
      assert.equal(await readFile(jsonRowFile(root, key), 'utf8'), original, `${key} 的坏摘要行原文未被再次清扫覆盖`)
    }
    store.dispose()
  } finally {
    await second.finish().catch(() => undefined)
    await rm(root, { recursive: true, force: true })
    await rm(leaseHome, { recursive: true, force: true })
  }
})
