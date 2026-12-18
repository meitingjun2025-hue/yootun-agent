/**
 * 创作台媒体投影测试（node --test）：受理快照与查询投影的严格解析——单图规范化
 * 成一个槽、批次不变量（槽位 1..N 升序、计数守恒、outputIndex 按成功槽依次
 * 0,1,2…、输出恰被引用一次、聚合状态匹配、恒 null 键）；受理数量不符时保全
 * 可信远端 id 并标记 countMismatch；跨快照单调校验（终态不回退不切换、同槽不
 * 换成图、受理身份与受理时刻不变、更新时间不减）。协议破坏一律返回
 * `protocolInvalid` 诊断（仅字段路径与期望），不携带远端原文。
 * 运行：`node --test tests/creative-projection.test.ts`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isRemoteTaskId, type RemoteTaskId } from '../src/host/ids.ts'
import {
  checkSnapshotMonotonicity,
  parseImageCreateAcceptance,
  parseImageTaskView,
  type ImageCreateAcceptance,
  type NormalizedImageView,
  type SlotCount,
} from '../src/host/projection.ts'

type Payload = Record<string, unknown>

/** 合成批次 id（服务端 id 形状，与真实前缀约定一致的安全字符集）。 */
const BATCH_ID = 'ark_image_batch_00000000000000000000000000000001'
/** 合成单图 id。 */
const SINGLE_ID = 'ark_image_00000000000000000000000000000001'

assert.ok(isRemoteTaskId(BATCH_ID) && isRemoteTaskId(SINGLE_ID))
/** 窄化后的批次 id(品牌类型入参)。 */
const BATCH_REMOTE_ID: RemoteTaskId = BATCH_ID
/** 窄化后的单图 id。 */
const SINGLE_REMOTE_ID: RemoteTaskId = SINGLE_ID
/** 另一批次 id(单调违例用)。 */
const OTHER_BATCH_ID = 'ark_image_batch_ffffffffffffffffffffffffffffffff'
assert.ok(isRemoteTaskId(OTHER_BATCH_ID))
const OTHER_BATCH_REMOTE_ID: RemoteTaskId = OTHER_BATCH_ID

/** 合成输出（§2.3 七键恒出现，允许 null 值）。 */
function imageOutput(url: string): Payload {
  return { type: 'image', url, expires_at: '2026-12-16T08:32:30Z', size: null, width: 1024, height: 1024, format: 'png' }
}

/** 合成批次槽位基线（画板 B 混合态：1、3 成功，2 运行，4 失败）。 */
const BATCH_ITEMS: readonly Payload[] = [
  { index: 1, status: 'succeeded', outputIndex: 0 },
  { index: 2, status: 'running', outputIndex: null },
  { index: 3, status: 'succeeded', outputIndex: 1 },
  { index: 4, status: 'failed', outputIndex: null, error: { code: 'MEDIA_REQUEST_REJECTED', message: 'Request rejected.', retryable: false } },
]

/** 合成批次输出基线（每次调用产出新数组，避免用例间共享可变对象）。 */
function batchOutputs(): Payload[] {
  return [imageOutput('https://example.invalid/a.png'), imageOutput('https://example.invalid/c.png')]
}

/** 合成批次查询投影（画板 B 混合态基线，§2.3 样例）。 */
function batchViewPayload(overrides: Payload = {}): Payload {
  return {
    id: BATCH_ID,
    channel: 'ark',
    kind: 'image',
    status: 'running',
    channel_status: null,
    result: null,
    created_at: '2026-12-15T08:32:00Z',
    updated_at: '2026-12-15T08:33:00Z',
    createdBy: 'demo-artist',
    robotId: null,
    request: { model: 'doubao-seedream-5-5-261028', size: '1K' },
    prompt: 'demo prompt',
    requestedCount: 4,
    succeededCount: 2,
    failedCount: 1,
    unknownCount: 0,
    items: [...BATCH_ITEMS],
    outputs: batchOutputs(),
    ...overrides,
  }
}

