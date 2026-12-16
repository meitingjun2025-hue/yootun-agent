/**
 * 微信视频回复时延基准夹具（实施单 §3.11、验收单 §4.1–4.2）：十个固定回复场景
 * 走真实业务入口——批量整理与只读动作经生产工具执行体（`runMediaStageBatch` /
 * `runVideoReply` / `runMediaReset` / `runVideoGenerate`），生成通知、拒绝、终态
 * 文字与文件收尾经受控确认与后台终态交付管线——经仓库实际 JSON 文件存储后端、
 * 真实存储域、真实 IM 宿主发送瀑布与真实微信适配器发送门（每用户串行队列与
 * 令牌桶）到达进程内假平台网络出口。业务就绪由生产分支在事实确定时刻预取
 * （`delivery.observerNowMs`），门控与发起时点经适配器观测缝按进程单调钟采集。
 * 每样本独立会话与独立用户，主基准无同用户积压、无网络错误、无重试；限流配置
 * 与生产一致。仅基准命令使用，不进默认测试。
 * @module
 */
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { brandString } from '@deepseek-ai/dsh-brand'
import { Context } from '@deepseek-ai/cordis'
import Http from '@deepseek-ai/cordis-plugin-http'
import { h, Satori } from '@deepseek-ai/cordis-plugin-im-core'
import Storage from '@deepseek-ai/dsh-storage'
import { JsonStorageBackend } from '@deepseek-ai/dsh-storage-json'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import ImService from '@deepseek-ai/dsh-im'
import type { ImChat, ImChatKey, ImMediaFileItem, ImMessage, ImMessageKey, ImSourceId } from '@deepseek-ai/dsh-im'
import { FsTargetKey, FsVersion } from '@deepseek-ai/dsh-fs'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import WeixinAdapter, { Config as WeixinAdapterConfig, WEIXIN_DEFAULT_BASE_URL, type WeixinConfig } from '@yootun/cordis-plugin-im-adapter-weixin'
import { openOperationPersister, type OpenedOperationDomain } from '../../src/recovery.ts'
import { mountWeixinVideoOps, type WeixinVideoOps } from '../../src/generation.ts'
import { sessionIdentityOf } from '../../src/intake.ts'
import {
  runMediaReset,
  runMediaStageBatch,
  runVideoGenerate,
  runVideoReply,
  SessionAngleMaps,
  SessionWorkflowSelections,
  type MediaStageBatchSuccess,
  type MediaToolHost,
} from '../../src/tools.ts'
import { stageMedia, StagingIndex } from '../../src/stage.ts'
import { resolveWorkflow, type ResolvedWorkflow } from '../../src/workflow.ts'
import type { CollectRound } from '../../src/collect.ts'
import type { CollectWindowFacts } from '../../src/policy.ts'
import { LatencyAggregator, type LatencySample, type LatencySink } from '../../src/timing.ts'
import type { DeliveryPartKind } from '../../src/operation-store.ts'
import type { PollClock } from '../../src/polling.ts'
import type { ToolsConfig } from '../../src/config.ts'
import { validConfig } from './config.ts'

/** 主基准与负对照使用的 tools 配置；等待与限流值与生产缺省一致。 */
const CONFIG: ToolsConfig = validConfig()

/** 基准样本的图片字节；真实 PNG 头加占位字节，走完整暂存与上传链。 */
const SAMPLE_IMAGE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4])

/** 基准样本的伪视频字节；携带 mp4 可识别前缀，经真实下载与文件发送链。 */
const SAMPLE_VIDEO = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20])

/** 假 TOS 预签名 PUT URL；上传授权与 PUT 都由基准平台应答。 */
const TOS_PUT_URL = 'https://tos.example.test/presigned-put?signature=bench'

/** 假产物公网 URL；确认上传的 publicUrl。 */
const PUBLIC_MEDIA_URL = 'https://media.example.test/bench.png'

/** 假视频产物 URL；文件收尾场景按它走真实下载链。 */
const VIDEO_URL = 'https://media.example.test/bench-video.mp4'

/** 基准适配器的 botId；会话键与源登记共用。 */
const BENCH_BOT_ID = 'ilink_bot_bench'

/** 安静收图窗口事实：无在途、无待判、无未结轮次。 */
const QUIET_WINDOW: CollectWindowFacts = {
  inFlightIds: [],
  pendingCount: 0,
  pendingIds: [],
  roundOpen: false,
  quiet: true,
}

/** 五个角度的媒体 id（`${seq}.1` 形状，与真实入站展示号一致）。 */
export const ANGLE_IDS = ['1.1', '2.1', '3.1', '4.1', '5.1'] as const

/** 判图角度按媒体 id 的完整分配；汇总场景用它一次齐图。 */
export const FULL_ANGLE_PLAN: readonly { id: string; angle: string }[] = [
  { id: '1.1', angle: 'scene' },
  { id: '2.1', angle: 'front' },
  { id: '3.1', angle: 'side' },
  { id: '4.1', angle: 'cabin' },
  { id: '5.1', angle: 'rear' },
]

// ---------------------------------------------------------------------------------------------------------------
// 进程内假平台

/** 基准平台注入的下一轮失败形态；异常样本用它构造。 */
export type BenchFailure =
  | { endpoint?: string; kind: 'network-error' }
  | { endpoint?: string; kind: 'timeout' }
  | { endpoint?: string; kind: 'business'; code: number | string }

/**
 * 基准平台替身：经 `http/fetch` 瀑布钩子接管微信端点（发送链与上传地址）、
 * CDN 上传与产物下载，网络出口不出进程。记录每条 sendmessage 的收件人、
 * client id 与载荷种类，供漏点与构成核对；基准不连接适配器的入站轮询，
 * 不需要长轮询端点。
 */
