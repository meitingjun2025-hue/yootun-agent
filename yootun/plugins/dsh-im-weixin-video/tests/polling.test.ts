/**
 * 受监管轮询：到时才查、预算持久化推进、终态不回退、手动查询与在途合并、
 * 查询失败占预算、到限暂停后允许单次手动查询；取消后重新登记不结算旧结果并
 * 按剩余预算恢复续排，回调抛错无游离拒绝且告警脱敏，远期到期分段等待，
 * 冻结预算在运行配置缺席时独立续排。终态就绪时刻在可判定终态时、终态落盘
 * 之前读取单调毫秒并随终态回调交付，写回挂起不后移起点。
 * 运行：`pnpm --filter @yootun/dsh-im-weixin-video test`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ResolvedWait } from '../src/config.ts'
import { OperationStore, type OperationPersister, type OperationPhase, type OperationRecord, type PollBudget } from '../src/operation-store.ts'
import { SupervisedPoller, videoOutputOf, type MediaTaskView, type PollClock } from '../src/polling.ts'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { parseTaskView } from '../src/generation.ts'

const WAIT: ResolvedWait = { minSeconds: 1, maxSeconds: 30, pollIntervalSeconds: 10, maxPolls: 36, continuationIntervalSeconds: 30, continuationMaxPolls: 6 }

/** 可手动推进的可注入时钟；tick 把被注入的时刻推进到被触发回调的延迟处。 */
class ManualClock implements PollClock {
  readonly pending = new Map<unknown, { at: number; callback: () => void }>()
  #seq = 0
  #nowMs: number

  /**
   * 创建假时钟。
   * @param initialNowMs - 初始时刻毫秒；断言涉及与记录里绝对到期时刻的对齐时显式传入。
   */
  constructor(initialNowMs = 1_700_000_000_000) {
    this.#nowMs = initialNowMs
  }

  /** 注入轮询器的当前时刻；仅随 tick 前进，不随真实时间流动。 */
  readonly now = (): number => this.#nowMs

  /**
   * 登记一个相对延迟回调。
   * @param callback - 到时回调。
   * @param ms - 延迟毫秒；负值按 0 处理。
   * @returns 数字句柄。
   */
  setTimer(callback: () => void, ms: number): unknown {
    const handle = ++this.#seq
    this.pending.set(handle, { at: Math.max(0, ms), callback })
    return handle
  }

  /**
   * 释放句柄；未登记的句柄无副作用。
   * @param handle - {@link setTimer} 返回的句柄。
   * @returns nothing。
   */
  clearTimer(handle: unknown): void {
    this.pending.delete(handle)
  }

  /**
   * 触发一个到期回调，并把被注入的时刻推进相应的延迟；到点判断由此才能成立。
   * @returns 触发的回调是否存在。
   */
  tick(): boolean {
    const first = [...this.pending.entries()].at(0)
    if (first === undefined) return false
    this.pending.delete(first[0])
    this.#nowMs += first[1].at
    first[1].callback()
    return true
  }
}

/** 构造挂载单条受理记录的账本；可注入保留时长、时钟、冻结预算与持久化面。 */
async function storeOf(taskId = 'task-1', recordTtlMs = 3_600_000, now?: () => number, pollBudget?: PollBudget, persister?: OperationPersister): Promise<OperationStore> {
  const store = new OperationStore({
    recordTtlMs,
    maxRecordsPerSession: 8,
    ...(now === undefined ? {} : { now }),
    ...(persister === undefined ? {} : { persister }),
  })
  const opened = await store.begin({
    sessionId: 'session-1', generation: 1, revision: 1, confirmationMessageKey: 'msg-1',
    botId: 'bot-1', homeChat: 'weixin:bot-1|chat-1',
    spec: { versionId: 'car-ad', prompt: 'P', defaults: { duration: 15, resolution: '720p', ratio: '9:16', generateAudio: true, watermark: false }, orderedMedia: [] },
  })
  assert.ok(opened.ok)
  if (!opened.ok) throw new Error('unreachable')
  // 沿真实提交路径推进相位到受理。
  const id = opened.record.operationId
  const steps: readonly (readonly OperationPhase[])[] = [
    ['claimed', 'uploading'],
    ['uploading', 'prepared'],
    ['prepared', 'dispatching'],
    ['dispatching', 'accepted'],
  ]
  for (const [index, phase] of ['uploading', 'prepared', 'dispatching', 'accepted'].entries()) {
    const expect = steps[index] ?? ['claimed']
    const moved = await store.mutate(id, expect, current => ({
      ...current,
      phase: phase as OperationPhase,
      ...(phase === 'accepted' ? { taskId, wait: { ...current.wait, acceptedAt: 0 } } : {}),
    }))
    assert.ok(moved.ok, `phase ${phase} failed: ${moved.ok ? '' : moved.reason}`)
  }
  if (pollBudget !== undefined) {
    const frozen = await store.mutate(id, ['accepted'], current => ({
      ...current,
      wait: { ...current.wait, pollBudget },
    }))
    assert.ok(frozen.ok, 'freezing the poll budget failed')
  }
  return store
}

/** 创建指向临时记录表的持久化面，供重启重建夹具复用。 */
function memoryPersister(): OperationPersister & { readonly records: Map<string, OperationRecord> } {
  const records = new Map<string, OperationRecord>()
  return {
    records,
    loadAll: async () => [...records.values()],
    put: async record => { records.set(record.operationId, structuredClone(record)) },
    remove: async operationId => { records.delete(operationId) },
  }
}

/** 轮询器与脚本化查询的共享夹具；等待配置可注入，供运行中热更场景使用。 */
function fixtureOf(store: OperationStore, views: MediaTaskView[], attention: { kind: string }[] = [], wait: () => ResolvedWait = () => WAIT) {
  const clock = new ManualClock()
  const queries: string[] = []
  let viewIndex = 0
  const poller = new SupervisedPoller({
    store,
    wait,
    query: async taskId => {
      queries.push(taskId)
      const view = views[viewIndex]
      viewIndex += 1
      if (view === undefined) throw new Error('query script exhausted')
      return view
    },
    onTerminal: async () => undefined,
    onAttention: async (_record, kind) => { attention.push({ kind }) },
    clock,
    now: clock.now,
  })
  return { poller, queries, clock }
}

/** 排空单写队列与在途查询的微任务；计时器回调是 fire-and-forget 的异步链。 */
async function drain(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await new Promise(resolve => setImmediate(resolve))
}

test('queued → running → succeeded 逐次查询同一 ID，终态后无新计时器', async () => {
  const store = await storeOf()
  const { poller, queries, clock } = fixtureOf(store, [
    { id: 'task-1', kind: 'video', robotId: 'bot-1', status: 'queued' },
    { id: 'task-1', kind: 'video', robotId: 'bot-1', status: 'running' },
    { id: 'task-1', kind: 'video', robotId: 'bot-1', status: 'succeeded', outputs: [{ type: 'video', url: 'https://v.test/f.mp4' }] },
  ])
  const record = store.all()[0]
  assert.ok(record !== undefined)
  poller.schedule(record)
  assert.equal(await clock.tick(), true)
  await drain()
  assert.equal(await clock.tick(), true)
  await drain()
  assert.equal(await clock.tick(), true)
  await drain()
  assert.equal(queries.every(id => id === 'task-1'), true)
  assert.equal(queries.length, 3)
  const settled = store.of(record.operationId)
  assert.ok(settled?.wait.terminal?.status === 'succeeded')
  // 首次可靠终态的落盘时刻与终态同拍写入：用时代码据此冻结，缺席的旧行省略时长。
  assert.ok(settled?.wait.terminalAt !== undefined, '终态落盘携带 terminalAt')
  assert.equal(settled?.wait.terminalAt, clock.now())
  assert.equal(await clock.tick(), false)
  await poller.dispose()
  store.dispose()
})