/** 合成单图查询投影（旧 MediaTaskGetResult 形态）。 */
function singleViewPayload(overrides: Payload = {}): Payload {
  return {
    id: SINGLE_ID,
    channel: 'ark',
    kind: 'image',
    status: 'succeeded',
    channel_status: 'FINISHED',
    created_at: '2026-12-15T08:32:00Z',
    updated_at: '2026-12-15T08:33:00Z',
    outputs: [imageOutput('https://example.invalid/a.png')],
    result: null,
    request: { model: 'doubao-seedream-5-5-261028' },
    prompt: 'demo prompt',
    createdBy: 'demo-artist',
    robotId: null,
    ...overrides,
  }
}

/** 合成受理快照（N=1 省略 requestedCount 的旧形态）。 */
function acceptancePayload(overrides: Payload = {}): Payload {
  return {
    id: SINGLE_ID,
    channel: 'ark',
    kind: 'image',
    status: 'queued',
    created_at: '2026-12-15T08:32:00Z',
    idempotentReplay: false,
    ...overrides,
  }
}

/** 解析一个批次投影；非 view 结果直接让用例失败。默认按 ark 通道核对。 */
function viewOf(payload: unknown, expectedId: RemoteTaskId, expectedChannel = 'ark'): NormalizedImageView {
  const parsed = parseImageTaskView(payload, expectedId, expectedChannel)
  if (parsed.kind !== 'view') throw new Error(`expected a view, got ${parsed.kind}: ${parsed.kind === 'protocolInvalid' ? parsed.reason : ''}`)
  return parsed.view
}

/** 解析一个受理快照；非 accepted 结果直接让用例失败。默认按 ark 通道核对。 */
function acceptanceOf(payload: unknown, requestedCount: SlotCount, expectedChannel = 'ark'): ImageCreateAcceptance {
  const parsed = parseImageCreateAcceptance(payload, requestedCount, expectedChannel)
  if (parsed.kind !== 'accepted') throw new Error(`expected an acceptance, got ${parsed.kind}: ${parsed.kind === 'protocolInvalid' ? parsed.reason : ''}`)
  return parsed.acceptance
}

// ---------------------------------------------------------------------------
// 受理快照（创建）
// ---------------------------------------------------------------------------

test('受理快照:省略 count 的单图受理解析为 1 张', () => {
  const acceptance = acceptanceOf(acceptancePayload(), 1)
  assert.equal(acceptance.remoteId, SINGLE_ID)
  assert.equal(acceptance.acceptedCount, 1)
  assert.equal(acceptance.requestedCount, 1)
  assert.equal(acceptance.countMismatch, false)
  assert.equal(acceptance.idempotentReplay, false)
  assert.equal(acceptance.createdAt, '2026-12-15T08:32:00Z')
})

test('受理快照:N>1 批次受理保留 requestedCount 与重放标记', () => {
  const payload = acceptancePayload({ id: BATCH_ID, requestedCount: 4, idempotentReplay: true })
  const acceptance = acceptanceOf(payload, 4)
  assert.equal(acceptance.acceptedCount, 4)
  assert.equal(acceptance.countMismatch, false)
  assert.equal(acceptance.idempotentReplay, true)
})

test('受理快照:显式 count 1 走单图原形态同样受理为 1 张', () => {
  const acceptance = acceptanceOf(acceptancePayload(), 1)
  assert.equal(acceptance.countMismatch, false)
})

test('受理快照:请求 4 张得到单图快照时保全可信 id 并标记数量不符', () => {
  const acceptance = acceptanceOf(acceptancePayload(), 4)
  assert.equal(acceptance.remoteId, SINGLE_ID)
  assert.equal(acceptance.acceptedCount, 1)
  assert.equal(acceptance.requestedCount, 4)
  assert.equal(acceptance.countMismatch, true)
})

test('受理快照:受理张数与请求不一致时全部标记数量不符', () => {
  for (const [requested, reported, accepted] of [
    [4, 2, 2],
    [2, 3, 3],
    [1, 2, 2],
  ] as const) {
    const payload = acceptancePayload({ id: BATCH_ID, requestedCount: reported })
    const acceptance = acceptanceOf(payload, requested as SlotCount)
    assert.equal(acceptance.acceptedCount, accepted)
    assert.equal(acceptance.countMismatch, true)
  }
})

