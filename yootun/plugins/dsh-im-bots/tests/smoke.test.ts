/**
 * 机器人注册表插件冒烟测试（node --test）：插件身份（name / inject）与空配置。
 * 行为用例见 registry.test.ts 与 bots.test.ts。
 * 运行：`pnpm --filter @yootun/dsh-im-bots test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as Bots from '../src/index.ts'

test('plugin identity: name, inject and the config schema', () => {
  assert.equal(Bots.name, 'yootun-im-bots')
  assert.deepEqual(Bots.inject, ['im', 'credentials'])
  assert.ok(typeof Bots.Config === 'function')
})

test('config accepts an empty deployment (values live in the registry file)', () => {
  assert.deepEqual(Bots.Config({}), {})
})
