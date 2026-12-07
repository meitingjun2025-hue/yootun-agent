/**
 * Access state-machine contract: four-state reduction, fail-open checks, the
 * registration lifetime, and refresh notification behavior.
 * 运行：`node --test tests/service.test.ts`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createAccessService, INITIAL_STATE, isAllowed, reduce, whileAllowed, type AccessObservable } from '../src/client/service.ts'
import type { AccessResolution, WorkbenchAccessState, WorkbenchId } from '../src/types.ts'

function resolution(mode: AccessResolution['mode'], workbenches: readonly WorkbenchId[] | null = null, reason = 'test'): AccessResolution {
  return { mode, workbenches, reason }
}

/** A structured observable whose snapshot can be replaced and notified. */
function observable(initial: WorkbenchAccessState = INITIAL_STATE): AccessObservable & { set(state: WorkbenchAccessState): void } {
  let snapshot = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    set(state) {
      snapshot = state
      for (const listener of listeners) listener()
    },
  }
}

test('reduce：四态与 unavailable 快照保留口径', () => {
  const unknown = reduce(INITIAL_STATE, resolution('unrestricted', ['hr'], 'ignored'))
  assert.deepEqual(unknown, { status: 'unrestricted', allowed: null, reason: 'ignored' })
  const restricted = reduce(INITIAL_STATE, resolution('restricted', ['hr'], 'assigned'))
  assert.deepEqual(restricted, { status: 'restricted', allowed: ['hr'], reason: 'assigned' })
  assert.deepEqual([...restricted.allowed], ['hr'])
  const retained = reduce(restricted, resolution('unavailable', ['wx'], 'network'))
  assert.deepEqual(retained, { status: 'unavailable', allowed: ['hr'], reason: 'network' })
  assert.equal(retained.allowed, restricted.allowed)
  const unavailable = reduce({ status: 'unavailable', allowed: ['wx'], reason: 'old' }, resolution('unavailable', ['hr'], 'again'))
  assert.deepEqual(unavailable, { status: 'unavailable', allowed: ['wx'], reason: 'again' })
  const firstUnavailable = reduce(INITIAL_STATE, resolution('unavailable', ['hr'], 'offline'))
  assert.deepEqual(firstUnavailable, { status: 'unavailable', allowed: null, reason: 'offline' })
})

test('isAllowed：fail-open、restricted 集合与 unavailable 快照', () => {
  assert.equal(isAllowed(INITIAL_STATE, 'sysmgmt'), true)
  assert.equal(isAllowed({ status: 'unrestricted', allowed: null, reason: 'all' }, 'sysmgmt'), true)
  assert.equal(isAllowed({ status: 'unavailable', allowed: null, reason: 'offline' }, 'hr'), true)
  const restricted: WorkbenchAccessState = { status: 'restricted', allowed: ['hr'], reason: 'assigned' }
  assert.equal(isAllowed(restricted, 'hr'), true)
  assert.equal(isAllowed(restricted, 'sysmgmt'), false)
  assert.equal(isAllowed({ ...restricted, allowed: [] }, 'hr'), false)
  const unavailable: WorkbenchAccessState = { status: 'unavailable', allowed: ['hr'], reason: 'offline' }
  assert.equal(isAllowed(unavailable, 'hr'), true)
  assert.equal(isAllowed(unavailable, 'sysmgmt'), false)
})

test('whileAllowed：首次同步注册、禁止撤回、恢复重挂、退订清理且重复退订无副作用', () => {
  const state = observable()
  let allowed = true
  let registrations = 0
  let disposals = 0
  const stop = whileAllowed(state, () => allowed, 'hr', () => {
    registrations += 1
    return () => { disposals += 1 }
  })
  assert.equal(registrations, 1)
  assert.equal(disposals, 0)
  allowed = false
  state.set({ status: 'restricted', allowed: ['wx'], reason: 'assigned' })
  assert.equal(registrations, 1)
  assert.equal(disposals, 1)
  allowed = true
  state.set(INITIAL_STATE)
  assert.equal(registrations, 2)
  assert.equal(disposals, 1)
  stop()
  assert.equal(registrations, 2)
  assert.equal(disposals, 2)
  stop()
  allowed = false
  state.set({ status: 'restricted', allowed: [], reason: 'none' })
  assert.equal(registrations, 2)
  assert.equal(disposals, 2)
})

test('refresh：失败进入 unavailable 且沿用 restricted 快照，回调收到传输稳定码', async () => {
  const restrictedAllowed = ['hr'] as const
  let fail = false
  const service = createAccessService(async () => {
    if (fail) throw new Error('transport failed')
    return resolution('restricted', restrictedAllowed, 'assigned')
  }, (reason) => { assert.equal(reason, 'transport_error') })
  await service.refresh()
  assert.deepEqual(service.state.getSnapshot(), { status: 'restricted', allowed: restrictedAllowed, reason: 'assigned' })
  fail = true
  await service.refresh()
  assert.deepEqual(service.state.getSnapshot(), { status: 'unavailable', allowed: restrictedAllowed, reason: 'host_unreachable' })
})

test('refresh：相同状态不通知，变化恰好通知一次', async () => {
  const same = resolution('unrestricted', null, 'all')
  const changed = resolution('restricted', ['hr'], 'assigned')
  let fetches = 0
  let notifications = 0
  const service = createAccessService(async () => {
    fetches += 1
    return fetches === 1 ? same : changed
  }, () => undefined)
  const unsubscribe = service.state.subscribe(() => { notifications += 1 })
  await service.refresh()
  await service.refresh()
  assert.equal(notifications, 2, '首次 unknown → unrestricted 和 unrestricted → restricted 各通知一次')
  assert.deepEqual(service.state.getSnapshot(), { status: 'restricted', allowed: ['hr'], reason: 'assigned' })
  unsubscribe()
  await service.refresh()
  assert.equal(notifications, 2, '第三次同一 restricted 载荷不通知')
})
