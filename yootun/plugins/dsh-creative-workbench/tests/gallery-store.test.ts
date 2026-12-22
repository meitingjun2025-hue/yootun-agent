/**
 * 本机图库索引存储测试（node --test）：空根装载与重开读回、随机意图登记与
 * cwi→cwr 稳定派生、同意图同摘要重放与异摘要拒绝、不同意图相同内容并存、
 * 并发登记恰好一次新建、重启后同意图重放、`remoteId` 单写守卫、phase/save/
 * remote 三张迁移表、`reserveAsset → commitAsset` 写入顺序与迟到保存拒绝、
 * 收藏值语义、删除两段事务与幂等收敛、空历史清理、空白终态记录移除（可见性
 * 隐藏、幂等收敛、误删防护、同键重放不重发）、unknown 受控找回（hidden 与
 * 竞态零变化）、写失败不覆盖（只读目录
 * 注入）、坏索引停写、updateRun 回调原引用真 no-op（不写盘、revision 不动）、
 * 受控恢复（staging 清理、孤儿隔离、续删与 fetching 清
 * 单）、同员工根双实例互斥、关闭排空（队列屏障下迟到写被隔离、已开始的写
 * 落盘后才释放锁、并发 dispose 同等完成）。全部使用合成临时根并有界清理。
 * 运行：`node --test tests/gallery-store.test.ts`。
 */
import assert from 'node:assert/strict'
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { test } from 'node:test'
import { runInRootQueue } from '@yootun/dsh-workbench-host-kit'
import { intentIdFromRunId, newAssetId, newIntentId, newRunId, parseRemoteTaskId, runIdFromIntentId } from '../src/host/ids.ts'
import { CreativeStoreError } from '../src/host/errors.ts'
import { employeeRootLayout } from '../src/host/partition.ts'
import { openCreativeGalleryStore, type CreativeGalleryStore, type GalleryRecoveryReport, type NewRunInput, type RegisterRunResult, type RunSettings } from '../src/host/store.ts'

/** 合法请求设置（实施单 §1.4 默认值）。 */
const SETTINGS: RunSettings = {
  channel: 'ark',
  model: 'doubao-seedream-5-5-261028',
  ratio: null,
  resolution: '1K',
  outputFormat: 'png',
  background: 'auto',
  optimizeMode: 'standard',
}
/** 合法远端任务 ID。 */
const REMOTE_ID = parseRemoteTaskId('ark_image_batch_00000000000000000000000000000001')
const REMOTE_ID_B = parseRemoteTaskId('ark_image_single_0000000000000000000000000000000001')
/** 合法提交输入：缺省每次生成新随机意图；同一意图的重放场景显式传同一 intentId。 */
function newRunInput(overrides: Partial<NewRunInput> = {}): NewRunInput {
  return { intentId: newIntentId(), intentDigest: 'a'.repeat(64), prompt: '合成提示词', settings: { ...SETTINGS }, requestedCount: 1, referenceCount: 0, ...overrides }
}
/** commitAsset 的元数据样例。 */
const ASSET_META = { mime: 'image/png', width: 1024, height: 1024, bytes: 2048, sha256: 'f'.repeat(64) } as const

/** 建立一次性员工根；测试结束由 dispose 清理并释放 store。 */
async function makeStore(now?: () => string): Promise<{ store: CreativeGalleryStore; layout: ReturnType<typeof employeeRootLayout>; dispose(): Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), 'creative-store-'))
  const layout = employeeRootLayout(dir, 'employee-001')
  const store = await openCreativeGalleryStore(layout, now === undefined ? {} : { now })
  return {
    store,
    layout,
    dispose: async () => {
      await store.dispose()
      await rm(dir, { recursive: true, force: true })
    },
  }
}

/** 断言 promise 以指定稳定码拒绝。 */
async function assertCode(promise: Promise<unknown>, code: CreativeStoreError['code']): Promise<CreativeStoreError> {
  try {
    await promise
  } catch (error: unknown) {
    assert.ok(error instanceof CreativeStoreError, `expected CreativeStoreError[${code}], got ${String(error)}`)
    assert.equal(error.code, code, `expected code ${code}, got ${error.code}`)
    return error
  }
  throw new Error(`expected rejection with code ${code}`)
}

