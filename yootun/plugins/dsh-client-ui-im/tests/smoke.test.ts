/**
 * 消息渠道设置分区冒烟测试（node --test）：node 半插件身份与浏览器半入口可加载。
 * 分区实现用例随 M3 落地。
 * 运行：`pnpm --filter @yootun/dsh-client-ui-im test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as ClientUiIm from '../src/index.ts'

test('node half: plugin identity and the config schema', () => {
  assert.equal(ClientUiIm.name, 'yootun-ui-im')
  assert.deepEqual(ClientUiIm.inject, [])
  assert.ok(typeof ClientUiIm.Config === 'function')
  assert.deepEqual(ClientUiIm.Config({}), {})
})

test('client half: entry loads and exports the plugin surface', async () => {
  const client = await import('../src/client/index.ts')
  assert.deepEqual(client.inject, [])
  assert.equal(typeof client.apply, 'function')
})
