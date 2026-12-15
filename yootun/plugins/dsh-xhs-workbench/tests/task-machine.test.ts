/**
 * 仿写任务状态机测试（旧 test/task-machine.test.mjs 全行为移植 + 意图恢复轮）：
 * 意图冻结与同步锁（双击不生成第二个键）、创建回执分类（明确拒绝 / 待核对 /
 * 幂等三态 / 成功包缺 ID）、同键同参重放、放弃后晚回执作废、取消回执校验与
 * 真实终态、stop/resume（含在途创建竞态）、共享只读请求、dispose 拒绝新工作、
 * 单版可编辑版本数契约。
 * 运行：`node --test tests/task-machine.test.ts`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createTaskMachine, type TaskCreateInput, type TaskMachineSnapshot, type TaskVersion } from '../src/client/task-machine.ts'

const VERSIONS: TaskVersion[] = [
  { version: 'A', title: 'a', body: '**a**', tags: [], coverCopy: '', leadGuide: '' },
  { version: 'B', title: 'b', body: 'b', tags: [], coverCopy: '', leadGuide: '' },
  { version: 'C', title: 'c', body: 'c', tags: [], coverCopy: '', leadGuide: '' },
]

/** 带稳定码的 Host 失败（HostActionError 形态：code + message 同码）。 */
class StubHostError extends Error {
  readonly code: string

  constructor(code: string) {
    super(code)
    this.name = 'HostActionError'
    this.code = code
  }
}

// 手动假定时器：schedule 捕获回调，测试里用 fire() 手动推进到下一个轮询周期；
// launch() 启动回调但不等待（用于查询/取消挂起的在途场景）。
function fakeTimers() {
  let scheduled: (() => void) | null = null
  return {
    schedule: (fn: () => void): number => { scheduled = fn; return 1 },
    clear: (): void => { scheduled = null },
    fire: async (): Promise<void> => {
      const fn = scheduled
      scheduled = null
      if (fn !== null) await fn()
    },
    launch: (): void => {
      const fn = scheduled
      scheduled = null
      if (fn !== null) void fn()
    },
    get pending(): boolean { return scheduled !== null },
  }
}

function makeMachine(overrides: {
  createTask?: (input: TaskCreateInput) => Promise<{ taskId: string; taskStatus?: string; idempotencyKey?: string }>
  queryStatus?: () => Promise<{ taskId?: string; taskStatus: string; currentStep?: string; nextStep?: string; errorCode?: string; errorMessage?: string }>
  queryResult?: () => Promise<{ versions: TaskVersion[]; taskId?: string; taskStatus?: string }>
  cancelTask?: (taskId: string, idempotencyKey: string) => Promise<{ taskId?: string; taskStatus?: string }>
  newKey?: () => string
  onChange?: () => void
} = {}) {
  const timers = fakeTimers()
  let keySeq = 0
  const keys: string[] = []
  const createCalls: TaskCreateInput[] = []
  const statusCalls: string[] = []
  const innerCreate = overrides.createTask ?? (async () => ({ taskId: 't-1', taskStatus: 'queued' }))
  const machine = createTaskMachine({
    createTask: async input => {
      createCalls.push(input)
      return innerCreate(input)
    },
    queryStatus: async taskId => {
      statusCalls.push(taskId)
      return overrides.queryStatus !== undefined
        ? await overrides.queryStatus()
        : { taskStatus: 'running', currentStep: 'copywriting' }
    },
    // 单版可编辑定案：默认假结果为 1 版；Host 的 task.result ready 回包总是
    // 投影业务状态（handlers 同口径），夹具按真实契约携带 taskStatus。
    queryResult: overrides.queryResult ?? (async () => ({ versions: [VERSIONS[0] as TaskVersion], taskStatus: 'succeeded' })),
    cancelTask: overrides.cancelTask ?? (async () => ({ taskId: '', taskStatus: '' })),
    newKey: overrides.newKey ?? (() => {
      keySeq += 1
      const key = `k${keySeq}`
      keys.push(key)
      return key
    }),
    intervalMs: 30_000,
    schedule: timers.schedule,
    clearSchedule: timers.clear,
    onChange: overrides.onChange ?? (() => {}),
  })
  return { machine, timers, keys, createCalls, statusCalls }
}

test('create → poll → succeeded → result returns single version', async () => {
  const statuses: Array<{ taskStatus: string; currentStep?: string }> = [{ taskStatus: 'running' }, { taskStatus: 'succeeded' }]
  let i = 0
  const { machine, timers } = makeMachine({ queryStatus: async () => statuses[i++] ?? { taskStatus: 'succeeded' } })
  await machine.submit({ mediaType: 'images' })
  const state = machine.get()
  assert.equal(state.task?.taskStatus, 'running')
  // 键由任务机一次性生成：意图登记先于创建调用，非空且回执一致。
  assert.equal(state.pending, null)
  assert.ok((state.task?.idempotencyKey ?? '').length > 0)
  assert.ok(timers.pending)
  await timers.fire()
  assert.equal(machine.get().task?.taskStatus, 'succeeded')
  assert.equal(machine.get().versions?.length, 1)
  assert.equal(machine.get().error, '')
  assert.equal(timers.pending, false)
})

test('create returning failed surfaces failure', async () => {
  const { machine } = makeMachine({ createTask: async () => ({ taskId: 't-1', taskStatus: 'failed' }) })
  await machine.submit({ mediaType: 'video' })
  assert.equal(machine.get().task?.taskStatus, 'failed')
  assert.equal(machine.get().error, 'failed')
  assert.equal(machine.get().versions, null)
})

test('poll failed keeps step and controlled reason for display', async () => {
  const { machine } = makeMachine({
    queryStatus: async () => ({
      taskStatus: 'failed', currentStep: 'copywriting', nextStep: 'copywriting',
      errorCode: 'copywriting_failed', errorMessage: 'no fact or reference basis for copywriting',
    }),
  })
  await machine.submit({ mediaType: 'images' })
  const state = machine.get()
  assert.equal(state.error, 'failed')
  assert.deepEqual(state.failure, { step: 'copywriting', errorCode: 'copywriting_failed', errorMessage: 'no fact or reference basis for copywriting' })
})

test('poll cancelled clears failure detail', async () => {
  const { machine } = makeMachine({ queryStatus: async () => ({ taskStatus: 'cancelled', currentStep: 'copywriting' }) })
  await machine.submit({ mediaType: 'images' })
  assert.equal(machine.get().error, 'cancelled')
  assert.equal(machine.get().failure, null)
})

test('failed failure detail survives terminal resume and is cleared on resubmit', async () => {
  let statusCalls = 0
  const { machine } = makeMachine({
    createTask: async input => ({ taskId: input.idempotencyKey, taskStatus: 'queued' }),
    queryStatus: async () => {
      statusCalls++
      if (statusCalls === 1) return { taskStatus: 'failed', currentStep: 'copywriting', errorCode: 'copywriting_failed', errorMessage: 'no fact or reference basis for copywriting' }
      return { taskStatus: 'queued', currentStep: 'ingest' }
    },
  })
  await machine.submit({ mediaType: 'images' })
  assert.deepEqual(machine.get().failure, { step: 'copywriting', errorCode: 'copywriting_failed', errorMessage: 'no fact or reference basis for copywriting' })
  // 终态 resume：轮询走 isTerminal 分支，failure 详情保留（跨页面开关可见）。
  await machine.resume()
  assert.deepEqual(machine.get().failure, { step: 'copywriting', errorCode: 'copywriting_failed', errorMessage: 'no fact or reference basis for copywriting' })
  // 重新提交新任务（明确新意图，新键）：failure 清空，不残留上一轮失败引导。
  await machine.submit({ mediaType: 'images' })
  assert.equal(machine.get().failure, null)
  assert.notEqual(machine.get().task?.idempotencyKey, 'k1')
  assert.equal(machine.get().task?.taskId, 'k2')
})

test('create returning cancelled surfaces cancelled', async () => {
  const { machine } = makeMachine({ createTask: async () => ({ taskId: 't-1', taskStatus: 'cancelled' }) })
  await machine.submit({ mediaType: 'video' })
  assert.equal(machine.get().error, 'cancelled')
})

