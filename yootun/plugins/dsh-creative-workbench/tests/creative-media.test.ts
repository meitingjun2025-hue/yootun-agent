/**
 * 创作台媒体 MCP 适配测试（node --test）：封闭 caller（creative-workbench）与
 * 工具名（仅 workbench_image_task_create / workbench_media_task_get）的参数组装
 * （count=1 省略外层键、confirm 恒 true、幂等键与请求原样透传、AbortSignal 显式
 * 传递），三类失败的正交区分（连接器错误：调用前拒绝 vs 结果不明；工具错误信封：
 * 结构化提取；协议异常：保全可信远端 id），受理数量不符时保全可信 id，创建路径
 * 绝不二次调用，查询 MEDIA_TASK_NOT_FOUND 与其他信封分开。假 face 只替换最外层
 * 连接器调用，分类与解析全部走真实实现。
 * 运行：`node --test tests/creative-media.test.ts`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { WorkbenchMcpError, type WorkbenchCaller, type WorkbenchDomain } from '@yootun/dsh-workbench-mcp'
import { isRemoteTaskId, type RemoteTaskId } from '../src/host/ids.ts'
import {
  asIdempotencyKey,
  createImageTask,
  getImageTask,
  IMAGE_CREATE_TOOL_NAME,
  isIdempotencyKey,
  MEDIA_GET_TOOL_NAME,
  type CreativeMediaConnector,
  type ImageCreateCommand,
  type ImageCreateOutcome,
  type ImageTaskGetOutcome,
  type SlotCount,
} from '../src/host/media.ts'

type Payload = Record<string, unknown>

const BATCH_ID = 'ark_image_batch_00000000000000000000000000000001'
const SINGLE_ID = 'ark_image_00000000000000000000000000000001'
assert.ok(isRemoteTaskId(BATCH_ID) && isRemoteTaskId(SINGLE_ID))
const BATCH_REMOTE_ID: RemoteTaskId = BATCH_ID
const SINGLE_REMOTE_ID: RemoteTaskId = SINGLE_ID

/** 合成受理解析结果：单图为缺 requestedCount 的旧形态；批次带 requestedCount。 */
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

/** 合成批次查询投影（画板 B 混合态）。 */
function batchViewPayload(overrides: Payload = {}): Payload {
  const slotError = { code: 'MEDIA_REQUEST_REJECTED', message: 'Request rejected.', retryable: false }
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
    items: [
      { index: 1, status: 'succeeded', outputIndex: 0 },
      { index: 2, status: 'running', outputIndex: null },
      { index: 3, status: 'succeeded', outputIndex: 1 },
      { index: 4, status: 'failed', outputIndex: null, error: slotError },
    ],
    outputs: [
      { type: 'image', url: 'https://example.invalid/a.png', expires_at: '2026-12-16T08:32:30Z', size: null, width: 1024, height: 1024, format: 'png' },
      { type: 'image', url: 'https://example.invalid/c.png', expires_at: '2026-12-16T08:32:42Z', size: null, width: 1024, height: 1024, format: 'png' },
    ],
    ...overrides,
  }
}

/** 合成服务端稳定错误信封（isError 路径的 payload）。 */
function errorEnvelope(code: string, retryable = false): Payload {
  return { error: { code, message: 'static text', retryable, requestId: 'req-1' } }
}

// ---------------------------------------------------------------------------
// 假连接器 face（只替换最外层 callTool;分类与解析走真实实现）
// ---------------------------------------------------------------------------

/** 一次被记录的连接器调用。 */
interface RecordedCall {
  readonly caller: WorkbenchCaller
  readonly domain: WorkbenchDomain
  readonly name: string
  readonly args: unknown
  readonly signal: AbortSignal | undefined
}

/** 脚本条目:成功返回结构化载荷,或抛出任意错误。 */
type ScriptEntry = { readonly structured?: unknown } | { readonly throws: unknown }