test('受理快照:受理字段破坏时保全可信远端 id', () => {
  const parsed = parseImageCreateAcceptance(acceptancePayload({ status: 'running' }), 1, 'ark')
  assert.equal(parsed.kind, 'protocolInvalid')
  assert.ok(parsed.kind === 'protocolInvalid' && parsed.trustedRemoteId !== null && parsed.trustedRemoteId === SINGLE_ID)
})

test('受理快照:id 非法时无可信 id 可保全', () => {
  for (const id of ['', 'bad id with spaces', undefined]) {
    const payload = acceptancePayload(id === undefined ? { id: undefined } : { id })
    const parsed = parseImageCreateAcceptance(payload, 1, 'ark')
    assert.equal(parsed.kind, 'protocolInvalid')
    assert.ok(parsed.kind === 'protocolInvalid' && parsed.trustedRemoteId === null)
  }
})

test('受理快照:拒绝矩阵(status/kind/channel/replay/时间)', () => {
  const rejects: readonly Record<string, unknown>[] = [
    acceptancePayload({ status: 'succeeded' }),
    acceptancePayload({ kind: 'video' }),
    acceptancePayload({ channel: 'gemini' }),
    acceptancePayload({ channel: null }),
    acceptancePayload({ idempotentReplay: 'no' }),
    { ...acceptancePayload(), idempotentReplay: undefined },
    acceptancePayload({ created_at: '2026-12-15T08:32:00' }),
    acceptancePayload({ created_at: 17 }),
  ]
  for (const payload of rejects) {
    const parsed = parseImageCreateAcceptance(payload, 1, 'ark')
    assert.equal(parsed.kind, 'protocolInvalid', JSON.stringify(payload))
  }
})

test('受理快照:openai 通道受理解析(私有通道兼容)', () => {
  const payload = acceptancePayload({ id: 'openai_image_' + 'a'.repeat(32), channel: 'openai' })
  const parsed = parseImageCreateAcceptance(payload, 1, 'openai')
  assert.ok(parsed.kind === 'accepted')
  if (parsed.kind === 'accepted') {
    assert.equal(parsed.acceptance.remoteId, 'openai_image_' + 'a'.repeat(32))
    assert.equal(parsed.acceptance.acceptedCount, 1)
  }
})

test('受理快照:requestedCount 非严格整数或越界一律拒绝', () => {
  for (const requestedCount of [1, 5, 0, '4', 4.5, null, true]) {
    const payload = acceptancePayload({ id: BATCH_ID, requestedCount })
    const parsed = parseImageCreateAcceptance(payload, 4, 'ark')
    assert.equal(parsed.kind, 'protocolInvalid', `requestedCount=${String(requestedCount)}`)
    assert.ok(parsed.kind === 'protocolInvalid' && parsed.trustedRemoteId === BATCH_ID)
  }
})

test('受理快照:单图形态不得携带批次键(items)', () => {
  const payload = acceptancePayload({ items: [] })
  const parsed = parseImageCreateAcceptance(payload, 1, 'ark')
  assert.equal(parsed.kind, 'protocolInvalid')
})

test('受理快照:requestedCount null 属批次分支破坏而非单图', () => {
  const parsed = parseImageCreateAcceptance(acceptancePayload({ id: BATCH_ID, requestedCount: null }), 4, 'ark')
  assert.equal(parsed.kind, 'protocolInvalid')
})

// ---------------------------------------------------------------------------
// 查询投影(单图规范化与批次不变量)
// ---------------------------------------------------------------------------

test('批次查询:画板 B 混合态样例解析(槽位、输出、错误码)', () => {
  const view = viewOf(batchViewPayload(), BATCH_REMOTE_ID)
  assert.equal(view.remoteId, BATCH_ID)
  assert.equal(view.requestedCount, 4)
  assert.equal(view.createdAt, '2026-12-15T08:32:00Z')
  assert.equal(view.updatedAt, '2026-12-15T08:33:00Z')
  assert.deepEqual(view.slots, [
    { index: 1, status: 'succeeded', outputIndex: 0, errorCode: null },
    { index: 2, status: 'running', outputIndex: null, errorCode: null },
    { index: 3, status: 'succeeded', outputIndex: 1, errorCode: null },
    { index: 4, status: 'failed', outputIndex: null, errorCode: 'MEDIA_REQUEST_REJECTED' },
  ])
  assert.deepEqual(view.outputs, [
    { url: 'https://example.invalid/a.png', expiresAt: '2026-12-16T08:32:30Z', size: null, width: 1024, height: 1024, format: 'png' },
    { url: 'https://example.invalid/c.png', expiresAt: '2026-12-16T08:32:30Z', size: null, width: 1024, height: 1024, format: 'png' },
  ])
})

