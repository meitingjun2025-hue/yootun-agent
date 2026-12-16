/**
 * 创建链测试（node --test）：受理判别与意图去重（created 恰一次 MCP、同意图
 * 并发重放不重发、异摘要拒绝、replayed 不再创建）、确定拒绝与结果不明的受理
 * 投影（信封拒绝、未发出、结果不明、协议破坏有无可信 ID）、旧端数量不符的
 * 槽位保全、已知 ID 写入失败只补写不重发（retryPersistRemoteId 与同意图重放
 * 两条补写路径）、授权票据全链绑定（登记前不可用、写盘后失效、受理返回时
 * 失效不落盘）、dispose 隔离迟到受理、屏障连接器下的并发在途取消（dispose
 * 取消全部在途创建且先完成者不抹掉其余项、失效通知取消当时代次全部在途、
 * 取消不重发、编号保全与恢复补写、dispose 释放失效订阅）、预算超限整体拒绝、
 * 索引无 Base64；
 * 首次复核屏障期间凭证切换换人与服务关闭一律拒绝（零登记零创建）、幂等键是
 * 意图的稳定映射（同意图恒同键、异意图独立、不含员工或提示词）、补写编号
 * 绑定授权（复核不可用拒绝迟到落盘、恢复后补写不重发）与复核期间关闭拒绝
 * 写盘（编号留内存、不通知跟踪）。
 * 全部使用真实临时 store、合成员工、内存连接器与授权替身，无网络无凭证。
 * 运行：`node --test tests/creative-runs.test.ts`
 */
import assert from 'node:assert/strict'
import { chmod, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { WorkbenchMcpError, type ToolCallOutcome } from '@yootun/dsh-workbench-mcp'
import { CreativeInputError, resolveImageSpec, type CreativeRequestBudget, type ResolvedImageSpec } from '../src/host/catalog.ts'
import type { RemoteTaskId, RunId } from '../src/host/ids.ts'
import { newIntentId, parseRemoteTaskId } from '../src/host/ids.ts'
import type { GalleryRun, RunSlot } from '../src/host/model.ts'
import { employeeRootLayout } from '../src/host/partition.ts'
import { openCreativeGalleryStore, type CreativeGalleryStore } from '../src/host/store.ts'
import type { ResolvedReferences } from '../src/host/references.ts'
import type { CreativeMediaConnector } from '../src/host/media.ts'
import type { ConnectorInvalidation, CreativeAccessDeps, CreativeAccessService, CreativeAccessTicket } from '../src/identity.ts'
import { createCreativeAccessService } from '../src/identity.ts'
import { createCreativeRunService, CreativeSubmissionError, type SubmitIntentCommand, type SubmitIntentOutcome } from '../src/host/runs.ts'

/** 注入预算（远小于真实上限：超限场景专用小值，正常场景足够）。 */
const BUDGET: CreativeRequestBudget = { maxChannelJsonBytes: 64 * 1024, maxMcpRequestBytes: 128 * 1024, mcpOverheadBytes: 4096 }
/** 超限场景的极小预算。 */
const TINY_BUDGET: CreativeRequestBudget = { maxChannelJsonBytes: 16, maxMcpRequestBytes: 32, mcpOverheadBytes: 0 }
/** 合法远端 ID（格式经 parseRemoteTaskId 自证）。 */
const REMOTE_A = parseRemoteTaskId('ark_image_batch_00000000000000000000000000000001')
const REMOTE_B = parseRemoteTaskId('ark_image_single_0000000000000000000000000000000001')

/** 默认规格（Seedream 5.5、自动比例、1K）。 */
function defaultSpec(referenceCount = 0): ResolvedImageSpec {
  return resolveImageSpec({ model: 'doubao-seedream-5-5-261028', ratio: null, resolution: '1K' }, referenceCount)
}

/** 空参考解析结果。 */
const EMPTY_REFERENCES: ResolvedReferences = { count: 0, digests: [], image: null, dataUriByteLengths: [], alphaFlags: [] }

/** 受理快照载荷（单图形态省略 requestedCount；批次形态携带）。 */
function acceptancePayload(remoteId: RemoteTaskId, requestedCount?: number): Record<string, unknown> {
  return {
    id: remoteId,
    channel: 'ark',
    kind: 'image',
    status: 'queued',
    idempotentReplay: false,
    created_at: '2026-12-16T08:32:00.000Z',
    ...(requestedCount === undefined ? {} : { requestedCount }),
  }
}

/** 一次连接器调用的记录（不含响应）。 */
interface RecordedCall {
  readonly caller: string
  readonly domain: string
  readonly name: string
  readonly args: unknown
  readonly signal: AbortSignal | undefined
}

type ConnectorStep = (calls: readonly RecordedCall[]) => Promise<ToolCallOutcome>

/** 屏障连接器的进入/放行闸。 */
type ConnectorGate = ReturnType<typeof Promise.withResolvers<void>>

/** 内存连接器替身：记录调用并按队列弹步响应；空队列即挂起（模拟在途）。 */
function fakeConnector(): { face: CreativeMediaConnector; calls: RecordedCall[]; enqueue(step: ConnectorStep): void } {
  const calls: RecordedCall[] = []
  const queue: ConnectorStep[] = []
  return {
    face: {
      async callTool(caller, domain, name, args, signal) {
        calls.push({ caller, domain, name, args, signal })
        const step = queue.shift()
        if (step === undefined) return new Promise<ToolCallOutcome>(() => {})
        return step(calls)
      },
    },
    calls,
    enqueue(step) { queue.push(step) },
  }
}

/**
 * 屏障连接器替身：每个 tools/call 进入即登记 signal 并挂在自己的放行闸上；
 * 进入信号与放行都是显式 promise（确定性屏障，并发在途场景不靠时序运气）。
 * 缺省放行返回受理快照，可按调用位置注入任意步（含抛错）。
 */
function gatedConnector(): {
  face: CreativeMediaConnector
  calls: RecordedCall[]
  /** 等到第 index（0 起）个调用已进入连接器。 */
  entered(index: number): Promise<void>
  /** 放行已进入的调用：缺省全部，可指定单个位置并注入响应步。 */
  release(options?: { readonly index?: number; readonly step?: ConnectorStep }): void
} {
  const calls: RecordedCall[] = []
  const enteredGates: ConnectorGate[] = []
  const releaseGates: ConnectorGate[] = []
  const steps: Array<ConnectorStep | undefined> = []
  const gateAt = (gates: ConnectorGate[], index: number): ConnectorGate => {
    const existing = gates[index]
    if (existing !== undefined) return existing
    const gate = Promise.withResolvers<void>()
    gates[index] = gate
    return gate
  }
  return {
    face: {
      async callTool(caller, domain, name, args, signal) {
        const index = calls.length
        calls.push({ caller, domain, name, args, signal })
        gateAt(enteredGates, index).resolve()
        await gateAt(releaseGates, index).promise
        const step = steps[index]
        if (step === undefined) return { structuredContent: acceptancePayload(REMOTE_A), content: null }
        return step(calls)
      },
    },
    calls,
    entered: (index) => gateAt(enteredGates, index).promise,
    release(options = {}) {
      if (options.step !== undefined && options.index !== undefined) steps[options.index] = options.step
      if (options.index === undefined) {
        for (const gate of releaseGates) gate.resolve()
        return
      }
      gateAt(releaseGates, options.index).resolve()
    },
  }
}

/** 内存授权替身：默认已授权（employee-001、代次 1）；verify 可注入受控序列。 */
function fakeAccess(initialEmployee = 'employee-001'): {
  service: CreativeAccessService
  deny(): void
  bumpGeneration(): void
  /** 凭证切换到另一员工：员工与代次同时变化（换人必换代）。 */
  switchEmployee(employeeId: string): void
  dispose(): void
  enqueueVerify(result: () => CreativeAccessTicket | null | Promise<CreativeAccessTicket | null>): void
  notifyInvalidate(): void
  /** 当前失效订阅数（断言 dispose 释放订阅用）。 */
  invalidateListenerCount(): number
} {
  let authorized = true
  let employeeId = initialEmployee
  let generation = 1
  let disposed = false
  const verifyQueue: Array<() => CreativeAccessTicket | null | Promise<CreativeAccessTicket | null>> = []
  const listeners = new Set<() => void>()
  const ticketOf = (): CreativeAccessTicket | null => {
    if (disposed || !authorized) return null
    const employee = employeeId
    const gen = generation
    return {
      employeeId: employee,
      generation: gen,
      isCurrent: () => !disposed && authorized && employeeId === employee && generation === gen,
    }
  }
  return {
    service: {
      state: { getSnapshot: () => ({ phase: authorized ? 'authorized' : 'unauthorized', employeeId: authorized ? employeeId : null, reason: null, generation }), subscribe: () => () => {} },
      current: () => ticketOf(),
      refresh(): void {},
      async verify() {
        if (disposed) return null
        const next = verifyQueue.shift()
        if (next === undefined) return ticketOf()
        return await next()
      },
      onInvalidate(listener) {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
      dispose() { disposed = true },
    },
    deny() { authorized = false },
    bumpGeneration() { generation += 1 },
    switchEmployee(next: string) {
      employeeId = next
      generation += 1
    },
    dispose() { disposed = true },
    enqueueVerify(result) { verifyQueue.push(result) },
    notifyInvalidate() { for (const listener of [...listeners]) listener() },
    invalidateListenerCount: () => listeners.size,
  }
}

/** 真实授权服务的结构契约替身（identity.test.ts 同口径）：解析挂起入队、失效订阅登记。 */
function fakeAccessDeps(): {
  deps: CreativeAccessDeps
  pending: { readonly signal: AbortSignal; settle(employee: { readonly employeeId: string } | null): void; fail(error: unknown): void }[]
  fireInvalidate(reason?: ConnectorInvalidation): void
} {
  const pending: { signal: AbortSignal; settle(employee: { readonly employeeId: string } | null): void; fail(error: unknown): void }[] = []
  const invalidateListeners = new Set<(reason?: ConnectorInvalidation) => void>()
  return {
    deps: {
      resolve: (signal) => new Promise((resolve, reject) => {
        pending.push({ signal, settle: resolve, fail: reject })
      }),
      onConnectorInvalidate: (listener) => {
        invalidateListeners.add(listener)
        return () => { invalidateListeners.delete(listener) }
      },
    },
    pending,
    fireInvalidate: (reason) => { for (const listener of [...invalidateListeners]) listener(reason) },
  }
}

/** 放行微任务与一轮真实定时器，让真实授权服务的在途结算与 setTimeout(0) 复核走到稳定点。 */
function tick(): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, 0) }).then(() => new Promise<void>((resolve) => { setImmediate(resolve) }))
}

