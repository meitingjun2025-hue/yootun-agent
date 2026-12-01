/**
 * 路由插件冒烟测试（node --test）：插件身份（name/inject）与 Config 默认值、
 * 完整规则的 schema 渲染。路由行为用例随 M1 落地。
 * 运行：`pnpm --filter @yootun/dsh-im-router test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as Router from '../src/index.ts'

test('plugin identity: name, inject and the config schema', () => {
  assert.equal(Router.name, 'yootun-im-router')
  assert.deepEqual(Router.inject, ['im'])
  assert.ok(typeof Router.Config === 'function')
})

test('config renders the product defaults: no rules, unmatched messages ignored, zh failure reply, approval never', () => {
  const config = Router.Config({})
  assert.equal(config.fallback, 'ignore')
  assert.equal(config.locale, 'zh')
  assert.equal(config.approval, 'never')
  assert.deepEqual(config.rules, [])
})

test('config accepts a full rule and fills the rule defaults', () => {
  const config = Router.Config({
    rules: [
      {
        id: 'default', sources: ['lark-team', 'wecom-main'], chats: [], users: [],
        composition: { agentPreset: 'standard', provider: 'yootun', model: 'deepseek-v4-flash', cwd: '/workspace' },
      },
    ],
  })
  assert.equal(config.fallback, 'ignore')
  const rule = config.rules[0]
  assert.equal(rule?.id, 'default')
  assert.equal(rule?.scope, 'both')
  assert.equal(rule?.groupPolicy, 'mention')
  assert.equal(rule?.output, 'yootun-card')
  assert.equal(rule?.delivery, 'steer')
  assert.equal(rule?.sessionKey, 'conversation')
})
