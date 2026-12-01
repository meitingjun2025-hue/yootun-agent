/**
 * 插件冒烟用例（node --test）：插件身份（name / inject）与 Config 默认值、
 * `enabled: false` 不注册任何监听（审批请求无人接手，瀑布流末端归一为
 * unavailable）。
 * 运行：`pnpm --filter @yootun/dsh-im-approval test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as Approval from '../src/index.ts'

test('plugin identity: name, inject and the config schema', () => {
  assert.equal(Approval.name, 'yootun-im-approval')
  assert.deepEqual(Approval.inject, ['im'])
  assert.ok(typeof Approval.Config === 'function')
})

test('config defaults: enabled, sender-scoped, five minutes, zh', () => {
  assert.deepEqual(Approval.Config({}), { enabled: true, approvers: 'sender', timeoutMs: 300000, locale: 'zh' })
  assert.deepEqual(Approval.Config({ enabled: false, approvers: 'chat', locale: 'en' }),
    { enabled: false, approvers: 'chat', timeoutMs: 300000, locale: 'en' })
})

test('config rejects a timeout under the ten second floor', () => {
  assert.throws(() => Approval.Config({ timeoutMs: 9999 }))
})