function scriptedConnector(entries: readonly ScriptEntry[]): { connector: CreativeMediaConnector; calls: RecordedCall[] } {
  const calls: RecordedCall[] = []
  let index = 0
  const connector: CreativeMediaConnector = {
    callTool: (caller, domain, name, args, signal) => {
      calls.push({ caller, domain, name, args, signal })
      const entry = entries[Math.min(index, entries.length - 1)]
      index += 1
      // 空脚本是测试装配错误:落回 undefined structuredContent 让断言显式失败。
      if (entry === undefined) return Promise.resolve({ structuredContent: undefined, content: null })
      if ('throws' in entry) return Promise.reject(entry.throws)
      return Promise.resolve({ structuredContent: entry.structured, content: null })
    },
  }
  return { connector, calls }
}

/** 已解析的通道请求基线（catalog 职责;此处为合法最小形状）。 */
const BASE_REQUEST = {
  channel: 'ark',
  model: 'doubao-seedream-5-5-261028',
  prompt: '高山湖泊与白帆，复古旅行海报',
  size: '1K',
  output_format: 'png',
  background: 'auto',
  optimize_prompt_options: { mode: 'standard' },
  watermark: false,
} as const

/** 组装创建命令（幂等键经真实窄化入口）。 */
function createCommand(count: SlotCount = 1): ImageCreateCommand {
  return { request: { ...BASE_REQUEST }, count, idempotencyKey: asIdempotencyKey('demo-creative-intent-001') }
}

/** 断言创建结果为 accepted 并窄化类型。 */
function assertAccepted(outcome: ImageCreateOutcome): Extract<ImageCreateOutcome, { kind: 'accepted' }> {
  if (outcome.kind !== 'accepted') assert.fail(`expected accepted, got ${outcome.kind}`)
  return outcome
}

/** 断言查询结果为 view 并窄化类型。 */
function assertView(outcome: ImageTaskGetOutcome): Extract<ImageTaskGetOutcome, { kind: 'view' }> {
  if (outcome.kind !== 'view') assert.fail(`expected view, got ${outcome.kind}`)
  return outcome
}

// ---------------------------------------------------------------------------
// 创建:参数组装
// ---------------------------------------------------------------------------

test('create:count=1 省略外层 count 键,confirm 恒 true,signal 透传', async () => {
  const controller = new AbortController()
  const { connector, calls } = scriptedConnector([{ structured: acceptancePayload() }])
  const outcome = await createImageTask(connector, createCommand(1), controller.signal)
  assertAccepted(outcome)
  assert.equal(calls.length, 1)
  const call = calls[0]
  assert.ok(call !== undefined)
  assert.equal(call.caller, 'creative-workbench')
  assert.equal(call.domain, 'image')
  assert.equal(call.name, IMAGE_CREATE_TOOL_NAME)
  assert.equal(call.signal, controller.signal)
  assert.deepEqual(call.args, {
    request: { ...BASE_REQUEST },
    confirm: true,
    idempotencyKey: 'demo-creative-intent-001',
  })
  const args = call.args as Record<string, unknown>
  assert.equal('count' in args, false)
})

test('create:count=4 携带外层 count,请求与幂等键原样透传', async () => {
  const { connector, calls } = scriptedConnector([{ structured: acceptancePayload({ id: BATCH_ID, requestedCount: 4 }) }])
  const outcome = await createImageTask(connector, createCommand(4), new AbortController().signal)
  assert.equal(assertAccepted(outcome).acceptedCount, 4)
  assert.deepEqual(calls[0]?.args, {
    request: { ...BASE_REQUEST },
    confirm: true,
    idempotencyKey: 'demo-creative-intent-001',
    count: 4,
  })
})

// ---------------------------------------------------------------------------
// 创建:受理与数量不符
// ---------------------------------------------------------------------------

