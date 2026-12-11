/**
 * 机器人注册表插件冒烟测试（node --test）：插件身份（name / inject）与组合
 * 默认值四字段的 schema 形态。行为用例见 registry.test.ts 与 bots.test.ts。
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

test('config fills the deployable composition defaults and keeps defaultCwd unset', () => {
  const parsed = Bots.Config({})
  assert.equal(parsed.defaultAgentPreset, 'standard')
  assert.equal(parsed.defaultProvider, 'yootun')
  assert.equal(parsed.defaultModel, 'deepseek-v4-flash')
  // 欢迎语缺省为空：不配置时任何绑定都不发。
  assert.deepEqual(parsed.welcome, [])

  // defaultCwd 缺省即缺字段（按调用解析为 IM 工作区目录，不落配置值）。
  assert.ok(!('defaultCwd' in parsed))
})

test('config accepts welcome entries and rejects an image address that is neither https nor builtin', () => {
  const entries = [
    { preset: 'p-welcome', text: '您好', imageUrl: 'https://example.test/guide.png' },
    { preset: 'p-builtin', text: '您好', imageUrl: 'builtin' },
  ]
  assert.deepEqual(Bots.Config({ welcome: entries }).welcome, entries)
  assert.throws(() => Bots.Config({ welcome: [{ preset: 'p-welcome', text: '您好', imageUrl: 'http://example.test/guide.png' }] }))
  assert.throws(() => Bots.Config({ welcome: [{ preset: 'p-welcome', text: '您好', imageUrl: 'built-in' }] }))
  assert.throws(() => Bots.Config({ welcome: [{ preset: 'p-welcome', text: '' }] }))
})