test('transient status failure retries and eventually succeeds', async () => {
  let statusCalls = 0
  const { machine, timers } = makeMachine({
    queryStatus: async () => {
      statusCalls++
      if (statusCalls === 1) throw new Error('network')
      return { taskStatus: 'succeeded' }
    },
  })
  await machine.submit({ mediaType: 'images' })
  assert.equal(machine.get().error, 'pollFailed')
  assert.ok(timers.pending)
  await timers.fire()
  assert.equal(machine.get().task?.taskStatus, 'succeeded')
  assert.equal(machine.get().versions?.length, 1)
  assert.equal(machine.get().error, '')
})

test('stop() halts polling; resume() continues', async () => {
  let statusCalls = 0
  const { machine, timers } = makeMachine({ queryStatus: async () => { statusCalls++; return { taskStatus: 'running' } } })
  await machine.submit({ mediaType: 'images' })
  assert.ok(timers.pending)
  machine.stop()
  assert.equal(timers.pending, false)
  const callsAfterStop = statusCalls
  await machine.resume()
  assert.equal(statusCalls, callsAfterStop + 1)
  assert.ok(timers.pending)
})

test('result count mismatch with versionCount=1 sets resultFailed', async () => {
  // 单版可编辑定案：期望 1 版；0/2+ 版均按读取失败处理（防静默异常版本数）。
  const single: TaskVersion = { version: 'A', title: 'a', body: 'a', tags: [], coverCopy: '', leadGuide: '' }
  const ok = makeMachine({ queryStatus: async () => ({ taskStatus: 'succeeded' }), queryResult: async () => ({ versions: [single], taskStatus: 'succeeded' }) })
  await ok.machine.submit({ mediaType: 'video' })
  assert.equal(ok.machine.get().versions?.length, 1)
  assert.equal(ok.machine.get().error, '')
  const bad = makeMachine({ queryStatus: async () => ({ taskStatus: 'succeeded' }), queryResult: async () => ({ versions: [single, { ...single, version: 'B' }], taskStatus: 'succeeded' }) })
  await bad.machine.submit({ mediaType: 'video' })
  assert.equal(bad.machine.get().error, 'resultFailed')
  assert.equal(bad.machine.get().versions, null)
})

test('server rejection surfaces createFailed, drops intent and keeps reason', async () => {
  // 服务端明确未受理：意图丢弃可修正重提；不说已经创建（§3.2）。
  const { machine, keys, createCalls } = makeMachine({
    createTask: async input => {
      if (createCalls.length === 1) throw new StubHostError('VALIDATION_ERROR')
      return { taskId: 't-2', taskStatus: 'queued', idempotencyKey: input.idempotencyKey }
    },
  })
  await machine.submit({ mediaType: 'images' })
  const state = machine.get()
  assert.equal(state.error, 'createFailed')
  assert.equal(state.reason, 'VALIDATION_ERROR')
  assert.equal(state.pending, null)
  assert.equal(state.task, null)
  assert.equal(state.versions, null)
  // 修正后明确重提：新键新意图（不复活旧键）；回执接纳后移交跟踪。
  await machine.submit({ mediaType: 'images' })
  assert.equal(createCalls.length, 2)
  assert.notEqual(keys[1], keys[0])
  assert.equal(machine.get().pending, null)
  assert.equal(machine.get().task?.taskId, 't-2')
})

test('unreachable create keeps intent pending; retry reuses same key and payload', async () => {
  // 传输层失败（host_unreachable，含前端超时/断网）：保留键与快照待核对（§3.2）。
  const { machine, keys, createCalls } = makeMachine({
    createTask: async input => {
      if (createCalls.length === 1) throw new StubHostError('host_unreachable')
      return { taskId: 't-recovered', taskStatus: 'queued', idempotencyKey: input.idempotencyKey }
    },
  })
  const urls = ['https://cdn.example.com/a.jpg', 'https://cdn.example.com/b.jpg']
  await machine.submit({ mediaType: 'images', imageUrls: urls, theme: '主题' })
  const pendingState = machine.get()
  assert.equal(pendingState.error, 'createPending')
  assert.equal(pendingState.pending?.phase, 'pending')
  assert.equal(pendingState.pending?.idempotencyKey, keys[0])
  assert.equal(pendingState.task, null)
  // 快照冻结：后续修改原数组不影响意图（不换 URL、不换顺序）。
  urls.push('https://cdn.example.com/c.jpg')
  await machine.retryCreate()
  assert.equal(createCalls.length, 2)
  assert.equal(createCalls[1]?.idempotencyKey, keys[0], '重放复用原键（服务端同键同参返回原任务）')
  assert.deepEqual(createCalls[1]?.imageUrls, ['https://cdn.example.com/a.jpg', 'https://cdn.example.com/b.jpg'])
  assert.deepEqual(createCalls[0]?.imageUrls, createCalls[1]?.imageUrls)
  assert.equal(createCalls[1]?.theme, '主题')
  // 重放成功：意图移交跟踪，ID 落定。
  assert.equal(machine.get().task?.taskId, 't-recovered')
  assert.equal(machine.get().pending, null)
})

test('success envelope without id leaves intent pending and retry accepts it', async () => {
  // 成功包缺 ID：服务端可能已创建；保留意图待核对，不接管不可信回执（§3.2）。
  const { machine, keys, createCalls } = makeMachine({
    createTask: async () => {
      if (createCalls.length === 1) return { taskId: '', taskStatus: 'created' }
      return { taskId: 't-9', taskStatus: 'queued' }
    },
  })
  await machine.submit({ mediaType: 'video' })
  assert.equal(machine.get().error, 'createPending')
  assert.equal(machine.get().pending?.phase, 'pending')
  assert.equal(machine.get().pending?.idempotencyKey, keys[0])
  assert.equal(machine.get().task, null)
  await machine.retryCreate()
  assert.equal(createCalls.length, 2)
  assert.equal(createCalls[1]?.idempotencyKey, keys[0])
  assert.equal(machine.get().task?.taskId, 't-9')
  assert.equal(machine.get().pending, null)
})

test('receipt key mismatch is treated as untrusted (pending, not tracking)', async () => {
  const { machine } = makeMachine({
    createTask: async () => ({ taskId: 't-1', taskStatus: 'queued', idempotencyKey: 'k-other' }),
  })
  await machine.submit({ mediaType: 'images' })
  assert.equal(machine.get().error, 'createPending')
  assert.equal(machine.get().task, null)
  assert.equal(machine.get().pending?.phase, 'pending')
})

test('idempotency in progress keeps intent; retry after explicit choice replays', async () => {
  // IDEMPOTENCY_IN_PROGRESS：仍在处理，不认定失败；用户明确选择才同键同参重放。
  const { machine, keys, createCalls } = makeMachine({
    createTask: async input => {
      if (createCalls.length === 1) throw new StubHostError('IDEMPOTENCY_IN_PROGRESS')
      return { taskId: 't-same', taskStatus: 'queued', idempotencyKey: input.idempotencyKey }
    },
  })
  await machine.submit({ mediaType: 'images' })
  assert.equal(machine.get().error, 'createInProgress')
  assert.equal(machine.get().pending?.phase, 'pending')
  // 在途/待核对期间并发 submit 被同步锁挡下：不生成第二个键、不发第二次创建。
  await machine.submit({ mediaType: 'images' })
  assert.equal(createCalls.length, 1)
  await machine.retryCreate()
  assert.equal(createCalls.length, 2)
  assert.equal(createCalls[1]?.idempotencyKey, keys[0])
  assert.equal(machine.get().task?.taskId, 't-same')
})

test('outcome unknown keeps intent pending without failing the submission', async () => {
  const { machine } = makeMachine({
    createTask: async () => { throw new StubHostError('IDEMPOTENCY_OUTCOME_UNKNOWN') },
  })
  await machine.submit({ mediaType: 'images' })
  assert.equal(machine.get().error, 'createUnknown')
  assert.equal(machine.get().pending?.phase, 'pending')
  assert.equal(machine.get().task, null)
})

