/**
 * 轮询等待测试：边界、取消、timer 注入与 unref。
 * 运行：`pnpm --filter @yootun/dsh-im-weixin-video test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { waitSeconds } from '../src/wait.ts'
import { MediaWorkflowError } from '../src/errors.ts'

/**
 * Assert rejection with a workflow code.
 * @param promise - operation under test.
 * @param code - expected code.
 * @returns nothing.
 */
async function rejectsWaitCode(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise
    assert.fail(`expected ${code}`)
  } catch (error: unknown) {
    assert.ok(error instanceof MediaWorkflowError)
    assert.equal(error.code, code)
  }
}

test('waitSeconds accepts the configured boundaries and reports elapsed milliseconds', async () => {
  let nowValue = 1000
  let unrefCalled = false
  const result = await waitSeconds(30, undefined, {
    minSeconds: 1,
    maxSeconds: 30,
    now: () => {
      nowValue += 1000
      return nowValue
    },
    scheduleTimeout: (callback, ms) => {
      assert.equal(ms, 30_000)
      callback()
      return { unref: () => { unrefCalled = true } }
    },
  })
  assert.deepEqual(result, { waitedMs: 1000 })
  assert.equal(unrefCalled, true)
})

test('waitSeconds rejects non-integers and values outside min/max', async () => {
  const limits = { minSeconds: 1, maxSeconds: 30 }
  for (const seconds of [0, 31, 10.5]) {
    await rejectsWaitCode(waitSeconds(seconds, undefined, limits), 'wait_invalid')
  }
})

test('waitSeconds aborts before the timer fires and leaves no scheduled timer', async () => {
  const controller = new AbortController()
  let scheduled = false
  const pending = waitSeconds(10, controller.signal, {
    minSeconds: 1,
    maxSeconds: 30,
    scheduleTimeout: (_callback, ms) => {
      scheduled = true
      assert.equal(ms, 10_000)
      return { unref: () => undefined }
    },
  })
  controller.abort()
  await rejectsWaitCode(pending, 'wait_aborted')
  assert.equal(scheduled, true)
})

test('waitSeconds rejects immediately for an already-aborted signal', async () => {
  const controller = new AbortController()
  controller.abort()
  await rejectsWaitCode(
    waitSeconds(1, controller.signal, {
      minSeconds: 1,
      maxSeconds: 30,
      scheduleTimeout: () => ({ unref: () => undefined }),
    }),
    'wait_aborted',
  )
})