export class BenchPlatform {
  /** 每条到达平台的请求，按顺序。 */
  readonly requests: { path: string; body: Record<string, unknown> | undefined }[] = []

  /** 每条 sendmessage 的收件人、client id 与载荷种类，按顺序。 */
  readonly sends: { toUserId: unknown; clientId: unknown; kind: 'text' | 'file' | 'other' }[] = []

  readonly #failures: BenchFailure[] = []

  /**
   * 把平台接到一个上下文的传输瀑布。
   * @param ctx - 适配器挂载的上下文。
   * @returns nothing。
   */
  install(ctx: Context): void {
    const ilinkOrigin = new URL(WEIXIN_DEFAULT_BASE_URL).origin
    const cdnOrigin = 'https://novac2c.cdn.weixin.qq.com'
    const mediaOrigin = new URL(PUBLIC_MEDIA_URL).origin
    const platform = this
    let downloadSeq = 0
    ctx.on('http/fetch', async (url, init, _config, _next) => {
      if (url.origin === ilinkOrigin) return platform.#dispatch(url, init.body, init.signal ?? undefined)
      if (url.origin === cdnOrigin) {
        // CDN 上传按真实契约回签下载参数（x-encrypted-param 响应头）。
        downloadSeq += 1
        return new Response(null, { status: 200, headers: { 'x-encrypted-param': `bench-dl-${downloadSeq}` } })
      }
      if (url.origin === mediaOrigin) {
        // 产物下载：视频字节经真实下载链进入文件发送。
        return new Response(new Uint8Array(SAMPLE_VIDEO), { status: 200, headers: { 'content-type': 'video/mp4' } })
      }
      // 未知 origin 不放行：网络出口不出进程，意外目标立即失败暴露。
      throw new Error(`bench platform received a request to an unexpected origin: ${url.origin}`)
    })
  }

  /**
   * 注入下一轮匹配端点的失败。
   * @param failure - 失败形态；endpoint 为端点后缀，缺省匹配任意端点。
   * @returns nothing。
   */
  failNext(failure: BenchFailure): void {
    this.#failures.push(failure)
  }

  /**
   * 应答一条微信端点请求；只覆盖发送链需要的端点。
   * @param url - 请求 URL。
   * @param bodyInit - 请求体。
   * @param signal - 取消信号。
   * @returns 应答。
   */
  async #dispatch(url: URL, bodyInit: unknown, signal: AbortSignal | undefined): Promise<Response> {
    const body = platformBodyOf(bodyInit)
    this.requests.push({ path: url.pathname, body })
    const failure = this.#take(url.pathname)
    if (failure !== undefined) return await this.#fail(failure, signal)
    switch (url.pathname) {
      case '/ilink/bot/sendmessage': {
        const msg = typeof body?.msg === 'object' && body.msg !== null ? body.msg as Record<string, unknown> : {}
        // 载荷种类按序列化形状判定：文件卡片序列化携带 file 块。
        const raw = JSON.stringify(msg.item_list ?? {})
        this.sends.push({
          toUserId: msg.to_user_id,
          clientId: msg.client_id,
          kind: raw.includes('"file"') ? 'file' : raw.includes('"text"') ? 'text' : 'other',
        })
        return this.#json({ ret: 0 })
      }
      case '/ilink/bot/getuploadurl':
        return this.#json({ ret: 0, upload_full_url: 'https://novac2c.cdn.weixin.qq.com/c2c/upload' })
      case '/ilink/bot/getconfig':
        return this.#json({ ret: 0, typing_ticket: 'ticket-bench' })
      case '/ilink/bot/sendtyping':
      case '/ilink/bot/msg/notifystart':
      case '/ilink/bot/msg/notifystop':
        return this.#json({ errcode: 0 })
      default:
        // 未知端点不放行：静默失败应答会被重试掩盖，基准要求意外端点立即暴露。
        throw new Error(`bench platform has no handler for ${url.pathname}`)
    }
  }

  /** 取第一条端点匹配（或缺省匹配）的注入失败。 */
  #take(path: string): BenchFailure | undefined {
    const index = this.#failures.findIndex(failure => failure.endpoint === undefined || path.endsWith(failure.endpoint))
    if (index === -1) return undefined
    return this.#failures.splice(index, 1)[0]
  }

  /** 应答一种注入失败；timeout 挂起直到适配器自己的超时中止。 */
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

/** 解析一条请求体；非 JSON 对象体为 undefined。 */
function platformBodyOf(bodyInit: unknown): Record<string, unknown> | undefined {
  if (typeof bodyInit !== 'string' || bodyInit === '') return undefined
  try {
    const parsed: unknown = JSON.parse(bodyInit)
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) return parsed as Record<string, unknown>
  } catch {
    return undefined
  }
  return undefined
}

/** 插件层 fetch 的替身：应答 TOS PUT 与视频产物下载，其余按无处理器抛出。 */
function fetchDoubleOf(): typeof fetch {
  return (async (input: RequestInfo | URL): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url === TOS_PUT_URL) return new Response(null, { status: 201 })
    if (url === VIDEO_URL) return new Response(new Uint8Array(SAMPLE_VIDEO), { status: 200, headers: { 'content-type': 'video/mp4' } })
    throw new Error(`bench fetch double has no handler for ${url}`)
  }) as typeof fetch
}

// ---------------------------------------------------------------------------------------------------------------
// 真实 JSON 存储后端与调度时钟

/**
 * 后台调度时钟：等待间隔原样交给真实宿主定时器（轮询面对到期时刻自行复核，
 * 缩放不改变真实节奏，只制造空转），只用于后台轮询与到期调度；时延分段计时
 * 全部走进程单调钟（观测缝与业务预取），不经本时钟，不制造 0 ms。
 */