test('conflict blocks replay; only explicit start-over issues a new key', async () => {
  // IDEMPOTENCY_CONFLICT：同键不同内容，重放必然再冲突；不自动换键（§3.2）。
  const { machine, keys, createCalls } = makeMachine({
    createTask: async () => { throw new StubHostError('IDEMPOTENCY_CONFLICT') },
  })
  await machine.submit({ mediaType: 'images' })
  assert.equal(machine.get().error, 'createConflict')
  await machine.retryCreate()
  assert.equal(createCalls.length, 1, '冲突形态重放无效')
  machine.abandonPending()
  assert.equal(machine.get().pending, null)
  assert.equal(machine.get().error, '')
  await machine.submit({ mediaType: 'images' })
  assert.equal(createCalls.length, 2)
  assert.notEqual(createCalls[1]?.idempotencyKey, keys[0], '明确另做一次才分配新键')
})

test('abandon invalidates the in-flight receipt; late create cannot take over', async () => {
  // 在途回执作废（§3.2）：放弃后晚回执不接管新目标。
  const resolvers: Array<(value: { taskId: string; taskStatus?: string }) => void> = []
  const { machine, keys, createCalls } = makeMachine({
    createTask: () => new Promise(resolve => { resolvers.push(resolve) }),
  })
  const submitPromise = machine.submit({ mediaType: 'images' })
  assert.equal(machine.get().pending?.phase, 'awaiting')
  machine.abandonPending()
  assert.equal(machine.get().pending, null)
  resolvers[0]?.({ taskId: 't-late', taskStatus: 'queued' })
  await submitPromise
  assert.equal(machine.get().task, null, '晚回执不接管')
  assert.equal(machine.get().pending, null)
  // 放弃后明确重提：新键新意图。
  const retryPromise = machine.submit({ mediaType: 'images' })
  resolvers[1]?.({ taskId: 't-2', taskStatus: 'queued' })
  await retryPromise
  assert.equal(createCalls.length, 2)
  assert.notEqual(keys[1], keys[0])
  assert.equal(machine.get().task?.taskId, 't-2')
})

test('double submit within the same tick freezes one intent with one key', async () => {
  // XH02：同一事件连续点击——submit 同步段登记意图，第二次调用被同步锁挡下。
  let resolveCreate: ((value: { taskId: string; taskStatus?: string }) => void) | undefined
  const { machine, keys, createCalls } = makeMachine({
    createTask: () => new Promise(resolve => { resolveCreate = resolve }),
  })
  const first = machine.submit({ mediaType: 'images' })
  const second = machine.submit({ mediaType: 'images' })
  assert.equal(createCalls.length, 1, '相同意图无并发创建')
  assert.equal(keys.length, 1)
  resolveCreate?.({ taskId: 't-1', taskStatus: 'queued' })
  await first
  await second
  assert.equal(machine.get().task?.taskId, 't-1')
})

test('stop during in-flight create does not start polling; receipt still lands', async () => {
  let resolveCreate: ((value: { taskId: string; taskStatus?: string }) => void) | undefined
  let statusCalls = 0
  const { machine, timers } = makeMachine({
    createTask: () => new Promise(resolve => { resolveCreate = resolve }),
    queryStatus: async () => { statusCalls++; return { taskStatus: 'running' } },
  })
  const submitPromise = machine.submit({ mediaType: 'images' })
  // 创建请求尚未返回时关闭页面：回执仍接纳（意图有效），但不启动轮询。
  machine.stop()
  resolveCreate?.({ taskId: 't-1', taskStatus: 'queued' })
  await submitPromise
  assert.equal(statusCalls, 0)
  assert.equal(timers.pending, false)
  assert.equal(machine.get().task?.taskId, 't-1')
  await machine.resume()
  assert.equal(statusCalls, 1)
})

test('reopening before in-flight create completes starts polling after create', async () => {
  let resolveCreate: ((value: { taskId: string; taskStatus?: string }) => void) | undefined
  let statusCalls = 0
  const { machine, timers } = makeMachine({
    createTask: () => new Promise(resolve => { resolveCreate = resolve }),
    queryStatus: async () => { statusCalls++; return { taskStatus: 'running' } },
  })
  const submitPromise = machine.submit({ mediaType: 'images' })
  machine.stop()
  await machine.resume()
  assert.equal(statusCalls, 0)
  resolveCreate?.({ taskId: 't-1', taskStatus: 'queued' })
  await submitPromise
  assert.equal(machine.get().task?.taskId, 't-1')
  assert.equal(statusCalls, 1)
  assert.equal(timers.pending, true)
})

test('cancel receipt cancel_requested keeps cancelling until the real terminal', async () => {
  // XH08：cancel_requested 展示「正在取消」（cancelRequested 投影），继续查原任务；
  // 仅真实 cancelled 才落已取消（§3.3）。
  let statusSeq = 0
  const statuses: Array<{ taskStatus: string; currentStep?: string }> = [
    { taskStatus: 'running' }, // submit 后首查
    { taskStatus: 'running' }, // 取消后恢复查询（仍是 running：未宣布停止）
    { taskStatus: 'cancelled' }, // 真实终态
  ]
  const cancelReceipts: Array<{ taskId?: string; taskStatus?: string }> = []
  const { machine, timers, keys } = makeMachine({
    queryStatus: async () => statuses[statusSeq++] ?? { taskStatus: 'cancelled' },
    cancelTask: async taskId => {
      cancelReceipts.push({ taskId, taskStatus: 'cancel_requested' })
      return { taskId, taskStatus: 'cancel_requested' }
    },
  })
  await machine.submit({ mediaType: 'images' })
  await machine.requestCancel()
  assert.deepEqual(cancelReceipts, [{ taskId: 't-1', taskStatus: 'cancel_requested' }])
  assert.equal(cancelReceipts[0]?.taskId, 't-1')
  const afterRequest = machine.get()
  assert.equal(afterRequest.task?.taskStatus, 'running', '未用缺失值推导 cancelled')
  assert.equal(afterRequest.task?.cancelRequested, true, '正在取消')
  assert.equal(afterRequest.error, '')
  assert.equal(afterRequest.task?.idempotencyKey, keys[0], '取消复用任务原幂等键')
  assert.ok(timers.pending, '恢复低频单次查询')
  await timers.fire()
  assert.equal(machine.get().task?.taskStatus, 'running')
  await timers.fire()
  assert.equal(machine.get().error, 'cancelled', '真实 cancelled 才显示已取消')
  assert.equal(machine.get().task?.cancelRequested, true)
  assert.equal(timers.pending, false, '终态后停止定时器')
})

test('cancel receipt with terminal cancelled lands the state directly', async () => {
  const { machine } = makeMachine({
    queryStatus: async () => ({ taskStatus: 'running' }),
    cancelTask: async taskId => ({ taskId, taskStatus: 'cancelled' }),
  })
  await machine.submit({ mediaType: 'images' })
  await machine.requestCancel()
  assert.equal(machine.get().task?.taskStatus, 'cancelled')
  assert.equal(machine.get().error, 'cancelled')
})

test('untrusted cancel receipt falls back to querying the original id', async () => {
  // XH10：回执缺失/错误 ID 不伪造取消成功；按原任务查回状态。
  let statusCalls = 0
  const { machine, timers } = makeMachine({
    queryStatus: async () => {
      statusCalls++
      return { taskStatus: 'running' }
    },
    cancelTask: async () => ({ taskId: 'wrong-id', taskStatus: 'cancelled' }),
  })
  await machine.submit({ mediaType: 'images' })
  const before = statusCalls
  await machine.requestCancel()
  assert.equal(machine.get().error, 'cancelFailed')
  assert.equal(machine.get().task?.taskStatus, 'running', '不据回执倒退或宣布取消')
  assert.equal(machine.get().task?.cancelRequested, true, '取消请求已发出，不重复取消')
  assert.ok(timers.pending, '恢复原查询')
  await timers.fire()
  assert.equal(statusCalls > before, true, '原 ID 查询已恢复')
})