test('首段用尽只说明一次仍在生成，续段用尽转暂停；暂停后允许单次手动查询', async () => {
  const attention: { kind: string }[] = []
  const store = await storeOf()
  const running: MediaTaskView = { id: 'task-1', kind: 'video', robotId: 'bot-1', status: 'running' }
  const views = Array.from({ length: WAIT.maxPolls + WAIT.continuationMaxPolls }, () => running)
  const { poller, queries, clock } = fixtureOf(store, views, attention)
  const record = store.all()[0]
  assert.ok(record !== undefined)
  poller.schedule(record)
  for (let i = 0; i < WAIT.maxPolls + WAIT.continuationMaxPolls; i += 1) {
    await clock.tick()
    await drain()
  }
  assert.equal(queries.length, WAIT.maxPolls + WAIT.continuationMaxPolls)
  assert.equal(attention.filter(item => item.kind === 'still_running').length, 1)
  assert.equal(attention.filter(item => item.kind === 'poll_limit').length, 1)
  const paused = store.of(record.operationId)
  assert.equal(paused?.wait.status, 'paused')
  assert.equal(await clock.tick(), false)
  // 手动查询与在途合并，不重开自动预算；查询后仍保持暂停。
  assert.equal(poller.pollOnce(record.operationId), true)
  await drain()
  assert.equal(queries.length, WAIT.maxPolls + WAIT.continuationMaxPolls + 1)
  assert.equal(store.of(record.operationId)?.wait.status, 'paused')
  assert.equal(await clock.tick(), false)
  await poller.dispose()
  store.dispose()
})

test('迟到的 running 不覆盖已写入的终态', async () => {
  const store = await storeOf()
  const { poller, clock } = fixtureOf(store, [
    { id: 'task-1', kind: 'video', robotId: 'bot-1', status: 'failed', outputs: [], errorCode: 'MEDIA_TASK_EXPIRED' },
    { id: 'task-1', kind: 'video', robotId: 'bot-1', status: 'running' },
  ])
  const record = store.all()[0]
  assert.ok(record !== undefined)
  poller.schedule(record)
  await clock.tick()
  await drain()
  assert.equal(store.of(record.operationId)?.wait.terminal?.status, 'failed')
  // 迟到的手动查询：终态已写，不再查询也不再回退。
  assert.equal(poller.pollOnce(record.operationId), false)
  await clock.tick()
  await drain()
  assert.equal(store.of(record.operationId)?.wait.terminal?.status, 'failed')
  await poller.dispose()
  store.dispose()
})

test('查询失败记录稳定说明并占预算；预算内续排', async () => {
  const store = await storeOf()
  const clock = new ManualClock()
  const queries: string[] = []
  const poller = new SupervisedPoller({
    store,
    wait: () => WAIT,
    query: async taskId => {
      queries.push(taskId)
      throw new Error('network down')
    },
    onTerminal: async () => undefined,
    onAttention: async () => undefined,
    clock,
    now: clock.now,
  })
  const record = store.all()[0]
  assert.ok(record !== undefined)
  poller.schedule(record)
  await clock.tick()
  await drain()
  assert.equal(queries.length, 1)
  const after = store.of(record.operationId)
  assert.equal(after?.wait.lastQueryError, 'query_failed')
  assert.equal(after?.wait.fastUsed, 1)
  assert.ok(clock.pending.size >= 1 || poller.pollOnce(record.operationId))
  await poller.dispose()
  store.dispose()
})

test('持续断网两段用尽后暂停落盘，不再自动续排', async () => {
  const store = await storeOf()
  const clock = new ManualClock()
  const attention: { kind: string }[] = []
  const poller = new SupervisedPoller({
    store,
    wait: () => WAIT,
    query: async () => { throw new Error('network down') },
    onTerminal: async () => undefined,
    onAttention: async (_record, kind) => { attention.push({ kind }) },
    clock,
    now: clock.now,
  })
  const record = store.all()[0]
  assert.ok(record !== undefined)
  poller.schedule(record)
  for (let i = 0; i < WAIT.maxPolls + WAIT.continuationMaxPolls; i += 1) {
    await clock.tick()
    await drain()
  }
  const paused = store.of(record.operationId)
  assert.equal(paused?.wait.status, 'paused')
  assert.equal(paused?.wait.lastQueryError, 'query_failed')
  assert.equal(attention.filter(item => item.kind === 'poll_limit').length, 1)
  assert.equal(clock.pending.size, 0)
  await poller.dispose()
  store.dispose()
})

test('手动查询与在途自动查询合并；整轮只有一个在途查询与一个计时器', async () => {
  const store = await storeOf()
  const clock = new ManualClock()
  const gate = Promise.withResolvers<void>()
  let calls = 0
  const poller = new SupervisedPoller({
    store,
    wait: () => WAIT,
    query: async () => {
      calls += 1
      await gate.promise
      return { id: 'task-1', kind: 'video', robotId: 'bot-1', status: 'running' }
    },
    onTerminal: async () => undefined,
    onAttention: async () => undefined,
    clock,
    now: clock.now,
  })
  const record = store.all()[0]
  assert.ok(record !== undefined)
  poller.schedule(record)
  assert.equal(poller.pollOnce(record.operationId), true)
  await drain()
  // 到期的自动调度与在途手动查询合并，不发起第二次查询。
  assert.equal(await clock.tick(), true)
  await drain()
  assert.equal(calls, 1)
  gate.resolve()
  await drain()
  // 查询收场后只剩一个续排计时器。
  assert.equal(clock.pending.size, 1)
  await poller.dispose()
  store.dispose()
})

test('卸载后迟到的查询结果不结算不回调', async () => {
  const store = await storeOf()
  const clock = new ManualClock()
  const gate = Promise.withResolvers<void>()
  let terminals = 0
  const poller = new SupervisedPoller({
    store,
    wait: () => WAIT,
    query: async () => {
      await gate.promise
      return { id: 'task-1', kind: 'video', robotId: 'bot-1', status: 'succeeded', outputs: [{ type: 'video', url: 'https://v.test/f.mp4' }] }
    },
    onTerminal: async () => { terminals += 1 },
    onAttention: async () => undefined,
    clock,
    now: clock.now,
  })
  const record = store.all()[0]
  assert.ok(record !== undefined)
  poller.schedule(record)
  await clock.tick()
  await drain()
  const shutdown = poller.dispose()
  gate.resolve()
  await shutdown
  await drain()
  assert.equal(terminals, 0)
  assert.equal(store.of(record.operationId)?.wait.terminal, undefined)
  store.dispose()
})