/** 轮询等待条件成立（真实宏任务定时器有抖动，不按固定轮数断言）。 */
async function waitFor(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 2_000
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`condition not met: ${what}`)
    await new Promise<void>((resolve) => { setTimeout(resolve, 1) })
  }
  await tick()
}

/** 一轮事件循环：让 store 队列与在途受理越过同步段。 */
function pump(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

/** 轮询等待条件成立；超时抛出并指明等待目标。 */
async function until(predicate: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 500; i += 1) {
    if (predicate()) return
    await pump()
  }
  throw new Error(`condition not met: ${what}`)
}

/** 提交命令（缺省单图空参考；按需覆盖）。 */
function submitCommand(overrides: Partial<SubmitIntentCommand> = {}): SubmitIntentCommand {
  const referenceCount = overrides.references?.count ?? 0
  return {
    intentId: newIntentId(),
    prompt: '合成提示词',
    spec: defaultSpec(referenceCount),
    references: EMPTY_REFERENCES,
    count: 1,
    ...overrides,
  }
}

/** 测试脚手架的装配产物（真实临时 store、授权替身、创建服务与受理记录）。 */
interface HarnessParts {
  readonly dir: string
  readonly layout: ReturnType<typeof employeeRootLayout>
  readonly store: CreativeGalleryStore
  readonly access: ReturnType<typeof fakeAccess>
  readonly service: ReturnType<typeof createCreativeRunService>
  readonly accepted: RunId[]
}

/** 装配脚手架：真实临时 store + 注入连接器 + 授权替身 + 创建服务。 */
async function assembleHarness(connectorFace: CreativeMediaConnector, budget: CreativeRequestBudget = BUDGET): Promise<HarnessParts> {
  const dir = await mkdtemp(join(tmpdir(), 'creative-runs-'))
  const layout = employeeRootLayout(dir, 'employee-001')
  const store = await openCreativeGalleryStore(layout)
  const access = fakeAccess('employee-001')
  const accepted: RunId[] = []
  const service = createCreativeRunService({
    store,
    connector: connectorFace,
    access: access.service,
    budget,
    onAccepted: (runId) => { accepted.push(runId) },
  })
  return { dir, layout, store, access, service, accepted }
}