test('cancel failure resumes polling and surfaces cancelFailed', async () => {
  const { machine, timers } = makeMachine({
    queryStatus: async () => ({ taskStatus: 'running' }),
    cancelTask: async () => { throw new StubHostError('TASK_STATE_CONFLICT') },
  })
  await machine.submit({ mediaType: 'images' })
  await machine.requestCancel()
  assert.equal(machine.get().task?.taskStatus, 'running')
  assert.equal(machine.get().error, 'cancelFailed')
  assert.ok(timers.pending)
})

test('repeated requestCancel is a no-op while cancelling', async () => {
  // XH08：cancel_requested 后连点不再发取消。
  let cancelCalls = 0
  let resolveCancel: ((value: { taskId?: string; taskStatus?: string }) => void) | undefined
  const { machine } = makeMachine({
    queryStatus: async () => ({ taskStatus: 'running' }),
    cancelTask: () => new Promise(resolve => {
      cancelCalls++
      resolveCancel = resolve
    }),
  })
  await machine.submit({ mediaType: 'images' })
  const first = machine.requestCancel()
  await machine.requestCancel()
  assert.equal(cancelCalls, 1, '同步锁挡住重复点击')
  resolveCancel?.({ taskId: 't-1', taskStatus: 'cancel_requested' })
  await first
})

test('succeeding task outruns the cancel request and still loads the result', async () => {
  // XH09：完成抢先——查询回 succeeded 照常读结果，不倒退为已取消。
  let statusSeq = 0
  const statuses: Array<{ taskStatus: string; currentStep?: string }> = [
    { taskStatus: 'running' },
    { taskStatus: 'succeeded' },
  ]
  const { machine, timers } = makeMachine({
    queryStatus: async () => statuses[statusSeq++] ?? { taskStatus: 'succeeded' },
    cancelTask: async taskId => ({ taskId, taskStatus: 'cancel_requested' }),
  })
  await machine.submit({ mediaType: 'images' })
  await machine.requestCancel()
  assert.equal(machine.get().task?.cancelRequested, true)
  await timers.fire()
  assert.equal(machine.get().task?.taskStatus, 'succeeded')
  assert.equal(machine.get().versions?.length, 1)
  assert.equal(machine.get().error, '')
  assert.equal(timers.pending, false)
})

test('late cancel receipt after stop does not regress the tracked state', async () => {
  // 迟到取消响应经观察代次挡回：不倒退结果、不复活轮询。
  let resolveCancel: ((value: { taskId?: string; taskStatus?: string }) => void) | undefined
  let statusCalls = 0
  const { machine, timers } = makeMachine({
    queryStatus: async () => { statusCalls++; return { taskStatus: 'running' } },
    cancelTask: () => new Promise(resolve => { resolveCancel = resolve }),
  })
  await machine.submit({ mediaType: 'images' })
  const cancelPromise = machine.requestCancel()
  machine.stop()
  resolveCancel?.({ taskId: 't-1', taskStatus: 'cancelled' })
  await cancelPromise
  assert.notEqual(machine.get().task?.taskStatus, 'cancelled', '旧代次回执不落终态')
  assert.equal(timers.pending, false)
})

test('requestCancel without a task is a no-op', async () => {
  const { machine, timers } = makeMachine()
  await machine.requestCancel()
  assert.equal(machine.get().task, null)
  assert.equal(machine.get().error, '')
  assert.equal(timers.pending, false)
})

test('resume shares the in-flight read instead of issuing a second query', async () => {
  // §3.3：resume 与轮询共享同一活跃只读请求。
  const resolvers: Array<(value: { taskStatus: string }) => void> = []
  const { machine, timers } = makeMachine({
    queryStatus: () => new Promise(resolve => { resolvers.push(resolve) }),
  })
  const submitPromise = machine.submit({ mediaType: 'images' })
  // 让出微任务：submit 推进过 createTask 后进入首查（查询挂起中）。
  for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve))
  assert.equal(resolvers.length, 1, 'submit 的首查已发出')
  resolvers[0]?.({ taskStatus: 'running' })
  await submitPromise
  assert.ok(timers.pending)
  timers.launch() // 触发下一轮查询但不等待（查询挂起中）
  assert.equal(resolvers.length, 2, '第二轮查询已发出')
  await machine.resume()
  assert.equal(resolvers.length, 2, '在途查询期间 resume 不发第二个请求')
  resolvers[1]?.({ taskStatus: 'running' })
  // 让 in-flight 回调跑完：完成后排程下一轮（单次调度）。
  for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve))
  assert.ok(timers.pending, '在途查询完成后续链')
  machine.stop()
})

test('dispose rejects new work and drops the in-flight receipt silently', async () => {
  // LC04：最终卸载——拒绝新工作；在途回执丢弃且不通知；远端任务不取消。
  let notifications = 0
  let resolveCreate: ((value: { taskId: string; taskStatus?: string }) => void) | undefined
  let cancelCalls = 0
  const { machine, createCalls } = makeMachine({
    createTask: () => new Promise(resolve => { resolveCreate = resolve }),
    cancelTask: async () => {
      cancelCalls++
      return { taskId: 't-1', taskStatus: 'cancelled' }
    },
    onChange: () => { notifications++ },
  })
  const submitPromise = machine.submit({ mediaType: 'images' })
  const notifiedBeforeDispose = notifications
  machine.dispose()
  machine.dispose() // 幂等
  resolveCreate?.({ taskId: 't-1', taskStatus: 'queued' })
  await submitPromise
  assert.equal(machine.get().task, null, '卸载后回执不接管')
  assert.equal(notifications, notifiedBeforeDispose, '失效回调不发通知')
  await machine.submit({ mediaType: 'images' })
  await machine.retryCreate()
  await machine.requestCancel()
  machine.abandonPending()
  await machine.resume()
  assert.equal(createCalls.length, 1, '卸载后 submit/retry 不再派发')
  assert.equal(cancelCalls, 0, '卸载不取消远端任务')
})

test('tracking task blocks submit until terminal; terminal tasks allow regeneration', async () => {
  // §3.1.4：上一次已完成任务与本次尚未受理的意图区分；终态后才允许新意图。
  const { machine, createCalls } = makeMachine({ queryStatus: async () => ({ taskStatus: 'running' }) })
  await machine.submit({ mediaType: 'images' })
  await machine.submit({ mediaType: 'video' })
  assert.equal(createCalls.length, 1, '跟踪中的任务不接受新提交')
  const blocked: TaskMachineSnapshot = machine.get()
  assert.equal(blocked.task?.mediaType, 'images')
})

/** 让出微任务队列：挂起回调整段落定（in-flight 回调完成、守卫补排程）。 */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve))
}

test('in-flight query across stop/resume keeps polling after it lands', async () => {
  // 停查期间在途查询放行（代次已失效）：守卫按当前目标补排程，不再停摆。
  let resolveStatus: ((value: { taskStatus: string }) => void) | undefined
  let statusCalls = 0
  const { machine, timers } = makeMachine({
    queryStatus: () => new Promise(resolve => {
      statusCalls++
      resolveStatus = resolve
    }),
  })
  const submitPromise = machine.submit({ mediaType: 'images' })
  await settle()
  assert.equal(statusCalls, 1, '首查已发出且在途')
  machine.stop()
  await machine.resume()
  resolveStatus?.({ taskStatus: 'running' })
  await submitPromise
  assert.ok(timers.pending, '放行后恢复观察（calls=1 timer=0 的停摆不再发生）')
  timers.launch()
  assert.equal(statusCalls, 2, '下一轮查询按原 ID 继续（挂起中）')
  resolveStatus?.({ taskStatus: 'running' })
  await settle()
  machine.stop()
})