test('批次查询:槽 2 成功后槽 3 outputIndex 从 1 变 2 仍解析(产物按槽对应)', () => {
  const payload = batchViewPayload({
    status: 'partial',
    updated_at: '2026-12-15T08:34:00Z',
    succeededCount: 3,
    failedCount: 1,
    unknownCount: 0,
    items: [
      { index: 1, status: 'succeeded', outputIndex: 0 },
      { index: 2, status: 'succeeded', outputIndex: 1 },
      { index: 3, status: 'succeeded', outputIndex: 2 },
      { index: 4, status: 'failed', outputIndex: null, error: { code: 'MEDIA_REQUEST_REJECTED', message: 'x', retryable: false } },
    ],
    outputs: [imageOutput('https://example.invalid/a.png'), imageOutput('https://example.invalid/b.png'), imageOutput('https://example.invalid/c.png')],
  })
  const view = viewOf(payload, BATCH_REMOTE_ID)
  assert.equal(view.slots[2]?.outputIndex, 2)
  assert.equal(view.outputs[2]?.url, 'https://example.invalid/c.png')
})

test('单图查询:成功规范化为一个槽(outputIndex 0)', () => {
  const view = viewOf(singleViewPayload(), SINGLE_REMOTE_ID)
  assert.equal(view.requestedCount, 1)
  assert.deepEqual(view.slots, [{ index: 1, status: 'succeeded', outputIndex: 0, errorCode: null }])
  assert.equal(view.outputs.length, 1)
})

test('单图查询:失败与未知携带稳定错误码,排队运行不带输出', () => {
  for (const [status, errorCode] of [
    ['failed', 'MEDIA_REQUEST_REJECTED'],
    ['unknown', 'MEDIA_OUTCOME_UNKNOWN'],
    ['cancelled', null],
    ['expired', null],
  ] as const) {
    const overrides: Record<string, unknown> = { status, outputs: [] }
    if (errorCode !== null) overrides.error = { code: errorCode, message: 'static text', retryable: false }
    const view = viewOf(singleViewPayload(overrides), SINGLE_REMOTE_ID)
    assert.deepEqual(view.slots, [{ index: 1, status, outputIndex: null, errorCode }])
  }
  const queued = viewOf(singleViewPayload({ status: 'queued', outputs: [] }), SINGLE_REMOTE_ID)
  assert.equal(queued.slots[0]?.status, 'queued')
})