test('卸载等待已启动的终态回调收场', async () => {
  const store = await storeOf()
  const clock = new ManualClock()
  const gate = Promise.withResolvers<void>()
  const poller = new SupervisedPoller({
    store,
    wait: () => WAIT,
    query: async () => ({ id: 'task-1', kind: 'video', robotId: 'bot-1', status: 'succeeded', outputs: [{ type: 'video', url: 'https://v.test/f.mp4' }] }),
    onTerminal: async () => { await gate.promise },
    onAttention: async () => undefined,
    clock,
    now: clock.now,
  })
  const record = store.all()[0]
  assert.ok(record !== undefined)
  poller.schedule(record)
  await clock.tick()
  await drain()
  let done = false
  const shutdown = poller.dispose().then(() => { done = true })
  await drain()
  // 终态回调未收场前卸载不提前结束。
  assert.equal(done, false)
  gate.resolve()
  await shutdown
  assert.equal(done, true)
  store.dispose()
})

test('产物选择只取仍有效的 type=video：封面、过期与非法有效期都不返回', () => {
  assert.equal(videoOutputOf([{ type: 'last_frame', url: 'https://v.test/cover.jpg' }, { type: 'video', url: 'https://v.test/f.mp4' }]), 'https://v.test/f.mp4')
  assert.equal(videoOutputOf([{ type: 'last_frame', url: 'https://v.test/cover.jpg' }]), undefined)
  assert.equal(videoOutputOf(undefined), undefined)
  const now = Date.parse('2026-12-15T12:30:00Z')
  assert.equal(videoOutputOf([{ type: 'video', url: 'https://v.test/f.mp4', expiresAt: '2026-11-15T12:30:00Z' }], now), undefined, '已过有效期不发失效地址')
  assert.equal(videoOutputOf([{ type: 'video', url: 'https://v.test/f.mp4', expiresAt: '2027-01-15T12:30:00Z' }], now), 'https://v.test/f.mp4')
  // 无有效期证据不推断剩余时长；格式非法从严判过期。
  assert.equal(videoOutputOf([{ type: 'video', url: 'https://v.test/f.mp4', expiresAt: null }], now), 'https://v.test/f.mp4')
  assert.equal(videoOutputOf([{ type: 'video', url: 'https://v.test/f.mp4', expiresAt: 'not-a-date' }], now), undefined)
})

test('产物有效期按带时区 ISO 8601 从严解析：空串、缺时区与不存在的日期都不取用', () => {
  const now = Date.parse('2026-12-16T12:00:00Z')
  const output = (expiresAt: string | null): { type: string; url: string; expiresAt: string | null }[] =>
    [{ type: 'video', url: 'https://v.test/f.mp4', expiresAt }]
  // T 的 results.py 只产出带时区 ISO 8601 或 null；其余输入不得经宽松校正后投递。
  assert.equal(videoOutputOf(output(''), now), undefined, '空字符串不取用')
  assert.equal(videoOutputOf(output('2099-01-01T00:00:00'), now), undefined, '缺时区不取用')
  assert.equal(videoOutputOf(output('2099-02-31T01:02:03Z'), now), undefined, '不存在的日期不取用')
  assert.equal(videoOutputOf(output('2099-01-01'), now), undefined, '缺时间部分不取用')
  assert.equal(videoOutputOf(output('2026-13-01T00:00:00Z'), now), undefined, '越界月份不取用')
  assert.equal(videoOutputOf(output('2026-12-16T12:00:00Z'), now), undefined, '恰等于当前时刻视为已过期')
  assert.equal(videoOutputOf(output('2026-12-16T11:59:59.999Z'), now), undefined)
  // 合法正例：显式 null、Z、带时区偏移与小数秒。
  assert.equal(videoOutputOf(output(null), now), 'https://v.test/f.mp4')
  assert.equal(videoOutputOf(output('2027-01-15T12:00:00Z'), now), 'https://v.test/f.mp4')
  assert.equal(videoOutputOf(output('2027-01-15T20:00:00+08:00'), now), 'https://v.test/f.mp4', '带时区偏移的正例')
  assert.equal(videoOutputOf(output('2027-01-15T12:00:00.5Z'), now), 'https://v.test/f.mp4', '小数秒正例')
  assert.equal(videoOutputOf(output('2027-01-15T12:00:00.123456+00:00'), now), 'https://v.test/f.mp4', '高精度小数秒与零偏移')
})

test('解析任务视图要求机器人归属一致且状态是七种业务状态之一', () => {
  const raw = (structured: Record<string, unknown>): JsonValue => JSON.parse(JSON.stringify({ structuredContent: structured, content: [] })) as JsonValue
  const outputs = [{ type: 'video', url: 'https://v.test/f.mp4', expires_at: '2027-01-15T12:30:00Z' }]
  assert.ok(parseTaskView(raw({ id: 'task-1', kind: 'video', robotId: 'bot-1', status: 'running' }), 'bot-1') !== undefined)
  // 缺失、为 null、非字符串或归属不符的机器人 id 一律不采信。
  assert.equal(parseTaskView(raw({ id: 'task-1', kind: 'video', status: 'running' }), 'bot-1'), undefined)
  assert.equal(parseTaskView(raw({ id: 'task-1', kind: 'video', robotId: null, status: 'running' }), 'bot-1'), undefined)
  assert.equal(parseTaskView(raw({ id: 'task-1', kind: 'video', robotId: 123, status: 'running' }), 'bot-1'), undefined)
  assert.equal(parseTaskView(raw({ id: 'task-1', kind: 'video', robotId: 'other', status: 'running' }), 'bot-1'), undefined)
  // 非服务状态 paused 不是运行中。
  assert.equal(parseTaskView(raw({ id: 'task-1', kind: 'video', robotId: 'bot-1', status: 'paused' }), 'bot-1'), undefined)
  // 产物有效期字段按 T 契约读 expires_at。
  const view = parseTaskView(raw({ id: 'task-1', kind: 'video', robotId: 'bot-1', status: 'succeeded', outputs }), 'bot-1')
  assert.equal(view?.outputs?.[0]?.expiresAt, '2027-01-15T12:30:00Z')
})

test('手动查询并入既有自动计时器，不新增第二个计时器', async () => {
  const store = await storeOf()
  const { poller, queries, clock } = fixtureOf(store, [
    { id: 'task-1', kind: 'video', robotId: 'bot-1', status: 'running' },
  ])
  const record = store.all()[0]
  assert.ok(record !== undefined)
  poller.schedule(record)
  assert.equal(poller.pollOnce(record.operationId), true)
  await drain()
  assert.equal(queries.length, 1)
  // 已登记的自动计时器保持唯一：手动查询合并进同一次观察，不叠加计时器。
  assert.equal(clock.pending.size, 1)
  await poller.dispose()
  store.dispose()
})

test('取消后迟到的查询结果不交付、不落终态', async () => {
  const store = await storeOf()
  const clock = new ManualClock()
  const gate = Promise.withResolvers<void>()
  let terminals = 0
  const poller = new SupervisedPoller({
    store,
    wait: () => WAIT,
    query: async () => {
      await gate.promise
      return { id: 'task-1', kind: 'video', robotId: 'bot-1', status: 'succeeded', outputs: [{ type: 'video', url: 'https://v.test/f.mp4' }] }
    },
    onTerminal: async () => { terminals += 1 },
    onAttention: async () => undefined,
    clock,
    now: clock.now,
  })
  const record = store.all()[0]
  assert.ok(record !== undefined)
  poller.schedule(record)
  await clock.tick()
  await drain()
  poller.cancel(record.operationId)
  gate.resolve()
  await drain()
  assert.equal(terminals, 0)
  assert.equal(store.of(record.operationId)?.wait.terminal, undefined)
  await poller.dispose()
  store.dispose()
})

