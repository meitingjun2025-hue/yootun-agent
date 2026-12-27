/**
 * 本机图库持久化模型测试（node --test）：品牌 ID 格式与生成、意图↔运行的
 * cwi/cwr 稳定一一映射、索引严格解析的合法往返与拒绝矩阵（版本、枚举、时序、
 * 槽与作品和删除意图的交叉不变量、phase 与 remoteId 及槽位的机械一致）。
 * 拒绝一律落 `CREATIVE_STORE_INVALID` 稳定码，调用方据此停写，绝不把坏索引
 * 当空图库。
 * 运行：`node --test tests/gallery-model.test.ts`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  intentIdFromRunId,
  isAssetId,
  isIntentDigest,
  isIntentId,
  isRemoteTaskId,
  isRunId,
  newAssetId,
  newIntentId,
  newRunId,
  parseRemoteTaskId,
  runIdFromIntentId,
} from '../src/host/ids.ts'
import { CreativeStoreError } from '../src/host/errors.ts'
import { parseGalleryIndex, SLOTS_PER_RUN_MAX, type GalleryIndex, type GalleryRun } from '../src/host/model.ts'

/** 合法请求设置（实施单 §1.4 默认值；ratio null 表示自动）。 */
const BASE_SETTINGS = {
  channel: 'ark',
  model: 'doubao-seedream-5-5-261028',
  ratio: null,
  resolution: '1K',
  outputFormat: 'png',
  background: 'auto',
  optimizeMode: 'standard',
} as const

/** 合法空槽（受理前：远端 pending、本地未开始保存）。 */
function pendingSlot(index: number): GalleryRun['slots'][number] {
  return { index, remote: 'pending', save: 'none', assetId: null, expiresAt: null, errorCode: null }
}

/** 合法 submitting run（N 个 pending 槽、无远端 ID）。 */
function baseRun(requestedCount: number, overrides: Partial<GalleryRun> = {}): GalleryRun {
  return {
    version: 1,
    runId: newRunId(),
    intentDigest: 'a'.repeat(64),
    remoteId: null,
    kind: 'image',
    createdAt: '2026-12-16T08:32:00.000Z',
    updatedAt: '2026-12-16T08:32:00.000Z',
    phase: 'submitting',
    requestedCount,
    prompt: '高山湖泊',
    settings: { ...BASE_SETTINGS },
    referenceCount: 0,
    slots: Array.from({ length: requestedCount }, (_, i) => pendingSlot(i + 1)),
    revision: 1,
    ...overrides,
  }
}

/** 测试用合法远端 ID：校验通过才进入 branded 位置。 */
const REMOTE_ID = parseRemoteTaskId('ark_image_batch_00000000000000000000000000000001')
const REMOTE_ID_B = parseRemoteTaskId('ark_image_single_0000000000000000000000000000000001')

/** 未类型化 run 变体：拒绝矩阵据此注入非法值，绕开合法形状的类型约束。 */
function rawRun(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...baseRun(1), ...overrides }
}

/** 未类型化索引变体。 */
function rawIndex(overrides: Record<string, unknown> = {}): unknown {
  return { ...baseIndex(), ...overrides }
}

/** 合法空索引。 */
function baseIndex(): GalleryIndex {
  return { version: 1, revision: 0, runs: [], assets: [], pendingDeletes: [] }
}

/** 断言 parse 以稳定码拒绝并返回错误对象供消息核对。 */
function assertInvalid(raw: unknown): CreativeStoreError {
  try {
    parseGalleryIndex(raw)
  } catch (error: unknown) {
    assert.ok(error instanceof CreativeStoreError, `expected CreativeStoreError, got ${String(error)}`)
    assert.equal(error.code, 'CREATIVE_STORE_INVALID')
    return error
  }
  throw new Error('expected parseGalleryIndex to reject the payload')
}