const benchPollClock: PollClock = {
  setTimer(callback, ms) {
    return setTimeout(callback, ms)
  },
  clearTimer(handle) {
    clearTimeout(handle as NodeJS.Timeout)
  },
}

// ---------------------------------------------------------------------------------------------------------------
// 基准夹具

/** 一套挂好真实业务编排与真实发送链的基准夹具。 */
export interface LatencyBench {
  /** 分段与时点合并统计。 */
  readonly aggregator: LatencyAggregator
  /** 进程内假平台。 */
  readonly platform: BenchPlatform
  /** 真实微信适配器 bot（发送门观测缝挂在其上）。 */
  readonly bot: WeixinAdapter
  /** 真实 IM 宿主服务（会话宿主与消息存储）。 */
  readonly im: ImService
  /** 宿主编排根服务（操作账本、分件账本、许可与轮询）。 */
  readonly ops: WeixinVideoOps
  /** 工具宿主面（批量与只读动作的业务入口用它执行）。 */
  readonly host: MediaToolHost
  /** tools 配置（等待与限流与生产缺省一致）。 */
  readonly config: ToolsConfig
  /** 当前解析的工作流（批量与预置草稿共用）。 */
  readonly workflow: ResolvedWorkflow
  /** 判定轮次登记（按会话）。 */
  readonly rounds: Map<string, CollectRound>
  /** 暂存幂等索引。 */
  readonly stagingIndex: StagingIndex
  /** 脱敏原始分段样本（匿名关联号与毫秒时点，无正文与身份）；供复验落盘。 */
  readonly rawSamples: LatencySample[]
  /** 编排根服务的脱敏告警（错误类别）；域故障等装配期事实从这里可见。 */
  readonly warnings: string[]
  /** 释放组合。 */
  dispose(): Promise<void>
}

/** 夹具装配参数。 */
export interface LatencyBenchOptions {
  /**
   * `im.send` 入口注入延迟（毫秒）；负对照三用它对整组样本在业务就绪之后、
   * 发送面开始之前（`markSend` 之后）注入固定延迟，只应使发起指标超标。
   * 缺席时不注入。
   */
  readonly sendDelayMs?: number
  /**
   * `publishTextPart` 入口注入延迟（毫秒）；负对照一用它对真实账本实例的该
   * 实例方法做局部可逆包装（释放时还原原方法），在原方法执行前挂起固定时长。
   * 调用方在业务事实确定时刻预取 `readyAtMs` 后才进入该入口，注入点在业务
   * 就绪之后、`im.send` 的 `markSend` 读数之前，两项指标都应计入。缺席时不注入。
   */
  readonly publishDelayMs?: number
}

/** 一个已登记的基准样本：独立会话、独立用户与独立执行面。 */
export interface EnrolledSample {
  /** 托管会话 id。 */
  readonly sessionId: string
  /** 原主聊天键。 */
  readonly chat: ImChatKey
  /** 平台用户键内的用户 id。 */
  readonly userId: string
}

/** 场景驱动的可选准备参数。 */
export interface SceneOptions {
  /** 覆盖样本用户 id；负对照二用它对齐被测用户与注入窗。 */
  readonly userId?: string
}

/** 假执行面的编程脚本：创建结果与任务查询序列。 */
export interface ExecutorProgram {
  /** 内层创建工具的应答；缺席时按受理脚本应答。 */
  readonly create?: () => ToolExecutionResult | Promise<ToolExecutionResult>
  /** 每次任务查询的应答；按调用序取，耗尽后回落最后一个。 */
  readonly get?: readonly (() => ToolExecutionResult)[]
}

/** 受理成功的假创建应答；与确认夹具同一出参形状。 */
export function acceptedCreateResult(taskId: string): ToolExecutionResult {
  return {
    isError: false,
    value: {
      structuredContent: {
        id: taskId,
        kind: 'video',
        channel: 'ark',
        status: 'queued',
        created_at: '2026-12-15T00:00:00Z',
        idempotentReplay: false,
        robotId: BENCH_BOT_ID,
        robotQuota: { balance: 3 },
      },
      content: [],
    },
    content: [],
  }
}

/** 运行中的假任务查询应答。 */
export function runningTaskView(taskId: string): ToolExecutionResult {
  return {
    isError: false,
    value: { structuredContent: { id: taskId, kind: 'video', robotId: BENCH_BOT_ID, status: 'running' }, content: [] },
    content: [],
  }
}

/** 终态失败的假任务查询应答。 */
export function failedTaskView(taskId: string): ToolExecutionResult {
  return {
    isError: false,
    value: { structuredContent: { id: taskId, kind: 'video', robotId: BENCH_BOT_ID, status: 'failed', errorCode: 'GENERATION_FAILED' }, content: [] },
    content: [],
  }
}

/** 成功带产物的假任务查询应答。 */
export function succeededTaskView(taskId: string): ToolExecutionResult {
  return {
    isError: false,
    value: {
      structuredContent: {
        id: taskId,
        kind: 'video',
        robotId: BENCH_BOT_ID,
        status: 'succeeded',
        outputs: [{ type: 'video', url: VIDEO_URL, expires_at: null }],
      },
      content: [],
    },
    content: [],
  }
}

/** 基准图片媒体项。 */
function imageItemOf(chat: ImChatKey, id: string): ImMediaFileItem {
  return {
    ref: { message: brandString<ImMessageKey>(`m-${id}`), chat, seq: 1, index: 1, kind: 'image', src: PUBLIC_MEDIA_URL, name: `${id}.png` },
    mime: 'image/png',
    bytes: SAMPLE_IMAGE.byteLength,
    data: SAMPLE_IMAGE,
  }
}

