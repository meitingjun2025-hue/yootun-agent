/**
 * 工作表情回应目录用例（node --test）：feishu / lark 两个主机的三个表情 key、未知平台
 * `undefined`、`messageIdOf` 与 `ImMessageKey` 的往返。
 * 运行：`pnpm --filter @yootun/dsh-im-kit test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ImMessageKey } from '@deepseek-ai/dsh-im'
import { WORKING_REACTIONS, messageIdOf, reactionsOf } from '../src/index.ts'

/** The host builds keys with `ImMessageKey(bot, message)`; tests brand the same text directly. */
const keyOf = (bot: string, message: string): ImMessageKey => brandString<ImMessageKey>(`${bot}|${message}`)

test('the feishu and lark hosts share the three working emoji keys', () => {
  const set = { running: 'THINKING', done: 'DONE', error: 'ERROR' }
  // The real adapter reports its configured API host (`feishu` by default), not the `lark` of its bot id.
  assert.deepEqual(reactionsOf('feishu'), set)
  assert.deepEqual(reactionsOf('lark'), set)
  assert.deepEqual(WORKING_REACTIONS.feishu, set)
  assert.deepEqual(WORKING_REACTIONS.lark, set)
})

test('platforms without a working-reaction vocabulary answer undefined', () => {
  assert.equal(reactionsOf('wecom'), undefined)
  assert.equal(reactionsOf('qq'), undefined)
  assert.equal(reactionsOf(''), undefined)
})

test('messageIdOf round-trips ImMessageKey for a lark app bot id', () => {
  const key = keyOf('lark:cli_1234', 'om_1')
  assert.equal(messageIdOf(key), 'om_1')
})

test('messageIdOf keeps the segment after the first separator only', () => {
  // 平台消息 id 本身可含 `|`：只有首个 `|` 分隔 bot 与消息段（bot id 不含 `|`）。
  const key = keyOf('fake:bot', 'om|with|pipes')
  assert.equal(messageIdOf(key), 'om|with|pipes')
  assert.equal(messageIdOf(keyOf('fake:bot', 'om_2')), 'om_2')
})
