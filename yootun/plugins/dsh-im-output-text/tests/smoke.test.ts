/**
 * 文本渲染器插件冒烟测试（node --test）：插件身份（name / inject）与 Config
 * schema 默认值。渲染器本体用例随工单 M3 落地。
 * 运行：`pnpm --filter @yootun/dsh-im-output-text test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as OutputText from '../src/index.ts'

test('plugin identity: name, inject and the config schema', () => {
  assert.equal(OutputText.name, 'yootun-im-output-text')
  assert.deepEqual(OutputText.inject, ['im'])
  assert.ok(typeof OutputText.Config === 'function')
})

test('config fills the renderer defaults', () => {
  const parsed = OutputText.Config({})
  assert.equal(parsed.locale, 'zh')
  assert.equal(parsed.showTools, false)
})