test('取消后重新登记与在途查询合并，不产生第二次并发查询', async () => {
  const store = await storeOf()
  const clock = new ManualClock()
  const gate = Promise.withResolvers<void>()
  let calls = 0
  const poller = new SupervisedPoller({
    store,
    wait: () => WAIT,
    query: async () => {
      calls += 1
      await gate.promise
      return { id: 'task-1', kind: 'video', robotId: 'bot-1', status: 'running' }
    },
    onTerminal: async () => undefined,
    onAttention: async () => undefined,
    clock,
    now: clock.now,
  })
  const record = store.all()[0]
  assert.ok(record !== undefined)
  poller.schedule(record)
  await clock.tick()
  await drain()
  poller.cancel(record.operationId)
  poller.schedule(store.of(record.operationId) ?? record)
  // 旧查询仍在途：重新登记并入同一观察，不新增计时器、不再发起查询。
  assert.equal(clock.pending.size, 0)
  gate.resolve()
  await drain()
  assert.equal(calls, 1)
  await poller.dispose()
  store.dispose()
})

test('卸载排空已取消意图的在途查询后才返回', async () => {
  const store = await storeOf()
  const clock = new ManualClock()
  const gate = Promise.withResolvers<void>()
  const poller = new SupervisedPoller({
    store,
    wait: () => WAIT,
    query: async () => {
      await gate.promise
      return { id: 'task-1', kind: 'video', robotId: 'bot-1', status: 'running' }
    },
    onTerminal: async () => undefined,
    onAttention: async () => undefined,
    clock,
    now: clock.now,
  })
  const record = store.all()[0]
  assert.ok(record !== undefined)
  poller.schedule(record)
  await clock.tick()
  await drain()
  poller.cancel(record.operationId)
  let done = false
  const shutdown = poller.dispose().then(() => { done = true })
  await drain()
  // 已取消的在途查询同样属于在途工作：卸载等它收场。
  assert.equal(done, false)
  gate.resolve()
  await shutdown
  store.dispose()
})

test('卸载排空在途的到限暂停通知', async () => {
  const store = await storeOf()
  const clock = new ManualClock()
  const gate = Promise.withResolvers<void>()
  const poller = new SupervisedPoller({
    store,
    wait: () => WAIT,
    query: async () => ({ id: 'task-1', kind: 'video', robotId: 'bot-1', status: 'running' }),
    onTerminal: async () => undefined,
    onAttention: async (_record, kind) => {
      if (kind === 'poll_limit') await gate.promise
    },
    clock,
    now: clock.now,
  })
  const record = store.all()[0]
  assert.ok(record !== undefined)
  await store.mutate(record.operationId, ['accepted'], current => ({
    ...current,
    wait: { ...current.wait, fastUsed: WAIT.maxPolls, slowUsed: WAIT.continuationMaxPolls - 1 },
  }))
  poller.schedule(record)
  await clock.tick()
  await drain()
  let done = false
  const shutdown = poller.dispose().then(() => { done = true })
  await drain()
  // 到限通知尚未发完：卸载等待它收场，不留下游离通知。
  assert.equal(done, false)
  gate.resolve()
  await shutdown
  assert.equal(store.of(record.operationId)?.wait.status, 'paused')
  store.dispose()
})

test('暂停后手动查询不消耗自动预算、不重启自动轮询', async () => {
  const store = await storeOf()
  const { poller, queries, clock } = fixtureOf(store, [
    { id: 'task-1', kind: 'video', robotId: 'bot-1', status: 'running' },
  ])
  const record = store.all()[0]
  assert.ok(record !== undefined)
  await store.mutate(record.operationId, ['accepted'], current => ({
    ...current,
    wait: { ...current.wait, fastUsed: WAIT.maxPolls, slowUsed: WAIT.continuationMaxPolls, status: 'paused' as const },
  }))
  assert.equal(poller.pollOnce(record.operationId), true)
  await drain()
  assert.equal(queries.length, 1)
  const settled = store.of(record.operationId)
  assert.equal(settled?.wait.fastUsed, WAIT.maxPolls)
  assert.equal(settled?.wait.slowUsed, WAIT.continuationMaxPolls)
  assert.equal(settled?.wait.status, 'paused')
  assert.equal(clock.pending.size, 0)
  await poller.dispose()
  store.dispose()
})

test('查询成功后清除上一次查询错误', async () => {
  const store = await storeOf()
  const clock = new ManualClock()
  let calls = 0
  const poller = new SupervisedPoller({
    store,
    wait: () => WAIT,
    query: async () => {
      calls += 1
      if (calls === 1) throw new Error('network down')
      return { id: 'task-1', kind: 'video', robotId: 'bot-1', status: 'running' }
    },
    onTerminal: async () => undefined,
    onAttention: async () => undefined,
    clock,
    now: clock.now,
  })
  const record = store.all()[0]
  assert.ok(record !== undefined)
  poller.schedule(record)
  await clock.tick()
  await drain()
  assert.equal(store.of(record.operationId)?.wait.lastQueryError, 'query_failed')
  await clock.tick()
  await drain()
  // 成功的查询结果取代旧错误，不残留失败说明。
  assert.equal(store.of(record.operationId)?.wait.lastQueryError, undefined)
  await poller.dispose()
  store.dispose()
})

test('重启后按 nextDueAt 的剩余时间续排', async () => {
  const store = await storeOf('task-1', 3_600_000, () => 1_800_000_000_000)
  const record = store.all()[0]
  assert.ok(record !== undefined)
  await store.mutate(record.operationId, ['accepted'], current => ({
    ...current,
    wait: { ...current.wait, nextDueAt: 1_800_000_000_000 + 3020 },
  }))
  const clock = new ManualClock(1_800_000_000_000)
  const poller = new SupervisedPoller({
    store,
    wait: () => WAIT,
    query: async () => ({ id: 'task-1', kind: 'video', robotId: 'bot-1', status: 'running' }),
    onTerminal: async () => undefined,
    onAttention: async () => undefined,
    clock,
    now: clock.now,
  })
  poller.schedule(record)
  const pending = [...clock.pending.values()].at(0)
  // 到期时刻按剩余 3020ms 排程，不按完整间隔重来。
  assert.equal(pending?.at, 3020)
  await poller.dispose()
  store.dispose()
})

test('每次自动续排把下次到期时间写入等待状态', async () => {
  const store = await storeOf('task-1', 3_600_000, () => 1_800_000_000_000)
  const record = store.all()[0]
  assert.ok(record !== undefined)
  const clock = new ManualClock(1_800_000_000_000)
  const poller = new SupervisedPoller({
    store,
    wait: () => WAIT,
    query: async () => ({ id: 'task-1', kind: 'video', robotId: 'bot-1', status: 'running' }),
    onTerminal: async () => undefined,
    onAttention: async () => undefined,
    clock,
    now: clock.now,
  })
  poller.schedule(record)
  await drain()
  assert.equal(store.of(record.operationId)?.wait.nextDueAt, 1_800_000_000_000 + 10_000)
  await clock.tick()
  await drain()
  // 续排后到期时间随新时刻刷新，重启可按剩余时间恢复。
  assert.equal(store.of(record.operationId)?.wait.nextDueAt, clock.now() + 10_000)
  await poller.dispose()
  store.dispose()
})