/** 清理脚手架：dispose 服务与 store、恢复权限并删除临时目录。 */
async function teardownHarness(parts: Pick<HarnessParts, 'dir' | 'service' | 'store'>): Promise<void> {
  parts.service.dispose()
  await parts.store.dispose()
  await chmod(parts.dir, 0o700).catch(() => undefined)
  await rm(parts.dir, { recursive: true, force: true })
}

/** 测试脚手架：真实临时 store + 内存连接器/授权替身 + 创建服务。 */
interface Harness extends HarnessParts {
  readonly connector: ReturnType<typeof fakeConnector>
  submit(overrides?: Partial<SubmitIntentCommand>): Promise<SubmitIntentOutcome>
  cleanup(): Promise<void>
}

async function makeHarness(budget: CreativeRequestBudget = BUDGET): Promise<Harness> {
  const connector = fakeConnector()
  const parts = await assembleHarness(connector.face, budget)
  return {
    ...parts,
    connector,
    submit(overrides = {}) {
      return parts.service.submitIntent(submitCommand(overrides))
    },
    cleanup: () => teardownHarness(parts),
  }
}

/** 屏障脚手架：真实临时 store + 屏障连接器 + 授权替身 + 创建服务。 */
interface GatedHarness extends HarnessParts {
  readonly connector: ReturnType<typeof gatedConnector>
  submit(overrides?: Partial<SubmitIntentCommand>): Promise<SubmitIntentOutcome>
  cleanup(): Promise<void>
}

async function makeGatedHarness(): Promise<GatedHarness> {
  const connector = gatedConnector()
  const parts = await assembleHarness(connector.face)
  return {
    ...parts,
    connector,
    submit(overrides = {}) {
      return parts.service.submitIntent(submitCommand(overrides))
    },
    cleanup: () => teardownHarness(parts),
  }
}

/** 断言 promise 以指定稳定码的 CreativeSubmissionError 拒绝。 */
async function assertSubmissionCode(promise: Promise<unknown>, code: CreativeSubmissionError['code']): Promise<CreativeSubmissionError> {
  try {
    await promise
  } catch (error: unknown) {
    assert.ok(error instanceof CreativeSubmissionError, `expected CreativeSubmissionError[${code}], got ${String(error)}`)
    assert.equal(error.code, code, `expected code ${code}, got ${error.code}`)
    return error
  }
  throw new Error(`expected rejection with code ${code}`)
}

/** 读索引原文（断言持久化内容用）。 */
async function rawIndex(dir: string): Promise<string> {
  return readFile(employeeRootLayout(dir, 'employee-001').indexFile, 'utf8')
}

test('单图受理：created 恰一次 MCP 调用、N=1 省略 count、ID 落盘进 tracking、onAccepted 恰一次', async () => {
  const h = await makeHarness()
  try {
    h.connector.enqueue(async (calls) => {
      assert.equal(calls.length, 1)
      return { structuredContent: acceptancePayload(REMOTE_A), content: null }
    })
    const outcome = await h.submit()
    assert.equal(outcome.kind, 'accepted')
    if (outcome.kind !== 'accepted') return
    assert.equal(outcome.run.phase, 'tracking')
    assert.equal(outcome.run.remoteId, REMOTE_A)
    assert.deepEqual(outcome.run.slots.map((slot: RunSlot) => slot.remote), ['pending'])

    assert.equal(h.connector.calls.length, 1)
    const call = h.connector.calls[0]
    if (call === undefined) throw new Error('connector call missing')
    assert.equal(call.caller, 'creative-workbench')
    assert.equal(call.domain, 'image')
    assert.equal(call.name, 'workbench_image_task_create')
    const args = call.args as Record<string, unknown>
    assert.equal(args.confirm, true)
    assert.equal(typeof args.idempotencyKey, 'string')
    assert.equal((args.idempotencyKey as string).length >= 1 && (args.idempotencyKey as string).length <= 128, true)
    assert.equal('count' in args, false, 'N=1 must omit the outer count key')
    const request = args.request as Record<string, unknown>
    assert.equal(request.channel, 'ark')
    assert.equal(request.watermark, false)
    assert.equal(h.accepted.length, 1)
    assert.equal(h.accepted[0], outcome.run.runId)
  } finally {
    await h.cleanup()
  }
})

test('旧端数量不符：请求 4 张受理单图 → 保全可信 ID，槽 2–4 标 failed 与数量不符码，槽 1 保持 pending', async () => {
  const h = await makeHarness()
  try {
    h.connector.enqueue(async () => ({ structuredContent: acceptancePayload(REMOTE_A), content: null }))
    const outcome = await h.submit({ count: 4 })
    assert.equal(outcome.kind, 'accepted')
    if (outcome.kind !== 'accepted') return
    assert.equal(outcome.run.remoteId, REMOTE_A, 'trusted remote id must be persisted')
    assert.equal(outcome.run.phase, 'tracking')
    const slots = outcome.run.slots
    assert.equal(slots.length, 4)
    assert.equal(slots[0]?.remote, 'pending', 'the accepted slot stays pending until the first get')
    for (const slot of slots.slice(1)) {
      assert.equal(slot?.remote, 'failed', 'slots beyond the accepted count must not look billable')
      assert.equal(slot?.errorCode, 'CREATIVE_ACCEPTANCE_COUNT_MISMATCH')
    }
    assert.equal(h.accepted.length, 1)
  } finally {
    await h.cleanup()
  }
})

test('同意图并发提交：store 原子判别恰好一次 created，MCP 恰一次，其余返回 replayed', async () => {
  const h = await makeHarness()
  try {
    h.connector.enqueue(async () => ({ structuredContent: acceptancePayload(REMOTE_A), content: null }))
    const intentId = newIntentId()
    const outcomes = await Promise.all([
      h.submit({ intentId }),
      h.submit({ intentId }),
      h.submit({ intentId }),
    ])
    const kinds = outcomes.map((outcome) => outcome.kind).sort()
    assert.deepEqual(kinds, ['accepted', 'replayed', 'replayed'])
    assert.equal(h.connector.calls.length, 1, 'a replayed intent must never re-issue the create call')
    const runIds = new Set(outcomes.map((outcome) => (outcome.run).runId))
    assert.equal(runIds.size, 1)
  } finally {
    await h.cleanup()
  }
})

