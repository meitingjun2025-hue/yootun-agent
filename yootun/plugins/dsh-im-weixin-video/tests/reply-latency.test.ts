/**
 * 回复时延基准（验收单 P 组 / 实施单 §3.11）：十类固定回复场景走真实业务文案、
 * 真实分件账本、真实宿主交付（授权检查、回执协议、发送瀑布、截止窗）与真实微信
 * 适配器发送门（每用户串行队列与令牌桶），网络出口用进程内假平台替身；业务就绪
 * 由分件账本在发送编排入口按进程单调钟记录，适配器内的门控与发起时点经适配器
 * 观测缝按回执携带的 client 引用合并。
 *
 * 统计口径：双 P95 分别是 `im_send - ready`（应用调度）与 `api_start - ready`
 * （API 发起），各按升序第 `ceil(0.95 × n)` 个样本；漏点（未发起、缺发起时点）、
 * 门控等待、回执耗时与回执构成按场景单列。预热样本不进入正式分布。
 *
 * 默认跑快速门禁（每类预热 2 正式 20；250ms 两种注入负对照、拥堵组与失败样本
 * 小批执行）；`WEIXIN_VIDEO_LATENCY_FULL=1` 跑完整基准（每类预热 10 正式 100）。
 * 运行：`pnpm --filter @yootun/dsh-im-weixin-video test`。
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import Http from '@deepseek-ai/cordis-plugin-http'
import { Satori, type Target } from '@deepseek-ai/cordis-plugin-im-core'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import type { KvFacet, KvUnit, KvUnitDescriptor, StorageBackend } from '@deepseek-ai/dsh-storage'
import ImService from '@deepseek-ai/dsh-im'
import type { ImChat, ImChatKey, ImSourceId } from '@deepseek-ai/dsh-im'
import { SessionId } from '@deepseek-ai/dsh-session'
import WeixinAdapter, {
  Config as WeixinAdapterConfig,
  WEIXIN_DEFAULT_BASE_URL,
  type WeixinConfig,
} from '@yootun/cordis-plugin-im-adapter-weixin'
import { DeliveryLedger, type DeliveryHost, type DeliveryPartSink, type PartOutcome } from '../src/delivery.ts'
import {
  LatencyAggregator,
  LatencyObserver,
  LatencyScenes,
  type LatencyScene,
} from '../src/timing.ts'
import {
  SUMMARY_CONFIRM_LINE,
  createFailureReplyOf,
  DRAFT_CANCELLED_TEXT,
  generatingNoticeText,
  missingListText,
  parameterLineOf,
  progressText,
  reviewSummaryText,
  taskTerminalText,
  videoReceiptText,
  type CandidateNote,
  type MissingNote,
  type PictureNote,
  type ReviewSlotLine,
} from '../src/replies.ts'

/** 无阻塞固定文本的分场景预算（实施单 §3.11）；两种调度指标同值。 */
const SCHEDULE_BUDGET_MS = 200

/** 完整基准由环境开启；默认门禁保持快速。 */
const FULL = process.env.WEIXIN_VIDEO_LATENCY_FULL === '1'
/** 每类预热与正式样本数；预热单列，不进入正式分布。 */
const WARMUP = FULL ? 10 : 2
const FORMAL = FULL ? 100 : 20
/** 负对照与拥堵组的正式样本数。 */
const NEGATIVE_N = FORMAL
/** 两种负对照注入的时延量（验收单 P02）。 */
const INJECTED_DELAY_MS = 250

/** 标记一个场景统计是否达标；失败信息携带全部关键分布。 */
function assertWithinBudget(label: string, value: number | undefined, budget: number): void {
  assert.ok(value !== undefined, `${label} 没有样本`)
  assert.ok(value <= budget, `${label} 超出预算：${value}ms > ${budget}ms`)
}

// ---------------------------------------------------------------------------------------------------------------
// 进程内假平台与真实发送链

/** 基准注入的失败形态：连接断开、挂起到适配器超时、业务码拒绝。 */
type BenchFailure =
  | { endpoint?: string; kind: 'network-error' }
  | { endpoint?: string; kind: 'timeout' }
  | { endpoint?: string; kind: 'business'; code: number | string }