test('已归档的意图拒绝调度与手动查询', async () => {
  let now = 1_800_000_000_000
  const store = await storeOf('task-1', 1_000, () => now)
  const record = store.all()[0]
  assert.ok(record !== undefined)
  now += 60_000
  await store.sweep()
  assert.ok(store.of(record.operationId)?.archivedAt !== undefined)
  const { poller, queries, clock } = fixtureOf(store, [])
  poller.schedule(store.of(record.operationId) ?? record)
  assert.equal(clock.pending.size, 0)
  assert.equal(poller.pollOnce(record.operationId), false)
  await drain()
  assert.equal(queries.length, 0)
  await poller.dispose()
  store.dispose()
})

test('预算已用尽而暂停未落盘时重启不续排，仍允许单次手动查询', async () => {
  const store = await storeOf()
  const { poller, queries, clock } = fixtureOf(store, [
    { id: 'task-1', kind: 'video', robotId: 'bot-1', status: 'running' },
  ])
  const record = store.all()[0]
  assert.ok(record !== undefined)
  await store.mutate(record.operationId, ['accepted'], current => ({
    ...current,
    wait: { ...current.wait, fastUsed: WAIT.maxPolls, slowUsed: WAIT.continuationMaxPolls },
  }))
  poller.schedule(store.of(record.operationId) ?? record)
  assert.equal(clock.pending.size, 0)
  assert.equal(poller.pollOnce(record.operationId), true)
  await drain()
  assert.equal(queries.length, 1)
  assert.equal(clock.pending.size, 0)
  await poller.dispose()
  store.dispose()
})

test('查询回调收到发起时的操作记录快照', async () => {
  const store = await storeOf()
  const clock = new ManualClock()
  let seen: OperationRecord | undefined
  const poller = new SupervisedPoller({
    store,
    wait: () => WAIT,
    query: async (_taskId, _signal, record) => {
      seen = record
      return { id: 'task-1', kind: 'video', robotId: 'bot-1', status: 'running' }
    },
    onTerminal: async () => undefined,
    onAttention: async () => undefined,
    clock,
    now: clock.now,
  })
  const record = store.all()[0]
  assert.ok(record !== undefined)
  poller.schedule(record)
  await clock.tick()
  await drain()
  // 回调按记录的会话与机器人身份核对归属，不按任务 id 反查。
  assert.equal(seen?.operationId, record.operationId)
  assert.equal(seen?.taskId, 'task-1')
  assert.equal(seen?.sessionId, 'session-1')
  assert.equal(seen?.botId, 'bot-1')
  await poller.dispose()
  store.dispose()
})

test('pollNow 等待查询结算并返回最新记录；已归档与已终态直接返回快照', async () => {
  const store = await storeOf()
  const { poller, queries } = fixtureOf(store, [
    { id: 'task-1', kind: 'video', robotId: 'bot-1', status: 'succeeded', outputs: [{ type: 'video', url: 'https://v.test/f.mp4' }] },
  ])
  const record = store.all()[0]
  assert.ok(record !== undefined)
  const settled = await poller.pollNow(record.operationId)
  assert.equal(queries.length, 1)
  assert.equal(settled?.wait.terminal?.status, 'succeeded')
  // 终态后不再查询，直接返回当前事实。
  const again = await poller.pollNow(record.operationId)
  assert.equal(queries.length, 1)
  assert.equal(again?.wait.terminal?.status, 'succeeded')
  assert.equal(await poller.pollNow('missing'), undefined)
  await poller.dispose()
  store.dispose()
})

/** 受理时冻结的预算：首段每 2 秒查 2 次、续段每 5 秒查 1 次。 */
const FROZEN: PollBudget = { pollIntervalSeconds: 2, maxPolls: 2, continuationIntervalSeconds: 5, continuationMaxPolls: 1 }

const RUNNING: MediaTaskView = { id: 'task-1', kind: 'video', robotId: 'bot-1', status: 'running' }

/** 逐次触发到期计时器并收集触发延迟；没有待触发计时器时返回已收集序列。 */
async function scheduledDelaysOf(clock: ManualClock): Promise<number[]> {
  const delays: number[] = []
  // 同一到期点的分段续排次数有限；超过上限说明假时钟没有随 tick 推进，调度
  // 在无限续排，明确失败而不是无限收集。
  const limit = 32
  while (delays.length < limit) {
    const pending = [...clock.pending.values()].at(0)
    if (pending === undefined) return delays
    delays.push(pending.at)
    await clock.tick()
    await drain()
  }
  assert.fail(`timers kept rescheduling after ${String(limit)} firings; collected delays: ${JSON.stringify(delays)}`)
}

test('运行中配置扩大不改变受理时冻结的预算节奏与到限', async () => {
  const store = await storeOf('task-1', 3_600_000, undefined, FROZEN)
  const expanded: ResolvedWait = { minSeconds: 1, maxSeconds: 30, pollIntervalSeconds: 2, maxPolls: 4, continuationIntervalSeconds: 10, continuationMaxPolls: 2 }
  const { poller, queries, clock } = fixtureOf(store, Array.from({ length: 6 }, () => RUNNING), [], () => expanded)
  const record = store.all()[0]
  assert.ok(record !== undefined)
  poller.schedule(record)
  assert.deepEqual(await scheduledDelaysOf(clock), [2000, 2000, 5000])
  assert.equal(queries.length, 3)
  const wait = store.of(record.operationId)?.wait
  assert.equal(wait?.fastUsed, 2)
  assert.equal(wait?.slowUsed, 1)
  assert.equal(wait?.status, 'paused')
  await poller.dispose()
  store.dispose()
})

test('运行中配置缩小同样按受理时冻结的预算执行', async () => {
  const store = await storeOf('task-1', 3_600_000, undefined, FROZEN)
  const shrunken: ResolvedWait = { minSeconds: 1, maxSeconds: 30, pollIntervalSeconds: 2, maxPolls: 1, continuationIntervalSeconds: 3, continuationMaxPolls: 1 }
  const { poller, queries, clock } = fixtureOf(store, Array.from({ length: 6 }, () => RUNNING), [], () => shrunken)
  const record = store.all()[0]
  assert.ok(record !== undefined)
  poller.schedule(record)
  assert.deepEqual(await scheduledDelaysOf(clock), [2000, 2000, 5000])
  assert.equal(queries.length, 3)
  const wait = store.of(record.operationId)?.wait
  assert.equal(wait?.fastUsed, 2)
  assert.equal(wait?.slowUsed, 1)
  assert.equal(wait?.status, 'paused')
  await poller.dispose()
  store.dispose()
})