test('cancel receipt during an in-flight query still resumes polling', async () => {
  // 读挂起期间取消回执先落（cancel_requested）：共享在途读挡掉一轮定时器后，
  // 旧读放行由守卫补排程，观察不永久停摆。
  const resolvers: Array<(value: { taskStatus: string }) => void> = []
  const { machine, timers } = makeMachine({
    queryStatus: () => new Promise(resolve => { resolvers.push(resolve) }),
    cancelTask: async taskId => ({ taskId, taskStatus: 'cancel_requested' }),
  })
  const submitPromise = machine.submit({ mediaType: 'images' })
  await settle()
  assert.equal(resolvers.length, 1, '首查在途')
  await machine.requestCancel()
  assert.ok(timers.pending, '取消回执恢复查询排程')
  timers.launch()
  assert.equal(resolvers.length, 1, '在途读期间共享同一请求，定时器被挡不并发')
  resolvers[0]?.({ taskStatus: 'running' })
  await submitPromise
  await settle()
  assert.ok(timers.pending, '旧读放行后补排程（不再永久停摆）')
  timers.launch()
  resolvers[1]?.({ taskStatus: 'cancelled' })
  await settle()
  assert.equal(machine.get().error, 'cancelled', '取消后查询拿到真实终态')
  assert.equal(timers.pending, false)
})

test('late result read after a new submit does not strand the new task', async () => {
  // 旧任务 succeeded 读结果挂起时明确提交新任务：旧结果放行不写进新目标，
  // 新任务由守卫补上观察（queued 无观察的停摆不再发生）。
  let resolveResult: ((value: { versions: TaskVersion[] }) => void) | undefined
  const { machine, timers, createCalls, keys } = makeMachine({
    createTask: async input => ({ taskId: input.mediaType === 'images' ? 't-old' : 't-new', taskStatus: 'queued' }),
    queryStatus: async () => ({ taskStatus: 'succeeded' }),
    queryResult: () => new Promise(resolve => { resolveResult = resolve }),
  })
  const first = machine.submit({ mediaType: 'images' })
  await settle()
  assert.equal(machine.get().task?.taskStatus, 'succeeded', '首查已回 succeeded')
  assert.equal(machine.get().versions, null, '读结果在途')
  const next = machine.submit({ mediaType: 'video' })
  await settle()
  assert.notEqual(machine.get().task?.taskId, 't-old', '新意图接管跟踪对象')
  resolveResult?.({ versions: [VERSIONS[0] as TaskVersion] })
  await next
  await first
  assert.equal(machine.get().versions, null, '旧结果不写进新目标')
  assert.equal(machine.get().task?.taskId, 't-new')
  assert.equal(machine.get().task?.idempotencyKey, keys[1])
  assert.equal(createCalls.length, 2)
  assert.ok(timers.pending, '新任务获得观察')
  machine.stop()
})

test('query-observed cancel_requested projects cancelling without a second cancel call', async () => {
  // 取消回执丢失（cancelFailed）后由实查投影 cancel_requested：展示「正在取消」
  // 且不再重复取消（XH08/XH10）。
  let statusSeq = 0
  let cancelCalls = 0
  const statuses: Array<{ taskStatus: string }> = [
    { taskStatus: 'running' },
    { taskStatus: 'cancel_requested' },
  ]
  const { machine, timers } = makeMachine({
    queryStatus: async () => statuses[statusSeq++] ?? { taskStatus: 'cancelled' },
    cancelTask: async () => {
      cancelCalls++
      throw new StubHostError('host_unreachable')
    },
  })
  await machine.submit({ mediaType: 'images' })
  await machine.requestCancel()
  assert.equal(machine.get().error, 'cancelFailed')
  assert.ok(timers.pending, '取消失败恢复原查询')
  await timers.fire()
  const afterQuery = machine.get()
  assert.equal(afterQuery.task?.taskStatus, 'cancel_requested', '实查状态落定')
  assert.equal(afterQuery.task?.cancelRequested, true, '实查 cancel_requested 同样投影正在取消')
  await machine.requestCancel()
  assert.equal(cancelCalls, 1, '正在取消期间连点不再发取消')
  await timers.fire()
  assert.equal(machine.get().error, 'cancelled', '继续查询拿到真实终态')
})

test('status receipt for a different task id is not trusted', async () => {
  // 跨层归属校验：响应 ID 与查询目标不一致的终态不采信（不伪造当前任务终态）。
  let statusCalls = 0
  const { machine, timers } = makeMachine({
    queryStatus: async () => {
      statusCalls++
      return { taskId: 't-other', taskStatus: 'cancelled', currentStep: 'finalize' }
    },
  })
  await machine.submit({ mediaType: 'images' })
  assert.equal(machine.get().error, 'pollFailed', '错目标响应按暂态失败处理')
  assert.equal(machine.get().task?.taskStatus, 'queued', '当前任务状态不被伪造')
  assert.equal(machine.get().task?.cancelRequested, false)
  assert.ok(timers.pending, '保留原 ID 重试')
  await timers.fire()
  assert.equal(statusCalls, 2)
  machine.stop()
})

test('result receipt for a different task id is not trusted', async () => {
  const { machine } = makeMachine({
    queryStatus: async () => ({ taskStatus: 'succeeded' }),
    queryResult: async () => ({ versions: [VERSIONS[0] as TaskVersion], taskId: 't-other' }),
  })
  await machine.submit({ mediaType: 'images' })
  assert.equal(machine.get().error, 'resultFailed')
  assert.equal(machine.get().versions, null, '他任务版本不冒充当前结果')
})

test('transport-converged and unknown create failures keep the intent pending', async () => {
  // 保守分类回归：传输收敛码 / 服务端兜底码 / 未知码均受理不明，不丢键；
  // 仅明确拒绝白名单丢弃意图（VALIDATION_ERROR 用例另行覆盖）。
  for (const reason of ['xhs_operation_request_failed', 'workbench_call_timeout', 'TASK_NOT_FOUND', '']) {
    const { machine, keys } = makeMachine({
      createTask: async () => { throw new StubHostError(reason) },
    })
    await machine.submit({ mediaType: 'images' })
    assert.equal(machine.get().error, 'createPending', `「${reason || '未知码'}」受理不明保留意图`)
    assert.equal(machine.get().pending?.idempotencyKey, keys[0])
    assert.equal(machine.get().task, null)
  }
})

test('reloadResult re-reads only the result and never re-creates', async () => {
  let resultCalls = 0
  let readable = false
  const { machine, createCalls } = makeMachine({
    queryStatus: async () => ({ taskStatus: 'succeeded' }),
    queryResult: async () => {
      resultCalls++
      return readable ? { versions: [VERSIONS[0] as TaskVersion], taskStatus: 'succeeded' } : { versions: [], taskStatus: 'succeeded' }
    },
  })
  await machine.submit({ mediaType: 'images' })
  assert.equal(machine.get().error, 'resultFailed')
  assert.equal(resultCalls, 1)
  readable = true
  await machine.reloadResult()
  assert.equal(machine.get().versions?.length, 1)
  assert.equal(machine.get().error, '', '重读成功清读取失败提示')
  assert.equal(resultCalls, 2)
  assert.equal(createCalls.length, 1, '只重读结果，不重新生成')
  await machine.reloadResult()
  assert.equal(resultCalls, 2, '结果已读时重读无效')
})

test('reloadResult is a no-op without a succeeded task', async () => {
  let resultCalls = 0
  const { machine } = makeMachine({
    queryStatus: async () => ({ taskStatus: 'running' }),
    queryResult: async () => {
      resultCalls++
      return { versions: [VERSIONS[0] as TaskVersion] }
    },
  })
  await machine.reloadResult()
  assert.equal(resultCalls, 0, '无任务时无效')
  await machine.submit({ mediaType: 'images' })
  await machine.reloadResult()
  assert.equal(resultCalls, 0, '非 succeeded 跟踪中不重读')
  machine.stop()
})

test('a failed result envelope with versions is not shown as success', async () => {
  // Host 对非 succeeded 的 result 回包仍透传版本：任务机以业务状态为准，
  // failed/unknown 携带的版本不当成功展示（可信目标 + succeeded 才采信）。
  const { machine } = makeMachine({
    queryStatus: async () => ({ taskStatus: 'succeeded' }),
    queryResult: async () => ({ versions: [VERSIONS[0] as TaskVersion], taskStatus: 'failed' }),
  })
  await machine.submit({ mediaType: 'images' })
  assert.equal(machine.get().versions, null, 'failed 回包携带的版本不当成功展示')
  assert.equal(machine.get().error, 'resultFailed')
})

