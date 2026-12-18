/**
 * 错误净化缺省预设清单用例（node --test）：缺省清单内容、每次调用返回新数组
 * （schema 实例不共享同一可变清单）。
 * 运行：`pnpm --filter @yootun/dsh-im-kit test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { defaultSanitizeErrorPresets } from '../src/index.ts'

test('the default sanitize preset list holds the end-user-facing video preset', () => {
  assert.deepEqual(defaultSanitizeErrorPresets(), ['yootun-weixin-video'])
})

test('each call returns a fresh array so schema instances never share one list', () => {
  const first = defaultSanitizeErrorPresets()
  const second = defaultSanitizeErrorPresets()
  assert.notEqual(first, second)
  first.push('mutated')
  assert.deepEqual(defaultSanitizeErrorPresets(), ['yootun-weixin-video'])
})
