/**
 * 插件冒烟测试（node --test）：插件身份（name / inject）与 Config schema 的
 * 缺省值。行为用例见 protocol / state-machine / verify / routes。
 * 运行：`pnpm --filter @yootun/dsh-im-feishu-setup test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as Setup from '../src/index.ts'

test('plugin identity: name, inject and the config schema', () => {
  assert.equal(Setup.name, 'yootun-im-feishu-setup')
  assert.deepEqual(Setup.inject, ['http', 'yootunImBots'])
  assert.ok(typeof Setup.Config === 'function')
})

test('config fills the deployable defaults', () => {
  const parsed = Setup.Config({})
  assert.equal(parsed.accountsDomain, 'accounts.feishu.cn')
  assert.equal(parsed.larkAccountsDomain, 'accounts.larksuite.com')
  assert.equal(parsed.requestTimeoutMs, 15_000)
  assert.equal(parsed.source, 'yootun-agent')
  assert.equal(parsed.appName, '{user} 的 yootun 助手')
  assert.ok(parsed.appDesc.length > 0)
  assert.deepEqual(parsed.extraTenantScopes, [])
})