/**
 * 挂一套基准夹具：真实 Context、HTTP 传输、Satori 核心、微信适配器、仓库实际
 * JSON 文件存储后端上的存储域、真实 IM 宿主服务与宿主编排根服务；业务动作经
 * 生产工具执行体驱动。适配器观测缝把门控与发起时点按单调钟交给聚合器。
 * @param options - `sendDelayMs` 在 `im.send` 入口挂起该时长（负对照三）；
 *   `publishDelayMs` 包装 `publishTextPart` 注入该时长（负对照一）。
 * @returns 基准夹具。
 */
export async function bootLatencyBench(options: LatencyBenchOptions = {}): Promise<LatencyBench> {
  const platform = new BenchPlatform()
  const root = await mkdtemp(join(tmpdir(), 'weixin-latency-bench-'))
  const workspace = await mkdtemp(join(tmpdir(), 'weixin-latency-work-'))
  const stagingDir = await mkdtemp(join(tmpdir(), 'weixin-latency-staging-'))
  const ctx = new Context()
  await ctx.plugin(Http)
  await ctx.plugin(Satori)
  platform.install(ctx)
  const weixinConfig: WeixinConfig = WeixinAdapterConfig({
    botId: BENCH_BOT_ID,
    token: 'token-bench',
    baseUrl: WEIXIN_DEFAULT_BASE_URL,
    ownerId: 'user_bench_owner',
    state: { dir: root, seenLimit: 1000, contextLimit: 100 },
    send: {
      requestTimeoutMs: 250,
      rate: { perMinute: 8, perHour: 100, maxQueued: 16, queueTimeoutMs: 60_000 },
      networkRetryDelaysMs: [10, 20],
    },
  })
  await ctx.plugin(WeixinAdapter, weixinConfig)
  const bot = ctx.bots.find((candidate): candidate is WeixinAdapter => candidate instanceof WeixinAdapter)
  if (bot === undefined) throw new Error('基准夹具：微信适配器未挂载')
  await ctx.plugin(Storage)
  ctx.storage.backend.register('json', new JsonStorageBackend(join(root, 'offline-storage')))
  const facility = new DomainFacility(ctx, { backend: 'json', routes: {} })
  ctx.storage.mount('domain', facility)
  ctx.provide('storageDomain', facility)
  // IM 宿主声明的其余注入在基准中不被触达（无入站轮次、无托管 agent 打开），
  // 提供结构假件满足可用性检查。
  ctx.provide('agents', { get: () => undefined })
  ctx.provide('sessions', {})
  ctx.provide('sessionPersistence', { stat: async () => undefined })
  ctx.provide('attachments', { saveImages: async () => [], saveFile: async () => ({ id: 'att-bench' }) })
  await ctx.plugin(ImService, {})
  ctx.im.sources.provide({ id: 'bench', bot: `weixin:${BENCH_BOT_ID}`, writable: true, chats: [], users: [] })

  // 真实存储域上的操作域与草稿域持久化。
  const warnings: string[] = []
  const opened: OpenedOperationDomain = await openOperationPersister(ctx)
  // 负对照三的发送面注入：真实宿主发送入口（deliveryHost 与工具宿主共用），所有
  // 固定回复分件的真实发送都经过它，业务就绪之后、发送面开始之前挂起固定时长。
  const sendDelayMs = options.sendDelayMs
  const delayedSend: MediaToolHost['im']['send'] = async (chat, content, sendOptions) => {
    if (sendDelayMs !== undefined) await new Promise<void>(resolve => setTimeout(resolve, sendDelayMs))
    return ctx.im.send(chat, content, sendOptions)
  }

  const aggregator = new LatencyAggregator()
  const rawSamples: LatencySample[] = []
  const sink: LatencySink = { record: sample => {
    aggregator.addSample(sample)
    rawSamples.push(sample)
  } }
  const ops = mountWeixinVideoOps(ctx, {
    im: {
      send: delayedSend,
      sessions: { of: (sessionId: string) => ctx.im.sessions.of(brandString<SessionId>(sessionId)) },
    },
  }, {
    persister: opened.persister,
    draftPersister: opened.draftPersister,
    settle: async () => {
      await opened.domain.close()
      await opened.lease.release()
    },
    recordTtlMs: 3_600_000,
    requestTtlMs: 3_600_000,
    maxRecordsPerSession: 32,
    agentPreset: 'yootun-weixin-video',
    wait: { minSeconds: 1, maxSeconds: 30, pollIntervalSeconds: 10, maxPolls: 36, continuationIntervalSeconds: 30, continuationMaxPolls: 6 },
    generation: CONFIG.generation,
    pollClock: benchPollClock,
    logger: { warn: message => { warnings.push(message) } },
    latencySink: sink,
  })
  await ops.load()
  ops.configureRuntime({ minSeconds: 1, maxSeconds: 30, pollIntervalSeconds: 10, maxPolls: 36, continuationIntervalSeconds: 30, continuationMaxPolls: 6 })

  // 负对照一的分段入口注入：对真实账本实例的 publishTextPart 实例方法做局部
  // 可逆包装（只挂本实例、不改类原型，释放时还原原方法）。参数按方法完整签名
  // 透明透传（含第八参 onConfirmedReceipt，回执落盘窗口的时点回传不能丢）。
  // 调用方在业务事实确定时刻预取 readyAtMs 后才进入该入口，包装在原方法执行前
  // 挂起固定时长，注入点落在业务就绪之后、im.send 的 markSend 读数之前。
  let restorePublish: (() => void) | undefined
  if (options.publishDelayMs !== undefined) {
    const publishDelayMs = options.publishDelayMs
    const inner = ops.delivery.publishTextPart.bind(ops.delivery)
    const delayed: typeof inner = async (...args) => {
      await new Promise<void>(resolve => setTimeout(resolve, publishDelayMs))
      return inner(...args)
    }
    ops.delivery.publishTextPart = delayed
    restorePublish = (): void => {
      ops.delivery.publishTextPart = inner
    }
  }

  // 适配器观测缝：门控与发起时点按真实单调钟交给聚合器（client 引用每次发送
  // 随机生成，样本间互不串样）。
  const trace = (kind: 'gate_enter' | 'gate_admit' | 'api_start') => (userId: string, clientId: string): void => {
    aggregator.addTrace({ kind, userId, clientId, atMs: performance.now() })
  }
  bot.sendGate.sendObserver = {
    onGateEnter: trace('gate_enter'),
    onGateAdmit: trace('gate_admit'),
    onApiStart: trace('api_start'),
  }

  const stagingIndex = new StagingIndex()
  const rounds = new Map<string, CollectRound>()
  const host: MediaToolHost = {
    im: {
      send: delayedSend,
      sessions: { of: (sessionId: string) => ctx.im.sessions.of(brandString<SessionId>(sessionId)) },
      media: {
        readFile: async (chat, id) => imageItemOf(chat, id),
      },
    },
    workbench: {
      callTool: async () => ({
        structuredContent: {
          method: 'PUT',
          url: TOS_PUT_URL,
          headers: { 'content-type': 'image/png' },
          publicUrl: PUBLIC_MEDIA_URL,
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          maxBytes: 1024 * 1024,
        },
        content: [],
      }),
    },
    upload: { fetch: fetchDoubleOf() },
    fs: {
      resolve: async (path, resolveOptions) => {
        void resolveOptions
        const targetKey = join(workspace, path)
        return { targetKey: FsTargetKey(targetKey), displayPath: targetKey }
      },
      writeBytes: async (target, data) => {
        await mkdir(dirname(target.targetKey), { recursive: true })
        await writeFile(target.targetKey, data)
        return { operation: 'create', version: FsVersion(`bench-${data.byteLength}`) }
      },
      fileUrl: target => pathToFileURL(target.targetKey).href,
    },
    workspaceDirectory: async () => workspace,
    angles: new SessionAngleMaps(),
    selections: new SessionWorkflowSelections(),
    collect: {
      collectRoundOf: sessionId => rounds.get(String(sessionId)),
      // 本轮清单全部结算后批量后置消费轮次：与真实收集面同义，轮次结清后
      // 统一资格结论不再被待判事实阻断。
      settleCollectRound: (sessionId, roundId) => {
        const current = rounds.get(String(sessionId))
        if (current?.roundId === roundId) rounds.delete(String(sessionId))
      },
      collectWindowOf: () => QUIET_WINDOW,
    },
    staging: {
      dir: stagingDir,
      maxBytes: 10_485_760,
      ttlMs: 7_200_000,
      index: stagingIndex,
      logger: { warn: () => {} },
    },
    wait: CONFIG.wait,
    send: { ...CONFIG.send, fetch: fetchDoubleOf() },
    // 后台文件交付按会话解析当前代执行者；基准不挂真实 Agent，返回只携带会话
    // id 的最小执行者假件（发送链只用它定位工作区与沙箱策略，与既有测试同式）。
    agentOf: async (sessionId: string) => ({ session: { id: sessionId } }) as import('@deepseek-ai/dsh-agent').Agent,
    noticeSentAt: new Map(),
    noticeBalance: new Map(),
    summarySent: new Map(),
    ops,
  }

  return {
    aggregator,
    platform,
    bot,
    im: ctx.im,
    ops,
    host,
    config: CONFIG,
    workflow: resolveWorkflow(CONFIG),
    rounds,
    stagingIndex,
    rawSamples,
    warnings,
    dispose: async () => {
      restorePublish?.()
      bot.sendGate.sendObserver = undefined
      await ops.dispose()
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
      await rm(workspace, { recursive: true, force: true })
      await rm(stagingDir, { recursive: true, force: true })
    },
  }
}