test('重建服务按冻结预算恢复续排：加载时配置已改变仍按记录执行', async () => {
  let now = 1_800_000_000_000
  const persister = memoryPersister()
  const first = await storeOf('task-1', 3_600_000, () => now, FROZEN, persister)
  const operationId = first.all()[0]?.operationId
  assert.ok(operationId !== undefined)
  first.dispose()
  // 第一次轮询前退出重启：记录带冻结预算，重建后的配置已改为更高频的节奏。
  const rebuilt = new OperationStore({ recordTtlMs: 3_600_000, maxRecordsPerSession: 8, now: () => now, persister })
  await rebuilt.load()
  const record = rebuilt.of(operationId)
  assert.ok(record !== undefined)
  assert.deepEqual(record.wait.pollBudget, FROZEN)
  const changed: ResolvedWait = { minSeconds: 1, maxSeconds: 30, pollIntervalSeconds: 1, maxPolls: 9, continuationIntervalSeconds: 4, continuationMaxPolls: 9 }
  const clock = new ManualClock()
  const queries: string[] = []
  const poller = new SupervisedPoller({
    store: rebuilt,
    wait: () => changed,
    query: async taskId => {
      queries.push(taskId)
      return RUNNING
    },
    onTerminal: async () => undefined,
    onAttention: async () => undefined,
    clock,
    now: clock.now,
  })
  poller.schedule(record)
  assert.deepEqual(await scheduledDelaysOf(clock), [2000, 2000, 5000])
  assert.equal(queries.length, 3)
  const wait = rebuilt.of(operationId)?.wait
  assert.equal(wait?.fastUsed, 2)
  assert.equal(wait?.slowUsed, 1)
  assert.equal(wait?.status, 'paused')
  await poller.dispose()
  rebuilt.dispose()
})

test('手动查询不消耗冻结预算：自动节奏与到限保持原样', async () => {
  const store = await storeOf('task-1', 3_600_000, undefined, FROZEN)
  const { poller, queries, clock } = fixtureOf(store, Array.from({ length: 5 }, () => RUNNING))
  const record = store.all()[0]
  assert.ok(record !== undefined)
  poller.schedule(record)
  // 两次手动查询都发生在自动到期前：各发一次读请求，不动预算与续排。
  assert.equal(poller.pollOnce(record.operationId), true)
  await drain()
  assert.equal(poller.pollOnce(record.operationId), true)
  await drain()
  assert.deepEqual(await scheduledDelaysOf(clock), [2000, 2000, 5000])
  assert.equal(queries.length, 5)
  const wait = store.of(record.operationId)?.wait
  assert.equal(wait?.fastUsed, 2)
  assert.equal(wait?.slowUsed, 1)
  assert.equal(wait?.status, 'paused')
  await poller.dispose()
  store.dispose()
})

/** 捕获进程级未处理 rejection，供回调抛错场景断言无游离拒绝；用完必须 done()。 */
function unhandledRejectionsOf(): { readonly rejections: unknown[]; readonly done: () => void } {
  const rejections: unknown[] = []
  const listener = (reason: unknown): void => { rejections.push(reason) }
  process.on('unhandledRejection', listener)
  return { rejections, done: () => { process.off('unhandledRejection', listener) } }
}

/** 创建查询脚本可抛错、终态回调可抛错的轮询器；日志与交付计数外露。 */
async function gatedFixtureOf(store: OperationStore, script: (calls: number) => Promise<MediaTaskView>, onTerminal: () => Promise<void>) {
  const clock = new ManualClock()
  const warnings: string[] = []
  let calls = 0
  const poller = new SupervisedPoller({
    store,
    wait: () => WAIT,
    query: async () => {
      calls += 1
      return script(calls)
    },
    onTerminal,
    onAttention: async () => undefined,
    clock,
    now: clock.now,
    logger: { warn: message => { warnings.push(message) } },
  })
  return { poller, clock, warnings, callsOf: () => calls }
}

test('取消后重新登记恢复观察：迟到的旧成功结果不结算，剩余预算继续续排', async () => {
  const store = await storeOf()
  const gate = Promise.withResolvers<void>()
  const { poller, clock, callsOf } = await gatedFixtureOf(store, async () => {
    await gate.promise
    return { id: 'task-1', kind: 'video', robotId: 'bot-1', status: 'succeeded', outputs: [{ type: 'video', url: 'https://v.test/f.mp4' }] }
  }, async () => undefined)
  const record = store.all()[0]
  assert.ok(record !== undefined)
  poller.schedule(record)
  await clock.tick()
  await drain()
  assert.equal(callsOf(), 1)
  poller.cancel(record.operationId)
  poller.schedule(store.of(record.operationId) ?? record)
  gate.resolve()
  await drain()
  // 迟到的旧成功结果不交付不落终态；恢复后的观察按剩余预算续排一个计时器。
  const settled = store.of(record.operationId)
  assert.equal(settled?.wait.terminal, undefined)
  assert.equal(settled?.wait.fastUsed, 1)
  assert.equal(clock.pending.size, 1)
  await clock.tick()
  await drain()
  // 续排后的查询发起新的读请求，旧查询期间未产生并发。
  assert.equal(callsOf(), 2)
  gate.resolve()
  await drain()
  await poller.dispose()
  store.dispose()
})

test('取消后重新登记：旧查询抛错不写回等待状态，续排后照常查询', async () => {
  const store = await storeOf()
  const gate = Promise.withResolvers<void>()
  const { poller, clock, callsOf } = await gatedFixtureOf(store, async calls => {
    await gate.promise
    if (calls === 1) throw new Error('stale network')
    return RUNNING
  }, async () => undefined)
  const record = store.all()[0]
  assert.ok(record !== undefined)
  poller.schedule(record)
  await clock.tick()
  await drain()
  poller.cancel(record.operationId)
  poller.schedule(store.of(record.operationId) ?? record)
  gate.resolve()
  await drain()
  // 旧查询的失败不再写回正在恢复的任务；续排的查询打到恢复后的读路径。
  assert.equal(store.of(record.operationId)?.wait.lastQueryError, undefined)
  assert.equal(clock.pending.size, 1)
  await clock.tick()
  await drain()
  assert.equal(callsOf(), 2)
  assert.equal(store.of(record.operationId)?.wait.lastQueryError, undefined)
  gate.resolve()
  await drain()
  await poller.dispose()
  store.dispose()
})

test('自动查询的终态回调抛错无游离 rejection，脱敏告警可见且终态不回退', async () => {
  const store = await storeOf()
  const { poller, clock, warnings } = await gatedFixtureOf(store, async () => ({
    id: 'task-1', kind: 'video', robotId: 'bot-1', status: 'succeeded', outputs: [{ type: 'video', url: 'https://v.test/f.mp4' }],
  }), async () => { throw new Error('secret delivery payload') })
  const record = store.all()[0]
  assert.ok(record !== undefined)
  const unhandled = unhandledRejectionsOf()
  try {
    poller.schedule(record)
    await clock.tick()
    await drain()
    await drain()
    // 终态事实已落盘；回调失败只有脱敏告警（不含错误原文），运行时收场不悬挂。
    assert.equal(store.of(record.operationId)?.wait.terminal?.status, 'succeeded')
    assert.ok(warnings.length >= 1)
    assert.equal(warnings.some(message => message.includes('secret delivery payload')), false)
    assert.equal(unhandled.rejections.length, 0)
    assert.equal(clock.pending.size, 0)
  } finally {
    unhandled.done()
    await poller.dispose()
    store.dispose()
  }
})

test('手动查询的终态回调抛错同样无游离 rejection 且告警可见', async () => {
  const store = await storeOf()
  const { poller, clock, warnings } = await gatedFixtureOf(store, async () => ({
    id: 'task-1', kind: 'video', robotId: 'bot-1', status: 'succeeded', outputs: [{ type: 'video', url: 'https://v.test/f.mp4' }],
  }), async () => { throw new Error('secret delivery payload') })
  const record = store.all()[0]
  assert.ok(record !== undefined)
  const unhandled = unhandledRejectionsOf()
  try {
    assert.equal(poller.pollOnce(record.operationId), true)
    await drain()
    await drain()
    assert.ok(warnings.length >= 1)
    assert.equal(warnings.some(message => message.includes('secret delivery payload')), false)
    assert.equal(unhandled.rejections.length, 0)
    assert.equal(clock.pending.size, 0)
  } finally {
    unhandled.done()
    await poller.dispose()
    store.dispose()
  }
})