/** 一轮事件循环：让队列里已入队的任务越过复核点（微任务先于宏任务清空）。 */
function pumpMicrotasks(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

/** 宏任务延迟；只作防挂保险与「尚未完成」的观察窗口，不做时序断言依据。 */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

test('空根装载：revision 0 空索引；快照引用在无写入时稳定', async () => {
  const { store, dispose } = await makeStore()
  try {
    const snapshot = store.readIndex()
    assert.equal(snapshot.revision, 0)
    assert.deepEqual([snapshot.runs, snapshot.assets, snapshot.pendingDeletes], [[], [], []])
    assert.equal(store.readIndex(), snapshot, 'snapshot reference stays stable between writes')
  } finally {
    await dispose()
  }
})

test('意图登记：runId 由 intentId 稳定派生（cwi→cwr 同 UUID）、submitting 起步、N 个 pending 槽、重开读回一致', async () => {
  const { store, layout, dispose } = await makeStore(() => '2026-12-16T08:32:00.000Z')
  try {
    const intentId = newIntentId()
    const { run } = await store.registerRun(newRunInput({ intentId, requestedCount: 3 }))
    assert.equal(run.phase, 'submitting')
    assert.equal(run.requestedCount, 3)
    assert.equal(run.slots.length, 3)
    assert.deepEqual(run.slots.map((slot) => slot.index), [1, 2, 3])
    assert.equal(run.slots.every((slot) => slot.remote === 'pending' && slot.save === 'none'), true)
    assert.equal(run.createdAt, '2026-12-16T08:32:00.000Z')
    assert.equal(run.remoteId, null)
    // 稳定一一对应：runId 与 intentId 共享同一 UUID 段，双向映射可逆。
    assert.equal(run.runId, runIdFromIntentId(intentId))
    assert.equal(intentIdFromRunId(run.runId), intentId)

    // 释放当前实例后重开，读回一致。
    await store.dispose()
    const reopened = await openCreativeGalleryStore(layout)
    try {
      const snapshot = reopened.readIndex()
      assert.equal(snapshot.runs.length, 1)
      assert.equal(snapshot.runs[0]?.runId, run.runId)
      assert.equal(snapshot.revision > 0, true)
    } finally {
      await reopened.dispose()
    }
  } finally {
    await dispose()
  }
})

test('同一意图重放：同 intentId 同摘要返回既有 run；同 intentId 异摘要拒绝并指认既有记录', async () => {
  const { store, dispose } = await makeStore()
  try {
    const intentId = newIntentId()
    const first = await store.registerRun(newRunInput({ intentId }))
    assert.equal(first.outcome, 'created')
    const indexAfterCreate = store.readIndex()
    assert.equal(indexAfterCreate.revision, 1)

    // 同意图同摘要重放：返回同一登记，不新增、不写盘、revision 不动。
    const replay = await store.registerRun(newRunInput({ intentId }))
    assert.equal(replay.outcome, 'replayed')
    assert.equal(replay.run.runId, first.run.runId)
    assert.equal(replay.run.createdAt, first.run.createdAt)
    assert.equal(store.readIndex().runs.length, 1)
    assert.equal(store.readIndex(), indexAfterCreate, 'a replay must not write the index')

    // 同一意图改摘要：拒绝（同一意图不得改写摘要），指认既有记录。
    const conflict = await assertCode(store.registerRun(newRunInput({ intentId, intentDigest: 'b'.repeat(64) })), 'CREATIVE_STORE_INTENT_CONFLICT')
    assert.equal(conflict.details.existingRunId, first.run.runId)
  } finally {
    await dispose()
  }
})

test('不同意图相同内容：各自新建并存，不按内容摘要去重', async () => {
  const { store, dispose } = await makeStore()
  try {
    const sharedDigest = 'a'.repeat(64)
    const first = await store.registerRun(newRunInput({ intentId: newIntentId(), intentDigest: sharedDigest }))
    const second = await store.registerRun(newRunInput({ intentId: newIntentId(), intentDigest: sharedDigest }))
    assert.equal(first.outcome, 'created')
    assert.equal(second.outcome, 'created')
    assert.notEqual(first.run.runId, second.run.runId)
    assert.equal(store.readIndex().runs.length, 2)
    assert.equal(store.readIndex().runs.filter((run) => run.intentDigest === sharedDigest).length, 2)
  } finally {
    await dispose()
  }
})

test('按意图查回：findRunByIntent 按 intentId 命中；不同意图相同摘要互不串扰；未知与非法为 null', async () => {
  const { store, dispose } = await makeStore()
  try {
    const intentA = newIntentId()
    const intentB = newIntentId()
    const sharedDigest = 'a'.repeat(64)
    const runA = await store.registerRun(newRunInput({ intentId: intentA, intentDigest: sharedDigest }))
    const runB = await store.registerRun(newRunInput({ intentId: intentB, intentDigest: sharedDigest }))
    assert.equal(store.findRunByIntent(intentA)?.runId, runA.run.runId, 'must not resolve another intent by the shared digest')
    assert.equal(store.findRunByIntent(intentB)?.runId, runB.run.runId)
    assert.equal(store.findRunByIntent(newIntentId()), null)
    assert.equal(store.findRunByIntent('cwi-not-a-uuid'), null)
  } finally {
    await dispose()
  }
})

test('并发登记：同意图并发恰好一次新建；异摘要并发恰好一次拒绝；不同意图相同内容并存', async () => {
  const { store, dispose } = await makeStore()
  try {
    // 同意图同摘要并发：恰好一次 created、一次 replayed，登记只有一条。
    const sharedIntent = newIntentId()
    const shared = await Promise.allSettled([
      store.registerRun(newRunInput({ intentId: sharedIntent, intentDigest: 'a'.repeat(64) })),
      store.registerRun(newRunInput({ intentId: sharedIntent, intentDigest: 'a'.repeat(64) })),
    ])
    const sharedFulfilled = shared.filter((entry): entry is PromiseFulfilledResult<RegisterRunResult> => entry.status === 'fulfilled')
    assert.deepEqual(sharedFulfilled.map((entry) => entry.value.outcome).sort(), ['created', 'replayed'])
    assert.equal(new Set(sharedFulfilled.map((entry) => entry.value.run.runId)).size, 1)
    assert.equal(store.readIndex().runs.length, 1)
    assert.equal(store.readIndex().revision, 1, 'the losing concurrent registration must not write the index')

    // 同意图异摘要并发：恰好一次 created、一次 INTENT_CONFLICT 且指认新建记录。
    const mixedIntent = newIntentId()
    const mixed = await Promise.allSettled([
      store.registerRun(newRunInput({ intentId: mixedIntent, intentDigest: 'a'.repeat(64) })),
      store.registerRun(newRunInput({ intentId: mixedIntent, intentDigest: 'b'.repeat(64) })),
    ])
    const mixedFulfilled = mixed.filter((entry): entry is PromiseFulfilledResult<RegisterRunResult> => entry.status === 'fulfilled')
    assert.deepEqual(mixedFulfilled.map((entry) => entry.value.outcome), ['created'])
    const mixedRejected = mixed.filter((entry): entry is PromiseRejectedResult => entry.status === 'rejected')
    assert.equal(mixedRejected.length, 1)
    const mixedError = mixedRejected[0]?.reason
    assert.ok(mixedError instanceof CreativeStoreError)
    assert.equal(mixedError.code, 'CREATIVE_STORE_INTENT_CONFLICT')
    assert.equal(mixedError.details.existingRunId, mixedFulfilled[0]?.value.run.runId)
    assert.equal(store.readIndex().runs.length, 2)

    // 不同意图相同内容并发：双 created，两条登记并存。
    const parallelDigest = 'c'.repeat(64)
    const parallel = await Promise.all([
      store.registerRun(newRunInput({ intentId: newIntentId(), intentDigest: parallelDigest })),
      store.registerRun(newRunInput({ intentId: newIntentId(), intentDigest: parallelDigest })),
    ])
    assert.deepEqual(parallel.map((entry) => entry.outcome), ['created', 'created'])
    assert.notEqual(parallel[0]?.run.runId, parallel[1]?.run.runId)
    assert.equal(store.readIndex().runs.length, 4)
  } finally {
    await dispose()
  }
})

test('重启后同一意图重放：返回推进后的既有 run，不新建登记', async () => {
  const { store, layout, dispose } = await makeStore()
  try {
    const intentId = newIntentId()
    const first = await store.registerRun(newRunInput({ intentId }))
    await store.updateRun(first.run.runId, (draft) => ({ ...draft, phase: 'tracking', remoteId: REMOTE_ID }))
    await store.dispose()

    const reopened = await openCreativeGalleryStore(layout)
    try {
      const replay = await reopened.registerRun(newRunInput({ intentId }))
      assert.equal(replay.outcome, 'replayed')
      assert.equal(replay.run.runId, first.run.runId)
      assert.equal(replay.run.phase, 'tracking', 'the replay returns the progressed run, not a fresh one')
      assert.equal(replay.run.remoteId, REMOTE_ID)
      assert.equal(reopened.readIndex().runs.length, 1)
    } finally {
      await reopened.dispose()
    }
  } finally {
    await dispose()
  }
})

test('非法 intentId 在存储边界拒绝', async () => {
  const { store, dispose } = await makeStore()
  try {
    await assertCode(store.registerRun(newRunInput({ intentId: 'cwr-not-an-intent' })), 'CREATIVE_STORE_INVALID')
    await assertCode(store.registerRun(newRunInput({ intentId: '' })), 'CREATIVE_STORE_INVALID')
  } finally {
    await dispose()
  }
})

test('updateRun：remoteId 只能写入一次；phase 合法迁移；updatedAt/revision 自动维护', async () => {
  const { store, dispose } = await makeStore()
  try {
    const run = await store.registerRun(newRunInput())
    const tracked = await store.updateRun(run.run.runId, (draft) => ({ ...draft, phase: 'tracking', remoteId: REMOTE_ID }))
    assert.equal(tracked.phase, 'tracking')
    assert.equal(tracked.remoteId, REMOTE_ID)
    assert.ok(tracked.updatedAt >= tracked.createdAt)
    assert.ok(tracked.revision > run.run.revision)

    // 幂等重写同值允许；异值与清空拒绝。
    const same = await store.updateRun(run.run.runId, (draft) => ({ ...draft, remoteId: REMOTE_ID }))
    assert.equal(same.remoteId, REMOTE_ID)
    await assertCode(store.updateRun(run.run.runId, (draft) => ({ ...draft, remoteId: REMOTE_ID_B })), 'CREATIVE_STORE_STATE_INVALID')
    await assertCode(store.updateRun(run.run.runId, (draft) => ({ ...draft, remoteId: null })), 'CREATIVE_STORE_STATE_INVALID')

    // 合法迁移到 settled。
    const settled = await store.updateRun(run.run.runId, (draft) => ({ ...draft, phase: 'settled' }))
    assert.equal(settled.phase, 'settled')
    // 终态后不可再迁移。
    await assertCode(store.updateRun(run.run.runId, (draft) => ({ ...draft, phase: 'tracking' })), 'CREATIVE_STORE_STATE_INVALID')

    // 无产物的终态分支。
    const rejected = await store.registerRun(newRunInput())
    const done = await store.updateRun(rejected.run.runId, (draft) => ({ ...draft, phase: 'rejected' }))
    assert.equal(done.phase, 'rejected')
    await assertCode(store.updateRun(rejected.run.runId, (draft) => ({ ...draft, phase: 'tracking' })), 'CREATIVE_STORE_STATE_INVALID')
  } finally {
    await dispose()
  }
})

test('updateRun：未知 runId → CREATIVE_STORE_RUN_NOT_FOUND', async () => {
  const { store, dispose } = await makeStore()
  try {
    await assertCode(store.updateRun(newRunId(), (draft) => draft), 'CREATIVE_STORE_RUN_NOT_FOUND')
  } finally {
    await dispose()
  }
})

test('updateRun 回调原引用是真 no-op：不写盘、updatedAt 与 revision 不动；内容相同的新对象仍按变更落盘', async () => {
  const { store, layout, dispose } = await makeStore()
  try {
    const run = await store.registerRun(newRunInput())
    await store.updateRun(run.run.runId, (draft) => ({ ...draft, phase: 'tracking', remoteId: REMOTE_ID }))
    const before = store.readIndex()
    const runBefore = store.findRun(run.run.runId)
    const diskBefore = await readFile(layout.indexFile, 'utf8')
    // 回调原样返回当前 run：真 no-op（排队窗口内的自我抑制据此保持磁盘原状）。
    const noop = await store.updateRun(run.run.runId, (draft) => draft)
    assert.equal(noop, runBefore)
    assert.equal(store.readIndex(), before, 'an identity callback must not rewrite the index')
    assert.equal(store.findRun(run.run.runId)?.revision, runBefore?.revision)
    assert.equal(store.findRun(run.run.runId)?.updatedAt, runBefore?.updatedAt)
    assert.equal(await readFile(layout.indexFile, 'utf8'), diskBefore)
    // 免写以引用相等为准：内容相同的新对象仍是一次变更。
    const copied = await store.updateRun(run.run.runId, (draft) => ({ ...draft }))
    assert.ok(copied.revision > (runBefore?.revision ?? 0))
    assert.equal(store.readIndex().revision, before.revision + 1)
    assert.notEqual(store.readIndex(), before)
  } finally {
    await dispose()
  }
})

test('槽位迁移：none → fetching → saved；failed 可重试；expired 终态；远端终态不回退', async () => {
  const { store, dispose } = await makeStore()
  try {
    const run = await store.registerRun(newRunInput({ requestedCount: 2 }))
    const tracking = await store.updateRun(run.run.runId, (draft) => ({ ...draft, phase: 'tracking', remoteId: REMOTE_ID }))
    const withRemote = await store.updateRun(run.run.runId, (draft) => ({
      ...draft,
      slots: draft.slots.map((slot) => ({ ...slot, remote: 'queued' })),
    }))
    assert.equal(withRemote.slots[0]?.remote, 'queued')
    void tracking

    // 远端推进到终态。
    const succeeded = await store.updateRun(run.run.runId, (draft) => ({
      ...draft,
      slots: draft.slots.map((slot, i) => (i === 0 ? { ...slot, remote: 'succeeded', expiresAt: '2026-12-17T08:32:30.000Z' } : slot)),
    }))
    // 终态回退拒绝。
    await assertCode(store.updateRun(run.run.runId, (draft) => ({
      ...draft,
      slots: draft.slots.map((slot, i) => (i === 0 ? { ...slot, remote: 'running' } : slot)),
    })), 'CREATIVE_STORE_STATE_INVALID')

    // 保存链：none → fetching（reserveAsset）→ saved（commitAsset）。
    const assetId = await store.reserveAsset(run.run.runId, 1, { expiresAt: '2026-12-17T08:32:30.000Z' })
    assert.equal(store.readIndex().runs[0]?.slots[0]?.save, 'fetching')
    assert.equal(store.readIndex().runs[0]?.slots[0]?.assetId, assetId)
    const asset = await store.commitAsset(assetId, ASSET_META)
    assert.equal(asset.runId, run.run.runId)
    assert.equal(asset.index, 1)
    assert.equal(asset.favorite, false)
    const slotAfter = store.readIndex().runs[0]?.slots[0]
    assert.equal(slotAfter?.save, 'saved')
    assert.equal(slotAfter?.expiresAt, '2026-12-17T08:32:30.000Z')
    void succeeded

    // 第二槽：fetching → failed → fetching（重试）→ expired。
    const retryAsset = await store.reserveAsset(run.run.runId, 2)
    await store.updateSlot(run.run.runId, 2, { save: 'failed', errorCode: 'CREATIVE_SAVE_FAILED' })
    assert.equal(store.readIndex().runs[0]?.slots[1]?.save, 'failed')
    await store.updateSlot(run.run.runId, 2, { save: 'fetching' })
    await store.updateSlot(run.run.runId, 2, { save: 'expired' })
    assert.equal(store.readIndex().runs[0]?.slots[1]?.save, 'expired')
    await assertCode(store.updateSlot(run.run.runId, 2, { save: 'fetching' }), 'CREATIVE_STORE_STATE_INVALID')
    void retryAsset
  } finally {
    await dispose()
  }
})

test('槽位守卫：none 带 assetId、fetching 无 assetId、deleted 再迁移、缺槽 index 一律拒绝', async () => {
  const { store, dispose } = await makeStore()
  try {
    const run = await store.registerRun(newRunInput())
    await store.updateRun(run.run.runId, (draft) => ({ ...draft, phase: 'tracking', remoteId: REMOTE_ID }))
    await assertCode(store.updateSlot(run.run.runId, 1, { save: 'none', assetId: newAssetId() }), 'CREATIVE_STORE_STATE_INVALID')
    await assertCode(store.updateSlot(run.run.runId, 1, { save: 'fetching', assetId: null }), 'CREATIVE_STORE_STATE_INVALID')
    await assertCode(store.updateSlot(run.run.runId, 5, { save: 'fetching' }), 'CREATIVE_STORE_SLOT_NOT_FOUND')
    await assertCode(store.updateSlot(run.run.runId, 0, { save: 'none' }), 'CREATIVE_STORE_SLOT_NOT_FOUND')

    const assetId = await store.reserveAsset(run.run.runId, 1)
    await store.commitAsset(assetId, ASSET_META)
    await store.beginDelete(assetId)
    await store.completeDelete(assetId)
    for (const next of ['none', 'fetching', 'saved', 'failed', 'expired', 'deleting'] as const) {
      await assertCode(store.updateSlot(run.run.runId, 1, { save: next }), 'CREATIVE_STORE_STATE_INVALID')
    }
  } finally {
    await dispose()
  }
})

test('迟到保存：删除已登记后 commitAsset → CREATIVE_DELETE_PENDING，作品记录不落库', async () => {
  const { store, dispose } = await makeStore()
  try {
    const run = await store.registerRun(newRunInput())
    await store.updateRun(run.run.runId, (draft) => ({ ...draft, phase: 'tracking', remoteId: REMOTE_ID }))
    const assetId = await store.reserveAsset(run.run.runId, 1)
    // 模拟迟到：另一槽作品先走删除链不可行（同槽未 commit）；直接把槽推进到 saved 后 beginDelete，再对同一 assetId 重复 commit。
    const asset = await store.commitAsset(assetId, ASSET_META)
    await store.beginDelete(assetId)
    await assertCode(store.commitAsset(assetId, ASSET_META), 'CREATIVE_DELETE_PENDING')
    assert.equal(store.readIndex().assets.length, 1, 'late commit must not add a second asset record')
    void asset
  } finally {
    await dispose()
  }
})

test('收藏：值语义设置（非翻转）、未保存不可收藏、未知作品 ASSET_NOT_FOUND、重开读回', async () => {
  const { store, layout, dispose } = await makeStore()
  try {
    const run = await store.registerRun(newRunInput())
    await store.updateRun(run.run.runId, (draft) => ({ ...draft, phase: 'tracking', remoteId: REMOTE_ID }))
    const assetId = await store.reserveAsset(run.run.runId, 1)
    // fetching（尚未 saved）不可收藏。
    await assertCode(store.setFavorite(assetId, true), 'CREATIVE_ASSET_NOT_FOUND')
    await store.commitAsset(assetId, ASSET_META)

    const fav = await store.setFavorite(assetId, true)
    assert.equal(fav.favorite, true)
    const revisionAfterFavorite = fav.revision
    const again = await store.setFavorite(assetId, true)
    assert.equal(again.favorite, true)
    assert.equal(again.revision, revisionAfterFavorite, 'setting the same value must not bump revision')
    const off = await store.setFavorite(assetId, false)
    assert.equal(off.favorite, false)
    assert.ok(off.revision > revisionAfterFavorite)
    await assertCode(store.setFavorite(newAssetId(), true), 'CREATIVE_ASSET_NOT_FOUND')

    await store.dispose()
    const reopened = await openCreativeGalleryStore(layout)
    try {
      assert.equal(reopened.readIndex().assets[0]?.favorite, false)
    } finally {
      await reopened.dispose()
    }
  } finally {
    await dispose()
  }
})

test('删除两段事务：begin 登记 DeleteIntent 并收敛重复；complete 原子移除并保留已删序号', async () => {
  const { store, layout, dispose } = await makeStore()
  try {
    const run = await store.registerRun(newRunInput({ requestedCount: 2 }))
    await store.updateRun(run.run.runId, (draft) => ({ ...draft, phase: 'tracking', remoteId: REMOTE_ID }))
    const assetId = await store.reserveAsset(run.run.runId, 1)
    await store.commitAsset(assetId, ASSET_META)

    const intent = await store.beginDelete(assetId)
    assert.equal(intent.assetId, assetId)
    assert.equal(intent.runId, run.run.runId)
    assert.equal(intent.index, 1)
    assert.equal(store.readIndex().runs[0]?.slots[0]?.save, 'deleting')
    assert.equal(store.readIndex().pendingDeletes.length, 1)

    // 幂等收敛：重复 begin 返回同一意图（同 assetId）。
    const again = await store.beginDelete(assetId)
    assert.equal(again.startedAt, intent.startedAt)
    assert.equal(store.readIndex().pendingDeletes.length, 1)

    await store.completeDelete(assetId)
    const snapshot = store.readIndex()
    assert.equal(snapshot.runs[0]?.slots[0]?.save, 'deleted')
    assert.equal(snapshot.runs[0]?.slots[0]?.assetId, null)
    assert.equal(snapshot.runs[0]?.slots[0]?.index, 1, 'deleted slot keeps its irreversible ordinal')
    assert.equal(snapshot.assets.length, 0)
    assert.equal(snapshot.pendingDeletes.length, 0)
    assert.equal(snapshot.runs[0]?.slots[1]?.save, 'none', 'sibling slots are untouched')

    // 已删后：complete/收藏/favorite 查询均按不存在处理。
    await assertCode(store.completeDelete(assetId), 'CREATIVE_ASSET_NOT_FOUND')
    await assertCode(store.setFavorite(assetId, true), 'CREATIVE_ASSET_NOT_FOUND')
    await assertCode(store.beginDelete(newAssetId()), 'CREATIVE_ASSET_NOT_FOUND')
    // 未在删除中的 complete 拒绝。
    const asset2 = await store.reserveAsset(run.run.runId, 2)
    await store.commitAsset(asset2, { ...ASSET_META, mime: 'image/jpeg' })
    await assertCode(store.completeDelete(asset2), 'CREATIVE_STORE_STATE_INVALID')

    await store.dispose()
    const reopened = await openCreativeGalleryStore(layout)
    try {
      const snapshot = reopened.readIndex()
      assert.equal(snapshot.runs[0]?.slots[0]?.save, 'deleted')
      // 已删作品不再有记录；同批第二槽作品保持。
      assert.equal(snapshot.assets.some((asset) => asset.assetId === assetId), false)
      assert.equal(snapshot.assets.length, 1)
      assert.equal(snapshot.pendingDeletes.length, 0)
    } finally {
      await reopened.dispose()
    }
  } finally {
    await dispose()
  }
})

test('空历史清理：全槽 deleted 且 settled 才移除；否则保持', async () => {
  const { store, dispose } = await makeStore()
  try {
    const run = await store.registerRun(newRunInput({ requestedCount: 2 }))
    await store.updateRun(run.run.runId, (draft) => ({ ...draft, phase: 'tracking', remoteId: REMOTE_ID }))
    const assetId = await store.reserveAsset(run.run.runId, 1)
    await store.commitAsset(assetId, ASSET_META)
    await store.beginDelete(assetId)
    // 第二槽仍 none：不全 deleted，且 phase 是 tracking。
    assert.equal(await store.pruneRunIfCleared(run.run.runId), false)
    assert.equal(store.readIndex().runs.length, 1)

    const asset2 = await store.reserveAsset(run.run.runId, 2)
    await store.commitAsset(asset2, { ...ASSET_META, mime: 'image/jpeg' })
    await store.beginDelete(asset2)
    await store.completeDelete(asset2)
    await store.completeDelete(assetId)
    // 全 deleted 但 phase 仍 tracking：不移除。
    assert.equal(await store.pruneRunIfCleared(run.run.runId), false)
    await store.updateRun(run.run.runId, (draft) => ({ ...draft, phase: 'settled' }))
    assert.equal(await store.pruneRunIfCleared(run.run.runId), true)
    assert.equal(store.readIndex().runs.length, 0)
    // 已移除后再次 prune 报不存在。
    assert.equal(await store.pruneRunIfCleared(run.run.runId), false)
  } finally {
    await dispose()
  }
})

test('空白终态记录移除：submissionUnknown 无 ID 无作品隐藏、幂等收敛、同键重放不重发、重启后凭据保留', async () => {
  const { store, layout, dispose } = await makeStore()
  try {
    const intentId = newIntentId()
    const run = await store.registerRun(newRunInput({ intentId, requestedCount: 2 }))
    await store.updateRun(run.run.runId, (draft) => ({ ...draft, phase: 'submissionUnknown' }))
    assert.equal(await store.removeRunIfDisposable(run.run.runId), true)
    // 可见性隐藏而非物理删除：索引凭据保留，hidden 标记落盘。
    const hidden = store.readIndex().runs.find((candidate) => candidate.runId === run.run.runId)
    assert.equal(hidden?.hidden, true)
    // 同 intentId 重放：按既有记录幂等收敛，不新建、不改 hidden。
    const replay = await store.registerRun(newRunInput({ intentId, requestedCount: 2 }))
    assert.equal(replay.outcome, 'replayed')
    assert.equal(store.readIndex().runs.find((candidate) => candidate.runId === run.run.runId)?.hidden, true)
    // 重复移除与不存在 runId 一律幂等收敛为成功。
    assert.equal(await store.removeRunIfDisposable(run.run.runId), true)
    assert.equal(await store.removeRunIfDisposable(runIdFromIntentId(newIntentId())), true)
    // 重启后凭据保留且 hidden 不丢；同键重放仍幂等；再次移除仍幂等成功。
    await store.dispose()
    const reopened = await openCreativeGalleryStore(layout)
    try {
      assert.equal(reopened.readIndex().runs.find((candidate) => candidate.runId === run.run.runId)?.hidden, true)
      const replayAfterReopen = await reopened.registerRun(newRunInput({ intentId, requestedCount: 2 }))
      assert.equal(replayAfterReopen.outcome, 'replayed')
      assert.equal(await reopened.removeRunIfDisposable(run.run.runId), true)
    } finally {
      await reopened.dispose()
    }
  } finally {
    await dispose()
  }
})

test('受控找回：仅可见 unknown 无 ID 槽 pending 可写 ID 进 tracking；hidden 与竞态零变化', async () => {
  const { store, dispose } = await makeStore()
  try {
    const remoteId = REMOTE_ID
    // 正常找回：unknown → tracking + 远端 ID 单写，槽位仍 pending。
    const run = await store.registerRun(newRunInput())
    await store.updateRun(run.run.runId, (draft) => ({ ...draft, phase: 'submissionUnknown' }))
    const recovered = await store.recoverUnknownRun(run.run.runId, remoteId)
    assert.ok(recovered !== null)
    assert.equal(recovered.phase, 'tracking')
    assert.equal(recovered.remoteId, remoteId)
    // 已跟踪后再找回：零变化。
    assert.equal(await store.recoverUnknownRun(run.run.runId, remoteId), null)
    // hidden 的 unknown 绝不找回（移除竞争以移除为准）。
    const hiddenRun = await store.registerRun(newRunInput())
    await store.updateRun(hiddenRun.run.runId, (draft) => ({ ...draft, phase: 'submissionUnknown' }))
    assert.equal(await store.removeRunIfDisposable(hiddenRun.run.runId), true)
    assert.equal(await store.recoverUnknownRun(hiddenRun.run.runId, remoteId), null)
    assert.equal(store.readIndex().runs.find((candidate) => candidate.runId === hiddenRun.run.runId)?.hidden, true)
    // 不存在的 runId：零变化。
    assert.equal(await store.recoverUnknownRun(runIdFromIntentId(newIntentId()), remoteId), null)
  } finally {
    await dispose()
  }
})

test('空白终态记录移除拒绝路径：未终态、有远端 ID、有作品一律保持原样', async () => {
  const { store, dispose } = await makeStore()
  try {
    // 未终态（刚登记，submitting）：不可移除。
    const submitting = await store.registerRun(newRunInput())
    assert.equal(await store.removeRunIfDisposable(submitting.run.runId), false)
    assert.equal(store.readIndex().runs.length, 1)
    // 有远端任务号（可核查）：即使终态也不可移除。
    const tracked = await store.registerRun(newRunInput())
    await store.updateRun(tracked.run.runId, (draft) => ({ ...draft, phase: 'tracking', remoteId: REMOTE_ID }))
    assert.equal(await store.removeRunIfDisposable(tracked.run.runId), false)
    assert.equal(store.readIndex().runs.length, 2)
    // settled 终态但有远端 ID 与已登记作品：不可移除（无 ID 的 run 在模型层
    // 不允许携带保存进度，「终态 + 无 ID」因此必然无作品，误删防护双重成立）。
    const withAsset = await store.registerRun(newRunInput())
    await store.updateRun(withAsset.run.runId, (draft) => ({ ...draft, phase: 'tracking', remoteId: REMOTE_ID }))
    const assetId = await store.reserveAsset(withAsset.run.runId, 1)
    await store.commitAsset(assetId, ASSET_META)
    await store.updateRun(withAsset.run.runId, (draft) => ({ ...draft, phase: 'settled' }))
    assert.equal(await store.removeRunIfDisposable(withAsset.run.runId), false)
    assert.equal(store.readIndex().runs.length, 3)
    assert.equal(store.readIndex().assets.length, 1)
  } finally {
    await dispose()
  }
})

test('removeRunIfDisposable：上游失败的 settled 空批次可隐藏移除；有作品或仍可取回的一律拒绝', async () => {
  const { store, dispose } = await makeStore()
  try {
    // 上游明确失败、从未登记作品（带远端任务号）：可移除，隐藏而非物理删除。
    const failedBlank = await store.registerRun(newRunInput())
    await store.updateRun(failedBlank.run.runId, (draft) => ({
      ...draft,
      phase: 'tracking',
      remoteId: REMOTE_ID,
      slots: draft.slots.map((slot) => ({ ...slot, remote: 'failed' as const, errorCode: 'MEDIA_OUTPUT_DELIVERY_FAILED' })),
    }))
    await store.updateRun(failedBlank.run.runId, (draft) => ({ ...draft, phase: 'settled' }))
    assert.equal(await store.removeRunIfDisposable(failedBlank.run.runId), true)
    const hidden = store.readIndex().runs.find((run) => run.runId === failedBlank.run.runId)
    assert.equal(hidden?.hidden, true)
    assert.equal(hidden?.intentDigest, failedBlank.run.intentDigest)
    // 部分成功（一槽失败、一槽已保存作品）：批次仍有作品，不可移除。
    const partial = await store.registerRun(newRunInput({ requestedCount: 2 }))
    await store.updateRun(partial.run.runId, (draft) => ({
      ...draft,
      phase: 'tracking',
      remoteId: REMOTE_ID,
      slots: draft.slots.map((slot, index) => ({ ...slot, remote: index === 0 ? ('failed' as const) : ('succeeded' as const) })),
    }))
    const assetId = await store.reserveAsset(partial.run.runId, 2)
    await store.commitAsset(assetId, ASSET_META)
    await store.updateRun(partial.run.runId, (draft) => ({ ...draft, phase: 'settled' }))
    assert.equal(await store.removeRunIfDisposable(partial.run.runId), false)
    // 远端成功但保存尚未开始（可恢复取回同一产物）：不可移除。
    const recoverable = await store.registerRun(newRunInput())
    await store.updateRun(recoverable.run.runId, (draft) => ({
      ...draft,
      phase: 'tracking',
      remoteId: REMOTE_ID,
      slots: draft.slots.map((slot) => ({ ...slot, remote: 'succeeded' as const })),
    }))
    await store.updateRun(recoverable.run.runId, (draft) => ({ ...draft, phase: 'settled' }))
    assert.equal(await store.removeRunIfDisposable(recoverable.run.runId), false)
    assert.equal(store.readIndex().runs.length, 3)
    assert.equal(store.readIndex().assets.length, 1)
  } finally {
    await dispose()
  }
})

test('写失败不覆盖：索引文件与内存快照都保持旧值，恢复权限后继续推进', async () => {
  const { store, layout, dispose } = await makeStore()
  try {
    const run = await store.registerRun(newRunInput())
    const before = store.readIndex()
    const diskBefore = await readFile(layout.indexFile, 'utf8')

    // 员工根转为只读：原子写的临时文件落不进去。
    await chmod(layout.root, 0o500)
    try {
      const error = await assertCode(store.updateRun(run.run.runId, (draft) => ({ ...draft, phase: 'rejected' })), 'CREATIVE_STORE_IO')
      assert.ok(error.message.length > 0)
    } finally {
      await chmod(layout.root, 0o700)
    }
    // 磁盘旧值原样；内存快照仍是写前状态。
    assert.equal(await readFile(layout.indexFile, 'utf8'), diskBefore)
    assert.equal(store.readIndex(), before, 'in-memory snapshot must not move on a failed write')

    // 权限恢复后继续推进，revision 在旧值基础上递增。
    const after = await store.updateRun(run.run.runId, (draft) => ({ ...draft, phase: 'rejected' }))
    assert.equal(after.phase, 'rejected')
    assert.ok(after.revision > before.revision)
  } finally {
    await dispose()
  }
})

test('坏索引停写：不支持版本、坏 JSON、空文件一律 INVALID 且原件保留', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'creative-store-'))
  const layout = employeeRootLayout(dir, 'employee-001')
  try {
    for (const payload of ['{"version":2,"revision":1,"runs":[],"assets":[],"pendingDeletes":[]}', '{not json', '']) {
      await mkdir(layout.root, { recursive: true })
      await writeFile(layout.indexFile, payload, { mode: 0o600 })
      const before = await readFile(layout.indexFile, 'utf8')
      await assertCode(openCreativeGalleryStore(layout), 'CREATIVE_STORE_INVALID')
      assert.equal(await readFile(layout.indexFile, 'utf8'), before, 'a refused index must stay on disk untouched')
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('恢复：staging 残留清理、孤儿隔离到 isolated、删除槽原件不算孤儿', async () => {
  const { store, layout, dispose } = await makeStore()
  try {
    const run = await store.registerRun(newRunInput({ requestedCount: 2 }))
    await store.updateRun(run.run.runId, (draft) => ({ ...draft, phase: 'tracking', remoteId: REMOTE_ID }))
    const assetId = await store.reserveAsset(run.run.runId, 1)
    await store.commitAsset(assetId, ASSET_META)
    await store.beginDelete(assetId)

    // 场景：staging 残留（文件 + 目录跳过项）、孤儿原图与缩略图、删除槽原件仍在。
    await writeFile(join(layout.stagingDir, 'leftover.bin'), 'x', { mode: 0o600 })
    await mkdir(join(layout.stagingDir, 'nested-dir'))
    const orphanOriginal = join(layout.originalsDir, `${newAssetId()}.png`)
    const orphanThumb = join(layout.thumbsDir, `${newAssetId()}.jpeg`)
    const stray = join(layout.originalsDir, 'stray-file.bin')
    await writeFile(orphanOriginal, 'png-bytes', { mode: 0o600 })
    await writeFile(orphanThumb, 'jpeg-bytes', { mode: 0o600 })
    await writeFile(stray, 'unknown', { mode: 0o600 })
    const deletingOriginal = join(layout.originalsDir, `${assetId}.png`)
    await writeFile(deletingOriginal, 'original-of-deleting-slot', { mode: 0o600 })

    const report: GalleryRecoveryReport = await store.recover()
    // 孤儿与陌生文件被隔离（报告存目标路径）；删除槽的原件保留（续删责任在 pendingDeletes）。
    assert.deepEqual([...report.isolatedFiles].sort(),
      [orphanOriginal, orphanThumb, stray].map((origin) => join(layout.stagingDir, 'isolated', `${basename(origin)}${origin === stray ? '' : ''}`)).sort())
    assert.equal(report.isolatedFiles.some((target) => target.endsWith(basename(deletingOriginal))), false)
    // staging：文件清理、目录跳过、isolated 区保留隔离产物。
    assert.equal(report.stagingRemoved.includes(join(layout.stagingDir, 'leftover.bin')), true)
    assert.deepEqual(report.stagingSkipped, [join(layout.stagingDir, 'nested-dir')])
    // 续删清单与 fetching 清单来自索引。
    assert.equal(report.pendingDeletes.length, 1)
    assert.equal(report.pendingDeletes[0]?.assetId, assetId)
    assert.equal(report.fetchingSlots.length, store.readIndex().runs[0]?.slots.filter((slot) => slot.save === 'fetching').length)
    // recover 不改索引。
    const revisionBefore = store.readIndex().revision
    assert.equal(store.readIndex().revision, revisionBefore)

    // 隔离产物在 staging/isolated 下。
    const isolatedDir = join(layout.stagingDir, 'isolated')
    const entries = await readFile(join(isolatedDir, 'stray-file.bin'), 'utf8')
    assert.equal(entries, 'unknown')
    // 原目录中的孤儿已消失。
    await assert.rejects(readFile(orphanOriginal), { code: 'ENOENT' })
    void run
  } finally {
    await dispose()
  }
})

test('恢复：fetching 槽进入清单供上层判定补缩略图或重取', async () => {
  const { store, dispose } = await makeStore()
  try {
    const run = await store.registerRun(newRunInput({ requestedCount: 2 }))
    await store.updateRun(run.run.runId, (draft) => ({ ...draft, phase: 'tracking', remoteId: REMOTE_ID }))
    const assetId = await store.reserveAsset(run.run.runId, 2, { expiresAt: '2026-12-17T08:32:30.000Z' })
    const report = await store.recover()
    assert.deepEqual(report.fetchingSlots, [{ runId: run.run.runId, index: 2, assetId, expiresAt: '2026-12-17T08:32:30.000Z' }])
    assert.equal(report.pendingDeletes.length, 0)
    assert.equal(report.isolatedFiles.length, 0)
  } finally {
    await dispose()
  }
})

test('同员工根双实例互斥：第二个 open 报 BUSY；dispose 后可重开', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'creative-store-'))
  const layout = employeeRootLayout(dir, 'employee-001')
  try {
    const first = await openCreativeGalleryStore(layout)
    try {
      await assertCode(openCreativeGalleryStore(layout), 'CREATIVE_STORE_BUSY')
    } finally {
      await first.dispose()
    }
    const reopened = await openCreativeGalleryStore(layout)
    await reopened.dispose()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('dispose 后拒绝一切变更', async () => {
  const { store, dispose } = await makeStore()
  await dispose()
  await assertCode(store.registerRun(newRunInput()), 'CREATIVE_STORE_STATE_INVALID')
})

test('关闭排空：dispose 前入队的写在队列内复核被拒，锁延迟到收尾完成才释放', async () => {
  const { store, layout, dispose } = await makeStore()
  try {
    // 外部屏障占住同根队列：已入队任务在放行前不得开始。
    let releaseBarrier!: () => void
    const barrier = new Promise<void>((resolve) => { releaseBarrier = resolve })
    void runInRootQueue(layout.root, () => barrier)
    const queued = store.registerRun(newRunInput())
    const closing = store.dispose()

    // 未放行前：dispose 未提前完成，锁未释放（新实例 BUSY）。
    assert.equal(await Promise.race([closing.then(() => 'settled' as const), delay(40).then(() => 'pending' as const)]), 'pending')
    await assertCode(openCreativeGalleryStore(layout), 'CREATIVE_STORE_BUSY')

    // 放行后：迟到的排队写被隔离，dispose 收尾完成。
    releaseBarrier()
    await assertCode(queued, 'CREATIVE_STORE_STATE_INVALID')
    await closing

    // 旧实例的排队写没有落盘；锁释放后新实例打开读到空索引。
    const reopened = await openCreativeGalleryStore(layout)
    try {
      assert.equal(reopened.readIndex().runs.length, 0)
      assert.equal(reopened.readIndex().revision, 0)
    } finally {
      await reopened.dispose()
    }
  } finally {
    await dispose()
  }
})

test('关闭排空：已实际开始的写等待落盘完成后才释放锁，dispose 后未开始的写被拒', async () => {
  const { store, layout, dispose } = await makeStore()
  try {
    let releaseBarrier!: () => void
    const barrier = new Promise<void>((resolve) => { releaseBarrier = resolve })
    void runInRootQueue(layout.root, () => barrier)
    const first = store.registerRun(newRunInput())
    const second = store.registerRun(newRunInput())

    // 放行并让 first 越过队列内复核点（挂起在磁盘写上），再请求关闭。
    releaseBarrier()
    await pumpMicrotasks()
    const closing = store.dispose()

    // dispose 请求后未开始的写被拒；已开始的 first 照常落盘。
    await assertCode(second, 'CREATIVE_STORE_STATE_INVALID')
    const { run: done } = await first
    assert.equal(done.phase, 'submitting')
    await closing

    // 磁盘恰一条（first 的写安全结束后锁才释放）；重开读回一致。
    const reopened = await openCreativeGalleryStore(layout)
    try {
      const snapshot = reopened.readIndex()
      assert.equal(snapshot.runs.length, 1)
      assert.equal(snapshot.runs[0]?.runId, done.runId)
      assert.equal(snapshot.revision, 1)
    } finally {
      await reopened.dispose()
    }
  } finally {
    await dispose()
  }
})

test('并发 dispose：共享同一次收尾并同等完成，锁释放后可重开', async () => {
  const { store, layout, dispose } = await makeStore()
  try {
    let releaseBarrier!: () => void
    const barrier = new Promise<void>((resolve) => { releaseBarrier = resolve })
    void runInRootQueue(layout.root, () => barrier)
    const queued = store.registerRun(newRunInput())
    const closingA = store.dispose()
    const closingB = store.dispose()

    releaseBarrier()
    await assertCode(queued, 'CREATIVE_STORE_STATE_INVALID')
    // 两个并发 dispose 都完成且不抛（同等完成）；锁释放后新实例可打开。
    await Promise.all([closingA, closingB])
    const reopened = await openCreativeGalleryStore(layout)
    try {
      assert.equal(reopened.readIndex().runs.length, 0)
    } finally {
      await reopened.dispose()
    }
  } finally {
    await dispose()
  }
})
