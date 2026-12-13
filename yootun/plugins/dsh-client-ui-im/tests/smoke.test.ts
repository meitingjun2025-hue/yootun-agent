/**
 * IM机器人设置分区冒烟测试（node --test）：node 半插件身份。浏览器半含 JSX
 * 源文件，其入口与分区组件由 vitest 段覆盖（tests/client/）。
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