test('create:单图受理解析为 1 张且无数量不符', async () => {
  const { connector } = scriptedConnector([{ structured: acceptancePayload({ idempotentReplay: true }) }])
  const outcome = assertAccepted(await createImageTask(connector, createCommand(1), new AbortController().signal))
  assert.equal(outcome.remoteId, SINGLE_ID)
  assert.equal(outcome.acceptedCount, 1)
  assert.equal(outcome.requestedCount, 1)
  assert.equal(outcome.countMismatch, false)
  assert.equal(outcome.idempotentReplay, true)
  assert.equal(outcome.createdAt, '2026-12-15T08:32:00Z')
})

test('create:请求 4 张得到单图快照时保全可信 id 并标记数量不符', async () => {
  const { connector } = scriptedConnector([{ structured: acceptancePayload() }])
  const outcome = assertAccepted(await createImageTask(connector, createCommand(4), new AbortController().signal))
  assert.equal(outcome.remoteId, SINGLE_ID)
  assert.equal(outcome.acceptedCount, 1)
  assert.equal(outcome.requestedCount, 4)
  assert.equal(outcome.countMismatch, true)
})

test('create:受理字段破坏时报协议异常且保全可信 id', async () => {
  const { connector } = scriptedConnector([{ structured: acceptancePayload({ status: 'running' }) }])
  const outcome = await createImageTask(connector, createCommand(1), new AbortController().signal)
  if (outcome.kind !== 'protocolInvalid') assert.fail(`expected protocolInvalid, got ${outcome.kind}`)
  assert.equal(outcome.trustedRemoteId, SINGLE_ID)
})

test('create:id 非法时协议异常且无可信 id', async () => {
  const { connector } = scriptedConnector([{ structured: acceptancePayload({ id: 'bad id' }) }])
  const outcome = await createImageTask(connector, createCommand(1), new AbortController().signal)
  if (outcome.kind !== 'protocolInvalid') assert.fail(`expected protocolInvalid, got ${outcome.kind}`)
  assert.equal(outcome.trustedRemoteId, null)
})

test('create:structuredContent 缺失时报协议异常', async () => {
  const { connector } = scriptedConnector([{}])
  const outcome = await createImageTask(connector, createCommand(1), new AbortController().signal)
  assert.equal(outcome.kind, 'protocolInvalid')
})

// ---------------------------------------------------------------------------
// 创建:三类失败的正交区分
// ---------------------------------------------------------------------------

test('create:结构化信封(isError=false 场景)投影为 rejected 且不泄露原文', async () => {
  const { connector } = scriptedConnector([{ structured: errorEnvelope('MEDIA_MODEL_NOT_ALLOWED', true) }])
  const outcome = await createImageTask(connector, createCommand(1), new AbortController().signal)
  if (outcome.kind !== 'rejected') assert.fail(`expected rejected, got ${outcome.kind}`)
  assert.deepEqual(outcome.envelope, { code: 'MEDIA_MODEL_NOT_ALLOWED', retryable: true, requestId: 'req-1' })
})

test('create:isError 信封(call_failed payload)投影为 rejected', async () => {
  const { connector } = scriptedConnector([{ throws: new WorkbenchMcpError('workbench_call_failed', 'business failure', errorEnvelope('MEDIA_BUDGET_EXHAUSTED')) }])
  const outcome = await createImageTask(connector, createCommand(1), new AbortController().signal)
  if (outcome.kind !== 'rejected') assert.fail(`expected rejected, got ${outcome.kind}`)
  assert.equal(outcome.envelope.code, 'MEDIA_BUDGET_EXHAUSTED')
  assert.equal(outcome.envelope.requestId, 'req-1')
})

test('create:IDEMPOTENCY_OUTCOME_UNKNOWN 投影为结果不明(绝不重发)', async () => {
  for (const entry of [
    { structured: errorEnvelope('IDEMPOTENCY_OUTCOME_UNKNOWN') },
    { throws: new WorkbenchMcpError('workbench_call_failed', 'business failure', errorEnvelope('IDEMPOTENCY_OUTCOME_UNKNOWN')) },
  ] as const) {
    const { connector } = scriptedConnector([entry])
    const outcome = await createImageTask(connector, createCommand(1), new AbortController().signal)
    if (outcome.kind !== 'outcomeUnknown') assert.fail(`expected outcomeUnknown, got ${outcome.kind}`)
    assert.equal(outcome.source, 'envelope')
    assert.equal(outcome.code, 'IDEMPOTENCY_OUTCOME_UNKNOWN')
  }
})