test('批次查询拒绝矩阵(缺行、序号、计数、状态、链接、配对、键)', () => {
  const slotError = { code: 'MEDIA_REQUEST_REJECTED', message: 'x', retryable: false }
  const rejects: readonly (readonly [string, Record<string, unknown>])[] = [
    ['items 少一行', { items: BATCH_ITEMS.slice(0, 3) }],
    ['重复序号', { items: [
      { index: 1, status: 'succeeded', outputIndex: 0 },
      { index: 2, status: 'running', outputIndex: null },
      { index: 2, status: 'succeeded', outputIndex: 1 },
      { index: 4, status: 'failed', outputIndex: null, error: slotError },
    ] }],
    ['序号不升序', { items: [
      { index: 2, status: 'running', outputIndex: null },
      { index: 1, status: 'succeeded', outputIndex: 0 },
      { index: 3, status: 'succeeded', outputIndex: 1 },
      { index: 4, status: 'failed', outputIndex: null, error: slotError },
    ] }],
    ['计数超出受理数', { succeededCount: 5 }],
    ['计数与槽位不符', { succeededCount: 3 }],
    ['失败计数不符', { failedCount: 0 }],
    ['未知状态串', { items: BATCH_ITEMS.with(1, { index: 2, status: 'finished', outputIndex: null }) }],
    ['url 空白', { outputs: batchOutputs().with(0, imageOutput('   ')) }],
    ['outputIndex 交换', { items: BATCH_ITEMS.with(0, { index: 1, status: 'succeeded', outputIndex: 1 }).with(2, { index: 3, status: 'succeeded', outputIndex: 0 }) }],
    ['outputIndex 跳跃', { items: BATCH_ITEMS.with(2, { index: 3, status: 'succeeded', outputIndex: 2 }) }],
    ['成功槽 outputIndex 缺失', { items: BATCH_ITEMS.with(0, { index: 1, status: 'succeeded', outputIndex: null }) }],
    ['非成功槽携带 outputIndex', { items: BATCH_ITEMS.with(1, { index: 2, status: 'running', outputIndex: 0 }) }],
    ['outputs 多一条', { outputs: [...batchOutputs(), imageOutput('https://example.invalid/d.png')] }],
    ['输出非 image', { outputs: batchOutputs().with(0, { ...imageOutput('https://example.invalid/a.png'), type: 'video' }) }],
    ['输出缺 url', { outputs: batchOutputs().with(0, { type: 'image', expires_at: null, size: null, width: null, height: null, format: null }) }],
    ['聚合状态不符', { status: 'succeeded' }],
    ['updated_at 早于 created_at', { updated_at: '2026-12-15T08:31:00Z' }],
    ['时间无时区', { updated_at: '2026-12-15T08:33:00' }],
    ['channel_status 恒 null', { channel_status: 'done' }],
    ['result 恒 null', { result: { raw: true } }],
    ['robotId 恒 null', { robotId: 'bot-1' }],
    ['缺 robotId 键', { robotId: undefined }],
    ['requestedCount 越界', { requestedCount: 5 }],
    ['requestedCount 字符串', { requestedCount: '4' }],
    ['布尔计数', { unknownCount: true }],
    ['queued 槽带 error', { items: BATCH_ITEMS.with(1, { index: 2, status: 'queued', outputIndex: null, error: slotError }) }],
    ['succeeded 槽带 error', { items: BATCH_ITEMS.with(0, { index: 1, status: 'succeeded', outputIndex: 0, error: slotError }) }],
    ['failed 槽缺 error', { items: BATCH_ITEMS.with(3, { index: 4, status: 'failed', outputIndex: null }) }],
    ['error 缺稳定码', { items: BATCH_ITEMS.with(3, { index: 4, status: 'failed', outputIndex: null, error: { message: 'x', retryable: false } }) }],
    ['kind 非 image', { kind: 'video' }],
    ['channel 未知', { channel: 'gemini' }],
    ['id 与请求不符', { id: 'ark_image_batch_ffffffffffffffffffffffffffffffff' }],
    ['id 非法字符', { id: 'bad id' }],
  ]
  for (const [name, patch] of rejects) {
    const parsed = parseImageTaskView(batchViewPayload(patch), BATCH_REMOTE_ID, 'ark')
    assert.equal(parsed.kind, 'protocolInvalid', name)
  }
})

test('单图查询:openai 通道视图解析(私有通道 result=null、产物带有效期)', () => {
  const openaiId = 'openai_image_' + 'b'.repeat(32)
  assert.ok(isRemoteTaskId(openaiId))
  const remoteId: RemoteTaskId = openaiId
  const payload = singleViewPayload({ id: remoteId, channel: 'openai', result: null })
  const view = viewOf(payload, remoteId, 'openai')
  assert.equal(view.requestedCount, 1)
  assert.deepEqual(view.slots, [{ index: 1, status: 'succeeded', outputIndex: 0, errorCode: null }])
  assert.equal(view.outputs.length, 1)
})

test('单图查询拒绝矩阵(输出与状态配对、id 匹配)', () => {
  const rejects: readonly (readonly [string, Record<string, unknown>])[] = [
    ['成功但无输出', { outputs: [] }],
    ['成功但两个输出', { outputs: [imageOutput('https://example.invalid/a.png'), imageOutput('https://example.invalid/b.png')] }],
    ['失败携带输出', { status: 'failed', outputs: [imageOutput('https://example.invalid/a.png')], error: { code: 'MEDIA_REQUEST_REJECTED', message: 'x', retryable: false } }],
    ['成功携带 error', { error: { code: 'MEDIA_REQUEST_REJECTED', message: 'x', retryable: false } }],
    ['排队携带 error', { status: 'queued', outputs: [], error: { code: 'MEDIA_REQUEST_REJECTED', message: 'x', retryable: false } }],
    ['未知状态串', { status: 'finished', outputs: [] }],
    ['id 与请求不符', { id: 'ark_image_ffffffffffffffffffffffffffffffff' }],
    ['输出缺 format 键', { outputs: [{ type: 'image', url: 'https://example.invalid/a.png', expires_at: null, size: null, width: null, height: null }] }],
    ['宽度为布尔', { outputs: [{ ...imageOutput('https://example.invalid/a.png'), width: true }] }],
  ]
  for (const [name, patch] of rejects) {
    const parsed = parseImageTaskView(singleViewPayload(patch), SINGLE_REMOTE_ID, 'ark')
    assert.equal(parsed.kind, 'protocolInvalid', name)
  }
})

