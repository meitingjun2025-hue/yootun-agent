/**
 * 零副作用拒绝判定的分类行为：只有 T 受理事务前白名单的自有错误码可释放确认资格，
 * 原型链属性名、框架包装码与未知码都不算明确拒绝；官方 MCP 客户端包装下的码只从
 * 完整、严格的 T 错误信封读出；错误码读取与用户文案按稳定码给出。
 * 信封与包装格式已按真实链路验证：T 的 `tool_error` 产出
 * `{"error":{code,message,retryable,requestId}}`（`requestId` 可为 null），
 * 官方 `createMcpToolDefinition` 对 `isError=true` 抛 `McpToolError`（code
 * `MCP_TOOL_ERROR`），`message` 为未改写的信封 JSON 文本。
 * 运行：`pnpm --filter @yootun/dsh-im-weixin-video test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  canonicalCreationErrorCodeOf,
  createFailureReply,
  failureCodeOf,
  isIdempotencyOutcomeCode,
  isZeroSideEffectRejection,
} from '../src/failure-reasons.ts'

/** 官方 MCP 客户端包装 isError 结果时的固定错误身份。 */
const MCP_WRAPPED_INFO = { name: 'McpToolError', code: 'MCP_TOOL_ERROR' } as const

/** 按 T `tool_error` 的信封形态构造错误文本；`requestId` 为 null 表示服务端无请求标识。 */
const envelopeTextOf = (code: string, requestId: string | null = 'req-1'): string =>
  JSON.stringify({ error: { code, message: 'synthetic detail', retryable: false, requestId } })

test('受理前零副作用拒绝只覆盖 T 受理事务前的白名单九码', () => {
  for (const code of [
    'MEDIA_ROBOT_QUOTA_EXHAUSTED',
    'MEDIA_ROBOT_QUOTA_NOT_FOUND',
    'MEDIA_BUDGET_EXHAUSTED',
    'MEDIA_ACTOR_BUDGET_EXHAUSTED',
    'MEDIA_MODEL_NOT_ALLOWED',
    'MEDIA_CHANNEL_NOT_CONFIGURED',
    'MEDIA_CHANNEL_INVALID',
    'MEDIA_PARAM_UNSUPPORTED_FOR_MODEL',
    'VALIDATION_ERROR',
  ]) {
    assert.equal(isZeroSideEffectRejection(code), true, code)
  }
})

test('限流与载荷缺失是受理后也会出现的码：保留解释但不作为零副作用证据', () => {
  assert.equal(isZeroSideEffectRejection('MEDIA_RATE_LIMITED'), false)
  assert.equal(isZeroSideEffectRejection('MEDIA_PAYLOAD_MISSING'), false)
})

test('幂等三类回执码单独识别：键已到达服务端但不是零副作用证据', () => {
  assert.equal(isIdempotencyOutcomeCode('IDEMPOTENCY_CONFLICT'), true)
  assert.equal(isIdempotencyOutcomeCode('IDEMPOTENCY_IN_PROGRESS'), true)
  assert.equal(isIdempotencyOutcomeCode('IDEMPOTENCY_OUTCOME_UNKNOWN'), true)
  assert.equal(isIdempotencyOutcomeCode('IDEMPOTENCY_RETRY_ME'), false)
  assert.equal(isIdempotencyOutcomeCode('MEDIA_ROBOT_QUOTA_EXHAUSTED'), false)
  assert.equal(isIdempotencyOutcomeCode(undefined), false)
})

test('零副作用拒绝不按原型链属性名与包装码判定', () => {
  assert.equal(isZeroSideEffectRejection('toString'), false)
  assert.equal(isZeroSideEffectRejection('constructor'), false)
  assert.equal(isZeroSideEffectRejection('hasOwnProperty'), false)
  assert.equal(isZeroSideEffectRejection(undefined), false)
  assert.equal(isZeroSideEffectRejection('MCP_TOOL_ERROR'), false)
  assert.equal(isZeroSideEffectRejection('INTERNAL_ERROR'), false)
  assert.equal(isZeroSideEffectRejection('workbench_call_timeout'), false)
})