// ---------------------------------------------------------------------------------------------------------------
// 样本登记与场景准备

/**
 * 为一个样本登记唯一会话与用户（无同用户积压：每样本独立发送门），并把会话
 * 与聊天真实登记进宿主的会话宿主与消息存储。
 * @param bench - 基准夹具。
 * @param label - 场景标签（进入用户键，供复验核对）。
 * @param local - 样本本地序号。
 * @returns 登记完成的样本上下文。
 */
export async function enrollSample(bench: LatencyBench, label: string, local: number, userIdOverride?: string): Promise<EnrolledSample> {
  const userId = userIdOverride ?? `u-${label}-${local}`
  const chat = brandString<ImChatKey>(`weixin:${BENCH_BOT_ID}|user:${userId}`)
  const record = await bench.im.sessions.ensure({
    key: `conversation:${chat}`,
    owner: 'bench',
    composition: { agentPreset: 'yootun-weixin-video', cwd: '/bench', provider: 'mock', model: 'mock' },
    bindings: [{ chat, writable: true, home: true }],
  })
  const admission: ImChat = {
    key: chat,
    bot: `weixin:${BENCH_BOT_ID}`,
    ref: { id: `user:${userId}`, type: 'direct' },
    source: brandString<ImSourceId>('bench'),
  }
  await bench.im.store.touchChat(admission)
  return { sessionId: record.sessionId, chat, userId }
}

/**
 * 为样本编程一个执行面脚本：按会话注册内层执行器，创建与查询分别按脚本应答。
 * 未被脚本覆盖的默认分支共用本会话本次生成的任务 id：创建应答受理该 id，查询
 * 缺省返回该 id 的运行中视图，进度等只读动作读到的是真实受理任务的运行结果，
 * 不出现与创建记录歧义的 id。
 * @param bench - 基准夹具。
 * @param sessionId - 托管会话 id。
 * @param program - 创建与查询脚本。
 * @returns nothing。
 */