test('同意图异摘要拒绝：INTENT_CONFLICT 传播且不发创建', async () => {
  const h = await makeHarness()
  try {
    h.connector.enqueue(async () => ({ structuredContent: acceptancePayload(REMOTE_A), content: null }))
    const intentId = newIntentId()
    await h.submit({ intentId })
    assert.equal(h.connector.calls.length, 1)
    await assert.rejects(
      h.submit({ intentId, prompt: '另一段提示词' }),
      (error: unknown) => error instanceof Error && 'code' in error && (error as { code: string }).code === 'CREATIVE_STORE_INTENT_CONFLICT',
    )
    assert.equal(h.connector.calls.length, 1, 'a digest conflict must not reach the create call')
  } finally {
    await h.cleanup()
  }
})

test('受理完成后同意图重放：返回既有 run、不再调用创建、不再写盘', async () => {
  const h = await makeHarness()
  try {
    h.connector.enqueue(async () => ({ structuredContent: acceptancePayload(REMOTE_A), content: null }))
    const intentId = newIntentId()
    const first = await h.submit({ intentId })
    const snapshot = h.store.readIndex()
    const replay = await h.submit({ intentId })
    assert.equal(replay.kind, 'replayed')
    assert.equal(replay.run.runId, first.run.runId)
    assert.equal(h.connector.calls.length, 1)
    assert.equal(h.store.readIndex(), snapshot, 'a replay after acceptance must not write the index')
    assert.equal(h.accepted.length, 1)
  } finally {
    await h.cleanup()
  }
})

test('确定拒绝（信封 CONFIRMATION_REQUIRED）：run 进 rejected、全槽稳定码、零副作用', async () => {
  const h = await makeHarness()
  try {
    h.connector.enqueue(async () => {
      throw new WorkbenchMcpError('workbench_call_failed', 'tool failure', { error: { code: 'CONFIRMATION_REQUIRED', message: 'unconfirmed', retryable: false } })
    })
    const outcome = await h.submit()
    assert.equal(outcome.kind, 'rejected')
    if (outcome.kind !== 'rejected') return
    assert.equal(outcome.code, 'CONFIRMATION_REQUIRED')
    assert.equal(outcome.run.phase, 'rejected')
    assert.equal(outcome.run.remoteId, null)
    assert.deepEqual(outcome.run.slots.map((slot: RunSlot) => slot.errorCode), ['CONFIRMATION_REQUIRED'])
    assert.equal(h.accepted.length, 0)
  } finally {
    await h.cleanup()
  }
})

test('确定未发出（workbench_tool_unavailable）：进 rejected，不把调用前拒绝当结果不明', async () => {
  const h = await makeHarness()
  try {
    h.connector.enqueue(async () => {
      throw new WorkbenchMcpError('workbench_tool_unavailable', 'tool not broadcast')
    })
    const outcome = await h.submit()
    assert.equal(outcome.kind, 'rejected')
    if (outcome.kind !== 'rejected') return
    assert.equal(outcome.code, 'workbench_tool_unavailable')
    assert.equal(outcome.run.phase, 'rejected')
  } finally {
    await h.cleanup()
  }
})

test('结果不明（连接器网络错误）：进 submissionUnknown、无 ID、不假造可查询任务', async () => {
  const h = await makeHarness()
  try {
    h.connector.enqueue(async () => {
      throw new WorkbenchMcpError('workbench_network_error', 'transport failed')
    })
    const outcome = await h.submit()
    assert.equal(outcome.kind, 'submission-unknown')
    if (outcome.kind !== 'submission-unknown') return
    assert.equal(outcome.code, 'workbench_network_error')
    assert.equal(outcome.run.phase, 'submissionUnknown')
    assert.equal(outcome.run.remoteId, null)
    assert.deepEqual(outcome.run.slots.map((slot: RunSlot) => slot.errorCode), ['workbench_network_error'])
  } finally {
    await h.cleanup()
  }
})

test('结果不明（IDEMPOTENCY_OUTCOME_UNKNOWN 信封）：进 submissionUnknown，绝不重发', async () => {
  const h = await makeHarness()
  try {
    h.connector.enqueue(async () => ({
      structuredContent: { error: { code: 'IDEMPOTENCY_OUTCOME_UNKNOWN', retryable: false } },
      content: null,
    }))
    const outcome = await h.submit()
    assert.equal(outcome.kind, 'submission-unknown')
    if (outcome.kind !== 'submission-unknown') return
    assert.equal(outcome.code, 'IDEMPOTENCY_OUTCOME_UNKNOWN')
    assert.equal(outcome.run.phase, 'submissionUnknown')
    assert.equal(h.connector.calls.length, 1)
  } finally {
    await h.cleanup()
  }
})

test('协议破坏带可信 ID：写 ID 进 tracking 澄清并通知跟踪；无可信 ID 标 submissionUnknown', async () => {
  const h = await makeHarness()
  try {
    h.connector.enqueue(async () => ({ structuredContent: { id: REMOTE_B, channel: 'ark', kind: 'image' }, content: null }))
    const outcome = await h.submit()
    assert.equal(outcome.kind, 'protocol-invalid')
    if (outcome.kind !== 'protocol-invalid') return
    assert.equal(outcome.remoteId, REMOTE_B)
    assert.equal(outcome.run.phase, 'tracking')
    assert.equal(outcome.run.remoteId, REMOTE_B)
    assert.deepEqual(outcome.run.slots.map((slot: RunSlot) => slot.errorCode), ['CREATIVE_PROTOCOL_INVALID'])
    assert.equal(h.accepted.length, 1, 'the trusted id enters tracking for clarification')

    const second = await makeHarness()
    try {
      second.connector.enqueue(async () => ({ structuredContent: 42, content: null }))
      const unknown = await second.submit()
      assert.equal(unknown.kind, 'submission-unknown', 'a protocol break without a trusted id lands on unknown')
      if (unknown.kind !== 'submission-unknown') return
      assert.equal(unknown.code, 'CREATIVE_PROTOCOL_INVALID')
      assert.equal(unknown.run.phase, 'submissionUnknown')
      assert.equal(unknown.run.remoteId, null)
      assert.equal(second.accepted.length, 0)
    } finally {
      await second.cleanup()
    }
  } finally {
    await h.cleanup()
  }
})