test('a stale succeeded task does not take over a newer conflicting intent across resume', async () => {
  // 上一单成功、下一单同键冲突后切页回来：旧结果不重读、冲突提示不清；
  // 冲突形态重放无效（create 不再增加），另做一次须用户明确操作。
  let reads = 0
  let creates = 0
  const { machine } = makeMachine({
    createTask: async () => {
      creates += 1
      if (creates > 1) throw new StubHostError('IDEMPOTENCY_CONFLICT')
      return { taskId: 't-old', taskStatus: 'queued' }
    },
    queryStatus: async () => ({ taskStatus: 'succeeded' }),
    queryResult: async () => {
      reads += 1
      return { versions: [VERSIONS[0] as TaskVersion], taskStatus: 'succeeded' }
    },
  })
  await machine.submit({ mediaType: 'images' })
  assert.equal(machine.get().versions?.length, 1)
  await machine.submit({ mediaType: 'images' })
  assert.equal(machine.get().error, 'createConflict')
  assert.equal(machine.get().versions, null, '新意图登记后旧结果不再展示')
  machine.stop()
  await machine.resume()
  assert.equal(machine.get().error, 'createConflict', '切页回来冲突提示不被旧结果清掉')
  assert.equal(machine.get().versions, null, '旧成功不接管新意图')
  assert.equal(reads, 1, '旧结果没有被恢复读取')
  await machine.retryCreate()
  assert.equal(creates, 2, '冲突形态重放不再次创建')
})

test('an unclear intent is not shadowed by the previous success across resume', async () => {
  // 受理不明（请求待核对）期间切页：旧成功不得遮盖未决提示，也不重读旧结果。
  let reads = 0
  let creates = 0
  const { machine } = makeMachine({
    createTask: async () => {
      creates += 1
      if (creates > 1) throw new StubHostError('xhs_operation_request_failed')
      return { taskId: 't-old', taskStatus: 'queued' }
    },
    queryStatus: async () => ({ taskStatus: 'succeeded' }),
    queryResult: async () => {
      reads += 1
      return { versions: [VERSIONS[0] as TaskVersion], taskStatus: 'succeeded' }
    },
  })
  await machine.submit({ mediaType: 'images' })
  assert.equal(machine.get().versions?.length, 1)
  await machine.submit({ mediaType: 'images' })
  assert.equal(machine.get().error, 'createPending')
  machine.stop()
  await machine.resume()
  assert.equal(machine.get().error, 'createPending', '旧成功不遮盖受理不明提示')
  assert.equal(machine.get().versions, null)
  assert.equal(reads, 1, '未决期间不重读旧结果')
})

test('rapid re-read clicks share the in-flight read', async () => {
  // 首读失败后的连点重读：同目标在途读合并，后到调用立即返回，不叠加第二个读。
  let reads = 0
  let release: (() => void) | undefined
  const { machine } = makeMachine({
    queryStatus: async () => ({ taskStatus: 'succeeded' }),
    queryResult: async () => {
      reads += 1
      if (reads === 1) throw new Error('offline')
      return new Promise(resolve => {
        release = () => resolve({ versions: [VERSIONS[0] as TaskVersion], taskStatus: 'succeeded' })
      })
    },
  })
  await machine.submit({ mediaType: 'images' })
  assert.equal(machine.get().error, 'resultFailed')
  assert.equal(reads, 1)
  const first = machine.reloadResult()
  await settle()
  await machine.reloadResult()
  assert.equal(reads, 2, '连点共享同目标在途读')
  release?.()
  await first
  assert.equal(machine.get().versions?.length, 1, '读完成后快照更新')
})

test('a stale in-flight result read cannot overwrite a newer conflicting intent', async () => {
  // 旧单结果读挂起期间提交第二单（同键冲突）：旧读放行不写快照、不清提示。
  let resolveRead: ((value: { versions: TaskVersion[]; taskStatus: string }) => void) | undefined
  let creates = 0
  const { machine } = makeMachine({
    createTask: async () => {
      creates += 1
      if (creates > 1) throw new StubHostError('IDEMPOTENCY_CONFLICT')
      return { taskId: 't-old', taskStatus: 'queued' }
    },
    queryStatus: async () => ({ taskStatus: 'succeeded' }),
    queryResult: () => new Promise(resolve => {
      resolveRead = resolve as (value: { versions: TaskVersion[]; taskStatus: string }) => void
    }),
  })
  const first = machine.submit({ mediaType: 'images' })
  await settle()
  assert.equal(machine.get().task?.taskStatus, 'succeeded')
  assert.equal(machine.get().versions, null, '读结果在途')
  const next = machine.submit({ mediaType: 'images' })
  await next
  assert.equal(machine.get().error, 'createConflict')
  resolveRead?.({ versions: [VERSIONS[0] as TaskVersion], taskStatus: 'succeeded' })
  await first
  assert.equal(machine.get().versions, null, '旧读放行不覆盖冲突提示')
  assert.equal(machine.get().error, 'createConflict', '冲突提示保留')
  assert.equal(machine.get().pending?.phase, 'pending')
  machine.stop()
})

test('a result read caught by stop/resume re-reads once after the stale read lands', async () => {
  // §4.3 交错一：succeeded 后首笔结果读取挂起时切页返回——旧读放行被代次丢弃后，
  // 以当前代次补读恰好一次（succeeded 终态无轮询续链，不补读就停在「读取中」）。
  const gate = Promise.withResolvers<{ versions: TaskVersion[]; taskStatus: string }>()
  let reads = 0
  const { machine, timers } = makeMachine({
    queryStatus: async () => ({ taskStatus: 'succeeded' }),
    queryResult: async () => {
      reads += 1
      if (reads === 1) return await gate.promise
      return { versions: [VERSIONS[0] as TaskVersion], taskStatus: 'succeeded' }
    },
  })
  const submitted = machine.submit({ mediaType: 'images' })
  await settle()
  assert.equal(machine.get().task?.taskStatus, 'succeeded')
  assert.equal(machine.get().versions, null, '首笔读取在途')
  machine.stop()
  await machine.resume()
  gate.resolve({ versions: [VERSIONS[0] as TaskVersion], taskStatus: 'succeeded' })
  await submitted
  assert.equal(machine.get().versions?.length, 1, '旧读丢弃后补读成功')
  assert.equal(reads, 2, '补读恰好一次（旧读 + 当前代次补读）')
  assert.equal(timers.pending, false, 'succeeded 终态不重排程（无定时器卡死不再发生）')
  machine.dispose()
})

test('a failed recovery read after stop/resume stays manual without hot retry', async () => {
  // 补读失败投影 resultFailed 后停止：不自动热重试，恢复手动重读入口语义。
  const gate = Promise.withResolvers<{ versions: TaskVersion[]; taskStatus: string }>()
  let reads = 0
  const { machine, timers } = makeMachine({
    queryStatus: async () => ({ taskStatus: 'succeeded' }),
    queryResult: async () => {
      reads += 1
      if (reads === 1) return await gate.promise
      if (reads === 2) throw new Error('offline')
      return { versions: [VERSIONS[0] as TaskVersion], taskStatus: 'succeeded' }
    },
  })
  const submitted = machine.submit({ mediaType: 'images' })
  await settle()
  machine.stop()
  await machine.resume()
  gate.resolve({ versions: [VERSIONS[0] as TaskVersion], taskStatus: 'succeeded' })
  await submitted
  assert.equal(machine.get().error, 'resultFailed')
  assert.equal(machine.get().versions, null)
  assert.equal(timers.pending, false, '补读失败不排程自动重试')
  await settle()
  assert.equal(reads, 2, '不自动热重试')
  await machine.reloadResult()
  assert.equal(machine.get().versions?.length, 1, '手动重读恢复')
  assert.equal(reads, 3)
  machine.dispose()
})