test('查询投影:非对象与缺 id 拒绝', () => {
  for (const payload of [null, 42, 'text', [], {}, { error: { code: 'X', message: 'x', retryable: false } }]) {
    const parsed = parseImageTaskView(payload, BATCH_REMOTE_ID, 'ark')
    assert.equal(parsed.kind, 'protocolInvalid', JSON.stringify(payload))
  }
})

test('受理快照:受理通道与请求通道不符即协议破坏(保全可信 id)', () => {
  const parsed = parseImageCreateAcceptance(acceptancePayload({ channel: 'openai' }), 1, 'ark')
  assert.equal(parsed.kind, 'protocolInvalid')
  assert.ok(parsed.kind === 'protocolInvalid' && parsed.trustedRemoteId === SINGLE_ID)
})

test('查询投影:视图通道与被查 run 通道不符即协议破坏', () => {
  const parsed = parseImageTaskView(singleViewPayload({ channel: 'openai' }), SINGLE_REMOTE_ID, 'ark')
  assert.equal(parsed.kind, 'protocolInvalid')
  const batchParsed = parseImageTaskView(batchViewPayload({ channel: 'ark' }), BATCH_REMOTE_ID, 'openai')
  assert.equal(batchParsed.kind, 'protocolInvalid')
})

// ---------------------------------------------------------------------------
// 跨快照单调校验
// ---------------------------------------------------------------------------

/** 手造规范化视图(绕过解析,直接构造单调性输入)。 */
function manualView(overrides: Partial<NormalizedImageView> = {}): NormalizedImageView {
  return {
    remoteId: BATCH_REMOTE_ID,
    requestedCount: 4,
    createdAt: '2026-12-15T08:32:00Z',
    updatedAt: '2026-12-15T08:33:00Z',
    slots: [
      { index: 1, status: 'succeeded', outputIndex: 0, errorCode: null },
      { index: 2, status: 'running', outputIndex: null, errorCode: null },
      { index: 3, status: 'succeeded', outputIndex: 1, errorCode: null },
      { index: 4, status: 'failed', outputIndex: null, errorCode: 'MEDIA_REQUEST_REJECTED' },
    ],
    outputs: [imageOutput('https://example.invalid/a.png'), imageOutput('https://example.invalid/c.png')].map((output) => ({
      url: String(output.url),
      expiresAt: '2026-12-16T08:32:30Z',
      size: null,
      width: 1024,
      height: 1024,
      format: 'png',
    })),
    ...overrides,
  }
}

test('单调校验:首查(无前照)恒通过', () => {
  assert.deepEqual(checkSnapshotMonotonicity(null, manualView()), [])
})

test('单调校验:画板 B 主样例推进(槽 2 成功、槽 3 下标重排)无违例', () => {
  const previous = viewOf(batchViewPayload(), BATCH_REMOTE_ID)
  const next = viewOf(batchViewPayload({
    status: 'partial',
    updated_at: '2026-12-15T08:34:00Z',
    succeededCount: 3,
    failedCount: 1,
    unknownCount: 0,
    items: [
      { index: 1, status: 'succeeded', outputIndex: 0 },
      { index: 2, status: 'succeeded', outputIndex: 1 },
      { index: 3, status: 'succeeded', outputIndex: 2 },
      { index: 4, status: 'failed', outputIndex: null, error: { code: 'MEDIA_REQUEST_REJECTED', message: 'x', retryable: false } },
    ],
    outputs: [imageOutput('https://example.invalid/a.png'), imageOutput('https://example.invalid/b.png'), imageOutput('https://example.invalid/c.png')],
  }), BATCH_REMOTE_ID)
  assert.deepEqual(checkSnapshotMonotonicity(previous, next), [])
})