test('规范化创建错误码：官方 MCP 包装下只从完整严格信封读出已知码', () => {
  assert.equal(canonicalCreationErrorCodeOf(MCP_WRAPPED_INFO, envelopeTextOf('MEDIA_BUDGET_EXHAUSTED')), 'MEDIA_BUDGET_EXHAUSTED')
  assert.equal(canonicalCreationErrorCodeOf(MCP_WRAPPED_INFO, envelopeTextOf('MEDIA_ACTOR_BUDGET_EXHAUSTED')), 'MEDIA_ACTOR_BUDGET_EXHAUSTED')
  assert.equal(canonicalCreationErrorCodeOf(MCP_WRAPPED_INFO, envelopeTextOf('MEDIA_MODEL_NOT_ALLOWED')), 'MEDIA_MODEL_NOT_ALLOWED')
  assert.equal(canonicalCreationErrorCodeOf(MCP_WRAPPED_INFO, envelopeTextOf('MEDIA_CHANNEL_NOT_CONFIGURED')), 'MEDIA_CHANNEL_NOT_CONFIGURED')
  assert.equal(canonicalCreationErrorCodeOf(MCP_WRAPPED_INFO, envelopeTextOf('MEDIA_ROBOT_QUOTA_EXHAUSTED')), 'MEDIA_ROBOT_QUOTA_EXHAUSTED')
  assert.equal(canonicalCreationErrorCodeOf(MCP_WRAPPED_INFO, envelopeTextOf('VALIDATION_ERROR')), 'VALIDATION_ERROR')
  assert.equal(canonicalCreationErrorCodeOf(MCP_WRAPPED_INFO, envelopeTextOf('IDEMPOTENCY_CONFLICT')), 'IDEMPOTENCY_CONFLICT')
  assert.equal(canonicalCreationErrorCodeOf(MCP_WRAPPED_INFO, envelopeTextOf('IDEMPOTENCY_IN_PROGRESS')), 'IDEMPOTENCY_IN_PROGRESS')
  assert.equal(canonicalCreationErrorCodeOf(MCP_WRAPPED_INFO, envelopeTextOf('IDEMPOTENCY_OUTCOME_UNKNOWN')), 'IDEMPOTENCY_OUTCOME_UNKNOWN')
  assert.equal(canonicalCreationErrorCodeOf(MCP_WRAPPED_INFO, envelopeTextOf('MEDIA_RATE_LIMITED')), 'MEDIA_RATE_LIMITED')
})

test('规范化创建错误码：requestId 为 null 的完整信封仍可读出码', () => {
  assert.equal(
    canonicalCreationErrorCodeOf(MCP_WRAPPED_INFO, envelopeTextOf('MEDIA_CHANNEL_NOT_CONFIGURED', null)),
    'MEDIA_CHANNEL_NOT_CONFIGURED',
  )
})

test('规范化创建错误码：非包装的结构化业务码直接采信已知集合成员', () => {
  assert.equal(
    canonicalCreationErrorCodeOf({ name: 'HarnessError', code: 'MEDIA_BUDGET_EXHAUSTED' }, '服务预算已耗尽'),
    'MEDIA_BUDGET_EXHAUSTED',
  )
  assert.equal(
    canonicalCreationErrorCodeOf({ name: 'McpToolError', code: 'IDEMPOTENCY_CONFLICT' }, '另一次说明文本'),
    'IDEMPOTENCY_CONFLICT',
  )
})

test('规范化创建错误码：非完整信封、夹带码文本与未知码一律从严不释放', () => {
  // 正文夹带业务码的非信封文本（外置探针 stray/plain 形态）。
  assert.equal(canonicalCreationErrorCodeOf(MCP_WRAPPED_INFO, 'synthetic MEDIA_ROBOT_QUOTA_EXHAUSTED'), undefined)
  assert.equal(canonicalCreationErrorCodeOf(MCP_WRAPPED_INFO, 'plain text without envelope'), undefined)
  // 缺任一信封字段的错误码都不完整：从严。
  assert.equal(
    canonicalCreationErrorCodeOf(MCP_WRAPPED_INFO, JSON.stringify({ error: { code: 'MEDIA_BUDGET_EXHAUSTED' } })),
    undefined,
  )
  assert.equal(
    canonicalCreationErrorCodeOf(MCP_WRAPPED_INFO, JSON.stringify({ error: { code: 'MEDIA_BUDGET_EXHAUSTED', message: 'x', retryable: false } })),
    undefined,
  )
  assert.equal(
    canonicalCreationErrorCodeOf(MCP_WRAPPED_INFO, JSON.stringify({ error: { code: 'MEDIA_BUDGET_EXHAUSTED', message: 'x', requestId: 'r' } })),
    undefined,
  )
  assert.equal(
    canonicalCreationErrorCodeOf(MCP_WRAPPED_INFO, JSON.stringify({ error: { code: 7, message: 'x', retryable: false, requestId: 'r' } })),
    undefined,
  )
  // 信封形态不符：error 非对象、顶层不是对象、顶层夹带额外键。
  assert.equal(canonicalCreationErrorCodeOf(MCP_WRAPPED_INFO, JSON.stringify({ error: ['MEDIA_BUDGET_EXHAUSTED'] })), undefined)
  assert.equal(canonicalCreationErrorCodeOf(MCP_WRAPPED_INFO, JSON.stringify('MEDIA_BUDGET_EXHAUSTED')), undefined)
  assert.equal(
    canonicalCreationErrorCodeOf(
      MCP_WRAPPED_INFO,
      JSON.stringify({ error: { code: 'MEDIA_BUDGET_EXHAUSTED', message: 'x', retryable: false, requestId: 'r' }, injected: true }),
    ),
    undefined,
  )
  // 完整信封但码不在已知集合：不释放。
  assert.equal(canonicalCreationErrorCodeOf(MCP_WRAPPED_INFO, envelopeTextOf('INTERNAL_ERROR')), undefined)
  assert.equal(canonicalCreationErrorCodeOf(MCP_WRAPPED_INFO, envelopeTextOf('MEDIA_REQUEST_REJECTED')), undefined)
  // 包装码借用了别的错误类型名：不解析信封。
  assert.equal(
    canonicalCreationErrorCodeOf({ name: 'OtherError', code: 'MCP_TOOL_ERROR' }, envelopeTextOf('MEDIA_BUDGET_EXHAUSTED')),
    undefined,
  )
  // 结构化身份缺失或为空。
  assert.equal(canonicalCreationErrorCodeOf(undefined, envelopeTextOf('MEDIA_BUDGET_EXHAUSTED')), undefined)
  assert.equal(canonicalCreationErrorCodeOf({ name: 'McpToolError', code: '' }, envelopeTextOf('MEDIA_BUDGET_EXHAUSTED')), undefined)
})