test('create:调用前拒绝投影为 notAttempted(请求未发出)', async () => {
  for (const code of [
    'workbench_not_activated',
    'workbench_credential_unavailable',
    'workbench_tool_denied',
    'workbench_tool_unavailable',
    'workbench_unavailable',
    'workbench_unauthorized',
  ] as const) {
    const { connector } = scriptedConnector([{ throws: new WorkbenchMcpError(code, 'diagnostic only') }])
    const outcome = await createImageTask(connector, createCommand(1), new AbortController().signal)
    if (outcome.kind !== 'notAttempted') assert.fail(`expected notAttempted for ${code}, got ${outcome.kind}`)
    assert.equal(outcome.connectorCode, code)
  }
})

test('create:传输与协议失败投影为结果不明(不推断未受理)', async () => {
  for (const code of [
    'workbench_call_timeout',
    'workbench_call_cancelled',
    'workbench_network_error',
    'workbench_protocol_error',
    'workbench_server_error',
  ] as const) {
    const { connector } = scriptedConnector([{ throws: new WorkbenchMcpError(code, 'diagnostic only') }])
    const outcome = await createImageTask(connector, createCommand(1), new AbortController().signal)
    if (outcome.kind !== 'outcomeUnknown') assert.fail(`expected outcomeUnknown for ${code}, got ${outcome.kind}`)
    assert.equal(outcome.source, 'connector')
    assert.equal(outcome.code, code)
  }
})

test('create:call_failed 缺稳定信封时协议异常且无可信 id', async () => {
  for (const payload of [undefined, { error: { message: 'x' } }]) {
    const { connector } = scriptedConnector([{ throws: new WorkbenchMcpError('workbench_call_failed', 'business failure', payload) }])
    const outcome = await createImageTask(connector, createCommand(1), new AbortController().signal)
    if (outcome.kind !== 'protocolInvalid') assert.fail(`expected protocolInvalid, got ${outcome.kind}`)
    assert.equal(outcome.trustedRemoteId, null)
  }
})

test('create:连接器失败后绝不二次调用(创建禁止重发)', async () => {
  for (const entry of [
    { throws: new WorkbenchMcpError('workbench_call_timeout', 'diagnostic only') },
    { throws: new WorkbenchMcpError('workbench_call_failed', 'business failure', errorEnvelope('IDEMPOTENCY_CONFLICT')) },
  ] as const) {
    const { connector, calls } = scriptedConnector([entry])
    await createImageTask(connector, createCommand(1), new AbortController().signal)
    assert.equal(calls.length, 1)
  }
})

test('create:非连接器异常原样抛出', async () => {
  const { connector } = scriptedConnector([{ throws: new TypeError('programming error') }])
  await assert.rejects(
    createImageTask(connector, createCommand(1), new AbortController().signal),
    TypeError,
  )
})

// ---------------------------------------------------------------------------
// 查询
// ---------------------------------------------------------------------------

test('get:批次视图解析,caller/domain/工具名与 signal 正确', async () => {
  const controller = new AbortController()
  const { connector, calls } = scriptedConnector([{ structured: batchViewPayload() }])
  const outcome = assertView(await getImageTask(connector, BATCH_REMOTE_ID, controller.signal, 'ark'))
  assert.equal(outcome.view.remoteId, BATCH_ID)
  assert.equal(outcome.view.slots.length, 4)
  const call = calls[0]
  assert.ok(call !== undefined)
  assert.equal(call.caller, 'creative-workbench')
  assert.equal(call.domain, 'media')
  assert.equal(call.name, MEDIA_GET_TOOL_NAME)
  assert.equal(call.signal, controller.signal)
  assert.deepEqual(call.args, { id: BATCH_ID })
})