export function attachProgram(bench: LatencyBench, sessionId: string, program: ExecutorProgram): void {
  let gets = 0
  const ownId = `task-${randomUUID().slice(0, 8)}`
  bench.ops.attachExecutor(sessionId, {
    execute: async (_callId, toolName, _args, _signal) => {
      if (toolName === 'mcp__yootun-agent__yootun_media_task_get') {
        const count = program.get?.length ?? 0
        const scripted = count > 0 ? program.get?.[Math.min(gets, count - 1)] : undefined
        gets += 1
        if (scripted !== undefined) return scripted()
        return runningTaskView(ownId)
      }
      return await program.create?.() ?? acceptedCreateResult(ownId)
    },
  })
}

/**
 * 预置一个齐图已展示的确认草稿：五角真实暂存（staging 写盘）后按展示号填槽并
 * 锁定展示版本。确认类样本的业务状态预置，不进入任何观测分段。
 * @param bench - 基准夹具。
 * @param sample - 已登记样本。
 * @returns nothing。
 */
export async function seedReadyDraft(bench: LatencyBench, sample: EnrolledSample): Promise<void> {
  const draft = bench.ops.drafts.of(sample.sessionId)
  for (const [position, step] of bench.workflow.steps.entries()) {
    const id = ANGLE_IDS[position]
    if (id === undefined) throw new Error('基准夹具：角度 id 缺失')
    const staged = await stageMedia(
      { im: { media: { readFile: async () => imageItemOf(sample.chat, id) } } },
      sample.chat,
      id,
      new AbortController().signal,
      { dir: bench.host.staging.dir, maxBytes: bench.host.staging.maxBytes, ttlMs: bench.host.staging.ttlMs, sessionId: sample.sessionId, index: bench.stagingIndex },
    )
    draft.ordinals.set(id, position + 1)
    draft.slots.set(step.key, { mediaId: id, ordinal: position + 1, stagedId: staged.stagedId })
  }
  // 槽位越过生产填槽路径直接写入，序号游标必须按槽位数接续：落盘校验要求
  // nextOrdinal 严格大于已占槽位的最大序号，否则受理保存按校验失败拒绝。
  draft.nextOrdinal = bench.workflow.steps.length + 1
  bench.ops.drafts.markShown(sample.sessionId, 1)
  // 展示授权锁定与登记授权按生产同一派生核对：汇总展示的结算点在生产里经
  // markDisplayedAuthorityOf 锁定，预置稿在此按同一派生完成锁定。
  const identity = sessionIdentityOf(bench.im.sessions.of(brandString<SessionId>(sample.sessionId)))
  if (identity.generation === undefined || identity.chat === undefined || identity.botId === undefined || identity.ownership === undefined) {
    throw new Error('基准夹具：会话身份不全，无法锁定展示授权')
  }
  bench.ops.arrivals.markDisplayed(sample.sessionId, {
    draftId: draft.draftId,
    revision: 1,
    generation: identity.generation,
    chat: identity.chat,
    botId: identity.botId,
    ownership: identity.ownership,
  })
}

/**
 * 登记「确认」入站并补全：发送者与原主聊天键内用户一致，携带展示授权；返回
 * 投递消息 id 供执行上下文的 relay 用户消息对齐。
 * @param bench - 基准夹具。
 * @param sample - 已登记样本。
 * @param text - 入站文本。
 * @returns 登记的投递消息 id。
 */
export function registerArrival(bench: LatencyBench, sample: EnrolledSample, text = '确认'): string {
  const deliveryId = `delivery-${sample.userId}-${randomUUID().slice(0, 8)}`
  const message: ImMessage = {
    key: brandString<ImMessageKey>(deliveryId),
    seq: 1,
    chat: { key: sample.chat, bot: BENCH_BOT_ID, ref: { id: `user:${sample.userId}`, type: 'direct' }, source: brandString<ImSourceId>('bench') },
    sender: { id: sample.userId, self: false },
    content: h('message', h.text(text)),
    text,
    mentions: { self: false, all: false, users: [] },
    addressed: true,
    time: 1,
    via: 'platform',
  }
  // 到达上下文按根装配 intakeFace 同式组装：登记授权据此与展示锁定全项核对。
  const identity = sessionIdentityOf(bench.im.sessions.of(brandString<SessionId>(sample.sessionId)))
  const draft = bench.ops.drafts.of(sample.sessionId)
  bench.ops.arrivals.register(sample.sessionId, message, draft.shownRevision, {
    draftId: draft.draftId,
    ...(identity.generation === undefined ? {} : { generation: identity.generation }),
    ...(identity.chat === undefined ? {} : { homeChat: identity.chat }),
    ...(identity.botId === undefined ? {} : { botId: identity.botId }),
    ...(identity.ownership === undefined ? {} : { ownership: identity.ownership }),
  }).complete()
  return deliveryId
}

/**
 * 构造独占批次的工具执行上下文：本轮边界、唯一 tool-call 声明与已消费 relay
 * 用户消息（id 与 {@linkcode registerArrival} 返回值对齐）。
 * @param sample - 已登记样本。
 * @param deliveryId - 已登记的投递消息 id。
 * @returns 可传入生产工具执行体的上下文。
 */