test('品牌 ID 生成与校验：前缀 + UUIDv4，校验区分格式', () => {
  for (const [id, is] of [
    [newIntentId(), isIntentId],
    [newRunId(), isRunId],
    [newAssetId(), isAssetId],
  ] as const) {
    assert.ok(is(id), `generated id ${id} should pass its own check`)
    assert.match(id, /^cw[iar]-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u)
  }
  // 前缀不可互换：runId 不是 assetId。
  assert.equal(isAssetId(newRunId()), false)
  assert.equal(isRunId(newAssetId()), false)
  // 生成值彼此不同。
  assert.notEqual(newRunId(), newRunId())
  // 非法值：错前缀、错版本位、非小写 hex、空串、带路径段。
  for (const bad of ['', 'cwr', 'cwr-xyz', `cwr-${'g'.repeat(36)}`, `CWR-${'a'.repeat(36)}`, `cwr-../../etc`, newRunId().slice(0, 10)]) {
    assert.equal(isRunId(bad), false, `isRunId should reject ${bad}`)
  }
})

test('意图↔运行稳定映射：cwi/cwr 共享同一段 UUID，一一对应可逆', () => {
  const intentId = newIntentId()
  const runId = runIdFromIntentId(intentId)
  assert.equal(runId, `cwr-${intentId.slice('cwi-'.length)}`, 'the derived run id shares the intent uuid segment')
  assert.ok(isRunId(runId), 'the derived value passes the run id check')
  assert.equal(intentIdFromRunId(runId), intentId, 'the mapping is a bijection')
  // 同一意图永远派生同一 runId；不同意图不碰撞。
  assert.equal(runIdFromIntentId(intentId), runIdFromIntentId(intentId))
  assert.notEqual(runIdFromIntentId(intentId), runIdFromIntentId(newIntentId()))
})

test('远端任务 ID 校验：安全字符集、1–128 字符', () => {
  assert.equal(isRemoteTaskId('ark_image_batch_00000000000000000000000000000001'), true)
  assert.equal(isRemoteTaskId(`ark_image_${'a'.repeat(118)}`), true, '128 characters are accepted')
  for (const bad of ['', 'a'.repeat(129), 'has space', 'has/slash', 'new\nline', '../escape']) {
    assert.equal(isRemoteTaskId(bad), false, `isRemoteTaskId should reject ${JSON.stringify(bad)}`)
  }
})

test('意图摘要校验：64 位小写 hex', () => {
  assert.equal(isIntentDigest('a'.repeat(64)), true)
  assert.equal(isIntentDigest('A'.repeat(64)), false)
  assert.equal(isIntentDigest('a'.repeat(63)), false)
})

test('空索引往返：解析结果深等且字段只读', () => {
  const parsed = parseGalleryIndex(baseIndex())
  assert.deepEqual(parsed, baseIndex())
  const again = parseGalleryIndex(JSON.parse(JSON.stringify(parsed)))
  assert.deepEqual(again, parsed)
  assert.ok(Object.isFrozen(parsed))
})

test('完整索引往返：submitting run 与已保存作品、删除意图', () => {
  const runId = newRunId()
  const assetId = newAssetId()
  const run: GalleryRun = baseRun(2, {
    runId,
    phase: 'settled',
    remoteId: REMOTE_ID,
    updatedAt: '2026-12-16T08:33:00.000Z',
    slots: [
      { index: 1, remote: 'succeeded', save: 'saved', assetId, expiresAt: '2026-12-17T08:32:30.000Z', errorCode: null },
      { index: 2, remote: 'failed', save: 'none', assetId: null, expiresAt: null, errorCode: 'MEDIA_REQUEST_REJECTED' },
    ],
  })
  const asset = {
    version: 1,
    assetId,
    runId,
    index: 1,
    kind: 'image',
    createdAt: '2026-12-16T08:33:10.000Z',
    mime: 'image/png',
    width: 1024,
    height: 1024,
    bytes: 2048,
    sha256: 'b'.repeat(64),
    favorite: false,
    revision: 1,
  }
  const parsed = parseGalleryIndex({ version: 1, revision: 7, runs: [run], assets: [asset], pendingDeletes: [] })
  assert.equal(parsed.revision, 7)
  assert.equal(parsed.runs[0]?.remoteId, 'ark_image_batch_00000000000000000000000000000001')
  assert.equal(parsed.assets[0]?.favorite, false)
})

