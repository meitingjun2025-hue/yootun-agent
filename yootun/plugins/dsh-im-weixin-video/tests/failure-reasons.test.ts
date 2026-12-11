import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createFailureReply, failureCodeOf } from '../src/failure-reasons.ts'

test('the error code is read from the structured code, else from the raw message', () => {
  assert.equal(failureCodeOf('MEDIA_RATE_LIMITED', 'Rate limited.'), 'MEDIA_RATE_LIMITED')
  // 框架在结果不带结构化错误码时统一给 MCP_TOOL_ERROR，它不指明原因，改从错误文本里取。
  assert.equal(failureCodeOf('MCP_TOOL_ERROR', 'MEDIA_ROBOT_QUOTA_EXHAUSTED — This bot has used all video generation requests.'), 'MEDIA_ROBOT_QUOTA_EXHAUSTED')
  assert.equal(failureCodeOf(undefined, 'tool failed: MEDIA_PAYLOAD_MISSING — Payload missing.'), 'MEDIA_PAYLOAD_MISSING')
  assert.equal(failureCodeOf('MCP_TOOL_ERROR', 'Something unexpected happened.'), undefined)
  assert.equal(failureCodeOf(undefined, ''), undefined)
})

test('each known refusal has its sentence and an unknown code falls back to one generic sentence', () => {
  assert.equal(createFailureReply('MEDIA_ROBOT_QUOTA_EXHAUSTED'), '您的生成次数已用完，请联系业务员增加额度。')
  assert.equal(createFailureReply('MEDIA_ROBOT_QUOTA_NOT_FOUND'), '您还没有可用的生成次数，请联系业务员开通。')
  assert.equal(createFailureReply('MEDIA_RATE_LIMITED'), '提交太频繁了，请稍后再试。')
  assert.equal(createFailureReply('MEDIA_PAYLOAD_MISSING'), '图片没有收到，请重新发送。')
  assert.equal(createFailureReply('MEDIA_REQUEST_REJECTED'), '视频任务提交失败，请稍后重试；仍不行请联系业务员。')
  assert.equal(createFailureReply(undefined), '视频任务提交失败，请稍后重试；仍不行请联系业务员。')
  for (const code of ['MEDIA_ROBOT_QUOTA_EXHAUSTED', 'MEDIA_RATE_LIMITED', undefined]) {
    const reply = createFailureReply(code)
    assert.equal(/[A-Z_]{4,}/u.test(reply), false, '回复里不出现错误码')
    assert.equal(reply.includes('管理员'), false, '回复里不出现管理员')
  }
})
