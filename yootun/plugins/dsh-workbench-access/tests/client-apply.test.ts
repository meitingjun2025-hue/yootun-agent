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

/** 激活后 Host 在门禁就绪前后的两种应答。 */
function accessEnvelope(answer: 'not_activated' | 'ok'): Response {
  const data = answer === 'ok'
    ? { mode: 'restricted', workbenches: ['hr'], reason: 'ok', employee: { employeeId: 'e1', account: 'a1', displayName: '员工一' } }
    : { mode: 'unrestricted', workbenches: null, reason: 'workbench_not_activated' }
  return new Response(JSON.stringify({ status: 'ready', data }), { status: 200, headers: { 'content-type': 'application/json' } })
}

test('apply：激活后门禁尚未就绪时，凭证事件触发的解析按退避复核到员工', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const originalFetch = globalThis.fetch
  let resolved = 0
  const fakeFetch: typeof fetch = async () => {
    resolved += 1
    return accessEnvelope(resolved <= 2 ? 'not_activated' : 'ok')
  }
  globalThis.fetch = fakeFetch
  const listeners: Array<(ref: string) => void> = []
  const ctx = new Context()
  ctx.provide('remote', {
    $on: (_event: string, listener: (ref: string) => void) => { listeners.push(listener); return () => undefined },
  })
  const fiber = ctx.plugin({ name, inject, apply })
  try {
    await fiber
    await flush()
    assert.equal(resolved, 1)
    assert.equal(ctx.yootunWorkbenchAccess.employee?.getSnapshot(), null)
    listeners[0]?.(ACCESS_CREDENTIAL_REF)
    await flush()
    assert.equal(resolved, 2, '凭证事件触发一次解析')
    assert.equal(ctx.yootunWorkbenchAccess.employee?.getSnapshot(), null, '门禁尚未就绪时没有员工')
    t.mock.timers.tick(1_000)
    await flush()
    assert.equal(resolved, 3, '1s 后自动复核')
    assert.deepEqual(ctx.yootunWorkbenchAccess.employee?.getSnapshot(), { employeeId: 'e1', account: 'a1', displayName: '员工一' })
  } finally {
    globalThis.fetch = originalFetch
    await fiber.dispose()
  }
})
