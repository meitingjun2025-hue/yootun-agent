/**
 * errors 用例（设计规格 5.11 全表）：每一行条件至少一例——`-14` 的固定 fatal
 * 文案、本地 limit 拒绝、HTTP 413 / 429 / 401 / 403 / 408 / 425 / 5xx、业务码
 * `-2`、平台消息语义（limit / rate-limit / permission / not-found）、传输错误
 * retryable、中止 fatal（`published: 'unknown'`）、其余 invalid 且保留平台原句；
 * `PlatformError` 原样透传。运行：
 * `pnpm --filter @yootun/cordis-plugin-im-adapter-weixin test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { PlatformError } from '@deepseek-ai/cordis-plugin-im-core'
import {
  classify, isStaleTokenError, localLimitError, WEIXIN_STALE_TOKEN_MESSAGE, WeixinApiError,
} from '../src/errors.ts'

test('the stale-token rejection classifies fatal with the fixed sentence and code -14', () => {
  const error = new WeixinApiError('stale-token', 'weixin ilink/bot/msg/notifystart answered -14', { providerCode: '-14' })
  assert.equal(isStaleTokenError(error), true)
  const classified = classify(error)
  assert.equal(classified.kind, 'fatal')
  assert.equal(classified.message, WEIXIN_STALE_TOKEN_MESSAGE)
  assert.equal(classified.message, '微信登录凭据已失效，请解绑后重新扫码接入。')
  assert.equal(classified.code, -14)
  assert.equal(classified.published, 'no')
})

test('local size refusals classify limit and never count as published', () => {
  const error = localLimitError('weixin: the text exceeds the platform limit of 1800 characters')
  assert.equal(error.kind, 'limit')
  assert.equal(error.published, 'no')
})

test('HTTP statuses follow the taxonomy table', () => {
  const status = (code: number): PlatformError => classify(new WeixinApiError('http-error', `weixin e answered HTTP ${code}`, { status: code }))
  assert.equal(status(413).kind, 'limit')
  assert.equal(status(429).kind, 'rate-limit')
  assert.equal(status(401).kind, 'permission')
  assert.equal(status(403).kind, 'permission')
  for (const retryable of [408, 425, 500, 502, 599]) {
    const classified = status(retryable)
    assert.equal(classified.kind, 'retryable', `HTTP ${retryable} is retryable`)
    assert.equal(classified.published, 'unknown', `HTTP ${retryable} may have landed`)
  }
  assert.equal(status(404).kind, 'invalid')
  assert.equal(status(400).kind, 'invalid')
})

test('the business code -2 classifies permission; other rejections fall to the message semantics', () => {
  const business = (code: string, sentence: string): PlatformError =>
    classify(new WeixinApiError('rejected', `weixin ilink/bot/sendmessage answered ${code}: ${sentence}`, { providerCode: code }))
  assert.equal(business('-2', 'prepare failed').kind, 'permission')
  assert.equal(business('-7', '内容超出限制').kind, 'limit')
  assert.equal(business('-7', 'too large').kind, 'limit')
  assert.equal(business('-7', 'rate limit exceeded').kind, 'rate-limit')
  assert.equal(business('-7', '操作太频繁').kind, 'rate-limit')
  assert.equal(business('-7', 'please wait, too many requests').kind, 'rate-limit')
  assert.equal(business('-7', 'forbidden by policy').kind, 'permission')
  assert.equal(business('-7', 'need permission from the user').kind, 'permission')
  assert.equal(business('-7', '未互动的用户不能主动发送').kind, 'permission')
  assert.equal(business('-7', 'ticket expired').kind, 'not-found')
  assert.equal(business('-7', '会话已失效').kind, 'not-found')
  assert.equal(business('-7', '链接已过期').kind, 'not-found')
  assert.equal(business('-7', 'record not exist').kind, 'not-found')
  // 一句同时命中多行时按表序取第一行（limit 在 rate-limit 之前）。
  assert.equal(business('-7', 'too large, rate limit').kind, 'limit')
  // 不命中任何语义行的拒绝按 invalid 保留平台原句。
  const invalid = business('-7', 'some other refusal')
  assert.equal(invalid.kind, 'invalid')
  assert.equal(invalid.message, 'weixin ilink/bot/sendmessage answered -7: some other refusal')
})

test('transport failures classify retryable with unknown publication', () => {
  for (const code of ['network-error', 'timeout'] as const) {
    const classified = classify(new WeixinApiError(code, `weixin e ${code}`))
    assert.equal(classified.kind, 'retryable', code)
    assert.equal(classified.published, 'unknown', code)
  }
  assert.equal(classify(new Error('socket hang up')).kind, 'retryable')
})

test('a coded WeixinApiError keeps its taxonomy even when its cause is an abort', () => {
  // 传输层可能把定时器中止包成带 AbortError cause 的错误：错误码优先，分类不漂移。
  const timeoutWithAbortCause = new WeixinApiError('timeout', 'weixin: e timed out', {
    cause: new DOMException('the request was aborted', 'AbortError'),
  })
  const classified = classify(timeoutWithAbortCause)
  assert.equal(classified.kind, 'retryable', 'timeout stays retryable')
  assert.equal(classified.published, 'unknown')
  const networkWithAbortCause = classify(new WeixinApiError('network-error', 'weixin: e failed', {
    cause: new DOMException('aborted', 'AbortError'),
  }))
  assert.equal(networkWithAbortCause.kind, 'retryable')
})

test('a cancellation classifies fatal with unknown publication', () => {
  const abort = new DOMException('the request was aborted', 'AbortError')
  const classified = classify(abort)
  assert.equal(classified.kind, 'fatal')
  assert.equal(classified.published, 'unknown')
  // 经 cause 包裹的中止同样识别。
  const wrapped = classify(new Error('send failed', { cause: abort }))
  assert.equal(wrapped.kind, 'fatal')
})

test('a malformed response classifies invalid', () => {
  assert.equal(classify(new WeixinApiError('invalid-response', 'weixin e answered a non-JSON body')).kind, 'invalid')
})

test('an already classified PlatformError passes through unchanged', () => {
  const original = new PlatformError('rate-limit', 'weixin: user rate limited', { published: 'no' })
  assert.equal(classify(original), original)
})