/**
 * 基准平台替身：经 `http/fetch` 瀑布钩子接管适配器的微信端点请求，网络出口不
 * 出进程。只应答发送链需要的端点（sendmessage / getconfig / sendtyping /
 * notifystart / notifystop），记录每条 sendmessage 的收件人与 client id，并按
 * 队列注入下一轮失败；完整协议替身见适配器包的 fake-weixin-platform。
 */
class BenchWeixinPlatform {
  /** 每条到达平台的请求，按顺序。 */
  readonly requests: { path: string; body: Record<string, unknown> | undefined }[] = []

  /** 每条 sendmessage 的收件人与 client id，按顺序。 */
  readonly sends: { toUserId: unknown; clientId: unknown }[] = []

  readonly #failures: BenchFailure[] = []

  /**
   * 把发送端点接到本实例。
   * @param ctx - 适配器挂载的上下文。
   * @returns nothing。
   */
  install(ctx: Context): void {
    const origin = new URL(WEIXIN_DEFAULT_BASE_URL).origin
    const platform = this
    ctx.on('http/fetch', async (url, init, _config, next) => {
      if (url.origin !== origin) return await next()
      const body = platform.#parseBody(init.body)
      platform.requests.push({ path: url.pathname, body })
      const failure = platform.#take(url.pathname)
      if (failure !== undefined) return await platform.#fail(failure, init.signal ?? undefined)
      switch (url.pathname) {
        case '/ilink/bot/sendmessage': {
          const msg = body?.msg
          if (typeof msg === 'object' && msg !== null) {
            const record = msg as Record<string, unknown>
            platform.sends.push({ toUserId: record.to_user_id, clientId: record.client_id })
          }
          return platform.#json({ ret: 0 })
        }
        case '/ilink/bot/getconfig':
          return platform.#json({ ret: 0, typing_ticket: `ticket-${platform.requests.filter(request => request.path === '/ilink/bot/getconfig').length}` })
        case '/ilink/bot/sendtyping':
        case '/ilink/bot/msg/notifystart':
        case '/ilink/bot/msg/notifystop':
          return platform.#json({ errcode: 0 })
        default:
          return platform.#json({ errcode: -1, errmsg: `bench platform has no handler for ${url.pathname}` }, 404)
      }
    })
  }

  /**
   * 注入下一轮匹配请求的失败。
   * @param failure - 失败形态；endpoint 为端点后缀，缺省匹配任意端点。
   * @returns nothing。
   */
  failNext(failure: BenchFailure): void {
    this.#failures.push(failure)
  }

  /** 解析一条请求体；非 JSON 对象体为 undefined。 */
  #parseBody(bodyInit: unknown): Record<string, unknown> | undefined {
    if (typeof bodyInit !== 'string' || bodyInit === '') return undefined
    try {
      const parsed: unknown = JSON.parse(bodyInit)
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) return parsed as Record<string, unknown>
    } catch {
      return undefined
    }
    return undefined
  }

  /** 取第一条端点匹配（或缺省匹配）的注入失败。 */
  #take(path: string): BenchFailure | undefined {
    const index = this.#failures.findIndex(failure => failure.endpoint === undefined || path.endsWith(failure.endpoint))
    if (index === -1) return undefined
    return this.#failures.splice(index, 1)[0]
  }

  /** 应答一种注入失败；timeout 挂起直到适配器自己的请求超时中止。 */
  async #fail(failure: BenchFailure, signal: AbortSignal | undefined): Promise<Response> {
    if (failure.kind === 'network-error') throw new Error('bench platform: the connection dropped before a response')
    if (failure.kind === 'business') return this.#json({ ret: failure.code })
    await new Promise<void>((_resolve, reject) => {
      const onAbort = (): void => {
        signal?.removeEventListener('abort', onAbort)
        reject(signal?.reason ?? new DOMException('the request was aborted', 'AbortError'))
      }
      if (signal?.aborted) return onAbort()
      signal?.addEventListener('abort', onAbort, { once: true })
    })
    return this.#json({})
  }

  #json(payload: Record<string, unknown>, status = 200): Response {
    return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } })
  }
}

/**
 * 内存 KV 后端（官方 storage-domain 助手的 strip-only 等价物）：域打开所需的
 * 整单元快照、逐条 upsert/delete、全局槽、重复打开拒绝与幂等关闭。
 */
