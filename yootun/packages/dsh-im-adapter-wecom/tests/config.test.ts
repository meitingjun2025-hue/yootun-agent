/**
 * config 用例（设计规格 5.2/5.11）：全部默认值、越界拒绝、明文 wsUrl 在加载
 * 期拒绝（`allowInsecureWs` 显式放开时通过）、`ws.maxQueueBytes` 硬上限默认。
 * 运行：`pnpm --filter @yootun/cordis-plugin-im-adapter-wecom test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DEFAULT_WS_URL, assertSecureWs, Config, type WecomConfig } from '../src/config.ts'

/** The full configuration, with every field the schema defaults. */
function full(): WecomConfig {
  return Config({ botId: 'aibot_demo', secret: 's' } as WecomConfig)
}

/** The full configuration with one nested section replaced. */
function withSection(section: 'reply' | 'stream' | 'rate' | 'ws', value: Record<string, unknown>): WecomConfig {
  const base = full()
  return Config({ ...base, [section]: { ...base[section], ...value } } as WecomConfig)
}

test('every field has the documented default', () => {
  const config = full()
  assert.equal(config.botId, 'aibot_demo')
  assert.equal(config.secret, 's')
  assert.equal(config.wsUrl, DEFAULT_WS_URL)
  assert.equal(config.allowInsecureWs, false)
  assert.equal(config.reply.windowMs, 23 * 60 * 60 * 1000)
  assert.equal(config.reply.timeoutMs, 30 * 1000)
  assert.equal(config.stream.enabled, true)
  assert.equal(config.stream.rotateAfterMs, 8.5 * 60 * 1000)
  assert.equal(config.stream.intervalMs, 1500)
  assert.equal(config.rate.perMinute, 30)
  assert.equal(config.rate.perHour, 1000)
  assert.equal(config.rate.maxQueued, 64)
  assert.equal(config.rate.queueTimeoutMs, 60 * 1000)
  assert.equal(config.admit.compatSources, false)
  assert.equal(config.admit.welcome, undefined)
  assert.equal(config.admit.feedback, false)
  assert.equal(config.cards.buttons, true)
  assert.equal(config.ws.retryTimes, 6)
  assert.equal(config.ws.retryInterval, 5 * 1000)
  assert.equal(config.ws.retryLazy, 60 * 1000)
  assert.equal(config.ws.connectTimeoutMs, 20 * 1000)
  assert.equal(config.ws.heartbeatMs, 30 * 1000)
  assert.equal(config.ws.displacedBackoffMs, 5 * 60 * 1000)
  assert.equal(config.ws.maxFrameBytes, 1024 * 1024)
  assert.equal(config.ws.maxPendingEvents, 64)
  assert.equal(config.ws.maxQueueBytes, 8 * 1024 * 1024)
  assert.equal(config.ws.maxIntakeRetries, 5)
})

test('a required field is rejected when missing', () => {
  assert.throws(() => Config({ secret: 's' } as WecomConfig))
  assert.throws(() => Config({ botId: 'aibot_demo' } as WecomConfig))
})

test('out-of-range natural fields are rejected', () => {
  for (const [path, build] of [
    ['rate.perMinute', () => withSection('rate', { perMinute: 0 })],
    ['rate.maxQueued', () => withSection('rate', { maxQueued: 0 })],
    ['reply.timeoutMs', () => withSection('reply', { timeoutMs: 0 })],
    ['stream.intervalMs', () => withSection('stream', { intervalMs: 0 })],
    ['ws.maxQueueBytes', () => withSection('ws', { maxQueueBytes: 0 })],
    ['ws.maxPendingEvents', () => withSection('ws', { maxPendingEvents: 0 })],
    ['ws.maxIntakeRetries', () => withSection('ws', { maxIntakeRetries: 0 })],
    ['ws.heartbeatMs', () => withSection('ws', { heartbeatMs: 0 })],
  ] as const) {
    assert.throws(() => build(), `${path} below its minimum must be refused (${path})`)
  }
  assert.throws(() => withSection('ws', { maxIntakeRetries: 101 }), 'ws.maxIntakeRetries above its maximum must be refused')
})

test('a plaintext wsUrl fails at load unless allowInsecureWs is set', () => {
  // 传输安全在 WecomBot 构造期判定（assertSecureWs），schema 本身不校验协议。
  assert.throws(() => assertSecureWs({ wsUrl: 'ws://gateway.internal/wecom', allowInsecureWs: false }), /wss:\/\//u)
  assert.throws(() => assertSecureWs({ wsUrl: 'ws://gateway.internal', allowInsecureWs: false }))
  assert.doesNotThrow(() => assertSecureWs({ wsUrl: 'ws://gateway.internal', allowInsecureWs: true }))
  assert.doesNotThrow(() => assertSecureWs({ wsUrl: 'wss://openws.work.weixin.qq.com', allowInsecureWs: false }))
})