test('已知 ID 写盘失败：返回 accepted-unpersisted 保全编号；重试只补写 ID、不重发创建', async () => {
  const h = await makeHarness()
  try {
    h.connector.enqueue(async () => {
      // 受理返回前收紧目录权限，让受理后的 ID 写入失败。
      await chmod(h.layout.root, 0o500)
      return { structuredContent: acceptancePayload(REMOTE_A), content: null }
    })
    const intentId = newIntentId()
    const outcome = await h.submit({ intentId })
    assert.equal(outcome.kind, 'accepted-unpersisted')
    if (outcome.kind !== 'accepted-unpersisted') return
    assert.equal(outcome.remoteId, REMOTE_A)
    assert.equal(outcome.run.phase, 'submitting')
    assert.equal(outcome.run.remoteId, null)
    assert.equal(h.accepted.length, 0)

    await chmod(h.layout.root, 0o700)
    const retried = await h.service.retryPersistRemoteId(outcome.run.runId)
    assert.equal(retried?.kind, 'accepted')
    if (retried?.kind !== 'accepted') return
    assert.equal(retried.run.remoteId, REMOTE_A)
    assert.equal(retried.run.phase, 'tracking')
    assert.equal(h.connector.calls.length, 1, 'the create call must never be re-issued')
    assert.deepEqual(h.accepted, [retried.run.runId])

    const again = await h.service.retryPersistRemoteId(retried.run.runId)
    assert.equal(again, null, 'nothing left to persist after the id landed')
  } finally {
    await h.cleanup()
  }
})

test('写盘失败后同意图重放：只补写已受理 ID，不重发创建', async () => {
  const h = await makeHarness()
  try {
    h.connector.enqueue(async () => {
      await chmod(h.layout.root, 0o500)
      return { structuredContent: acceptancePayload(REMOTE_A), content: null }
    })
    const intentId = newIntentId()
    const first = await h.submit({ intentId })
    assert.equal(first.kind, 'accepted-unpersisted')
    await chmod(h.layout.root, 0o700)
    const replay = await h.submit({ intentId })
    assert.equal(replay.kind, 'accepted', 'the replayed entry must finish persisting the known id')
    if (replay.kind !== 'accepted') return
    assert.equal(replay.run.remoteId, REMOTE_A)
    assert.equal(h.connector.calls.length, 1)
  } finally {
    await h.cleanup()
  }
})

test('授权不可用：verify 为 null 时拒绝开工，不登记不发创建', async () => {
  const h = await makeHarness()
  try {
    h.access.deny()
    await assertSubmissionCode(h.submit(), 'CREATIVE_ACCESS_UNAVAILABLE')
    assert.equal(h.store.readIndex().runs.length, 0)
    assert.equal(h.connector.calls.length, 0)
  } finally {
    await h.cleanup()
  }
})

test('登记后、创建前票据失效：不发创建，run 落 rejected 与 CREATIVE_ACCESS_LOST', async () => {
  const h = await makeHarness()
  try {
    h.access.enqueueVerify(() => h.access.service.current())
    h.access.enqueueVerify(() => null)
    const outcome = await h.submit()
    assert.equal(outcome.kind, 'rejected')
    if (outcome.kind !== 'rejected') return
    assert.equal(outcome.code, 'CREATIVE_ACCESS_LOST')
    assert.equal(outcome.run.phase, 'rejected')
    assert.equal(h.connector.calls.length, 0)
    assert.equal(h.accepted.length, 0)
  } finally {
    await h.cleanup()
  }
})

test('受理返回时票据已失效：不落盘（拒绝迟到写）、编号内存保全、恢复后可补写', async () => {
  const h = await makeHarness()
  try {
    h.connector.enqueue(async () => {
      h.access.bumpGeneration()
      return { structuredContent: acceptancePayload(REMOTE_A), content: null }
    })
    const intentId = newIntentId()
    const outcome = await h.submit({ intentId })
    assert.equal(outcome.kind, 'access-lost')
    if (outcome.kind !== 'access-lost') return
    assert.equal(outcome.remoteId, REMOTE_A)
    assert.equal(outcome.run.phase, 'submitting')
    assert.equal(outcome.run.remoteId, null, 'a stale ticket must not write the index')
    assert.equal(h.accepted.length, 0)

    const retried = await h.service.retryPersistRemoteId(outcome.run.runId)
    assert.equal(retried?.kind, 'accepted')
    if (retried?.kind !== 'accepted') return
    assert.equal(retried.run.remoteId, REMOTE_A)
    assert.equal(h.connector.calls.length, 1)
  } finally {
    await h.cleanup()
  }
})

test('dispose 隔离迟到受理：abort 在途调用、结果不落盘、此后拒绝新提交', async () => {
  const h = await makeHarness()
  try {
    const deferred = Promise.withResolvers<ToolCallOutcome>()
    h.connector.enqueue(() => deferred.promise)
    const intentId = newIntentId()
    const pending = h.submit({ intentId })
    await until(() => h.store.readIndex().runs.length === 1, 'run registered')
    await until(() => h.connector.calls.length === 1, 'create call issued')
    const signal = h.connector.calls[0]?.signal
    h.service.dispose()
    assert.equal(signal?.aborted, true, 'dispose must abort the in-flight create call')
    deferred.resolve({ structuredContent: acceptancePayload(REMOTE_A), content: null })
    const outcome = await pending
    assert.equal(outcome.kind, 'access-lost', 'a late acceptance after dispose must not write the index')
    const run = h.store.readIndex().runs[0]
    assert.equal(run?.phase, 'submitting')
    assert.equal(run?.remoteId, null)
    await assertSubmissionCode(h.submit(), 'CREATIVE_SUBMISSION_DISPOSED')
    assert.equal(h.connector.calls.length, 1)
  } finally {
    await h.cleanup()
  }
})