export function execOf(sample: EnrolledSample, deliveryId: string): {
  agent: { session: { id: string; seq: number; readEvents: () => Promise<readonly unknown[]> } }
  signal: AbortSignal
  callId: ToolCallId
  concludeTurn: () => void
} {
  const callId = brandString<ToolCallId>(`bench-${sample.userId}`)
  const block = { type: 'tool-call', name: 'im_workflow_tool', id: callId, arguments: '{}' }
  const events = [
    { type: 'turn/start', data: { turn: 1 }, seq: 1, surfaceOp: 'append' },
    { type: 'step/start', data: { turn: 1, step: 1 }, seq: 2, surfaceOp: 'append' },
    { type: 'user/message', data: { role: 'user', id: relayUserMessageIdOf(sample.sessionId, deliveryId), source: { kind: 'im', form: 'relay' }, content: [{ type: 'text', text: '确认' }] }, seq: 3, surfaceOp: 'append' },
    { type: 'assistant/message', data: { turn: 1, step: 1, stream: [], message: { role: 'assistant', content: [block] } }, seq: 4, surfaceOp: 'append' },
    { type: 'tool/call', data: { turn: 1, step: 1, callId, name: 'im_workflow_tool', arguments: '{}' }, seq: 5, surfaceOp: 'append' },
  ]
  return {
    agent: { session: { id: sample.sessionId, seq: events.length, readEvents: async () => events } },
    signal: new AbortController().signal,
    callId,
    concludeTurn: () => {},
  }
}

/** 与生产 intake 同式的 relay 用户消息 id（同输入同输出，供认领对齐）。 */
function relayUserMessageIdOf(sessionId: string, deliveryId: string): string {
  return `im-${createHash('sha256').update(`${sessionId}|${deliveryId}`).digest('hex').slice(0, 32)}`
}

/**
 * 按样本登记判定轮并执行一次真实批量整理：图片经真实暂存写入，判定结果作为
 * 批量入参（判图是模型事实，不在分段测量范围内）。
 * @param bench - 基准夹具。
 * @param sample - 已登记样本。
 * @param items - 判图分配。
 * @returns 批量成功输出。
 */
export async function stageBatch(bench: LatencyBench, sample: EnrolledSample, items: readonly { id: string; angle: string }[]): Promise<MediaStageBatchSuccess> {
  bench.rounds.set(sample.sessionId, { roundId: `round-${sample.userId}`, ids: items.map(item => item.id) })
  const exec = execOf(sample, `delivery-${sample.userId}-batch`)
  const result = await runMediaStageBatch(bench.host, bench.config, { items: [...items], reply: 'direct' }, exec)
  if (!result.ok) throw new Error(`基准批量整理失败：${JSON.stringify(result.error)}`)
  return result
}

/**
 * 等一个操作分件到达确认状态：真实短轮询，超时抛出（样本计入失败，不丢弃）。
 * @param bench - 基准夹具。
 * @param ownerKey - 操作归属键（operationId）。
 * @param kind - 分件种类。
 * @param timeoutMs - 等待上限。
 * @returns nothing。
 */
export async function waitPartConfirmed(bench: LatencyBench, ownerKey: string, kind: DeliveryPartKind, timeoutMs = 15_000): Promise<void> {
  const deadline = performance.now() + timeoutMs
  while (performance.now() < deadline) {
    const part = bench.ops.delivery.partOf(ownerKey, kind)
    if (part?.state === 'confirmed') return
    await new Promise<void>(resolve => setTimeout(resolve, 5))
  }
  throw new Error(`基准等待分件确认超时：${ownerKey} ${kind}`)
}

// ---------------------------------------------------------------------------------------------------------------
// 场景驱动（真实业务入口）

/**
 * 缺口清单：五图批量整理只提交两角，批量后置发布缺口清单。批量整理不发送
 * 消息，缺口清单是该样本唯一的发送，供负对照注入窗精确挡住被测分件。
 * @param bench - 基准夹具。
 * @param local - 样本序号。
 * @param options - 场景准备参数。
 * @returns 样本上下文。
 */
export async function runMissingScene(bench: LatencyBench, local: number, options: SceneOptions = {}): Promise<EnrolledSample> {
  const sample = await enrollSample(bench, 'missing', local, options.userId)
  await stageBatch(bench, sample, FULL_ANGLE_PLAN.slice(0, 2))
  return sample
}

/**
 * 候选清单：同角两图批量整理成未决候选，批量后置发布带候选行的清单。
 * @param bench - 基准夹具。
 * @param local - 样本序号。
 * @returns 样本上下文。
 */
export async function runCandidatesScene(bench: LatencyBench, local: number): Promise<EnrolledSample> {
  const sample = await enrollSample(bench, 'candidates', local)
  await stageBatch(bench, sample, [{ id: '1.1', angle: 'front' }, { id: '2.1', angle: 'front' }])
  return sample
}

/**
 * 汇总正文与确认行：五图齐稿批量整理，批量后置一次编排发布两条。
 * @param bench - 基准夹具。
 * @param local - 样本序号。
 * @returns 样本上下文。
 */
export async function runSummaryScene(bench: LatencyBench, local: number): Promise<EnrolledSample> {
  const sample = await enrollSample(bench, 'summary', local)
  await stageBatch(bench, sample, FULL_ANGLE_PLAN)
  return sample
}

/**
 * 取消：预置一张图的真实草稿后按 direct 重置。
 * @param bench - 基准夹具。
 * @param local - 样本序号。
 * @returns 样本上下文。
 */
export async function runCancelScene(bench: LatencyBench, local: number): Promise<EnrolledSample> {
  const sample = await enrollSample(bench, 'cancel', local)
  await stageBatch(bench, sample, FULL_ANGLE_PLAN.slice(0, 1))
  const exec = execOf(sample, `delivery-${sample.userId}-reset`)
  const result = await runMediaReset(bench.host, bench.config, { reply: 'direct' }, exec)
  if (!result.ok) throw new Error(`基准取消失败：${JSON.stringify(result.error)}`)
  return sample
}