test('单调校验:queued→running→终态前向推进无违例', () => {
  const queued = manualView({
    slots: [
      { index: 1, status: 'queued', outputIndex: null, errorCode: null },
      { index: 2, status: 'queued', outputIndex: null, errorCode: null },
    ],
    outputs: [],
    requestedCount: 2,
  })
  const running = manualView({
    requestedCount: 2,
    slots: [
      { index: 1, status: 'running', outputIndex: null, errorCode: null },
      { index: 2, status: 'queued', outputIndex: null, errorCode: null },
    ],
    outputs: [],
  })
  const settled = manualView({
    requestedCount: 2,
    updatedAt: '2026-12-15T08:40:00Z',
    slots: [
      { index: 1, status: 'succeeded', outputIndex: 0, errorCode: null },
      { index: 2, status: 'unknown', outputIndex: null, errorCode: 'MEDIA_OUTCOME_UNKNOWN' },
    ],
    outputs: [{ url: 'https://example.invalid/a.png', expiresAt: null, size: null, width: null, height: null, format: null }],
  })
  assert.deepEqual(checkSnapshotMonotonicity(queued, running), [])
  assert.deepEqual(checkSnapshotMonotonicity(running, settled), [])
})

test('单调校验:违例矩阵(回退、切换、换图、时间、身份、张数)', () => {
  const base = manualView()
  const violationsOf = (next: NormalizedImageView) => checkSnapshotMonotonicity(base, next)

  // 终态回退:槽 4 failed → running。
  assert.deepEqual(
    violationsOf(manualView({ slots: base.slots.with(3, { index: 4, status: 'running', outputIndex: null, errorCode: null }) })),
    [{ slot: 4, reason: 'terminal-regression' }],
  )
  // 终态切换:槽 1 succeeded → failed。
  assert.deepEqual(
    violationsOf(manualView({ slots: base.slots.with(0, { index: 1, status: 'failed', outputIndex: null, errorCode: 'MEDIA_REQUEST_REJECTED' }) })),
    [{ slot: 1, reason: 'terminal-switch' }],
  )
  // 同槽换成图:槽 3 的产物 URL 改变。
  assert.deepEqual(
    violationsOf(manualView({ outputs: [{ url: 'https://example.invalid/a.png', expiresAt: null, size: null, width: null, height: null, format: null }, { url: 'https://example.invalid/other.png', expiresAt: null, size: null, width: null, height: null, format: null }] })),
    [{ slot: 3, reason: 'output-changed' }],
  )
  // 更新时间回退。
  assert.deepEqual(violationsOf(manualView({ updatedAt: '2026-12-15T08:32:00Z' })), [{ slot: 0, reason: 'time-regressed' }])
  // 受理身份改变。
  assert.deepEqual(violationsOf(manualView({ remoteId: OTHER_BATCH_REMOTE_ID })), [
    { slot: 0, reason: 'identity-changed' },
  ])
  // 受理时刻改变。
  assert.deepEqual(violationsOf(manualView({ createdAt: '2026-12-15T08:35:00Z' })), [{ slot: 0, reason: 'identity-changed' }])
  // 张数改变。
  assert.deepEqual(
    violationsOf(manualView({ requestedCount: 3, slots: base.slots.slice(0, 3) })),
    [{ slot: 0, reason: 'count-changed' }],
  )
})

test('单调校验:多个违例逐槽并列报告', () => {
  const base = manualView()
  const slot1 = base.slots[0]
  const slot3 = base.slots[2]
  assert.ok(slot1 !== undefined && slot3 !== undefined)
  const next = manualView({
    slots: [
      slot1,
      { index: 2, status: 'queued', outputIndex: null, errorCode: null },
      slot3,
      { index: 4, status: 'succeeded', outputIndex: 1, errorCode: null },
    ],
  })
  assert.deepEqual(checkSnapshotMonotonicity(base, next), [
    { slot: 2, reason: 'terminal-regression' },
    { slot: 4, reason: 'terminal-switch' },
  ])
})