test('dispose 取消全部在途创建：并发两项的 signal 全部 aborted、不重发、受理不落盘', async () => {
  const h = await makeGatedHarness()
  try {
    const submissions = [
      h.submit({ intentId: newIntentId() }),
      h.submit({ intentId: newIntentId() }),
    ] as const
    // 确定性屏障：两个创建调用都已进入连接器再关闭，不依赖时序运气。
    await h.connector.entered(0)
    await h.connector.entered(1)
    const signals = h.connector.calls.map((call) => call.signal)
    assert.equal(signals.length, 2)
    h.service.dispose()
    assert.deepEqual(
      signals.map((signal) => signal?.aborted),
      [true, true],
      'dispose must abort every in-flight create, not just the last one',
    )
    assert.equal(h.connector.calls.length, 2, 'dispose must not re-issue the create call')
    h.connector.release()
    const outcomes = await Promise.all(submissions)
    assert.deepEqual(outcomes.map((outcome) => outcome.kind), ['access-lost', 'access-lost'])
    for (const outcome of outcomes) {
      if (outcome.kind !== 'access-lost') continue
      assert.equal(outcome.remoteId, REMOTE_A, 'a late acceptance keeps its id preserved')
      assert.equal(outcome.run.phase, 'submitting', 'the dispose guard keeps the run untouched')
    }
    const runs = h.store.readIndex().runs
    assert.equal(runs.length, 2)
    for (const run of runs) assert.equal(run.remoteId, null, 'a late acceptance after dispose must not write the index')
  } finally {
    await h.cleanup()
  }
})

test('先完成的创建不抹掉其余在途：一项受理落盘后 dispose 仍取消其余两项', async () => {
  const h = await makeGatedHarness()
  try {
    const submissions = [
      h.submit({ intentId: newIntentId() }),
      h.submit({ intentId: newIntentId() }),
      h.submit({ intentId: newIntentId() }),
    ] as const
    await h.connector.entered(0)
    await h.connector.entered(1)
    await h.connector.entered(2)
    // 只放行第一项：它完成后只把自己移出在途集合，不得抹掉其余两项的取消登记。
    h.connector.release({ index: 0 })
    const finished = await submissions[0]
    assert.equal(finished.kind, 'accepted')
    if (finished.kind !== 'accepted') return
    assert.equal(finished.run.remoteId, REMOTE_A)
    assert.deepEqual(h.accepted, [finished.run.runId])
    h.service.dispose()
    assert.equal(h.connector.calls[1]?.signal?.aborted, true, 'dispose must still abort the second in-flight create')
    assert.equal(h.connector.calls[2]?.signal?.aborted, true, 'dispose must still abort the third in-flight create')
    h.connector.release()
    const rest = await Promise.all([submissions[1], submissions[2]])
    assert.deepEqual(rest.map((outcome) => outcome.kind), ['access-lost', 'access-lost'])
    assert.equal(h.connector.calls.length, 3, 'dispose must not re-issue any create call')
  } finally {
    await h.cleanup()
  }
})

test('失效通知取消当时代次全部在途创建：signal 全部 aborted、编号保全、恢复后可补写、dispose 释放订阅', async () => {
  const h = await makeGatedHarness()
  try {
    const submissions = [
      h.submit({ intentId: newIntentId() }),
      h.submit({ intentId: newIntentId() }),
    ] as const
    await h.connector.entered(0)
    await h.connector.entered(1)
    // 凭证换代后同步失效通知：当时代次的全部在途创建立即取消。
    h.access.bumpGeneration()
    h.access.notifyInvalidate()
    assert.deepEqual(
      h.connector.calls.map((call) => call.signal?.aborted),
      [true, true],
      'the invalidation must abort every in-flight create of the voided generation',
    )
    assert.equal(h.connector.calls.length, 2, 'cancellation must not re-issue the create call')
    // 放行：一项迟到受理（编号保全），另一项按真实连接器的取消形态返回结果不明。
    h.connector.release({ index: 0 })
    h.connector.release({
      index: 1,
      step: async () => { throw new WorkbenchMcpError('workbench_call_cancelled', 'workbench call cancelled by caller') },
    })
    const outcomes = await Promise.all(submissions)
    const [preserved, cancelled] = outcomes
    if (preserved?.kind !== 'access-lost' || cancelled?.kind !== 'access-lost') {
      throw new Error(`expected access-lost outcomes, got ${outcomes.map((outcome) => outcome.kind).join(',')}`)
    }
    assert.equal(preserved.remoteId, REMOTE_A, 'the accepted id stays preserved in memory across invalidation')
    assert.equal(preserved.run.phase, 'submitting')
    assert.equal(cancelled.remoteId, null, 'a cancelled call is outcome-unknown, never a fabricated failure')
    assert.equal(cancelled.run.phase, 'submitting')
    const runs = h.store.readIndex().runs
    assert.equal(runs.length, 2)
    for (const run of runs) {
      assert.equal(run.phase, 'submitting', 'invalidation must not settle a run into a definite failure')
      assert.equal(run.remoteId, null, 'a stale ticket must not write the index')
    }
    // 同一员工恢复有效代次后补写保全的编号：只写 ID，绝不重发创建。
    const retried = await h.service.retryPersistRemoteId(preserved.run.runId)
    assert.equal(retried?.kind, 'accepted')
    if (retried?.kind !== 'accepted') return
    assert.equal(retried.run.remoteId, REMOTE_A)
    assert.equal(h.connector.calls.length, 2, 'the retry must persist the known id, never re-issue the create')
    assert.deepEqual(h.accepted, [retried.run.runId])
    // 关闭释放失效订阅：退订后再次通知不再触达本服务。
    h.service.dispose()
    assert.equal(h.access.invalidateListenerCount(), 0, 'dispose must release the invalidation subscription')
    h.access.notifyInvalidate()
  } finally {
    await h.cleanup()
  }
})

test('预算超限：整体拒绝（含超 1 字节），不登记、不发创建、不拆单', async () => {
  const h = await makeHarness(TINY_BUDGET)
  try {
    await assert.rejects(
      h.submit(),
      (error: unknown) => error instanceof CreativeInputError && error.code === 'CREATIVE_INPUT_TOO_LARGE',
    )
    assert.equal(h.store.readIndex().runs.length, 0)
    assert.equal(h.connector.calls.length, 0)
  } finally {
    await h.cleanup()
  }
})

test('store 关闭时登记失败：错误传播，绝不调用创建（初次登记失败不调 Tools）', async () => {
  const h = await makeHarness()
  try {
    await h.store.dispose()
    await assert.rejects(h.submit(), (error: unknown) => error instanceof Error)
    assert.equal(h.connector.calls.length, 0)
  } finally {
    await h.cleanup()
  }
})

