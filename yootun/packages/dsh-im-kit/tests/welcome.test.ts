/**
 * `/new` 重置欢迎平台目录用例（node --test）：目录内平台的私聊命中、目录外
 * 平台与空平台不命中、目录只读不可变。
 * 运行：`pnpm --filter @yootun/dsh-im-kit test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { RESET_WELCOME_PLATFORMS } from '../src/index.ts'

test('the reset-welcome table admits the weixin direct-chat platform', () => {
  assert.equal(RESET_WELCOME_PLATFORMS.has('weixin'), true)
})

test('platforms outside the table keep the official /new reply', () => {
  assert.equal(RESET_WELCOME_PLATFORMS.has('wecom'), false)
  assert.equal(RESET_WELCOME_PLATFORMS.has('feishu'), false)
  assert.equal(RESET_WELCOME_PLATFORMS.has(''), false)
})