test('规范化创建错误码：信封里的空白码与原型链属性名都不命中', () => {
  assert.equal(canonicalCreationErrorCodeOf(MCP_WRAPPED_INFO, envelopeTextOf('')), undefined)
  assert.equal(canonicalCreationErrorCodeOf({ name: 'HarnessError', code: 'toString' }, ''), undefined)
})

test('错误码读取：结构化码优先，包装码从文本提取白名单业务码（仅解释用途）', () => {
  assert.equal(failureCodeOf('MEDIA_RATE_LIMITED', 'synthetic'), 'MEDIA_RATE_LIMITED')
  assert.equal(failureCodeOf('MCP_TOOL_ERROR', 'wrapped text MEDIA_PAYLOAD_MISSING — x'), 'MEDIA_PAYLOAD_MISSING')
  assert.equal(failureCodeOf(undefined, 'no business code'), undefined)
})

test('失败回复按码给出：受理前拒绝各码有中文原因与下一步，未知码走兜底整句', () => {
  assert.equal(createFailureReply('MEDIA_ROBOT_QUOTA_EXHAUSTED'), '您的生成次数已用完，请联系业务员增加额度。')
  assert.equal(createFailureReply('MEDIA_ROBOT_QUOTA_NOT_FOUND'), '您还没有可用的生成次数，请联系业务员开通。')
  assert.equal(createFailureReply('MEDIA_BUDGET_EXHAUSTED'), '生成服务额度已用完，请稍后再试或联系业务员处理。')
  assert.equal(createFailureReply('MEDIA_ACTOR_BUDGET_EXHAUSTED'), '您的账号生成额度已用完，请联系业务员处理。')
  assert.equal(createFailureReply('MEDIA_MODEL_NOT_ALLOWED'), '当前模型暂时不能生成，请联系业务员调整配置。')
  assert.equal(createFailureReply('MEDIA_CHANNEL_NOT_CONFIGURED'), '生成通道还没有配置好，请联系业务员处理。')
  assert.equal(createFailureReply('MEDIA_CHANNEL_INVALID'), '生成通道配置无效，请联系业务员处理。')
  assert.equal(createFailureReply('MEDIA_PARAM_UNSUPPORTED_FOR_MODEL'), '本次提交的参数当前模型不支持，请调整后重新确认；仍不行请联系业务员。')
  assert.equal(createFailureReply('VALIDATION_ERROR'), '提交的内容没有通过校验，请检查后重新确认；仍不行请联系业务员。')
  assert.equal(createFailureReply('MEDIA_RATE_LIMITED'), '提交太频繁了，请稍后再试。')
  assert.equal(createFailureReply('MEDIA_PAYLOAD_MISSING'), '图片没有收到，请重新发送。')
  assert.equal(createFailureReply('MEDIA_REQUEST_REJECTED'), '视频任务提交失败，请稍后重试；仍不行请联系业务员。')
  assert.equal(createFailureReply('toString'), '视频任务提交失败，请稍后重试；仍不行请联系业务员。')
  assert.equal(createFailureReply(undefined), '视频任务提交失败，请稍后重试；仍不行请联系业务员。')
})

test('所有回复整句不含错误码字样与管理员称谓', () => {
  for (const code of [
    'MEDIA_ROBOT_QUOTA_EXHAUSTED',
    'MEDIA_ROBOT_QUOTA_NOT_FOUND',
    'MEDIA_BUDGET_EXHAUSTED',
    'MEDIA_ACTOR_BUDGET_EXHAUSTED',
    'MEDIA_MODEL_NOT_ALLOWED',
    'MEDIA_CHANNEL_NOT_CONFIGURED',
    'MEDIA_CHANNEL_INVALID',
    'MEDIA_PARAM_UNSUPPORTED_FOR_MODEL',
    'VALIDATION_ERROR',
    'MEDIA_RATE_LIMITED',
    undefined,
  ]) {
    const reply = createFailureReply(code)
    assert.equal(/[A-Z_]{4,}/u.test(reply), false, `回复里不出现错误码：${reply}`)
    assert.equal(reply.includes('管理员'), false, '回复里不出现管理员')
  }
})