test('参考图内容不落盘：索引与登记 run 不含 data URI', async () => {
  const h = await makeHarness()
  try {
    const bigDataUri = `data:image/png;base64,${'A'.repeat(4096)}`
    h.connector.enqueue(async () => ({ structuredContent: acceptancePayload(REMOTE_A), content: null }))
    const outcome = await h.submit({
      references: { count: 1, digests: ['b'.repeat(64)], image: bigDataUri, dataUriByteLengths: [bigDataUri.length], alphaFlags: [false] },
    })
    assert.equal(outcome.kind, 'accepted')
    const raw = await rawIndex(h.dir)
    assert.equal(raw.includes('data:image'), false, 'base64 reference data must never reach the index')
    const run = h.store.readIndex().runs[0]
    assert.equal(run?.referenceCount, 1)
    assert.equal(JSON.stringify(run).includes('data:image'), false)
  } finally {
    await h.cleanup()
  }
})

test('受理携带 idempotentReplay：同键受理快照照常写 ID（重放读取不回退终态）', async () => {
  const h = await makeHarness()
  try {
    h.connector.enqueue(async () => ({
      structuredContent: { ...acceptancePayload(REMOTE_A), idempotentReplay: true },
      content: null,
    }))
    const intentId = newIntentId()
    await h.submit({ intentId })
    const replay = await h.submit({ intentId })
    assert.equal(replay.kind, 'replayed', 'the local registry decides replay; the remote snapshot only records the id')
    const run = h.store.findRun(replay.run.runId)
    assert.equal(run?.remoteId, REMOTE_A)
    assert.equal(h.connector.calls.length, 1)
  } finally {
    await h.cleanup()
  }
})

test('批次受理正常形态：请求 3 张受理 3 张，槽位全部保持 pending 等首次查询推进', async () => {
  const h = await makeHarness()
  try {
    h.connector.enqueue(async () => {
      const call = h.connector.calls[0]
      const args = call?.args as Record<string, unknown>
      assert.equal(args.count, 3, 'N>1 must carry the outer count key')
      return { structuredContent: acceptancePayload(REMOTE_A, 3), content: null }
    })
    const outcome = await h.submit({ count: 3 })
    assert.equal(outcome.kind, 'accepted')
    if (outcome.kind !== 'accepted') return
    assert.equal(outcome.run.remoteId, REMOTE_A)
    assert.deepEqual(outcome.run.slots.map((slot: RunSlot) => slot.remote), ['pending', 'pending', 'pending'])
  } finally {
    await h.cleanup()
  }
})

test('同一意图的 run 是新登记：不同意图相同内容互不影响、各自创建', async () => {
  const h = await makeHarness()
  try {
    h.connector.enqueue(async () => ({ structuredContent: acceptancePayload(REMOTE_A), content: null }))
    h.connector.enqueue(async () => ({ structuredContent: acceptancePayload(REMOTE_B), content: null }))
    const first = await h.submit({ prompt: '相同内容' })
    const second = await h.submit({ prompt: '相同内容' })
    assert.equal(first.kind, 'accepted')
    assert.equal(second.kind, 'accepted')
    assert.notEqual(first.run.runId, second.run.runId)
    assert.equal(h.connector.calls.length, 2)
    assert.deepEqual(h.store.readIndex().runs.map((run: GalleryRun) => run.intentDigest).length, 2)
  } finally {
    await h.cleanup()
  }
})

test('首次复核期间凭证切换换人：拒绝提交，零登记零创建（原意图不跟随换人）', async () => {
  const h = await makeHarness()
  try {
    // 若实现错跟新凭证，此步会被消费；正确实现零创建、留在队列不消费。
    h.connector.enqueue(async () => ({ structuredContent: acceptancePayload(REMOTE_A), content: null }))
    const gate = Promise.withResolvers<void>()
    let entered = false
    h.access.enqueueVerify(async () => {
      entered = true
      await gate.promise
      return h.access.service.current()
    })
    const pending = h.submit({ intentId: newIntentId() })
    await until(() => entered, 'the first strict verify is suspended on the barrier')
    h.access.switchEmployee('employee-beta')
    h.access.notifyInvalidate()
    gate.resolve()
    await assertSubmissionCode(pending, 'CREATIVE_ACCESS_UNAVAILABLE')
    assert.equal(h.connector.calls.length, 0, 'the create call must never be issued under the switched credential')
    assert.equal(h.store.readIndex().runs.length, 0, 'the intent must not be registered under the switched credential')
    assert.equal(h.accepted.length, 0)
  } finally {
    await h.cleanup()
  }
})

test('首次复核期间服务关闭：拒绝提交，零登记零创建、零迟到写入', async () => {
  const h = await makeHarness()
  try {
    h.connector.enqueue(async () => ({ structuredContent: acceptancePayload(REMOTE_A), content: null }))
    const gate = Promise.withResolvers<void>()
    let entered = false
    h.access.enqueueVerify(async () => {
      entered = true
      await gate.promise
      return h.access.service.current()
    })
    const pending = h.submit({ intentId: newIntentId() })
    await until(() => entered, 'the first strict verify is suspended on the barrier')
    h.service.dispose()
    gate.resolve()
    await assertSubmissionCode(pending, 'CREATIVE_SUBMISSION_DISPOSED')
    assert.equal(h.connector.calls.length, 0, 'no create call may be issued after dispose')
    assert.equal(h.store.readIndex().runs.length, 0, 'a dispose during the first verify must not register the intent')
  } finally {
    await h.cleanup()
  }
})

test('幂等键是意图的稳定映射：同一意图恒同键、不同意图独立、不含员工或提示词', async () => {
  const h = await makeHarness()
  try {
    h.connector.enqueue(async () => ({ structuredContent: acceptancePayload(REMOTE_A), content: null }))
    h.connector.enqueue(async () => ({ structuredContent: acceptancePayload(REMOTE_B), content: null }))
    const intentA = newIntentId()
    const intentB = newIntentId()
    await h.submit({ intentId: intentA, prompt: '合成提示词甲' })
    await h.submit({ intentId: intentB, prompt: '合成提示词乙' })
    assert.equal(h.connector.calls.length, 2)
    const keyOf = (position: number): unknown => {
      const call = h.connector.calls[position]
      const args = call?.args as Record<string, unknown>
      return args?.idempotencyKey
    }
    assert.equal(keyOf(0), intentA, 'the MCP key must be a stable function of the intent id')
    assert.equal(keyOf(1), intentB)
    assert.notEqual(keyOf(0), keyOf(1), 'different intents must map to independent keys')
    for (const position of [0, 1]) {
      const key = keyOf(position)
      assert.equal(typeof key, 'string')
      const text = key as string
      assert.equal(text.length >= 1 && text.length <= 128, true, 'the Tools idempotency key contract stays 1-128 characters')
      assert.equal(text.includes('合成提示词'), false, 'the key must not carry recognizable prompt text')
      assert.equal(text.includes('employee-001'), false, 'the key must not carry the employee account')
    }
  } finally {
    await h.cleanup()
  }
})

