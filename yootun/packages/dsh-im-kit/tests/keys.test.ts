/**
 * 聊天键方案测试（node --test）：`weixinKeyScheme` 按设计规格第 3 节的构造与
 * 解析（bot id 前缀、私聊 `user:` 构造、`chat.group` 构造即抛错、`parseChat`
 * 对 `group:` 前缀照常解析——迁移工具需要反向判定），并与 `wecomKeyScheme`
 * 的解析口径对照。
 * 运行：`pnpm --filter @yootun/dsh-im-kit test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { wecomKeyScheme, weixinKeyScheme } from '../src/keys.ts'

test('weixinKeyScheme builds bot ids with the weixin prefix and parses them back', () => {
  assert.equal(weixinKeyScheme.bot('ilink_bot_1'), 'weixin:ilink_bot_1')
  assert.equal(weixinKeyScheme.parseBot?.('weixin:ilink_bot_1'), 'ilink_bot_1')
  assert.equal(weixinKeyScheme.parseBot?.('wecom:ilink_bot_1'), undefined)
  // `ilink_bot_id` 的字符形态不做假设（设计规格 12 节 T14），解析只剥前缀。
  assert.equal(weixinKeyScheme.parseBot?.('weixin:x'), 'x')
})

test('weixinKeyScheme builds direct chat ids and refuses group ids', () => {
  assert.equal(weixinKeyScheme.chat.direct('user_u1'), 'user:user_u1')
  assert.throws(() => weixinKeyScheme.chat.group('chat_g1'), /no group chats/u)
})

test('weixinKeyScheme parses both chat prefixes so migration can classify bindings', () => {
  assert.deepEqual(weixinKeyScheme.parseChat?.('user:user_u1'), { kind: 'direct', id: 'user_u1' })
  // 本期没有群聊，但 `group:` 前缀照常解析（迁移工具反向判定的口径）。
  assert.deepEqual(weixinKeyScheme.parseChat?.('group:chat_g1'), { kind: 'group', id: 'chat_g1' })
  assert.equal(weixinKeyScheme.parseChat?.('room:chat_r1'), undefined)
})

test('the weixin and wecom schemes keep disjoint bot prefixes', () => {
  assert.notEqual(weixinKeyScheme.bot('p'), wecomKeyScheme.bot('p'))
  assert.equal(wecomKeyScheme.parseBot?.(weixinKeyScheme.bot('p')), undefined)
  assert.equal(weixinKeyScheme.parseBot?.(wecomKeyScheme.bot('p')), undefined)
})
