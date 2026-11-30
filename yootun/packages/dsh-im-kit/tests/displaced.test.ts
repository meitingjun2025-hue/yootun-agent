/**
 * 被接管（displaced）结构化标记的用例（node --test）：`IM_DISPLACED_ERROR_CODE`
 * 的取值，`isDisplacedError` 只认携带该 code 的 `PlatformError`——kind 与消息
 * 文本都不参与判定，同一条消息没有 code 时必须判否（杜绝消息子串匹配回潮）。
 * 运行：`pnpm --filter @yootun/dsh-im-kit test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { PlatformError } from '@deepseek-ai/cordis-plugin-im-core'
import { IM_DISPLACED_ERROR_CODE, isDisplacedError } from '../src/index.ts'

test('the displaced marker constant is the structured code adapters put on PlatformError', () => {
  assert.equal(IM_DISPLACED_ERROR_CODE, 'displaced')
})

test('isDisplacedError accepts only a PlatformError carrying the marker code', () => {
  assert.equal(isDisplacedError(new PlatformError('fatal', 'taken over', { code: IM_DISPLACED_ERROR_CODE })), true)
  // kind 不参与判定：标记在 code 上，不挑错误类别。
  assert.equal(isDisplacedError(new PlatformError('retryable', 'taken over', { code: IM_DISPLACED_ERROR_CODE })), true)
  // 同一条消息但无 code（平台错误码或裸错误）都不是 displaced。
  assert.equal(isDisplacedError(new PlatformError('fatal', 'taken over')), false)
  assert.equal(isDisplacedError(new PlatformError('fatal', 'taken over', { code: 40001 })), false)
  assert.equal(isDisplacedError(new Error('taken over by another deployment')), false)
  assert.equal(isDisplacedError(undefined), false)
  assert.equal(isDisplacedError(null), false)
})