test('删除事务中间态合法：deleting 槽 + DeleteIntent 指向同槽同作品', () => {
  const runId = newRunId()
  const assetId = newAssetId()
  const run: GalleryRun = baseRun(1, {
    runId,
    phase: 'tracking',
    remoteId: REMOTE_ID_B,
    slots: [{ index: 1, remote: 'succeeded', save: 'deleting', assetId, expiresAt: null, errorCode: null }],
  })
  const asset = {
    version: 1, assetId, runId, index: 1, kind: 'image',
    createdAt: '2026-12-16T08:33:10.000Z', mime: 'image/jpeg',
    width: 512, height: 256, bytes: 1024, sha256: 'c'.repeat(64),
    favorite: true, revision: 3,
  }
  const intent = { assetId, runId, index: 1, startedAt: '2026-12-16T09:00:00.000Z' }
  const parsed = parseGalleryIndex({ version: 1, revision: 9, runs: [run], assets: [asset], pendingDeletes: [intent] })
  assert.equal(parsed.pendingDeletes[0]?.assetId, assetId)
})

test('拒绝：非对象、版本不支持、revision 非法', () => {
  assertInvalid(null)
  assertInvalid('[]')
  assertInvalid([])
  assertInvalid({ ...baseIndex(), version: 2 })
  assertInvalid({ ...baseIndex(), version: 0 })
  assertInvalid({ ...baseIndex(), revision: -1 })
  assertInvalid({ ...baseIndex(), revision: 1.5 })
  assertInvalid({ ...baseIndex(), revision: '3' })
  assertInvalid({ ...baseIndex(), runs: 'x' })
  assertInvalid({ ...baseIndex(), pendingDeletes: null })
})

test('拒绝：run 字段级畸形（ID、枚举、时间、计数、settings）', () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ['坏 runId 格式', { runId: 'cwr-not-a-uuid' }],
    ['runId 非字符串', { runId: 7 }],
    ['坏意图摘要', { intentDigest: 'zz' }],
    ['远端 ID 带路径段', { remoteId: '../escape' }],
    ['未知 kind', { kind: 'video' }],
    ['未知 phase', { phase: 'running' }],
    ['坏 createdAt', { createdAt: '2026-12-16 08:32:00' }],
    ['updatedAt 早于 createdAt', { createdAt: '2026-12-16T09:00:00.000Z', updatedAt: '2026-12-16T08:00:00.000Z' }],
    ['requestedCount 为 0', { requestedCount: 0 }],
    ['requestedCount 为 5', { requestedCount: 5 }],
    ['requestedCount 非整数', { requestedCount: 2.5 }],
    ['requestedCount 超协议上限', { requestedCount: 9 }],
    ['referenceCount 为 11', { referenceCount: 11 }],
    ['referenceCount 为 -1', { referenceCount: -1 }],
    ['slots 数量与 requestedCount 不符', { requestedCount: 2 }],
    ['槽 index 不从 1 起', { slots: [pendingSlot(2)] }],
    ['槽 index 重复', { requestedCount: 2, slots: [pendingSlot(1), pendingSlot(1)] }],
    ['槽未知 remote', { slots: [{ ...pendingSlot(1), remote: 'done' }] }],
    ['槽未知 save', { slots: [{ ...pendingSlot(1), save: 'kept' }] }],
    ['槽坏 expiresAt', { slots: [{ ...pendingSlot(1), expiresAt: 'soon' }] }],
    ['槽 assetId 带路径段', { slots: [{ ...pendingSlot(1), assetId: '../escape' }] }],
    ['槽空 errorCode 字符串', { slots: [{ ...pendingSlot(1), errorCode: '' }] }],
    ['settings 非对象', { settings: 'ark' }],
    ['settings 未知通道', { settings: { ...BASE_SETTINGS, channel: 'gemini' } }],
    ['settings 未知档位', { settings: { ...BASE_SETTINGS, resolution: '4K' } }],
    ['settings 未知格式', { settings: { ...BASE_SETTINGS, outputFormat: 'webp' } }],
    ['settings 未知背景', { settings: { ...BASE_SETTINGS, background: 'striped' } }],
    ['settings 未知优化', { settings: { ...BASE_SETTINGS, optimizeMode: 'turbo' } }],
    ['settings 空模型', { settings: { ...BASE_SETTINGS, model: '' } }],
    ['settings 坏 ratio', { settings: { ...BASE_SETTINGS, ratio: '4:4:4' } }],
    ['settings ratio 带空白', { settings: { ...BASE_SETTINGS, ratio: ' 3:2' } }],
  ]
  for (const [label, overrides] of cases) {
    const error = assertInvalid(rawIndex({ runs: [rawRun(overrides)] }))
    assert.ok(error.message.length > 0, `${label} should carry a diagnostic message`)
  }
})

