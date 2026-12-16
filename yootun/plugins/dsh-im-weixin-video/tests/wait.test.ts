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
  let scheduled = false
  await rejectsWaitCode(
    waitSeconds(1, controller.signal, {
      minSeconds: 1,
      maxSeconds: 30,
      scheduleTimeout: () => {
        scheduled = true
        return { unref: () => undefined }
      },
    }),
    'wait_aborted',
  )
  assert.equal(scheduled, false)
})

test('aborting a running wait clears the scheduled handle so no timer stays live', async () => {
  const controller = new AbortController()
  const live = new Set<{ unref(): void }>()
  let cleared = 0
  const pending = waitSeconds(10, controller.signal, {
    minSeconds: 1,
    maxSeconds: 30,
    scheduleTimeout: (_callback, ms) => {
      assert.equal(ms, 10_000)
      const timer = { unref: (): void => undefined }
      live.add(timer)
      return timer
    },
    clearTimeout: timer => {
      assert.equal(live.has(timer), true)
      live.delete(timer)
      cleared += 1
    },
  })
  controller.abort()
  await rejectsWaitCode(pending, 'wait_aborted')
  assert.equal(cleared, 1)
  assert.equal(live.size, 0)
})

test('a completed wait also clears its handle so the clock bookkeeping returns to zero', async () => {
  const live = new Set<{ unref(): void }>()
  const result = await waitSeconds(30, undefined, {
    minSeconds: 1,
    maxSeconds: 30,
    now: () => 2000,
    scheduleTimeout: callback => {
      const timer = { unref: (): void => undefined }
      live.add(timer)
      queueMicrotask(callback)
      return timer
    },
    clearTimeout: timer => { live.delete(timer) },
  })
  assert.deepEqual(result, { waitedMs: 0 })
  assert.equal(live.size, 0)
})

test('a fired timer and a simultaneous abort settle exactly once', async () => {
  // 到期回调先结算，随后的中止不再改写结果，也不产生第二次清除。
  const completed = new AbortController()
  let fireCompleted: (() => void) | undefined
  const completions = waitSeconds(5, completed.signal, {
    minSeconds: 1,
    maxSeconds: 30,
    now: () => 0,
    scheduleTimeout: callback => {
      fireCompleted = callback
      return { unref: (): void => undefined }
    },
    clearTimeout: () => undefined,
  })
  fireCompleted?.()
  completed.abort()
  assert.deepEqual(await completions, { waitedMs: 0 })

  // 中止先结算，迟到的到期回调不再结算。
  const aborted = new AbortController()
  let fireAborted: (() => void) | undefined
  const rejections = waitSeconds(5, aborted.signal, {
    minSeconds: 1,
    maxSeconds: 30,
    scheduleTimeout: callback => {
      fireAborted = callback
      return { unref: (): void => undefined }
    },
    clearTimeout: () => undefined,
  })
  aborted.abort()
  await rejectsWaitCode(rejections, 'wait_aborted')
  fireAborted?.()
  await Promise.resolve()
})