test('补写编号绑定授权：复核不可用拒绝迟到落盘，恢复后可补写且不重发创建', async () => {
  const h = await makeHarness()
  try {
    h.connector.enqueue(async () => {
      await chmod(h.layout.root, 0o500)
      return { structuredContent: acceptancePayload(REMOTE_A), content: null }
    })
    const outcome = await h.submit({ intentId: newIntentId() })
    assert.equal(outcome.kind, 'accepted-unpersisted')
    if (outcome.kind !== 'accepted-unpersisted') return
    await chmod(h.layout.root, 0o700)
    const revisionBefore = h.store.readIndex().revision
    // 补写时严格复核不可用：拒绝迟到落盘，编号留在内存。
    h.access.enqueueVerify(() => null)
    await assertSubmissionCode(h.service.retryPersistRemoteId(outcome.run.runId), 'CREATIVE_ACCESS_UNAVAILABLE')
    const run = h.store.readIndex().runs[0]
    assert.equal(run?.phase, 'submitting', 'the refused persist must not write the index')
    assert.equal(run?.remoteId, null)
    assert.equal(h.store.readIndex().revision, revisionBefore)
    // 恢复复核后补写成功：只写 ID，绝不重发创建。
    const retried = await h.service.retryPersistRemoteId(outcome.run.runId)
    assert.equal(retried?.kind, 'accepted')
    if (retried?.kind !== 'accepted') return
    assert.equal(retried.run.remoteId, REMOTE_A)
    assert.equal(h.connector.calls.length, 1, 'the create call must never be re-issued')
  } finally {
    await h.cleanup()
  }
})

test('补写复核期间关闭：等待后拒绝且写盘不发生，编号留内存且不通知跟踪', async () => {
  const h = await makeHarness()
  try {
    h.connector.enqueue(async () => {
      await chmod(h.layout.root, 0o500)
      return { structuredContent: acceptancePayload(REMOTE_A), content: null }
    })
    const outcome = await h.submit({ intentId: newIntentId() })
    assert.equal(outcome.kind, 'accepted-unpersisted')
    if (outcome.kind !== 'accepted-unpersisted') return
    await chmod(h.layout.root, 0o700)
    // 补写的严格复核挂起在屏障上；关闭后放行：等待后复核拒绝，写盘绝不入队。
    const gate = Promise.withResolvers<void>()
    let entered = false
    h.access.enqueueVerify(async () => {
      entered = true
      await gate.promise
      return h.access.service.current()
    })
    const revisionBefore = h.store.readIndex().revision
    const pending = h.service.retryPersistRemoteId(outcome.run.runId)
    await until(() => entered, 'the persist re-verify is suspended on the barrier')
    h.service.dispose()
    gate.resolve()
    await assertSubmissionCode(pending, 'CREATIVE_SUBMISSION_DISPOSED')
    const run = h.store.readIndex().runs[0]
    assert.equal(run?.phase, 'submitting')
    assert.equal(run?.remoteId, null)
    assert.equal(h.store.readIndex().revision, revisionBefore, 'no queued write may land after dispose')
    assert.equal(h.accepted.length, 0, 'onAccepted must not fire after dispose')
    await assertSubmissionCode(h.service.retryPersistRemoteId(outcome.run.runId), 'CREATIVE_SUBMISSION_DISPOSED')
  } finally {
    await h.cleanup()
  }
})

test('真实授权服务（identity.ts）：首次复核期间凭证切换令 verify 以 null 结束，创建零发送；重新授权后可提交', async () => {
  const upstream = fakeAccessDeps()
  const accessService = createCreativeAccessService(upstream.deps, { retryDelays: [] })
  const dir = await mkdtemp(join(tmpdir(), 'creative-runs-real-'))
  try {
    upstream.pending[0]?.settle({ employeeId: 'employee-001' })
    await tick()
    assert.equal(accessService.state.getSnapshot().phase, 'authorized')
    const store = await openCreativeGalleryStore(employeeRootLayout(dir, 'employee-001'))
    const connector = fakeConnector()
    const service = createCreativeRunService({
      store,
      connector: connector.face,
      access: accessService,
      budget: BUDGET,
      onAccepted: () => {},
    })
    // 提交的首次严格复核挂起新解析；凭证切换同步作废它（等待者以 null 结束）。
    const pending = service.submitIntent(submitCommand({ intentId: newIntentId() }))
    await until(() => upstream.pending.length >= 2, 'the submission issued a strict re-verify')
    upstream.fireInvalidate('credential')
    await assertSubmissionCode(pending, 'CREATIVE_ACCESS_UNAVAILABLE')
    assert.equal(connector.calls.length, 0, 'the create call must never ride a voided resolution')
    assert.equal(store.readIndex().runs.length, 0, 'the intent must not be registered under a voided resolution')
    // 凭证换代后的快速复核重新授权同一员工：此后提交照常受理。
    await waitFor(() => upstream.pending.length >= 3, 'the credential recheck started a fresh resolve')
    upstream.pending[upstream.pending.length - 1]?.settle({ employeeId: 'employee-001' })
    await waitFor(() => accessService.state.getSnapshot().phase === 'authorized' && accessService.state.getSnapshot().generation >= 3, 'the same employee re-authorized under a new generation')
    connector.enqueue(async () => ({ structuredContent: acceptancePayload(REMOTE_A), content: null }))
    const retry = service.submitIntent(submitCommand({ intentId: newIntentId() }))
    // 提交链有两次严格复核（开工 + 登记）：逐次放行。
    await waitFor(() => upstream.pending.length >= 4, 'the retry submission issued its first strict re-verify')
    upstream.pending[upstream.pending.length - 1]?.settle({ employeeId: 'employee-001' })
    await waitFor(() => upstream.pending.length >= 5, 'the retry submission issued its post-registration re-verify')
    upstream.pending[upstream.pending.length - 1]?.settle({ employeeId: 'employee-001' })
    const outcome = await retry
    assert.equal(outcome.kind, 'accepted')
    assert.equal(connector.calls.length, 1)
    service.dispose()
    await store.dispose()
  } finally {
    accessService.dispose()
    await chmod(dir, 0o700).catch(() => undefined)
    await rm(dir, { recursive: true, force: true })
  }
})