test('参考张数域 0–10：旧记录（0–5）与新记录（6–10）都可读，11 拒绝', () => {
  for (const referenceCount of [0, 1, 5, 6, 10]) {
    const parsed = parseGalleryIndex({ version: 1, revision: 1, runs: [rawRun({ referenceCount })], assets: [], pendingDeletes: [] })
    assert.equal(parsed.runs[0]?.referenceCount, referenceCount, `referenceCount ${String(referenceCount)} should parse`)
  }
  assertInvalid(rawIndex({ runs: [rawRun({ referenceCount: 11 })] }))
})

test('拒绝：runId 重复', () => {
  const run = baseRun(1)
  assertInvalid(rawIndex({ runs: [run, { ...run }] }))
})

test('槽位受理态：有 ID 允许等待首次查询的 pending 槽；无 ID 的非 pending 槽拒绝', () => {
  // 合法中间态：受理响应已写远端 ID，槽位七态等首次查询推进（含返回数量不符的保全路径）。
  const awaiting: GalleryRun = baseRun(1, {
    phase: 'tracking',
    remoteId: REMOTE_ID_B,
    slots: [pendingSlot(1)],
  })
  assert.deepEqual(parseGalleryIndex({ version: 1, revision: 1, runs: [awaiting], assets: [], pendingDeletes: [] }).runs[0]?.slots[0]?.remote, 'pending')

  const untracked: GalleryRun = baseRun(1, {
    phase: 'submitting',
    slots: [{ ...pendingSlot(1), remote: 'running' }],
  })
  assertInvalid({ version: 1, revision: 1, runs: [untracked], assets: [], pendingDeletes: [] })
})

test('拒绝：phase 与 remoteId 机械一致（tracking/paused/settled 必有 ID；submitting/rejected/submissionUnknown 必无）', () => {
  for (const phase of ['tracking', 'paused', 'settled'] as const) {
    const run: GalleryRun = baseRun(1, { phase, remoteId: null })
    assertInvalid({ version: 1, revision: 1, runs: [run], assets: [], pendingDeletes: [] })
  }
  for (const phase of ['submitting', 'rejected', 'submissionUnknown'] as const) {
    const run: GalleryRun = baseRun(1, {
      phase,
      remoteId: REMOTE_ID_B,
    })
    assertInvalid({ version: 1, revision: 1, runs: [run], assets: [], pendingDeletes: [] })
  }
})

