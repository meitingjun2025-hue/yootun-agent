/**
 * 渲染器插件冒烟测试（node --test）：插件身份（name/inject）与 Config 默认值。
 * 渲染行为用例随 M1 落地。
 * 运行：`pnpm --filter @yootun/dsh-im-output-card test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as OutputCard from '../src/index.ts'

test('plugin identity: name, inject and the config schema', () => {
  assert.equal(OutputCard.name, 'yootun-im-output-card')
  assert.deepEqual(OutputCard.inject, ['im'])
  assert.ok(typeof OutputCard.Config === 'function')
})

test('config renders the defaults: tools hidden, zh copy, two-minute probe', () => {
  const config = OutputCard.Config({})
  assert.equal(config.showTools, false)
  assert.equal(config.showReasoning, false)
  assert.equal(config.probeIntervalMs, 2 * 60 * 1000)
  assert.equal(config.placeholder, '正在处理…')
  assert.equal(config.locale, 'zh')
})
