/**
 * config 用例（设计规格 5.2 / 4.1）：默认值；`baseUrl` 的接入点校验（非法
 * host、非 https、带端口、带用户名密码、带 query 拒绝；无尾斜杠归一补齐）与
 * `botId` / `token` 空串拒绝——校验在 Config 加载期生效（cordis 装配时即拒）。
 * 运行：`pnpm --filter @yootun/cordis-plugin-im-adapter-weixin test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Config, WEIXIN_DEFAULT_BASE_URL, normalizeWeixinBaseUrl } from '../src/config.ts'

/** The minimal valid input every default-value case starts from. */
function minimalInput(): { botId: string; token: string } {
  return { botId: 'ilink_bot_demo', token: 'token-1' }
}

test('the config fills every default and normalizes the base URL to a trailing slash', () => {
  const config = Config(minimalInput())
  assert.equal(config.botId, 'ilink_bot_demo')
  assert.equal(config.token, 'token-1')
  assert.equal(config.baseUrl, WEIXIN_DEFAULT_BASE_URL)
  assert.equal(config.botAgent, 'DeepSeekHarness/1.1.0')
  assert.equal(config.ownerId, undefined)
  assert.deepEqual(config.admit, { ownerOnly: true, allowFrom: [] })
  assert.deepEqual(config.poll, {
    requestTimeoutMs: 35_000, startRetryDelaysMs: [250, 1000, 3000], failureBackoffBaseMs: 2000,
    failureBackoffMaxMs: 300_000, maxIntakeRetries: 5,
  })
  assert.deepEqual(config.send, {
    requestTimeoutMs: 15_000,
    rate: { perMinute: 8, perHour: 100, maxQueued: 16, queueTimeoutMs: 60_000 },
    networkRetryDelaysMs: [400, 1200],
  })
  assert.deepEqual(config.media, {
    maxUploadBytes: 20 * 1024 * 1024, maxInboundBytes: 50 * 1024 * 1024, uploadIdleTimeoutMs: 60_000,
    uploadRetries: 3, inboundTtlMs: 1_800_000,
  })
  assert.deepEqual(config.typing, { enabled: true, keepaliveMs: 5000, retryDelayMs: 60_000 })
  assert.deepEqual(config.state, { seenLimit: 1000, contextLimit: 100 })
})

test('a registry endpoint without a trailing slash is normalized at load time', () => {
  const config = Config({ ...minimalInput(), baseUrl: 'https://ilinkai.weixin.qq.com' })
  assert.equal(config.baseUrl, 'https://ilinkai.weixin.qq.com/')
  assert.equal(normalizeWeixinBaseUrl('https://ilinkai.weixin.qq.com/bot'), 'https://ilinkai.weixin.qq.com/bot/')
})

test('an empty botId or token fails the load', () => {
  assert.throws(() => Config({ ...minimalInput(), botId: '' }), /botId/u)
  assert.throws(() => Config({ ...minimalInput(), botId: '   ' }), /botId/u)
  assert.throws(() => Config({ ...minimalInput(), token: '' }), /token/u)
})

test('a baseUrl outside the trust rules fails the load', () => {
  // 非 https。
  assert.throws(() => Config({ ...minimalInput(), baseUrl: 'http://ilinkai.weixin.qq.com/' }), /https/u)
  // 非微信域名的 host。
  assert.throws(() => Config({ ...minimalInput(), baseUrl: 'https://example.com/' }), /weixin\.qq\.com or wechat\.com/u)
  assert.throws(() => Config({ ...minimalInput(), baseUrl: 'https://evil-weixin.qq.com/' }), /weixin\.qq\.com or wechat\.com/u)
  // 非 443 端口。
  assert.throws(() => Config({ ...minimalInput(), baseUrl: 'https://ilinkai.weixin.qq.com:8443/' }), /443/u)
  // 带用户名密码。
  assert.throws(() => Config({ ...minimalInput(), baseUrl: 'https://user:pass@ilinkai.weixin.qq.com/' }), /credentials/u)
  // 带 query（端点拼接会被破坏）。
  assert.throws(() => Config({ ...minimalInput(), baseUrl: 'https://ilinkai.weixin.qq.com/?x=1' }), /query/u)
  // 不是 URL。
  assert.throws(() => Config({ ...minimalInput(), baseUrl: 'not-a-url' }), /valid URL/u)
})

test('numeric fields reject out-of-range values at load time and accept the exact bounds', () => {
  // 越界拒绝（各 min / max 约束至少一例）。
  assert.throws(() => Config({ ...minimalInput(), poll: { requestTimeoutMs: 0 } }), /requestTimeoutMs/u)
  assert.throws(() => Config({ ...minimalInput(), poll: { maxIntakeRetries: 101 } }), /maxIntakeRetries/u)
  assert.throws(() => Config({ ...minimalInput(), send: { rate: { perMinute: 0 } } }), /perMinute/u)
  assert.throws(() => Config({ ...minimalInput(), state: { seenLimit: 0 } }), /seenLimit/u)
  // 合法边界（上界闭区间与下界 1）。
  assert.equal(Config({ ...minimalInput(), poll: { maxIntakeRetries: 100 } }).poll.maxIntakeRetries, 100)
  assert.equal(Config({ ...minimalInput(), send: { rate: { perMinute: 1 } } }).send.rate.perMinute, 1)
})

test('botId and token are trimmed at load time and a blank value still fails', () => {
  const config = Config({ botId: '  ilink_bot_demo  ', token: '\ttoken-1\n' })
  assert.equal(config.botId, 'ilink_bot_demo')
  assert.equal(config.token, 'token-1')
  assert.throws(() => Config({ ...minimalInput(), token: '   ' }), /token/u)
})

test('every wechat.com and weixin.qq.com host variant is accepted', () => {
  assert.equal(normalizeWeixinBaseUrl('https://ilinkai.weixin.qq.com'), 'https://ilinkai.weixin.qq.com/')
  assert.equal(normalizeWeixinBaseUrl('https://novac2c.cdn.weixin.qq.com/c2c/'), 'https://novac2c.cdn.weixin.qq.com/c2c/')
  assert.equal(normalizeWeixinBaseUrl('https://WECHAT.COM'), 'https://wechat.com/')
  assert.equal(normalizeWeixinBaseUrl('https://gw.wechat.com/'), 'https://gw.wechat.com/')
  // 显式 443 端口合法。
  assert.equal(normalizeWeixinBaseUrl('https://ilinkai.weixin.qq.com:443/'), 'https://ilinkai.weixin.qq.com/')
})