test('拒绝：无产物的 phase 槽却已进入保存状态', () => {
  for (const phase of ['submitting', 'rejected', 'submissionUnknown'] as const) {
    const run: GalleryRun = baseRun(1, { phase, slots: [{ ...pendingSlot(1), save: 'fetching', assetId: newAssetId() }] })
    assertInvalid({ version: 1, revision: 1, runs: [run], assets: [], pendingDeletes: [] })
  }
})

test('拒绝：save 与 assetId 的一致性（none/deleted 无登记；fetching/saved/deleting/failed 必登记）', () => {
  // none 带了 assetId。
  const reserved: GalleryRun = baseRun(1, { phase: 'tracking', remoteId: REMOTE_ID_B, slots: [{ ...pendingSlot(1), remote: 'succeeded', save: 'none', assetId: newAssetId() }] })
  assertInvalid({ version: 1, revision: 1, runs: [reserved], assets: [], pendingDeletes: [] })
  // deleted 带 assetId。
  const deleted: GalleryRun = baseRun(1, { phase: 'tracking', remoteId: REMOTE_ID_B, slots: [{ ...pendingSlot(1), remote: 'succeeded', save: 'deleted', assetId: newAssetId() }] })
  assertInvalid({ version: 1, revision: 1, runs: [deleted], assets: [], pendingDeletes: [] })
  // fetching 未登记 assetId。
  const anonymous: GalleryRun = baseRun(1, { phase: 'tracking', remoteId: REMOTE_ID_B, slots: [{ ...pendingSlot(1), remote: 'succeeded', save: 'fetching', assetId: null }] })
  assertInvalid({ version: 1, revision: 1, runs: [anonymous], assets: [], pendingDeletes: [] })
})

test('拒绝：asset 字段级畸形与交叉不变量', () => {
  const runId = newRunId()
  const assetId = newAssetId()
  const run: GalleryRun = baseRun(1, {
    runId, phase: 'settled', remoteId: REMOTE_ID_B,
    slots: [{ index: 1, remote: 'succeeded', save: 'saved', assetId, expiresAt: null, errorCode: null }],
  })
  const asset = {
    version: 1, assetId, runId, index: 1, kind: 'image',
    createdAt: '2026-12-16T08:33:10.000Z', mime: 'image/png',
    width: 1024, height: 1024, bytes: 2048, sha256: 'b'.repeat(64),
    favorite: false, revision: 1,
  }
  const indexFor = (assetOverrides: Record<string, unknown>): unknown => ({
    version: 1, revision: 1, runs: [run], assets: [{ ...asset, ...assetOverrides }], pendingDeletes: [],
  })
  assertInvalid(indexFor({ assetId: 'cwa-not-a-uuid' }))
  assertInvalid(indexFor({ runId: newRunId() }))
  assertInvalid(indexFor({ index: 2 }))
  assertInvalid(indexFor({ kind: 'video' }))
  assertInvalid(indexFor({ mime: 'image/webp' }))
  assertInvalid(indexFor({ width: 0 }))
  assertInvalid(indexFor({ height: -3 }))
  assertInvalid(indexFor({ bytes: 0 }))
  assertInvalid(indexFor({ sha256: 'short' }))
  assertInvalid(indexFor({ favorite: 'yes' }))
  assertInvalid(indexFor({ revision: 0 }))
  assertInvalid(indexFor({ createdAt: 'yesterday' }))
  // assetId 全局唯一。
  assertInvalid({ version: 1, revision: 1, runs: [run], assets: [asset, { ...asset }], pendingDeletes: [] })
  // (runId,index) 反向唯一。
  const twin = { ...asset, assetId: newAssetId() }
  assertInvalid({ version: 1, revision: 1, runs: [run], assets: [asset, twin], pendingDeletes: [] })
  // 槽指针与作品不一致（槽指向另一个 assetId）。
  const mismatchedSlot: GalleryRun = baseRun(1, {
    runId, phase: 'settled', remoteId: REMOTE_ID_B,
    slots: [{ index: 1, remote: 'succeeded', save: 'saved', assetId: newAssetId(), expiresAt: null, errorCode: null }],
  })
  assertInvalid({ version: 1, revision: 1, runs: [mismatchedSlot], assets: [asset], pendingDeletes: [] })
  // 槽 save 不是 saved/deleting 却有作品记录。
  const halfSaved: GalleryRun = baseRun(1, {
    runId, phase: 'settled', remoteId: REMOTE_ID_B,
    slots: [{ index: 1, remote: 'succeeded', save: 'fetching', assetId, expiresAt: null, errorCode: null }],
  })
  assertInvalid({ version: 1, revision: 1, runs: [halfSaved], assets: [asset], pendingDeletes: [] })
  // 指向不存在的 run。
  const orphan = { ...asset, runId: newRunId() }
  assertInvalid({ version: 1, revision: 1, runs: [run], assets: [orphan], pendingDeletes: [] })
})