/**
 * 确认类场景的准备：预置齐图已展示稿、登记确认入站并挂执行面脚本。
 * @param bench - 基准夹具。
 * @param local - 样本序号。
 * @param label - 场景标签。
 * @param program - 执行面脚本。
 * @param userId - 覆盖样本用户 id；缺席按标签派生。
 * @returns 样本与执行上下文。
 */
async function prepareConfirm(bench: LatencyBench, local: number, label: string, program: ExecutorProgram, userId?: string): Promise<{ sample: EnrolledSample; exec: ReturnType<typeof execOf> }> {
  const sample = await enrollSample(bench, label, local, userId)
  await seedReadyDraft(bench, sample)
  const deliveryId = registerArrival(bench, sample)
  attachProgram(bench, sample.sessionId, program)
  return { sample, exec: execOf(sample, deliveryId) }
}

/**
 * 生成中通知：direct 确认走完整确认编排（上传、受控创建、受理落盘）后由生产
 * 分支发布通知。
 * @param bench - 基准夹具。
 * @param local - 样本序号。
 * @returns 样本上下文。
 */
export async function runGeneratingNoticeScene(bench: LatencyBench, local: number): Promise<EnrolledSample> {
  const { sample, exec } = await prepareConfirm(bench, local, 'notice', {})
  const result = await runVideoGenerate(bench.host, bench.config, { action: 'confirm', reply: 'direct' }, exec)
  if (!result.ok || result.outcome !== 'accepted') throw new Error(`基准确认未受理：${JSON.stringify(result)}`)
  return sample
}

/**
 * 明确拒绝：确认编排收到零副作用业务拒绝后由生产分支发布拒绝说明。
 * @param bench - 基准夹具。
 * @param local - 样本序号。
 * @returns 样本上下文。
 */
export async function runRejectionScene(bench: LatencyBench, local: number): Promise<EnrolledSample> {
  const { sample, exec } = await prepareConfirm(bench, local, 'rejection', {
    create: () => ({
      isError: true,
      error: { message: 'MEDIA_ROBOT_QUOTA_EXHAUSTED — robot quota exhausted', info: { name: 'mcp', code: 'MEDIA_ROBOT_QUOTA_EXHAUSTED' } },
      content: [],
    }),
  })
  const result = await runVideoGenerate(bench.host, bench.config, { action: 'confirm', reply: 'direct' }, exec)
  if (!result.ok || result.outcome !== 'rejected') throw new Error(`基准确认未按拒绝收场：${JSON.stringify(result)}`)
  return sample
}

/** 受理一条在途任务（确认编排全链），返回样本与操作 id。 */
async function acceptOne(bench: LatencyBench, local: number, label: string, userId?: string): Promise<{ sample: EnrolledSample; operationId: string; deliveryId: string }> {
  const { sample, exec } = await prepareConfirm(bench, local, label, {}, userId)
  const accepted = await runVideoGenerate(bench.host, bench.config, { action: 'confirm', reply: 'direct' }, exec)
  if (!accepted.ok || accepted.outcome !== 'accepted') throw new Error(`基准确认受理失败：${JSON.stringify(accepted)}`)
  const record = bench.ops.store.ofSession(sample.sessionId).find(entry => entry.taskId !== undefined)
  if (record === undefined || record.taskId === undefined) throw new Error('基准确认受理缺记录')
  return { sample, operationId: record.operationId, deliveryId: `delivery-${sample.userId}-query` }
}

/**
 * 进度：受理一条在途任务后按 direct 查询进度。
 * @param bench - 基准夹具。
 * @param local - 样本序号。
 * @param options - 场景准备参数。
 * @returns 样本上下文与操作 id。
 */
export async function runProgressScene(bench: LatencyBench, local: number, options: SceneOptions = {}): Promise<{ sample: EnrolledSample; operationId: string }> {
  const { sample, operationId, deliveryId } = await acceptOne(bench, local, 'progress', options.userId)
  const reply = await runVideoReply(bench.host, bench.config, { action: 'progress', reply: 'direct' }, execOf(sample, deliveryId))
  if (!reply.ok) throw new Error(`基准进度动作失败：${JSON.stringify(reply)}`)
  return { sample, operationId }
}

/**
 * 终态文字：受理一条任务后由后台轮询推进到明确失败，终态交付管线发布终态
 * 文字（后台真实调度按真实间隔推进，分段计时走真实单调钟）。
 * @param bench - 基准夹具。
 * @param local - 样本序号。
 * @returns 样本上下文与操作 id。
 */
export async function runTerminalScene(bench: LatencyBench, local: number): Promise<{ sample: EnrolledSample; operationId: string }> {
  const { sample, operationId } = await acceptOne(bench, local, 'terminal')
  const record = bench.ops.store.of(operationId)
  if (record?.taskId === undefined) throw new Error('基准终态场景缺任务 id')
  const view = failedTaskView(record.taskId)
  attachProgram(bench, sample.sessionId, { get: [() => view] })
  await waitPartConfirmed(bench, operationId, 'video_receipt')
  return { sample, operationId }
}

/**
 * 文件收尾：受理一条任务后由后台轮询推进到成功，终态交付管线经真实下载与
 * 真实文件发送链发布视频，文件回执确认后发布收尾。
 * @param bench - 基准夹具。
 * @param local - 样本序号。
 * @returns 样本上下文与操作 id。
 */
export async function runFileReceiptScene(bench: LatencyBench, local: number): Promise<{ sample: EnrolledSample; operationId: string }> {
  const { sample, operationId } = await acceptOne(bench, local, 'file')
  const record = bench.ops.store.of(operationId)
  if (record?.taskId === undefined) throw new Error('基准文件场景缺任务 id')
  const view = succeededTaskView(record.taskId)
  attachProgram(bench, sample.sessionId, { get: [() => view] })
  await waitPartConfirmed(bench, operationId, 'video_receipt')
  return { sample, operationId }
}