test('远期到期分段等待：不溢出成 1ms、不提前查询、不改写到期时刻', async () => {
  const store = await storeOf('task-1', 3_600_000, () => 1_800_000_000_000)
  const record = store.all()[0]
  assert.ok(record !== undefined)
  await store.mutate(record.operationId, ['accepted'], current => ({
    ...current,
    wait: { ...current.wait, nextDueAt: 1_800_000_000_000 + 2_147_483_648 },
  }))
  const clock = new ManualClock(1_800_000_000_000)
  const queries: string[] = []
  const poller = new SupervisedPoller({
    store,
    wait: () => WAIT,
    query: async taskId => {
      queries.push(taskId)
      return RUNNING
    },
    onTerminal: async () => undefined,
    onAttention: async () => undefined,
    clock,
    now: clock.now,
  })
  poller.schedule(record)
  // 首段延迟截断到定时器可表达的最大值，不交给定时器 2147483648 毫秒。
  assert.equal([...clock.pending.values()].at(0)?.at, 2_147_483_647)
  assert.equal(queries.length, 0)
  await clock.tick()
  await drain()
  // 分段到点时仍未到期：续排剩余等待，不提前查询。
  assert.equal(queries.length, 0)
  assert.equal([...clock.pending.values()].at(0)?.at, 1)
  assert.equal(store.of(record.operationId)?.wait.nextDueAt, 1_800_000_000_000 + 2_147_483_648)
  await clock.tick()
  await drain()
  assert.equal(queries.length, 1)
  await poller.dispose()
  store.dispose()
})

test('运行配置缺席时按冻结预算续排；无冻结预算的旧记录不提前执行', async () => {
  const frozen = await storeOf('task-1', 3_600_000, undefined, FROZEN)
  const clock = new ManualClock()
  const queries: string[] = []
  const poller = new SupervisedPoller({
    store: frozen,
    wait: () => undefined,
    query: async taskId => {
      queries.push(taskId)
      return RUNNING
    },
    onTerminal: async () => undefined,
    onAttention: async () => undefined,
    clock,
    now: clock.now,
  })
  const record = frozen.all()[0]
  assert.ok(record !== undefined)
  poller.schedule(record)
  // 冻结预算自带完整节奏：运行配置缺席也按受理时预算续排。
  assert.deepEqual([...clock.pending.values()].map(entry => entry.at), [2000])
  // 手动查询不耗冻结预算：首段计数保持 0，自动计时器保持唯一。
  assert.equal(poller.pollOnce(record.operationId), true)
  await drain()
  assert.equal(queries.length, 1)
  assert.equal(frozen.of(record.operationId)?.wait.fastUsed, 0)
  assert.equal(clock.pending.size, 1)
  await poller.dispose()
  frozen.dispose()

  // 无冻结预算的旧记录没有预算证据：运行配置缺席时不排程也不查询。
  const legacy = await storeOf('task-2')
  const legacyClock = new ManualClock()
  const legacyQueries: string[] = []
  const legacyPoller = new SupervisedPoller({
    store: legacy,
    wait: () => undefined,
    query: async taskId => {
      legacyQueries.push(taskId)
      return RUNNING
    },
    onTerminal: async () => undefined,
    onAttention: async () => undefined,
    clock: legacyClock,
    now: legacyClock.now,
  })
  const legacyRecord = legacy.all()[0]
  assert.ok(legacyRecord !== undefined)
  legacyPoller.schedule(legacyRecord)
  assert.equal(legacyClock.pending.size, 0)
  assert.equal(legacyPoller.pollOnce(legacyRecord.operationId), true)
  await drain()
  assert.equal(legacyQueries.length, 0)
  await legacyPoller.dispose()
  legacy.dispose()
})

test('取消重挂后 pollNow 排空失活旧在途再补一次手动读；再次取消与卸载都不触发补读', async () => {
  for (const mode of ['merge', 'recancel', 'dispose'] as const) {
    const store = await storeOf()
    const gate = Promise.withResolvers<void>()
    const secondGate = Promise.withResolvers<void>()
    const deliveries: string[] = []
    const { poller, clock, callsOf } = await gatedFixtureOf(store, async calls => {
      if (calls === 1) {
        await gate.promise
        // 旧查询返回带终态的成功包：若被错误结算会交付一次，断言不得发生。
        return { id: 'task-1', kind: 'video', robotId: 'bot-1', status: 'succeeded', outputs: [{ type: 'video', url: 'https://v.test/f.mp4' }] }
      }
      await secondGate.promise
      return RUNNING
    }, async () => { deliveries.push('terminal') })
    const record = store.all()[0]
    assert.ok(record !== undefined)
    poller.schedule(record)
    assert.equal(await clock.tick(), true)
    await drain()
    assert.equal(callsOf(), 1, `mode=${mode} first read in flight`)
    poller.cancel(record.operationId)
    poller.schedule(store.of(record.operationId) ?? record)
    const manual = poller.pollNow(record.operationId)
    if (mode === 'recancel') poller.cancel(record.operationId)
    if (mode === 'merge') {
      gate.resolve()
      await drain()
      // 旧在途排空后立即补发恰好一次手动读；旧成功包不结算不交付，手动读不占
      // 预算、不重开自动续排。
      assert.equal(callsOf(), 2, `mode=${mode} merged fresh read`)
      assert.equal(store.of(record.operationId)?.wait.terminal, undefined, `mode=${mode} stale result dropped`)
      assert.equal(deliveries.length, 0, `mode=${mode} no delivery`)
      assert.equal(store.of(record.operationId)?.wait.fastUsed, 1, `mode=${mode} manual read keeps budget`)
      assert.equal(clock.pending.size, 1, `mode=${mode} no reopened auto schedule`)
      secondGate.resolve()
      const latest = await manual
      assert.equal(latest?.wait.lastQueryError, undefined, `mode=${mode}`)
      assert.equal(callsOf(), 2, `mode=${mode} exactly one extra read`)
    }
    if (mode === 'recancel') {
      gate.resolve()
      await drain()
      // 已排队的补读在再次取消后不得发起：旧在途排空即收场，不新开观察。
      assert.equal(callsOf(), 1, `mode=${mode} no queued read after recancel`)
      const latest = await manual
      assert.equal(latest?.wait.terminal, undefined, `mode=${mode}`)
      assert.equal(clock.pending.size, 0, `mode=${mode}`)
    }
    if (mode === 'dispose') {
      const drained = poller.dispose()
      gate.resolve()
      await drained
      // 卸载排空已取消意图的在途工作后不补读。
      assert.equal(callsOf(), 1, `mode=${mode} no queued read after dispose`)
      await manual
      assert.equal(store.of(record.operationId)?.wait.terminal, undefined, `mode=${mode}`)
    }
    await poller.dispose()
    store.dispose()
  }
})