test('拒绝：DeleteIntent 交叉不变量（槽必须 deleting 且指针一致、assetId 唯一）', () => {
  const runId = newRunId()
  const assetId = newAssetId()
  const run: GalleryRun = baseRun(1, {
    runId, phase: 'settled', remoteId: REMOTE_ID_B,
    slots: [{ index: 1, remote: 'succeeded', save: 'saved', assetId, expiresAt: null, errorCode: null }],
  })
  const asset = {
    version: 1, assetId, runId, index: 1, kind: 'image',
    createdAt: '2026-12-16T08:33:10.000Z', mime: 'image/png',
    width: 1, height: 1, bytes: 1, sha256: 'b'.repeat(64),
    favorite: false, revision: 1,
  }
  const intent = { assetId, runId, index: 1, startedAt: '2026-12-16T09:00:00.000Z' }
  const firstSlot = run.slots[0]
  if (firstSlot === undefined) throw new Error('fixture must carry one slot')
  const asDeleting: GalleryRun = { ...run, slots: [{ ...firstSlot, save: 'deleting' }] }
  // deleting 槽必须有 DeleteIntent。
  assertInvalid({ version: 1, revision: 1, runs: [asDeleting], assets: [asset], pendingDeletes: [] })
  // saved 槽却登记了 DeleteIntent。
  assertInvalid({ version: 1, revision: 1, runs: [run], assets: [asset], pendingDeletes: [intent] })
  // intent 指针与槽不一致。
  const otherIntent = { ...intent, assetId: newAssetId() }
  assertInvalid({ version: 1, revision: 1, runs: [asDeleting], assets: [asset], pendingDeletes: [otherIntent] })
  // intent 的 index 与槽不符。
  const wrongIndexIntent = { ...intent, index: 2 }
  assertInvalid({ version: 1, revision: 1, runs: [asDeleting], assets: [asset], pendingDeletes: [wrongIndexIntent] })
  // 坏 startedAt。
  assertInvalid({ version: 1, revision: 1, runs: [asDeleting], assets: [asset], pendingDeletes: [{ ...intent, startedAt: 'now' }] })
  // assetId 重复登记。
  const runB = baseRun(1, {
    phase: 'settled', remoteId: REMOTE_ID_B,
    slots: [{ index: 1, remote: 'succeeded', save: 'deleting', assetId, expiresAt: null, errorCode: null }],
  })
  assertInvalid({ version: 1, revision: 1, runs: [asDeleting, runB], assets: [asset], pendingDeletes: [intent, { ...intent, runId: runB.runId }] })
})

test('批量上限常量：单批 1–4（协议约束，不可配置）', () => {
  assert.equal(SLOTS_PER_RUN_MAX, 4)
})

test('拒绝消息不携带提示词与路径', () => {
  const error = assertInvalid(rawIndex({ runs: [rawRun({ prompt: '秘密提示词-内部标记', requestedCount: 9 })] }))
  assert.equal(error.message.includes('秘密提示词'), false)
})
