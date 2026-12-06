/**
 * 插件冒烟用例（node --test）：插件身份（name / inject）与 Config 默认值、
 * `enabled: false` 不订阅任何监听。
 * 运行：`pnpm --filter @yootun/dsh-im-reactions test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { Satori } from '@deepseek-ai/cordis-plugin-im-core'
import { createTextMode } from '@deepseek-ai/cordis-plugin-im-core/testing'
import { ReactingFakeAdapter, activity } from './support/adapter.ts'
import * as Reactions from '../src/index.ts'

test('plugin identity: name, inject and the config schema', () => {
  assert.equal(Reactions.name, 'yootun-im-reactions')
  assert.deepEqual(Reactions.inject, ['im'])
  assert.ok(typeof Reactions.Config === 'function')
})

test('config defaults to enabled', () => {
  assert.deepEqual(Reactions.Config({}), { enabled: true, typing: true })
  assert.deepEqual(Reactions.Config({ enabled: false }), { enabled: false, typing: true })
})

test('enabled: false subscribes nothing', async () => {
  const ctx = new Context()
  ctx.provide('im', {})
  await ctx.plugin(Satori)
  await ctx.plugin(ReactingFakeAdapter, { modes: { text: createTextMode() } })
  await ctx.plugin(Reactions, { enabled: false })
  // 触发消息上的 start / end 都不产生表情调用（插件根本没监听）。
  const act = activity({})
  ctx.emit('im/activity', act, 'start')
  ctx.emit('im/activity', act, 'end')
  await new Promise(resolve => setTimeout(resolve, 25))
  const fake = ctx.bots.find((candidate): candidate is ReactingFakeAdapter => candidate instanceof ReactingFakeAdapter)
  assert.ok(fake !== undefined)
  assert.deepEqual(fake.reactions, [])
  await ctx.fiber.dispose()
})
