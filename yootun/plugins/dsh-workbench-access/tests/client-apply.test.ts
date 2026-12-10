/**
 * client 半 apply 的凭证事件接线：启动期解析一次；`credentials/reference-updated`
 * 只在 ref 是激活 key 时触发重解析，其他 ref 不触发。
 * 运行：`node --test tests/client-apply.test.ts`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { ACCESS_CREDENTIAL_REF } from '@yootun/dsh-client-ui-access/src/access-constants.ts'
import { apply, inject, name } from '../src/client/index.ts'

/** 让 fiber 启动、effect 与在途解析跑完（setTimeout 被 mock 时 setImmediate 仍真实）。 */
async function flush(): Promise<void> {
  for (let index = 0; index < 8; index += 1) await new Promise<void>((resolve) => { setImmediate(resolve) })
}

test('apply：启动解析一次，仅激活 key 的 reference-updated 触发重解析', async () => {
  const originalFetch = globalThis.fetch
  let resolved = 0
  const fakeFetch: typeof fetch = async () => {
    resolved += 1
    return new Response(
      JSON.stringify({ status: 'ready', data: { mode: 'unrestricted', workbenches: null, reason: 'ok' } }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  }
  globalThis.fetch = fakeFetch
  const listeners: Array<(ref: string) => void> = []
  let unsubscribed = 0
  const ctx = new Context()
  ctx.provide('remote', {
    $on: (_event: string, listener: (ref: string) => void) => {
      listeners.push(listener)
      return () => { unsubscribed += 1 }
    },
  })
  const fiber = ctx.plugin({ name, inject, apply })
  try {
    await fiber
    await flush()
    assert.equal(resolved, 1, '启动期解析一次')
    assert.equal(listeners.length, 1, '订阅一次凭证事件')
    listeners[0]?.('DEEPSEEK_API_KEY')
    await flush()
    assert.equal(resolved, 1, '其他 ref 不触发重解析')
    listeners[0]?.(ACCESS_CREDENTIAL_REF)
    await flush()
    assert.equal(resolved, 2, '激活 key 变化后重解析')
  } finally {
    globalThis.fetch = originalFetch
    await fiber.dispose()
  }
  assert.equal(unsubscribed, 1, '插件卸载时释放凭证事件订阅')
  const settled = resolved
  listeners[0]?.(ACCESS_CREDENTIAL_REF)
  await flush()
  assert.equal(resolved, settled, '卸载后的迟到事件不再触发解析')
})
