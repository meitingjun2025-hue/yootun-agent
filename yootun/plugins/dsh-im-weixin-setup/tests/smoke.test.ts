/**
 * 微信扫码接入插件冒烟测试（node --test）：插件身份（name / inject）与 Config
 * schema 默认值。状态机 / 路由 / 落盘用例随工单 M3 落地。
 * 运行：`pnpm --filter @yootun/dsh-im-weixin-setup test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as WeixinSetup from '../src/index.ts'

test('plugin identity: name, inject and the config schema', () => {
  assert.equal(WeixinSetup.name, 'yootun-im-weixin-setup')
  assert.deepEqual(WeixinSetup.inject, ['http', 'yootunImBots', 'credentials'])
  assert.ok(typeof WeixinSetup.Config === 'function')
})

test('config fills the setup timing defaults', () => {
  const parsed = WeixinSetup.Config({})
  assert.equal(parsed.qrTtlMs, 300_000)
  assert.equal(parsed.requestTimeoutMs, 10_000)
  assert.equal(parsed.pollTimeoutMs, 35_000)
  assert.equal(parsed.maxPollFailures, 5)
  assert.deepEqual(parsed.pollRetryDelaysMs, [1_000, 2_000, 4_000, 8_000, 16_000])
  assert.equal(parsed.agentPreset, undefined)
})

test('config accepts a non-blank agent preset and rejects a blank one', () => {
  assert.equal(WeixinSetup.Config({ agentPreset: 'yootun-weixin-video' }).agentPreset, 'yootun-weixin-video')
  assert.throws(() => WeixinSetup.Config({ agentPreset: '   ' }))
  assert.throws(() => WeixinSetup.Config({ agentPreset: '' }))
})