class BenchMemoryBackend implements StorageBackend {
  readonly kv: KvFacet
  readonly #media = new Map<string, { tables: Map<string, Map<string, unknown>>; global: unknown }>()
  readonly #openUnits = new Set<string>()
  #closed = false

  constructor() {
    const backend = this
    const assertOpen = (): void => {
      if (backend.#closed) throw new Error('memory backend is closed')
    }
    this.kv = {
      open: async (descriptor: KvUnitDescriptor): Promise<KvUnit> => {
        assertOpen()
        if (backend.#openUnits.has(descriptor.name)) {
          throw new Error(`memory unit '${descriptor.name}' is already open (double-open is a caller bug)`)
        }
        let medium = backend.#media.get(descriptor.name)
        if (medium === undefined) {
          medium = { tables: new Map(), global: null }
          backend.#media.set(descriptor.name, medium)
        }
        backend.#openUnits.add(descriptor.name)
        const unit = {
          async loadAll(): Promise<{ tables: Record<string, Record<string, unknown>>; global: unknown }> {
            assertOpen()
            const tables: Record<string, Record<string, unknown>> = {}
            for (const table of descriptor.tables) tables[table] = Object.fromEntries(medium.tables.get(table) ?? [])
            return { tables, global: medium.global }
          },
          async putRecord(table: string, key: string, value: unknown): Promise<void> {
            assertOpen()
            let records = medium.tables.get(table)
            if (records === undefined) {
              records = new Map()
              medium.tables.set(table, records)
            }
            records.set(key, value)
          },
          async deleteRecord(table: string, key: string): Promise<void> {
            await unit.deleteRecords(table, [key])
          },
          async deleteRecords(table: string, keys: readonly string[]): Promise<void> {
            assertOpen()
            const records = medium.tables.get(table)
            if (records === undefined) return
            for (const key of keys) records.delete(key)
          },
          async setGlobal(value: unknown): Promise<void> {
            assertOpen()
            medium.global = value
          },
          async close(): Promise<void> {
            backend.#openUnits.delete(descriptor.name)
          },
        }
        return unit
      },
    }
  }

  async close(): Promise<void> {
    this.#closed = true
    this.#openUnits.clear()
  }
}

/** 微信适配器配置：限流与生产一致，仅网络重试与请求超时取测试短值。 */
function weixinConfig(root: string, overrides: Partial<WeixinConfig> = {}): WeixinConfig {
  return WeixinAdapterConfig({
    botId: 'ilink_bot_bench',
    token: 'token-bench',
    baseUrl: WEIXIN_DEFAULT_BASE_URL,
    ownerId: 'user_bench_owner',
    state: { dir: root, seenLimit: 1000, contextLimit: 100 },
    send: {
      requestTimeoutMs: 250,
      rate: { perMinute: 8, perHour: 100, maxQueued: 16, queueTimeoutMs: 60_000 },
      networkRetryDelaysMs: [10, 20],
    },
    ...overrides,
  })
}

/** 一套挂好真实发送链的基准夹具。 */
interface BenchFixture {
  /** 测试自有根上下文。 */
  readonly ctx: Context
  /** 真实 IM 宿主服务（ctx.im：会话、准入、消息存储与发送）。 */
  readonly im: ImService
  /** 真实微信适配器 bot。 */
  readonly bot: WeixinAdapter
  /** 进程内假平台。 */
  readonly platform: BenchWeixinPlatform
  /** 正式样本的分件账本（宿主发送面指向真实 ctx.im.send）。 */
  readonly ledger: DeliveryLedger
  /** 预热样本的分件账本；分段直接丢弃，单列不进分布。 */
  readonly warmLedger: DeliveryLedger
  /** 分段与时点合并统计。 */
  readonly aggregator: LatencyAggregator
  /** 适配器 botId。 */
  readonly botId: string
  /** 释放组合。 */
  cleanup(): Promise<void>
}

/**
 * 挂一套基准发送链：真实 Context、HTTP 传输、Satori 核心、微信适配器、内存域
 * 后端与真实 IM 宿主服务（授权检查、回执协议、发送瀑布、截止窗都在生产路径
 * 上）；适配器观测缝把门控/发起时点按单调钟交给聚合器。
 * @param options - `persistDelayMs` 使分件发送前落盘挂起该时长（负对照一）。
 * @returns 基准夹具。
 */
async function bootBenchmark(options: { persistDelayMs?: number } = {}): Promise<BenchFixture> {
  const platform = new BenchWeixinPlatform()
  const root = await mkdtemp(join(tmpdir(), 'weixin-latency-'))
  const ctx = new Context()
  await ctx.plugin(Http)
  await ctx.plugin(Satori)
  platform.install(ctx)
  const config = weixinConfig(root)
  await ctx.plugin(WeixinAdapter, config)
  const bot = ctx.bots.find((candidate): candidate is WeixinAdapter => candidate instanceof WeixinAdapter)
  if (bot === undefined) throw new Error('基准夹具：微信适配器未挂载')
  await ctx.plugin(Storage)
  ctx.storage.backend.register('memory', new BenchMemoryBackend())
  const facility = new DomainFacility(ctx, { backend: 'memory', routes: {} })
  ctx.storage.mount('domain', facility)
  ctx.provide('storageDomain', facility)
  // IM 宿主声明的其余注入在本基准中不被触达（无入站轮次、无托管 agent 打开），
  // 提供结构假件满足可用性检查。
  ctx.provide('agents', { get: () => undefined })
  ctx.provide('sessions', {})
  ctx.provide('sessionPersistence', { stat: async () => undefined })
  ctx.provide('attachments', { saveImages: async () => [], saveFile: async () => ({ id: 'att-bench' }) })
  await ctx.plugin(ImService, {})
  ctx.im.sources.provide({ id: 'bench', bot: `weixin:${config.botId}`, writable: true, chats: [], users: [] })

  const aggregator = new LatencyAggregator()
  const trace = (kind: 'gate_enter' | 'gate_admit' | 'api_start') => (userId: string, clientId: string): void => {
    aggregator.addTrace({ kind, userId, clientId, atMs: performance.now() })
  }
  // 观测缝挂在真实 SendGate 实例上；适配器代理包装不影响属性读写落点。
  bot.sendGate.sendObserver = {
    onGateEnter: trace('gate_enter'),
    onGateAdmit: trace('gate_admit'),
    onApiStart: trace('api_start'),
  }
  const detach = (): void => { bot.sendGate.sendObserver = undefined }
  const observer = new LatencyObserver({ record: sample => aggregator.addSample(sample) })
  const sink: DeliveryPartSink | undefined = options.persistDelayMs === undefined
    ? undefined
    : {
      persist: async (_ownerKey, part) => {
        if (part.state !== 'sending') return true
        await new Promise<void>(resolve => setTimeout(resolve, options.persistDelayMs))
        return true
      },
    }
  const host: DeliveryHost = {
    im: {
      send: (chat, content, sendOptions) => ctx.im.send(chat, content, sendOptions),
      sessions: { of: sessionId => ctx.im.sessions.of(SessionId(sessionId)) },
    },
  }
  const ledger = new DeliveryLedger(host, Date.now, observer, sink)
  // 预热单列：预热走独立账本，分段直接丢弃，不进入正式分布（client 引用每次
  // 发送随机生成，预热与正式互不串样）。
  const warmLedger = new DeliveryLedger(host, Date.now, new LatencyObserver({ record: () => {} }), sink)
  return {
    ctx,
    im: ctx.im,
    bot,
    platform,
    ledger,
    warmLedger,
    aggregator,
    botId: config.botId,
    cleanup: async () => {
      detach()
      ledger.dispose()
      warmLedger.dispose()
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    },
  }
}

// ---------------------------------------------------------------------------------------------------------------
// 场景驱动

/** 已整理槽位行的基准样本。 */
const BENCH_SLOTS: readonly ReviewSlotLine[] = [
  { index: 1, label: '图1 场景图', ordinal: 6 },
  { index: 2, label: '图2 前视图', ordinal: 3 },
  { index: 3, label: '图3 侧视图', ordinal: 2 },
  { index: 4, label: '图4 内视图', ordinal: 1 },
  { index: 5, label: '图5 后视图', ordinal: 5 },
]

/** 待补角度的基准样本。 */
const BENCH_MISSING: MissingNote = { label: '图3 侧视图', hint: '正侧面、车牌清晰' }

/** 候选角度的基准样本。 */
const BENCH_CANDIDATES: CandidateNote = { label: '图3 侧视图', ordinals: [2, 5] }

/** 未使用图片的基准样本。 */
const BENCH_UNUSED: PictureNote = { ordinal: 7, looksLike: '发动机舱' }

/** 汇总正文基准样本。 */
function benchSummaryBody(): string {
  return reviewSummaryText({
    slots: BENCH_SLOTS,
    parameterLine: parameterLineOf(15, '720p', '9:16', true, false),
    unused: [BENCH_UNUSED],
    failed: [],
    notices: [],
  })
}

/**
 * 为一个样本登记唯一会话与用户（无同用户积压：每个样本独立发送门），并把会话
 * 与聊天真实登记进宿主的会话宿主与消息存储。
 * @param fix - 基准夹具。
 * @param local - 样本本地标识。
 * @returns 托管会话 id。
 */
async function enrollSample(fix: BenchFixture, local: string, userId: string = `u-${local}`): Promise<string> {
  const chat = brandString<ImChatKey>(`weixin:${fix.botId}|user:${userId}`)
  const record = await fix.im.sessions.ensure({
    key: `conversation:${chat}`,
    owner: 'bench',
    composition: { agentPreset: 'bench', cwd: '/bench', provider: 'mock', model: 'mock' },
    bindings: [{ chat, writable: true, home: true }],
  })
  const admission: ImChat = {
    key: chat,
    bot: `weixin:${fix.botId}`,
    ref: { id: `user:${userId}`, type: 'direct' },
    source: brandString<ImSourceId>('bench'),
  }
  await fix.im.store.touchChat(admission)
  return record.sessionId
}

/**
 * 按场景发送一条固定回复：真实文案、唯一分件归属、唯一会话；分段起点由分件
 * 账本在本调用进入发送编排时按单调钟记录。
 * @param fix - 基准夹具。
 * @param local - 样本本地标识（含预热标记）。
 * @param scene - 观测场景名。
 * @param text - 完整文本。
 * @returns 分件结算。
 */
async function publishScene(fix: BenchFixture, ledger: DeliveryLedger, local: string, scene: LatencyScene, text: string): Promise<PartOutcome> {
  const sessionId = await enrollSample(fix, `${scene}-${local}`)
  return await ledger.publishTextPart(
    { ownerKey: `bench:${scene}:${local}`, sessionId },
    'summary_body',
    text,
    1,
    scene,
  )
}

/** 汇总类样本的登记：一次编排产生正文与确认行两段。 */
async function publishSummaryScene(fix: BenchFixture, ledger: DeliveryLedger, local: string): Promise<void> {
  const sessionId = await enrollSample(fix, `summary-${local}`)
  await ledger.publishSummary(
    { ownerKey: `bench:summary:${local}`, sessionId },
    benchSummaryBody(),
    SUMMARY_CONFIRM_LINE,
    { body: LatencyScenes.summaryBody, confirm: LatencyScenes.summaryConfirm },
  )
}

/**
 * 跑完一轮十类场景：每类各产生一个正式（或预热）样本；预热标记随归属键进入
 * 关联号，由观测分流单列。
 * @param fix - 基准夹具。
 * @param tag - 本轮标记（`warm` / `run`）。
 * @param n - 轮次序号。
 * @returns nothing。
 */
async function runRound(fix: BenchFixture, tag: string, n: number): Promise<void> {
  const ledger = tag === 'warm' ? fix.warmLedger : fix.ledger
  const local = `${tag}:${n}`
  await publishScene(fix, ledger, local, LatencyScenes.missingList, missingListText({
    slots: BENCH_SLOTS.slice(0, 2),
    missing: [BENCH_MISSING],
    candidates: [],
    unused: [BENCH_UNUSED],
    failed: [],
    notices: [],
  }))
  await publishScene(fix, ledger, local, LatencyScenes.candidateList, missingListText({
    slots: BENCH_SLOTS.slice(0, 2),
    missing: [BENCH_MISSING],
    candidates: [BENCH_CANDIDATES],
    unused: [BENCH_UNUSED],
    failed: [],
    notices: [],
  }))
  await publishSummaryScene(fix, ledger, local)
  await publishScene(fix, ledger, local, LatencyScenes.generatingNotice, generatingNoticeText(3))
  await publishScene(fix, ledger, local, LatencyScenes.rejection, createFailureReplyOf('MEDIA_ROBOT_QUOTA_EXHAUSTED'))
  await publishScene(fix, ledger, local, LatencyScenes.cancel, DRAFT_CANCELLED_TEXT)
  await publishScene(fix, ledger, local, LatencyScenes.progress, progressText('running', 2))
  await publishScene(fix, ledger, local, LatencyScenes.terminalText, taskTerminalText('failed'))
  await publishScene(fix, ledger, local, LatencyScenes.fileReceipt, videoReceiptText(6))
}

/**
 * 断言一个场景的无阻塞基准达标：样本数齐全、无漏点、双 P95 在预算内、回执全
 * 部确认、门控无等待。
 * @param aggregator - 正式样本聚合器。
 * @param scene - 场景名。
 * @param expected - 正式样本数。
 * @returns nothing。
 */
function assertUnblockedScene(aggregator: LatencyAggregator, scene: string, expected: number): void {
  const bench = aggregator.benchmarkOf(scene)
  assert.equal(bench.samples, expected, `${scene} 正式样本数`)
  assert.equal(bench.uninitiated, 0, `${scene} 未发起样本`)
  assert.equal(bench.missingApiStart, 0, `${scene} 缺发起时点样本`)
  assert.ok(bench.scheduled !== undefined, `${scene} 没有调度样本`)
  assertWithinBudget(`${scene} 应用调度 P95`, bench.scheduled.p95, SCHEDULE_BUDGET_MS)
  assert.ok(bench.apiInitiation !== undefined, `${scene} 没有 API 发起样本`)
  assertWithinBudget(`${scene} API 发起 P95`, bench.apiInitiation.p95, SCHEDULE_BUDGET_MS)
  assert.ok(bench.gateWait === undefined || bench.gateWait.max < SCHEDULE_BUDGET_MS, `${scene} 无阻塞组出现门控等待：${JSON.stringify(bench.gateWait)}`)
  assert.deepEqual([...bench.receiptStatuses.entries()], [['confirmed', expected]], `${scene} 回执构成`)
}

test('无阻塞基准：十类固定回复场景双 P95 均在预算内且零漏点', { timeout: FULL ? 300_000 : 120_000 }, async () => {
  const fix = await bootBenchmark()
  try {
    for (let i = 0; i < WARMUP; i += 1) await runRound(fix, 'warm', i)
    for (let i = 0; i < FORMAL; i += 1) await runRound(fix, 'run', i)
    for (const scene of Object.values(LatencyScenes)) assertUnblockedScene(fix.aggregator, scene, FORMAL)
    // 实测分布表（验收单 §4.3 的证据源）：每类双指标与门控/回执分布。
    for (const scene of Object.values(LatencyScenes)) {
      const bench = fix.aggregator.benchmarkOf(scene)
      const fmt = (d: { n: number; p50: number; p95: number; max: number } | undefined): string =>
        d === undefined ? '无样本' : `n=${d.n} p50=${d.p50.toFixed(1)} p95=${d.p95.toFixed(1)} max=${d.max.toFixed(1)}`
      console.error(`[基准] ${scene}: 调度 ${fmt(bench.scheduled)} | 发起 ${fmt(bench.apiInitiation)} | 门控 ${fmt(bench.gateWait)} | 回执 ${fmt(bench.receipt)} | 未发起=${bench.uninitiated} 缺发起=${bench.missingApiStart}`)
    }
    // 平台回执构成：无阻塞组每类全部确认送达。
    assert.equal(fix.platform.sends.length, (WARMUP + FORMAL) * 10, '平台收到的文本消息总数')
  } finally {
    await fix.cleanup()
  }
})

test('负对照一：ready 后落盘注入 250ms，双指标均报超标（能检出退化）', { timeout: FULL ? 300_000 : 120_000 }, async () => {
  const fix = await bootBenchmark({ persistDelayMs: INJECTED_DELAY_MS })
  try {
    for (let i = 0; i < NEGATIVE_N; i += 1) {
      const outcome = await publishScene(fix, fix.ledger, `neg1:${i}`, LatencyScenes.progress, progressText('running', 1))
      assert.equal(outcome.status, 'confirmed')
    }
    const bench = fix.aggregator.benchmarkOf(LatencyScenes.progress)
    assert.ok(bench.scheduled !== undefined && bench.scheduled.p95 >= SCHEDULE_BUDGET_MS,
      `注入后调度指标必须报超标，实测 ${bench.scheduled?.p95}ms`)
    assert.ok(bench.apiInitiation !== undefined && bench.apiInitiation.p95 >= SCHEDULE_BUDGET_MS,
      `注入后发起指标必须报超标，实测 ${bench.apiInitiation?.p95}ms`)
    assert.ok(bench.gateWait === undefined || bench.gateWait.max < SCHEDULE_BUDGET_MS,
      '注入点在发送门之前：门控本身不应出现等待')
  } finally {
    await fix.cleanup()
  }
})

test('负对照二：仅在发送门制造 250ms 排队，发起变慢而调度正常（能定位为排队）', { timeout: FULL ? 300_000 : 120_000 }, async () => {
  const fix = await bootBenchmark()
  try {
    for (let i = 0; i < NEGATIVE_N; i += 1) {
      // 真实发送门上占住串行链一个注入窗；被测件在同用户队列中排队等待。每轮
      // 独立用户，令牌桶满桶，排队只来自串行链的注入窗。
      const victim = `u-gate-${i}`
      const blocker = fix.bot.sendGate.run(`user:${victim}`, () => new Promise<void>(resolve => setTimeout(resolve, INJECTED_DELAY_MS)))
      const sessionId = await enrollSample(fix, `gate-${i}`, victim)
      const outcome = await fix.ledger.publishTextPart(
        { ownerKey: `bench:gate:${i}`, sessionId },
        'summary_body',
        progressText('running', 1),
        1,
        LatencyScenes.progress,
      )
      assert.equal(outcome.status, 'confirmed')
      await blocker
    }
    const bench = fix.aggregator.benchmarkOf(LatencyScenes.progress)
    assert.ok(bench.scheduled !== undefined && bench.scheduled.p95 <= SCHEDULE_BUDGET_MS,
      `排队不影响调度分段（im.send 不含门控等待），实测 ${bench.scheduled?.p95}ms`)
    assert.ok(bench.apiInitiation !== undefined && bench.apiInitiation.p95 >= SCHEDULE_BUDGET_MS,
      `排队使发起指标超标，实测 ${bench.apiInitiation?.p95}ms`)
    assert.ok(bench.gateWait !== undefined && bench.gateWait.p95 >= SCHEDULE_BUDGET_MS,
      `门控等待分布应定位排队，实测 ${bench.gateWait?.p95}ms`)
  } finally {
    await fix.cleanup()
  }
})

test('拥堵：同用户并发件单列门控等待分布，另一用户同期正常', { timeout: 60_000 }, async () => {
  const fix = await bootBenchmark()
  try {
    const victim = 'u-congestion'
    // 占链任务依次占住受害用户的串行队列；被测件在同用户队列排队，等待随深度增长。
    const blockers = [80, 120, 160].map(ms =>
      fix.bot.sendGate.run(`user:${victim}`, () => new Promise<void>(resolve => setTimeout(resolve, ms))))
    const congested: Promise<PartOutcome>[] = []
    for (let i = 0; i < 5; i += 1) {
      congested.push((async () => {
        const sessionId = await enrollSample(fix, `cg-${i}`, victim)
        return await fix.ledger.publishTextPart(
          { ownerKey: `bench:cg:${i}`, sessionId },
          'summary_body',
          progressText('running', 1),
          1,
          LatencyScenes.progress,
        )
      })())
    }
    // 另一用户同期正常发送：独立发送门，不进入受害用户的队列。
    const bystander = (async () => {
      const sessionId = await enrollSample(fix, 'cg-bystander')
      return await fix.ledger.publishTextPart(
        { ownerKey: 'bench:cg:bystander', sessionId },
        'summary_body',
        DRAFT_CANCELLED_TEXT,
        1,
        LatencyScenes.cancel,
      )
    })()
    for (const outcome of await Promise.all(congested)) assert.equal(outcome.status, 'confirmed')
    assert.equal((await bystander).status, 'confirmed')
    await Promise.all(blockers)

    const queued = fix.aggregator.benchmarkOf(LatencyScenes.progress)
    assert.ok(queued.samples === 5, `拥堵组样本数：${queued.samples}`)
    assert.ok(queued.gateWait !== undefined && queued.gateWait.p95 >= 100,
      `拥堵组门控等待应可见，实测 ${JSON.stringify(queued.gateWait)}`)
    assert.ok(queued.scheduled !== undefined && queued.scheduled.p95 <= SCHEDULE_BUDGET_MS,
      `拥堵不影响调度分段，实测 ${queued.scheduled?.p95}ms`)
    const normal = fix.aggregator.benchmarkOf(LatencyScenes.cancel)
    assert.ok(normal.samples === 1)
    assertWithinBudget('旁路用户调度 P95', normal.scheduled?.p95, SCHEDULE_BUDGET_MS)
    assertWithinBudget('旁路用户发起 P95', normal.apiInitiation?.p95, SCHEDULE_BUDGET_MS)
    assert.ok(normal.gateWait === undefined || normal.gateWait.max < 50, '旁路用户不应进入受害用户的队列')
  } finally {
    await fix.cleanup()
  }
})

test('失败样本：文本网络错误重试、平台明确拒绝、媒体发布不明各自可见', { timeout: 60_000 }, async () => {
  const fix = await bootBenchmark()
  try {
    // 文本网络错误：两次注入后按配置退避重试，共三次底层尝试，结果不明。
    fix.platform.failNext({ endpoint: 'sendmessage', kind: 'network-error' })
    fix.platform.failNext({ endpoint: 'sendmessage', kind: 'network-error' })
    fix.platform.failNext({ endpoint: 'sendmessage', kind: 'network-error' })
    const retried = await publishScene(fix, fix.ledger, 'fail:network', LatencyScenes.progress, progressText('running', 1))
    assert.equal(retried.status, 'uncertain', `网络错误耗尽后回执不明：${JSON.stringify(retried)}`)
    const attempts = fix.platform.requests.filter(request => request.path === '/ilink/bot/sendmessage').length
    assert.equal(attempts, 3, `每次底层尝试都到达平台：${attempts}`)

    // 平台明确拒绝：业务码 -2 映射 permission（published: no），明确未发。
    fix.platform.failNext({ endpoint: 'sendmessage', kind: 'business', code: -2 })
    const refused = await publishScene(fix, fix.ledger, 'fail:refused', LatencyScenes.rejection, createFailureReplyOf('MEDIA_ROBOT_QUOTA_EXHAUSTED'))
    assert.equal(refused.status, 'failed', `平台拒绝回执失败：${JSON.stringify(refused)}`)
    assert.match(refused.reason ?? '', /refused|permission/u)

    // 媒体发布不明：file 载荷一次发出不重试，平台挂起到适配器超时，published: unknown。
    fix.platform.failNext({ endpoint: 'sendmessage', kind: 'timeout' })
    const target: Target = { chat: { id: 'user:u-media-unknown', type: 'direct' } }
    const mediaFailure = await fix.bot.sendPayload(
      { kind: 'file', media: JSON.stringify({ encryptQueryParam: 'p', aesKey: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6' }), name: 'video.mp4', size: 8 },
      target,
      { index: 0, options: {}, previous: [] },
    ).then(
      part => { throw new Error(`媒体超时不应成功发布：${part.id}`) },
      (error: unknown) => error,
    )
    // 直调 sendPayload 未经 core 分类；按适配器真实分类路径断言「发布不明」
    // （宿主回执即按该分类记 uncertain 待核对）。
    const classified = fix.bot.classify(mediaFailure)
    // published: unknown 是宿主记「待核对」的唯一依据；分类种类只记录不绑定。
    assert.equal(classified.published, 'unknown', `媒体超时按发布不明分类：${classified.published}`)
    assert.match(mediaFailure instanceof Error ? mediaFailure.message : String(mediaFailure), /timed out/u)

    // 失败样本在观测中可见，不并入无阻塞结论。
    const progress = fix.aggregator.benchmarkOf(LatencyScenes.progress)
    assert.equal(progress.receiptStatuses.get('uncertain'), 1, '不明回执计入统计')
    const rejection = fix.aggregator.benchmarkOf(LatencyScenes.rejection)
    assert.equal(rejection.receiptStatuses.get('failed'), 1, '明确失败计入统计')
    assert.equal(rejection.uninitiated, 0, '明确失败已发起')
  } finally {
    await fix.cleanup()
  }
})