test('explicit rejection over previous success survives resume without re-reading the old result', async () => {
  // §4.3 交错二：上一单成功、下一单明确 VALIDATION_ERROR——切页回来拒绝与原因
  // 保留可修正，旧结果不重读回填，不停在「读取中」；修正后明确重提换新键。
  let creates = 0
  let reads = 0
  const { machine, keys, createCalls, timers } = makeMachine({
    createTask: async input => {
      creates += 1
      if (creates === 2) throw new StubHostError('VALIDATION_ERROR')
      return { taskId: creates === 1 ? 't-old' : 't-new', taskStatus: 'queued', idempotencyKey: input.idempotencyKey }
    },
    queryStatus: async () => ({ taskStatus: 'succeeded' }),
    queryResult: async () => {
      reads += 1
      return { versions: [VERSIONS[0] as TaskVersion], taskStatus: 'succeeded' }
    },
  })
  await machine.submit({ mediaType: 'images' })
  assert.equal(machine.get().versions?.length, 1)
  await machine.submit({ mediaType: 'images' })
  assert.equal(machine.get().error, 'createFailed')
  assert.equal(machine.get().reason, 'VALIDATION_ERROR')
  assert.equal(machine.get().versions, null)
  machine.stop()
  await machine.resume()
  await settle()
  assert.equal(machine.get().error, 'createFailed', '切页回来明确拒绝不被旧结果清掉')
  assert.equal(machine.get().reason, 'VALIDATION_ERROR', '拒绝原因保留')
  assert.equal(machine.get().versions, null, '旧结果不回填')
  assert.equal(reads, 1, '拒绝后不重读旧结果')
  assert.equal(timers.pending, false, '不停留在读取中，也无观察排程')
  await machine.submit({ mediaType: 'images' })
  assert.equal(createCalls.length, 3, '修正后明确重提放行')
  assert.notEqual(createCalls[2]?.idempotencyKey, keys[1], '重提分配新键（明确新意图）')
  assert.equal(machine.get().versions?.length, 1, '新意图正常接管展示')
})

test('a lost cancel receipt stops showing cancelling once a query reports running', async () => {
  // §4.3 交错三：取消响应丢失 ≠ 已受理——实查 running 清除乐观「正在取消」，
  // 用户可再次取消；可信 cancel_requested 受理后恢复防重与展示。
  let cancelCalls = 0
  let statusSeq = 0
  const statuses: Array<{ taskStatus: string }> = [
    { taskStatus: 'running' }, // submit 后首查
    { taskStatus: 'running' }, // 取消失败后恢复查询：服务端未受理
    { taskStatus: 'cancel_requested' }, // 第二次取消可信受理后实查
    { taskStatus: 'cancelled' }, // 真实终态
  ]
  const { machine, timers } = makeMachine({
    queryStatus: async () => statuses[statusSeq++] ?? { taskStatus: 'cancelled' },
    cancelTask: async taskId => {
      cancelCalls += 1
      if (cancelCalls === 1) throw new StubHostError('host_unreachable')
      return { taskId, taskStatus: 'cancel_requested' }
    },
  })
  await machine.submit({ mediaType: 'images' })
  await machine.requestCancel()
  assert.equal(machine.get().task?.cancelRequested, true, '请求在途先按正在取消展示')
  assert.equal(machine.get().error, 'cancelFailed')
  await timers.fire()
  const afterQuery = machine.get()
  assert.equal(afterQuery.task?.taskStatus, 'running')
  assert.equal(afterQuery.task?.cancelRequested, false, '实查 running = 未受理，不再永远正在取消')
  assert.equal(afterQuery.error, '', '恢复查询后取消失败提示按最新观察收敛')
  await machine.requestCancel()
  assert.equal(cancelCalls, 2, '未受理后用户可再次取消（不自动重复取消）')
  assert.equal(machine.get().task?.cancelRequested, true, '可信 cancel_requested 回执恢复正在取消')
  await machine.requestCancel()
  assert.equal(cancelCalls, 2, '可信受理后连点仍防重')
  await timers.fire()
  assert.equal(machine.get().task?.cancelRequested, true, '实查 cancel_requested 保持正在取消')
  await timers.fire()
  assert.equal(machine.get().error, 'cancelled', '继续查询拿到真实终态')
})

test('a late cancel failure does not stomp a settled succeeded result or reschedule', async () => {
  // §4.3 交错四：取消请求迟到报错时，已落定的 succeeded + 已读结果不被遮盖，
  // 终态不因迟到失败重排程（与迟到回执路径对称）。
  const gate = Promise.withResolvers<never>()
  let statusSeq = 0
  const { machine, timers } = makeMachine({
    queryStatus: async () => {
      statusSeq += 1
      return statusSeq === 1 ? { taskStatus: 'running' } : { taskStatus: 'succeeded' }
    },
    queryResult: async () => ({ versions: [VERSIONS[0] as TaskVersion], taskStatus: 'succeeded' }),
    cancelTask: async () => {
      return await gate.promise
    },
  })
  await machine.submit({ mediaType: 'images' })
  const cancelling = machine.requestCancel()
  await machine.resume()
  assert.equal(machine.get().task?.taskStatus, 'succeeded', '查询抢先落终态')
  assert.equal(machine.get().versions?.length, 1)
  gate.reject(new StubHostError('host_unreachable'))
  await cancelling
  const settled = machine.get()
  assert.equal(settled.error, '', '迟到取消失败不遮盖已落定成功结果')
  assert.equal(settled.versions?.length, 1)
  assert.equal(timers.pending, false, '终态不因迟到失败重排程')
})

test('a late cancel failure does not stomp a settled failed terminal either', async () => {
  // 对称校验：failed 终态同样不被迟到取消失败改写。
  const gate = Promise.withResolvers<never>()
  let statusSeq = 0
  const { machine, timers } = makeMachine({
    queryStatus: async () => {
      statusSeq += 1
      return statusSeq === 1
        ? { taskStatus: 'running' }
        : { taskStatus: 'failed', currentStep: 'copywriting', errorCode: 'copywriting_failed', errorMessage: 'no fact or reference basis for copywriting' }
    },
    cancelTask: async () => {
      return await gate.promise
    },
  })
  await machine.submit({ mediaType: 'images' })
  const cancelling = machine.requestCancel()
  await machine.resume()
  assert.equal(machine.get().error, 'failed')
  gate.reject(new StubHostError('host_unreachable'))
  await cancelling
  assert.equal(machine.get().error, 'failed', '迟到取消失败不遮盖 failed 终态')
  assert.deepEqual(machine.get().failure, { step: 'copywriting', errorCode: 'copywriting_failed', errorMessage: 'no fact or reference basis for copywriting' })
  assert.equal(timers.pending, false)
})

test('a late cancel failure does not leak onto a newer task', async () => {
  // 对称校验：新任务接管后，迟到取消失败不得把 cancelFailed 记到新目标，
  // 也不打断新目标的观察；仅原任务收到一次取消。
  const gate = Promise.withResolvers<never>()
  let creates = 0
  let statusSeq = 0
  let cancelCalls = 0
  const { machine, timers } = makeMachine({
    createTask: async input => {
      creates += 1
      return { taskId: creates === 1 ? 't-old' : 't-new', taskStatus: 'queued', idempotencyKey: input.idempotencyKey }
    },
    queryStatus: async () => {
      statusSeq += 1
      return statusSeq === 1 || statusSeq === 3 ? { taskStatus: 'running' } : { taskStatus: 'succeeded' }
    },
    queryResult: async () => ({ versions: [VERSIONS[0] as TaskVersion], taskStatus: 'succeeded' }),
    cancelTask: async () => {
      cancelCalls += 1
      return await gate.promise
    },
  })
  await machine.submit({ mediaType: 'images' })
  assert.equal(machine.get().task?.taskStatus, 'running')
  const cancelling = machine.requestCancel()
  await machine.resume()
  assert.equal(machine.get().task?.taskStatus, 'succeeded', '取消在途期间查询抢先落终态')
  assert.equal(machine.get().versions?.length, 1)
  await machine.submit({ mediaType: 'images' })
  assert.equal(machine.get().task?.taskId, 't-new', '新意图接管跟踪对象')
  gate.reject(new StubHostError('host_unreachable'))
  await cancelling
  assert.equal(machine.get().error, '', '迟到取消失败不泄漏到新任务')
  assert.equal(machine.get().task?.taskId, 't-new')
  assert.equal(timers.pending, true, '新任务观察不受打断')
  machine.dispose()
  assert.equal(cancelCalls, 1, '仅原任务收到一次取消')
})