test('get:单图查询规范化为一个槽', async () => {
  const { connector } = scriptedConnector([{ structured: {
    id: SINGLE_ID, channel: 'ark', kind: 'image', status: 'succeeded', channel_status: 'FINISHED',
    created_at: '2026-12-15T08:32:00Z', updated_at: '2026-12-15T08:33:00Z',
    outputs: [{ type: 'image', url: 'https://example.invalid/a.png', expires_at: null, size: null, width: null, height: null, format: 'png' }],
    result: null, request: {}, prompt: 'demo', createdBy: 'demo-artist', robotId: null,
  } }])
  const outcome = assertView(await getImageTask(connector, SINGLE_REMOTE_ID, new AbortController().signal, 'ark'))
  assert.equal(outcome.view.requestedCount, 1)
  assert.deepEqual(outcome.view.slots, [{ index: 1, status: 'succeeded', outputIndex: 0, errorCode: null }])
})

test('get:MEDIA_TASK_NOT_FOUND 与其他信封分开(两种信封路径)', async () => {
  for (const entry of [
    { structured: errorEnvelope('MEDIA_TASK_NOT_FOUND') },
    { throws: new WorkbenchMcpError('workbench_call_failed', 'business failure', errorEnvelope('MEDIA_TASK_NOT_FOUND')) },
  ] as const) {
    const { connector } = scriptedConnector([entry])
    const outcome = await getImageTask(connector, BATCH_REMOTE_ID, new AbortController().signal, 'ark')
    assert.equal(outcome.kind, 'taskNotFound')
  }
  const { connector } = scriptedConnector([{ throws: new WorkbenchMcpError('workbench_call_failed', 'business failure', errorEnvelope('CREATIVE_FORBIDDEN')) }])
  const outcome = await getImageTask(connector, BATCH_REMOTE_ID, new AbortController().signal, 'ark')
  if (outcome.kind !== 'rejected') assert.fail(`expected rejected, got ${outcome.kind}`)
  assert.equal(outcome.envelope.code, 'CREATIVE_FORBIDDEN')
})

test('get:连接器错误原样保留稳定码(查询失败只重试读)', async () => {
  for (const code of ['workbench_call_timeout', 'workbench_network_error', 'workbench_server_error', 'workbench_not_activated'] as const) {
    const { connector } = scriptedConnector([{ throws: new WorkbenchMcpError(code, 'diagnostic only') }])
    const outcome = await getImageTask(connector, BATCH_REMOTE_ID, new AbortController().signal, 'ark')
    if (outcome.kind !== 'connector') assert.fail(`expected connector for ${code}, got ${outcome.kind}`)
    assert.equal(outcome.code, code)
  }
})

test('get:响应 id 与请求 id 不符时报协议异常', async () => {
  const { connector } = scriptedConnector([{ structured: batchViewPayload({ id: SINGLE_ID }) }])
  const outcome = await getImageTask(connector, BATCH_REMOTE_ID, new AbortController().signal, 'ark')
  assert.equal(outcome.kind, 'protocolInvalid')
})

test('get:非连接器异常原样抛出', async () => {
  const { connector } = scriptedConnector([{ throws: new RangeError('programming error') }])
  await assert.rejects(getImageTask(connector, BATCH_REMOTE_ID, new AbortController().signal, 'ark'), RangeError)
})

// ---------------------------------------------------------------------------
// 幂等键窄化
// ---------------------------------------------------------------------------

test('幂等键:1-128 字符边界与非法值', () => {
  assert.equal(isIdempotencyKey('demo-creative-intent-001'), true)
  assert.equal(isIdempotencyKey('a'), true)
  assert.equal(isIdempotencyKey('x'.repeat(128)), true)
  assert.equal(isIdempotencyKey(''), false)
  assert.equal(isIdempotencyKey('x'.repeat(129)), false)
  assert.throws(() => asIdempotencyKey(''), Error)
  assert.throws(() => asIdempotencyKey('x'.repeat(129)), Error)
})
