/**
 * errors 用例（设计规格 5.10）：分类表逐行（846608 → limit、45009 与频率语义
 * → rate-limit、权限语义 → permission、req_id 过期 → not-found、负载超限 →
 * limit、网络/超时 → retryable、其余回执 → invalid），平台原句
 * `wecom <cmd> answered <errcode>: <errmsg>` 一律保留；取消为 fatal。
 * 运行：`pnpm --filter @yootun/cordis-plugin-im-adapter-wecom test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { PlatformError } from '@deepseek-ai/cordis-plugin-im-core'
import { classify, classifyReceipt, kindOfReceipt, WECOM_RATE_LIMIT, WECOM_STREAM_EXPIRED } from '../src/errors.ts'

/** The message every receipt classification must keep verbatim. */
function sentence(cmd: string, errcode: number, errmsg: string): string {
  return `wecom ${cmd} answered ${errcode}: ${errmsg}`
}

test('846608 is a stream limit (the 10-minute window refusal)', () => {
  const error = classifyReceipt('aibot_respond_msg', WECOM_STREAM_EXPIRED, 'stream message update expired (>10 minutes), cannot update')
  assert.equal(error.kind, 'limit')
  assert.equal(error.code, WECOM_STREAM_EXPIRED)
  assert.equal(error.published, 'no')
  assert.equal(error.message, sentence('aibot_respond_msg', WECOM_STREAM_EXPIRED, 'stream message update expired (>10 minutes), cannot update'))
})

test('45009 and frequency wording are rate-limit', () => {
  assert.equal(kindOfReceipt(WECOM_RATE_LIMIT, 'api freq out of limit'), 'rate-limit')
  assert.equal(kindOfReceipt(0, '请求频率超限，请稍后再试'), 'rate-limit')
  assert.equal(kindOfReceipt(1, 'too many requests for this chat'), 'rate-limit')
})

test('the bare word rate names a rate limit, rate inside a word does not', () => {
  assert.equal(kindOfReceipt(0, 'rate limit exceeded'), 'rate-limit')
  assert.equal(kindOfReceipt(123, 'generate failed'), 'invalid')
  assert.equal(kindOfReceipt(123, 'moderate the content first'), 'invalid')
  assert.equal(kindOfReceipt(123, 'separate the audiences'), 'invalid')
})

test('permission wording is permission', () => {
  assert.equal(kindOfReceipt(0, '没有权限发送消息'), 'permission')
  assert.equal(kindOfReceipt(90500, 'need interactive first: the user has not messaged the bot'), 'permission')
})

test('an expired or unknown req_id is not-found', () => {
  assert.equal(kindOfReceipt(0, 'req_id not exist'), 'not-found')
  assert.equal(kindOfReceipt(80001, '回调已过期'), 'not-found')
})

test('size wording is limit', () => {
  assert.equal(kindOfReceipt(0, 'markdown content exceeds 20480 bytes'), 'limit')
  assert.equal(kindOfReceipt(45002, '消息内容超出限制'), 'limit')
})

test('every other receipt is invalid and keeps the platform sentence', () => {
  const error = classifyReceipt('aibot_send_msg', 98001, '无效的会话参数')
  assert.equal(error.kind, 'invalid')
  assert.equal(error.message, sentence('aibot_send_msg', 98001, '无效的会话参数'))
})

test('a classified PlatformError passes classify() through untouched', () => {
  const original = new PlatformError('rate-limit', 'wecom aibot_send_msg answered 45009: api freq out of limit', {
    code: WECOM_RATE_LIMIT,
    published: 'no',
  })
  assert.equal(classify(original), original)
})

test('transport failures and timeouts are retryable', () => {
  assert.equal(classify(new Error('socket hang up')).kind, 'retryable')
  assert.equal(classify(new TypeError('cannot read properties of undefined')).kind, 'retryable')
  // api.ts 的回执超时已经是 retryable 的 PlatformError（原样透传，第一分支覆盖）。
})

test('a cancellation is fatal with unknown publication', () => {
  const abort = new DOMException('The operation was aborted', 'AbortError')
  const error = classify(abort)
  assert.equal(error.kind, 'fatal')
  assert.equal(error.published, 'unknown')
})

test('a wrapped cancellation is fatal too', () => {
  const abort = new DOMException('The operation was aborted', 'AbortError')
  const wrapped = new Error('send failed', { cause: abort })
  assert.equal(classify(wrapped).kind, 'fatal')
})

test('a non-Error throw still classifies (retryable, message preserved when present)', () => {
  assert.equal(classify('wecom platform closed').kind, 'retryable')
})