test('abandoning an unclear intent resumes observing the previous succeeded task', async () => {
  // 另做一次的过渡态不停留「读取中」：意图作废后恢复观察，上一单结果补读回来。
  let reads = 0
  let creates = 0
  const { machine, timers } = makeMachine({
    createTask: async () => {
      creates += 1
      if (creates > 1) throw new StubHostError('IDEMPOTENCY_CONFLICT')
      return { taskId: 't-old', taskStatus: 'queued' }
    },
    queryStatus: async () => ({ taskStatus: 'succeeded' }),
    queryResult: async () => {
      reads += 1
      return { versions: [VERSIONS[0] as TaskVersion], taskStatus: 'succeeded' }
    },
  })
  await machine.submit({ mediaType: 'images' })
  assert.equal(machine.get().versions?.length, 1)
  await machine.submit({ mediaType: 'images' })
  assert.equal(machine.get().error, 'createConflict')
  assert.equal(machine.get().versions, null)
  machine.abandonPending()
  assert.equal(machine.get().error, '')
  await timers.fire()
  assert.equal(machine.get().versions?.length, 1, '意图作废后上一单结果恢复展示')
  assert.equal(reads, 2)
})

test('every stop/start during a pending result read re-reads with the newest generation', async () => {
  // 连续多次停启都落在结果读取挂起期间：每笔旧读放行被代次作废后，补读以最新
  // 代次重发，恢复次数不限；最终一读落地即收敛，终态无定时器（补读失败仍交手
  // 动重读，无热重试——见补读失败用例）。
  const gates = [0, 1, 2].map(() => Promise.withResolvers<{ versions: TaskVersion[]; taskStatus: string }>())
  let reads = 0
  const { machine, timers } = makeMachine({
    queryStatus: async () => ({ taskStatus: 'succeeded' }),
    queryResult: async () => {
      reads += 1
      if (reads <= gates.length) return await gates[reads - 1]!.promise
      return { versions: [VERSIONS[0] as TaskVersion], taskStatus: 'succeeded' }
    },
  })
  const submitted = machine.submit({ mediaType: 'images' })
  await settle()
  assert.equal(machine.get().task?.taskStatus, 'succeeded')
  assert.equal(machine.get().versions, null, '首笔读取在途')
  for (const gate of gates) {
    machine.stop()
    void machine.resume()
    gate.resolve({ versions: [VERSIONS[0] as TaskVersion], taskStatus: 'succeeded' })
    await settle()
    if (gate !== gates[gates.length - 1]) assert.equal(machine.get().versions, null, '被作废的读不落地，恢复链不停摆')
  }
  await submitted
  assert.equal(machine.get().versions?.length, 1, '最后一次停启后仍按最新代次补读落地')
  assert.equal(reads, gates.length + 1, '每轮停启恰好一次补读')
  assert.equal(timers.pending, false, '终态无定时器残留')
  machine.dispose()
})

test('a cancel receipt landing the real terminal invalidates the in-flight query', async () => {
  // 取消回执先落真实终态、随后放行取消在途期间触发的旧查询：旧代次 running 报
  // 告按作废代次丢弃，cancelled 不倒退回进行中，也不复活定时器；完成抢先路径
  // 由终态落定守卫挡回（见完成抢先用例），不受本次作废影响。
  const cancelGate = Promise.withResolvers<{ taskId: string; taskStatus: string }>()
  const statusGate = Promise.withResolvers<{ taskStatus: string }>()
  let statusCalls = 0
  const { machine, timers } = makeMachine({
    queryStatus: async () => {
      statusCalls += 1
      return statusCalls === 1 ? { taskStatus: 'running' } : await statusGate.promise
    },
    cancelTask: async taskId => await cancelGate.promise.then(() => ({ taskId, taskStatus: 'cancelled' })),
  })
  await machine.submit({ mediaType: 'images' })
  assert.ok(timers.pending)
  const cancelling = machine.requestCancel()
  const resuming = machine.resume()
  assert.equal(statusCalls, 2, '取消在途期间恢复查询已发出且挂起')
  cancelGate.resolve({ taskId: 't-1', taskStatus: 'cancelled' })
  await cancelling
  assert.equal(machine.get().task?.taskStatus, 'cancelled', '服务端真实终态直接落地')
  assert.equal(machine.get().error, 'cancelled')
  assert.equal(timers.pending, false, '终态后停止定时器')
  statusGate.resolve({ taskStatus: 'running' })
  await resuming
  await settle()
  assert.equal(machine.get().task?.taskStatus, 'cancelled', '旧查询放行不把 cancelled 倒退回 running')
  assert.equal(machine.get().error, 'cancelled')
  assert.equal(timers.pending, false, '不复活轮询')
  machine.dispose()
})

test('final dispose clears a completed snapshot and late receipts cannot refill it', async () => {
  // 最终卸载与页面暂离不同：已完成任务与版本一并清空；卸载后放行的在途结果
  // 回执不回填、不发通知，远端任务不取消。
  const resultGate = Promise.withResolvers<{ versions: TaskVersion[]; taskStatus: string }>()
  let notifications = 0
  let cancelCalls = 0
  const { machine, timers } = makeMachine({
    queryStatus: async () => ({ taskStatus: 'succeeded' }),
    queryResult: async () => await resultGate.promise,
    cancelTask: async taskId => {
      cancelCalls += 1
      return { taskId, taskStatus: 'cancelled' }
    },
    onChange: () => { notifications += 1 },
  })
  const submitted = machine.submit({ mediaType: 'images' })
  await settle()
  assert.equal(machine.get().task?.taskStatus, 'succeeded')
  assert.equal(machine.get().versions, null, '结果读取在途')
  const before = notifications
  machine.dispose()
  machine.dispose() // 幂等
  resultGate.resolve({ versions: [VERSIONS[0] as TaskVersion], taskStatus: 'succeeded' })
  await submitted
  await settle()
  const cleared = machine.get()
  assert.equal(cleared.task, null, '已完成任务随最终卸载清空')
  assert.equal(cleared.versions, null, '版本随最终卸载清空')
  assert.equal(cleared.pending, null)
  assert.equal(cleared.error, '')
  assert.equal(cleared.failure, null)
  assert.equal(notifications, before, '卸载后回执放行不发通知')
  assert.equal(cancelCalls, 0, '最终卸载不取消远端任务')
  assert.equal(timers.pending, false)
})

test('final dispose clears an unclear pending intent with its frozen input', async () => {
  // 未知提交（待核对键与冻结素材输入）随最终卸载一并清空：迟到创建回执不接管，
  // 卸载后 submit/retry 不再派发。
  let resolveCreate: ((value: { taskId: string; taskStatus?: string }) => void) | undefined
  const { machine, createCalls } = makeMachine({
    createTask: () => new Promise(resolve => { resolveCreate = resolve }),
  })
  const submitted = machine.submit({ mediaType: 'images', imageUrls: ['a'] })
  await settle()
  const pendingBefore = machine.get().pending
  assert.equal(pendingBefore?.phase, 'awaiting', '创建回执在途的未决意图')
  assert.equal(pendingBefore?.input.imageUrls?.[0], 'a', '快照冻结素材输入')
  assert.ok(pendingBefore?.idempotencyKey)
  machine.dispose()
  resolveCreate?.({ taskId: 't-1', taskStatus: 'queued' })
  await submitted
  const cleared = machine.get()
  assert.equal(cleared.pending, null, '待核对键与输入随最终卸载清空')
  assert.equal(cleared.task, null, '迟到创建回执不接管')
  assert.equal(cleared.error, '')
  await machine.submit({ mediaType: 'images', imageUrls: ['a'] })
  await machine.retryCreate()
  assert.equal(createCalls.length, 1, '卸载后不接受新工作')
  machine.dispose()
})