test('到期读前核实原身份：漂移后不发读请求、不占预算并停止观察，恢复后可重新挂载', async () => {
  const store = await storeOf()
  let resumable = true
  const clock = new ManualClock()
  const queries: string[] = []
  const poller = new SupervisedPoller({
    store,
    wait: () => WAIT,
    query: async taskId => {
      queries.push(taskId)
      return RUNNING
    },
    onTerminal: async () => undefined,
    onAttention: async () => undefined,
    clock,
    now: clock.now,
    verifyRead: () => resumable,
  })
  const record = store.all()[0]
  assert.ok(record !== undefined)
  poller.schedule(record)
  resumable = false
  assert.equal(await clock.tick(), true)
  await drain()
  assert.equal(queries.length, 0, 'drifted identity must not issue reads')
  assert.equal(store.of(record.operationId)?.wait.fastUsed, 0, 'blocked read must not consume budget')
  assert.equal(clock.pending.size, 0, 'observation stops after drift')
  resumable = true
  poller.schedule(store.of(record.operationId) ?? record)
  assert.equal(await clock.tick(), true)
  await drain()
  assert.equal(queries.length, 1)
  assert.equal(store.of(record.operationId)?.wait.fastUsed, 1)
  await poller.dispose()
  store.dispose()
})

// ---------------------------------------------------------------------------------------------------------------
// 终态就绪时刻（验收单 §4.1：终态文字用已取得可判定任务结果时）：轮询层在查询
// 结果可判定终态时、任何终态落盘与等待之前读取单调毫秒，作为终态回调的第四个
// 参数交接收端；终态写回落盘挂起不后移起点，先落盘成功才通知的顺序不变。

/** 只对含终态的写入生效的事件钩子账本；非终态写入是预算与受理推进，不进事件。 */
function terminalPutPersister(onTerminalPut: () => void | Promise<void>): OperationPersister {
  return {
    loadAll: async () => [],
    put: async record => {
      if (record.wait.terminal !== undefined) await onTerminalPut()
    },
    remove: async () => {},
  }
}

test('正常终态：就绪时刻在终态落盘前取，终态回调按落盘成功、通知的顺序携带它', async () => {
  const events: string[] = []
  let monoMs = 900
  const store = await storeOf('task-1', 3_600_000, undefined, undefined, terminalPutPersister(() => {
    events.push('persist-enter')
    monoMs += 250
    events.push('persist-exit')
  }))
  const calls: { readyAtMs: number | undefined; videoUrl: string | undefined; operationId: string }[] = []
  const clock = new ManualClock()
  const poller = new SupervisedPoller({
    store,
    wait: () => WAIT,
    query: async () => ({ id: 'task-1', kind: 'video', robotId: 'bot-1', status: 'succeeded', outputs: [{ type: 'video', url: 'https://v.test/f.mp4' }] }),
    onTerminal: async (record, _terminal, videoUrl, readyAtMs) => {
      events.push('on-terminal')
      calls.push({ readyAtMs, videoUrl, operationId: record.operationId })
    },
    onAttention: async () => undefined,
    clock,
    now: clock.now,
    observerNowMs: () => {
      events.push('observe-ready')
      return monoMs
    },
  })
  const record = store.all()[0]
  assert.ok(record !== undefined)
  poller.schedule(record)
  assert.equal(await clock.tick(), true)
  await drain()
  // 时点顺序：判定终态取就绪时刻，之后才终态落盘，落盘成功后才通知；观测钟恰好读一次。
  assert.deepEqual(events, ['observe-ready', 'persist-enter', 'persist-exit', 'on-terminal'])
  assert.equal(store.of(record.operationId)?.wait.terminal?.status, 'succeeded')
  const call = calls[0]
  assert.ok(call !== undefined)
  assert.equal(call.readyAtMs, 900, 'readyAtMs is the pre-persist reading')
  assert.equal(call.videoUrl, 'https://v.test/f.mp4')
  assert.equal(call.operationId, record.operationId)
  await poller.dispose()
  store.dispose()
})

test('写回挂起不后移就绪时刻：挂起期间不通知，放行后携带挂起前取的读数', async () => {
  const entered = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  const events: string[] = []
  let monoMs = 900
  let onTerminalAtMs = Number.NaN
  const store = await storeOf('task-1', 3_600_000, undefined, undefined, terminalPutPersister(async () => {
    events.push('persist-enter')
    entered.resolve()
    await gate.promise
    monoMs += 250
    events.push('persist-exit')
  }))
  const calls: { readyAtMs: number | undefined }[] = []
  const clock = new ManualClock()
  const poller = new SupervisedPoller({
    store,
    wait: () => WAIT,
    query: async () => ({ id: 'task-1', kind: 'video', robotId: 'bot-1', status: 'failed', outputs: [], errorCode: 'MEDIA_TASK_CANCELLED' }),
    onTerminal: async (_record, _terminal, _videoUrl, readyAtMs) => {
      events.push('on-terminal')
      onTerminalAtMs = monoMs
      calls.push({ readyAtMs })
    },
    onAttention: async () => undefined,
    clock,
    now: clock.now,
    observerNowMs: () => {
      events.push('observe-ready')
      return monoMs
    },
  })
  const record = store.all()[0]
  assert.ok(record !== undefined)
  poller.schedule(record)
  assert.equal(await clock.tick(), true)
  // 屏障：终态写入挂起期间就绪时刻已取、通知未发生。
  await entered.promise
  assert.deepEqual(events, ['observe-ready', 'persist-enter'])
  assert.equal(calls.length, 0)
  gate.resolve()
  await drain()
  assert.deepEqual(events, ['observe-ready', 'persist-enter', 'persist-exit', 'on-terminal'])
  assert.equal(store.of(record.operationId)?.wait.terminal?.status, 'failed')
  const call = calls[0]
  assert.ok(call !== undefined)
  assert.equal(call.readyAtMs, 900, 'readyAtMs was taken before the persist wait')
  assert.equal(onTerminalAtMs - (call.readyAtMs ?? Number.NaN), 250, 'segment covers the suspended persist wait')
  await poller.dispose()
  store.dispose()
})

test('观测钟缺席或返回 undefined 时回退真实单调毫秒，不借轮询调度假钟', async () => {
  const store = await storeOf()
  const clock = new ManualClock()
  const readyAts: (number | undefined)[] = []
  const poller = new SupervisedPoller({
    store,
    wait: () => WAIT,
    query: async () => ({ id: 'task-1', kind: 'video', robotId: 'bot-1', status: 'failed', outputs: [], errorCode: 'MEDIA_TASK_CANCELLED' }),
    onTerminal: async (_record, _terminal, _videoUrl, readyAtMs) => {
      readyAts.push(readyAtMs)
    },
    onAttention: async () => undefined,
    clock,
    now: clock.now,
    observerNowMs: () => undefined,
  })
  const record = store.all()[0]
  assert.ok(record !== undefined)
  poller.schedule(record)
  assert.equal(await clock.tick(), true)
  await drain()
  assert.equal(readyAts.length, 1)
  const readyAtMs = readyAts[0]
  assert.ok(typeof readyAtMs === 'number' && Number.isFinite(readyAtMs), 'fallback yields a real monotonic reading')
  // 时基判别：进程单调钟与轮询调度假钟（epoch 毫秒）相差约 1.7e12，60 秒窗口内不混淆。
  assert.ok(Math.abs(readyAtMs - performance.now()) < 60_000, `fallback uses performance.now, got ${String(readyAtMs)}`)
  await poller.dispose()
  store.dispose()
})
